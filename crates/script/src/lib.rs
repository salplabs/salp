//! Build-time JavaScript scripting hosts for extensions, generators, and rules.

#[cfg(any(feature = "native-quickjs", feature = "wasm"))]
const HOOK_EXPORTS: [&str; 7] = [
    "load",
    "encode",
    "outputPath",
    "resolve",
    "apply",
    "check",
    "finalize",
];

use thiserror::Error;

#[cfg(feature = "native-quickjs")]
mod javascript_quickjs;
#[cfg(feature = "wasm")]
mod javascript_wasm;
mod module_prepare;
mod offsets;
#[cfg(any(feature = "native-quickjs", feature = "wasm"))]
mod program;
#[cfg(feature = "native-quickjs")]
mod program_quickjs;
#[cfg(feature = "wasm")]
mod program_wasm;
mod thrown_code;
pub use offsets::Utf16Offsets;
#[cfg(any(feature = "native-quickjs", feature = "wasm"))]
mod non_finite;

#[cfg(feature = "native-quickjs")]
pub use javascript_quickjs::JavaScriptHost;
#[cfg(feature = "wasm")]
pub use javascript_wasm::JavaScriptHost;
pub use module_prepare::{
    lower_async_module, LoweredModule, ModuleError, BUILD_EXPORTS, BUILD_MODULE, HOST_MODULES,
};
#[cfg(any(feature = "native-quickjs", feature = "wasm"))]
pub use program::{Loaded, Program, ProgramHost, ProgramOutput, ProgramValue};
#[cfg(feature = "native-quickjs")]
pub use program_quickjs::run_program;
#[cfg(all(feature = "wasm", not(feature = "native-quickjs")))]
pub use program_wasm::run_program;

#[derive(Debug, Error)]
pub(crate) enum ScriptInteropError {
    #[error("{0}")]
    Bridge(String),
}

#[cfg(any(feature = "native-quickjs", feature = "wasm"))]
impl ScriptInteropError {
    pub(crate) fn bridge(message: impl Into<String>) -> Self {
        Self::Bridge(message.into())
    }
}

impl From<String> for ScriptInteropError {
    fn from(message: String) -> Self {
        Self::Bridge(message)
    }
}

impl From<&str> for ScriptInteropError {
    fn from(message: &str) -> Self {
        Self::Bridge(message.to_owned())
    }
}

impl From<ScriptInteropError> for String {
    fn from(error: ScriptInteropError) -> Self {
        error.to_string()
    }
}

/// A value crossing the JavaScript boundary. JSON values travel as text or,
/// for parsed documents, as lazy views; results come back as text written
/// like `JSON.stringify`, so numbers, `toJSON` and omitted `undefined`
/// members follow JavaScript. Strings and bytes stay native.
#[derive(Debug, Clone, PartialEq)]
pub enum ScriptValue {
    /// JSON text, as `JSON.stringify` writes it for results.
    Json(String),
    /// A parsed document handed to a hook. QuickJS reads it through lazy
    /// views over the document's arena and copies whatever the hook leaves
    /// unwritten back verbatim; other runtimes receive its JSON text.
    /// Results are never documents.
    Document(Arc<salp_json::JsonDocument>),
    Text(String),
    Bytes(Vec<u8>),
}

impl ScriptValue {
    /// A document's compact JSON text, the form other runtimes receive.
    pub fn document_text(document: &salp_json::JsonDocument) -> String {
        document.root().map_or_else(
            || "null".to_owned(),
            |root| root.to_json_string(salp_json::JsonWriteOptions::default()),
        )
    }
}

/// Result of evaluating a generator's default export.
#[derive(Debug, Clone, PartialEq)]
pub enum GeneratorOutput {
    Value(ScriptValue),
    Collection(Vec<GeneratedFile>),
}

/// One generated virtual file returned by a Collection.
#[derive(Debug, Clone, PartialEq)]
pub struct GeneratedFile {
    pub path: String,
    pub content: ScriptValue,
    pub transformers: Vec<String>,
}

/// One raw virtual file created by a plugin load hook.
#[derive(Debug, Clone, PartialEq)]
pub struct VirtualFile {
    pub path: String,
    pub content: Vec<u8>,
}

use base64::Engine;
use miette::{Diagnostic, NamedSource, SourceSpan};
use oxc_sourcemap::SourceMap;
#[cfg(any(feature = "native-quickjs", feature = "wasm"))]
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, HashMap};
use std::sync::Arc;

/// A prepared, worker-local JavaScript module. The key is stable for a
/// source/path pair and is used by each host to retain one ESM instance.
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct PreparedModule {
    pub(crate) key: String,
    pub(crate) path: String,
    pub(crate) source: Arc<str>,
}

#[cfg(any(feature = "native-quickjs", feature = "wasm"))]
#[derive(Debug, Default)]
struct Modules {
    // Only successfully evaluated modules have a current key.
    current: HashMap<String, String>,
    // Stack traces can still name code shared by a replaced module.
    sources: HashMap<String, PreparedModule>,
    last: Option<(String, PreparedModule)>,
}

#[cfg(any(feature = "native-quickjs", feature = "wasm"))]
impl JavaScriptHost {
    #[allow(clippy::result_large_err)]
    pub fn call_value(
        &mut self,
        path: &str,
        source: &str,
        export: &str,
        args: &[ScriptValue],
        context: &InvocationContext,
    ) -> Result<(ScriptValue, InvocationContext), ScriptError> {
        let module = self.prepare(path, source)?;
        self.invoke_value(&module, export, args, context)
    }

    /// Invoke a hook whose ABI is explicitly context-free. These hooks do not
    /// receive a trailing `ctx` argument and do not allocate or inspect the
    /// invocation state bridge.
    #[allow(clippy::result_large_err)]
    pub fn call_value_without_context(
        &mut self,
        path: &str,
        source: &str,
        export: &str,
        args: &[ScriptValue],
    ) -> Result<ScriptValue, ScriptError> {
        self.call_optional_value_without_context(path, source, export, args)
            .map(|value| value.unwrap_or_else(|| ScriptValue::Json("null".into())))
    }

    #[allow(clippy::result_large_err)]
    pub fn prepare(&mut self, path: &str, source: &str) -> Result<PreparedModule, ScriptError> {
        // Callers can reuse the same allocation with different bytes.
        if let Some((cached_source, module)) = &self.modules.last {
            if cached_source == source && module.path == path {
                return Ok(module.clone());
            }
        }

        let key = module_key(path, source);
        let module = if self.modules.current.get(path) == Some(&key) {
            self.modules.sources[&key].clone()
        } else {
            if let Some(previous) = self.modules.current.remove(path) {
                self.modules.last = None;
                self.release_module(&previous);
            }
            self.install_helpers(path, source)?;
            let prepared = module_prepare::prepare_module(source, &key)
                .map_err(|error| ScriptError::from_javascript(path, source, error.to_string()))?;
            let module = PreparedModule {
                key: key.clone(),
                path: path.to_owned(),
                source: prepared.into(),
            };
            // Evaluation itself can throw and needs the source map.
            self.modules.sources.insert(key.clone(), module.clone());
            if let Err(error) = self.evaluate_module(&module, source) {
                self.release_module(&key);
                return Err(error);
            }
            self.modules.current.insert(path.to_owned(), key);
            module
        };
        self.modules.last = Some((source.to_owned(), module.clone()));
        Ok(module)
    }
}

/// Shared input shape for the synchronous hook ABI. Keeping this structure
/// identical across native backends and the browser host prevents transport
/// drift.
#[derive(Debug, Clone, Default)]
pub struct InvocationContext {
    /// Hook inputs only. Returned contexts leave this map empty.
    pub dependency: BTreeMap<String, ScriptValue>,
    pub passthrough: bool,
    pub omit_file: bool,
    pub omit_dependencies: Vec<String>,
    /// Transformer names a hook set with `setTransformers`.
    pub transformers: Vec<String>,
    pub virtual_files: Vec<VirtualFile>,
    pub allow_virtual_files: bool,
    /// A finalizer call: the hook's returned files become `virtual_files`.
    pub finalize: bool,
    /// Paths a finalizer passed to `read`.
    pub reads: Vec<String>,
}

#[cfg(any(feature = "native-quickjs", feature = "wasm"))]
impl InvocationContext {
    /// Clone flags and output channels without cloning input `dependency`
    /// source texts, which hooks only read and callers already own.
    pub(crate) fn clone_without_dependencies(&self) -> Self {
        Self {
            dependency: BTreeMap::new(),
            passthrough: self.passthrough,
            omit_file: self.omit_file,
            omit_dependencies: self.omit_dependencies.clone(),
            transformers: self.transformers.clone(),
            virtual_files: self.virtual_files.clone(),
            allow_virtual_files: self.allow_virtual_files,
            finalize: self.finalize,
            reads: self.reads.clone(),
        }
    }
}

#[cfg(any(feature = "native-quickjs", feature = "wasm"))]
pub(crate) struct InvocationInput<'a> {
    pub dependencies: &'a BTreeMap<String, ScriptValue>,
    pub allow_virtual_files: bool,
    pub finalize: bool,
}

#[cfg(any(feature = "native-quickjs", feature = "wasm"))]
pub(crate) fn module_key(path: &str, source: &str) -> String {
    let mut hasher = Sha256::new();
    hasher.update(path.as_bytes());
    hasher.update([0]);
    hasher.update(source.as_bytes());
    hasher
        .finalize()
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect()
}

/// A JavaScript compile or runtime failure with source context for miette.
#[derive(Debug, Error, Diagnostic)]
#[error("{message}")]
pub struct ScriptError {
    pub message: String,
    #[label("{label}")]
    pub span: SourceSpan,
    #[source_code]
    pub src: NamedSource<String>,
    pub label: &'static str,
}

impl ScriptError {
    pub fn from_javascript(path: &str, source: &str, message: impl Into<String>) -> Self {
        Self::located(path, source, &HashMap::new(), message.into())
    }

    /// An error of `module`. Code it shares may have been evaluated with one
    /// of the `others`, which its stack trace then names.
    #[cfg(any(feature = "native-quickjs", feature = "wasm"))]
    pub(crate) fn in_module(
        module: &PreparedModule,
        others: &HashMap<String, PreparedModule>,
        message: impl Into<String>,
    ) -> Self {
        Self::located(&module.path, &module.source, others, message.into())
    }

    fn located(
        path: &str,
        source: &str,
        modules: &HashMap<String, PreparedModule>,
        message: String,
    ) -> Self {
        let (message, thrown_at) = authored_trace(modules, &message);
        let (place, label) = match thrown_at {
            Some(place) => (place, "thrown here"),
            None => {
                let position = message
                    .lines()
                    .find_map(|line| line_and_column(line.strip_prefix(path)?.strip_prefix(':')?));
                match position {
                    Some((line, column)) => {
                        let place = Place::new(path, source, line - 1, column - 1, ENGINE_UNITS);
                        (place, "here")
                    }
                    // A thrown value that is no `Error` has no trace.
                    None => (Place::script(path, source), "in this script"),
                }
            }
        };
        Self {
            message,
            span: place.span,
            src: NamedSource::new(place.path, place.source),
            label,
        }
    }
}

/// A position in a script as its author wrote it.
struct Place {
    path: String,
    source: String,
    span: SourceSpan,
}

impl Place {
    fn new(path: &str, source: &str, line: usize, column: usize, units: fn(char) -> usize) -> Self {
        let (start, text) = line_at(source, line);
        Self {
            path: path.to_owned(),
            source: source.to_owned(),
            span: (start + column_to_byte(text, column, units), 1).into(),
        }
    }

    /// The whole of the script at `path`, as `source` was bundled from it.
    fn script(path: &str, source: &str) -> Self {
        let authored = SourceMapping::of(source).and_then(|mapping| mapping.module(path));
        Self {
            path: path.to_owned(),
            source: authored.unwrap_or_else(|| source.to_owned()),
            span: (0, 0).into(),
        }
    }

    /// Covers all of the code that threw.
    fn underline_thrown(mut self) -> Self {
        let code = thrown_code::thrown_code(&self.path, &self.source, self.span.offset());
        self.span = code.into();
        self
    }
}

/// `message` with the frames of its stack trace at the positions the authors
/// wrote, and the innermost of those. Frames of generated code are dropped.
fn authored_trace(
    modules: &HashMap<String, PreparedModule>,
    message: &str,
) -> (String, Option<Place>) {
    let mut thrown_at = None;
    let mut lines = Vec::new();
    for text in message.lines() {
        let Some(frame) = ScriptFrame::parse(text) else {
            lines.push(text.to_owned());
            continue;
        };
        let Some(module) = modules.get(frame.key) else {
            continue;
        };
        let (line, column) = (frame.line - 1, frame.column - 1);
        let (place, line, column) = match SourceMapping::of(&module.source) {
            Some(mapping) => {
                let compiled = line_at(&module.source, line).1;
                let bytes = column_to_byte(compiled, column, ENGINE_UNITS);
                let column = compiled[..bytes].encode_utf16().count();
                match mapping.original(line, column) {
                    Some(original) => original,
                    None => continue,
                }
            }
            None => {
                let place = Place::new(&module.path, &module.source, line, column, ENGINE_UNITS);
                (place, line, column)
            }
        };
        lines.push(format!(
            "{}{}:{}:{}{}",
            frame.before,
            place.path,
            line + 1,
            column + 1,
            frame.after
        ));
        thrown_at.get_or_insert_with(|| place.underline_thrown());
    }
    (lines.join("\n"), thrown_at)
}

/// A stack trace line that names an evaluated script by its [`script_url`].
struct ScriptFrame<'a> {
    before: &'a str,
    key: &'a str,
    line: usize,
    column: usize,
    after: &'a str,
}

const SCRIPT_URL: &str = "salp-script-";

/// The name stack traces give the frames of the module `key`.
#[cfg(any(feature = "native-quickjs", feature = "wasm"))]
fn script_url(key: &str) -> String {
    format!("{SCRIPT_URL}{key}")
}

impl<'a> ScriptFrame<'a> {
    fn parse(text: &'a str) -> Option<Self> {
        text.trim_start().strip_prefix("at ")?;
        let (before, url) = text.rsplit_once(SCRIPT_URL)?;
        let (key, position) = url.split_once(':')?;
        let (line, column) = line_and_column(position)?;
        Some(Self {
            before,
            key,
            line,
            column,
            after: position.trim_start_matches(|c: char| c.is_ascii_digit() || c == ':'),
        })
    }
}

/// The map from a bundled script to the modules its authors wrote.
struct SourceMapping(SourceMap<'static>);

impl SourceMapping {
    /// The map in the last comment of `source`.
    fn of(source: &str) -> Option<Self> {
        let (_, map) = source.rsplit_once("\n//# sourceMappingURL=data:application/json;")?;
        let (_, map) = map.lines().next()?.split_once("base64,")?;
        let map = base64::engine::general_purpose::STANDARD.decode(map).ok()?;
        let map = SourceMap::from_json_string(std::str::from_utf8(&map).ok()?).ok()?;
        Some(Self(map.into_owned()))
    }

    /// The text of the module `path`.
    fn module(&self, path: &str) -> Option<String> {
        let mut sources = self.0.get_sources();
        let id = sources.position(|source| source == Some(path))?;
        self.0.get_source_content(id as u32).map(str::to_owned)
    }

    /// Where the code at a line and UTF-16 column from 0 was written.
    fn original(&self, line: usize, column: usize) -> Option<(Place, usize, usize)> {
        let table = self.0.generate_lookup_table();
        let token = self
            .0
            .lookup_source_view_token(&table, line as u32, column as u32)?;
        let (path, source) = token.get_source_and_content()?;
        let (line, column) = (token.get_src_line() as usize, token.get_src_col() as usize);
        let place = Place::new(path, source, line, column, char::len_utf16);
        Some((place, line, column))
    }
}

/// The line from 0 of `source`, and the byte it starts at.
fn line_at(source: &str, line: usize) -> (usize, &str) {
    let mut lines = source.split_inclusive('\n');
    let start = lines.by_ref().take(line).map(str::len).sum();
    (start, lines.next().unwrap_or_default())
}

/// `line:column`, both from 1, up to the first character after the column.
fn line_and_column(text: &str) -> Option<(usize, usize)> {
    let (line, rest) = text.split_once(':')?;
    let end = rest
        .find(|c: char| !c.is_ascii_digit())
        .unwrap_or(rest.len());
    let line = line.parse().ok().filter(|line| *line > 0)?;
    let column = rest[..end].parse().ok().filter(|column| *column > 0)?;
    Some((line, column))
}

/// Columns of a stack trace count UTF-16 units in browsers, bytes in `QuickJS`.
const ENGINE_UNITS: fn(char) -> usize = if cfg!(target_arch = "wasm32") {
    char::len_utf16
} else {
    char::len_utf8
};

/// The byte offset in `line` of a column from 0, counted in `units`.
fn column_to_byte(line: &str, column: usize, units: fn(char) -> usize) -> usize {
    let mut counted = 0;
    for (index, ch) in line.char_indices() {
        if counted >= column {
            return index;
        }
        counted += units(ch);
    }
    line.len()
}
