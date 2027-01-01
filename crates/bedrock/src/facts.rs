//! What is known about a project across its files: which there are, and the
//! names each one declares and uses. The two have independent
//! lifetimes: a new file can satisfy an existing reference, whereas an edit
//! only changes the rows of that file (or the atlas records it defines).
//!
//! Every table is behind an `Arc`, so a copy of [`Facts`] costs its pointers
//! and an edit copies only the tables a snapshot still holds.
use crate::derived::{Derive, Derived, Fact};
use crate::file_facts;
use crate::index_facts::{
    custom_components, feature_catalog_for, is_lang_path, is_language_catalog_path,
    is_pack_script_path,
};
use crate::index_queries::{
    file_definition, json_parse, lang_analysis, ActiveContext, IndexDatabase, IndexWorkspaceInputs,
    ReadRows, SchemaContextView, SourceFile,
};
use crate::name_words::{NameWords, Named, WordCounts};
use crate::pack_spider::{
    resolves_textures, SharedLightningEntry, TextureCatalogs, EVENT_USES, GROUP_USES,
};
use crate::paged::Paged;
use crate::project_index::{
    file_contribution, BedrockLanguageInputs, BedrockProjectIndexParts, ProjectTranslations,
};
use crate::translation_uses::{
    names_translations, AuthoredKey, ContentIdentifiers, ContentKind, KeyUses,
};
use crate::unused_files::mentions_names;
use crate::{
    BedrockProjectIndex, BedrockProjectSettings, BedrockSchemaContext, LightningStore, PackLayer,
    PackRoots, SortedNames,
};
use salp_bedrock_catalog::BuildState;
use salp_json::JsonDocument;
use salp_project_config::keep::KeepList;
use salp_revision::Revision;
use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::sync::{Arc, Mutex, MutexGuard, OnceLock, PoisonError};

mod changes;
mod inputs;

pub(crate) use changes::Change;
pub(crate) use inputs::{
    BlockFiles, Builds, BuiltOutputs, Content, Effect, Effects, Files, Input, JigsawFiles,
    Languages, Mentions, Project, Rows, SchemaRows, Settings, TranslationWords,
};

/// What facts are derived from.
#[derive(Clone, Copy)]
pub(crate) struct Pack<'a> {
    pub db: &'a IndexDatabase,
    pub inputs: &'a IndexWorkspaceInputs,
    pub settings: &'a BedrockProjectSettings,
    pub keep: &'a Arc<KeepList>,
    /// Facts never see others: those make a new state.
    pub roots: &'a PackRoots,
    /// Unique and in path order.
    pub files: &'a [SourceFile],
    /// The same files.
    pub members: &'a FileSet,
}

/// A set of files, one bit per handle.
#[derive(Clone)]
pub(crate) struct FileSet(Arc<[u64]>);

impl FileSet {
    pub fn new(files: &[SourceFile]) -> Self {
        let len = files.iter().map(|file| file.index() + 1).max().unwrap_or(0);
        let mut bits = vec![0_u64; len.div_ceil(64)];
        for file in files {
            bits[file.index() / 64] |= 1 << (file.index() % 64);
        }
        Self(bits.into())
    }

    pub fn contains(&self, file: SourceFile) -> bool {
        self.0
            .get(file.index() / 64)
            .is_some_and(|bits| bits >> (file.index() % 64) & 1 != 0)
    }
}

/// Where `path` is in `files`, which are in path order.
pub(crate) fn position(db: &IndexDatabase, files: &[SourceFile], path: &str) -> Option<usize> {
    files
        .binary_search_by(|file| file.path(db).as_str().cmp(path))
        .ok()
}

impl<'a> Pack<'a> {
    pub fn file(&self, path: &str) -> Option<SourceFile> {
        Some(self.files[position(self.db, self.files, path)?])
    }

    /// Whether `file` is one of the project's.
    pub fn has(&self, file: SourceFile) -> bool {
        self.members.contains(file)
    }

    pub fn kind(&self, file: SourceFile) -> Option<&'static str> {
        file_definition(self.db, file, self.roots)
    }

    /// Every path with the kind of its file, in path order.
    pub fn kinds(self) -> impl Iterator<Item = (&'a str, Option<&'static str>)> {
        let files = self.files.iter();
        files.map(move |&file| (file.path(self.db).as_str(), self.kind(file)))
    }

    /// What feature groups call the file at `path`, which need not exist.
    pub fn member_kind(&self, path: &str) -> String {
        match self.file(path) {
            Some(file) => self.kind(file).unwrap_or("file").to_owned(),
            None => crate::pack_spider::classify_member_kind(path),
        }
    }
}

/// What the index reads of build outputs it does not hold.
pub(crate) struct Outputs {
    pub properties: Arc<SortedNames>,
    pub words: Arc<[Arc<NameWords>]>,
}

impl Derive for Outputs {
    type From<'a> = BuiltOutputs<'a>;

    fn derive(outputs: Self::From<'_>) -> Self {
        let mut properties = BTreeSet::new();
        let mut words = Vec::new();
        for output in outputs.iter() {
            if let Some(entry) = output.rows() {
                if entry.file_type == "entity" {
                    let names = entry.data("property").into_iter().flatten();
                    properties.extend(names.map(str::to_owned));
                }
            }
            // The index counts the words of its own files.
            if !output.is_indexed() {
                words.push(Arc::clone(output.words()));
            }
        }
        let properties = SortedNames::new(properties.iter().map(String::as_str));
        Self {
            properties: Arc::new(properties),
            words: words.into(),
        }
    }
}

/// Rows of files beside the project's own: stale outputs, and files open
/// beside the output that stands for them. Each is read again after an edit
/// of its file.
pub(crate) struct OtherRows {
    paths: Arc<BTreeSet<String>>,
    roots: PackRoots,
    read: Mutex<HashMap<SourceFile, ReadRows>>,
}

impl Derive for OtherRows {
    type From<'a> = (&'a PackRoots, Files<'a>);

    fn derive((roots, files): Self::From<'_>) -> Self {
        Self {
            paths: Arc::clone(files.paths()),
            roots: roots.clone(),
            read: Mutex::default(),
        }
    }
}

impl OtherRows {
    fn of(&self, db: &IndexDatabase, file: SourceFile) -> Option<SharedLightningEntry> {
        // Every critical section leaves the map whole.
        let held = || self.read.lock().unwrap_or_else(PoisonError::into_inner);
        let generation = file.generation(db);
        if let Some((read, rows)) = held().get(&file) {
            if *read == generation {
                return rows.clone();
            }
        }
        let rows = file_facts::extract(db, file, &self.roots, &self.paths);
        held().insert(file, (generation, rows.clone()));
        rows
    }
}

/// What schemas read of the project, and what they read for files being edited.
pub(crate) struct SchemaContexts {
    pub project: SchemaContextView,
    /// These extend `project`, so they go with it.
    active: Memo<HashMap<SourceFile, Arc<ActiveContext>>>,
}

impl Derive for SchemaContexts {
    type From<'a> = (&'a PackRoots, Files<'a>, Settings<'a>, SchemaRows<'a>);

    const REVISED_AFTER: Effects = Effect::Names.bit();

    fn derive((roots, files, settings, rows): Self::From<'_>) -> Self {
        let inputs = settings.inputs();
        let context = BedrockSchemaContext::new(
            settings.project().clone(),
            Arc::clone(files.paths()),
            roots.clone(),
            Some(rows.store()),
            rows.custom_components(),
        );
        let context = context
            .with_build(match inputs.built {
                None => BuildState::Unknown,
                Some(false) => BuildState::Failed,
                Some(true) => BuildState::Complete,
            })
            .with_custom_sources(inputs.custom_sources);
        Self::new(if inputs.config_only {
            context.without_index()
        } else {
            context
        })
    }

    /// The answers of the last context mostly still hold.
    fn revise(last: Arc<Self>, (.., rows): Self::From<'_>) -> Arc<Self> {
        let last = &last.project.context;
        let context = last.with_references(Some(rows.store()), rows.custom_components());
        Arc::new(Self::new(context))
    }
}

impl SchemaContexts {
    fn new(project: BedrockSchemaContext) -> Self {
        Self {
            project: SchemaContextView {
                context: Arc::new(project),
            },
            active: Memo::default(),
        }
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
        for &file in pack.files {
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
            let text = file_facts::text(db, file);
            *self.texts.row_mut(file.index()) = Some(text.clone());
            text
        });
        self.counts.change(before, next)
    }
}

#[derive(Default, Clone)]
pub(crate) struct Facts {
    pub paths: Arc<BTreeSet<String>>,
    pub store: Arc<LightningStore>,
    /// The file edited last and the document its rows in `store` are of.
    edited: Option<(String, Arc<JsonDocument>)>,
    catalogs: Arc<TextureCatalogs>,
    languages: Arc<BedrockLanguageInputs>,
    pub translations: Arc<ProjectTranslations>,
    scripts: usize,
    /// What is made of the tables around it. A reader can be making results
    /// while this is cloned, so it is cloned before `words` and `mentions`,
    /// which it can have read.
    pub derived: Derived,
    // Only projects with authored translation keys need this relationship.
    pub words: OnceLock<Words>,
    /// Made when someone asks for unused files.
    mentions: OnceLock<Words>,
    components: Arc<BTreeMap<String, BTreeSet<String>>>,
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

impl Facts {
    /// `extract` gives the rows of the file at a position in path order.
    pub fn build(
        pack: &Pack<'_>,
        paths: Arc<BTreeSet<String>>,
        extract: impl Fn(usize) -> Option<SharedLightningEntry>,
    ) -> Self {
        let mut facts = Self {
            paths,
            ..Self::default()
        };
        let mut store = LightningStore::default();
        for (at, &file) in pack.files.iter().enumerate() {
            let path = file.path(pack.db);
            facts.scripts += usize::from(runtime_script(path, pack.roots));
            facts.set_language(pack.db, path, Some(file));
            if let Some(entry) = extract(at) {
                store.set(path, Some(entry));
            }
        }
        facts.collect_translations();
        let catalogs = store.texture_catalogs();
        store.refresh_textures(&catalogs, pack.roots, &facts.paths);
        facts.catalogs = Arc::new(catalogs);
        facts.components = Arc::new(custom_components(&store));
        facts.store = Arc::new(store);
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
        self.translations = Arc::new(ProjectTranslations::new(
            self.languages
                .documents
                .iter()
                .map(|(path, doc)| file_contribution(path, Arc::clone(doc)).translations),
        ));
    }

    pub fn fact<'a, T: Derive>(&'a self, pack: &Pack<'a>) -> &'a Arc<T> {
        let project = Project {
            facts: self,
            pack: *pack,
        };
        Fact::read(project).get()
    }

    /// The rows of `file`, which need not be one of the project's.
    pub fn rows(&self, pack: &Pack<'_>, file: SourceFile) -> Option<SharedLightningEntry> {
        if pack.has(file) {
            return self.store.shared(file.path(pack.db)).cloned();
        }
        self.fact::<OtherRows>(pack).of(pack.db, file)
    }

    pub fn has_scripts(&self) -> bool {
        self.scripts != 0
    }

    pub fn feature_catalog(
        &self,
        roots: &PackRoots,
        kind: &str,
    ) -> Vec<crate::FeatureCatalogEntry> {
        feature_catalog_for(roots, &self.store, &self.translations, kind)
    }

    pub(crate) fn definition_paths(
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

    fn translation_words(&self, pack: &Pack<'_>) -> &WordCounts {
        let words = || Words::new(pack, Named::Translations);
        &self.words.get_or_init(words).counts
    }

    fn mentions(&self, pack: &Pack<'_>) -> &WordCounts {
        let words = || Words::new(pack, Named::Files);
        &self.mentions.get_or_init(words).counts
    }
}

impl Derive for BedrockProjectIndex {
    type From<'a> = (
        &'a PackRoots,
        Files<'a>,
        Rows<'a>,
        Languages<'a>,
        Settings<'a>,
        Builds<'a>,
        Fact<'a, SchemaContexts>,
        Fact<'a, Outputs>,
        Fact<'a, UnusedKeys>,
    );

    const REVISED_AFTER: Effects = Effect::Words.bit();

    fn derive(from: Self::From<'_>) -> Self {
        let (roots, files, rows, languages, settings, builds, contexts, outputs, unused) = from;
        let store = rows.store();
        Self::from_parts(BedrockProjectIndexParts {
            settings: settings.project().clone(),
            pack_roots: roots.clone(),
            known_files: Arc::clone(files.paths()),
            custom_components: Arc::clone(rows.custom_components()),
            translations: Arc::clone(languages.translations()),
            languages: Arc::clone(languages.files()),
            lightning: Arc::clone(store),
            context: Arc::clone(&contexts.get().project.context),
            keep: Arc::clone(settings.keep()),
            entity_event_uses: store.names_in_all(EVENT_USES),
            component_group_uses: store.names_in_all(GROUP_USES),
            built_entity_properties: Arc::clone(&outputs.get().properties),
            unreferenced_translations: Arc::clone(&unused.get().0),
            unbuilt: Arc::new(builds.unbuilt()),
            has_scripts: files.has_scripts(),
        })
    }

    /// Other words matter only if a key gained its first use or lost its last.
    fn revise(last: Arc<Self>, from: Self::From<'_>) -> Arc<Self> {
        let (.., unused) = &from;
        if *last.unreferenced_translations() == *unused.get().0 {
            return last;
        }
        Arc::new(Self::derive(from))
    }
}

impl Derive for PackLayer {
    type From<'a> = (&'a PackRoots, Files<'a>, Rows<'a>, BlockFiles<'a>);

    fn derive((roots, files, rows, blocks): Self::From<'_>) -> Self {
        Self::new(
            Arc::clone(rows.store()),
            Arc::clone(files.paths()),
            roots.clone(),
            Arc::new(crate::AtlasIndex::build(rows.store())),
            Arc::new(blocks.texts()),
        )
    }
}

/// The project's own translation keys nothing else is known to use; see
/// [`crate::translation_uses`].
pub(crate) struct UnusedKeys(Arc<SortedNames>);

impl Derive for UnusedKeys {
    type From<'a> = (
        &'a PackRoots,
        Content<'a>,
        Languages<'a>,
        TranslationWords<'a>,
        Settings<'a>,
        Builds<'a>,
        Fact<'a, Outputs>,
    );

    fn derive(from: Self::From<'_>) -> Self {
        let (roots, content, languages, words, settings, builds, outputs) = from;
        let mut keys = languages
            .authored_keys(settings.project().namespace.as_deref())
            .peekable();
        // Until the files are read, and while a build may add uses, any key
        // may be used. The texts are read only when there are such keys.
        if keys.peek().is_none() || builds.unbuilt().may_use(None) {
            return Self(Arc::default());
        }
        let inputs = settings.inputs();
        let read_by_build = |path: &str| {
            inputs.built == Some(true)
                && (!(path.ends_with(".json") || path.ends_with(".jsonc"))
                    || inputs
                        .fragments
                        .binary_search_by(|(fragment, _)| fragment.as_str().cmp(path))
                        .is_ok())
        };
        let identifiers = |kind: ContentKind| {
            let tables = kind.file_types().iter().map(|&file_type| {
                if builds.may_change(file_type) {
                    return None;
                }
                content.identifiers(file_type, read_by_build)
            });
            tables.collect::<Option<Vec<_>>>()
        };
        // Without the behavior pack, its content is only named.
        let content = if roots.behavior_pack.is_some() {
            ContentIdentifiers {
                entities: identifiers(ContentKind::Entity),
                items: identifiers(ContentKind::Item),
                blocks: identifiers(ContentKind::Block),
            }
        } else {
            ContentIdentifiers::default()
        };
        let uses = KeyUses {
            counts: words.counts(),
            outputs: &outputs.get().words,
            content: &content,
        };
        let unused = keys.filter_map(|(name, key)| (!key.used(&uses)).then_some(name));
        Self(Arc::new(SortedNames::new(unused)))
    }
}
