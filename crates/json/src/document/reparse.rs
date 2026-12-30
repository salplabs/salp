//! Splicing a text change into a parsed document instead of parsing again.
//!
//! JSON is context-free past a closed container: once the parser has read a
//! container from its opener to its closer, what follows parses the same no
//! matter what the container held. So a change strictly inside a closed
//! container is applied by parsing only that container's new text and
//! splicing the result: the prefix of the node vector is copied, the new
//! nodes take the container's place, and the suffix is copied with its
//! offsets, subtree ends and escape slots shifted. Decoded strings, comments,
//! issues and editor tokens are spliced the same way. Parse work is
//! proportional to the container; whole-document work is one linear copy.
//!
//! Plain string values take a shorter path. Only inserted bytes can
//! introduce a delimiter. One suffix shift lets repeated
//! edits inside that value share the entire syntax arena.
//!
//! Every condition the argument needs is checked, and any failure returns
//! `None` so the caller parses in full: the new container text must parse to
//! one closed container of the same kind ending exactly where the old closer
//! moved, its nesting must stay within [`MAX_NESTING`] at its depth, and it
//! must hold no stray closer (whose recovery reads the parent frame and the
//! tokens after the container).

use std::sync::Arc;

pub use salp_syntax::TextChange;
use salp_syntax::{Span, Trivia};

use super::parse::Parser;
use super::{JsonDocument, JsonKind, Node, DUPLICATES, ESCAPED, INCOMPLETE, MAX_NESTING};
use crate::source::{JsonSourceIndex, JsonSourceToken};

/// A spliced document and what it cost.
#[derive(Debug)]
pub struct Reparsed {
    pub document: JsonDocument,
    /// Present when the previous tokens were given.
    pub tokens: Option<Vec<JsonSourceToken>>,
    /// Bytes examined by the parser, excluding change detection.
    pub reparsed_bytes: usize,
    /// Nodes reparsed or directly edited.
    pub reparsed_nodes: usize,
}

fn shift(value: u32, delta: i64) -> u32 {
    (i64::from(value) + delta) as u32
}

fn is_escaped_text(node: Node) -> bool {
    matches!(node.kind(), JsonKind::String | JsonKind::Key) && node.has(ESCAPED)
}

impl JsonDocument {
    /// This document with `change` applied, producing `source`, by parsing
    /// only the innermost closed container around the change. `tokens` are
    /// this document's editor tokens, spliced alongside when given. `None`
    /// means the change must be parsed in full (it touches structure, the
    /// root, or a container that does not close where it did).
    pub fn reparse(
        &self,
        tokens: Option<&[JsonSourceToken]>,
        source: Arc<str>,
        change: TextChange,
    ) -> Option<Reparsed> {
        if self.projected {
            return None;
        }
        u32::try_from(source.len()).ok()?;
        // Copied nodes retain decoded values as well as source spans.
        let start = change.start as usize;
        if change.start > change.old_end
            || change.new_end < change.start
            || self.source.get(..start)? != source.get(..start)?
            || self.source.get(change.old_end as usize..)?
                != source.get(change.new_end as usize..)?
        {
            return None;
        }
        let source = crate::Revision::from(source);
        if let Some(result) = self.edit_plain_string(tokens, &source, change) {
            return Some(result);
        }
        self.splice_change(tokens, &source, change)
    }

    /// Derive the changed range once for a source revision, preserving the
    /// editor's lazy token stream. The optional index belongs to this parse.
    /// Returns the new document, its index and the number of bytes parsed.
    pub fn reparse_revision(
        &self,
        source: crate::Revision,
        index: Option<&JsonSourceIndex>,
    ) -> Option<(Self, Option<JsonSourceIndex>, usize)> {
        if self.projected {
            return None;
        }
        u32::try_from(source.len()).ok()?;
        let change = self.source.change_to(&source)?;
        let ready = index.and_then(JsonSourceIndex::ready_tokens);
        if let Some(result) = self.edit_plain_string(None, &source, change) {
            let updated = match (index, ready) {
                (Some(old), Some(tokens)) => {
                    let at = tokens
                        .partition_point(|t| t.range.start < change.start as usize)
                        .checked_sub(1)?;
                    let token = tokens.at(at);
                    if token.kind != crate::JsonSourceTokenKind::String
                        || token.range.end <= change.old_end as usize
                    {
                        return None;
                    }
                    Some(old.resized(
                        at,
                        (change.new_end as usize).wrapping_sub(change.old_end as usize),
                    ))
                }
                (Some(_), None) => Some(JsonSourceIndex::lazy(source)),
                _ => None,
            };
            return Some((result.document, updated, result.reparsed_bytes));
        }
        let absolute = ready.map(crate::JsonTokens::absolute);
        let result = self.splice_change(absolute.as_deref(), &source, change)?;
        let updated = index.map(|_| match result.tokens {
            None => JsonSourceIndex::lazy(source),
            Some(tokens) => JsonSourceIndex::from_tokens(tokens),
        });
        Some((result.document, updated, result.reparsed_bytes))
    }

    fn splice_change(
        &self,
        tokens: Option<&[JsonSourceToken]>,
        source: &crate::Revision,
        change: TextChange,
    ) -> Option<Reparsed> {
        // A structural edit, or typing in a different token, ends the
        // run. Resolve the one pending shift before the normal splice.
        if !self.shift.is_identity() {
            let mut absolute = self.clone();
            let arena = Arc::make_mut(&mut absolute.arena);
            for node in &mut arena.nodes {
                *node = node.shifted(self.shift);
            }
            absolute.shift = Default::default();
            return absolute.splice_change(tokens, source, change);
        }
        let (scalar, container) = self.innermost(change);
        if let Some(result) = scalar
            .and_then(|(target, depth)| self.splice_node(tokens, source, change, target, depth))
        {
            return Some(result);
        }
        let (target, depth) = container?;
        self.splice_node(tokens, source, change, target, depth)
    }

    /// On clean input a plain string's contents have no effect on any
    /// parser state. Only the inserted bytes can introduce an escape,
    /// control or quote. Keys are excluded because they can change shadowing.
    fn edit_plain_string(
        &self,
        tokens: Option<&[JsonSourceToken]>,
        source: &crate::Revision,
        change: TextChange,
    ) -> Option<Reparsed> {
        if !self.issues().is_empty() {
            return None;
        }
        let nodes = &self.arena.nodes;
        let id = nodes
            .partition_point(|node| self.shift.offset(node.start) < change.start)
            .checked_sub(1)?;
        let old = nodes[id].shifted(self.shift);
        if old.kind() != JsonKind::String
            || old.has(ESCAPED | INCOMPLETE)
            || change.old_end >= old.end
        {
            return None;
        }
        let inserted = change.start as usize..change.new_end as usize;
        if !source.read(inserted.clone(), |text| {
            super::parse::skip_string_body(text.as_bytes(), 0) == text.len()
        })? {
            return None;
        }

        let offsets = if change.old_end == change.new_end {
            self.shift
        } else {
            // Comments have their own public absolute ranges. If a later
            // comment moves, let the ordinary splice update those as well.
            if self
                .trivia()
                .comments()
                .last()
                .is_some_and(|c| c.span.start >= old.end)
            {
                return None;
            }
            self.shift
                .within(nodes[id].span(), change, self.source.len(), source.len())?
        };
        let mut tokens = tokens.map(<[_]>::to_vec);
        if let Some(tokens) = tokens.as_mut().filter(|_| change.old_end != change.new_end) {
            let at = tokens
                .binary_search_by_key(&(old.start as usize), |t| t.range.start)
                .ok()?;
            let shift = change.suffix_shift(self.source.len(), source.len())?;
            tokens[at].range.end = shift.offset(old.end) as usize;
            for token in &mut tokens[at + 1..] {
                token.range = shift
                    .suffix(Span::from_usize(token.range.start, token.range.end))
                    .range();
            }
        }
        Some(Reparsed {
            document: JsonDocument {
                source: source.clone(),
                projected: false,
                shift: offsets,
                arena: self.arena.clone(),
            },
            tokens,
            reparsed_bytes: inserted.len(),
            reparsed_nodes: 1,
        })
    }

    fn splice_node(
        &self,
        tokens: Option<&[JsonSourceToken]>,
        source: &crate::Revision,
        change: TextChange,
        target: u32,
        depth: usize,
    ) -> Option<Reparsed> {
        let delta = i64::from(change.new_end) - i64::from(change.old_end);
        let old = self.arena.nodes[target as usize];
        // Issues are kept in the order the parser reports them, which is
        // source order except for duplicate keys, reported when their object
        // closes: one before the node may belong to an enclosing object and
        // be reported after it, so such documents parse in full.
        if self.arena.issues.iter().any(|issue| {
            issue.kind == super::JsonIssueKind::DuplicateKey && issue.span.start < old.start
        }) {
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
        let sub = source.read(range, |text| {
            let sub = if old.is_container() {
                // A stray closer can depend on recovery outside this subtree.
                let sub = Parser::parse_arena(text, record);
                if depth - 1 + sub.max_depth() > MAX_NESTING
                    || sub.issues.iter().any(|issue| {
                        matches!(
                            text.as_bytes().get(issue.span.start as usize),
                            Some(b'}' | b']')
                        )
                    })
                {
                    return None;
                }
                sub
            } else {
                if self
                    .issues()
                    .iter()
                    .any(|issue| issue.span.start >= old.start && issue.span.start <= old.end)
                {
                    return None;
                }
                let sub = Parser::parse_scalar(text, old.kind(), record)?;
                if old.kind() == JsonKind::Key
                    && self.names_sibling(
                        target,
                        super::node_text(text, &sub.strings, &sub.escapes, sub.nodes[0]),
                    )
                {
                    return None;
                }
                sub
            };
            Some(sub)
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
        nodes.extend_from_slice(&self.arena.nodes[..first as usize]);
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
        if delta == 0 && node_delta == 0 && escape_delta == 0 {
            nodes.extend_from_slice(&self.arena.nodes[last as usize..]);
        } else {
            nodes.extend(self.arena.nodes[last as usize..].iter().map(|node| {
                let mut node = *node;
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

        // Comments, issues and tokens split at the old container's span.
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
        let comments = splice_sorted(
            self.arena.trivia.comments(),
            sub.trivia.comments(),
            |comment| comment.span.start < start,
            |comment| {
                place(comment.span, false).map(|span| salp_syntax::Comment { span, ..*comment })
            },
            |comment| salp_syntax::Comment {
                span: inside(comment.span),
                ..*comment
            },
        );
        let issues = splice(
            &self.arena.issues,
            &sub.issues,
            |issue| issue.span.start <= start,
            |issue| place(issue.span, true).map(|span| super::JsonIssue { span, ..*issue }),
            |issue| super::JsonIssue {
                span: inside(issue.span),
                ..*issue
            },
        );
        let tokens = tokens.map(|tokens| {
            let to_span = |token: &JsonSourceToken| {
                Span::new(token.range.start as u32, token.range.end as u32)
            };
            splice_sorted(
                tokens,
                &sub_tokens,
                |token| (token.range.start as u32) < start,
                |token| {
                    place(to_span(token), false).map(|span| JsonSourceToken {
                        kind: token.kind,
                        range: span.start as usize..span.end as usize,
                    })
                },
                |token| {
                    let span = inside(to_span(token));
                    JsonSourceToken {
                        kind: token.kind,
                        range: span.start as usize..span.end as usize,
                    }
                },
            )
        });

        let reparsed_nodes = sub_nodes.len();
        Some(Reparsed {
            document: JsonDocument {
                projected: false,
                shift: Default::default(),
                source: source.clone(),
                arena: Arc::new(super::Arena {
                    nodes,
                    strings,
                    escapes,
                    trivia: Trivia::from_comments(comments),
                    issues,
                }),
            },
            tokens,
            reparsed_bytes: text_len,
            reparsed_nodes,
        })
    }

    /// The nodes to parse again: a string or number value holding the whole
    /// change strictly inside its token, and the innermost closed container,
    /// other than the root, whose interior holds it, each with its nesting
    /// depth (the root is 1).
    #[allow(clippy::type_complexity)]
    fn innermost(&self, change: TextChange) -> (Option<(u32, usize)>, Option<(u32, usize)>) {
        let inside = |node: Node| node.start < change.start && change.old_end < node.end;
        let Some(root) = self.arena.nodes.first().copied() else {
            return (None, None);
        };
        if !(root.is_container() && !root.has(INCOMPLETE) && inside(root)) {
            return (None, None);
        }
        let (mut current, mut depth) = (0u32, 1usize);
        let mut scalar = None;
        'descend: loop {
            let mut child = current + 1;
            let end = self.arena.nodes[current as usize].data;
            while child < end {
                let node = self.arena.nodes[child as usize];
                if node.start >= change.old_end {
                    break;
                }
                if inside(node) && !node.has(INCOMPLETE) {
                    match node.kind() {
                        JsonKind::Object | JsonKind::Array => {
                            current = child;
                            depth += 1;
                            continue 'descend;
                        }
                        JsonKind::String | JsonKind::Number => scalar = Some((child, depth)),
                        // A key splices like a string while its object has
                        // no duplicate keys; the splice checks the new name
                        // duplicates none either, so shadowing is unchanged.
                        JsonKind::Key if !self.arena.nodes[current as usize].has(DUPLICATES) => {
                            scalar = Some((child, depth))
                        }
                        _ => {}
                    }
                    break 'descend;
                }
                child = self.subtree_end(child);
            }
            break;
        }
        (scalar, (current != 0).then_some((current, depth)))
    }

    /// Whether another key of the object holding key `target` is `name`.
    fn names_sibling(&self, target: u32, name: &str) -> bool {
        let Some(object) = self.ancestors(target).last() else {
            return true;
        };
        let (mut child, end) = (object + 1, self.arena.nodes[object as usize].data);
        while child < end {
            if child != target && self.text_of(self.arena.nodes[child as usize]) == name {
                return true;
            }
            child = self.subtree_end(child + 1);
        }
        false
    }

    /// Containers enclosing node `target`, outermost first.
    fn ancestors(&self, target: u32) -> impl Iterator<Item = u32> + '_ {
        let mut current = 0;
        std::iter::from_fn(move || {
            if current >= target {
                return None;
            }
            let parent = current;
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

impl super::Arena {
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

/// Merge `old` items outside the replaced range (kept or shifted by `place`)
/// with the `new` items of the reparsed range, in position order.
/// [`splice`] for items in source order (comments, tokens): the unchanged
/// prefix is one bulk copy, and only the suffix is shifted.
fn splice_sorted<T: Clone + Into<U>, U>(
    old: &[T],
    new: &[T],
    before: impl Fn(&T) -> bool,
    place: impl Fn(&T) -> Option<U>,
    inside: impl Fn(&T) -> U,
) -> Vec<U> {
    let split = old.partition_point(&before);
    let mut out = Vec::with_capacity(old.len() + new.len());
    out.extend(old[..split].iter().cloned().map(Into::into));
    out.extend(new.iter().map(inside));
    out.extend(old[split..].iter().filter_map(&place));
    out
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

    /// Field-by-field equality with a full parse of the same source.
    fn assert_same(spliced: &Reparsed, source: &str, context: &str) {
        let mut tokens = Vec::new();
        let full = Parser::parse(crate::Revision::from(source), Some(&mut tokens));
        let document = &spliced.document;
        assert_eq!(
            document.records().collect::<Vec<_>>(),
            full.arena.nodes,
            "nodes: {context}"
        );
        assert_eq!(
            document.arena.strings, full.arena.strings,
            "strings: {context}"
        );
        assert_eq!(
            document.arena.escapes, full.arena.escapes,
            "escapes: {context}"
        );
        assert_eq!(
            document.arena.trivia, full.arena.trivia,
            "comments: {context}"
        );
        assert_eq!(
            document.arena.issues, full.arena.issues,
            "issues: {context}"
        );
        assert_eq!(
            spliced.tokens.as_deref(),
            Some(tokens.as_slice()),
            "tokens: {context}"
        );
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
                let mut tokens = Vec::new();
                let mut document = Parser::parse(crate::Revision::from(*seed), Some(&mut tokens));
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
                    let Some(change) = TextChange::between(&source, &next) else {
                        continue;
                    };
                    total += 1;
                    let context = format!("{seed:?} step {step}: {source:?} -> {next:?}");
                    match document.reparse(Some(&tokens), Arc::from(next.as_str()), change) {
                        Some(result) => {
                            spliced += 1;
                            assert_same(&result, &next, &context);
                            document = result.document;
                            tokens = result.tokens.unwrap();
                        }
                        None => {
                            tokens.clear();
                            document = Parser::parse(
                                crate::Revision::from(next.as_str()),
                                Some(&mut tokens),
                            );
                        }
                    }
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
            let mut tokens = Vec::new();
            let mut document = Parser::parse(crate::Revision::from(seed), Some(&mut tokens));
            for _ in 0..300 {
                let source = document.source().to_owned();
                // A position inside a string or number token, keys included.
                let candidates = tokens
                    .iter()
                    .filter(|token| {
                        use crate::JsonSourceTokenKind as Kind;
                        matches!(token.kind, Kind::String | Kind::Number) && token.range.len() > 2
                    })
                    .collect::<Vec<_>>();
                let token = candidates[random.below(candidates.len())];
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
                let change = TextChange::between(&source, &next).unwrap();
                total += 1;
                match document.reparse(Some(&tokens), Arc::from(next.as_str()), change) {
                    Some(result) => {
                        spliced += 1;
                        assert_same(&result, &next, &next);
                        document = result.document;
                        tokens = result.tokens.unwrap();
                    }
                    None => {
                        tokens.clear();
                        document =
                            Parser::parse(crate::Revision::from(next.as_str()), Some(&mut tokens));
                    }
                }
            }
        }
        assert!(
            spliced * 10 >= total * 9,
            "{spliced} of {total} typing edits spliced"
        );
    }

    #[test]
    fn rejects_edits_outside_the_reported_change() {
        let document = JsonDocument::parse("[1,123,3]");
        let change = TextChange {
            start: 4,
            old_end: 5,
            new_end: 5,
        };
        for source in ["[2,153,3]", "[1,153,4]"] {
            assert!(
                document.reparse(None, Arc::from(source), change).is_none(),
                "{source}"
            );
        }
    }

    /// A key edit reparses only the key, even in the root object, unless the
    /// object has duplicate keys or the new name is a sibling's.
    #[test]
    fn comparing_keys_allows_a_later_read_to_reuse_the_editor_buffer() {
        let source = crate::Revision::editable(format!(r#"{{"key":"{}"}}"#, "x".repeat(90_000)));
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

    #[test]
    fn a_key_edit_reparses_only_the_key_unless_names_collide() {
        let source = r#"{"alpha": 1, "beta": {"gamma": 2, "delta": 3}}"#;
        let (document, tokens) = JsonDocument::parse_with_tokens(source);
        let edit = |from: &str, to: &str| {
            let next = source.replacen(from, to, 1);
            let change = TextChange::between(source, &next).unwrap();
            (
                document.reparse(Some(&tokens), Arc::from(next.as_str()), change),
                next,
            )
        };
        for (from, to) in [(r#""alpha""#, r#""alphax""#), (r#""gamma""#, r#""gam""#)] {
            let (result, next) = edit(from, to);
            let result = result.unwrap_or_else(|| panic!("{to} splices"));
            assert_eq!(result.reparsed_nodes, 1, "{to}");
            assert_same(&result, &next, to);
        }
        // Renaming onto a sibling's name changes shadowing: parsed in full.
        assert!(edit(r#""gamma""#, r#""delta""#).0.is_none());
        assert!(edit(r#""alpha""#, r#""beta""#).0.is_none());
        // An object that already holds duplicates is parsed in full.
        let source = r#"{"a": 1, "a": 2, "long": 3}"#;
        let (document, tokens) = JsonDocument::parse_with_tokens(source);
        let next = source.replacen("long", "longer", 1);
        let change = TextChange::between(source, &next).unwrap();
        assert!(document
            .reparse(Some(&tokens), Arc::from(next.as_str()), change)
            .is_none());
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
        let change = TextChange::between(&source, &next).unwrap();
        let result = document
            .reparse(None, Arc::from(next.as_str()), change)
            .unwrap();
        // The innermost container is `{"value": 1000, "list": [1, 2, 3]}`.
        assert!(result.reparsed_bytes < 40, "{}", result.reparsed_bytes);
        assert_eq!(result.reparsed_nodes, 8);
        assert_eq!(
            result
                .document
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
            result.document.arena.nodes,
            JsonDocument::parse(next.as_str()).arena.nodes
        );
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
