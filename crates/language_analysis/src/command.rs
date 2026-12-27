//! Recovering, document-owned Minecraft command syntax.
//!
//! Nodes live in one arena in source order, each knowing where its subtree
//! ends. Text is always a [`Span`] into the immutable source; nodes own
//! neither strings nor vectors. Spans, indices and issues use the shared
//! `salp_syntax` vocabulary of the other language arenas.
//! Catalog-dependent argument types belong to command resolution, not syntax.

use std::num::NonZeroU32;
use std::ops::Range;
use std::sync::Arc;

use salp_syntax::{Idx, Issue, IssueKind, Span};

mod arena;
mod parser;

use arena::NodeArena;
use parser::Parser;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct NodeId(NonZeroU32);

/// Stored one above the index so `Option<NodeId>` links stay four bytes.
impl Idx for NodeId {
    #[inline]
    fn from_usize(index: usize) -> Self {
        Self(
            NonZeroU32::new(u32::try_from(index + 1).expect("command AST exceeds node limit"))
                .unwrap(),
        )
    }
    #[inline]
    fn index(self) -> usize {
        self.0.get() as usize - 1
    }
}

impl NodeId {
    const ROOT: Self = Self(NonZeroU32::MIN);

    #[inline]
    fn new(index: usize) -> Self {
        Self::from_usize(index)
    }

    /// This id `delta` positions further on, wrapping around, for a spliced
    /// arena.
    #[inline]
    pub(crate) fn shifted(self, delta: u32) -> Self {
        Self(NonZeroU32::new(self.0.get().wrapping_add(delta)).unwrap_or(NonZeroU32::MIN))
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[repr(u8)]
pub enum SyntaxKind {
    Document,
    Line,
    Command,
    CommandName,
    Comment,
    Word,
    String,
    Number,
    Boolean,
    Null,
    Coordinate,
    IntegerRange,
    Selector,
    SelectorTarget,
    Map,
    List,
    Entry,
    Key,
    Negated,
    Missing,
    Error,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[repr(C)]
pub struct SyntaxNode {
    pub span: Span,
    pub parent: Option<NodeId>,
    /// The index behind the last descendant. Descendants directly follow
    /// their node.
    past: u32,
    pub kind: SyntaxKind,
}

const _: () = assert!(std::mem::size_of::<SyntaxNode>() == 20);

impl SyntaxNode {
    #[inline]
    pub fn range(&self) -> Range<usize> {
        self.span.range()
    }
}

/// What went wrong while reading a command.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum CommandIssue {
    TooDeep,
    UnexpectedClose,
    UnclosedValue,
    UnclosedQuote,
}

impl IssueKind for CommandIssue {
    fn code(self) -> &'static str {
        match self {
            Self::TooDeep => "too-deep",
            Self::UnexpectedClose => "unexpected-close",
            Self::UnclosedValue => "unclosed-value",
            Self::UnclosedQuote => "unclosed-quote",
        }
    }

    fn message(self) -> &'static str {
        match self {
            Self::TooDeep => "Command value nesting exceeds 128 levels",
            Self::UnexpectedClose => "Unexpected closing delimiter",
            Self::UnclosedValue => "Unclosed command value",
            Self::UnclosedQuote => "Unclosed quoted argument",
        }
    }
}

pub type SyntaxIssue = Issue<CommandIssue>;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CommandAst {
    source: Arc<str>,
    nodes: NodeArena,
    issues: Vec<SyntaxIssue>,
}

/// Request-scoped syntax uses the same parser without copying the caller's
/// source. Returned lexical views borrow that source, not the syntax arena.
pub struct CommandSyntax<'a> {
    source: &'a str,
    nodes: NodeArena,
    issues: Vec<SyntaxIssue>,
}

/// Cloneable, allocation-free lexical views of a command and nested commands.
/// Structured argument children are skipped; their enclosing token owns the span.
#[derive(Clone)]
pub struct CommandTokens<'n, 's> {
    source: &'s str,
    nodes: &'n NodeArena,
    /// The nodes still to visit.
    rest: Range<usize>,
    base: usize,
}

impl<'n, 's> CommandTokens<'n, 's> {
    fn new(source: &'s str, nodes: &'n NodeArena, command: Option<NodeId>, base: usize) -> Self {
        Self {
            source,
            nodes,
            rest: command.map_or(0..0, |id| id.index() + 1..nodes[id.index()].past as usize),
            base,
        }
    }
}

impl<'s> Iterator for CommandTokens<'_, 's> {
    type Item = crate::tokenize::Token<'s>;
    fn next(&mut self) -> Option<Self::Item> {
        while !self.rest.is_empty() {
            let node = &self.nodes[self.rest.start];
            if node.kind == SyntaxKind::Command {
                self.rest.start += 1;
                continue;
            }
            self.rest.start = node.past as usize;
            return Some(crate::tokenize::Token {
                start: node.span.start as usize - self.base,
                end: node.span.end as usize - self.base,
                word: &self.source[node.range()],
            });
        }
        None
    }
}

impl<'a> CommandSyntax<'a> {
    pub fn parse(source: &'a str) -> Self {
        Self::with(source, |parser| parser.line(0..source.len()))
    }

    pub fn value(source: &'a str) -> Self {
        Self::with(source, |parser| {
            parser.value(NodeId::ROOT, 0..source.len(), 0, &[]);
        })
    }

    pub fn fields(source: &'a str) -> Self {
        Self::with(source, |parser| {
            parser.entries(NodeId::ROOT, 0..source.len(), 0, &[]);
        })
    }

    fn with(source: &'a str, build: impl FnOnce(&mut Parser<'a>)) -> Self {
        let mut parser = Parser::new(source);
        build(&mut parser);
        let (nodes, issues) = parser.finish();
        Self {
            source,
            nodes,
            issues,
        }
    }

    pub fn nodes(&self) -> impl Iterator<Item = (NodeId, &SyntaxNode)> {
        self.nodes
            .iter()
            .enumerate()
            .map(|(index, node)| (NodeId::new(index), node))
    }

    pub fn children(&self, parent: NodeId) -> impl Iterator<Item = NodeId> + '_ {
        self.nodes.children(parent)
    }

    pub fn node(&self, id: NodeId) -> &SyntaxNode {
        &self.nodes[id.index()]
    }
    pub fn text(&self, id: NodeId) -> &'a str {
        &self.source[self.node(id).range()]
    }
    pub fn issues(&self) -> &[SyntaxIssue] {
        &self.issues
    }
    pub fn view(&self) -> SyntaxView<'_> {
        SyntaxView {
            source: self.source,
            nodes: &self.nodes,
        }
    }

    pub fn tokens(&self) -> Vec<crate::tokenize::Token<'a>> {
        let command = self.children(NodeId::ROOT).find_map(|line| {
            self.children(line)
                .find(|id| self.node(*id).kind == SyntaxKind::Command)
        });
        CommandTokens::new(self.source, &self.nodes, command, 0).collect()
    }
}

/// Borrowed access to retained or request-local syntax. Nodes are emitted in
/// source order, so argument lookup can seek directly to a starting byte.
#[derive(Debug, Clone, Copy)]
pub struct SyntaxView<'a> {
    source: &'a str,
    nodes: &'a NodeArena,
}

#[derive(Debug, Clone, Copy)]
pub struct SyntaxNodeRef<'a> {
    view: SyntaxView<'a>,
    id: NodeId,
}

/// One structured entry, with its parsed key, separator and value.
#[derive(Debug, Clone, Copy)]
pub struct SyntaxField<'a> {
    entry: SyntaxNodeRef<'a>,
}

impl<'a> SyntaxView<'a> {
    pub fn source(self) -> &'a str {
        self.source
    }

    pub fn value_at(self, start: usize) -> Option<SyntaxNodeRef<'a>> {
        let mut low = self.nodes.starting_at(start);
        while low < self.nodes.len() && self.nodes[low].span.start as usize == start {
            if !matches!(
                self.nodes[low].kind,
                SyntaxKind::Document
                    | SyntaxKind::Line
                    | SyntaxKind::Command
                    | SyntaxKind::CommandName
                    | SyntaxKind::SelectorTarget
                    | SyntaxKind::Entry
                    | SyntaxKind::Key
                    | SyntaxKind::Comment
            ) {
                return Some(SyntaxNodeRef {
                    view: self,
                    id: NodeId::new(low),
                });
            }
            low += 1;
        }
        None
    }
}

impl<'a> SyntaxNodeRef<'a> {
    pub fn kind(self) -> SyntaxKind {
        self.view.nodes[self.id.index()].kind
    }
    pub fn range(self) -> Range<usize> {
        self.view.nodes[self.id.index()].range()
    }
    pub fn text(self) -> &'a str {
        &self.view.source[self.range()]
    }
    pub fn children(self) -> impl Iterator<Item = Self> + 'a {
        self.view.nodes.children(self.id).map(move |id| Self {
            view: self.view,
            id,
        })
    }
    pub fn child(self, kind: SyntaxKind) -> Option<Self> {
        self.children().find(|node| node.kind() == kind)
    }
    pub fn fields(self) -> impl Iterator<Item = SyntaxField<'a>> + 'a {
        self.children()
            .filter(|node| node.kind() == SyntaxKind::Entry)
            .map(|entry| SyntaxField { entry })
    }
}

impl<'a> SyntaxField<'a> {
    pub fn entry(self) -> SyntaxNodeRef<'a> {
        self.entry
    }
    pub fn key(self) -> Option<SyntaxNodeRef<'a>> {
        self.entry.child(SyntaxKind::Key)
    }
    pub fn value(self) -> Option<SyntaxNodeRef<'a>> {
        self.entry
            .children()
            .find(|node| node.kind() != SyntaxKind::Key)
    }
    /// Key, equals offset and value of an assignment, in source order.
    /// A colon-separated field has no equals sign.
    pub fn assignment(self) -> Option<(SyntaxNodeRef<'a>, usize, SyntaxNodeRef<'a>)> {
        let mut children = self.entry.children();
        let key = children
            .next()
            .filter(|node| node.kind() == SyntaxKind::Key)?;
        let value = children.next()?;
        let start = key.range().end;
        let end = value.range().start;
        let offset = self.entry.view.source.get(start..end)?.find('=')?;
        Some((key, start + offset, value))
    }
}

impl CommandAst {
    /// This syntax with `change` applied, producing `source`, by parsing only
    /// the edited line. Lines parse independently, so a change that adds or
    /// removes no line break replaces that line's subtree; later nodes shift
    /// their ids and spans. `None` asks for a full parse.
    pub fn reparse(&self, source: Arc<str>, change: salp_syntax::TextChange) -> Option<Self> {
        let (start, old_end, new_end) = (
            change.start as usize,
            change.old_end as usize,
            change.new_end as usize,
        );
        let breaks = |text: &str| text.bytes().any(|byte| byte == b'\n' || byte == b'\r');
        if breaks(self.source.get(start..old_end)?) || breaks(source.get(start..new_end)?) {
            return None;
        }
        let line = self.line_at(start);
        let old = *self.node(line);
        if start < old.span.start as usize || old_end > old.span.end as usize {
            return None;
        }
        let line_start = old.span.start as usize;
        // What the change leaves at the line's end may be part of its break.
        let raw = source.get(line_start..)?.split_inclusive('\n').next();
        if raw.is_none() && line_start > 0 {
            // A line break at the end of the file starts no line.
            return None;
        }
        let line_end = line_start + without_break(raw.unwrap_or_default()).len();

        let first = line.index();
        let last = old.past as usize;
        let mut parser = Parser::resume(&source, &self.nodes, first);
        let issues = self
            .issues
            .partition_point(|issue| issue.span.start < old.span.start);
        parser.issues.extend_from_slice(&self.issues[..issues]);
        parser.line(line_start..line_end);

        let delta = change.new_end.wrapping_sub(change.old_end);
        let shift =
            |span: Span| Span::new(span.start.wrapping_add(delta), span.end.wrapping_add(delta));
        let node_delta = (parser.node_count() as u32).wrapping_sub(old.past);
        parser.append(&self.nodes, last, |node| SyntaxNode {
            span: shift(node.span),
            parent: node.parent.map(|parent| match parent {
                NodeId::ROOT => parent,
                _ => parent.shifted(node_delta),
            }),
            past: node.past.wrapping_add(node_delta),
            kind: node.kind,
        });
        // Issues of the edited line lie within its span (an empty one at its
        // end included); later lines start past its line break.
        let later = issues
            + self.issues[issues..].partition_point(|issue| issue.span.start <= old.span.end);
        parser.issues.extend(
            self.issues[later..]
                .iter()
                .map(|issue| Issue::new(issue.kind, shift(issue.span))),
        );
        let (nodes, issues) = parser.finish();
        Some(Self {
            source,
            nodes,
            issues,
        })
    }

    /// The last line that starts at or before `offset`.
    fn line_at(&self, offset: usize) -> NodeId {
        let mut id = NodeId::new(self.nodes.starting_at(offset + 1) - 1);
        while let Some(parent) = self.node(id).parent.filter(|&id| id != NodeId::ROOT) {
            id = parent;
        }
        id
    }

    pub fn parse(source: impl Into<Arc<str>>) -> Self {
        let source = source.into();
        let mut parser = Parser::new(&source);
        let mut offset = 0;
        for raw in source.split_inclusive('\n') {
            parser.line(offset..offset + without_break(raw).len());
            offset += raw.len();
        }
        if source.is_empty() {
            parser.line(0..0);
        }
        let (nodes, issues) = parser.finish();
        Self {
            source,
            nodes,
            issues,
        }
    }

    pub fn source(&self) -> &str {
        &self.source
    }
    pub fn shared_source(&self) -> Arc<str> {
        Arc::clone(&self.source)
    }
    pub(crate) fn node_count(&self) -> usize {
        self.nodes.len()
    }
    pub fn root(&self) -> NodeId {
        NodeId::ROOT
    }
    pub fn node(&self, id: NodeId) -> &SyntaxNode {
        &self.nodes[id.index()]
    }
    pub fn text(&self, id: NodeId) -> &str {
        &self.source[self.node(id).range()]
    }
    pub fn issues(&self) -> &[SyntaxIssue] {
        &self.issues
    }
    pub fn view(&self) -> SyntaxView<'_> {
        SyntaxView {
            source: &self.source,
            nodes: &self.nodes,
        }
    }
    pub fn nodes(&self) -> impl Iterator<Item = (NodeId, &SyntaxNode)> {
        self.nodes
            .iter()
            .enumerate()
            .map(|(i, node)| (NodeId::new(i), node))
    }
    pub fn children(&self, parent: NodeId) -> impl Iterator<Item = NodeId> + '_ {
        self.nodes.children(parent)
    }
    pub fn command_tokens(&self, command: Option<NodeId>, base: usize) -> CommandTokens<'_, '_> {
        CommandTokens::new(&self.source, &self.nodes, command, base)
    }
    pub fn child(&self, parent: NodeId, kind: SyntaxKind) -> Option<NodeId> {
        self.children(parent).find(|id| self.node(*id).kind == kind)
    }
    /// Nodes are constructed in preorder, so a subtree is a contiguous slice.
    pub fn subtree(&self, root: NodeId) -> impl Iterator<Item = (NodeId, &SyntaxNode)> {
        self.nodes
            .slices(root.index()..self.node(root).past as usize)
            .flatten()
            .enumerate()
            .map(move |(index, node)| (NodeId::new(root.index() + index), node))
    }
    pub fn deepest_at(&self, offset: usize) -> Option<NodeId> {
        if offset > self.source.len() {
            return None;
        }
        let mut current = self.root();
        while let Some(child) = self.children(current).find(|id| {
            let range = self.node(*id).range();
            range.start <= offset && offset <= range.end
        }) {
            current = child;
        }
        Some(current)
    }
}

/// A line without the line break behind it.
fn without_break(raw: &str) -> &str {
    let line = raw.strip_suffix('\n').unwrap_or(raw);
    line.strip_suffix('\r').unwrap_or(line)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn borrowed_views_seek_fields_in_source_order() {
        for source in [
            "  execute as @e[name=\"😀,=]\",scores={mana=!1..},hasitem=[{item=stone}]] run say hi\r\n",
            "setblock ~ ~ ~ stone[\"key=quoted\"=true]",
            "testfor @e[hasitem=[{item=stone}, { ",
            "testfor @e[scores={mana=}]",
            "@a[type=minecraft:z",
            "",
        ] {
            let ast = CommandAst::parse(source);
            let starts: Vec<_> = ast.nodes().map(|(_, node)| node.range().start).collect();
            assert!(starts.windows(2).all(|pair| pair[0] <= pair[1]), "{source}");
            for (_, node) in ast.nodes().filter(|(_, node)| matches!(node.kind, SyntaxKind::Selector | SyntaxKind::Map | SyntaxKind::List)) {
                let view = ast.view().value_at(node.range().start).unwrap();
                assert_eq!(view.range(), node.range());
                assert_eq!(view.text(), &source[node.range().clone()]);
                for field in view.fields() {
                    if let Some((key, equals, value)) = field.assignment() {
                        assert_eq!(source.as_bytes()[equals], b'=');
                        assert_eq!(key.range(), field.key().unwrap().range());
                        assert!(key.range().end <= equals);
                        assert_eq!(value.range(), field.value().unwrap().range());
                        assert!(value.range().start > equals);
                    }
                }
            }
            let borrowed = CommandSyntax::parse(source);
            for (_, node) in ast.nodes() {
                assert_eq!(ast.view().value_at(node.range().start).map(|view| view.range()),
                    borrowed.view().value_at(node.range().start).map(|view| view.range()));
            }
        }
    }

    #[test]
    fn owns_nested_commands_and_structured_values_in_one_arena() {
        let source = "  execute as @e[tag=\"😀,=x\",scores={mana=12..}] run tellraw @s {\"rawtext\":[{\"text\":\"# hello\"}]} # note\r\n";
        let ast = CommandAst::parse(source);
        assert!(ast.issues().is_empty(), "{:?}", ast.issues());
        let kinds: Vec<_> = ast.nodes().map(|(_, node)| node.kind).collect();
        assert_eq!(
            kinds
                .iter()
                .filter(|&&kind| kind == SyntaxKind::Command)
                .count(),
            2
        );
        for kind in [
            SyntaxKind::Selector,
            SyntaxKind::Map,
            SyntaxKind::List,
            SyntaxKind::Entry,
            SyntaxKind::Key,
            SyntaxKind::IntegerRange,
            SyntaxKind::Comment,
        ] {
            assert!(kinds.contains(&kind), "{kind:?}");
        }
        for (id, node) in ast.nodes() {
            assert!(
                source.is_char_boundary(node.range().start)
                    && source.is_char_boundary(node.range().end)
            );
            for child in ast.children(id) {
                assert_eq!(ast.node(child).parent, Some(id));
                assert!(
                    node.range().start <= ast.node(child).range().start
                        && ast.node(child).range().end <= node.range().end
                );
            }
        }
    }

    #[test]
    fn recovers_every_incomplete_utf8_prefix() {
        let source = "execute positioned 1 2 3 run tellraw @e[name=\"😀\"] {\"rawtext\":[{\"text\":\"x\\\"y\"}]}";
        for end in (0..=source.len()).filter(|&offset| source.is_char_boundary(offset)) {
            let ast = CommandAst::parse(&source[..end]);
            assert!(ast.deepest_at(end).is_some());
            for (_, node) in ast.nodes() {
                assert!(node.range().end <= end);
                assert!(node.range().start <= node.range().end);
            }
        }
    }

    #[test]
    fn modern_numeric_modifiers_are_not_legacy_execute() {
        let ast = CommandAst::parse("execute positioned 1 2 3 run function demo:test");
        let commands: Vec<_> = ast
            .nodes()
            .filter(|(_, node)| node.kind == SyntaxKind::Command)
            .map(|(id, _)| ast.text(id))
            .collect();
        assert_eq!(
            commands,
            [
                "execute positioned 1 2 3 run function demo:test",
                "function demo:test"
            ]
        );
    }

    #[test]
    fn deep_values_and_escaped_unterminated_quotes_recover() {
        let deep = format!("say {}x{}", "[".repeat(1024), "]".repeat(1024));
        let ast = CommandAst::parse(deep);
        assert!(ast
            .issues()
            .iter()
            .any(|issue| issue.message().contains("128")));
        let ast = CommandAst::parse("say \"unfinished\\\"");
        assert!(ast
            .issues()
            .iter()
            .any(|issue| issue.message().contains("quoted")));
    }

    #[test]
    fn chunk_boundaries_preserve_preorder_and_parent_links() {
        let source = "execute as @e[tag=marked] run function demo:tick\n".repeat(200);
        let ast = CommandAst::parse(source);
        assert_eq!(ast.children(ast.root()).count(), 200);
        assert!(ast.nodes().count() > arena::CHUNK * 2);
        for (id, node) in ast.nodes() {
            assert_eq!(ast.node(id), node);
            let subtree: Vec<_> = ast.subtree(id).collect();
            assert_eq!(subtree[0].0, id);
            for child in ast.children(id) {
                assert_eq!(ast.node(child).parent, Some(id));
                assert!(subtree.iter().any(|(descendant, _)| *descendant == child));
            }
        }
    }

    fn tokens(source: &str) -> Vec<&str> {
        let syntax = CommandSyntax::parse(source);
        syntax.tokens().iter().map(|token| token.word).collect()
    }

    #[test]
    fn a_backslash_escapes_only_the_next_byte() {
        assert_eq!(tokens(r#"say \ "a b" c"#), ["say", r"\", r#""a b""#, "c"]);
        assert_eq!(tokens(r#"say \"a b"#), ["say", r#"\""#, "a", "b"]);
        assert_eq!(tokens(r#"say \\"a b""#), ["say", r#"\\"a b""#]);
    }

    /// The change in the middle of `before + old + after` to `new`, spliced if
    /// it can be, against a full parse.
    fn edit(before: &str, old: &str, new: &str, after: &str) -> bool {
        let start = before.len() as u32;
        let change = salp_syntax::TextChange {
            start,
            old_end: start + old.len() as u32,
            new_end: start + new.len() as u32,
        };
        let source: Arc<str> = format!("{before}{new}{after}").into();
        let previous = crate::CommandDocument::new(&format!("{before}{old}{after}"));
        let full = crate::CommandDocument::parse(Arc::clone(&source));
        let Some(spliced) = previous.reparse(source, change) else {
            return false;
        };
        assert_eq!(spliced.ast(), full.ast(), "{before:?} {new:?} {after:?}");
        assert_eq!(spliced.lines(), full.lines());
        true
    }

    #[test]
    fn edits_keep_carriage_returns_out_of_and_in_line_breaks() {
        // Only the last of them belongs to the line break.
        assert!(edit("say a", "", "b", "\r\r\nx"));
        // One the change leaves at the end becomes a part of it.
        assert!(edit("a\r", "X", "", "\nb"));
        assert!(edit("a\r", "X", "", "\r\nb"));
        assert!(edit("b\na\r", "X", "", ""));
        assert!(edit("a\r", "X", "", "\r"));
        // Nothing is left of the last line, which then is none.
        assert!(!edit("a\n", "X", "", ""));
        assert!(edit("a\n\r", "X", "", ""));
        assert!(edit("", "X", "", ""));
    }

    #[test]
    fn edits_of_long_files_share_the_nodes_in_front() {
        let line = "execute as @e[tag=marked] run function demo:tick\n";
        let before = line.repeat(150);
        assert!(edit(
            &before,
            "say",
            "tell @a[x=1]",
            &format!(" hi\n{before}")
        ));
        assert!(edit(&before, "say", "tell", &format!(" hi\n{before}")));
        assert!(edit("", "say", "tell @a[x=1]", &format!(" hi\n{before}")));
        assert!(edit(&before, "x", "\"", ""));
    }

    /// Single-line edits splice into the previous syntax and agree with a
    /// full parse in every node, link, span and issue.
    #[test]
    fn line_edits_splice_and_equal_full_parses() {
        let source = "say hello\r\r\n# comment\nexecute as @a[tag=x] run tp @s ~ ~1 ~\n\n  give @p diamond 1 {\"a\":[1,2]}\nfunction demo:next\nsay \"open\n\rx";
        let mut seed = 0x2545_f491_u64;
        let mut next = || {
            seed ^= seed << 13;
            seed ^= seed >> 7;
            seed ^= seed << 17;
            seed
        };
        let inserts = [
            "x", " ", "@", "[", "]", "{", "}", "\"", "#", "~", "1", "run ", "",
        ];
        let (mut spliced, mut total) = (0, 0);
        for _ in 0..300 {
            let mut ast = CommandAst::parse(source);
            for _ in 0..20 {
                let old = ast.source().to_owned();
                let mut at = (next() % (old.len() as u64 + 1)) as usize;
                while !old.is_char_boundary(at) {
                    at -= 1;
                }
                let mut end = (at + (next() % 3) as usize).min(old.len());
                while !old.is_char_boundary(end) {
                    end += 1;
                }
                let mut text = old.clone();
                text.replace_range(at..end, inserts[(next() % inserts.len() as u64) as usize]);
                let Some(change) = salp_syntax::TextChange::between(&old, &text) else {
                    continue;
                };
                total += 1;
                let full = CommandAst::parse(text.as_str());
                let document = crate::CommandDocument::from_parts_for_test(ast.clone());
                match ast.reparse(Arc::from(text.as_str()), change) {
                    Some(result) => {
                        spliced += 1;
                        assert_eq!(result.nodes, full.nodes, "{old:?} -> {text:?}");
                        assert_eq!(result.issues, full.issues, "{old:?} -> {text:?}");
                        let lines = document
                            .reparse(Arc::from(text.as_str()), change)
                            .unwrap()
                            .lines()
                            .to_vec();
                        assert_eq!(
                            lines,
                            crate::CommandDocument::parse(Arc::from(text.as_str())).lines(),
                            "{old:?} -> {text:?}"
                        );
                        ast = result;
                    }
                    None => ast = full,
                }
            }
        }
        assert!(spliced * 2 > total, "{spliced} of {total}");
    }
}
