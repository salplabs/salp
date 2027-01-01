//! Open document store, snapshots, and line-index helpers.

use std::borrow::Cow;
use std::cell::LazyCell;
use std::path::Path;
use std::sync::{
    atomic::{AtomicBool, Ordering},
    Arc, LazyLock, Mutex, OnceLock, PoisonError,
};

use lsp_types::{CompletionItem, DocumentLink, DocumentSymbol, FoldingRange, Position, Range};
use salp_bedrock::LangDocument;
use salp_bedrock_catalog::{BedrockCatalog, BedrockValidationContext, EmbeddedRule};
use salp_extension_host::{ExtensionError, LanguageDefinition, ProjectedDocument};
use salp_json::JsonRead;
use salp_json::{JsonDocument, JsonNode, JsonParseError, JsonSourceIndex};
use salp_mcfunction::{
    CommandDocument, EmbeddedJsonArgument, McfunctionLanguageService, McfunctionPresentation,
    ParsedEmbeddedMcfunction,
};
use salp_molang::{parse as parse_molang, Parsed as MolangParsed, ParsedEmbeddedMolang};
use salp_text::{remap_completion_item_ranges, LineIndex};
use serde_json::Value;

use crate::lang;

use crate::completion::json_string_value_range;
use crate::json_document::{
    format_document_text, json_document_links_with_index, json_folding_ranges_with_index,
    json_symbols_with_index,
};

#[derive(Debug)]
pub(crate) struct Document {
    pub(crate) uri: String,
    pub(crate) language_id: String,
    pub(crate) language: Language,
    pub(crate) version: i32,
    pub(crate) text: salp_revision::Revision,
    /// Immediate position/classification state. On the deferred stdio path this
    /// stays lightweight until analysis finishes.
    pub(crate) snapshot: DocumentSnapshot,
    /// Version-bound completed analysis shared by diagnostic/semantic workers
    /// and later editor requests. Replaced whenever the document version changes.
    pub(crate) analysis: Arc<OnceLock<DocumentSnapshot>>,
    /// The document's one source input, set when it is installed.
    pub(crate) input: Option<DocumentInput>,
    /// The file type its path alone gives a JSON document, if it does: edits
    /// keep it, only the project's configuration can change it.
    pub(crate) path_definition: Option<&'static str>,
    pub(crate) lineage: Arc<DocumentLineage>,
}

/// What each version of an open document hands to the next, so an edit
/// recomputes only what it changed. Closing the document drops it.
#[derive(Debug, Default)]
pub(crate) struct DocumentLineage {
    /// The embedded Molang the last completed analysis found.
    molang: Mutex<Arc<[ParsedEmbeddedMolang]>>,
    /// The validation context with what its checks have worked out so far,
    /// for as long as the project's facts it reads stay the same.
    validation: Mutex<Option<ValidationState>>,
    pub(crate) models: Mutex<crate::editor_models::HeldModels>,
}

#[derive(Debug)]
struct ValidationState {
    schema: Arc<salp_bedrock_catalog::BedrockSchemaContext>,
    context: BedrockValidationContext,
}

impl DocumentLineage {
    pub(crate) fn validation_context(
        &self,
        schema: Arc<salp_bedrock_catalog::BedrockSchemaContext>,
    ) -> BedrockValidationContext {
        let mut held = self
            .validation
            .lock()
            .unwrap_or_else(PoisonError::into_inner);
        if let Some(held) = held
            .as_ref()
            .filter(|held| Arc::ptr_eq(&held.schema, &schema))
        {
            return held.context.clone();
        }
        let context = BedrockCatalog::bundled()
            .expect("bundled Bedrock catalog")
            .validation_context(Arc::clone(&schema));
        *held = Some(ValidationState {
            schema,
            context: context.clone(),
        });
        context
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct DocumentInput {
    pub(crate) file: crate::queries::SourceFile,
    pub(crate) workspace: Option<crate::queries::ProjectWorkspaceInput>,
}

impl DocumentInput {
    pub(crate) fn definition(self, db: &crate::queries::SalpDatabase) -> Option<&'static str> {
        crate::queries::file_definition(db, self.workspace, self.file)
    }

    /// [`Self::definition`], unless it takes the file's content to tell.
    pub(crate) fn path_definition(self, db: &crate::queries::SalpDatabase) -> Option<&'static str> {
        crate::queries::path_definition(db, self.workspace, self.file)
    }
}

impl Clone for Document {
    fn clone(&self) -> Self {
        Self {
            uri: self.uri.clone(),
            language_id: self.language_id.clone(),
            language: self.language,
            version: self.version,
            text: self.text.clone(),
            snapshot: self.snapshot.clone(),
            analysis: Arc::clone(&self.analysis),
            input: self.input,
            path_definition: self.path_definition,
            lineage: Arc::clone(&self.lineage),
        }
    }
}

/// Each installation has its own snapshot feature storage, even if a reopened document
/// reuses both the client version and the same immutable text. A weak handle
/// identifies that installation without keeping an obsolete parse alive.
pub(crate) struct DocumentStamp(std::sync::Weak<LazyLock<DocumentFeatureCache>>);

impl DocumentStamp {
    pub(crate) fn matches(&self, document: &Document) -> bool {
        std::ptr::eq(
            self.0.as_ptr(),
            Arc::as_ptr(&document.snapshot.feature_cache),
        )
    }
}

impl Document {
    pub(crate) fn stamp(&self) -> DocumentStamp {
        DocumentStamp(Arc::downgrade(&self.snapshot.feature_cache))
    }

    pub(crate) fn new(
        uri: String,
        language_id: String,
        version: i32,
        snapshot: DocumentSnapshot,
    ) -> Self {
        Self {
            uri,
            language_id,
            language: snapshot.language(),
            version,
            text: snapshot.source.clone(),
            snapshot,
            analysis: Arc::new(OnceLock::new()),
            input: None,
            path_definition: None,
            lineage: Arc::default(),
        }
    }

    /// Prefer completed analysis when a worker has finished this version;
    /// otherwise fall back to the lightweight/full snapshot stored on open/change.
    pub(crate) fn effective_snapshot(&self) -> &DocumentSnapshot {
        self.analysis.get().unwrap_or(&self.snapshot)
    }

    pub(crate) fn matches_content(&self, content: &salp_revision::Revision) -> bool {
        content == &self.text
    }

    /// Queued workers can hold a different source revision. Query only the
    /// matching view; others fall back to local analysis.
    fn query_matching_source<T>(
        &self,
        db: Option<&crate::queries::SalpDatabase>,
        file: Option<crate::queries::SourceFile>,
        query: impl FnOnce(&crate::queries::SalpDatabase, crate::queries::SourceFile) -> Option<T>,
    ) -> Option<T> {
        let (db, file) = db.zip(file)?;
        if !self.matches_content(file.revision(db)) {
            return None;
        }
        query(db, file)
    }

    /// Schema validation has already asked for this revision's parse.
    /// A deferred editor view can use it without waiting for diagnostics or
    /// parsing the same text again. Standalone snapshots still parse on demand.
    pub(crate) fn share_json_parse(&self, db: &crate::queries::SalpDatabase) {
        let Some(json) = self.effective_snapshot().json() else {
            return;
        };
        if !matches!(json.analysis, JsonAnalysis::Deferred) || json.cache.value.get().is_some() {
            return;
        }
        let file = self.input.map(|input| input.file);
        if let Some(document) = self.query_matching_source(Some(db), file, |db, file| {
            Some(Arc::clone(salp_source::json_parse(db, file).document()))
        }) {
            let _ = json.cache.value.set(Some(JsonContext::new(document)));
        }
    }

    pub(crate) fn ensure_analysis_with_db(
        &self,
        bedrock: &Option<BedrockCatalog>,
        db: Option<&crate::queries::SalpDatabase>,
        file: Option<crate::queries::SourceFile>,
    ) -> &DocumentSnapshot {
        self.analysis.get_or_init(|| {
            if self.language == Language::Extension {
                let _ = self.snapshot.projected();
                return self.snapshot.clone();
            }
            // A script's analysis is its commands, which the snapshot holds.
            if matches!(self.language, Language::Script | Language::Other) {
                return self.snapshot.clone();
            }
            let parsed = self.query_matching_source(db, file, |db, file| {
                shared_analysis(db, file, self.language)
            });
            let workspace = self.input.and_then(|input| input.workspace);
            // The file's commands, found when the first one is asked for.
            let commands = LazyCell::new(|| {
                self.query_matching_source(db, file, |db, file| file_commands(db, workspace, file))
            });
            let analyze = |node: salp_json::NodeId, source: &str| {
                command_at(commands.as_deref(), node, source)
            };
            let target_version = db
                .zip(workspace)
                .and_then(|(db, workspace)| workspace.target_version(db).as_deref())
                .and_then(salp_molang::MolangVersion::from_engine_version_str);
            let previous = Arc::clone(
                &self
                    .lineage
                    .molang
                    .lock()
                    .unwrap_or_else(PoisonError::into_inner),
            );
            let parses = crate::queries::EmbeddedParses::after(&previous);
            let molang = |decoded: &str, version: Option<salp_molang::MolangVersion>| {
                parses.parse(decoded, version)
            };
            let definition = |catalog: &BedrockCatalog, snapshot: &DocumentSnapshot| {
                self.query_matching_source(db, file, |db, file| {
                    Some(crate::queries::file_definition(db, workspace, file).map(Cow::Borrowed))
                })
                .unwrap_or_else(|| {
                    catalog
                        .classify_projected(
                            &uri_path_string(&self.uri),
                            snapshot
                                .json_document()
                                .and_then(|document| document.root()),
                        )
                        .map(|id| Cow::Owned(id.to_owned()))
                })
            };
            let snapshot = complete_snapshot(
                self.version,
                &self.language_id,
                &self.uri,
                &self.text,
                self.snapshot.line_index.clone(),
                bedrock,
                parsed,
                definition,
                target_version,
                &analyze,
                &molang,
            );
            // Text that broke mid-edit was not scanned; what was found
            // before it still helps once it parses again.
            if let Some(json) = snapshot.json().filter(|json| json.embedded_molang_scanned) {
                *self
                    .lineage
                    .molang
                    .lock()
                    .unwrap_or_else(PoisonError::into_inner) = Arc::clone(&json.embedded_molang);
            }
            snapshot
        })
    }
}

/// Versioned editor state shared by diagnostics and source-level features.
/// Parsing is performed once when a document version is created; callers can
/// retain this snapshot while asynchronous consumers finish work.
#[derive(Debug, Clone)]
pub struct DocumentSnapshot {
    pub version: i32,
    pub source: salp_revision::Revision,
    payload: DocumentPayload,
    pub(crate) line_index: LineIndex,
    pub(crate) feature_cache: Arc<LazyLock<DocumentFeatureCache>>,
}

/// Language-specific state cannot carry another language's parser or schema data.
#[derive(Debug, Clone)]
enum DocumentPayload {
    Projected(Arc<ProjectionSnapshot>),
    Json(Arc<JsonSnapshot>),
    Molang(ParsedState<MolangParsed>),
    Lang(ParsedState<LangDocument>),
    Mcfunction(ParsedState<CommandDocument>),
    /// The commands the script passes to `runCommand` / `runCommandAsync`.
    Script(Arc<ScriptCommands>),
    Other,
}

/// A script revision's command strings, found the first time a request
/// reads them: typing alone parses nothing, and the revision's snapshots
/// share one parse.
#[derive(Debug, Default)]
pub(crate) struct ScriptCommands {
    path: Box<str>,
    commands: std::sync::OnceLock<Arc<[ParsedEmbeddedMcfunction]>>,
}

fn script_extension(language_id: &str) -> Option<&'static str> {
    [
        ("javascript", ".js"),
        ("javascriptreact", ".jsx"),
        ("typescript", ".ts"),
        ("typescriptreact", ".tsx"),
    ]
    .into_iter()
    .find(|(id, _)| language_id.eq_ignore_ascii_case(id))
    .map(|(_, ext)| ext)
}

impl ScriptCommands {
    fn new(uri: &str, language_id: &str) -> Self {
        let mut path = uri_path_string(uri);
        // Untitled buffers have no extension from which Oxc can infer JSX.
        if !salp_typescript::is_script(&path) {
            if let Some(ext) = script_extension(language_id) {
                path.push_str(ext);
            }
        }
        Self {
            path: path.into(),
            ..Self::default()
        }
    }

    fn get(&self, source: &str) -> &Arc<[ParsedEmbeddedMcfunction]> {
        self.commands
            .get_or_init(|| script_commands(&self.path, source).into())
    }
}

/// An extension language's projection of one revision, parsed on first use.
#[derive(Debug)]
struct ProjectionSnapshot {
    language: Arc<LanguageDefinition>,
    source: salp_revision::Revision,
    /// The previous revision's projection, for scalar-edit reuse.
    previous: Mutex<Option<Arc<ProjectedDocument>>>,
    parsed: OnceLock<Result<Arc<ProjectedDocument>, String>>,
}

impl ProjectionSnapshot {
    fn new(
        language: Arc<LanguageDefinition>,
        source: salp_revision::Revision,
        previous: Option<Arc<ProjectedDocument>>,
    ) -> Self {
        Self {
            source,
            language,
            previous: Mutex::new(previous),
            parsed: OnceLock::new(),
        }
    }

    fn parsed(&self) -> &Result<Arc<ProjectedDocument>, String> {
        self.parse_cancellable(None)
            .expect("uncancelled projection")
    }

    fn parse_cancellable(
        &self,
        cancelled: Option<&Arc<AtomicBool>>,
    ) -> Option<&Result<Arc<ProjectedDocument>, String>> {
        let is_cancelled = || cancelled.is_some_and(|flag| flag.load(Ordering::Acquire));
        if is_cancelled() {
            return None;
        }
        if let Some(parsed) = self.parsed.get() {
            return Some(parsed);
        }
        // Serialize work for this revision. An interrupted job leaves the
        // cell empty so a foreground request can retry the same revision.
        let mut previous = self.previous.lock().expect("projection lock");
        if let Some(parsed) = self.parsed.get() {
            return Some(parsed);
        }
        let parsed = match ProjectedDocument::parse(
            &self.language.module,
            self.source.clone(),
            previous.as_deref(),
            cancelled,
        ) {
            Err(ExtensionError::Cancelled) => return None,
            parsed => parsed.map(Arc::new).map_err(|error| error.to_string()),
        };
        *previous = None;
        Some(self.parsed.get_or_init(|| parsed))
    }
}

#[derive(Debug, Clone)]
enum ParsedState<T> {
    Deferred,
    Complete(Arc<T>),
}

impl<T> ParsedState<T> {
    fn parsed(&self) -> Option<&Arc<T>> {
        match self {
            Self::Deferred => None,
            Self::Complete(parsed) => Some(parsed),
        }
    }
}

#[derive(Debug, Clone)]
struct JsonSnapshot {
    index: Arc<JsonSourceIndex>,
    analysis: JsonAnalysis,
    embedded_molang: Arc<[ParsedEmbeddedMolang]>,
    /// The document's file type has Molang patterns and they were scanned, so
    /// an empty `embedded_molang` is final rather than not computed.
    embedded_molang_scanned: bool,
    embedded_mcfunction: EmbeddedCommands,
    schema_context: Option<Cow<'static, str>>,
    cache: Arc<LazyLock<JsonFeatureCache>>,
}

/// The commands embedded in a JSON document's strings. A completed analysis
/// finds them in the walk that finds embedded Molang. Otherwise they are
/// found on first read, so an edit never scans the document for them; most
/// keystrokes are answered without reading them at all.
#[derive(Clone, Default)]
struct EmbeddedCommands {
    /// Shared, so copying a snapshot to change it does not copy them.
    found: Option<Arc<[ParsedEmbeddedMcfunction]>>,
    /// Commands and Molang found on first read, for a snapshot whose strict
    /// parse was not walked for them (mid-typing, or before analysis
    /// completes). Editor features read the Molang; diagnostics keep reading
    /// the walked Molang. One cell, so either read finds both.
    pending: OnceLock<PendingEmbedded>,
    /// The rules to find them with on first read.
    languages: Option<salp_bedrock_catalog::EmbeddedLanguages>,
    /// Project target Molang version fallback for pending embedded scans.
    target_version: Option<salp_molang::MolangVersion>,
}

#[derive(Clone)]
struct PendingEmbedded {
    commands: Arc<[ParsedEmbeddedMcfunction]>,
    molang: Arc<[ParsedEmbeddedMolang]>,
}

impl EmbeddedCommands {
    fn found(commands: Vec<ParsedEmbeddedMcfunction>) -> Self {
        Self {
            found: Some(Arc::from(commands)),
            pending: OnceLock::new(),
            languages: None,
            target_version: None,
        }
    }

    fn pending(
        languages: salp_bedrock_catalog::EmbeddedLanguages,
        target_version: Option<salp_molang::MolangVersion>,
    ) -> Self {
        Self {
            found: None,
            pending: OnceLock::new(),
            languages: Some(languages),
            target_version,
        }
    }
}

impl std::fmt::Debug for EmbeddedCommands {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("EmbeddedCommands")
            .field("found", &self.found.as_ref().map(|found| found.len()))
            .finish_non_exhaustive()
    }
}

/// What JSON completion reads: the strict document, or the recovering parse
/// of an incomplete one. Edits carry this to the next version, so completion
/// never needs a `Value`.
#[derive(Debug, Clone)]
pub(crate) enum JsonContext {
    Document(Arc<JsonDocument>),
    /// A non-strict document. Values still being typed are hidden (see
    /// [`JsonInstance::Partial`]).
    Recovered(Arc<JsonDocument>),
}

impl JsonContext {
    fn new(document: Arc<JsonDocument>) -> Self {
        if document.is_strict() {
            Self::Document(document)
        } else {
            Self::Recovered(document)
        }
    }

    pub(crate) fn instance(&self) -> Option<JsonInstance<'_>> {
        match self {
            Self::Document(document) => document.root().map(JsonInstance::Node),
            Self::Recovered(document) => document.root().map(JsonInstance::Partial),
        }
    }
}

/// Whether two texts are the same: the same buffer, or equal content (a
/// shared parse may own another copy). Another version of the text differs
/// in length or early, so the comparison stops quickly.
fn same_text(a: &str, b: &str) -> bool {
    std::ptr::eq(a, b) || a == b
}

/// A borrowed location in a [`JsonContext`].
#[derive(Debug, Clone, Copy)]
pub(crate) enum JsonInstance<'a> {
    Node(JsonNode<'a>),
    /// A node of a recovering parse. Completion never commits to a value the
    /// author is still typing, so unterminated strings read as absent; this
    /// keeps every schema branch they would select available.
    Partial(JsonNode<'a>),
}

impl<'a> JsonInstance<'a> {
    pub(crate) fn node(self) -> JsonNode<'a> {
        match self {
            Self::Node(node) | Self::Partial(node) => node,
        }
    }

    /// The path to the object enclosing `offset`, from this instance's own
    /// document when that is the parse of `source`: the path then always
    /// walks this instance, also in malformed input. `None` for an instance
    /// of another version of the text, whose offsets differ.
    pub(crate) fn object_path_at(
        self,
        source: &str,
        offset: usize,
    ) -> Option<Vec<salp_json::JsonPathSegment>> {
        Some(self.document_of(source)?.object_path_at(offset))
    }

    /// This instance's document when it is the parse of `source` (the same
    /// text); `None` for an instance of another version of the text.
    pub(crate) fn document_of(self, source: &str) -> Option<&'a JsonDocument> {
        let document = self.node().document();
        same_text(document.source(), source).then_some(document)
    }

    /// Wrap a child, dropping it when it is a value still being typed.
    fn child(self, node: JsonNode<'a>) -> Option<Self> {
        match self {
            Self::Node(_) => Some(Self::Node(node)),
            Self::Partial(_) => {
                (!(node.is_string() && node.is_incomplete())).then_some(Self::Partial(node))
            }
        }
    }
}

impl<'a> JsonRead<'a> for JsonInstance<'a> {
    fn get(self, key: &str) -> Option<Self> {
        self.child(self.node().get(key)?)
    }
    fn at(self, index: usize) -> Option<Self> {
        self.child(self.node().at(index)?)
    }
    fn as_str(self) -> Option<&'a str> {
        self.node().as_str()
    }
    fn as_bool(self) -> Option<bool> {
        self.node().as_bool()
    }
    fn is_null(self) -> bool {
        self.node().is_null()
    }
    fn is_boolean(self) -> bool {
        self.node().is_boolean()
    }
    fn is_number(self) -> bool {
        self.node().is_number()
    }
    fn is_integer(self) -> bool {
        JsonRead::is_integer(self.node())
    }
    fn is_string(self) -> bool {
        self.node().is_string()
    }
    fn is_array(self) -> bool {
        self.node().is_array()
    }
    fn is_object(self) -> bool {
        self.node().is_object()
    }
    fn object_len(self) -> Option<usize> {
        match self {
            Self::Node(node) => JsonRead::object_len(node),
            Self::Partial(_) => Some(self.keys().count()),
        }
        .filter(|_| self.is_object())
    }
    fn keys(self) -> impl Iterator<Item = &'a str> {
        self.node()
            .as_object()
            .into_iter()
            .flat_map(|object| object.members())
            .filter(move |member| self.child(member.value).is_some())
            .map(|member| member.key.as_str())
    }
    fn entries(self) -> impl Iterator<Item = (&'a str, Self)> {
        self.node()
            .as_object()
            .into_iter()
            .flat_map(|object| object.entries())
            .filter_map(move |member| Some((member.key.as_str(), self.child(member.value)?)))
    }
    fn elements(self) -> impl Iterator<Item = Self> {
        self.node()
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(move |item| self.child(item))
    }
    fn equals(self, expected: &Value) -> bool {
        self.node().equals_value(expected)
    }
    fn to_value(self) -> Value {
        self.node().to_value()
    }
}

#[derive(Debug, Clone)]
enum JsonAnalysis {
    /// Only the token index is current; structure is parsed on first use.
    Deferred,
    /// A strict document, or the first syntax error of a non-strict one.
    Complete(Result<Arc<JsonDocument>, Arc<JsonParseError>>),
}

impl JsonSnapshot {
    /// The completed analysis of one parse: the strict document, or its first
    /// syntax error with the recovering document kept for editor views, so
    /// they never parse it again.
    fn completed(
        index: Arc<JsonSourceIndex>,
        document: Arc<JsonDocument>,
        error: Option<JsonParseError>,
    ) -> Self {
        let Some(error) = error else {
            return Self::new(index, JsonAnalysis::Complete(Ok(document)));
        };
        let snapshot = Self::new(index, JsonAnalysis::Complete(Err(Arc::new(error))));
        let _ = snapshot
            .cache
            .value
            .set(Some(JsonContext::Recovered(document)));
        snapshot
    }

    fn new(index: Arc<JsonSourceIndex>, analysis: JsonAnalysis) -> Self {
        Self {
            index,
            analysis,
            embedded_molang: Arc::default(),
            embedded_molang_scanned: false,
            embedded_mcfunction: EmbeddedCommands::default(),
            schema_context: None,
            cache: Arc::new(LazyLock::new(JsonFeatureCache::default)),
        }
    }
}

#[derive(Debug, Default)]
struct JsonFeatureCache {
    value: OnceLock<Option<JsonContext>>,
    validation_result: Mutex<Option<salp_bedrock_catalog::CachedValidationResult>>,
}

/// A JSON document hosted inside an embedded mcfunction command. The command
/// itself may already be hosted inside an escaped JSON string; all positions
/// are therefore mapped through the command and its outer JSON host.
#[derive(Debug, Clone)]
pub(crate) struct EmbeddedJsonDocument {
    pub(crate) host: ParsedEmbeddedMcfunction,
    pub(crate) command_range: std::ops::Range<usize>,
    pub(crate) source: salp_revision::Revision,
    pub(crate) line_index: LineIndex,
    pub(crate) json_index: Arc<JsonSourceIndex>,
    /// The parse, recovering when the JSON is malformed.
    pub(crate) document: Arc<JsonDocument>,
    pub(crate) schema_reference: String,
}

impl EmbeddedJsonDocument {
    /// A completed snapshot of this JSON, from the parse it already holds.
    pub(crate) fn snapshot(&self) -> DocumentSnapshot {
        let mut json = JsonSnapshot::completed(
            Arc::clone(&self.json_index),
            Arc::clone(&self.document),
            JsonParseError::from_document(&self.document, None),
        );
        json.schema_context = Some(Cow::Owned(self.schema_reference.clone()));
        DocumentSnapshot::with_payload(
            0,
            self.source.clone(),
            self.line_index.clone(),
            DocumentPayload::Json(Arc::new(json)),
        )
    }

    /// The position in this JSON of a byte offset in the outermost source,
    /// whose line index is `lines`. `None` outside this JSON.
    pub(crate) fn inner_position(
        &self,
        outer_source: &str,
        lines: &LineIndex,
        host_offset: usize,
    ) -> Option<Position> {
        if !self.host.embedded.contains_host_offset(host_offset) {
            return None;
        }
        let positions = self.host.embedded.positions(outer_source, lines);
        let command_offset = positions.command_lines().offset(
            self.host.embedded.command().len(),
            positions.command_position(host_offset),
        );
        if !(self.command_range.start..=self.command_range.end).contains(&command_offset) {
            return None;
        }
        Some(
            self.line_index
                .position(&self.source, command_offset - self.command_range.start),
        )
    }

    pub(crate) fn map_byte_range(&self, range: std::ops::Range<usize>) -> std::ops::Range<usize> {
        self.host.embedded.host_byte_range(
            self.command_range.start + range.start..self.command_range.start + range.end,
        )
    }

    /// Map ranges in this JSON to the outermost source, whose line index is
    /// `lines`.
    pub(crate) fn range_mapper<'a>(
        &'a self,
        outer_source: &'a str,
        lines: &'a LineIndex,
    ) -> impl Fn(Range) -> Range + 'a {
        let positions = self.host.embedded.positions(outer_source, lines);
        let command = self.host.embedded.command();
        move |range| {
            let position = |position| {
                let offset = self.line_index.offset(self.source.len(), position);
                positions
                    .command_lines()
                    .position(command, self.command_range.start + offset)
            };
            positions.host_range(Range::new(position(range.start), position(range.end)))
        }
    }

    pub(crate) fn map_completion_items(
        &self,
        outer_source: &str,
        lines: &LineIndex,
        mut items: Vec<CompletionItem>,
    ) -> Vec<CompletionItem> {
        remap_completion_item_ranges(&mut items, self.range_mapper(outer_source, lines));
        self.host.embedded.encode_completion_texts(&mut items);
        items
    }
}

pub(crate) fn scan_embedded_json(
    entries: &[ParsedEmbeddedMcfunction],
    service: &McfunctionLanguageService,
) -> Vec<EmbeddedJsonDocument> {
    let mut result = Vec::new();
    for entry in entries.iter().filter(|entry| entry.embedded.is_active()) {
        let arguments = service.embedded_json_arguments(entry.embedded.command(), &entry.index);
        push_embedded_json(&mut result, entry, arguments);
    }
    sort_embedded_json(&mut result);
    result
}

/// The embedded JSON documents that may contain `host_offset`, in
/// [`scan_embedded_json`] order. Only commands whose host span contains the
/// offset are scanned, and within them only the lines near it, so a request
/// parses the argument under the cursor rather than every argument in the
/// document. The result is a superset of the documents whose
/// [`EmbeddedJsonDocument::inner_position`] is some; callers still filter.
pub(crate) fn scan_embedded_json_near(
    entries: &[ParsedEmbeddedMcfunction],
    service: &McfunctionLanguageService,
    host_offset: usize,
) -> Vec<EmbeddedJsonDocument> {
    let mut result = Vec::new();
    for entry in entries.iter().filter(|entry| {
        entry.embedded.is_active() && entry.embedded.contains_host_offset(host_offset)
    }) {
        let arguments = service.embedded_json_arguments_near(
            entry.embedded.command(),
            &entry.index,
            entry.embedded.command_offsets_near(host_offset),
        );
        push_embedded_json(&mut result, entry, arguments);
    }
    sort_embedded_json(&mut result);
    result
}

/// Embedded JSON documents whose host spans may intersect `host_range`, in
/// [`scan_embedded_json`] order. Only intersecting command hosts are scanned,
/// and within them only the lines that overlap the mapped command offsets, so
/// a semantic-token range request parses the arguments under the viewport
/// rather than every argument in the document. The result is a superset of the
/// documents whose host JSON spans intersect `host_range`; callers still filter.
pub(crate) fn scan_embedded_json_intersecting(
    entries: &[ParsedEmbeddedMcfunction],
    service: &McfunctionLanguageService,
    host_range: &std::ops::Range<usize>,
) -> Vec<EmbeddedJsonDocument> {
    let mut result = Vec::new();
    for entry in entries.iter().filter(|entry| {
        entry.embedded.is_active() && entry.embedded.intersects_host_range(host_range)
    }) {
        let arguments = service.embedded_json_arguments_near(
            entry.embedded.command(),
            &entry.index,
            entry.embedded.command_offsets_for_host_range(host_range),
        );
        push_embedded_json(&mut result, entry, arguments);
    }
    sort_embedded_json(&mut result);
    result
}

fn push_embedded_json(
    result: &mut Vec<EmbeddedJsonDocument>,
    entry: &ParsedEmbeddedMcfunction,
    arguments: Vec<EmbeddedJsonArgument>,
) {
    for EmbeddedJsonArgument {
        range,
        schema_reference,
    } in arguments
    {
        let Some(inner_source) = entry.embedded.command().get(range.clone()) else {
            continue;
        };
        let inner_source = salp_revision::Revision::from(inner_source);
        // The parse records the whole token stream, also for malformed input.
        let (document, tokens) = JsonDocument::parse_with_tokens(inner_source.clone());
        result.push(EmbeddedJsonDocument {
            host: entry.clone(),
            command_range: range,
            line_index: LineIndex::new(&inner_source),
            json_index: Arc::new(JsonSourceIndex::from_tokens_with_source(
                &inner_source,
                tokens,
            )),
            document: Arc::new(document),
            schema_reference,
            source: inner_source,
        });
    }
}

fn sort_embedded_json(result: &mut [EmbeddedJsonDocument]) {
    result.sort_by_key(|entry| entry.host.embedded.source_span().start + entry.command_range.start);
}

#[derive(Debug, Default)]
pub(crate) struct DocumentFeatureCache {
    pub(crate) symbols: OnceLock<Vec<DocumentSymbol>>,
    pub(crate) folding_ranges: OnceLock<Vec<FoldingRange>>,
    pub(crate) document_links: OnceLock<Vec<DocumentLink>>,
    /// An mcfunction document as its own command host; see
    /// [`DocumentSnapshot::standalone_command`].
    pub(crate) standalone_command: OnceLock<ParsedEmbeddedMcfunction>,
}

/// The language a document is analyzed as, resolved once from its URI and
/// LSP `languageId`. Molang wins over JSON so `.molang` files opened with a
/// generic JSON language id still get Molang features.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum Language {
    Json,
    /// A language an extension contributes; its document holds the definition.
    Extension,
    Molang,
    Mcfunction,
    /// Bedrock `.lang` translation files.
    Lang,
    /// JavaScript / TypeScript, checked by the shared tsrs engine.
    Script,
    Other,
}

impl Language {
    pub fn detect(uri: &str, language_id: &str) -> Self {
        let path = uri.split('?').next().unwrap_or(uri);
        let is = |id: &str, extensions: &[&str]| {
            language_id.eq_ignore_ascii_case(id)
                || extensions.iter().any(|extension| path.ends_with(extension))
        };
        if is("molang", &[".molang"]) {
            Self::Molang
        } else if is("mcfunction", &[".mcfunction"]) {
            Self::Mcfunction
        } else if is("lang", &[".lang"]) {
            Self::Lang
        } else if salp_typescript::is_script(path) || script_extension(language_id).is_some() {
            Self::Script
        } else if is("json", &[".json", ".jsonc", ".material"])
            || language_id.eq_ignore_ascii_case("jsonc")
        {
            Self::Json
        } else {
            Self::Other
        }
    }

    pub fn is_supported(self) -> bool {
        self != Self::Other
    }
}

enum SharedAnalysis {
    Json(crate::queries::ParsedDocument),
    Lang(Arc<LangDocument>),
    Mcfunction(Arc<CommandDocument>),
}

impl DocumentSnapshot {
    pub fn new(version: i32, language_id: &str, uri: &str, source: &str) -> Self {
        Self::new_with_parsed(
            version,
            language_id,
            uri,
            &source.into(),
            LineIndex::new(source),
            None,
        )
    }

    fn new_with_parsed(
        version: i32,
        language_id: &str,
        uri: &str,
        source: &salp_revision::Revision,
        line_index: LineIndex,
        parsed: Option<SharedAnalysis>,
    ) -> Self {
        let payload = match Language::detect(uri, language_id) {
            Language::Json => {
                // One parse gives the document and the token index; never a
                // tolerant edit-time scan as well.
                let snapshot = match parsed {
                    Some(SharedAnalysis::Json(json)) => JsonSnapshot::completed(
                        json.json_index.clone(),
                        Arc::clone(&json.document),
                        json.strict()
                            .is_none()
                            .then(|| json.error().expect("a non-strict document has an error")),
                    ),
                    _ => {
                        let (document, tokens) = JsonDocument::parse_with_tokens(source.clone());
                        let error = JsonParseError::from_document(&document, None);
                        JsonSnapshot::completed(
                            Arc::new(JsonSourceIndex::from_tokens_with_source(source, tokens)),
                            Arc::new(document),
                            error,
                        )
                    }
                };
                DocumentPayload::Json(Arc::new(snapshot))
            }
            // Extension languages are chosen by the analysis' registry.
            Language::Extension => DocumentPayload::Other,
            Language::Molang => DocumentPayload::Molang(ParsedState::Complete(Arc::new(
                salp_molang::parse_shared(source.clone()),
            ))),
            Language::Lang => DocumentPayload::Lang(ParsedState::Complete(match parsed {
                Some(SharedAnalysis::Lang(parsed)) => parsed,
                _ => Arc::new(salp_bedrock::LangDocument::parse(source.clone())),
            })),
            Language::Mcfunction => {
                DocumentPayload::Mcfunction(ParsedState::Complete(match parsed {
                    Some(SharedAnalysis::Mcfunction(parsed)) => parsed,
                    _ => Arc::new(CommandDocument::parse(source.clone())),
                }))
            }
            Language::Script => {
                DocumentPayload::Script(Arc::new(ScriptCommands::new(uri, language_id)))
            }
            Language::Other => DocumentPayload::Other,
        };
        Self::with_payload(version, source.clone(), line_index, payload)
    }

    /// Build only immediate position/classification and tolerant JSON indexing.
    /// Parser/schema work remains deferred so text changes stay responsive.
    pub fn lightweight(version: i32, language_id: &str, uri: &str, source: &str) -> Self {
        Self::lightweight_after_change(
            version,
            language_id,
            uri,
            Arc::from(source),
            LineIndex::new(source),
            None,
        )
    }

    pub(crate) fn lightweight_after_change(
        version: i32,
        language_id: &str,
        uri: &str,
        source: impl Into<salp_revision::Revision>,
        line_index: LineIndex,
        json_index: Option<JsonSourceIndex>,
    ) -> Self {
        let source = source.into();
        let payload = match Language::detect(uri, language_id) {
            Language::Json => DocumentPayload::Json(Arc::new(JsonSnapshot::new(
                Arc::new(json_index.unwrap_or_else(|| JsonSourceIndex::lazy(source.clone()))),
                JsonAnalysis::Deferred,
            ))),
            // Extension languages are chosen by the analysis' registry.
            Language::Extension => DocumentPayload::Other,
            Language::Molang => DocumentPayload::Molang(ParsedState::Deferred),
            Language::Lang => DocumentPayload::Lang(ParsedState::Deferred),
            Language::Mcfunction => DocumentPayload::Mcfunction(ParsedState::Deferred),
            Language::Script => {
                DocumentPayload::Script(Arc::new(ScriptCommands::new(uri, language_id)))
            }
            Language::Other => DocumentPayload::Other,
        };
        Self::with_payload(version, source, line_index, payload)
    }

    fn with_payload(
        version: i32,
        source: impl Into<salp_revision::Revision>,
        line_index: LineIndex,
        payload: DocumentPayload,
    ) -> Self {
        Self {
            version,
            source: source.into(),
            payload,
            line_index,
            feature_cache: Arc::new(LazyLock::new(DocumentFeatureCache::default)),
        }
    }

    pub fn language(&self) -> Language {
        match &self.payload {
            DocumentPayload::Json(_) => Language::Json,
            DocumentPayload::Projected(_) => Language::Extension,
            DocumentPayload::Molang(_) => Language::Molang,
            DocumentPayload::Lang(_) => Language::Lang,
            DocumentPayload::Mcfunction(_) => Language::Mcfunction,
            DocumentPayload::Script(_) => Language::Script,
            DocumentPayload::Other => Language::Other,
        }
    }

    /// A document of an extension language. `previous` is the projection of
    /// the revision before, for scalar-edit reuse.
    pub(crate) fn extension(
        version: i32,
        source: salp_revision::Revision,
        line_index: LineIndex,
        language: Arc<LanguageDefinition>,
        previous: Option<Arc<ProjectedDocument>>,
    ) -> Self {
        let payload = DocumentPayload::Projected(Arc::new(ProjectionSnapshot::new(
            language,
            source.clone(),
            previous,
        )));
        Self::with_payload(version, source, line_index, payload)
    }

    /// The definition of an extension language's document.
    pub(crate) fn extension_language(&self) -> Option<&Arc<LanguageDefinition>> {
        match &self.payload {
            DocumentPayload::Projected(projected) => Some(&projected.language),
            _ => None,
        }
    }

    /// The newest projection this revision can hand to the next one: its
    /// own, or else while it is unparsed the one it would have reused, so
    /// bursts of edits that cancel every parse still reuse nodes. Only
    /// `language`'s projections are offered: another parser's nodes are not
    /// this one's.
    pub(crate) fn cached_projection(
        &self,
        language: &Arc<LanguageDefinition>,
    ) -> Option<Arc<ProjectedDocument>> {
        match &self.payload {
            DocumentPayload::Projected(projected) if Arc::ptr_eq(&projected.language, language) => {
                match projected.parsed.get() {
                    Some(parsed) => parsed.as_ref().ok().cloned(),
                    // A parse in progress holds the lock; skip, don't wait.
                    None => projected.previous.try_lock().ok()?.clone(),
                }
            }
            _ => None,
        }
    }
    pub(crate) fn prepare_projection(&self, cancelled: &Arc<AtomicBool>) -> bool {
        match &self.payload {
            DocumentPayload::Projected(projected) => {
                projected.parse_cancellable(Some(cancelled)).is_some()
            }
            _ => true,
        }
    }

    pub(crate) fn projected(&self) -> Option<&Arc<ProjectedDocument>> {
        match &self.payload {
            DocumentPayload::Projected(projected) => projected.parsed().as_ref().ok(),
            _ => None,
        }
    }
    pub(crate) fn projection_error(&self) -> Option<&str> {
        match &self.payload {
            DocumentPayload::Projected(projected) => {
                projected.parsed().as_ref().err().map(String::as_str)
            }
            _ => None,
        }
    }

    fn json(&self) -> Option<&JsonSnapshot> {
        match &self.payload {
            DocumentPayload::Json(json) => Some(json),
            _ => None,
        }
    }
    fn json_mut(&mut self) -> Option<&mut JsonSnapshot> {
        match &mut self.payload {
            DocumentPayload::Json(json) => Some(Arc::make_mut(json)),
            _ => None,
        }
    }
    pub(crate) fn json_index(&self) -> Option<&JsonSourceIndex> {
        self.json().map(|json| json.index.as_ref())
    }
    pub(crate) fn validation_cache(
        &self,
    ) -> Option<&Mutex<Option<salp_bedrock_catalog::CachedValidationResult>>> {
        self.json().map(|json| &json.cache.validation_result)
    }
    pub(crate) fn json_tokens(&self) -> Option<&salp_json::JsonTokens> {
        self.json_index().map(JsonSourceIndex::tokens)
    }
    /// The strict parsed document. Prefer it over [`Self::json_value`].
    pub(crate) fn json_document(&self) -> Option<&Arc<JsonDocument>> {
        match &self.json()?.analysis {
            JsonAnalysis::Complete(Ok(document)) => Some(document),
            _ => None,
        }
    }

    /// Root of the strict parsed document.
    pub(crate) fn json_root(&self) -> Option<salp_json::JsonNode<'_>> {
        self.json_document()?.root()
    }

    pub(crate) fn json_error(&self) -> Option<&JsonParseError> {
        match &self.json()?.analysis {
            JsonAnalysis::Complete(Err(error)) => Some(error),
            _ => None,
        }
    }
    pub(crate) fn molang(&self) -> Option<&Arc<MolangParsed>> {
        match &self.payload {
            DocumentPayload::Molang(parsed) => parsed.parsed(),
            _ => None,
        }
    }
    pub(crate) fn lang(&self) -> Option<&Arc<LangDocument>> {
        match &self.payload {
            DocumentPayload::Lang(parsed) => parsed.parsed(),
            _ => None,
        }
    }
    pub(crate) fn mcfunction_index(&self) -> Option<&Arc<CommandDocument>> {
        match &self.payload {
            DocumentPayload::Mcfunction(parsed) => parsed.parsed(),
            _ => None,
        }
    }
    pub(crate) fn embedded_molang(&self) -> &[ParsedEmbeddedMolang] {
        let Some(json) = self.json() else {
            return &[];
        };
        if json.embedded_molang_scanned {
            return &json.embedded_molang;
        }
        self.pending_embedded()
            .map_or(&json.embedded_molang, |pending| &pending.molang)
    }

    /// Commands and Molang a snapshot finds on first read.
    fn pending_embedded(&self) -> Option<&PendingEmbedded> {
        let embedded = &self.json()?.embedded_mcfunction;
        let languages = embedded.languages.as_ref()?;
        Some(embedded.pending.get_or_init(|| {
            let found = self.find_embedded(languages, embedded.target_version);
            PendingEmbedded {
                commands: found.mcfunction.into(),
                molang: found.molang.into(),
            }
        }))
    }
    /// Embedded Molang when the document was scanned for it, even if none was found.
    pub(crate) fn scanned_embedded_molang(&self) -> Option<&[ParsedEmbeddedMolang]> {
        self.json()
            .filter(|json| json.embedded_molang_scanned)
            .map(|json| json.embedded_molang.as_ref())
    }
    pub(crate) fn embedded_mcfunction(&self) -> &[ParsedEmbeddedMcfunction] {
        match &self.payload {
            DocumentPayload::Script(commands) => commands.get(&self.source),
            _ => match self
                .json()
                .and_then(|json| json.embedded_mcfunction.found.as_ref())
            {
                Some(found) => found,
                None => self
                    .pending_embedded()
                    .map_or(&[], |pending| &pending.commands),
            },
        }
    }

    /// Whether an embedded command or Molang string can hold `offset`: they
    /// live only in string values, and for deferred JSON snapshots only at
    /// paths matched by the file definition's embedded-language automaton.
    pub(crate) fn may_embed_at(&self, offset: usize) -> bool {
        let Some(index) = self.json_index() else {
            return true;
        };
        if !index.in_value_string_at_offset(self.source.len(), offset) {
            return false;
        }
        let Some(json) = self.json() else {
            return true;
        };
        if let Some(found) = json.embedded_mcfunction.found.as_ref() {
            return !found.is_empty()
                || !json.embedded_molang_scanned
                || !json.embedded_molang.is_empty();
        }
        if let Some(pending) = json.embedded_mcfunction.pending.get() {
            return !pending.commands.is_empty() || !pending.molang.is_empty();
        }
        if json.embedded_molang_scanned && !json.embedded_molang.is_empty() {
            return true;
        }
        let Some(languages) = json.embedded_mcfunction.languages.as_ref() else {
            return false;
        };
        let Some(path) = index.value_path_at_offset(&self.source, offset) else {
            return true;
        };
        let automaton = languages.automaton();
        let mut state = automaton.root();
        for segment in &path {
            state = match segment {
                salp_json::JsonPathSegment::Property(key) => automaton.key(state, key),
                salp_json::JsonPathSegment::ArrayIndex(index) => automaton.index(state, *index),
            };
            if state.is_dead() {
                return false;
            }
        }
        state.is_hit()
    }

    /// The embedded commands a request at `offset` can be in: every command
    /// when it is in a string value, otherwise none, without finding them.
    pub(crate) fn embedded_mcfunction_at(&self, offset: usize) -> &[ParsedEmbeddedMcfunction] {
        if self.may_embed_at(offset) {
            self.embedded_mcfunction()
        } else {
            &[]
        }
    }

    /// Whether `offset` is in a command inside another language.
    pub(crate) fn is_in_embedded_command(&self, offset: usize) -> bool {
        let mut commands = self.embedded_mcfunction_at(offset).iter();
        commands.any(|entry| entry.embedded.contains_host_offset(offset))
    }

    /// A script's commands, shared; empty for every other language.
    pub(crate) fn embedded_mcfunction_shared(&self) -> Arc<[ParsedEmbeddedMcfunction]> {
        match &self.payload {
            DocumentPayload::Script(commands) => Arc::clone(commands.get(&self.source)),
            _ => Arc::default(),
        }
    }

    pub(crate) fn script_path(&self) -> Option<&str> {
        match &self.payload {
            DocumentPayload::Script(script) => Some(&script.path),
            _ => None,
        }
    }

    pub fn schema_context(&self) -> Option<&str> {
        self.json()?.schema_context.as_deref()
    }

    pub(crate) fn position_to_offset(&self, source: &str, position: Position) -> usize {
        self.line_index.offset(source.len(), position)
    }

    /// Find the embedded Molang and commands of the parsed document in one
    /// walk. Without a parse (mid-typing), commands are found in the text.
    pub(crate) fn with_embedded(
        mut self,
        definition: Option<&str>,
        languages: Option<&salp_bedrock_catalog::EmbeddedLanguages>,
        target_version: Option<salp_molang::MolangVersion>,
        parse: ParseMolang<'_>,
        analyze: &dyn Fn(salp_json::NodeId, &str) -> Arc<CommandDocument>,
    ) -> Self {
        let Some(languages) = languages.filter(|languages| !languages.is_empty()) else {
            return self;
        };
        let Some(document) = self.json_document().cloned() else {
            // Without a parse there are no nodes to key the shared `analyze`
            // by: text-found commands always get their own analysis, so they
            // can be found when first read instead.
            if let Some(json) = self.json_mut() {
                json.embedded_mcfunction =
                    EmbeddedCommands::pending(languages.clone(), target_version);
            }
            return self;
        };
        let found = scan_embedded(
            &document,
            definition,
            languages,
            target_version,
            Some(parse),
            Some(analyze),
        );
        if let Some(json) = self.json_mut() {
            json.embedded_molang = found.molang.into();
            json.embedded_molang_scanned = true;
            json.embedded_mcfunction = EmbeddedCommands::found(found.mcfunction);
        }
        self
    }

    /// Built once per snapshot: a deferred snapshot has no retained index, so
    /// rebuilding it per request would re-tokenize the whole document.
    pub(crate) fn standalone_command(&self) -> &ParsedEmbeddedMcfunction {
        self.feature_cache.standalone_command.get_or_init(|| {
            ParsedEmbeddedMcfunction::standalone_with_index(
                self.mcfunction_index()
                    .cloned()
                    .unwrap_or_else(|| Arc::new(CommandDocument::parse(self.source.clone()))),
            )
        })
    }

    pub(crate) fn set_editor_definition(
        &mut self,
        catalog: Option<&BedrockCatalog>,
        definition: Option<&'static str>,
        target_version: Option<salp_molang::MolangVersion>,
    ) {
        if self.schema_context() != definition
            || self
                .json()
                .is_some_and(|json| json.embedded_mcfunction.target_version != target_version)
        {
            self.reset_editor_definition(catalog, definition, target_version);
        }
    }

    /// [`Self::set_editor_definition`] after the catalog changed: the
    /// definition may be the same while its embedded languages are not.
    pub(crate) fn reset_editor_definition(
        &mut self,
        catalog: Option<&BedrockCatalog>,
        definition: Option<&'static str>,
        target_version: Option<salp_molang::MolangVersion>,
    ) {
        let Some(json) = self.json_mut() else {
            return;
        };
        json.schema_context = definition.map(Cow::Borrowed);
        json.embedded_molang = Arc::default();
        json.embedded_molang_scanned = false;
        json.cache = Arc::new(LazyLock::new(JsonFeatureCache::default));
        let languages = catalog
            .zip(definition)
            .and_then(|(catalog, definition)| catalog.embedded_languages(definition).ok());
        json.embedded_mcfunction = languages
            .filter(|languages| !languages.is_empty())
            .map_or_else(EmbeddedCommands::default, |languages| {
                EmbeddedCommands::pending(languages, target_version)
            });
    }

    /// The commands and Molang `languages` finds in this snapshot: in its
    /// parse when it has one, otherwise in the text (mid-typing), with
    /// analyses of their own instead of the shared, database-keyed ones.
    fn find_embedded(
        &self,
        languages: &salp_bedrock_catalog::EmbeddedLanguages,
        target_version: Option<salp_molang::MolangVersion>,
    ) -> EmbeddedStrings {
        let parse = |decoded: &str, version: Option<salp_molang::MolangVersion>| {
            Arc::new(match version {
                Some(version) => salp_molang::parse_with_version(decoded, version),
                None => parse_molang(decoded),
            })
        };
        let analyze =
            |_: Option<salp_json::NodeId>, source: &str| Arc::new(CommandDocument::new(source));
        let definition = self.schema_context();
        if let Some(document) = self.json_document() {
            return scan_embedded(
                document,
                definition,
                languages,
                target_version,
                Some(&parse),
                Some(&|node, source| analyze(Some(node), source)),
            );
        }
        let document_version = effective_document_molang_version(
            definition,
            salp_molang::scan_jsonc_strings(&self.source, &["/format_version".into()])
                .into_iter()
                .next()
                .and_then(|entry| {
                    salp_molang::MolangVersion::from_engine_version_str(&entry.decoded)
                }),
        );
        let automaton = languages.automaton();
        let hosts =
            salp_molang::scan_jsonc_strings_with_automaton(&self.source, &automaton, |_, _| true)
                .into_iter()
                .map(|(rule, host)| (rule, host, None));
        collect_embedded(
            languages,
            hosts,
            document_version,
            target_version,
            Some(&parse),
            Some(&analyze),
        )
    }

    pub(crate) fn cached_symbols(&self) -> &[DocumentSymbol] {
        self.feature_cache
            .symbols
            .get_or_init(|| match self.language() {
                Language::Extension => crate::features::projected::symbols(self),
                Language::Json => json_symbols_with_index(
                    &self.source,
                    self.json_tokens().map(|t| t.absolute()).as_deref(),
                    &self.line_index,
                ),
                Language::Lang => self
                    .lang()
                    .map(AsRef::as_ref)
                    .map_or_else(Vec::new, |parsed| {
                        lang::document_symbols_parsed(&self.source, parsed, &self.line_index)
                    }),
                Language::Mcfunction => {
                    self.mcfunction_index()
                        .map(AsRef::as_ref)
                        .map_or_else(Vec::new, |index| {
                            index.document_symbols_with_positions(|offset| {
                                self.line_index.position(&self.source, offset)
                            })
                        })
                }
                Language::Molang | Language::Script | Language::Other => Vec::new(),
            })
            .as_slice()
    }

    pub(crate) fn cached_folding_ranges(&self) -> &[FoldingRange] {
        self.feature_cache
            .folding_ranges
            .get_or_init(|| match self.language() {
                Language::Extension => crate::features::projected::folding(self),
                Language::Json => json_folding_ranges_with_index(
                    &self.source,
                    self.json_tokens().map(|t| t.absolute()).as_deref(),
                    &self.line_index,
                ),
                Language::Lang => self
                    .lang()
                    .map(AsRef::as_ref)
                    .map_or_else(Vec::new, |parsed| {
                        lang::folding_ranges_parsed(&self.source, parsed, &self.line_index)
                    }),
                Language::Mcfunction => self
                    .mcfunction_index()
                    .map(AsRef::as_ref)
                    .map_or_else(Vec::new, CommandDocument::folding_ranges),
                Language::Molang | Language::Script | Language::Other => Vec::new(),
            })
            .as_slice()
    }

    pub(crate) fn cached_document_links(&self, uri: &str) -> Vec<DocumentLink> {
        self.feature_cache
            .document_links
            .get_or_init(|| {
                json_document_links_with_index(
                    uri,
                    &self.source,
                    self.json_index(),
                    &self.line_index,
                )
            })
            .clone()
    }

    /// The already-parsed JSON document of this snapshot, if any, without
    /// triggering a new parse. Used to carry a deferred revision's shared
    /// parse forward as the splice base for the next edit.
    pub(crate) fn cached_json_document(&self) -> Option<&Arc<JsonDocument>> {
        if let Some(document) = self.json_document() {
            return Some(document);
        }
        match self.json()?.cache.value.get()?.as_ref()? {
            JsonContext::Document(document) | JsonContext::Recovered(document) => Some(document),
        }
    }

    /// This version's document: the strict one of a completed analysis, or
    /// a parse of the text, recovering while it is being typed, made on
    /// first use and shared by every reader of this version.
    pub(crate) fn json_instance_for_completion(&self) -> Option<JsonInstance<'_>> {
        let json = self.json()?;
        if let Some(document) = self.json_document() {
            return document.root().map(JsonInstance::Node);
        }
        self.parsed_json_context(json)?.instance()
    }

    /// A parse of this snapshot's text, recovering when it is malformed;
    /// parsed once and shared by every reader.
    fn parsed_json_context<'s>(&'s self, json: &'s JsonSnapshot) -> Option<&'s JsonContext> {
        json.cache
            .value
            .get_or_init(|| {
                let document = JsonDocument::parse(self.source.clone());
                Some(JsonContext::new(Arc::new(document)))
            })
            .as_ref()
    }

    /// The JSON Pointer of the string value at `offset`, from this version's
    /// document, which the project index also reads.
    pub(crate) fn string_value_pointer_at(&self, offset: usize) -> Option<String> {
        self.json_document_of(&self.source)?
            .string_value_pointer_at(offset)
    }

    /// The document this snapshot parsed from exactly `source` (the same
    /// text), recovering when it is malformed, so editor views read the
    /// structure their values have. `None` when `source` is another text.
    pub(crate) fn json_document_of(&self, source: &str) -> Option<&JsonDocument> {
        if !same_text(&self.source, source) {
            return None;
        }
        if let Some(document) = self.json_document() {
            return Some(document);
        }
        match self.parsed_json_context(self.json()?)? {
            JsonContext::Document(document) | JsonContext::Recovered(document) => Some(document),
        }
    }

    /// The comments the parser of `source`, a file of `language`, kept.
    pub(crate) fn trivia(&self, language: Language, source: &str) -> Option<&salp_syntax::Trivia> {
        match language {
            Language::Json => self.json_document_of(source).map(JsonDocument::trivia),
            Language::Lang => self.lang().map(|lang| lang.trivia()),
            _ => None,
        }
    }

    pub(crate) fn format_text(&self, tab_size: usize, insert_spaces: bool) -> String {
        if let Language::Mcfunction = self.language() {
            return self
                .mcfunction_index()
                .map(AsRef::as_ref)
                .map_or_else(|| self.source.to_string(), CommandDocument::formatted);
        }
        if let DocumentPayload::Script(script) = &self.payload {
            return crate::formatting::format_script(
                &script.path,
                &self.source,
                tab_size,
                insert_spaces,
            )
            .unwrap_or_else(|_| self.source.to_string());
        }
        let tokens = self.json_tokens();
        if let (Some(tokens), Some(doc)) = (tokens, self.json_document_of(&self.source)) {
            if doc.is_tolerant() {
                return crate::formatting::format_json(
                    doc,
                    tokens.absolute(),
                    salp_bedrock_catalog::BedrockCatalog::formatting_languages(
                        "",
                        doc.root(),
                        self.schema_context(),
                    ),
                    tab_size,
                    insert_spaces,
                );
            }
        }
        format_document_text(
            &self.source,
            tokens.map(|t| t.absolute()).as_deref(),
            tab_size,
            insert_spaces,
        )
    }
}

/// Parses an embedded Molang expression with an optional explicit version.
pub(crate) type ParseMolang<'a> =
    &'a dyn Fn(&str, Option<salp_molang::MolangVersion>) -> Arc<MolangParsed>;
/// Analyzes the command in a string node of the document.
pub(crate) type AnalyzeCommand<'a> = &'a dyn Fn(salp_json::NodeId, &str) -> Arc<CommandDocument>;
/// [`AnalyzeCommand`] for hosts that may lack a parse node (found in text).
type AnalyzeHost<'a> = &'a dyn Fn(Option<salp_json::NodeId>, &str) -> Arc<CommandDocument>;

/// `text` as the contents of a literal in `quote`s.
pub(crate) fn escaped_script_string(text: &str, quote: u8) -> String {
    let quote = quote as char;
    let mut out = String::with_capacity(text.len());
    let mut rest = text.chars().peekable();
    while let Some(ch) = rest.next() {
        if matches!(ch, '\n' | '\r') {
            out.push_str(if ch == '\n' { "\\n" } else { "\\r" });
            continue;
        }
        if ch == '\\' || ch == quote || quote == '`' && ch == '$' && rest.peek() == Some(&'{') {
            out.push('\\');
        }
        out.push(ch);
    }
    out
}

/// The command strings a script embeds, as the `script` file definition
/// declares them.
pub(crate) fn script_commands(path: &str, source: &str) -> Vec<ParsedEmbeddedMcfunction> {
    salp_bedrock::script_command_literals(path, source)
        .into_iter()
        .filter_map(|literal| {
            ParsedEmbeddedMcfunction::from_script_literal(
                source,
                literal.range,
                literal.value,
                literal.quote,
                literal.leading_slash,
                &|command| Arc::new(CommandDocument::new(command)),
            )
        })
        .collect()
}

/// What one walk of a document found.
#[derive(Default)]
pub(crate) struct EmbeddedStrings {
    pub(crate) molang: Vec<ParsedEmbeddedMolang>,
    pub(crate) mcfunction: Vec<ParsedEmbeddedMcfunction>,
}

/// Extract the [`salp_molang::MolangVersion`] implied by a JSON document's root
/// `"format_version"` property, if present and valid.
pub(crate) fn document_molang_version(
    document: &JsonDocument,
) -> Option<salp_molang::MolangVersion> {
    document
        .root()?
        .get("format_version")?
        .as_str()
        .and_then(salp_molang::MolangVersion::from_engine_version_str)
}

/// File definitions whose JSON `"format_version"` stays at `"1.8.0"` or
/// `"1.10.0"` in modern Bedrock packs while Molang follows the pack's
/// `min_engine_version` / project `target_version`.
fn uses_legacy_frozen_format_version(definition: Option<&str>) -> bool {
    matches!(
        definition,
        Some(
            "clientEntity"
                | "attachable"
                | "clientAnimation"
                | "clientAnimationController"
                | "renderController"
                | "particle"
                | "animation"
                | "animationController"
        )
    )
}

fn effective_document_molang_version(
    definition: Option<&str>,
    document_version: Option<salp_molang::MolangVersion>,
) -> Option<salp_molang::MolangVersion> {
    match document_version {
        Some(salp_molang::MolangVersion::V0) if uses_legacy_frozen_format_version(definition) => {
            None
        }
        other => other,
    }
}

/// Derive the effective [`salp_molang::MolangVersion`] for an embedded Molang
/// expression:
/// 1. Explicit versioned object `{"expression": "...", "version": N}`, else
/// 2. Document root `"format_version"` (ignoring legacy `1.8.0`/`1.10.0`
///    headers on resource-pack and animation file types), else
/// 3. Project `target_version`, else
/// 4. `None` (`MolangVersion::LATEST` without an explicit cap).
fn effective_molang_version(
    object_version: Option<i16>,
    document_version: Option<salp_molang::MolangVersion>,
    target_version: Option<salp_molang::MolangVersion>,
) -> Option<salp_molang::MolangVersion> {
    object_version
        .map(salp_molang::MolangVersion::from_raw)
        .or(document_version)
        .or(target_version)
}

/// The embedded Molang (when `parse` is given) and commands (when `analyze`
/// is) of a parsed document, found in one walk of it, each in source order.
/// Only strings a rule matches and activates are decoded or parsed.
pub(crate) fn scan_embedded(
    document: &JsonDocument,
    definition: Option<&str>,
    languages: &salp_bedrock_catalog::EmbeddedLanguages,
    target_version: Option<salp_molang::MolangVersion>,
    parse: Option<ParseMolang<'_>>,
    analyze: Option<AnalyzeCommand<'_>>,
) -> EmbeddedStrings {
    let mut hosts = Vec::new();
    languages.automaton().walk(document, |hit| {
        let wanted = match languages.rule(hit.rule) {
            EmbeddedRule::Molang { .. } => parse.is_some(),
            EmbeddedRule::Mcfunction { .. } => analyze.is_some(),
        };
        if !wanted {
            return;
        }
        if let Some(host) = salp_molang::EmbeddedMolang::from_match(&hit) {
            hosts.push((hit.rule, host, Some(hit.node.id())));
        }
    });
    let document_version = parse.and_then(|_| {
        effective_document_molang_version(definition, document_molang_version(document))
    });
    let analyze = analyze.map(|analyze| {
        move |node: Option<salp_json::NodeId>, command: &str| match node {
            Some(node) => analyze(node, command),
            None => Arc::new(CommandDocument::new(command)),
        }
    });
    collect_embedded(
        languages,
        hosts,
        document_version,
        target_version,
        parse,
        analyze
            .as_ref()
            .map(|analyze| analyze as &dyn Fn(_, &str) -> _),
    )
}

/// The embedded Molang and commands among `hosts` (string hosts with their
/// matched rule and, from a parse, their node), under one set of rules for
/// a parse walk and a text scan: activation, and scripts whose context joins
/// sibling array elements activating as one joined script.
fn collect_embedded(
    languages: &salp_bedrock_catalog::EmbeddedLanguages,
    hosts: impl IntoIterator<
        Item = (
            salp_json::PointerRule,
            salp_molang::EmbeddedMolang,
            Option<salp_json::NodeId>,
        ),
    >,
    document_version: Option<salp_molang::MolangVersion>,
    target_version: Option<salp_molang::MolangVersion>,
    parse: Option<ParseMolang<'_>>,
    analyze: Option<AnalyzeHost<'_>>,
) -> EmbeddedStrings {
    let mut found = EmbeddedStrings::default();
    let mut joined: Vec<(salp_json::PointerRule, Vec<salp_molang::EmbeddedMolang>)> = Vec::new();
    for (rule, host, node) in hosts {
        match languages.rule(rule) {
            EmbeddedRule::Molang { context, .. } if context.join_array => {
                match joined.iter_mut().find(|(joined, _)| *joined == rule) {
                    Some((_, group)) => group.push(host),
                    None => joined.push((rule, vec![host])),
                }
            }
            EmbeddedRule::Molang {
                context,
                activation,
            } => {
                if let Some(parse) = parse.filter(|_| activation.matches(&host.decoded)) {
                    let version =
                        effective_molang_version(host.version, document_version, target_version);
                    found.molang.push(ParsedEmbeddedMolang {
                        context: Arc::clone(context),
                        parsed: parse(&host.decoded, version),
                        embedded: host,
                    });
                }
            }
            EmbeddedRule::Mcfunction {
                leading_slash,
                activation,
            } => {
                if let Some(analyze) = analyze.filter(|_| activation.matches(&host.decoded)) {
                    found.mcfunction.push(ParsedEmbeddedMcfunction::from_host(
                        host,
                        *leading_slash,
                        &|_, command| analyze(node, command),
                    ));
                }
            }
        }
    }
    if let Some(parse) = parse {
        for (rule, group) in joined {
            let EmbeddedRule::Molang {
                context,
                activation,
            } = languages.rule(rule)
            else {
                continue;
            };
            for embedded in salp_molang::EmbeddedMolang::join_arrays(group) {
                if activation.matches(&embedded.decoded) {
                    let version = effective_molang_version(
                        embedded.version,
                        document_version,
                        target_version,
                    );
                    found.molang.push(ParsedEmbeddedMolang {
                        context: Arc::clone(context),
                        parsed: parse(&embedded.decoded, version),
                        embedded,
                    });
                }
            }
        }
    }
    found
        .molang
        .sort_by_key(|entry| entry.embedded.source_span.start);
    found
        .mcfunction
        .sort_by_key(|entry| entry.embedded.source_span().start);
    found
}

/// Embedded Molang of a parsed JSON document: string nodes of the shared
/// parse matched by the catalog's pointers, each expression parsed through
/// `parse` (the content-keyed [`crate::queries::embedded_molang`] query where
/// a database is at hand), so unchanged strings are not parsed again.
pub(crate) fn scan_embedded_molang(
    document: &JsonDocument,
    definition: Option<&str>,
    languages: &salp_bedrock_catalog::EmbeddedLanguages,
    target_version: Option<salp_molang::MolangVersion>,
    parse: ParseMolang<'_>,
) -> Vec<ParsedEmbeddedMolang> {
    scan_embedded(
        document,
        definition,
        languages,
        target_version,
        Some(parse),
        None,
    )
    .molang
}

fn shared_analysis(
    db: &crate::queries::SalpDatabase,
    file: crate::queries::SourceFile,
    language: Language,
) -> Option<SharedAnalysis> {
    match language {
        Language::Json => Some(SharedAnalysis::Json(
            crate::queries::parsed_document(db, file).clone(),
        )),
        Language::Lang => Some(SharedAnalysis::Lang(Arc::clone(
            crate::queries::lang_analysis(db, file),
        ))),
        Language::Mcfunction => Some(SharedAnalysis::Mcfunction(Arc::clone(
            crate::queries::mcfunction_analysis(db, file),
        ))),
        // An open document's versions share their own parse, and nothing else
        // reads one.
        Language::Molang | Language::Extension | Language::Script | Language::Other => None,
    }
}

/// The shared parses of the commands embedded in the file's shared parse.
fn file_commands(
    db: &crate::queries::SalpDatabase,
    workspace: Option<crate::queries::ProjectWorkspaceInput>,
    file: crate::queries::SourceFile,
) -> Option<Arc<salp_bedrock::index_queries::EmbeddedCommands>> {
    let definition = crate::queries::file_definition(db, workspace, file)?;
    Some(crate::queries::embedded_commands(db, file, definition))
}

/// The shared parse of the command in string `node`, when it is `source`.
fn command_at(
    commands: Option<&salp_bedrock::index_queries::EmbeddedCommands>,
    node: salp_json::NodeId,
    source: &str,
) -> Arc<CommandDocument> {
    commands
        .and_then(|commands| commands.at_node(node))
        .filter(|document| document.source() == source)
        .cloned()
        .unwrap_or_else(|| Arc::new(CommandDocument::new(source)))
}

/// Closed files need one completed snapshot, without an edit-time scan or a
/// second owned copy of the source. The caller holds the matching database view.
pub(crate) fn project_diagnostic_snapshot(
    uri: &str,
    source: &salp_revision::Revision,
    bedrock: &Option<BedrockCatalog>,
    db: &crate::queries::SalpDatabase,
    input: DocumentInput,
) -> DocumentSnapshot {
    let file = input.file;
    let parsed = shared_analysis(db, file, Language::detect(uri, ""));
    let commands = LazyCell::new(|| file_commands(db, input.workspace, file));
    let analyze =
        |node: salp_json::NodeId, source: &str| command_at(commands.as_deref(), node, source);
    let target_version = input
        .workspace
        .and_then(|workspace| workspace.target_version(db).as_deref())
        .and_then(salp_molang::MolangVersion::from_engine_version_str);
    let parses = crate::queries::EmbeddedParses::after(&[]);
    let molang =
        |decoded: &str, version: Option<salp_molang::MolangVersion>| parses.parse(decoded, version);
    complete_snapshot(
        0,
        "",
        uri,
        source,
        LineIndex::new(source),
        bedrock,
        parsed,
        |_, _| input.definition(db).map(Cow::Borrowed),
        target_version,
        &analyze,
        &molang,
    )
}

/// Navigation reuses source-version-bound syntax, positions and Molang scripts.
/// It does not prepare command analysis or other unrelated editor features.
pub(crate) fn project_molang_navigation_snapshot(
    uri: &str,
    bedrock: &Option<BedrockCatalog>,
    db: &crate::queries::SalpDatabase,
    input: DocumentInput,
) -> DocumentSnapshot {
    let file = input.file;
    let parsed = crate::queries::parsed_document(db, file).clone();
    let source = parsed.document.revision().clone();
    let mut snapshot = DocumentSnapshot::new_with_parsed(
        0,
        "json",
        uri,
        &source,
        LineIndex::new(&source),
        Some(SharedAnalysis::Json(parsed.clone())),
    );
    if let Some((definition, languages)) = bedrock.as_ref().and_then(|catalog| {
        let definition = input.definition(db)?;
        let languages = catalog.embedded_languages(definition).ok()?;
        Some((Cow::Borrowed(definition), languages))
    }) {
        let target_version = input
            .workspace
            .and_then(|workspace| workspace.target_version(db).as_deref())
            .and_then(salp_molang::MolangVersion::from_engine_version_str);
        let parses = crate::queries::EmbeddedParses::after(&[]);
        let entries = scan_embedded_molang(
            &parsed.document,
            Some(definition.as_ref()),
            &languages,
            target_version,
            &|decoded, version| parses.parse(decoded, version),
        );
        let json = snapshot.json_mut().expect("JSON navigation snapshot");
        json.schema_context = Some(definition);
        json.embedded_molang = entries.into();
        json.embedded_molang_scanned = true;
    }
    snapshot
}

#[allow(clippy::too_many_arguments)]
fn complete_snapshot(
    version: i32,
    language_id: &str,
    uri: &str,
    source: &salp_revision::Revision,
    line_index: LineIndex,
    bedrock: &Option<BedrockCatalog>,
    parsed: Option<SharedAnalysis>,
    classify: impl FnOnce(&BedrockCatalog, &DocumentSnapshot) -> Option<Cow<'static, str>>,
    target_version: Option<salp_molang::MolangVersion>,
    analyze: &dyn Fn(salp_json::NodeId, &str) -> Arc<CommandDocument>,
    molang: ParseMolang<'_>,
) -> DocumentSnapshot {
    let mut snapshot =
        DocumentSnapshot::new_with_parsed(version, language_id, uri, source, line_index, parsed);
    if matches!(snapshot.language(), Language::Json) {
        let definition = bedrock
            .as_ref()
            .and_then(|catalog| classify(catalog, &snapshot));
        let languages = bedrock.as_ref().and_then(|catalog| {
            let definition = definition.as_deref()?;
            catalog.embedded_languages(definition).ok()
        });
        snapshot = snapshot.with_embedded(
            definition.as_deref(),
            languages.as_ref(),
            target_version,
            molang,
            analyze,
        );
        snapshot.json_mut().expect("JSON snapshot").schema_context = definition;
    }
    snapshot
}

/// Decode a native file URI without consulting the filesystem.
pub fn file_uri_path(uri: &str) -> Option<std::path::PathBuf> {
    uri.starts_with("file://")
        .then(|| std::path::PathBuf::from(uri_path_string(uri)))
}

/// Encode a native absolute path as a file URI shared by native LSP hosts.
pub fn file_uri(path: &Path) -> String {
    let value = salp_fs::normalize_slashes(&path.to_string_lossy());
    // URIs produced by editors escape spaces and a handful of delimiters. A
    // conservative encoder keeps path separators readable and is sufficient
    // for the project-relative paths exposed by the index.
    let mut encoded = String::with_capacity(value.len());
    for byte in value.bytes() {
        if byte.is_ascii_alphanumeric() || matches!(byte, b'/' | b'.' | b'_' | b'-' | b':') {
            encoded.push(byte as char);
        } else {
            encoded.push('%');
            encoded.push_str(&format!("{byte:02X}"));
        }
    }
    if encoded.starts_with("//") {
        format!("file:{encoded}")
    } else if encoded.starts_with('/') {
        format!("file://{encoded}")
    } else {
        format!("file:///{encoded}")
    }
}

/// Whether the first component names a UNC server, and the encoded path.
pub(crate) fn file_uri_components(path: &str) -> (bool, &str) {
    let raw = path.split('/').next().unwrap_or_default();
    let decoded;
    let authority = if raw.contains('%') {
        decoded = percent_decode(raw);
        decoded.as_str()
    } else {
        raw
    };
    if authority.is_empty() || authority.eq_ignore_ascii_case("localhost") {
        // Both local authorities can carry a UNC path in place of a local path.
        let local = &path[raw.len()..];
        return match local.strip_prefix("//") {
            Some(server_path) => (true, server_path),
            None if local.is_empty() && !raw.is_empty() => (false, "/"),
            None => (false, local),
        };
    }
    (true, path)
}

pub(crate) fn uri_path_string(uri: &str) -> String {
    let path = uri.split('?').next().unwrap_or_default();
    let Some(path) = path.strip_prefix("file://") else {
        return percent_decode(path);
    };
    let (unc, path) = file_uri_components(path);
    let decoded = if unc {
        percent_decode(&format!("//{path}"))
    } else {
        percent_decode(path)
    };
    #[cfg(windows)]
    if decoded.starts_with('/')
        && decoded
            .as_bytes()
            .get(1)
            .is_some_and(u8::is_ascii_alphabetic)
        && decoded.as_bytes().get(2) == Some(&b':')
        && decoded.as_bytes().get(3) == Some(&b'/')
    {
        return decoded[1..].to_owned();
    }
    decoded
}

pub(crate) fn percent_decode(value: &str) -> String {
    let bytes = value.as_bytes();
    let mut decoded = Vec::with_capacity(bytes.len());
    let mut index = 0;
    while index < bytes.len() {
        if bytes[index] == b'%' && index + 2 < bytes.len() {
            let high = (bytes[index + 1] as char).to_digit(16);
            let low = (bytes[index + 2] as char).to_digit(16);
            if let (Some(high), Some(low)) = (high, low) {
                decoded.push((high * 16 + low) as u8);
                index += 3;
                continue;
            }
        }
        decoded.push(bytes[index]);
        index += 1;
    }
    String::from_utf8_lossy(&decoded).into_owned()
}

/// A JSON file's string values with their quoted source ranges, read from
/// the parse the caller already holds: the strict document, else its token
/// index; the source is scanned only when neither is at hand. Text is
/// borrowed unless a string has escapes.
pub(crate) fn json_string_values<'a>(
    source: &'a str,
    document: Option<&'a salp_json::JsonDocument>,
    index: Option<&JsonSourceIndex>,
) -> Vec<(std::borrow::Cow<'a, str>, std::ops::Range<usize>)> {
    if let Some(document) = document.filter(|document| document.is_strict()) {
        return document
            .string_values()
            .map(|(text, range)| (std::borrow::Cow::Borrowed(text), range))
            .collect();
    }
    let scanned;
    let index = match index {
        Some(index) => index,
        None => {
            scanned = JsonSourceIndex::scan(source);
            &scanned
        }
    };
    index
        .string_value_tokens()
        .iter()
        .filter_map(|token_index| {
            let range = index.tokens().get(*token_index)?.range.clone();
            let decoded = salp_json::decode_string_literal(source.get(range.clone())?)?;
            Some((decoded, range))
        })
        .collect()
}

pub(crate) fn byte_range_with_index(
    source: &str,
    range: std::ops::Range<usize>,
    line_index: &LineIndex,
) -> Range {
    line_index.byte_range_to_lsp(source, range)
}

pub(crate) fn is_word_byte(byte: u8) -> bool {
    byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b':' | b'.' | b'/' | b'-')
}

/// An odd run of backslashes introduces a JSON escape, not a word.
pub(crate) fn word_starts_at(language: Language, bytes: &[u8], start: usize) -> bool {
    if start == 0 {
        return true;
    }
    let previous = bytes[start - 1];
    if language == Language::Json && previous == b'\\' {
        return bytes[..start]
            .iter()
            .rev()
            .take_while(|&&byte| byte == b'\\')
            .count()
            .is_multiple_of(2);
    }
    !is_word_byte(previous)
}

/// Resolve the complete JSON string under the cursor for translation lookup.
/// Property names are excluded: only values can reference `.lang` entries.
/// A translation key used as a JSON string value at `offset`.
pub(crate) fn translation_key_at(
    snapshot: &DocumentSnapshot,
    offset: usize,
) -> Option<(String, std::ops::Range<usize>)> {
    let source = snapshot.source.as_ref();
    let range = json_string_value_range(source, offset, snapshot.json_index()?)?;
    let raw_range = range.start.saturating_sub(1)..(range.end + 1).min(source.len());
    let key = salp_json::decode_string_literal(source.get(raw_range)?)
        .map(std::borrow::Cow::into_owned)?;
    // Translation identifiers are path-like dotted names. Avoid treating
    // prose strings as lookup requests and doing project-wide work on hover.
    (!key.is_empty()
        && !key.chars().any(char::is_whitespace)
        && (key.contains('.') || key.contains(':')))
    .then_some((key, range))
}

pub(crate) fn word_at(source: &str, offset: usize) -> Option<(String, std::ops::Range<usize>)> {
    let mut cursor = offset.min(source.len());
    if cursor > 0 && !source.is_char_boundary(cursor) {
        cursor = (0..=cursor)
            .rev()
            .find(|candidate| source.is_char_boundary(*candidate))?;
    }
    if cursor == source.len() && cursor > 0 && !is_word_byte(source.as_bytes()[cursor - 1]) {
        cursor -= 1;
    }
    let bytes = source.as_bytes();
    if cursor < bytes.len() && !is_word_byte(bytes[cursor]) {
        if cursor == 0 || !is_word_byte(bytes[cursor.saturating_sub(1)]) {
            return None;
        }
        cursor -= 1;
    }
    let mut start = cursor;
    while start > 0 && is_word_byte(bytes[start - 1]) {
        start -= 1;
    }
    let mut end = cursor;
    while end < bytes.len() && is_word_byte(bytes[end]) {
        end += 1;
    }
    (start < end).then(|| (source[start..end].to_owned(), start..end))
}

pub(crate) fn word_ranges_with_index(
    language: Language,
    source: &str,
    word: &str,
    line_index: &LineIndex,
) -> Vec<Range> {
    if word.is_empty() {
        return Vec::new();
    }
    let bytes = source.as_bytes();
    let needle = word.as_bytes();
    let mut ranges = Vec::new();
    let mut cursor = 0;
    while cursor + needle.len() <= bytes.len() {
        let Some(relative) = source[cursor..].find(word) else {
            break;
        };
        let start = cursor + relative;
        let end = start + needle.len();
        let before = word_starts_at(language, bytes, start);
        let after = end == bytes.len() || !is_word_byte(bytes[end]);
        if before && after {
            ranges.push(byte_range_with_index(source, start..end, line_index));
        }
        cursor = end;
    }
    ranges
}

/// AoS token used by semantic-token unit tests. Production merge/filter stays
/// in packed SoA `u32` columns inside `semantic_tokens`.
#[derive(Debug, Clone, Copy)]
#[cfg_attr(not(test), allow(dead_code))]
pub(crate) struct AbsoluteSemanticToken {
    pub(crate) line: u32,
    pub(crate) start: u32,
    pub(crate) length: u32,
    pub(crate) token_type: u32,
    pub(crate) modifiers: u32,
}

#[cfg(test)]
mod document_cache_tests {
    use super::*;

    #[test]
    fn cancelled_yaml_preparation_can_retry_and_reuse_the_accepted_projection() {
        let yaml = || {
            let languages = crate::Languages::bundled();
            Arc::clone(
                languages
                    .detect("file:///a.yaml", "")
                    .expect("bundled YAML"),
            )
        };
        let extension = |version, source: &str, previous| {
            DocumentSnapshot::extension(
                version,
                source.into(),
                LineIndex::new(source),
                yaml(),
                previous,
            )
        };
        let snapshot = extension(1, "value: 12", None);
        let cancelled = Arc::new(AtomicBool::new(true));
        assert!(!snapshot.prepare_projection(&cancelled));
        assert!(snapshot.cached_projection(&yaml()).is_none());

        let accepted = snapshot.projected().unwrap();
        // An unparsed revision passes on the projection it would reuse.
        let pending = extension(2, "value: 13", Some(Arc::clone(accepted)));
        assert!(!pending.prepare_projection(&cancelled));
        let handed = pending.cached_projection(&yaml()).unwrap();
        assert!(Arc::ptr_eq(&handed, accepted));
        let changed = extension(3, "value: 123", Some(handed));
        assert!(changed.projected().unwrap().reused_nodes > 0);
        let number = |snapshot: &DocumentSnapshot| {
            snapshot
                .projected()
                .unwrap()
                .projection
                .document
                .root()
                .unwrap()
                .get("value")
                .unwrap()
                .as_i64()
        };
        assert_eq!(number(&snapshot), Some(12));
        assert_eq!(number(&changed), Some(123));
    }

    #[test]
    fn repeated_formatting_leaves_no_copy_in_the_document() {
        let mut analysis = crate::Analysis::try_new().unwrap();
        let uri = "file:///settings.json";
        analysis.open_document(uri.into(), "json".into(), 1, r#"{"value":1}"#.into(), true);
        let params: lsp_types::DocumentFormattingParams =
            serde_json::from_value(serde_json::json!({
                "textDocument": {"uri": uri},
                "options": {"tabSize": 2, "insertSpaces": true}
            }))
            .unwrap();
        let first = analysis.format_document(params.clone());
        assert_eq!(first.len(), 1);
        assert_eq!(first, analysis.format_document(params));
        let snapshot = analysis.document(uri).unwrap().effective_snapshot();
        assert!(LazyLock::get(&snapshot.feature_cache).is_none());
    }

    #[test]
    fn parsed_snapshots_defer_editor_caches_and_share_first_feature_lookup() {
        let snapshot = DocumentSnapshot::new(0, "json", "file:///entity.json", r#"{"value":1}"#);
        // The parsed document is ready without materializing a value.
        assert!(snapshot.json_document().is_some());
        assert!(LazyLock::get(&snapshot.feature_cache).is_none());
        assert!(LazyLock::get(&snapshot.json().unwrap().cache).is_none());
        let clone = snapshot.clone();
        assert!(!clone.cached_symbols().is_empty());
        assert_eq!(clone.cached_symbols(), snapshot.cached_symbols());
        assert!(Arc::ptr_eq(&clone.feature_cache, &snapshot.feature_cache));
        assert!(LazyLock::get(&snapshot.feature_cache).is_some());
        assert!(LazyLock::get(&snapshot.json().unwrap().cache).is_none());
        assert!(Arc::ptr_eq(
            clone.json_document().unwrap(),
            snapshot.json_document().unwrap()
        ));
    }

    #[test]
    fn native_file_uris_escape_delimiters_and_preserve_path_roots() {
        assert_eq!(
            file_uri(Path::new("/tmp/a b#?.json")),
            "file:///tmp/a%20b%23%3F.json"
        );
        assert_eq!(
            file_uri(Path::new(r"C:\pack\a b.json")),
            "file:///C:/pack/a%20b.json"
        );
        assert_eq!(
            file_uri(Path::new(r"\\server\pack\a.json")),
            "file://server/pack/a.json"
        );
    }

    #[test]
    fn native_file_uri_decoding_preserves_local_and_unc_roots() {
        for path in ["/tmp/a b#?.json", "//server/pack/a b#?.json"] {
            assert_eq!(uri_path_string(&file_uri(Path::new(path))), path);
        }
        assert_eq!(
            file_uri_path("file://server/pack/a%20b.json"),
            Some(std::path::PathBuf::from("//server/pack/a b.json"))
        );
        assert_eq!(
            uri_path_string("file://LOCALHOST/tmp/a%20b.json"),
            "/tmp/a b.json"
        );
        assert_eq!(uri_path_string("file:///salp/workspace"), "/salp/workspace");
        assert_eq!(
            uri_path_string("file:////server/pack/a.json"),
            "//server/pack/a.json"
        );
        assert_eq!(uri_path_string("file://server/a.json"), "//server/a.json");
        assert_eq!(uri_path_string("file://localhost"), "/");
        assert_eq!(
            uri_path_string("salp://workspace/a%20b.json"),
            "salp://workspace/a b.json"
        );
        assert_eq!(uri_path_string("file://C:/pack/a.json"), "//C:/pack/a.json");
    }

    #[test]
    fn text_worker_snapshots_share_analysis_and_reject_a_different_source_version() {
        let mut db = crate::queries::SalpDatabase::default();
        for (language, path, source) in [
            ("mcfunction", "main.mcfunction", "function demo/start\n"),
            ("lang", "en_US.lang", "action.real=Use\n"),
        ] {
            let uri = format!("file:///{path}");
            let file =
                crate::queries::SourceFile::new(db.write(), path.into(), source.into(), false);
            let document = Document::new(
                uri.clone(),
                language.into(),
                1,
                DocumentSnapshot::lightweight(1, language, &uri, source),
            );
            let snapshot = document.ensure_analysis_with_db(&None, Some(&db), Some(file));
            if language == "lang" {
                assert!(Arc::ptr_eq(
                    snapshot.lang().unwrap(),
                    crate::queries::lang_analysis(&db, file)
                ));
            } else {
                assert!(Arc::ptr_eq(
                    &snapshot.standalone_command().index,
                    snapshot.mcfunction_index().unwrap()
                ));
                assert!(Arc::ptr_eq(
                    snapshot.mcfunction_index().unwrap(),
                    crate::queries::mcfunction_analysis(&db, file)
                ));
            }
            file.set_revision(db.write(), "# newer version".into());
            let queued = Document::new(
                uri.clone(),
                language.into(),
                1,
                DocumentSnapshot::lightweight(1, language, &uri, source),
            );
            let snapshot = queued.ensure_analysis_with_db(&None, Some(&db), Some(file));
            if language == "lang" {
                assert_eq!(snapshot.lang().unwrap().entry(0).key(), "action.real");
                assert!(!Arc::ptr_eq(
                    snapshot.lang().unwrap(),
                    crate::queries::lang_analysis(&db, file)
                ));
            } else {
                assert_eq!(
                    snapshot.mcfunction_index().unwrap().function_references()[0]
                        .name
                        .as_ref(),
                    "demo/start"
                );
                assert!(!Arc::ptr_eq(
                    snapshot.mcfunction_index().unwrap(),
                    crate::queries::mcfunction_analysis(&db, file)
                ));
            }
        }
    }

    #[test]
    fn embedded_worker_snapshots_share_normalized_command_analysis() {
        let mut db = crate::queries::SalpDatabase::default();
        let source = r#"{"minecraft:entity":{"description":{"identifier":"demo:test"},"events":{"go":{"queue_command":{"command":" /function demo/start"}}}}}"#;
        let uri = "file:///BP/entities/demo.json";
        let file = crate::queries::SourceFile::new(
            db.write(),
            "BP/entities/demo.json".into(),
            source.into(),
            false,
        );
        let command = |db: &crate::queries::SalpDatabase| {
            let document = salp_bedrock::index_queries::json_parse(db, file).document();
            let node = document
                .root()
                .and_then(|root| root.get("minecraft:entity"))
                .and_then(|entity| entity.get("events"))
                .and_then(|events| events.get("go"))
                .and_then(|go| go.get("queue_command"))
                .and_then(|queue| queue.get("command"))
                .unwrap()
                .id();
            Arc::clone(
                crate::queries::embedded_commands(db, file, "entity")
                    .at_node(node)
                    .unwrap(),
            )
        };
        let parsed = command(&db);
        let bedrock = Some(BedrockCatalog::bundled().unwrap());
        let document = Document::new(
            uri.into(),
            "json".into(),
            1,
            DocumentSnapshot::lightweight(1, "json", uri, source),
        );
        let snapshot = document.ensure_analysis_with_db(&bedrock, Some(&db), Some(file));
        let embedded = &snapshot.embedded_mcfunction()[0];
        assert!(Arc::ptr_eq(&parsed, &embedded.index));
        assert_eq!(embedded.embedded.command_offset, 2);
        assert_eq!(embedded.embedded.command(), "function demo/start");
        file.set_revision(
            db.write(),
            source.replace("demo/start", "demo/changed").into(),
        );
        let queued = Document::new(
            uri.into(),
            "json".into(),
            1,
            DocumentSnapshot::lightweight(1, "json", uri, source),
        );
        let snapshot = queued.ensure_analysis_with_db(&bedrock, Some(&db), Some(file));
        let old = &snapshot.embedded_mcfunction()[0].index;
        assert_eq!(old.function_references()[0].name.as_ref(), "demo/start");
        assert!(!Arc::ptr_eq(old, &command(&db)));
    }

    #[test]
    fn native_drive_uri_decoding_uses_host_path_semantics() {
        let decoded = uri_path_string("file:///C:/pack/a%20b.json");
        #[cfg(windows)]
        assert_eq!(decoded, "C:/pack/a b.json");
        #[cfg(not(windows))]
        assert_eq!(decoded, "/C:/pack/a b.json");
    }
}

#[cfg(test)]
mod molang_analysis_tests {
    use super::*;
    #[test]
    fn a_worker_shares_its_version_parse_and_ignores_a_newer_input() {
        let uri = "file:///test.molang";
        let source = "query.life_time+1";
        let mut db = crate::queries::SalpDatabase::default();
        let file =
            crate::queries::SourceFile::new(db.write(), "test.molang".into(), source.into(), false);
        let document = |text: &str| {
            Document::new(
                uri.into(),
                "molang".into(),
                1,
                DocumentSnapshot::lightweight(1, "molang", uri, text),
            )
        };
        let open = document(source);
        let worker = open.clone();
        let parsed = Arc::clone(
            worker
                .ensure_analysis_with_db(&None, Some(&db), Some(file))
                .molang()
                .unwrap(),
        );
        assert!(Arc::ptr_eq(
            &parsed,
            open.effective_snapshot().molang().unwrap()
        ));
        file.set_revision(db.write(), "2".into());
        let queued = document(source);
        let snapshot = queued.ensure_analysis_with_db(&None, Some(&db), Some(file));
        assert_eq!(snapshot.molang().unwrap().expression, parsed.expression);
    }
}

#[cfg(test)]
mod payload_tests {
    use super::*;

    #[test]
    fn malformed_snapshots_answer_from_their_recovering_parse() {
        // Stray text before a brace: tokens lose the `components` key, the
        // recovering parse keeps it, as the project index reads the file.
        let source = r#"{"components": x{"minecraft:type_family": {"family": ["mob"]}}}"#;
        let snapshot = DocumentSnapshot::new(1, "json", "file:///a.json", source);
        let text: &str = &snapshot.source;
        let offset = text.find("mob").unwrap();
        let tokens = snapshot.json_tokens().unwrap();
        assert_eq!(
            salp_json::json_pointer_at_with_tokens(text, &tokens.absolute(), offset).as_deref(),
            Some("/minecraft:type_family/family/0"),
            "the token reading this replaces"
        );
        assert_eq!(
            snapshot.string_value_pointer_at(offset).as_deref(),
            Some("/components/minecraft:type_family/family/0")
        );
        // The snapshot kept the document its parse recovered.
        let JsonContext::Recovered(kept) = snapshot
            .json()
            .unwrap()
            .cache
            .value
            .get()
            .unwrap()
            .as_ref()
            .unwrap()
        else {
            panic!("a recovered document");
        };
        assert!(std::ptr::eq(
            snapshot.json_document_of(text).unwrap(),
            kept.as_ref()
        ));
        // Another text, such as the next version, gets none.
        assert!(snapshot.json_document_of(&format!("{source} ")).is_none());
    }

    #[test]
    fn language_payloads_keep_deferred_parsers_out_of_immediate_snapshots() {
        for (language, path, source, expected) in [
            ("json", "file:///a.json", "{}", Language::Json),
            ("json", "file:///a.molang", "math.sin(1)", Language::Molang),
            ("lang", "file:///a.lang", "item.name=Item", Language::Lang),
            (
                "mcfunction",
                "file:///a.mcfunction",
                "say hello",
                Language::Mcfunction,
            ),
            (
                "typescript",
                "file:///a.ts",
                "export const a = 1",
                Language::Script,
            ),
            ("text", "file:///a.txt", "text", Language::Other),
        ] {
            let immediate = DocumentSnapshot::lightweight(4, language, path, source);
            let completed = DocumentSnapshot::new(4, language, path, source);
            assert_eq!(immediate.language(), expected);
            assert_eq!(completed.language(), expected);
            assert!(immediate.molang().is_none());
            assert!(immediate.lang().is_none());
            assert!(immediate.mcfunction_index().is_none());
            assert_eq!(completed.molang().is_some(), expected == Language::Molang);
            assert_eq!(completed.lang().is_some(), expected == Language::Lang);
            assert_eq!(
                completed.mcfunction_index().is_some(),
                expected == Language::Mcfunction
            );
            assert_eq!(immediate.json_index().is_some(), expected == Language::Json);
            assert_eq!(
                completed.json_document().is_some(),
                expected == Language::Json
            );
        }
    }

    fn completion_value(snapshot: &DocumentSnapshot) -> Value {
        snapshot.json_instance_for_completion().unwrap().to_value()
    }

    #[test]
    fn deferred_json_reads_its_own_text_parsed_once() {
        let source = r#"{"value":2, "unfinished":"#;
        let pending = DocumentSnapshot::lightweight_after_change(
            2,
            "json",
            "file:///a.json",
            Arc::from(source),
            LineIndex::new(source),
            Some(JsonSourceIndex::scan(source)),
        );
        assert!(matches!(
            pending.json().unwrap().analysis,
            JsonAnalysis::Deferred
        ));
        assert!(
            pending.json().unwrap().cache.value.get().is_none(),
            "the edit path does not parse"
        );
        let clone = pending.clone();
        assert_eq!(completion_value(&pending)["value"], 2);
        // One recovering parse of this version, shared by its clones.
        let parsed = pending.json_document_of(&pending.source).unwrap();
        assert!(std::ptr::eq(
            parsed,
            clone.json_document_of(&clone.source).unwrap()
        ));

        let document = Document::new("file:///a.json".into(), "json".into(), 2, pending);
        let worker = document.clone();
        let completed = worker.ensure_analysis_with_db(&None, None, None);
        assert!(std::ptr::eq(document.effective_snapshot(), completed));
        assert_eq!(completed.version, 2);
        assert_eq!(completion_value(completed)["value"], 2);
    }

    #[test]
    fn completed_json_errors_keep_their_recovering_parse() {
        let source = r#"{"value":3, "unfinished":"#;
        let completed = DocumentSnapshot::new(3, "json", "file:///a.json", source);
        assert!(completed.json_error().is_some());
        assert!(completed.json_document().is_none());
        assert!(completed.json().unwrap().cache.value.get().is_some());
        let clone = completed.clone();
        assert_eq!(completion_value(&completed)["value"], 3);
        assert!(std::ptr::eq(
            completed.json_document_of(&completed.source).unwrap(),
            clone.json_document_of(&clone.source).unwrap()
        ));
    }
}

#[cfg(test)]
mod embedded_json_tests {
    use salp_bedrock_catalog::EmbeddedMcfunctionLeadingSlash;

    use super::*;

    type Found = (usize, std::ops::Range<usize>, String, Position);

    /// The embedded JSON document at every position, found by the
    /// whole-document scan and by the position-scoped scan.
    fn assert_scoped_lookup_matches(source: &str, entries: &[ParsedEmbeddedMcfunction]) {
        let service = McfunctionLanguageService::default();
        let line_index = LineIndex::new(source);
        let find = |candidates: Vec<EmbeddedJsonDocument>, position| -> Option<Found> {
            let offset = line_index.offset(source.len(), position);
            let (embedded, inner) = candidates.into_iter().find_map(|embedded| {
                let inner = embedded.inner_position(source, &line_index, offset)?;
                Some((embedded, inner))
            })?;
            Some((
                embedded.host.embedded.source_span().start,
                embedded.command_range.clone(),
                embedded.source.to_string(),
                inner,
            ))
        };
        let mut inside = 0;
        let mut outside = 0;
        for (line, text) in source.split('\n').enumerate() {
            let utf16_len = text.encode_utf16().count() as u32;
            for character in 0..=utf16_len + 2 {
                let position = Position::new(line as u32, character);
                let expected = find(scan_embedded_json(entries, &service), position);
                let offset = line_index.offset(source.len(), position);
                let actual = find(scan_embedded_json_near(entries, &service, offset), position);
                assert_eq!(actual, expected, "{position:?} in {source:?}");
                if expected.is_some() {
                    inside += 1;
                } else {
                    outside += 1;
                }
            }
        }
        assert!(inside > 0 && outside > 0, "{source:?}");
    }

    const MCFUNCTION: &str = concat!(
        "say before 😀\n",
        "tellraw @a {\"rawtext\":[{\"text\":\"Hello 😀 world\"}]}\n",
        "# tellraw @a {\"rawtext\":[]}\n",
        "\n",
        "execute as @a run tellraw @s {\"rawtext\":[{\"selector\":\"@s\"}]}\n",
        "titleraw @a actionbar {\"rawtext\":[{\"text\":\"unterminated}]}\n",
        "tellraw @a {\"rawtext\":[]}",
    );

    #[test]
    fn scoped_lookup_matches_full_scan_in_mcfunction_documents() {
        for source in [MCFUNCTION.to_owned(), MCFUNCTION.replace('\n', "\r\n")] {
            let snapshot =
                DocumentSnapshot::lightweight(1, "mcfunction", "file:///a.mcfunction", &source);
            assert_scoped_lookup_matches(
                &source,
                std::slice::from_ref(snapshot.standalone_command()),
            );
        }
    }

    #[test]
    fn scoped_lookup_matches_full_scan_in_json_hosted_commands() {
        let source = concat!(
            "{\n",
            "  \"a\": \"/tellraw @a {\\\"rawtext\\\":[{\\\"text\\\":\\\"Hi 😀\\\"}]}\",\r\n",
            "  \"b\": [\"say 😀\", \"execute as @s run tellraw @a {\\\"rawtext\\\":[]}\"],\n",
            "  \"c\": \"tellraw @a {\\\"rawtext\\\":[{\\\"text\\\":\\\"line\\\\nbreak\\\"}]}\",\n",
            // Escaped CRLF makes the command itself multi-line.
            "  \"d\": \"tellraw @a {\\\"rawtext\\\":[]}\\r\\nsay 😀\\r\\ntellraw @a {}\"\n",
            "}",
        );
        let entries = salp_mcfunction::scan_jsonc_commands(
            source,
            &["/a".into(), "/b/*".into(), "/c".into(), "/d".into()],
            EmbeddedMcfunctionLeadingSlash::Optional,
        );
        assert_eq!(entries.len(), 5);
        assert_scoped_lookup_matches(source, &entries);
    }

    #[test]
    fn standalone_command_is_built_once_per_snapshot() {
        let snapshot =
            DocumentSnapshot::lightweight(1, "mcfunction", "file:///a.mcfunction", MCFUNCTION);
        assert!(snapshot.mcfunction_index().is_none());
        let first = snapshot.standalone_command();
        assert!(std::ptr::eq(first, snapshot.clone().standalone_command()));
        assert!(Arc::ptr_eq(
            &first.index,
            &snapshot.standalone_command().index
        ));
        assert!(std::ptr::eq(
            first.embedded.command().as_ptr(),
            snapshot.source.as_ptr(),
        ));
        let edited_source = "tellraw @a {\"rawtext\":[{\"text\":\"Edited\"}]}";
        let edited =
            DocumentSnapshot::lightweight(2, "mcfunction", "file:///a.mcfunction", edited_source);
        assert!(!Arc::ptr_eq(
            &first.index,
            &edited.standalone_command().index
        ));
        assert_eq!(
            edited.standalone_command().embedded.command(),
            edited_source
        );
        assert_eq!(first.embedded.command(), MCFUNCTION);
    }

    fn embed_key(embedded: &EmbeddedJsonDocument) -> (usize, std::ops::Range<usize>, String) {
        (
            embedded.host.embedded.source_span().start,
            embedded.command_range.clone(),
            embedded.source.to_string(),
        )
    }

    fn embeds_intersecting_host(
        docs: Vec<EmbeddedJsonDocument>,
        host_range: &std::ops::Range<usize>,
    ) -> Vec<(usize, std::ops::Range<usize>, String)> {
        docs.into_iter()
            .filter(|embedded| {
                let host = embedded.map_byte_range(0..embedded.source.len());
                host.start < host_range.end && host_range.start < host.end
            })
            .map(|embedded| embed_key(&embedded))
            .collect()
    }

    #[test]
    fn intersecting_scan_matches_full_scan_for_range_hosts() {
        let mut source = String::new();
        for index in 0..30 {
            source.push_str(&format!(
                "tellraw @a {{\"rawtext\":[{{\"text\":\"row-{index}\"}}]}}\n"
            ));
        }
        let snapshot = DocumentSnapshot::new(1, "mcfunction", "file:///a.mcfunction", &source);
        let service = McfunctionLanguageService::default();
        let entries = std::slice::from_ref(snapshot.standalone_command());
        let full = scan_embedded_json(entries, &service);
        assert!(full.len() >= 30);

        let ranges = [
            0..source.find('\n').unwrap() + 1,
            snapshot.line_index.line_start(10)..snapshot.line_index.line_start(13),
            snapshot.line_index.line_start(28)..source.len(),
        ];
        for host_range in ranges {
            let intersecting = scan_embedded_json_intersecting(entries, &service, &host_range);
            assert!(
                intersecting.len() < full.len(),
                "range {host_range:?} should skip distant embeds"
            );
            assert_eq!(
                embeds_intersecting_host(intersecting, &host_range),
                embeds_intersecting_host(full.clone(), &host_range),
                "range {host_range:?}"
            );
        }
    }
}
