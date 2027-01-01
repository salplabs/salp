//! Splicing a text change into a parsed document instead of parsing again.
//!
//! Most edits are typing inside one string or name. Its plain characters
//! affect no parser state, so the new document shares the whole syntax arena
//! and records one suffix shift; only the few comments and issues behind the
//! edit are rewritten. This also holds in malformed input: recovery decides
//! by token kinds, never by the text between quotes. The exception is a name,
//! which may repeat a sibling's.
//!
//! Other edits use that JSON is context-free past a closed container: once
//! the parser has read a container from its opener to its closer, what
//! follows parses the same no matter what the container held. Only the
//! scalar or innermost container around the change is parsed, and the result
//! spliced: the nodes before it are copied, the new ones take its place, and
//! those behind it are copied with their offsets, subtree ends and escape
//! slots moved, each in one pass that also resolves a pending shift.
//!
//! Every condition the argument needs is checked, and any failure returns
//! `None` so the caller parses in full: the new container text must parse to
//! one closed container of the same kind ending exactly where the old closer
//! moved, its nesting must stay within [`MAX_NESTING`] at its depth, and it
//! must hold no stray closer (whose recovery reads the parent frame and the
//! tokens after the container).

use std::sync::Arc;

use salp_syntax::{Comment, Span, SuffixShift, TextChange, TextChanges, Trivia};

use super::parse::Parser;
use super::{
    Arena, JsonDocument, JsonIssue, JsonIssueKind, JsonKind, JsonNode, Node, NodeId, Notes,
    DUPLICATES, ESCAPED, INCOMPLETE, MAX_NESTING,
};
use crate::source::{JsonSourceIndex, JsonSourceToken, JsonTokens};

/// How many places are spliced one by one. Each copies the nodes, so for more
/// of them parsing what is between them costs less.
const MOST_SPLICES: usize = 8;

fn shift(value: u32, delta: i64) -> u32 {
    (i64::from(value) + delta) as u32
}

fn is_escaped_text(node: Node) -> bool {
    matches!(node.kind(), JsonKind::String | JsonKind::Key) && node.has(ESCAPED)
}

/// Whether `text` can stand in a string without ending or escaping it.
fn is_plain(text: &str) -> bool {
    super::parse::skip_string_body(text.as_bytes(), 0) == text.len()
}

/// Move every endpoint from `pivot` on by `delta`.
fn shift_from(pivot: u32, delta: i64) -> Option<SuffixShift> {
    let new_end = u32::try_from(i64::from(pivot) + delta).ok()?;
    TextChange {
        start: 0,
        old_end: pivot,
        new_end,
    }
    .suffix_shift(pivot as usize, new_end as usize)
}

/// A scalar or container parsed again and put in its place.
struct Spliced {
    document: JsonDocument,
    /// Present when the previous tokens were given.
    tokens: Option<Vec<JsonSourceToken>>,
    parsed_bytes: usize,
}

impl JsonDocument {
    /// This document with its text changed to `source`, parsing only what the
    /// change can affect. The optional index belongs to this parse and is
    /// updated alongside, without scanning tokens nobody has read. Returns
    /// the new document, its index and the number of bytes parsed. `None`
    /// means the change must be parsed in full (it touches structure, the
    /// root, or a container that does not close where it did).
    pub fn reparse_revision(
        &self,
        source: salp_revision::Revision,
        index: Option<&JsonSourceIndex>,
    ) -> Option<(Self, Option<JsonSourceIndex>, usize)> {
        if self.projected {
            return None;
        }
        u32::try_from(source.len()).ok()?;
        let changes = self.source.changes_to(&source)?;
        if (2..=MOST_SPLICES).contains(&changes.len()) {
            if let Some(result) = self.reparse_each(&source, &changes, index) {
                return Some(result);
            }
        }
        self.reparse_change(source, changes.joined()?, index)
    }

    /// Splice changes at several places one after another, as each alone
    /// touches little and all of them together most of the text.
    fn reparse_each(
        &self,
        source: &salp_revision::Revision,
        changes: &TextChanges,
        index: Option<&JsonSourceIndex>,
    ) -> Option<(Self, Option<JsonSourceIndex>, usize)> {
        let mut parsed: Option<(Self, Option<JsonSourceIndex>, usize)> = None;
        for (at, &change) in changes.iter().enumerate() {
            let (document, index, bytes) = match &parsed {
                Some((document, index, bytes)) => (document, index.as_ref(), *bytes),
                None => (self, index, 0),
            };
            let text = if at + 1 == changes.len() {
                source.clone()
            } else {
                let typed = change.start as usize..change.new_end as usize;
                source.read(typed, |typed| {
                    let old = change.start as usize..change.old_end as usize;
                    document.source.replace(old, typed)
                })??
            };
            let (document, index, more) = document.reparse_change(text, change, index)?;
            parsed = Some((document, index, bytes + more));
        }
        parsed
    }

    fn reparse_change(
        &self,
        source: salp_revision::Revision,
        change: TextChange,
        index: Option<&JsonSourceIndex>,
    ) -> Option<(Self, Option<JsonSourceIndex>, usize)> {
        let ready = index.and_then(JsonSourceIndex::ready_tokens);
        // An edit inside one token keeps every other token and its ordinal.
        let resized = |leaf: u32, plain: bool| match (index, ready) {
            (Some(index), Some(tokens)) => {
                let at = tokens.index_start(self.raw(NodeId(leaf)).start as usize)?;
                let delta = (change.new_end as usize).wrapping_sub(change.old_end as usize);
                Some(Some(index.retext(at, delta, plain)))
            }
            (Some(_), None) => Some(Some(JsonSourceIndex::lazy(source.clone()))),
            _ => Some(None),
        };
        if let Some((leaf, document)) = self.edit_plain_text(&source, change) {
            let bytes = (change.new_end - change.start) as usize;
            return Some((document.noted(), resized(leaf, true)?, bytes));
        }
        let (scalar, container) = self.innermost(change);
        if let Some((leaf, depth)) = scalar {
            if let Some(result) = self.splice_node(None, &source, change, leaf, depth) {
                return Some((
                    result.document.noted(),
                    resized(leaf, false)?,
                    result.parsed_bytes,
                ));
            }
        }
        let (target, depth) = container?;
        let result = self.splice_node(ready, &source, change, target, depth)?;
        let updated = index.map(|_| match result.tokens {
            None => JsonSourceIndex::lazy(source.clone()),
            Some(tokens) => JsonSourceIndex::from_tokens(tokens),
        });
        Some((result.document.noted(), updated, result.parsed_bytes))
    }

    /// An edit of plain characters within one string or name, the leaf
    /// returned with the document. An unclosed string may also grow at its
    /// end, where it runs up to the line break or the end of the source.
    fn edit_plain_text(
        &self,
        source: &salp_revision::Revision,
        change: TextChange,
    ) -> Option<(u32, Self)> {
        let nodes = &self.arena.nodes;
        let id = nodes
            .partition_point(|node| self.shift.offset(node.start) < change.start)
            .checked_sub(1)?;
        let stored = nodes[id];
        let old = stored.shifted(self.shift);
        let open = old.has(INCOMPLETE);
        if !matches!(old.kind(), JsonKind::String | JsonKind::Key)
            || old.has(ESCAPED)
            || change.old_end > old.end - u32::from(!open)
            || !source.read(change.start as usize..change.new_end as usize, is_plain)?
        {
            return None;
        }
        // Removing a control character would also remove its issue.
        if !self.issues().is_empty()
            && !self
                .source
                .read(change.start as usize..change.old_end as usize, is_plain)?
        {
            return None;
        }
        let delta = i64::from(change.new_end) - i64::from(change.old_end);
        let end = shift(old.end, delta);
        // A name without a value yet neither shadows nor is shadowed.
        if old.kind() == JsonKind::Key && nodes.get(id + 1)?.kind() != JsonKind::Missing {
            let name = old.start as usize + 1..(end - u32::from(!open)) as usize;
            if source.read(name, |name| self.repeats_name(id as u32, name))? {
                return None;
            }
        }
        if delta == 0 {
            let document = Self {
                source: source.clone(),
                ..self.clone()
            };
            return Some((id as u32, document));
        }
        // One run of typing keeps its pivot, the leaf's stored end. Typing in
        // another leaf resolves the earlier shift in a single copy.
        let pivot = stored.end;
        let continues = self.shift.is_identity()
            || self.shift.offset(pivot) != pivot && self.shift.offset(pivot - 1) == pivot - 1;
        let (arena, shifts) = if continues {
            let total = i64::from(end) - i64::from(pivot);
            (Arc::clone(&self.arena), shift_from(pivot, total)?)
        } else {
            let arena = Arena {
                nodes: self.records().collect(),
                strings: self.arena.strings.clone(),
                escapes: self.arena.escapes.clone(),
            };
            (Arc::new(arena), shift_from(old.end, delta)?)
        };
        let document = Self {
            source: source.clone(),
            projected: false,
            arena,
            notes: self.moved_notes(shift_from(old.end, delta)?),
            shift: shifts,
        };
        Some((id as u32, document))
    }

    /// The comments and issues after an edit of plain text. No endpoint lies
    /// inside the edited string.
    fn moved_notes(&self, shift: SuffixShift) -> Option<Arc<Notes>> {
        let notes = self.notes.as_ref()?;
        let stays = |span: Span| shift.offset(span.end) == span.end;
        // Comments are in source order, issues not quite.
        if notes.trivia.comments().last().is_none_or(|c| stays(c.span))
            && notes.issues.iter().all(|issue| stays(issue.span))
        {
            return Some(Arc::clone(notes));
        }
        let moved = |span: Span| Span::new(shift.offset(span.start), shift.offset(span.end));
        let comments = notes.trivia.comments().iter().map(|comment| Comment {
            span: moved(comment.span),
            ..*comment
        });
        let issues = notes.issues.iter().map(|issue| JsonIssue {
            span: moved(issue.span),
            ..*issue
        });
        Notes::shared(Trivia::from_comments(comments.collect()), issues.collect())
    }

    /// Whether naming key `target` `name` can change which members of its
    /// object are visible.
    fn repeats_name(&self, target: u32, name: &str) -> bool {
        let Some(object) = self.ancestors(target).last() else {
            return true;
        };
        let object = JsonNode::new(self, NodeId(object));
        self.raw(object.id()).has(DUPLICATES)
            || object
                .as_object()
                .and_then(|object| object.get(name))
                .is_some_and(|value| value.id().0 != target + 1)
    }

    fn splice_node(
        &self,
        tokens: Option<&JsonTokens>,
        source: &salp_revision::Revision,
        change: TextChange,
        target: u32,
        depth: usize,
    ) -> Option<Spliced> {
        let delta = i64::from(change.new_end) - i64::from(change.old_end);
        let old = self.raw(NodeId(target));
        // Issues are kept in the order the parser reports them, which is
        // source order except for duplicate keys, reported when their object
        // closes: one before the node may belong to an enclosing object and
        // be reported after it, so such documents parse in full.
        if self
            .issues()
            .iter()
            .any(|issue| issue.kind == JsonIssueKind::DuplicateKey && issue.span.start < old.start)
        {
            return None;
        }
        let new_end = shift(old.end, delta) as usize;
        let range = old.start as usize..new_end;
        let text_len = range.len();
        if old.is_container() && text_len > self.source.len() / 2 {
            return None;
        }

        let mut sub_tokens = Vec::new();
        let record = tokens.is_some().then_some(&mut sub_tokens);
        let (sub, sub_notes) = source.read(range, |text| {
            if old.is_container() {
                // A stray closer can depend on recovery outside this subtree.
                let (sub, notes) = Parser::parse_arena(text, record);
                if depth - 1 + sub.max_depth() > MAX_NESTING
                    || notes.issues.iter().any(|issue| {
                        matches!(
                            text.as_bytes().get(issue.span.start as usize),
                            Some(b'}' | b']')
                        )
                    })
                {
                    return None;
                }
                Some((sub, notes))
            } else {
                if self
                    .issues()
                    .iter()
                    .any(|issue| issue.span.start >= old.start && issue.span.start <= old.end)
                {
                    return None;
                }
                let sub = Parser::parse_scalar(text, old.kind())?;
                if old.kind() == JsonKind::Key
                    && self.repeats_name(
                        target,
                        super::node_text(text, &sub.strings, &sub.escapes, sub.nodes[0]),
                    )
                {
                    return None;
                }
                Some((sub, Notes::default()))
            }
        })??;
        let sub_nodes = &sub.nodes;
        let root = *sub_nodes.first()?;
        if root.kind() != old.kind()
            || root.has(INCOMPLETE)
            || root.start != 0
            || root.end as usize != text_len
        {
            return None;
        }
        let offset = i64::from(old.start);
        let (first, last) = (target, self.subtree_end(target));
        let node_delta = sub_nodes.len() as i64 - i64::from(last - first);
        // Escape slots and decoded strings of the replaced subtree.
        let replaced_escapes = self.arena.nodes[first as usize..last as usize]
            .iter()
            .filter(|node| is_escaped_text(**node))
            .count();
        let escape_start = if self.arena.escapes.is_empty() {
            0
        } else {
            self.arena.nodes[first as usize..]
                .iter()
                .find(|node| is_escaped_text(**node))
                .map_or(self.arena.escapes.len(), |node| node.data as usize)
        };
        let string_start = self
            .arena
            .escapes
            .get(escape_start)
            .map_or(self.arena.strings.len() as u32, |span| span.start);
        let string_end = if replaced_escapes == 0 {
            string_start
        } else {
            self.arena.escapes[escape_start + replaced_escapes - 1].end
        };
        let escape_delta = sub.escapes.len() as i64 - replaced_escapes as i64;
        let string_delta = sub.strings.len() as i64 - i64::from(string_end - string_start);

        let mut nodes = Vec::with_capacity((self.arena.nodes.len() as i64 + node_delta) as usize);
        // The prefix is copied as is; only the ancestors grow or shrink.
        if self.shift.is_identity() {
            nodes.extend_from_slice(&self.arena.nodes[..first as usize]);
        } else {
            nodes.extend(self.records().take(first as usize));
        }
        for ancestor in self.ancestors(first) {
            let node = &mut nodes[ancestor as usize];
            node.end = shift(node.end, delta);
            node.data = shift(node.data, node_delta);
        }
        nodes.extend(sub_nodes.iter().map(|node| {
            let mut node = *node;
            node.start = shift(node.start, offset);
            node.end = shift(node.end, offset);
            if node.is_container() {
                node.data += first;
            } else if is_escaped_text(node) {
                node.data += escape_start as u32;
            }
            node
        }));
        if self.shift.is_identity() && delta == 0 && node_delta == 0 && escape_delta == 0 {
            nodes.extend_from_slice(&self.arena.nodes[last as usize..]);
        } else {
            nodes.extend(self.arena.nodes[last as usize..].iter().map(|node| {
                let mut node = node.shifted(self.shift);
                node.start = shift(node.start, delta);
                node.end = shift(node.end, delta);
                if node.is_container() {
                    node.data = shift(node.data, node_delta);
                } else if is_escaped_text(node) {
                    node.data = shift(node.data, escape_delta);
                }
                node
            }));
        }

        let mut strings =
            String::with_capacity((self.arena.strings.len() as i64 + string_delta).max(0) as usize);
        strings.push_str(&self.arena.strings[..string_start as usize]);
        strings.push_str(&sub.strings);
        strings.push_str(&self.arena.strings[string_end as usize..]);
        let mut escapes =
            Vec::with_capacity((self.arena.escapes.len() as i64 + escape_delta) as usize);
        escapes.extend_from_slice(&self.arena.escapes[..escape_start]);
        escapes.extend(
            sub.escapes
                .iter()
                .map(|span| Span::new(span.start + string_start, span.end + string_start)),
        );
        escapes.extend(
            self.arena.escapes[escape_start + replaced_escapes..]
                .iter()
                .map(|span| {
                    Span::new(
                        shift(span.start, string_delta),
                        shift(span.end, string_delta),
                    )
                }),
        );

        // Comments and issues split at the old container's span.
        let (start, end) = (old.start, old.end);
        // Issues at the opener are the parent's (a missing `:` before the
        // container); a closed container's own parse reports none there.
        let place = |span: Span, parent_at_start: bool| -> Option<Span> {
            if span.start < start || (parent_at_start && span.start == start) {
                Some(span)
            } else if span.start >= end {
                Some(Span::new(shift(span.start, delta), shift(span.end, delta)))
            } else {
                None
            }
        };
        let inside = |span: Span| Span::new(shift(span.start, offset), shift(span.end, offset));
        let comments = splice(
            self.trivia().comments(),
            sub_notes.trivia.comments(),
            |comment| comment.span.start < start,
            |comment| place(comment.span, false).map(|span| Comment { span, ..*comment }),
            |comment| Comment {
                span: inside(comment.span),
                ..*comment
            },
        );
        let issues = splice(
            self.issues(),
            &sub_notes.issues,
            |issue| issue.span.start <= start,
            |issue| place(issue.span, true).map(|span| JsonIssue { span, ..*issue }),
            |issue| JsonIssue {
                span: inside(issue.span),
                ..*issue
            },
        );
        let tokens =
            tokens.map(|tokens| tokens.spliced(old.span().range(), &sub_tokens, delta as isize));

        Some(Spliced {
            document: JsonDocument {
                projected: false,
                shift: Default::default(),
                source: source.clone(),
                arena: Arc::new(Arena {
                    nodes,
                    strings,
                    escapes,
                }),
                notes: Notes::shared(Trivia::from_comments(comments), issues),
            },
            tokens,
            parsed_bytes: text_len,
        })
    }

    /// The nodes to parse again: a string, number or name holding the whole
    /// change strictly inside its token, and the innermost closed container,
    /// other than the root, whose interior holds it, each with its nesting
    /// depth (the root is 1). A number may also change at its end.
    #[allow(clippy::type_complexity)]
    fn innermost(&self, change: TextChange) -> (Option<(u32, usize)>, Option<(u32, usize)>) {
        let holds = |node: Node| {
            node.start < change.start && change.old_end < node.end && !node.has(INCOMPLETE)
        };
        // Only the last node that starts before the change, and what encloses
        // that node, can hold the change.
        let Some(last) = self
            .arena
            .nodes
            .partition_point(|node| self.shift.offset(node.start) < change.start)
            .checked_sub(1)
        else {
            return (None, None);
        };
        let last = last as u32;
        let node = self.raw(NodeId(last));
        let (mut current, mut depth) = (0, 0);
        let mut whole = true;
        for id in self
            .ancestors(last)
            .chain(node.is_container().then_some(last))
        {
            if !holds(self.raw(NodeId(id))) {
                whole = false;
                break;
            }
            current = id;
            depth += 1;
        }
        let scalar = depth != 0
            && whole
            && (holds(node) || self.ends_number(node, change))
            && match node.kind() {
                JsonKind::String | JsonKind::Number => true,
                // A key splices like a string while its object has no
                // duplicate keys; the splice checks the new name duplicates
                // none either, so shadowing is unchanged.
                JsonKind::Key => !self.arena.nodes[current as usize].has(DUPLICATES),
                _ => false,
            };
        (
            scalar.then_some((last, depth)),
            (current != 0).then_some((current, depth)),
        )
    }

    /// Whether the change reaches the end of number `node` and the character
    /// after it ends any number, so the new text cannot run on into it.
    fn ends_number(&self, node: Node, change: TextChange) -> bool {
        let end = node.end as usize;
        node.kind() == JsonKind::Number
            && node.start < change.start
            && change.old_end == node.end
            && self
                .source
                .read(end..end + 1, |next| {
                    matches!(next, "," | "}" | "]" | " " | "\t" | "\n" | "\r")
                })
                .unwrap_or(false)
    }

    /// Containers enclosing node `target`, outermost first.
    fn ancestors(&self, target: u32) -> impl Iterator<Item = u32> + '_ {
        let mut current = 0;
        std::iter::from_fn(move || {
            if current >= target {
                return None;
            }
            let parent = current;
            if self.is_flat(parent) {
                // No child holds another node, so none needs a visit.
                current = target;
                return Some(parent);
            }
            current += 1;
            while current < target {
                let end = self.subtree_end(current);
                if target < end {
                    break;
                }
                current = end;
            }
            Some(parent)
        })
    }
}

impl Arena {
    /// Deepest container nesting (a lone root container is 1).
    fn max_depth(&self) -> usize {
        let mut open: Vec<u32> = Vec::new();
        let mut deepest = 0;
        for (index, node) in self.nodes.iter().enumerate() {
            while open.last().is_some_and(|end| *end <= index as u32) {
                open.pop();
            }
            if node.is_container() {
                open.push(node.data);
                deepest = deepest.max(open.len());
            }
        }
        deepest
    }
}

/// Old items before the replaced node, then its `new` items, then old items
/// after it (shifted by `place`, which drops the replaced ones), each group
/// in its original order.
fn splice<T, U>(
    old: &[T],
    new: &[T],
    before: impl Fn(&T) -> bool,
    place: impl Fn(&T) -> Option<U>,
    inside: impl Fn(&T) -> U,
) -> Vec<U> {
    let mut out = Vec::with_capacity(old.len() + new.len());
    out.extend(old.iter().filter(|item| before(item)).filter_map(&place));
    out.extend(new.iter().map(inside));
    out.extend(old.iter().filter(|item| !before(item)).filter_map(&place));
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn parsed(source: &str) -> (JsonDocument, JsonSourceIndex) {
        let (document, tokens) = JsonDocument::parse_with_tokens(source);
        (document, JsonSourceIndex::from_tokens(tokens))
    }

    fn reparse(
        document: &JsonDocument,
        index: &JsonSourceIndex,
        next: &str,
    ) -> Option<(JsonDocument, JsonSourceIndex, usize)> {
        let (document, index, bytes) = document.reparse_revision(next.into(), Some(index))?;
        Some((document, index.expect("an index was given"), bytes))
    }

    /// Field-by-field equality with a full parse of the same source.
    fn assert_same(document: &JsonDocument, index: &JsonSourceIndex, source: &str, context: &str) {
        let (full, tokens) = JsonDocument::parse_with_tokens(source);
        assert_eq!(
            document.records().collect::<Vec<_>>(),
            full.arena.nodes,
            "nodes: {context}"
        );
        assert_eq!(
            document.escaped_strings(),
            full.escaped_strings(),
            "escapes: {context}"
        );
        assert_eq!(document.trivia(), full.trivia(), "comments: {context}");
        assert_eq!(document.issues(), full.issues(), "issues: {context}");
        assert_eq!(index.tokens(), tokens, "tokens: {context}");
    }

    struct Random(u64);
    impl Random {
        fn next(&mut self) -> u64 {
            self.0 ^= self.0 << 13;
            self.0 ^= self.0 >> 7;
            self.0 ^= self.0 << 17;
            self.0
        }
        fn below(&mut self, bound: usize) -> usize {
            (self.next() % bound.max(1) as u64) as usize
        }
    }

    const SEEDS: &[&str] = &[
        r#"{"format_version": "1.21.0", "minecraft:entity": {"description": {"identifier": "demo:a", "is_spawnable": true}, "components": {"minecraft:health": {"value": 10, "max": 20}, "minecraft:type_family": {"family": ["mob", "demoA", "x\"y"]}}, "events": {"demo:grow": {"add": {"component_groups": ["adult"]}}}}}"#,
        "{\n  // comment\n  \"a\": [1, 2.5e3, {\"b\": \"\\n\\t\"}, /* block */ null],\n  \"dup\": 1,\n  \"dup\": {\"x\": [true, false]},\n  \"é🦀\": \"ü\"\n}",
        "[{\"a\": 1,}, [[], {}], \"s\", -0.5, {\"k\": {\"k\": {\"k\": []}}}]",
        "{\"incomplete\": [1, 2, {\"x\": \"open\n\"}], \"tail\": {\"y\": 1 }",
    ];
    const INSERTS: &[&str] = &[
        "1",
        "x",
        "\"",
        "{",
        "}",
        "[",
        "]",
        ",",
        ":",
        " ",
        "\n",
        "\\",
        "//",
        "/*",
        "*/",
        "\"k\": 2,",
        "{\"n\": [1]}",
        "é",
        "\\u00",
        "true",
        "-",
        ".",
    ];

    /// Random edit sequences (chained: each result is the next previous)
    /// agree with a full parse in every field whenever a splice is taken, and
    /// a splice is taken for most value-level edits.
    #[test]
    fn spliced_reparses_equal_full_parses() {
        let mut random = Random(0x9e37_79b9_7f4a_7c15);
        let (mut spliced, mut total) = (0usize, 0usize);
        for seed in SEEDS {
            for _ in 0..40 {
                let (mut document, mut index) = parsed(seed);
                for step in 0..25 {
                    let source = document.source().to_owned();
                    let mut at = random.below(source.len() + 1);
                    while !source.is_char_boundary(at) {
                        at -= 1;
                    }
                    let mut end = (at + random.below(4)).min(source.len());
                    while !source.is_char_boundary(end) {
                        end += 1;
                    }
                    let insert = if random.below(3) == 0 {
                        ""
                    } else {
                        INSERTS[random.below(INSERTS.len())]
                    };
                    let mut next = source.clone();
                    next.replace_range(at..end, insert);
                    if next == source {
                        continue;
                    }
                    total += 1;
                    let context = format!("{seed:?} step {step}: {source:?} -> {next:?}");
                    (document, index) = match reparse(&document, &index, &next) {
                        Some((document, index, _)) => {
                            spliced += 1;
                            assert_same(&document, &index, &next, &context);
                            (document, index)
                        }
                        None => parsed(&next),
                    };
                }
            }
        }
        // The edits are destructive (braces, quotes, comment markers), so
        // most documents soon break at the root and parse in full; this test
        // asserts correctness, `typing_splices` the rate.
        assert!(spliced > 0 && total > 3000, "{spliced} of {total}");
    }

    /// Typing inside values and keys, the common editor edit, splices.
    #[test]
    fn typing_splices() {
        let mut random = Random(0x2545_f491_4f6c_dd1d);
        let (mut spliced, mut total) = (0usize, 0usize);
        // The second seed holds duplicate keys, after which edits parse in full.
        for seed in [SEEDS[0], SEEDS[2]] {
            let (mut document, mut index) = parsed(seed);
            for _ in 0..300 {
                let source = document.source().to_owned();
                // A position inside a string or number token, keys included.
                let candidates = index
                    .tokens()
                    .iter()
                    .filter(|token| {
                        use crate::JsonSourceTokenKind as Kind;
                        matches!(token.kind, Kind::String | Kind::Number) && token.range.len() > 2
                    })
                    .collect::<Vec<_>>();
                let token = &candidates[random.below(candidates.len())];
                let at = token.range.start + 1 + random.below(token.range.len() - 2);
                // Typing letters and digits: no escapes are deleted or begun.
                if !source.is_char_boundary(at) || source.as_bytes()[at - 1] == b'\\' {
                    continue;
                }
                let mut next = source.clone();
                if random.below(2) == 0
                    && source.as_bytes()[at].is_ascii_alphanumeric()
                    && at + 1 < token.range.end - 1
                {
                    next.replace_range(at..at + 1, "");
                } else {
                    next.insert(
                        at,
                        if source.as_bytes()[token.range.start] == b'"' {
                            'q'
                        } else {
                            '7'
                        },
                    );
                }
                total += 1;
                (document, index) = match reparse(&document, &index, &next) {
                    Some((document, index, _)) => {
                        spliced += 1;
                        assert_same(&document, &index, &next, &next);
                        (document, index)
                    }
                    None => parsed(&next),
                };
            }
        }
        assert!(
            spliced * 10 >= total * 9,
            "{spliced} of {total} typing edits spliced"
        );
    }

    #[test]
    fn comparing_keys_allows_a_later_read_to_reuse_the_editor_buffer() {
        let source =
            salp_revision::Revision::editable(format!(r#"{{"key":"{}"}}"#, "x".repeat(90_000)));
        let end = source.as_bytes().as_ptr_range().end;
        let next = source.replace(30_000..30_000, "é").unwrap();
        let base = JsonDocument::parse(source);
        let (doc, _, _) = base.reparse_revision(next, None).unwrap();
        drop(base);
        let object = doc.root().unwrap().as_object().unwrap();
        assert!(object.contains_key("key"));
        assert!(!object.contains_key("bad"));
        assert!(doc.revision().contiguous().is_none());
        assert_eq!(doc.source().as_bytes().as_ptr_range().end, end);
    }

    #[test]
    fn split_key_search_crosses_chunks_and_respects_duplicate_names() {
        let text = format!(
            r#"{{"first":1,"abc":2,"another":{{"last":3,"last":4}},"pad":"{}"}}"#,
            "x".repeat(8192)
        );
        let base = JsonDocument::parse(text.as_str());
        let at = text.find("abc").unwrap() + 1;
        let next = base.revision().replace(at..at, "雪").unwrap();
        let (doc, _, _) = base.reparse_revision(next, None).unwrap();
        let object = doc.root().unwrap().as_object().unwrap();
        for (key, value) in [("first", "1"), ("a雪bc", "2")] {
            assert_eq!(object.get(key).unwrap().number_text(), Some(value));
        }
        let nested = object.get("another").unwrap().as_object().unwrap();
        assert_eq!(nested.get("last").unwrap().number_text(), Some("4"));
        assert!(!object.contains_key("abc"));
        assert!(!object.contains_key("a雨bc"));
        assert!(doc.revision().contiguous().is_none());
    }

    #[test]
    fn reading_an_edited_number_keeps_the_revision_split() {
        let text = format!(r#"{{"id":1234567890123,"pad":"{}"}}"#, "x".repeat(8192));
        let base = JsonDocument::parse(text.as_str());
        let at = text.find("890").unwrap();
        let next = base.revision().replace(at..at, "0").unwrap();
        let (doc, _, _) = base.reparse_revision(next, None).unwrap();
        let id = doc.root().unwrap().as_object().unwrap().get("id").unwrap();
        assert_eq!(id.as_u64(), Some(12_345_670_890_123));
        assert_eq!(id.as_i64(), Some(12_345_670_890_123));
        assert_eq!(id.as_f64(), Some(12_345_670_890_123.0));
        assert!(doc.revision().contiguous().is_none());
    }

    #[test]
    fn retained_key_and_value_edits_keep_the_new_revision_split() {
        let text = format!(r#"{{"alpha":"snow","other":"{}"}}"#, "x".repeat(8192));
        let base = JsonDocument::parse(text.as_str());
        for warm in [false, true] {
            let index = JsonSourceIndex::lazy(base.revision().clone());
            if warm {
                index.tokens();
            }
            for word in ["alpha", "snow"] {
                let at = text.find(word).unwrap() + 1;
                let next = base.revision().replace(at..at, "雪").unwrap();
                let (doc, updated, bytes) =
                    base.reparse_revision(next.clone(), Some(&index)).unwrap();
                assert!(bytes < 16);
                assert!(doc.revision().same(&next));
                assert!(next.contiguous().is_none());
                let mut expected = text.clone();
                expected.insert(at, '雪');
                let (fresh, tokens) = JsonDocument::parse_with_tokens(expected.as_str());
                assert_eq!(doc, fresh);
                assert_eq!(updated.unwrap().tokens(), tokens);
                assert_eq!(doc.source(), expected);
                assert_eq!(base.source(), text);
            }
        }
    }

    /// A key edit reparses only the key, even in the root object, unless the
    /// object has duplicate keys or the new name is a sibling's.
    #[test]
    fn a_key_edit_reparses_only_the_key_unless_names_collide() {
        let source = r#"{"alpha": 1, "beta": {"gamma": 2, "delta": 3}}"#;
        let (document, index) = parsed(source);
        let edit = |from: &str, to: &str| {
            let next = source.replacen(from, to, 1);
            (reparse(&document, &index, &next), next)
        };
        for (from, to) in [(r#""alpha""#, r#""alphax""#), (r#""gamma""#, r#""gam""#)] {
            let (result, next) = edit(from, to);
            let (updated, tokens, bytes) = result.unwrap_or_else(|| panic!("{to} splices"));
            assert!(bytes <= to.len(), "{to}");
            assert!(Arc::ptr_eq(&updated.arena, &document.arena), "{to}");
            assert_same(&updated, &tokens, &next, to);
        }
        // Renaming onto a sibling's name changes shadowing: parsed in full.
        assert!(edit(r#""gamma""#, r#""delta""#).0.is_none());
        assert!(edit(r#""alpha""#, r#""beta""#).0.is_none());
        // An object that already holds duplicates is parsed in full.
        let source = r#"{"a": 1, "a": 2, "long": 3}"#;
        let (document, index) = parsed(source);
        let next = source.replacen("long", "longer", 1);
        assert!(reparse(&document, &index, &next).is_none());
    }

    /// Typing in an open name or string costs the same in a large file, and
    /// parses nothing but the typed text.
    #[test]
    fn typing_in_malformed_input_shares_the_arena_at_any_size() {
        for siblings in [40, 4000] {
            let members = (0..siblings)
                .map(|i| format!("    \"demo:c{i}\": {{ \"value\": \"x\" }},\n"))
                .collect::<String>();
            for (before, after) in [
                ("    \"demo:", "\n    \"demo:last\": {}\n  }\n}\n"),
                ("    \"demo:", ""),
                ("    \"demo:", "\"\n  }\n}\n"),
                (
                    "    \"demo:new\": \"",
                    "\n    \"demo:last\": {} // end\n  }\n}\n",
                ),
                ("    \"demo:", "\": {} // end\n  }, \"open\": ["),
            ] {
                let head = format!("{{\n  \"components\": {{\n{members}{before}");
                let start = format!("{head}{after}");
                let (first, mut index) = parsed(&start);
                assert!(!first.issues().is_empty());
                let _ = index.object_keys_at_offset_str(&start, head.len());
                let mut document = first.clone();
                for typed in ["n", "ne", "ne雪", "ne", "", "c", "c9"] {
                    let next = format!("{head}{typed}{after}");
                    if typed == "c9" && after.starts_with("\": {}") {
                        // With a value, the name now shadows a sibling.
                        assert!(reparse(&document, &index, &next).is_none());
                        continue;
                    }
                    let bytes;
                    (document, index, bytes) = reparse(&document, &index, &next).expect("shares");
                    assert!(bytes <= 3, "{bytes} bytes for {typed}{after:?}");
                    assert!(Arc::ptr_eq(&document.arena, &first.arena));
                    assert_same(&document, &index, &next, typed);
                    let at = head.len() + typed.len();
                    assert_eq!(
                        index.object_keys_at_offset_str(&next, at),
                        JsonSourceIndex::scan(&next).object_keys_at_offset_str(&next, at)
                    );
                }
            }
        }
    }

    /// Every small edit of malformed text, alone and after an edit elsewhere
    /// left a shift behind, reads like a full parse or asks for one.
    #[test]
    fn small_edits_of_malformed_text_equal_full_parses() {
        let mut shared = 0;
        for source in [
            "{\"a\": \"open\n \"b\": [\"x\" \"y\"], /* c */ \"é\": }",
            "{\"a\":1,\"a\":2,\"b\":{\"c\":1,\"d\" 3},\"tab\":\"\t.\" // e",
            "[\"a\\n\", \"b\", {\"k\" \"v\": 1, }, \"end",
            "{\"p\":{\"x\":1},\"q\":{\"y\":2},\"r\":[}",
            "\"root\" 1",
        ] {
            let first = parsed(source);
            let (at, _) = source.match_indices('"').next().unwrap();
            let mut moved = source.to_owned();
            moved.insert(at + 1, '_');
            let second = reparse(&first.0, &first.1, &moved).map(|(doc, index, _)| (doc, index));
            for (document, index) in std::iter::once(first).chain(second) {
                let old = document.source().to_owned();
                let _ = index.object_keys_at_offset_str(&old, old.len());
                let boundaries = || (0..=old.len()).filter(|&at| old.is_char_boundary(at));
                for start in boundaries() {
                    for end in boundaries().filter(|end| (start..start + 3).contains(end)) {
                        for text in ["", "a", "b", "\"", "\\", "\n", "\t", ":", "雪"] {
                            let mut next = old.clone();
                            next.replace_range(start..end, text);
                            let Some((updated, tokens, _)) = reparse(&document, &index, &next)
                            else {
                                continue;
                            };
                            let context = format!("{old:?} -> {next:?}");
                            shared += usize::from(Arc::ptr_eq(&updated.arena, &document.arena));
                            assert_same(&updated, &tokens, &next, &context);
                            let scanned = JsonSourceIndex::scan(&next);
                            for at in (0..=next.len()).step_by(5) {
                                assert_eq!(
                                    tokens.object_keys_at_offset_str(&next, at),
                                    scanned.object_keys_at_offset_str(&next, at),
                                    "keys at {at}: {context}"
                                );
                            }
                        }
                    }
                }
            }
        }
        assert!(shared > 300, "only {shared} edits shared the arena");
    }

    #[test]
    fn a_value_edit_reparses_only_its_container() {
        let members = (0..2000)
            .map(|index| format!(r#""m{index}": {{"value": {index}, "list": [1, 2, 3]}}"#))
            .collect::<Vec<_>>()
            .join(",");
        let source = format!(r#"{{"components": {{{members}}}}}"#);
        let document = JsonDocument::parse(source.as_str());
        let at = source.find(r#""value": 1000"#).unwrap() + r#""value": "#.len();
        let mut next = source.clone();
        next.replace_range(at..at + 4, "1001");
        let (updated, _, bytes) = document
            .reparse_revision(next.as_str().into(), None)
            .unwrap();
        assert_eq!(bytes, 4);
        assert_eq!(
            updated
                .root()
                .unwrap()
                .get("components")
                .unwrap()
                .get("m1000")
                .unwrap()
                .get("value")
                .unwrap()
                .as_u64(),
            Some(1001)
        );
        assert_eq!(
            updated.arena.nodes,
            JsonDocument::parse(next.as_str()).arena.nodes
        );
    }

    #[test]
    fn typing_at_the_end_of_a_number_reparses_only_the_number() {
        // Members of the root itself: any wider reparse is a full one.
        let members = (0..500)
            .map(|index| format!("\"m{index}\": 1"))
            .collect::<Vec<_>>()
            .join(", ");
        for after in [",", " ,", "\n,", "\t,", "\r\n,", "}", "]"] {
            let (open, close) = match after {
                "}" => ("{\"in\": ", ","),
                "]" => ("[", ","),
                _ => ("", ""),
            };
            let source = format!("{{\"n\": {open}12{after}{close} {members}}} // end");
            let (mut document, mut index) = parsed(&source);
            let mut text = source.clone();
            let at = source.find("12").unwrap();
            let mut old = "12";
            for new in [
                "123", "123.5", "123.5e2", "123.5e21", "1", "-1", "-10", "10",
            ] {
                let mut next = text.clone();
                next.replace_range(at..at + old.len(), new);
                let context = format!("{old} -> {new} before {after:?}");
                (document, index) = if new.starts_with('-') == old.starts_with('-') {
                    let (document, index, bytes) =
                        reparse(&document, &index, &next).expect(&context);
                    assert_eq!(bytes, new.len(), "{context}");
                    (document, index)
                } else {
                    parsed(&next)
                };
                assert_same(&document, &index, &next, &context);
                (text, old) = (next, new);
            }
        }
        // Text the number would run on into, or that ends it early.
        for (source, new) in [
            ("{\"n\": 1, \"m\": [2.5]}", "1e"),
            ("{\"n\": 1, \"m\": [2.5]}", "1."),
            ("{\"n\": 1, \"m\": [2.5]}", "1f"),
            ("{\"n\": 1, \"m\": [2.5]}", "1, 2"),
            ("{\"n\": 1.5, \"m\": [2.5]}", "1e"),
            ("{\"n\": 1f, \"m\": [2.5]}", "12"),
            ("{\"n\": 1x, \"m\": [2.5]}", "1e"),
            ("{\"n\": 1/**/, \"m\": [2.5]}", "12"),
        ] {
            let (document, index) = parsed(source);
            let next = source.replacen('1', new, 1);
            if let Some((document, index, _)) = reparse(&document, &index, &next) {
                assert_same(&document, &index, &next, &next);
            }
        }
    }

    #[test]
    fn changes_between_texts_are_minimal_and_on_character_boundaries() {
        assert_eq!(TextChange::between("abc", "abc"), None);
        assert_eq!(
            TextChange::between("a1c", "a22c"),
            Some(TextChange {
                start: 1,
                old_end: 2,
                new_end: 3
            })
        );
        // `é` and `è` share their first byte; the change starts at the character.
        assert_eq!(
            TextChange::between("xé", "xè"),
            Some(TextChange {
                start: 1,
                old_end: 3,
                new_end: 3
            })
        );
        assert_eq!(
            TextChange::between("aa", "aaa"),
            Some(TextChange {
                start: 2,
                old_end: 2,
                new_end: 3
            })
        );
    }
}
