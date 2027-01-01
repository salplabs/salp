//! JSON/JSONC host-document extraction and source-span mapping.

use salp_json::{JsonDocument, NodeId, PointerAutomaton, PointerRule, PointerState};
use std::borrow::Cow;
use std::ops::Range;

use miette::{Diagnostic, NamedSource, SourceSpan};
use thiserror::Error;

use crate::{parse_expression, Span};

/// Common array indices reused as path segments without per-element allocation.
const SMALL_ARRAY_INDEX: [&str; 64] = [
    "0", "1", "2", "3", "4", "5", "6", "7", "8", "9", "10", "11", "12", "13", "14", "15", "16",
    "17", "18", "19", "20", "21", "22", "23", "24", "25", "26", "27", "28", "29", "30", "31", "32",
    "33", "34", "35", "36", "37", "38", "39", "40", "41", "42", "43", "44", "45", "46", "47", "48",
    "49", "50", "51", "52", "53", "54", "55", "56", "57", "58", "59", "60", "61", "62", "63",
];

fn array_index_segment(index: usize) -> Cow<'static, str> {
    SMALL_ARRAY_INDEX
        .get(index)
        .copied()
        .map(Cow::Borrowed)
        .unwrap_or_else(|| Cow::Owned(index.to_string()))
}

/// Decode a JSON string token (including quotes).
fn decode_json_string_token(token: &str) -> Option<String> {
    salp_syntax::decode_string_literal(token).map(Cow::into_owned)
}

fn json_string_token_is_plain(token: &str) -> bool {
    token.len() >= 2
        && token.starts_with('"')
        && token.ends_with('"')
        && !token.as_bytes()[1..token.len() - 1].contains(&b'\\')
}

/// Where an embedded string is in its host document. A string of a parsed
/// [`salp_json::JsonDocument`] is its node, so finding one allocates no
/// pointer; the text scanner (mid-typing, no parse) has no nodes and keeps
/// the pointer it walked.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HostPath(HostPathRepr);

#[derive(Debug, Clone, PartialEq, Eq)]
enum HostPathRepr {
    /// `array` is the array `node` is an element of, or `node` when it is
    /// none: two ids keep the type as small as the pointer box.
    Node {
        node: NodeId,
        array: NodeId,
    },
    Pointer(Box<str>),
}

impl HostPath {
    /// The string `node` of a parsed document, an element of `array` if any.
    pub fn node(node: NodeId, array: Option<NodeId>) -> Self {
        Self(HostPathRepr::Node {
            node,
            array: array.unwrap_or(node),
        })
    }

    /// A string found without a parse, at RFC 6901 `pointer`.
    pub fn text(pointer: impl Into<Box<str>>) -> Self {
        Self(HostPathRepr::Pointer(pointer.into()))
    }

    /// The string's node in the parsed document it was found in.
    pub fn node_id(&self) -> Option<NodeId> {
        match self.0 {
            HostPathRepr::Node { node, .. } => Some(node),
            HostPathRepr::Pointer(_) => None,
        }
    }

    /// The array node the string is an element of.
    pub fn array(&self) -> Option<NodeId> {
        match self.0 {
            HostPathRepr::Node { node, array } => (array != node).then_some(array),
            HostPathRepr::Pointer(_) => None,
        }
    }

    /// The pointer of a string found without a parse.
    pub fn as_pointer(&self) -> Option<&str> {
        match &self.0 {
            HostPathRepr::Node { .. } => None,
            HostPathRepr::Pointer(pointer) => Some(pointer),
        }
    }

    /// Whether this is the array element right after the `parts` elements
    /// starting at `first`. Strings are leaves, so consecutive string
    /// elements of one array are consecutive nodes.
    fn follows(&self, first: &Self, parts: usize) -> bool {
        match (&self.0, &first.0) {
            (
                HostPathRepr::Node { node, array },
                HostPathRepr::Node {
                    node: first,
                    array: first_array,
                },
            ) => {
                node != array
                    && array == first_array
                    && u32::try_from(parts)
                        .ok()
                        .and_then(|parts| first.0.checked_add(parts))
                        == Some(node.0)
            }
            (HostPathRepr::Pointer(pointer), HostPathRepr::Pointer(first)) => {
                fn position(pointer: &str) -> Option<(&str, usize)> {
                    pointer
                        .rsplit_once('/')
                        .and_then(|(parent, index)| index.parse().ok().map(|index| (parent, index)))
                }
                position(pointer).zip(position(first)).is_some_and(
                    |((parent, index), (first_parent, first))| {
                        parent == first_parent && first.checked_add(parts) == Some(index)
                    },
                )
            }
            _ => false,
        }
    }
}

/// A Molang string embedded in a JSON document.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct EmbeddedMolang {
    /// Where the string is; [`Self::pointer`] spells it as a pointer.
    pub path: HostPath,
    pub decoded: String,
    /// Span of the complete JSON string, including quotes.
    pub source_span: Span,
    /// Empty for a single string; joined scripts retain tokens in host order.
    pub source_parts: Vec<Span>,
    /// The source span of every byte in `decoded`.
    pub decoded_byte_spans: ByteSpans,
    /// Explicit raw Molang version from a surrounding versioned expression
    /// object (`{"expression": "...", "version": N}`), if present.
    pub version: Option<i16>,
}

/// The source span of each decoded byte, as runs: a plain string is one run
/// however long it is, and only characters written as escapes or several
/// bytes add one each.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct ByteSpans {
    /// The first run, held inline: most strings have only one.
    first: Option<ByteRun>,
    rest: Vec<ByteRun>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct ByteRun {
    /// The first decoded byte of the run.
    decoded: u32,
    len: u32,
    start: u32,
    /// [`LINEAR`]: byte `i` of the run is source byte `start + i`.
    /// Otherwise every byte of the run is `start..end`.
    end: u32,
}

const LINEAR: u32 = u32::MAX;

impl ByteRun {
    fn span(&self, at: usize) -> Span {
        let start = self.start as usize;
        if self.end == LINEAR {
            let byte = start + at - self.decoded as usize;
            byte..byte + 1
        } else {
            start..self.end as usize
        }
    }
}

impl ByteSpans {
    fn last_run(&self) -> Option<&ByteRun> {
        self.rest.last().or(self.first.as_ref())
    }

    fn last_run_mut(&mut self) -> Option<&mut ByteRun> {
        match self.rest.last_mut() {
            Some(run) => Some(run),
            None => self.first.as_mut(),
        }
    }

    fn push_run(&mut self, run: ByteRun) {
        if self.first.is_none() {
            self.first = Some(run);
        } else {
            self.rest.push(run);
        }
    }

    fn runs(&self) -> impl Iterator<Item = &ByteRun> {
        self.first.iter().chain(&self.rest)
    }

    /// Decoded bytes mapped.
    pub fn len(&self) -> usize {
        self.last_run()
            .map_or(0, |run| (run.decoded + run.len) as usize)
    }

    pub fn is_empty(&self) -> bool {
        self.first.is_none()
    }

    /// The source span of decoded byte `at`.
    pub fn get(&self, at: usize) -> Option<Span> {
        if at >= self.len() {
            return None;
        }
        let first = self.first.as_ref()?;
        if at < (first.decoded + first.len) as usize {
            return Some(first.span(at));
        }
        let run = self
            .rest
            .partition_point(|run| (run.decoded as usize) <= at)
            - 1;
        Some(self.rest[run].span(at))
    }

    pub fn last(&self) -> Option<Span> {
        self.len().checked_sub(1).and_then(|at| self.get(at))
    }

    /// The first decoded byte whose span fails `predicate`; spans are in
    /// source order, so `predicate` must hold for a prefix.
    pub fn partition_point(&self, mut predicate: impl FnMut(&Span) -> bool) -> usize {
        let (mut low, mut high) = (0, self.len());
        while low < high {
            let mid = (low + high) / 2;
            if predicate(&self.get(mid).expect("in range")) {
                low = mid + 1;
            } else {
                high = mid;
            }
        }
        low
    }

    pub fn iter(&self) -> impl Iterator<Item = Span> + '_ {
        (0..self.len()).map(|at| self.get(at).expect("in range"))
    }

    /// Map the next `count` decoded bytes all to `span`; a one-byte span
    /// right after a linear run extends it.
    pub fn push(&mut self, span: Span, count: usize) {
        if count == 0 {
            return;
        }
        let decoded = self.len() as u32;
        if count == 1 && span.len() == 1 {
            if let Some(last) = self.last_run_mut() {
                if last.end == LINEAR && (last.start + last.len) as usize == span.start {
                    last.len += 1;
                    return;
                }
            }
            self.push_run(ByteRun {
                decoded,
                len: 1,
                start: span.start as u32,
                end: LINEAR,
            });
            return;
        }
        self.push_run(ByteRun {
            decoded,
            len: count as u32,
            start: span.start as u32,
            end: span.end as u32,
        });
    }

    /// `len` bytes of source from `start`, one decoded byte each.
    fn push_linear(&mut self, start: usize, len: usize) {
        if len == 0 {
            return;
        }
        self.push(start..start + 1, 1);
        self.last_run_mut().expect("pushed").len += len as u32 - 1;
    }

    /// Map the bytes `other` maps next.
    pub fn extend(&mut self, other: ByteSpans) {
        for run in other.runs() {
            if run.end == LINEAR {
                self.push_linear(run.start as usize, run.len as usize);
            } else {
                let decoded = self.len() as u32;
                self.push_run(ByteRun { decoded, ..*run });
            }
        }
    }
}

impl FromIterator<Span> for ByteSpans {
    fn from_iter<I: IntoIterator<Item = Span>>(spans: I) -> Self {
        let mut result = Self::default();
        for span in spans {
            result.push(span, 1);
        }
        result
    }
}

impl EmbeddedMolang {
    pub fn contains_host_offset(&self, offset: usize) -> bool {
        if self.source_parts.is_empty() {
            return self.source_span.contains(&offset) || offset == self.source_span.end;
        }
        let index = self.source_parts.partition_point(|part| part.end <= offset);
        if let Some(part) = self.source_parts.get(index) {
            return offset > part.start && offset < part.end;
        }
        // The end of a last element still being typed is where its cursor is.
        self.source_parts
            .last()
            .is_some_and(|part| offset == part.end && self.ends_unclosed(part))
    }

    /// Whether `part`, the last source part, has no closing quote: its last
    /// decoded byte ends where the part does (or the part is a lone quote).
    fn ends_unclosed(&self, part: &Span) -> bool {
        let content_end = self
            .decoded_byte_spans
            .last()
            .filter(|span| span.start >= part.start)
            .map_or(part.start + 1, |span| span.end);
        content_end == part.end
    }

    /// Join only sibling array elements; distinct script arrays stay isolated.
    pub fn join_arrays(entries: Vec<Self>) -> Vec<Self> {
        let mut joined: Vec<Self> = Vec::new();
        for entry in entries {
            let previous = joined
                .last_mut()
                .filter(|previous| entry.path.follows(&previous.path, previous.parts()));
            if let Some(previous) = previous {
                if previous.source_parts.is_empty() {
                    previous.source_parts.push(previous.source_span.clone());
                }
                if entry.source_parts.is_empty() {
                    previous.source_parts.push(entry.source_span.clone());
                } else {
                    previous.source_parts.extend(entry.source_parts);
                }
                // Whitespace keeps token boundaries without inventing statements.
                previous.decoded.push('\n');
                let boundary = previous
                    .decoded_byte_spans
                    .last()
                    .map_or(previous.source_span.end - 1, |span| span.end);
                previous.decoded_byte_spans.push(boundary..boundary, 1);
                previous.decoded.push_str(&entry.decoded);
                previous.decoded_byte_spans.extend(entry.decoded_byte_spans);
                previous.source_span.end = entry.source_span.end;
            } else {
                joined.push(entry);
            }
        }
        joined
    }

    /// Strings joined into this one: 1 unless [`Self::join_arrays`] joined it.
    fn parts(&self) -> usize {
        self.source_parts.len().max(1)
    }

    /// The RFC 6901 pointer of the string (the first one, when joined).
    /// `document` must be the parse it was found in, if any: `None` when the
    /// string is not there. A string found without a parse knows its pointer.
    pub fn pointer<'a>(&'a self, document: &JsonDocument) -> Option<Cow<'a, str>> {
        let node = match &self.path.0 {
            HostPathRepr::Pointer(pointer) => return Some(Cow::Borrowed(pointer)),
            HostPathRepr::Node { node, .. } => *node,
        };
        let found = ((node.0 as usize) < document.node_count())
            .then(|| document.node(node))
            .filter(|found| {
                found.is_string() && found.span().start as usize == self.source_span.start
            });
        document.pointer_of(found?.id()).map(Cow::Owned)
    }

    /// An edit must stay in one original JSON string, even in a joined script.
    pub fn edit_span_for(&self, decoded: Span) -> Option<Span> {
        let span = self.source_span_for(decoded);
        if self.source_parts.is_empty() {
            return Some(span);
        }
        let index = self
            .source_parts
            .partition_point(|part| part.end <= span.start);
        self.source_parts
            .get(index)
            .filter(|part| span.start > part.start && span.end < part.end)
            .map(|_| span)
    }

    pub fn source_ranges_for(&self, decoded: Span) -> impl Iterator<Item = Span> + '_ {
        let span = self.source_span_for(decoded);
        let first = self
            .source_parts
            .partition_point(|part| part.end <= span.start);
        self.host_ranges_from(span, first)
    }

    fn host_ranges_from(&self, span: Span, first: usize) -> impl Iterator<Item = Span> + '_ {
        let single = self.source_parts.is_empty();
        let end = span.end;
        std::iter::once(span.clone()).filter(move |_| single).chain(
            self.source_parts[first..]
                .iter()
                .take_while(move |part| part.start < end)
                .filter_map(move |part| {
                    let start = span.start.max(part.start + 1);
                    let end = span.end.min(part.end - 1);
                    (start <= end).then_some(start..end)
                }),
        )
    }

    /// A forward cursor for ordered semantic spans; each fragment is skipped once.
    pub(crate) fn source_range_cursor(&self) -> SourceRangeCursor<'_> {
        SourceRangeCursor {
            embedded: self,
            fragment: 0,
        }
    }

    /// Convert a decoded Molang byte span back to the original JSONC source.
    pub fn source_span_for(&self, decoded_span: Range<usize>) -> Span {
        let start = decoded_span.start.min(self.decoded_byte_spans.len());
        let end = decoded_span.end.min(self.decoded_byte_spans.len());
        if start == end {
            // Preserve zero-width edits. Mapping an insertion to the span of
            // the next decoded byte would turn it into a replacement of that
            // byte in the host source (for example, replacing an embedded
            // JSON array's closing `]`).
            let boundary = self
                .decoded_byte_spans
                .get(start)
                .map(|span| span.start)
                .or_else(|| self.decoded_byte_spans.last().map(|span| span.end))
                .unwrap_or(self.source_span.start + usize::from(!self.source_span.is_empty()));
            return boundary..boundary;
        }
        let first = self.decoded_byte_spans.get(start).expect("in range").start;
        let last = self.decoded_byte_spans.get(end - 1).expect("in range").end;
        first..last
    }
}

/// Maps nondecreasing decoded starts in O(tokens + fragments + output ranges).
pub(crate) struct SourceRangeCursor<'a> {
    embedded: &'a EmbeddedMolang,
    fragment: usize,
}

impl<'a> SourceRangeCursor<'a> {
    pub(crate) fn map(&mut self, decoded: Span) -> impl Iterator<Item = Span> + 'a {
        let span = self.embedded.source_span_for(decoded);
        while self
            .embedded
            .source_parts
            .get(self.fragment)
            .is_some_and(|part| part.end <= span.start)
        {
            self.fragment += 1;
        }
        self.embedded.host_ranges_from(span, self.fragment)
    }
}

/// Match an RFC 6901 pointer against a configured pattern. `*` matches exactly
/// one object key or array index.
pub fn pointer_matches(pattern: &str, pointer: &str) -> bool {
    let pattern = pointer_segments(pattern);
    let pointer = pointer_segments(pointer);
    pattern.len() == pointer.len()
        && pattern
            .iter()
            .zip(pointer.iter())
            .all(|(expected, actual)| expected == "*" || expected == actual)
}

fn pointer_segments(pointer: &str) -> Vec<String> {
    if pointer.is_empty() {
        return Vec::new();
    }
    pointer
        .split('/')
        .skip(1)
        .map(salp_json::decode_pointer_segment)
        .collect()
}

/// Scan JSON and JSONC source for string values matching any configured pointer.
pub fn scan_jsonc_strings(source: &str, patterns: &[String]) -> Vec<EmbeddedMolang> {
    let automaton = salp_json::pointer_automaton::compile_pointers(patterns);
    let automaton = PointerAutomaton::new(&automaton).expect("compiled pointers read");
    scan_jsonc_strings_with_automaton(source, &automaton, |_, _| true)
        .into_iter()
        .map(|(_, embedded)| embedded)
        .collect()
}

/// Scan source text, which need not parse, for the strings `automaton`
/// matches and `select` keeps (by rule and decoded text), in source order.
/// Subtrees no rule reaches are scanned but never decoded.
pub fn scan_jsonc_strings_with_automaton(
    source: &str,
    automaton: &PointerAutomaton<'_>,
    select: impl FnMut(PointerRule, &str) -> bool,
) -> Vec<(PointerRule, EmbeddedMolang)> {
    let mut scanner = Scanner {
        source,
        index: 0,
        path: Vec::new(),
        automaton,
        select,
        found: Vec::new(),
    };
    scanner.scan();
    scanner.found
}

/// Parse every matching embedded string and map Molang diagnostics onto the
/// original JSONC source file.
pub fn validate_jsonc_molang(
    source: &str,
    path: impl Into<String>,
    patterns: &[String],
) -> Vec<JsonMolangDiagnostic> {
    let source_name = path.into();
    scan_jsonc_strings(source, patterns)
        .into_iter()
        .flat_map(|embedded| {
            let parsed = match embedded.version {
                Some(raw) => crate::parse_expression_with_version(
                    &embedded.decoded,
                    crate::MolangVersion::from_raw(raw),
                ),
                None => parse_expression(&embedded.decoded),
            };
            parsed
                .issues()
                .iter()
                .map(|diagnostic| {
                    JsonMolangDiagnostic::new(
                        source_name.clone(),
                        source.to_owned(),
                        embedded.source_span_for(diagnostic.span.range()),
                        crate::parser::diagnostic_message(&embedded.decoded, diagnostic),
                    )
                })
                .collect::<Vec<_>>()
        })
        .collect()
}

#[derive(Debug, Error, Diagnostic)]
#[error("invalid embedded Molang")]
#[diagnostic(
    code(salp::molang::embedded),
    help("fix the Molang expression in the JSON string")
)]
pub struct JsonMolangDiagnostic {
    #[source_code]
    pub source_code: NamedSource<String>,
    #[label]
    pub span: SourceSpan,
    pub message: String,
}

impl JsonMolangDiagnostic {
    fn new(name: String, source: String, span: Span, message: String) -> Self {
        Self {
            source_code: NamedSource::new(name, source),
            span: span.clone().into(),
            message,
        }
    }
}

/// The strings of a parsed document `automaton` matches and `select` keeps
/// (by rule and decoded text), in document order. Subtrees no rule reaches
/// are skipped unread; nothing is allocated for a string not kept.
pub fn scan_document_strings_with_automaton(
    document: &salp_json::JsonDocument,
    automaton: &PointerAutomaton<'_>,
    mut select: impl FnMut(PointerRule, &str) -> bool,
) -> Vec<(PointerRule, EmbeddedMolang)> {
    let mut found = Vec::new();
    automaton.walk(document, |hit| {
        let Some(text) = hit.node.as_str() else {
            return;
        };
        if select(hit.rule, text) {
            if let Some(embedded) = EmbeddedMolang::from_match(&hit) {
                found.push((hit.rule, embedded));
            }
        }
    });
    found
}

/// An object or array the scanner is in.
struct Container {
    state: PointerState,
    /// The index of the next element of an array.
    array: Option<usize>,
    /// Malformed input ended it: whatever is behind its last value is not in it.
    ended: bool,
    /// Integer `"version"` sibling seen in this object, if any.
    object_version: Option<i16>,
    /// Indices into `Scanner::found` for `"expression"` string members of this object.
    expression_hits: smallvec::SmallVec<[usize; 2]>,
}

struct Scanner<'a, 'p, F> {
    source: &'a str,
    index: usize,
    path: Vec<Cow<'a, str>>,
    automaton: &'p PointerAutomaton<'p>,
    select: F,
    found: Vec<(PointerRule, EmbeddedMolang)>,
}

impl<'a, F: FnMut(PointerRule, &str) -> bool> Scanner<'a, '_, F> {
    fn skip(&mut self) {
        loop {
            while self
                .source
                .as_bytes()
                .get(self.index)
                .is_some_and(u8::is_ascii_whitespace)
            {
                self.index += 1;
            }
            if self.source[self.index..].starts_with("//") {
                self.index += 2;
                while self.index < self.source.len() && self.source.as_bytes()[self.index] != b'\n'
                {
                    self.index += 1;
                }
                continue;
            }
            if self.source[self.index..].starts_with("/*") {
                self.index += 2;
                while self.index + 1 < self.source.len()
                    && &self.source.as_bytes()[self.index..self.index + 2] != b"*/"
                {
                    self.index += 1;
                }
                self.index = (self.index + 2).min(self.source.len());
                continue;
            }
            break;
        }
    }

    /// Scan the document. Containers are on a list instead of the call stack,
    /// so nesting has no limit.
    fn scan(&mut self) {
        let mut open = Vec::new();
        self.value(self.automaton.root(), &mut open);
        while let Some(container) = open.last_mut() {
            let Some(state) = self.next_value(container) else {
                let finished = open.pop().expect("open container");
                if let Some(version) = finished.object_version {
                    for index in finished.expression_hits {
                        self.found[index].1.version = Some(version);
                    }
                }
                if let Some(parent) = open.last() {
                    self.end_value(parent);
                }
                continue;
            };
            let (depth, progressed) = (open.len(), self.value(state, &mut open));
            if open.len() > depth {
                continue;
            }
            let container = open.last_mut().expect("the container of the value");
            // Editor documents are routinely incomplete. If malformed input
            // leaves a value on the same byte, its container ends instead of
            // retrying forever.
            container.ended |= !progressed;
            self.end_value(container);
        }
    }

    /// Go to what is behind a value of `container`.
    fn end_value(&mut self, container: &Container) {
        self.path.pop();
        if !container.ended {
            self.skip();
            self.comma();
        }
    }

    fn comma(&mut self) {
        if self.source.as_bytes().get(self.index) == Some(&b',') {
            self.index += 1;
        }
    }

    /// Scan one value, or only the bracket of a container, which is then the
    /// last one in `open`. Returns whether the cursor advanced.
    fn value(&mut self, state: PointerState, open: &mut Vec<Container>) -> bool {
        self.skip();
        let start = self.index;
        match self.source.as_bytes().get(self.index).copied() {
            Some(bracket @ (b'{' | b'[')) => {
                if let Some(parent) = open.last_mut() {
                    if parent.array.is_none()
                        && self.path.last().map(AsRef::as_ref) == Some("version")
                    {
                        parent.object_version = None;
                    }
                }
                self.index += 1;
                open.push(Container {
                    state,
                    array: (bracket == b'[').then_some(0),
                    ended: false,
                    object_version: None,
                    expression_hits: smallvec::SmallVec::new(),
                });
            }
            Some(b'"') => {
                if let Some(parent) = open.last_mut() {
                    if parent.array.is_none()
                        && self.path.last().map(AsRef::as_ref) == Some("version")
                    {
                        parent.object_version = None;
                    }
                }
                let start = self.index;
                let (end, closed) = self.string_end();
                // A value still being typed ends at its line, as the JSON
                // lexer reads it; it hosts what is typed so far.
                if state.is_hit() {
                    self.record(state, start, end, closed, open);
                }
            }
            Some(_) => {
                while self.index < self.source.len()
                    && !matches!(
                        self.source.as_bytes()[self.index],
                        b',' | b'\n' | b'\r' | b']' | b'}'
                    )
                    && !matches!(
                        &self.source.as_bytes()[self.index..],
                        [b'/', b'/' | b'*', ..]
                    )
                {
                    self.index += 1;
                }
                if let Some(parent) = open.last_mut() {
                    if parent.array.is_none()
                        && self.path.last().map(AsRef::as_ref) == Some("version")
                    {
                        let raw = self.source[start..self.index].trim();
                        parent.object_version = raw
                            .parse::<i64>()
                            .ok()
                            .map(|value| value.clamp(i16::MIN as i64, i16::MAX as i64) as i16);
                    }
                }
            }
            None => {}
        }
        self.index > start
    }

    /// Go to the next value of `container` and add its name to the path.
    /// `None` at the end of the container.
    fn next_value(&mut self, container: &mut Container) -> Option<PointerState> {
        if container.ended {
            return None;
        }
        match &mut container.array {
            Some(index) => {
                self.skip();
                let byte = *self.source.as_bytes().get(self.index)?;
                if byte == b']' {
                    self.index += 1;
                    return None;
                }
                let next = self.automaton.index(container.state, *index);
                self.path.push(array_index_segment(*index));
                *index += 1;
                Some(next)
            }
            None => self.next_member(container),
        }
    }

    fn next_member(&mut self, object: &mut Container) -> Option<PointerState> {
        loop {
            self.skip();
            let start = self.index;
            match self.source.as_bytes().get(start)? {
                b'}' => {
                    self.index += 1;
                    return None;
                }
                b'"' => {}
                _ => {
                    object.ended = true;
                    self.path.push(Cow::Borrowed(""));
                    return Some(PointerState::DEAD);
                }
            }
            let (end, closed) = self.string_end();
            if !closed {
                // A key being typed ends at its line and has no value yet;
                // the members on the following lines still scan.
                self.skip();
                self.comma();
                if self.index == end {
                    return None;
                }
                continue;
            }
            let token = &self.source[start..end];
            let key = if json_string_token_is_plain(token) && !token.bytes().any(|byte| byte < 0x20)
            {
                Cow::Borrowed(&token[1..token.len() - 1])
            } else {
                Cow::Owned(decode_json_string_token(token).unwrap_or_default())
            };
            self.skip();
            if self.source.as_bytes().get(self.index) == Some(&b':') {
                self.index += 1;
            }
            let next = self.automaton.key(object.state, &key);
            self.path.push(key);
            return Some(next);
        }
    }

    /// The end of the string token at the cursor, and whether a quote closes
    /// it. Like the JSON lexer, an unterminated string ends before its line
    /// break (JSON strings cannot hold one) or at the end of the source.
    fn string_end(&mut self) -> (usize, bool) {
        self.index += 1;
        let bytes = self.source.as_bytes();
        let mut escaped = false;
        while self.index < bytes.len() {
            let byte = bytes[self.index];
            if matches!(byte, b'\n' | b'\r') {
                return (self.index, false);
            }
            self.index += 1;
            if byte == b'"' && !escaped {
                return (self.index, true);
            }
            escaped = byte == b'\\' && !escaped;
        }
        (self.index, false)
    }

    fn record(
        &mut self,
        state: PointerState,
        start: usize,
        end: usize,
        closed: bool,
        open: &mut [Container],
    ) {
        let token = &self.source[start..end];
        let decoded = if closed {
            salp_syntax::decode_string_literal(token)
        } else {
            // Decode what is typed so far as though the quote were there; an
            // escape still being typed at the end decodes as nothing yet.
            let decode = |typed: &str| {
                salp_syntax::decode_string_literal(&format!("{typed}\""))
                    .map(|decoded| std::borrow::Cow::Owned(decoded.into_owned()))
            };
            decode(token).or_else(|| decode(&token[..token.rfind('\\')?]))
        };
        let Some(decoded) = decoded else {
            return;
        };
        let is_expression_key = self.path.last().map(AsRef::as_ref) == Some("expression");
        for rule in self.automaton.rules(state) {
            if !(self.select)(rule, &decoded) {
                continue;
            }
            let hit_index = self.found.len();
            self.found.push((
                rule,
                EmbeddedMolang::from_parts(
                    self.source,
                    start..end,
                    closed,
                    decoded.clone().into_owned(),
                    HostPath::text(pointer_of(&self.path)),
                ),
            ));
            if is_expression_key {
                if let Some(parent) = open.last_mut() {
                    if parent.array.is_none() {
                        parent.expression_hits.push(hit_index);
                    }
                }
            }
        }
    }
}

fn pointer_of<S: AsRef<str>>(path: &[S]) -> String {
    let mut pointer = String::with_capacity(path.iter().map(|part| part.as_ref().len() + 1).sum());
    for part in path {
        pointer.push('/');
        pointer.push_str(&salp_json::escape_pointer_segment_cow(part.as_ref()));
    }
    pointer
}

impl EmbeddedMolang {
    /// The string a document walk matched.
    pub fn from_match(hit: &salp_json::pointer_automaton::PointerMatch<'_, '_>) -> Option<Self> {
        let mut embedded = Self::from_node(hit.node, hit.array())?;
        if matches!(
            hit.path.last(),
            Some(salp_json::pointer_automaton::PathSegment::Key("expression"))
        ) {
            if let Some(parent) = hit.parent {
                let parent = hit.node.document().node(parent);
                if let Some(raw) = parent.get("version").and_then(|value| value.as_i64()) {
                    embedded.version = Some(raw.clamp(i16::MIN as i64, i16::MAX as i64) as i16);
                }
            }
        }
        Some(embedded)
    }

    /// The string node `node` of a parsed document, an element of `array`
    /// if any.
    pub fn from_node(node: salp_json::JsonNode<'_>, array: Option<NodeId>) -> Option<Self> {
        let decoded = node.as_str()?;
        let span = node.span();
        Some(Self::from_parts(
            node.document().source(),
            span.start as usize..span.end as usize,
            true,
            decoded.to_owned(),
            HostPath::node(node.id(), array),
        ))
    }

    /// The JSON string token `start..end` of `source`, decoded; `closed`
    /// when a quote ends it, otherwise its contents run to `end`.
    fn from_parts(
        source: &str,
        Span { start, end }: Span,
        closed: bool,
        decoded: String,
        path: HostPath,
    ) -> Self {
        let token = &source[start..end];
        let content_end = if closed { end.saturating_sub(1) } else { end };
        // ASCII plain strings are one source byte per decoded byte. A plain
        // multi-byte character still occupies one source span repeated for
        // each decoded byte, matching `decoded_spans`.
        let decoded_byte_spans = if json_string_token_is_plain(token) && decoded.is_ascii() {
            decoded_spans_plain(start, decoded.len())
        } else {
            decoded_spans(source, start, content_end, &decoded)
        };
        Self {
            path,
            decoded,
            source_span: start..end,
            source_parts: Vec::new(),
            decoded_byte_spans,
            version: None,
        }
    }
}

fn decoded_spans_plain(string_start: usize, decoded_len: usize) -> ByteSpans {
    let mut result = ByteSpans::default();
    result.push_linear(string_start + 1, decoded_len);
    result
}

fn decoded_spans(source: &str, start: usize, content_end: usize, decoded: &str) -> ByteSpans {
    let mut result = ByteSpans::default();
    let mut source_index = start + 1;
    for character in decoded.chars() {
        let span_start = source_index;
        if source.as_bytes().get(source_index) == Some(&b'\\') {
            source_index += 2;
            if source.as_bytes().get(span_start + 1) == Some(&b'u') {
                source_index = (span_start + 6 * character.len_utf16()).min(content_end);
            }
        } else {
            source_index += character.len_utf8();
        }
        result.push(span_start..source_index, character.len_utf8());
    }
    result
}

#[cfg(test)]
mod tests {
    use super::{scan_jsonc_strings, EmbeddedMolang, HostPath};

    #[test]
    fn escaped_surrogate_pair_maps_both_halves_and_the_following_text() {
        let source = r#""\uD83D\uDE00tail""#;
        let entry = scan_jsonc_strings(source, &[String::new()]).remove(0);
        assert_eq!(entry.decoded, "😀tail");
        assert_eq!(&source[entry.source_span_for(0..4)], r"\uD83D\uDE00");
        assert_eq!(&source[entry.source_span_for(4..8)], "tail");
    }

    /// The per-byte list the runs replace.
    fn per_byte(source: &str, start: usize, end: usize, decoded: &str) -> Vec<super::Span> {
        let mut result = Vec::new();
        let mut source_index = start + 1;
        for character in decoded.chars() {
            let span_start = source_index;
            if source.as_bytes().get(source_index) == Some(&b'\\') {
                source_index += 2;
                if source.as_bytes().get(span_start + 1) == Some(&b'u') {
                    let width = if character.len_utf8() == 4 { 12 } else { 6 };
                    source_index = (span_start + width).min(end.saturating_sub(1));
                }
            } else {
                source_index += character.len_utf8();
            }
            result.extend(std::iter::repeat_n(
                span_start..source_index,
                character.len_utf8(),
            ));
        }
        result
    }

    #[test]
    fn byte_runs_map_every_byte_like_the_per_byte_list() {
        for source in [
            r#""q.life_time + 1""#,
            r#""é😀 + v.x""#,
            r#""a\nb\"c\u00e9\uD83D\uDE00 tail""#,
            r#""""#,
            r#""\t\t""#,
        ] {
            let decoded = salp_syntax::decode_string_literal(source)
                .unwrap()
                .into_owned();
            let entry = EmbeddedMolang::from_parts(
                source,
                0..source.len(),
                true,
                decoded.clone(),
                HostPath::text(""),
            );
            let expected = per_byte(source, 0, source.len(), &decoded);
            assert_eq!(
                entry.decoded_byte_spans.iter().collect::<Vec<_>>(),
                expected,
                "{source}"
            );
            assert_eq!(entry.decoded_byte_spans.len(), expected.len());
            for host in 0..=source.len() + 1 {
                assert_eq!(
                    entry
                        .decoded_byte_spans
                        .partition_point(|span| span.end <= host),
                    expected.partition_point(|span| span.end <= host)
                );
            }
        }
        // A plain string is one run, however long.
        let source = format!("\"{}\"", "v.a + ".repeat(1000));
        let entry = EmbeddedMolang::from_parts(
            &source,
            0..source.len(),
            true,
            source[1..source.len() - 1].into(),
            HostPath::text(""),
        );
        assert_eq!(entry.decoded_byte_spans.runs().count(), 1);
        assert!(entry.decoded_byte_spans.rest.is_empty(), "no allocation");
        // Joining keeps the map: the boundary byte is zero-width.
        let joined =
            EmbeddedMolang::join_arrays(scan_jsonc_strings(r#"{"s":["a","é"]}"#, &["/s/*".into()]));
        assert_eq!(
            joined[0].decoded_byte_spans.iter().collect::<Vec<_>>(),
            [7..8, 8..8, 11..13, 11..13]
        );
    }

    #[test]
    fn deep_nesting_does_not_use_the_call_stack() {
        for (open, close) in [("[", "]"), ("{\"a\":", "}"), ("{[", "")] {
            let source = format!(
                "[{}1{},\"v.x\"]",
                open.repeat(200_000),
                close.repeat(200_000)
            );
            let found = scan_jsonc_strings(&source, &["/1".into()]);
            assert_eq!(found.len(), usize::from(!close.is_empty()));
        }
    }

    #[test]
    fn malformed_containers_end_at_the_value_that_breaks_them() {
        let found = |source: &str| {
            scan_jsonc_strings(source, &["/*".into(), "/*/*".into(), "/*/*/*".into()])
                .into_iter()
                .map(|entry| format!("{:?} {}", entry.path.as_pointer().unwrap(), entry.decoded))
                .collect::<Vec<_>>()
        };
        for (source, expected) in [
            (r#"{"a":{x,"b":"1"},"c":"2"}"#, &[r#""/b" 1"#][..]),
            (r#"[{["1"],"2"},"3"]"#, &[r#""/1" 2"#]),
            (r#"[["1",}"2"],"3"]"#, &[r#""/0/0" 1"#]),
            (
                r#"{"a":["1","2"],"b":{"c":["3"]}} "4""#,
                &[r#""/a/0" 1"#, r#""/a/1" 2"#, r#""/b/c/0" 3"#],
            ),
        ] {
            assert_eq!(found(source), expected, "{source}");
        }
    }

    #[test]
    fn pattern_sets_match_exactly_what_some_pattern_matches() {
        let patterns: Vec<String> = [
            "/a/*/c", "/a/b/*", "/a/b", "/*", "/*/*/d", "/x~1y/*", "/x~0y", "/a/b/c/e", "",
        ]
        .map(str::to_owned)
        .to_vec();
        let bytes = salp_json::pointer_automaton::compile_pointers(&patterns);
        let set = salp_json::PointerAutomaton::new(&bytes).unwrap();
        let segments = ["a", "b", "c", "d", "e", "x/y", "x~y", "*"];
        let mut paths: Vec<Vec<&str>> = vec![Vec::new()];
        for _ in 0..4 {
            let longer: Vec<Vec<&str>> = paths
                .iter()
                .flat_map(|path| {
                    segments.iter().map(move |segment| {
                        let mut path = path.clone();
                        path.push(*segment);
                        path
                    })
                })
                .collect();
            paths.extend(longer.into_iter().filter(|path| path.len() <= 4));
            paths.sort();
            paths.dedup();
        }
        for path in paths {
            let pointer: String = path
                .iter()
                .map(|segment| format!("/{}", salp_json::escape_pointer_segment(segment)))
                .collect();
            let expected = patterns
                .iter()
                .any(|pattern| super::pointer_matches(pattern, &pointer));
            assert_eq!(
                set.match_path(&path).next().is_some(),
                expected,
                "{pointer}"
            );
        }
    }

    #[test]
    fn a_host_path_is_no_larger_than_its_pointer_box() {
        assert_eq!(std::mem::size_of::<HostPath>(), 16);
        let element = HostPath::node(salp_json::NodeId(3), Some(salp_json::NodeId(1)));
        assert_eq!(element.node_id(), Some(salp_json::NodeId(3)));
        assert_eq!(element.array(), Some(salp_json::NodeId(1)));
        let member = HostPath::node(salp_json::NodeId(3), None);
        assert_eq!(member.array(), None);
        assert_eq!(member.as_pointer(), None);
        assert_eq!(HostPath::text("/a").as_pointer(), Some("/a"));
    }

    #[test]
    fn zero_width_source_spans_remain_zero_width() {
        let embedded = EmbeddedMolang {
            path: HostPath::text("/command"),
            decoded: "tellraw @a {\"rawtext\":[]}".into(),
            source_span: 10..50,
            source_parts: Vec::new(),
            decoded_byte_spans: (0..27).map(|offset| 10 + offset..11 + offset).collect(),
            version: None,
        };
        assert_eq!(embedded.source_span_for(23..23), 33..33);
    }

    #[test]
    fn incomplete_strings_inside_arrays_always_make_progress() {
        // What is typed so far is the host; the scan still ends.
        let found = scan_jsonc_strings(r#"{"items":["unfinished"#, &["/items/*".into()]);
        assert_eq!(found.len(), 1);
        assert_eq!(found[0].decoded, "unfinished");
        let source = r#"{"outer":{"items":[{"expression":"unfinished"#;
        assert!(scan_jsonc_strings(source, &["/items/*".into()]).is_empty());
    }

    #[test]
    fn malformed_container_delimiters_do_not_retry_the_same_byte() {
        for source in [
            r#"{"items":[}"#,
            r#"{"items":[{"value":]}"#,
            r#"{"items":[{"nested":[}}]}"#,
        ] {
            let _ = scan_jsonc_strings(source, &["/items/*".into()]);
        }
    }

    #[test]
    fn plain_non_ascii_spans_cover_the_whole_character() {
        let source = "{\"label\":\"😀\"}";
        let found = scan_jsonc_strings(source, &["/label".into()]);
        assert_eq!(found.len(), 1);
        assert_eq!(found[0].decoded, "😀");
        assert_eq!(found[0].decoded_byte_spans.len(), "😀".len());
        let span = found[0].decoded_byte_spans.get(0).unwrap();
        assert_eq!(span.end - span.start, "😀".len());
        assert!(found[0].decoded_byte_spans.iter().all(|item| item == span));
        assert_eq!(found[0].source_span_for(0.."😀".len()), span);
    }

    #[test]
    fn a_line_break_ends_an_unterminated_value() {
        // JSON strings cannot hold a line break; like the lexer, the scan
        // reads the value being typed up to it.
        let source = "{\"label\":\"a\nb\"}";
        let found = scan_jsonc_strings(source, &["/label".into()]);
        assert_eq!(found.len(), 1);
        assert_eq!(found[0].decoded, "a");
        assert_eq!(found[0].source_span, 9..11);
        // Other control characters still disqualify a string.
        assert!(scan_jsonc_strings("{\"label\":\"a\tb\"}", &["/label".into()]).is_empty());
    }

    #[test]
    fn a_key_being_typed_keeps_the_next_members() {
        // The unfinished key ends at its line and has no value yet.
        let source = "{\n  \"ne\n  \"x\": \"query.t\"\n}";
        let found = scan_jsonc_strings(source, &["/x".into()]);
        assert_eq!(found.len(), 1);
        assert_eq!(found[0].decoded, "query.t");
    }

    #[test]
    fn a_value_being_typed_keeps_its_host() {
        // A final backslash has not begun an escape yet.
        let source = "{\"x\": \"q.a \\\n}";
        let found = scan_jsonc_strings(source, &["/x".into()]);
        assert_eq!(found.len(), 1);
        assert_eq!(found[0].decoded, "q.a ");
        // So has an unfinished `\u` escape.
        let found = scan_jsonc_strings("{\"x\": \"a\\u004\n}", &["/x".into()]);
        assert_eq!(found.len(), 1);
        assert_eq!(found[0].decoded, "a");
        // A finished one at the line's end spans to the end of the contents.
        let found = scan_jsonc_strings("{\"x\": \"\\u0041\n}", &["/x".into()]);
        assert_eq!(found[0].decoded, "A");
        assert_eq!(found[0].decoded_byte_spans.get(0), Some(7..13));
        // The end of a joined script's last element being typed is inside it.
        let source = "{\"s\": [\"v.a = 1;\", \"v.b = q.\n]}";
        let joined = EmbeddedMolang::join_arrays(scan_jsonc_strings(source, &["/s/*".into()]));
        assert_eq!(joined.len(), 1);
        let end = source.find("q.").unwrap() + 2;
        assert!(joined[0].contains_host_offset(end));
        assert!(!joined[0].contains_host_offset(end + 1));
    }

    #[test]
    fn plain_string_values_skip_serde_and_keep_spans() {
        let source = r#"{"commands":["say hi","say /back\\slash"]}"#;
        let found = scan_jsonc_strings(source, &["/commands/*".into()]);
        assert_eq!(found.len(), 2);
        assert_eq!(found[0].decoded, "say hi");
        assert_eq!(found[0].path.as_pointer().unwrap(), "/commands/0");
        assert_eq!(found[0].decoded_byte_spans.len(), "say hi".len());
        assert_eq!(found[0].decoded_byte_spans.get(0).unwrap(), 14..15);
        assert_eq!(found[1].decoded, "say /back\\slash");
        assert_eq!(found[1].path.as_pointer().unwrap(), "/commands/1");
    }

    #[test]
    fn object_keys_with_escapes_still_match_patterns() {
        let source = r#"{"a/b":{"x":"query.t"},"plain":{"y":"query.u"}}"#;
        let found = scan_jsonc_strings(source, &["/a~1b/x".into(), "/plain/y".into()]);
        assert_eq!(found.len(), 2);
        assert_eq!(found[0].path.as_pointer().unwrap(), "/a~1b/x");
        assert_eq!(found[0].decoded, "query.t");
        assert_eq!(found[1].path.as_pointer().unwrap(), "/plain/y");
        assert_eq!(found[1].decoded, "query.u");
    }

    #[test]
    fn every_dialogue_edit_prefix_terminates() {
        let source = r#"{
  "format_version": "1.17.0",
  "minecraft:npc_dialogue": {
    "scenes": [{
      "scene_tag": "demo:giant_crab",
      "on_open_commands": ["/say ready", "/execute as @e[type=demo:crab] run say hello"],
      "buttons": [{
        "name": { "rawtext": [{ "text": "Continue" }] },
        "commands": ["/dialogue open @e[type=demo:crab] @initiator next"]
      }]
    }]
  }
}"#;
        let patterns = [
            "/minecraft:npc_dialogue/scenes/*/on_open_commands/*".into(),
            "/minecraft:npc_dialogue/scenes/*/buttons/*/commands/*".into(),
        ];

        for end in source
            .char_indices()
            .map(|(index, _)| index)
            .chain(std::iter::once(source.len()))
        {
            let _ = scan_jsonc_strings(&source[..end], &patterns);
        }
    }
}

#[cfg(test)]
mod pattern_tests {
    use super::*;

    #[test]
    fn compiled_patterns_agree_with_pointer_matches() {
        let patterns = [
            "/minecraft:entity/events/*/run_command/command/*",
            "/minecraft:entity/events/*/sequence/*/run_command/command",
            "/a~1b/*",
            "/items/0",
            "",
        ]
        .map(String::from);
        let bytes = salp_json::pointer_automaton::compile_pointers(&patterns);
        let compiled = PointerAutomaton::new(&bytes).unwrap();
        let paths: &[&[&str]] = &[
            &[
                "minecraft:entity",
                "events",
                "spawn",
                "run_command",
                "command",
                "0",
            ],
            &[
                "minecraft:entity",
                "events",
                "spawn",
                "run_command",
                "command",
            ],
            &[
                "minecraft:entity",
                "events",
                "spawn",
                "sequence",
                "2",
                "run_command",
                "command",
            ],
            &["a/b", "x"],
            &["a/b"],
            &["items", "0"],
            &["items", "1"],
            &[],
        ];
        for path in paths {
            let owned = path
                .iter()
                .map(|segment| (*segment).to_owned())
                .collect::<Vec<_>>();
            let pointer = if owned.is_empty() {
                String::new()
            } else {
                format!(
                    "/{}",
                    owned
                        .iter()
                        .map(|part| salp_json::escape_pointer_segment(part))
                        .collect::<Vec<_>>()
                        .join("/")
                )
            };
            let expected = patterns
                .iter()
                .any(|pattern| pointer_matches(pattern, &pointer));
            assert_eq!(
                compiled.match_path(&owned).next().is_some(),
                expected,
                "{pointer}"
            );
        }
    }
}

#[cfg(test)]
mod reused_pattern_tests {
    use super::*;

    #[test]
    fn immutable_program_matches_one_shot_scans_across_edits_and_source_maps() {
        let sources = [
            r#""root\uD83D\uDE00""#,
            r#"{"a/b":{"~key":["q.life_time + 1","escaped\\n"]},"items":["first",{"nested":"é😀"}]}"#,
            "{/* note */ \"items\":[\"a\\n\\\"b\", // comment\n \"query.x\",],}",
            r#"{"items":[{"nested":] "broken"}"#,
        ];
        for patterns in [
            vec![String::new()],
            vec![
                "/a~1b/~0key/*".into(),
                "/items/*".into(),
                "/items/*/nested".into(),
            ],
            vec!["/items/*".into(), "/items/0".into(), "/items/*".into()],
            vec!["/".into(), "/a///*".into(), "no-leading-slash".into()],
        ] {
            let bytes = salp_json::pointer_automaton::compile_pointers(&patterns);
            let compiled = PointerAutomaton::new(&bytes).unwrap();
            for source in sources {
                for end in source
                    .char_indices()
                    .map(|(at, _)| at)
                    .chain(std::iter::once(source.len()))
                {
                    let edited = &source[..end];
                    assert_eq!(
                        scan_jsonc_strings_with_automaton(edited, &compiled, |_, _| true)
                            .into_iter()
                            .map(|(_, entry)| entry)
                            .collect::<Vec<_>>(),
                        scan_jsonc_strings(edited, &patterns),
                        "{edited:?} {patterns:?}"
                    );
                }
            }
        }
    }
}

#[cfg(test)]
mod document_scan_tests {
    use super::*;

    /// The document walk reads the shared parse and finds exactly what the
    /// raw-text scanner found: pointers, decoded text, quoted spans and the
    /// per-byte source mapping, also for escapes, comments, duplicates and
    /// incomplete editor input.
    #[test]
    fn document_walk_matches_the_text_scanner() {
        let bytes = salp_json::pointer_automaton::compile_pointers(&[
            "/a",
            "/list/*",
            "/nested/*/expr",
            "/k~1slash",
        ]);
        let patterns = PointerAutomaton::new(&bytes).unwrap();
        // Walked strings are nodes; spell them as the scanner does.
        let walk = |document: &salp_json::JsonDocument| -> Vec<EmbeddedMolang> {
            scan_document_strings_with_automaton(document, &patterns, |_, _| true)
                .into_iter()
                .map(|(_, entry)| {
                    assert!(entry.path.node_id().is_some());
                    let pointer = entry.pointer(document).unwrap().into_owned();
                    EmbeddedMolang {
                        path: HostPath::text(pointer),
                        ..entry
                    }
                })
                .collect()
        };
        let scan = |source: &str| -> Vec<EmbeddedMolang> {
            scan_jsonc_strings_with_automaton(source, &patterns, |_, _| true)
                .into_iter()
                .map(|(_, entry)| entry)
                .collect()
        };
        let sources = [
            r#"{"a": "q.x + 1", "list": ["v.a", "v.b", 3], "nested": {"n": {"expr": "q.y"}}}"#,
            "{\n  // comment\n  \"a\": \"q.\\u0078 * \\\"s\\\"\", /* c */ \"list\": [\"é + 1\"]\n}",
            r#"{"a": "first", "a": "second", "k/slash": "v.k"}"#,
            r#"{"a": "q.x", "list": ["v.a", "#,
            r#"[]"#,
        ];
        for source in sources {
            let document = salp_json::JsonDocument::parse(source);
            assert_eq!(walk(&document), scan(source), "{source}");
        }
        // Joins read nodes in a walk and pointers in a scan, alike.
        let bytes = salp_json::pointer_automaton::compile_pointers(&["/s/*", "/s/*/*", "/o/*"]);
        let patterns = PointerAutomaton::new(&bytes).unwrap();
        for source in [
            r#"{"s":["a","b",["c"],"d","e",1,"f"],"o":{"0":"x","1":"y"}}"#,
            r#"{"s":[["a"],"b","c"]}"#,
            r#"{"s":["a",["b","c"],"d"]}"#,
        ] {
            let document = salp_json::JsonDocument::parse(source);
            let walked = scan_document_strings_with_automaton(&document, &patterns, |_, _| true)
                .into_iter()
                .map(|(_, entry)| entry)
                .collect();
            let walked: Vec<_> = EmbeddedMolang::join_arrays(walked)
                .into_iter()
                .map(|entry| {
                    let pointer = entry.pointer(&document).unwrap().into_owned();
                    (pointer, entry.decoded, entry.source_parts)
                })
                .collect();
            let scanned: Vec<_> = EmbeddedMolang::join_arrays(
                scan_jsonc_strings_with_automaton(source, &patterns, |_, _| true)
                    .into_iter()
                    .map(|(_, entry)| entry)
                    .collect(),
            )
            .into_iter()
            .map(|entry| {
                let pointer = entry.path.as_pointer().unwrap().to_owned();
                (pointer, entry.decoded, entry.source_parts)
            })
            .collect();
            // Text joins also numeric object keys; only arrays are scripts.
            let objects = |entries: &[(String, String, Vec<Span>)]| {
                entries
                    .iter()
                    .filter(|(pointer, ..)| !pointer.starts_with("/o"))
                    .cloned()
                    .collect::<Vec<_>>()
            };
            assert_eq!(objects(&walked), objects(&scanned), "{source}");
            assert_eq!(
                walked
                    .iter()
                    .filter(|(pointer, ..)| pointer.starts_with("/o"))
                    .count(),
                usize::from(source.contains("\"o\"")) * 2,
            );
        }
        let joined: Vec<_> = EmbeddedMolang::join_arrays(
            scan_document_strings_with_automaton(
                &salp_json::JsonDocument::parse(r#"{"s":[["a"],"b","c"]}"#),
                &patterns,
                |_, _| true,
            )
            .into_iter()
            .map(|(_, entry)| entry)
            .collect(),
        )
        .into_iter()
        .map(|entry| entry.decoded)
        .collect();
        assert_eq!(joined, ["a", "b\nc"]);
        // A pointer is only read from the parse a string was found in.
        let document = salp_json::JsonDocument::parse(r#"{"a":"q.x"}"#);
        let bytes = salp_json::pointer_automaton::compile_pointers(&["/a"]);
        let a = PointerAutomaton::new(&bytes).unwrap();
        let (_, entry) = scan_document_strings_with_automaton(&document, &a, |_, _| true).remove(0);
        assert_eq!(entry.pointer(&document).as_deref(), Some("/a"));
        let other = salp_json::JsonDocument::parse(r#"{"b":1,"a":"q.x"}"#);
        assert_eq!(entry.pointer(&other), None);
        assert_eq!(entry.pointer(&salp_json::JsonDocument::parse("1")), None);

        // Where the text scanner gave up (an empty array element), the
        // recovered parse continues, so the walk finds those strings too,
        // addressed as the document's own pointers address them.
        let source = r#"{"list": ["v.a",, "v.b"], "a": "q"}"#;
        let document = salp_json::JsonDocument::parse(source);
        let walked = walk(&document);
        let scanned = scan(source);
        assert!(scanned.iter().all(|entry| walked.contains(entry)));
        assert_eq!(
            walked
                .iter()
                .map(|entry| entry.path.as_pointer().unwrap())
                .collect::<Vec<_>>(),
            ["/list/0", "/list/1", "/a"]
        );
    }
}
