//! Declarative Salp schema extensions over immutable semantic project inputs.
//!
//! There are no generated schema documents or executable schema scripts.
//! Immutable authored schemas are projected on demand for completion and the
//! standard validator. Both projections query the same immutable reference snapshot.

mod paths;
mod projection;
mod transforms;
mod versions;

use paths::is_project;
pub use paths::{
    authored_path_relative, pack_texts_directory, path_in_directory, query_pack_directory,
    relative_project_path, resolve_reference_path_files,
};
#[cfg(any(test, feature = "compile"))]
pub(crate) use projection::{
    compose_requirements, project_validation_static, reads_context, validation_static,
};
pub(crate) use projection::{project_object, project_schema};
pub use transforms::{is_transformed, is_transformed_revision, is_transformed_ui, TRANSFORMED_KEY};
use versions::VersionRange;
pub(crate) use versions::{
    compare_versions, format_requirement, version_range_matches, DocumentVersion, FormatRequirement,
};

use std::borrow::Cow;
use std::collections::{BTreeMap, BTreeSet};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock, RwLock};
static NEXT_CONTEXT_ID: AtomicU64 = AtomicU64::new(1);

/// Validation-only keyword that replaces a checked reference's `enum`. Its
/// value is the [`IndexQuery`]; the validator reads the context's shared value
/// list instead of embedding a copy of every project identifier per schema node.
pub(crate) const REFERENCE_SET_KEYWORD: &str = "x-salp-reference-set";
/// Marks a string completion source whose values editor features read from
/// the context, so projections never copy them into an `enum`.
pub(crate) const COMPLETION_SET_KEYWORD: &str = "x-salp-completion-set";
/// Marks a schema for something Minecraft no longer accepts: any value fails.
/// A sibling `deprecationMessage` names the replacement.
pub(crate) const REMOVED_KEYWORD: &str = "x-salp-removed";
/// The lightning-cache key of the names a definition inherits from.
pub const PARENT_KEY: &str = "parentIdentifier";

use salp_json::{JsonPathSegment, JsonRead};
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};

use crate::{BedrockProjectSettings, BedrockSchemaError, PackRoots};
use crate::{Names, SchemaDocumentReferences, SchemaReferenceSource};

/// One answer the semantic context gave while a schema was projected. A result
/// derived from projections stays valid in another context that gives the same
/// answers, so caches can outlive context changes such as an edit.
#[derive(Debug, Clone)]
pub(crate) struct ContextRead {
    /// The serialized question, which identifies a read for deduplication.
    key: Arc<str>,
    read: Read,
}

/// The key of every [`Read::FormatVersion`].
pub(crate) const FORMAT_VERSION: &str = "formatVersion";

impl ContextRead {
    pub(crate) fn key(&self) -> &str {
        &self.key
    }
}

#[derive(Debug, Clone)]
enum Read {
    References(Box<IndexQuery>, Names),
    /// The files that define the names of a query, which descriptions show.
    ReferencePaths(Box<IndexQuery>, Names),
    /// A read of a reference to files in a pack, with the inventory and roots
    /// that alone decide it. They outlive most edits, so that comparing them
    /// saves listing every file again.
    InPack(Box<(Read, PackRoots)>, Arc<BTreeSet<String>>),
    /// The files a string completion source lists.
    CompletionSet(CompletionSource, Names),
    Completion(CompletionSource, Arc<Value>),
    /// The active document's parsed `format_version`, which a traversal
    /// compared with an `x-salp-requires` `formatVersion` bound.
    FormatVersion(DocumentVersion),
    /// The limits the active document declares beside its names of a kind and
    /// key.
    ValueSchemas(Box<(String, String)>, Option<Arc<BTreeMap<String, Value>>>),
    /// Whether the active document is of this kind.
    DocumentKind(Box<str>, bool),
    /// Generated values (UUIDs) are never reusable.
    Volatile,
}

thread_local! {
    static RECORDERS: std::cell::RefCell<Vec<Vec<ContextRead>>> = const { std::cell::RefCell::new(Vec::new()) };
}

/// Whether any `recording_reads` frame is active on this thread.
#[inline]
pub(crate) fn is_recording_reads() -> bool {
    RECORDERS.with(|recorders| !recorders.borrow().is_empty())
}

/// Note a read for every enclosing recording, including replayed cache hits.
pub(crate) fn record_reads(reads: &[ContextRead]) {
    if reads.is_empty() {
        return;
    }
    RECORDERS.with(|recorders| {
        for frame in recorders.borrow_mut().iter_mut() {
            frame.extend_from_slice(reads);
        }
    });
}

/// Run `f` and return every context read it made, directly or through caches.
pub(crate) fn recording_reads<T>(f: impl FnOnce() -> T) -> (T, Vec<ContextRead>) {
    // Pop this frame even if projection unwinds.
    struct Frame;
    impl Drop for Frame {
        fn drop(&mut self) {
            RECORDERS.with(|recorders| recorders.borrow_mut().pop());
        }
    }
    RECORDERS.with(|recorders| recorders.borrow_mut().push(Vec::new()));
    let frame = Frame;
    let value = f();
    let mut reads =
        RECORDERS.with(|recorders| std::mem::take(recorders.borrow_mut().last_mut().unwrap()));
    drop(frame);
    // Replayed cache hits repeat the same questions; one answer per question suffices.
    let mut seen = BTreeSet::new();
    reads.retain(|read| seen.insert(Arc::clone(&read.key)));
    (value, reads)
}

/// The value lists of one schema reference, for contexts with the same base
/// that give the same answers. It keeps its catalog's sources alive, so their
/// address stays unique.
#[derive(Debug, Clone)]
struct SchemaValues {
    catalog: Arc<dyn std::any::Any + Send + Sync>,
    reference: Box<str>,
    base: ProjectionBase,
    /// The [`BedrockSchemaContext::data`] `reads` were last checked for.
    data: (u64, u64),
    reads: Arc<[ContextRead]>,
    values: crate::SchemaReferenceValues,
}

/// Names worked out from the project's, which they follow: they stay as they
/// are while none of the tables they read changed.
#[derive(Debug, Clone)]
struct Derived {
    /// The [`BedrockSchemaContext::data`] `epochs` were last checked for.
    data: u64,
    /// See [`BedrockSchemaContext::epochs`].
    epochs: Box<[u64]>,
    names: Names,
}

/// By serialized query.
type DerivedNames = Arc<RwLock<BTreeMap<String, Derived>>>;

/// Queries for what a file names, such as an owner being typed, add up. Past
/// this many, those the last revision did not ask are dropped.
const MANY_DERIVED: usize = 256;

/// What projection reads from a context directly rather than through a
/// recorded query. Results projected under one base are reusable under an
/// equal one; settings compare by identity first.
/// Settings compare by an interned id, so checking a cached record's base
/// compares integers.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct ProjectionBase {
    indexed: bool,
    unbuilt: UnbuiltSources,
    build: BuildState,
    template: bool,
    active: bool,
    settings: u32,
}

/// Distinct project settings seen recently, with their ids, least recently
/// used first. Equal settings get one id while they stay listed; ids are
/// never reused, so an evicted entry only costs cached results a miss.
static SETTINGS: std::sync::LazyLock<Mutex<InternedSettings>> =
    std::sync::LazyLock::new(Default::default);
/// The last id given, and the listed settings with theirs.
type InternedSettings = (u32, Vec<(u32, Arc<BedrockProjectSettings>)>);
const MAX_INTERNED_SETTINGS: usize = 16;

const DEFAULT_SETTINGS_ID: u32 = 0;

fn settings_id(settings: &Arc<BedrockProjectSettings>) -> u32 {
    if **settings == BedrockProjectSettings::default() {
        return DEFAULT_SETTINGS_ID;
    }
    let mut interned = SETTINGS.lock().unwrap();
    let (next, list) = &mut *interned;
    if let Some(at) = list
        .iter()
        .rposition(|(_, known)| Arc::ptr_eq(known, settings) || **known == **settings)
    {
        let entry = list.remove(at);
        let id = entry.0;
        list.push(entry);
        return id;
    }
    *next += 1;
    let id = *next;
    if list.len() == MAX_INTERNED_SETTINGS {
        list.remove(0);
    }
    list.push((id, Arc::clone(settings)));
    id
}

/// The active document's path and `format_version`. Indexed names and their
/// constraints come from the file's lightning entry, not from copied JSON
/// subtrees.
#[derive(Debug, Clone, PartialEq)]
pub(crate) struct ActiveDocument {
    pub(crate) path: String,
}

/// A place in the active document, which says whose names fit there.
#[derive(Debug, Clone, Default)]
pub(crate) struct Place {
    /// The member of the file's top-level object it is below.
    definition: Option<String>,
    /// The string members of each object around it, from the root down. Those
    /// of its `description` are there as `description/identifier`.
    around: Vec<Vec<(String, String)>>,
}

impl Place {
    /// The value at `path` of `instance`, or the object whose keys are asked.
    pub(crate) fn of<'v, I: JsonRead<'v>>(path: &[JsonPathSegment], instance: Option<I>) -> Self {
        let mut node = instance;
        let around = path
            .iter()
            .map(|segment| {
                let mut strings = Vec::new();
                for (name, value) in node.into_iter().flat_map(JsonRead::entries) {
                    if let Some(text) = value.as_str() {
                        strings.push((name.to_owned(), text.to_owned()));
                    }
                    if name == "description" {
                        for (inner, value) in value.entries() {
                            if let Some(text) = value.as_str() {
                                strings.push((format!("{name}/{inner}"), text.to_owned()));
                            }
                        }
                    }
                }
                node = node.and_then(|node| match segment {
                    JsonPathSegment::Property(name) => node.get(name),
                    JsonPathSegment::ArrayIndex(index) => node.at(*index),
                });
                strings
            })
            .collect();
        Self {
            definition: path.get(1).and_then(|segment| match segment {
                JsonPathSegment::Property(name) => Some(name.clone()),
                JsonPathSegment::ArrayIndex(_) => None,
            }),
            around,
        }
    }

    /// Whose names `query` asks for here.
    fn owner(&self, query: &IndexQuery) -> Option<&str> {
        if query.used_by.is_some() {
            return self.definition.as_deref();
        }
        let (up, field) = query.owner.as_deref()?.split_once('/')?;
        let depth = self.around.len().checked_sub(up.parse().ok()?)?;
        let (_, owner) = self
            .around
            .get(depth)?
            .iter()
            .find(|(name, _)| name == field)?;
        Some(owner)
    }
}

/// The project's files that use a definition, such as the entities that run an
/// animation, and where each has the names of one query.
pub(crate) struct DefinitionUsers {
    users: BTreeMap<String, DefinitionUser>,
    /// The project files that have each name.
    names: Names,
    prefix: String,
    outside: OutsideNames,
}

#[derive(Default)]
struct DefinitionUser {
    /// The project files whose names are this user's.
    files: Vec<String>,
    /// Those it has from vanilla's definitions.
    vanilla: Vec<String>,
}

impl DefinitionUsers {
    /// The identifiers of the users that don't have `text`, sorted.
    pub(crate) fn lacking(&self, text: &str) -> Vec<&str> {
        if self.outside.contains(text) {
            return Vec::new();
        }
        let name = text.strip_prefix(&self.prefix).unwrap_or(text);
        let named: BTreeSet<&str> = self.names.paths(name).collect();
        self.users
            .iter()
            .filter(|(_, user)| {
                !user.files.iter().any(|file| named.contains(file.as_str()))
                    && !user.vanilla.iter().any(|known| known == name)
            })
            .map(|(identifier, _)| identifier.as_str())
            .collect()
    }
}

#[derive(Debug, Clone, Default)]
pub struct BedrockSchemaContext {
    pub(crate) id: u64,
    pub(crate) indexed: bool,
    pub(crate) unbuilt: UnbuiltSources,
    pub(crate) build: BuildState,
    /// The active document is a template no build output holds: what extends
    /// it defines the names it leaves out.
    pub(crate) template: bool,
    pub(crate) settings: Arc<BedrockProjectSettings>,
    /// Interned ID of [`Self::settings`], computed once per project snapshot so
    /// per-file contexts never contend on the global `SETTINGS` mutex.
    settings_id: u32,
    /// The project inventory's paths, shared because every active-document
    /// context repeats them.
    pub(crate) files: Arc<BTreeSet<String>>,
    pub(crate) roots: PackRoots,
    pub(crate) references: Option<Arc<dyn SchemaReferenceSource>>,
    /// Shared with the project index snapshot; active-document contexts must
    /// not clone the whole custom-component map.
    pub(crate) custom_components: Arc<BTreeMap<String, BTreeSet<String>>>,
    pub(crate) active: Option<Arc<ActiveDocument>>,
    /// The active document's parsed `format_version`, which
    /// `x-salp-requires` `formatVersion` bounds are checked against.
    /// Projection never reads it.
    document_version: DocumentVersion,
    pub(crate) active_entry: Option<Arc<SchemaDocumentReferences>>,
    /// Where suggestions are asked for, when names there have an owner.
    pub(crate) place: Option<Arc<Place>>,
    /// Which revision of the project's names `references` is.
    data: u64,
    // The rest is shared with the contexts of every active document and of
    // later revisions, each of which checks what it reads.
    queries: DerivedNames,
    /// The files each path reference lists. They are the same for every active
    /// document, and the first one to ask reads the inventory for all.
    path_values: FileLists,
    /// The file behind each value of [`Self::path_values`], shared alike.
    path_sources: FileLists,
    /// Defining paths this context narrowed or renamed.
    sources: DerivedNames,
    completions: Arc<RwLock<BTreeMap<String, Arc<Value>>>>,
    schema_values: Arc<RwLock<Vec<SchemaValues>>>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct IndexQuery {
    #[serde(default)]
    pub kind: String,
    #[serde(default)]
    pub key: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub provider: Option<Provider>,
    #[serde(default, skip_serializing_if = "is_project")]
    pub scope: QueryScope,
    #[serde(default, skip_serializing_if = "is_values")]
    pub output: QueryOutput,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub transform: Option<ValueTransform>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub prefix: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub check: Option<ReferenceCheck>,
    /// The `salp.check.definedElsewhere` list that holds such names from outside the project.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub declare: Option<String>,
    /// Where the file says whose name this is: `2/into` is the `into` of the
    /// object two levels up. Only names of the files of [`Self::kind`] with
    /// that `identifier` count, and an owner Salp doesn't know may have any.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub owner: Option<String>,
    /// Who has the name when this file says so by what uses its definitions,
    /// such as the client entities that run an animation.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub used_by: Option<UsedBy>,
    /// The identifier [`Self::owner`] led to, or the definition
    /// [`Self::used_by`] looks up the users of; no schema sets it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub owned_by: Option<String>,
    /// Asks which users of [`Self::owned_by`] lack this name instead; no
    /// schema sets it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub lacking: Option<String>,
    /// Open the project file this string names. `kind` and `key` stay empty.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub path: Option<ReferencePath>,
    /// Lightning-cache key of this value. References and rename group it with
    /// `kind`/`key`; it does not change the lookup.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub symbol_key: Option<String>,
}

/// The files that use the definition a value is in: the member of the file's
/// top-level object the value is below, `animations/<name>/…`.
#[derive(Debug, Clone, Default, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct UsedBy {
    pub kinds: Vec<String>,
    /// Lightning-cache key of the definitions those files use.
    pub key: String,
    /// Lightning-cache key by which they name the files that have the values,
    /// when they don't have them themselves: a client entity's geometries have
    /// its locators.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub through: Option<String>,
}

#[derive(Debug, Clone, Copy, Default, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum ReferencePathBase {
    #[default]
    Pack,
    /// Use transformer syntax: dot-relative paths start at the document.
    Document,
}

/// A project file named by a string, resolved from a pack root.
///
/// Like a lightning `kind`/`key` reference, a path reference both lists
/// completion values (from `directory`) and opens the file a value names.
#[derive(Debug, Clone, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ReferencePath {
    #[serde(default, skip_serializing_if = "is_pack_reference_base")]
    pub base: ReferencePathBase,
    /// Pack to search. Omit to search every configured pack root (language
    /// catalogs); a set pack matches `x-salp-completion` files.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pack: Option<String>,
    /// Pack directory whose files become completion values, and — when
    /// [`Self::output`] is [`FileOutput::Relative`] — the prefix joined onto
    /// the authored value before resolve (`functions` + `demo/start`).
    #[serde(default)]
    pub directory: String,
    /// Tried, in order, when the string has no extension. Each starts with `.`.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub extensions: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub fallback: Option<String>,
    /// Drop the file extension from completion values (`demo/start` vs
    /// `demo/start.mcfunction`). Defaults to false, matching `x-salp-completion`.
    #[serde(default, rename = "stripExtension")]
    pub strip_extension: bool,
    /// Shape of authored values. Defaults to [`FileOutput::Relative`].
    #[serde(default)]
    pub output: FileOutput,
}

impl ReferencePath {
    /// `text` with an extension where the listed values have none, or without
    /// the one they lack.
    pub(crate) fn respelled(&self, text: &str) -> Vec<String> {
        let mut extensions = self.extensions.iter();
        if self.strip_extension {
            extensions
                .find_map(|extension| strip_suffix_ignore_case(text, extension))
                .map(str::to_owned)
                .into_iter()
                .collect()
        } else {
            extensions
                .map(|extension| format!("{text}{extension}"))
                .collect()
        }
    }
}

fn is_pack_reference_base(base: &ReferencePathBase) -> bool {
    *base == ReferencePathBase::Pack
}

/// The key a reference read is recorded under: `q` and the serialized
/// query, whose remainder keys the context's value cache.
pub(crate) fn query_key(query: &IndexQuery) -> Arc<str> {
    format!(
        "q{}",
        serde_json::to_string(query).expect("typed query serializes")
    )
    .into()
}

/// Whether a path reference lists file stems as object keys, which validation
/// does not check.
fn names_property_files(query: &IndexQuery) -> bool {
    query
        .path
        .as_ref()
        .is_some_and(|path| matches!(path.output, FileOutput::Properties))
}

/// Sources whose content only a build turns into Bedrock files. The index does
/// not read them, so a name missing from it may be defined in one.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub(crate) struct UnbuiltSources {
    /// Scripts that write any number of files, anywhere in the project.
    generators: bool,
    yaml: bool,
    /// Blockbench projects, which hold geometry, animations and textures.
    models: bool,
}

/// Whether the project's files are what a build makes of them.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub enum BuildState {
    /// No build is known to match the files, as while someone is typing.
    #[default]
    Unknown,
    /// The project does not build, so a name a build may add can be missing.
    Failed,
    /// The files hold every output of the build: a missing name is missing.
    Complete,
}

/// The names of one kind that something outside the project defines.
#[derive(Debug, Clone)]
pub(crate) struct OutsideNames {
    settings: Arc<BedrockProjectSettings>,
    pub(crate) list: Option<String>,
    prefix: String,
    /// The kind is [`ReferenceCheck::Declared`].
    pub(crate) unseen: bool,
}

impl OutsideNames {
    pub(crate) fn contains(&self, text: &str) -> bool {
        let name = text.strip_prefix(&*self.prefix).unwrap_or(text);
        (self.unseen && name.starts_with("minecraft:"))
            || self
                .list
                .as_ref()
                .and_then(|list| self.settings.declared.get(list))
                .is_some_and(|patterns| {
                    patterns
                        .iter()
                        .any(|pattern| salp_project_config::keep::glob_matches(pattern, name))
                })
    }
}

/// Whether only a build turns the file at `path` into Bedrock files, so that
/// the index doesn't read what it defines.
pub fn is_unbuilt_source(path: &str) -> bool {
    let mut found = UnbuiltSources::default();
    found.note(path);
    found != UnbuiltSources::default()
}

impl UnbuiltSources {
    fn among(files: &BTreeSet<String>) -> Self {
        let mut found = Self::default();
        for path in files {
            found.note(path);
        }
        found
    }

    fn note(&mut self, path: &str) {
        // A project context visits every path. Reject common pack files
        // (.json, .mcfunction, .png, ...) before looking for a separator.
        match path.as_bytes().last() {
            Some(b's') => {
                self.generators |= [".gen.js", ".gen.mjs", ".gen.ts", ".gen.mts"]
                    .iter()
                    .any(|suffix| path.ends_with(suffix))
            }
            Some(b'l' | b'L') => {
                self.models |= path.ends_with(".bbmodel");
                self.yaml |= path.rsplit_once('.').is_some_and(|(_, ext)| is_yaml(ext));
            }
            _ => {}
        }
    }

    /// Whether one of them may define names of `kind`.
    fn may_define(self, kind: &str) -> bool {
        self.generators
            || self.yaml
            || (self.models && matches!(kind, "geometry" | "clientAnimation"))
    }

    /// Whether one of them may write a file `path` names. YAML files keep
    /// their names, so the index lists those.
    fn may_write(self, path: &ReferencePath) -> bool {
        self.generators || (self.models && path_in_directory(&path.directory, "textures"))
    }
}

fn strip_suffix_ignore_case<'a>(text: &'a str, suffix: &str) -> Option<&'a str> {
    let (stem, end) = text.split_at_checked(text.len().checked_sub(suffix.len())?)?;
    end.eq_ignore_ascii_case(suffix).then_some(stem)
}

fn is_yaml(extension: &str) -> bool {
    extension.eq_ignore_ascii_case("yaml") || extension.eq_ignore_ascii_case("yml")
}

/// `relative` below its subpack (`subpacks/<name>/…`), which mirrors its pack.
fn within_subpack(relative: &str) -> Option<&str> {
    let (_, path) = relative.strip_prefix("subpacks/")?.split_once('/')?;
    Some(path)
}

/// The name a build writes the source file `name` under: `.jsonc` becomes
/// `.json`, and YAML gains `.json`.
fn built_file_name(name: &str) -> Cow<'_, str> {
    match name.rsplit_once('.') {
        Some((stem, "jsonc")) => format!("{stem}.json").into(),
        Some((_, extension)) if is_yaml(extension) => format!("{name}.json").into(),
        _ => name.into(),
    }
}

pub(crate) fn reference_query_is_navigable(query: &IndexQuery) -> bool {
    query.path.is_some()
        || query.provider.is_some()
        || (!query.kind.is_empty() && !query.key.is_empty())
}

#[derive(Debug, Clone, Copy, Default, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum QueryScope {
    #[default]
    Project,
    Document,
    /// The `texts` directory beside the active file.
    Pack,
    /// Files under the resource pack root.
    ResourcePack,
    /// Files under the behavior pack root.
    BehaviorPack,
    /// Files under the skin pack root.
    SkinPack,
    /// Files under the world template root.
    WorldTemplate,
}

impl QueryScope {
    /// The pack a scope names, when it selects one pack's files.
    pub fn pack_type(self) -> Option<&'static str> {
        match self {
            Self::ResourcePack => Some("resourcePack"),
            Self::BehaviorPack => Some("behaviorPack"),
            Self::SkinPack => Some("skinPack"),
            Self::WorldTemplate => Some("worldTemplate"),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, Copy, Default, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum QueryOutput {
    #[default]
    Values,
    Properties,
}
fn is_values(value: &QueryOutput) -> bool {
    *value == QueryOutput::Values
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum ValueTransform {
    ShortName,
}
#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum ReferenceCheck {
    /// A name nothing defines is a mistake.
    Exists,
    /// Something Salp cannot see may define the name, so it is a warning.
    Declared,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(tag = "source", rename_all = "camelCase", deny_unknown_fields)]
enum CompletionSource {
    Files {
        #[serde(default)]
        pack: Option<String>,
        directory: String,
        extensions: Vec<String>,
        #[serde(default, rename = "stripExtension")]
        strip_extension: bool,
        #[serde(default)]
        output: FileOutput,
    },
    Template {
        parts: Vec<TemplatePart>,
        #[serde(default)]
        output: QueryOutput,
    },
    Uuid,
    FormatVersions,
    Provider {
        provider: Provider,
        #[serde(default)]
        kind: Option<String>,
    },
}

#[derive(Debug, Clone, Copy, Default, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum FileOutput {
    #[default]
    Relative,
    PackRelative,
    Name,
    StructureIdentifier,
    Properties,
}
#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(untagged)]
enum TemplatePart {
    Literal(String),
    Context(ContextPart),
}
#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct ContextPart {
    context: ContextValue,
}
#[derive(Debug, Clone, Copy, Deserialize, Serialize)]
enum ContextValue {
    #[serde(rename = "project.namespace")]
    Namespace,
    #[serde(rename = "file.stem")]
    Stem,
}
#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum Provider {
    CustomComponents,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct IndexDeclaration<'a> {
    /// Borrowed from the schema value it is read from.
    #[serde(borrow)]
    pub key: Cow<'a, str>,
    #[serde(borrow, default)]
    pub kind: Option<Cow<'a, str>>,
    #[serde(default)]
    pub scope: QueryScope,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct SchemaRequirements {
    #[serde(default)]
    target_version: Option<Value>,
    #[serde(default)]
    format_version: Option<Value>,
    #[serde(default)]
    experimental_gameplay: Vec<String>,
    #[serde(default)]
    bds_project: Option<bool>,
}

/// By serialized query.
type FileLists = Arc<Mutex<BTreeMap<String, Arc<OnceLock<Names>>>>>;

/// `values` as documents write the names of `query`.
fn written(query: &IndexQuery, mut values: Vec<String>) -> Names {
    for value in &mut values {
        if matches!(query.transform, Some(ValueTransform::ShortName)) {
            *value = value.rsplit(['.', ':']).next().unwrap_or(value).to_owned();
        }
        if let Some(prefix) = &query.prefix {
            *value = format!("{prefix}{value}");
        }
    }
    values.into_iter().collect()
}

/// The list of `key`, which the first document to ask makes for all.
fn file_list(lists: &FileLists, key: &str, make: impl FnOnce() -> Names) -> Names {
    let list = {
        let mut lists = lists.lock().unwrap();
        match lists.get(key) {
            Some(list) => Arc::clone(list),
            None => Arc::clone(lists.entry(key.to_owned()).or_default()),
        }
    };
    list.get_or_init(make).clone()
}

/// Where the names of a reference set are from, as menus show it. Shares the
/// index's paths; empty for sets without provenance.
#[derive(Debug, Clone, Default)]
pub(crate) struct ReferenceDescriptions {
    paths: Names,
    label: String,
    key_label: String,
    unit: String,
}

impl ReferenceDescriptions {
    pub(crate) fn get(&self, value: &str) -> Option<String> {
        self.describe(self.paths.paths(value))
    }

    fn describe<'p>(&self, mut defining: impl ExactSizeIterator<Item = &'p str>) -> Option<String> {
        match defining.len() {
            0 => None,
            1 => Some(crate::reference_presentation::format_identity_detail(
                &self.label,
                defining.next()?,
            )),
            files => Some(crate::reference_presentation::format_membership_detail(
                &self.key_label,
                files,
                &self.unit,
            )),
        }
    }
}

impl BedrockSchemaContext {
    /// Retain the semantic inputs for one indexed project snapshot. Even an
    /// empty snapshot is indexed: strict reference checks reject missing values.
    /// Use `Default` for standalone schemas without a project index.
    pub fn new(
        settings: BedrockProjectSettings,
        files: Arc<BTreeSet<String>>,
        roots: PackRoots,
        references: Option<Arc<dyn SchemaReferenceSource>>,
        custom_components: Arc<BTreeMap<String, BTreeSet<String>>>,
    ) -> Self {
        let settings = Arc::new(settings);
        let settings_id = settings_id(&settings);
        let id = NEXT_CONTEXT_ID.fetch_add(1, Ordering::Relaxed);
        Self {
            id,
            data: id,
            indexed: true,
            unbuilt: UnbuiltSources::among(&files),
            settings,
            settings_id,
            files,
            roots,
            references,
            custom_components,
            ..Default::default()
        }
    }

    /// This context after edits that added and removed no file. What was worked
    /// out from names that are still the same stays.
    pub fn with_references(
        &self,
        references: Option<Arc<dyn SchemaReferenceSource>>,
        custom_components: Arc<BTreeMap<String, BTreeSet<String>>>,
    ) -> Self {
        let id = NEXT_CONTEXT_ID.fetch_add(1, Ordering::Relaxed);
        for derived in [&self.queries, &self.sources] {
            let mut derived = derived.write().unwrap();
            if derived.len() > MANY_DERIVED {
                derived.retain(|_, held| held.data == self.data);
            }
        }
        let mut context = Self {
            id,
            data: id,
            references,
            ..self.clone()
        };
        if self.custom_components != custom_components {
            context.custom_components = custom_components;
            context.completions = Default::default();
        }
        context
    }

    /// The same inputs without a project index behind them, for a file outside
    /// any project or a project whose files are not read yet: a name missing
    /// here may still exist.
    pub fn without_index(self) -> Self {
        Self {
            id: NEXT_CONTEXT_ID.fetch_add(1, Ordering::Relaxed),
            indexed: false,
            queries: Default::default(),
            ..self
        }
    }

    /// The same inputs, whose files are `build`'s outputs.
    pub fn with_build(self, build: BuildState) -> Self {
        Self {
            id: NEXT_CONTEXT_ID.fetch_add(1, Ordering::Relaxed),
            build,
            ..self
        }
    }

    /// The same inputs, when some of the project's files are of types only its
    /// own loaders read.
    pub fn with_custom_sources(mut self, custom: bool) -> Self {
        self.id = NEXT_CONTEXT_ID.fetch_add(1, Ordering::Relaxed);
        // They may define anything, as generators may.
        self.unbuilt.generators |= custom;
        self
    }

    /// The same context for a template: see [`Self::template`].
    pub fn for_template(self) -> Self {
        Self {
            id: NEXT_CONTEXT_ID.fetch_add(1, Ordering::Relaxed),
            template: true,
            ..self
        }
    }

    /// Whether `document` may use `text` for `query`, whose sorted `values`
    /// this context holds.
    pub(crate) fn admits_reference(
        &self,
        query: &IndexQuery,
        values: &Names,
        text: Option<&str>,
        document: &salp_json::JsonDocument,
    ) -> bool {
        if text.is_some_and(|text| values.contains(text)) {
            return true;
        }
        text.is_some_and(|text| self.declares(query, text))
            || self.may_miss(query, values.is_empty(), Some(document))
    }

    /// Whether `text` is a name from outside the project: one `salp.check.definedElsewhere`
    /// lists, or a `minecraft:` name of a kind whose vanilla names Salp
    /// cannot list.
    fn declares(&self, query: &IndexQuery, text: &str) -> bool {
        self.outside_names(query).contains(text)
    }

    pub(crate) fn outside_names(&self, query: &IndexQuery) -> OutsideNames {
        OutsideNames {
            settings: Arc::clone(&self.settings),
            list: query.declare.clone(),
            prefix: query.prefix.clone().unwrap_or_default(),
            unseen: query.check == Some(ReferenceCheck::Declared),
        }
    }

    /// Whether the project may define names of `query` this context doesn't
    /// list; `empty` when it lists none.
    pub fn may_miss(
        &self,
        query: &IndexQuery,
        empty: bool,
        document: Option<&salp_json::JsonDocument>,
    ) -> bool {
        // Open files can supply names even before the project index is ready.
        if !self.indexed {
            return true;
        }
        if let Some(path) = &query.path {
            return self.build != BuildState::Complete && self.unbuilt.may_write(path);
        }
        // Without a finished build, names other files define are not all the
        // names there are. Nor are those of one owner its file may extend.
        if !empty && query.owned_by.is_none() && self.build != BuildState::Failed {
            return false;
        }
        match query.scope {
            QueryScope::Project => {
                let users = query.used_by.iter().flat_map(|used_by| &used_by.kinds);
                std::iter::once(&query.kind)
                    .chain(users)
                    .any(|kind| self.may_change(kind))
            }
            QueryScope::Document => {
                !self.recorded_document_kind(&query.kind)
                    || self.template
                    || (self.build != BuildState::Complete
                        && document.is_none_or(|document| is_transformed(document.source())))
            }
            _ => self.active.is_none(),
        }
    }

    /// Whether the files hold every output of a finished build.
    pub fn is_built(&self) -> bool {
        self.indexed && self.build == BuildState::Complete
    }

    /// Whether a build may still add files of `kind`, or change what one says.
    pub fn may_change(&self, kind: &str) -> bool {
        !self.indexed
            || (self.build != BuildState::Complete
                && (self.unbuilt.may_define(kind) || self.has_transformed(kind)))
    }

    /// Whether a build may add names to a project file of `kind`.
    fn has_transformed(&self, kind: &str) -> bool {
        let query = IndexQuery {
            kind: kind.to_owned(),
            key: TRANSFORMED_KEY.to_owned(),
            ..Default::default()
        };
        !self
            .recorded_reference_set_keyed(&query, &query_key(&query))
            .is_empty()
    }

    /// Replace project settings and refresh the interned [`ProjectionBase`] id.
    #[cfg(test)]
    pub(crate) fn with_settings(mut self, settings: BedrockProjectSettings) -> Self {
        let settings = Arc::new(settings);
        self.settings_id = settings_id(&settings);
        self.settings = settings;
        self
    }

    /// Overlay an active document's path, `format_version` and its
    /// already-extracted local values. Project-scoped reference facts retain
    /// their existing snapshot.
    pub fn with_active_parts(
        &self,
        path: String,
        format_version: Option<&str>,
        entry: Option<SchemaDocumentReferences>,
    ) -> Self {
        Self {
            id: NEXT_CONTEXT_ID.fetch_add(1, Ordering::Relaxed),
            active: Some(Arc::new(ActiveDocument { path })),
            document_version: DocumentVersion::parse(format_version),
            active_entry: entry.map(Arc::new),
            ..self.clone()
        }
    }

    /// Inputs projection reads directly rather than through a recorded query.
    pub(crate) fn projection_base(&self) -> ProjectionBase {
        ProjectionBase {
            indexed: self.indexed,
            unbuilt: self.unbuilt,
            build: self.build,
            template: self.template,
            active: self.active.is_some(),
            settings: self.settings_id,
        }
    }

    /// Whether this context gives every recorded answer again. Names answer
    /// with their epochs, so this costs a few lookups.
    pub(crate) fn answers_match(&self, reads: &[ContextRead]) -> bool {
        reads.iter().all(|read| self.answers(&read.key, &read.read))
    }

    /// Whether this context gives the answer `read` recorded under `key`.
    fn answers(&self, key: &str, read: &Read) -> bool {
        match read {
            Read::References(query, values) => {
                self.query_values_keyed(query, &key[1..]).same_names(values)
            }
            Read::ReferencePaths(query, paths) => {
                self.value_paths(query, &key[1..]).same_files(paths)
            }
            Read::InPack(inner, files) => {
                let (inner, roots) = &**inner;
                (Arc::ptr_eq(&self.files, files) && self.roots == *roots)
                    || self.answers(key, inner)
            }
            Read::CompletionSet(source, values) => {
                self.file_values(source, &key[1..]).same_names(values)
            }
            Read::Completion(source, value) => {
                let current = self.completion_value(source);
                Arc::ptr_eq(&current, value) || *current == **value
            }
            Read::FormatVersion(version) => *version == self.document_version,
            Read::ValueSchemas(query, schemas) => {
                let (kind, key) = &**query;
                self.value_schemas(kind, key) == schemas.as_deref()
            }
            Read::DocumentKind(kind, is_kind) => self.is_document_kind(kind) == *is_kind,
            Read::Volatile => false,
        }
    }

    /// `read`, which answers `query`, with what decides it alone if it does.
    fn read_of(&self, query: &IndexQuery, read: Read) -> Read {
        let in_pack = |spec: &ReferencePath| spec.base == ReferencePathBase::Pack;
        if query.path.as_ref().is_some_and(in_pack) {
            Read::InPack(
                Box::new((read, self.roots.clone())),
                Arc::clone(&self.files),
            )
        } else {
            read
        }
    }

    pub(crate) fn document_version(&self) -> DocumentVersion {
        self.document_version
    }

    pub(crate) fn with_document_version(&self, version: DocumentVersion) -> Self {
        Self {
            id: NEXT_CONTEXT_ID.fetch_add(1, Ordering::Relaxed),
            document_version: version,
            ..self.clone()
        }
    }

    /// This context for suggestions at `place`.
    pub(crate) fn at(&self, place: Place) -> Self {
        Self {
            id: NEXT_CONTEXT_ID.fetch_add(1, Ordering::Relaxed),
            place: Some(Arc::new(place)),
            ..self.clone()
        }
    }

    /// `query` for the names of the owner this context's place leads to, when
    /// Salp knows that owner.
    pub(crate) fn narrowed(&self, query: &IndexQuery) -> Option<IndexQuery> {
        self.owned_query(query, self.place.as_ref()?.owner(query)?)
    }

    /// Whether the active document's format version meets a schema's
    /// `requirement`, read by completion and hover traversals. Validators
    /// compare the validated document's own version instead. Only a bounded
    /// schema has one, so results that meet none stay shared across
    /// documents.
    pub(crate) fn admits_requirement(&self, requirement: FormatRequirement) -> bool {
        if is_recording_reads() {
            static KEY: std::sync::LazyLock<Arc<str>> =
                std::sync::LazyLock::new(|| Arc::from(FORMAT_VERSION));
            record_reads(&[ContextRead {
                key: Arc::clone(&KEY),
                read: Read::FormatVersion(self.document_version),
            }]);
        }
        requirement.admits_version(self.document_version)
    }

    /// Query retained reference inputs. Results are sorted and deduplicated.
    pub fn reference_values(&self, query: &IndexQuery) -> Vec<String> {
        self.recorded_reference_set(query).to_vec()
    }

    /// The patterns `salp.check.definedElsewhere` lists for `query`, if it lists any.
    fn declared(&self, query: &IndexQuery) -> Option<&BTreeSet<String>> {
        self.settings.declared.get(query.declare.as_ref()?)
    }

    /// `identifier` and what it inherits from, nearest first, such as the parent
    /// of `geometry.king:geometry.knight`. Names nobody defines are in it too.
    pub fn lineage(&self, kind: &str, identifier: &str) -> Vec<String> {
        let mut lineage = vec![identifier.to_owned()];
        let mut at = 0;
        while let Some(name) = lineage.get(at) {
            let parents = match self.defining(kind, name) {
                Some((references, _)) => references.parents(kind, name),
                None => vanilla_members(kind, name, PARENT_KEY).unwrap_or_default(),
            };
            for parent in parents {
                // Models may inherit from each other in a circle.
                if !lineage.contains(&parent) {
                    lineage.push(parent);
                }
            }
            at += 1;
        }
        lineage
    }

    /// The `key` values of `identifier` with those it inherits; `None` when
    /// neither the project nor vanilla defines it or one of its parents.
    pub fn members(&self, kind: &str, identifier: &str, key: &str) -> Option<Vec<String>> {
        let mut members = Vec::new();
        // One file may define several of them.
        let mut read = BTreeSet::new();
        for name in self.lineage(kind, identifier) {
            let Some((references, names)) = self.defining(kind, &name) else {
                members.extend(vanilla_members(kind, &name, key)?);
                continue;
            };
            for path in names.paths(&name) {
                if read.insert(path.to_owned()) {
                    members.extend(references.reference_values(kind, Some(path), key));
                }
            }
        }
        Some(members)
    }

    /// The project's references and identifiers of `kind`, when `identifier`
    /// is one of them.
    fn defining(
        &self,
        kind: &str,
        identifier: &str,
    ) -> Option<(&dyn SchemaReferenceSource, Names)> {
        let references = self.references.as_deref()?;
        let names = references.names(kind, "identifier");
        names.contains(identifier).then_some((references, names))
    }

    /// The names of `query` the users of `definition` have, or `None` when
    /// Salp knows no user or not all that belongs to one.
    fn users_members(
        &self,
        query: &IndexQuery,
        used_by: &UsedBy,
        definition: &str,
    ) -> Option<Vec<String>> {
        let references = self.references.as_ref()?;
        let mut names = Vec::new();
        let mut used = false;
        for kind in &used_by.kinds {
            let mut user = |values: &dyn Fn(&str) -> Vec<String>| {
                used = true;
                match &used_by.through {
                    Some(through) => {
                        let owners = values(through);
                        if owners.is_empty() {
                            return None;
                        }
                        for owner in owners {
                            names.extend(self.members(&query.kind, &owner, &query.key)?);
                        }
                    }
                    None if *kind == query.kind => names.extend(values(&query.key)),
                    None => {}
                }
                Some(())
            };
            for path in references.names(kind, &used_by.key).paths(definition) {
                user(&|key| references.reference_values(kind, Some(path), key))?;
            }
            let replaced = references.names(kind, "identifier");
            for (identifier, members) in vanilla_definitions(kind).into_iter().flatten() {
                let uses = members
                    .get(&used_by.key)
                    .is_some_and(|used| used.iter().any(|name| name == definition));
                if uses && !replaced.contains(identifier) {
                    user(&|key| members.get(key).cloned().unwrap_or_default())?;
                }
            }
        }
        used.then_some(names)
    }

    /// The project's users of the definition an owned `query` is for that don't
    /// have `text`, by identifier. Empty while a build may add names to them,
    /// and for a name from outside the project.
    pub(crate) fn users_lacking(&self, query: &IndexQuery, text: &str) -> Names {
        if query.used_by.is_none() {
            return Default::default();
        }
        self.recorded_reference_set(&IndexQuery {
            lacking: Some(text.to_owned()),
            ..query.clone()
        })
    }

    /// The project's users of the definition an owned `query` is for, or
    /// `None` when [`Self::users_lacking`] names none of them.
    pub(crate) fn users(&self, query: &IndexQuery) -> Option<DefinitionUsers> {
        let references = self.references.as_ref()?;
        let (used_by, definition) = (query.used_by.as_ref()?, query.owned_by.as_ref()?);
        if self.may_miss(query, true, None) {
            return None;
        }
        let owners = references.names(&query.kind, "identifier");
        // By identifier: a pack may define an entity once more for older versions
        // of the game, with fewer names, and an attachable may share the
        // identifier of the entity its item throws.
        let mut users: BTreeMap<String, DefinitionUser> = BTreeMap::new();
        for kind in &used_by.kinds {
            for path in references.names(kind, &used_by.key).paths(definition) {
                let values = |key: &str| references.reference_values(kind, Some(path), key);
                let identifier = values("identifier").into_iter().next();
                let user = users
                    .entry(identifier.unwrap_or_else(|| path.to_owned()))
                    .or_default();
                match &used_by.through {
                    None if *kind == query.kind => user.files.push(path.to_owned()),
                    None => {}
                    Some(through) => {
                        for owner in values(through) {
                            for owner in self.lineage(&query.kind, &owner) {
                                let files = owners.paths(&owner);
                                if files.len() == 0 {
                                    user.vanilla.extend(
                                        vanilla_members(&query.kind, &owner, &query.key)
                                            .unwrap_or_default(),
                                    );
                                }
                                user.files.extend(files.map(str::to_owned));
                            }
                        }
                    }
                }
            }
        }
        Some(DefinitionUsers {
            users,
            names: references.names(&query.kind, &query.key),
            prefix: query.prefix.clone().unwrap_or_default(),
            outside: self.outside_names(query),
        })
    }

    /// The project files whose names an owned `query` lists, or `None` when it
    /// lists every file's.
    fn owner_paths(&self, query: &IndexQuery) -> Option<Vec<String>> {
        let owner = query.owned_by.as_ref()?;
        let references = self.references.as_ref()?;
        let defining = |name: &str| {
            let names = references.names(&query.kind, "identifier");
            let lineage = self.lineage(&query.kind, name);
            let paths = lineage.iter().flat_map(|name| names.paths(name));
            paths.map(str::to_owned).collect::<Vec<_>>()
        };
        let Some(used_by) = &query.used_by else {
            return Some(defining(owner));
        };
        let mut owners = Vec::new();
        for kind in &used_by.kinds {
            for path in references.names(kind, &used_by.key).paths(owner) {
                match &used_by.through {
                    Some(through) => {
                        for name in references.reference_values(kind, Some(path), through) {
                            owners.extend(defining(&name));
                        }
                    }
                    None if *kind == query.kind => owners.push(path.to_owned()),
                    None => {}
                }
            }
        }
        Some(owners)
    }

    /// `query` for the names of `owner`, or of the users of the definition
    /// `owner`, or `None` when neither the project nor Salp's vanilla data
    /// knows it.
    pub(crate) fn owned_query(&self, query: &IndexQuery, owner: &str) -> Option<IndexQuery> {
        // `minecraft:zombie<minecraft:as_baby>` also names a spawn event.
        let owner = if query.used_by.is_some() {
            owner.to_owned()
        } else {
            let owner = owner.split('<').next().unwrap_or(owner);
            if owner.contains(':') || query.kind != "entity" {
                owner.to_owned()
            } else {
                format!("minecraft:{owner}")
            }
        };
        let owned = |key: &str| IndexQuery {
            key: key.to_owned(),
            owned_by: Some(owner.clone()),
            ..query.clone()
        };
        let known = owned("identifier");
        let known = self.recorded_reference_set(&known);
        (!known.is_empty()).then(|| owned(&query.key))
    }

    /// [`Self::reference_values`] without the copy, for membership tests.
    pub fn shared_reference_values(&self, query: &IndexQuery) -> Names {
        // Plain project-scope queries already come from the shared reference
        // source. When no read recorder is active (such as mcfunction
        // validation), read them directly without serializing a cache key or
        // cloning the query.
        if !is_recording_reads() && query.lacking.is_none() && query.owned_by.is_none() {
            if let Some(names) = self.plain_names(query) {
                return names;
            }
        }
        self.recorded_reference_set(query)
    }

    /// The names of `query` when it asks for all of the project's as they are.
    fn plain_names(&self, query: &IndexQuery) -> Option<Names> {
        let plain = query.path.is_none()
            && query.scope == QueryScope::Project
            && query.transform.is_none()
            && query.prefix.is_none()
            && query.owner.is_none()
            && self.declared(query).is_none();
        plain.then(|| self.project_names(&query.kind, &query.key))
    }

    fn project_names(&self, kind: &str, key: &str) -> Names {
        self.references
            .as_ref()
            .map_or_else(Default::default, |references| references.names(kind, key))
    }

    /// The epochs of every table of the project the answer to `query` reads:
    /// it stays the same as long as they do.
    fn epochs(&self, query: &IndexQuery) -> Box<[u64]> {
        let mut epochs = Vec::new();
        let mut read = |kind: &str, key: &str| {
            epochs.push(self.project_names(kind, key).files_epoch());
        };
        if query.path.is_some() {
            return Default::default();
        }
        read(&query.kind, &query.key);
        if query.owned_by.is_some() {
            read(&query.kind, "identifier");
            if let Some(used_by) = &query.used_by {
                read(&query.kind, TRANSFORMED_KEY);
                for kind in &used_by.kinds {
                    for key in [&*used_by.key, &*query.key, "identifier", TRANSFORMED_KEY] {
                        read(kind, key);
                    }
                    if let Some(through) = &used_by.through {
                        read(kind, through);
                    }
                }
            }
            if let Some(references) = &self.references {
                epochs.push(references.inheritance(&query.kind));
            }
        }
        epochs.into()
    }

    /// What `make` works out for `query`, whose serialized form is `key`,
    /// unless `held` has it from the same tables.
    fn derived(
        &self,
        held: &DerivedNames,
        query: &IndexQuery,
        key: &str,
        make: impl FnOnce() -> Names,
    ) -> Names {
        let document = |path: &ReferencePath| path.base == ReferencePathBase::Document;
        let key = if query.scope == QueryScope::Pack || query.path.as_ref().is_some_and(document) {
            let active = self.active.as_ref().map_or("", |active| &active.path);
            Cow::Owned(format!("{key}\n{active}"))
        } else {
            Cow::Borrowed(key)
        };
        if let Some(held) = held.read().unwrap().get(&*key) {
            if held.data == self.data {
                return held.names.clone();
            }
        }
        let epochs = self.epochs(query);
        if let Some(held) = held.write().unwrap().get_mut(&*key) {
            if held.epochs == epochs {
                held.data = self.data;
                return held.names.clone();
            }
        }
        let names = make();
        let derived = Derived {
            data: self.data,
            epochs,
            names: names.clone(),
        };
        held.write().unwrap().insert(key.into_owned(), derived);
        names
    }

    pub(crate) fn recorded_reference_set(&self, query: &IndexQuery) -> Names {
        self.recorded_reference_set_keyed(query, &query_key(query))
    }

    /// [`Self::recorded_reference_set`] with the query's [`query_key`], which
    /// validators compute once per reference keyword.
    pub(crate) fn recorded_reference_set_keyed(&self, query: &IndexQuery, key: &Arc<str>) -> Names {
        let values = self.query_values_keyed(query, &key[1..]);
        if is_recording_reads() {
            let read = Read::References(Box::new(query.clone()), values.clone());
            record_reads(&[ContextRead {
                key: Arc::clone(key),
                read: self.read_of(query, read),
            }]);
        }
        values
    }

    /// Display descriptions for members of a reference set, each written when
    /// it is asked for: a menu shows a page of a set that can name every file.
    /// Unique values use `Label · path`; shared memberships use
    /// `Family · N behaviors`. Keys match [`Self::recorded_reference_set`].
    pub(crate) fn reference_set_descriptions(
        &self,
        query: &IndexQuery,
        label_for: &dyn Fn(&str) -> String,
        unit_for: &dyn Fn(&str) -> String,
    ) -> ReferenceDescriptions {
        if query.provider.is_some()
            || (query.path.is_none() && (query.kind.is_empty() || query.key.is_empty()))
        {
            return ReferenceDescriptions::default();
        }
        ReferenceDescriptions {
            paths: self.recorded_value_paths(query),
            label: if query.kind.is_empty() {
                "File".to_owned()
            } else {
                label_for(&query.kind)
            },
            key_label: crate::reference_presentation::humanize_cache_key(&query.key),
            unit: unit_for(&query.kind),
        }
    }

    /// The files that define each name of `query`, as a recorded read: a file
    /// can move without changing any name.
    fn recorded_value_paths(&self, query: &IndexQuery) -> Names {
        let key = query_key(query);
        let paths = self.value_paths(query, &key[1..]);
        if is_recording_reads() {
            let read = Read::ReferencePaths(Box::new(query.clone()), paths.clone());
            record_reads(&[ContextRead {
                key: format!("p{}", &key[1..]).into(),
                read: self.read_of(query, read),
            }]);
        }
        paths
    }

    /// The files that define each name of `query`, whose serialized form is
    /// `key`.
    fn value_paths(&self, query: &IndexQuery, key: &str) -> Names {
        if query.path.is_none()
            && query.scope == QueryScope::Project
            && query.owned_by.is_none()
            && query.transform.is_none()
            && query.prefix.is_none()
        {
            return self.project_names(&query.kind, &query.key);
        }
        if let Some(spec) = &query.path {
            let make = || self.file_value_paths(query, key, spec);
            return match spec.base {
                ReferencePathBase::Pack => file_list(&self.path_sources, key, make),
                ReferencePathBase::Document => self.derived(&self.sources, query, key, make),
            };
        }
        if query.scope == QueryScope::Document {
            let active = self.active.as_ref().map(|active| &active.path);
            return active.map_or_else(Default::default, |path| {
                let values = self.query_values_keyed(query, key);
                let values = values.iter();
                Names::with_paths(values.map(|value| (value.to_owned(), vec![path.clone()])))
            });
        }
        self.derived(&self.sources, query, key, || {
            let directory = match query.scope {
                QueryScope::Project => None,
                QueryScope::Pack => self.active_pack_texts_directory(),
                other => query_pack_directory(&self.roots, other),
            };
            self.project_paths_within(query, directory.as_deref())
        })
    }

    /// The file each value of a path reference names.
    fn file_value_paths(&self, query: &IndexQuery, key: &str, spec: &ReferencePath) -> Names {
        let values = self.query_values_keyed(query, key);
        Names::with_paths(values.iter().filter_map(|value| {
            let path = self.resolve_file_reference(spec, value)?;
            Some((value.to_owned(), vec![path]))
        }))
    }

    /// The files below `directory` that define each name of `query`, by the
    /// name as documents write it.
    fn project_paths_within(&self, query: &IndexQuery, directory: Option<&str>) -> Names {
        let mut found = BTreeMap::new();
        let owners = self.owner_paths(query);
        for (raw, defining) in self.project_names(&query.kind, &query.key).entries() {
            let defining: Vec<String> = defining
                .filter(|path| {
                    directory.is_none_or(|directory| path_in_directory(path, directory))
                        && owners
                            .as_ref()
                            .is_none_or(|owners| owners.iter().any(|owner| owner == path))
                })
                .map(str::to_owned)
                .collect();
            if defining.is_empty() {
                continue;
            }
            let mut value = raw.to_owned();
            if matches!(query.transform, Some(ValueTransform::ShortName)) {
                value = value.rsplit(['.', ':']).next().unwrap_or(&value).to_owned();
            }
            if let Some(prefix) = &query.prefix {
                value = format!("{prefix}{value}");
            }
            found.entry(value).or_insert(defining);
        }
        Names::with_paths(found)
    }

    fn active_workspace_path(&self) -> Option<String> {
        let active = &self.active.as_ref()?.path;
        Some(relative_project_path(active, &self.files, &self.roots))
    }

    fn resolve_file_reference(&self, spec: &ReferencePath, value: &str) -> Option<String> {
        if spec.base == ReferencePathBase::Pack {
            return resolve_reference_path_files(spec, value, &self.roots, &self.files);
        }
        let source = self.active_workspace_path()?;
        let target = salp_project_config::extension::resolve_transformer_path(
            camino::Utf8Path::new(&source),
            value,
        )?;
        let target = target.as_str();
        (spec.matches_document_file(target) && self.files.contains(target))
            .then(|| target.to_owned())
    }

    /// Project files that define `value` for a project-scoped lookup, in path
    /// order. `value` is as authored in the document: it carries the query's
    /// `prefix` and `transform`. Path references resolve against known project
    /// files under the query's pack root.
    pub(crate) fn defining_paths(&self, query: &IndexQuery, value: &str) -> Vec<String> {
        if query.provider.is_some() || query.scope != QueryScope::Project {
            return Vec::new();
        }
        if let Some(spec) = &query.path {
            return self
                .resolve_file_reference(spec, value)
                .into_iter()
                .collect();
        }
        if query.kind.is_empty() || query.key.is_empty() {
            return Vec::new();
        }
        let value = match query.prefix.as_deref() {
            Some(prefix) => match value.strip_prefix(prefix) {
                Some(value) => value,
                None => return Vec::new(),
            },
            None => value,
        };
        let names = self.project_names(&query.kind, &query.key);
        if matches!(query.transform, Some(ValueTransform::ShortName)) {
            let mut found: Vec<String> = Vec::new();
            for (raw, defining) in names.entries() {
                if raw.rsplit(['.', ':']).next() == Some(value) {
                    for path in defining {
                        if !found.iter().any(|known| known == path) {
                            found.push(path.to_owned());
                        }
                    }
                }
            }
            found
        } else {
            names.paths(value).map(str::to_owned).collect()
        }
    }

    /// The limits the active document of `kind` declares beside its `key` names.
    fn value_schemas(&self, kind: &str, key: &str) -> Option<&BTreeMap<String, Value>> {
        let entry = self.active_entry.as_ref()?;
        entry.schemas.get(key).filter(|_| entry.kind == kind)
    }

    /// [`Self::value_schemas`] for `query`, as a recorded read.
    fn recorded_value_schemas(&self, query: &IndexQuery) -> Option<&BTreeMap<String, Value>> {
        let (kind, key) = (&query.kind, &query.key);
        let schemas = self.value_schemas(kind, key);
        if is_recording_reads() {
            record_reads(&[ContextRead {
                key: format!("l{kind}/{key}").into(),
                read: Read::ValueSchemas(
                    Box::new((kind.clone(), key.clone())),
                    schemas.cloned().map(Arc::new),
                ),
            }]);
        }
        schemas
    }

    fn is_document_kind(&self, kind: &str) -> bool {
        self.active_entry
            .as_ref()
            .is_some_and(|entry| entry.kind == kind)
    }

    /// [`Self::is_document_kind`] as a recorded read.
    fn recorded_document_kind(&self, kind: &str) -> bool {
        let is_kind = self.is_document_kind(kind);
        if is_recording_reads() {
            record_reads(&[ContextRead {
                key: format!("k{kind}").into(),
                read: Read::DocumentKind(kind.into(), is_kind),
            }]);
        }
        is_kind
    }

    /// [`crate::BedrockCatalog::schema_reference_values`], computed once per
    /// catalog and reference for this context.
    pub(crate) fn schema_values(
        &self,
        catalog: Arc<dyn std::any::Any + Send + Sync>,
        reference: &str,
        compute: impl FnOnce() -> crate::SchemaReferenceValues,
    ) -> crate::SchemaReferenceValues {
        let base = self.projection_base();
        let same = |held: &SchemaValues| {
            Arc::ptr_eq(&held.catalog, &catalog)
                && *held.reference == *reference
                && held.base == base
        };
        // The context's own id too: its document is not in the project's data.
        let data = (self.id, self.data);
        let held = self
            .schema_values
            .read()
            .unwrap()
            .iter()
            .find(|held| same(held))
            .cloned();
        if let Some(held) = held {
            if held.data == data {
                record_reads(&held.reads);
                return held.values;
            }
            if self.answers_match(&held.reads) {
                record_reads(&held.reads);
                let mut entries = self.schema_values.write().unwrap();
                if let Some(entry) = entries
                    .iter_mut()
                    .find(|entry| entry.data == held.data && same(entry))
                {
                    entry.data = data;
                }
                return held.values;
            }
        }
        let (values, reads) = recording_reads(compute);
        record_reads(&reads);
        let made = SchemaValues {
            data,
            reads: reads.into(),
            values: values.clone(),
            base,
            reference: reference.into(),
            catalog: Arc::clone(&catalog),
        };
        let mut entries = self.schema_values.write().unwrap();
        match entries.iter_mut().find(|held| same(held)) {
            Some(held) => *held = made,
            None => entries.push(made),
        }
        values
    }

    /// The values of `query`, whose serialized form is `key`.
    fn query_values_keyed(&self, query: &IndexQuery, key: &str) -> Names {
        if let Some(path) = &query.path {
            if path.base == ReferencePathBase::Document {
                return self.derived(&self.queries, query, key, || {
                    let Some(source) = self.active_workspace_path() else {
                        return Names::default();
                    };
                    let targets = self
                        .files
                        .iter()
                        .filter(|target| *target != &source && path.matches_document_file(target));
                    let relative = targets.map(|target| {
                        salp_project_config::extension::relative_transformer_path(&source, target)
                    });
                    written(query, relative.collect())
                });
            }
            let values = self.file_values(&path.files_completion_source(), key);
            if query.prefix.is_some() || query.transform.is_some() {
                return self.derived(&self.queries, query, key, || {
                    written(query, values.to_vec())
                });
            }
            return values;
        }
        let owned = query.lacking.is_some() || query.owned_by.is_some();
        if query.scope == QueryScope::Document && !owned {
            return written(query, self.document_values(query));
        }
        if !owned {
            if let Some(names) = self.plain_names(query) {
                return names;
            }
        }
        self.derived(&self.queries, query, key, || self.derive(query))
    }

    /// The active document's names, which replace those it has in the index
    /// even when it has no `kind` or `key`.
    fn document_values(&self, query: &IndexQuery) -> Vec<String> {
        if let Some(entry) = &self.active_entry {
            let values = (entry.kind == query.kind).then(|| entry.values.get(&query.key));
            return values.flatten().cloned().unwrap_or_default();
        }
        let (Some(active), Some(references)) = (&self.active, &self.references) else {
            return Vec::new();
        };
        references.reference_values(&query.kind, Some(&active.path), &query.key)
    }

    /// The values of a `query` that selects from the project's names or
    /// changes them. Reads no table [`Self::epochs`] leaves out.
    fn derive(&self, query: &IndexQuery) -> Names {
        if let Some(name) = &query.lacking {
            let users = self.users(query);
            let lacking = users.iter().flat_map(|users| users.lacking(name));
            return lacking.collect();
        }
        if let Some(owner) = &query.owned_by {
            let values = match &query.used_by {
                None => self.members(&query.kind, owner, &query.key),
                // Whether the users are known, whatever they name.
                Some(used_by) if query.key == "identifier" => self
                    .users_members(query, used_by, owner)
                    .map(|_| vec![owner.clone()]),
                Some(used_by) => self.users_members(query, used_by, owner),
            };
            return written(query, values.unwrap_or_default());
        }
        if query.scope != QueryScope::Project {
            let directory = if query.scope == QueryScope::Pack {
                self.active_pack_texts_directory()
            } else {
                query_pack_directory(&self.roots, query.scope)
            };
            let values = directory
                .and_then(|directory| {
                    self.references.as_ref().map(|references| {
                        references.reference_values_within(&query.kind, &directory, &query.key)
                    })
                })
                .unwrap_or_default();
            return written(query, values);
        }
        let mut values = self.project_names(&query.kind, &query.key).to_vec();
        // Editors suggest the declared names that are no patterns.
        values.extend(
            self.declared(query)
                .into_iter()
                .flatten()
                .filter(|name| !name.contains(['*', '?', '\\']))
                .cloned(),
        );
        // Until its owner is known, a name may be any entity's.
        if query.owner.is_some() {
            values.extend(
                vanilla_definitions(&query.kind)
                    .into_iter()
                    .flat_map(BTreeMap::values)
                    .filter_map(|members| members.get(&query.key))
                    .flatten()
                    .cloned(),
            );
        }
        written(query, values)
    }

    /// `texts` beside the active file, in project-relative form.
    fn active_pack_texts_directory(&self) -> Option<String> {
        let active = self.active.as_ref()?;
        let relative = relative_project_path(&active.path, &self.files, &self.roots);
        Some(pack_texts_directory(&relative))
    }

    fn completion(&self, source: &CompletionSource) -> Value {
        if matches!(source, CompletionSource::Uuid) {
            if is_recording_reads() {
                record_reads(&[ContextRead {
                    key: "uuid".into(),
                    read: Read::Volatile,
                }]);
            }
            return self.compute_completion(source);
        }
        let value = self.completion_value(source);
        if is_recording_reads() {
            let key = serde_json::to_string(source).expect("typed completion source serializes");
            record_reads(&[ContextRead {
                key: format!("c{key}").into(),
                read: Read::Completion(source.clone(), Arc::clone(&value)),
            }]);
        }
        (*value).clone()
    }

    fn completion_value(&self, source: &CompletionSource) -> Arc<Value> {
        let mut key = serde_json::to_string(source).expect("typed completion source serializes");
        if matches!(source, CompletionSource::Template { .. }) {
            // It can name the file.
            key.extend(self.active.iter().flat_map(|active| ["\n", &active.path]));
        }
        if let Some(value) = self.completions.read().unwrap().get(&key) {
            return Arc::clone(value);
        }
        let value = Arc::new(self.compute_completion(source));
        self.completions
            .write()
            .unwrap()
            .insert(key, Arc::clone(&value));
        value
    }

    /// The strings a [`COMPLETION_SET_KEYWORD`] marker's source offers.
    pub(crate) fn completion_set_for(&self, marker: crate::schema_ir::Schema<'_>) -> Option<Names> {
        self.completion_set(&CompletionSource::deserialize(marker).ok()?)
    }

    /// Whether [`Self::completion_set`] serves this source.
    fn completion_set_kind(&self, source: &CompletionSource) -> bool {
        matches!(
            source,
            CompletionSource::FormatVersions | CompletionSource::Uuid
        ) || matches!(
            source,
            CompletionSource::Files { output, .. } if !matches!(output, FileOutput::Properties)
        )
    }

    /// The sorted strings a string-valued completion source offers, or `None`
    /// for sources that produce object properties.
    fn completion_set(&self, source: &CompletionSource) -> Option<Names> {
        let values = match source {
            CompletionSource::Files {
                output: FileOutput::Properties,
                ..
            } => return None,
            CompletionSource::Files { .. } => {
                let key =
                    serde_json::to_string(source).expect("typed completion source serializes");
                let values = self.file_values(source, &key);
                if is_recording_reads() {
                    record_reads(&[ContextRead {
                        key: format!("f{key}").into(),
                        read: Read::CompletionSet(source.clone(), values.clone()),
                    }]);
                }
                return Some(values);
            }
            // Depends on the settings alone, which `ProjectionBase` compares.
            CompletionSource::FormatVersions => self.format_version_values(),
            // A fresh value whenever the set is read, so projections stay
            // cacheable; the read makes results derived from it unreusable.
            CompletionSource::Uuid => {
                record_reads(&[ContextRead {
                    key: "uuid".into(),
                    read: Read::Volatile,
                }]);
                return Some([uuid::Uuid::new_v4().to_string()].into_iter().collect());
            }
            _ => return None,
        };
        Some(values.into_iter().collect())
    }

    /// The files `source` lists, read from the inventory once for every active
    /// document. `key` is unique to the source or the query that has it.
    fn file_values(&self, source: &CompletionSource, key: &str) -> Names {
        file_list(&self.path_values, key, || {
            let values = self.file_completion_values(source).unwrap_or_default();
            values.into_iter().collect()
        })
    }

    fn format_version_values(&self) -> BTreeSet<String> {
        let mut values = salp_bedrock_data::format_versions().unwrap_or_default();
        if let Some(target) = &self.settings.target_version {
            values.retain(|value| {
                compare_versions(value, target).is_some_and(|order| !order.is_gt())
            });
        }
        values.into_iter().collect()
    }

    /// Project files under a pack directory, shaped by the source's output.
    fn file_completion_values(&self, source: &CompletionSource) -> Option<BTreeSet<String>> {
        let CompletionSource::Files {
            pack,
            directory,
            extensions,
            strip_extension,
            output,
        } = source
        else {
            return None;
        };
        // Prefixes are built once per request, not once per project file.
        let directory_prefix = format!("{}/", directory.trim_matches('/'));
        // A pack-specific reference uses its configured root. A query
        // across all packs also includes files under the default roots.
        let roots: BTreeSet<_> = salp_bedrock_data::pack_definitions()
            .ok()
            .into_iter()
            .flatten()
            .filter(|definition| pack.as_deref().is_none_or(|pack| pack == definition.id))
            .flat_map(|definition| {
                let configured = self.roots.resolve(&definition.id, "");
                let default = (pack.is_none() || configured.is_none())
                    .then(|| definition.default_pack_path.to_string());
                configured.into_iter().chain(default)
            })
            .map(|root| {
                if root.is_empty() {
                    root
                } else {
                    format!("{}/", root.trim_end_matches('/'))
                }
            })
            .collect();
        let range = |prefix: String| {
            self.files
                .range(prefix.clone()..)
                .take_while(move |path| path.starts_with(&prefix))
        };
        let relative = range(directory_prefix.clone())
            .filter(|path| !roots.iter().any(|root| path.starts_with(root.as_str())))
            .filter_map(|path| path.strip_prefix(&directory_prefix));
        let packed = roots.iter().flat_map(|root| {
            let direct = range(format!("{root}{directory_prefix}"))
                .map(|path| &path[root.len() + directory_prefix.len()..]);
            let subpacks = range(format!("{root}subpacks/")).filter_map(|path| {
                within_subpack(&path[root.len()..])?.strip_prefix(&directory_prefix)
            });
            direct.chain(subpacks)
        });
        let mut values = BTreeSet::new();
        for suffix in relative.chain(packed) {
            let suffix = &*built_file_name(suffix);
            // An extension may have several parts (`.texture_set.json`).
            let Some(stem) = extensions.iter().find_map(|wanted| {
                let stem = strip_suffix_ignore_case(suffix, wanted)?.strip_suffix('.')?;
                (!stem.is_empty()).then_some(stem)
            }) else {
                continue;
            };
            let suffix = if *strip_extension { stem } else { suffix };
            let value = match output {
                FileOutput::Relative => suffix.to_owned(),
                FileOutput::PackRelative => format!("{directory}/{suffix}"),
                FileOutput::Name | FileOutput::Properties => {
                    suffix.rsplit('/').next().unwrap_or(suffix).to_owned()
                }
                FileOutput::StructureIdentifier => {
                    // Commands also use structure names relative to the structures directory.
                    values.insert(suffix.to_owned());
                    match suffix.split_once('/') {
                        Some((namespace, name)) => {
                            if namespace == "mystructure" {
                                values.insert(name.to_owned());
                            }
                            format!("{namespace}:{name}")
                        }
                        None => format!("mystructure:{suffix}"),
                    }
                }
            };
            values.insert(value);
        }
        Some(values)
    }

    fn compute_completion(&self, source: &CompletionSource) -> Value {
        match source {
            CompletionSource::Files { output, .. } => query_schema(
                self.file_completion_values(source).unwrap_or_default(),
                matches!(output, FileOutput::Properties),
            ),
            CompletionSource::Template {
                parts,
                output: target,
            } => {
                let mut output = String::new();
                for part in parts {
                    let value = match part {
                        TemplatePart::Literal(value) => Some(value.as_str()),
                        TemplatePart::Context(ContextPart {
                            context: ContextValue::Namespace,
                        }) => self.settings.namespace.as_deref(),
                        TemplatePart::Context(ContextPart {
                            context: ContextValue::Stem,
                        }) => self
                            .active
                            .as_ref()
                            .and_then(|active| active.path.rsplit('/').next())
                            .map(|name| name.rsplit_once('.').map_or(name, |(stem, _)| stem)),
                    };
                    let Some(value) = value else {
                        return json!({});
                    };
                    output.push_str(value);
                }
                query_schema([output], *target == QueryOutput::Properties)
            }
            CompletionSource::Uuid => query_schema([uuid::Uuid::new_v4().to_string()], false),
            CompletionSource::FormatVersions => query_schema(self.format_version_values(), false),
            CompletionSource::Provider {
                provider: Provider::CustomComponents,
                kind,
            } => query_schema(
                kind.as_ref()
                    .and_then(|kind| self.custom_components.get(kind))
                    .into_iter()
                    .flatten()
                    .cloned(),
                true,
            ),
        }
    }
}

fn query_schema(values: impl IntoIterator<Item = String>, properties: bool) -> Value {
    let values: BTreeSet<_> = values.into_iter().collect();
    if properties {
        json!({"properties": values.into_iter().map(|value| (value, json!({}))).collect::<Map<_,_>>()})
    } else if values.is_empty() {
        json!({})
    } else {
        json!({"enum": values})
    }
}

/// By identifier, then lightning-cache key.
type Definitions = BTreeMap<String, BTreeMap<String, Vec<String>>>;

/// What vanilla's definitions of `kind` hold, for the kinds whose names other
/// files look up by their owner.
fn vanilla_definitions(kind: &str) -> Option<&'static Definitions> {
    static DEFINITIONS: OnceLock<BTreeMap<String, Definitions>> = OnceLock::new();
    DEFINITIONS
        .get_or_init(|| {
            salp_bedrock_data::BedrockDataHandle::current()
                .ok()
                .and_then(|data| data.text("bedrock/vanillaDefinitions.json").ok())
                .and_then(|text| serde_json::from_str(&text).ok())
                .unwrap_or_default()
        })
        .get(kind)
}

/// The `key` values of vanilla's definition of `identifier`, if it has one.
fn vanilla_members(kind: &str, identifier: &str, key: &str) -> Option<Vec<String>> {
    let members = vanilla_definitions(kind)?.get(identifier)?;
    Some(match key {
        "identifier" => vec![identifier.to_owned()],
        key => members.get(key).cloned().unwrap_or_default(),
    })
}

/// Object keys from an indexed cache, with each name's stored value schema.
fn property_schema(
    values: impl IntoIterator<Item = String>,
    schemas: Option<&BTreeMap<String, Value>>,
    checked: bool,
) -> Value {
    let properties = values
        .into_iter()
        .map(|value| {
            let schema = schemas
                .and_then(|schemas| schemas.get(&value))
                .cloned()
                .unwrap_or_else(|| json!({}));
            (value, schema)
        })
        .collect::<Map<_, _>>();
    let mut schema = json!({ "properties": properties });
    if checked {
        schema["additionalProperties"] = json!(false);
    }
    schema
}

#[cfg(test)]
mod test_inputs {
    use super::*;

    pub(super) fn context(
        settings: BedrockProjectSettings,
        paths: &[&str],
        roots: PackRoots,
    ) -> BedrockSchemaContext {
        BedrockSchemaContext::new(
            settings,
            Arc::new(paths.iter().map(|path| (*path).to_owned()).collect()),
            roots,
            None,
            Arc::new(BTreeMap::new()),
        )
    }

    /// Catalog tests receive semantic reference values; real extraction is
    /// exercised by the index crate's catalog integration tests.
    #[derive(Debug, Default)]
    pub(super) struct References(pub BTreeMap<(String, String, String), Vec<String>>);
    impl SchemaReferenceSource for References {
        fn reference_values(&self, kind: &str, path: Option<&str>, key: &str) -> Vec<String> {
            self.0
                .iter()
                .filter(|((entry_kind, entry_path, entry_key), _)| {
                    entry_kind == kind
                        && entry_key == key
                        && path.is_none_or(|path| path == entry_path)
                })
                .flat_map(|(_, values)| values.clone())
                .collect()
        }
        fn names(&self, kind: &str, key: &str) -> Names {
            let mut paths: BTreeMap<String, Vec<String>> = BTreeMap::new();
            for ((entry_kind, entry_path, entry_key), values) in &self.0 {
                if entry_kind != kind || entry_key != key {
                    continue;
                }
                for value in values {
                    let list = paths.entry(value.clone()).or_default();
                    if list.last() != Some(entry_path) {
                        list.push(entry_path.clone());
                    }
                }
            }
            Names::with_paths(paths)
        }
        fn block_state_domains(&self, _block: &str) -> Option<BTreeMap<String, Vec<Value>>> {
            None
        }
    }
}

/// The values editor features offer for a projected node: an inline `enum`,
/// or the context's set behind a value set marker.
#[cfg(test)]
pub(crate) fn editor_values(context: &BedrockSchemaContext, schema: &Value) -> Value {
    if let Some(values) = schema.get("enum") {
        return values.clone();
    }
    schema
        .get(COMPLETION_SET_KEYWORD)
        .and_then(|marker| {
            context.completion_set_for(crate::schema_ir::SchemaArc::from_value(marker).get())
        })
        .or_else(|| {
            let query = IndexQuery::deserialize(schema.get(REFERENCE_SET_KEYWORD)?).ok()?;
            Some(context.recorded_reference_set(&query))
        })
        .map_or(Value::Null, |values| json!(values.to_vec()))
}

#[cfg(test)]
mod composition_tests;
#[cfg(test)]
mod request_tests;
#[cfg(test)]
mod tests;
