//! Salsa owns Bedrock index derivation. Only source and configuration are
//! inputs; parsed documents, extracted facts and relationships are tracked results.
use crate::jigsaw_assembly::JigsawTemplate;
use crate::lightning_cache::{resolve_resource_texture_path, InventoryNeed};
use crate::pack_spider::{
    is_resolution_catalog_type, resolve_entry_textures, resolves_textures, short_texture_key,
    KindTable, SharedLightningEntry, TextureCatalogs,
};
use crate::project_index::{
    ends_with_ignore_ascii_case, file_contribution, is_script_path, lightning_entry_for_file,
    BedrockLanguageInputs, BedrockProjectIndexParts, FileIndexContribution, ProjectTranslations,
};
use crate::{BedrockProjectFile, BedrockProjectIndex, BedrockProjectSettings, PackRoots};
use salp_bedrock_catalog::FileClassification;
use std::cell::OnceCell;
use std::collections::{BTreeMap, BTreeSet};
use std::hash::{Hash, Hasher};
use std::sync::{Arc, OnceLock};

// Index queries use only the bundled catalog's immutable default context.
// Keep its handles instead of allocating fresh context caches for every file.
// A built catalog proves the data loaded, so most calls take no lock; failed
// loads remain retryable.
pub(crate) fn indexing_catalog() -> Option<&'static crate::BedrockCatalog> {
    static CATALOG: OnceLock<crate::BedrockCatalog> = OnceLock::new();
    if let Some(catalog) = CATALOG.get() {
        return Some(catalog);
    }
    let catalog = crate::BedrockCatalog::bundled().ok()?;
    Some(CATALOG.get_or_init(|| catalog))
}

#[salsa::db]
pub trait IndexDb: salsa::Database {}
/// The workspace database (`salp_source::Database`); the index group is a
/// marker trait implemented for it.
pub type IndexDatabase = salp_source::Database;
#[salsa::db]
impl IndexDb for IndexDatabase {}

pub use salp_source::{json_parse, JsonParse, ParseOptions, SourceFile};

/// Workspace file set + settings used to derive the Bedrock project index.
#[salsa::input(debug)]
pub struct IndexWorkspace {
    pub root_uri: String,
    #[returns(ref)]
    pub namespace: Option<String>,
    pub target_version: Option<String>,
    #[returns(ref)]
    pub experimental_gameplay: Vec<(String, bool)>,
    pub bds_project: Option<bool>,
    /// [`BedrockProjectSettings::declared`].
    #[returns(ref)]
    pub declared: BTreeMap<String, BTreeSet<String>>,
    pub behavior_pack: Option<String>,
    pub resource_pack: Option<String>,
    pub skin_pack: Option<String>,
    pub world_template: Option<String>,
    /// Project-relative text/asset files (path, content). Asset stubs use empty content.
    #[returns(ref)]
    pub files: Vec<SourceFile>,
    /// The latest build output of each authored file transforms changed
    /// (`@import`, `@extend`), fresh or stale. A fresh one is also in
    /// `files`, replacing its authored file; a stale one is not indexed. The
    /// authored file's editor and checks read it until the next build.
    #[default]
    #[returns(ref)]
    pub built_outputs: Vec<SourceFile>,
    /// Whether the last build of these very files worked, if there was one.
    /// After one that did, `files` holds all of its outputs.
    #[default]
    pub built: Option<bool>,
    /// Whether `files` has some of types only the project's own loaders read.
    /// Until a build, those may define names.
    #[default]
    pub custom_sources: bool,
    /// By path, templates and other files whose text ends up in the outputs
    /// listed with them, which define names the file only uses. A template
    /// that no output holds has an empty list.
    #[default]
    #[returns(ref)]
    pub fragments: Vec<(String, Vec<SourceFile>)>,
    /// Only the project's configuration has been read so far, so a name
    /// missing from `files` may still exist.
    #[default]
    pub config_only: bool,
    /// `salp.check.usedElsewhere`: what is used outside what the index sees.
    #[default]
    #[returns(ref)]
    pub keep: Vec<String>,
}

impl IndexWorkspace {
    pub fn settings(self, db: &dyn IndexDb) -> BedrockProjectSettings {
        BedrockProjectSettings {
            namespace: self.namespace(db).clone(),
            target_version: self.target_version(db).clone(),
            experimental_gameplay: self.experimental_gameplay(db).iter().cloned().collect(),
            bds_project: *self.bds_project(db),
            declared: self.declared(db).clone(),
        }
    }

    pub fn pack_roots(self, db: &dyn IndexDb) -> PackRoots {
        PackRoots {
            behavior_pack: self.behavior_pack(db).clone(),
            resource_pack: self.resource_pack(db).clone(),
            skin_pack: self.skin_pack(db).clone(),
            world_template: self.world_template(db).clone(),
        }
    }

    pub fn bedrock_files(self, db: &dyn IndexDb) -> Vec<BedrockProjectFile> {
        self.files(db)
            .iter()
            .map(|file| source_view(db, *file).file.clone())
            .collect()
    }
}

/// The project's paths. Shared by the project index and its schema
/// contexts, so a rebuilt index reuses them instead of copying every path.
/// A workspace's pack roots, interned so the per-file queries keyed by them
/// compare one id instead of hashing and copying the root paths.
#[salsa::interned]
pub struct PackRootsId {
    #[returns(ref)]
    pub roots: PackRoots,
}
/// The interned pack roots of `workspace`.
#[salsa::tracked]
pub fn pack_roots_id<'db>(db: &'db dyn IndexDb, workspace: IndexWorkspace) -> PackRootsId<'db> {
    PackRootsId::new(db, workspace.pack_roots(db))
}

#[salsa::interned]
pub struct FileInventory {
    #[returns(ref)]
    pub paths: Arc<BTreeSet<String>>,
}
#[salsa::tracked]
pub fn file_inventory<'db>(db: &'db dyn IndexDb, workspace: IndexWorkspace) -> FileInventory<'db> {
    FileInventory::new(
        db,
        Arc::new(
            workspace
                .files(db)
                .iter()
                .map(|file| file.path(db).clone())
                .collect(),
        ),
    )
}

// Filter only rules whose complete set of probes has known suffixes.
// Other rules (including relative script imports) can match arbitrary paths.
fn filtered_inventory<'db>(
    db: &'db dyn IndexDb,
    workspace: IndexWorkspace,
    suffixes: &[&str],
) -> FileInventory<'db> {
    let paths = file_inventory(db, workspace)
        .paths(db)
        .iter()
        .filter(|path| {
            suffixes
                .iter()
                .any(|ext| ends_with_ignore_ascii_case(path, ext))
        })
        .cloned()
        .collect();
    FileInventory::new(db, Arc::new(paths))
}

#[salsa::tracked]
fn image_inventory<'db>(db: &'db dyn IndexDb, workspace: IndexWorkspace) -> FileInventory<'db> {
    filtered_inventory(db, workspace, crate::lightning_cache::IMAGE_SUFFIXES)
}

#[salsa::tracked]
fn sound_inventory<'db>(db: &'db dyn IndexDb, workspace: IndexWorkspace) -> FileInventory<'db> {
    filtered_inventory(db, workspace, crate::lightning_cache::SOUND_SUFFIXES)
}

#[salsa::tracked]
fn texture_set_inventory<'db>(
    db: &'db dyn IndexDb,
    workspace: IndexWorkspace,
) -> FileInventory<'db> {
    filtered_inventory(db, workspace, &[crate::lightning_cache::TEXTURE_SET_SUFFIX])
}

/// Deterministic FNV-1a 64-bit hash for stable path bucketing across edits and
/// file additions/removals.
fn path_hash(path: &str) -> u64 {
    let mut h: u64 = 0xcbf2_9ce4_8422_2325;
    for &byte in path.as_bytes() {
        h ^= u64::from(byte);
        h = h.wrapping_mul(0x0100_0000_01b3);
    }
    h
}

/// Number of hash buckets for a file list of `len` items: 1 for small lists,
/// 16 for medium kinds, 64 for very large kinds, keeping each bucket within
/// roughly `LIGHTNING_CHUNK` files without shifting on single-file adds.
fn kind_bucket_count(len: usize) -> usize {
    if len <= LIGHTNING_CHUNK {
        1
    } else if len <= LIGHTNING_CHUNK * 16 {
        16
    } else {
        64
    }
}

/// Stable hash-bucketed partition of all workspace files (used by `chunk_name_words`).
const NAME_WORDS_BUCKETS: usize = 128;

#[derive(Debug, Clone, PartialEq, Eq, salsa::SalsaValue)]
struct WorkspaceBuckets {
    #[salsa_value(unsafe(prove_safe_to_retain_manually))]
    buckets: Arc<[Arc<[SourceFile]>]>,
}

#[salsa::tracked]
fn workspace_name_word_buckets(db: &dyn IndexDb, workspace: IndexWorkspace) -> WorkspaceBuckets {
    let mut buckets: Vec<Vec<SourceFile>> = vec![Vec::new(); NAME_WORDS_BUCKETS];
    for &file in workspace.files(db) {
        let path = file.path(db);
        if crate::translation_uses::names_translations(path) {
            let bucket = (path_hash(path) as usize) & (NAME_WORDS_BUCKETS - 1);
            buckets[bucket].push(file);
        }
    }
    WorkspaceBuckets {
        buckets: buckets
            .into_iter()
            .map(|bucket| Arc::from(bucket.into_boxed_slice()))
            .collect(),
    }
}

#[derive(Debug, Clone, PartialEq, Eq, salsa::SalsaValue)]
struct BucketFiles {
    #[salsa_value(unsafe(prove_safe_to_retain_manually))]
    files: Arc<[SourceFile]>,
}

#[salsa::tracked]
fn name_word_bucket_files(db: &dyn IndexDb, workspace: IndexWorkspace, bucket: u32) -> BucketFiles {
    BucketFiles {
        files: Arc::clone(&workspace_name_word_buckets(db, workspace).buckets[bucket as usize]),
    }
}

/// Workspace files grouped by catalog definition kind, plus path-filtered
/// lists for `.lang`, `languages.json`, and script files.
///
/// For standard pack paths `file_definition` reads only `file.path`, which
/// has project durability, so content edits never re-check or re-run this fold.
#[derive(Debug, Clone, PartialEq, Eq, salsa::SalsaValue)]
struct WorkspaceFilesByKind {
    #[salsa_value(unsafe(prove_safe_to_retain_manually))]
    by_kind: Arc<BTreeMap<String, Arc<[SourceFile]>>>,
    #[salsa_value(unsafe(prove_safe_to_retain_manually))]
    lang_files: Arc<[SourceFile]>,
    #[salsa_value(unsafe(prove_safe_to_retain_manually))]
    lang_catalog_files: Arc<[SourceFile]>,
    #[salsa_value(unsafe(prove_safe_to_retain_manually))]
    script_files: Arc<[SourceFile]>,
}

#[salsa::tracked]
fn workspace_files_by_kind(db: &dyn IndexDb, workspace: IndexWorkspace) -> WorkspaceFilesByKind {
    let roots = *pack_roots_id(db, workspace);
    let mut by_kind: BTreeMap<String, Vec<SourceFile>> = BTreeMap::new();
    let mut lang_files = Vec::new();
    let mut lang_catalog_files = Vec::new();
    let mut script_files = Vec::new();
    for &file in workspace.files(db) {
        let path = file.path(db);
        if is_lang_path(path) {
            lang_files.push(file);
        } else if is_language_catalog_path(path) {
            lang_catalog_files.push(file);
        }
        // Asset classification is used here once. Avoid a memo per image
        // while still applying the catalog's actual root and content rules.
        let classification = if path
            .rsplit_once('.')
            .is_some_and(|(_, ext)| salp_protocol::is_image_extension(ext))
        {
            classify_path(db, file, roots).path
        } else {
            classify_pack_file(db, file, roots).path
        };
        if matches!(classification, FileClassification::Definition("script")) {
            script_files.push(file);
        }
        if let Some(kind) = classified_definition(db, file, roots, classification) {
            if let Some(list) = by_kind.get_mut(kind) {
                list.push(file);
            } else {
                by_kind.insert(kind.to_owned(), vec![file]);
            }
        }
    }
    for list in by_kind.values_mut() {
        if !list
            .windows(2)
            .all(|pair| pair[0].path(db) <= pair[1].path(db))
        {
            list.sort_by(|a, b| a.path(db).cmp(b.path(db)));
        }
    }
    let by_kind = by_kind
        .into_iter()
        .map(|(kind, list)| (kind, Arc::from(list.into_boxed_slice())))
        .collect();
    WorkspaceFilesByKind {
        by_kind: Arc::new(by_kind),
        lang_files: Arc::from(lang_files.into_boxed_slice()),
        lang_catalog_files: Arc::from(lang_catalog_files.into_boxed_slice()),
        script_files: Arc::from(script_files.into_boxed_slice()),
    }
}

#[salsa::tracked]
fn files_of_kind(db: &dyn IndexDb, workspace: IndexWorkspace, kind: String) -> BucketFiles {
    BucketFiles {
        files: workspace_files_by_kind(db, workspace)
            .by_kind
            .get(&kind)
            .cloned()
            .unwrap_or_else(|| Arc::from([])),
    }
}

#[salsa::tracked]
fn workspace_lang_files(db: &dyn IndexDb, workspace: IndexWorkspace) -> BucketFiles {
    BucketFiles {
        files: Arc::clone(&workspace_files_by_kind(db, workspace).lang_files),
    }
}

#[salsa::tracked]
fn workspace_lang_catalog_files(db: &dyn IndexDb, workspace: IndexWorkspace) -> BucketFiles {
    BucketFiles {
        files: Arc::clone(&workspace_files_by_kind(db, workspace).lang_catalog_files),
    }
}

#[salsa::tracked]
fn workspace_script_files(db: &dyn IndexDb, workspace: IndexWorkspace) -> BucketFiles {
    BucketFiles {
        files: Arc::clone(&workspace_files_by_kind(db, workspace).script_files),
    }
}

/// Preserve the path order the inventory already established. One byte
/// per file says which bucket to read next. Within a bucket, entries are
/// in path order, so no local slot or per-edit merge sort is necessary.
#[derive(Debug, Clone, PartialEq, Eq, salsa::SalsaValue)]
struct KindBuckets {
    #[salsa_value(unsafe(prove_safe_to_retain_manually))]
    buckets: Arc<[Arc<[SourceFile]>]>,
    paths: Arc<Vec<String>>,
    order: Vec<u8>,
}

#[salsa::tracked]
fn kind_buckets(db: &dyn IndexDb, workspace: IndexWorkspace, kind: String) -> KindBuckets {
    let assets = matches!(kind.as_str(), "texture" | "sound");
    let files = &files_of_kind(db, workspace, kind).files;
    // Asset stubs belong to the inventory but cannot emit rows. Drop them
    // before copying paths or allocating bucket slots. Only asset kinds read
    // the two source lanes here, so text edits do not repartition their kind.
    let present;
    let files = if assets {
        present = files
            .iter()
            .copied()
            .filter(|&file| !empty_stub(db, file))
            .collect::<Vec<_>>();
        present.as_slice()
    } else {
        files.as_ref()
    };
    let count = kind_bucket_count(files.len());
    let mut buckets: Vec<Vec<SourceFile>> = vec![Vec::new(); count];
    let mut paths = Vec::with_capacity(files.len());
    let mut order = Vec::with_capacity(files.len());
    for &file in files.iter() {
        let path = file.path(db);
        let bucket = if count == 1 {
            0
        } else {
            (path_hash(path) as usize) & (count - 1)
        };
        buckets[bucket].push(file);
        order.push(u8::try_from(bucket).expect("at most 64 buckets"));
        paths.push(path.clone());
    }
    KindBuckets {
        buckets: buckets.into_iter().map(Arc::from).collect(),
        paths: Arc::new(paths),
        order,
    }
}

#[salsa::tracked]
fn kind_bucket_files(
    db: &dyn IndexDb,
    workspace: IndexWorkspace,
    kind: String,
    bucket: u32,
) -> BucketFiles {
    BucketFiles {
        // Salsa can revalidate an old chunk after a kind shrinks.
        files: kind_buckets(db, workspace, kind)
            .buckets
            .get(bucket as usize)
            .cloned()
            .unwrap_or_default(),
    }
}

/// Whether the project has behavior pack scripts, which can name files and
/// events at runtime: under the behavior pack's `scripts/` or a world
/// template's `behavior_packs/<pack>/scripts/`, in any case. Tooling scripts
/// elsewhere (`eslint.config.cjs`) do not count. Changes only when a pack
/// script is added or removed.
#[salsa::tracked]
pub fn project_has_scripts(db: &dyn IndexDb, workspace: IndexWorkspace) -> bool {
    let roots = pack_roots_id(db, workspace).roots(db);
    file_inventory(db, workspace).paths(db).iter().any(|path| {
        crate::project_index::is_runtime_script(path)
            && is_pack_script_path(&roots.classification_path(path))
    })
}

/// Whether a classification path is in a behavior pack's `scripts/` folder.
fn is_pack_script_path(path: &str) -> bool {
    let folder = |kind, fallback| salp_bedrock_data::default_pack_folder(kind).unwrap_or(fallback);
    let is = |segment: Option<&str>, name: &str| {
        segment.is_some_and(|segment| segment.eq_ignore_ascii_case(name))
    };
    let mut segments = path.split('/');
    let first = segments.next();
    if is(first, folder("behaviorPack", "BP")) {
        return is(segments.next(), "scripts");
    }
    is(first, folder("worldTemplate", "WT"))
        && is(segments.next(), "behavior_packs")
        && segments.next().is_some()
        && is(segments.next(), "scripts")
}

/// The inventory of a file whose facts never read it.
fn no_inventory(db: &dyn IndexDb) -> FileInventory<'_> {
    static EMPTY: std::sync::LazyLock<Arc<BTreeSet<String>>> =
        std::sync::LazyLock::new(Default::default);
    FileInventory::new(db, Arc::clone(&EMPTY))
}

#[derive(Debug, Clone, PartialEq, Eq, salsa::SalsaValue)]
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
#[derive(Debug, Clone, salsa::SalsaValue)]
pub struct ParsedDocument {
    pub path: String,
    #[salsa_value(unsafe(prove_safe_to_retain_manually))]
    pub document: Arc<salp_json::JsonDocument>,
    #[salsa_value(unsafe(prove_safe_to_retain_manually))]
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
    pub fn source(&self) -> &Arc<str> {
        self.document.shared_source()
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
#[salsa::tracked]
pub fn parsed_document(db: &dyn IndexDb, file: SourceFile) -> ParsedDocument {
    // The shared parse of this revision (also read by the build loader). Its
    // token stream, also for malformed input, is scanned when first read.
    let parse = salp_source::json_parse(db, file);
    let document = Arc::clone(parse.document());
    let index = parse
        .tokens()
        .cloned()
        .unwrap_or_else(|| salp_json::JsonSourceIndex::lazy(document.revision().clone()));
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
    ParsedDocument {
        path: file.path(db).clone(),
        json_index: Arc::new(index),
        document,
        diagnostics,
    }
}

/// Owned syntax results for a stable source identity. No database borrow is retained.
#[derive(Debug, Clone, PartialEq, Eq, salsa::SalsaValue)]
pub struct CommandAnalysis {
    #[salsa_value(unsafe(prove_safe_to_retain_manually))]
    pub source: salp_json::Revision,
    #[salsa_value(unsafe(prove_safe_to_retain_manually))]
    pub document: Arc<salp_language_analysis::CommandDocument>,
}
impl Hash for CommandAnalysis {
    fn hash<H: Hasher>(&self, state: &mut H) {
        self.source.hash(state);
    }
}
/// A whole-file mcfunction document, read by every consumer of the file.
#[salsa::tracked(returns(ref))]
pub fn mcfunction_analysis(db: &dyn IndexDb, file: SourceFile) -> CommandAnalysis {
    let source = file.revision(db).clone();
    // An edit splices into the previous revision's parse.
    let spliced = file.parse_base(db).as_ref().and_then(|base| {
        let previous = base.downcast::<salp_language_analysis::CommandDocument>()?;
        let change = previous.ast().revision().change_to(&source)?;
        previous.reparse(source.clone(), change)
    });
    let document = Arc::new(
        spliced.unwrap_or_else(|| salp_language_analysis::CommandDocument::parse(source.clone())),
    );
    CommandAnalysis { source, document }
}

/// The JSON strings of `file` its definition's schema declares as
/// commands, in node order, as commands. A host edit that keeps every command string at
/// its node compares equal, so [`embedded_commands`] keeps its documents.
#[derive(Debug, Clone, Default, PartialEq, Eq, Hash, salsa::SalsaValue)]
pub struct EmbeddedCommandSources {
    nodes: Arc<[u32]>,
    sources: Arc<[Arc<str>]>,
}
#[salsa::tracked(returns(ref))]
pub fn embedded_command_sources(
    db: &dyn IndexDb,
    file: SourceFile,
    definition: String,
) -> EmbeddedCommandSources {
    let document = json_parse(db, file).document();
    // The strings the file's schema declares as commands, as the editor
    // reads them.
    let Some(embedded) = document
        .is_tolerant()
        .then(indexing_catalog)
        .flatten()
        .and_then(|catalog| catalog.embedded_languages(&definition).ok())
    else {
        return EmbeddedCommandSources::default();
    };
    let strings = crate::lightning_cache::schema_command_strings(&embedded, document);
    EmbeddedCommandSources {
        nodes: strings.iter().map(|(node, _)| node.0).collect(),
        sources: strings
            .iter()
            .map(|(_, text)| Arc::from(salp_language_analysis::embedded_command_source(text).0))
            .collect(),
    }
}

/// Every embedded command of a file, parsed once per change to its command
/// strings and shared by the index, editors and diagnostics.
#[derive(Debug, Clone, PartialEq, Eq, salsa::SalsaValue)]
pub struct EmbeddedCommands {
    sources: EmbeddedCommandSources,
    #[salsa_value(unsafe(prove_safe_to_retain_manually))]
    documents: Arc<[Arc<salp_language_analysis::CommandDocument>]>,
}
impl Hash for EmbeddedCommands {
    fn hash<H: Hasher>(&self, state: &mut H) {
        self.sources.hash(state);
    }
}
impl EmbeddedCommands {
    /// The command in the JSON string at `node`.
    pub fn at_node(
        &self,
        node: salp_json::NodeId,
    ) -> Option<&Arc<salp_language_analysis::CommandDocument>> {
        let position = self.sources.nodes.binary_search(&node.0).ok()?;
        Some(&self.documents[position])
    }
}
#[salsa::tracked(returns(ref))]
pub fn embedded_commands(
    db: &dyn IndexDb,
    file: SourceFile,
    definition: String,
) -> EmbeddedCommands {
    let sources = embedded_command_sources(db, file, definition).clone();
    let documents = sources
        .sources
        .iter()
        .map(|source| {
            Arc::new(salp_language_analysis::CommandDocument::parse(Arc::clone(
                source,
            )))
        })
        .collect();
    EmbeddedCommands { sources, documents }
}

#[derive(Debug, Clone, PartialEq, Eq, salsa::SalsaValue)]
pub struct TranslationAnalysis {
    #[salsa_value(unsafe(prove_safe_to_retain_manually))]
    pub source: salp_json::Revision,
    #[salsa_value(unsafe(prove_safe_to_retain_manually))]
    pub document: Arc<crate::LangDocument>,
}
impl Hash for TranslationAnalysis {
    fn hash<H: Hasher>(&self, state: &mut H) {
        self.source.hash(state);
    }
}
#[salsa::tracked]
pub fn lang_analysis(db: &dyn IndexDb, file: SourceFile) -> TranslationAnalysis {
    let content = file.revision(db);
    let source = content.clone();
    // A value edit splices into the previous revision's parse.
    let spliced = file.parse_base(db).as_ref().and_then(|base| {
        let previous = base.downcast::<crate::LangDocument>()?;
        let change = previous.revision().change_to(content)?;
        previous.reparse(content.clone(), change)
    });
    let document = Arc::new(spliced.unwrap_or_else(|| crate::LangDocument::parse(content.clone())));
    TranslationAnalysis { source, document }
}

/// A transient view for consumers that need both syntax and extracted data.
/// Salsa owns each separately. A syntax change must never compare entire
/// JSON trees or invalidate a bucket whose cross-file facts did not change.
#[derive(Debug, Clone)]
pub struct FileFacts {
    pub path: String,
    pub parsed: Option<Arc<salp_json::JsonDocument>>,
    pub(crate) lightning: Option<SharedLightningEntry>,
}

pub fn file_facts<'db>(
    db: &'db dyn IndexDb,
    file: SourceFile,
    roots: PackRootsId<'db>,
    inventory: FileInventory<'db>,
) -> FileFacts {
    let inventory = effective_inventory(db, file, roots, inventory);
    FileFacts {
        path: file.path(db).clone(),
        parsed: index_json(db, file).cloned(),
        lightning: file_facts_query(db, file, roots, inventory).entry.clone(),
    }
}

fn index_json(db: &dyn IndexDb, file: SourceFile) -> Option<&Arc<salp_json::JsonDocument>> {
    let path = file.path(db);
    if file.revision(db).is_empty()
        || is_lang_path(path)
        || ends_with_ignore_ascii_case(path, ".mcfunction")
        || is_script_path(path)
    {
        return None;
    }
    let document = json_parse(db, file).document();
    document.is_tolerant().then_some(document)
}

fn empty_stub(db: &dyn IndexDb, file: SourceFile) -> bool {
    file.revision(db).is_empty() && file.bytes(db).is_none()
}

/// Warm one file's facts and contributions using the workspace's filtered
/// inventory so background warmup shares the exact memos read by indexing.
pub fn warm_file(db: &dyn IndexDb, workspace: IndexWorkspace, file: SourceFile) {
    let roots = *pack_roots_id(db, workspace);
    if !empty_stub(db, file) {
        if let Some(kind) = file_definition(db, file, roots) {
            file_facts_query(db, file, roots, kind_inventory(db, workspace, Some(kind)));
        }
    }
    if is_lang_path(file.path(db)) {
        file_contribution_query(db, file);
    }
}

// Inventory need is a property of the compiled rule set, already a
// constant-time field read. Do not retain a Salsa memo for each file.
fn inventory_need(kind: Option<&str>) -> InventoryNeed {
    kind.and_then(|kind| crate::project_index::compiled_lightning(indexing_catalog()?, kind))
        .map_or(InventoryNeed::None, |instructions| {
            instructions.inventory_need()
        })
}

fn effective_inventory<'db>(
    db: &'db dyn IndexDb,
    file: SourceFile,
    roots: PackRootsId<'db>,
    inventory: FileInventory<'db>,
) -> FileInventory<'db> {
    if inventory_need(file_definition(db, file, roots)) != InventoryNeed::None {
        inventory
    } else {
        no_inventory(db)
    }
}

fn workspace_file_inventory<'db>(
    db: &'db dyn IndexDb,
    workspace: IndexWorkspace,
    file: SourceFile,
    roots: PackRootsId<'db>,
) -> FileInventory<'db> {
    kind_inventory(db, workspace, file_definition(db, file, roots))
}

fn kind_inventory<'db>(
    db: &'db dyn IndexDb,
    workspace: IndexWorkspace,
    kind: Option<&str>,
) -> FileInventory<'db> {
    match inventory_need(kind) {
        InventoryNeed::None => no_inventory(db),
        InventoryNeed::Images => *image_inventory(db, workspace),
        InventoryNeed::Sounds => *sound_inventory(db, workspace),
        InventoryNeed::All => *file_inventory(db, workspace),
    }
}

#[salsa::tracked]
fn file_facts_query<'db>(
    db: &'db dyn IndexDb,
    file: SourceFile,
    roots: PackRootsId<'db>,
    inventory: FileInventory<'db>,
) -> FileLightning {
    let path = file.path(db);
    let source = file.revision(db);
    let lightning = indexing_catalog()
        .zip(file_definition(db, file, roots))
        .and_then(|(catalog, file_type)| {
            // Only files whose rules read commands look them up.
            let embedded = OnceCell::new();
            let commands = |node: Option<salp_json::NodeId>, source: &str| match node {
                None => Arc::clone(&mcfunction_analysis(db, file).document),
                Some(node) => embedded
                    .get_or_init(|| embedded_commands(db, file, file_type.to_owned()))
                    .at_node(node)
                    .cloned()
                    .unwrap_or_else(|| {
                        Arc::new(salp_language_analysis::CommandDocument::new(
                            salp_language_analysis::embedded_command_source(source).0,
                        ))
                    }),
            };
            lightning_entry_for_file(
                path,
                source,
                catalog,
                file_type,
                roots.roots(db),
                inventory.paths(db),
                index_json(db, file).and_then(|document| document.root()),
                is_lang_path(path).then(|| lang_analysis(db, file).document.as_ref()),
                &commands,
                file.bytes(db).as_deref(),
            )
        })
        .map(SharedLightningEntry::new);
    FileLightning { entry: lightning }
}

/// Translation contributions, only requested for language files by the index.
#[derive(Debug, Clone, PartialEq, Eq, salsa::SalsaValue)]
pub struct FileContribution {
    #[salsa_value(unsafe(prove_safe_to_retain_manually))]
    contribution: Arc<FileIndexContribution>,
}
#[salsa::tracked]
pub fn file_contribution_query(db: &dyn IndexDb, file: SourceFile) -> FileContribution {
    let path = file.path(db);
    let contribution = if is_lang_path(path) {
        file_contribution(path, Arc::clone(&lang_analysis(db, file).document))
    } else {
        FileIndexContribution::default()
    };
    FileContribution {
        contribution: Arc::new(contribution),
    }
}
fn is_lang_path(path: &str) -> bool {
    ends_with_ignore_ascii_case(path, ".lang")
}
fn is_language_catalog_path(path: &str) -> bool {
    path.rsplit('/').next() == Some("languages.json")
}

#[derive(Debug, Clone, PartialEq, Eq, salsa::SalsaValue)]
struct ProjectTranslationsView {
    #[salsa_value(unsafe(prove_safe_to_retain_manually))]
    entries: Arc<ProjectTranslations>,
}
/// Only `.lang` files define translations, so other files' edits never
/// reach this fold. It reads only the path-filtered `.lang` list and shares
/// each file's translation slice instead of merging entries.
#[salsa::tracked]
fn project_translations(db: &dyn IndexDb, workspace: IndexWorkspace) -> ProjectTranslationsView {
    let files = workspace_lang_files(db, workspace)
        .files
        .iter()
        .map(|file| {
            file_contribution_query(db, *file)
                .contribution
                .translations
                .clone()
        });
    ProjectTranslationsView {
        entries: Arc::new(ProjectTranslations::new(files)),
    }
}

#[derive(Debug, Clone, PartialEq, Eq, salsa::SalsaValue)]
struct TranslationKeysView {
    #[salsa_value(unsafe(prove_safe_to_retain_manually))]
    keys: Arc<crate::SortedNames>,
}
/// Sorted distinct translation keys of one `.lang` file. Value-only edits
/// backdate here so `unreferenced_translations` does not re-run.
#[salsa::tracked]
fn file_translation_keys(db: &dyn IndexDb, file: SourceFile) -> TranslationKeysView {
    let keys = file_contribution_query(db, file)
        .contribution
        .translations
        .as_ref()
        .map(|file| crate::SortedNames::new(file.keys()))
        .unwrap_or_default();
    TranslationKeysView {
        keys: Arc::new(keys),
    }
}
/// Sorted distinct translation keys across all `.lang` files.
#[salsa::tracked]
fn project_translation_keys(db: &dyn IndexDb, workspace: IndexWorkspace) -> TranslationKeysView {
    let files: Vec<_> = workspace_lang_files(db, workspace)
        .files
        .iter()
        .map(|file| Arc::clone(&file_translation_keys(db, *file).keys))
        .collect();
    TranslationKeysView {
        keys: Arc::new(crate::SortedNames::new(
            files.iter().flat_map(|keys| keys.iter()),
        )),
    }
}

#[derive(Debug, Clone, PartialEq, Eq, salsa::SalsaValue)]
struct ProjectComponents {
    components: Arc<BTreeMap<String, BTreeSet<String>>>,
}
#[salsa::tracked]
fn project_components(db: &dyn IndexDb, workspace: IndexWorkspace) -> ProjectComponents {
    // Depend on per-file script lightning only, so unrelated edits keep the
    // completion map allocation while still reading kind-split cache keys.
    let roots = *pack_roots_id(db, workspace);
    let mut components = BTreeMap::<String, BTreeSet<String>>::new();
    for &file in workspace_script_files(db, workspace).files.iter() {
        let Some(entry) = &file_lightning_for(db, workspace, file, roots).entry else {
            continue;
        };
        for name in entry.data("blockCustomComponent").into_iter().flatten() {
            components
                .entry("block".into())
                .or_default()
                .insert(name.to_owned());
        }
        for name in entry.data("itemCustomComponent").into_iter().flatten() {
            components
                .entry("item".into())
                .or_default()
                .insert(name.to_owned());
        }
    }
    ProjectComponents {
        components: Arc::new(components),
    }
}

#[derive(Debug, Clone, PartialEq, Eq, salsa::SalsaValue)]
struct ProjectLanguages {
    #[salsa_value(unsafe(prove_safe_to_retain_manually))]
    inputs: Arc<BedrockLanguageInputs>,
}
/// Base-locale documents and locale catalogs read by other language files.
#[salsa::tracked]
fn project_languages(db: &dyn IndexDb, workspace: IndexWorkspace) -> ProjectLanguages {
    let mut inputs = BedrockLanguageInputs::default();
    for &file in workspace_lang_files(db, workspace).files.iter() {
        inputs.documents.insert(
            file.path(db).clone(),
            Arc::clone(&lang_analysis(db, file).document),
        );
    }
    for &file in workspace_lang_catalog_files(db, workspace).files.iter() {
        inputs
            .catalogs
            .insert(file.path(db).clone(), Arc::clone(file.content(db)));
    }
    ProjectLanguages {
        inputs: Arc::new(inputs),
    }
}

#[derive(Debug, Clone, PartialEq, Eq, salsa::SalsaValue)]
struct FileLightning {
    #[salsa_value(unsafe(prove_safe_to_retain_manually))]
    entry: Option<SharedLightningEntry>,
}
fn file_lightning_for<'db>(
    db: &'db dyn IndexDb,
    workspace: IndexWorkspace,
    file: SourceFile,
    roots: PackRootsId<'db>,
) -> &'db FileLightning {
    let inventory = workspace_file_inventory(db, workspace, file, roots);
    file_facts_query(db, file, roots, inventory)
}
#[derive(Debug, Clone, PartialEq, Eq, salsa::SalsaValue)]
struct LightningView {
    #[salsa_value(unsafe(prove_safe_to_retain_manually))]
    store: Arc<crate::pack_spider::LightningStore>,
}
#[derive(Debug, Clone, PartialEq, Eq, salsa::SalsaValue)]
struct KindTableView {
    #[salsa_value(unsafe(prove_safe_to_retain_manually))]
    table: Arc<KindTable>,
}
/// Target files per bucket of a per-kind fold.
///
/// Folding stable hash buckets inside each `file_type` keeps edited files'
/// durability inside their own bucket and isolates edits/additions to one
/// kind and one bucket.
const LIGHTNING_CHUNK: usize = 64;

/// One slot per source, including empty asset stubs. The optional
/// shared entry is pointer sized. Paths belong to the inventory alone.
#[derive(Debug, Clone, PartialEq, Eq, salsa::SalsaValue)]
struct LightningChunk {
    #[salsa_value(unsafe(prove_safe_to_retain_manually))]
    entries: Box<[Option<SharedLightningEntry>]>,
}

fn fold_kind_chunks<'db>(
    kind: String,
    layout: &KindBuckets,
    chunk: impl Fn(u32) -> &'db LightningChunk,
) -> KindTableView {
    let mut chunks: Vec<_> = (0..layout.buckets.len() as u32)
        .map(|id| chunk(id).entries.iter())
        .collect();
    let mut entries = Vec::new();
    let mut sparse: Option<Vec<String>> = None;
    for (slot, &bucket) in layout.order.iter().enumerate() {
        let entry = chunks[bucket as usize].next().expect("one slot per file");
        if let Some(entry) = entry {
            if let Some(paths) = &mut sparse {
                paths.push(layout.paths[slot].clone());
            } else if entries.is_empty() {
                entries.reserve_exact(layout.order.len());
            }
            entries.push(entry.clone());
        } else if sparse.is_none() {
            sparse = Some(layout.paths[..slot].to_vec());
        }
    }
    let paths = sparse.map_or_else(|| Arc::clone(&layout.paths), Arc::new);
    KindTableView {
        table: Arc::new(KindTable::from_sorted_entries(kind, paths, entries)),
    }
}

#[salsa::tracked]
fn raw_lightning_chunk(
    db: &dyn IndexDb,
    workspace: IndexWorkspace,
    kind: String,
    chunk: u32,
) -> LightningChunk {
    let roots = *pack_roots_id(db, workspace);
    let inventory = kind_inventory(db, workspace, Some(&kind));
    LightningChunk {
        entries: kind_bucket_files(db, workspace, kind, chunk)
            .files
            .iter()
            .map(|&file| file_facts_query(db, file, roots, inventory).entry.clone())
            .collect(),
    }
}

#[salsa::tracked]
fn raw_kind_table(db: &dyn IndexDb, workspace: IndexWorkspace, kind: String) -> KindTableView {
    let layout = kind_buckets(db, workspace, kind.clone());
    fold_kind_chunks(kind.clone(), layout, |chunk| {
        raw_lightning_chunk(db, workspace, kind.clone(), chunk)
    })
}

#[salsa::tracked]
fn raw_lightning(db: &dyn IndexDb, workspace: IndexWorkspace) -> LightningView {
    let kinds = workspace_files_by_kind(db, workspace);
    let mut by_kind = BTreeMap::new();
    for kind in kinds.by_kind.keys() {
        let table = Arc::clone(&raw_kind_table(db, workspace, kind.clone()).table);
        if !table.is_empty() {
            by_kind.insert(kind.clone(), table);
        }
    }
    LightningView {
        store: Arc::new(crate::pack_spider::LightningStore::from_kind_tables(
            by_kind,
        )),
    }
}

#[derive(Debug, Clone, PartialEq, Eq, salsa::SalsaValue)]
struct CatalogPathsView {
    #[salsa_value(unsafe(prove_safe_to_retain_manually))]
    paths: Arc<[String]>,
}

/// Resolved texture paths for one short texture key in one catalog type.
/// Editing one key in an atlas backdates every other key's memo so only
/// files referencing the changed key re-resolve.
#[salsa::tracked]
fn catalog_texture_paths(
    db: &dyn IndexDb,
    workspace: IndexWorkspace,
    catalog_type: String,
    where_key: String,
    include_key: String,
    short_key: String,
    element: Option<String>,
) -> CatalogPathsView {
    let paths = resolution_catalogs(db, workspace).catalogs.catalog_paths(
        &catalog_type,
        &where_key,
        &include_key,
        &short_key,
        element.as_deref(),
    );
    CatalogPathsView {
        paths: Arc::from(paths.into_boxed_slice()),
    }
}

#[derive(Debug, Clone, PartialEq, Eq, salsa::SalsaValue)]
struct ResolutionCatalogs {
    #[salsa_value(unsafe(prove_safe_to_retain_manually))]
    catalogs: Arc<TextureCatalogs>,
}
/// Raw entries of the catalogs `includeResolved` rules search. Reads only
/// catalog-kind files so unrelated edits never re-execute or invalidate it.
#[salsa::tracked]
fn resolution_catalogs(db: &dyn IndexDb, workspace: IndexWorkspace) -> ResolutionCatalogs {
    let roots = *pack_roots_id(db, workspace);
    let kinds = workspace_files_by_kind(db, workspace);
    let mut entries = Vec::new();
    for kind in kinds.by_kind.keys() {
        if !is_resolution_catalog_type(kind) {
            continue;
        }
        for &file in files_of_kind(db, workspace, kind.clone()).files.iter() {
            if let Some(entry) = &file_lightning_for(db, workspace, file, roots).entry {
                entries.push((file.path(db).as_str(), entry));
            }
        }
    }
    ResolutionCatalogs {
        catalogs: Arc::new(TextureCatalogs::new(entries)),
    }
}

/// One file's entry as the project index stores it: with catalog-derived
/// textures when its type resolves them. Only the referenced catalog keys,
/// pack roots and relevant inventories are read. Editing one atlas key
/// re-resolves only files referencing that key.
#[salsa::tracked]
fn resolved_file_lightning(
    db: &dyn IndexDb,
    workspace: IndexWorkspace,
    file: SourceFile,
) -> FileLightning {
    let roots = *pack_roots_id(db, workspace);
    FileLightning {
        entry: file_lightning_for(db, workspace, file, roots)
            .entry
            .as_ref()
            .map(|entry| {
                let pack_roots = roots.roots(db);
                let mut all_files: Option<&BTreeSet<String>> = None;
                let mut sidecars: Option<&BTreeSet<String>> = None;
                resolve_entry_textures(
                    entry,
                    |catalog_type, rule, reference, element| {
                        catalog_texture_paths(
                            db,
                            workspace,
                            catalog_type.to_owned(),
                            rule.where_key.clone(),
                            rule.include_key.clone(),
                            short_texture_key(reference).to_owned(),
                            element.map(str::to_owned),
                        )
                        .paths
                        .to_vec()
                    },
                    |reference| {
                        let trimmed = reference.trim();
                        if trimmed.is_empty() || (!trimmed.contains('/') && !trimmed.contains('\\'))
                        {
                            return None;
                        }
                        // Exact matches take precedence even for extensionless paths.
                        let known = *all_files
                            .get_or_insert_with(|| file_inventory(db, workspace).paths(db));
                        resolve_resource_texture_path(reference, pack_roots, known)
                    },
                    |sidecar| {
                        let known = *sidecars
                            .get_or_insert_with(|| texture_set_inventory(db, workspace).paths(db));
                        known.contains(sidecar)
                    },
                )
            }),
    }
}
#[salsa::tracked]
fn resolved_lightning_chunk(
    db: &dyn IndexDb,
    workspace: IndexWorkspace,
    kind: String,
    chunk: u32,
) -> LightningChunk {
    LightningChunk {
        entries: kind_bucket_files(db, workspace, kind, chunk)
            .files
            .iter()
            .map(|&file| resolved_file_lightning(db, workspace, file).entry.clone())
            .collect(),
    }
}

#[salsa::tracked]
fn resolved_texture_kind_table(
    db: &dyn IndexDb,
    workspace: IndexWorkspace,
    kind: String,
) -> KindTableView {
    let layout = kind_buckets(db, workspace, kind.clone());
    fold_kind_chunks(kind.clone(), layout, |chunk| {
        resolved_lightning_chunk(db, workspace, kind.clone(), chunk)
    })
}

fn resolved_kind_table(
    db: &dyn IndexDb,
    workspace: IndexWorkspace,
    kind: String,
) -> &KindTableView {
    if !resolves_textures(&kind) {
        return raw_kind_table(db, workspace, kind);
    }
    resolved_texture_kind_table(db, workspace, kind)
}

/// Resolved lightning store assembled from per-kind tables. Editing a file of
/// one kind reuses every other kind's `Arc<KindTable>` and derived symbol
/// tables without copying or re-indexing them.
#[salsa::tracked]
fn resolved_lightning(db: &dyn IndexDb, workspace: IndexWorkspace) -> LightningView {
    let kinds = workspace_files_by_kind(db, workspace);
    let mut by_kind = BTreeMap::new();
    for kind in kinds.by_kind.keys() {
        let table = Arc::clone(&resolved_kind_table(db, workspace, kind.clone()).table);
        if !table.is_empty() {
            by_kind.insert(kind.clone(), table);
        }
    }
    LightningView {
        store: Arc::new(crate::pack_spider::LightningStore::from_kind_tables(
            by_kind,
        )),
    }
}

#[derive(Debug, Clone, salsa::SalsaValue)]
pub struct IndexSnapshot {
    #[salsa_value(unsafe(prove_safe_to_retain_manually))]
    pub index: Arc<BedrockProjectIndex>,
}
impl PartialEq for IndexSnapshot {
    fn eq(&self, other: &Self) -> bool {
        self.index == other.index
    }
}
impl Eq for IndexSnapshot {}
/// The project index reads only cross-file queries, never file bodies. An
/// edit that changes none of them backdates every input here, so this query
/// is not re-executed and its dependents keep the same index allocation.
#[salsa::tracked]
pub fn index_snapshot(db: &dyn IndexDb, workspace: IndexWorkspace) -> IndexSnapshot {
    let settings = workspace.settings(db);
    let pack_roots = workspace.pack_roots(db);
    let known_files = Arc::clone(file_inventory(db, workspace).paths(db));
    let custom_components = Arc::clone(&project_components(db, workspace).components);
    let lightning = Arc::clone(&resolved_lightning(db, workspace).store);
    let translations = Arc::clone(&project_translations(db, workspace).entries);
    let context = Arc::clone(&schema_context(db, workspace).context);
    IndexSnapshot {
        index: Arc::new(BedrockProjectIndex::from_parts(BedrockProjectIndexParts {
            settings,
            pack_roots,
            known_files,
            custom_components,
            translations,
            languages: Arc::clone(&project_languages(db, workspace).inputs),
            lightning,
            context,
            keep: Arc::clone(&project_keep(db, workspace).keep),
            entity_event_uses: Arc::clone(&project_entity_event_uses(db, workspace).names),
            component_group_uses: Arc::clone(&project_component_group_uses(db, workspace).names),
            built_entity_properties: Arc::clone(&built_entity_properties(db, workspace).names),
            unreferenced_translations: Arc::clone(&unreferenced_translations(db, workspace).names),
            unbuilt: Arc::clone(&unbuilt_files(db, workspace).files),
            has_scripts: *project_has_scripts(db, workspace),
        })),
    }
}

#[derive(Debug, Clone, PartialEq, Eq, salsa::SalsaValue)]
pub struct EntityEventUsesView {
    #[salsa_value(unsafe(prove_safe_to_retain_manually))]
    pub names: Arc<crate::SortedNames>,
}
/// Cache keys of the entity events a file uses.
pub(crate) const EVENT_USE_KEYS: &[&str] = &[
    "entityEvent",
    "entityTypeEvent",
    "eventReference",
    "eventTrigger",
    "spawnedEntityEvent",
];

#[salsa::tracked]
fn chunk_entity_event_uses(
    db: &dyn IndexDb,
    workspace: IndexWorkspace,
    kind: String,
    chunk: u32,
) -> EntityEventUsesView {
    let entries = &raw_lightning_chunk(db, workspace, kind, chunk).entries;
    let names = crate::SortedNames::new(
        entries
            .iter()
            .flatten()
            .flat_map(|entry| {
                EVENT_USE_KEYS
                    .iter()
                    .filter_map(move |key| entry.value().data(key))
            })
            .flat_map(|values| values.iter()),
    );
    EntityEventUsesView {
        names: Arc::new(names),
    }
}

#[salsa::tracked]
fn kind_entity_event_uses(
    db: &dyn IndexDb,
    workspace: IndexWorkspace,
    kind: String,
) -> EntityEventUsesView {
    let buckets = kind_buckets(db, workspace, kind.clone()).buckets.len();
    if buckets == 1 {
        return chunk_entity_event_uses(db, workspace, kind, 0).clone();
    }
    let chunks: Vec<_> = (0..buckets as u32)
        .map(|chunk| Arc::clone(&chunk_entity_event_uses(db, workspace, kind.clone(), chunk).names))
        .collect();
    EntityEventUsesView {
        names: Arc::new(crate::SortedNames::new(
            chunks.iter().flat_map(|names| names.iter()),
        )),
    }
}

/// Entity event names any project file uses, as one sorted table, so each
/// entity lint looks its events up instead of scanning the project.
/// Folded per kind and bucket from raw lightning so unrelated edits backdate.
#[salsa::tracked]
pub fn project_entity_event_uses(
    db: &dyn IndexDb,
    workspace: IndexWorkspace,
) -> EntityEventUsesView {
    let kinds = workspace_files_by_kind(db, workspace);
    let per_kind: Vec<_> = kinds
        .by_kind
        .keys()
        .map(|kind| Arc::clone(&kind_entity_event_uses(db, workspace, kind.clone()).names))
        .collect();
    EntityEventUsesView {
        names: Arc::new(crate::SortedNames::new(
            per_kind.iter().flat_map(|names| names.iter()),
        )),
    }
}

#[derive(Debug, Clone, PartialEq, Eq, salsa::SalsaValue)]
struct TransformedPathsView {
    #[salsa_value(unsafe(prove_safe_to_retain_manually))]
    paths: Arc<[String]>,
}

#[salsa::tracked]
fn chunk_transformed_paths(
    db: &dyn IndexDb,
    workspace: IndexWorkspace,
    kind: String,
    chunk: u32,
) -> TransformedPathsView {
    let files = &kind_bucket_files(db, workspace, kind.clone(), chunk).files;
    let paths: Vec<String> = raw_lightning_chunk(db, workspace, kind, chunk)
        .entries
        .iter()
        .zip(files.iter())
        .filter_map(|(entry, file)| {
            entry
                .as_ref()?
                .data(salp_bedrock_catalog::TRANSFORMED_KEY)?;
            Some(file.path(db).clone())
        })
        .collect();
    TransformedPathsView {
        paths: Arc::from(paths.into_boxed_slice()),
    }
}

#[salsa::tracked]
fn kind_transformed_paths(
    db: &dyn IndexDb,
    workspace: IndexWorkspace,
    kind: String,
) -> TransformedPathsView {
    let buckets = kind_buckets(db, workspace, kind.clone()).buckets.len();
    if buckets == 1 {
        return chunk_transformed_paths(db, workspace, kind, 0).clone();
    }
    let mut paths = Vec::new();
    for chunk in 0..buckets as u32 {
        paths.extend(
            chunk_transformed_paths(db, workspace, kind.clone(), chunk)
                .paths
                .iter()
                .cloned(),
        );
    }
    TransformedPathsView {
        paths: Arc::from(paths.into_boxed_slice()),
    }
}

/// Lightweight schema context without lightning references, for checking build
/// state and unbuilt source generators without depending on `resolved_lightning`.
#[salsa::tracked]
fn unbuilt_schema_context(db: &dyn IndexDb, workspace: IndexWorkspace) -> SchemaContextView {
    workspace_schema_context(db, workspace, None, Default::default())
}

fn workspace_schema_context(
    db: &dyn IndexDb,
    workspace: IndexWorkspace,
    references: Option<Arc<crate::pack_spider::LightningStore>>,
    components: Arc<BTreeMap<String, BTreeSet<String>>>,
) -> SchemaContextView {
    let context = crate::BedrockSchemaContext::new(
        workspace.settings(db),
        Arc::clone(file_inventory(db, workspace).paths(db)),
        workspace.pack_roots(db),
        references.map(|store| store as _),
        components,
    )
    .with_build(match *workspace.built(db) {
        None => salp_bedrock_catalog::BuildState::Unknown,
        Some(false) => salp_bedrock_catalog::BuildState::Failed,
        Some(true) => salp_bedrock_catalog::BuildState::Complete,
    })
    .with_custom_sources(*workspace.custom_sources(db));
    SchemaContextView {
        context: Arc::new(if *workspace.config_only(db) {
            context.without_index()
        } else {
            context
        }),
    }
}

#[derive(Debug, Clone, PartialEq, Eq, salsa::SalsaValue)]
struct UnbuiltFilesView {
    #[salsa_value(unsafe(prove_safe_to_retain_manually))]
    files: Arc<crate::unbuilt::UnbuiltFiles>,
}
/// The files a build may still add or change. Folded per kind and bucket so
/// edits to non-transformed files backdate without scanning the project.
#[salsa::tracked]
fn unbuilt_files(db: &dyn IndexDb, workspace: IndexWorkspace) -> UnbuiltFilesView {
    let context = &unbuilt_schema_context(db, workspace).context;
    if context.is_built() || context.may_change("") {
        return UnbuiltFilesView {
            files: Arc::new(crate::unbuilt::UnbuiltFiles::new(
                context,
                std::iter::empty(),
                std::iter::empty(),
            )),
        };
    }
    let kinds = workspace_files_by_kind(db, workspace);
    let per_kind: Vec<(String, Arc<[String]>)> = kinds
        .by_kind
        .keys()
        .filter_map(|kind| {
            let paths = Arc::clone(&kind_transformed_paths(db, workspace, kind.clone()).paths);
            (!paths.is_empty()).then(|| (kind.clone(), paths))
        })
        .collect();
    let marked = per_kind
        .iter()
        .flat_map(|(kind, paths)| paths.iter().map(move |path| (path.as_str(), kind.as_str())));
    // Stale output content can classify differently from the authored
    // file currently in the index. Only the indexed entry contributes a kind.
    let changed = workspace.built_outputs(db).iter().map(|output| {
        let path = output.path(db).as_str();
        let kind = raw_lightning(db, workspace)
            .store
            .get(path)
            .map(|entry| entry.file_type.as_str());
        (path, kind)
    });
    UnbuiltFilesView {
        files: Arc::new(crate::unbuilt::UnbuiltFiles::new(context, marked, changed)),
    }
}

#[salsa::tracked]
fn chunk_component_group_uses(
    db: &dyn IndexDb,
    workspace: IndexWorkspace,
    chunk: u32,
) -> EntityEventUsesView {
    // A transformation component's pointer: the rows' paths up to it.
    fn owner(path: &str) -> Option<&str> {
        path.rfind("minecraft:transformation")
            .map(|at| &path[..at + "minecraft:transformation".len()])
    }
    let entries = &raw_lightning_chunk(db, workspace, "entity".into(), chunk).entries;
    let mut pairs = Vec::new();
    for entry in entries.iter().flatten() {
        let mut groups = entry.rows_for_key("transformationGroup").peekable();
        if groups.peek().is_none() {
            continue;
        }
        let targets: Vec<(&str, &str)> = entry
            .rows_for_key("transformationTarget")
            .filter_map(|row| {
                let target = row.value.split_once('<').map_or(row.value, |(id, _)| id);
                Some((owner(row.path)?, target))
            })
            .collect();
        for row in groups {
            let target = owner(row.path)
                .and_then(|owner| targets.iter().find(|(known, _)| *known == owner))
                .map_or("", |(_, target)| target);
            pairs.push(format!("{target}\0{}", row.value));
        }
    }
    EntityEventUsesView {
        names: Arc::new(crate::SortedNames::new(pairs.iter().map(String::as_str))),
    }
}

/// Component groups transformations add, each with the entity it adds them
/// to, as `"<identifier>\0<group>"`: a transformation's `add` applies to the
/// entity its `into` names. An `into` that cannot be read pairs its groups
/// with an empty identifier, which every entity matches.
#[salsa::tracked]
pub fn project_component_group_uses(
    db: &dyn IndexDb,
    workspace: IndexWorkspace,
) -> EntityEventUsesView {
    let buckets = kind_buckets(db, workspace, "entity".into()).buckets.len();
    let chunks: Vec<_> = (0..buckets as u32)
        .map(|chunk| Arc::clone(&chunk_component_group_uses(db, workspace, chunk).names))
        .collect();
    EntityEventUsesView {
        names: Arc::new(crate::SortedNames::new(
            chunks.iter().flat_map(|names| names.iter()),
        )),
    }
}

/// Entity properties the latest transformed build outputs declare, fresh or
/// stale. The index holds a stale output's authored file instead, which
/// lacks what transforms such as `@import` add.
#[salsa::tracked]
fn built_entity_properties(db: &dyn IndexDb, workspace: IndexWorkspace) -> EntityEventUsesView {
    let roots = *pack_roots_id(db, workspace);
    let mut names = BTreeSet::new();
    for &output in workspace.built_outputs(db) {
        if let Some(entry) = &file_lightning_for(db, workspace, output, roots).entry {
            if entry.file_type == "entity" {
                names.extend(entry.data("property").into_iter().flatten());
            }
        }
    }
    EntityEventUsesView {
        names: Arc::new(crate::SortedNames::new(names)),
    }
}

#[derive(Debug, Clone, PartialEq, Eq, salsa::SalsaValue)]
struct NameWordsView {
    #[salsa_value(unsafe(prove_safe_to_retain_manually))]
    words: Arc<crate::name_words::NameWords>,
}
/// The names `file`'s text writes; most edits leave them equal.
#[salsa::tracked]
fn file_name_words<'db>(
    db: &'db dyn IndexDb,
    file: SourceFile,
    roots: PackRootsId<'db>,
) -> NameWordsView {
    let path = roots.roots(db).classification_path(file.path(db));
    NameWordsView {
        words: Arc::new(crate::name_words::NameWords::of(
            file.revision(db),
            crate::unused_files::mentions_names(&path),
        )),
    }
}

#[salsa::tracked]
fn chunk_name_words(db: &dyn IndexDb, workspace: IndexWorkspace, chunk: u32) -> NameWordsView {
    let roots = *pack_roots_id(db, workspace);
    let files: Vec<_> = name_word_bucket_files(db, workspace, chunk)
        .files
        .iter()
        .map(|file| Arc::clone(&file_name_words(db, *file, roots).words))
        .collect();
    NameWordsView {
        words: Arc::new(crate::name_words::NameWords::merge(
            files.iter().map(Arc::as_ref),
        )),
    }
}

/// Project-wide merged appended-to prefixes across all text chunks (typically
/// very small), checked once instead of scanning every bucket per key.
#[salsa::tracked]
fn project_text_prefixes(db: &dyn IndexDb, workspace: IndexWorkspace) -> EntityEventUsesView {
    let chunks: Vec<_> = (0..NAME_WORDS_BUCKETS as u32)
        .map(|chunk| Arc::clone(&chunk_name_words(db, workspace, chunk).words))
        .collect();
    let prefixes = crate::SortedNames::new(
        chunks
            .iter()
            .filter(|words| words.has_prefixes())
            .flat_map(|words| words.prefixes()),
    );
    EntityEventUsesView {
        names: Arc::new(prefixes),
    }
}

#[derive(Debug, Clone, PartialEq, Eq, salsa::SalsaValue)]
struct KindIdentifiersView {
    #[salsa_value(unsafe(prove_safe_to_retain_manually))]
    names: Option<Arc<crate::SortedNames>>,
}

/// Identifiers declared by all files of one content `file_type`, or `None` if
/// a build or syntax error may hide an identifier. Tracked per file type so
/// renaming an entity does not rescan items, blocks, or client entities.
#[salsa::tracked]
fn content_file_type_identifiers(
    db: &dyn IndexDb,
    workspace: IndexWorkspace,
    file_type: String,
) -> KindIdentifiersView {
    let built = *workspace.built(db) == Some(true);
    let config_only = *workspace.config_only(db);
    if !built || config_only {
        let context = &unbuilt_schema_context(db, workspace).context;
        let query = salp_bedrock_catalog::IndexQuery {
            kind: file_type.clone(),
            key: "identifier".into(),
            ..Default::default()
        };
        if context.may_miss(&query, true, None) {
            return KindIdentifiersView { names: None };
        }
        if !kind_transformed_paths(db, workspace, file_type.clone())
            .paths
            .is_empty()
        {
            return KindIdentifiersView { names: None };
        }
    }
    let fragments = workspace.fragments(db);
    let read_by_build = |path: &str| {
        built
            && (!(path.ends_with(".json") || path.ends_with(".jsonc"))
                || fragments
                    .binary_search_by(|(fragment, _)| fragment.as_str().cmp(path))
                    .is_ok())
    };
    let table = &raw_kind_table(db, workspace, file_type).table;
    let mut names = Vec::new();
    for (path, entry) in table.entries_iter() {
        match entry.data("identifier") {
            Some(identifiers) => names.extend(identifiers),
            None if read_by_build(path) => {}
            // A syntax error may hide it.
            None => return KindIdentifiersView { names: None },
        }
    }
    KindIdentifiersView {
        names: Some(Arc::new(crate::SortedNames::new(names))),
    }
}

#[derive(Debug, Clone, PartialEq, Eq, salsa::SalsaValue)]
struct ContentIdentifiersView {
    #[salsa_value(unsafe(prove_safe_to_retain_manually))]
    content: Arc<crate::translation_uses::ContentIdentifiers>,
}
/// Identifiers of the project's entities, items and blocks, generated ones
/// included. Reads only the six per-file-type identifier memos, so edits to
/// `.lang` files, atlases, or other kinds never invalidate it.
#[salsa::tracked]
fn content_identifiers(db: &dyn IndexDb, workspace: IndexWorkspace) -> ContentIdentifiersView {
    use crate::translation_uses::{ContentIdentifiers, ContentKind};
    // Without the behavior pack, its content is only named.
    if workspace.behavior_pack(db).is_none() {
        return ContentIdentifiersView {
            content: Arc::new(ContentIdentifiers::default()),
        };
    }
    let identifiers = |kind: ContentKind| {
        let types = kind.file_types();
        if types.len() == 1 {
            return content_file_type_identifiers(db, workspace, types[0].into())
                .names
                .as_ref()
                .map(|names| (**names).clone());
        }
        let mut per_type = Vec::with_capacity(types.len());
        for &file_type in types {
            let Some(names) = &content_file_type_identifiers(db, workspace, file_type.into()).names
            else {
                return None;
            };
            per_type.push(Arc::clone(names));
        }
        Some(crate::SortedNames::new(
            per_type.iter().flat_map(|names| names.iter()),
        ))
    };
    let content = ContentIdentifiers {
        entities: identifiers(ContentKind::Entity),
        items: identifiers(ContentKind::Item),
        blocks: identifiers(ContentKind::Block),
    };
    ContentIdentifiersView {
        content: Arc::new(content),
    }
}

#[derive(Debug, Clone, PartialEq, Eq, salsa::SalsaValue)]
struct UnreferencedTranslations {
    #[salsa_value(unsafe(prove_safe_to_retain_manually))]
    names: Arc<crate::SortedNames>,
}
/// The project's own translation keys nothing else is known to use; see
/// [`crate::translation_uses`]. File texts are read only when there are such
/// keys, value-only `.lang` edits backdate before reaching here, and the
/// result changes only when a key gains its first use or loses its last.
#[salsa::tracked]
fn unreferenced_translations(
    db: &dyn IndexDb,
    workspace: IndexWorkspace,
) -> UnreferencedTranslations {
    use crate::translation_uses::{AuthoredKey, KeyUses};
    let all_keys = &project_translation_keys(db, workspace).keys;
    let namespace = workspace.namespace(db).as_deref();
    let mut keys: Vec<(&str, AuthoredKey)> = all_keys
        .iter()
        .filter_map(|key| Some((key, AuthoredKey::new(key, namespace)?)))
        .collect();
    // Until the files are read, and while a build may add uses, any key may be
    // used.
    if keys.is_empty() || unbuilt_files(db, workspace).files.may_use(None) {
        return UnreferencedTranslations {
            names: Arc::default(),
        };
    }
    let roots = *pack_roots_id(db, workspace);
    // A stale output is not in `files`, but the next build likely still names
    // what it did.
    let outputs = workspace
        .built_outputs(db)
        .iter()
        .map(|output| file_name_words(db, *output, roots).words.as_ref());
    let texts: Vec<_> = (0..NAME_WORDS_BUCKETS as u32)
        .map(|chunk| chunk_name_words(db, workspace, chunk).words.as_ref())
        .chain(outputs)
        .collect();
    let merged_prefixes = if workspace.built_outputs(db).is_empty() {
        Some(project_text_prefixes(db, workspace).names.as_ref())
    } else {
        None
    };
    let uses = KeyUses {
        texts: &texts,
        all_prefixes: merged_prefixes,
        content: &content_identifiers(db, workspace).content,
    };
    keys.retain(|(_, key)| !key.used(&uses));
    UnreferencedTranslations {
        names: Arc::new(crate::SortedNames::new(
            keys.into_iter().map(|(name, _)| name),
        )),
    }
}

#[derive(Debug, Clone, PartialEq, Eq, salsa::SalsaValue)]
pub struct KeepView {
    #[salsa_value(unsafe(prove_safe_to_retain_manually))]
    pub keep: Arc<salp_project_config::keep::KeepList>,
}
/// [`IndexWorkspace::keep`], parsed.
#[salsa::tracked]
pub fn project_keep(db: &dyn IndexDb, workspace: IndexWorkspace) -> KeepView {
    KeepView {
        keep: Arc::new(salp_project_config::keep::KeepList::new(workspace.keep(db))),
    }
}

/// Warm one of the project-wide folds [`index_snapshot`] reads, in
/// dependency order, so threadless hosts can yield between them. Returns
/// `false` once the index itself is built.
pub fn warm_index_stage(db: &dyn IndexDb, workspace: IndexWorkspace, stage: usize) -> bool {
    match stage {
        0 => {
            project_translations(db, workspace);
        }
        1 => {
            project_languages(db, workspace);
        }
        2 => {
            resolution_catalogs(db, workspace);
        }
        3 => {
            resolved_lightning(db, workspace);
        }
        4 => {
            // Kind-split completion maps derive from script lightning keys.
            project_components(db, workspace);
        }
        5 => {
            unreferenced_translations(db, workspace);
        }
        _ => {
            index_snapshot(db, workspace);
            return false;
        }
    }
    true
}

#[derive(Debug, Clone, PartialEq, Eq, salsa::SalsaValue)]
pub struct ReferenceValues {
    pub values: Vec<String>,
}
#[salsa::tracked]
pub fn reference_values(
    db: &dyn IndexDb,
    workspace: IndexWorkspace,
    kind: String,
    key: String,
) -> ReferenceValues {
    let table = if key == "texturePath" {
        &resolved_kind_table(db, workspace, kind).table
    } else {
        &raw_kind_table(db, workspace, kind).table
    };
    ReferenceValues {
        values: table.key_values(&key).as_ref().clone(),
    }
}

/// Project files sorted by path, for classifying feature-group members.
#[derive(Debug, Clone, PartialEq, Eq, salsa::SalsaValue)]
struct PackPaths {
    files: Vec<SourceFile>,
}
#[salsa::tracked]
fn pack_paths(db: &dyn IndexDb, workspace: IndexWorkspace) -> PackPaths {
    let mut files = workspace.files(db).clone();
    files.sort_by(|a, b| a.path(db).cmp(b.path(db)));
    PackPaths { files }
}

fn pack_member_kind(db: &dyn IndexDb, workspace: IndexWorkspace, path: &str) -> String {
    let files = &pack_paths(db, workspace).files;
    let Ok(index) = files.binary_search_by(|file| file.path(db).as_str().cmp(path)) else {
        return crate::pack_spider::classify_member_kind(path);
    };
    file_definition(db, files[index], *pack_roots_id(db, workspace))
        .unwrap_or("file")
        .to_owned()
}

#[derive(Debug, Clone, PartialEq, Eq, salsa::SalsaValue)]
pub struct FeatureGroups {
    #[salsa_value(unsafe(prove_safe_to_retain_manually))]
    pub groups: Vec<crate::FeatureGroup>,
}
impl Hash for FeatureGroups {
    fn hash<H: Hasher>(&self, state: &mut H) {
        format!("{:?}", self.groups).hash(state);
    }
}
#[salsa::tracked]
pub fn pack_feature_groups(db: &dyn IndexDb, workspace: IndexWorkspace) -> FeatureGroups {
    FeatureGroups {
        groups: crate::pack_spider::feature_groups_with_graph_and_classification(
            &resolved_lightning(db, workspace).store,
            &pack_spider_graph(db, workspace).graph,
            &crate::BedrockCatalog::bundled()
                .map(|catalog| catalog.pack_spider_seed_types())
                .unwrap_or_default(),
            &|path| pack_member_kind(db, workspace, path),
        ),
    }
}
#[salsa::tracked]
pub fn pack_feature_group(
    db: &dyn IndexDb,
    workspace: IndexWorkspace,
    path: String,
) -> FeatureGroups {
    FeatureGroups {
        groups: vec![
            crate::pack_spider::feature_group_for_path_with_classification(
                &*resolved_lightning(db, workspace).store,
                &path,
                &|path| pack_member_kind(db, workspace, path),
            ),
        ],
    }
}

/// The behavior pack's jigsaw view, compared by identity. It reads each
/// file's catalog type and only the jigsaw sources' parses, so salsa reuses
/// it until one of those, the file list or the pack roots change.
#[derive(Debug, Clone, salsa::SalsaValue)]
pub struct JigsawPackView {
    #[salsa_value(unsafe(prove_safe_to_retain_manually))]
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
#[salsa::tracked]
pub fn jigsaw_pack(db: &dyn IndexDb, workspace: IndexWorkspace) -> JigsawPackView {
    let roots = *pack_roots_id(db, workspace);
    let pack_roots = roots.roots(db);
    let files = workspace
        .files(db)
        .iter()
        .map(|file| (file.path(db).as_str(), *file))
        .collect::<BTreeMap<_, _>>();
    let typed = files
        .iter()
        .map(|(path, file)| ((*path).to_owned(), file_definition(db, *file, roots)));
    let behavior_pack = pack_roots.behavior_pack.clone().unwrap_or_default();
    let pack =
        crate::JigsawPackIndex::from_typed_files(pack_roots, &behavior_pack, typed, |path| {
            let file = files.get(path).ok_or_else(String::new)?;
            let document = salp_source::json_parse(db, *file).document();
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
    JigsawPackView {
        pack: pack.map(Arc::new),
    }
}

/// One structure template, decoded once per revision of its bytes.
#[derive(Debug, Clone, salsa::SalsaValue)]
pub struct JigsawTemplateView {
    #[salsa_value(unsafe(prove_safe_to_retain_manually))]
    pub template: Arc<JigsawTemplate>,
}
impl PartialEq for JigsawTemplateView {
    fn eq(&self, other: &Self) -> bool {
        Arc::ptr_eq(&self.template, &other.template) || self.template == other.template
    }
}
impl Eq for JigsawTemplateView {}
#[salsa::tracked]
pub fn jigsaw_template(db: &dyn IndexDb, file: SourceFile) -> JigsawTemplateView {
    JigsawTemplateView {
        template: Arc::new(JigsawTemplate::new(file.path(db), file.bytes(db).clone())),
    }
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
    db: &dyn IndexDb,
    workspace: IndexWorkspace,
    source_path: &str,
) -> Result<JigsawPreviewSources, crate::JigsawPackIndexError> {
    let pack = jigsaw_pack(db, workspace).pack.clone()?;
    let source_path = salp_fs::normalize_slashes(source_path);
    // The source's own group, and every feature it is part of (a structure
    // set joins the jigsaw structure that owns it, not the other way).
    let own = pack_feature_group(db, workspace, source_path.clone());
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
    let files = workspace
        .files(db)
        .iter()
        .map(|file| (file.path(db).as_str(), *file))
        .collect::<BTreeMap<_, _>>();
    let templates = pack
        .structure_files()
        .map(|path| match files.get(path) {
            Some(file) => Arc::clone(&jigsaw_template(db, *file).template),
            None => Arc::new(JigsawTemplate::new(path, None)),
        })
        .collect();
    Ok(JigsawPreviewSources {
        pack,
        related_paths,
        templates,
    })
}

/// Who uses each file and what it uses, built once per revision.
#[derive(Debug, Clone, PartialEq, Eq, salsa::SalsaValue)]
pub struct ReferenceGraphView {
    #[salsa_value(unsafe(prove_safe_to_retain_manually))]
    pub graph: Arc<crate::ReferenceGraph>,
}
#[salsa::tracked]
pub fn pack_reference_graph(db: &dyn IndexDb, workspace: IndexWorkspace) -> ReferenceGraphView {
    ReferenceGraphView {
        graph: Arc::new(crate::ReferenceGraph::new(
            &resolved_lightning(db, workspace).store,
            Arc::clone(&pack_spider_graph(db, workspace).graph),
        )),
    }
}

/// PackSpider's one-hop edges, built once per revision for feature groups
/// and the reference graph.
#[derive(Debug, Clone, PartialEq, Eq, salsa::SalsaValue)]
pub struct PackSpiderGraphView {
    #[salsa_value(unsafe(prove_safe_to_retain_manually))]
    pub graph: Arc<crate::PackSpiderGraph>,
}
#[salsa::tracked]
pub fn pack_spider_graph(db: &dyn IndexDb, workspace: IndexWorkspace) -> PackSpiderGraphView {
    PackSpiderGraphView {
        graph: Arc::new(crate::PackSpiderGraph::build(
            &resolved_lightning(db, workspace).store,
        )),
    }
}

/// Words commands and scripts use, for names the index does not type.
#[derive(Debug, Clone, PartialEq, Eq, salsa::SalsaValue)]
struct TextMentionsView {
    #[salsa_value(unsafe(prove_safe_to_retain_manually))]
    words: Arc<crate::SortedNames>,
}
#[salsa::tracked]
fn pack_text_mentions(db: &dyn IndexDb, workspace: IndexWorkspace) -> TextMentionsView {
    let id = *pack_roots_id(db, workspace);
    let roots = id.roots(db);
    let files: Vec<_> = workspace
        .files(db)
        .iter()
        .filter(|file| {
            crate::unused_files::mentions_names(&roots.classification_path(file.path(db)))
        })
        .map(|file| Arc::clone(&file_name_words(db, *file, id).words))
        .collect();
    TextMentionsView {
        words: Arc::new(crate::SortedNames::new(
            files.iter().flat_map(|file| file.words()),
        )),
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Hash, salsa::SalsaValue)]
pub struct UnusedFilesView {
    #[salsa_value(unsafe(prove_safe_to_retain_manually))]
    pub files: Vec<crate::UnusedFile>,
}
/// Project files nothing is known to use; see [`crate::unused_files`]. None
/// while a build may still add uses: any kind of file can name some asset.
#[salsa::tracked]
pub fn pack_unused_files(db: &dyn IndexDb, workspace: IndexWorkspace) -> UnusedFilesView {
    if unbuilt_files(db, workspace).files.may_use(None) {
        return UnusedFilesView { files: Vec::new() };
    }
    let graph = pack_reference_graph(db, workspace);
    let mentions = pack_text_mentions(db, workspace);
    let roots = *pack_roots_id(db, workspace);
    let files = workspace
        .files(db)
        .iter()
        .filter_map(|file| Some((file.path(db).as_str(), file_definition(db, *file, roots)?)));
    let mut unused = crate::unused_files::unused_files(
        files,
        &resolved_lightning(db, workspace).store,
        &graph.graph,
        &workspace.pack_roots(db),
        &mentions.words,
        &project_keep(db, workspace).keep,
    );
    unused.sort_by(|a, b| a.path.cmp(&b.path));
    UnusedFilesView { files: unused }
}

/// Produce an owned report directly. The per-kind indexes retain the
/// facts, so browsing files need not retain one more report per path.
pub fn pack_file_references(
    db: &dyn IndexDb,
    workspace: IndexWorkspace,
    path: &str,
) -> crate::FileReferences {
    crate::reference_graph::single_file_references(
        &resolved_lightning(db, workspace).store,
        path,
        &|path| pack_member_kind(db, workspace, path),
    )
}

#[derive(Debug, Clone, PartialEq, Eq, Hash, salsa::SalsaValue)]
pub struct ModelAssetsView {
    #[salsa_value(unsafe(prove_safe_to_retain_manually))]
    pub assets: crate::ModelAssets,
}
#[salsa::tracked]
pub fn pack_model_assets(
    db: &dyn IndexDb,
    workspace: IndexWorkspace,
    path: String,
) -> ModelAssetsView {
    let layer = pack_layer(db, workspace);
    let tracked = Tracked { db, workspace };
    let layers = crate::Layers::project(&layer.layer, &tracked);
    ModelAssetsView {
        assets: crate::model_assets::model_assets(&layers, &path),
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Hash, salsa::SalsaValue)]
pub struct FeatureVisualView {
    #[salsa_value(unsafe(prove_safe_to_retain_manually))]
    pub visual: crate::FeatureVisual,
}
#[salsa::tracked]
pub fn pack_feature_visual(
    db: &dyn IndexDb,
    workspace: IndexWorkspace,
    path: String,
) -> FeatureVisualView {
    let layer = pack_layer(db, workspace);
    let tracked = Tracked { db, workspace };
    FeatureVisualView {
        visual: crate::feature_visual(&crate::Layers::project(&layer.layer, &tracked), &path),
    }
}

/// The project's tracked answers, for a project-only [`crate::Layers`].
struct Tracked<'db> {
    db: &'db dyn IndexDb,
    workspace: IndexWorkspace,
}
impl crate::layers::TrackedQueries for Tracked<'_> {
    fn feature_group(&self, path: &str) -> crate::FeatureGroup {
        pack_feature_group(self.db, self.workspace, path.to_owned()).groups[0].clone()
    }
    fn model_assets(&self, path: &str) -> crate::ModelAssets {
        pack_model_assets(self.db, self.workspace, path.to_owned())
            .assets
            .clone()
    }
}

#[derive(Debug, Clone, PartialEq, Eq, salsa::SalsaValue)]
pub struct AtlasView {
    #[salsa_value(unsafe(prove_safe_to_retain_manually))]
    atlas: Arc<crate::AtlasIndex>,
}
/// Atlas records and texture names, built once per revision; an edit that
/// leaves them alone backdates, so visuals keep their memos.
#[salsa::tracked]
fn pack_atlas_index(db: &dyn IndexDb, workspace: IndexWorkspace) -> AtlasView {
    AtlasView {
        atlas: Arc::new(crate::AtlasIndex::build(
            &resolved_lightning(db, workspace).store,
        )),
    }
}

#[derive(Debug, Clone, PartialEq, Eq, salsa::SalsaValue)]
struct WorldBlockSourcesView {
    #[salsa_value(unsafe(prove_safe_to_retain_manually))]
    sources: Arc<crate::WorldBlockSources>,
}
/// The block, terrain atlas and geometry documents of this workspace, by
/// the file types the index classifies them as.
#[salsa::tracked]
fn pack_world_block_sources(db: &dyn IndexDb, workspace: IndexWorkspace) -> WorldBlockSourcesView {
    let roots = *pack_roots_id(db, workspace);
    let mut sources = crate::WorldBlockSources::default();
    for file in workspace.files(db) {
        let documents = match file_definition(db, *file, roots) {
            Some("clientBlock") => &mut sources.client_blocks,
            Some("block") => &mut sources.blocks,
            Some("terrainTexture") => &mut sources.terrain,
            Some("geometry") => &mut sources.geometries,
            _ => continue,
        };
        documents.push((file.path(db).clone(), Arc::clone(file.content(db))));
    }
    for documents in [
        &mut sources.client_blocks,
        &mut sources.blocks,
        &mut sources.terrain,
        &mut sources.geometries,
    ] {
        documents.sort_by(|a, b| a.0.cmp(&b.0));
    }
    WorldBlockSourcesView {
        sources: Arc::new(sources),
    }
}

#[derive(Debug, Clone, PartialEq, Eq, salsa::SalsaValue)]
pub struct PackLayerView {
    #[salsa_value(unsafe(prove_safe_to_retain_manually))]
    pub layer: crate::PackLayer,
}
/// This workspace as a layer: its resolved lightning store, file inventory,
/// pack roots, atlas index and block documents, for layering a vanilla
/// release under it.
#[salsa::tracked]
pub fn pack_layer(db: &dyn IndexDb, workspace: IndexWorkspace) -> PackLayerView {
    PackLayerView {
        layer: crate::PackLayer::new(
            Arc::clone(&resolved_lightning(db, workspace).store),
            Arc::clone(file_inventory(db, workspace).paths(db)),
            workspace.pack_roots(db),
            Arc::clone(&pack_atlas_index(db, workspace).atlas),
            Arc::clone(&pack_world_block_sources(db, workspace).sources),
        ),
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Hash, salsa::SalsaValue)]
pub struct FeatureCatalogView {
    #[salsa_value(unsafe(prove_safe_to_retain_manually))]
    pub entries: Vec<crate::FeatureCatalogEntry>,
}
/// Every definition of the duplicable file type `kind`, named from the
/// project's language files (`en_US` first).
#[salsa::tracked]
pub fn pack_feature_catalog(
    db: &dyn IndexDb,
    workspace: IndexWorkspace,
    kind: String,
) -> FeatureCatalogView {
    let Some(catalog) = crate::pack_spider::bundled_catalog() else {
        return FeatureCatalogView {
            entries: Vec::new(),
        };
    };
    let roots = pack_roots_id(db, workspace).roots(db);
    let roots: Vec<&str> = [&roots.behavior_pack, &roots.resource_pack]
        .into_iter()
        .flatten()
        .map(String::as_str)
        .collect();
    let translations = &project_translations(db, workspace).entries;
    FeatureCatalogView {
        entries: crate::feature_catalog(
            catalog,
            &resolved_lightning(db, workspace).store,
            &kind,
            &roots,
            &|key| translations.preferred(key),
        ),
    }
}

#[derive(Debug, Clone, PartialEq, Eq, salsa::SalsaValue)]
pub struct SourceView {
    #[salsa_value(unsafe(prove_safe_to_retain_manually))]
    pub file: BedrockProjectFile,
}
#[salsa::tracked]
pub fn source_view(db: &dyn IndexDb, file: SourceFile) -> SourceView {
    SourceView {
        file: BedrockProjectFile {
            path: file.path(db).clone(),
            source: Arc::clone(file.content(db)),
        },
    }
}

#[derive(Debug, Clone, PartialEq, Eq, salsa::SalsaValue)]
pub struct ClassifiedFile {
    // These values borrow only from the process-wide catalog.
    #[salsa_value(unsafe(prove_safe_to_retain_manually))]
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

pub fn classify_file(db: &dyn IndexDb, file: SourceFile) -> &ClassifiedFile {
    classify_pack_file(db, file, PackRootsId::new(db, PackRoots::default()))
}

#[salsa::tracked]
pub fn classify_pack_file<'db>(
    db: &'db dyn IndexDb,
    file: SourceFile,
    roots: PackRootsId<'db>,
) -> ClassifiedFile {
    classify_path(db, file, roots)
}

fn classify_path<'db>(
    db: &'db dyn IndexDb,
    file: SourceFile,
    roots: PackRootsId<'db>,
) -> ClassifiedFile {
    ClassifiedFile {
        path: indexing_catalog().map_or(FileClassification::Unknown, |catalog| {
            catalog.classify_pack_path(file.path(db), roots.roots(db))
        }),
    }
}

/// The definition shared by indexing and editor features. The usual path
/// match never reads source text and stays valid across content edits.
pub fn file_definition<'db>(
    db: &'db dyn IndexDb,
    file: SourceFile,
    roots: PackRootsId<'db>,
) -> Option<&'static str> {
    classified_definition(db, file, roots, classify_pack_file(db, file, roots).path)
}

fn classified_definition<'db>(
    db: &'db dyn IndexDb,
    file: SourceFile,
    roots: PackRootsId<'db>,
    path: FileClassification<'static>,
) -> Option<&'static str> {
    match path {
        FileClassification::Definition(id) => Some(id),
        FileClassification::JsonContent { .. } => *content_definition(db, file, roots),
        FileClassification::Unknown => None,
    }
}

#[salsa::tracked]
fn content_definition<'db>(
    db: &'db dyn IndexDb,
    file: SourceFile,
    roots: PackRootsId<'db>,
) -> Option<&'static str> {
    let catalog = indexing_catalog()?;
    catalog.classify_with_content(classify_pack_file(db, file, roots).path, || {
        Some(json_parse(db, file).document().as_ref())
    })
}

/// What a schema context reads from the active file. Keying contexts on this
/// rather than on the whole parsed document lets an edit that changes none of
/// it keep the same context (and its caches), and never hashes, compares or
/// retains a copy of the full document per revision.
#[derive(Debug, Clone, PartialEq, Eq, salsa::SalsaValue)]
struct ActiveContextFacts {
    path: String,
    /// The root `format_version`, which schema format bounds compare.
    format_version: Option<String>,
    /// Shared with the file's facts; hashes by its precomputed structure.
    /// Recipe keys and property constraints live in this entry.
    #[salsa_value(unsafe(prove_safe_to_retain_manually))]
    lightning: Option<SharedLightningEntry>,
}
impl ActiveContextFacts {
    fn from_facts(facts: FileFacts) -> Self {
        Self {
            path: facts.path,
            format_version: facts
                .parsed
                .as_deref()
                .and_then(salp_json::JsonDocument::root)
                .and_then(|root| root.get("format_version"))
                .and_then(salp_json::JsonNode::as_str)
                .map(str::to_owned),
            lightning: facts.lightning,
        }
    }
}
#[salsa::tracked]
fn active_context_facts<'db>(
    db: &'db dyn IndexDb,
    file: SourceFile,
    roots: PackRootsId<'db>,
    inventory: FileInventory<'db>,
) -> ActiveContextFacts {
    ActiveContextFacts::from_facts(file_facts(db, file, roots, inventory))
}

/// A schema context, compared by identity. Salsa reruns the query that
/// builds one only when what it reads changes, and backdates an equal result,
/// so an edit that changes none of it keeps the same context and its caches.
#[derive(Debug, Clone, salsa::SalsaValue)]
pub struct SchemaContextView {
    #[salsa_value(unsafe(prove_safe_to_retain_manually))]
    pub context: Arc<crate::BedrockSchemaContext>,
}
impl PartialEq for SchemaContextView {
    fn eq(&self, other: &Self) -> bool {
        Arc::ptr_eq(&self.context, &other.context)
    }
}
impl Eq for SchemaContextView {}
#[salsa::tracked]
pub fn schema_context(db: &dyn IndexDb, workspace: IndexWorkspace) -> SchemaContextView {
    // Schema completion needs only the provider inputs. Keep translations,
    // language settings and entity usage queries off its dependency path.
    workspace_schema_context(
        db,
        workspace,
        Some(Arc::clone(&resolved_lightning(db, workspace).store)),
        Arc::clone(&project_components(db, workspace).components),
    )
}
#[salsa::tracked]
pub fn active_schema_context(
    db: &dyn IndexDb,
    workspace: IndexWorkspace,
    active: SourceFile,
) -> SchemaContextView {
    let base = schema_context(db, workspace);
    let roots = *pack_roots_id(db, workspace);
    let fact = active_context_facts(
        db,
        active,
        roots,
        workspace_file_inventory(db, workspace, active, roots),
    );
    // The active file's build output holds what its transforms (`@import`,
    // `@extend`) added. Its facts join the authored ones, which stay current
    // while the next build catches up with edits; until then, what an edit
    // removed may still be offered.
    let users = workspace.fragments(db);
    let users = users
        .binary_search_by(|(path, _)| path.cmp(active.path(db)))
        .ok()
        .map(|at| users[at].1.as_slice());
    let built = built_output(db, workspace, active)
        .into_iter()
        .chain(users.into_iter().flatten().copied())
        .filter_map(|output| {
            let inv = workspace_file_inventory(db, workspace, output, roots);
            active_context_facts(db, output, roots, inv)
                .lightning
                .as_ref()
        });
    let context = active_context(&base.context, fact, built);
    SchemaContextView {
        context: Arc::new(if users.is_some_and(<[_]>::is_empty) {
            context.for_template()
        } else {
            context
        }),
    }
}

/// The latest build output of `file`'s path that transforms changed, unless
/// that output is `file` itself.
pub fn built_output(
    db: &dyn IndexDb,
    workspace: IndexWorkspace,
    file: SourceFile,
) -> Option<SourceFile> {
    built_outputs_by_path(db, workspace)
        .outputs
        .get(file.path(db))
        .copied()
        .filter(|output| *output != file)
}

#[derive(Debug, Clone, PartialEq, Eq, salsa::SalsaValue)]
struct BuiltOutputs {
    outputs: BTreeMap<String, SourceFile>,
}
#[salsa::tracked(returns(ref))]
fn built_outputs_by_path(db: &dyn IndexDb, workspace: IndexWorkspace) -> BuiltOutputs {
    BuiltOutputs {
        outputs: workspace
            .built_outputs(db)
            .iter()
            .map(|output| (output.path(db).clone(), *output))
            .collect(),
    }
}

fn active_context<'a>(
    base: &crate::BedrockSchemaContext,
    fact: &ActiveContextFacts,
    built: impl Iterator<Item = &'a SharedLightningEntry>,
) -> crate::BedrockSchemaContext {
    let mut references = fact
        .lightning
        .as_ref()
        .map(|entry| entry.value().schema_references());
    for built in built.map(|entry| entry.value().schema_references()) {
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
    base.with_active_parts(
        fact.path.clone(),
        fact.format_version.as_deref(),
        references,
    )
}

#[derive(Debug, Clone, PartialEq, Eq, salsa::SalsaValue)]
pub struct DefinitionTargets {
    #[salsa_value(unsafe(prove_safe_to_retain_manually))]
    pub targets: Vec<crate::DefinitionTargetPath>,
}
#[salsa::tracked]
pub fn definition_targets(
    db: &dyn IndexDb,
    workspace: IndexWorkspace,
    path: String,
    pointer: String,
) -> DefinitionTargets {
    // Reference resolution walks catalog schemas over an owned value.
    let instance = workspace
        .files(db)
        .iter()
        .find(|file| file.path(db) == &path)
        .and_then(|file| parsed_document(db, *file).tolerant_root())
        .map(salp_json::JsonNode::to_value);
    let raw = &raw_lightning(db, workspace).store;
    let roots = *pack_roots_id(db, workspace);
    let known_files = file_inventory(db, workspace).paths(db);
    DefinitionTargets {
        targets: crate::project_index::definition_paths(
            raw,
            instance.as_ref(),
            &path,
            &pointer,
            &|kind, key, values, all| {
                if key == "texturePath" {
                    resolved_lightning(db, workspace)
                        .store
                        .find(kind, key, values, all)
                } else {
                    raw.find(kind, key, values, all)
                }
            },
            &|kind, key| {
                if key == "texturePath" {
                    resolved_lightning(db, workspace)
                        .store
                        .cache_data_for(kind, None, Some(key))
                        .remove(key)
                        .unwrap_or_default()
                } else {
                    raw.cache_data_for(kind, None, Some(key))
                        .remove(key)
                        .unwrap_or_default()
                }
            },
            roots.roots(db),
            known_files,
        ),
    }
}
#[derive(Debug, Clone, PartialEq, Eq, salsa::SalsaValue)]
pub struct LookupPaths {
    pub paths: Vec<String>,
}
#[salsa::tracked]
pub fn lightning_paths(
    db: &dyn IndexDb,
    workspace: IndexWorkspace,
    kinds: Vec<String>,
    key: String,
    matches: Vec<String>,
    all: bool,
) -> LookupPaths {
    LookupPaths {
        paths: if key == "texturePath" {
            resolved_lightning(db, workspace)
                .store
                .find_multiple(&kinds, &key, &matches, all)
        } else {
            raw_lightning(db, workspace)
                .store
                .find_multiple(&kinds, &key, &matches, all)
        },
    }
}
#[derive(Debug, Clone, PartialEq, Eq, salsa::SalsaValue)]
pub struct CacheData {
    pub values: std::collections::BTreeMap<String, Vec<String>>,
}
#[salsa::tracked]
pub fn cache_data(
    db: &dyn IndexDb,
    workspace: IndexWorkspace,
    kind: String,
    path: Option<String>,
    key: Option<String>,
) -> CacheData {
    CacheData {
        values: if key.as_deref().is_none_or(|key| key == "texturePath") {
            resolved_lightning(db, workspace).store.cache_data_for(
                &kind,
                path.as_deref(),
                key.as_deref(),
            )
        } else {
            raw_lightning(db, workspace).store.cache_data_for(
                &kind,
                path.as_deref(),
                key.as_deref(),
            )
        },
    }
}
/// The context of files outside any project, shared by all of them.
#[salsa::tracked]
fn unscoped_base_context(_db: &dyn IndexDb) -> SchemaContextView {
    SchemaContextView {
        context: Arc::new(
            crate::BedrockSchemaContext::new(
                Default::default(),
                Arc::default(),
                PackRoots::default(),
                Some(Arc::new(crate::pack_spider::LightningStore::default()) as _),
                Default::default(),
            )
            .without_index(),
        ),
    }
}
#[salsa::tracked]
pub fn unscoped_schema_context(db: &dyn IndexDb, active: SourceFile) -> SchemaContextView {
    let fact = active_context_facts(
        db,
        active,
        PackRootsId::new(db, PackRoots::default()),
        no_inventory(db),
    );
    SchemaContextView {
        context: Arc::new(active_context(
            &unscoped_base_context(db).context,
            fact,
            std::iter::empty(),
        )),
    }
}

/// What closed files' diagnostics read from the rest of the project: its
/// declarations and validation settings. Two values are equal exactly when
/// those are, compared by identity first and never hashed, so salsa backdates
/// an index rebuild that declares the same things and planners can hold a
/// value to see whether anything changed.
#[derive(Debug, Clone, salsa::SalsaValue)]
pub struct ProjectDeclarations {
    #[salsa_value(unsafe(prove_safe_to_retain_manually))]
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
#[salsa::tracked]
pub fn project_declarations(db: &dyn IndexDb, workspace: IndexWorkspace) -> ProjectDeclarations {
    ProjectDeclarations {
        index: Arc::clone(&index_snapshot(db, workspace).index),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use salsa::Setter;
    use std::sync::atomic::{AtomicUsize, Ordering};

    fn database() -> (IndexDatabase, Arc<AtomicUsize>) {
        let executions = Arc::new(AtomicUsize::new(0));
        let observed = Arc::clone(&executions);
        let db = IndexDatabase::with_events(Box::new(move |event| {
            if matches!(event.kind, salsa::EventKind::WillExecute { .. }) {
                observed.fetch_add(1, Ordering::Relaxed);
            }
        }));
        (db, executions)
    }
    fn workspace(db: &IndexDatabase, files: Vec<SourceFile>) -> IndexWorkspace {
        IndexWorkspace::new(
            db,
            String::new(),
            None,
            None,
            Vec::new(),
            None,
            BTreeMap::new(),
            Some("BP".into()),
            Some("RP".into()),
            None,
            None,
            files,
        )
    }
    fn entity(identifier: &str) -> String {
        format!(r#"{{"minecraft:entity":{{"description":{{"identifier":"{identifier}"}}}}}}"#)
    }

    /// A `.mcstructure` whose one jigsaw block targets `pool`.
    fn jigsaw_template(pool: &str) -> Arc<[u8]> {
        use salp_bedrock_formats::{write_nbt, NbtCompound, NbtTag};
        let compound = |members: Vec<(&str, NbtTag)>| {
            NbtTag::Compound(
                members
                    .into_iter()
                    .map(|(key, value)| (key.to_owned(), value))
                    .collect::<NbtCompound>(),
            )
        };
        let entity = compound(vec![
            ("id", NbtTag::String("JigsawBlock".into())),
            ("target_pool", NbtTag::String(pool.into())),
        ]);
        let NbtTag::Compound(root) = compound(vec![(
            "structure",
            compound(vec![(
                "palette",
                compound(vec![(
                    "default",
                    compound(vec![(
                        "block_position_data",
                        compound(vec![("0", compound(vec![("block_entity_data", entity)]))]),
                    )]),
                )]),
            )]),
        )]) else {
            unreachable!()
        };
        Arc::from(write_nbt(&root).unwrap())
    }

    #[test]
    fn hosts_load_bytes_only_for_files_whose_cache_reads_nbt() {
        assert!(crate::indexes_binary_contents(
            "BP/structures/demo/house.mcstructure"
        ));
        assert!(crate::indexes_binary_contents(
            "BP/structures/HOUSE.MCSTRUCTURE"
        ));
        assert!(!crate::indexes_binary_contents(
            "RP/textures/blocks/stone.png"
        ));
        assert!(!crate::indexes_binary_contents("BP/entities/cow.json"));
    }

    #[test]
    fn jigsaw_groups_follow_pools_named_by_structure_connectors() {
        let (mut db, _) = database();
        let json = |path: &str, value: serde_json::Value| {
            SourceFile::new(&db, path.into(), value.to_string().into(), false)
        };
        let pool = |identifier: &str, location: &str| {
            serde_json::json!({"format_version": "1.21.20", "minecraft:template_pool": {
                "description": {"identifier": identifier},
                "elements": [{"element": {"element_type": "minecraft:single_pool_element",
                    "location": location}, "weight": 1}]}})
        };
        let mut files = vec![
            json(
                "BP/worldgen/structures/town.json",
                serde_json::json!({"format_version": "1.21.20", "minecraft:jigsaw": {
                    "description": {"identifier": "demo:town"}, "start_pool": "demo:start"}}),
            ),
            json(
                "BP/worldgen/template_pools/start.json",
                pool("demo:start", "demo:house"),
            ),
            json(
                "BP/worldgen/template_pools/street.json",
                pool("demo:street", "demo:road"),
            ),
            SourceFile::new(
                &db,
                "BP/structures/demo/road.mcstructure".into(),
                "".into(),
                false,
            ),
        ];
        let house = SourceFile::builder(
            "BP/structures/demo/house.mcstructure".into(),
            "".into(),
            false,
        )
        .bytes(Some(jigsaw_template("demo:street")))
        .new(&db);
        files.push(house);
        let workspace = workspace(&db, files);
        let members = |db: &IndexDatabase| {
            let groups = pack_feature_groups(db, workspace);
            let [group] = groups.groups.as_slice() else {
                panic!("one jigsaw feature: {groups:?}");
            };
            assert_eq!(
                group.seed_path.as_deref(),
                Some("BP/worldgen/structures/town.json")
            );
            group
                .members
                .iter()
                .map(|member| member.path.clone())
                .collect::<BTreeSet<_>>()
        };
        let reached = members(&db);
        for path in [
            "BP/worldgen/template_pools/start.json",
            "BP/structures/demo/house.mcstructure",
            "BP/worldgen/template_pools/street.json",
            "BP/structures/demo/road.mcstructure",
        ] {
            assert!(reached.contains(path), "missing {path}: {reached:?}");
        }
        // Retargeting the connector drops the pool it named.
        house
            .set_bytes(&mut db)
            .to(Some(jigsaw_template("minecraft:empty")));
        let reached = members(&db);
        assert!(!reached.contains("BP/worldgen/template_pools/street.json"));
        assert!(reached.contains("BP/structures/demo/house.mcstructure"));
    }

    #[test]
    fn jigsaw_previews_assemble_from_indexed_sources_and_reuse_the_pack_view() {
        use crate::jigsaw_assembly::tests::piece;
        let (mut db, _) = database();
        let json = |path: &str, value: &str| SourceFile::new(&db, path.into(), value.into(), false);
        let template = |path: &str, bytes: Vec<u8>| {
            SourceFile::builder(path.into(), "".into(), false)
                .bytes(Some(Arc::from(bytes)))
                .new(&db)
        };
        let child = template(
            "BP/structures/demo/child.mcstructure",
            piece(("minecraft:gold_block", 1), 0, 4, &[("name", "demo:door")]),
        );
        let unrelated = json("BP/entities/cow.json", r#"{"minecraft:entity":{}}"#);
        let root_template = template(
            "BP/structures/demo/root.mcstructure",
            piece(
                ("minecraft:stone", 0),
                1,
                5,
                &[("target", "demo:door"), ("target_pool", "demo:children")],
            ),
        );
        let files = vec![
            json(
                "BP/worldgen/structure_sets/root.json",
                r#"{"format_version":"1.21.20","minecraft:structure_set":{"description":{"identifier":"demo:root_set"},"placement":{"type":"minecraft:random_spread","salt":1,"spacing":8,"separation":4},"structures":[{"structure":"demo:root","weight":1}]}}"#,
            ),
            json(
                "BP/worldgen/structures/root.json",
                r#"{"minecraft:jigsaw":{"description":{"identifier":"demo:root"},"start_pool":"demo:start","max_depth":1}}"#,
            ),
            json(
                "BP/worldgen/template_pools/start.json",
                r#"{"minecraft:template_pool":{"description":{"identifier":"demo:start"},"elements":[{"element":{"element_type":"minecraft:single_pool_element","location":"demo/root"},"weight":1}]}}"#,
            ),
            json(
                "BP/worldgen/template_pools/children.json",
                r#"{"minecraft:template_pool":{"description":{"identifier":"demo:children"},"elements":[{"element":{"element_type":"minecraft:single_pool_element","location":"demo/child"},"weight":1}]}}"#,
            ),
            root_template,
            child,
            unrelated,
        ];
        let workspace = workspace(&db, files);
        let preview = |db: &IndexDatabase| {
            jigsaw_preview_sources(db, workspace, "BP/worldgen/structures/root.json")
                .unwrap()
                .assemble("BP/worldgen/structures/root.json", 42, None)
                .unwrap()
        };
        let result = preview(&db);
        assert_eq!(result.piece_count, 2, "{:?}", result.error);
        let graph = result.graph.unwrap();
        assert_eq!(graph.templates.len(), 2);
        assert!(graph
            .templates
            .iter()
            .all(|template| template.error.is_none()));

        // A structure set's preview presents the whole feature's jigsaw files.
        let related =
            jigsaw_preview_sources(&db, workspace, "BP/worldgen/structure_sets/root.json")
                .unwrap()
                .related_paths;
        assert_eq!(
            related,
            [
                "BP/structures/demo/child.mcstructure",
                "BP/structures/demo/root.mcstructure",
                "BP/worldgen/structure_sets/root.json",
                "BP/worldgen/structures/root.json",
                "BP/worldgen/template_pools/children.json",
                "BP/worldgen/template_pools/start.json",
            ]
        );

        // An edit outside the jigsaw sources keeps the same view.
        let before = jigsaw_pack(&db, workspace).pack.clone().unwrap();
        unrelated
            .set_content(&mut db)
            .to(r#"{"minecraft:entity":{"components":{}}}"#.into());
        assert!(Arc::ptr_eq(
            &before,
            &jigsaw_pack(&db, workspace).pack.clone().unwrap()
        ));

        // New blocks show up even when the connectors stay the same.
        child.set_bytes(&mut db).to(Some(Arc::from(piece(
            ("minecraft:diamond_block", 1),
            0,
            4,
            &[("name", "demo:door")],
        ))));
        let palette = preview(&db).preview.palette;
        assert!(palette
            .iter()
            .any(|block| block.name == "minecraft:diamond_block"));

        // The templates are saved compressed, as Salp writes them. The child's
        // bytes are read from the index: without them it is a template that
        // could not be read, and assembly stops there.
        child.set_bytes(&mut db).to(None);
        assert_eq!(preview(&db).piece_count, 1);

        // An unsaved buffer stands in for the template for one preview.
        let mut sources =
            jigsaw_preview_sources(&db, workspace, "BP/worldgen/structures/root.json").unwrap();
        sources.overlay(
            "BP/structures/demo/child.mcstructure",
            Arc::from(piece(
                ("minecraft:gold_block", 1),
                0,
                4,
                &[("name", "demo:door")],
            )),
        );
        sources.overlay(
            "BP/structures/demo/unknown.mcstructure",
            Arc::from([0u8].as_slice()),
        );
        let result = sources
            .assemble("BP/worldgen/structures/root.json", 42, None)
            .unwrap();
        assert_eq!(result.piece_count, 2);
    }

    #[test]
    fn facts_reuse_path_classification_and_keep_content_guessing_live() {
        let (mut db, _) = database();
        let file = SourceFile::new(&db, "outside.json".into(), entity("demo:one").into(), false);
        let facts = |db: &IndexDatabase| {
            file_facts(
                db,
                file,
                PackRootsId::new(db, PackRoots::default()),
                no_inventory(db),
            )
            .clone()
        };
        assert_eq!(classify_file(&db, file).kind(), None);
        let first = facts(&db).lightning.unwrap();
        assert_eq!(first.file_type, "entity");
        assert_eq!(first.data("identifier").unwrap().to_vec(), ["demo:one"]);

        file.set_content(&mut db)
            .to(r#"{"minecraft:item":{"description":{"identifier":"demo:two"}}}"#.into());
        let second = facts(&db).lightning.unwrap();
        assert_eq!(second.file_type, "item");
        assert_eq!(second.data("identifier").unwrap().to_vec(), ["demo:two"]);

        // A recognized path wins over content guesses, including after rename.
        file.set_path(&mut db).to("BP/entities/renamed.json".into());
        assert_eq!(classify_file(&db, file).kind(), Some("entity"));
        assert_eq!(facts(&db).lightning.unwrap().file_type, "entity");
        // Empty asset stubs still have no lightning entry.
        file.set_content(&mut db).to("".into());
        assert!(facts(&db).lightning.is_none());
    }

    #[test]
    fn configured_pack_classification_changes_with_roots_without_reading_content() {
        let (mut db, executions) = database();
        let file = SourceFile::new(&db, "custom/items/sword.json".into(), "{}".into(), false);
        let behavior = PackRoots {
            behavior_pack: Some("custom".into()),
            ..Default::default()
        };
        let resource = PackRoots {
            resource_pack: Some("custom".into()),
            ..Default::default()
        };
        assert_eq!(
            classify_pack_file(&db, file, PackRootsId::new(&db, behavior.clone())).kind(),
            Some("item")
        );
        executions.store(0, Ordering::Relaxed);
        file.set_content(&mut db).to("{\"changed\":true}".into());
        assert_eq!(
            classify_pack_file(&db, file, PackRootsId::new(&db, behavior)).kind(),
            Some("item")
        );
        assert_eq!(executions.load(Ordering::Relaxed), 0);
        assert_eq!(
            classify_pack_file(&db, file, PackRootsId::new(&db, resource)).kind(),
            Some("clientItem")
        );
    }

    #[test]
    fn function_sites_name_only_the_function_they_call() {
        let (db, _) = database();
        let file = |db: &IndexDatabase, path: &str, content: &str| {
            SourceFile::new(db, path.into(), content.into(), false)
        };
        let caller = "function main\nfunction sub/main\n";
        let files = vec![
            file(&db, "BP/functions/caller.mcfunction", caller),
            file(&db, "BP/functions/main.mcfunction", "say main\n"),
            file(&db, "BP/functions/sub/main.mcfunction", "say sub\n"),
        ];
        let workspace = workspace(&db, files);
        let outgoing =
            pack_file_references(&db, workspace, "BP/functions/caller.mcfunction").outgoing;
        let sites = outgoing
            .iter()
            .map(|link| {
                let values = link
                    .sites
                    .iter()
                    .map(|site| &caller[site.range.clone().unwrap()])
                    .collect::<Vec<_>>();
                (link.path.as_str(), values)
            })
            .collect::<Vec<_>>();
        assert_eq!(
            sites,
            [
                ("BP/functions/main.mcfunction", vec!["main"]),
                ("BP/functions/sub/main.mcfunction", vec!["sub/main"]),
            ]
        );
    }

    #[test]
    fn only_behavior_pack_scripts_count_as_project_scripts() {
        let (db, _) = database();
        let file = |path: &str| SourceFile::new(&db, path.into(), "export {}".into(), false);
        let tooling = workspace(
            &db,
            vec![file("eslint.config.cjs"), file("BP/types/env.d.ts")],
        );
        assert!(!*project_has_scripts(&db, tooling));
        let scripted = workspace(
            &db,
            vec![file("eslint.config.cjs"), file("BP/scripts/main.mts")],
        );
        assert!(*project_has_scripts(&db, scripted));
    }

    #[test]
    fn file_references_keep_direct_block_texture_paths() {
        let (db, _) = database();
        let image = "RP/textures/blocks/direct.png";
        let block = SourceFile::new(&db, "BP/blocks/demo.json".into(),
            r#"{"format_version":"1.21.0","minecraft:block":{"description":{"identifier":"demo:block"},"components":{"minecraft:material_instances":{"*":{"texture":"textures/blocks/direct"}}}}}"#.into(), false);
        let texture = SourceFile::new(&db, image.into(), "png".into(), false);
        let workspace = workspace(&db, vec![block, texture]);
        let result = pack_file_references(&db, workspace, image);
        let incoming = &result.incoming;
        assert_eq!(incoming.len(), 1);
        assert_eq!(incoming[0].sites.len(), 1);
        assert_eq!(
            incoming[0].sites[0].pointer,
            "/minecraft:block/components/minecraft:material_instances/*/texture"
        );
    }

    #[test]
    fn file_references_follow_pack_spider_edges_both_ways() {
        let (mut db, _) = database();
        let file = |db: &IndexDatabase, path: &str, content: &str| {
            SourceFile::new(db, path.into(), content.into(), false)
        };
        let main = file(
            &db,
            "BP/functions/main.mcfunction",
            "say hi\nfunction demo/start\n",
        );
        let start = file(&db, "BP/functions/demo/start.mcfunction", "function main\n");
        let tick = file(&db, "BP/functions/tick.json", r#"{"values":["main"]}"#);
        let client = file(
            &db,
            "RP/entity/cow.json",
            r#"{"format_version":"1.10.0","minecraft:client_entity":{"description":{"identifier":"demo:cow","geometry":{"default":"geometry.demo.cow"},"textures":{"default":"textures/entity/cow"},"materials":{"default":"cow"}}}}"#,
        );
        let geometry = file(
            &db,
            "RP/models/entity/cow.geo.json",
            r#"{"format_version":"1.12.0","minecraft:geometry":[{"description":{"identifier":"geometry.demo.cow"}}]}"#,
        );
        let texture = file(&db, "RP/textures/entity/cow.png", "png");
        let unused = file(&db, "RP/textures/entity/unused.png", "png");
        let workspace = workspace(
            &db,
            vec![main, start, tick, client, geometry, texture, unused],
        );
        let references = |db: &IndexDatabase, path: &str| pack_file_references(db, workspace, path);
        let paths = |links: &[crate::ReferenceLink]| {
            links
                .iter()
                .map(|link| link.path.clone())
                .collect::<Vec<_>>()
        };

        let main_refs = references(&db, "BP/functions/main.mcfunction");
        assert_eq!(main_refs.kind, "function");
        assert_eq!(
            paths(&main_refs.incoming),
            [
                "BP/functions/demo/start.mcfunction",
                "BP/functions/tick.json"
            ]
        );
        assert_eq!(
            paths(&main_refs.outgoing),
            ["BP/functions/demo/start.mcfunction"]
        );
        // A command's site is its argument's source range.
        let call = &main_refs.outgoing[0].sites[0];
        assert_eq!(
            &"say hi\nfunction demo/start\n"[call.range.clone().unwrap()],
            "demo/start"
        );
        let caller = &main_refs.incoming[0].sites[0];
        assert_eq!(&"function main\n"[caller.range.clone().unwrap()], "main");
        assert_eq!(main_refs.incoming[1].sites[0].pointer, "/values/0");

        let geometry_refs = references(&db, "RP/models/entity/cow.geo.json");
        assert_eq!(paths(&geometry_refs.incoming), ["RP/entity/cow.json"]);
        assert_eq!(
            geometry_refs.incoming[0].sites[0].pointer,
            "/minecraft:client_entity/description/geometry/default"
        );

        let texture_refs = references(&db, "RP/textures/entity/cow.png");
        assert_eq!(texture_refs.kind, "texture");
        assert_eq!(paths(&texture_refs.incoming), ["RP/entity/cow.json"]);
        assert_eq!(
            texture_refs.incoming[0]
                .sites
                .iter()
                .map(|site| site.pointer.as_str())
                .collect::<Vec<_>>(),
            ["/minecraft:client_entity/description/textures/default"]
        );
        assert!(references(&db, "RP/textures/entity/unused.png")
            .incoming
            .is_empty());

        // An unsaved edit that drops the call drops the edge.
        start.set_content(&mut db).to("say bye\n".into());
        let main_refs = references(&db, "BP/functions/main.mcfunction");
        assert_eq!(paths(&main_refs.incoming), ["BP/functions/tick.json"]);
        // A cycle is two edges, not a walk.
        start.set_content(&mut db).to("function main\n".into());
        let start_refs = references(&db, "BP/functions/demo/start.mcfunction");
        assert_eq!(
            paths(&start_refs.incoming),
            ["BP/functions/main.mcfunction"]
        );
        assert_eq!(
            paths(&start_refs.outgoing),
            ["BP/functions/main.mcfunction"]
        );
    }

    #[test]
    fn loot_tables_named_by_any_loot_table_field_are_used() {
        let (db, _) = database();
        let entity = |component: &str, field: &str| {
            format!(
                r#"{{"format_version":"1.21.0","minecraft:entity":{{"description":{{"identifier":"demo:mob"}},"components":{{"{component}":{{"{field}":"loot_tables/used.json"}}}}}}}}"#
            )
        };
        let entity_path = "BP/entities/mob.json";
        let sources = [
            (entity_path, entity("minecraft:loot", "table")),
            (entity_path, entity("minecraft:equipment", "table")),
            (entity_path, entity("minecraft:barter", "barter_table")),
            (entity_path, entity("minecraft:behavior.sneeze", "loot_table")),
            (entity_path, entity("minecraft:behavior.drop_item_for", "loot_table")),
            (entity_path, entity("minecraft:behavior.eat_mob", "loot_table")),
            (
                entity_path,
                entity("minecraft:behavior.random_search_and_dig", "item_table"),
            ),
            (
                entity_path,
                r#"{"format_version":"1.21.0","minecraft:entity":{"description":{"identifier":"demo:mob"},"component_groups":{"demo:armed":{"minecraft:equipment":{"table":"loot_tables/used.json"}}}}}"#.to_owned(),
            ),
            (
                // Names a vanilla table, so only `used.json` can be reported.
                "BP/loot_tables/chests/simple_dungeon.json",
                r#"{"pools":[{"rolls":1,"entries":[{"type":"item","name":"minecraft:chest","functions":[{"function":"fill_container","loot_table":"loot_tables/used.json"}]}]}]}"#.to_owned(),
            ),
            (
                // Names a vanilla table, so only `used.json` can be reported.
                "BP/trading/butcher_trades.json",
                r#"{"tiers":[{"groups":[{"num_to_select":1,"trades":[{"wants":[{"item":"minecraft:emerald"}],"gives":[{"choice":[{"item":"minecraft:chest","functions":[{"function":"fill_container","loot_table":"loot_tables/used.json"}]}]}]}]}]}]}"#.to_owned(),
            ),
            (
                "BP/loot_tables/chests/simple_dungeon.json",
                r#"{"pools":[{"rolls":1,"entries":[{"type":"loot_table","name":"loot_tables/used.json"}]}]}"#.to_owned(),
            ),
            (
                "BP/worldgen/processors/ruins.json",
                r#"{"format_version":"1.21.20","minecraft:processor_list":{"description":{"identifier":"demo:ruins"},"processors":[{"processor_type":"minecraft:rule","rules":[{"block_entity_modifier":{"type":"minecraft:append_loot","loot_table":"loot_tables/used.json"}}]}]}}"#.to_owned(),
            ),
        ];
        // The schema accepts each path without its extension.
        let bare = sources
            .clone()
            .map(|(path, source)| (path, source.replace("used.json", "used")));
        for (path, source) in sources.into_iter().chain(bare) {
            let files = vec![
                SourceFile::new(&db, path.into(), source.as_str().into(), false),
                SourceFile::new(
                    &db,
                    "BP/loot_tables/used.json".into(),
                    r#"{"pools":[]}"#.into(),
                    false,
                ),
            ];
            let unused = pack_unused_files(&db, workspace(&db, files));
            assert!(unused.files.is_empty(), "{source}: {:?}", unused.files);
        }
    }

    #[test]
    fn texture_set_reference_survives_an_image_with_the_same_stem() {
        let (db, _) = database();
        let owner = "RP/entity/cow.json";
        for suffix in ["json", "jsonc"] {
            let texture = format!("textures/entity/cow.texture_set.{suffix}");
            let sidecar = format!("RP/{texture}");
            let source = serde_json::json!({"minecraft:client_entity":{"description":{
                "identifier":"demo:cow","textures":{"default":texture}
            }}})
            .to_string();
            let files = vec![
                SourceFile::new(&db, owner.into(), source.into(), false),
                SourceFile::new(&db, sidecar.clone(), "{}".into(), false),
                SourceFile::new(&db, format!("{sidecar}.png"), "".into(), false),
            ];
            let workspace = workspace(&db, files);
            assert_eq!(
                cache_data(
                    &db,
                    workspace,
                    "clientEntity".into(),
                    Some(owner.into()),
                    Some("texturePath".into())
                )
                .values["texturePath"],
                [sidecar]
            );
        }
    }

    #[test]
    fn unused_files_follow_jsonc_ui_textures() {
        let (db, _) = database();
        let files = vec![
            SourceFile::new(
                &db,
                "RP/textures/custom_ui/panel.png".into(),
                "png".into(),
                false,
            ),
            SourceFile::new(
                &db,
                "RP/ui/hud_screen.jsonc".into(),
                r#"{/* HUD */"panel":{"type":"image","texture":"textures/custom_ui/panel"}}"#
                    .into(),
                false,
            ),
        ];
        let unused = pack_unused_files(&db, workspace(&db, files));
        assert!(unused.files.is_empty(), "{:?}", unused.files);
    }

    #[test]
    fn unused_files_skip_references_vanilla_replacements_mentions_and_kept_files() {
        let (mut db, _) = database();
        let file = |db: &IndexDatabase, path: &str, content: &str| {
            SourceFile::new(db, path.into(), content.into(), false)
        };
        let geometry = |identifier: &str| {
            format!(
                r#"{{"format_version":"1.12.0","minecraft:geometry":[{{"description":{{"identifier":"{identifier}"}}}}]}}"#
            )
        };
        let files = vec![
            file(
                &db,
                "RP/entity/cow.json",
                r#"{"format_version":"1.10.0","minecraft:client_entity":{"description":{"identifier":"demo:cow","geometry":{"default":"geometry.demo.cow"},"textures":{"default":"textures/entity/cow"}}}}"#,
            ),
            file(
                &db,
                "RP/models/entity/cow.geo.json",
                &geometry("geometry.demo.cow"),
            ),
            file(
                &db,
                "RP/models/entity/orphan.geo.json",
                &geometry("geometry.demo.orphan"),
            ),
            file(
                &db,
                "RP/models/entity/pig.geo.json",
                &geometry("geometry.pig.v1.8"),
            ),
            file(&db, "RP/textures/entity/cow.png", "png"),
            file(&db, "RP/textures/entity/orphan.png", "png"),
            file(&db, "RP/textures/entity/pig/pig.png", "png"),
            file(&db, "RP/textures/entity/scripted.png", "png"),
            file(&db, "RP/textures/custom_ui/panel.png", "png"),
            file(
                &db,
                "RP/ui/hud_screen.json",
                r#"{"panel":{"type":"image","texture":"textures/custom_ui/panel"}}"#,
            ),
            file(&db, "RP/textures/entity/kept.png", "png"),
            file(&db, "RP/textures/ui/button.png", "png"),
            file(&db, "BP/loot_tables/entities/drop.json", r#"{"pools":[]}"#),
            file(
                &db,
                "BP/loot_tables/entities/orphan.json",
                r#"{"pools":[]}"#,
            ),
            file(
                &db,
                "BP/functions/drop.mcfunction",
                "loot spawn ~ ~ ~ loot \"entities/drop\"\n",
            ),
            file(
                &db,
                "BP/scripts/main.js",
                "form.button('Go', 'textures/entity/scripted');\n",
            ),
        ];
        let workspace = workspace(&db, files);
        workspace
            .set_keep(&mut db)
            .to(vec!["RP/textures/entity/kept.png".into()]);
        let unused = |db: &IndexDatabase| {
            pack_unused_files(db, workspace)
                .files
                .iter()
                .map(|file| (file.path.clone(), file.kind.clone()))
                .collect::<Vec<_>>()
        };
        assert_eq!(
            unused(&db),
            [
                (
                    "BP/loot_tables/entities/orphan.json".to_owned(),
                    "lootTable".to_owned()
                ),
                (
                    "RP/models/entity/orphan.geo.json".to_owned(),
                    "geometry".to_owned()
                ),
                (
                    "RP/textures/entity/orphan.png".to_owned(),
                    "texture".to_owned()
                ),
            ]
        );
        // Editing the keep list updates the answer.
        workspace.set_keep(&mut db).to(Vec::new());
        assert!(unused(&db)
            .iter()
            .any(|(path, _)| path == "RP/textures/entity/kept.png"));
    }

    #[test]
    fn pack_spider_uses_workspace_classification_for_unindexed_members() {
        let (db, _) = database();
        let path = "custom/items/tool.json";
        let file = SourceFile::new(&db, path.into(), "".into(), false);
        let workspace = IndexWorkspace::new(
            &db,
            "file:///workspace".into(),
            None,
            None,
            Vec::new(),
            None,
            BTreeMap::new(),
            None,
            Some("custom".into()),
            None,
            None,
            vec![file],
        );
        let groups = &pack_feature_group(&db, workspace, path.into()).groups;
        let member = groups[0]
            .members
            .iter()
            .find(|member| member.path == path)
            .unwrap();
        assert_eq!(member.kind, "clientItem");
    }

    #[test]
    fn shared_definition_agrees_with_catalog_path_and_content_routing() {
        let (mut db, executions) = database();
        let roots = PackRoots {
            behavior_pack: Some("custom/gameplay".into()),
            resource_pack: Some("custom/art".into()),
            ..Default::default()
        };
        let catalog = indexing_catalog().unwrap();
        let scoped = catalog.with_pack_roots("/project".into(), roots.clone());
        let entity = r#"{"minecraft:entity":{"description":{"identifier":"demo:test"}}}"#;
        let cases = [
            ("custom/gameplay/items/tool.json", entity, Some("item")),
            ("custom/art/items/tool.jsonc", entity, Some("clientItem")),
            (
                "custom/art/subpacks/blue/models/entity/test.geo.json",
                "{}",
                Some("geometry"),
            ),
            ("custom/art/unmatched.json", entity, None),
            ("other/mislabeled.json", entity, Some("entity")),
            ("other/broken.json", r#"{"minecraft:entity":{},}"#, None),
            ("other/readme.txt", entity, None),
        ];
        for (path, source, expected) in cases {
            let file = SourceFile::new(&db, path.into(), source.into(), false);
            let id = PackRootsId::new(&db, &roots);
            let definition = file_definition(&db, file, id);
            assert_eq!(definition, expected, "{path}");
            assert_eq!(
                definition,
                catalog.classify_with_pack_roots(path, source, &roots),
                "{path}"
            );
            assert_eq!(
                definition,
                scoped.classify(&format!("/project/{path}"), source),
                "{path}"
            );
            if path == "other/mislabeled.json" {
                executions.store(0, Ordering::Relaxed);
                assert_eq!(file_definition(&db, file, id), Some("entity"));
                assert_eq!(executions.load(Ordering::Relaxed), 0);
                file.set_content(&mut db).to("{}".into());
                assert_eq!(
                    file_definition(&db, file, PackRootsId::new(&db, &roots)),
                    None
                );
            }
        }
    }

    #[test]
    fn classification_depends_only_on_the_file_path() {
        let (mut db, executions) = database();
        let file = SourceFile::new(&db, "BP/animations/walk.json".into(), "{}".into(), false);
        assert_eq!(classify_file(&db, file).kind(), Some("animation"));
        executions.store(0, Ordering::Relaxed);

        file.set_content(&mut db).to("{\"animations\":{}}".into());
        file.set_overlay(&mut db).to(true);
        assert_eq!(classify_file(&db, file).kind(), Some("animation"));
        assert_eq!(
            executions.load(Ordering::Relaxed),
            0,
            "content and overlay edits must retain the path-only classification"
        );

        file.set_path(&mut db).to("RP/animations/walk.json".into());
        assert_eq!(classify_file(&db, file).kind(), Some("clientAnimation"));
        assert_eq!(executions.load(Ordering::Relaxed), 1);
        executions.store(0, Ordering::Relaxed);

        file.set_path(&mut db).to("notes.txt".into());
        assert_eq!(classify_file(&db, file).kind(), None);
        assert_eq!(executions.load(Ordering::Relaxed), 1);
    }

    #[test]
    fn editing_one_file_does_not_reexecute_another_files_facts() {
        let (mut db, executions) = database();
        let first = SourceFile::new(
            &db,
            "BP/entities/one.json".into(),
            entity("demo:one").into(),
            false,
        );
        let second = SourceFile::new(
            &db,
            "BP/entities/two.json".into(),
            entity("demo:two").into(),
            false,
        );
        let workspace = workspace(&db, vec![first, second]);
        let before = file_facts(
            &db,
            second,
            *pack_roots_id(&db, workspace),
            *file_inventory(&db, workspace),
        )
        .parsed
        .clone()
        .unwrap();
        let snapshot = Arc::clone(&index_snapshot(&db, workspace).index);
        executions.store(0, Ordering::Relaxed);
        first.set_content(&mut db).to(entity("demo:changed").into());
        let after = file_facts(
            &db,
            second,
            *pack_roots_id(&db, workspace),
            *file_inventory(&db, workspace),
        )
        .parsed
        .clone()
        .unwrap();
        assert_eq!(
            executions.load(Ordering::Relaxed),
            0,
            "an unrelated edit must not execute these queries"
        );
        assert!(Arc::ptr_eq(&before, &after));
        index_snapshot(&db, workspace);
        assert!(
            executions.load(Ordering::Relaxed) < 12,
            "an edit should execute a bounded number of queries: {}",
            executions.load(Ordering::Relaxed)
        );
        let updated = &index_snapshot(&db, workspace).index;
        assert!(
            updated.lightning_cache_data_for("entity", None, Some("identifier"))["identifier"]
                .contains(&"demo:changed".into())
        );
        assert!(
            snapshot.lightning_cache_data_for("entity", None, Some("identifier"))["identifier"]
                .contains(&"demo:one".into())
        );
        let previous_context = schema_context(&db, workspace).clone();
        let context = Arc::clone(&previous_context.context);
        first.set_content(&mut db).to(r#"{"minecraft:entity":{"description":{"identifier":"demo:changed"},"components":{"minecraft:health":{"value":10}}}}"#.into());
        let next = schema_context(&db, workspace);
        assert!(
            Arc::ptr_eq(&context, &next.context),
            "unrelated body changes retain the semantic schema context"
        );
    }

    #[test]
    fn swapping_transformation_groups_changes_the_declarations() {
        let (mut db, _) = database();
        let body = |cow: &str, pig: &str| {
            format!(
                r#"{{"format_version":"1.21.0","minecraft:entity":{{"description":{{"identifier":"demo:zombie"}},"component_groups":{{
                    "a":{{"minecraft:transformation":{{"into":"demo:cow","add":{{"component_groups":["{cow}"]}}}}}},
                    "b":{{"minecraft:transformation":{{"into":"demo:pig","add":{{"component_groups":["{pig}"]}}}}}}
                }}}}}}"#
            )
        };
        let zombie = SourceFile::new(
            &db,
            "BP/entities/zombie.json".into(),
            body("g1", "g2").into(),
            false,
        );
        let workspace = workspace(&db, vec![zombie]);
        let before = project_declarations(&db, workspace).clone();
        let index = Arc::clone(&index_snapshot(&db, workspace).index);
        assert_eq!(
            index.transformation_adds_group("demo:cow", "g1"),
            crate::Lookup::Found
        );
        assert!(index
            .transformation_adds_group("demo:cow", "g2")
            .is_missing());

        // The same values, paired the other way round.
        zombie.set_content(&mut db).to(body("g2", "g1").into());
        assert_ne!(&before, project_declarations(&db, workspace));
        let index = Arc::clone(&index_snapshot(&db, workspace).index);
        assert_eq!(
            index.transformation_adds_group("demo:cow", "g2"),
            crate::Lookup::Found
        );
        assert!(index
            .transformation_adds_group("demo:cow", "g1")
            .is_missing());
    }

    #[test]
    fn value_only_edits_keep_the_index_allocation_and_identifier_edits_replace_it() {
        let (mut db, executions) = database();
        let body = |identifier: &str, health: u32| {
            format!(
                r#"{{"minecraft:entity":{{"description":{{"identifier":"{identifier}"}},"components":{{"minecraft:health":{{"value":{health}}}}}}}}}"#
            )
        };
        let edited = SourceFile::new(
            &db,
            "BP/entities/one.json".into(),
            body("demo:one", 10).into(),
            false,
        );
        let language = SourceFile::new(
            &db,
            "RP/texts/en_US.lang".into(),
            "entity.demo:one.name=One\n".into(),
            false,
        );
        let script = SourceFile::new(
            &db,
            "BP/scripts/main.js".into(),
            "blockComponentRegistry.registerCustomComponent('demo:a', {});\n".into(),
            false,
        );
        let workspace = workspace(&db, vec![edited, language, script]);
        let index = Arc::clone(&index_snapshot(&db, workspace).index);
        let context = Arc::clone(&schema_context(&db, workspace).context);
        let signature = project_declarations(&db, workspace).clone();

        // A body edit re-parses one file, and every cross-file query backdates.
        edited.set_content(&mut db).to(body("demo:one", 20).into());
        executions.store(0, Ordering::Relaxed);
        assert!(Arc::ptr_eq(&index, &index_snapshot(&db, workspace).index));
        assert!(Arc::ptr_eq(
            &context,
            &schema_context(&db, workspace).context
        ));
        assert_eq!(&signature, project_declarations(&db, workspace));
        assert!(
            executions.load(Ordering::Relaxed) <= 5,
            "only the edited file's parse, facts, lightning and contribution may execute; got {}",
            executions.load(Ordering::Relaxed)
        );
        assert_eq!(
            &*source_view(&db, edited).file.source,
            body("demo:one", 20),
            "file bodies are read from per-file queries, not the index"
        );

        // A whitespace-only script edit keeps registration names. Provenance
        // ranges may move, so component Arc identity need not be reused.
        script
            .set_content(&mut db)
            .to("\nblockComponentRegistry.registerCustomComponent('demo:a', {});\n".into());
        let after_whitespace = Arc::clone(&index_snapshot(&db, workspace).index);
        assert_eq!(
            after_whitespace.custom_component_names("block"),
            vec!["demo:a"]
        );
        assert_eq!(
            *index.custom_components,
            *after_whitespace.custom_components
        );

        edited
            .set_content(&mut db)
            .to(body("demo:renamed", 20).into());
        let renamed = Arc::clone(&index_snapshot(&db, workspace).index);
        assert!(!Arc::ptr_eq(&after_whitespace, &renamed));
        assert_eq!(
            renamed.lightning_cache_data_for("entity", None, Some("identifier"))["identifier"],
            vec!["demo:renamed".to_owned()]
        );
        assert!(Arc::ptr_eq(
            &after_whitespace.translations,
            &renamed.translations
        ));
        assert!(Arc::ptr_eq(
            &after_whitespace.custom_components,
            &renamed.custom_components
        ));
        assert_ne!(&signature, project_declarations(&db, workspace));

        language
            .set_content(&mut db)
            .to("entity.demo:one.name=Renamed\n".into());
        let translated = Arc::clone(&index_snapshot(&db, workspace).index);
        assert_eq!(
            translated.translation_matches("entity.demo:one.name")[0].value,
            "Renamed"
        );
        assert_eq!(
            translated
                .language_document("RP/texts/en_US.lang")
                .unwrap()
                .entry(0)
                .value(),
            "Renamed"
        );
        assert!(Arc::ptr_eq(&renamed.lightning, &translated.lightning));

        script
            .set_content(&mut db)
            .to("itemComponentRegistry.registerCustomComponent('demo:b', {});\n".into());
        let registered = Arc::clone(&index_snapshot(&db, workspace).index);
        assert!(registered.custom_component_names("block").is_empty());
        assert_eq!(registered.custom_component_names("item"), vec!["demo:b"]);
        assert!(Arc::ptr_eq(
            &translated.translations,
            &registered.translations
        ));
    }

    #[test]
    fn file_membership_and_roots_update_resolved_asset_relationships() {
        let mut db = IndexDatabase::default();
        let item=SourceFile::new(&db,"RP/entity/demo.json".into(),r#"{"minecraft:client_entity":{"description":{"identifier":"demo:item","textures":{"default":"textures/demo"}}}}"#.into(),false);
        let png = SourceFile::new(
            &db,
            "RP/textures/demo.png".into(),
            String::new().into(),
            false,
        );
        let workspace = workspace(&db, vec![item, png]);
        let before = Arc::clone(&index_snapshot(&db, workspace).index);
        assert!(
            before
                .lightning_find(
                    "clientEntity",
                    "texturePath",
                    &["RP/textures/demo.png".into()],
                    true
                )
                .len()
                == 1
        );
        workspace.set_files(&mut db).to(vec![item]);
        assert!(!index_snapshot(&db, workspace)
            .index
            .contains_file("RP/textures/demo.png"));
        assert!(
            before.contains_file("RP/textures/demo.png"),
            "retained snapshots keep their original inventory"
        );
        let tga = SourceFile::new(
            &db,
            "custom/resources/textures/demo.tga".into(),
            String::new().into(),
            false,
        );
        workspace
            .set_resource_pack(&mut db)
            .to(Some("custom/resources".into()));
        workspace.set_files(&mut db).to(vec![item, tga]);
        assert_eq!(
            index_snapshot(&db, workspace).index.lightning_find(
                "clientEntity",
                "texturePath",
                &["custom/resources/textures/demo.tga".into()],
                true
            ),
            vec!["RP/entity/demo.json"]
        );
        assert_eq!(before.pack_roots().resource_pack.as_deref(), Some("RP"));
    }

    #[test]
    fn strict_diagnostics_and_tolerant_facts_share_one_parse_query() {
        let (mut db, executions) = database();
        let file = SourceFile::new(
            &db,
            "BP/entities/one.json".into(),
            entity("demo:one").into(),
            false,
        );
        let workspace = workspace(&db, vec![file]);
        let parsed = Arc::clone(parsed_document(&db, file).strict().unwrap());
        file_definition(&db, file, *pack_roots_id(&db, workspace));
        executions.store(0, Ordering::Relaxed);
        let facts = file_facts(
            &db,
            file,
            *pack_roots_id(&db, workspace),
            *file_inventory(&db, workspace),
        );
        assert!(Arc::ptr_eq(&parsed, facts.parsed.as_ref().unwrap()));
        // The inventory and extraction execute; the warmed parser does not.
        assert_eq!(executions.load(Ordering::Relaxed), 2);
        file.set_content(&mut db)
            .to(r#"{"minecraft:entity":{"description":{"identifier":"demo:edited",}}}"#.into());
        let parsed = parsed_document(&db, file);
        assert!(parsed.strict().is_none());
        assert!(!parsed.diagnostics.is_empty());
        assert!(
            parsed.tolerant().is_some(),
            "trailing-comma documents retain tolerant indexing facts"
        );
    }
    #[test]
    fn text_analysis_is_shared_by_declarative_facts_and_updates_without_stale_values() {
        let (mut db, executions) = database();
        let command_source = "execute as @s run function demo:next\r\ntag @s add visible\nscoreboard objectives add count dummy\n";
        let function = SourceFile::new(
            &db,
            "BP/functions/main.mcfunction".into(),
            command_source.into(),
            false,
        );
        let language = SourceFile::new(
            &db,
            "RP/texts/en_US.lang".into(),
            "# action.fake=x\r\naction.real=Use=now\r\nother=ignored\n".into(),
            false,
        );
        let workspace = workspace(&db, vec![function, language]);
        let commands = Arc::clone(&mcfunction_analysis(&db, function).document);
        let translations = Arc::clone(&lang_analysis(&db, language).document);
        let before = executions.load(Ordering::Relaxed);
        let command_again = mcfunction_analysis(&db, function);
        assert!(Arc::ptr_eq(&commands, &command_again.document));
        assert_eq!(before, executions.load(Ordering::Relaxed));
        let index = index_snapshot(&db, workspace).index.clone();
        assert_eq!(
            index
                .lightning_cache_data_for("function", None, Some("functionPath"))
                .get("functionPath")
                .cloned()
                .unwrap_or_default(),
            vec!["BP/functions/demo/next.mcfunction".to_owned()]
        );
        assert_eq!(
            index
                .lightning_cache_data_for("function", None, Some("entityTag"))
                .get("entityTag")
                .cloned()
                .unwrap_or_default(),
            vec!["visible".to_owned()]
        );
        assert_eq!(
            index
                .lightning_cache_data_for("function", None, Some("scoreboardObjective"))
                .get("scoreboardObjective")
                .cloned()
                .unwrap_or_default(),
            vec!["count".to_owned()]
        );
        assert_eq!(
            index
                .lightning_cache_data_for("lang", None, Some("key"))
                .get("key")
                .cloned()
                .unwrap_or_default(),
            vec!["action.real".to_owned(), "other".to_owned()]
        );
        assert!(Arc::ptr_eq(
            &translations,
            &lang_analysis(&db, language).document
        ));
        assert!(Arc::ptr_eq(
            &commands,
            &mcfunction_analysis(&db, function).document
        ));
        let inventory = *file_inventory(&db, workspace);
        let facts = file_facts(&db, function, *pack_roots_id(&db, workspace), inventory);
        for value in facts.lightning.as_ref().unwrap().rows() {
            assert_eq!(
                &command_source[value.range.clone().unwrap()],
                match value.cache_key {
                    "functionPath" => "demo:next",
                    "entityTag" => "visible",
                    _ => "count",
                }
            );
        }
        function
            .set_content(&mut db)
            .to("tag @s remove changed".into());
        let updated = index_snapshot(&db, workspace).index.clone();
        assert!(updated
            .lightning_cache_data_for("function", None, Some("functionPath"))
            .get("functionPath")
            .cloned()
            .unwrap_or_default()
            .is_empty());
        assert!(
            updated
                .lightning_cache_data_for("function", None, Some("entityTag"))
                .get("entityTag")
                .cloned()
                .unwrap_or_default()
                .is_empty(),
            "removing a tag must not define it"
        );
        assert_eq!(
            index
                .lightning_cache_data_for("function", None, Some("entityTag"))
                .get("entityTag")
                .cloned()
                .unwrap_or_default(),
            vec!["visible".to_owned()]
        );
        assert!(Arc::ptr_eq(
            &translations,
            &lang_analysis(&db, language).document
        ));
    }
    #[test]
    fn embedded_command_analysis_survives_unrelated_host_edits() {
        let (mut db, _) = database();
        let host = |health| {
            format!(
                r#"{{"minecraft:entity":{{"components":{{"minecraft:health":{{"value":{health}}}}},"events":{{"go":{{"queue_command":{{"command":"/execute as @s run function demo:start"}}}}}}}}}}"#
            )
        };
        let file = SourceFile::new(&db, "BP/entities/demo.json".into(), host(10).into(), false);
        let workspace = workspace(&db, vec![file]);
        let command = |db: &IndexDatabase| {
            let document = json_parse(db, file).document();
            let node = document
                .root()
                .and_then(|root| root.get("minecraft:entity"))
                .and_then(|entity| entity.get("events"))
                .and_then(|events| events.get("go"))
                .and_then(|go| go.get("queue_command"))
                .and_then(|queue| queue.get("command"))
                .expect("the command string")
                .id();
            Arc::clone(
                embedded_commands(db, file, "entity".into())
                    .at_node(node)
                    .expect("an embedded command"),
            )
        };
        let before = command(&db);
        assert_eq!(
            index_snapshot(&db, workspace)
                .index
                .lightning_cache_data_for("entity", None, Some("functionPath"))["functionPath"],
            vec!["BP/functions/demo/start.mcfunction".to_owned()]
        );
        file.set_content(&mut db).to(host(20).into());
        assert!(Arc::ptr_eq(&before, &command(&db)));
        let inventory = *file_inventory(&db, workspace);
        let facts = file_facts(&db, file, *pack_roots_id(&db, workspace), inventory);
        let provenance = facts
            .lightning
            .as_ref()
            .unwrap()
            .rows()
            .find(|value| value.cache_key == "functionPath")
            .unwrap();
        assert_eq!(
            provenance.path,
            "/minecraft:entity/events/go/queue_command/command"
        );
        assert!(provenance.range.is_none());
        file.set_content(&mut db)
            .to(host(20).replace("demo:start", "demo:changed").into());
        assert!(!Arc::ptr_eq(&before, &command(&db)));
        assert_eq!(
            index_snapshot(&db, workspace)
                .index
                .lightning_cache_data_for("entity", None, Some("functionPath"))["functionPath"],
            vec!["BP/functions/demo/changed.mcfunction".to_owned()]
        );
    }
    #[test]
    fn normalized_function_cache_paths_match_navigation_and_keep_nested_functions_folders() {
        let (db, _) = database();
        let source = "function functions/foo.mcfunction\nfunction demo:next\n";
        let main = SourceFile::new(
            &db,
            "BP/functions/main.mcfunction".into(),
            source.into(),
            false,
        );
        let nested = SourceFile::new(
            &db,
            "BP/functions/functions/foo.mcfunction".into(),
            "".into(),
            false,
        );
        let next = SourceFile::new(
            &db,
            "BP/functions/demo/next.mcfunction".into(),
            "".into(),
            false,
        );
        let workspace = workspace(&db, vec![main, nested, next]);
        let index = index_snapshot(&db, workspace).index.clone();
        let mut targets = mcfunction_analysis(&db, main)
            .document
            .function_references()
            .iter()
            .map(|reference| {
                [nested, next]
                    .into_iter()
                    .find(|file| {
                        salp_language_analysis::function_name_from_path(file.path(&db)).as_deref()
                            == Some(reference.name.as_ref())
                    })
                    .unwrap()
                    .path(&db)
                    .clone()
            })
            .collect::<Vec<_>>();
        targets.sort();
        assert_eq!(
            targets,
            vec![
                "BP/functions/demo/next.mcfunction",
                "BP/functions/functions/foo.mcfunction"
            ]
        );
        assert_eq!(
            index.lightning_cache_data_for("function", None, Some("functionPath"))["functionPath"],
            targets
        );
    }
    #[test]
    fn inventory_changes_only_reextract_path_aware_files() {
        let (mut db, executions) = database();
        let entity_file = SourceFile::new(
            &db,
            "BP/entities/demo.json".into(),
            entity("demo:test").into(),
            false,
        );
        let client = SourceFile::new(&db, "RP/entity/demo.json".into(), r#"{"minecraft:client_entity":{"description":{"identifier":"demo:test","textures":{"default":"textures/entity/demo"}}}}"#.into(), false);
        let workspace = workspace(&db, vec![entity_file, client]);
        let before = file_facts(
            &db,
            entity_file,
            *pack_roots_id(&db, workspace),
            *file_inventory(&db, workspace),
        )
        .clone();
        let client_before = file_facts(
            &db,
            client,
            *pack_roots_id(&db, workspace),
            *file_inventory(&db, workspace),
        )
        .clone();
        assert_eq!(
            client_before
                .lightning
                .as_ref()
                .unwrap()
                .data("texturePath")
                .unwrap()
                .to_vec(),
            vec!["RP/textures/entity/demo.png"]
        );
        let texture = SourceFile::new(&db, "RP/textures/entity/demo.tga".into(), "".into(), false);
        workspace
            .set_files(&mut db)
            .to(vec![entity_file, client, texture]);
        executions.store(0, Ordering::Relaxed);
        let after = file_facts(
            &db,
            entity_file,
            *pack_roots_id(&db, workspace),
            *file_inventory(&db, workspace),
        );
        assert_eq!(
            executions.load(Ordering::Relaxed),
            1,
            "only inventory should execute"
        );
        assert!(std::ptr::eq(
            before.lightning.as_ref().unwrap().value(),
            after.lightning.as_ref().unwrap().value()
        ));
        let after = file_facts(
            &db,
            client,
            *pack_roots_id(&db, workspace),
            *file_inventory(&db, workspace),
        );
        assert_eq!(
            after
                .lightning
                .as_ref()
                .unwrap()
                .data("texturePath")
                .unwrap()
                .to_vec(),
            vec!["RP/textures/entity/demo.tga"]
        );
    }

    #[test]
    fn thin_lookups_ignore_body_edits_and_offline_contexts_share_command_semantics() {
        let (mut db, executions) = database();
        let source = r#"{"minecraft:entity":{"description":{"identifier":"demo:test"},"events":{"go":{"queue_command":{"command":" /function functions/foo.mcfunction"}}}}}"#;
        let file = SourceFile::new(&db, "BP/entities/demo.json".into(), source.into(), false);
        let spawn = SourceFile::new(
            &db,
            "BP/spawn_rules/demo.json".into(),
            r#"{"minecraft:spawn_rules":{"description":{"identifier":"demo:test"}}}"#.into(),
            false,
        );
        let workspace = workspace(&db, vec![file, spawn]);
        let index = index_snapshot(&db, workspace).index.clone();
        let active = source_view(&db, file).file.clone();
        let offline = index.schema_context_for_active(Some(&active), None);
        let live = active_schema_context(&db, workspace, file);
        for key in [
            "identifier",
            "event",
            "function",
            "entityTag",
            "scoreboardObjective",
        ] {
            let query = salp_bedrock_catalog::IndexQuery {
                kind: "entity".into(),
                key: key.into(),
                scope: salp_bedrock_catalog::QueryScope::Document,
                ..Default::default()
            };
            assert_eq!(
                offline.reference_values(&query),
                live.context.reference_values(&query),
                "{key}"
            );
        }
        let original = cache_data(
            &db,
            workspace,
            "entity".into(),
            None,
            Some("identifier".into()),
        )
        .clone();
        let targets = definition_targets(
            &db,
            workspace,
            spawn.path(&db).clone(),
            "/minecraft:spawn_rules/description/identifier".into(),
        )
        .clone();
        assert!(targets
            .targets
            .iter()
            .any(|target| target.path == "BP/entities/demo.json"));
        let mut edited: serde_json::Value = serde_json::from_str(source).unwrap();
        edited["minecraft:entity"]["components"] =
            serde_json::json!({"minecraft:health":{"value":20}});
        file.set_content(&mut db).to(edited.to_string().into());
        executions.store(0, Ordering::Relaxed);
        assert_eq!(
            &original,
            cache_data(
                &db,
                workspace,
                "entity".into(),
                None,
                Some("identifier".into())
            )
        );
        assert_eq!(
            &targets,
            definition_targets(
                &db,
                workspace,
                spawn.path(&db).clone(),
                "/minecraft:spawn_rules/description/identifier".into()
            )
        );
        assert!(
            executions.load(Ordering::Relaxed) <= 5,
            "only classification, parsing, facts, decoded command source, and its lightning projection should execute; got {}", executions.load(Ordering::Relaxed)
        );
    }
    #[test]
    fn active_schema_context_survives_edits_that_change_none_of_its_inputs() {
        let mut db = IndexDatabase::default();
        let body = |health: u32| {
            format!(
                r#"{{"minecraft:entity":{{"description":{{"identifier":"demo:a","properties":{{"demo:size":{{"type":"int","range":[0,3]}}}}}},"components":{{"minecraft:health":{{"value":{health}}}}}}}}}"#
            )
        };
        let file = SourceFile::new(&db, "BP/entities/a.json".into(), body(10).into(), false);
        let workspace = workspace(&db, vec![file]);
        let first = Arc::clone(&active_schema_context(&db, workspace, file).context);

        // A component value is neither a reference nor a provider input.
        file.set_content(&mut db).to(body(20).into());
        let same = Arc::clone(&active_schema_context(&db, workspace, file).context);
        assert!(Arc::ptr_eq(&first, &same));

        // Renaming the entity changes its document references.
        file.set_content(&mut db)
            .to(body(20).replace("demo:a", "demo:b").into());
        let renamed = active_schema_context(&db, workspace, file);
        assert!(!Arc::ptr_eq(&first, &renamed.context));
        let fact = active_context_facts(
            &db,
            file,
            *pack_roots_id(&db, workspace),
            *file_inventory(&db, workspace),
        );
        let entry = fact.lightning.as_ref().unwrap().value();
        assert!(entry
            .data("property")
            .is_some_and(|names| names.iter().any(|name| name == "demo:size")));
        let schema = entry
            .schemas
            .get("property")
            .and_then(|schemas| schemas.get("demo:size"));
        assert_eq!(
            schema,
            Some(&serde_json::json!({"maximum":3,"minimum":0,"type":"number"}))
        );
    }
    #[test]
    fn active_schema_contexts_are_per_document_and_memoized() {
        let db = IndexDatabase::default();
        let first = SourceFile::new(
            &db,
            "BP/entities/a.json".into(),
            entity("demo:a").into(),
            false,
        );
        let second = SourceFile::new(
            &db,
            "BP/entities/b.json".into(),
            entity("demo:b").into(),
            false,
        );
        let workspace = workspace(&db, vec![first, second]);
        let first_file = first;
        let first = active_schema_context(&db, workspace, first);
        let second = active_schema_context(&db, workspace, second);
        // Sharing the project base must not merge document-local state.
        // Active contexts extend the base by cloning its shared parts, so
        // none copies the project's file list.
        assert!(!Arc::ptr_eq(&first.context, &second.context));
        assert_eq!(first, active_schema_context(&db, workspace, first_file));
    }
    #[test]
    fn resolved_texture_and_pack_queries_survive_body_edits_and_track_catalogs() {
        let (mut db, executions) = database();
        let source = r#"{"minecraft:block":{"description":{"identifier":"demo:block"},"components":{"minecraft:material_instances":{"*":{"texture":"demo"}},"minecraft:destroy_time":1}}}"#;
        let block = SourceFile::new(&db, "BP/blocks/demo.json".into(), source.into(), false);
        let catalog = SourceFile::new(
            &db,
            "RP/textures/terrain_texture.json".into(),
            r#"{"texture_data":{"demo":{"textures":["textures/z","textures/a"]}}}"#.into(),
            false,
        );
        let z = SourceFile::new(&db, "RP/textures/z.png".into(), String::new().into(), false);
        let a = SourceFile::new(&db, "RP/textures/a.png".into(), String::new().into(), false);
        let workspace = workspace(&db, vec![block, catalog, z, a]);
        let store = Arc::clone(&resolved_lightning(&db, workspace).store);
        let cache = cache_data(&db, workspace, "block".into(), None, None).clone();
        assert_eq!(
            cache.values["texturePath"],
            ["RP/textures/z.png", "RP/textures/a.png"]
        );
        let group = pack_feature_group(&db, workspace, block.path(&db).clone()).clone();
        let groups = pack_feature_groups(&db, workspace).clone();
        let snapshot = index_snapshot(&db, workspace).index.clone();
        assert_eq!(
            cache.values,
            snapshot.lightning_cache_data_for("block", None, None)
        );
        assert_eq!(groups.groups.len(), 1);
        // Only single-group queries carry connections, shared records and references.
        let mut single = group.groups.clone();
        let connections: BTreeSet<_> = single[0]
            .connections
            .take()
            .expect("single-group connections")
            .into_iter()
            .map(|edge| (edge.from, edge.to))
            .collect();
        assert_eq!(
            connections,
            BTreeSet::from(
                [
                    "RP/textures/a.png",
                    "RP/textures/terrain_texture.json",
                    "RP/textures/z.png",
                ]
                .map(|to| ("BP/blocks/demo.json".to_owned(), to.to_owned()))
            )
        );
        for member in single.iter_mut().flat_map(|group| group.members.iter_mut()) {
            member.records = None;
            member.references = None;
            member.owned = None;
        }
        assert_eq!(single, groups.groups);
        block.set_content(&mut db).to(source
            .replace("destroy_time\":1", "destroy_time\":2")
            .into());
        executions.store(0, Ordering::Relaxed);
        assert_eq!(
            &cache,
            cache_data(&db, workspace, "block".into(), None, None)
        );
        assert!(Arc::ptr_eq(
            &store,
            &resolved_lightning(&db, workspace).store
        ));
        assert_eq!(
            &group,
            pack_feature_group(&db, workspace, block.path(&db).clone())
        );
        assert_eq!(&groups, pack_feature_groups(&db, workspace));
        assert!(
            executions.load(Ordering::Relaxed) <= 4,
            "only changed-file classification, parsing, facts and lightning should execute; got {}",
            executions.load(Ordering::Relaxed)
        );
        catalog
            .set_content(&mut db)
            .to(r#"{"texture_data":{"demo":{"textures":"textures/a"}}}"#.into());
        assert_eq!(
            cache_data(&db, workspace, "block".into(), None, None).values["texturePath"],
            ["RP/textures/a.png"]
        );
        assert_ne!(
            pack_feature_group(&db, workspace, block.path(&db).clone()),
            &group,
            "catalog edits change the block's texture members"
        );
        // Extension probing and root changes also invalidate derived textures.
        let tga = SourceFile::new(&db, "RP/textures/a.tga".into(), String::new().into(), false);
        workspace
            .set_files(&mut db)
            .to(vec![block, catalog, z, tga]);
        assert_eq!(
            cache_data(&db, workspace, "block".into(), None, None).values["texturePath"],
            ["RP/textures/a.tga"]
        );
        workspace
            .set_resource_pack(&mut db)
            .to(Some("AlternateRP".into()));
        assert_eq!(
            cache_data(&db, workspace, "block".into(), None, None).values["texturePath"],
            ["AlternateRP/textures/a.png"]
        );
    }

    fn block(identifier: &str, texture: &str) -> String {
        format!(
            r#"{{"minecraft:block":{{"description":{{"identifier":"{identifier}"}},"components":{{"minecraft:material_instances":{{"*":{{"texture":"{texture}"}}}}}}}}}}"#
        )
    }
    /// Raw and resolved stores of a database built from scratch with the
    /// workspace's current files and roots.
    fn fresh_lightning(
        db: &IndexDatabase,
        source: IndexWorkspace,
    ) -> (
        crate::pack_spider::LightningStore,
        crate::pack_spider::LightningStore,
    ) {
        let mut fresh = IndexDatabase::default();
        let files = source
            .files(db)
            .iter()
            .map(|file| {
                SourceFile::new(
                    &fresh,
                    file.path(db).clone(),
                    Arc::clone(file.content(db)),
                    false,
                )
            })
            .collect();
        let copy = workspace(&fresh, files);
        copy.set_resource_pack(&mut fresh)
            .to(source.resource_pack(db).clone());
        (
            (*raw_lightning(&fresh, copy).store).clone(),
            (*resolved_lightning(&fresh, copy).store).clone(),
        )
    }
    fn assert_matches_fresh(db: &IndexDatabase, workspace: IndexWorkspace) {
        let (raw, resolved) = fresh_lightning(db, workspace);
        assert_eq!(*raw_lightning(db, workspace).store, raw);
        assert_eq!(*resolved_lightning(db, workspace).store, resolved);
    }
    fn executed(db: &mut IndexDatabase) -> Arc<std::sync::Mutex<Vec<String>>> {
        let log = Arc::new(std::sync::Mutex::new(Vec::new()));
        let observed = Arc::clone(&log);
        *db = IndexDatabase::with_events(Box::new(move |event| {
            if let salsa::EventKind::WillExecute { database_key } = event.kind {
                observed.lock().unwrap().push(format!("{database_key:?}"));
            }
        }));
        log
    }

    #[test]
    fn empty_slots_do_not_shift_paths_or_trigger_unrelated_warmup() {
        let mut db = IndexDatabase::default();
        let log = executed(&mut db);
        let files: Vec<_> = (0..100)
            .rev()
            .map(|i| {
                let source = if i % 3 == 0 {
                    String::new()
                } else {
                    entity(&format!("demo:e{i}"))
                };
                SourceFile::new(
                    &db,
                    format!("BP/entities/e{i:03}.json"),
                    source.into(),
                    false,
                )
            })
            .collect();
        let ws = workspace(&db, files.clone());
        for &file in &files {
            warm_file(&db, ws, file);
        }
        pack_file_references(&db, ws, "BP/entities/e001.json");
        for name in [
            "file_contribution_query",
            "pack_spider_graph",
            "pack_reference_graph",
        ] {
            assert!(
                !log.lock().unwrap().iter().any(|key| key.starts_with(name)),
                "{name}"
            );
        }
        assert_matches_fresh(&db, ws);
        files[0]
            .set_content(&mut db)
            .to(entity("demo:added").into());
        files[1].set_content(&mut db).to("".into());
        assert_matches_fresh(&db, ws);
    }

    #[test]
    fn bucket_transitions_preserve_path_order_and_lookup_results() {
        let mut db = IndexDatabase::default();
        let files: Vec<_> = (0..1025)
            .rev()
            .map(|i| {
                SourceFile::new(
                    &db,
                    format!("BP/blocks/{i:04}.json"),
                    block("demo:shared", "textures/shared").into(),
                    false,
                )
            })
            .collect();
        let ws = workspace(&db, vec![]);
        for (len, buckets) in [
            (64, 1),
            (65, 16),
            (1024, 16),
            (1025, 64),
            (1024, 16),
            (65, 16),
            (64, 1),
        ] {
            ws.set_files(&mut db).to(files[..len].to_vec());
            assert_eq!(kind_buckets(&db, ws, "block".into()).buckets.len(), buckets);
            let expected: Vec<_> = files[..len]
                .iter()
                .rev()
                .map(|f| f.path(&db).clone())
                .collect();
            for view in [raw_lightning(&db, ws), resolved_lightning(&db, ws)] {
                assert_eq!(
                    view.store
                        .find("block", "identifier", &["demo:shared".into()], true),
                    expected
                );
            }
            assert_matches_fresh(&db, ws);
        }
    }

    #[test]
    fn typing_re_checks_only_the_edited_chunk() {
        let log = Arc::new(std::sync::Mutex::new(Vec::<String>::new()));
        let observed = Arc::clone(&log);
        let mut db = IndexDatabase::with_events(Box::new(move |event| {
            if let salsa::EventKind::DidValidateMemoizedValue { database_key } = event.kind {
                observed.lock().unwrap().push(format!("{database_key:?}"));
            }
        }));
        // Saved files outlast keystrokes; the edited buffer does not.
        let saved = salsa::Durability::MEDIUM;
        let files = (0..LIGHTNING_CHUNK * 5)
            .map(|index| {
                let source = block(&format!("demo:b{index}"), "one");
                SourceFile::builder(format!("BP/blocks/b{index:04}.json"), source.into(), false)
                    .durability(saved)
                    .new(&db)
            })
            .collect::<Vec<_>>();
        let workspace = IndexWorkspace::builder(
            String::new(),
            None,
            None,
            Vec::new(),
            None,
            BTreeMap::new(),
            Some("BP".into()),
            Some("RP".into()),
            None,
            None,
            files.clone(),
        )
        .durability(saved)
        .new(&db);
        let _ = resolved_lightning(&db, workspace);
        let edited = files[LIGHTNING_CHUNK + 1];
        // The first keystroke lowers the file's durability, which re-checks
        // everything once; later keystrokes stay within its chunk.
        for (keystroke, identifier) in ["demo:typed", "demo:typed2"].into_iter().enumerate() {
            log.lock().unwrap().clear();
            edited
                .set_content(&mut db)
                .with_durability(salsa::Durability::LOW)
                .to(block(identifier, "one").into());
            let _ = resolved_lightning(&db, workspace);
            if keystroke == 0 {
                continue;
            }
            let validated = log.lock().unwrap().clone();
            let files = validated
                .iter()
                .filter(|key| key.starts_with("resolved_file_lightning"))
                .count();
            // At most the edited chunk; without chunks this was every file.
            assert!(files <= LIGHTNING_CHUNK, "{files} files re-checked");
        }
    }

    #[test]
    fn an_edit_refolds_only_its_lightning_chunk() {
        let mut db = IndexDatabase::default();
        let log = executed(&mut db);
        let count = LIGHTNING_CHUNK * 3 + 5;
        let files = (0..count)
            .map(|index| {
                SourceFile::new(
                    &db,
                    format!("BP/blocks/b{index:04}.json"),
                    block(&format!("demo:b{index}"), "one").into(),
                    false,
                )
            })
            .collect::<Vec<_>>();
        let workspace = workspace(&db, files.clone());
        assert_matches_fresh(&db, workspace);
        let store = Arc::clone(&resolved_lightning(&db, workspace).store);
        assert!(store
            .get(&format!("BP/blocks/b{:04}.json", count - 1))
            .is_some());

        files[LIGHTNING_CHUNK + 1]
            .set_content(&mut db)
            .to(block("demo:renamed", "one").into());
        log.lock().unwrap().clear();
        assert_matches_fresh(&db, workspace);
        let ran = log.lock().unwrap().clone();
        for query in ["raw_lightning_chunk", "resolved_lightning_chunk"] {
            let chunks = ran.iter().filter(|key| key.starts_with(query)).count();
            assert_eq!(chunks, 1, "{query}: {ran:?}");
        }
    }

    #[test]
    fn identifier_edits_re_resolve_only_the_edited_file() {
        let mut db = IndexDatabase::default();
        let log = executed(&mut db);
        let one = SourceFile::new(
            &db,
            "BP/blocks/one.json".into(),
            block("demo:one", "one").into(),
            false,
        );
        let two = SourceFile::new(
            &db,
            "BP/blocks/two.json".into(),
            block("demo:two", "two").into(),
            false,
        );
        let catalog = SourceFile::new(
            &db,
            "RP/textures/terrain_texture.json".into(),
            r#"{"texture_data":{"one":{"textures":"textures/one"},"two":{"textures":"textures/two"}}}"#.into(),
            false,
        );
        let images = ["one", "two"].map(|name| {
            SourceFile::new(
                &db,
                format!("RP/textures/{name}.png"),
                String::new().into(),
                false,
            )
        });
        let workspace = workspace(&db, [vec![one, two, catalog], images.to_vec()].concat());
        let catalogs = Arc::clone(&resolution_catalogs(&db, workspace).catalogs);
        let untouched = resolved_file_lightning(&db, workspace, two)
            .entry
            .clone()
            .unwrap();
        assert_eq!(
            cache_data(
                &db,
                workspace,
                "block".into(),
                None,
                Some("texturePath".into())
            )
            .values["texturePath"],
            ["RP/textures/one.png", "RP/textures/two.png"]
        );

        one.set_content(&mut db)
            .to(block("demo:renamed", "two").into());
        log.lock().unwrap().clear();
        assert_matches_fresh(&db, workspace);
        assert_eq!(
            cache_data(
                &db,
                workspace,
                "block".into(),
                Some("BP/blocks/one.json".into()),
                Some("texturePath".into())
            )
            .values["texturePath"],
            ["RP/textures/two.png"]
        );
        let ran = log.lock().unwrap().clone();
        let resolutions = ran
            .iter()
            .filter(|key| key.starts_with("resolved_file_lightning"))
            .count();
        assert_eq!(resolutions, 1, "{ran:?}");
        assert!(
            !ran.iter().any(|key| key.starts_with("resolution_catalogs")),
            "an entity edit never reads catalogs: {ran:?}"
        );
        assert!(Arc::ptr_eq(
            &catalogs,
            &resolution_catalogs(&db, workspace).catalogs
        ));
        assert!(std::ptr::eq(
            untouched.value(),
            resolved_file_lightning(&db, workspace, two)
                .entry
                .as_ref()
                .unwrap()
                .value()
        ));

        // A catalog edit re-resolves its dependents.
        catalog.set_content(&mut db).to(
            r#"{"texture_data":{"one":{"textures":"textures/one"},"two":{"textures":"textures/one"}}}"#.into(),
        );
        assert_matches_fresh(&db, workspace);
        assert_eq!(
            cache_data(
                &db,
                workspace,
                "block".into(),
                None,
                Some("texturePath".into())
            )
            .values["texturePath"],
            ["RP/textures/one.png"]
        );
    }

    #[test]
    fn file_set_and_root_changes_match_a_fresh_build() {
        let mut db = IndexDatabase::default();
        let one = SourceFile::new(
            &db,
            "BP/blocks/one.json".into(),
            block("demo:one", "one").into(),
            false,
        );
        let catalog = SourceFile::new(
            &db,
            "RP/textures/terrain_texture.json".into(),
            r#"{"texture_data":{"one":{"textures":"textures/one"},"two":{"textures":"textures/two"}}}"#.into(),
            false,
        );
        let workspace = workspace(&db, vec![one, catalog]);
        assert_matches_fresh(&db, workspace);
        let before = Arc::clone(&resolved_lightning(&db, workspace).store);

        // Inventory: the image now exists, with sidecar and alternate extension.
        let png = SourceFile::new(
            &db,
            "RP/textures/one.png".into(),
            String::new().into(),
            false,
        );
        let sidecar = SourceFile::new(
            &db,
            "RP/textures/one.texture_set.json".into(),
            "{}".into(),
            false,
        );
        workspace
            .set_files(&mut db)
            .to(vec![one, catalog, png, sidecar]);
        assert_matches_fresh(&db, workspace);
        assert_ne!(*before, *resolved_lightning(&db, workspace).store);

        // Adding a dependent file resolves it against the retained catalogs.
        let two = SourceFile::new(
            &db,
            "BP/blocks/two.json".into(),
            block("demo:two", "one").into(),
            false,
        );
        workspace
            .set_files(&mut db)
            .to(vec![one, catalog, png, sidecar, two]);
        assert_matches_fresh(&db, workspace);
        assert_eq!(
            cache_data(
                &db,
                workspace,
                "block".into(),
                Some("BP/blocks/two.json".into()),
                Some("texturePath".into())
            )
            .values["texturePath"],
            ["RP/textures/one.png"]
        );

        // Removing the catalog leaves every block unresolved.
        workspace
            .set_files(&mut db)
            .to(vec![one, png, sidecar, two]);
        assert_matches_fresh(&db, workspace);
        assert!(cache_data(
            &db,
            workspace,
            "block".into(),
            None,
            Some("texturePath".into())
        )
        .values
        .get("texturePath")
        .is_none_or(Vec::is_empty));

        // Pack roots re-resolve everything.
        workspace
            .set_files(&mut db)
            .to(vec![one, catalog, png, sidecar, two]);
        workspace
            .set_resource_pack(&mut db)
            .to(Some("AlternateRP".into()));
        assert_matches_fresh(&db, workspace);
    }

    #[test]
    fn atlas_lang_and_file_add_edits_only_recompute_affected_tables() {
        let mut db = IndexDatabase::default();
        let log = executed(&mut db);
        let saved = salsa::Durability::MEDIUM;

        let mut files = Vec::new();
        let mut terrain_entries = Vec::new();
        for i in 0..80 {
            let tex = format!("tex_{i:03}");
            files.push(
                SourceFile::builder(
                    format!("BP/blocks/b_{i:03}.json"),
                    block(&format!("demo:b_{i:03}"), &tex).into(),
                    false,
                )
                .durability(saved)
                .new(&db),
            );
            files.push(
                SourceFile::builder(format!("RP/textures/blocks/b_{i:03}.png"), "".into(), false)
                    .durability(saved)
                    .new(&db),
            );
            terrain_entries.push(format!(
                r#""{tex}":{{"textures":"textures/blocks/b_{i:03}"}}"#
            ));
        }
        for i in 0..20 {
            files.push(
                SourceFile::builder(
                    format!("RP/entity/mob_{i:02}.entity.json"),
                    format!(
                        r#"{{"format_version":"1.10.0","minecraft:client_entity":{{"description":{{"identifier":"demo:mob_{i:02}","textures":{{"default":"textures/blocks/b_{i:03}"}}}}}}}}"#
                    )
                    .into(),
                    false,
                )
                .durability(saved)
                .new(&db),
            );
        }
        let atlas_src = format!(r#"{{"texture_data":{{{}}}}}"#, terrain_entries.join(","));
        let atlas = SourceFile::builder(
            "RP/textures/terrain_texture.json".into(),
            atlas_src.clone().into(),
            false,
        )
        .durability(saved)
        .new(&db);
        let lang = SourceFile::builder(
            "RP/texts/en_US.lang".into(),
            "tile.demo:b_000.name=Block Zero\ntile.demo:b_001.name=Block One\n".into(),
            false,
        )
        .durability(saved)
        .new(&db);
        let script = SourceFile::builder(
            "BP/scripts/main.ts".into(),
            "blockComponentRegistry.registerCustomComponent('demo:custom', {});\n".into(),
            false,
        )
        .durability(saved)
        .new(&db);
        files.push(atlas);
        files.push(lang);
        files.push(script);
        files.sort_by(|a, b| a.path(&db).cmp(b.path(&db)));

        let workspace = IndexWorkspace::builder(
            String::new(),
            Some("demo".into()),
            Some("1.21.0".into()),
            Vec::new(),
            None,
            BTreeMap::new(),
            Some("BP".into()),
            Some("RP".into()),
            None,
            None,
            files.clone(),
        )
        .durability(saved)
        .new(&db);

        let _ = index_snapshot(&db, workspace);

        // 1. Editing one key in terrain_texture.json re-resolves ONLY the 1 affected block.
        atlas
            .set_content(&mut db)
            .with_durability(saved)
            .to(atlas_src
                .replace("textures/blocks/b_005", "textures/blocks/b_006")
                .into());
        log.lock().unwrap().clear();
        let _ = index_snapshot(&db, workspace);
        let ran = log.lock().unwrap().clone();
        let resolved_count = ran
            .iter()
            .filter(|key| key.starts_with("resolved_file_lightning"))
            .count();
        assert_eq!(
            resolved_count, 1,
            "atlas single-key edit must re-resolve only the affected block: {ran:?}"
        );
        assert!(
            !ran.iter().any(|key| key.starts_with("content_identifiers")),
            "atlas edit must not recompute content_identifiers: {ran:?}"
        );
        assert_matches_fresh(&db, workspace);

        // 2. Editing a translation value (changing line lengths) must not re-run
        //    unreferenced_translations or content_identifiers.
        lang.set_content(&mut db)
            .with_durability(saved)
            .to("tile.demo:b_000.name=Block Zero Updated\ntile.demo:b_001.name=Block One\n".into());
        log.lock().unwrap().clear();
        let _ = index_snapshot(&db, workspace);
        let ran = log.lock().unwrap().clone();
        assert!(
            !ran.iter()
                .any(|key| key.starts_with("unreferenced_translations")),
            "value-only lang edit must backdate translation keys: {ran:?}"
        );
        assert!(
            !ran.iter().any(|key| key.starts_with("content_identifiers")),
            "lang edit must not recompute content_identifiers: {ran:?}"
        );
        assert_matches_fresh(&db, workspace);

        // 3. Only the added entity and the script with unrestricted imports need extraction.
        let added = SourceFile::builder(
            "BP/entities/aaa_new.json".into(),
            entity("demo:aaa_new").into(),
            false,
        )
        .durability(saved)
        .new(&db);
        let mut next_files = files;
        next_files.push(added);
        next_files.sort_by(|a, b| a.path(&db).cmp(b.path(&db)));
        workspace
            .set_files(&mut db)
            .with_durability(saved)
            .to(next_files);
        log.lock().unwrap().clear();
        let _ = index_snapshot(&db, workspace);
        let ran = log.lock().unwrap().clone();
        let facts_count = ran
            .iter()
            .filter(|key| key.starts_with("file_facts_query"))
            .count();
        assert_eq!(
            facts_count, 2,
            "adding an entity must not re-extract image-only files: {ran:?}"
        );
        assert_eq!(
            reference_values(&db, workspace, "entity".into(), "identifier".into()).values,
            vec!["demo:aaa_new".to_owned()]
        );
        assert_matches_fresh(&db, workspace);
    }
}
