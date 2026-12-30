//! The project's cross-file facts, kept for standalone sessions and for the
//! workspace database alike. Paths and declaration rows have independent
//! lifetimes: a new file can satisfy an existing reference, whereas an edit
//! only changes the rows of that file (or the atlas records it defines).
//!
//! Every table is behind an `Arc`, so a copy of [`Facts`] costs its pointers
//! and an edit copies only the tables a snapshot still holds.
use crate::index_facts::{
    add_components, component_groups, event_names, feature_catalog_for, indexes_json,
    indexing_catalog, inventory_need, is_lang_path, is_language_catalog_path, is_pack_script_path,
    EVENT_USE_KEYS,
};
use crate::index_queries::{
    json_parse, json_read, lang_analysis, mcfunction_read, shared_embedded_commands, ActiveContext,
    EmbeddedCommands, IndexDatabase, IndexWorkspaceInputs, SourceFile,
};
use crate::lightning_cache::{path_has_file_extension, IMAGE_SUFFIXES, TEXTURE_SET_SUFFIX};
use crate::name_words::{NameWords, WordCounts};
use crate::pack_spider::{
    is_resolution_catalog_type, resolves_textures, SharedLightningEntry, TextureCatalogs,
};
use crate::project_index::{
    ends_with_ignore_ascii_case, file_contribution, lightning_entry_for_file,
    BedrockLanguageInputs, BedrockProjectIndexParts, ProjectTranslations,
};
use crate::project_index_session::Source;
use crate::translation_uses::{
    names_translations, AuthoredKey, ContentIdentifiers, ContentKind, KeyUses,
};
use crate::{
    BedrockProjectIndex, BedrockProjectSettings, BedrockSchemaContext, LangDocument,
    LightningFileEntry, LightningStore, PackRoots, SortedNames,
};
use salp_bedrock_catalog::{BuildState, FileClassification, TRANSFORMED_KEY};
use salp_json::{JsonDocument, Revision};
use std::cell::OnceCell;
use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::sync::{Arc, Mutex, MutexGuard, OnceLock, PoisonError};

/// One file, as its owner holds it.
#[derive(Clone, Copy)]
pub(crate) enum Input<'a> {
    Session(&'a Source),
    Database(&'a IndexDatabase, SourceFile),
}

/// What facts are derived from.
#[derive(Clone, Copy)]
pub(crate) struct Pack<'a> {
    pub settings: &'a BedrockProjectSettings,
    pub roots: &'a PackRoots,
    pub files: Files<'a>,
    /// Build state and outputs, which only the workspace database has.
    pub build: Option<&'a IndexWorkspaceInputs>,
}

#[derive(Clone, Copy)]
pub(crate) enum Files<'a> {
    Session(&'a BTreeMap<String, Source>),
    /// Unique files in path order.
    Database(&'a IndexDatabase, &'a [SourceFile]),
}

/// Where `path` is in `files`, which are in path order.
pub(crate) fn position(db: &IndexDatabase, files: &[SourceFile], path: &str) -> Option<usize> {
    files
        .binary_search_by(|file| file.path(db).as_str().cmp(path))
        .ok()
}

impl<'a> Files<'a> {
    pub fn get(self, path: &str) -> Option<Input<'a>> {
        match self {
            Self::Session(files) => files.get(path).map(Input::Session),
            Self::Database(db, files) => {
                Some(Input::Database(db, files[position(db, files, path)?]))
            }
        }
    }

    pub fn for_each(self, mut visit: impl FnMut(&'a str, Input<'a>)) {
        match self {
            Self::Session(files) => {
                for (path, file) in files {
                    visit(path, Input::Session(file));
                }
            }
            Self::Database(db, files) => {
                for &file in files {
                    visit(file.path(db), Input::Database(db, file));
                }
            }
        }
    }
}

impl<'a> Input<'a> {
    pub fn text(self) -> &'a Revision {
        match self {
            Self::Session(source) => source.text(),
            Self::Database(db, file) => file.revision(db),
        }
    }

    pub fn json(self) -> &'a Arc<JsonDocument> {
        match self {
            Self::Session(source) => source.json(),
            Self::Database(db, file) => json_parse(db, file).document(),
        }
    }

    /// [`Self::json`] for one read. Extraction visits every file once, so
    /// the parses of those nothing else reads go with it.
    fn read_json(self) -> Arc<JsonDocument> {
        match self {
            Self::Session(source) => Arc::clone(source.json()),
            Self::Database(db, file) => json_read(db, file),
        }
    }

    fn bytes(self) -> Option<&'a [u8]> {
        match self {
            Self::Session(_) => None,
            Self::Database(db, file) => file.bytes(db).as_deref(),
        }
    }

    pub fn kind(self, path: &str, roots: &PackRoots) -> Option<&'static str> {
        kind_with(path, roots, || self.json())
    }

    /// The rows of this file, without textures its catalogs name.
    pub fn extract(
        self,
        path: &str,
        roots: &PackRoots,
        paths: &BTreeSet<String>,
        languages: &BedrockLanguageInputs,
    ) -> Option<SharedLightningEntry> {
        let text = self.text();
        if text.is_empty() && self.bytes().is_none() {
            return None;
        }
        let document = OnceCell::new();
        let json = || document.get_or_init(|| self.read_json());
        let kind = kind_with(path, roots, json)?;
        let parsed = indexes_json(path, text)
            .then(json)
            .filter(|doc| doc.is_tolerant());
        // Only files whose rules read commands look them up.
        let embedded = OnceCell::<Option<Arc<EmbeddedCommands>>>::new();
        let commands = |node: Option<salp_json::NodeId>, source: &str| match (self, node) {
            (Self::Session(_), None) => {
                Arc::new(salp_language_analysis::CommandDocument::parse(text.clone()))
            }
            (Self::Database(db, file), None) => mcfunction_read(db, file),
            (input, Some(node)) => {
                let shared = match input {
                    Self::Session(_) => None,
                    Self::Database(db, file) => embedded
                        .get_or_init(|| shared_embedded_commands(db, file, kind))
                        .as_ref()
                        .and_then(|commands| commands.at_node(node))
                        .cloned(),
                };
                shared.unwrap_or_else(|| {
                    Arc::new(salp_language_analysis::CommandDocument::new(
                        salp_language_analysis::embedded_command_source(source).0,
                    ))
                })
            }
        };
        let lang = match self {
            Self::Session(_) => languages.documents.get(path).map(Arc::as_ref),
            Self::Database(db, file) => {
                is_lang_path(path).then(|| lang_analysis(db, file).as_ref())
            }
        };
        lightning_entry_for_file(
            path,
            text,
            indexing_catalog()?,
            kind,
            roots,
            paths,
            parsed.and_then(|doc| doc.root()),
            lang,
            &commands,
            self.bytes(),
        )
        .map(SharedLightningEntry::new)
    }

    fn lang(self, old: Option<Arc<LangDocument>>) -> Arc<LangDocument> {
        match self {
            Self::Database(db, file) => Arc::clone(lang_analysis(db, file)),
            Self::Session(source) => {
                let text = source.text();
                let spliced = old.and_then(|doc| {
                    let change = doc.revision().change_to(text)?;
                    doc.reparse(text.clone(), change)
                });
                Arc::new(spliced.unwrap_or_else(|| LangDocument::parse(text.clone())))
            }
        }
    }
}

/// The definition of the file at `path`, whose content is read only when its
/// path leaves a choice.
fn kind_with<'d>(
    path: &str,
    roots: &PackRoots,
    json: impl FnOnce() -> &'d Arc<JsonDocument>,
) -> Option<&'static str> {
    let catalog = indexing_catalog()?;
    catalog.classify_with_content(catalog.classify_pack_path(path, roots), || {
        Some(json().as_ref())
    })
}

/// A file that was added, removed or edited.
pub(crate) struct Change<'a> {
    pub path: String,
    pub existed: bool,
    /// Its text before, from an owner that has it.
    pub previous: Option<&'a Revision>,
    /// Its handle before, to look that text up with.
    pub file: Option<SourceFile>,
}

/// What [`Facts::apply`] changed.
#[derive(Default)]
pub(crate) struct Effect {
    /// A path was added or removed.
    pub membership: bool,
    /// Some file's rows changed.
    pub rows: bool,
    /// A file that jigsaw structures are made of changed.
    pub jigsaw: bool,
}

/// What the index reads of build outputs it does not hold.
#[derive(Default, Clone)]
pub(crate) struct Outputs {
    pub properties: Arc<SortedNames>,
    pub words: Arc<[Arc<NameWords>]>,
}

/// The words of every text a translation key can be used in.
#[derive(Clone, Default)]
pub(crate) struct Words {
    pub counts: WordCounts,
    /// The counted texts of database files, by handle. A session passes the
    /// previous text with each change instead.
    texts: Vec<Arc<[Option<Revision>; 64]>>,
}

impl Words {
    fn text(&mut self, file: SourceFile) -> &mut Option<Revision> {
        let (page, slot) = (file.index() / 64, file.index() % 64);
        if self.texts.len() <= page {
            self.texts
                .resize_with(page + 1, || Arc::new([const { None }; 64]));
        }
        &mut Arc::make_mut(&mut self.texts[page])[slot]
    }

    /// Count the texts `changes` left instead of those before.
    fn change(&mut self, files: Files<'_>, changes: &[&Change<'_>]) -> bool {
        // A file may have moved from one changed path to another, so every
        // previous text is taken before any new one is put in its place.
        let held: Vec<_> = changes
            .iter()
            .map(|change| change.file.and_then(|file| self.text(file).take()))
            .collect();
        let mut changed = false;
        for (change, held) in changes.iter().zip(held) {
            let next = files.get(&change.path);
            changed |= self.replace(change.previous.or(held.as_ref()), next);
        }
        changed
    }

    fn replace(&mut self, before: Option<&Revision>, next: Option<Input<'_>>) -> bool {
        if let Some(Input::Database(db, file)) = next {
            *self.text(file) = Some(file.revision(db).clone());
        }
        self.counts.change(
            before.map(AsRef::as_ref),
            next.map(|input| input.text().as_ref()),
        )
    }
}

#[derive(Default, Clone)]
pub(crate) struct Facts {
    pub paths: Arc<BTreeSet<String>>,
    pub store: Arc<LightningStore>,
    catalogs: Arc<TextureCatalogs>,
    languages: Arc<BedrockLanguageInputs>,
    pub translations: Arc<ProjectTranslations>,
    scripts: usize,
    // Only projects with authored translation keys need this relationship.
    pub words: OnceLock<Words>,
    // These are also the immutable snapshot's tables. Only keys their
    // respective folds read can make them change.
    events: Arc<SortedNames>,
    groups: Arc<SortedNames>,
    components: Arc<BTreeMap<String, BTreeSet<String>>>,
    marked: Arc<[(String, String)]>,
    /// Schemas read no text, so it outlives edits that only change words.
    context: OnceLock<Arc<BedrockSchemaContext>>,
    unused: OnceLock<Arc<SortedNames>>,
    pub index: OnceLock<Arc<BedrockProjectIndex>>,
    /// The index before edits that only changed words. It is still the index
    /// unless a translation key gained its first use or lost its last.
    reworded: Option<Arc<BedrockProjectIndex>>,
    pub layer: OnceLock<crate::PackLayer>,
    /// Active files' contexts extend `context`, so they go with it.
    contexts: Memo<HashMap<SourceFile, Arc<ActiveContext>>>,
}

/// A lookup that a clone of its owner starts from.
#[derive(Default)]
pub(crate) struct Memo<T>(Mutex<T>);

impl<T: Clone> Clone for Memo<T> {
    fn clone(&self) -> Self {
        Self(Mutex::new(self.lock().clone()))
    }
}

impl<T> Memo<T> {
    pub fn lock(&self) -> MutexGuard<'_, T> {
        // Every critical section leaves its value whole.
        self.0.lock().unwrap_or_else(PoisonError::into_inner)
    }

    pub fn get_mut(&mut self) -> &mut T {
        self.0.get_mut().unwrap_or_else(PoisonError::into_inner)
    }
}

fn runtime_script(path: &str, roots: &PackRoots) -> bool {
    crate::is_runtime_script(path) && is_pack_script_path(&roots.classification_path(path))
}

/// Whether adding or removing `path` can change a texture lookup: as an
/// image, as a sidecar, or as the exact file a reference names. A reference
/// with another extension resolves to itself either way, unless an image
/// is named after it (`a.json.png`).
fn affects_textures(path: &str, known: &BTreeSet<String>) -> bool {
    !path_has_file_extension(path)
        || ends_with_ignore_ascii_case(path, TEXTURE_SET_SUFFIX)
        || IMAGE_SUFFIXES.iter().any(|suffix| {
            ends_with_ignore_ascii_case(path, suffix) || known.contains(&format!("{path}{suffix}"))
        })
}

/// Whether the project-wide folds read something else from `next`. They keep
/// names, not positions, so typing above a call changes none of them.
fn uses_differ(old: Option<&LightningFileEntry>, next: Option<&LightningFileEntry>) -> bool {
    let moved = old.map(|entry| &entry.file_type) != next.map(|entry| &entry.file_type);
    let differs = |key: &&str| {
        let [old, next] = [old, next].map(|entry| entry.and_then(|entry| entry.data(key)));
        (moved && old.or(next).is_some())
            || !old.into_iter().flatten().eq(next.into_iter().flatten())
            || old.is_some() != next.is_some()
    };
    // Component groups also read which entity a row's pointer belongs to.
    [old, next]
        .into_iter()
        .flatten()
        .any(|entry| entry.data("transformationGroup").is_some())
        || EVENT_USE_KEYS
            .iter()
            .chain(&[
                TRANSFORMED_KEY,
                "blockCustomComponent",
                "itemCustomComponent",
            ])
            .any(differs)
}

/// Whether translation keys are looked up in something else in `next`.
fn identifiers_differ(old: Option<&LightningFileEntry>, next: Option<&LightningFileEntry>) -> bool {
    let content = |entry: &&LightningFileEntry| {
        [ContentKind::Entity, ContentKind::Item, ContentKind::Block]
            .iter()
            .any(|kind| kind.file_types().contains(&&*entry.file_type))
    };
    let [old, next] = [old, next].map(|entry| entry.filter(content));
    let names = |entry: Option<&LightningFileEntry>| {
        let entry = entry?;
        let names = entry.data("identifier");
        Some((
            entry.file_type.clone(),
            names.map(|names| names.iter().map(str::to_owned).collect::<Vec<_>>()),
        ))
    };
    names(old) != names(next)
}

impl Facts {
    /// `extract` gives the rows of the file at a position in path order.
    pub fn build(
        pack: &Pack<'_>,
        paths: Arc<BTreeSet<String>>,
        extract: impl Fn(usize, &str, Input<'_>, &BedrockLanguageInputs) -> Option<SharedLightningEntry>,
    ) -> Self {
        let mut facts = Self {
            paths,
            ..Default::default()
        };
        let mut store = LightningStore::default();
        let mut position = 0;
        pack.files.for_each(|path, file| {
            facts.scripts += usize::from(runtime_script(path, pack.roots));
            facts.set_language(path, Some(file));
            if let Some(entry) = extract(position, path, file, &facts.languages) {
                store.insert_shared(path.to_owned(), entry);
            }
            position += 1;
        });
        facts.collect_translations();
        let catalogs = store.texture_catalogs();
        store.refresh_textures(&catalogs, pack.roots, &facts.paths);
        facts.catalogs = Arc::new(catalogs);
        facts.store = Arc::new(store);
        facts.collect_uses();
        facts
    }

    /// Give a freshly extracted entry the textures its catalogs name.
    fn resolve(&self, entry: &mut SharedLightningEntry, roots: &PackRoots) {
        if resolves_textures(&entry.file_type) {
            *entry = self.catalogs.resolve(entry, roots, &self.paths);
        }
    }

    fn authored_keys<'a>(
        &'a self,
        namespace: Option<&'a str>,
    ) -> impl Iterator<Item = (&'a str, AuthoredKey<'a>)> {
        self.translations
            .entries()
            .filter_map(move |entry| Some((entry.key, AuthoredKey::new(entry.key, namespace)?)))
    }

    fn set_language(&mut self, path: &str, source: Option<Input<'_>>) {
        if is_lang_path(path) {
            let docs = &mut Arc::make_mut(&mut self.languages).documents;
            let old = docs.remove(path);
            if let Some(file) = source {
                docs.insert(path.into(), file.lang(old));
            }
        } else if is_language_catalog_path(path) {
            let catalogs = &mut Arc::make_mut(&mut self.languages).catalogs;
            if let Some(file) = source {
                catalogs.insert(path.into(), file.text().clone());
            } else {
                catalogs.remove(path);
            }
        }
    }

    fn collect_translations(&mut self) {
        self.translations = Arc::new(ProjectTranslations::new(
            self.languages
                .documents
                .iter()
                .map(|(path, doc)| file_contribution(path, Arc::clone(doc)).translations),
        ));
    }

    fn collect_uses(&mut self) {
        let mut components = BTreeMap::new();
        let mut marked = Vec::new();
        for (path, entry) in self.store.rows_by_kind() {
            if entry.file_type == "script" {
                add_components(&mut components, entry);
            }
            if entry.data(TRANSFORMED_KEY).is_some() {
                marked.push((path.to_owned(), entry.file_type.to_string()));
            }
        }
        self.marked = marked.into();
        // An unrelated use changing keeps the tables others may compare by pointer.
        if *self.components != components {
            self.components = Arc::new(components);
        }
        let events = event_names(self.store.rows_by_kind().map(|(_, entry)| entry));
        if *self.events != events {
            self.events = Arc::new(events);
        }
        let groups = component_groups(
            self.store
                .rows_by_kind()
                .filter_map(|(_, entry)| (entry.file_type == "entity").then_some(entry)),
        );
        if *self.groups != groups {
            self.groups = Arc::new(groups);
        }
    }

    /// Drop what depends on settings, build state and outputs.
    pub fn forget_settings(&mut self) {
        self.forget_rows();
        self.unused.take();
    }

    fn forget_index(&mut self) {
        self.index.take();
        self.reworded = None;
    }

    fn forget_rows(&mut self) {
        self.forget_index();
        self.context.take();
        self.contexts.get_mut().clear();
    }

    /// The context of an active file: `make` gets the one it had.
    pub fn active(
        &self,
        file: SourceFile,
        make: impl FnOnce(Option<Arc<ActiveContext>>) -> Arc<ActiveContext>,
    ) -> Arc<ActiveContext> {
        let held = self.contexts.lock().get(&file).cloned();
        let context = make(held);
        self.contexts.lock().insert(file, Arc::clone(&context));
        context
    }

    pub fn apply(&mut self, pack: &Pack<'_>, changes: &[Change<'_>]) -> Effect {
        let roots = pack.roots;
        let mut effect = Effect::default();
        let mut added_or_removed = Vec::new();
        for change in changes {
            let file = pack.files.get(&change.path);
            let path = change.path.as_str();
            if change.existed != file.is_some() {
                if !effect.membership {
                    // Drop our readers before mutating the shared path set.
                    effect.membership = true;
                    effect.jigsaw = true;
                    self.layer.take();
                    self.forget_rows();
                }
                added_or_removed.push(path);
                let paths = Arc::make_mut(&mut self.paths);
                let script = usize::from(runtime_script(path, roots));
                if change.existed {
                    paths.remove(path);
                    self.scripts -= script;
                } else {
                    paths.insert(path.to_owned());
                    self.scripts += script;
                }
            }
        }
        let mut lang = false;
        for change in changes {
            let path = change.path.as_str();
            if is_lang_path(path) || is_language_catalog_path(path) {
                // Release our own snapshot first, so its tables are edited in place.
                self.forget_index();
                self.set_language(path, pack.files.get(path));
                lang |= is_lang_path(path);
            }
        }
        if lang {
            self.collect_translations();
            self.unused.take();
            let namespace = pack.settings.namespace.as_deref();
            if self.authored_keys(namespace).next().is_none() {
                self.words.take();
            }
        }
        if let Some(words) = self.words.get_mut() {
            // A languages.json catalog is also text in which a key can appear.
            let texts: Vec<_> = changes
                .iter()
                .filter(|change| names_translations(&change.path))
                .collect();
            if words.change(pack.files, &texts) {
                // Text can mention a translation without emitting a lightning row.
                self.unused.take();
                if let Some(index) = self.index.take() {
                    self.reworded = Some(index);
                }
            }
        }

        let mut rows = Vec::new();
        let (mut catalog, mut uses) = (false, false);
        for change in changes {
            let path = change.path.as_str();
            let file = pack.files.get(path);
            let old = self.store.get(path);
            let mut next =
                file.and_then(|file| file.extract(path, roots, &self.paths, &self.languages));
            if let Some(entry) = &mut next {
                self.resolve(entry, roots);
            }
            let jigsaw = indexing_catalog().is_some_and(|catalog| {
                match catalog.classify_pack_path(path, roots) {
                    FileClassification::Definition(kind) => crate::jigsaw::reads_file_type(kind),
                    // Its content decides, so either side of the edit may have been one.
                    FileClassification::JsonContent { .. } => true,
                    FileClassification::Unknown => false,
                }
            });
            effect.jigsaw |= jigsaw;
            let affected = || old.into_iter().chain(next.as_deref());
            if affected().any(|entry| {
                matches!(
                    &*entry.file_type,
                    "clientBlock" | "block" | "terrainTexture" | "geometry"
                )
            }) {
                self.layer.take();
            }
            if old == next.as_deref() {
                continue;
            }
            catalog |= affected().any(|entry| is_resolution_catalog_type(&entry.file_type));
            uses |= uses_differ(old, next.as_deref());
            if identifiers_differ(old, next.as_deref()) {
                self.unused.take();
            }
            let removed = old.filter(|_| next.is_none()).map(|e| e.file_type.clone());
            rows.push((path, next, removed));
        }
        effect.rows = !rows.is_empty();
        if effect.rows {
            self.layer.take();
            self.forget_rows();
            let store = Arc::make_mut(&mut self.store);
            for (path, next, removed) in rows {
                if let Some(next) = next {
                    store.insert_shared(path.to_owned(), next);
                } else if let Some(kind) = removed {
                    store.remove(&kind, path);
                }
            }
        }
        if effect.membership {
            // Only kinds whose rules consult this inventory can gain or
            // lose rows.
            let mut updates = Vec::new();
            let edited: BTreeSet<&str> = changes.iter().map(|c| c.path.as_str()).collect();
            for kind in self.store.kinds().filter(|kind| {
                let need = inventory_need(Some(kind));
                added_or_removed.iter().any(|path| need.reads(path))
            }) {
                for (other, old) in self.store.entries_of_type(kind) {
                    if edited.contains(other.as_str()) {
                        continue;
                    }
                    let Some(mut entry) = pack
                        .files
                        .get(other)
                        .and_then(|file| file.extract(other, roots, &self.paths, &self.languages))
                    else {
                        continue;
                    };
                    self.resolve(&mut entry, roots);
                    if entry.value() != old {
                        catalog |= is_resolution_catalog_type(&entry.file_type);
                        uses |= uses_differ(Some(old), Some(&entry));
                        updates.push((other.clone(), entry));
                    }
                }
            }
            if !updates.is_empty() {
                effect.rows = true;
                let store = Arc::make_mut(&mut self.store);
                for (path, entry) in updates {
                    store.insert_shared(path, entry);
                }
            }
        }
        if catalog {
            self.catalogs = Arc::new(self.store.texture_catalogs());
        }
        if catalog
            || added_or_removed
                .iter()
                .any(|path| affects_textures(path, &self.paths))
        {
            Arc::make_mut(&mut self.store).refresh_textures(&self.catalogs, roots, &self.paths);
        }
        if uses {
            self.unused.take();
            self.collect_uses();
        }
        effect
    }

    pub fn context(&self, pack: &Pack<'_>) -> &Arc<BedrockSchemaContext> {
        self.context.get_or_init(|| {
            let context = BedrockSchemaContext::new(
                pack.settings.clone(),
                self.paths.clone(),
                pack.roots.clone(),
                Some(self.store.clone()),
                self.components.clone(),
            );
            let Some(build) = pack.build else {
                return Arc::new(context);
            };
            let context = context
                .with_build(match build.built {
                    None => BuildState::Unknown,
                    Some(false) => BuildState::Failed,
                    Some(true) => BuildState::Complete,
                })
                .with_custom_sources(build.custom_sources);
            Arc::new(if build.config_only {
                context.without_index()
            } else {
                context
            })
        })
    }

    /// The files a build may still add or change.
    pub fn unbuilt(&self, pack: &Pack<'_>) -> crate::unbuilt::UnbuiltFiles {
        // Stale output content can classify differently from the authored
        // file currently in the index. Only the indexed entry contributes a kind.
        let changed = match (pack.files, pack.build) {
            (Files::Database(db, _), Some(build)) => Some((db, build)),
            _ => None,
        }
        .into_iter()
        .flat_map(|(db, build)| {
            build.built_outputs.iter().map(move |output| {
                let path = output.path(db).as_str();
                let kind = self.store.get(path).map(|entry| &*entry.file_type);
                (path, kind)
            })
        });
        crate::unbuilt::UnbuiltFiles::new(
            self.context(pack),
            self.marked
                .iter()
                .map(|(path, kind)| (path.as_str(), kind.as_str())),
            changed,
        )
    }

    /// `keep` and `outputs` are only the workspace database's.
    pub fn index(
        &self,
        pack: &Pack<'_>,
        keep: &Arc<salp_project_config::keep::KeepList>,
        outputs: &Outputs,
    ) -> &Arc<BedrockProjectIndex> {
        self.index.get_or_init(|| {
            let unused = self.unused(pack, outputs);
            if let Some(index) = &self.reworded {
                if index.unreferenced_translations() == &**unused {
                    return Arc::clone(index);
                }
            }
            Arc::new(BedrockProjectIndex::from_parts(BedrockProjectIndexParts {
                settings: pack.settings.clone(),
                pack_roots: pack.roots.clone(),
                known_files: self.paths.clone(),
                custom_components: self.components.clone(),
                translations: self.translations.clone(),
                languages: self.languages.clone(),
                lightning: self.store.clone(),
                context: self.context(pack).clone(),
                keep: keep.clone(),
                entity_event_uses: self.events.clone(),
                component_group_uses: self.groups.clone(),
                built_entity_properties: outputs.properties.clone(),
                unreferenced_translations: unused.clone(),
                unbuilt: Arc::new(self.unbuilt(pack)),
                has_scripts: self.has_scripts(),
            }))
        })
    }

    pub fn has_scripts(&self) -> bool {
        self.scripts != 0
    }

    pub fn layer(&self, pack: &Pack<'_>) -> &crate::PackLayer {
        self.layer.get_or_init(|| {
            let mut sources = crate::WorldBlockSources::default();
            pack.files.for_each(|path, file| {
                sources.push(file.kind(path, pack.roots), path, || file.json().clone());
            });
            crate::PackLayer::new(
                self.store.clone(),
                self.paths.clone(),
                pack.roots.clone(),
                Arc::new(crate::AtlasIndex::build(&self.store)),
                Arc::new(sources),
            )
        })
    }

    pub fn feature_catalog(
        &self,
        roots: &PackRoots,
        kind: &str,
    ) -> Vec<crate::FeatureCatalogEntry> {
        feature_catalog_for(roots, &self.store, &self.translations, kind)
    }

    pub fn definition_paths(
        &self,
        pack: &Pack<'_>,
        path: &str,
        pointer: &str,
    ) -> Vec<crate::DefinitionTargetPath> {
        // Reference resolution walks catalog schemas over an owned value.
        let instance = pack
            .files
            .get(path)
            .map(Input::json)
            .filter(|doc| doc.is_tolerant())
            .and_then(|doc| doc.root())
            .map(salp_json::JsonNode::to_value);
        let store = &self.store;
        crate::project_index::definition_paths(
            store,
            instance.as_ref(),
            path,
            pointer,
            &|kind, key, values, all| store.find(kind, key, values, all),
            &|kind, key| {
                store
                    .cache_data_for(kind, None, Some(key))
                    .remove(key)
                    .unwrap_or_default()
            },
            pack.roots,
            &self.paths,
        )
    }

    /// The project's own translation keys nothing else is known to use; see
    /// [`crate::translation_uses`]. File texts are read only when there are
    /// such keys.
    fn unused(&self, pack: &Pack<'_>, outputs: &Outputs) -> &Arc<SortedNames> {
        self.unused
            .get_or_init(|| Arc::new(self.unused_keys(pack, outputs)))
    }

    fn unused_keys(&self, pack: &Pack<'_>, outputs: &Outputs) -> SortedNames {
        let mut keys = self
            .authored_keys(pack.settings.namespace.as_deref())
            .peekable();
        // Until the files are read, and while a build may add uses, any key
        // may be used.
        if keys.peek().is_none() || self.unbuilt(pack).may_use(None) {
            return SortedNames::default();
        }
        let context = self.context(pack);
        let read_by_build = |path: &str| {
            pack.build.is_some_and(|build| {
                build.built == Some(true)
                    && (!(path.ends_with(".json") || path.ends_with(".jsonc"))
                        || build
                            .fragments
                            .binary_search_by(|(fragment, _)| fragment.as_str().cmp(path))
                            .is_ok())
            })
        };
        let identifiers = |kind: ContentKind| {
            let mut names = Vec::new();
            for &file_type in kind.file_types() {
                if context.may_change(file_type) {
                    return None;
                }
                for (path, entry) in self.store.entries_of_type(file_type) {
                    match entry.data("identifier") {
                        Some(identifiers) => names.extend(identifiers),
                        None if read_by_build(path) => {}
                        // A syntax error may hide it.
                        None => return None,
                    }
                }
            }
            Some(SortedNames::new(names))
        };
        // Without the behavior pack, its content is only named.
        let content = if pack.roots.behavior_pack.is_some() {
            ContentIdentifiers {
                entities: identifiers(ContentKind::Entity),
                items: identifiers(ContentKind::Item),
                blocks: identifiers(ContentKind::Block),
            }
        } else {
            ContentIdentifiers::default()
        };
        let words = self.words.get_or_init(|| {
            let mut words = Words::default();
            pack.files.for_each(|path, file| {
                if names_translations(path) {
                    words.replace(None, Some(file));
                }
            });
            words
        });
        let uses = KeyUses {
            counts: &words.counts,
            outputs: &outputs.words,
            content: &content,
        };
        SortedNames::new(keys.filter_map(|(name, key)| (!key.used(&uses)).then_some(name)))
    }
}
