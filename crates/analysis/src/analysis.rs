//! Retained document and project analysis shared by editor features and lint.

use std::collections::BTreeMap;
use std::sync::{Arc, Mutex, PoisonError};

use crate::queries::{
    active_schema, project_index, validation_context_for_parsed, FunctionIndex, IndexInputs,
    SalpDatabase, SourceFile,
};
use salp_bedrock::BedrockProjectIndex;
use salp_bedrock_catalog::{BedrockCatalog, BedrockValidationContext};
use salp_fs::normalize_slashes;
use salp_json::JsonSourceIndex;
use salp_mcfunction::McfunctionLanguageService;
use salp_molang::MolangLanguageService;
use salp_project_config::RuleSet;
use web_time::Instant;

use crate::diagnostics::{document_findings, DiagnosticsContext};
use crate::documents::{uri_path_string, Document, DocumentInput, DocumentSnapshot, Language};
use crate::indexed_json::IndexedJson;
use crate::languages::Languages;
use crate::live_database::LiveDatabase;
use crate::project::{Project, ProjectConfig, PROJECT_UPDATE_DEBOUNCE};
use crate::transformer::{load_transformers, load_transformers_from_sources, TransformerInfo};
use crate::workspace::{relative_path_in, WorkspaceSnapshot};
use crate::{AnalysisError, LineIndex};

pub(crate) type ProjectIndexHandle = Arc<BedrockProjectIndex>;

pub(crate) struct IncrementalSnapshotState {
    pub(crate) line_index: LineIndex,
    pub(crate) json_index: Option<JsonSourceIndex>,
}

/// What the answers for a file take from the configuration of its project, such
/// as the target version.
#[derive(Clone)]
pub(crate) struct Services {
    pub(crate) molang: MolangLanguageService,
    pub(crate) mcfunction: McfunctionLanguageService,
}

/// Host file changes written to the project but not published to it yet: pass
/// them to [`Analysis::commit_workspace_changes`].
#[derive(Debug, Default)]
#[must_use]
pub struct WorkspaceChanges {
    /// Project inputs or the host revision changed.
    changed: bool,
    /// An extension's manifest changed.
    extensions: bool,
    /// The last `config.json` that parsed.
    config: Option<ProjectConfig>,
    /// The highest host revision.
    revision: u64,
    /// Changed text files, possibly repeated.
    files: Vec<String>,
}

impl WorkspaceChanges {
    /// Text paths affected so far, including children of deleted folders.
    pub fn files(&self) -> &[String] {
        &self.files
    }

    /// Returns whether the host gave a revision.
    fn note_revision(&mut self, project: &mut Project, revision: Option<u64>) -> bool {
        if let Some(revision) = revision {
            project.note_source_revision(revision);
            self.revision = self.revision.max(revision);
        }
        revision.is_some()
    }
}

/// Language analysis state: open documents, the index database, and feature helpers.
pub struct Analysis {
    pub(crate) db: LiveDatabase,
    /// Inputs of documents outside the project, by URI. A document inside it
    /// reads the project's own input for its path instead. Entries outlive a
    /// close so reopening reuses them.
    detached: BTreeMap<String, SourceFile>,
    pub(crate) project: Option<Project>,
    /// Advances whenever project-wide analysis inputs change. Results computed
    /// against an older revision are dropped instead of published.
    pub(crate) project_revision: u64,
    /// See [`Self::finished_builds`].
    finished_builds: u64,
    pub(crate) project_services: Services,
    /// Those of documents outside the project, which no configuration covers.
    outside_services: Services,
    pub(crate) bedrock: Option<BedrockCatalog>,
    /// Extension languages: bundled, then the project's.
    pub(crate) languages: Languages,
    pub(crate) transformers: Arc<[TransformerInfo]>,
    /// `salp.check.rules` severity overrides applied to every published diagnostic.
    pub(crate) rules: Arc<RuleSet>,
    functions: Mutex<FunctionIndex>,
    pub(crate) last_edit: u64,
    pub(crate) documents: BTreeMap<String, Document>,
    pub(crate) scripts: crate::typescript::ScriptCache,
    /// Index warmup left for idle polls on threadless hosts.
    index_warmup: Option<crate::index_warmup::IndexWarmup>,
    /// Threads warming the installed project's facts (native hosts).
    #[cfg(not(target_arch = "wasm32"))]
    pub(crate) background_warmup: Option<crate::index_warmup::BackgroundWarmup>,
    /// The host filesystem ignores path case ([`Self::set_case_insensitive_paths`]).
    case_insensitive_paths: bool,
    artifact_editor: Option<String>,
}

impl std::fmt::Debug for Analysis {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Analysis")
            .field("documents", &self.documents.len())
            .field("project", &self.project.as_ref().map(Project::root_uri))
            .finish_non_exhaustive()
    }
}

impl Analysis {
    pub fn try_new() -> Result<Self, AnalysisError> {
        Self::try_with_database(SalpDatabase::new())
    }

    /// Tell the engine the project's filesystem ignores path case, so an
    /// editor URI spelled differently from the file on disk names the same
    /// input. Applies from the next installed project.
    pub fn set_case_insensitive_paths(&mut self, case_insensitive: bool) {
        self.case_insensitive_paths = case_insensitive;
    }

    /// Receive the outputs of builds of this project with this editor's overlays.
    pub fn share_artifacts(
        &mut self,
        store: Arc<salp_source::ArtifactStore>,
        editor: Option<String>,
    ) {
        self.artifact_editor = editor;
        self.db.write().set_artifacts(store);
    }

    fn try_with_database(db: SalpDatabase) -> Result<Self, AnalysisError> {
        let bedrock = BedrockCatalog::bundled()?;
        let services = Services {
            molang: MolangLanguageService::default(),
            mcfunction: McfunctionLanguageService::default(),
        };
        Ok(Self {
            db: LiveDatabase::new(db),
            detached: BTreeMap::new(),
            project: None,
            project_revision: 0,
            finished_builds: 0,
            project_services: services.clone(),
            outside_services: services,
            bedrock: Some(bedrock),
            transformers: load_transformers().into(),
            languages: Languages::bundled(),
            rules: Arc::default(),
            functions: Mutex::default(),
            last_edit: 0,
            documents: BTreeMap::new(),
            scripts: Default::default(),
            index_warmup: None,
            #[cfg(not(target_arch = "wasm32"))]
            background_warmup: None,
            case_insensitive_paths: false,
            artifact_editor: None,
        })
    }

    /// Write an open buffer's text into its one input: the overlay of the
    /// project's input for its path, else a detached input for its URI. The
    /// project republishes the overlay at `due`.
    pub(crate) fn write_document_input(
        &mut self,
        uri: &str,
        content: salp_revision::Revision,
        base: Option<salp_source::ParseBase>,
        due: Instant,
    ) -> DocumentInput {
        let db = self.db.write();
        if let Some(project) = self.project.as_mut() {
            let path = self
                .documents
                .get(uri)
                .and_then(|document| document.input)
                .filter(|input| input.workspace.is_some())
                .map(|input| input.file.path(db).clone())
                .or_else(|| project.editor_path(uri));
            if let Some(path) = path.filter(|path| !path.is_empty()) {
                Self::promote_document(db, &mut self.detached, uri);
                return DocumentInput {
                    file: project
                        .set_overlay(db, path, content, base, due)
                        .expect("an overlay keeps its path's input"),
                    workspace: Some(project.input),
                };
            }
        }
        Self::write_detached(db, &mut self.detached, uri, content, base)
    }

    fn write_detached(
        db: &mut IndexInputs,
        detached: &mut BTreeMap<String, SourceFile>,
        uri: &str,
        content: salp_revision::Revision,
        base: Option<salp_source::ParseBase>,
    ) -> DocumentInput {
        let file = match detached.get(uri) {
            Some(&file) => {
                if !file.revision(db).same(&content) {
                    file.set_revision(db, content);
                    salp_source::set_parse_base(db, file, base);
                }
                file
            }
            None => {
                let file = SourceFile::new(db, uri_path_string(uri), content, true);
                detached.insert(uri.to_owned(), file);
                file
            }
        };
        DocumentInput {
            file,
            workspace: None,
        }
    }

    fn promote_document(
        db: &mut IndexInputs,
        detached: &mut BTreeMap<String, SourceFile>,
        uri: &str,
    ) {
        if let Some(file) = detached.remove(uri) {
            Self::empty_detached(db, file);
        }
    }

    pub(crate) fn release_detached(&mut self, uri: &str) {
        if let Some(&file) = self.detached.get(uri) {
            Self::empty_detached(self.db.write(), file);
        }
    }

    /// Keep a detached handle reusable without retaining the closed text.
    fn empty_detached(db: &mut IndexInputs, file: SourceFile) {
        file.set_revision(db, "".into());
        salp_source::set_parse_base(db, file, None);
    }

    /// The input of an open document, carried on the document.
    pub(crate) fn source_file(&self, uri: &str) -> Option<SourceFile> {
        self.documents.get(uri)?.input.map(|input| input.file)
    }

    pub fn project_revision(&self) -> u64 {
        self.project_revision
    }

    /// How often the index took in a build that has read all of the project,
    /// which settles what is missing or unused.
    pub fn finished_builds(&self) -> u64 {
        self.finished_builds
    }

    /// Advance the project revision, never below a host-supplied revision.
    pub(crate) fn bump_project_revision(&mut self, at_least: u64) {
        self.project_revision = (self.project_revision + 1).max(at_least);
    }

    /// Install a workspace snapshot. The config is validated before any state
    /// changes, so a rejected snapshot leaves the previous project in place.
    pub fn install_project(&mut self, snapshot: WorkspaceSnapshot) -> Result<(), AnalysisError> {
        self.install_snapshot(snapshot, false)
    }

    /// Install a snapshot of the configuration alone, for a host that reads
    /// the project's files later and then calls [`Self::install_project`].
    /// Until then no name is reported as missing.
    pub fn install_project_config(
        &mut self,
        snapshot: WorkspaceSnapshot,
    ) -> Result<(), AnalysisError> {
        self.install_snapshot(snapshot, true)
    }

    fn install_snapshot(
        &mut self,
        snapshot: WorkspaceSnapshot,
        config_only: bool,
    ) -> Result<(), AnalysisError> {
        let snapshot = snapshot.normalized();
        let config = {
            let files = snapshot.files.iter();
            let extensions = salp_workspace::ExtensionFiles::from_manifests(
                files.map(|file| (file.path.as_str(), file.source.as_ref())),
            );
            ProjectConfig::parse(&snapshot.config_source, &extensions)?
        };
        let db = self.db.write();
        let mut editors = Vec::with_capacity(self.documents.len());
        for document in self.documents.values_mut() {
            let uri = &document.uri;
            match relative_path_in(&snapshot.root_uri, uri, self.case_insensitive_paths) {
                Some(path) if !path.is_empty() => {
                    Self::promote_document(db, &mut self.detached, uri);
                    editors.push((path, document));
                }
                _ => {
                    document.input = Some(Self::write_detached(
                        db,
                        &mut self.detached,
                        uri,
                        document.text.clone(),
                        None,
                    ));
                }
            }
        }
        let project = Project::new(
            db,
            snapshot,
            config_only,
            &config,
            self.project.take(),
            editors,
            self.case_insensitive_paths,
        );
        let (input, source_revision) = (project.input, project.source_revision());
        self.project = Some(project);
        // WASM has no threads to warm on; idle polls do it in steps.
        self.index_warmup =
            cfg!(target_arch = "wasm32").then(crate::index_warmup::IndexWarmup::default);
        self.refresh_transformers();
        self.apply_project_config(&config);
        self.bump_project_revision(source_revision);
        // Warm without waiting: an index build or job that needs a file first
        // computes it.
        #[cfg(not(target_arch = "wasm32"))]
        {
            self.background_warmup = crate::index_warmup::warm_index_facts(&self.db, input);
        }
        #[cfg(target_arch = "wasm32")]
        let _ = input;
        Ok(())
    }

    /// Install the extension languages hosts loaded with
    /// [`Languages::load`]. Open documents are detected again, so a file
    /// whose language arrived or left gets its new analysis; they keep it when
    /// only the installed extensions differ, which findings alone read.
    /// `false` when `languages` equal the installed ones, which stay.
    pub fn set_languages(&mut self, languages: Languages) -> bool {
        if self.languages == languages {
            return false;
        }
        self.db.reconfigure();
        let redetect = !self.languages.same_languages(&languages);
        self.languages = languages;
        let uris = if redetect {
            self.documents.keys().cloned().collect()
        } else {
            Vec::new()
        };
        for uri in uris {
            let previous = &self.documents[&uri];
            let document = self.new_document(
                &uri,
                previous.language_id.clone(),
                previous.version,
                previous.text.clone(),
                None,
                previous.input,
            );
            self.documents.insert(uri, document);
        }
        self.bump_project_revision(0);
        true
    }

    pub fn languages(&self) -> &Languages {
        &self.languages
    }

    /// Whether analysis reads files at `path`: a built-in or extension language.
    pub(crate) fn is_supported_path(&self, path: &str) -> bool {
        self.languages.supports(path)
    }

    fn refresh_transformers(&mut self) {
        self.transformers = match &self.project {
            Some(project) => load_transformers_from_sources(
                project
                    .files()
                    .filter(|(path, _)| salp_project_config::extension::is_manifest_path(path))
                    .map(|(path, file)| (path, file.revision(&self.db))),
            )
            .into(),
            None => load_transformers().into(),
        };
    }

    /// Point the catalog and the language services at `config`.
    fn apply_project_config(&mut self, config: &ProjectConfig) {
        self.db.reconfigure();
        if *self.rules != config.rules {
            self.rules = Arc::new(config.rules.clone());
        }
        if let (Some(catalog), Some(project)) = (&self.bedrock, &self.project) {
            self.bedrock = Some(catalog.with_pack_roots(
                uri_path_string(project.root_uri()),
                config.pack_roots.clone(),
            ));
        }
        // Embedded regions and schema-backed completions depend on pack routing
        // as well as source text. Retire snapshots made under the old config.
        for document in self.documents.values_mut() {
            if document.language == Language::Json {
                document.analysis = Arc::default();
                document.path_definition = None;
                let definition = self
                    .bedrock
                    .as_ref()
                    .and_then(|_| document.input?.definition(&self.db));
                document
                    .snapshot
                    .reset_editor_definition(self.bedrock.as_ref(), definition);
            }
        }
        // Foreground requests and background jobs share these configured
        // services, so both honour the project's target version and toggles.
        self.project_services = Services {
            molang: MolangLanguageService::default()
                .with_target_version(config.requires.target_version.clone()),
            mcfunction: McfunctionLanguageService::with_context(config.requires.clone()),
        };
    }

    /// When an open buffer's project publication is due.
    pub(crate) fn overlay_due(debounce: bool) -> Instant {
        let now = Instant::now();
        if debounce {
            now + PROJECT_UPDATE_DEBOUNCE
        } else {
            now
        }
    }

    /// Record a saved buffer as the file's disk text. Returns whether project
    /// inputs changed (a saved `config.json` retargets the project).
    pub fn record_saved_document(&mut self, uri: &str) -> bool {
        let Some(document) = self.documents.get(uri) else {
            return false;
        };
        let Some(input) = document.input.filter(|input| input.workspace.is_some()) else {
            return false;
        };
        let path = input.file.path(&self.db);
        let text = document.text.clone();
        if path == "config.json" {
            return self.apply_workspace_file_revision("config.json", Some(text), None);
        }
        let path = path.clone();
        self.project
            .as_mut()
            .expect("project input")
            .set_saved(self.db.write(), path, text);
        false
    }

    /// Keep a surviving editor's overlay until the last view closes.
    /// Returns whether project inputs changed.
    pub(crate) fn remove_document_overlay(&mut self, document: &Document) -> bool {
        let Some(input) = document.input.filter(|input| input.workspace.is_some()) else {
            return false;
        };
        let path = input.file.path(&self.db);
        let project = self.project.as_mut().expect("project input");
        if project.overlay(path).is_none() {
            return false;
        }
        let surviving = self
            .documents
            .values()
            .filter(|other| other.input == Some(input))
            .max_by_key(|other| other.edited);
        if surviving.is_some_and(|other| other.edited > document.edited) {
            return false;
        }
        let path = path.clone();
        let db = self.db.write();
        if let Some(other) = surviving {
            project.set_overlay(db, path, other.text.clone(), None, Instant::now());
        } else {
            project.remove_overlay(db, path);
        }
        self.commit_project()
    }

    /// Commit due project changes. Returns whether inputs changed.
    pub fn commit_project(&mut self) -> bool {
        let Some(project) = self.project.as_mut() else {
            return false;
        };
        let mut changed = project.has_due();
        let extensions_changed = changed && project.has_transformer_changes();
        if changed {
            changed = project.commit_due(self.db.write());
        }
        if changed && extensions_changed {
            self.refresh_transformers();
        }
        if self.adopt_effective_outputs() {
            changed = true;
            let project = self.project.as_ref().expect("checked above");
            if *project.input.built(&self.db) == Some(true) {
                self.finished_builds += 1;
            }
        }
        if changed {
            self.bump_project_revision(0);
        }
        #[cfg(not(target_arch = "wasm32"))]
        if !self.has_pending_project_changes() {
            self.resume_background_warmup();
        }
        changed
    }

    /// Forget a finished warmup, and restart one whose project has other files
    /// or pack roots by now. Edits leave it running.
    #[cfg(not(target_arch = "wasm32"))]
    fn resume_background_warmup(&mut self) {
        let Some(warmup) = &self.background_warmup else {
            return;
        };
        let input = self.project.as_ref().map(|project| project.input);
        if warmup.finished() {
            self.background_warmup = None;
        } else if input.is_none_or(|input| !warmup.covers(&self.db, input)) {
            self.background_warmup =
                input.and_then(|input| crate::index_warmup::warm_index_facts(&self.db, input));
        }
    }

    /// See [`Project::set_build`].
    pub(crate) fn set_build(&mut self, outputs: Option<&salp_source::OutputList>) {
        if let Some(project) = self.project.as_mut() {
            project.set_build(self.db.write(), outputs);
            self.bump_project_revision(0);
            #[cfg(not(target_arch = "wasm32"))]
            self.resume_background_warmup();
        }
    }

    /// Adopt the outputs a build of this root last prepared, if they are new:
    /// fresh outputs index the root's effective content (generated files,
    /// transformed results) without parsing it again. This is the language
    /// engine's acceptance point for build results; it runs on the session's
    /// own actor between requests, never while a request reads the index.
    pub(crate) fn adopt_effective_outputs(&mut self) -> bool {
        let Some(store) = self.artifacts() else {
            return false;
        };
        let Some(project) = self.project.as_mut() else {
            return false;
        };
        if project.follows(store.output_revision()) {
            return false;
        }
        let state = store.output_state(self.artifact_editor.as_deref());
        if project.accept_effective(&state.latest, self.artifact_editor.as_deref()) {
            return project.replace_effective(self.db.write(), &state);
        }
        if !project.follow_outputs(&state) {
            return false;
        }
        project.publish_build(self.db.write())
    }

    fn artifacts(&self) -> Option<Arc<salp_source::ArtifactStore>> {
        self.db.artifacts().cloned()
    }

    /// Whether a running build may change what the index reads, or did since
    /// the last commit.
    pub fn awaits_effective_outputs(&self) -> bool {
        self.project
            .as_ref()
            .zip(self.artifacts())
            .is_some_and(|(project, store)| {
                let state = || store.output_state(self.artifact_editor.as_deref());
                store.expects_outputs() || project.has_output_news(&state())
            })
    }

    /// Tell the engine that builds which start from now on read the editor
    /// text it holds.
    pub fn share_edits(&mut self) {
        if let Some((project, store)) = self.artifacts().and_then(|store| {
            let project = self.project.as_mut()?;
            Some((project, store))
        }) {
            project.share_edits(|| store.begin_outputs());
        }
    }

    /// Commit every pending change, including debounced editor overlays, so a
    /// whole-project pass sees exactly what the editors show.
    pub fn commit_project_now(&mut self) -> bool {
        let Some(project) = self.project.as_mut() else {
            return false;
        };
        project.expedite_pending();
        self.commit_project()
    }

    /// True until the cooperative index warmup has finished.
    pub fn has_index_warmup(&self) -> bool {
        self.index_warmup.is_some()
    }

    /// Start the cooperative warmup where `install_project` would not (tests
    /// of hosts with threads).
    #[doc(hidden)]
    pub fn start_index_warmup(&mut self) {
        if self.project.is_some() {
            self.index_warmup = Some(crate::index_warmup::IndexWarmup::default());
        }
    }

    /// Advance the cooperative index warmup until `deadline`. Results are
    /// memoized, so a request that arrives first computes only what is left.
    pub fn warm_index(&mut self, deadline: Option<Instant>) {
        let (Some(warmup), Some(project)) = (self.index_warmup.as_mut(), self.project.as_ref())
        else {
            self.index_warmup = None;
            return;
        };
        let expired = || deadline.is_some_and(|deadline| Instant::now() >= deadline);
        if !warmup.step(&self.db, project.input, &expired) {
            self.index_warmup = None;
        }
    }

    pub fn has_pending_project_changes(&self) -> bool {
        self.project.as_ref().is_some_and(Project::has_pending)
    }

    /// When the next debounced project change is due for commit.
    pub fn next_project_commit(&self) -> Option<Instant> {
        self.project.as_ref().and_then(Project::next_due)
    }

    pub(crate) fn project_input(&self, uri: &str) -> Option<crate::queries::ProjectWorkspaceInput> {
        let project = self.project.as_ref()?;
        project.relative_path(uri)?;
        Some(project.input)
    }

    /// Query every feature group from the retained project index.
    pub fn pack_feature_groups(&self) -> Vec<salp_bedrock::FeatureGroup> {
        let Some(project) = self.project.as_ref() else {
            return Vec::new();
        };
        salp_bedrock::index_queries::pack_feature_groups(&self.db, project.input)
            .groups
            .clone()
    }

    pub fn pack_feature_group(&self, path: &str) -> Option<salp_bedrock::FeatureGroup> {
        let input = self.project.as_ref()?.input;
        salp_bedrock::index_queries::pack_feature_group(&self.db, input, path)
            .groups
            .into_iter()
            .next()
    }

    /// What a jigsaw preview reads from the retained index (the jigsaw view,
    /// template entries and bytes), detached so assembly runs elsewhere.
    pub fn jigsaw_preview_sources(
        &self,
        source_path: &str,
    ) -> Option<
        Result<
            salp_bedrock::index_queries::JigsawPreviewSources,
            salp_bedrock::JigsawPackIndexError,
        >,
    > {
        let input = self.project.as_ref()?.input;
        Some(salp_bedrock::index_queries::jigsaw_preview_sources(
            &self.db,
            input,
            source_path,
        ))
    }

    pub fn pack_model_assets(&self, path: &str) -> salp_bedrock::ModelAssets {
        let Some(project) = self.project.as_ref() else {
            return salp_bedrock::ModelAssets::default();
        };
        salp_bedrock::index_queries::pack_model_assets(&self.db, project.input, path).assets
    }

    pub fn pack_feature_visual(&self, path: &str) -> salp_bedrock::FeatureVisual {
        let Some(project) = self.project.as_ref() else {
            return salp_bedrock::FeatureVisual::None;
        };
        salp_bedrock::index_queries::pack_feature_visual(&self.db, project.input, path).visual
    }

    /// The project index as a layer, unsaved buffers included, to layer
    /// over a vanilla release.
    pub fn pack_layer(&self) -> Option<salp_bedrock::PackLayer> {
        let project = self.project.as_ref()?;
        Some(salp_bedrock::index_queries::pack_layer(&self.db, project.input).layer)
    }

    pub fn pack_feature_catalog(&self, kind: &str) -> Vec<salp_bedrock::FeatureCatalogEntry> {
        let Some(project) = self.project.as_ref() else {
            return Vec::new();
        };
        salp_bedrock::index_queries::pack_feature_catalog(&self.db, project.input, kind).entries
    }

    pub(crate) fn definition_targets(
        &self,
        uri: &str,
        path: &str,
        pointer: &str,
    ) -> salp_bedrock::index_queries::DefinitionTargets {
        let Some(input) = self.project_input(uri) else {
            return Default::default();
        };
        salp_bedrock::index_queries::definition_targets(&self.db, input, path, pointer)
    }
    pub fn lightning_paths(
        &self,
        kinds: Vec<String>,
        key: String,
        matches: Vec<String>,
        all: bool,
    ) -> Vec<String> {
        let Some(input) = self.project.as_ref().map(|project| project.input) else {
            return Vec::new();
        };
        salp_bedrock::index_queries::lightning_paths(&self.db, input, &kinds, &key, &matches, all)
            .paths
    }
    /// The values the schema location `reference` allows, as completion
    /// offers them: its enums and vanilla catalogs, and what the project's
    /// index declares for its references. Sorted, each once.
    pub fn schema_values(&self, reference: &str) -> Vec<String> {
        let Some(catalog) = self.bedrock.as_ref() else {
            return Vec::new();
        };
        let context = match self.project.as_ref() {
            Some(project) => Arc::clone(
                &salp_bedrock::index_queries::schema_context(&self.db, project.input).context,
            ),
            None => Default::default(),
        };
        let mut values = catalog.values_for_schema_reference(reference, &context);
        values.sort();
        values.dedup();
        values
    }

    /// Vanilla's materials with the project's over them.
    pub fn materials(&self) -> salp_bedrock::materials::MaterialLibrary {
        material_library(self.project_index())
    }

    /// Those the document at `uri` can use.
    pub(crate) fn materials_for(&self, uri: &str) -> salp_bedrock::materials::MaterialLibrary {
        material_library(self.project_index_handle(uri))
    }

    pub fn lightning_data(
        &self,
        kind: String,
        path: Option<String>,
        key: Option<String>,
    ) -> BTreeMap<String, Vec<String>> {
        let Some(input) = self.project.as_ref().map(|project| project.input) else {
            return BTreeMap::new();
        };
        let mut values = salp_bedrock::index_queries::cache_data(
            &self.db,
            input,
            &kind,
            path.as_deref(),
            key.as_deref(),
        )
        .values;
        // A key asked of the whole project is answered, too, when nothing has it.
        if let (None, Some(key)) = (path, key) {
            values.entry(key).or_default();
        }
        values
    }

    pub fn project_index(&self) -> Option<ProjectIndexHandle> {
        let input = self.project.as_ref()?.input;
        Some(Arc::clone(project_index(&self.db, input)))
    }

    /// The services for the document at `uri`: the project's, unless one is
    /// open that it does not belong to.
    pub(crate) fn services(&self, uri: &str) -> &Services {
        match &self.project {
            Some(project) if !project.contains(uri) => &self.outside_services,
            _ => &self.project_services,
        }
    }

    /// The project index, when `uri` belongs to the project.
    pub(crate) fn project_index_handle(&self, uri: &str) -> Option<ProjectIndexHandle> {
        let input = self.project_input(uri)?;
        Some(Arc::clone(project_index(&self.db, input)))
    }

    pub(crate) fn project_functions(
        &self,
        input: crate::queries::ProjectWorkspaceInput,
    ) -> Arc<crate::queries::FunctionPages> {
        self.functions
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .update(&self.db, input)
    }

    pub(crate) fn function_workspace_index_for(
        &self,
        uri: &str,
    ) -> Option<Arc<crate::queries::FunctionPages>> {
        let input = self.project_input(uri)?;
        Some(self.project_functions(input))
    }

    /// Whole-word locations across the project, when `uri` belongs to it.
    pub(crate) fn project_word_locations(
        &self,
        uri: &str,
        word: &str,
    ) -> Option<Vec<lsp_types::Location>> {
        let input = self.project_input(uri)?;
        Some(crate::navigation::word_locations(&self.db, input, word))
    }

    /// `.lang` keys and JSON string values equal to `key` across the project.
    pub(crate) fn project_translation_locations(
        &self,
        uri: &str,
        key: &str,
    ) -> Vec<lsp_types::Location> {
        self.project_input(uri)
            .map(|input| crate::navigation::translation_locations(&self.db, input, key))
            .unwrap_or_default()
    }

    /// URIs of project files that no editor has open and that have
    /// diagnostics (JSON, Molang, mcfunction, `.lang`).
    /// Project files no editor has open, outside of packages and in a
    /// supported language: project-relative paths in path order.
    pub fn closed_project_files(&self) -> Vec<&str> {
        let Some(project) = self.project.as_ref() else {
            return Vec::new();
        };
        let mut open = self
            .documents
            .keys()
            .filter_map(|uri| self.relative_path(uri))
            .collect::<Vec<_>>();
        open.sort_unstable();
        project
            .files()
            .map(|(path, _)| path)
            .filter(|path| {
                !path.split('/').any(|part| part == "node_modules")
                    && !salp_fs::layout::is_internal(path)
                    && self.is_supported_path(path)
                    && open
                        .binary_search_by(|open| open.as_str().cmp(path))
                        .is_err()
            })
            .collect()
    }

    /// Strip a host workspace root using the host's case rules. Unlike
    /// project_relative_path, keep the editor's spelling inside the root.
    pub fn workspace_relative_path(&self, root: &str, uri: &str) -> Option<String> {
        relative_path_in(root, uri, self.case_insensitive_paths)
    }

    pub(crate) fn case_insensitive_paths(&self) -> bool {
        self.case_insensitive_paths
    }

    pub fn document_revision(&self, uri: &str) -> Option<&salp_revision::Revision> {
        Some(&self.documents.get(uri)?.text)
    }

    /// The path and effective text of the live project input bound to this
    /// editor. Two editor URIs can share one input.
    pub fn project_document_revision(&self, uri: &str) -> Option<(&str, &salp_revision::Revision)> {
        let input = self.documents.get(uri)?.input?;
        input.workspace?;
        let path = input.file.path(&self.db);
        Some((path, input.file.revision(&self.db)))
    }

    /// The spelling of the project's live file at `path`, on a host that
    /// ignores case; `path` itself without one.
    pub fn project_spelling(&self, path: &str) -> String {
        self.project
            .as_ref()
            .and_then(|project| project.live_spelling(path))
            .unwrap_or(path)
            .to_owned()
    }

    /// The project-relative path of `uri`, when it lies inside the project.
    pub fn project_relative_path(&self, uri: &str) -> Option<String> {
        self.relative_path(uri)
    }

    /// Everything closed files' diagnostics depend on besides their own
    /// text: the project's declarations, the rule configuration and, for
    /// script files, the code and JSON they import. Planners keep the value of
    /// their last sweep and compare it with the current one.
    pub fn sweep_inputs(&self) -> Option<SweepInputs> {
        let project = self.project.as_ref()?;
        let declarations =
            salp_bedrock::index_queries::project_declarations(&self.db, project.input);
        // Script findings depend on imported code, declaration packages, and
        // compiler configs, including changes that do not affect Bedrock IDs.
        // Other JSON never reaches the checker.
        let scripts = (project.script_members != 0).then(|| {
            let checked = self.script_snapshot(None);
            project
                .files()
                .filter(|(path, _)| {
                    salp_typescript::is_script(path)
                        || checked.as_ref().is_some_and(|checked| checked.reads(path))
                })
                .map(|(path, file)| ScriptInput {
                    path: path.to_owned(),
                    content: file.revision(&self.db).clone(),
                })
                .collect()
        });
        Some(SweepInputs {
            declarations,
            rules: Arc::clone(&self.rules),
            installed: self.languages.installed().cloned(),
            scripts,
        })
    }

    /// Digests of [`Self::sweep_inputs`] for keys that outlive the process,
    /// such as the persisted lint cache.
    pub fn project_sweep_fingerprint(&self) -> Option<SweepFingerprint> {
        use std::hash::{Hash, Hasher};

        let inputs = self.sweep_inputs()?;
        let mut hasher = std::collections::hash_map::DefaultHasher::new();
        inputs.declarations.digest().hash(&mut hasher);
        if let Some(project) = self.project.as_ref() {
            (*project.input.built(&self.db)).hash(&mut hasher);
        }
        inputs.rules.cache_key().hash(&mut hasher);
        inputs.installed.hash(&mut hasher);
        self.languages.fingerprint().hash(&mut hasher);
        let bedrock = hasher.finish();
        if let Some(scripts) = &inputs.scripts {
            salp_typescript::ENGINE_VERSION.hash(&mut hasher);
            for script in scripts.iter() {
                script.path.hash(&mut hasher);
                script.content.hash(&mut hasher);
            }
        }
        Some(SweepFingerprint {
            bedrock,
            scripts: hasher.finish(),
        })
    }

    /// The committed project input behind `uri`, for analyzing a closed file.
    pub(crate) fn project_source_file(&self, uri: &str) -> Option<SourceFile> {
        let project = self.project.as_ref()?;
        project.file(&self.relative_path(uri)?)
    }

    /// The parse the project index keeps for a committed project JSON file.
    pub(crate) fn project_json(
        &self,
        relative_path: &str,
    ) -> Option<salp_bedrock::index_queries::ParsedDocument> {
        if Language::detect(relative_path, "") != Language::Json {
            return None;
        }
        let file = self.project.as_ref()?.file(relative_path)?;
        Some(salp_bedrock::index_queries::parsed_document(&self.db, file).clone())
    }

    /// `relative_path` as the index names things in it.
    pub(crate) fn indexed_json(&self, relative_path: &str) -> Option<IndexedJson> {
        if Language::detect(relative_path, "") != Language::Json {
            return None;
        }
        let file = self.project.as_ref()?.file(relative_path)?;
        Some(IndexedJson::read(&self.db, file))
    }

    /// Committed source of a project file. The project index holds only
    /// cross-file facts, so consumers that need file text read it here.
    pub fn project_source(&self, relative_path: &str) -> Option<salp_revision::Revision> {
        let file = self.project.as_ref()?.file(relative_path)?;
        Some(file.revision(&self.db).clone())
    }

    /// The source stamp is unique across snapshots. A watcher can report a
    /// different disk revision while an editor still owns this input.
    pub fn source_stamp(&self, path: &str, text: &salp_revision::Revision) -> Option<u64> {
        let file = self.project.as_ref()?.file(path)?;
        file.revision(&self.db)
            .same(text)
            .then(|| file.generation(&self.db))
    }

    /// Saved text the project holds for `relative_path`, so a host installing
    /// a snapshot reuses it instead of copying equal text again.
    pub fn saved_project_source(&self, relative_path: &str) -> Option<salp_revision::Revision> {
        let path = normalize_slashes(relative_path.trim_start_matches('/'));
        self.project.as_ref()?.saved_source(&path).cloned()
    }

    /// Project-relative path for a URI inside the project.
    pub(crate) fn relative_path(&self, uri: &str) -> Option<String> {
        if let Some((path, _)) = self.project_document_revision(uri) {
            return Some(path.to_owned());
        }
        self.project.as_ref()?.relative_path(uri)
    }

    pub fn project_file_uri(&self, relative_path: &str) -> Option<String> {
        Some(self.project.as_ref()?.file_uri(relative_path))
    }

    /// Full-document (or ranged) semantic tokens for an open document.
    pub fn semantic_token_data(&self, uri: &str, range: Option<crate::SourceRange>) -> Box<[u32]> {
        let Some(document) = self.documents.get(uri) else {
            return Box::default();
        };
        crate::semantic_tokens::document_tokens(
            Some(&self.db),
            self.services(uri),
            &self.bedrock,
            document,
            range.map(crate::lsp_range),
        )
    }

    /// The project's files in the folder `directory`, at any depth.
    pub fn project_files_under(&self, directory: &str) -> Vec<String> {
        let Some(project) = &self.project else {
            return Vec::new();
        };
        project.files_under(directory)
    }

    /// Reuse an existing allocation when the host only provides a string.
    pub fn reuse_saved_text(&self, path: &str, text: &str) -> salp_revision::Revision {
        self.saved_project_source(path)
            .filter(|held| held.equals(text))
            .unwrap_or_else(|| text.into())
    }

    /// Apply a host file change to the project; deleting a folder deletes the
    /// files in it. Returns whether project inputs (or the host revision)
    /// changed.
    pub fn apply_workspace_file_change(
        &mut self,
        relative_path: &str,
        source: Option<&str>,
        revision: Option<u64>,
    ) -> bool {
        let source = source.map(|text| self.reuse_saved_text(relative_path, text));
        self.apply_workspace_file_revision(relative_path, source, revision)
    }

    /// Publish the host file without copying an existing revision.
    fn apply_workspace_file_revision(
        &mut self,
        relative_path: &str,
        source: Option<salp_revision::Revision>,
        revision: Option<u64>,
    ) -> bool {
        let mut changes = WorkspaceChanges::default();
        self.write_workspace_file(&mut changes, relative_path, source, revision);
        self.commit_workspace_changes(changes).is_some()
    }

    /// Write one file of a batch: `None` deletes it, or the files in the
    /// folder it names. Project-wide answers follow once
    /// [`Self::commit_workspace_changes`] publishes the whole batch.
    pub fn write_workspace_file(
        &mut self,
        changes: &mut WorkspaceChanges,
        relative_path: &str,
        source: Option<salp_revision::Revision>,
        revision: Option<u64>,
    ) {
        self.write_file(changes, relative_path, source, revision, |_| {});
    }

    pub(crate) fn write_file(
        &mut self,
        changes: &mut WorkspaceChanges,
        relative_path: &str,
        source: Option<salp_revision::Revision>,
        revision: Option<u64>,
        mut retired: impl FnMut(&str),
    ) {
        let relative = normalize_slashes(relative_path.trim_start_matches('/'));
        if relative.is_empty() {
            return;
        }
        let removed = match source {
            None => self.project_files_under(&relative),
            Some(_) => Vec::new(),
        };
        let Some(project) = self.project.as_mut() else {
            return;
        };
        let db = self.db.write();
        let before = project.journal_cursor();
        let mut changed = changes.note_revision(project, revision);
        if relative == "config.json" {
            let source = source.as_deref();
            // Config edits retarget the language services.
            changed |= project.observe_config_source(db, source);
            let extensions = project.extension_files(db);
            let config = source.and_then(|source| ProjectConfig::parse(source, &extensions).ok());
            if let Some(config) = config {
                project.set_config(db, &config);
                changes.config = Some(config);
                changed = true;
            }
        } else {
            for path in &removed {
                project.set_disk(db, path.clone(), None);
            }
            if source.is_none() && self.case_insensitive_paths {
                for old in removed.iter().chain(std::iter::once(&relative)) {
                    if let Some(path) = Self::respell_editors(project, db, &mut self.documents, old)
                    {
                        retired(old);
                        changes.files.push(path);
                    }
                }
            }
        }
        // `config.json` is a file with problems of its own, too, also while
        // its text does not parse.
        project.set_disk(db, relative.clone(), source);
        if changed || project.journal_cursor() != before {
            changes.changed = true;
            let first = changes.files.len();
            changes.files.extend(removed);
            changes.files.push(relative);
            changes.extensions |= changes.files[first..]
                .iter()
                .any(|path| salp_project_config::extension::is_manifest_path(path));
        }
    }

    /// A client can open the new URI before reporting a case-only rename.
    /// Move every alias to the new input, including the old URI until it closes.
    fn respell_editors(
        project: &mut Project,
        db: &mut IndexInputs,
        documents: &mut BTreeMap<String, Document>,
        old: &str,
    ) -> Option<String> {
        let from = project
            .file(old)
            .filter(|_| project.overlay(old).is_some())?;
        let (_, path) = documents
            .values()
            .filter(|doc| doc.input.is_some_and(|input| input.file == from))
            .filter_map(|doc| {
                let path = relative_path_in(project.root_uri(), &doc.uri, true)?;
                (path != old && path.eq_ignore_ascii_case(old)).then_some((doc.edited, path))
            })
            .max_by_key(|(edited, _)| *edited)?;
        let destination = project.file(&path);
        let winner = documents
            .values()
            .filter(|doc| {
                doc.input
                    .is_some_and(|input| input.file == from || Some(input.file) == destination)
            })
            .max_by_key(|doc| doc.edited)?;
        project.remove_overlay(db, old.to_owned());
        let file = project
            .set_overlay(db, path.clone(), winner.text.clone(), None, Instant::now())
            .expect("an overlay keeps its input");
        for input in documents.values_mut().filter_map(|doc| doc.input.as_mut()) {
            if input.file == from {
                input.file = file;
            }
        }
        Some(path)
    }

    /// Write one binary file the index reads
    /// ([`salp_bedrock::indexes_binary_contents`]) of a batch: its saved
    /// bytes, or `None` when it was deleted.
    pub fn write_workspace_binary(
        &mut self,
        changes: &mut WorkspaceChanges,
        relative_path: &str,
        bytes: Option<Arc<[u8]>>,
        revision: Option<u64>,
    ) {
        let relative = normalize_slashes(relative_path.trim_start_matches('/'));
        if relative.is_empty() {
            return;
        }
        if let Some(project) = self.project.as_mut() {
            changes.changed |= changes.note_revision(project, revision);
            project.set_disk_bytes(self.db.write(), relative, bytes);
        }
    }

    /// Publish a batch of writes as one change of the project. Returns the
    /// text files it changed, or `None` when neither project inputs nor the
    /// host revision changed.
    pub fn commit_workspace_changes(&mut self, changes: WorkspaceChanges) -> Option<Vec<String>> {
        let project = self.project.as_ref()?;
        if !changes.changed && !project.has_due() {
            return None;
        }
        let project = self.project.as_mut()?;
        // This can commit an edited manifest as well.
        let extensions = changes.extensions || project.has_transformer_changes();
        let changed = project.commit_due(self.db.write()) || changes.changed;
        if let Some(config) = &changes.config {
            self.apply_project_config(config);
        }
        if !changed {
            return None;
        }
        if extensions {
            self.refresh_transformers();
        }
        self.bump_project_revision(changes.revision);
        Some(changes.files)
    }

    /// Apply a host change to a binary file; see
    /// [`Self::write_workspace_binary`]. Returns whether project inputs (or
    /// the host revision) changed.
    #[cfg(test)]
    pub(crate) fn apply_workspace_binary_change(
        &mut self,
        relative_path: &str,
        bytes: Option<Arc<[u8]>>,
        revision: Option<u64>,
    ) -> bool {
        let mut changes = WorkspaceChanges::default();
        self.write_workspace_binary(&mut changes, relative_path, bytes, revision);
        self.commit_workspace_changes(changes).is_some()
    }

    pub fn workspace_root_uri(&self) -> Option<String> {
        self.project
            .as_ref()
            .map(|project| project.root_uri().to_owned())
    }

    pub fn workspace_revision(&self) -> Option<u64> {
        self.project.as_ref().map(Project::source_revision)
    }

    pub(crate) fn document(&self, uri: &str) -> Option<&Document> {
        self.documents
            .get(uri)
            .filter(|document| document.language.is_supported())
    }

    pub(crate) fn completion_validation_context(
        &self,
        uri: &str,
        source: &salp_revision::Revision,
        _version: i32,
        snapshot: &DocumentSnapshot,
    ) -> Option<BedrockValidationContext> {
        let catalog = self.bedrock.as_ref()?;
        if let Some(document) = self.documents.get(uri) {
            if let Some(input) = document.input {
                let schema = active_schema(&self.db, self.project_input(uri), input.file);
                return Some(document.lineage.validation_context(schema));
            }
        }
        // Local references come from the strict document, or while typing
        // from the recovered tree the snapshot keeps for the incomplete one.
        let root = snapshot
            .json_document_of(source)
            .and_then(salp_json::JsonDocument::root);
        Some(validation_context_for_parsed(
            catalog,
            self.project_index_handle(uri).as_deref(),
            &uri_path_string(uri),
            source,
            root,
        ))
    }

    /// Build the document for a new version. Only the cheap editor view is
    /// built here; full analysis runs in [`Document::ensure_analysis_with_db`].
    pub(crate) fn new_document(
        &self,
        uri: &str,
        language_id: String,
        version: i32,
        text: impl Into<salp_revision::Revision>,
        incremental: Option<IncrementalSnapshotState>,
        input: Option<DocumentInput>,
    ) -> Document {
        let text = text.into();
        let (line_index, json_index) = match incremental {
            Some(IncrementalSnapshotState {
                line_index,
                json_index,
            }) => (line_index, json_index),
            None => (LineIndex::new(&text), None),
        };
        let builtin = Language::detect(uri, &language_id);
        let extension = (builtin == Language::Other)
            .then(|| self.languages.detect(uri, &language_id))
            .flatten();
        let mut editor = match extension {
            Some(language) => {
                // Scalar edits reuse the projection of the revision before.
                let previous = self
                    .documents
                    .get(uri)
                    .and_then(|document| document.effective_snapshot().cached_projection(language));
                DocumentSnapshot::extension(
                    version,
                    text.clone(),
                    line_index,
                    Arc::clone(language),
                    previous,
                )
            }
            None => DocumentSnapshot::lightweight_after_change(
                version,
                &language_id,
                uri,
                text,
                line_index,
                json_index,
            ),
        };
        let previous = self.documents.get(uri);
        let mut path_definition = None;
        if let (Language::Json, Some(catalog), Some(input)) = (builtin, &self.bedrock, input) {
            path_definition = previous
                .filter(|previous| previous.input == Some(input))
                .and_then(|previous| previous.path_definition)
                .or_else(|| input.path_definition(&self.db));
            let definition = path_definition.or_else(|| input.definition(&self.db));
            editor.set_editor_definition(Some(catalog), definition);
        }
        let mut document = Document::new(uri.to_owned(), language_id, version, editor);
        document.input = input;
        document.path_definition = path_definition;
        if let Some(previous) = previous {
            document.edited = previous.edited;
            document.lineage = Arc::clone(&previous.lineage);
        }
        document
    }

    pub(crate) fn diagnostics_context<'a>(
        &'a self,
        uri: &str,
        project_index: Option<&'a ProjectIndexHandle>,
    ) -> DiagnosticsContext<'a> {
        let services = self.services(uri);
        DiagnosticsContext {
            bedrock: self.bedrock.as_ref(),
            project_index,
            validation: None,
            molang: &services.molang,
            mcfunction: &services.mcfunction,
            mcfunction_schema: None,
            transformers: &self.transformers,
            rules: &self.rules,
            installed: self.languages.installed().map(AsRef::as_ref),
            reuse_validation_result: true,
            keep_ignored: false,
            built: None,
        }
    }

    /// Compute diagnostics for one open document version; hosts decide how to publish them.
    pub fn findings_at(
        &self,
        uri: &str,
        expected_version: Option<i32>,
    ) -> Option<(i32, crate::FileFindings)> {
        let document = self.document(uri)?;
        if expected_version.is_some_and(|version| version != document.version) {
            return None;
        }
        let scripts = || self.script_snapshot(Some(uri));
        let checked = match document.language {
            Language::Script => scripts().and_then(|scripts| scripts.findings(uri, &document.text)),
            Language::Json => scripts().map_or(Some(Vec::new()), |scripts| {
                scripts.findings(uri, &document.text)
            }),
            _ => Some(Vec::new()),
        };
        Some((
            document.version,
            crate::FileFindings {
                path: uri.to_owned(),
                source: document.text.clone(),
                findings: self.findings_of(document, checked, false),
            },
        ))
    }

    /// The findings of a document, with those the script engine has about it
    /// as `checked`, or `None` if it could not check the document.
    /// `keep_ignored` leaves `salp-ignore` comments out of account.
    pub(crate) fn findings_of(
        &self,
        document: &Document,
        checked: Option<Vec<crate::Finding>>,
        keep_ignored: bool,
    ) -> Vec<crate::Finding> {
        let uri = document.uri.as_str();
        if document.language == Language::Script {
            return crate::diagnostics::script_findings(
                crate::diagnostics::ScriptContext {
                    mcfunction: &self.services(uri).mcfunction,
                    catalog: self.bedrock.as_ref(),
                    project_index: self.project_index_handle(uri),
                    rules: &self.rules,
                    installed: self.languages.installed().map(AsRef::as_ref),
                    keep_ignored,
                },
                uri,
                &document.text,
                checked,
                document.effective_snapshot().embedded_mcfunction(),
            );
        }
        let snapshot =
            document.ensure_analysis_with_db(&self.bedrock, Some(&self.db), self.source_file(uri));
        let project_index = self.project_index_handle(uri);
        let mut context = self.diagnostics_context(uri, project_index.as_ref());
        context.keep_ignored = keep_ignored;
        if document.language == Language::Json {
            context.validation =
                self.completion_validation_context(uri, &document.text, document.version, snapshot);
            context.built = crate::queries::built_document(
                &self.db,
                self.project_input(uri),
                self.source_file(uri),
            );
        }
        document_findings(&context, uri, document.language, snapshot, checked)
    }
}

/// Immutable metadata for an open document; parsing state remains private.
#[derive(Debug, Clone)]
pub struct DocumentInfo {
    pub language_id: String,
    pub language: Language,
    pub version: i32,
    /// Reading metadata and iterating the text leave shared pieces intact.
    pub text: salp_revision::Revision,
}
impl Analysis {
    /// Metadata-only queries must not request contiguous source bytes.
    pub fn supported_document(&self, uri: &str) -> Option<(Language, i32)> {
        let doc = self.documents.get(uri)?;
        doc.language
            .is_supported()
            .then_some((doc.language, doc.version))
    }

    pub fn document_version(&self, uri: &str) -> Option<i32> {
        self.documents.get(uri).map(|d| d.version)
    }
    pub fn document_info(&self, uri: &str) -> Option<DocumentInfo> {
        let document = self.documents.get(uri)?;
        Some(DocumentInfo {
            language_id: document.language_id.clone(),
            language: document.language,
            version: document.version,
            text: document.text.clone(),
        })
    }
    pub fn open_documents(&self) -> impl Iterator<Item = (&str, i32)> {
        self.documents
            .iter()
            .map(|(uri, document)| (uri.as_str(), document.version))
    }
    pub fn is_open(&self, uri: &str) -> bool {
        self.documents.contains_key(uri)
    }
    pub fn contains_project_file(&self, uri: &str) -> bool {
        self.project_source_file(uri).is_some()
    }
    pub fn lint_sources(&mut self) -> Vec<(String, salp_revision::Revision)> {
        if self.has_pending_project_changes() {
            self.commit_project_now();
        }
        crate::batch::project_sources(self)
    }
    pub fn prepare_lint(&mut self, paths: &[String]) -> crate::LintJobs {
        if self.has_pending_project_changes() {
            self.commit_project_now();
        }
        crate::batch::prepare(self, paths)
    }
}

/// What closed files' diagnostics read besides their own text; see
/// [`Analysis::sweep_inputs`]. Compared, never hashed: shared parts compare
/// by identity first.
#[derive(Debug, Clone)]
pub struct SweepInputs {
    declarations: salp_bedrock::index_queries::ProjectDeclarations,
    rules: Arc<RuleSet>,
    /// Installed extensions, whose rules comments may ignore.
    installed: Option<Arc<[String]>>,
    /// Every source the script checker reads, by path.
    scripts: Option<Arc<[ScriptInput]>>,
}

/// Whether findings of the file at `path` depend on the code and JSON scripts
/// import: those of scripts, and of manifests and compiler settings, where the
/// script checker reports problems too. Findings of other files depend only on
/// [`SweepInputs::same_bedrock_inputs`].
pub fn reads_script_inputs(path: &str) -> bool {
    salp_typescript::affects_input_selection(path)
}

/// What a file's findings depend on besides its own text, as digests; see
/// [`Analysis::project_sweep_fingerprint`].
#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub struct SweepFingerprint {
    /// [`SweepInputs::same_bedrock_inputs`].
    bedrock: u64,
    /// All of [`SweepInputs`].
    scripts: u64,
}

impl SweepFingerprint {
    /// The digest for the findings of the file at `path`.
    pub fn of(self, path: &str) -> u64 {
        if reads_script_inputs(path) {
            self.scripts
        } else {
            self.bedrock
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct ScriptInput {
    path: String,
    content: salp_revision::Revision,
}

impl SweepInputs {
    /// Script sweeps also compare all importable source paths and contents.
    pub fn has_script_inputs(&self) -> bool {
        self.scripts.is_some()
    }

    /// Whether everything Bedrock (non-script) diagnostics read is equal, so
    /// only script files need another look.
    pub fn same_bedrock_inputs(&self, other: &Self) -> bool {
        self.declarations == other.declarations
            && (Arc::ptr_eq(&self.rules, &other.rules) || self.rules == other.rules)
            && self.installed == other.installed
    }
}

impl PartialEq for SweepInputs {
    fn eq(&self, other: &Self) -> bool {
        self.same_bedrock_inputs(other)
            && match (&self.scripts, &other.scripts) {
                (Some(scripts), Some(other)) => Arc::ptr_eq(scripts, other) || scripts == other,
                (scripts, other) => scripts.is_none() && other.is_none(),
            }
    }
}

fn material_library(index: Option<ProjectIndexHandle>) -> salp_bedrock::materials::MaterialLibrary {
    match index {
        Some(index) => salp_bedrock::materials::MaterialLibrary::for_project(&index, None),
        None => salp_bedrock::materials::MaterialLibrary::vanilla(),
    }
}
