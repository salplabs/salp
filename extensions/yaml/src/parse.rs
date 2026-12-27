//! A recovering reader for the YAML that pack authoring uses: block mappings
//! and sequences, flow collections, plain and quoted scalars, comments and
//! `|`/`>` block text, anchors, aliases and `<<` merge keys, with YAML 1.2
//! core-schema scalars. Tags, complex keys and several documents in one file
//! are errors.
//!
//! An alias copies its anchor's value with every range set to the alias, so
//! diagnostics about the copy point at the alias that made it.
//!
//! A problem in one member becomes an issue and a missing value; the rest of
//! the file is still read.

use std::collections::HashSet;
use std::ops::Range;

use salp_extension::Scalar;

const MAX_DEPTH: usize = 120;
pub(crate) const TAB_INDENT_ERROR: &str = "tabs cannot indent YAML";
/// Values that aliases may copy in one document, so nested aliases cannot
/// grow it exponentially.
const MAX_COPIED: usize = 100_000;

#[derive(Debug, Clone, PartialEq)]
pub enum Node {
    Object(Vec<(Key, Node)>, Range<usize>),
    Array(Vec<Node>, Range<usize>),
    Scalar(Scalar, Range<usize>),
    Missing(Range<usize>),
}

impl Node {
    pub(crate) fn scalar_at(&self, range: &Range<usize>) -> Option<&Scalar> {
        match self {
            Self::Object(members, _) => {
                members.iter().find_map(|(_, value)| value.scalar_at(range))
            }
            Self::Array(items, _) => items.iter().find_map(|item| item.scalar_at(range)),
            Self::Scalar(value, authored) if authored == range => Some(value),
            _ => None,
        }
    }

    pub fn range(&self) -> Range<usize> {
        match self {
            Self::Object(_, range)
            | Self::Array(_, range)
            | Self::Scalar(_, range)
            | Self::Missing(range) => range.clone(),
        }
    }
}

#[derive(Debug, Clone, PartialEq)]
pub struct Key {
    pub name: String,
    pub range: Range<usize>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Issue {
    pub message: String,
    pub range: Range<usize>,
}

type Result<T> = std::result::Result<T, Issue>;

fn issue(message: impl Into<String>, range: Range<usize>) -> Issue {
    Issue {
        message: message.into(),
        range,
    }
}

pub struct Parsed {
    pub root: Node,
    pub issues: Vec<Issue>,
    /// Anchored values that aliases copied.
    pub repeated: Vec<Range<usize>>,
}

pub fn parse(source: &str) -> Parsed {
    let mut reader = Reader::new(source);
    reader.skip_document_start();
    let root = match reader.peek() {
        None => Node::Scalar(Scalar::Null, 0..source.len()),
        Some(line) if line.is_document_marker("...") => {
            Node::Scalar(Scalar::Null, line.offset..line.offset)
        }
        Some(line) => {
            let indent = line.indent.expect("peek skips blank lines");
            reader.block(indent).unwrap_or_else(|error| {
                reader.issues.push(error);
                Node::Missing(0..source.len())
            })
        }
    };
    if reader
        .peek()
        .is_some_and(|line| line.is_document_marker("..."))
    {
        reader.next();
    }
    if let Some(line) = reader.peek() {
        let start = line.offset;
        let message = if line.is_document_marker("---") {
            "several YAML documents in one file are not supported"
        } else {
            "unexpected content after the document"
        };
        reader.issues.push(issue(message, start..source.len()));
    }
    Parsed {
        root,
        issues: reader.issues,
        repeated: reader.anchors.repeated,
    }
}

/// Anchored values, for aliases to copy.
#[derive(Default)]
struct Anchors {
    /// Names with their value and its node count; a later definition of a
    /// name replaces an earlier one.
    defined: Vec<(String, Node, usize)>,
    copied: usize,
    repeated: Vec<Range<usize>>,
}

impl Anchors {
    fn define(&mut self, name: &str, node: &Node) {
        self.defined
            .push((name.to_owned(), node.clone(), size(node)));
    }

    fn alias(&mut self, name: &str, range: Range<usize>) -> Result<Node> {
        let Some((_, node, size)) = self
            .defined
            .iter()
            .rev()
            .find(|(defined, ..)| defined == name)
        else {
            return Err(issue(format!("undefined alias \"{name}\""), range));
        };
        self.copied += size;
        if self.copied > MAX_COPIED {
            return Err(issue("aliases repeat too many values", range));
        }
        if !self.repeated.contains(&node.range()) {
            self.repeated.push(node.range());
        }
        Ok(relocate(node, &range))
    }
}

fn size(node: &Node) -> usize {
    1 + match node {
        Node::Object(members, _) => members.iter().map(|(_, value)| 1 + size(value)).sum(),
        Node::Array(items, _) => items.iter().map(size).sum(),
        Node::Scalar(..) | Node::Missing(_) => 0,
    }
}

/// A copy of `node` with every range set to `range`.
fn relocate(node: &Node, range: &Range<usize>) -> Node {
    match node {
        Node::Object(members, _) => Node::Object(
            members
                .iter()
                .map(|(key, value)| {
                    let key = Key {
                        name: key.name.clone(),
                        range: range.clone(),
                    };
                    (key, relocate(value, range))
                })
                .collect(),
            range.clone(),
        ),
        Node::Array(items, _) => Node::Array(
            items.iter().map(|item| relocate(item, range)).collect(),
            range.clone(),
        ),
        Node::Scalar(value, _) => Node::Scalar(value.clone(), range.clone()),
        Node::Missing(_) => Node::Missing(range.clone()),
    }
}

/// A plain `<<` key; a quoted one is an ordinary key.
fn is_merge(key: &Key) -> bool {
    key.name == "<<" && key.range.len() == 2
}

/// `members` with each `<<` member replaced by the members of the mappings
/// it names, except keys the mapping writes itself or an earlier merge gave.
fn merge(members: Vec<(Key, Node)>, issues: &mut Vec<Issue>) -> Vec<(Key, Node)> {
    if !members.iter().any(|(key, _)| is_merge(key)) {
        return members;
    }
    let written: Vec<String> = members
        .iter()
        .filter(|(key, _)| !is_merge(key))
        .map(|(key, _)| key.name.clone())
        .collect();
    let mut merged: Vec<(Key, Node)> = Vec::with_capacity(members.len());
    for (key, value) in members {
        if !is_merge(&key) {
            merged.push((key, value));
            continue;
        }
        let sources = match value {
            Node::Array(items, _) => items,
            value => vec![value],
        };
        for source in sources {
            let members = match source {
                Node::Object(members, _) => members,
                Node::Missing(_) => continue,
                other => {
                    issues.push(issue(
                        "a merge key takes a mapping or a list of mappings",
                        other.range(),
                    ));
                    continue;
                }
            };
            for (key, value) in members {
                let taken = written.contains(&key.name)
                    || merged.iter().any(|(other, _)| other.name == key.name);
                if !taken {
                    merged.push((key, value));
                }
            }
        }
    }
    merged
}

/// The name of an anchor or alias at the start of `text`, after its `&` or
/// `*`, and the text after the name.
fn property_name(text: &str) -> (&str, &str) {
    let text = &text[1..];
    let end = text
        .find(|ch: char| ch.is_whitespace() || matches!(ch, ',' | '[' | ']' | '{' | '}'))
        .unwrap_or(text.len());
    (&text[..end], &text[end..])
}

/// A source line. `offset` is the byte offset of `text`, which has its
/// indentation, trailing comment and trailing space removed.
#[derive(Debug, Clone, Copy)]
struct Line<'s> {
    /// Leading spaces, or `None` for a blank or comment-only line.
    indent: Option<usize>,
    text: &'s str,
    /// The whole line without its line break.
    raw: &'s str,
    /// The byte offset of `raw`.
    start: usize,
    offset: usize,
}

impl Line<'_> {
    fn end(&self) -> usize {
        self.offset + self.text.len()
    }

    fn range(&self) -> Range<usize> {
        self.offset..self.end()
    }

    fn is_item(&self) -> bool {
        is_item(self.text)
    }

    fn is_document_marker(&self, marker: &str) -> bool {
        self.indent == Some(0) && self.text == marker
    }
}

pub(crate) fn is_item(text: &str) -> bool {
    text == "-" || text.starts_with("- ") || text.starts_with("-\t")
}

struct Reader<'s> {
    source: &'s str,
    lines: Vec<Line<'s>>,
    index: usize,
    /// The rest of a `- ` line, read as a line of its own at its column.
    front: Option<Line<'s>>,
    depth: usize,
    issues: Vec<Issue>,
    anchors: Anchors,
}

impl<'s> Reader<'s> {
    fn new(source: &'s str) -> Self {
        let mut start = 0;
        let lines = source
            .split_terminator('\n')
            .map(|line| {
                let raw = line.strip_suffix('\r').unwrap_or(line);
                let spaces = raw.len() - raw.trim_start_matches(' ').len();
                let rest = &raw[spaces..];
                let text = strip_comment(rest).trim_end();
                let parsed = Line {
                    indent: (!text.is_empty()).then_some(spaces),
                    text,
                    raw,
                    start,
                    offset: start + spaces,
                };
                start += line.len() + 1;
                parsed
            })
            .collect();
        Self {
            source,
            lines,
            index: 0,
            front: None,
            depth: 0,
            issues: Vec::new(),
            anchors: Anchors::default(),
        }
    }

    fn peek(&mut self) -> Option<Line<'s>> {
        if self.front.is_some() {
            return self.front;
        }
        while self
            .lines
            .get(self.index)
            .is_some_and(|line| line.indent.is_none())
        {
            self.index += 1;
        }
        self.lines.get(self.index).copied()
    }

    fn next(&mut self) -> Option<Line<'s>> {
        let line = self.peek();
        if self.front.take().is_none() {
            self.index += 1;
            if let Some(line) = line.filter(|line| line.text.starts_with('\t')) {
                self.issues
                    .push(issue(TAB_INDENT_ERROR, line.offset..line.offset + 1));
            }
        }
        line
    }

    fn skip_document_start(&mut self) {
        if self
            .peek()
            .is_some_and(|line| line.is_document_marker("---"))
        {
            self.next();
        }
    }

    fn block(&mut self, indent: usize) -> Result<Node> {
        self.depth += 1;
        let result = self.block_at(indent);
        self.depth -= 1;
        result
    }

    fn block_at(&mut self, indent: usize) -> Result<Node> {
        let line = self.peek().expect("block starts at a line");
        if self.depth >= MAX_DEPTH {
            return Err(issue("YAML exceeds maximum nesting", line.range()));
        }
        if line.is_document_marker("---") || line.is_document_marker("...") {
            return Err(issue(
                "several YAML documents in one file are not supported",
                line.range(),
            ));
        }
        if line.is_item() {
            return Ok(self.sequence(indent));
        }
        if key_of(line.text).is_some() {
            return Ok(self.mapping(indent));
        }
        self.next();
        // A value on its own line continues at its own indentation; only
        // the document's own value has no parent to stay past.
        let parent = (self.depth > 1).then(|| indent.saturating_sub(1));
        self.inline(line, line.text, parent)
    }

    fn sequence(&mut self, indent: usize) -> Node {
        let first = self.peek().expect("sequence starts at a line");
        let mut items = Vec::new();
        let mut range = first.offset..first.offset;
        while let Some(line) = self.peek() {
            if line.indent != Some(indent) || !line.is_item() {
                break;
            }
            self.next();
            let rest = line.text[1..].trim_start();
            let item = if rest.is_empty() {
                self.nested(indent, line.end(), false)
            } else {
                let column = indent + line.text.len() - rest.len();
                let virtual_line = Line {
                    indent: Some(column),
                    text: rest,
                    offset: line.end() - rest.len(),
                    ..line
                };
                if key_of(rest).is_some() || is_item(rest) {
                    self.front = Some(virtual_line);
                    self.block(column)
                } else {
                    // Block text and flow lines are indented past the
                    // sequence, not past the item's content.
                    self.inline(virtual_line, rest, Some(indent))
                }
            };
            let item = item.unwrap_or_else(|error| {
                self.issues.push(error);
                Node::Missing(line.range())
            });
            range.end = range.end.max(item.range().end).max(line.end());
            items.push(item);
        }
        Node::Array(items, range)
    }

    fn mapping(&mut self, indent: usize) -> Node {
        let first = self.peek().expect("mapping starts at a line");
        let mut members: Vec<(Key, Node)> = Vec::new();
        let mut seen = HashSet::new();
        let mut range = first.offset..first.offset;
        while let Some(line) = self.peek() {
            let Some(line_indent) = line.indent else {
                break;
            };
            if line_indent < indent
                || line.is_document_marker("---")
                || line.is_document_marker("...")
            {
                break;
            }
            self.next();
            if line_indent > indent {
                self.issues
                    .push(issue("unexpected indentation", line.range()));
                continue;
            }
            let Some(found) = key_of(line.text) else {
                self.issues
                    .push(issue("expected a mapping member", line.range()));
                continue;
            };
            let key_text = line.text[..found.end - 1].trim_end();
            let key = Key {
                name: found.name,
                range: line.offset..line.offset + key_text.len(),
            };
            let property = key_text.starts_with(['&', '*', '!']);
            if property {
                self.issues.push(issue(
                    "anchors, aliases and tags on keys are not supported",
                    key.range.clone(),
                ));
            } else if !is_merge(&key) && !seen.insert(key.name.clone()) {
                self.issues.push(issue(
                    format!("duplicate key \"{}\"", key.name),
                    key.range.clone(),
                ));
            }
            let rest = line.text[found.end..].trim();
            let value = if rest.is_empty() {
                self.nested(indent, line.end(), true)
            } else {
                self.inline(line, rest, Some(indent))
            };
            let value = value.unwrap_or_else(|error| {
                self.issues.push(error);
                Node::Missing(line.end() - rest.len()..line.end())
            });
            range.end = range.end.max(value.range().end).max(line.end());
            if !property {
                members.push((key, value));
            }
        }
        Node::Object(merge(members, &mut self.issues), range)
    }

    /// The value of a `key:` or `-` line with nothing after it.
    fn nested(
        &mut self,
        indent: usize,
        at: usize,
        allow_indentless_sequence: bool,
    ) -> Result<Node> {
        match self.peek() {
            Some(line) if line.indent.is_some_and(|next| next > indent) => {
                self.block(line.indent.unwrap())
            }
            Some(line)
                if allow_indentless_sequence && line.indent == Some(indent) && line.is_item() =>
            {
                Ok(self.sequence(indent))
            }
            _ => Ok(Node::Scalar(Scalar::Null, at..at)),
        }
    }

    /// A value written on the line of its key or `-`. Its other lines are
    /// indented past `parent`.
    fn inline(&mut self, line: Line<'s>, text: &'s str, parent: Option<usize>) -> Result<Node> {
        let past = |indent: usize| parent.is_none_or(|parent| indent > parent);
        let start = line.end() - text.len();
        if text.starts_with('&') {
            return self.anchored(line, text, parent);
        }
        if text.starts_with('*') {
            let (name, rest) = property_name(text);
            if name.is_empty() || !rest.is_empty() {
                return Err(issue(
                    "an alias is `*` and an anchor name",
                    start..line.end(),
                ));
            }
            return self.anchors.alias(name, start..line.end());
        }
        if text.starts_with(['!', '?']) {
            return Err(issue(
                "tags and complex keys are not supported",
                start..line.end(),
            ));
        }
        if text.starts_with(['|', '>']) {
            return self.block_scalar(text, parent, start);
        }
        if text.starts_with(['[', '{']) {
            // Let Brackets handle comments in the context of the whole flow.
            let mut flow = self.source[start..line.start + line.raw.len()].to_owned();
            let mut brackets = Brackets::default();
            while !brackets.balanced(&mut flow) {
                // Lines were split without the previous line's quote state. Inside a
                // quoted scalar even a line starting with # is part of the value.
                if brackets.quote.is_some() {
                    let Some(next) = self.lines.get_mut(self.index) else {
                        break;
                    };
                    let indent = next.offset - next.start;
                    let raw = &next.raw[indent..];
                    if raw.trim().is_empty() {
                        self.index += 1;
                        continue;
                    }
                    if !past(indent) {
                        break;
                    }
                    next.indent = Some(indent);
                    next.text = raw;
                }
                let Some(next) = self.peek() else { break };
                let continues = next.indent.is_some_and(past) || next.text.starts_with([']', '}']);
                if !continues {
                    break;
                }
                self.next();
                // Pad the gap so flow offsets stay source offsets.
                flow.extend(
                    self.source[start + flow.len()..next.offset]
                        .bytes()
                        .map(|byte| match byte {
                            b'\n' | b'\r' => char::from(byte),
                            _ => ' ',
                        }),
                );
                flow.push_str(&next.raw[next.offset - next.start..]);
            }
            let mut reader = Flow {
                text: &flow,
                start,
                index: 0,
                depth: self.depth,
                anchors: &mut self.anchors,
            };
            let node = reader.value()?;
            reader.end()?;
            return Ok(node);
        }
        self.block_atom(line, text, parent)
    }

    fn block_atom(&mut self, line: Line<'s>, text: &'s str, parent: Option<usize>) -> Result<Node> {
        let start = line.end() - text.len();
        let quoted = text.starts_with(['"', '\'']);
        let mut end = line.end();
        if quoted && closing_quote(text, 0).is_none() {
            let mut next_index = self.index;
            let mut scanned = 1;
            for next in &self.lines[self.index..] {
                if !next.raw.trim().is_empty()
                    && (parent.is_some_and(|indent| next.offset - next.start <= indent)
                        || next.is_document_marker("---")
                        || next.is_document_marker("..."))
                {
                    break;
                }
                next_index += 1;
                let line_end = next.start + next.raw.len();
                let quoted = &self.source.as_bytes()[start..line_end];
                if let Some(close) = find_quote(quoted, quoted[0], &mut scanned) {
                    end = start + close + 1;
                    let tail = &self.source[end..line_end];
                    if !strip_comment(tail).trim().is_empty() || tail.starts_with('#') {
                        return Err(issue(
                            "unexpected content after a quoted scalar",
                            end..line_end,
                        ));
                    }
                    self.index = next_index;
                    break;
                }
            }
        } else if !quoted {
            let mut last_index = self.index;
            for (index, next) in self.lines.iter().enumerate().skip(self.index) {
                if next.raw.trim().is_empty() {
                    continue;
                }
                if next.indent.is_none()
                    || next.is_document_marker("---")
                    || next.is_document_marker("...")
                    || parent.is_some_and(|indent| next.offset - next.start <= indent)
                    || key_of(next.text).is_some()
                    || next.is_item()
                {
                    break;
                }
                end = next.end();
                last_index = index + 1;
            }
            if last_index > self.index {
                if separator(text).is_some() {
                    return Err(issue(
                        "a plain scalar cannot contain a mapping separator",
                        start..line.end(),
                    ));
                }
                let mut value = text.to_owned();
                let mut blank = 0;
                for next in &self.lines[self.index..last_index] {
                    if next.text.is_empty() {
                        blank += 1;
                    } else {
                        if blank == 0 {
                            value.push(' ');
                        } else {
                            value.extend(std::iter::repeat_n('\n', blank));
                        }
                        value.push_str(next.text);
                        blank = 0;
                    }
                }
                self.index = last_index;
                return Ok(Node::Scalar(Scalar::String(value), start..end));
            }
        }
        let value =
            scalar(&self.source[start..end]).map_err(|message| issue(message, start..end))?;
        Ok(Node::Scalar(value, start..end))
    }

    /// A value after an `&anchor`, on its line or below it.
    fn anchored(&mut self, line: Line<'s>, text: &'s str, parent: Option<usize>) -> Result<Node> {
        let start = line.end() - text.len();
        let (name, rest) = property_name(text);
        let rest = rest.trim_start();
        if name.is_empty() {
            return Err(issue("expected an anchor name", start..start + 1));
        }
        if rest.starts_with(['&', '*']) {
            return Err(issue(
                "an anchor takes a value, not another anchor or an alias",
                start..line.end(),
            ));
        }
        if key_of(rest).is_some() {
            return Err(issue(
                "anchors, aliases and tags on keys are not supported",
                start..line.end(),
            ));
        }
        let node = if !rest.is_empty() {
            self.inline(line, rest, parent)?
        } else if let Some(parent) = parent {
            self.nested(parent, line.end(), key_of(line.text).is_some())?
        } else {
            match self.peek() {
                Some(next) => self.block(next.indent.expect("peek skips blank lines"))?,
                None => Node::Scalar(Scalar::Null, line.end()..line.end()),
            }
        };
        self.anchors.define(name, &node);
        Ok(node)
    }

    fn block_scalar(&mut self, header: &str, parent: Option<usize>, start: usize) -> Result<Node> {
        let header_range = start..start + header.len();
        let folded = header.starts_with('>');
        let mut chomp = None;
        let mut explicit_indent = None;
        for marker in header.bytes().skip(1) {
            match marker {
                b'-' | b'+' if chomp.is_none() => chomp = Some(marker),
                b'1'..=b'9' if explicit_indent.is_none() => {
                    explicit_indent = Some(parent.unwrap_or(0) + usize::from(marker - b'0'));
                }
                _ => return Err(issue("invalid block scalar header", header_range)),
            }
        }
        let mut width = explicit_indent;
        let mut body = Vec::new();
        let mut end = header_range.end;
        while let Some(line) = self.lines.get(self.index) {
            let spaces = line.offset - line.start;
            let blank = spaces == line.raw.len();
            if !blank {
                if line.is_document_marker("---")
                    || line.is_document_marker("...")
                    || parent.is_some_and(|parent| spaces <= parent)
                    || width.is_some_and(|width| spaces < width)
                {
                    break;
                }
                width.get_or_insert(spaces);
            }
            self.index += 1;
            end = line.start + line.raw.len();
            body.push((*line, spaces, end < self.source.len()));
        }
        let width = width.unwrap_or(0);
        let last_content = body
            .iter()
            .rposition(|(line, spaces, _)| *spaces < line.raw.len() || *spaces > width);
        let mut value = String::new();
        for (index, (line, spaces, has_break)) in body.iter().enumerate() {
            let part = &line.raw[width.min(*spaces)..];
            value.push_str(part);
            if !has_break {
                continue;
            }
            let Some(last_content) = last_content else {
                value.push('\n');
                continue;
            };
            let next = body
                .get(index + 1)
                .map(|(line, spaces, _)| &line.raw[width.min(*spaces)..]);
            if folded && index < last_content && !part.is_empty() && !part.starts_with([' ', '\t'])
            {
                match next {
                    Some("")
                        if body[index + 1..=last_content]
                            .iter()
                            .find_map(|(line, spaces, _)| {
                                let part = &line.raw[width.min(*spaces)..];
                                (!part.is_empty()).then_some(part)
                            })
                            .is_some_and(|part| !part.starts_with([' ', '\t'])) =>
                    {
                        continue
                    }
                    Some(next) if !next.is_empty() && !next.starts_with([' ', '\t']) => {
                        value.push(' ');
                        continue;
                    }
                    _ => {}
                }
            }
            value.push('\n');
        }
        if chomp != Some(b'+') {
            let stripped = value.trim_end_matches('\n').len();
            let clip = chomp.is_none() && last_content.is_some() && stripped < value.len();
            value.truncate(stripped + usize::from(clip));
        }
        Ok(Node::Scalar(Scalar::String(value), start..end))
    }
}

pub(crate) struct FoundKey {
    pub name: String,
    /// The byte after the key's `:`.
    pub end: usize,
}

/// The key of a `key: value` line.
pub(crate) fn key_of(text: &str) -> Option<FoundKey> {
    if text.starts_with("? ") {
        return None;
    }
    if text.starts_with(['"', '\'']) {
        let close = closing_quote(text, 0)?;
        let after = &text[close + 1..];
        if !after.starts_with(':') || !(after.len() == 1 || after[1..].starts_with([' ', '\t'])) {
            return None;
        }
        let name = match scalar(&text[..=close]).ok()? {
            Scalar::String(name) => name,
            _ => return None,
        };
        return Some(FoundKey {
            name,
            end: close + 2,
        });
    }
    let colon = separator(text)?;
    if colon == 0 || is_item(text) || text.starts_with(['[', '{']) {
        return None;
    }
    Some(FoundKey {
        name: text[..colon].trim().to_owned(),
        end: colon + 1,
    })
}

/// The first `:` followed by a space or the end of the text.
fn separator(text: &str) -> Option<usize> {
    text.match_indices(':')
        .map(|(at, _)| at)
        .find(|at| matches!(text.as_bytes().get(at + 1), None | Some(b' ' | b'\t')))
}

/// The byte offset of the quote closing the string that opens at `open`.
pub(crate) fn closing_quote(text: &str, open: usize) -> Option<usize> {
    let bytes = text.as_bytes();
    find_quote(bytes, bytes[open], &mut (open + 1))
}

/// The byte offset of the quote closing a string that `index` is in. Without
/// one, `index` is where to go on once there is more text after a line break.
fn find_quote(bytes: &[u8], quote: u8, index: &mut usize) -> Option<usize> {
    while let Some(&byte) = bytes.get(*index) {
        if byte == quote {
            if quote == b'\'' && bytes.get(*index + 1) == Some(&b'\'') {
                *index += 1;
            } else {
                return Some(*index);
            }
        } else if byte == b'\\' && quote == b'"' {
            *index += 1;
        }
        *index += 1;
    }
    None
}

/// Whether a quote at `index` opens a quoted scalar rather than sitting
/// inside a plain one, as in `Don't`.
fn opens_quote(bytes: &[u8], index: usize) -> bool {
    index == 0
        || matches!(
            bytes[index - 1],
            b' ' | b'\t' | b'[' | b'{' | b',' | b':' | b'-' | b'?'
        )
}

pub(crate) fn strip_comment(text: &str) -> &str {
    let mut index = 0;
    let bytes = text.as_bytes();
    while index < bytes.len() {
        match bytes[index] {
            b'"' | b'\'' if opens_quote(bytes, index) => match closing_quote(text, index) {
                Some(close) => index = close,
                None => return text,
            },
            b'#' if index == 0 || bytes[index - 1].is_ascii_whitespace() => return &text[..index],
            _ => {}
        }
        index += 1;
    }
    text
}

/// A colon inside a plain flow scalar is literal unless it separates a key.
fn plain_key_end(bytes: &[u8], index: usize) -> bool {
    bytes[index] == b':'
        && matches!(
            bytes.get(index + 1),
            None | Some(b' ' | b'\t' | b'\r' | b'\n' | b',' | b'}')
        )
}

/// Whether every bracket outside quotes is closed, for text that grows.
#[derive(Default)]
struct Brackets {
    depth: i32,
    /// A quote inside a plain value, as in rock 'n roll, is literal.
    scalar_start: bool,
    after_quoted_scalar: bool,
    /// Everything before this is counted.
    index: usize,
    /// The quote that the text up to `index` leaves open.
    quote: Option<u8>,
}

impl Brackets {
    /// Count new brackets and drop a trailing comment using the same quote state.
    fn balanced(&mut self, text: &mut String) -> bool {
        let bytes = text.as_bytes();
        loop {
            if let Some(quote) = self.quote {
                match find_quote(bytes, quote, &mut self.index) {
                    Some(close) => self.index = close + 1,
                    None => return false,
                }
                self.quote = None;
                self.after_quoted_scalar = true;
            }
            let Some(&byte) = bytes.get(self.index) else {
                return self.depth <= 0;
            };
            match byte {
                b'"' | b'\'' if self.scalar_start => self.quote = Some(byte),
                b'#' if self.index > 0 && bytes[self.index - 1].is_ascii_whitespace() => {
                    text.truncate(self.index);
                    return self.depth <= 0;
                }
                b'&' if self.scalar_start => {
                    let (_, rest) = property_name(&text[self.index..]);
                    self.index = text.len() - rest.len();
                    continue;
                }
                b'[' | b'{' => self.depth += 1,
                b']' | b'}' => self.depth -= 1,
                _ => {}
            }
            if !byte.is_ascii_whitespace() {
                self.scalar_start = matches!(byte, b'[' | b'{' | b',')
                    || plain_key_end(bytes, self.index)
                    || (byte == b':' && self.after_quoted_scalar);
                self.after_quoted_scalar = false;
            }
            self.index += 1;
        }
    }
}

/// A scalar in the YAML 1.2 core schema.
pub fn scalar(text: &str) -> std::result::Result<Scalar, &'static str> {
    let value = text.trim();
    if let Some(inner) = value.strip_prefix('"') {
        if closing_quote(value, 0) != Some(value.len() - 1) {
            return Err("unterminated string");
        }
        return unescape(&fold_quoted(&inner[..inner.len() - 1], true)).map(Scalar::String);
    }
    if value.starts_with('\'') {
        if closing_quote(value, 0) != Some(value.len() - 1) {
            return Err("unterminated string");
        }
        return Ok(Scalar::String(
            fold_quoted(&value[1..value.len() - 1], false).replace("''", "'"),
        ));
    }
    Ok(match value {
        "" | "~" | "null" | "Null" | "NULL" => Scalar::Null,
        "true" | "True" | "TRUE" => Scalar::Bool(true),
        "false" | "False" | "FALSE" => Scalar::Bool(false),
        _ if is_number(value) => Scalar::NumberLiteral(decimal(value)?),
        _ if value
            .strip_prefix(['-', '+'])
            .unwrap_or(value)
            .eq_ignore_ascii_case(".inf")
            || value.eq_ignore_ascii_case(".nan") =>
        {
            return Err("number must be finite")
        }
        _ if separator(value).is_some() => {
            return Err("a plain scalar cannot contain a mapping separator")
        }
        _ => match radix(value, "0x", 16).or_else(|| radix(value, "0o", 8)) {
            Some(number) => Scalar::NumberLiteral(number?.to_string()),
            None => Scalar::String(value.to_owned()),
        },
    })
}

fn radix(value: &str, prefix: &str, base: u32) -> Option<std::result::Result<u64, &'static str>> {
    let digits = value.strip_prefix(prefix)?;
    (!digits.is_empty() && digits.chars().all(|digit| digit.is_digit(base)))
        .then(|| u64::from_str_radix(digits, base).map_err(|_| "integer is out of range"))
}

fn decimal(text: &str) -> std::result::Result<String, &'static str> {
    let unsigned = text.strip_prefix(['-', '+']).unwrap_or(text);
    let (mantissa, exponent) = unsigned
        .find(['e', 'E'])
        .map_or((unsigned, ""), |at| unsigned.split_at(at));
    let (whole, fraction) = mantissa
        .split_once('.')
        .map_or((mantissa, None), |(whole, fraction)| {
            (whole, Some(fraction))
        });
    let whole = whole.trim_start_matches('0');
    let mut out = String::new();
    if text.starts_with('-') {
        out.push('-');
    }
    out.push_str(if whole.is_empty() { "0" } else { whole });
    if let Some(fraction) = fraction {
        out.push('.');
        out.push_str(if fraction.is_empty() { "0" } else { fraction });
    }
    out.push_str(exponent);
    if fraction.is_none() && exponent.is_empty() {
        if out.starts_with('-') {
            out.parse::<i64>().map_err(|_| "integer is out of range")?;
        } else {
            out.parse::<u64>().map_err(|_| "integer is out of range")?;
        }
    } else if !out.parse::<f64>().is_ok_and(f64::is_finite) {
        return Err("number must be finite");
    }
    Ok(out)
}

fn fold_quoted(text: &str, escapes: bool) -> std::borrow::Cow<'_, str> {
    if !text.contains('\n') {
        return text.into();
    }
    let mut out = String::new();
    let mut rest = text;
    while let Some((line, after)) = rest.split_once('\n') {
        let line = line.trim_end_matches([' ', '\t', '\r']);
        let escaped =
            escapes && line.bytes().rev().take_while(|&byte| byte == b'\\').count() % 2 != 0;
        out.push_str(if escaped {
            &line[..line.len() - 1]
        } else {
            line
        });
        rest = after.trim_start_matches([' ', '\t']);
        let mut breaks = 0;
        while let Some(after) = rest
            .strip_prefix("\r\n")
            .or_else(|| rest.strip_prefix('\n'))
        {
            breaks += 1;
            rest = after.trim_start_matches([' ', '\t']);
        }
        if breaks > 0 {
            out.extend(std::iter::repeat_n('\n', breaks));
        } else if !escaped {
            out.push(' ');
        }
    }
    out.push_str(rest);
    out.into()
}

/// `[-+]?(\.[0-9]+|[0-9]+(\.[0-9]*)?)([eE][-+]?[0-9]+)?`
fn is_number(text: &str) -> bool {
    let digits = |text: &str| text.bytes().take_while(u8::is_ascii_digit).count();
    let text = text.strip_prefix(['-', '+']).unwrap_or(text);
    let whole = digits(text);
    let mut rest = &text[whole..];
    let mut fraction = 0;
    if let Some(after) = rest.strip_prefix('.') {
        fraction = digits(after);
        rest = &after[fraction..];
    }
    if whole == 0 && fraction == 0 {
        return false;
    }
    if let Some(after) = rest.strip_prefix(['e', 'E']) {
        let after = after.strip_prefix(['-', '+']).unwrap_or(after);
        let exponent = digits(after);
        return exponent > 0 && exponent == after.len();
    }
    rest.is_empty()
}

/// The escapes of a double-quoted YAML string.
fn unescape(text: &str) -> std::result::Result<String, &'static str> {
    let mut out = String::with_capacity(text.len());
    let mut chars = text.chars();
    while let Some(ch) = chars.next() {
        if ch != '\\' {
            out.push(ch);
            continue;
        }
        let escaped = match chars.next() {
            Some('0') => '\0',
            Some('a') => '\x07',
            Some('b') => '\x08',
            Some('t' | '\t') => '\t',
            Some('n') => '\n',
            Some('v') => '\x0b',
            Some('f') => '\x0c',
            Some('r') => '\r',
            Some('e') => '\x1b',
            Some(' ') => ' ',
            Some('"') => '"',
            Some('/') => '/',
            Some('\\') => '\\',
            Some('N') => '\u{85}',
            Some('_') => '\u{a0}',
            Some('L') => '\u{2028}',
            Some('P') => '\u{2029}',
            Some('x') => hex(&mut chars, 2)?,
            Some('u') => hex(&mut chars, 4)?,
            Some('U') => hex(&mut chars, 8)?,
            _ => return Err("invalid escape"),
        };
        out.push(escaped);
    }
    Ok(out)
}

fn hex(chars: &mut std::str::Chars<'_>, digits: usize) -> std::result::Result<char, &'static str> {
    let mut code = 0;
    for _ in 0..digits {
        let digit = chars.next().and_then(|digit| digit.to_digit(16));
        code = code << 4 | digit.ok_or("invalid escape")?;
    }
    char::from_u32(code).ok_or("invalid escape")
}

/// A flow collection. `text` may span lines, with the gaps between them
/// replaced by spaces, and starts at source offset `start`.
struct Flow<'t> {
    text: &'t str,
    start: usize,
    index: usize,
    depth: usize,
    anchors: &'t mut Anchors,
}

impl Flow<'_> {
    fn fail(&self, message: impl Into<String>) -> Issue {
        issue(
            message,
            self.start + self.index..self.start + self.text.len(),
        )
    }

    fn byte(&self) -> Option<u8> {
        self.text.as_bytes().get(self.index).copied()
    }

    fn space(&mut self) {
        while self.byte().is_some_and(|byte| byte.is_ascii_whitespace()) {
            self.index += 1;
        }
    }

    fn end(&mut self) -> Result<()> {
        self.space();
        match self.byte() {
            None => Ok(()),
            Some(_) => Err(self.fail("unexpected content after a flow collection")),
        }
    }

    fn value(&mut self) -> Result<Node> {
        self.depth += 1;
        let result = self.value_at();
        self.depth -= 1;
        result
    }

    fn value_at(&mut self) -> Result<Node> {
        if self.depth >= MAX_DEPTH {
            return Err(self.fail("YAML exceeds maximum nesting"));
        }
        self.space();
        let open = self.byte();
        if matches!(open, Some(b'&' | b'*')) {
            let at = self.index;
            let (name, rest) = property_name(&self.text[at..]);
            let range = self.start + at..self.start + at + 1 + name.len();
            if name.is_empty() {
                return Err(issue("expected an anchor name", range));
            }
            self.index = self.text.len() - rest.len();
            if open == Some(b'*') {
                return self.anchors.alias(name, range);
            }
            self.space();
            if matches!(self.byte(), Some(b'&' | b'*')) {
                return Err(self.fail("an anchor takes a value, not another anchor or an alias"));
            }
            let node = self.value_at()?;
            self.anchors.define(name, &node);
            return Ok(node);
        }
        if !matches!(open, Some(b'[' | b'{')) {
            return self.atom(true);
        }
        let object = open == Some(b'{');
        let close = if object { b'}' } else { b']' };
        let start = self.start + self.index;
        self.index += 1;
        let mut members: Vec<(Key, Node)> = Vec::new();
        let mut seen = HashSet::new();
        let mut items = Vec::new();
        loop {
            self.space();
            match self.byte() {
                None => return Err(self.fail(format!("expected `{}`", close as char))),
                Some(byte) if byte == close => {
                    self.index += 1;
                    let range = start..self.start + self.index;
                    return Ok(if object {
                        let mut issues = Vec::new();
                        let members = merge(members, &mut issues);
                        if let Some(problem) = issues.into_iter().next() {
                            return Err(problem);
                        }
                        Node::Object(members, range)
                    } else {
                        Node::Array(items, range)
                    });
                }
                _ => {}
            }
            if object {
                let Node::Scalar(name, range) = self.atom(false)? else {
                    unreachable!("atoms are scalars")
                };
                let Scalar::String(name) = name else {
                    unreachable!("mapping keys are strings")
                };
                self.space();
                if self.byte() != Some(b':') {
                    return Err(self.fail("expected `:` in a flow mapping"));
                }
                let key = Key { name, range };
                if !is_merge(&key) && !seen.insert(key.name.clone()) {
                    return Err(issue(format!("duplicate key \"{}\"", key.name), key.range));
                }
                self.index += 1;
                self.space();
                let value = if matches!(self.byte(), Some(b',' | b'}')) {
                    let at = self.start + self.index;
                    Node::Scalar(Scalar::Null, at..at)
                } else {
                    self.value()?
                };
                members.push((key, value));
            } else {
                items.push(self.value()?);
            }
            self.space();
            match self.byte() {
                Some(b',') => self.index += 1,
                Some(byte) if byte == close => {}
                _ => return Err(self.fail(format!("expected `,` or `{}`", close as char))),
            }
        }
    }

    /// A scalar in a flow collection: a value, or a key ending at `: `.
    fn atom(&mut self, value: bool) -> Result<Node> {
        self.space();
        let start = self.index;
        let bytes = self.text.as_bytes();
        match self.byte() {
            Some(b'"' | b'\'') => {
                let close = closing_quote(self.text, start)
                    .ok_or_else(|| self.fail("unterminated string"))?;
                self.index = close + 1;
            }
            Some(b'!') => return Err(self.fail("tags are not supported")),
            Some(b'&' | b'*') => {
                return Err(self.fail("anchors, aliases and tags on keys are not supported"))
            }
            _ => {
                while let Some(byte) = self.byte() {
                    let key_end = !value && plain_key_end(bytes, self.index);
                    if matches!(byte, b',' | b']' | b'}') || key_end {
                        break;
                    }
                    self.index += 1;
                }
            }
        }
        let text = self.text[start..self.index].trim_end();
        if text.is_empty() {
            return Err(self.fail("expected a flow value"));
        }
        let range = self.start + start..self.start + start + text.len();
        let value = if value || text.starts_with(['"', '\'']) {
            let plain = !text.starts_with(['"', '\'']);
            let folded = if plain {
                fold_quoted(text, false)
            } else {
                text.into()
            };
            scalar(&folded).map_err(|message| issue(message, range.clone()))?
        } else {
            Scalar::String(text.to_owned())
        };
        Ok(Node::Scalar(value, range))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn value(node: &Node) -> String {
        match node {
            Node::Object(members, _) => format!(
                "{{{}}}",
                members
                    .iter()
                    .map(|(key, node)| format!("{}:{}", key.name, value(node)))
                    .collect::<Vec<_>>()
                    .join(",")
            ),
            Node::Array(items, _) => format!(
                "[{}]",
                items.iter().map(value).collect::<Vec<_>>().join(",")
            ),
            Node::Scalar(Scalar::String(text), _) => format!("{text:?}"),
            Node::Scalar(Scalar::Number(number), _) => number.to_string(),
            Node::Scalar(Scalar::NumberLiteral(number), _) => number.clone(),
            Node::Scalar(Scalar::Bool(flag), _) => flag.to_string(),
            Node::Scalar(Scalar::Null, _) => "null".into(),
            Node::Missing(_) => "?".into(),
        }
    }

    fn read(source: &str) -> String {
        let parsed = parse(source);
        assert!(parsed.issues.is_empty(), "{source}: {:?}", parsed.issues);
        value(&parsed.root)
    }

    #[test]
    fn apostrophes_inside_plain_flow_values_do_not_hide_comments() {
        assert_eq!(
            read("a: [foo':'bar,\n  blues # artist\n  ]"),
            r#"{a:["foo':'bar","blues"]}"#
        );
        assert_eq!(
            read("a: [foo:'bar,\n  blues # artist\n  ]"),
            r#"{a:["foo:'bar","blues"]}"#
        );
        for source in [
            "a: [rock 'n roll,\n  blues # artist\n  ]",
            "a: [rock 'n roll,\n  blues\n]",
        ] {
            assert_eq!(read(source), r#"{a:["rock 'n roll","blues"]}"#);
        }
    }

    #[test]
    fn comments_after_plain_quotes_on_a_continuation_are_not_values() {
        assert_eq!(
            read("a: ['one\n  two ', rock 'n roll, # artist\n  4]"),
            r#"{a:["one two ","rock 'n roll",4]}"#
        );
        assert_eq!(
            read("a: [\"one\n  two \", rock \"n roll, # artist\n  4]"),
            r#"{a:["one two ","rock \"n roll",4]}"#
        );
    }

    #[test]
    fn hashes_on_quoted_flow_continuations_are_text() {
        assert_eq!(
            read("a: {\"key\":'one\n # two'}\n"),
            r#"{a:{key:"one # two"}}"#
        );
        assert_eq!(
            read("a: [&name 'one\n # two', *name]\n"),
            r#"{a:["one # two","one # two"]}"#
        );
        assert_eq!(read("a: [\"one\n # two\"]\n"), r#"{a:["one # two"]}"#);
        assert_eq!(
            read("a: ['one\n two # three', # real comment\n 4]\n"),
            r#"{a:["one two # three",4]}"#
        );
    }

    #[test]
    fn reads_block_and_flow_collections() {
        assert_eq!(
            read("a: 1\nb:\n  - x\n  - {k: [1, 'it''s'], minecraft:health: 2}\nc:\n- y\n"),
            r#"{a:1,b:["x",{k:[1,"it's"],minecraft:health:2}],c:["y"]}"#
        );
        assert_eq!(
            read("- key: value\n  other: 2\n- - nested\n"),
            r#"[{key:"value",other:2},["nested"]]"#
        );
        assert_eq!(read("list: [\n  1,\n  2 # two\n]\n"), "{list:[1,2]}");
    }

    #[test]
    fn empty_items_leave_same_indent_siblings_in_the_sequence() {
        assert_eq!(read("list:\n  -\n  - b\n"), r#"{list:[null,"b"]}"#);
        assert_eq!(read("-\n  - a\n-\n- b\n"), r#"[["a"],null,"b"]"#);
        assert_eq!(read("list:\n- &empty\n- *empty\n"), "{list:[null,null]}");
    }

    #[test]
    fn reads_items_and_plain_text_like_yaml() {
        assert_eq!(read("- [a,\n  b]\n"), r#"[["a","b"]]"#);
        assert_eq!(read("[\n1,\n2\n]\n"), "[1,2]");
        assert_eq!(
            read("- |\n  text\n- >\n  a\n  b\n"),
            r#"["text\n","a b\n"]"#
        );
        assert_eq!(
            read("description: Don't panic # note\nlist: [don't, 'it''s']\n"),
            r#"{description:"Don't panic",list:["don't","it's"]}"#
        );
    }

    #[test]
    fn reads_core_schema_scalars() {
        assert_eq!(
            read("a: ~\nb: TRUE\nc: -3\nd: 1e3\ne: 1.2.3\nf: .5\ng: \"\\x41\\u00e9\\t\"\nh: a:b\ni: x # c\n"),
            r#"{a:null,b:true,c:-3,d:1e3,e:"1.2.3",f:0.5,g:"Aé\t",h:"a:b",i:"x"}"#
        );
    }

    #[test]
    fn escapes_take_hexadecimal_digits_only() {
        for escape in ["\\x+4", "\\u+041", "\\U+0000041", "\\x4", "\\ud800"] {
            let parsed = parse(&format!("a: \"{escape}\"\n"));
            assert_eq!(parsed.issues.len(), 1, "{escape}");
            assert_eq!(parsed.issues[0].message, "invalid escape");
        }
        assert_eq!(read("a: \"\\U0001f600\"\n"), "{a:\"😀\"}");
    }

    /// Splits text at every place and compares with scanning it at once.
    #[test]
    fn brackets_are_counted_alike_in_parts() {
        let lines = [
            "[a, \"b",
            " \\\"] c\\",
            " \", 'it''s",
            " ]'', {x: '",
            " '}, don't",
            "]",
        ];
        let mut text = String::new();
        let mut brackets = Brackets::default();
        for line in lines {
            text.push_str(line);
            text.push('\n');
            let grown = brackets.balanced(&mut text);
            assert_eq!(
                grown,
                Brackets::default().balanced(&mut text.clone()),
                "{text}"
            );
        }
        assert!(brackets.balanced(&mut text));
    }

    #[test]
    fn reads_block_scalars() {
        assert_eq!(
            read("t: |\n  one\n    two\n\n  three\nf: >-\n  a\n  b\n\n  c\nk: |+\n  kept\n\nafter: 1\n"),
            r#"{t:"one\n  two\n\nthree\n",f:"a b\nc",k:"kept\n\n",after:1}"#
        );
    }

    #[test]
    fn ranges_cover_the_authored_text() {
        let source = "name: 'é😀'\nlist: [a]\n";
        let Node::Object(members, _) = parse(source).root else {
            panic!()
        };
        assert_eq!(&source[members[0].0.range.clone()], "name");
        assert_eq!(&source[members[0].1.range()], "'é😀'");
        assert_eq!(&source[members[1].1.range()], "[a]");
    }

    #[test]
    fn problems_leave_the_rest_of_the_file_readable() {
        let parsed = parse("a: [1,\nb: *alias\nc: 3\nc: 4\n  d: 5\n");
        let messages: Vec<_> = parsed.issues.iter().map(|issue| &*issue.message).collect();
        assert_eq!(
            messages,
            [
                "expected `]`",
                "undefined alias \"alias\"",
                "duplicate key \"c\"",
                "unexpected indentation",
            ]
        );
        assert_eq!(value(&parsed.root), "{a:?,b:?,c:3,c:4}");
    }

    #[test]
    fn aliases_copy_anchored_values() {
        assert_eq!(
            read("a: &n 5\nb: *n\nc: &list [1, &two 2]\nd: [*two, *list]\n"),
            "{a:5,b:5,c:[1,2],d:[2,[1,2]]}"
        );
        assert_eq!(
            read("base: &base\n  x: 1\n  y: [a]\nitems:\n- &item\n  k: v\n- *item\n- *base\n"),
            r#"{base:{x:1,y:["a"]},items:[{k:"v"},{k:"v"},{x:1,y:["a"]}]}"#
        );
        assert_eq!(
            read("a: &t |\n  text\nb: *t\nc: &m {k: 1}\nd: *m\n"),
            r#"{a:"text\n",b:"text\n",c:{k:1},d:{k:1}}"#
        );
        // A later anchor of the same name replaces the earlier one.
        assert_eq!(read("a: &x 1\nb: &x 2\nc: *x\n"), "{a:1,b:2,c:2}");
    }

    #[test]
    fn merge_keys_add_members_the_mapping_lacks() {
        assert_eq!(
            read("base: &b {x: 1, y: 2}\nmore: &m {z: 3, x: 9}\nthing:\n  y: 0\n  <<: [*b, *m]\n  \"<<\": quoted\n"),
            r#"{base:{x:1,y:2},more:{z:3,x:9},thing:{y:0,x:1,z:3,<<:"quoted"}}"#
        );
        assert_eq!(
            read("b: &b {x: 1}\nf: {<<: *b, y: 2}\n"),
            "{b:{x:1},f:{x:1,y:2}}"
        );
        assert_eq!(read("m:\n  <<:\n    x: 1\n  x: 2\n"), "{m:{x:2}}");
    }

    #[test]
    fn alias_copies_take_the_alias_range() {
        let source = "a: &b {x: 1}\nc: *b\n";
        let parsed = parse(source);
        let Node::Object(members, _) = parsed.root else {
            panic!()
        };
        let Node::Object(copied, range) = &members[1].1 else {
            panic!()
        };
        assert_eq!(&source[range.clone()], "*b");
        assert_eq!(&source[copied[0].0.range.clone()], "*b");
        assert_eq!(&source[copied[0].1.range()], "*b");
        assert_eq!(&source[parsed.repeated[0].clone()], "{x: 1}");
        assert_eq!(parsed.repeated.len(), 1);
    }

    #[test]
    fn rejects_aliases_that_cannot_resolve_or_repeat_too_much() {
        let messages = |source: &str| -> Vec<String> {
            parse(source)
                .issues
                .into_iter()
                .map(|issue| issue.message)
                .collect()
        };
        assert_eq!(
            messages("a: *later\nb: &later 1\n"),
            ["undefined alias \"later\""]
        );
        assert_eq!(messages("a: &self [*self]\n"), ["undefined alias \"self\""]);
        assert_eq!(
            messages("b:\n  <<: *nowhere\n  c: 1\n"),
            ["undefined alias \"nowhere\""]
        );
        assert_eq!(
            messages("a: &a 1\nb: {<<: *a}\n"),
            ["a merge key takes a mapping or a list of mappings"]
        );
        assert_eq!(
            messages("- &a key: v\n"),
            ["anchors, aliases and tags on keys are not supported"]
        );
        let mut laughs = String::from("a0: &a0 [x, x, x, x, x, x, x, x, x, x]\n");
        for level in 1..8 {
            let previous = format!("*a{}", level - 1);
            laughs.push_str(&format!(
                "a{level}: &a{level} [{}]\n",
                vec![previous; 10].join(", ")
            ));
        }
        assert!(messages(&laughs).contains(&"aliases repeat too many values".to_owned()));
    }

    #[test]
    fn preserves_scalar_values_and_document_markers() {
        assert_eq!(read("---\n-custom: 1\n... # end\n"), "{-custom:1}");
        assert_eq!(
            read("text: >-\n  first\n    indented\n  last\n"),
            r#"{text:"first\n  indented\nlast"}"#
        );
        assert_eq!(read("text: |+\n  line\n"), r#"{text:"line\n"}"#);
        assert_eq!(read("text: |+\n  line"), r#"{text:"line"}"#);
        assert_eq!(read("text: |2-\n  line\n"), r#"{text:"line"}"#);
        assert_eq!(
            read("plain: first\n  second\nquoted: \"first\n  second\"\nflow: [\"first\n  second\"]\nempty: {key: }\n"),
            r#"{plain:"first second",quoted:"first second",flow:["first second"],empty:{key:null}}"#
        );
        assert_eq!(
            read("big: 9007199254740993\nhex: 0x10\noctal: 0o10\nfloat: +01.\n"),
            "{big:9007199254740993,hex:16,octal:8,float:1.0}"
        );
        assert_eq!(
            read("one: {01: yes, True: no}\ntwo:\n  01: yes\n  True: no\n"),
            r#"{one:{01:"yes",True:"no"},two:{01:"yes",True:"no"}}"#
        );
    }

    #[test]
    fn rejects_unsupported_documents() {
        for source in [
            "a: 1\n---\nb: 2\n",
            "a: !tag 1\n",
            "a: .Inf\n",
            "a: .NaN\n",
            "a: first: second\n",
            "a: 18446744073709551616\n",
            "a:\n\t- 1\n",
            "a: \"open\n",
        ] {
            assert!(!parse(source).issues.is_empty(), "{source}");
        }
    }

    #[test]
    fn keeps_quoted_flow_hashes_after_plain_apostrophes() {
        assert_eq!(
            read("a: [rock 'n roll, 'red # blue\n  # more', 4]"),
            r#"{a:["rock 'n roll","red # blue # more",4]}"#
        );
    }
}
