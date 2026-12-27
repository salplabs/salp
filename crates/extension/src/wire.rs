//! The byte protocol between Salp and a language. Guests encode with it and
//! the host decodes with it, so both sides share one definition. Integers are
//! little-endian `u32`; ranges are byte offsets into the source.
//!
//! The guest exports `memory`, `salp_abi_version() -> u32`,
//! `salp_alloc(len) -> ptr` and `salp_call(hook, ptr, len) -> ptr`. The host
//! writes a request into memory from `salp_alloc` (the guest takes ownership).
//! `salp_call` returns the address of two words, the response's pointer and
//! length; the response stays valid until the next call.
//!
//! Safe Rust cannot pass arbitrary addresses to the guest.
//!
//! ```compile_fail
//! use salp_extension::wire::{guest, Exports};
//! let _: fn(&Exports<'_>, u32, u32, u32) -> u32 = guest::call;
//! ```

use std::ops::Range;

use crate::{
    BuildMode, Candidate, Completion, CompletionEdit, CompletionKind, Content, EncodeInput, File,
    Finalizer, Finding, HookContent, Language, LoadContent, LoadInput, Loaded, Loader,
    OwnedContent, Pack, PathSegment, QuickFix, QuickFixKind, QuickFixRequest, Rule, Scalar,
    TransformInput, Transformed, Transformer,
};

pub const ABI_VERSION: u32 = 6;

/// Request: the source. Response: a document.
pub const HOOK_PROJECT: u32 = 0;
/// Request: the scalar text. Response: empty, or a one-value document.
pub const HOOK_SCALAR: u32 = 1;
/// Request: `offset`, then the source. Response: empty, or a completion.
pub const HOOK_COMPLETE: u32 = 2;
/// Request: a completion, a count, then candidates. Response: the texts.
pub const HOOK_FORMAT: u32 = 3;
/// Request: transformer name, path, arguments, options and content.
/// Response: `0`, optional content and omission effects; or `1` and a message.
pub const HOOK_TRANSFORM: u32 = 4;
/// Request: loader name, path, options and source. Response: `0`, the
/// content and loader effects; or `1` and a message.
pub const HOOK_LOAD: u32 = 5;
/// Request: finalizer name, pack id, pack root, options, and selected paths.
/// Response: `0` and generated files, or `1` and a message.
pub const HOOK_FINALIZE: u32 = 6;
/// Request: loader name, output path, compile mode, and transformed content.
/// Response: `0` and output bytes, `1` and a message, or `2` for the default encoder.
pub const HOOK_ENCODE: u32 = 7;
/// Request: rule name, file path, and source. Response: findings or an error.
pub const HOOK_LINT: u32 = 8;
/// Request: transformer name, source path and arguments. Response: rewritten arguments or an error.
pub const HOOK_RESOLVE: u32 = 9;
/// Request: diagnostic category, byte range, message and source. Response: optional edit.
pub const HOOK_QUICK_FIX: u32 = 10;

/// The hooks a guest exports.
#[derive(Default)]
pub struct Exports<'a> {
    language: Option<&'a dyn Language>,
    transformers: Vec<(&'a str, &'a dyn Transformer)>,
    loaders: Vec<(&'a str, &'a dyn Loader)>,
    finalizers: Vec<(&'a str, &'a dyn Finalizer)>,
    rules: Vec<(&'a str, &'a dyn Rule)>,
}

impl<'a> Exports<'a> {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn language(mut self, language: &'a dyn Language) -> Self {
        self.language = Some(language);
        self
    }

    pub fn transformer(mut self, name: &'a str, transformer: &'a dyn Transformer) -> Self {
        self.transformers.push((name, transformer));
        self
    }

    pub fn loader(mut self, name: &'a str, loader: &'a dyn Loader) -> Self {
        self.loaders.push((name, loader));
        self
    }

    pub fn finalizer(mut self, name: &'a str, finalizer: &'a dyn Finalizer) -> Self {
        self.finalizers.push((name, finalizer));
        self
    }

    pub fn rule(mut self, name: &'a str, rule: &'a dyn Rule) -> Self {
        self.rules.push((name, rule));
        self
    }
}

const MAGIC: &[u8; 4] = b"SLD1";
const HEADER: usize = 16;
const RECORD: usize = 20;
const NONE: u32 = u32::MAX;

/// Document records: `kind, start, end, text_start, text_end`, where the text
/// range addresses the UTF-8 text pool after the records.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[repr(u32)]
pub enum Kind {
    Null = 0,
    True = 1,
    False = 2,
    Number = 3,
    String = 4,
    Object = 5,
    Array = 6,
    Key = 7,
    Missing = 8,
    Error = 9,
    Close = 10,
    Warning = 11,
    Transformer = 12,
    Repeated = 13,
    NumberLiteral = 14,
    TransformerHeaderLine = 15,
}

impl Kind {
    fn from_u32(value: u32) -> Option<Self> {
        Some(match value {
            0 => Self::Null,
            1 => Self::True,
            2 => Self::False,
            3 => Self::Number,
            4 => Self::String,
            5 => Self::Object,
            6 => Self::Array,
            7 => Self::Key,
            8 => Self::Missing,
            9 => Self::Error,
            10 => Self::Close,
            11 => Self::Warning,
            12 => Self::Transformer,
            13 => Self::Repeated,
            14 => Self::NumberLiteral,
            15 => Self::TransformerHeaderLine,
            _ => return None,
        })
    }
}

#[derive(Debug, Default)]
pub struct DocumentEncoder {
    source_len: u32,
    records: Vec<u32>,
    text: String,
}

impl DocumentEncoder {
    pub fn new(source_len: usize) -> Self {
        Self {
            source_len: offset(source_len),
            ..Self::default()
        }
    }

    pub fn record(&mut self, kind: Kind, range: Range<usize>, text: &str) {
        let start = offset(self.text.len());
        self.text.push_str(text);
        self.records.extend([
            kind as u32,
            offset(range.start),
            offset(range.end),
            start,
            offset(self.text.len()),
        ]);
    }

    pub fn scalar(&mut self, value: &Scalar, range: Range<usize>) {
        match value {
            Scalar::Null => self.record(Kind::Null, range, ""),
            Scalar::Bool(true) => self.record(Kind::True, range, ""),
            Scalar::Bool(false) => self.record(Kind::False, range, ""),
            Scalar::Number(number) => self.record(Kind::Number, range, &number.to_string()),
            Scalar::NumberLiteral(number) => self.record(Kind::NumberLiteral, range, number),
            Scalar::String(text) => self.record(Kind::String, range, text),
        }
    }

    pub fn finish(self) -> Vec<u8> {
        let mut out = Vec::with_capacity(HEADER + self.records.len() * 4 + self.text.len());
        out.extend_from_slice(MAGIC);
        for word in [
            self.source_len,
            offset(self.records.len() / 5),
            offset(self.text.len()),
        ] {
            out.extend_from_slice(&word.to_le_bytes());
        }
        for word in self.records {
            out.extend_from_slice(&word.to_le_bytes());
        }
        out.extend_from_slice(self.text.as_bytes());
        out
    }
}

/// Ranges and lengths are `u32` on the wire; Salp rejects larger sources.
fn offset(value: usize) -> u32 {
    u32::try_from(value).unwrap_or(NONE)
}

/// One decoded document record.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Record<'a> {
    pub kind: Kind,
    pub range: Range<usize>,
    pub text: &'a str,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WireError(pub &'static str);

impl std::fmt::Display for WireError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(self.0)
    }
}

impl std::error::Error for WireError {}

/// The records of an encoded document whose source was `source_len` bytes.
pub fn read_document(
    bytes: &[u8],
    source_len: usize,
) -> Result<impl Iterator<Item = Result<Record<'_>, WireError>>, WireError> {
    let invalid = WireError("invalid language document");
    if bytes.get(..4) != Some(MAGIC.as_slice()) || bytes.len() < HEADER {
        return Err(invalid);
    }
    let word = |at: usize| read_u32(bytes, at).ok_or(invalid.clone());
    if word(4)? as usize != source_len {
        return Err(WireError("language document does not match its source"));
    }
    let count = word(8)? as usize;
    let text_len = word(12)? as usize;
    let records_end = count
        .checked_mul(RECORD)
        .and_then(|size| size.checked_add(HEADER))
        .ok_or(invalid.clone())?;
    if records_end.checked_add(text_len) != Some(bytes.len()) {
        return Err(invalid);
    }
    let text = std::str::from_utf8(&bytes[records_end..])
        .map_err(|_| WireError("language document text is not UTF-8"))?;
    Ok((0..count).map(move |index| {
        let at = HEADER + index * RECORD;
        let word = |field: usize| read_u32(bytes, at + field * 4).unwrap_or(NONE) as usize;
        let kind = Kind::from_u32(word(0) as u32).ok_or(WireError("unknown record kind"))?;
        let text = text
            .get(word(3)..word(4))
            .ok_or(WireError("record text is out of bounds"))?;
        Ok(Record {
            kind,
            range: word(1)..word(2),
            text,
        })
    }))
}

fn read_u32(bytes: &[u8], at: usize) -> Option<u32> {
    Some(u32::from_le_bytes(bytes.get(at..at + 4)?.try_into().ok()?))
}

pub fn encode_complete_request(source: &str, offset_in_source: usize) -> Vec<u8> {
    let mut out = Vec::with_capacity(4 + source.len());
    out.extend_from_slice(&offset(offset_in_source).to_le_bytes());
    out.extend_from_slice(source.as_bytes());
    out
}

fn encode_completion(completion: &Completion, out: &mut Vec<u8>) {
    let kind = match completion.kind {
        CompletionKind::Property => 0,
        CompletionKind::Value => 1,
        CompletionKind::PropertyOrValue => 2,
    };
    for word in [
        kind,
        offset(completion.range.start),
        offset(completion.range.end),
        completion.data,
        offset(completion.path.len()),
    ] {
        out.extend_from_slice(&word.to_le_bytes());
    }
    for segment in &completion.path {
        match segment {
            PathSegment::Key(key) => {
                out.extend_from_slice(&offset(key.len()).to_le_bytes());
                out.extend_from_slice(key.as_bytes());
            }
            PathSegment::Index(index) => {
                out.extend_from_slice(&NONE.to_le_bytes());
                out.extend_from_slice(&offset(*index).to_le_bytes());
            }
        }
    }
}

pub fn decode_completion(bytes: &[u8]) -> Result<Completion, WireError> {
    read_completion(&mut Reader { bytes, at: 0 })
}

fn read_completion(reader: &mut Reader<'_>) -> Result<Completion, WireError> {
    let kind = match reader.u32()? {
        0 => CompletionKind::Property,
        1 => CompletionKind::Value,
        2 => CompletionKind::PropertyOrValue,
        _ => return Err(WireError("invalid completion")),
    };
    let range = reader.u32()? as usize..reader.u32()? as usize;
    let data = reader.u32()?;
    let path = (0..reader.u32()?)
        .map(|_| match reader.u32()? {
            NONE => Ok(PathSegment::Index(reader.u32()? as usize)),
            len => Ok(PathSegment::Key(reader.text(len as usize)?.to_owned())),
        })
        .collect::<Result<_, WireError>>()?;
    Ok(Completion {
        kind,
        range,
        path,
        data,
    })
}

pub fn encode_format_request(completion: &Completion, candidates: &[Candidate<'_>]) -> Vec<u8> {
    let mut out = Vec::new();
    encode_completion(completion, &mut out);
    out.extend_from_slice(&offset(candidates.len()).to_le_bytes());
    for candidate in candidates {
        let key = candidate.key.unwrap_or_default();
        let key_len = candidate.key.map_or(NONE, |key| offset(key.len()));
        out.extend_from_slice(&key_len.to_le_bytes());
        out.extend_from_slice(key.as_bytes());
        out.extend_from_slice(&offset(candidate.value.len()).to_le_bytes());
        out.extend_from_slice(candidate.value.as_bytes());
    }
    out
}

fn push_text(out: &mut Vec<u8>, text: &str) {
    push_bytes(out, text.as_bytes());
}

fn push_bytes(out: &mut Vec<u8>, bytes: &[u8]) {
    out.extend_from_slice(&offset(bytes.len()).to_le_bytes());
    out.extend_from_slice(bytes);
}

/// A boolean as [`Reader::boolean`] reads it.
fn push_bool(out: &mut Vec<u8>, value: bool) {
    out.extend_from_slice(&u32::from(value).to_le_bytes());
}

fn push_strings(out: &mut Vec<u8>, strings: &[String]) {
    out.extend_from_slice(&offset(strings.len()).to_le_bytes());
    for text in strings {
        push_text(out, text);
    }
}

fn push_files(out: &mut Vec<u8>, files: &[File]) {
    out.extend_from_slice(&offset(files.len()).to_le_bytes());
    for file in files {
        push_text(out, &file.path);
        push_bytes(out, &file.content);
    }
}

fn push_content(out: &mut Vec<u8>, content: HookContent<'_>) {
    let (kind, bytes) = match content {
        Content::Json(json) => (0u32, json.as_bytes()),
        Content::Text(text) => (1, text.as_bytes()),
        Content::Bytes(bytes) => (2, bytes),
    };
    out.extend_from_slice(&kind.to_le_bytes());
    push_bytes(out, bytes);
}

fn read_content<'a>(reader: &mut Reader<'a>) -> Result<HookContent<'a>, WireError> {
    Ok(match reader.u32()? {
        0 => Content::Json(reader.string()?),
        1 => Content::Text(reader.string()?),
        2 => {
            let len = reader.u32()? as usize;
            Content::Bytes(reader.bytes(len)?)
        }
        _ => return Err(WireError("invalid content kind")),
    })
}

fn read_owned_content(reader: &mut Reader<'_>) -> Result<OwnedContent, WireError> {
    Ok(match read_content(reader)? {
        Content::Json(json) => Content::Json(json.to_owned()),
        Content::Text(text) => Content::Text(text.to_owned()),
        Content::Bytes(bytes) => Content::Bytes(bytes.to_vec()),
    })
}

pub fn encode_resolve_request(name: &str, path: &str, arguments: &[String]) -> Vec<u8> {
    let mut out = Vec::new();
    push_text(&mut out, name);
    push_text(&mut out, path);
    push_strings(&mut out, arguments);
    out
}

pub fn decode_resolve_response(bytes: &[u8]) -> Result<Result<Vec<String>, String>, WireError> {
    let mut reader = Reader { bytes, at: 0 };
    match reader.u32()? {
        0 => Ok(Ok(reader.strings()?)),
        1 => Ok(Err(reader.string()?.to_owned())),
        _ => Err(WireError("invalid resolve response")),
    }
}

pub fn encode_transform_request(name: &str, input: &TransformInput<'_>) -> Vec<u8> {
    // Content dominates the request; reserving it saves regrowing.
    let content = match input.content {
        Content::Json(text) | Content::Text(text) => text.len(),
        Content::Bytes(bytes) => bytes.len(),
    };
    let mut out = Vec::with_capacity(content + input.options.len() + 64);
    push_text(&mut out, name);
    push_text(&mut out, input.path);
    out.extend_from_slice(&offset(input.args.len()).to_le_bytes());
    for argument in &input.args {
        push_text(&mut out, argument);
    }
    push_bool(&mut out, input.arguments_json.is_some());
    if let Some(arguments) = input.arguments_json {
        push_text(&mut out, arguments);
    }
    push_text(&mut out, input.options);
    push_content(&mut out, input.content);
    out
}

/// The transformed content and effects, or the transformer's error message.
pub fn decode_transform_response(bytes: &[u8]) -> Result<Result<Transformed, String>, WireError> {
    let mut reader = Reader { bytes, at: 0 };
    match reader.u32()? {
        0 => {
            let content = if reader.boolean()? {
                Some(read_owned_content(&mut reader)?)
            } else {
                None
            };
            let omit_file = reader.boolean()?;
            let omit_dependencies = reader.strings()?;
            reader.finish("invalid transform response")?;
            Ok(Ok(Transformed {
                content,
                omit_file,
                omit_dependencies,
            }))
        }
        1 => Ok(Err(reader.string()?.to_owned())),
        _ => Err(WireError("invalid transform response")),
    }
}

pub fn encode_load_request(name: &str, input: &LoadInput<'_>) -> Vec<u8> {
    let mut out = Vec::with_capacity(input.source.len() + 64);
    push_text(&mut out, name);
    push_text(&mut out, input.path);
    push_text(&mut out, input.options);
    out.extend_from_slice(&offset(input.source.len()).to_le_bytes());
    out.extend_from_slice(input.source);
    out
}

/// A loaded file with its output path.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LoadResponse {
    pub loaded: Loaded,
    pub output_path: String,
}

/// The loaded file, or the loader's error message.
pub fn decode_load_response(bytes: &[u8]) -> Result<Result<LoadResponse, String>, WireError> {
    let mut reader = Reader { bytes, at: 0 };
    match reader.u32()? {
        0 => {
            let output_path = reader.string()?.to_owned();
            let content = match reader.u32()? {
                0 => LoadContent::Content {
                    value: read_owned_content(&mut reader)?,
                    transformers: reader.strings()?,
                },
                1 => LoadContent::Passthrough,
                _ => return Err(WireError("invalid loader content")),
            };
            let omit_file = reader.boolean()?;
            let virtual_files = reader.files()?;
            Ok(Ok(LoadResponse {
                loaded: Loaded {
                    content,
                    omit_file,
                    virtual_files,
                },
                output_path,
            }))
        }
        1 => Ok(Err(reader.string()?.to_owned())),
        _ => Err(WireError("invalid load response")),
    }
}

pub fn encode_output_request(name: &str, input: &EncodeInput<'_>) -> Vec<u8> {
    let mut out = Vec::new();
    push_text(&mut out, name);
    push_text(&mut out, input.path);
    push_bool(&mut out, input.mode == BuildMode::Production);
    push_content(&mut out, input.content);
    out
}

pub fn decode_encode_response(bytes: &[u8]) -> Result<Result<Option<Vec<u8>>, String>, WireError> {
    let mut reader = Reader { bytes, at: 0 };
    match reader.u32()? {
        0 => {
            let len = reader.u32()? as usize;
            Ok(Ok(Some(reader.bytes(len)?.to_vec())))
        }
        1 => Ok(Err(reader.string()?.to_owned())),
        2 => Ok(Ok(None)),
        _ => Err(WireError("invalid encode response")),
    }
}

/// What the host sends a finalizer: its pack and the files it sees.
pub struct FinalizeRequest<'a> {
    pub id: &'a str,
    pub root: &'a str,
    pub options: &'a str,
    /// Pack-relative paths, sorted. File contents are read through a host import.
    pub files: &'a [String],
}

pub fn encode_finalize_request(name: &str, request: &FinalizeRequest<'_>) -> Vec<u8> {
    let mut out = Vec::new();
    push_text(&mut out, name);
    push_text(&mut out, request.id);
    push_text(&mut out, request.root);
    push_text(&mut out, request.options);
    out.extend_from_slice(&offset(request.files.len()).to_le_bytes());
    for path in request.files {
        push_text(&mut out, path);
    }
    out
}

/// What a finalizer wrote.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FinalizeResponse {
    pub files: Vec<File>,
}

pub fn decode_finalize_response(
    bytes: &[u8],
) -> Result<Result<FinalizeResponse, String>, WireError> {
    let mut reader = Reader { bytes, at: 0 };
    match reader.u32()? {
        0 => Ok(Ok(FinalizeResponse {
            files: reader.files()?,
        })),
        1 => Ok(Err(reader.string()?.to_owned())),
        _ => Err(WireError("invalid finalize response")),
    }
}

pub fn encode_lint_request(name: &str, path: &str, source: &str) -> Vec<u8> {
    let mut out = Vec::new();
    push_text(&mut out, name);
    push_text(&mut out, path);
    push_text(&mut out, source);
    out
}

pub fn decode_lint_response(bytes: &[u8]) -> Result<Result<Vec<Finding>, String>, WireError> {
    let mut reader = Reader { bytes, at: 0 };
    match reader.u32()? {
        0 => {
            let findings = (0..reader.u32()?)
                .map(|_| {
                    let message = reader.string()?.to_owned();
                    let range = if reader.boolean()? {
                        Some(reader.u32()? as usize..reader.u32()? as usize)
                    } else {
                        None
                    };
                    let replacement = if reader.boolean()? {
                        Some(reader.string()?.to_owned())
                    } else {
                        None
                    };
                    Ok(Finding {
                        message,
                        range,
                        replacement,
                    })
                })
                .collect::<Result<_, WireError>>()?;
            Ok(Ok(findings))
        }
        1 => Ok(Err(reader.string()?.to_owned())),
        _ => Err(WireError("invalid rule response")),
    }
}

/// The strings of a format response, one per candidate.
pub fn decode_strings(bytes: &[u8]) -> Result<Vec<String>, WireError> {
    let mut reader = Reader { bytes, at: 0 };
    read_strings(&mut reader)
}

fn read_strings(reader: &mut Reader<'_>) -> Result<Vec<String>, WireError> {
    let count = reader.u32()? as usize;
    (0..count)
        .map(|_| {
            let len = reader.u32()? as usize;
            reader.text(len).map(str::to_owned)
        })
        .collect()
}

const OMIT_COMPLETION: u32 = NONE - 1;

pub fn encode_quick_fix_request(source: &str, request: QuickFixRequest<'_>) -> Vec<u8> {
    let kind = match request.kind {
        QuickFixKind::Syntax => 0u32,
        QuickFixKind::ExpectedString => 1,
    };
    let mut out = Vec::with_capacity(16 + request.message.len() + source.len());
    out.extend_from_slice(&kind.to_le_bytes());
    out.extend_from_slice(&offset(request.range.start).to_le_bytes());
    out.extend_from_slice(&offset(request.range.end).to_le_bytes());
    push_text(&mut out, request.message);
    out.extend_from_slice(source.as_bytes());
    out
}

pub fn decode_quick_fix(bytes: &[u8], source: &str) -> Result<Option<QuickFix>, WireError> {
    if bytes.is_empty() {
        return Ok(None);
    }
    let mut reader = Reader { bytes, at: 0 };
    let range = reader.u32()? as usize..reader.u32()? as usize;
    let title = reader.string()?;
    let text = reader.string()?;
    reader.finish("unexpected quick fix data")?;
    if source.get(range.clone()).is_none() || title.trim().is_empty() || title.len() > 256 {
        return Err(WireError("invalid quick fix edit"));
    }
    Ok(Some(QuickFix {
        title: title.to_owned(),
        range,
        text: text.to_owned(),
    }))
}

/// Older guests send just the text array. An optional trailing word per
/// candidate carries a cursor offset or marks an omitted candidate.
pub fn decode_completion_edits(bytes: &[u8]) -> Result<Vec<Option<CompletionEdit>>, WireError> {
    let mut reader = Reader { bytes, at: 0 };
    let texts = read_strings(&mut reader)?;
    let has_metadata = reader.at < bytes.len();
    let edits = texts
        .into_iter()
        .map(|text| {
            let cursor = if has_metadata { reader.u32()? } else { NONE };
            match cursor {
                OMIT_COMPLETION => Ok(None),
                NONE => Ok(Some(CompletionEdit { text, cursor: None })),
                cursor if text.is_char_boundary(cursor as usize) => Ok(Some(CompletionEdit {
                    text,
                    cursor: Some(cursor as usize),
                })),
                _ => Err(WireError("invalid completion cursor")),
            }
        })
        .collect::<Result<_, _>>()?;
    if reader.at != bytes.len() {
        return Err(WireError("unexpected completion metadata"));
    }
    Ok(edits)
}

struct Reader<'a> {
    bytes: &'a [u8],
    at: usize,
}

impl<'a> Reader<'a> {
    fn u32(&mut self) -> Result<u32, WireError> {
        let value = read_u32(self.bytes, self.at).ok_or(WireError("truncated request"))?;
        self.at += 4;
        Ok(value)
    }

    /// Fail on bytes left over: the other side wrote a newer or broken frame.
    fn finish(&self, message: &'static str) -> Result<(), WireError> {
        if self.at == self.bytes.len() {
            Ok(())
        } else {
            Err(WireError(message))
        }
    }

    fn boolean(&mut self) -> Result<bool, WireError> {
        match self.u32()? {
            0 => Ok(false),
            1 => Ok(true),
            _ => Err(WireError("invalid boolean")),
        }
    }

    fn strings(&mut self) -> Result<Vec<String>, WireError> {
        (0..self.u32()?)
            .map(|_| self.string().map(str::to_owned))
            .collect()
    }

    fn files(&mut self) -> Result<Vec<File>, WireError> {
        (0..self.u32()?)
            .map(|_| {
                let path = self.string()?;
                let len = self.u32()? as usize;
                Ok(File::new(path, self.bytes(len)?))
            })
            .collect()
    }

    /// A length-prefixed string.
    fn string(&mut self) -> Result<&'a str, WireError> {
        let len = self.u32()? as usize;
        self.text(len)
    }

    fn bytes(&mut self, len: usize) -> Result<&'a [u8], WireError> {
        let bytes = self
            .bytes
            .get(self.at..self.at.saturating_add(len))
            .ok_or(WireError("truncated request"))?;
        self.at += len;
        Ok(bytes)
    }

    fn text(&mut self, len: usize) -> Result<&'a str, WireError> {
        let bytes = self
            .bytes
            .get(self.at..self.at.saturating_add(len))
            .ok_or(WireError("truncated request"))?;
        self.at += len;
        std::str::from_utf8(bytes).map_err(|_| WireError("request text is not UTF-8"))
    }
}

/// Run one hook. Guests call this from `salp_call`; Salp calls it directly
/// for the languages compiled into it.
pub fn dispatch(exports: &Exports<'_>, hook: u32, request: &[u8]) -> Result<Vec<u8>, WireError> {
    match hook {
        HOOK_TRANSFORM => return transform(exports, request),
        HOOK_LOAD => return load(exports, request),
        HOOK_ENCODE => return encode(exports, request),
        HOOK_FINALIZE => return finalize(exports, request),
        HOOK_LINT => return lint(exports, request),
        HOOK_RESOLVE => return resolve(exports, request),
        _ => {}
    }
    let language = exports
        .language
        .ok_or(WireError("the extension exports no language"))?;
    let text = |bytes| std::str::from_utf8(bytes).map_err(|_| WireError("request is not UTF-8"));
    match hook {
        HOOK_PROJECT => {
            let source = text(request)?;
            let mut document = crate::Document::new(source.len());
            language.project(source, &mut document);
            Ok(document.finish())
        }
        HOOK_SCALAR => {
            let source = text(request)?;
            Ok(language.scalar(source).map_or_else(Vec::new, |value| {
                let mut document = DocumentEncoder::new(source.len());
                document.scalar(&value, 0..source.len());
                document.finish()
            }))
        }
        HOOK_COMPLETE => {
            let at = read_u32(request, 0).ok_or(WireError("truncated request"))? as usize;
            let source = text(&request[4..])?;
            let mut out = Vec::new();
            if let Some(completion) = language.complete(source, at) {
                encode_completion(&completion, &mut out);
            }
            Ok(out)
        }
        HOOK_QUICK_FIX => {
            let mut reader = Reader {
                bytes: request,
                at: 0,
            };
            let kind = match reader.u32()? {
                0 => QuickFixKind::Syntax,
                1 => QuickFixKind::ExpectedString,
                _ => return Err(WireError("invalid quick fix category")),
            };
            let range = reader.u32()? as usize..reader.u32()? as usize;
            let message = reader.string()?;
            let source = text(&request[reader.at..])?;
            if source.get(range.clone()).is_none() {
                return Err(WireError("invalid quick fix range"));
            }
            let mut out = Vec::new();
            if let Some(fix) = language.quick_fix(
                source,
                QuickFixRequest {
                    kind,
                    message,
                    range,
                },
            ) {
                out.extend_from_slice(&offset(fix.range.start).to_le_bytes());
                out.extend_from_slice(&offset(fix.range.end).to_le_bytes());
                push_text(&mut out, &fix.title);
                push_text(&mut out, &fix.text);
            }
            Ok(out)
        }
        HOOK_FORMAT => {
            let mut reader = Reader {
                bytes: request,
                at: 0,
            };
            let completion = read_completion(&mut reader)?;
            let count = reader.u32()? as usize;
            let mut out = Vec::new();
            out.extend_from_slice(&offset(count).to_le_bytes());
            let mut metadata = Vec::new();
            for _ in 0..count {
                let key_len = reader.u32()?;
                let key = if key_len == NONE {
                    None
                } else {
                    Some(reader.text(key_len as usize)?)
                };
                let value_len = reader.u32()? as usize;
                let value = reader.text(value_len)?;
                let edit = language.completion_edit(&completion, Candidate { key, value });
                let (formatted, cursor) = match edit {
                    Some(edit) => (edit.text, edit.cursor.map_or(NONE, offset)),
                    None => (
                        language.format(&completion, Candidate { key, value }),
                        OMIT_COMPLETION,
                    ),
                };
                metadata.push(cursor);
                out.extend_from_slice(&offset(formatted.len()).to_le_bytes());
                out.extend_from_slice(formatted.as_bytes());
            }
            if metadata.iter().any(|&cursor| cursor != NONE) {
                for cursor in metadata {
                    out.extend_from_slice(&cursor.to_le_bytes());
                }
            }
            Ok(out)
        }
        _ => Err(WireError("unknown hook")),
    }
}

fn find_transformer<'a>(
    exports: &Exports<'a>,
    name: &str,
) -> Result<&'a dyn Transformer, WireError> {
    exports
        .transformers
        .iter()
        .find(|(exported, _)| *exported == name)
        .map(|(_, transformer)| *transformer)
        .ok_or(WireError("the extension does not export this transformer"))
}

fn resolve(exports: &Exports<'_>, request: &[u8]) -> Result<Vec<u8>, WireError> {
    let mut reader = Reader {
        bytes: request,
        at: 0,
    };
    let transformer = find_transformer(exports, reader.string()?)?;
    let path = reader.string()?;
    let mut arguments = reader.strings()?;
    let mut out = Vec::new();
    for argument in &mut arguments {
        match transformer.resolve(path, argument) {
            Ok(Some(resolved)) => *argument = resolved,
            Ok(None) => {}
            Err(message) => {
                out.extend_from_slice(&1u32.to_le_bytes());
                push_text(&mut out, &message);
                return Ok(out);
            }
        }
    }
    out.extend_from_slice(&0u32.to_le_bytes());
    push_strings(&mut out, &arguments);
    Ok(out)
}

fn transform(exports: &Exports<'_>, request: &[u8]) -> Result<Vec<u8>, WireError> {
    let mut reader = Reader {
        bytes: request,
        at: 0,
    };
    let name = reader.string()?;
    let path = reader.string()?;
    let args = (0..reader.u32()?)
        .map(|_| reader.string())
        .collect::<Result<Vec<_>, _>>()?;
    let arguments_json = if reader.boolean()? {
        Some(reader.string()?)
    } else {
        None
    };
    let options = reader.string()?;
    let content = read_content(&mut reader)?;
    let transformer = find_transformer(exports, name)?;
    let input = TransformInput {
        path,
        content,
        args,
        arguments_json,
        options,
    };
    let mut out = Vec::new();
    match transformer.apply(&input) {
        Ok(transformed) => {
            out.extend_from_slice(&0u32.to_le_bytes());
            push_bool(&mut out, transformed.content.is_some());
            if let Some(content) = transformed.content {
                push_content(&mut out, content.borrowed());
            }
            push_bool(&mut out, transformed.omit_file);
            push_strings(&mut out, &transformed.omit_dependencies);
        }
        Err(message) => {
            out.extend_from_slice(&1u32.to_le_bytes());
            push_text(&mut out, &message);
        }
    };

    Ok(out)
}

fn load(exports: &Exports<'_>, request: &[u8]) -> Result<Vec<u8>, WireError> {
    let mut reader = Reader {
        bytes: request,
        at: 0,
    };
    let name = reader.string()?;
    let path = reader.string()?;
    let options = reader.string()?;
    let len = reader.u32()? as usize;
    let source = reader.bytes(len)?;
    let loader = exports
        .loaders
        .iter()
        .find(|(exported, _)| *exported == name)
        .map(|(_, loader)| *loader)
        .ok_or(WireError("the extension does not export this loader"))?;
    let input = LoadInput {
        path,
        source,
        options,
    };
    let mut out = Vec::new();
    match loader.load(&input) {
        Ok(loaded) => {
            out.extend_from_slice(&0u32.to_le_bytes());
            push_text(&mut out, &loader.output_path(path));
            match loaded.content {
                LoadContent::Content {
                    value,
                    transformers,
                } => {
                    out.extend_from_slice(&0u32.to_le_bytes());
                    push_content(&mut out, value.borrowed());
                    push_strings(&mut out, &transformers);
                }
                LoadContent::Passthrough => out.extend_from_slice(&1u32.to_le_bytes()),
            }
            push_bool(&mut out, loaded.omit_file);
            push_files(&mut out, &loaded.virtual_files);
        }
        Err(message) => {
            out.extend_from_slice(&1u32.to_le_bytes());
            push_text(&mut out, &message);
        }
    }
    Ok(out)
}

fn encode(exports: &Exports<'_>, request: &[u8]) -> Result<Vec<u8>, WireError> {
    let mut reader = Reader {
        bytes: request,
        at: 0,
    };
    let name = reader.string()?;
    let path = reader.string()?;
    let mode = if reader.boolean()? {
        BuildMode::Production
    } else {
        BuildMode::Debug
    };
    let content = read_content(&mut reader)?;
    let loader = exports
        .loaders
        .iter()
        .find(|(exported, _)| *exported == name)
        .map(|(_, loader)| *loader)
        .ok_or(WireError("the extension does not export this loader"))?;
    let mut out = Vec::new();
    match loader.encode(&EncodeInput {
        path,
        mode,
        content,
    }) {
        Ok(Some(bytes)) => {
            out.extend_from_slice(&0u32.to_le_bytes());
            push_bytes(&mut out, &bytes);
        }
        Err(message) => {
            out.extend_from_slice(&1u32.to_le_bytes());
            push_text(&mut out, &message);
        }
        Ok(None) => out.extend_from_slice(&2u32.to_le_bytes()),
    }
    Ok(out)
}

fn finalize(exports: &Exports<'_>, request: &[u8]) -> Result<Vec<u8>, WireError> {
    let mut reader = Reader {
        bytes: request,
        at: 0,
    };
    let name = reader.string()?;
    let id = reader.string()?;
    let root = reader.string()?;
    let options = reader.string()?;
    let files = (0..reader.u32()?)
        .map(|_| reader.string())
        .collect::<Result<Vec<_>, WireError>>()?;
    let finalizer = exports
        .finalizers
        .iter()
        .find(|(exported, _)| *exported == name)
        .map(|(_, finalizer)| *finalizer)
        .ok_or(WireError("the extension does not export this finalizer"))?;
    let pack = Pack::new(id, root, files);
    let mut out = Vec::new();
    match finalizer.finalize(&pack, options) {
        Ok(files) => {
            out.extend_from_slice(&0u32.to_le_bytes());
            push_files(&mut out, &files);
        }
        Err(message) => {
            out.extend_from_slice(&1u32.to_le_bytes());
            push_text(&mut out, &message);
        }
    }
    Ok(out)
}

fn lint(exports: &Exports<'_>, request: &[u8]) -> Result<Vec<u8>, WireError> {
    let mut reader = Reader {
        bytes: request,
        at: 0,
    };
    let name = reader.string()?;
    let path = reader.string()?;
    let source = reader.string()?;
    let rule = exports
        .rules
        .iter()
        .find(|(exported, _)| *exported == name)
        .map(|(_, rule)| *rule)
        .ok_or(WireError("the extension does not export this rule"))?;
    let mut out = Vec::new();
    match rule.check(path, source) {
        Ok(findings) => {
            out.extend_from_slice(&0u32.to_le_bytes());
            out.extend_from_slice(&offset(findings.len()).to_le_bytes());
            for finding in findings {
                push_text(&mut out, &finding.message);
                push_bool(&mut out, finding.range.is_some());
                if let Some(range) = finding.range {
                    out.extend_from_slice(&offset(range.start).to_le_bytes());
                    out.extend_from_slice(&offset(range.end).to_le_bytes());
                }
                push_bool(&mut out, finding.replacement.is_some());
                if let Some(replacement) = finding.replacement {
                    push_text(&mut out, &replacement);
                }
            }
        }
        Err(message) => {
            out.extend_from_slice(&1u32.to_le_bytes());
            push_text(&mut out, &message);
        }
    }
    Ok(out)
}

/// A JSON string literal.
pub fn json_string(text: &str) -> String {
    let mut out = String::with_capacity(text.len() + 2);
    out.push('"');
    for ch in text.chars() {
        match ch {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            ch if ch < ' ' => out.push_str(&format!("\\u{:04x}", ch as u32)),
            ch => out.push(ch),
        }
    }
    out.push('"');
    out
}

/// The guest side of the ABI, used by [`export_language!`](crate::export_language).
#[cfg(target_arch = "wasm32")]
pub mod guest {
    use std::cell::RefCell;

    thread_local! {
        static RESPONSE: RefCell<(Vec<u8>, [u32; 2])> = const { RefCell::new((Vec::new(), [0; 2])) };
    }

    pub fn alloc(len: u32) -> u32 {
        let mut buffer = Vec::<u8>::with_capacity(len as usize);
        let ptr = buffer.as_mut_ptr();
        std::mem::forget(buffer);
        ptr as usize as u32
    }

    /// Run a hook on a request written to memory from [`alloc`]. A failed
    /// request traps, which the host reports as an error.
    ///
    /// # Safety
    /// `ptr` must be the live allocation returned by [`alloc`] for exactly
    /// `len` bytes. All bytes must be initialized and ownership transferred
    /// exclusively to this call. The caller must not use the buffer again.
    pub unsafe fn call(exports: &super::Exports<'_>, hook: u32, ptr: u32, len: u32) -> u32 {
        // SAFETY: the host wrote `len` bytes into the allocation `alloc`
        // returned for that length, and hands its ownership to this call.
        let request =
            unsafe { Vec::from_raw_parts(ptr as usize as *mut u8, len as usize, len as usize) };
        let response = match super::dispatch(exports, hook, &request) {
            Ok(response) => response,
            Err(error) => panic!("{error}"),
        };
        RESPONSE.with_borrow_mut(|(stored, location)| {
            *stored = response;
            *location = [stored.as_ptr() as usize as u32, stored.len() as u32];
            location.as_ptr() as usize as u32
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::Document;

    struct Words;

    impl Language for Words {
        fn project(&self, source: &str, document: &mut Document) {
            document.array(0..source.len(), |document| {
                let mut start = 0;
                for word in source.split(' ') {
                    document.value(word, start..start + word.len());
                    start += word.len() + 1;
                }
            });
        }

        fn scalar(&self, text: &str) -> Option<Scalar> {
            (!text.contains(' ')).then(|| text.into())
        }

        fn complete(&self, _source: &str, offset: usize) -> Option<Completion> {
            Some(Completion {
                kind: CompletionKind::Property,
                range: offset..offset,
                path: vec![PathSegment::Key("a".into()), PathSegment::Index(2)],
                data: 7,
            })
        }
    }

    fn exports() -> Exports<'static> {
        Exports::new()
            .language(&Words)
            .transformer("shout", &Shout)
            .loader("lines", &Lines)
    }

    struct Lines;

    impl Loader for Lines {
        fn load(&self, input: &LoadInput<'_>) -> Result<Loaded, String> {
            let text = input.text().ok_or("not UTF-8")?;
            Ok(Loaded {
                content: LoadContent::Content {
                    value: Content::Json(text.lines().count().to_string()),
                    transformers: vec![input.options.to_owned()],
                },
                omit_file: true,
                virtual_files: vec![File::new("./blob.bin", [0, 255])],
            })
        }

        fn output_path(&self, path: &str) -> String {
            format!("{path}.json")
        }
    }

    #[test]
    fn loaders_round_trip_with_output_paths_and_errors() {
        let input = |source: &'static [u8]| LoadInput {
            path: "BP/a.txt",
            source,
            options: "@loop",
        };
        let call = |input| {
            dispatch(&exports(), HOOK_LOAD, &encode_load_request("lines", &input))
                .map(|bytes| decode_load_response(&bytes).unwrap())
        };
        let loaded = call(input(b"a\nb")).unwrap().unwrap();
        assert_eq!(
            loaded.loaded.content,
            LoadContent::Content {
                value: Content::Json("2".into()),
                transformers: vec!["@loop".into()]
            }
        );
        assert!(loaded.loaded.omit_file);
        assert_eq!(
            loaded.loaded.virtual_files,
            [File::new("./blob.bin", [0, 255])]
        );
        assert_eq!(loaded.output_path, "BP/a.txt.json");
        assert_eq!(call(input(&[0xff])).unwrap(), Err("not UTF-8".into()));
    }

    struct Shout;

    impl Transformer for Shout {
        fn apply(&self, input: &TransformInput<'_>) -> Result<Transformed, String> {
            if input.args.first() == Some(&"fail") {
                return Err(format!("{} refused", input.path));
            }
            let Content::Json(json) = input.content else {
                return Err("expected JSON".into());
            };
            Ok(Transformed::json(json.to_uppercase()))
        }
    }

    #[test]
    fn transformers_round_trip_and_report_errors() {
        let input = |args: Vec<&'static str>| TransformInput {
            path: "BP/a.json",
            content: Content::Json("{\"a\":\"é\"}"),
            args,
            arguments_json: None,
            options: "{}",
        };
        let call = |name, input| {
            dispatch(
                &exports(),
                HOOK_TRANSFORM,
                &encode_transform_request(name, &input),
            )
            .map(|bytes| decode_transform_response(&bytes).unwrap())
        };
        assert_eq!(
            call("shout", input(vec![])).unwrap(),
            Ok(Transformed::json("{\"A\":\"É\"}"))
        );
        assert_eq!(
            call("shout", input(vec!["fail"])).unwrap(),
            Err("BP/a.json refused".into())
        );
        assert!(call("missing", input(vec![])).is_err());
        let language_only = Exports::new().language(&Words);
        let request = encode_transform_request("shout", &input(vec![]));
        assert!(dispatch(&language_only, HOOK_TRANSFORM, &request).is_err());
        assert!(dispatch(&Exports::new(), HOOK_PROJECT, b"a").is_err());
    }

    #[test]
    fn documents_round_trip_with_utf8_ranges() {
        let source = "é b";
        let bytes = dispatch(&exports(), HOOK_PROJECT, source.as_bytes()).unwrap();
        let records: Vec<_> = read_document(&bytes, source.len())
            .unwrap()
            .collect::<Result<_, _>>()
            .unwrap();
        assert_eq!(records[0].kind, Kind::Array);
        assert_eq!((records[1].text, records[1].range.clone()), ("é", 0..2));
        assert_eq!((records[2].text, records[2].range.clone()), ("b", 3..4));
        assert_eq!(records[3].kind, Kind::Close);
        assert!(read_document(&bytes, source.len() + 1).is_err());
        assert!(read_document(&bytes[..bytes.len() - 1], source.len()).is_err());
    }

    #[test]
    fn scalar_completion_and_format_hooks_round_trip() {
        assert!(dispatch(&exports(), HOOK_SCALAR, b"a b")
            .unwrap()
            .is_empty());
        let scalar = dispatch(&exports(), HOOK_SCALAR, b"ab").unwrap();
        let record = read_document(&scalar, 2).unwrap().next().unwrap().unwrap();
        assert_eq!((record.kind, record.text), (Kind::String, "ab"));

        let response =
            dispatch(&exports(), HOOK_COMPLETE, &encode_complete_request("ab", 1)).unwrap();
        let completion = decode_completion(&response).unwrap();
        assert_eq!((completion.range.clone(), completion.data), (1..1, 7));
        assert_eq!(
            completion.path,
            [PathSegment::Key("a".into()), PathSegment::Index(2)]
        );

        let candidates = [
            Candidate {
                key: Some("say \"hi\""),
                value: "{}",
            },
            Candidate {
                key: None,
                value: "true",
            },
        ];
        let request = encode_format_request(&completion, &candidates);
        let texts = decode_strings(&dispatch(&exports(), HOOK_FORMAT, &request).unwrap()).unwrap();
        assert_eq!(texts, ["\"say \\\"hi\\\"\": {}", "true"]);
    }
}
