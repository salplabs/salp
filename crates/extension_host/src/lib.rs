//! Runs language extensions. A language is either Rust linked into Salp or a
//! WebAssembly guest from an extension folder; both speak the byte protocol
//! of `salp_extension::wire`, so they behave the same.

use std::sync::atomic::AtomicBool;
use std::sync::Arc;

pub use cache::CompiledModules;
use camino::Utf8Path;
use salp_fs::ProjectFs;
pub use salp_project_config::extension::LanguageContribution;

use salp_extension::wire::{self, Kind};
pub use salp_extension::wire::{FinalizeRequest, FinalizeResponse, LoadResponse};
pub use salp_extension::{
    BuildMode, Candidate, Completion, CompletionEdit, CompletionKind, Content, EncodeContent,
    EncodeInput, Finding, HookContent, Language, LoadContent, LoadInput, Loaded, OwnedContent,
    PathSegment, QuickFix, QuickFixKind, QuickFixRequest, TransformInput, Transformed,
};
use salp_json::{DocumentBuilder, JsonDocument, JsonKind, JsonNode, NodeId, Severity, Span};

/// The one host function a guest may import, as `(module, name)`.
const HOST_IMPORT: (&str, &str) = ("salp", "read_input");

/// The error for a guest importing what this host does not provide: a guest
/// built against another `salp_extension`, whose ABI check cannot run before
/// instantiation would fail on the import.
fn unknown_import(module: &str, name: &str) -> ExtensionError {
    ExtensionError::Failed(format!(
        "the extension imports `{module}::{name}`, which this Salp does not provide; \
         rebuild it against this Salp's `salp_extension` (ABI version {})",
        salp_extension::wire::ABI_VERSION
    ))
}

/// How much memory a guest may use.
const MEMORY_LIMIT: usize = 256 * 1024 * 1024;

/// How far a guest's memory may grow in calls before its instance is dropped
/// instead of kept for the next call.
const RETAINED_GROWTH: usize = 8 * 1024 * 1024;

#[cfg(target_arch = "wasm32")]
mod browser;
mod cache;
#[cfg(not(target_arch = "wasm32"))]
mod native;
#[cfg(feature = "testing")]
pub mod testing;

#[cfg(target_arch = "wasm32")]
use browser::Guest;
#[cfg(not(target_arch = "wasm32"))]
use native::Guest;

pub type InputReader = Arc<dyn Fn(u32) -> Option<Vec<u8>> + Send + Sync>;

/// Hold one input between the guest's length and copy calls.
struct InputReads {
    read: InputReader,
    last: Option<(u32, Vec<u8>)>,
}

impl InputReads {
    fn new(read: InputReader) -> Self {
        Self { read, last: None }
    }

    fn bytes(&mut self, index: u32) -> Option<&[u8]> {
        if self.last.as_ref().is_none_or(|(last, _)| *last != index) {
            self.last = (self.read)(index).map(|bytes| (index, bytes));
        }
        self.last.as_ref().map(|(_, bytes)| bytes.as_slice())
    }

    /// The guest has its own copy now, so release the host's.
    fn copied(&mut self) {
        self.last = None;
    }
}

type Observer = Arc<dyn Fn(&str) + Send + Sync>;

static COMPILE_OBSERVER: std::sync::RwLock<Option<Observer>> = std::sync::RwLock::new(None);

/// Call `observer` with an extension's id whenever this process compiles
/// one of its guests, which only happens the first time a version loads.
pub fn observe_compilation(observer: impl Fn(&str) + Send + Sync + 'static) {
    *COMPILE_OBSERVER.write().expect("compile observer") = Some(Arc::new(observer));
}

/// Tell the observer set with [`observe_compilation`] that a guest of
/// `extension` is about to compile.
pub fn notify_compiling(extension: &str) {
    let observer = COMPILE_OBSERVER.read().expect("compile observer").clone();
    if let Some(observer) = observer {
        observer(extension);
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ExtensionError {
    /// The request was superseded before the extension finished.
    Cancelled,
    Failed(String),
}

impl ExtensionError {
    fn failed(error: impl std::fmt::Display) -> Self {
        Self::Failed(error.to_string())
    }
}

impl std::fmt::Display for ExtensionError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Cancelled => f.write_str("the extension was cancelled"),
            Self::Failed(message) => f.write_str(message),
        }
    }
}

impl std::error::Error for ExtensionError {}

/// The engines refuse components too, but call them modules of an unknown version.
fn refuse_component(bytes: &[u8]) -> Result<(), ExtensionError> {
    if bytes.starts_with(b"\0asm\x0d\0\x01\0") {
        return Err(ExtensionError::failed(
            "this is a WebAssembly component, but an extension must be a module. Build it for `wasm32-unknown-unknown`",
        ));
    }
    Ok(())
}

/// A language an extension contributes.
#[derive(Debug)]
pub struct LanguageDefinition {
    /// The id of the contributing extension.
    pub extension: String,
    pub contribution: LanguageContribution,
    pub module: ExtensionModule,
}

impl LanguageDefinition {
    /// Request and validate a local edit when the manifest opts into this hook.
    pub fn quick_fix(&self, source: &str, request: QuickFixRequest<'_>) -> Option<QuickFix> {
        if !self.contribution.quick_fixes {
            return None;
        }
        let request = wire::encode_quick_fix_request(source, request);
        self.module
            .call(wire::HOOK_QUICK_FIX, &request, None, |response| {
                wire::decode_quick_fix(response, source).map_err(ExtensionError::failed)
            })
            .ok()
            .flatten()
    }

    /// The path a source is classified at: the JSON file its build writes.
    pub fn output_path(&self, path: &str) -> String {
        format!("{path}.json")
    }

    /// The rule id of the language's syntax problems.
    pub fn syntax_rule(&self) -> String {
        format!("{}/syntax", self.extension)
    }
}

/// An extension's code: a language linked into Salp, or a WebAssembly guest
/// with a language, transformers or both.
#[derive(Clone)]
pub struct ExtensionModule(Backend);

#[derive(Clone)]
enum Backend {
    Linked(&'static (dyn Language + Sync)),
    Guest(Arc<Guest>),
}

impl std::fmt::Debug for ExtensionModule {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(match self.0 {
            Backend::Linked(_) => "ExtensionModule::Linked",
            Backend::Guest(_) => "ExtensionModule::Guest",
        })
    }
}

impl ExtensionModule {
    /// A language compiled into Salp.
    pub fn linked(language: &'static (dyn Language + Sync)) -> Self {
        Self(Backend::Linked(language))
    }

    /// A WebAssembly guest built with `salp_extension::export!` (or its
    /// `export_language!` shorthand), compiled now. Prefer [`ExtensionModule::load`], which compiles each
    /// guest version once.
    pub fn wasm(bytes: &[u8]) -> Result<Self, ExtensionError> {
        #[cfg(not(target_arch = "wasm32"))]
        let guest = Guest::new(native::compile(bytes)?)?;
        #[cfg(target_arch = "wasm32")]
        let guest = Guest::new(bytes)?;
        Ok(Self(Backend::Guest(Arc::new(guest))))
    }

    /// The WebAssembly guest of `extension` at `path`, with its bytes. Check,
    /// build and the language server all load guests here, so a refused file
    /// reads the same in each: the error names the extension and the file.
    pub async fn load_file(
        fs: &(impl ProjectFs + ?Sized),
        extension: &str,
        path: &Utf8Path,
        compiling: impl FnOnce() + Send,
    ) -> Result<(Self, Vec<u8>), String> {
        let failed = |error: String| format!("extension `{extension}`: {path}: {error}");
        let bytes = fs
            .read(path)
            .await
            .map_err(|error| failed(error.to_string()))?;
        let module = Self::load(&bytes, &CompiledModules::user(), compiling)
            .await
            .map_err(|error| failed(error.to_string()))?;
        Ok((module, bytes))
    }

    /// A WebAssembly guest, taken from `cache` when this version was compiled
    /// before. Calls `compiling` first when it was not, so hosts can say why
    /// loading takes longer.
    pub async fn load(
        bytes: &[u8],
        cache: &CompiledModules,
        compiling: impl FnOnce() + Send,
    ) -> Result<Self, ExtensionError> {
        #[cfg(not(target_arch = "wasm32"))]
        {
            let module = cache.load(bytes, compiling).await?;
            Ok(Self(Backend::Guest(Arc::new(Guest::new(module)?))))
        }
        #[cfg(target_arch = "wasm32")]
        {
            // The browser keeps no compiled code between sessions.
            let _ = cache;
            compiling();
            Self::wasm(bytes)
        }
    }

    /// Whether two handles run the same implementation.
    pub fn same(&self, other: &Self) -> bool {
        match (&self.0, &other.0) {
            (Backend::Linked(a), Backend::Linked(b)) => std::ptr::addr_eq(*a, *b),
            (Backend::Guest(a), Backend::Guest(b)) => Arc::ptr_eq(a, b),
            _ => false,
        }
    }

    /// Run a hook and decode its response, which a guest lends from its own
    /// memory.
    fn call<T>(
        &self,
        hook: u32,
        request: &[u8],
        cancelled: Option<&Arc<AtomicBool>>,
        decode: impl FnOnce(&[u8]) -> Result<T, ExtensionError>,
    ) -> Result<T, ExtensionError> {
        match &self.0 {
            Backend::Linked(language) => {
                let _ = cancelled;
                // A linked language keeps no state between calls, so a panic
                // leaves nothing behind to observe.
                let call = std::panic::AssertUnwindSafe(|| {
                    wire::dispatch(&wire::Exports::new().language(*language), hook, request)
                });
                let response = std::panic::catch_unwind(call)
                    .map_err(|_| ExtensionError::failed("the extension panicked"))?
                    .map_err(ExtensionError::failed)?;
                decode(&response)
            }
            Backend::Guest(guest) => call_guest(guest, hook, request, cancelled, None, decode),
        }
    }

    pub fn project(
        &self,
        source: impl Into<salp_revision::Revision>,
        cancelled: Option<&Arc<AtomicBool>>,
    ) -> Result<Projection, ExtensionError> {
        let source = source.into();
        self.call(
            wire::HOOK_PROJECT,
            source.as_bytes(),
            cancelled,
            |response| Projection::decode(source.clone(), response).map_err(ExtensionError::Failed),
        )
    }

    /// The one-value document of an edited scalar, if the language can read
    /// it on its own.
    pub fn scalar(&self, text: Arc<str>) -> Result<Option<JsonDocument>, ExtensionError> {
        self.call(wire::HOOK_SCALAR, text.as_bytes(), None, |response| {
            if response.is_empty() {
                return Ok(None);
            }
            let projection =
                Projection::decode(Arc::clone(&text), response).map_err(ExtensionError::Failed)?;
            Ok(Some(Arc::unwrap_or_clone(projection.document)))
        })
    }

    pub fn complete(
        &self,
        source: &str,
        offset: usize,
    ) -> Result<Option<Completion>, ExtensionError> {
        let request = wire::encode_complete_request(source, offset);
        let completion = self.call(wire::HOOK_COMPLETE, &request, None, |response| {
            if response.is_empty() {
                return Ok(None);
            }
            wire::decode_completion(response)
                .map(Some)
                .map_err(ExtensionError::failed)
        })?;
        let Some(completion) = completion else {
            return Ok(None);
        };
        let range = &completion.range;
        if range.start > range.end || source.get(range.clone()).is_none() {
            return Err(ExtensionError::failed(
                "completion range is not a range in the source",
            ));
        }
        Ok(Some(completion))
    }

    /// Resolve arguments before the caller records the transformer's dependencies.
    pub fn resolve_transformer(
        &self,
        name: &str,
        path: &str,
        arguments: &[String],
        cancelled: Option<&Arc<AtomicBool>>,
    ) -> Result<Result<Vec<String>, String>, ExtensionError> {
        let request = wire::encode_resolve_request(name, path, arguments);
        self.call(wire::HOOK_RESOLVE, &request, cancelled, |response| {
            wire::decode_resolve_response(response).map_err(ExtensionError::failed)
        })
    }

    /// Run the exported transformer `name`. `Ok(Err(message))` is the
    /// transformer's own error, which stops the build.
    pub fn transform(
        &self,
        name: &str,
        input: &TransformInput<'_>,
        read: InputReader,
        cancelled: Option<&Arc<AtomicBool>>,
    ) -> Result<Result<Transformed, String>, ExtensionError> {
        let request = wire::encode_transform_request(name, input);
        self.call_with_inputs(
            wire::HOOK_TRANSFORM,
            &request,
            read,
            cancelled,
            |response| wire::decode_transform_response(response).map_err(ExtensionError::failed),
        )
    }

    /// Run the exported finalizer `name`. `Ok(Err(message))` is the
    /// finalizer's own error, which stops the build.
    pub fn finalize(
        &self,
        name: &str,
        request: &FinalizeRequest<'_>,
        read: InputReader,
        cancelled: Option<&Arc<AtomicBool>>,
    ) -> Result<Result<FinalizeResponse, String>, ExtensionError> {
        let encoded = wire::encode_finalize_request(name, request);
        self.call_with_inputs(wire::HOOK_FINALIZE, &encoded, read, cancelled, |response| {
            wire::decode_finalize_response(response).map_err(ExtensionError::failed)
        })
    }

    /// Run a check rule on the file's UTF-8 text.
    pub fn lint(
        &self,
        name: &str,
        path: &str,
        source: &str,
        cancelled: Option<&Arc<AtomicBool>>,
    ) -> Result<Result<Vec<Finding>, String>, ExtensionError> {
        let request = wire::encode_lint_request(name, path, source);
        self.call(wire::HOOK_LINT, &request, cancelled, |response| {
            wire::decode_lint_response(response).map_err(ExtensionError::failed)
        })
    }

    fn call_with_inputs<T>(
        &self,
        hook: u32,
        request: &[u8],
        read: InputReader,
        cancelled: Option<&Arc<AtomicBool>>,
        decode: impl FnOnce(&[u8]) -> Result<T, ExtensionError>,
    ) -> Result<T, ExtensionError> {
        let Backend::Guest(guest) = &self.0 else {
            return Err(ExtensionError::failed(
                "build hooks require a WebAssembly guest",
            ));
        };
        let inputs = Some(InputReads::new(read));
        call_guest(guest, hook, request, cancelled, inputs, decode)
    }

    /// Run the exported loader `name`. `Ok(Err(message))` is the loader's
    /// own error, which stops the build.
    pub fn run_loader(
        &self,
        name: &str,
        input: &LoadInput<'_>,
        cancelled: Option<&Arc<AtomicBool>>,
    ) -> Result<Result<LoadResponse, String>, ExtensionError> {
        let request = wire::encode_load_request(name, input);
        self.call(wire::HOOK_LOAD, &request, cancelled, |response| {
            wire::decode_load_response(response).map_err(ExtensionError::failed)
        })
    }

    /// Run a loader's optional encoder without scoped input access.
    pub fn encode(
        &self,
        name: &str,
        input: &EncodeInput<'_>,
        cancelled: Option<&Arc<AtomicBool>>,
    ) -> Result<Result<Option<Vec<u8>>, String>, ExtensionError> {
        let request = wire::encode_output_request(name, input);
        self.call(wire::HOOK_ENCODE, &request, cancelled, |response| {
            wire::decode_encode_response(response).map_err(ExtensionError::failed)
        })
    }

    /// The insert text of each candidate.
    pub fn format(
        &self,
        completion: &Completion,
        candidates: &[Candidate<'_>],
    ) -> Result<Vec<String>, ExtensionError> {
        let request = wire::encode_format_request(completion, candidates);
        let texts = self.call(wire::HOOK_FORMAT, &request, None, |response| {
            wire::decode_strings(response).map_err(ExtensionError::failed)
        })?;
        if texts.len() != candidates.len() {
            return Err(ExtensionError::failed("expected one text per candidate"));
        }
        Ok(texts)
    }

    pub fn completion_edits(
        &self,
        completion: &Completion,
        candidates: &[Candidate<'_>],
    ) -> Result<Vec<Option<CompletionEdit>>, ExtensionError> {
        let request = wire::encode_format_request(completion, candidates);
        let edits = self.call(wire::HOOK_FORMAT, &request, None, |response| {
            wire::decode_completion_edits(response).map_err(ExtensionError::failed)
        })?;
        if edits.len() != candidates.len() {
            return Err(ExtensionError::failed(
                "expected one edit slot per candidate",
            ));
        }
        Ok(edits)
    }
}

/// Call a guest and decode the response it lends. The guest code behind
/// `call` exists once; only this adapter is compiled per response type.
fn call_guest<T>(
    guest: &Guest,
    hook: u32,
    request: &[u8],
    cancelled: Option<&Arc<AtomicBool>>,
    inputs: Option<InputReads>,
    decode: impl FnOnce(&[u8]) -> Result<T, ExtensionError>,
) -> Result<T, ExtensionError> {
    let mut decode = Some(decode);
    let mut decoded = None;
    guest.call(hook, request, cancelled, inputs, &mut |response| {
        decoded = decode.take().map(|decode| decode(response));
    })?;
    decoded.expect("a successful call lends its response")
}

#[derive(Debug, Clone)]
pub struct Issue {
    pub message: String,
    pub span: Span,
    pub severity: Severity,
}

/// A language's document of one source revision.
#[derive(Debug, Clone)]
pub struct Projection {
    /// Values with spans in the authored source.
    pub document: Arc<JsonDocument>,
    pub issues: Arc<[Issue]>,
    /// Transformer statements for builds, such as `@import(base.json)`.
    pub transformers: Arc<[String]>,
    /// Source spans for the bodies of a contributed transformer header.
    pub transformer_header: Arc<[Span]>,
    /// Source that stands for values elsewhere too, in source order. An edit
    /// inside one reads the whole file again.
    pub repeated: Arc<[Span]>,
}

impl Projection {
    /// Check and adopt an encoded document of `source`.
    pub fn decode(
        source: impl Into<salp_revision::Revision>,
        bytes: &[u8],
    ) -> Result<Self, String> {
        let source = source.into();
        let records =
            wire::read_document(bytes, source.len()).map_err(|error| error.to_string())?;
        let mut builder = DocumentBuilder::new(source.clone()).map_err(|e| e.to_string())?;
        let mut issues = Vec::new();
        let mut transformers = Vec::new();
        let mut transformer_header: Vec<Span> = Vec::new();
        let mut repeated = Vec::new();
        for record in records {
            let record = record.map_err(|error| error.to_string())?;
            let span = Span::from_usize(record.range.start, record.range.end);
            if record.range.start > record.range.end || source.get(record.range.clone()).is_none() {
                return Err("a range is not a range in the source".into());
            }
            let result = match record.kind {
                Kind::Null => builder.null(span),
                Kind::True => builder.boolean(true, span),
                Kind::False => builder.boolean(false, span),
                Kind::Number => match record.text.parse() {
                    Ok(number) => builder.number(number, span),
                    Err(_) => return Err(format!("invalid number `{}`", record.text)),
                },
                Kind::NumberLiteral => builder.number_literal(record.text, span),
                Kind::String => builder.string(record.text, span),
                Kind::Object => builder.object(span),
                Kind::Array => builder.array(span),
                Kind::Key => builder.key(record.text, span),
                Kind::Missing => builder.missing(span),
                Kind::Close => builder.close(),
                Kind::Error | Kind::Warning => {
                    issues.push(Issue {
                        message: record.text.to_owned(),
                        span,
                        severity: if record.kind == Kind::Error {
                            Severity::Error
                        } else {
                            Severity::Warning
                        },
                    });
                    Ok(())
                }
                Kind::Transformer => {
                    transformers.push(record.text.to_owned());
                    Ok(())
                }
                Kind::TransformerHeaderLine => {
                    if source[record.range].contains(['\r', '\n'])
                        || transformer_header
                            .last()
                            .is_some_and(|last| last.end >= span.start)
                    {
                        return Err("invalid transformer header line".into());
                    }
                    transformer_header.push(span);
                    Ok(())
                }
                Kind::Repeated => {
                    repeated.push(span);
                    Ok(())
                }
            };
            result.map_err(|error| error.to_string())?;
        }
        Ok(Self {
            document: Arc::new(builder.finish().map_err(|error| error.to_string())?),
            issues: issues.into(),
            transformers: transformers.into(),
            transformer_header: transformer_header.into(),
            repeated: repeated.into(),
        })
    }

    pub fn has_errors(&self) -> bool {
        self.issues
            .iter()
            .any(|issue| issue.severity == Severity::Error)
            || !self.document.issues().is_empty()
    }
}

/// A projection that reuses the previous revision's after a scalar edit.
#[derive(Debug, Clone)]
pub struct ProjectedDocument {
    pub language: ExtensionModule,
    pub projection: Projection,
    /// Nodes kept from the previous revision, for tests and measurements.
    pub reused_nodes: usize,
}

impl ProjectedDocument {
    pub fn parse(
        language: &ExtensionModule,
        source: impl Into<salp_revision::Revision>,
        previous: Option<&Self>,
        cancelled: Option<&Arc<AtomicBool>>,
    ) -> Result<Self, ExtensionError> {
        let source = source.into();
        if let Some(previous) = previous.filter(|previous| previous.language.same(language)) {
            if *previous.projection.document.revision() == source {
                return Ok(previous.clone());
            }
            if let Some(projection) = previous.scalar_edit(source.clone())? {
                let reused_nodes = projection.document.node_count().saturating_sub(1);
                return Ok(Self {
                    language: language.clone(),
                    projection,
                    reused_nodes,
                });
            }
        }
        Ok(Self {
            language: language.clone(),
            projection: language.project(source, cancelled)?,
            reused_nodes: 0,
        })
    }

    /// The previous projection with one scalar replaced, when the edit lies
    /// inside a single scalar the language can read on its own and touches
    /// no repeated span.
    fn scalar_edit(
        &self,
        source: salp_revision::Revision,
    ) -> Result<Option<Projection>, ExtensionError> {
        let previous = &self.projection.document;
        if !self.projection.issues.is_empty()
            || !self.projection.transformers.is_empty()
            || !self.projection.transformer_header.is_empty()
        {
            return Ok(None);
        }
        let old = previous.revision();
        let Some(change) = old.change_to(&source) else {
            return Ok(None);
        };
        let Some(node) = edited_scalar(previous, change.start, change.old_end) else {
            return Ok(None);
        };
        let range = node.span().range();
        let repeated = &self.projection.repeated;
        if repeated
            .iter()
            .any(|span| span.start as usize <= range.end && range.start <= span.end as usize)
        {
            return Ok(None);
        }
        let Some(text) = range
            .end
            .checked_add_signed(source.len() as isize - old.len() as isize)
            .and_then(|new_end| source.get(range.start..new_end))
        else {
            return Ok(None);
        };
        let Some(replacement) = self.language.scalar(Arc::from(text))? else {
            return Ok(None);
        };
        let delta = i64::from(change.new_end) - i64::from(change.old_end);
        let Some(document) = previous.replace_projected_scalar(node.id(), source, &replacement)
        else {
            return Ok(None);
        };
        // Spans past the edit move with it; none overlap it.
        let repeated = if delta == 0 || repeated.is_empty() {
            Arc::clone(repeated)
        } else {
            repeated
                .iter()
                .map(|&span| {
                    if span.start as usize > range.end {
                        let shift = |offset: u32| (i64::from(offset) + delta) as u32;
                        Span::new(shift(span.start), shift(span.end))
                    } else {
                        span
                    }
                })
                .collect()
        };
        Ok(Some(Projection {
            document: Arc::new(document),
            issues: Arc::clone(&self.projection.issues),
            transformers: Arc::clone(&self.projection.transformers),
            transformer_header: Arc::clone(&self.projection.transformer_header),
            repeated,
        }))
    }
}

/// The first scalar in source order whose text covers `start..end`. Children
/// lie inside their parent, so containers elsewhere are skipped whole.
fn edited_scalar(document: &JsonDocument, start: u32, end: u32) -> Option<JsonNode<'_>> {
    let mut id = 0;
    while id < document.node_count() {
        let node = document.node(NodeId(id as u32));
        let span = node.span();
        if span.start > start || end > span.end {
            id += node.subtree_len() as usize;
            continue;
        }
        let scalar = matches!(
            node.kind(),
            JsonKind::Null | JsonKind::True | JsonKind::False | JsonKind::Number | JsonKind::String
        );
        if scalar && span.start != span.end {
            return Some(node);
        }
        id += 1;
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};

    #[test]
    fn an_edit_finds_the_same_scalar_as_a_full_scan() {
        let source = r#"{"a": [1, "two", {"b": null, "c": [true, ""]}], "d": {}, "e": 5}"#;
        let document = JsonDocument::parse(source);
        for start in 0..=source.len() as u32 {
            for end in start..=source.len() as u32 {
                let scanned = document.nodes().find(|node| {
                    let span = node.span();
                    !matches!(
                        node.kind(),
                        JsonKind::Object | JsonKind::Array | JsonKind::Key | JsonKind::Missing
                    ) && !span.range().is_empty()
                        && span.start <= start
                        && end <= span.end
                });
                assert_eq!(
                    edited_scalar(&document, start, end).map(|node| node.id()),
                    scanned.map(|node| node.id()),
                    "{start}..{end}"
                );
            }
        }
    }

    #[test]
    fn an_input_is_held_only_until_the_guest_copied_it() {
        let reads = Arc::new(AtomicUsize::new(0));
        let counted = Arc::clone(&reads);
        let mut inputs = InputReads::new(Arc::new(move |index| {
            counted.fetch_add(1, Ordering::Relaxed);
            (index == 0).then(|| b"text".to_vec())
        }));
        assert_eq!(inputs.bytes(0), Some(b"text".as_slice()));
        assert_eq!(inputs.bytes(0), Some(b"text".as_slice()));
        assert_eq!(reads.load(Ordering::Relaxed), 1);
        inputs.copied();
        assert!(inputs.last.is_none());
        assert_eq!(inputs.bytes(1), None);
    }
}
