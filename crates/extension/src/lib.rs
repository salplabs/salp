//! Add a source language to Salp.
//!
//! A language reads its source into a [`Document`]: objects, arrays, keys
//! and scalar values, each with the byte range it came from. Salp validates
//! that document against its Bedrock schemas and maps diagnostics, hover and
//! completion back onto your source, so a language only needs to know its
//! own syntax.
//!
//! Implement [`Language`], call [`export_language!`] and build the crate for
//! `wasm32-unknown-unknown`. Every range is a byte range into the source
//! string the method received.

use std::ops::Range;

#[doc(hidden)]
pub mod wire;

/// A source language.
///
/// Only [`project`](Language::project) is required. The other methods make
/// editing faster or add completion.
pub trait Language {
    /// Read `source` into `document`.
    ///
    /// Report syntax problems with [`Document::error`] and keep reading, so
    /// the rest of the file still gets diagnostics and completion. Use
    /// [`Document::missing`] for a value the author has not typed yet.
    fn project(&self, source: &str, document: &mut Document);

    /// Read one edited scalar on its own, for example `20` after the author
    /// typed `0` into `2`. Return `None` unless the text is a complete
    /// scalar whose edit cannot change the structure around it; Salp then
    /// reads the whole file again.
    fn scalar(&self, text: &str) -> Option<Scalar> {
        let _ = text;
        None
    }

    /// Where a completion requested at `offset` goes, or `None` for no
    /// completion there.
    fn complete(&self, source: &str, offset: usize) -> Option<Completion> {
        let _ = (source, offset);
        None
    }

    /// The text that inserts `candidate` at `completion`. The default writes
    /// JSON: `"key": value` for a property and `value` for a value.
    fn format(&self, completion: &Completion, candidate: Candidate<'_>) -> String {
        match (completion.kind, candidate.key) {
            (CompletionKind::Property | CompletionKind::PropertyOrValue, Some(key)) => {
                format!("{}: {}", wire::json_string(key), candidate.value)
            }
            _ => candidate.value.to_owned(),
        }
    }

    /// The edit for a candidate. Return `None` to omit a candidate that
    /// cannot be written in the current syntax. The default uses `format`.
    fn completion_edit(
        &self,
        completion: &Completion,
        candidate: Candidate<'_>,
    ) -> Option<CompletionEdit> {
        Some(CompletionEdit {
            text: self.format(completion, candidate),
            cursor: None,
        })
    }

    /// Suggest a same-document edit for a current diagnostic. Opt into this
    /// hook with `quickFixes` in the language contribution.
    fn quick_fix(&self, _source: &str, _request: QuickFixRequest<'_>) -> Option<QuickFix> {
        None
    }
}

/// A build transformer: rewrites the content of a file a loader asked
/// it for. List it under `transformers` in the extension manifest, with the
/// `.wasm` file as its `path` and the loader formats it accepts.
pub trait Transformer {
    /// The content and output effects, or a message that stops the build.
    fn apply(&self, input: &TransformInput<'_>) -> Result<Transformed, String>;

    /// Rewrite a project-relative dependency argument before it enters the
    /// build graph. Return `None` to keep the argument.
    fn resolve(&self, _path: &str, _argument: &str) -> Result<Option<String>, String> {
        Ok(None)
    }
}

/// A build loader: reads, copies, or generates source files. List it under
/// `loaders` in the extension manifest, with the `.wasm` file as its `path`.
pub trait Loader {
    /// The loaded content and output effects, or a message that stops the build.
    fn load(&self, input: &LoadInput<'_>) -> Result<Loaded, String>;

    /// The project path the content is written to; the source path by default.
    fn output_path(&self, path: &str) -> String {
        path.to_owned()
    }

    /// Write transformed content. Enable with `"encode": true` in this
    /// loader's manifest entry. Return `None` to use Salp's standard encoder.
    /// Omitted and passthrough outputs never call this hook.
    fn encode(&self, _input: &EncodeInput<'_>) -> Result<Option<Vec<u8>>, String> {
        Ok(None)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum BuildMode {
    Debug,
    Production,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Content<Text, Bytes> {
    Json(Text),
    Text(Text),
    Bytes(Bytes),
}

pub type HookContent<'a> = Content<&'a str, &'a [u8]>;
pub type OwnedContent = Content<String, Vec<u8>>;
pub type EncodeContent<'a> = HookContent<'a>;

impl OwnedContent {
    pub(crate) fn borrowed(&self) -> HookContent<'_> {
        match self {
            Self::Json(text) => Content::Json(text),
            Self::Text(text) => Content::Text(text),
            Self::Bytes(bytes) => Content::Bytes(bytes),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct EncodeInput<'a> {
    /// The project-relative output path returned by the loader.
    pub path: &'a str,
    pub mode: BuildMode,
    /// The loader's result after all transforms have run.
    pub content: EncodeContent<'a>,
}

/// A check rule declared under `contributes.rules` in the extension manifest.
pub trait Rule {
    /// Check a UTF-8 source file at a project-relative path.
    /// Return an empty vector when the file passes.
    fn check(&self, path: &str, source: &str) -> Result<Vec<Finding>, String>;
}

/// A problem a [`Rule`] found.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Finding {
    pub message: String,
    /// Half-open UTF-8 byte range in the source.
    pub range: Option<Range<usize>>,
    /// A safe replacement for the range. An empty string deletes the range.
    pub replacement: Option<String>,
}

/// A build finalizer: runs once per pack after every file is transformed
/// and writes files of its own into the pack. List it under `finalizers` in
/// the extension manifest, with the `.wasm` file as its `path`.
pub trait Finalizer {
    /// The files to write, or a message that stops the build. `options` is
    /// the finalizer's `options` from `salp.build.finalizers` in `config.json`, as a
    /// JSON object.
    fn finalize(&self, pack: &Pack<'_>, options: &str) -> Result<Vec<File>, String>;
}

/// The pack a finalizer runs in, with the output files it sees.
#[derive(Debug)]
pub struct Pack<'a> {
    /// The pack's id in `packs`, such as `behaviorPack`.
    pub id: &'a str,
    /// The pack's project folder, such as `BP`.
    pub root: &'a str,
    /// The output files the finalizer sees, relative to `root` and sorted:
    /// the ones its `files` globs match.
    pub files: Vec<&'a str>,
}

impl<'a> Pack<'a> {
    pub(crate) fn new(id: &'a str, root: &'a str, files: Vec<&'a str>) -> Self {
        Self { id, root, files }
    }

    /// Read the transformed content of a path in the filtered pack snapshot.
    /// JSON is compact UTF-8 text. The finalizer reruns if this input changes.
    pub fn read(&self, path: &str) -> Option<Vec<u8>> {
        let index = self.files.binary_search(&path).ok()?;
        read_input(index as u32)
    }

    /// Read a UTF-8 file from the filtered pack snapshot.
    pub fn read_text(&self, path: &str) -> Option<String> {
        String::from_utf8(self.read(path)?).ok()
    }
}

#[cfg(target_arch = "wasm32")]
fn read_input(index: u32) -> Option<Vec<u8>> {
    #[link(wasm_import_module = "salp")]
    unsafe extern "C" {
        fn read_input(index: u32, ptr: *mut u8, capacity: u32) -> u32;
    }
    // Query the byte length first. Zero means the host denied the read.
    let len = unsafe { read_input(index, std::ptr::null_mut(), 0) }.checked_sub(1)?;
    let mut bytes = vec![0; len as usize];
    // The guest owns this buffer; the host checks the range before writing.
    let result = unsafe { read_input(index, bytes.as_mut_ptr(), len) };
    (result == len + 1).then_some(bytes)
}

#[cfg(not(target_arch = "wasm32"))]
fn read_input(_index: u32) -> Option<Vec<u8>> {
    None
}

/// A file generated by a build hook. The hook determines the path base.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct File {
    pub path: String,
    pub content: Vec<u8>,
}

impl File {
    pub fn new(path: impl Into<String>, content: impl Into<Vec<u8>>) -> Self {
        Self {
            path: path.into(),
            content: content.into(),
        }
    }
}

/// What a loader gets for one file.
#[derive(Debug, Clone)]
pub struct LoadInput<'a> {
    /// The project path of the file, such as `BP/entities/pig.notes`.
    pub path: &'a str,
    pub source: &'a [u8],
    /// The loader's `options` from `salp.build.loaders` in `config.json`, as a JSON
    /// object. By convention, `transformers` lists transformer statements to
    /// apply to every file: pass them on in [`LoadContent::Content`].
    pub options: &'a str,
}

impl LoadInput<'_> {
    /// The source as text, when it is UTF-8.
    pub fn text(&self) -> Option<&str> {
        std::str::from_utf8(self.source).ok()
    }
}

/// The content produced by a loader.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum LoadContent {
    Content {
        value: OwnedContent,
        /// Transformer statements to run on the loaded content.
        transformers: Vec<String>,
    },
    /// Copy the original bytes without running transformers.
    Passthrough,
}

/// A loaded file and its additional build outputs.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Loaded {
    pub content: LoadContent,
    /// Keep this file available as an input but do not emit it.
    pub omit_file: bool,
    /// Generated source files. Paths beginning with `./` or `../` are relative
    /// to the input's directory; other paths are relative to the project root.
    /// Salp runs the usual loaders and transformers on these files.
    pub virtual_files: Vec<File>,
}

impl Loaded {
    pub fn json(text: impl Into<String>) -> Self {
        Self::new(Content::Json(text.into()))
    }

    pub fn new(value: OwnedContent) -> Self {
        Self {
            content: LoadContent::Content {
                value,
                transformers: Vec::new(),
            },
            omit_file: false,
            virtual_files: Vec::new(),
        }
    }

    pub fn passthrough() -> Self {
        Self {
            content: LoadContent::Passthrough,
            omit_file: false,
            virtual_files: Vec::new(),
        }
    }
}

/// What a transformer gets for one file.
#[derive(Debug, Clone)]
pub struct TransformInput<'a> {
    /// The project path of the file, such as `BP/entities/pig.json`.
    pub path: &'a str,
    /// The file's current content. JSON is compact UTF-8 text.
    pub content: HookContent<'a>,
    /// The arguments in `(…)` of the statement that asked for it, or the
    /// files it `reads`.
    pub args: Vec<&'a str>,
    /// Typed positional arguments as a JSON array for schema-backed transformers.
    /// `args` then holds just the resolved dependency paths.
    pub arguments_json: Option<&'a str>,
    /// The options in `<…>`, as a JSON object.
    pub options: &'a str,
}

impl TransformInput<'_> {
    /// Read a resolved dependency by its project path in `args`.
    /// JSON dependencies are returned as compact UTF-8; other files as bytes.
    pub fn dependency(&self, path: &str) -> Option<Vec<u8>> {
        let index = self.args.iter().position(|arg| *arg == path)?;
        read_input(index as u32)
    }

    pub fn dependency_text(&self, path: &str) -> Option<String> {
        String::from_utf8(self.dependency(path)?).ok()
    }
}

/// The result of a transformer. Omitting a file affects output only; other
/// transformers can still read its transformed content.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Transformed {
    /// Replacement content, or `None` to keep the previous content.
    pub content: Option<OwnedContent>,
    pub omit_file: bool,
    /// Resolved dependency paths from the current invocation's `args`.
    pub omit_dependencies: Vec<String>,
}

impl Transformed {
    pub fn json(content: impl Into<String>) -> Self {
        Self::replace(Content::Json(content.into()))
    }

    pub fn replace(content: OwnedContent) -> Self {
        Self {
            content: Some(content),
            ..Self::default()
        }
    }
}

/// A scalar value.
#[derive(Debug, Clone, PartialEq)]
pub enum Scalar {
    Null,
    Bool(bool),
    /// Must be finite.
    Number(f64),
    /// A finite number written in JSON syntax, retained without rounding.
    /// Normalize the source spelling to JSON and omit surrounding whitespace.
    NumberLiteral(String),
    String(String),
}

impl From<bool> for Scalar {
    fn from(value: bool) -> Self {
        Self::Bool(value)
    }
}

impl From<f64> for Scalar {
    fn from(value: f64) -> Self {
        Self::Number(value)
    }
}

impl From<i64> for Scalar {
    fn from(value: i64) -> Self {
        Self::NumberLiteral(value.to_string())
    }
}

impl From<u64> for Scalar {
    fn from(value: u64) -> Self {
        Self::NumberLiteral(value.to_string())
    }
}

impl From<&str> for Scalar {
    fn from(value: &str) -> Self {
        Self::String(value.to_owned())
    }
}

impl From<String> for Scalar {
    fn from(value: String) -> Self {
        Self::String(value)
    }
}

/// What a completion inserts.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CompletionKind {
    /// A new member of an object.
    Property,
    /// The value of an existing member or array item.
    Value,
    /// A position that admits either a property or a scalar, such as a new
    /// item of a block sequence.
    PropertyOrValue,
}

/// Where a completion goes.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Completion {
    pub kind: CompletionKind,
    /// The text an accepted candidate replaces. Salp filters candidates by
    /// the text between its start and the cursor.
    pub range: Range<usize>,
    /// For a property, the path of the receiving object. For a value, the
    /// path of that value. [`CompletionKind::PropertyOrValue`] uses the same
    /// path for both lookups. `[]` is the document root.
    pub path: Vec<PathSegment>,
    /// Passed back to [`Language::completion_edit`] and [`Language::format`]
    /// unchanged, for anything worked out in [`Language::complete`].
    pub data: u32,
}

/// One step of a path into a document.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PathSegment {
    Key(String),
    Index(usize),
}

/// A completion candidate from Salp's schemas.
#[derive(Debug, Clone, Copy)]
pub struct Candidate<'a> {
    /// The property name when the candidate inserts a property.
    pub key: Option<&'a str>,
    /// The value as JSON text, such as `20`, `"text"` or `{}`.
    pub value: &'a str,
}

/// A plain-text completion edit with an optional UTF-8 cursor offset.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CompletionEdit {
    /// The literal text that replaces [`Completion::range`].
    pub text: String,
    /// A UTF-8 byte boundary within `text`. `None` leaves placement to the editor.
    pub cursor: Option<usize>,
}

/// A diagnostic category the host can ask a language to repair.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[non_exhaustive]
pub enum QuickFixKind {
    /// A syntax issue reported by the language's projection.
    Syntax,
    /// A schema type check failed at a value and accepts a string.
    ExpectedString,
}

#[derive(Debug, Clone)]
pub struct QuickFixRequest<'a> {
    pub kind: QuickFixKind,
    /// The current diagnostic's message, as reported for the authored source.
    pub message: &'a str,
    /// The diagnostic's UTF-8 byte range in the authored source.
    pub range: Range<usize>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct QuickFix {
    pub title: String,
    /// The UTF-8 byte range to replace in the same source.
    pub range: Range<usize>,
    pub text: String,
}

/// A language's view of its source: nested values with source ranges.
///
/// Containers take a closure that writes their contents. In an object, write
/// each member as a [`key`](Document::key) followed by its value.
#[derive(Debug, Default)]
pub struct Document {
    encoder: wire::DocumentEncoder,
}

impl Document {
    #[doc(hidden)]
    pub fn new(source_len: usize) -> Self {
        Self {
            encoder: wire::DocumentEncoder::new(source_len),
        }
    }

    pub fn object(&mut self, range: Range<usize>, body: impl FnOnce(&mut Self)) {
        self.encoder.record(wire::Kind::Object, range, "");
        body(self);
        self.encoder.record(wire::Kind::Close, 0..0, "");
    }

    pub fn array(&mut self, range: Range<usize>, body: impl FnOnce(&mut Self)) {
        self.encoder.record(wire::Kind::Array, range, "");
        body(self);
        self.encoder.record(wire::Kind::Close, 0..0, "");
    }

    /// The key of the next member; `range` covers the key as written.
    pub fn key(&mut self, name: &str, range: Range<usize>) {
        self.encoder.record(wire::Kind::Key, range, name);
    }

    /// A scalar value; `range` covers the value as written, quotes included.
    pub fn value(&mut self, value: impl Into<Scalar>, range: Range<usize>) {
        self.encoder.scalar(&value.into(), range);
    }

    /// A value the author has not finished typing. Schemas skip it.
    pub fn missing(&mut self, range: Range<usize>) {
        self.encoder.record(wire::Kind::Missing, range, "");
    }

    pub fn error(&mut self, message: &str, range: Range<usize>) {
        self.encoder.record(wire::Kind::Error, range, message);
    }

    pub fn warning(&mut self, message: &str, range: Range<usize>) {
        self.encoder.record(wire::Kind::Warning, range, message);
    }

    /// A transformer statement such as `@import(BP/base.json)` that builds
    /// apply to this file, like a JSON file's leading transformer comment.
    pub fn transformer(&mut self, statement: &str, range: Range<usize>) {
        self.encoder
            .record(wire::Kind::Transformer, range, statement);
    }

    /// Report the byte range of one transformer header line's body, excluding
    /// its comment marker and line ending. The host preserves source offsets
    /// for the build and editor. Report lines in source order, including empty
    /// comment bodies and unfinished directives.
    pub fn transformer_header_line(&mut self, body: Range<usize>) {
        self.encoder
            .record(wire::Kind::TransformerHeaderLine, body, "");
    }

    /// Source that also stands for values elsewhere in the document, such as
    /// a YAML anchor that aliases repeat. An edit inside `range` makes Salp
    /// read the whole file again instead of replacing one scalar.
    pub fn repeated(&mut self, range: Range<usize>) {
        self.encoder.record(wire::Kind::Repeated, range, "");
    }

    #[doc(hidden)]
    pub fn finish(self) -> Vec<u8> {
        self.encoder.finish()
    }
}

/// An exported value, kept for the guest's lifetime.
#[doc(hidden)]
pub fn __export_value<T: 'static>(value: T) -> &'static T {
    Box::leak(Box::new(value))
}

/// Export a language, transformers, loaders, finalizers and check rules from a `cdylib`
/// crate built for WebAssembly. Each part is optional and they can come in any order; a
/// crate exports once.
///
/// ```ignore
/// salp_extension::export! {
///     language: Notes,
///     transformers: { "shout" => Shout },
///     loaders: { "notes" => NotesLoader },
///     finalizers: { "itemIndex" => ItemIndex },
///     rules: { "no-todo" => NoTodo },
/// }
/// ```
///
/// The guest entry point cannot be used as a safe Rust function.
///
/// ```compile_fail
/// salp_extension::export! { loaders: {} }
/// let _: extern "C" fn(u32, u32, u32) -> u32 = __salp_extension_exports::salp_call;
/// ```
#[macro_export]
macro_rules! export {
    (@chain $exports:expr ;) => { $exports };
    (@chain $exports:expr ; language: $language:expr $(, $($rest:tt)*)?) => {
        $crate::export!(@chain $exports.language($crate::__export_value($language)) ; $($($rest)*)?)
    };
    (
        @chain $exports:expr ;
        transformers: { $($name:literal => $value:expr),* $(,)? } $(, $($rest:tt)*)?
    ) => {
        $crate::export!(@chain $exports $(.transformer($name, $crate::__export_value($value)))* ; $($($rest)*)?)
    };
    (
        @chain $exports:expr ;
        loaders: { $($name:literal => $value:expr),* $(,)? } $(, $($rest:tt)*)?
    ) => {
        $crate::export!(@chain $exports $(.loader($name, $crate::__export_value($value)))* ; $($($rest)*)?)
    };
    (
        @chain $exports:expr ;
        finalizers: { $($name:literal => $value:expr),* $(,)? } $(, $($rest:tt)*)?
    ) => {
        $crate::export!(@chain $exports $(.finalizer($name, $crate::__export_value($value)))* ; $($($rest)*)?)
    };
    (
        @chain $exports:expr ;
        rules: { $($name:literal => $value:expr),* $(,)? } $(, $($rest:tt)*)?
    ) => {
        $crate::export!(@chain $exports $(.rule($name, $crate::__export_value($value)))* ; $($($rest)*)?)
    };
    (@chain $exports:expr ; $($unknown:tt)*) => {
        compile_error!(concat!(
            "`export!` sections are `language`, `transformers`, `loaders`, `finalizers` and `rules`; found `",
            stringify!($($unknown)*),
            "`"
        ))
    };
    ($($sections:tt)+) => {
        #[doc(hidden)]
        pub mod __salp_extension_exports {
            use super::*;

            #[no_mangle]
            pub extern "C" fn salp_abi_version() -> u32 {
                $crate::wire::ABI_VERSION
            }

            #[cfg(target_arch = "wasm32")]
            #[no_mangle]
            pub extern "C" fn salp_alloc(len: u32) -> u32 {
                $crate::wire::guest::alloc(len)
            }

            ::std::thread_local! {
                // Built on the first call and kept for the guest's lifetime.
                static EXPORTS: $crate::wire::Exports<'static> =
                    $crate::export!(@chain $crate::wire::Exports::new() ; $($sections)+);
            }

            /// # Safety
            /// The host must transfer exclusive ownership of the initialized
            /// buffer returned by `salp_alloc(len)` exactly once.
            #[cfg(target_arch = "wasm32")]
            #[no_mangle]
            pub unsafe extern "C" fn salp_call(hook: u32, ptr: u32, len: u32) -> u32 {
                // SAFETY: the host supplies the allocation as required above.
                EXPORTS.with(|exports| unsafe { $crate::wire::guest::call(exports, hook, ptr, len) })
            }
        }
    };
}

/// Export a [`Language`]: shorthand for `export! { language: … }`.
#[macro_export]
macro_rules! export_language {
    ($language:expr) => {
        $crate::export!(language: $language);
    };
}
