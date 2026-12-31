//! Document-owned JSONC syntax in flat, preorder buffers.
//!
//! One parse produces every value, its source span, comments and recovered
//! issues. Nodes are 16-byte records in a single vector: a container's
//! descendants follow it contiguously and it records the index just past its
//! subtree, so siblings are reached without links or child vectors. Object
//! children alternate key and value nodes. Strings without escapes are read
//! straight from the source; only escaped strings are decoded, once, into a
//! shared side buffer. Dropping a document frees a few vectors.
//!
//! The parser always recovers. Strict and tolerant consumers decide from the
//! recorded [`JsonIssue`]s whether a document is acceptable to them.

pub mod buffer;
mod change;
mod edited;
mod js;
mod parse;
mod path;
mod projection;
mod reparse;
mod serde_impl;
mod value;
pub(crate) use salp_syntax::decode_escaped;
pub use salp_syntax::decode_string_literal;
mod view;
mod write;

pub use change::{ChangedValue, DocumentChange, Within};
pub use edited::{write_quoted, DocRef, EditSource, EditedValue, Member, Members, PatchedObject};
pub use path::{JsonPath, JsonPathPart, ValueWalk};
pub use projection::{DocumentBuilder, ProjectionError};
pub use salp_syntax::{TextChange, TextChanges};

#[cfg(test)]
mod tests;

use std::sync::{Arc, LazyLock};

use salp_syntax::{Idx, Issue, IssueKind, Severity, Span, Trivia};

pub use serde_impl::{from_node, from_str, JsonDeError, JsonReadError};

/// The tokens of `source` that start before `limit`, lexed as a parse with
/// tokens records them.
pub use parse::for_each_token;
pub(crate) use parse::lex_revision;

pub(crate) fn lex_tokens(source: &str, limit: usize) -> Vec<crate::source::JsonSourceToken> {
    parse::Parser::lex_tokens(source, limit)
}
pub use js::JsRewrites;
pub use view::{
    parse_exact_number, JsonArray, JsonElements, JsonEntries, JsonIndex, JsonKey, JsonMember,
    JsonMembers, JsonNode, JsonObject,
};
pub use write::{JsonWriteOptions, StringWriter};

salp_syntax::define_index! {
    /// Preorder index of a node in its [`JsonDocument`].
    pub struct NodeId;
}

impl NodeId {
    pub const ROOT: NodeId = NodeId(0);
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
#[repr(u8)]
pub enum JsonKind {
    Null = 0,
    True = 1,
    False = 2,
    Number = 3,
    String = 4,
    Object = 5,
    Array = 6,
    /// An object member name. Always followed by its value node.
    Key = 7,
    /// A value the source lacks, such as after `"key":` at end of input.
    /// Keeps object children paired; views skip members holding one.
    Missing = 8,
}

/// The string or key contains escapes; its decoded text is in the side buffer.
pub(crate) const ESCAPED: u8 = 1;
/// On numbers (which never carry `ESCAPED`): an integer literal of at most
/// nine digits whose value is `data`, as an `i32`, so reads skip parsing.
pub(crate) const INLINE: u8 = ESCAPED;
/// The number has a fraction or exponent.
pub(crate) const FLOAT: u8 = 2;
/// On objects (which never carry `FLOAT`): some member key is shadowed.
pub(crate) const DUPLICATES: u8 = FLOAT;
/// The container or string reached end of input (or a line break) unclosed.
pub(crate) const INCOMPLETE: u8 = 4;
/// A later member of the same object has this key; views skip it.
pub(crate) const SHADOWED: u8 = 8;

const COUNT_SHIFT: u32 = 8;
/// Counts at or above this are recomputed by walking the container.
const COUNT_SATURATED: u32 = u32::MAX >> COUNT_SHIFT;

/// One value, key or placeholder.
///
/// `data` is the index just past a container's subtree, or the side-buffer
/// slot of an escaped string. `info` packs the kind (4 bits), flags (4 bits)
/// and a container's visible child count (24 bits, saturating).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[repr(C)]
pub(crate) struct Node {
    pub start: u32,
    pub end: u32,
    pub data: u32,
    pub info: u32,
}

const _: () = assert!(std::mem::size_of::<Node>() == 16);

impl Node {
    #[inline]
    pub(crate) fn new(kind: JsonKind, flags: u8, span: Span) -> Self {
        Self {
            start: span.start,
            end: span.end,
            data: 0,
            info: kind as u32 | (flags as u32) << 4,
        }
    }

    /// A `match` rather than a table, so the compiler can drop later checks of
    /// the kind in a caller that already matched on it.
    #[inline(always)]
    pub(crate) fn kind(self) -> JsonKind {
        match self.info & 0xF {
            0 => JsonKind::Null,
            1 => JsonKind::True,
            2 => JsonKind::False,
            3 => JsonKind::Number,
            4 => JsonKind::String,
            5 => JsonKind::Object,
            6 => JsonKind::Array,
            7 => JsonKind::Key,
            _ => JsonKind::Missing,
        }
    }

    #[inline]
    pub(crate) fn flags(self) -> u8 {
        (self.info >> 4 & 0xF) as u8
    }

    #[inline]
    pub(crate) fn has(self, flag: u8) -> bool {
        self.flags() & flag != 0
    }

    #[inline]
    pub(crate) fn set(&mut self, flag: u8) {
        self.info |= (flag as u32) << 4;
    }

    #[inline]
    pub(crate) fn count(self) -> u32 {
        self.info >> COUNT_SHIFT
    }

    #[inline]
    pub(crate) fn set_count(&mut self, count: u32) {
        self.info = self.info & 0xFF | count.min(COUNT_SATURATED) << COUNT_SHIFT;
    }

    #[inline]
    pub(crate) fn span(self) -> Span {
        Span::new(self.start, self.end)
    }

    #[inline]
    pub(crate) fn is_container(self) -> bool {
        matches!(self.kind(), JsonKind::Object | JsonKind::Array)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum JsonIssueKind {
    Unexpected,
    ExpectedColon,
    ExpectedComma,
    ExpectedPropName,
    ExpectedPropItem,
    ExpectedArrItem,
    ExpectedObjOrArr,
    TrailingComma,
    Eof,
    /// Accepted by the parser as last-wins; reported so authors notice.
    DuplicateKey,
    TooLarge,
    /// Containers nested deeper than [`MAX_NESTING`]; the deeper container
    /// is kept empty.
    TooDeep,
    /// A Java-style type suffix such as `0.5f`, which JSON numbers lack.
    NumberSuffix,
    /// A raw line break inside a string literal.
    LineBreakInString,
}

impl IssueKind for JsonIssueKind {
    fn code(self) -> &'static str {
        match self {
            Self::Unexpected => "salp.json.syntax.unexpected",
            Self::ExpectedColon => "salp.json.syntax.missing_colon",
            Self::ExpectedComma => "salp.json.syntax.missing_comma",
            Self::ExpectedPropName => "salp.json.syntax.property_name",
            Self::ExpectedPropItem => "salp.json.syntax.value",
            Self::ExpectedArrItem => "salp.json.syntax.array_item",
            Self::ExpectedObjOrArr => "salp.json.syntax.root",
            Self::TrailingComma => "salp.json.syntax.trailing_comma",
            Self::Eof => "salp.json.syntax.incomplete",
            Self::DuplicateKey => "salp.json.syntax.duplicate_key",
            Self::TooLarge => "salp.json.syntax.too_large",
            Self::TooDeep => "salp.json.syntax.too_deep",
            Self::NumberSuffix => "salp.json.syntax.number_suffix",
            Self::LineBreakInString => "salp.json.syntax.line_break_in_string",
        }
    }

    fn message(self) -> &'static str {
        match self {
            Self::Unexpected => "Unexpected content in JSON.",
            Self::ExpectedColon => "Expected `:` after the property name.",
            Self::ExpectedComma => "Expected `,` between JSON members.",
            Self::ExpectedPropName => "Expected a quoted property name.",
            Self::ExpectedPropItem => "Expected a JSON value after `:`.",
            Self::ExpectedArrItem => "Expected a JSON value or `]` in this array.",
            Self::ExpectedObjOrArr => "A JSON document must start with `{` or `[`.",
            Self::TrailingComma => "Trailing commas are not allowed in Bedrock JSON.",
            Self::Eof => "JSON document is incomplete.",
            Self::DuplicateKey => "Duplicate property name; the last value is used.",
            Self::TooLarge => "JSON document is larger than 4 GiB.",
            Self::TooDeep => "Objects and arrays nest more than 127 levels deep here.",
            Self::NumberSuffix => "JSON numbers have no type suffix.",
            Self::LineBreakInString => "Strings can't span lines in Bedrock JSON.",
        }
    }

    fn help(self) -> Option<&'static str> {
        Some(match self {
            Self::Unexpected => "Remove the unexpected content or finish the comment/string.",
            Self::ExpectedColon => "Insert `:` and then provide the property value.",
            Self::ExpectedComma => "Insert `,` before the next property or close the object.",
            Self::ExpectedPropName => "Use a quoted name such as `\"name\"`.",
            Self::ExpectedPropItem => "Use a string, number, boolean, `null`, object, or array.",
            Self::ExpectedArrItem => "Add an array value or remove the extra comma.",
            Self::ExpectedObjOrArr => "Wrap the document in an object or array.",
            Self::TrailingComma => {
                "Remove the comma before `}` or `]`; Bedrock JSON does not allow trailing commas."
            }
            Self::Eof => "Finish the current string, comment, value, or closing delimiter.",
            Self::DuplicateKey => "Remove or rename one of the properties.",
            Self::TooLarge => "Split the document into smaller files.",
            Self::TooDeep => "Flatten the nesting; content below this level is not read.",
            Self::NumberSuffix => "Remove the suffix: `0.5f` is written `0.5`.",
            Self::LineBreakInString => {
                "Close the string on this line, or join the lines and write `\\n` for a line break."
            }
        })
    }

    fn severity(self) -> Severity {
        match self {
            Self::Eof | Self::ExpectedPropItem | Self::ExpectedArrItem | Self::DuplicateKey => {
                Severity::Warning
            }
            _ => Severity::Error,
        }
    }
}

/// Containers a document may nest. Deeper content is skipped and reported,
/// so the consumers that recurse over a document (materializing, writing,
/// serializing, validating) stay within a bounded stack. This is the depth
/// `serde_json` accepts.
pub const MAX_NESTING: usize = 127;

pub type JsonIssue = Issue<JsonIssueKind>;

/// A parsed JSONC document. Owns its source, so it can be retained behind an
/// `Arc` in snapshots and query caches without borrowing.
#[derive(Clone, Eq)]
pub struct JsonDocument {
    source: salp_revision::Revision,
    /// Values came from a language parser; spans address authored source,
    /// while scalar spellings live in the decoded-text pool.
    projected: bool,
    arena: Arc<Arena>,
    /// Comments and issues have public absolute spans, so an edit that moves
    /// them replaces this small part and still shares the arena. `None` when
    /// the document has neither.
    notes: Option<Arc<Notes>>,
    shift: salp_syntax::SuffixShift,
}

impl Node {
    /// [`Self::shifted`] without a branch, for loops over many names.
    #[inline]
    fn shifted_key(mut self, shift: salp_syntax::SuffixShift) -> Self {
        self.start = shift.offset(self.start);
        self.end = shift.offset(self.end);
        self
    }

    #[inline]
    fn shifted(mut self, shift: salp_syntax::SuffixShift) -> Self {
        if !shift.is_identity() {
            self.start = shift.offset(self.start);
            self.end = shift.offset(self.end);
        }
        self
    }
}

impl PartialEq for JsonDocument {
    fn eq(&self, other: &Self) -> bool {
        if self.projected != other.projected
            || self.source != other.source
            || self.notes != other.notes
        {
            return false;
        }
        if self.shift == other.shift {
            return self.arena == other.arena;
        }
        self.records().eq(other.records()) && self.escaped_strings() == other.escaped_strings()
    }
}

/// Syntax is independent of the source allocation. A run of typing in
/// a plain string or name shares all three buffers. Read spans through
/// `raw` or `records` so they include the document's current suffix shift.
#[derive(Clone, Default, PartialEq, Eq)]
struct Arena {
    nodes: Vec<Node>,
    /// Decoded text of escaped strings, addressed by `escapes`.
    strings: String,
    escapes: Vec<Span>,
}

/// What a parse found beside the values, with spans in the current source.
#[derive(Default, PartialEq, Eq)]
struct Notes {
    trivia: Trivia,
    issues: Vec<JsonIssue>,
}

impl Notes {
    /// Clean documents without comments, the usual case, allocate nothing.
    fn shared(trivia: Trivia, issues: Vec<JsonIssue>) -> Option<Arc<Self>> {
        (!trivia.comments().is_empty() || !issues.is_empty())
            .then(|| Arc::new(Self { trivia, issues }))
    }
}

impl std::fmt::Debug for JsonDocument {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("JsonDocument")
            .field("len", &self.source.len())
            .field("nodes", &self.arena.nodes.len())
            .field("issues", &self.issues())
            .finish_non_exhaustive()
    }
}

impl JsonDocument {
    pub fn is_projected(&self) -> bool {
        self.projected
    }
    pub fn parse(source: impl Into<salp_revision::Revision>) -> Self {
        parse::Parser::parse(source.into(), None)
    }

    /// Whole texts parsed by this process, for tests that a text is parsed
    /// once. Counted in debug builds only.
    #[cfg(debug_assertions)]
    #[doc(hidden)]
    pub fn parses() -> usize {
        parse::PARSES.load(std::sync::atomic::Ordering::Relaxed)
    }

    /// Leave what the parse found in the text, for whoever holds it.
    fn noted(self) -> Self {
        self.source.set_json_syntax(self.is_strict());
        self
    }

    /// The kind of `text` when it is exactly one valid scalar literal
    /// (string, number, `true`, `false` or `null`), without surrounding
    /// whitespace. Lexes the token; builds nothing.
    pub fn scalar_literal(text: &str) -> Option<JsonKind> {
        parse::Parser::scalar_literal(text)
    }

    /// Parse Bedrock-strict JSON (comments allowed), or the first syntax
    /// error as a diagnostic naming `path`.
    pub fn parse_strict(
        source: impl Into<salp_revision::Revision>,
        path: Option<&str>,
    ) -> Result<Self, crate::JsonParseError> {
        let document = Self::parse(source);
        match crate::JsonParseError::from_document(&document, path) {
            None => Ok(document),
            Some(error) => Err(error),
        }
    }

    /// Parse tolerant JSONC: strict, except trailing commas pass.
    pub fn parse_tolerant(
        source: impl Into<salp_revision::Revision>,
        path: Option<&str>,
    ) -> Result<Self, crate::JsonParseError> {
        let document = Self::parse(source);
        if document.is_tolerant() {
            return Ok(document);
        }
        Err(crate::JsonParseError::from_document(&document, path)
            .expect("a non-tolerant document has an error"))
    }

    /// Parse while also recording the editor token stream, including comments.
    pub fn parse_with_tokens(
        source: impl Into<salp_revision::Revision>,
    ) -> (Self, Vec<crate::source::JsonSourceToken>) {
        let mut tokens = Vec::new();
        let document = parse::Parser::parse(source.into(), Some(&mut tokens));
        (document, tokens)
    }

    #[inline]
    pub fn source(&self) -> &str {
        &self.source
    }

    pub fn revision(&self) -> &salp_revision::Revision {
        &self.source
    }

    /// The top-level value, absent only for an empty or comment-only source.
    #[inline]
    pub fn root(&self) -> Option<JsonNode<'_>> {
        (!self.arena.nodes.is_empty()).then(|| JsonNode::new(self, NodeId::ROOT))
    }

    #[inline]
    pub fn node(&self, id: NodeId) -> JsonNode<'_> {
        assert!(
            id.index() < self.arena.nodes.len(),
            "node {id:?} out of bounds"
        );
        JsonNode::new(self, id)
    }

    /// Every node in source order: a member's name is followed by its
    /// value, a container by its contents.
    pub fn nodes(&self) -> impl Iterator<Item = JsonNode<'_>> + '_ {
        (0..self.arena.nodes.len() as u32).map(move |id| JsonNode::new(self, NodeId(id)))
    }

    #[inline]
    pub fn node_count(&self) -> usize {
        self.arena.nodes.len()
    }

    #[inline]
    pub fn trivia(&self) -> &Trivia {
        static NONE: LazyLock<Trivia> = LazyLock::new(Trivia::default);
        match &self.notes {
            Some(notes) => &notes.trivia,
            None => &NONE,
        }
    }

    #[inline]
    pub fn issues(&self) -> &[JsonIssue] {
        match &self.notes {
            Some(notes) => &notes.issues,
            None => &[],
        }
    }

    /// Bedrock-strict JSON: no recovered syntax problem at all.
    pub fn is_strict(&self) -> bool {
        self.issues()
            .iter()
            .all(|issue| issue.kind == JsonIssueKind::DuplicateKey)
    }

    /// Tolerant JSONC: strict except for trailing commas. Project
    /// indexing accepts these, while validation reports them.
    pub fn is_tolerant(&self) -> bool {
        self.issues().iter().all(|issue| {
            matches!(
                issue.kind,
                JsonIssueKind::DuplicateKey | JsonIssueKind::TrailingComma
            )
        })
    }

    /// The first issue that makes the document non-strict.
    pub fn first_error(&self) -> Option<&JsonIssue> {
        self.issues()
            .iter()
            .find(|issue| issue.kind != JsonIssueKind::DuplicateKey)
    }

    /// Every visible object key in the document, in source order, including
    /// repeats across objects. Validators prune schemas to these names.
    pub fn keys(&self) -> impl Iterator<Item = &str> + '_ {
        let arena = &self.arena;
        let text = move |node: &Node| self.text_of(node.shifted_key(self.shift));
        // A flat object has a visible key at every other record.
        let nodes = &arena.nodes[..];
        let (pairs, general) = match nodes.split_first() {
            Some((root, rest))
                if root.kind() == JsonKind::Object && root.count() as usize * 2 == rest.len() =>
            {
                (rest, &[][..])
            }
            _ => (&[][..], nodes),
        };
        pairs
            .as_chunks::<2>()
            .0
            .iter()
            .map(move |pair| text(&pair[0]))
            .chain(
                general
                    .iter()
                    .filter(|node| node.kind() == JsonKind::Key && !node.has(SHADOWED))
                    .map(text),
            )
    }

    /// The node records as little-endian bytes, four `u32`s per node, for
    /// zero-copy transfer to a JavaScript reader. On little-endian targets
    /// (every target Salp ships) this borrows unshifted buffers directly.
    pub fn node_bytes(&self) -> std::borrow::Cow<'_, [u8]> {
        #[cfg(target_endian = "little")]
        if self.shift.is_identity() {
            // SAFETY: `Node` is `repr(C)` with four `u32` fields and no
            // padding; any byte pattern is a valid `u8`.
            return std::borrow::Cow::Borrowed(unsafe {
                std::slice::from_raw_parts(
                    self.arena.nodes.as_ptr().cast::<u8>(),
                    std::mem::size_of_val(self.arena.nodes.as_slice()),
                )
            });
        }
        std::borrow::Cow::Owned(
            self.records()
                .flat_map(|node| {
                    [node.start, node.end, node.data, node.info]
                        .into_iter()
                        .flat_map(u32::to_le_bytes)
                })
                .collect(),
        )
    }

    /// Decoded text of escaped strings and their spans in it; an escaped
    /// string node's `data` field indexes the span list.
    pub fn escaped_strings(&self) -> (&str, &[Span]) {
        (&self.arena.strings, &self.arena.escapes)
    }

    #[inline]
    pub(crate) fn raw(&self, id: NodeId) -> Node {
        self.arena.nodes[id.index()].shifted(self.shift)
    }

    fn records(&self) -> impl Iterator<Item = Node> + '_ {
        self.arena
            .nodes
            .iter()
            .map(|&node| node.shifted(self.shift))
    }

    /// Whether every child of container `id` takes a fixed number of nodes:
    /// one in an array, two in an object. Then none has descendants and, in
    /// an object, none lacks a value.
    #[inline]
    pub(crate) fn is_flat(&self, id: u32) -> bool {
        let node = self.arena.nodes[id as usize];
        let width = 1 + u32::from(node.kind() == JsonKind::Object);
        node.is_container() && node.data - id - 1 == node.count() * width
    }

    /// Index just past `id`'s subtree.
    #[inline]
    pub(crate) fn subtree_end(&self, id: u32) -> u32 {
        let node = self.arena.nodes[id as usize];
        if node.is_container() {
            node.data
        } else {
            id + 1
        }
    }

    fn matches_text(&self, node: Node, text: &str) -> bool {
        if node.has(ESCAPED) {
            return self.text_of(node) == text;
        }
        let range = string_range(node);
        range.len() == text.len() && self.source.matches_at(range.start, text)
    }

    /// Decoded text of a string or key node.
    #[inline]
    pub(crate) fn text_of(&self, node: Node) -> &str {
        if let Some(source) = self.source.contiguous() {
            return node_text(source, &self.arena.strings, &self.arena.escapes, node);
        }
        if node.has(ESCAPED) {
            self.arena.escapes[node.data as usize].text(&self.arena.strings)
        } else {
            self.source.slice(string_range(node))
        }
    }
}

/// Whether string or key nodes `a` of `left` and `b` of `right` read alike.
#[inline(always)]
pub(crate) fn same_text(left: &JsonDocument, a: Node, right: &JsonDocument, b: Node) -> bool {
    if a.has(ESCAPED | INCOMPLETE)
        || b.has(ESCAPED | INCOMPLETE)
        || left.source.contiguous().is_none()
        || right.source.contiguous().is_none()
    {
        return compare_decoded(left, a, right, b);
    }
    let len = a.end - a.start;
    len == b.end - b.start
        && same_bytes(
            left.source.as_bytes(),
            a.start as usize,
            right.source.as_bytes(),
            b.start as usize,
            len as usize,
        )
}

// Keep the split and escaped cases out of each inlined comparison. Borrow
// whichever side already has a contiguous string, even across a piece boundary.
#[inline(never)]
fn compare_decoded(left: &JsonDocument, a: Node, right: &JsonDocument, b: Node) -> bool {
    if a.has(ESCAPED) || left.source.contiguous().is_some() {
        return right.matches_text(b, left.text_of(a));
    }
    if b.has(ESCAPED) || right.source.contiguous().is_some() {
        return left.matches_text(a, right.text_of(b));
    }
    left.source
        .read(string_range(a), |text| right.matches_text(b, text))
        .expect("parsed string range")
}

/// Whether `len` bytes of `a` from `i` on and of `b` from `j` on are equal.
///
/// Names and strings rarely exceed 32 bytes, so both sides load that many and
/// ignore what lies behind the text: no call and no branch on the length.
#[inline(always)]
pub(crate) fn same_bytes(a: &[u8], i: usize, b: &[u8], j: usize, len: usize) -> bool {
    if len <= 32 {
        if let (Some(x), Some(y)) = (a.get(i..i + 32), b.get(j..j + 32)) {
            let differ = |at: usize| {
                let word = |bytes: &[u8]| {
                    u128::from_le_bytes(bytes[at..at + 16].try_into().expect("16 bytes"))
                };
                word(x) ^ word(y)
            };
            // The low `bytes` bytes, of which there are at most 16.
            let low = |bytes: usize| match bytes {
                0 => 0,
                _ => u128::MAX >> (128 - bytes * 8),
            };
            return differ(0) & low(len.min(16)) | differ(16) & low(len.saturating_sub(16)) == 0;
        }
    }
    a[i..i + len] == b[j..j + len]
}

#[inline]
fn string_range(node: Node) -> std::ops::Range<usize> {
    let start = node.start as usize + 1;
    let end = node.end as usize - usize::from(!node.has(INCOMPLETE));
    start..end.max(start)
}

/// Decoded text of a string or key node, readable during parsing too.
#[inline]
pub(crate) fn node_text<'a>(
    source: &'a str,
    strings: &'a str,
    escapes: &[Span],
    node: Node,
) -> &'a str {
    if node.has(ESCAPED) {
        escapes[node.data as usize].text(strings)
    } else {
        let std::ops::Range { start, end } = string_range(node);
        debug_assert!(source.is_char_boundary(start) && source.is_char_boundary(end));
        // SAFETY: the lexer ends a string beside an ASCII quote, a line break
        // or the end of the source, so both offsets are character boundaries
        // within it; skipping the checks matters on every key lookup.
        unsafe { source.get_unchecked(start..end) }
    }
}
