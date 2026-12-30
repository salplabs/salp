//! Immutable Bedrock project view shared by the workspace and standalone sessions.

use salp_bedrock_catalog::{BedrockProjectSettings, Names, PackRoots};

use std::cmp::Ordering;
use std::collections::{BTreeMap, BTreeSet};
use std::hash::{Hash, Hasher};
use std::ops::Range;
use std::sync::{Arc, OnceLock};

use serde::{Deserialize, Serialize};
use serde_json::Value;

use salp_fs::normalize_slashes;

use crate::lightning_cache::load_compiled_lightning_instructions_or_report;
use crate::pack_spider::{LightningFileEntry, LightningStore};
use crate::{BedrockCatalog, Lookup};

/// A Script API TypeScript module available for the current project settings.
/// The source catalog is vendored from the `script` file definition.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct BedrockScriptModule {
    pub module_name: String,
    pub definition: String,
}

#[derive(Debug, Deserialize)]
struct RawScriptModule {
    #[serde(rename = "moduleName")]
    module_name: String,
    definition: String,
    #[serde(default)]
    requires: Value,
}

/// The `script` file definition's module catalog, parsed once per process:
/// the installed data never changes. Without data there are no modules yet,
/// and a later call tries again; a malformed definition has none.
fn bundled_script_modules() -> &'static [RawScriptModule] {
    static MODULES: std::sync::OnceLock<Vec<RawScriptModule>> = std::sync::OnceLock::new();
    if let Some(modules) = MODULES.get() {
        return modules;
    }
    let Some(text) = salp_bedrock_data::BedrockDataHandle::current()
        .ok()
        .and_then(|data| data.text("fileDefinition/script.json").ok())
    else {
        return &[];
    };
    MODULES.get_or_init(|| {
        let Ok(document) = salp_json::JsonDocument::parse_strict(text, None) else {
            return Vec::new();
        };
        document
            .root()
            .and_then(|root| root.get("types"))
            .and_then(salp_json::JsonNode::as_array)
            .into_iter()
            .flatten()
            .filter_map(|value| salp_json::from_node::<RawScriptModule>(value).ok())
            .collect()
    })
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct BedrockProjectFile {
    /// Path relative to the project root, using `/` separators.
    pub path: String,
    #[serde(with = "file_text")]
    pub source: salp_json::Revision,
}

mod file_text {
    use salp_json::Revision;
    use serde::{Deserialize, Deserializer, Serializer};

    pub fn serialize<S: Serializer>(text: &Revision, serializer: S) -> Result<S::Ok, S::Error> {
        serializer.serialize_str(text)
    }

    pub fn deserialize<'de, D: Deserializer<'de>>(deserializer: D) -> Result<Revision, D::Error> {
        String::deserialize(deserializer).map(Revision::from)
    }
}

impl Hash for BedrockProjectFile {
    fn hash<H: Hasher>(&self, state: &mut H) {
        self.path.hash(state);
        self.source.hash(state);
    }
}

#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub struct DefinitionTargetPath {
    pub path: String,
    pub direct: bool,
    /// JSON pointer of a value whose decoded contents contain `span`.
    pub pointer: Option<String>,
    /// Byte offsets inside the decoded JSON string at `pointer`.
    pub span: Option<(usize, usize)>,
}

/// Owned translation presentation payload. Ranges are byte offsets into the
/// source of `path`; indexing retains borrowed arena views until this boundary.
#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub struct BedrockTranslation {
    pub key: String,
    pub value: String,
    pub path: String,
    pub locale: String,
    pub key_range: Range<usize>,
}

/// Borrowed translation at an indexing or editor query boundary.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BedrockTranslationView<'a> {
    pub key: &'a str,
    pub value: &'a str,
    pub path: &'a str,
    pub locale: &'a str,
    pub key_range: Range<usize>,
}
impl BedrockTranslationView<'_> {
    pub fn to_owned(&self) -> BedrockTranslation {
        BedrockTranslation {
            key: self.key.into(),
            value: self.value.into(),
            path: self.path.into(),
            locale: self.locale.into(),
            key_range: self.key_range.clone(),
        }
    }
}
#[derive(Debug, Clone, Default)]
pub(crate) struct TranslationFile {
    document: Arc<crate::LangDocument>,
    entries: Vec<u32>,
    path: String,
    locale: String,
}
impl TranslationFile {
    fn is_empty(&self) -> bool {
        self.entries.is_empty()
    }
    fn entry(&self, index: usize) -> BedrockTranslationView<'_> {
        let entry = self.document.entry(self.entries[index] as usize);
        BedrockTranslationView {
            key: entry.key(),
            value: entry.value(),
            path: &self.path,
            locale: &self.locale,
            key_range: entry.key_range(),
        }
    }
    fn find(&self, key: &str) -> Option<BedrockTranslationView<'_>> {
        let position = self
            .entries
            .binary_search_by(|&id| self.document.entry(id as usize).key().cmp(key))
            .ok()?;
        Some(self.entry(position))
    }
    pub(crate) fn iter(&self) -> impl Iterator<Item = BedrockTranslationView<'_>> {
        (0..self.entries.len()).map(|index| self.entry(index))
    }
}
impl PartialEq for TranslationFile {
    fn eq(&self, other: &Self) -> bool {
        self.path == other.path && self.locale == other.locale && self.iter().eq(other.iter())
    }
}
impl Eq for TranslationFile {}
impl Hash for TranslationFile {
    fn hash<H: Hasher>(&self, state: &mut H) {
        self.path.hash(state);
        self.locale.hash(state);
        for entry in self.iter() {
            entry.key.hash(state);
            entry.value.hash(state);
            entry.key_range.hash(state);
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
pub struct BedrockLanguageFile {
    pub path: String,
    pub locale: String,
}

/// Immutable cross-file facts, independent of the source owner. Consumers can
/// keep this snapshot while a session installs a newer set of declarations.
#[derive(Debug, Clone)]
pub struct BedrockProjectIndex {
    settings: BedrockProjectSettings,
    pack_roots: PackRoots,
    known_files: Arc<BTreeSet<String>>,
    pub(crate) custom_components: Arc<BTreeMap<String, BTreeSet<String>>>,
    pub(crate) translations: Arc<ProjectTranslations>,
    languages: Arc<BedrockLanguageInputs>,
    pub(crate) lightning: Arc<LightningStore>,
    context: Arc<crate::BedrockSchemaContext>,
    /// `salp.check.usedElsewhere`: what is used outside what the index sees.
    keep: Arc<salp_project_config::keep::KeepList>,
    /// Entity event names any project file uses; derived from `lightning`.
    entity_event_uses: Names,
    /// `identifier\0group` pairs transformations add; derived from `lightning`.
    component_group_uses: Names,
    /// Entity properties the latest transformed build outputs declare, fresh
    /// or stale: a stale one is not in `lightning` until the next build.
    built_entity_properties: Arc<crate::SortedNames>,
    /// The project's own translation keys no other file is known to use.
    unreferenced_translations: Arc<crate::SortedNames>,
    /// What a build may still add. Compared, because the names above stay
    /// equal when only this changes.
    unbuilt: Arc<crate::unbuilt::UnbuiltFiles>,
    /// Whether a build may add entity event uses; derived from `unbuilt`.
    event_uses_open: bool,
    /// Whether the project has scripts; derived from `known_files`.
    has_scripts: bool,
}

/// Language files other locales read: parsed `.lang` documents and the
/// source of each `languages.json` catalog, keyed by project-relative path.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub(crate) struct BedrockLanguageInputs {
    pub(crate) documents: BTreeMap<String, Arc<crate::LangDocument>>,
    pub(crate) catalogs: BTreeMap<String, salp_json::Revision>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Hash)]
pub(crate) struct FileIndexContribution {
    /// One entry per key, sorted by key.
    pub(crate) translations: Option<Arc<TranslationFile>>,
}

/// Files are ordered by locale and path. Search their existing key-sorted
/// entry indices without allocating another copy of the translation keys.
#[derive(Debug, Clone, Default, PartialEq, Eq, Hash)]
pub(crate) struct ProjectTranslations {
    files: Vec<Arc<TranslationFile>>,
    en_us_indices: Box<[u32]>,
}

impl ProjectTranslations {
    /// `files` in workspace order; empty files are dropped.
    pub(crate) fn new(files: impl IntoIterator<Item = Option<Arc<TranslationFile>>>) -> Self {
        let mut files = files
            .into_iter()
            .flatten()
            .filter(|file| !file.is_empty())
            .collect::<Vec<_>>();
        // Every entry of a file shares its locale and path.
        files.sort_by(|a, b| (&a.locale, &a.path).cmp(&(&b.locale, &b.path)));
        let en_us_indices: Box<[u32]> = files
            .iter()
            .enumerate()
            .filter(|(_, file)| file.locale.eq_ignore_ascii_case("en_US"))
            .map(|(index, _)| index as u32)
            .collect();
        Self {
            files,
            en_us_indices,
        }
    }

    fn matches(&self, key: &str) -> Vec<BedrockTranslationView<'_>> {
        self.files
            .iter()
            .filter_map(|file| file.find(key))
            .collect()
    }

    /// A key's text in the base locale (`en_US`), else its first locale.
    pub(crate) fn preferred(&self, key: &str) -> Option<String> {
        for &index in self.en_us_indices.iter() {
            if let Some(view) = self.files[index as usize].find(key) {
                return Some(view.value.to_owned());
            }
        }
        self.files
            .iter()
            .find_map(|file| file.find(key))
            .map(|view| view.value.to_owned())
    }

    pub(crate) fn entries(&self) -> impl Iterator<Item = BedrockTranslationView<'_>> {
        self.files.iter().flat_map(|file| file.iter())
    }
}

/// Shared parts of a [`BedrockProjectIndex`].
pub(crate) struct BedrockProjectIndexParts {
    pub(crate) settings: BedrockProjectSettings,
    pub(crate) pack_roots: PackRoots,
    pub(crate) known_files: Arc<BTreeSet<String>>,
    pub(crate) custom_components: Arc<BTreeMap<String, BTreeSet<String>>>,
    pub(crate) translations: Arc<ProjectTranslations>,
    pub(crate) languages: Arc<BedrockLanguageInputs>,
    pub(crate) lightning: Arc<LightningStore>,
    pub(crate) context: Arc<crate::BedrockSchemaContext>,
    pub(crate) keep: Arc<salp_project_config::keep::KeepList>,
    pub(crate) entity_event_uses: Names,
    pub(crate) component_group_uses: Names,
    pub(crate) built_entity_properties: Arc<crate::SortedNames>,
    pub(crate) unreferenced_translations: Arc<crate::SortedNames>,
    pub(crate) unbuilt: Arc<crate::unbuilt::UnbuiltFiles>,
    pub(crate) has_scripts: bool,
}

/// The index of no project, which cannot tell that a name does not exist.
impl Default for BedrockProjectIndex {
    fn default() -> Self {
        let mut index = Self::build(Default::default(), Vec::new());
        index.context = Arc::new((*index.context).clone().without_index());
        index.unbuilt = Arc::new(crate::unbuilt::UnbuiltFiles::new(
            &index.context,
            std::iter::empty(),
            std::iter::empty(),
        ));
        index.event_uses_open = true;
        index
    }
}

fn shared_eq<T: PartialEq + ?Sized>(left: &Arc<T>, right: &Arc<T>) -> bool {
    Arc::ptr_eq(left, right) || left == right
}

impl PartialEq for BedrockProjectIndex {
    fn eq(&self, other: &Self) -> bool {
        self.settings == other.settings
            && self.pack_roots == other.pack_roots
            && shared_eq(&self.known_files, &other.known_files)
            && shared_eq(&self.lightning, &other.lightning)
            && shared_eq(&self.custom_components, &other.custom_components)
            && shared_eq(&self.translations, &other.translations)
            && shared_eq(&self.languages, &other.languages)
            && shared_eq(&self.keep, &other.keep)
            && shared_eq(&self.unbuilt, &other.unbuilt)
            && shared_eq(
                &self.built_entity_properties,
                &other.built_entity_properties,
            )
            && shared_eq(
                &self.unreferenced_translations,
                &other.unreferenced_translations,
            )
    }
}
impl Eq for BedrockProjectIndex {}

/// A value in `file` that names the project file `path` by path.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PathOccurrence {
    pub file: String,
    /// The JSON pointer of the value; `""` in a command or script file.
    pub pointer: String,
    /// Source bytes of the value in a command or script file, when its
    /// spelling has no escapes.
    pub range: Option<std::ops::Range<usize>>,
    pub path: String,
}

impl BedrockProjectIndex {
    pub(crate) fn from_parts(parts: BedrockProjectIndexParts) -> Self {
        let BedrockProjectIndexParts {
            settings,
            pack_roots,
            known_files,
            custom_components,
            translations,
            languages,
            lightning,
            context,
            keep,
            entity_event_uses,
            component_group_uses,
            built_entity_properties,
            unreferenced_translations,
            unbuilt,
            has_scripts,
        } = parts;
        Self {
            event_uses_open: unbuilt.may_use(Some(crate::index_facts::EVENT_USE_KEYS)),
            unbuilt,
            settings,
            pack_roots,
            known_files,
            custom_components,
            translations,
            languages,
            lightning,
            context,
            keep,
            entity_event_uses,
            component_group_uses,
            built_entity_properties,
            unreferenced_translations,
            has_scripts,
        }
    }

    /// Whether any project file uses the entity event `name`: component and event
    /// triggers, `/event entity` and summon commands, `@s` animation strings,
    /// literal script `triggerEvent` calls, and events other files run on an
    /// entity they spawn (`id<event>`, `spawn_event`, herd events). Built
    /// once per revision.
    pub fn entity_event_use(&self, name: &str) -> Lookup {
        Lookup::new(self.entity_event_uses.contains(name), self.event_uses_open)
    }

    /// Whether a build may still add files of `kind`, or change what one
    /// says: then what those files lack is not known to be missing.
    pub fn may_change(&self, kind: &str) -> bool {
        self.unbuilt.has_kind(kind)
    }

    /// Whether a build may still change what the file at `path` says.
    pub fn may_change_file(&self, path: &str) -> bool {
        self.unbuilt.has_file(path)
    }

    /// Translation keys that are certainly the project's own and that no
    /// file but `.lang` files is known to use.
    pub fn unreferenced_translations(&self) -> &crate::SortedNames {
        &self.unreferenced_translations
    }

    /// Whether a transformation adds `group` to the entity `identifier`
    /// (or to an entity it cannot name). Built once per revision.
    pub fn transformation_adds_group(&self, identifier: &str, group: &str) -> Lookup {
        let mut key = String::with_capacity(identifier.len() + 1 + group.len());
        key.push_str(identifier);
        key.push('\0');
        key.push_str(group);
        Lookup::new(
            self.component_group_uses.contains(&key)
                || self.component_group_uses.contains(&key[identifier.len()..]),
            self.may_change("entity"),
        )
    }

    /// Whether the project has scripts, which can name events and files at
    /// runtime.
    pub fn has_scripts(&self) -> bool {
        self.has_scripts
    }

    /// Whether some entity declares the property `name`: a project entity
    /// (including what builds merge into one, also while that output is
    /// stale) or a vanilla one.
    pub fn declares_entity_property(&self, name: &str) -> Lookup {
        static VANILLA: OnceLock<crate::SortedNames> = OnceLock::new();
        let vanilla = catalog_values(&VANILLA, |catalog| {
            let values = catalog
                .resolve_schema("general/vanilla/entityProperty.json", None)
                .ok()
                .and_then(|schema| schema.string_values().ok())
                .unwrap_or_default();
            crate::SortedNames::new(values.iter().map(String::as_str))
        });
        let declared = vanilla.is_some_and(|values| values.contains(name))
            || self.built_entity_properties.contains(name)
            || self.lightning.names_in("entity", "property").contains(name);
        Lookup::new(declared, self.may_change("entity"))
    }

    /// The project path `uri` names: the longest suffix of its path the
    /// project holds.
    pub fn path_for_uri<'a>(&self, uri: &'a str) -> Option<&'a str> {
        let path = uri.split_once("://").map_or(uri, |(_, rest)| rest);
        let mut start = 0;
        while let Some(slash) = path[start..].find('/') {
            let candidate = &path[start..];
            if self.contains_file(candidate) {
                return Some(candidate);
            }
            start += slash + 1;
        }
        self.contains_file(&path[start..]).then_some(&path[start..])
    }

    /// What `salp.check.usedElsewhere` keeps from unused hints and lints.
    pub fn keep(&self) -> &salp_project_config::keep::KeepList {
        &self.keep
    }

    /// Project-relative paths of every project file, in path order.
    pub fn paths(&self) -> impl Iterator<Item = &str> {
        self.known_files.iter().map(String::as_str)
    }

    /// Whether the project contains `path`, after normalizing separators.
    pub fn contains_file(&self, path: &str) -> bool {
        self.known_files.contains(&normalize_slashes(path))
    }

    /// Parsed entries of the `.lang` file at `path`.
    pub fn language_document(&self, path: &str) -> Option<&Arc<crate::LangDocument>> {
        self.languages.documents.get(&normalize_slashes(path))
    }

    /// Source of the `languages.json` catalog at `path`.
    pub fn language_catalog(&self, path: &str) -> Option<&str> {
        self.languages
            .catalogs
            .get(&normalize_slashes(path))
            .map(AsRef::as_ref)
    }

    /// Fingerprint of what other files can reference: file paths, declared
    /// identifiers, events, component groups, custom components and
    /// translation keys and values, plus locale catalogs. Editing a file without changing any of these keeps
    /// the fingerprint, so other files' diagnostics need not be recomputed.
    pub fn declarations_fingerprint(&self) -> u64 {
        use std::hash::{Hash, Hasher};
        let mut hasher = std::collections::hash_map::DefaultHasher::new();
        for path in self.paths() {
            path.hash(&mut hasher);
        }
        let lightning = &self.lightning;
        for (_, entry) in lightning.entries() {
            entry.file_type.hash(&mut hasher);
            for (key, values) in entry.data_groups() {
                key.hash(&mut hasher);
                values.len().hash(&mut hasher);
                for value in values.iter() {
                    value.hash(&mut hasher);
                }
            }
        }
        self.custom_components.hash(&mut hasher);
        for entry in self.translations.entries() {
            entry.key.hash(&mut hasher);
            entry.path.hash(&mut hasher);
            entry.locale.hash(&mut hasher);
            entry.value.hash(&mut hasher);
        }
        for source in self.languages.catalogs.values() {
            source.hash(&mut hasher);
        }
        self.keep.hash(&mut hasher);
        // Cache values are sorted and distinct, so which transformation adds
        // which group is only in these pairs.
        self.component_group_uses.hash(&mut hasher);
        self.built_entity_properties.hash(&mut hasher);
        self.unreferenced_translations.hash(&mut hasher);
        self.unbuilt.hash(&mut hasher);
        hasher.finish()
    }

    /// Whether `other` declares exactly what this index does: everything
    /// [`Self::declarations_fingerprint`] covers, compared rather than hashed.
    /// Shared parts compare by identity first.
    pub fn same_declarations(&self, other: &Self) -> bool {
        let lightning = Arc::ptr_eq(&self.lightning, &other.lightning)
            || self.lightning.same_data(&other.lightning);
        let translations = Arc::ptr_eq(&self.translations, &other.translations)
            || self
                .translations
                .entries()
                .map(|entry| (entry.key, entry.path, entry.locale, entry.value))
                .eq(other
                    .translations
                    .entries()
                    .map(|entry| (entry.key, entry.path, entry.locale, entry.value)));
        self.settings == other.settings
            && self.pack_roots == other.pack_roots
            && shared_eq(&self.known_files, &other.known_files)
            && lightning
            && shared_eq(&self.custom_components, &other.custom_components)
            && translations
            && (Arc::ptr_eq(&self.languages, &other.languages)
                || self.languages.catalogs == other.languages.catalogs)
            && shared_eq(&self.keep, &other.keep)
            // Which transformation adds which group: not in the cache values.
            && self.component_group_uses == other.component_group_uses
            // Stale build outputs are not in the cache values.
            && shared_eq(&self.built_entity_properties, &other.built_entity_properties)
            // Uses are any text of a file, not only its cache values.
            && shared_eq(&self.unreferenced_translations, &other.unreferenced_translations)
            && shared_eq(&self.unbuilt, &other.unbuilt)
    }

    /// Identifiers each project file declares, as `(path, kind, identifier)`:
    /// `description.identifier` values (kind from the file's schema, such as
    /// `entity` or `item`), animation and animation controller keys, geometry
    /// identifiers, and `terrain_texture.json` short names.
    pub fn for_each_declared_identifier<'a>(
        &'a self,
        visit: impl FnMut(&'a str, &'a str, &'a str),
    ) {
        self.lightning.for_each_declared_identifier(visit);
    }

    /// Return every locale entry for a translation key, ordered by locale and
    /// then project-relative path. Duplicate definitions retain pack overlays.
    pub fn translation_matches(&self, key: &str) -> Vec<BedrockTranslationView<'_>> {
        self.translations.matches(key)
    }

    /// List every language file in project order, including empty files.
    pub fn language_files(&self) -> Vec<BedrockLanguageFile> {
        self.paths()
            .filter(|path| ends_with_ignore_ascii_case(path, ".lang"))
            .map(|path| BedrockLanguageFile {
                path: path.to_owned(),
                locale: lang_locale(path),
            })
            .collect()
    }

    pub fn pack_roots(&self) -> &PackRoots {
        &self.pack_roots
    }

    pub fn build(settings: BedrockProjectSettings, files: Vec<BedrockProjectFile>) -> Self {
        Self::build_with_roots(settings, files, PackRoots::default())
    }

    /// Materialize an immutable index, by the same rules as live sessions. Use [`crate::ProjectIndexSession`] when file bodies, feature
    /// groups or jigsaw packs are needed as well.
    pub fn build_with_roots(
        settings: BedrockProjectSettings,
        files: Vec<BedrockProjectFile>,
        pack_roots: PackRoots,
    ) -> Self {
        crate::ProjectIndexSession::from_files(settings, files, pack_roots).into_index()
    }

    /// Find project-relative paths whose lightning-cache values intersect `matches`.
    pub fn lightning_find(
        &self,
        file_type: &str,
        cache_key: &str,
        matches: &[String],
        fetch_all: bool,
    ) -> Vec<String> {
        self.lightning
            .find(file_type, cache_key, matches, fetch_all)
    }

    /// Aggregate lightning-cache data for a file type (optionally one path / key).
    ///
    /// When `cache_key` is `Some`, returns a single-key map; callers that want
    /// only the values can take `.get(cache_key)`.
    pub fn lightning_cache_data_for(
        &self,
        file_type: &str,
        file_path: Option<&str>,
        cache_key: Option<&str>,
    ) -> BTreeMap<String, Vec<String>> {
        self.lightning
            .cache_data_for(file_type, file_path, cache_key)
    }

    /// What the value at `pointer` in `path` names, when schema references give
    /// it a kind (an entity identifier, a geometry identifier, …). Values of
    /// different kinds never share a symbol, even when their text is the same.
    pub fn typed_symbol_at(&self, path: &str, pointer: &str) -> Option<TypedSymbol> {
        let entry = self.lightning.get(path)?;
        let tables = group_tables();
        entry
            .rows()
            .filter(|value| value.path == pointer)
            .find_map(|value| {
                let node = tables.lookup(&entry.file_type, value.cache_key)?;
                Some(TypedSymbol {
                    group: tables.group[node],
                    value: value.value.to_owned(),
                })
            })
    }

    /// Only rows in this file. The row number is valid until the file changes.
    pub fn lens_places(&self, path: &str, mut visit: impl FnMut(u32, &str, &str)) {
        let Some(entry) = self.lightning.get(path) else {
            return;
        };
        let tables = group_tables();
        for (i, row) in entry.rows().enumerate() {
            if row.cache_key == "identifier"
                && tables
                    .lookup(&entry.file_type, row.cache_key)
                    .is_some_and(|n| tables.declarations[n])
            {
                visit(i as u32, row.path, row.value);
            }
        }
    }

    pub fn lens_symbol(&self, path: &str, at: u32) -> Option<TypedSymbol> {
        let entry = self.lightning.get(path)?;
        let row = entry.row(at as usize)?;
        let tables = group_tables();
        let node = tables.lookup(&entry.file_type, row.cache_key)?;
        tables.declarations[node].then(|| TypedSymbol {
            group: tables.group[node],
            value: row.value.to_string(),
        })
    }

    /// A declaration also names its ownership siblings (for example an
    /// entity's client definition and spawn rules). Other declarations in
    /// the rename group, including overlays of the same kind, are not uses.
    pub fn lens_references(&self, path: &str, at: u32) -> Option<LensReferences<'_>> {
        if ends_with_ignore_ascii_case(path, ".mcfunction") {
            if at != 0 {
                return None;
            }
            let name = salp_language_analysis::function_name_from_path(path)?;
            let mut spans: BTreeSet<_> = self
                .lightning
                .rows_with_value("use:function", &name)
                .into_iter()
                .filter(|(file, _)| *file != path)
                .filter_map(|(file, usage)| usage.range.map(|range| (file, range.start, range.end)))
                .collect();
            let mut sites = BTreeSet::new();
            for (file, usage) in self.lightning.rows_with_value("functionPath", path) {
                if file == path {
                    continue;
                }
                match (self.file_type(file), usage.range) {
                    (Some("function"), Some(range)) => {
                        spans.insert((file, range.start, range.end));
                    }
                    (Some("functionTick"), _) => {
                        sites.insert((file, usage.path));
                    }
                    _ => {}
                }
            }
            return Some(LensReferences {
                value: name,
                sites,
                spans,
            });
        }
        let entry = self.lightning.get(path)?;
        let row = entry.row(at as usize)?;
        let tables = group_tables();
        let node = tables.lookup(&entry.file_type, row.cache_key)?;
        if row.cache_key != "identifier" || !tables.declarations[node] || self.may_change_file(path)
        {
            return None;
        }
        let siblings = tables.ownership_siblings(node);
        let mut spans = BTreeSet::new();
        let mut sites = BTreeSet::new();
        for &n in tables.nodes_in_group(tables.group[node]) {
            let i = n as usize;
            if tables.declarations[i] {
                if i == node || siblings.contains(&n) {
                    let key = format!("use:{}", tables.file_types[i]);
                    for (file, usage) in self.lightning.rows_with_value(&key, row.value) {
                        if let Some(range) = usage.range {
                            spans.insert((file, range.start, range.end));
                        }
                    }
                }
                if !siblings.contains(&n) {
                    continue;
                }
            }
            let kind = &tables.file_types[i];
            if self.may_change(kind) {
                return None;
            }
            self.collect_symbol_sites(i, row.value, &mut sites);
        }
        sites.retain(|&(file, _)| file != path);
        spans.retain(|&(file, _, _)| file != path);
        Some(LensReferences {
            value: row.value.to_owned(),
            sites,
            spans,
        })
    }

    pub fn lens_count(&self, path: &str, at: u32) -> Option<u32> {
        let refs = self.lens_references(path, at)?;
        Some(
            refs.sites
                .iter()
                .map(|s| s.0)
                .chain(refs.spans.iter().map(|s| s.0))
                .collect::<BTreeSet<_>>()
                .len() as u32,
        )
    }

    /// The file type the index classified `path` as.
    pub fn file_type(&self, path: &str) -> Option<&str> {
        self.lightning.get(path).map(|entry| &*entry.file_type)
    }

    /// Full controller IDs used by this controller's states. A file can
    /// contain multiple unrelated controllers, so restrict rows to this ID.
    pub fn animation_controller_children(&self, id: &str) -> BTreeSet<String> {
        let mut children = BTreeSet::new();
        for (_, entry) in
            self.lightning
                .entries_with_value("clientAnimationController", "identifier", id)
        {
            // A file of ordinary clip references needs no row walk at all.
            if !entry
                .data("animationReference")
                .is_some_and(|values| !values.with_prefix("controller.").is_empty())
            {
                continue;
            }
            children.extend(
                controller_references(entry, id)
                    .filter(|value| value.starts_with("controller."))
                    .map(str::to_owned),
            );
        }
        children
    }

    /// Controllers whose states start this controller by its full ID.
    pub fn animation_controller_parents(&self, id: &str) -> BTreeSet<String> {
        let mut parents = BTreeSet::new();
        for (_, entry) in
            self.lightning
                .entries_with_value("clientAnimationController", "animationReference", id)
        {
            for &row in entry.rows_with_value("animationReference", id) {
                if let Some(parent) = entry
                    .row(row as usize)
                    .and_then(|row| row.path.strip_prefix("/animation_controllers/"))
                    .and_then(|path| path.split_once('/'))
                {
                    parents.insert(salp_json::decode_pointer_segment(parent.0));
                }
            }
        }
        parents
    }

    /// Every string that reads or writes the Molang variable `name`, as
    /// `(path, JSON pointer)` pairs; `writes` keeps only the strings that
    /// write it.
    pub fn molang_variable_occurrences(&self, name: &str, writes: bool) -> Vec<(String, String)> {
        let key = if writes {
            "molangVariableDefinition"
        } else {
            "molangVariable"
        };
        self.rows_named(key, name)
    }

    /// Every string that reads the variable `name` of the entity owning it
    /// (`c.owning_entity->v.<name>`), as `(path, JSON pointer)` pairs.
    pub fn molang_owner_variable_occurrences(&self, name: &str) -> Vec<(String, String)> {
        self.rows_named("molangOwnerVariable", name)
    }

    /// The declarations of the variable `name` in client entities'
    /// `scripts.variables`, as `(path, JSON pointer)` pairs, whatever they
    /// declare: only a `"public"` one lets the attachables they hold read
    /// it, which the caller checks in the file.
    pub fn molang_variable_declarations(&self, name: &str) -> Vec<(String, String)> {
        self.rows_named("molangPublicVariable", name)
    }

    /// The `(path, JSON pointer)` of each `key` row of value `value`, sorted.
    fn rows_named(&self, key: &str, value: &str) -> Vec<(String, String)> {
        let occurrences: BTreeSet<(String, String)> = self
            .lightning
            .rows_with_value(key, value)
            .into_iter()
            .map(|(path, row)| (path.to_owned(), row.path.to_owned()))
            .collect();
        occurrences.into_iter().collect()
    }

    /// Every project location of `symbol`: declarations and references of
    /// the same kind, as `(path, JSON pointer)` pairs.
    pub fn typed_occurrences(&self, symbol: &TypedSymbol) -> Vec<(String, String)> {
        self.typed_references(symbol, true)
    }

    /// References of the same kind, optionally including declared identifiers.
    pub fn typed_references(
        &self,
        symbol: &TypedSymbol,
        include_declarations: bool,
    ) -> Vec<(String, String)> {
        let tables = group_tables();
        let mut occurrences = BTreeSet::new();
        for &node in tables.nodes_in_group(symbol.group) {
            if include_declarations || !tables.declarations[node as usize] {
                self.collect_symbol_sites(node as usize, &symbol.value, &mut occurrences);
            }
        }
        occurrences
            .into_iter()
            .map(|(path, pointer)| (path.to_owned(), pointer.to_owned()))
            .collect()
    }

    fn collect_symbol_sites<'a>(
        &'a self,
        node: usize,
        value: &str,
        sites: &mut BTreeSet<(&'a str, &'a str)>,
    ) {
        let tables = group_tables();
        let kind = &tables.file_types[node];
        let key = &tables.cache_keys[node];
        for (path, entry) in self.lightning.entries_with_value(kind, key, value) {
            for &row in entry.rows_with_value(key, value) {
                if let Some(row) = entry.row(row as usize) {
                    sites.insert((path, row.path));
                }
            }
        }
    }

    /// Where files name project files by path: the rows `wanted` accepts,
    /// given the naming file and the row, whose value is the named path.
    pub fn path_occurrences(
        &self,
        mut wanted: impl FnMut(&str, &crate::lightning_entry::Row<'_>) -> bool,
    ) -> Vec<PathOccurrence> {
        let mut occurrences = Vec::new();
        for (file, entry) in self.lightning.entries() {
            occurrences.extend(entry.rows().filter(|row| wanted(file, row)).map(|row| {
                PathOccurrence {
                    file: file.to_owned(),
                    pointer: row.path.to_owned(),
                    range: row.range,
                    path: row.value.to_owned(),
                }
            }));
        }
        occurrences
    }

    pub fn settings(&self) -> &BedrockProjectSettings {
        &self.settings
    }

    /// Return Script API modules whose experimental and BDS requirements match
    /// this project's settings. This keeps BDS-only modules out of regular
    /// projects while retaining the versioned module catalog shape.
    pub fn script_modules(&self) -> Vec<BedrockScriptModule> {
        bundled_script_modules()
            .iter()
            .filter(|module| script_module_requirements_match(&module.requires, &self.settings))
            .map(|module| BedrockScriptModule {
                module_name: module.module_name.clone(),
                definition: module.definition.clone(),
            })
            .collect()
    }

    /// Share an immutable snapshot of the existing project and lightning index.
    /// No schemas are generated. Validators and completion share a semantic
    /// context kept while its indexed facts remain unchanged.
    pub fn schema_context(&self) -> Arc<crate::BedrockSchemaContext> {
        Arc::clone(&self.context)
    }

    /// Overlay an already-indexed project document using its stored lightning
    /// entry, avoiding per-file memoization and re-extraction during
    /// parallel workspace sweeps.
    pub fn schema_context_for_indexed(
        &self,
        path: &str,
        format_version: Option<&str>,
    ) -> Arc<crate::BedrockSchemaContext> {
        let normalized = normalize_slashes(path);
        let entry = self
            .lightning
            .get(&normalized)
            .map(LightningFileEntry::schema_references);
        Arc::new(
            self.context
                .with_active_parts(normalized, format_version, entry),
        )
    }

    /// Overlay the active document. `document` is its parsed root when the
    /// caller holds one (possibly recovered while typing); otherwise the
    /// source is parsed once here.
    pub fn schema_context_for_active(
        &self,
        active: Option<&BedrockProjectFile>,
        document: Option<salp_json::JsonNode<'_>>,
    ) -> Arc<crate::BedrockSchemaContext> {
        let context = self.schema_context();
        let Some(active) = active else {
            return context;
        };
        let parsed;
        let root = match document {
            Some(root) => Some(root),
            None if !active.source.is_empty() => {
                parsed = salp_json::JsonDocument::parse(active.source.clone());
                parsed.is_tolerant().then(|| parsed.root()).flatten()
            }
            None => None,
        };
        let entry = root.and_then(|root| {
            let catalog = crate::index_facts::indexing_catalog()?;
            let file_type =
                catalog.classify_with_pack_roots(&active.path, &active.source, &self.pack_roots)?;
            lightning_entry_for_file(
                &active.path,
                &active.source,
                catalog,
                file_type,
                &self.pack_roots,
                &self.known_files,
                Some(root),
                None,
                &|node, source| {
                    let source = if node.is_none() {
                        source
                    } else {
                        salp_language_analysis::embedded_command_source(source).0
                    };
                    Arc::new(salp_language_analysis::CommandDocument::new(source))
                },
                None,
            )
        });
        let format_version = root
            .and_then(|root| root.get("format_version"))
            .and_then(salp_json::JsonNode::as_str);
        Arc::new(context.with_active_parts(
            active.path.clone(),
            format_version,
            entry.as_ref().map(|entry| entry.schema_references()),
        ))
    }

    pub fn custom_component_names(&self, kind: &str) -> Vec<String> {
        self.custom_components
            .get(kind)
            .into_iter()
            .flatten()
            .cloned()
            .collect()
    }
}

fn script_module_requirements_match(requires: &Value, settings: &BedrockProjectSettings) -> bool {
    let Some(requires) = requires.as_object() else {
        return true;
    };
    if requires
        .get("bdsProject")
        .and_then(Value::as_bool)
        .is_some_and(|required| settings.bds_project != Some(required))
    {
        return false;
    }
    requires
        .get("experimentalGameplay")
        .and_then(Value::as_array)
        .is_none_or(|flags| {
            flags.iter().all(|flag| {
                flag.as_str().is_some_and(|id| {
                    settings
                        .experimental_gameplay
                        .get(id)
                        .copied()
                        .unwrap_or(false)
                })
            })
        })
}

/// State references under one controller ID in a possibly shared file.
pub(crate) fn controller_references<'a>(
    entry: &'a LightningFileEntry,
    id: &str,
) -> impl Iterator<Item = &'a str> {
    let scope = format!(
        "/animation_controllers/{}",
        salp_json::escape_pointer_segment(id)
    );
    entry
        .rows_under("animationReference", &scope)
        .into_iter()
        .flatten()
        .filter_map(move |&row| entry.row(row as usize))
        .map(|row| row.value)
}

pub(crate) fn compiled_lightning(
    catalog: &BedrockCatalog,
    file_type: &str,
) -> Option<Arc<crate::lightning_cache::CompiledLightningInstructions>> {
    match catalog.lightning_cache_file(file_type) {
        Some(name) => load_compiled_lightning_instructions_or_report(name),
        None => load_compiled_lightning_instructions_or_report(&format!("{file_type}.json")),
    }
}

/// Keep catalog-derived values only after the bundle is available.
fn catalog_values<T>(
    slot: &'static OnceLock<T>,
    build: impl FnOnce(&BedrockCatalog) -> T,
) -> Option<&'static T> {
    if let Some(values) = slot.get() {
        return Some(values);
    }
    let catalog = crate::index_facts::indexing_catalog()?;
    Some(slot.get_or_init(|| build(catalog)))
}

/// Whether a host should load `path`'s bytes into the index: its extension
/// belongs to a file type whose lightning cache reads NBT (`nbt.values`).
/// Other binary assets stay path-only stubs.
pub fn indexes_binary_contents(path: &str) -> bool {
    static EXTENSIONS: OnceLock<Vec<String>> = OnceLock::new();
    let Some(extensions) = catalog_values(&EXTENSIONS, |catalog| {
        let mut extensions: Vec<String> = catalog
            .lightning_cache_files()
            .filter(|(file_type, _)| {
                compiled_lightning(catalog, file_type)
                    .is_some_and(|instructions| instructions.reads_nbt())
            })
            .flat_map(|(file_type, _)| catalog.file_extensions(file_type).to_vec())
            .map(|extension| extension.to_ascii_lowercase())
            .collect();
        extensions.sort();
        extensions.dedup();
        extensions
    }) else {
        return false;
    };
    let bytes = path.as_bytes();
    extensions.iter().any(|extension| {
        bytes.len() >= extension.len()
            && bytes[bytes.len() - extension.len()..].eq_ignore_ascii_case(extension.as_bytes())
    })
}

/// Extract a lightning-cache entry for one project file.
///
/// Binary asset stubs are kept in `known_files` for extension resolution. They
/// do not need cache entries; PackSpider classifies their member paths through
/// the same Bedrock catalog when it materializes a feature group.
#[allow(clippy::too_many_arguments)]
pub(crate) fn lightning_entry_for_file(
    path: &str,
    source: &salp_syntax::Revision,
    catalog: &BedrockCatalog,
    file_type: &'static str,
    pack_roots: &PackRoots,
    known_files: &BTreeSet<String>,
    parsed: Option<salp_json::JsonNode<'_>>,
    lang: Option<&crate::LangDocument>,
    commands: &dyn Fn(
        Option<salp_json::NodeId>,
        &str,
    ) -> Arc<salp_language_analysis::CommandDocument>,
    bytes: Option<&[u8]>,
) -> Option<LightningFileEntry> {
    if source.is_empty() && bytes.is_none() {
        return None;
    }
    let mut entry = crate::lightning_entry::EntryBuilder::default();
    // Values that are the file's text at their range point into it.
    entry.with_source(source);
    let mut schemas = BTreeMap::new();
    if let Some(instructions) = compiled_lightning(catalog, file_type) {
        let embedded = parsed.and_then(|_| catalog.embedded_languages(file_type).ok());
        schemas = crate::lightning_cache::extract_document_data(
            &instructions,
            parsed,
            embedded.as_ref(),
            lang,
            path,
            source,
            commands,
            pack_roots,
            known_files,
            &mut entry,
        );
        // A binary file's NBT, read only by file types with nbt.values rules.
        if let Some(bytes) = bytes.filter(|_| instructions.reads_nbt()) {
            if let Ok(document) = salp_bedrock_formats::NbtDocument::parse(bytes) {
                let root = document.root();
                let extract = |node, at: &[&'static str], entry: &mut _| {
                    crate::lightning_cache::extract_nbt_data(
                        &instructions,
                        node,
                        at,
                        path,
                        pack_roots,
                        known_files,
                        entry,
                    )
                };
                extract(root, &[], &mut entry);
                // A compressed structure keeps its `structure` compound
                // deflated; its rows read the same paths once inflated.
                if let Ok(Some(inflated)) = salp_bedrock_formats::inflate_structure_payload(root) {
                    if let Ok(inner) = salp_bedrock_formats::NbtDocument::parse(&inflated) {
                        extract(inner.root(), &["structure"], &mut entry);
                    }
                }
            }
        }
    }
    if let Some(value) = parsed {
        for declaration in catalog.schema_index_values(file_type, value) {
            entry.push_distinct(&declaration);
        }
        let transformed = match file_type {
            "ui" => salp_bedrock_catalog::is_transformed_ui(source),
            _ => salp_bedrock_catalog::is_transformed(source),
        };
        if transformed {
            entry.mark(salp_bedrock_catalog::TRANSFORMED_KEY);
        }
    }
    Some(entry.finish(file_type, schemas))
}

/// The rows of a JSON file after an edit of `old` made it `new`; see
/// [`Rules::change`](crate::lightning_cache::Rules::change). `held` are those
/// of `old`.
#[allow(clippy::too_many_arguments)]
pub(crate) fn edited_lightning_entry(
    path: &str,
    held: &LightningFileEntry,
    old: &salp_json::JsonDocument,
    new: &salp_json::JsonDocument,
    catalog: &BedrockCatalog,
    pack_roots: &PackRoots,
    known_files: &BTreeSet<String>,
    commands: &dyn Fn(
        Option<salp_json::NodeId>,
        &str,
    ) -> Arc<salp_language_analysis::CommandDocument>,
) -> Result<Option<LightningFileEntry>, ()> {
    if !old.is_tolerant() || !new.is_tolerant() {
        return Err(());
    }
    let change = old.revision().change_to(new.revision()).ok_or(())?;
    let (old, root) = (old.root().ok_or(())?, new.root().ok_or(())?);
    let kind = &*held.file_type;
    let transformed = match kind {
        "ui" => salp_bedrock_catalog::is_transformed_ui(new.source()),
        _ => salp_bedrock_catalog::is_transformed_revision(new.revision()),
    };
    let marked = held.data(salp_bedrock_catalog::TRANSFORMED_KEY).is_some();
    let instructions = compiled_lightning(catalog, kind).ok_or(())?;
    // Declarations can depend on any part of the file. They are few, and their
    // walk goes nowhere else.
    let declared = catalog.schema_index_values(kind, root);
    if transformed != marked {
        return Err(());
    }
    let embedded = catalog.embedded_languages(kind).ok();
    let rules = crate::lightning_cache::Rules {
        instructions: &instructions,
        embedded: embedded.as_ref(),
        file_path: path,
        commands,
        roots: pack_roots,
        known_files,
    };
    let edited = rules.change(held, old, root, change)?;
    // They come after the rows of rules, unless those have them already.
    let before = catalog.schema_index_values(kind, old);
    if declared != before || edited.is_some() {
        let entry = edited.as_ref().unwrap_or(held);
        let has = |entry: &LightningFileEntry, row: &salp_bedrock_catalog::SchemaIndexValue| {
            let mut at = entry.rows_for_key(&row.cache_key);
            at.any(|other| other.to_index_value() == *row)
        };
        // One that is gone may have had a row of its own.
        if !declared.iter().all(|row| has(entry, row))
            || before
                .iter()
                .any(|row| !declared.contains(row) && has(entry, row))
        {
            return Err(());
        }
    }
    Ok(edited)
}

/// Distinct indexed reference sites, ordered by file and JSON pointer.
pub struct LensReferences<'a> {
    pub value: String,
    pub sites: BTreeSet<(&'a str, &'a str)>,
    pub spans: BTreeSet<(&'a str, usize, usize)>,
}

/// A kind of named thing plus its name. `group` is an index into the bundled
/// symbol [`GroupTables`] (schema references ∪ PackSpider ownership).
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct TypedSymbol {
    pub group: u32,
    pub value: String,
}

/// Flat SoA for the bundled catalog's symbol graph (~80 `(file type, cache key)`
/// nodes). Process-static materialization of static catalog data — not a
/// hit-rate cache over a slow query.
///
/// Layout: nodes sorted by `(file_type, cache_key)` for binary search; parallel
/// `group` ids; CSR `group_nodes` for rename/find-refs; CSR `ownership_nodes`
/// for undirected PackSpider ownership siblings (reverse/transitive).
#[derive(Debug, Default, PartialEq, Serialize, Deserialize)]
pub(crate) struct GroupTables {
    file_types: Vec<Box<str>>,
    cache_keys: Vec<Box<str>>,
    declarations: Vec<bool>,
    group: Vec<u32>,
    group_offs: Vec<u32>,
    group_nodes: Vec<u32>,
    ownership_offs: Vec<u32>,
    ownership_nodes: Vec<u32>,
}

impl GroupTables {
    fn lookup(&self, file_type: &str, cache_key: &str) -> Option<usize> {
        let mut lo = 0;
        let mut hi = self.file_types.len();
        while lo < hi {
            let mid = lo + (hi - lo) / 2;
            match cmp_node(
                self.file_types[mid].as_ref(),
                self.cache_keys[mid].as_ref(),
                file_type,
                cache_key,
            ) {
                Ordering::Less => lo = mid + 1,
                Ordering::Greater => hi = mid,
                Ordering::Equal => return Some(mid),
            }
        }
        None
    }

    fn nodes_in_group(&self, group: u32) -> &[u32] {
        let start = *self.group_offs.get(group as usize).unwrap_or(&0);
        let end = *self.group_offs.get(group as usize + 1).unwrap_or(&start);
        self.group_nodes
            .get(start as usize..end as usize)
            .unwrap_or(&[])
    }

    fn ownership_siblings(&self, node: usize) -> &[u32] {
        let start = *self.ownership_offs.get(node).unwrap_or(&0);
        let end = *self.ownership_offs.get(node + 1).unwrap_or(&start);
        self.ownership_nodes
            .get(start as usize..end as usize)
            .unwrap_or(&[])
    }
}

fn cmp_node(ft_a: &str, key_a: &str, ft_b: &str, key_b: &str) -> Ordering {
    ft_a.cmp(ft_b).then_with(|| key_a.cmp(key_b))
}

/// The symbol groups `cargo bedrock-data` compiled into the installed bundle;
/// empty without Bedrock data.
fn group_tables() -> &'static GroupTables {
    static TABLES: std::sync::OnceLock<GroupTables> = std::sync::OnceLock::new();
    static EMPTY: GroupTables = GroupTables {
        file_types: Vec::new(),
        cache_keys: Vec::new(),
        declarations: Vec::new(),
        group: Vec::new(),
        group_offs: Vec::new(),
        group_nodes: Vec::new(),
        ownership_offs: Vec::new(),
        ownership_nodes: Vec::new(),
    };
    // Without data the groups are empty for now, and a later call retries.
    let Ok(data) = salp_bedrock_data::BedrockDataHandle::current() else {
        return &EMPTY;
    };
    TABLES.get_or_init(|| crate::compiled::decode(&data, crate::compiled::SYMBOL_GROUPS))
}

impl crate::compiled::Validate for GroupTables {
    /// Every node and group id within the tables, nodes sorted for binary
    /// search, and both CSRs well formed.
    fn validate(&self) -> Result<(), String> {
        let nodes = self.file_types.len();
        if self.cache_keys.len() != nodes
            || self.declarations.len() != nodes
            || self.group.len() != nodes
        {
            return Err("symbol groups: node columns differ in length".into());
        }
        let sorted = (1..nodes).all(|node| {
            cmp_node(
                &self.file_types[node - 1],
                &self.cache_keys[node - 1],
                &self.file_types[node],
                &self.cache_keys[node],
            ) == Ordering::Less
        });
        if !sorted {
            return Err("symbol groups: nodes out of order".into());
        }
        let csr = |offsets: &[u32], members: &[u32], rows: usize| {
            offsets.len() == rows + 1
                && offsets.first() == Some(&0)
                && offsets.is_sorted()
                && offsets
                    .last()
                    .is_some_and(|&last| last as usize == members.len())
                && members.iter().all(|&member| (member as usize) < nodes)
        };
        let groups = self.group_offs.len().saturating_sub(1);
        if !csr(&self.group_offs, &self.group_nodes, groups)
            || !self.group.iter().all(|&group| (group as usize) < groups)
        {
            return Err("symbol groups: invalid group table".into());
        }
        if !csr(&self.ownership_offs, &self.ownership_nodes, nodes) {
            return Err("symbol groups: invalid ownership table".into());
        }
        Ok(())
    }
}

#[cfg(any(test, feature = "compile"))]
/// `(file type, symbolKey)` to the `(file type, cache key)` it references.
pub(crate) type SymbolEdge = ((String, String), (String, String));

#[cfg(any(test, feature = "compile"))]
/// Groups of `(file type, cache key)` that name one symbol: the schema's
/// reference edges plus one-per-feature PackSpider ownership.
pub(crate) fn compile_group_tables(
    schema_edges: Vec<SymbolEdge>,
    instructions: &BTreeMap<String, crate::pack_spider::PackSpiderInstruction>,
) -> GroupTables {
    let ownership_edges = pack_spider_ownership_edges(instructions);
    // Preserve declaration roles before grouping erases edge direction.
    // Some targets supply suggestions from uses: event triggers suggest
    // event names, and a flipbook's atlas_tile names a terrain texture.
    let targets: BTreeSet<_> = schema_edges
        .iter()
        .map(|(_, target)| target)
        .filter(|(kind, key)| {
            !(crate::index_facts::EVENT_USE_KEYS.contains(&key.as_str())
                || kind == "flipbookTexture" && key == "texture")
        })
        .cloned()
        .collect();
    let mut rename_edges = schema_edges;
    rename_edges.extend(ownership_edges.iter().cloned());

    let (nodes, rename_of) = union_find_nodes(rename_edges);

    let mut order: Vec<usize> = (0..nodes.len()).collect();
    order.sort_by(|&a, &b| cmp_node(&nodes[a].0, &nodes[a].1, &nodes[b].0, &nodes[b].1));

    let mut file_types = Vec::with_capacity(order.len());
    let mut cache_keys = Vec::with_capacity(order.len());
    let mut declarations = Vec::with_capacity(order.len());
    let mut group = Vec::with_capacity(order.len());
    for &old in &order {
        file_types.push(nodes[old].0.clone().into_boxed_str());
        cache_keys.push(nodes[old].1.clone().into_boxed_str());
        declarations.push(
            targets.contains(&nodes[old])
                || nodes[old].1 == crate::pack_spider::declared_identifier_key(&nodes[old].0),
        );
        group.push(rename_of[old]);
    }

    let group_count = group.iter().copied().max().map_or(0, |g| g + 1);
    let mut group_bucket: Vec<Vec<u32>> = vec![Vec::new(); group_count as usize];
    for (sorted, &g) in group.iter().enumerate() {
        group_bucket[g as usize].push(sorted as u32);
    }
    let mut group_offs = Vec::with_capacity(group_count as usize + 1);
    let mut group_nodes = Vec::new();
    group_offs.push(0);
    for members in &group_bucket {
        group_nodes.extend(members);
        group_offs.push(group_nodes.len() as u32);
    }

    // Ownership components over the same sorted node ids (undirected).
    let mut ownership_parent: Vec<u32> = (0..file_types.len() as u32).collect();
    let find_root = |parent: &mut [u32], mut node: u32| {
        while parent[node as usize] != node {
            parent[node as usize] = parent[parent[node as usize] as usize];
            node = parent[node as usize];
        }
        node
    };
    for ((ft_a, key_a), (ft_b, key_b)) in &ownership_edges {
        let Some(a) = lookup_sorted(&file_types, &cache_keys, ft_a, key_a) else {
            continue;
        };
        let Some(b) = lookup_sorted(&file_types, &cache_keys, ft_b, key_b) else {
            continue;
        };
        let (a, b) = (
            find_root(&mut ownership_parent, a as u32),
            find_root(&mut ownership_parent, b as u32),
        );
        ownership_parent[a as usize] = b;
    }
    let mut ownership_comp = vec![0u32; file_types.len()];
    // Roots are node indices; number them densely in first-seen order.
    let mut remapped = vec![u32::MAX; file_types.len()];
    let mut next_comp = 0u32;
    for (node, comp) in ownership_comp.iter_mut().enumerate() {
        let root = find_root(&mut ownership_parent, node as u32) as usize;
        if remapped[root] == u32::MAX {
            remapped[root] = next_comp;
            next_comp += 1;
        }
        *comp = remapped[root];
    }
    let mut ownership_bucket: Vec<Vec<u32>> = vec![Vec::new(); next_comp as usize];
    for (node, &comp) in ownership_comp.iter().enumerate() {
        ownership_bucket[comp as usize].push(node as u32);
    }
    // Singleton components (no ownership edge) stay empty sibling lists.
    let mut has_ownership_edge = vec![false; next_comp as usize];
    for ((ft_a, key_a), (ft_b, key_b)) in &ownership_edges {
        if let Some(a) = lookup_sorted(&file_types, &cache_keys, ft_a, key_a) {
            has_ownership_edge[ownership_comp[a] as usize] = true;
        }
        if let Some(b) = lookup_sorted(&file_types, &cache_keys, ft_b, key_b) {
            has_ownership_edge[ownership_comp[b] as usize] = true;
        }
    }
    let mut ownership_offs = Vec::with_capacity(file_types.len() + 1);
    let mut ownership_nodes = Vec::new();
    ownership_offs.push(0);
    for (node, &comp) in ownership_comp.iter().enumerate() {
        let comp = comp as usize;
        if has_ownership_edge[comp] {
            for &member in &ownership_bucket[comp] {
                if member as usize != node {
                    ownership_nodes.push(member);
                }
            }
        }
        ownership_offs.push(ownership_nodes.len() as u32);
    }

    GroupTables {
        file_types,
        cache_keys,
        declarations,
        group,
        group_offs,
        group_nodes,
        ownership_offs,
        ownership_nodes,
    }
}

#[cfg(any(test, feature = "compile"))]
fn lookup_sorted(
    file_types: &[Box<str>],
    cache_keys: &[Box<str>],
    file_type: &str,
    cache_key: &str,
) -> Option<usize> {
    let mut lo = 0;
    let mut hi = file_types.len();
    while lo < hi {
        let mid = lo + (hi - lo) / 2;
        match cmp_node(
            file_types[mid].as_ref(),
            cache_keys[mid].as_ref(),
            file_type,
            cache_key,
        ) {
            Ordering::Less => lo = mid + 1,
            Ordering::Greater => hi = mid,
            Ordering::Equal => return Some(mid),
        }
    }
    None
}

#[cfg(any(test, feature = "compile"))]
/// Feature `connect` edges with `shouldFindMultiple: false`.
fn pack_spider_ownership_edges(
    instructions: &BTreeMap<String, crate::pack_spider::PackSpiderInstruction>,
) -> Vec<SymbolEdge> {
    let mut edges = Vec::new();
    for (file_type, instructions) in instructions {
        for connect in &instructions.connect {
            if connect.should_find_multiple != Some(false) {
                continue;
            }
            let source = (file_type.clone(), connect.matches.clone());
            for kind in connect.find.as_slice() {
                edges.push((source.clone(), (kind.clone(), connect.where_key.clone())));
            }
        }
    }
    edges
}

#[cfg(any(test, feature = "compile"))]
/// Union-find over string-pair nodes. Returns nodes in insertion order and a
/// parallel group id per node. The id map is build-only; queries use
/// [`GroupTables`].
fn union_find_nodes(
    edges: impl IntoIterator<Item = ((String, String), (String, String))>,
) -> (Vec<(String, String)>, Vec<u32>) {
    let mut nodes: Vec<(String, String)> = Vec::new();
    let mut ids: BTreeMap<(String, String), usize> = BTreeMap::new();
    let mut parent: Vec<usize> = Vec::new();
    let id = |node: (String, String),
              nodes: &mut Vec<(String, String)>,
              ids: &mut BTreeMap<(String, String), usize>,
              parent: &mut Vec<usize>|
     -> usize {
        *ids.entry(node.clone()).or_insert_with(|| {
            nodes.push(node);
            parent.push(parent.len());
            parent.len() - 1
        })
    };
    let root = |parent: &mut [usize], mut node: usize| -> usize {
        while parent[node] != node {
            parent[node] = parent[parent[node]];
            node = parent[node];
        }
        node
    };
    for (source, target) in edges {
        let source = id(source, &mut nodes, &mut ids, &mut parent);
        let target = id(target, &mut nodes, &mut ids, &mut parent);
        let (source, target) = (root(&mut parent, source), root(&mut parent, target));
        parent[source] = target;
    }
    let raw_groups: Vec<u32> = (0..nodes.len())
        .map(|node| root(&mut parent, node) as u32)
        .collect();
    // Compact group ids to 0..count so CSR offsets stay dense; roots are
    // node indices.
    let mut remap = vec![u32::MAX; raw_groups.len()];
    let mut next = 0u32;
    let groups = raw_groups
        .into_iter()
        .map(|g| {
            if remap[g as usize] == u32::MAX {
                remap[g as usize] = next;
                next += 1;
            }
            remap[g as usize]
        })
        .collect();
    (nodes, groups)
}

pub(crate) fn file_contribution(
    path: &str,
    document: Arc<crate::LangDocument>,
) -> FileIndexContribution {
    let mut contribution = FileIndexContribution::default();
    // Each key's last entry, in key order: the last of each run of the
    // document's key order, which keeps a key's entries in file order.
    let order = document.key_order();
    let key = |index: u32| document.entry(index as usize).key();
    let entries: Vec<u32> = order
        .iter()
        .enumerate()
        .filter(|&(at, &index)| {
            order
                .get(at + 1)
                .is_none_or(|&next| key(next) != key(index))
        })
        .map(|(_, &index)| index)
        .collect();
    if entries.is_empty() {
        return contribution;
    }
    contribution.translations = Some(Arc::new(TranslationFile {
        document,
        entries,
        path: normalize_slashes(path),
        locale: lang_locale(path),
    }));
    contribution
}

fn lang_locale(path: &str) -> String {
    normalize_slashes(path)
        .rsplit('/')
        .next()
        .and_then(|name| name.rsplit_once('.').map(|(stem, _)| stem))
        .unwrap_or("lang")
        .to_owned()
}

/// Script sources: every JavaScript and TypeScript extension, as
/// `salp_typescript::is_script` counts them, case-insensitively.
pub(crate) fn is_script_path(path: &str) -> bool {
    [".js", ".jsx", ".mjs", ".cjs", ".ts", ".tsx", ".mts", ".cts"]
        .iter()
        .any(|extension| ends_with_ignore_ascii_case(path, extension))
}

/// Scripts that run: [`is_script_path`] less declaration files. What can
/// name files and trigger events at runtime.
pub fn is_runtime_script(path: &str) -> bool {
    is_script_path(path)
        && ![".d.ts", ".d.mts", ".d.cts"]
            .iter()
            .any(|extension| ends_with_ignore_ascii_case(path, extension))
}

/// `path.to_ascii_lowercase().ends_with(suffix)` for a lowercase `suffix`,
/// without lowercasing a copy of the path.
pub(crate) fn ends_with_ignore_ascii_case(path: &str, suffix: &str) -> bool {
    path.len() >= suffix.len()
        && path.as_bytes()[path.len() - suffix.len()..].eq_ignore_ascii_case(suffix.as_bytes())
}

/// What a definition lookup reads: one project index's lightning, or a
/// project layered over a vanilla release (`crate::Layers`). Paths are the
/// reader's own: project-relative, or `__vanilla__/` answer paths.
pub(crate) trait DefinitionReader {
    fn entry(&self, path: &str) -> Option<&LightningFileEntry>;
    fn find(&self, kind: &str, key: &str, matches: &[String], all: bool) -> Vec<String>;
    /// Every value of `key` in files of `kind`.
    fn cache_values(&self, kind: &str, key: &str) -> Vec<String>;
    /// The file a path-backed reference in the file at `source` names.
    fn reference_path(
        &self,
        source: &str,
        spec: &salp_bedrock_catalog::ReferencePath,
        value: &str,
    ) -> Option<String>;
    /// Whether `path` is in the part of the packs a query `scope` searches
    /// from the file at `source`.
    fn in_scope(&self, source: &str, path: &str, scope: crate::QueryScope) -> bool;
}

/// A query scope over one set of packs under `roots`.
pub(crate) fn path_in_scope(
    roots: &PackRoots,
    source: &str,
    path: &str,
    scope: crate::QueryScope,
) -> bool {
    if scope == crate::QueryScope::Document && path != source {
        return false;
    }
    if scope == crate::QueryScope::Pack
        && !salp_bedrock_catalog::path_in_directory(
            path,
            &salp_bedrock_catalog::pack_texts_directory(source),
        )
    {
        return false;
    }
    salp_bedrock_catalog::query_pack_directory(roots, scope)
        .is_none_or(|directory| salp_bedrock_catalog::path_in_directory(path, &directory))
}

/// One project index, read through supplied lookup projections; callers
/// choose raw or derived texture data.
struct IndexDefinitions<'a> {
    lightning: &'a LightningStore,
    find: &'a DefinitionLookup<'a>,
    cache_values: &'a dyn Fn(&str, &str) -> Vec<String>,
    roots: &'a PackRoots,
    known_files: &'a BTreeSet<String>,
}

impl DefinitionReader for IndexDefinitions<'_> {
    fn entry(&self, path: &str) -> Option<&LightningFileEntry> {
        self.lightning.get(path)
    }
    fn find(&self, kind: &str, key: &str, matches: &[String], all: bool) -> Vec<String> {
        (self.find)(kind, key, matches, all)
    }
    fn cache_values(&self, kind: &str, key: &str) -> Vec<String> {
        (self.cache_values)(kind, key)
    }
    fn reference_path(
        &self,
        _source: &str,
        spec: &salp_bedrock_catalog::ReferencePath,
        value: &str,
    ) -> Option<String> {
        resolve_reference_path(spec, value, self.roots, self.known_files)
    }
    fn in_scope(&self, source: &str, path: &str, scope: crate::QueryScope) -> bool {
        path_in_scope(self.roots, source, path, scope)
    }
}

type DefinitionLookup<'a> = dyn Fn(&str, &str, &[String], bool) -> Vec<String> + 'a;

/// Resolve over one project index; see [`definitions_through`].
#[allow(clippy::too_many_arguments)]
pub(crate) fn definition_paths(
    lightning: &LightningStore,
    instance: Option<&Value>,
    source_path: &str,
    source_pointer: &str,
    find: &DefinitionLookup<'_>,
    cache_values: &dyn Fn(&str, &str) -> Vec<String>,
    roots: &PackRoots,
    known_files: &BTreeSet<String>,
) -> Vec<DefinitionTargetPath> {
    // Lightning keys stay project-relative; open documents may still arrive as
    // absolute paths. Prefer an exact hit, then the normalized pack-relative form.
    let relative_source =
        salp_bedrock_catalog::relative_project_path(source_path, known_files, roots);
    let source_path = if lightning.get(source_path).is_some() {
        source_path
    } else if lightning.get(&relative_source).is_some() {
        relative_source.as_str()
    } else {
        return Vec::new();
    };
    let reader = IndexDefinitions {
        lightning,
        find,
        cache_values,
        roots,
        known_files,
    };
    definitions_through(&reader, instance, source_path, source_pointer)
}

/// Targets of the reference at `source_pointer` in `source_path`, read
/// through `reader`: schema references resolve use-site links, PackSpider
/// `connect` resolves sibling files for the lightning value there.
pub(crate) fn definitions_through(
    reader: &dyn DefinitionReader,
    instance: Option<&Value>,
    source_path: &str,
    source_pointer: &str,
) -> Vec<DefinitionTargetPath> {
    let Some(source_entry) = reader.entry(source_path) else {
        return Vec::new();
    };
    let Some(catalog) = BedrockCatalog::bundled().ok() else {
        return Vec::new();
    };
    let mut targets = BTreeSet::new();
    // Schema references resolve use-site links. PackSpider `connect` resolves
    // sibling files for the lightning value under the cursor.
    if let Some(instance) = instance {
        let mut current = instance;
        let mut location = Vec::new();
        for part in source_pointer.trim_start_matches('/').split('/') {
            let name = part.replace("~1", "/").replace("~0", "~");
            let segment = if current.is_array() {
                let Ok(index) = name.parse::<usize>() else {
                    break;
                };
                salp_json::JsonPathSegment::ArrayIndex(index)
            } else {
                salp_json::JsonPathSegment::Property(name.clone())
            };
            let next = match &segment {
                salp_json::JsonPathSegment::ArrayIndex(index) => current.get(*index),
                salp_json::JsonPathSegment::Property(name) => current.get(name),
            };
            let Some(next) = next else {
                break;
            };
            location.push(segment);
            current = next;
        }
        let pointed = instance.pointer(source_pointer);
        let name = source_pointer
            .rsplit('/')
            .next()
            .map(salp_json::decode_pointer_segment);
        // A string value at this pointer may still be an object key (aliases).
        // Collect value references and property-name references separately.
        let mut lookups: Vec<(String, Vec<_>)> = Vec::new();
        if let Some(value) = pointed.and_then(Value::as_str) {
            lookups.push((
                value.to_owned(),
                catalog.reference_queries_at_location(&source_entry.file_type, &location, instance),
            ));
        }
        if let Some(name) = name.filter(|_| pointed.is_some()) {
            let queries = catalog.reference_queries_for_property_name(
                &source_entry.file_type,
                &location,
                instance,
            );
            if !queries.is_empty() {
                lookups.push((name, queries));
            }
        }
        for (value, queries) in lookups {
            for query in queries {
                if query.provider.is_some() {
                    continue;
                }
                if let Some(path) = &query.path {
                    if let Some(resolved) = reader.reference_path(source_path, path, &value) {
                        targets.insert(DefinitionTargetPath {
                            path: resolved,
                            direct: true,
                            pointer: None,
                            span: None,
                        });
                    }
                    continue;
                }
                if query.kind.is_empty() || query.key.is_empty() {
                    continue;
                }
                let value = query
                    .prefix
                    .as_deref()
                    .and_then(|prefix| value.strip_prefix(prefix))
                    .unwrap_or(value.as_str());
                let matches = if query.transform.is_some() {
                    reader
                        .cache_values(&query.kind, &query.key)
                        .into_iter()
                        .filter(|candidate| candidate.rsplit(['.', ':']).next() == Some(value))
                        .collect()
                } else {
                    vec![value.to_owned()]
                };
                for path in reader.find(&query.kind, &query.key, &matches, true) {
                    if !reader.in_scope(source_path, &path, query.scope) {
                        continue;
                    }
                    let Some(entry) = reader.entry(&path) else {
                        targets.insert(DefinitionTargetPath {
                            path,
                            direct: false,
                            pointer: None,
                            span: None,
                        });
                        continue;
                    };
                    // Keep provenance pointers even without character spans so
                    // analysis can highlight the defining object key.
                    let mut matched = false;
                    for row in entry.rows_for_key(&query.key) {
                        if matches.iter().all(|matched| matched != row.value) {
                            continue;
                        }
                        matched = true;
                        targets.insert(DefinitionTargetPath {
                            path: path.clone(),
                            direct: false,
                            pointer: Some(row.path.to_owned()),
                            span: row.range.as_ref().map(|range| (range.start, range.end)),
                        });
                    }
                    if !matched {
                        targets.insert(DefinitionTargetPath {
                            path,
                            direct: false,
                            pointer: None,
                            span: None,
                        });
                    }
                }
            }
        }
    }
    if let Some(instructions) =
        crate::pack_spider::instruction_for_file_type(&source_entry.file_type)
    {
        for source_value in source_entry
            .rows()
            .filter(|value| value.path == source_pointer)
        {
            let source_values = [source_value.value.to_owned()];
            for connect in &instructions.connect {
                if connect.matches != source_value.cache_key {
                    continue;
                }
                // One-to-one ownership is expanded undirected below so reverse
                // and transitive siblings match rename groups.
                if connect.should_find_multiple == Some(false) {
                    continue;
                }
                let fetch_all = connect.should_find_multiple.unwrap_or(true);
                for kind in connect.find.as_slice() {
                    for path in reader.find(kind, &connect.where_key, &source_values, fetch_all) {
                        if path != source_path {
                            targets.insert(DefinitionTargetPath {
                                path,
                                direct: false,
                                pointer: None,
                                span: None,
                            });
                        }
                    }
                }
            }
            let tables = group_tables();
            let Some(node) = tables.lookup(&source_entry.file_type, source_value.cache_key) else {
                continue;
            };
            for &sibling in tables.ownership_siblings(node) {
                let kind = tables.file_types[sibling as usize].as_ref();
                let key = tables.cache_keys[sibling as usize].as_ref();
                for path in reader.find(kind, key, &source_values, true) {
                    if path != source_path {
                        targets.insert(DefinitionTargetPath {
                            path,
                            direct: false,
                            pointer: None,
                            span: None,
                        });
                    }
                }
            }
        }
    }
    // A `connect` sibling names a whole file; where a reference already points
    // inside that file, the whole-file target would only add a second choice.
    let pointed: BTreeSet<String> = targets
        .iter()
        .filter(|target| target.pointer.is_some())
        .map(|target| target.path.clone())
        .collect();
    targets
        .into_iter()
        .filter(|target| target.pointer.is_some() || !pointed.contains(&target.path))
        .collect()
}

pub(crate) fn resolve_reference_path(
    spec: &salp_bedrock_catalog::ReferencePath,
    value: &str,
    roots: &salp_bedrock_catalog::PackRoots,
    known_files: &BTreeSet<String>,
) -> Option<String> {
    if let Some(path) =
        salp_bedrock_catalog::resolve_reference_path_files(spec, value, roots, known_files)
    {
        return Some(path);
    }
    // Layers retain the source pack's unresolved path when no layer has
    // an authored file. Only synthesize it after searching every pack.
    let relative = salp_bedrock_catalog::authored_path_relative(spec, value)?;
    for pack in spec.pack_types() {
        let Some(resolved) = roots.resolve(pack, &relative) else {
            continue;
        };
        if spec.extensions.is_empty() {
            return Some(resolved);
        }
        if let Some(path) = crate::lightning_cache::with_extension(
            &resolved,
            &spec.extensions,
            spec.fallback.as_deref().unwrap_or(""),
            known_files,
        ) {
            return Some(path);
        }
    }
    None
}

#[cfg(test)]
#[path = "project_index_tests.rs"]
mod tests;
