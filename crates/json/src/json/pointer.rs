//! Map JSON Pointer instance paths back to JSONC source ranges.

use std::borrow::Cow;
use std::ops::Range;

use crate::source::{scan_tokens, JsonSourceToken, JsonSourceTokenKind};

/// Return the source range for a JSON Pointer's containing property or item.
///
/// The returned range highlights an object's property name, which gives useful
/// context for errors about a missing required child property. Arrays highlight
/// their indexed item; the document root highlights its opening token.
pub fn json_pointer_range(source: &str, pointer: &str) -> Option<Range<usize>> {
    let tokens = scan_tokens(source);
    json_pointer_range_with_tokens(source, &tokens, pointer)
}

/// Return the source range for a JSON Pointer using a precomputed token stream.
pub fn json_pointer_range_with_tokens(
    source: &str,
    tokens: &[JsonSourceToken],
    pointer: &str,
) -> Option<Range<usize>> {
    let target = PointerTarget::parse(pointer)?;
    PointerLookup {
        source,
        tokens,
        cursor: 0,
        target: &target,
    }
    .find()
}

struct PointerTarget<'a> {
    /// Decoded segments for the pointer being sought.
    segments: Vec<Cow<'a, str>>,
}

impl<'a> PointerTarget<'a> {
    fn parse(pointer: &'a str) -> Option<Self> {
        let segments = if pointer.is_empty() {
            Vec::new()
        } else {
            pointer
                .strip_prefix('/')?
                .split('/')
                .map(canonical_segment)
                .collect::<Option<Vec<_>>>()?
        };
        Some(Self { segments })
    }

    fn matches_depth(&self, depth: usize) -> bool {
        depth == self.segments.len()
    }

    fn segment_at(&self, depth: usize) -> Option<&str> {
        self.segments.get(depth).map(AsRef::as_ref)
    }

    /// Whether the segment at `depth` is the canonical decimal form of `item`.
    fn index_at(&self, depth: usize, item: usize) -> bool {
        self.segment_at(depth)
            .is_some_and(|segment| canonical_index(segment) == Some(item))
    }
}

/// A single pointer's lookup over a token stream: values off the pointer's
/// path are skipped without being indexed.
struct PointerLookup<'a> {
    source: &'a str,
    tokens: &'a [JsonSourceToken],
    cursor: usize,
    target: &'a PointerTarget<'a>,
}

impl<'a> PointerLookup<'a> {
    fn skip_comments(&mut self) {
        while matches!(
            self.tokens.get(self.cursor).map(|token| token.kind),
            Some(JsonSourceTokenKind::Comment)
        ) {
            self.cursor += 1;
        }
    }

    fn find(&mut self) -> Option<Range<usize>> {
        use JsonSourceTokenKind::{CloseArray, CloseObject, Comma, OpenArray, OpenObject};

        // Keep matching ancestors so a failed descent can resume at a
        // later occurrence of the same key without using the call stack.
        let mut parents = Vec::new();
        let mut open = Vec::new();
        let mut key_range = None;
        loop {
            self.skip_comments();
            let token = self.tokens.get(self.cursor)?;
            if self.target.matches_depth(parents.len()) {
                return Some(key_range.unwrap_or_else(|| token.range.clone()));
            }
            self.cursor += 1;
            let mut first = true;
            match token.kind {
                OpenObject => parents.push((CloseObject, 0)),
                OpenArray => parents.push((CloseArray, 0)),
                _ => first = false,
            }

            // Find the next matching child, closing exhausted parents.
            loop {
                let depth = parents.len().checked_sub(1)?;
                let (close, item) = &mut parents[depth];
                self.skip_comments();
                let kind = self.tokens.get(self.cursor)?.kind;
                if kind == *close {
                    self.cursor += 1;
                    parents.pop();
                    first = false;
                    continue;
                }
                if !first {
                    if kind != Comma {
                        return None;
                    }
                    self.cursor += 1;
                }
                first = false;
                if *close == CloseObject {
                    let (key, range) = self.member_name()?;
                    if self.target.segment_at(depth) == Some(&*key) {
                        key_range = Some(range);
                        break;
                    }
                } else {
                    let index = *item;
                    *item += 1;
                    if self.target.index_at(depth, index) {
                        key_range = None;
                        break;
                    }
                }
                self.skip_value(&mut open)?;
            }
        }
    }

    /// Read the name of a member and its colon.
    fn member_name(&mut self) -> Option<(Cow<'a, str>, Range<usize>)> {
        self.skip_comments();
        let token = self.tokens.get(self.cursor)?;
        if token.kind != JsonSourceTokenKind::String {
            return None;
        }
        let range = token.range.clone();
        let name = decode_key(self.source.get(range.clone())?)?;
        self.cursor += 1;
        self.skip_comments();
        if self.tokens.get(self.cursor)?.kind != JsonSourceTokenKind::Colon {
            return None;
        }
        self.cursor += 1;
        Some((name, range))
    }

    /// Skip a value without indexing when a targeted lookup missed this
    /// branch. It may be nested deeper than the stack has room.
    fn skip_value(&mut self, open: &mut Vec<JsonSourceTokenKind>) -> Option<()> {
        debug_assert!(open.is_empty());
        loop {
            self.skip_comments();
            let close = match self.tokens.get(self.cursor)?.kind {
                JsonSourceTokenKind::OpenObject => Some(JsonSourceTokenKind::CloseObject),
                JsonSourceTokenKind::OpenArray => Some(JsonSourceTokenKind::CloseArray),
                _ => None,
            };
            self.cursor += 1;
            if let Some(close) = close {
                self.skip_comments();
                if self.tokens.get(self.cursor)?.kind == close {
                    self.cursor += 1;
                } else {
                    open.push(close);
                    if close == JsonSourceTokenKind::CloseObject {
                        self.member_name()?;
                    }
                    continue;
                }
            }
            // Behind a value: close what ends here, or go to the next one.
            loop {
                let Some(&close) = open.last() else {
                    return Some(());
                };
                self.skip_comments();
                let kind = self.tokens.get(self.cursor)?.kind;
                self.cursor += 1;
                if kind == close {
                    open.pop();
                } else if kind == JsonSourceTokenKind::Comma {
                    if close == JsonSourceTokenKind::CloseObject {
                        self.member_name()?;
                    }
                    break;
                } else {
                    return None;
                }
            }
        }
    }
}

/// Escape an object key or array index as an RFC 6901 pointer segment.
pub fn escape_pointer_segment(segment: &str) -> String {
    escape_pointer_segment_cow(segment).into_owned()
}

/// Borrow the segment when it needs no RFC 6901 escaping.
pub fn escape_pointer_segment_cow(segment: &str) -> std::borrow::Cow<'_, str> {
    if !segment.bytes().any(|byte| byte == b'~' || byte == b'/') {
        return std::borrow::Cow::Borrowed(segment);
    }
    let mut escaped = String::with_capacity(segment.len() + 1);
    push_pointer_segment(&mut escaped, segment);
    std::borrow::Cow::Owned(escaped)
}

/// Append `segment`, escaped as [`escape_pointer_segment`] does.
pub(crate) fn push_pointer_segment(pointer: &mut String, segment: &str) {
    let mut start = 0;
    for (at, byte) in segment.bytes().enumerate() {
        let escape = match byte {
            b'~' => "~0",
            b'/' => "~1",
            _ => continue,
        };
        pointer.push_str(&segment[start..at]);
        pointer.push_str(escape);
        start = at + 1;
    }
    pointer.push_str(&segment[start..]);
}

/// Decode an RFC 6901 segment. Decode slashes first to preserve literal `~1` keys.
pub fn decode_pointer_segment(segment: &str) -> String {
    decode_pointer_segment_cow(segment).into_owned()
}

/// Borrow the segment when it contains no RFC 6901 escape.
pub fn decode_pointer_segment_cow(segment: &str) -> std::borrow::Cow<'_, str> {
    decode_segment(segment, false).expect("permissive decoding accepts any segment")
}

fn decode_segment(mut raw: &str, strict: bool) -> Option<Cow<'_, str>> {
    let Some(mut at) = raw.find('~') else {
        return Some(Cow::Borrowed(raw));
    };
    let mut decoded = String::with_capacity(raw.len());
    loop {
        decoded.push_str(&raw[..at]);
        raw = &raw[at + 1..];
        match raw.as_bytes().first() {
            Some(b'0') => {
                decoded.push('~');
                raw = &raw[1..];
            }
            Some(b'1') => {
                decoded.push('/');
                raw = &raw[1..];
            }
            _ if strict => return None,
            _ => decoded.push('~'),
        }
        let Some(next) = raw.find('~') else { break };
        at = next;
    }
    decoded.push_str(raw);
    Some(Cow::Owned(decoded))
}

/// Decode a JSON string token, borrowing it when it has no escapes.
fn decode_key(raw: &str) -> Option<Cow<'_, str>> {
    crate::decode_string_literal(raw)
}

/// Decode a pointer segment, rejecting non-canonical escapes (`~2`, a bare
/// `~`) that no indexed key could have produced.
fn canonical_segment(raw: &str) -> Option<Cow<'_, str>> {
    decode_segment(raw, true)
}

/// The array index a segment names when it is spelled as `usize::to_string`
/// would spell it.
fn canonical_index(segment: &str) -> Option<usize> {
    let bytes = segment.as_bytes();
    if bytes.is_empty()
        || !bytes.iter().all(u8::is_ascii_digit)
        || (bytes.len() > 1 && bytes[0] == b'0')
    {
        return None;
    }
    segment.parse().ok()
}

/// The first token of `node`: a container's opening bracket, a scalar's
/// whole literal.
fn first_token(node: crate::JsonNode<'_>) -> Range<usize> {
    let span = node.span();
    let start = span.start as usize;
    if node.is_object() || node.is_array() {
        start..start + 1
    } else {
        start..span.end as usize
    }
}

impl crate::JsonDocument {
    /// The path to the innermost object enclosing `offset`, as
    /// [`JsonSourceIndex::path_at_offset`](crate::JsonSourceIndex::path_at_offset)
    /// reads it from tokens: a container encloses the offsets after its
    /// opening delimiter up to its closing one, and an unterminated one
    /// everything after its opening. Recovering parses answer from the same
    /// structure their values have, so a path always walks their instance.
    pub fn object_path_at(&self, offset: usize) -> Vec<crate::JsonPathSegment> {
        self.enclosing_object_path(offset).unwrap_or_default()
    }

    /// [`Self::object_path_at`], `None` when no object encloses `offset`.
    fn enclosing_object_path(&self, offset: usize) -> Option<Vec<crate::JsonPathSegment>> {
        let encloses = |node: crate::JsonNode<'_>| {
            let span = node.span();
            let (start, end) = (span.start as usize, span.end as usize);
            (node.is_object() || node.is_array())
                && start < offset
                && (offset < end || (node.is_incomplete() && offset <= end))
        };
        let mut path = Vec::new();
        let mut object_depth = None;
        let mut node = self.root().filter(|root| encloses(*root))?;
        loop {
            if node.is_object() {
                object_depth = Some(path.len());
            }
            let child = if let Some(object) = node.as_object() {
                object
                    .written_members()
                    .find(|member| encloses(member.value))
                    .map(|member| {
                        (
                            crate::JsonPathSegment::Property(member.key.as_str().to_owned()),
                            member.value,
                        )
                    })
            } else {
                node.as_array().and_then(|array| {
                    array
                        .iter()
                        .enumerate()
                        .find(|(_, item)| encloses(*item))
                        .map(|(index, item)| (crate::JsonPathSegment::ArrayIndex(index), item))
                })
            };
            let Some((segment, child)) = child else {
                break;
            };
            path.push(segment);
            node = child;
        }
        // A path ending inside arrays names the object around them.
        path.truncate(object_depth?);
        Some(path)
    }

    /// The member names written before `offset` in every object at the path
    /// of the object enclosing it, so repeated properties merge, as
    /// [`JsonSourceIndex::object_keys_at_offset`](crate::JsonSourceIndex::object_keys_at_offset)
    /// reads them from tokens; outside every object, the root's.
    pub fn object_keys_at(&self, offset: usize) -> Vec<&str> {
        let path = self.object_path_at(offset);
        let mut keys: Vec<_> = self.written_keys_before(&path, offset).collect();
        keys.sort_unstable();
        keys.dedup();
        keys
    }

    /// Iterate names in source order, including duplicates. Completion already
    /// knows the enclosing path and only needs membership, not a sorted list.
    pub fn written_keys_before<'a>(
        &'a self,
        path: &[crate::JsonPathSegment],
        offset: usize,
    ) -> impl Iterator<Item = &'a str> + 'a {
        self.objects_at_path(path)
            .into_iter()
            .flat_map(|object| object.written_members())
            .filter(move |member| (member.key.span().start as usize) < offset)
            .map(|member| member.key.as_str())
    }

    /// Iterate the sibling keys of the object at `path` for completion in one
    /// pass: every name written before `offset` across duplicate objects at
    /// `path`, plus every visible member (including those after `offset`) of
    /// the winning object at `path`. When `partial` is true, visible members
    /// after `offset` whose value is an unterminated string are skipped,
    /// matching `JsonInstance::Partial::keys`.
    pub fn completion_object_keys<'a>(
        &'a self,
        path: &[crate::JsonPathSegment],
        offset: usize,
        partial: bool,
    ) -> impl Iterator<Item = &'a str> + 'a {
        let winning = self.winning_object_at_path(path).map(|node| node.id());
        self.objects_at_path(path)
            .into_iter()
            .flat_map(move |object| {
                let is_winning = winning == Some(object.node().id());
                object
                    .written_members()
                    .filter(move |member| {
                        (member.key.span().start as usize) < offset
                            || (is_winning
                                && member.is_visible()
                                && !(partial
                                    && member.value.is_string()
                                    && member.value.is_incomplete()))
                    })
                    .map(|member| member.key.as_str())
            })
    }

    fn winning_object_at_path(
        &self,
        path: &[crate::JsonPathSegment],
    ) -> Option<crate::JsonNode<'_>> {
        let mut node = self.root()?;
        for segment in path {
            node = match segment {
                crate::JsonPathSegment::Property(key) => node.get(key.as_str())?,
                crate::JsonPathSegment::ArrayIndex(index) => node.at(*index)?,
            };
        }
        node.is_object().then_some(node)
    }

    fn objects_at_path(&self, path: &[crate::JsonPathSegment]) -> Vec<crate::JsonObject<'_>> {
        let mut level: Vec<crate::JsonNode<'_>> = self.root().into_iter().collect();
        for segment in path {
            let mut next = Vec::with_capacity(level.len());
            for node in level {
                match segment {
                    // Every member of that name, also ones a later
                    // duplicate shadows.
                    crate::JsonPathSegment::Property(key) => {
                        if let Some(object) = node.as_object() {
                            for member in object.written_members() {
                                if member.key.as_str() == key {
                                    next.push(member.value);
                                }
                            }
                        }
                    }
                    crate::JsonPathSegment::ArrayIndex(index) => {
                        if let Some(child) = node.at(*index) {
                            next.push(child);
                        }
                    }
                }
            }
            level = next;
        }
        level
            .into_iter()
            .filter_map(crate::JsonNode::as_object)
            .collect()
    }

    /// The path of the value at `offset`, as
    /// [`JsonSourceIndex::value_path_at_offset`](crate::JsonSourceIndex::value_path_at_offset)
    /// reads it from tokens: the scalar the offset touches (`None` for an
    /// object member's name), or, between an array's items, that array and
    /// the index the next item takes. `None` elsewhere in an object.
    pub fn value_path_at(&self, offset: usize) -> Option<Vec<crate::JsonPathSegment>> {
        self.value_at(offset).map(|(path, _)| path)
    }

    /// [`Self::value_path_at`] with the scalar found there, if any.
    fn value_at(
        &self,
        offset: usize,
    ) -> Option<(Vec<crate::JsonPathSegment>, Option<crate::JsonNode<'_>>)> {
        use crate::JsonPathSegment::{ArrayIndex, Property};
        let touches = |node: crate::JsonNode<'_>| {
            let span = node.span();
            span.start as usize <= offset && offset <= span.end as usize
        };
        let encloses = |node: crate::JsonNode<'_>| {
            let span = node.span();
            let (start, end) = (span.start as usize, span.end as usize);
            start < offset && (offset < end || (node.is_incomplete() && offset <= end))
        };
        let container = |node: crate::JsonNode<'_>| node.is_object() || node.is_array();
        let mut node = self.root()?;
        if !container(node) {
            return touches(node).then(|| (Vec::new(), Some(node)));
        }
        if !encloses(node) {
            return None;
        }
        let mut path = Vec::new();
        'descend: loop {
            if let Some(object) = node.as_object() {
                for member in object.written_members() {
                    if touches(member.key.node()) {
                        return None;
                    }
                    let value = member.value;
                    if container(value) && encloses(value) || !container(value) && touches(value) {
                        path.push(Property(member.key.as_str().to_owned()));
                        if !container(value) {
                            return Some((path, Some(value)));
                        }
                        node = value;
                        continue 'descend;
                    }
                }
                return None;
            }
            let array = node.as_array()?;
            let mut next = 0;
            for (index, item) in array.iter().enumerate() {
                if container(item) && encloses(item) || !container(item) && touches(item) {
                    path.push(ArrayIndex(index));
                    if !container(item) {
                        return Some((path, Some(item)));
                    }
                    node = item;
                    continue 'descend;
                }
                if (item.span().start as usize) < offset {
                    next = index + 1;
                }
            }
            path.push(ArrayIndex(next));
            return Some((path, None));
        }
    }

    /// The JSON Pointer of the string value containing `offset`, as
    /// [`json_pointer_at`](crate::json_pointer_at) reads it from tokens;
    /// `None` for member names and other values.
    pub fn string_value_pointer_at(&self, offset: usize) -> Option<String> {
        let (path, value) = self.value_at(offset)?;
        let value = value?;
        let span = value.span();
        (value.is_string() && span.start as usize <= offset && offset < span.end as usize)
            .then_some(())?;
        let mut pointer = String::new();
        for segment in path {
            pointer.push('/');
            match segment {
                crate::JsonPathSegment::Property(key) => push_pointer_segment(&mut pointer, &key),
                crate::JsonPathSegment::ArrayIndex(index) => {
                    use std::fmt::Write;
                    write!(pointer, "{index}").unwrap();
                }
            }
        }
        Some(pointer)
    }

    /// The range [`json_pointer_range`] reports for `pointer`, read from the
    /// parsed nodes instead of rescanning tokens: an object member's quoted
    /// name, an array item's first token, the root's first token. A
    /// repeated name resolves to the member whose value the document keeps
    /// (the last), where the scan stops at the first.
    pub fn pointer_range(&self, pointer: &str) -> Option<Range<usize>> {
        let mut node = self.root()?;
        let mut range = first_token(node);
        if pointer.is_empty() {
            return Some(range);
        }
        for raw in pointer.strip_prefix('/')?.split('/') {
            let segment = canonical_segment(raw)?;
            if let Some(object) = node.as_object() {
                node = object.get(&segment)?;
                // Object pairs are adjacent in preorder, including after
                // duplicate resolution. Use the same search as JsonNode::get.
                let span = self.node(crate::NodeId(node.id().0 - 1)).span();
                range = span.start as usize..span.end as usize;
            } else {
                node = node.as_array()?.get(canonical_index(&segment)?)?;
                range = first_token(node);
            }
        }
        Some(range)
    }

    /// Every string value (not object keys) in source order, with its decoded
    /// text borrowed from the document and its quoted source range.
    pub fn string_values(&self) -> impl Iterator<Item = (&str, Range<usize>)> + '_ {
        self.nodes().filter_map(|node| {
            let text = node.as_str()?;
            let span = node.span();
            Some((text, span.start as usize..span.end as usize))
        })
    }
}

#[cfg(test)]
mod document_tests {
    use crate::{json_pointer_range, JsonDocument, JsonSourceIndex};

    const SOURCE: &str = r#"{
        "a": {"b~c": [1, {"d/e": "x"}, [true]], "a": "inner"},
        "s": "esc\"aped", "n": null, "arr": ["one", "two"]
    }"#;

    #[test]
    fn pointer_ranges_match_the_token_scan() {
        let document = JsonDocument::parse(SOURCE);
        for pointer in [
            "",
            "/a",
            "/a/b~0c",
            "/a/b~0c/0",
            "/a/b~0c/1",
            "/a/b~0c/1/d~1e",
            "/a/b~0c/2",
            "/a/b~0c/2/0",
            "/a/a",
            "/s",
            "/n",
            "/arr/1",
            "/missing",
            "/a/b~0c/01",
            "/a/b~0c/9",
            "/s/0",
            "no-slash",
        ] {
            assert_eq!(
                document.pointer_range(pointer),
                json_pointer_range(SOURCE, pointer),
                "{pointer}"
            );
        }
    }

    #[test]
    fn repeated_names_resolve_to_the_kept_member() {
        let source = r#"{"a": 1, "a": 2}"#;
        let document = JsonDocument::parse(source);
        assert_eq!(document.pointer_range("/a"), Some(9..12));
    }

    #[test]
    fn string_values_match_the_token_index() {
        let document = JsonDocument::parse(SOURCE);
        let index = JsonSourceIndex::scan(SOURCE);
        let scanned: Vec<_> = index
            .string_value_tokens()
            .iter()
            .map(|&token| {
                let range = index.tokens().at(token).range.clone();
                let text = crate::decode_string_literal(&SOURCE[range.clone()]).unwrap();
                (text.into_owned(), range)
            })
            .collect();
        let values: Vec<_> = document
            .string_values()
            .map(|(text, range)| (text.to_owned(), range))
            .collect();
        assert_eq!(values, scanned);
    }
}

#[cfg(test)]
mod escape_tests {
    use super::escape_pointer_segment_cow;
    use std::borrow::Cow;

    #[test]
    fn plain_segments_borrow_without_allocation() {
        assert!(matches!(
            escape_pointer_segment_cow("minecraft:entity"),
            Cow::Borrowed("minecraft:entity")
        ));
        assert_eq!(escape_pointer_segment_cow("a~/b"), "a~0~1b");
    }
}

#[cfg(test)]
mod tests {
    use super::{json_pointer_range, json_pointer_range_with_tokens};
    use crate::source::scan_tokens;

    #[test]
    fn locates_nested_properties_in_jsonc() {
        let source = "{\n // info\n \"header\": { \"name\": \"Pack\" }\n}";
        let range = json_pointer_range(source, "/header/name").unwrap();
        assert_eq!(&source[range], "\"name\"");
        let parent = json_pointer_range(source, "/header").unwrap();
        assert_eq!(&source[parent], "\"header\"");
    }

    #[test]
    fn locates_array_items_and_escaped_pointer_segments() {
        let source = r#"{"a/b": [true], "a~1/雪": [false]}"#;
        for (pointer, expected) in [("/a~1b/0", "true"), ("/a~01~1雪/0", "false")] {
            let range = json_pointer_range(source, pointer).unwrap();
            assert_eq!(&source[range], expected);
        }
    }

    #[test]
    fn locates_ranges_with_precomputed_tokens() {
        let source = "{\n \"items\": [{\"name\": 1}]\n}";
        let tokens = scan_tokens(source);
        let range = json_pointer_range_with_tokens(source, &tokens, "/items/0/name").unwrap();
        assert_eq!(&source[range], "\"name\"");
    }

    #[test]
    fn empty_document_has_no_root_range() {
        assert!(json_pointer_range("", "").is_none());
        assert!(crate::JsonDocument::parse("").pointer_range("").is_none());
    }

    #[test]
    fn deep_matching_paths_do_not_recurse() {
        let depth = 200_000;
        for (open, close, segment, expected) in
            [("[", "]", "/0", "1"), (r#"{"a":"#, "}", "/a", r#""a""#)]
        {
            let source = format!("{}1{}", open.repeat(depth), close.repeat(depth));
            let range = json_pointer_range(&source, &segment.repeat(depth)).unwrap();
            assert_eq!(&source[range], expected);
        }
    }

    #[test]
    fn lookup_resumes_after_a_matching_branch_misses() {
        let source = r#"{"a":[{}],"a":[{"b":1}]}"#;
        let range = json_pointer_range(source, "/a/0/b").unwrap();
        assert_eq!(&source[range], r#""b""#);
    }

    #[test]
    fn deep_nesting_is_skipped_without_recursion() {
        let depth = 200_000;
        for (open, close) in [("[", "]"), ("{\"a\":", "}")] {
            let source = format!(
                "{{\"deep\": {}1{}, \"b\": 2}}",
                open.repeat(depth),
                close.repeat(depth)
            );
            let range = json_pointer_range(&source, "/b").unwrap();
            assert_eq!(&source[range], "\"b\"");
        }
    }

    #[test]
    fn skipped_values_have_to_be_whole() {
        for skipped in ["[1 2]", "[1", "{\"x\" 1}", "{x: 1}", "{\"x\": 1,}", "[}"] {
            let source = format!("{{\"a\": {skipped}, \"b\": 2}}");
            assert_eq!(json_pointer_range(&source, "/b"), None, "{skipped}");
        }
        for skipped in [
            "[]",
            "{}",
            "[[], {}, 1]",
            "{\"x\": [1], \"y\": {}}",
            "/* c */ [1]",
        ] {
            let source = format!("{{\"a\": {skipped}, \"b\": 2}}");
            assert!(json_pointer_range(&source, "/b").is_some(), "{skipped}");
        }
    }
}
