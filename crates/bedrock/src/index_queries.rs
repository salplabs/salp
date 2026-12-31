//! The workspace database: the source files hosts share with the build, with
//! the project indexes and per-file analyses derived from them.
//!
//! Nothing is recorded about who reads what. A file's own results go when it
//! changes (see `files`), and a project's facts are updated from the files
//! changed since they were last read (see `workspace`), by the same rules a
//! standalone [`crate::ProjectIndexSession`] uses.

mod files;
mod workspace;

use crate::index_facts::indexing_catalog;
use crate::jigsaw_assembly::JigsawTemplate;
use crate::name_words::NameWords;
use crate::pack_spider::SharedLightningEntry;
use crate::{BedrockProjectIndex, PackRoots};
use files::{FileTable, Node};
use salp_bedrock_catalog::FileClassification;
use std::collections::BTreeMap;
use std::hash::{Hash, Hasher};
use std::sync::{Arc, LazyLock};

pub use salp_source::{json_parse, JsonParse, SourceFile};
pub(crate) use salp_source::{json_read, last_valid_json};
pub(crate) use workspace::ReadRows;
pub use workspace::{IndexWorkspace, IndexWorkspaceInputs};

/// What a host writes: source files, and projects made of them.
///
/// [`IndexDatabase::write`] is the only way to change it. Whoever holds it
/// cannot derive anything, so no answer is ever made between two writes.
#[derive(Clone, Default)]
pub struct IndexInputs {
    source: salp_source::Database,
    workspaces: Vec<workspace::Workspace>,
}

impl std::ops::Deref for IndexInputs {
    type Target = salp_source::Database;
    fn deref(&self) -> &Self::Target {
        &self.source
    }
}

impl std::ops::DerefMut for IndexInputs {
    fn deref_mut(&mut self) -> &mut Self::Target {
        &mut self.source
    }
}

/// The inputs and what is derived from them. A clone is a snapshot: it costs
/// a few pointers, keeps its answers, and shares what it derives with the
/// original until either is written.
#[derive(Default)]
pub struct IndexDatabase {
    inputs: IndexInputs,
    files: FileTable,
}

impl Clone for IndexDatabase {
    fn clone(&self) -> Self {
        Self {
            inputs: self.inputs.clone(),
            files: self.files.share(self),
        }
    }
}

impl std::fmt::Debug for IndexDatabase {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("IndexDatabase")
            .field("source", &self.inputs.source)
            .field("workspaces", &self.inputs.workspaces.len())
            .finish_non_exhaustive()
    }
}

impl std::ops::Deref for IndexDatabase {
    type Target = IndexInputs;
    fn deref(&self) -> &Self::Target {
        &self.inputs
    }
}

impl IndexDatabase {
    pub fn new() -> Self {
        Self::default()
    }

    /// Change the inputs. What was derived so far becomes what the next
    /// answers start from; it never waits for a reader of a snapshot. Make
    /// changes that belong together with one call.
    pub fn write(&mut self) -> &mut IndexInputs {
        self.files.park(self.inputs.generation());
        for workspace in &mut self.inputs.workspaces {
            workspace.before_write();
        }
        &mut self.inputs
    }

    /// Keep what this snapshot parses of `file` to itself, so it goes when the
    /// snapshot does. What others already parsed stays shared.
    pub fn detach_parses(&mut self, file: SourceFile) {
        self.files.detach(&self.inputs, file);
        file.detach_parse(&mut self.inputs);
    }

    fn node(&self, file: SourceFile) -> &Node {
        self.files.node(self, file)
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct JsonDiagnosticEntry {
    pub code: String,
    pub message: String,
    pub help: Option<String>,
    pub start: u32,
    pub end: u32,
    pub is_warning: bool,
}
/// One parse of a JSON source: values, spans, comments and issues in a
/// document arena, plus the editor token index. Strict and tolerant consumers
/// read the same document; nothing is parsed twice.
#[derive(Debug, Clone)]
pub struct ParsedDocument {
    pub path: String,
    pub document: Arc<salp_json::JsonDocument>,
    pub json_index: Arc<salp_json::JsonSourceIndex>,
    pub diagnostics: Box<[JsonDiagnosticEntry]>,
}
impl PartialEq for ParsedDocument {
    fn eq(&self, other: &Self) -> bool {
        self.path == other.path && self.source() == other.source()
    }
}
impl Eq for ParsedDocument {}
impl Hash for ParsedDocument {
    fn hash<H: Hasher>(&self, state: &mut H) {
        self.path.hash(state);
        self.source().hash(state);
    }
}
impl ParsedDocument {
    pub fn source(&self) -> &salp_revision::Revision {
        self.document.revision()
    }

    /// The document when it is Bedrock-strict JSON (validation, editor).
    pub fn strict(&self) -> Option<&Arc<salp_json::JsonDocument>> {
        self.document.is_strict().then_some(&self.document)
    }

    /// The document when it is legacy-tolerant JSONC (project indexing).
    pub fn tolerant(&self) -> Option<&Arc<salp_json::JsonDocument>> {
        self.document.is_tolerant().then_some(&self.document)
    }

    /// Root of the tolerant document.
    pub fn tolerant_root(&self) -> Option<salp_json::JsonNode<'_>> {
        self.tolerant().and_then(|document| document.root())
    }

    /// The first syntax error as the legacy diagnostic type.
    pub fn error(&self) -> Option<salp_json::JsonParseError> {
        salp_json::JsonParseError::from_document(&self.document, Some(&self.path))
    }
}
pub fn parsed_document(db: &IndexDatabase, file: SourceFile) -> &ParsedDocument {
    db.node(file).parsed(|| {
        // The token stream, also for malformed input, is scanned when first read.
        let parse = json_parse(db, file);
        let document = Arc::clone(parse.document());
        let diagnostics = document
            .first_error()
            .map(|issue| JsonDiagnosticEntry {
                code: issue.code().into(),
                message: issue.message().into(),
                help: issue.help().map(Into::into),
                start: issue.span.start,
                end: issue.span.end,
                is_warning: issue.severity() == salp_json::Severity::Warning,
            })
            .into_iter()
            .collect();
        Box::new(ParsedDocument {
            path: file.path(db).clone(),
            json_index: Arc::new(parse.tokens().clone()),
            document,
            diagnostics,
        })
    })
}

/// A whole-file mcfunction document, read by every consumer of the file.
pub fn mcfunction_analysis(
    db: &IndexDatabase,
    file: SourceFile,
) -> &Arc<salp_language_analysis::CommandDocument> {
    db.node(file).commands(|| {
        let source = file.revision(db).clone();
        // An edit splices into the previous revision's parse.
        let spliced = file.parse_base(db).as_ref().and_then(|base| {
            let previous = base.downcast::<salp_language_analysis::CommandDocument>()?;
            let change = previous.ast().revision().change_to(&source)?;
            previous.reparse(source.clone(), change)
        });
        Arc::new(spliced.unwrap_or_else(|| salp_language_analysis::CommandDocument::parse(source)))
    })
}

/// Whether an editor writes `file`, so its views read each text's results too.
fn is_edited(db: &IndexDatabase, file: SourceFile) -> bool {
    *file.overlay(db) || file.parse_base(db).is_some()
}

/// [`mcfunction_analysis`] for a reader that visits every function once: only
/// a file an editor writes keeps the parse made here.
pub fn mcfunction_read(
    db: &IndexDatabase,
    file: SourceFile,
) -> Arc<salp_language_analysis::CommandDocument> {
    if is_edited(db, file) {
        return Arc::clone(mcfunction_analysis(db, file));
    }
    let held = db.files.held(db, file).and_then(Node::held_commands);
    held.cloned().unwrap_or_else(|| {
        Arc::new(salp_language_analysis::CommandDocument::parse(
            file.revision(db).clone(),
        ))
    })
}

/// [`embedded_commands`] when another reader has or will want them; `None`
/// when they would be kept for indexing alone.
pub(crate) fn shared_embedded_commands(
    db: &IndexDatabase,
    file: SourceFile,
    definition: &'static str,
) -> Option<Arc<EmbeddedCommands>> {
    let held = || {
        let node = db.files.held(db, file);
        node.is_some_and(|node| node.embedded.get().is_some() || node.previous_embedded.is_some())
    };
    (is_edited(db, file) || held()).then(|| embedded_commands(db, file, definition))
}

/// Commands in document order. The parse owns the text used to match
/// commands across edits, so a separate column of source strings is unnecessary.
#[derive(Debug)]
pub struct EmbeddedCommands {
    definition: &'static str,
    entries: Box<
        [(
            salp_json::NodeId,
            Arc<salp_language_analysis::CommandDocument>,
        )],
    >,
}

impl EmbeddedCommands {
    pub fn at_node(
        &self,
        node: salp_json::NodeId,
    ) -> Option<&Arc<salp_language_analysis::CommandDocument>> {
        let at = self
            .entries
            .binary_search_by_key(&node.0, |(id, _)| id.0)
            .ok()?;
        Some(&self.entries[at].1)
    }
}

/// Commands whose text an edit kept are not parsed again.
pub fn embedded_commands(
    db: &IndexDatabase,
    file: SourceFile,
    definition: &'static str,
) -> Arc<EmbeddedCommands> {
    let node = db.node(file);
    let read = || {
        let document = json_parse(db, file).document();
        let previous = node
            .previous_embedded
            .as_ref()
            .filter(|old| old.definition == definition);
        let old = previous.map_or(&[][..], |table| &*table.entries);
        let mut entries = Vec::new();
        let mut count = 0;
        if let Some(languages) = document
            .is_tolerant()
            .then(indexing_catalog)
            .flatten()
            .and_then(|catalog| catalog.embedded_languages(definition).ok())
        {
            // Match in document order without allocating. Only a change to
            // the sequence of command texts needs a lookup by content.
            let by_text = std::cell::LazyCell::new(|| {
                old.iter()
                    .map(|(_, doc)| (doc.source(), doc))
                    .collect::<std::collections::HashMap<_, _>>()
            });
            crate::lightning_cache::walk_schema_commands(&languages, document, |id, text, _| {
                let text = salp_language_analysis::embedded_command_source(text).0;
                let same = old.get(count).filter(|(_, doc)| doc.source() == text);
                count += 1;
                if entries.is_empty() && same.is_some_and(|(old_id, _)| *old_id == id) {
                    return;
                }
                if entries.is_empty() {
                    entries.extend_from_slice(&old[..count - 1]);
                }
                let doc = same
                    .map(|(_, doc)| doc)
                    .or_else(|| {
                        if old.is_empty() {
                            None
                        } else {
                            by_text.get(text).copied()
                        }
                    })
                    .cloned()
                    .unwrap_or_else(|| {
                        Arc::new(salp_language_analysis::CommandDocument::new(text))
                    });
                entries.push((id, doc));
            });
        }
        if let Some(previous) = previous {
            if count == old.len() && entries.is_empty() {
                return Arc::clone(previous);
            }
        }
        if entries.is_empty() {
            entries.extend_from_slice(&old[..count]);
        }
        let entries = entries.into_boxed_slice();
        Arc::new(EmbeddedCommands {
            definition,
            entries,
        })
    };
    let commands = node.embedded.get_or_init(read);
    if commands.definition == definition {
        Arc::clone(commands)
    } else {
        // Two projects classify the file differently.
        read()
    }
}

pub fn lang_analysis(db: &IndexDatabase, file: SourceFile) -> &Arc<crate::LangDocument> {
    db.node(file).lang(|| {
        let source = file.revision(db).clone();
        // A value edit splices into the previous revision's parse.
        let spliced = file.parse_base(db).as_ref().and_then(|base| {
            let previous = base.downcast::<crate::LangDocument>()?;
            let change = previous.revision().change_to(&source)?;
            previous.reparse(source.clone(), change)
        });
        Arc::new(spliced.unwrap_or_else(|| crate::LangDocument::parse(source)))
    })
}

/// The names `file`'s text writes, with the `plain` ones if it can name assets
/// ([`crate::unused_files::mentions_names`]).
fn name_words(db: &IndexDatabase, file: SourceFile, plain: bool) -> Arc<NameWords> {
    let text = crate::facts::Input::Database(db, file).text();
    let read = || Arc::new(NameWords::of(text, plain));
    let words = db.node(file).words.get_or_init(read);
    if words.has_plain() == plain {
        Arc::clone(words)
    } else {
        // Read for other pack roots, in which the file has another place.
        read()
    }
}

/// Read one file's rows ahead of the project's first index, on any thread
/// holding a clone of the database.
pub fn warm_file(db: &IndexDatabase, workspace: IndexWorkspace, file: SourceFile) {
    workspace.warm(db, file);
}

/// [`warm_file`] for all files in path order, from the one at `from` until
/// `is_enough`. Returns where to go on, `None` when nothing is left to read
/// ahead.
pub fn warm_files(
    db: &IndexDatabase,
    workspace: IndexWorkspace,
    from: usize,
    is_enough: &dyn Fn() -> bool,
) -> Option<usize> {
    workspace.warm_from(db, from, is_enough)
}

/// Derive one part of the project index, in dependency order, so threadless
/// hosts can yield between them. Returns `false` once the index is built.
pub fn warm_index_stage(db: &IndexDatabase, workspace: IndexWorkspace, stage: usize) -> bool {
    match stage {
        0 => {
            workspace.state(db);
            true
        }
        1 => {
            schema_context(db, workspace);
            true
        }
        _ => {
            index_snapshot(db, workspace);
            false
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct IndexSnapshot {
    pub index: Arc<BedrockProjectIndex>,
}

/// The project index. An edit that changes nothing other files read keeps
/// the same allocation.
pub fn index_snapshot(db: &IndexDatabase, workspace: IndexWorkspace) -> &IndexSnapshot {
    workspace.state(db).index(db)
}

/// Whether the project has behavior pack scripts, which can name files and
/// events at runtime: under the behavior pack's `scripts/` or a world
/// template's `behavior_packs/<pack>/scripts/`, in any case. Tooling scripts
/// elsewhere (`eslint.config.cjs`) do not count.
pub fn project_has_scripts(db: &IndexDatabase, workspace: IndexWorkspace) -> bool {
    workspace.state(db).facts.has_scripts()
}

fn member_kind(db: &IndexDatabase, state: &workspace::State, path: &str) -> String {
    match state.file(db, path) {
        Some(file) => file_definition(db, file, state.roots())
            .unwrap_or("file")
            .to_owned(),
        None => crate::pack_spider::classify_member_kind(path),
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FeatureGroups {
    pub groups: Vec<crate::FeatureGroup>,
}

pub fn pack_feature_groups(db: &IndexDatabase, workspace: IndexWorkspace) -> &FeatureGroups {
    let state = workspace.state(db);
    state.facts.derived.feature_groups.get_or_init(|| {
        Arc::new(FeatureGroups {
            groups: crate::pack_spider::feature_groups_with_graph_and_classification(
                &state.facts.store,
                pack_spider_graph(state),
                &indexing_catalog()
                    .map(|catalog| catalog.pack_spider_seed_types())
                    .unwrap_or_default(),
                &|path| member_kind(db, state, path),
            ),
        })
    })
}

pub fn pack_feature_group(
    db: &IndexDatabase,
    workspace: IndexWorkspace,
    path: &str,
) -> FeatureGroups {
    let state = workspace.state(db);
    FeatureGroups {
        groups: vec![
            crate::pack_spider::feature_group_for_path_with_classification(
                &*state.facts.store,
                path,
                &|path| member_kind(db, state, path),
            ),
        ],
    }
}

/// The behavior pack's jigsaw view, compared by identity. It is kept until
/// a file it reads, the file list or the pack roots change.
#[derive(Debug, Clone)]
pub struct JigsawPackView {
    pub pack: Result<Arc<crate::JigsawPackIndex>, crate::JigsawPackIndexError>,
}
impl PartialEq for JigsawPackView {
    fn eq(&self, other: &Self) -> bool {
        match (&self.pack, &other.pack) {
            (Ok(left), Ok(right)) => Arc::ptr_eq(left, right),
            (Err(left), Err(right)) => left == right,
            _ => false,
        }
    }
}
impl Eq for JigsawPackView {}
pub fn jigsaw_pack(db: &IndexDatabase, workspace: IndexWorkspace) -> &JigsawPackView {
    let state = workspace.state(db);
    state.facts.derived.jigsaw.get_or_init(|| {
        let roots = state.roots();
        let typed = state
            .files()
            .iter()
            .map(|file| (file.path(db).clone(), file_definition(db, *file, roots)));
        let behavior_pack = roots.behavior_pack.as_deref().unwrap_or_default();
        let pack = crate::JigsawPackIndex::from_typed_files(roots, behavior_pack, typed, |path| {
            let file = state.file(db, path).ok_or_else(String::new)?;
            let document = crate::facts::Input::Database(db, file).json();
            // Like `JsonDocument::parse_tolerant`, so a broken source is
            // reported instead of indexed from its recovered parts.
            if !document.is_tolerant() {
                return Err(
                    salp_json::JsonParseError::from_document(document, Some(path))
                        .map(|error| error.to_string())
                        .unwrap_or_default(),
                );
            }
            Ok(Arc::clone(document))
        });
        Arc::new(JigsawPackView {
            pack: pack.map(Arc::new),
        })
    })
}

/// One structure template, decoded once per revision of its bytes.
#[derive(Debug, Clone)]
pub struct JigsawTemplateView {
    pub template: Arc<JigsawTemplate>,
}
impl PartialEq for JigsawTemplateView {
    fn eq(&self, other: &Self) -> bool {
        Arc::ptr_eq(&self.template, &other.template) || self.template == other.template
    }
}
impl Eq for JigsawTemplateView {}
pub fn jigsaw_template(db: &IndexDatabase, file: SourceFile) -> &JigsawTemplateView {
    db.node(file).template(|| JigsawTemplateView {
        template: Arc::new(JigsawTemplate::new(file.path(db), file.bytes(db).clone())),
    })
}

/// What a jigsaw preview reads from the index, detached from the database
/// so assembly can run off the thread that owns it.
#[derive(Debug, Clone)]
pub struct JigsawPreviewSources {
    pub pack: Arc<crate::JigsawPackIndex>,
    /// The previewed feature's jigsaw files: its feature group's members
    /// that the jigsaw view reads, the source path first among equals.
    pub related_paths: Vec<String>,
    templates: Vec<Arc<JigsawTemplate>>,
}
impl JigsawPreviewSources {
    /// Read `bytes` in place of the indexed template at `path` (an unsaved
    /// buffer). Paths that are no template of the pack are ignored.
    pub fn overlay(&mut self, path: &str, bytes: Arc<[u8]>) {
        let path = salp_fs::normalize_slashes(path);
        let Some(index) = self.pack.structure_files().position(|file| file == path) else {
            return;
        };
        self.templates[index] = Arc::new(JigsawTemplate::new(&path, Some(bytes)));
    }

    pub fn assemble(
        &self,
        source_path: &str,
        seed: u64,
        max_depth: Option<u32>,
    ) -> Result<
        crate::jigsaw_assembly::JigsawPreviewResult,
        crate::jigsaw_assembly::JigsawProjectPreviewError,
    > {
        crate::jigsaw_assembly::assemble_indexed_jigsaw_preview(
            &self.pack,
            &self.templates,
            source_path,
            seed,
            max_depth,
        )
    }
}
pub fn jigsaw_preview_sources(
    db: &IndexDatabase,
    workspace: IndexWorkspace,
    source_path: &str,
) -> Result<JigsawPreviewSources, crate::JigsawPackIndexError> {
    let pack = jigsaw_pack(db, workspace).pack.clone()?;
    let source_path = salp_fs::normalize_slashes(source_path);
    // The source's own group, and every feature it is part of (a structure
    // set joins the jigsaw structure that owns it, not the other way).
    let own = pack_feature_group(db, workspace, &source_path);
    let features = pack_feature_groups(db, workspace);
    let mut related_paths = own
        .groups
        .iter()
        .chain(features.groups.iter().filter(|group| {
            group
                .members
                .iter()
                .any(|member| member.path == source_path)
        }))
        .flat_map(|group| &group.members)
        .map(|member| member.path.clone())
        .filter(|path| pack.is_resource_path(path))
        .collect::<Vec<_>>();
    related_paths.push(source_path);
    related_paths.sort();
    related_paths.dedup();
    let state = workspace.state(db);
    let templates = pack
        .structure_files()
        .map(|path| match state.file(db, path) {
            Some(file) => Arc::clone(&jigsaw_template(db, file).template),
            None => Arc::new(JigsawTemplate::new(path, None)),
        })
        .collect();
    Ok(JigsawPreviewSources {
        pack,
        related_paths,
        templates,
    })
}

/// PackSpider's one-hop edges, for feature groups and the reference graph.
fn pack_spider_graph(state: &workspace::State) -> &Arc<crate::PackSpiderGraph> {
    let graph = &state.facts.derived.graph;
    graph.get_or_init(|| Arc::new(crate::PackSpiderGraph::build(&state.facts.store)))
}

/// Who uses each file and what it uses.
pub fn pack_reference_graph(
    db: &IndexDatabase,
    workspace: IndexWorkspace,
) -> &Arc<crate::ReferenceGraph> {
    let state = workspace.state(db);
    state.facts.derived.references.get_or_init(|| {
        Arc::new(crate::ReferenceGraph::new(
            &state.facts.store,
            Arc::clone(pack_spider_graph(state)),
        ))
    })
}

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct UnusedFilesView {
    pub files: Vec<crate::UnusedFile>,
}
/// Project files nothing is known to use; see [`crate::unused_files`]. None
/// while a build may still add uses: any kind of file can name some asset.
pub fn pack_unused_files(db: &IndexDatabase, workspace: IndexWorkspace) -> &UnusedFilesView {
    let state = workspace.state(db);
    state.facts.derived.unused_files.get_or_init(|| {
        if state.facts.unbuilt(&state.pack(db)).may_use(None) {
            return Arc::new(UnusedFilesView { files: Vec::new() });
        }
        let roots = state.roots();
        let texts: Vec<_> = state
            .files()
            .iter()
            .filter(|file| {
                crate::unused_files::mentions_names(&roots.classification_path(file.path(db)))
            })
            .map(|file| name_words(db, *file, true))
            .collect();
        let files = state
            .files()
            .iter()
            .filter_map(|file| Some((file.path(db).as_str(), file_definition(db, *file, roots)?)));
        let mut files = crate::unused_files::unused_files(
            files,
            &state.facts.store,
            pack_reference_graph(db, workspace),
            roots,
            &crate::SortedNames::new(texts.iter().flat_map(|text| text.words())),
            state.keep(),
        );
        files.sort_by(|a, b| a.path.cmp(&b.path));
        Arc::new(UnusedFilesView { files })
    })
}

pub fn pack_file_references(
    db: &IndexDatabase,
    workspace: IndexWorkspace,
    path: &str,
) -> crate::FileReferences {
    let state = workspace.state(db);
    crate::reference_graph::single_file_references(&state.facts.store, path, &|path| {
        member_kind(db, state, path)
    })
}

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct ModelAssetsView {
    pub assets: crate::ModelAssets,
}
pub fn pack_model_assets(
    db: &IndexDatabase,
    workspace: IndexWorkspace,
    path: &str,
) -> ModelAssetsView {
    let answers = Answers { db, workspace };
    ModelAssetsView {
        assets: crate::model_assets::model_assets(&answers.layers(), path),
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct FeatureVisualView {
    pub visual: crate::FeatureVisual,
}
pub fn pack_feature_visual(
    db: &IndexDatabase,
    workspace: IndexWorkspace,
    path: &str,
) -> FeatureVisualView {
    let answers = Answers { db, workspace };
    FeatureVisualView {
        visual: crate::feature_visual(&answers.layers(), path),
    }
}

/// The project's own answers, for a project-only [`crate::Layers`].
struct Answers<'db> {
    db: &'db IndexDatabase,
    workspace: IndexWorkspace,
}
impl Answers<'_> {
    fn layers(&self) -> crate::Layers<'_> {
        crate::Layers::project(self.workspace.state(self.db).layer(self.db), self)
    }
}
impl crate::layers::TrackedQueries for Answers<'_> {
    fn feature_group(&self, path: &str) -> crate::FeatureGroup {
        pack_feature_group(self.db, self.workspace, path)
            .groups
            .swap_remove(0)
    }
    fn model_assets(&self, path: &str) -> crate::ModelAssets {
        pack_model_assets(self.db, self.workspace, path).assets
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PackLayerView {
    pub layer: crate::PackLayer,
}
/// This workspace as a layer: its lightning store, file inventory, pack
/// roots, atlas index and block documents, for layering a vanilla release
/// under it.
pub fn pack_layer(db: &IndexDatabase, workspace: IndexWorkspace) -> PackLayerView {
    PackLayerView {
        layer: workspace.state(db).layer(db).clone(),
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct FeatureCatalogView {
    pub entries: Vec<crate::FeatureCatalogEntry>,
}
/// Every definition of the duplicable file type `kind`, named from the
/// project's language files (`en_US` first).
pub fn pack_feature_catalog(
    db: &IndexDatabase,
    workspace: IndexWorkspace,
    kind: &str,
) -> FeatureCatalogView {
    let state = workspace.state(db);
    FeatureCatalogView {
        entries: state.facts.feature_catalog(state.roots(), kind),
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ClassifiedFile {
    path: FileClassification<'static>,
}

impl ClassifiedFile {
    pub fn kind(&self) -> Option<&'static str> {
        match self.path {
            FileClassification::Definition(id) => Some(id),
            _ => None,
        }
    }
}

pub fn classify_file(db: &IndexDatabase, file: SourceFile) -> ClassifiedFile {
    classify_pack_file(db, file, &PackRoots::default())
}

/// What the path alone says `file` is.
pub fn classify_pack_file(
    db: &IndexDatabase,
    file: SourceFile,
    roots: &PackRoots,
) -> ClassifiedFile {
    ClassifiedFile {
        path: indexing_catalog().map_or(FileClassification::Unknown, |catalog| {
            catalog.classify_pack_path(file.path(db), roots)
        }),
    }
}

/// The definition shared by indexing and editor features. The usual path
/// match never reads source text.
pub fn file_definition(
    db: &IndexDatabase,
    file: SourceFile,
    roots: &PackRoots,
) -> Option<&'static str> {
    crate::facts::Input::Database(db, file).kind(file.path(db), roots)
}

/// A schema context, compared by identity. An edit that changes none of what
/// it was made from keeps the same context and its caches.
#[derive(Debug, Clone)]
pub struct SchemaContextView {
    pub context: Arc<crate::BedrockSchemaContext>,
}
impl PartialEq for SchemaContextView {
    fn eq(&self, other: &Self) -> bool {
        Arc::ptr_eq(&self.context, &other.context)
    }
}
impl Eq for SchemaContextView {}

pub fn schema_context(db: &IndexDatabase, workspace: IndexWorkspace) -> &SchemaContextView {
    let state = workspace.state(db);
    &state.facts.schema_contexts(&state.pack(db)).project
}

/// A context of one active file with everything it was made from. Comparing
/// that rather than the document lets an edit that changes none of it keep
/// the context.
#[derive(Debug)]
pub(crate) struct ActiveContext {
    base: Arc<crate::BedrockSchemaContext>,
    path: String,
    /// The root `format_version`, which schema format bounds compare.
    format_version: Option<String>,
    /// The file's rows, holding its recipe keys and property constraints,
    /// then those of its build outputs.
    rows: Vec<Option<SharedLightningEntry>>,
    template: bool,
    context: Arc<crate::BedrockSchemaContext>,
}

impl ActiveContext {
    fn new(
        db: &IndexDatabase,
        held: Option<Arc<Self>>,
        base: &Arc<crate::BedrockSchemaContext>,
        file: SourceFile,
        rows: Vec<Option<SharedLightningEntry>>,
        template: bool,
    ) -> Arc<Self> {
        let path = file.path(db);
        let format_version = crate::index_facts::indexes_json(path, file.revision(db))
            .then(|| json_parse(db, file).document())
            .filter(|document| document.is_tolerant())
            .and_then(|document| document.root())
            .and_then(|root| root.get("format_version"))
            .and_then(salp_json::JsonNode::as_str);
        if let Some(held) = held {
            if Arc::ptr_eq(&held.base, base)
                && held.path == *path
                && held.format_version.as_deref() == format_version
                && held.template == template
                && held.rows.len() == rows.len()
                && held.rows.iter().zip(&rows).all(|(a, b)| match (a, b) {
                    (Some(a), Some(b)) => a.same_references(b),
                    (a, b) => a.is_none() && b.is_none(),
                })
            {
                return held;
            }
        }
        let mut references = None::<salp_bedrock_catalog::SchemaDocumentReferences>;
        for built in rows.iter().flatten().map(|entry| entry.schema_references()) {
            match &mut references {
                Some(references) if references.kind == built.kind => {
                    for (key, values) in built.values {
                        references.values.entry(key).or_default().extend(values);
                    }
                    for (key, schemas) in built.schemas {
                        let held = references.schemas.entry(key).or_default();
                        for (name, schema) in schemas {
                            held.entry(name).or_insert(schema);
                        }
                    }
                }
                Some(_) => {}
                None => references = Some(built),
            }
        }
        let context = base.with_active_parts(path.clone(), format_version, references);
        Arc::new(Self {
            base: Arc::clone(base),
            path: path.clone(),
            format_version: format_version.map(str::to_owned),
            rows,
            template,
            context: Arc::new(if template {
                context.for_template()
            } else {
                context
            }),
        })
    }

    fn view(&self) -> SchemaContextView {
        SchemaContextView {
            context: Arc::clone(&self.context),
        }
    }
}

pub fn active_schema_context(
    db: &IndexDatabase,
    workspace: IndexWorkspace,
    active: SourceFile,
) -> SchemaContextView {
    let state = workspace.state(db);
    let contexts = state.facts.schema_contexts(&state.pack(db));
    let base = &contexts.project.context;
    // The active file's build output holds what its transforms (`@import`,
    // `@extend`) added. Its facts join the authored ones, which stay current
    // while the next build catches up with edits; until then, what an edit
    // removed may still be offered.
    let fragments = workspace.fragments(db);
    let users = fragments
        .binary_search_by(|(path, _)| path.cmp(active.path(db)))
        .ok()
        .map(|at| fragments[at].1.as_slice());
    let rows = [active]
        .into_iter()
        .chain(built_output(db, workspace, active))
        .chain(users.into_iter().flatten().copied())
        .map(|file| state.rows(db, file))
        .collect();
    let template = users.is_some_and(<[_]>::is_empty);
    contexts
        .active(active, |held| {
            ActiveContext::new(db, held, base, active, rows, template)
        })
        .view()
}

/// The latest build output of `file`'s path that transforms changed, unless
/// that output is `file` itself.
pub fn built_output(
    db: &IndexDatabase,
    workspace: IndexWorkspace,
    file: SourceFile,
) -> Option<SourceFile> {
    workspace
        .output(db, file.path(db))
        .filter(|output| *output != file)
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DefinitionTargets {
    pub targets: Vec<crate::DefinitionTargetPath>,
}
pub fn definition_targets(
    db: &IndexDatabase,
    workspace: IndexWorkspace,
    path: &str,
    pointer: &str,
) -> DefinitionTargets {
    let state = workspace.state(db);
    DefinitionTargets {
        targets: state.facts.definition_paths(&state.pack(db), path, pointer),
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LookupPaths {
    pub paths: Vec<String>,
}
pub fn lightning_paths(
    db: &IndexDatabase,
    workspace: IndexWorkspace,
    kinds: &[String],
    key: &str,
    matches: &[String],
    all: bool,
) -> LookupPaths {
    let store = &workspace.state(db).facts.store;
    LookupPaths {
        paths: store.find_multiple(kinds, key, matches, all),
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CacheData {
    pub values: BTreeMap<String, Vec<String>>,
}
pub fn cache_data(
    db: &IndexDatabase,
    workspace: IndexWorkspace,
    kind: &str,
    path: Option<&str>,
    key: Option<&str>,
) -> CacheData {
    CacheData {
        values: workspace
            .state(db)
            .facts
            .store
            .cache_data_for(kind, path, key),
    }
}

/// The context of files outside any project, shared by all of them.
static UNSCOPED: LazyLock<Arc<crate::BedrockSchemaContext>> = LazyLock::new(|| {
    Arc::new(
        crate::BedrockSchemaContext::new(
            Default::default(),
            Arc::default(),
            PackRoots::default(),
            Some(Arc::new(crate::pack_spider::LightningStore::default()) as _),
            Default::default(),
        )
        .without_index(),
    )
});

pub fn unscoped_schema_context(db: &IndexDatabase, active: SourceFile) -> SchemaContextView {
    let node = db.node(active);
    node.unscoped
        .get_or_init(|| {
            let rows = crate::facts::Input::Database(db, active).extract(
                active.path(db),
                &PackRoots::default(),
                &Default::default(),
                &Default::default(),
            );
            let held = node.previous_unscoped.clone();
            ActiveContext::new(db, held, &UNSCOPED, active, vec![rows], false)
        })
        .view()
}

/// What closed files' diagnostics read from the rest of the project: its
/// declarations and validation settings. Two values are equal exactly when
/// those are, compared by identity first and never hashed, so planners can
/// hold a value to see whether anything changed.
#[derive(Debug, Clone)]
pub struct ProjectDeclarations {
    index: Arc<BedrockProjectIndex>,
}
impl PartialEq for ProjectDeclarations {
    fn eq(&self, other: &Self) -> bool {
        Arc::ptr_eq(&self.index, &other.index) || self.index.same_declarations(&other.index)
    }
}
impl Eq for ProjectDeclarations {}
impl ProjectDeclarations {
    /// A digest of the same facts, for keys that outlive the process, such
    /// as the persisted lint cache. In-process consumers compare values.
    pub fn digest(&self) -> u64 {
        let mut hasher = std::collections::hash_map::DefaultHasher::new();
        self.index.declarations_fingerprint().hash(&mut hasher);
        self.index.settings().hash(&mut hasher);
        self.index.pack_roots().hash(&mut hasher);
        hasher.finish()
    }
}
pub fn project_declarations(db: &IndexDatabase, workspace: IndexWorkspace) -> ProjectDeclarations {
    ProjectDeclarations {
        index: Arc::clone(&index_snapshot(db, workspace).index),
    }
}

#[cfg(test)]
mod tests;
