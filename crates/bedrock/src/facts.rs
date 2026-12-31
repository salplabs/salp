//! What is known about a project across its files: which there are, and the
//! names each one declares and uses. The two have independent
//! lifetimes: a new file can satisfy an existing reference, whereas an edit
//! only changes the rows of that file (or the atlas records it defines).
//!
//! Every table is behind an `Arc`, so a copy of [`Facts`] costs its pointers
//! and an edit copies only the tables a snapshot still holds.
use crate::derived::{Derived, Effect};
use crate::file_facts;
use crate::index_facts::{
    custom_components, feature_catalog_for, indexing_catalog, inventory_need, is_lang_path,
    is_language_catalog_path, is_pack_script_path,
};
use crate::index_queries::{
    file_definition, json_parse, lang_analysis, ActiveContext, IndexDatabase, IndexWorkspaceInputs,
    SchemaContextView, SourceFile,
};
use crate::lightning_cache::{path_has_file_extension, IMAGE_SUFFIXES, TEXTURE_SET_SUFFIX};
use crate::name_words::{NameWords, Named, WordCounts};
use crate::pack_spider::{
    is_resolution_catalog_type, resolves_textures, SharedLightningEntry, TextureCatalogs,
    EVENT_USES, GROUP_USES,
};
use crate::paged::Paged;
use crate::project_index::{
    ends_with_ignore_ascii_case, file_contribution, BedrockLanguageInputs,
    BedrockProjectIndexParts, ProjectTranslations,
};
use crate::reads::{narrowed, note, Table, TEXTS};
use crate::translation_uses::{
    names_translations, AuthoredKey, ContentIdentifiers, ContentKind, KeyUses,
};
use crate::unused_files::mentions_names;
use crate::{
    BedrockProjectIndex, BedrockProjectSettings, BedrockSchemaContext, LightningFileEntry,
    LightningStore, PackRoots, SortedNames, WorldBlockSources,
};
use salp_bedrock_catalog::{BuildState, FileClassification, TRANSFORMED_KEY};
use salp_json::JsonDocument;
use salp_revision::Revision;
use std::cell::OnceCell;
use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::sync::{Arc, Mutex, MutexGuard, OnceLock, PoisonError};

/// What facts are derived from.
#[derive(Clone, Copy)]
pub(crate) struct Pack<'a> {
    pub db: &'a IndexDatabase,
    inputs: &'a IndexWorkspaceInputs,
    settings: &'a BedrockProjectSettings,
    /// Facts never see others: those make a new state.
    pub roots: &'a PackRoots,
    files: &'a [SourceFile],
}

/// Where `path` is in `files`, which are in path order.
pub(crate) fn position(db: &IndexDatabase, files: &[SourceFile], path: &str) -> Option<usize> {
    files
        .binary_search_by(|file| file.path(db).as_str().cmp(path))
        .ok()
}

impl<'a> Pack<'a> {
    /// `files` are unique and in path order.
    pub fn new(
        db: &'a IndexDatabase,
        inputs: &'a IndexWorkspaceInputs,
        settings: &'a BedrockProjectSettings,
        roots: &'a PackRoots,
        files: &'a [SourceFile],
    ) -> Self {
        Self {
            db,
            inputs,
            settings,
            roots,
            files,
        }
    }

    pub fn inputs(&self) -> &'a IndexWorkspaceInputs {
        note(Effect::Settings.bit());
        self.inputs
    }

    pub fn settings(&self) -> &'a BedrockProjectSettings {
        note(Effect::Settings.bit());
        self.settings
    }

    /// In path order.
    pub fn files(&self) -> &'a [SourceFile] {
        note(Effect::Files.bit());
        self.files
    }

    pub fn file(&self, path: &str) -> Option<SourceFile> {
        Some(self.files[position(self.db, self.files(), path)?])
    }
}

/// A file that was added, removed or edited.
pub(crate) struct Change {
    pub path: String,
    /// What was at the path before.
    pub before: Option<SourceFile>,
}

/// What the index reads of build outputs it does not hold.
#[derive(Default, Clone)]
pub(crate) struct Outputs {
    pub properties: Arc<SortedNames>,
    pub words: Arc<[Arc<NameWords>]>,
}

/// What schemas read of the project, and what they read for files being edited.
pub(crate) struct SchemaContexts {
    pub project: SchemaContextView,
    /// These extend `project`, so they go with it.
    active: Memo<HashMap<SourceFile, Arc<ActiveContext>>>,
}

impl SchemaContexts {
    fn new(project: BedrockSchemaContext) -> Arc<Self> {
        Arc::new(Self {
            project: SchemaContextView {
                context: Arc::new(project),
            },
            active: Memo::default(),
        })
    }

    /// The context of an active file: `make` gets the one it had.
    pub fn active(
        &self,
        file: SourceFile,
        make: impl FnOnce(Option<Arc<ActiveContext>>) -> Arc<ActiveContext>,
    ) -> Arc<ActiveContext> {
        let held = self.active.lock().get(&file).cloned();
        let context = make(held);
        self.active.lock().insert(file, Arc::clone(&context));
        context
    }
}

/// The words of the texts in which something can be named without a reference
/// that the index types.
#[derive(Clone)]
pub(crate) struct Words {
    pub counts: WordCounts,
    /// The counted texts, by file handle.
    texts: Paged<Revision>,
}

impl Words {
    fn new(pack: &Pack<'_>, named: Named) -> Self {
        let mut words = Self {
            counts: WordCounts::new(named),
            texts: Paged::default(),
        };
        for &file in pack.files() {
            if words.reads(pack, file.path(pack.db)) {
                words.replace(None, pack.db, Some(file));
            }
        }
        words
    }

    /// Whether the text at `path` counts.
    fn reads(&self, pack: &Pack<'_>, path: &str) -> bool {
        match self.counts.named() {
            // A languages.json catalog is also text in which a key can appear.
            Named::Translations => names_translations(path),
            Named::Files => mentions_names(&pack.roots.classification_path(path)),
        }
    }

    /// Count the texts `changes` left instead of those before. Whether that
    /// made a word appear or disappear.
    fn change(&mut self, pack: &Pack<'_>, changes: &[Change]) -> bool {
        let changes: Vec<_> = changes
            .iter()
            .filter(|change| self.reads(pack, &change.path))
            .collect();
        // A file may have moved from one changed path to another, so every
        // previous text is taken before any new one is put in its place.
        let held: Vec<_> = changes
            .iter()
            .map(|change| {
                change
                    .before
                    .and_then(|file| self.texts.row_mut(file.index()).take())
            })
            .collect();
        let mut changed = false;
        for (change, held) in changes.iter().zip(held) {
            changed |= self.replace(held.as_ref(), pack.db, pack.file(&change.path));
        }
        changed
    }

    fn replace(
        &mut self,
        before: Option<&Revision>,
        db: &IndexDatabase,
        next: Option<SourceFile>,
    ) -> bool {
        let next = next.map(|file| {
            // The owner of these words stands for the texts.
            let text = narrowed(TEXTS, 0, || file_facts::text(db, file));
            *self.texts.row_mut(file.index()) = Some(text.clone());
            text
        });
        self.counts.change(before, next)
    }
}

#[derive(Default, Clone)]
pub(crate) struct Facts {
    pub paths: Table<Arc<BTreeSet<String>>, { Effect::Files.bit() }>,
    pub store: Table<Arc<LightningStore>, { Effect::Rows.bit() }>,
    /// The file edited last and the document its rows in `store` are of.
    edited: Option<(String, Arc<JsonDocument>)>,
    catalogs: Arc<TextureCatalogs>,
    languages: Table<Arc<BedrockLanguageInputs>, { Effect::Languages.bit() }>,
    pub translations: Table<Arc<ProjectTranslations>, { Effect::Languages.bit() }>,
    scripts: Table<usize, { Effect::Files.bit() }>,
    // Only projects with authored translation keys need this relationship.
    pub words: Table<OnceLock<Words>, { Effect::Words.bit() }>,
    /// Made when someone asks for unused files.
    mentions: Table<OnceLock<Words>, { Effect::Mentions.bit() }>,
    components: Table<Arc<BTreeMap<String, BTreeSet<String>>>, { Effect::Rows.bit() }>,
    /// What is made of the tables above, with the rules for when it is stale.
    pub derived: Derived,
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

/// Whether schemas can read nothing else from `next`. Positions are not names.
fn same_names(old: Option<&LightningFileEntry>, next: Option<&LightningFileEntry>) -> bool {
    match (old, next) {
        (Some(old), Some(next)) => old.same_references(next),
        (old, next) => old.is_none() && next.is_none(),
    }
}

/// Whether a build may change another kind of file now.
fn marks_differ(old: Option<&LightningFileEntry>, next: Option<&LightningFileEntry>) -> bool {
    let [old, next] = [old, next]
        .map(|entry| entry.map(|entry| (&entry.file_type, entry.data(TRANSFORMED_KEY).is_some())));
    old != next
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
        extract: impl Fn(usize) -> Option<SharedLightningEntry>,
    ) -> Self {
        let mut facts = Self::default();
        *facts.paths = paths;
        let mut store = LightningStore::default();
        for (at, &file) in pack.files().iter().enumerate() {
            let path = file.path(pack.db);
            *facts.scripts += usize::from(runtime_script(path, pack.roots));
            facts.set_language(pack.db, path, Some(file));
            if let Some(entry) = extract(at) {
                store.set(path, Some(entry));
            }
        }
        facts.collect_translations();
        let catalogs = store.texture_catalogs();
        store.refresh_textures(&catalogs, pack.roots, &facts.paths);
        facts.catalogs = Arc::new(catalogs);
        *facts.components = Arc::new(custom_components(&store));
        *facts.store = Arc::new(store);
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

    fn set_language(&mut self, db: &IndexDatabase, path: &str, file: Option<SourceFile>) {
        if is_lang_path(path) {
            let docs = &mut Arc::make_mut(&mut self.languages).documents;
            if let Some(file) = file {
                docs.insert(path.into(), Arc::clone(lang_analysis(db, file)));
            } else {
                docs.remove(path);
            }
        } else if is_language_catalog_path(path) {
            let catalogs = &mut Arc::make_mut(&mut self.languages).catalogs;
            if let Some(file) = file {
                catalogs.insert(path.into(), file_facts::text(db, file).clone());
            } else {
                catalogs.remove(path);
            }
        }
    }

    fn collect_translations(&mut self) {
        *self.translations = Arc::new(ProjectTranslations::new(
            self.languages
                .documents
                .iter()
                .map(|(path, doc)| file_contribution(path, Arc::clone(doc)).translations),
        ));
    }

    /// Take over `changes`. Each step first drops what it makes stale
    /// ([`Derived::forget`]), then changes the tables, which are copied only
    /// if a snapshot holds them.
    pub fn apply(&mut self, pack: &Pack<'_>, changes: &[Change]) {
        let roots = pack.roots;
        let mut added_or_removed = Vec::new();
        for change in changes {
            let file = pack.file(&change.path);
            let path = change.path.as_str();
            if change.before.is_some() != file.is_some() {
                if added_or_removed.is_empty() {
                    self.derived.forget(Effect::Files);
                }
                added_or_removed.push(path);
                let paths = Arc::make_mut(&mut self.paths);
                let script = usize::from(runtime_script(path, roots));
                if change.before.is_some() {
                    paths.remove(path);
                    *self.scripts -= script;
                } else {
                    paths.insert(path.to_owned());
                    *self.scripts += script;
                }
            }
        }
        let mut lang = false;
        for change in changes {
            let path = change.path.as_str();
            if is_lang_path(path) || is_language_catalog_path(path) {
                self.derived.forget(Effect::Languages);
                self.set_language(pack.db, path, pack.file(path));
                lang |= is_lang_path(path);
            }
        }
        if lang {
            self.collect_translations();
            let namespace = pack.settings().namespace.as_deref();
            if self.authored_keys(namespace).next().is_none() {
                self.words.take();
            }
        }
        let reworded = |words: Option<&mut Words>| words.is_some_and(|w| w.change(pack, changes));
        if reworded(self.words.get_mut()) {
            // Text can mention a translation without emitting a lightning row.
            self.derived.forget(Effect::Words);
            if let Some(index) = self.derived.index.take() {
                self.derived.reworded_index = Some(index);
            }
        }
        if reworded(self.mentions.get_mut()) {
            self.derived.forget(Effect::Mentions);
        }

        let last = self.edited.take().filter(|_| added_or_removed.is_empty());
        let mut rows = Vec::new();
        // Whether files name something else now, not only somewhere else.
        let (mut catalog, mut names, mut scripts) = (false, false, false);
        for change in changes {
            let path = change.path.as_str();
            let file = pack.file(path);
            let held = self.store.shared(path);
            let old = held.map(SharedLightningEntry::value);
            let document = OnceCell::new();
            let from = last
                .as_ref()
                .filter(|(last, _)| last == path)
                .and_then(|(_, document)| Some((held?, &**document)));
            let mut next = file.and_then(|file| {
                file_facts::extract_edit(pack.db, file, roots, &self.paths, from, &document)
            });
            let same = held
                .zip(next.as_ref())
                .is_some_and(|(held, next)| std::ptr::eq(held.value(), next.value()));
            if let Some(entry) = next.as_mut().filter(|_| !same) {
                self.resolve(entry, roots);
            }
            if let ([_], Some(document)) = (changes, document.into_inner()) {
                self.edited = Some((path.to_owned(), document));
            }
            let is_jigsaw = indexing_catalog().is_some_and(|catalog| {
                match catalog.classify_pack_path(path, roots) {
                    FileClassification::Definition(kind) => crate::jigsaw::reads_file_type(kind),
                    // Its content decides, so either side of the edit may have been one.
                    FileClassification::JsonContent { .. } => true,
                    FileClassification::Unknown => false,
                }
            });
            if is_jigsaw {
                self.derived.forget(Effect::Jigsaw);
            }
            let affected = || old.into_iter().chain(next.as_deref());
            if affected().any(|entry| WorldBlockSources::reads_file_type(&entry.file_type)) {
                self.derived.forget(Effect::Blocks);
            }
            if same || old == next.as_deref() {
                continue;
            }
            catalog |= affected().any(|entry| is_resolution_catalog_type(&entry.file_type));
            names |= !same_names(old, next.as_deref());
            scripts |= affected().any(|entry| entry.file_type == "script");
            if marks_differ(old, next.as_deref()) || identifiers_differ(old, next.as_deref()) {
                self.derived.forget(Effect::Content);
            }
            rows.push((path, next));
        }
        if !rows.is_empty() {
            self.derived.forget(Effect::Rows);
            let store = Arc::make_mut(&mut self.store);
            for (path, next) in rows {
                store.set(path, next);
            }
        }
        if !added_or_removed.is_empty() {
            // Only kinds whose rules consult this inventory can gain or
            // lose rows.
            let mut updates = Vec::new();
            let edited: BTreeSet<&str> = changes.iter().map(|c| c.path.as_str()).collect();
            for kind in self.store.kinds().filter(|kind| {
                let need = inventory_need(Some(kind));
                added_or_removed.iter().any(|path| need.reads(path))
            }) {
                for (other, old) in self.store.entries_of_type(kind) {
                    if edited.contains(other) {
                        continue;
                    }
                    let Some(mut entry) = pack
                        .file(other)
                        .and_then(|file| file_facts::extract(pack.db, file, roots, &self.paths))
                    else {
                        continue;
                    };
                    self.resolve(&mut entry, roots);
                    if entry.value() != old {
                        catalog |= is_resolution_catalog_type(&entry.file_type);
                        if marks_differ(Some(old), Some(&entry)) {
                            self.derived.forget(Effect::Content);
                        }
                        updates.push((other.to_owned(), entry));
                    }
                }
            }
            if !updates.is_empty() {
                self.derived.forget(Effect::Rows);
                let store = Arc::make_mut(&mut self.store);
                for (path, entry) in updates {
                    store.set(&path, Some(entry));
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
        if scripts {
            let components = custom_components(&self.store);
            if **self.components != components {
                *self.components = Arc::new(components);
            }
        }
        if names || catalog {
            let store = Arc::clone(&self.store);
            let components = Arc::clone(&self.components);
            self.derived.schema_contexts.update(|last| {
                let last = &last.project.context;
                SchemaContexts::new(last.with_references(Some(store), components))
            });
        }
    }

    pub fn schema_contexts(&self, pack: &Pack<'_>) -> &SchemaContexts {
        self.derived.schema_contexts.get_or_init(|| {
            let store = Arc::clone(&self.store);
            let context = BedrockSchemaContext::new(
                pack.settings().clone(),
                Arc::clone(&self.paths),
                pack.roots.clone(),
                Some(store),
                Arc::clone(&self.components),
            );
            let context = context
                .with_build(match pack.inputs().built {
                    None => BuildState::Unknown,
                    Some(false) => BuildState::Failed,
                    Some(true) => BuildState::Complete,
                })
                .with_custom_sources(pack.inputs().custom_sources);
            SchemaContexts::new(if pack.inputs().config_only {
                context.without_index()
            } else {
                context
            })
        })
    }

    fn context(&self, pack: &Pack<'_>) -> &Arc<BedrockSchemaContext> {
        &self.schema_contexts(pack).project.context
    }

    /// The files a build may still add or change.
    pub fn unbuilt(&self, pack: &Pack<'_>) -> crate::unbuilt::UnbuiltFiles {
        // Stale output content can classify differently from the authored
        // file currently in the index. Only the indexed entry contributes a kind.
        let changed = pack.inputs().built_outputs.iter().map(|output| {
            let path = output.path(pack.db).as_str();
            let kind = self.store.get(path).map(|entry| &*entry.file_type);
            (path, kind)
        });
        crate::unbuilt::UnbuiltFiles::new(
            self.context(pack),
            self.store
                .entries_with(TRANSFORMED_KEY)
                .map(|(path, entry)| (path, &*entry.file_type)),
            changed,
        )
    }

    pub fn index<'o>(
        &self,
        pack: &Pack<'_>,
        keep: &Arc<salp_project_config::keep::KeepList>,
        outputs: impl FnOnce() -> &'o Outputs,
    ) -> &Arc<BedrockProjectIndex> {
        self.derived.index.get_or_init(|| {
            let outputs = outputs();
            let unused = self.unused(pack, outputs);
            if let Some(last) = &self.derived.reworded_index {
                if last.unreferenced_translations() == &**unused {
                    return Arc::clone(last);
                }
            }
            let index = BedrockProjectIndex::from_parts(BedrockProjectIndexParts {
                settings: pack.settings().clone(),
                pack_roots: pack.roots.clone(),
                known_files: Arc::clone(&self.paths),
                custom_components: Arc::clone(&self.components),
                translations: Arc::clone(&self.translations),
                languages: Arc::clone(&self.languages),
                lightning: Arc::clone(&self.store),
                context: Arc::clone(self.context(pack)),
                keep: keep.clone(),
                entity_event_uses: self.store.names_in_all(EVENT_USES),
                component_group_uses: self.store.names_in_all(GROUP_USES),
                built_entity_properties: outputs.properties.clone(),
                unreferenced_translations: unused.clone(),
                unbuilt: Arc::new(self.unbuilt(pack)),
                has_scripts: self.has_scripts(),
            });
            Arc::new(index)
        })
    }

    pub fn has_scripts(&self) -> bool {
        *self.scripts != 0
    }

    pub fn layer(&self, pack: &Pack<'_>) -> &crate::PackLayer {
        self.derived.layer.get_or_init(|| {
            let mut sources = WorldBlockSources::default();
            for &file in pack.files() {
                let kind = file_definition(pack.db, file, pack.roots);
                sources.push(kind, file.path(pack.db), || {
                    let read = || file_facts::json(pack.db, file).clone();
                    narrowed(TEXTS, Effect::Blocks.bit(), read)
                });
            }
            Arc::new(crate::PackLayer::new(
                Arc::clone(&self.store),
                Arc::clone(&self.paths),
                pack.roots.clone(),
                Arc::new(crate::AtlasIndex::build(&self.store)),
                Arc::new(sources),
            ))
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
            .file(path)
            // The text now, broken or not: the caret is in it.
            .map(|file| json_parse(pack.db, file).document())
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

    /// The words of commands, scripts and JSON UI, which can name files.
    pub fn mentions(&self, pack: &Pack<'_>) -> &WordCounts {
        let words = self.mentions.get_or_init(|| Words::new(pack, Named::Files));
        &words.counts
    }

    /// The project's own translation keys nothing else is known to use; see
    /// [`crate::translation_uses`]. File texts are read only when there are
    /// such keys.
    fn unused(&self, pack: &Pack<'_>, outputs: &Outputs) -> &Arc<SortedNames> {
        self.derived.unused_keys.get_or_init(|| {
            // Of all rows, only identifiers and what a build may change.
            let (all, part) = (Effect::Rows.bit(), Effect::Content.bit());
            narrowed(all, part, || Arc::new(self.unused_keys(pack, outputs)))
        })
    }

    fn unused_keys(&self, pack: &Pack<'_>, outputs: &Outputs) -> SortedNames {
        let mut keys = self
            .authored_keys(pack.settings().namespace.as_deref())
            .peekable();
        // Until the files are read, and while a build may add uses, any key
        // may be used.
        if keys.peek().is_none() || self.unbuilt(pack).may_use(None) {
            return SortedNames::default();
        }
        let context = self.context(pack);
        let read_by_build = |path: &str| {
            pack.inputs().built == Some(true)
                && (!(path.ends_with(".json") || path.ends_with(".jsonc"))
                    || pack
                        .inputs
                        .fragments
                        .binary_search_by(|(fragment, _)| fragment.as_str().cmp(path))
                        .is_ok())
        };
        let identifiers = |kind: ContentKind| {
            let mut tables = Vec::new();
            for &file_type in kind.file_types() {
                if context.may_change(file_type) {
                    return None;
                }
                let names = self.store.names_in(file_type, "identifier");
                // A syntax error may hide one.
                let named = |(path, entry): (&str, &LightningFileEntry)| {
                    entry.data("identifier").is_some() || read_by_build(path)
                };
                if names.file_count() != self.store.count(file_type)
                    && !self.store.entries_of_type(file_type).all(named)
                {
                    return None;
                }
                tables.push(names);
            }
            Some(tables)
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
        let words = self
            .words
            .get_or_init(|| Words::new(pack, Named::Translations));
        let uses = KeyUses {
            counts: &words.counts,
            outputs: &outputs.words,
            content: &content,
        };
        SortedNames::new(keys.filter_map(|(name, key)| (!key.used(&uses)).then_some(name)))
    }
}
