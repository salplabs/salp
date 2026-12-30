//! The recovering command parser.
//!
//! Well-formed maps and lists are built in one pass from their opening bracket
//! ([`Parser::container`]). Where one has something unusual, what it built is
//! dropped and the general path finds the extent of every value before it looks
//! inside.

use std::cell::Cell;
use std::ops::Range;

use salp_syntax::{Idx, Issue, Span};

use super::arena::{NodeArena, NodeBuilder};
use super::{CommandIssue, NodeId, SyntaxIssue, SyntaxKind, SyntaxNode};

/// Bytes that can end an argument or change the scanner's state outside
/// quotes; runs of other bytes are skipped without branching on each.
const ARGUMENT_STOPS: [bool; 256] = byte_set(b" \t\n\x0c\r#\"\\{}[]~^");
/// Bytes that can separate or nest map and list entries outside quotes.
const ENTRY_STOPS: [bool; 256] = byte_set(b"\"\\{}[]=:,");
/// [`ENTRY_STOPS`], and the start of a comment.
const CONTAINER_STOPS: [bool; 256] = byte_set(b"\"\\{}[]=:,#");

const fn byte_set(bytes: &[u8]) -> [bool; 256] {
    let mut set = [false; 256];
    let mut index = 0;
    while index < bytes.len() {
        set[bytes[index] as usize] = true;
        index += 1;
    }
    set
}

/// The offset of the next byte in `set` from `from`, or `bytes.len()`.
#[inline]
fn next_stop(bytes: &[u8], from: usize, set: &[bool; 256]) -> usize {
    bytes[from..]
        .iter()
        .position(|byte| set[*byte as usize])
        .map_or(bytes.len(), |offset| from + offset)
}

/// Inside a quoted string only quotes and backslashes matter: jump to the
/// closing quote, stepping over escaped bytes. Returns the offset just past
/// it, or `bytes.len()` when the string is unterminated.
#[inline]
fn skip_quoted(bytes: &[u8], mut from: usize) -> usize {
    while let Some(offset) = memchr::memchr2(b'"', b'\\', &bytes[from..]) {
        let at = from + offset;
        if bytes[at] == b'"' {
            return at + 1;
        }
        from = (at + 2).min(bytes.len());
    }
    bytes.len()
}

/// The first byte from `from` on that is not ASCII whitespace.
#[inline]
fn skip_space(bytes: &[u8], mut from: usize) -> usize {
    while bytes.get(from).is_some_and(u8::is_ascii_whitespace) {
        from += 1;
    }
    from
}

/// Whether an argument ends at `at` whatever it holds.
#[inline]
fn is_separator(bytes: &[u8], at: usize) -> bool {
    bytes
        .get(at)
        .is_none_or(|byte| byte.is_ascii_whitespace() || *byte == b'#')
}

/// The bracket that closes `open`, which is `{` or `[`.
#[inline]
fn closer(open: u8) -> u8 {
    open + 2
}

/// Where the argument starting at `start` ends: at whitespace or a comment
/// outside of brackets, behind a string, or before another coordinate. Reading
/// starts at `i`, where the brackets that `closers` close are open.
fn argument_end(bytes: &[u8], start: usize, mut i: usize, closers: &mut Vec<u8>) -> usize {
    // A backslash escapes only the byte behind it.
    let mut escaped = false;
    loop {
        let stop = next_stop(bytes, i, &ARGUMENT_STOPS);
        escaped &= stop == i;
        i = stop;
        let Some(&byte) = bytes.get(i) else { return i };
        if byte == b'#' {
            return i;
        }
        if closers.is_empty()
            && (byte.is_ascii_whitespace()
                || (i > start && matches!(byte, b'~' | b'^') && bytes[start] == byte))
        {
            return i;
        }
        match byte {
            b'"' => {
                i = if escaped {
                    i + 1
                } else {
                    skip_quoted(bytes, i + 1)
                };
                // Neither a string nor an escaped quote needs whitespace behind it.
                if closers.is_empty() {
                    return i;
                }
                escaped = false;
                continue;
            }
            b'{' | b'[' => closers.push(closer(byte)),
            b'}' | b']' if closers.last() == Some(&byte) => {
                closers.pop();
            }
            _ => {}
        }
        escaped = byte == b'\\' && !escaped;
        i += 1;
    }
}

const MAX_VALUE_DEPTH: usize = 128;
const MAX_COMMAND_DEPTH: usize = 64;
const MIN_JUMP: usize = 64;

/// Index balanced subtrees once for deeply nested arguments. Like
/// split_entries, count either closer, even during mismatched-bracket recovery.
/// Only record spans worth jumping over. An unmatched opener is never skipped.
fn nested_spans(source: &[u8], range: Range<usize>) -> Vec<Span> {
    let bytes = &source[..range.end];
    let mut spans = Vec::new();
    // Beyond the parser's nesting limit only balance needs tracking.
    let mut stack = [0; MAX_VALUE_DEPTH];
    let mut depth = 0usize;
    let mut i = range.start;
    let mut escaped = false;
    while i < bytes.len() {
        let stop = next_stop(bytes, i, &ENTRY_STOPS);
        escaped &= stop == i;
        i = stop;
        let Some(&byte) = bytes.get(i) else { break };
        match byte {
            b'"' if !escaped => {
                i = skip_quoted(bytes, i + 1);
                continue;
            }
            b'{' | b'[' => {
                if let Some(start) = stack.get_mut(depth) {
                    *start = i;
                }
                depth += 1;
            }
            b'}' | b']' if depth > 0 => {
                depth -= 1;
                if let Some(&start) = stack.get(depth) {
                    if i + 1 - start >= MIN_JUMP {
                        spans.push(Span::from_usize(start, i + 1));
                    }
                }
            }
            _ => {}
        }
        escaped = byte == b'\\' && !escaped;
        i += 1;
    }
    spans.sort_unstable_by_key(|span| span.start);
    spans
}

/// Where the subtree at `open` ends, if `jumps` has it.
#[inline]
fn jump(jumps: &[Span], open: usize) -> Option<usize> {
    let index = jumps.binary_search_by_key(&(open as u32), |span| span.start);
    Some(jumps[index.ok()?].end as usize)
}

/// The entries of a map or list body: each entry's range and the offset of
/// its `:` or `=` separator, if any.
fn split_entries(
    bytes: &[u8],
    range: Range<usize>,
    jumps: &[Span],
    mut entry: impl FnMut(Range<usize>, Option<usize>),
) {
    let bytes = &bytes[..range.end];
    let mut start = range.start;
    let mut escaped = false;
    let mut nesting = 0usize;
    let mut separator: Option<usize> = None;
    let mut i = range.start;
    while i < range.end {
        let stop = next_stop(bytes, i, &ENTRY_STOPS);
        if stop > i {
            escaped = false;
            i = stop;
            if i == bytes.len() {
                break;
            }
        }
        let b = bytes[i];
        if b == b'"' && !escaped {
            i = skip_quoted(bytes, i + 1);
            escaped = false;
            continue;
        }
        match b {
            b'{' | b'[' => {
                if range.end - i >= MIN_JUMP {
                    if let Some(end) = jump(jumps, i).filter(|end| *end <= range.end) {
                        i = end;
                        escaped = false;
                        continue;
                    }
                }
                nesting += 1;
            }
            b'}' | b']' => nesting = nesting.saturating_sub(1),
            b'=' if nesting == 0 && separator.is_none_or(|separator| bytes[separator] == b':') => {
                separator = Some(i)
            }
            b':' if nesting == 0 && separator.is_none() => separator = Some(i),
            b',' if nesting == 0 => {
                entry(start..i, separator);
                start = i + 1;
                separator = None;
            }
            _ => {}
        }
        escaped = b == b'\\' && !escaped;
        i += 1;
    }
    if start < range.end {
        entry(start..range.end, separator);
    }
}

/// Finds which argument an `execute` runs while its arguments are read.
#[derive(Default)]
struct Execute {
    /// The command is an `execute` whose nested command becomes one.
    active: bool,
    /// The old form, which has a position instead of `run`.
    legacy: bool,
    /// A subcommand whose numbers do not make it the old form.
    positioned: bool,
    /// Score comparison operands can themselves be called `run`.
    condition: bool,
    score_operator: Option<usize>,
    /// The last operand is an objective called `run`, or the comparison
    /// lacks one and the command follows.
    maybe_run: bool,
    /// The last argument was `run`.
    after_run: bool,
}

impl Execute {
    /// Whether argument `index` names the command that is run. Asked for every
    /// argument in turn, until one does.
    fn runs(&mut self, index: usize, word: &str) -> bool {
        if !self.active {
            return false;
        }
        match index {
            1 => {
                self.legacy = word.starts_with('@');
                self.positioned = matches!(word, "positioned" | "rotated" | "facing");
            }
            2 if !self.positioned => {
                self.legacy |=
                    word.starts_with(['~', '^']) || word_kind(word) == SyntaxKind::Number;
            }
            _ => {}
        }
        if self.legacy {
            // `<target> <x> <y> <z>`, then maybe `detect` with five arguments.
            return index == 11 || (index == 5 && word != "detect");
        }
        if let Some(operator) = self.score_operator {
            // score <target> <objective> matches <range>
            // score <target> <objective> <op> <target> <objective>
            // Anything else, such as a missing comparison or one that only a
            // running script knows, says nothing about the words behind it.
            let compares = matches!(word, "=" | "<" | "<=" | ">" | ">=");
            if index == operator + 2 || index == operator && !compares {
                self.score_operator = None;
                self.after_run = index == operator && word == "run";
                self.maybe_run = index != operator && word == "run";
            }
            return false;
        }
        if std::mem::take(&mut self.maybe_run) && !is_subcommand(word) {
            return true;
        }
        if self.condition && word == "score" {
            self.score_operator = Some(index + 3);
        }
        self.condition = matches!(word, "if" | "unless");
        // A target may itself be named run. In that case the next
        // subcommand (including the real run) still belongs to execute.
        std::mem::replace(&mut self.after_run, word == "run") && !is_subcommand(word)
    }
}

/// Whether `word` continues an `execute` instead of naming its command.
fn is_subcommand(word: &str) -> bool {
    matches!(
        word,
        "align"
            | "anchored"
            | "as"
            | "at"
            | "facing"
            | "if"
            | "in"
            | "positioned"
            | "rotated"
            | "run"
            | "unless"
    )
}

/// Parse-time buffers, reused by every parse on a thread: a single embedded
/// command would otherwise allocate them for a few nodes.
#[derive(Default)]
struct Scratch {
    nodes: Vec<SyntaxNode>,
    open: Vec<u32>,
    closers: Vec<u8>,
}

thread_local! {
    static SCRATCH: Cell<Option<Scratch>> = const { Cell::new(None) };
}

pub(super) struct Parser<'a> {
    source: &'a str,
    nodes: NodeBuilder,
    pub(super) issues: Vec<SyntaxIssue>,
    /// The brackets of every container around the one being built. Where
    /// [`Self::container`] gives up they stay, as it would again for each.
    open: Vec<u32>,
    /// How far [`Self::container`] got.
    read: usize,
    /// The closing brackets [`argument_end`] waits for.
    closers: Vec<u8>,
}

/// A position to go back to when what was built turns out wrong.
struct Mark {
    nodes: usize,
    issues: usize,
}

impl<'a> Parser<'a> {
    /// A parser of `source` with its root node.
    pub(super) fn new(source: &'a str) -> Self {
        let mut parser = Self::with_nodes(source, NodeBuilder::new);
        parser.push(SyntaxKind::Document, 0..source.len(), None);
        parser
    }

    /// A parser that continues behind the first `len` nodes of `arena`.
    pub(super) fn resume(source: &'a str, arena: &NodeArena, len: usize) -> Self {
        Self::with_nodes(source, |buffer| NodeBuilder::resume(buffer, arena, len))
    }

    fn with_nodes(source: &'a str, nodes: impl FnOnce(Vec<SyntaxNode>) -> NodeBuilder) -> Self {
        let scratch = SCRATCH.with(Cell::take).unwrap_or_default();
        Self {
            source,
            nodes: nodes(scratch.nodes),
            issues: Vec::new(),
            open: scratch.open,
            read: 0,
            closers: scratch.closers,
        }
    }

    /// Rebase only the nodes and issues produced from this line. The
    /// full parser continues to use absolute offsets directly.
    pub(super) fn replacement_line(&mut self, start: u32) {
        let nodes = self.node_count();
        let issues = self.issues.len();
        self.line(0..self.source.len());
        let place = |span: Span| Span::new(start + span.start, start + span.end);
        for id in nodes..self.node_count() {
            let node = self.nodes.node_mut(NodeId::new(id));
            node.span = place(node.span);
        }
        for issue in &mut self.issues[issues..] {
            issue.span = place(issue.span);
        }
    }

    pub(super) fn finish(self) -> (NodeArena, Vec<SyntaxIssue>) {
        let end = self.source.len();
        self.finish_at(end)
    }

    /// The syntax, returning the scratch buffers for the next parse.
    pub(super) fn finish_at(mut self, end: usize) -> (NodeArena, Vec<SyntaxIssue>) {
        self.open.clear();
        self.close(NodeId::ROOT, end);
        let (arena, nodes) = self.nodes.finish();
        SCRATCH.with(|scratch| {
            scratch.set(Some(Scratch {
                nodes,
                open: self.open,
                closers: self.closers,
            }))
        });
        (arena, self.issues)
    }

    /// The index of the next node.
    pub(super) fn node_count(&self) -> usize {
        self.nodes.len()
    }

    /// Append the nodes of `arena` from index `from` on, each passed through
    /// `map`.
    pub(super) fn append(
        &mut self,
        arena: &NodeArena,
        from: usize,
        map: impl Fn(SyntaxNode) -> SyntaxNode,
    ) {
        self.nodes.append(arena, from, map);
    }

    /// Add a node without descendants. One that gets some is closed behind them.
    #[inline(always)]
    fn push(&mut self, kind: SyntaxKind, range: Range<usize>, parent: Option<NodeId>) -> NodeId {
        let id = NodeId::new(self.nodes.len());
        self.nodes.push(SyntaxNode {
            span: Span::from_usize(range.start, range.end),
            parent,
            past: id.index() as u32 + 1,
            kind,
        });
        id
    }

    /// End `node` at the source offset `end` and behind the nodes so far.
    #[inline(always)]
    fn close(&mut self, node: NodeId, end: usize) {
        let past = self.nodes.len() as u32;
        let node = self.nodes.node_mut(node);
        node.past = past;
        node.span.end = end as u32;
    }

    fn issue(&mut self, kind: CommandIssue, range: Range<usize>) {
        self.issues
            .push(Issue::new(kind, Span::from_usize(range.start, range.end)));
    }

    #[inline]
    fn mark(&self) -> Mark {
        Mark {
            nodes: self.nodes.len(),
            issues: self.issues.len(),
        }
    }

    fn rewind(&mut self, mark: Mark) {
        self.nodes.truncate(mark.nodes);
        self.issues.truncate(mark.issues);
    }

    /// The line at `range`, which excludes its line break. Arguments become
    /// nodes as they are found.
    pub(super) fn line(&mut self, range: Range<usize>) {
        let source = self.source;
        let bytes = &source.as_bytes()[..range.end];
        let line = self.push(SyntaxKind::Line, range.clone(), Some(NodeId::ROOT));
        let mut at = trim_start(source, range.clone());
        let mut end = at;
        // The innermost command, its nesting and the number of its arguments.
        let mut command = line;
        let mut depth = 0;
        let mut count = 0;
        let mut execute = Execute::default();
        while !is_separator(bytes, at) {
            let start = at;
            let mark = self.mark();
            self.open.clear();
            self.closers.clear();
            end = if count == 0 {
                argument_end(bytes, start, start, &mut self.closers)
            } else {
                self.argument(command, start, bytes)
            };
            if count == 0 || execute.runs(count, &source[start..end]) {
                self.rewind(mark);
                command = self.command(command, start..end);
                execute = Execute {
                    active: depth < MAX_COMMAND_DEPTH
                        && crate::command_name(&source[start..end]) == "execute",
                    ..Execute::default()
                };
                depth += 1;
                count = 0;
            }
            count += 1;
            at = skip_space(bytes, end);
        }
        // Every command reaches to the last argument.
        while command != line {
            self.close(command, end);
            command = self.nodes.node_mut(command).parent.unwrap_or(line);
        }
        if at < range.end {
            self.push(SyntaxKind::Comment, at..range.end, Some(line));
        }
        self.close(line, range.end);
    }

    /// Start the command named by the argument `name`.
    fn command(&mut self, parent: NodeId, name: Range<usize>) -> NodeId {
        let command = self.push(SyntaxKind::Command, name.clone(), Some(parent));
        let node = self.push(SyntaxKind::CommandName, name.clone(), Some(command));
        // The standalone completion API also accepts a bare selector. Retain
        // its structure beneath the lexical name rather than reparsing it in
        // a feature consumer; command binding still treats it as the name.
        if self.source.as_bytes()[name.start] == b'@' {
            self.value(node, name.clone(), 0, &[]);
            self.close(node, name.end);
        }
        command
    }

    /// Build the argument that starts at `start` and return where it ends.
    fn argument(&mut self, parent: NodeId, start: usize, bytes: &[u8]) -> usize {
        let stop = next_stop(bytes, start, &ARGUMENT_STOPS);
        if is_separator(bytes, stop) {
            self.word(parent, start..stop, 0);
            return stop;
        }
        let mut read = stop;
        if matches!(bytes[stop], b'{' | b'[') {
            let mark = self.mark();
            let end = if stop == start {
                self.container(parent, start, bytes, 0)
            } else {
                self.with_list(parent, start, stop, bytes)
            };
            match end {
                Some(end) if is_separator(bytes, end) => return end,
                _ => self.rewind(mark),
            }
            // Go on from there, with the same brackets open.
            read = self.read;
            let closers = self.open.iter().map(|&open| closer(bytes[open as usize]));
            self.closers.extend(closers);
        }
        let end = argument_end(bytes, start, read, &mut self.closers);
        self.trimmed_value(parent, start..end, 0, &[]);
        end
    }

    /// Build a selector or block name with the list at `open` in one pass, like
    /// [`Self::container`].
    fn with_list(
        &mut self,
        parent: NodeId,
        start: usize,
        open: usize,
        bytes: &[u8],
    ) -> Option<usize> {
        self.read = open;
        let (kind, head) = match bytes[start] {
            _ if bytes[open] != b'[' => return None,
            b'!' => return None,
            b'@' => (SyntaxKind::Selector, SyntaxKind::SelectorTarget),
            _ => (SyntaxKind::Word, SyntaxKind::Word),
        };
        let node = self.push(kind, start..open, Some(parent));
        self.push(head, start..open, Some(node));
        let end = self.container(node, open, bytes, 1)?;
        self.close(node, end);
        // Dots make all of a word a range.
        (kind == SyntaxKind::Selector || !has_double_dot(&bytes[start..end])).then_some(end)
    }

    /// Build the map or list that opens at `open` in one pass and return where
    /// it ends. Values end where their delimiters say; if anything else is
    /// around them, brackets do not match or strings are left open, the result
    /// is `None` and the caller has to rewind.
    fn container(
        &mut self,
        parent: NodeId,
        open: usize,
        bytes: &[u8],
        depth: usize,
    ) -> Option<usize> {
        self.read = open;
        if depth + 1 >= MAX_VALUE_DEPTH {
            return None;
        }
        let close = closer(bytes[open]);
        let kind = if close == b'}' {
            SyntaxKind::Map
        } else {
            SyntaxKind::List
        };
        self.open.push(open as u32);
        let node = self.push(kind, open..open, Some(parent));
        let mut start = open + 1;
        let end = loop {
            self.read = start;
            if *bytes.get(start)? == close {
                break start;
            }
            let entry = self.push(SyntaxKind::Entry, start..start, Some(node));
            let end = self.contained_value(entry, start, bytes, depth + 1)?;
            self.close(entry, end);
            self.read = end;
            match *bytes.get(end)? {
                b',' => start = end + 1,
                byte if byte == close => break end,
                _ => return None,
            }
        };
        self.open.pop();
        self.read = end + 1;
        self.close(node, end + 1);
        Some(end + 1)
    }

    /// Build the key and value of an entry of [`Self::container`] and return
    /// where the entry should end.
    fn contained_value(
        &mut self,
        entry: NodeId,
        mut from: usize,
        bytes: &[u8],
        depth: usize,
    ) -> Option<usize> {
        let mut separator = None;
        loop {
            let first = skip_space(bytes, from);
            // A string or word is a key if a separator follows.
            let (word, mut stop) = match *bytes.get(first)? {
                b'{' | b'[' => {
                    let end = self.container(entry, first, bytes, depth)?;
                    return Some(skip_space(bytes, end));
                }
                b'"' => {
                    let end = skip_quoted(bytes, first + 1);
                    (first..end, skip_space(bytes, end))
                }
                _ => {
                    let stop = next_stop(bytes, first, &CONTAINER_STOPS);
                    (from..stop, stop)
                }
            };
            let mark = *bytes.get(stop)?;
            if separator.is_none() && matches!(mark, b':' | b'=') {
                let key = trim_range(self.source, word);
                self.push(SyntaxKind::Key, key, Some(entry));
                separator = Some(mark);
                from = stop + 1;
                continue;
            }
            if bytes[first] == b'"' {
                self.push(SyntaxKind::String, word, Some(entry));
                return Some(stop);
            }
            // A value may have more separators, but an `=` behind a `:` is
            // the entry's real one.
            while bytes.get(stop) == Some(&b':')
                || (separator == Some(b'=') && bytes.get(stop) == Some(&b'='))
            {
                stop = next_stop(bytes, stop + 1, &CONTAINER_STOPS);
            }
            self.word(entry, trim_range(self.source, from..stop), depth);
            return Some(stop);
        }
    }

    /// Build a value without quotes and brackets.
    #[inline]
    fn word(&mut self, parent: NodeId, range: Range<usize>, depth: usize) {
        let kind = match self.source.as_bytes()[range.clone()].first() {
            None | Some(b'@' | b'!') => return self.trimmed_value(parent, range, depth, &[]),
            Some(b'~' | b'^') => SyntaxKind::Coordinate,
            _ => word_kind(&self.source[range.clone()]),
        };
        self.push(kind, range, Some(parent));
    }

    pub(super) fn value(
        &mut self,
        parent: NodeId,
        range: Range<usize>,
        depth: usize,
        jumps: &[Span],
    ) {
        self.trimmed_value(parent, trim_range(self.source, range), depth, jumps);
    }

    /// Arguments already exclude separators. Structured children
    /// and standalone values go through the whitespace-trimming wrapper.
    fn trimmed_value(&mut self, parent: NodeId, range: Range<usize>, depth: usize, jumps: &[Span]) {
        let source = self.source;
        let start = range.start;
        let text = &source[range.clone()];
        if depth >= MAX_VALUE_DEPTH {
            self.push(SyntaxKind::Error, range.clone(), Some(parent));
            self.issue(CommandIssue::TooDeep, range);
            return;
        }
        let kind = match text.as_bytes().first() {
            None => SyntaxKind::Missing,
            Some(b'"') => SyntaxKind::String,
            Some(b'@') => SyntaxKind::Selector,
            Some(b'{') => SyntaxKind::Map,
            Some(b'[') => SyntaxKind::List,
            Some(b'!') => SyntaxKind::Negated,
            Some(b'}' | b']') => SyntaxKind::Error,
            Some(b'~' | b'^') => SyntaxKind::Coordinate,
            _ => word_kind(text),
        };
        let is_container = matches!(kind, SyntaxKind::Map | SyntaxKind::List);
        // Shallow command values rarely repay an indexing pass.
        let index;
        let jumps = if is_container && depth == 2 && range.len() >= 512 {
            index = nested_spans(source.as_bytes(), range.clone());
            &index[..]
        } else {
            jumps
        };
        // One pass fails where it did before, and where recovery ends the value
        // elsewhere than its brackets.
        if is_container
            && self.open.binary_search(&(start as u32)).is_err()
            && (jumps.is_empty() || range.len() < MIN_JUMP || jump(jumps, start) == Some(range.end))
        {
            let mark = self.mark();
            let bytes = &source.as_bytes()[..range.end];
            if self.container(parent, start, bytes, depth) == Some(range.end) {
                return;
            }
            self.rewind(mark);
        }
        let node = self.push(kind, range.clone(), Some(parent));
        match kind {
            SyntaxKind::Error => {
                self.issue(CommandIssue::UnexpectedClose, range);
                return;
            }
            SyntaxKind::Selector => {
                let open = list_start(text).unwrap_or(text.len());
                self.push(SyntaxKind::SelectorTarget, start..start + open, Some(node));
                if open < text.len() {
                    self.value(node, start + open..range.end, depth + 1, jumps);
                }
            }
            SyntaxKind::Negated => self.value(node, start + 1..range.end, depth + 1, jumps),
            SyntaxKind::Map | SyntaxKind::List => {
                let bytes = text.as_bytes();
                let closed = bytes.last() == Some(&closer(bytes[0]));
                let end = range.end - usize::from(closed);
                self.entries(node, start + 1..end, depth + 1, jumps);
                if !closed {
                    self.push(SyntaxKind::Missing, end..end, Some(node));
                    self.issue(CommandIssue::UnclosedValue, end..end);
                }
            }
            SyntaxKind::Word => {
                // Attached block-state syntax retains the identifier and list
                // as distinct children without guessing a catalog argument type.
                let Some(open) = list_start(text) else { return };
                self.push(SyntaxKind::Word, start..start + open, Some(node));
                self.value(node, start + open..range.end, depth + 1, jumps);
            }
            SyntaxKind::String if !closed_string(text) => {
                self.issue(CommandIssue::UnclosedQuote, range);
                return;
            }
            _ => return,
        }
        self.close(node, range.end);
    }

    pub(super) fn entries(
        &mut self,
        parent: NodeId,
        range: Range<usize>,
        depth: usize,
        jumps: &[Span],
    ) {
        let bytes = self.source.as_bytes();
        split_entries(bytes, range, jumps, |entry, separator| {
            self.entry(parent, entry, separator, depth, jumps)
        });
    }

    fn entry(
        &mut self,
        parent: NodeId,
        range: Range<usize>,
        separator: Option<usize>,
        depth: usize,
        jumps: &[Span],
    ) {
        let entry = self.push(SyntaxKind::Entry, range.clone(), Some(parent));
        let mut value = range.clone();
        if let Some(separator) = separator {
            let key = trim_range(self.source, range.start..separator);
            self.push(SyntaxKind::Key, key, Some(entry));
            value.start = separator + 1;
        }
        self.value(entry, value, depth, jumps);
        self.close(entry, range.end);
    }
}

/// The kind of a word that starts like no other value.
fn word_kind(text: &str) -> SyntaxKind {
    let bytes = text.as_bytes();
    if has_double_dot(bytes) {
        return SyntaxKind::IntegerRange;
    }
    let is_number = match bytes[0] {
        b'0'..=b'9' if bytes.iter().all(u8::is_ascii_digit) => true,
        b'0'..=b'9' | b'+' | b'-' | b'.' | b'N' | b'i' | b'I' => text.parse::<f64>().is_ok(),
        b't' | b'f' if matches!(text, "true" | "false") => return SyntaxKind::Boolean,
        b'n' if text == "null" => return SyntaxKind::Null,
        b'n' => text.parse::<f64>().is_ok(),
        _ => false,
    };
    if is_number {
        SyntaxKind::Number
    } else {
        SyntaxKind::Word
    }
}

/// Where the list behind a selector or block name starts.
fn list_start(text: &str) -> Option<usize> {
    text.bytes().position(|byte| byte == b'[')
}

fn has_double_dot(bytes: &[u8]) -> bool {
    bytes.array_windows().any(|pair| pair == b"..")
}

/// Where `range` starts without leading whitespace.
fn trim_start(source: &str, range: Range<usize>) -> usize {
    range.end - source[range].trim_start().len()
}

/// Most structured keys and values have no surrounding whitespace.
/// Only decode Unicode when an edge could be whitespace.
#[inline]
fn trim_range(source: &str, range: Range<usize>) -> Range<usize> {
    let bytes = &source.as_bytes()[range.clone()];
    if bytes.is_empty()
        || ((b'!'..=0x7f).contains(&bytes[0]) && (b'!'..=0x7f).contains(&bytes[bytes.len() - 1]))
    {
        return range;
    }
    let start = trim_start(source, range.clone());
    start..start + source[start..range.end].trim_end().len()
}

fn closed_string(text: &str) -> bool {
    text.len() >= 2
        && text.ends_with('"')
        && text.as_bytes()[..text.len() - 1]
            .iter()
            .rev()
            .take_while(|&&byte| byte == b'\\')
            .count()
            % 2
            == 0
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::CommandSyntax;

    mod oracle {
        use std::ops::Range;

        pub(super) fn old_argument_ranges(
            source: &str,
            ranges: &mut Vec<Range<usize>>,
            stack: &mut Vec<u8>,
        ) {
            let bytes = source.as_bytes();
            ranges.clear();
            stack.clear();
            let mut start = 0;
            let mut i = 0;
            let mut quoted = false;
            let mut escaped = false;
            while i < bytes.len() {
                let byte = bytes[i];
                if !quoted && byte == b'#' {
                    if start < i {
                        ranges.push(start..i);
                    }
                    return;
                }
                if !quoted && stack.is_empty() {
                    if byte.is_ascii_whitespace() {
                        if start < i {
                            ranges.push(start..i);
                        }
                        escaped = false;
                        i += 1;
                        start = i;
                        continue;
                    }
                    if i > start && matches!(byte, b'~' | b'^') && bytes[start] == byte {
                        ranges.push(start..i);
                        start = i;
                    }
                }
                if byte == b'"' && !escaped {
                    quoted = !quoted;
                }
                if !quoted {
                    match byte {
                        b'{' => stack.push(b'}'),
                        b'[' => stack.push(b']'),
                        b'}' | b']' if stack.last() == Some(&byte) => {
                            stack.pop();
                        }
                        _ => {}
                    }
                }
                escaped = byte == b'\\' && !escaped;
                i += 1;
                // Adjacent quoted arguments do not require separating whitespace.
                if byte == b'"' && !quoted && stack.is_empty() {
                    ranges.push(start..i);
                    start = i;
                }
            }
            if start < i {
                ranges.push(start..i);
            }
        }

        pub(super) fn old_split_entries(
            source: &str,
            range: Range<usize>,
            found: &mut Vec<(Range<usize>, Option<usize>)>,
        ) {
            let mut start = range.start;
            let mut quoted = false;
            let mut escaped = false;
            let mut nesting = 0usize;
            let mut separator = None;
            for i in range.clone() {
                let b = source.as_bytes()[i];
                if b == b'"' && !escaped {
                    quoted = !quoted;
                }
                if !quoted {
                    match b {
                        b'{' | b'[' => nesting += 1,
                        b'}' | b']' => nesting = nesting.saturating_sub(1),
                        b'=' if nesting == 0
                            && separator
                                .is_none_or(|separator| source.as_bytes()[separator] == b':') =>
                        {
                            separator = Some(i)
                        }
                        b':' if nesting == 0 && separator.is_none() => separator = Some(i),
                        b',' if nesting == 0 => {
                            found.push((start..i, separator));
                            start = i + 1;
                            separator = None;
                        }
                        _ => {}
                    }
                }
                escaped = b == b'\\' && !escaped;
            }
            if start < range.end {
                found.push((start..range.end, separator));
            }
        }
    }

    #[test]
    fn indexed_entries_match_recovery_at_every_truncation() {
        let body = format!(
            r##"key={{a=[{{text:"{}\",]#"}},b:{}],c=3}},d=4"##,
            "x".repeat(600),
            "y".repeat(70)
        );
        for text in [
            body.clone(),
            body.replace("],c", "},c"),
            body.replace("},b", ",b"),
        ] {
            let jumps = nested_spans(text.as_bytes(), 0..text.len());
            assert!(!jumps.is_empty());
            for start in [0, 5, 8] {
                for end in start..=text.len() {
                    let mut actual = Vec::new();
                    split_entries(text.as_bytes(), start..end, &jumps, |range, separator| {
                        actual.push((range, separator));
                    });
                    let mut expected = Vec::new();
                    oracle::old_split_entries(&text, start..end, &mut expected);
                    assert_eq!(actual, expected, "{start}..{end}");
                }
            }
        }
    }

    #[test]
    fn structured_whitespace_and_numeric_kinds_match_standard_parsing() {
        for pad in ["", " ", "\t", "\u{b}", "\u{a0}", "\u{2003}"] {
            for word in [
                "",
                "δ",
                "abc",
                "inf",
                "NaN",
                "+Infinity",
                ".25",
                "-1e6",
                "0..3",
            ] {
                let text = format!("{pad}{word}{pad}");
                let range = trim_range(&text, 0..text.len());
                assert_eq!(&text[range.clone()], word);
                if word.is_empty() {
                    assert_eq!(range.start, text.len());
                }
                let syntax = CommandSyntax::value(&text);
                let node = syntax.nodes().nth(1).unwrap().1;
                assert_eq!(node.range(), range);
                assert_eq!(node.kind == SyntaxKind::Number, word.parse::<f64>().is_ok());
            }
        }
    }

    /// A value's nodes as kind, source range and subtree size, and its issues.
    type Shape = (
        Vec<(SyntaxKind, Range<usize>, usize)>,
        Vec<(CommandIssue, Span)>,
    );

    fn shape(nodes: &NodeArena, range: Range<usize>, issues: &[SyntaxIssue]) -> Shape {
        let nodes = range.map(|index| {
            let node = nodes[index];
            (node.kind, node.range(), node.past as usize - index)
        });
        let issues = issues.iter().map(|issue| (issue.kind, issue.span));
        (nodes.collect(), issues.collect())
    }

    /// The values at `ranges` without any use of [`Parser::container`].
    fn general_shape(source: &str, ranges: &[Range<usize>]) -> Shape {
        let mut parser = Parser::new(source);
        let brackets = (0..source.len()).filter(|at| matches!(source.as_bytes()[*at], b'{' | b'['));
        parser.open = brackets.map(|at| at as u32).collect();
        for range in ranges {
            parser.trimmed_value(NodeId::ROOT, range.clone(), 0, &[]);
        }
        let (nodes, issues) = parser.finish();
        shape(&nodes, 1..nodes.len(), &issues)
    }

    /// Random arguments, most of them structured, get the ranges of a scanner
    /// that reads byte by byte and the nodes of the general path.
    #[test]
    fn arguments_match_the_simple_scanners_and_the_general_path() {
        const PARTS: &[&str] = &[
            "a", "1", "-1.5", "..", "true", " ", "\t", "\n", "\u{2003}", "é", "\"", "\"b c\"",
            "\\", "\\\"", "{", "}", "[", "]", "{", "}", "[", "]", "{\"k\":", "[1,", "\"}", "}]",
            "~", "^", "#", "=", ":", ",", ",", "@e[", "!", "\u{b}",
        ];
        let mut seed = 0x2545_f491_4f6c_dd1du64;
        let mut next = |bound: usize| {
            seed ^= seed << 13;
            seed ^= seed >> 7;
            seed ^= seed << 17;
            (seed % bound as u64) as usize
        };
        let (mut closers, mut ranges) = (Vec::new(), Vec::new());
        for round in 0..40_000 {
            let mut text = String::from("x ");
            for _ in 0..next(24) {
                text.push_str(PARTS[next(PARTS.len())]);
            }
            if round % 50 == 0 {
                // Deep and long enough for the depth limits and `nested_spans`.
                let depth = [3, 70, 126, 127, 128, 129][next(6)];
                let inner = text.split_off(2);
                let long = "1,".repeat(next(400));
                text = format!("x {}{long}{inner}{}", "[".repeat(depth), "]".repeat(depth));
            }
            oracle::old_argument_ranges(&text, &mut ranges, &mut closers);
            let general = general_shape(&text, &ranges[1..]);
            let (nodes, issues) = {
                let mut parser = Parser::new(&text);
                parser.line(0..text.len());
                parser.finish()
            };
            // Behind the document, line, command and name; before a comment.
            let command = nodes[2];
            assert_eq!(command.span.end as usize, ranges.last().unwrap().end);
            let actual = shape(&nodes, 4..command.past as usize, &issues);
            assert_eq!(actual, general, "{text:?}");

            let mut found = Vec::new();
            split_entries(text.as_bytes(), 0..text.len(), &[], |range, separator| {
                found.push((range, separator))
            });
            let mut old = Vec::new();
            oracle::old_split_entries(&text, 0..text.len(), &mut old);
            assert_eq!(found, old, "{text:?}");
        }
    }
}
