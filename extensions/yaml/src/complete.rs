//! Completion positions and edits for block and flow YAML.

use salp_extension::{Candidate, Completion, CompletionEdit, CompletionKind, PathSegment};

use crate::parse::{closing_quote, is_item, key_of, scalar, strip_comment};
use crate::INDENT_WIDTH;
use salp_extension::Scalar;

/// `data` flags passed from `complete` to `format`.
const NAME_ONLY: u32 = 1;
const LEADING_SPACE: u32 = 2;
const FLOW: u32 = 4;
const CRLF: u32 = 8;
const INDENT_SHIFT: u32 = 4;

/// The structure a line starts: `- ` items, then a key or a scalar.
struct Shape<'s> {
    items: Vec<usize>,
    /// The column and text after the items, without comment or trailing space.
    column: usize,
    content: &'s str,
    /// Whether an `&anchor` was the line's only content, which `content`
    /// leaves out: the value it anchors starts on a line below.
    anchor: bool,
}

impl Shape<'_> {
    fn parse(line: &str) -> Shape<'_> {
        let mut items = Vec::new();
        let text = strip_comment(line).trim_end();
        let mut column = text.len() - text.trim_start_matches(' ').len();
        loop {
            let rest = &text[column..];
            if !is_item(rest) {
                break;
            }
            items.push(column);
            column = text.len() - rest[1..].trim_start().len();
        }
        let anchor = is_anchor(&text[column..]);
        Shape {
            items,
            column,
            content: if anchor { "" } else { &text[column..] },
            anchor,
        }
    }

    fn is_blank(&self) -> bool {
        self.items.is_empty() && self.content.is_empty()
    }

    fn leftmost(&self) -> usize {
        self.items.first().copied().unwrap_or(self.column)
    }

    /// What starts at `column`.
    fn at(&self, column: usize) -> Option<Entry> {
        if self.items.contains(&column) {
            Some(Entry::Item)
        } else if column == self.column && !self.content.is_empty() {
            Some(self.content_entry())
        } else {
            None
        }
    }

    fn content_entry(&self) -> Entry {
        match key_of(self.content) {
            Some(key) => {
                let value = self.content[key.end..].trim();
                Entry::Key {
                    name: key.name,
                    inline_value: !value.is_empty() && !is_anchor(value),
                }
            }
            None => Entry::Scalar,
        }
    }

    /// Entries right to left, with their columns.
    fn entries(&self) -> Vec<(usize, Entry)> {
        let mut entries: Vec<_> = self.items.iter().map(|&at| (at, Entry::Item)).collect();
        if !self.content.is_empty() {
            entries.push((self.column, self.content_entry()));
        }
        entries.reverse();
        entries
    }
}

/// An `&anchor` with nothing after it.
fn is_anchor(text: &str) -> bool {
    text.len() > 1 && text.starts_with('&') && !text.contains(char::is_whitespace)
}

enum Entry {
    Item,
    Key { name: String, inline_value: bool },
    Scalar,
}

pub fn complete(source: &str, offset: usize) -> Option<Completion> {
    if offset > source.len() || !source.is_char_boundary(offset) {
        return None;
    }
    let line_start = source[..offset].rfind('\n').map_or(0, |at| at + 1);
    let line_end = source[offset..]
        .find('\n')
        .map_or(source.len(), |at| offset + at);
    let line = source[line_start..line_end].trim_end_matches('\r');
    let cursor = offset - line_start;
    if cursor > line.len() || strip_comment(line).len() < cursor {
        return None;
    }
    // The lines above with their offsets.
    let mut above = Vec::new();
    let mut start = 0;
    for line in source[..line_start].split_terminator('\n') {
        above.push((start, Shape::parse(line.trim_end_matches('\r'))));
        start += line.len() + 1;
    }
    let mut shape = Shape::parse(line);
    if let Some(mut slot) = flow_completion(source, offset, &above, &shape, line_start) {
        // A flow edit replaces one scalar, never part of a collection.
        let token = source[slot.range.clone()].trim_start();
        if token.starts_with(['[', '{']) {
            return None;
        }
        let start = slot.range.end - token.len();
        let quoted = token.starts_with(['"', '\'']);
        if quoted {
            // At the opening quote the prefix scanner has not yet entered
            // the string. Inside it, a later quote might belong to a sibling.
            let end = start + closing_quote(&source[start..], 0)? + 1;
            if slot.kind == CompletionKind::Value {
                slot.range.end = slot.range.end.max(end);
            } else if end != slot.range.end {
                return None;
            }
        }
        if slot.range.start < line_start
            || slot.range.end > line_end
            || (quoted && slot.kind == CompletionKind::Value)
        {
            crate::parse::parse(source)
                .root
                .scalar_at(&(start..slot.range.end))?;
        }
        return Some(slot);
    }
    let newline = if source.as_bytes().get(line_start + line.len()) == Some(&b'\r')
        || source.contains("\r\n")
    {
        CRLF
    } else {
        0
    };
    if shape.anchor && cursor >= shape.column {
        return None;
    }
    if shape.is_blank() {
        // A blank line takes the cursor's column.
        shape.column = cursor;
    }
    if shape.content.starts_with(['[', '{', '|', '>']) || cursor < shape.column {
        return None;
    }
    if shape.content.is_empty() && !shape.items.is_empty() && cursor >= shape.column {
        shape.column = cursor;
    }
    let key = key_of(shape.content);
    let colon = key.as_ref().map(|key| shape.column + key.end - 1);
    let content_end = shape.column + shape.content.len();

    if let (Some(key), Some(colon)) = (key, colon.filter(|&colon| cursor > colon)) {
        let value = shape.content[key.end..].trim();
        if value.starts_with(['[', '{', '|', '>', '&', '*', '!']) {
            return None;
        }
        let start = (colon + 1..content_end)
            .find(|&at| line.as_bytes()[at] != b' ')
            .unwrap_or(content_end.max(colon + 1));
        if cursor < start {
            return None;
        }
        let mut path = parents(&above, &shape, shape.column)?;
        path.push(PathSegment::Key(key.name));
        return Some(Completion {
            kind: CompletionKind::Value,
            range: line_start + start..line_start + content_end.max(cursor),
            path,
            data: newline | if start == colon + 1 { LEADING_SPACE } else { 0 },
        });
    }

    let end = colon.map_or(content_end, |colon| {
        shape.column + shape.content[..colon - shape.column].trim_end().len()
    });
    let start_flags = if colon.is_some() {
        NAME_ONLY
    } else if shape
        .items
        .last()
        .is_some_and(|&dash| dash + 1 == shape.column)
    {
        LEADING_SPACE
    } else {
        0
    };
    Some(Completion {
        kind: if colon.is_none() && !shape.items.is_empty() {
            CompletionKind::PropertyOrValue
        } else {
            CompletionKind::Property
        },
        range: line_start + shape.column..line_start + end.max(cursor),
        path: parents(&above, &shape, shape.column)?,
        data: newline | (shape.column as u32) << INDENT_SHIFT | start_flags,
    })
}

/// The path of the mapping that a key at `column` of the current line
/// belongs to. `above` are the lines above it.
fn parents(
    above: &[(usize, Shape<'_>)],
    current: &Shape<'_>,
    column: usize,
) -> Option<Vec<PathSegment>> {
    let mut path = Vec::new();
    let mut target = column;
    // The current line's own items, then the lines above, nearest first.
    let mut row = above.len();
    let mut entries: Vec<(usize, Entry)> = current
        .items
        .iter()
        .rev()
        .map(|&at| (at, Entry::Item))
        .collect();
    loop {
        for (at, entry) in std::mem::take(&mut entries) {
            if at >= target {
                continue;
            }
            match entry {
                Entry::Key {
                    inline_value: true, ..
                }
                | Entry::Scalar => return None,
                Entry::Key { name, .. } => path.push(PathSegment::Key(name)),
                Entry::Item => {
                    let (index, key) = item_index(&above[..row], at);
                    path.push(PathSegment::Index(index));
                    if let Some((key_row, name)) = key {
                        // A sequence written at its key's indentation.
                        path.push(PathSegment::Key(name));
                        row = key_row;
                        target = at;
                        break;
                    }
                }
            }
            target = at;
        }
        let Some(next) = row.checked_sub(1) else {
            break;
        };
        row = next;
        if !above[row].1.is_blank() {
            entries = above[row].1.entries();
        }
    }
    path.reverse();
    Some(path)
}

/// The index of an item at `column` among the items above it, and the key
/// of a sequence written at that key's own indentation.
fn item_index(above: &[(usize, Shape<'_>)], column: usize) -> (usize, Option<(usize, String)>) {
    let mut index = 0;
    for (row, (_, shape)) in above.iter().enumerate().rev() {
        if shape.is_blank() {
            continue;
        }
        match shape.at(column) {
            Some(Entry::Item) => index += 1,
            Some(Entry::Key {
                name,
                inline_value: false,
            }) if shape.leftmost() == column => return (index, Some((row, name))),
            Some(_) => break,
            None => {}
        }
        if shape.leftmost() < column {
            break;
        }
    }
    (index, None)
}

/// Look for the opening line of the flow collection containing the cursor.
fn flow_completion(
    source: &str,
    offset: usize,
    above: &[(usize, Shape<'_>)],
    current: &Shape<'_>,
    line_start: usize,
) -> Option<Completion> {
    for row in (0..=above.len()).rev() {
        let (start, shape) = above
            .get(row)
            .map_or((line_start, current), |(start, shape)| (*start, shape));
        let key = key_of(shape.content);
        let value = key
            .as_ref()
            .map_or(shape.content, |key| shape.content[key.end..].trim_start());
        let value = if value.starts_with('&') {
            value
                .split_once(char::is_whitespace)
                .map_or("", |(_, value)| value.trim_start())
        } else {
            value
        };
        if value.starts_with(['[', '{']) {
            let open = start + shape.column + shape.content.len() - value.len();
            if open < offset {
                if let Some(mut slot) = flow_slot(source, open, offset) {
                    if let Some(mut path) = parents(&above[..row], shape, shape.column) {
                        if let Some(key) = key {
                            path.push(PathSegment::Key(key.name));
                        }
                        path.append(&mut slot.path);
                        slot.path = path;
                        return Some(slot);
                    }
                }
            }
        }
    }
    None
}

struct FlowEntry {
    object: bool,
    segment: usize,
    index: usize,
    key: Option<String>,
}

impl FlowEntry {
    fn value_path(&self) -> Option<PathSegment> {
        if self.object {
            self.key.clone().map(PathSegment::Key)
        } else {
            Some(PathSegment::Index(self.index))
        }
    }
}

fn flow_slot(source: &str, open: usize, offset: usize) -> Option<Completion> {
    let mut stack: Vec<FlowEntry> = Vec::new();
    let mut scan = open;
    let mut quote = None;
    let mut closed_value = false;
    while scan < offset {
        let byte = source.as_bytes()[scan];
        if let Some(mark) = quote {
            if byte == b'\\' && mark == b'"' {
                scan += 2;
                continue;
            }
            if byte == mark {
                if mark == b'\'' && source.as_bytes().get(scan + 1) == Some(&mark) {
                    scan += 2;
                    continue;
                }
                quote = None;
            }
        } else {
            match byte {
                b'[' | b'{' => {
                    stack.push(FlowEntry {
                        object: byte == b'{',
                        segment: scan + 1,
                        index: 0,
                        key: None,
                    });
                    closed_value = false;
                }
                b']' | b'}' => {
                    let entry = stack.pop()?;
                    if entry.object != (byte == b'}') || stack.is_empty() {
                        return None;
                    }
                    closed_value = true;
                }
                b',' => {
                    let entry = stack.last_mut()?;
                    entry.index += 1;
                    entry.segment = scan + 1;
                    entry.key = None;
                    closed_value = false;
                }
                b':' if !closed_value => {
                    let entry = stack.last_mut()?;
                    let token = source[entry.segment..scan]
                        .split('\n')
                        .next_back()
                        .unwrap_or_default()
                        .trim();
                    if entry.object && entry.key.is_none() && flow_separator(source, scan, token) {
                        entry.key = Some(flow_key(token)?);
                        entry.segment = scan + 1;
                    }
                }
                b'\'' | b'"' if source[stack.last()?.segment..scan].trim().is_empty() => {
                    quote = Some(byte)
                }
                b'#' if source.as_bytes()[scan - 1].is_ascii_whitespace() => {
                    let entry = stack.last_mut()?;
                    let empty = source[entry.segment..scan].trim().is_empty();
                    scan += source[scan..]
                        .find('\n')
                        .filter(|&end| scan + end < offset)?;
                    if empty {
                        entry.segment = scan + 1;
                    }
                }
                _ => {}
            }
        }
        scan += 1;
    }
    if closed_value {
        return None;
    }
    let entry = stack.pop()?;
    let mut path = stack
        .iter()
        .map(FlowEntry::value_path)
        .collect::<Option<Vec<_>>>()?;
    let property = entry.object && entry.key.is_none();
    if !property {
        path.push(entry.value_path()?);
    }
    let current_line = source[..offset].rfind('\n').map_or(0, |at| at + 1);
    let segment = entry.segment;
    // A comment or whitespace on an earlier line should not become part of
    // the replacement on this one.
    let segment = if source[segment..current_line.max(segment)]
        .lines()
        .all(|line| strip_comment(line).trim().is_empty())
    {
        current_line.max(segment)
    } else {
        segment
    };
    let prefix = &source[segment..offset];
    let start = offset - prefix.trim_start().len();
    if source[start..offset].starts_with(['&', '*', '!']) {
        return None;
    }
    let mut name_only = false;
    let mut end = offset;
    let mut tail = source[offset..].char_indices().peekable();
    while let Some((relative, ch)) = tail.next() {
        let at = offset + relative;
        if let Some(mark) = quote {
            if ch == '\\' && mark == b'"' {
                tail.next();
            } else if ch == char::from(mark) {
                if mark == b'\'' && tail.peek().is_some_and(|&(_, next)| next == ch) {
                    tail.next();
                } else {
                    quote = None;
                }
            }
        } else {
            match ch {
                ',' | ']' | '}' | '\n' | '\r' => break,
                '#' if at == start || source.as_bytes()[at - 1].is_ascii_whitespace() => break,
                ':' if property && flow_separator(source, at, source[start..at].trim()) => {
                    name_only = true;
                    break;
                }
                _ => {}
            }
        }
        end = at + ch.len_utf8();
    }
    let end = (start + source[start..end].trim_end().len()).max(offset);
    Some(Completion {
        kind: if property {
            CompletionKind::Property
        } else {
            CompletionKind::Value
        },
        range: start..end,
        path,
        data: FLOW
            | if name_only {
                NAME_ONLY
            } else if entry.object && !property && start == entry.segment {
                LEADING_SPACE
            } else {
                0
            },
    })
}

fn flow_separator(source: &str, at: usize, key: &str) -> bool {
    key.starts_with(['"', '\''])
        || source.as_bytes().get(at + 1).is_none_or(|&byte| {
            byte.is_ascii_whitespace() || matches!(byte, b',' | b'[' | b'{' | b']' | b'}')
        })
}

fn flow_key(text: &str) -> Option<String> {
    if text.starts_with(['"', '\'']) {
        if let Scalar::String(name) = scalar(text).ok()? {
            return Some(name);
        }
        return None;
    }
    Some(text.to_owned())
}

pub fn edit(completion: &Completion, candidate: Candidate<'_>) -> Option<CompletionEdit> {
    let plain = |text| Some(CompletionEdit { text, cursor: None });
    let key = candidate.key.map(yaml_key);
    if completion.data & NAME_ONLY != 0 {
        return plain(key?);
    }

    let leading_space = completion.data & LEADING_SPACE != 0;
    let prefix = if leading_space { " " } else { "" };
    let value = candidate.value.trim_start();
    if value.starts_with(['{', '[']) {
        let key = key.filter(|_| completion.data & FLOW == 0)?;
        let indentation =
            (completion.data >> INDENT_SHIFT) as usize + INDENT_WIDTH + usize::from(leading_space);
        let newline = if completion.data & CRLF != 0 {
            "\r\n"
        } else {
            "\n"
        };
        let item = if value.starts_with('[') { "- " } else { "" };
        let text = format!("{prefix}{key}:{newline}{}{item}", " ".repeat(indentation));
        return Some(CompletionEdit {
            cursor: Some(text.len()),
            text,
        });
    }
    if let Some(key) = key {
        return plain(format!("{prefix}{key}: {value}"));
    }
    plain(format!("{prefix}{value}"))
}

fn yaml_key(name: &str) -> String {
    let plain = !name.is_empty()
        && name
            .chars()
            .all(|ch| ch.is_alphanumeric() || "_:-./".contains(ch))
        && !name.starts_with(['-', ':'])
        && !name.ends_with(':');
    if plain {
        name.to_owned()
    } else {
        salp_extension::wire::json_string(name)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const CURSOR: char = '‸';

    fn at(source: &str) -> Option<Completion> {
        let offset = source.find(CURSOR).expect("cursor");
        complete(&source.replacen(CURSOR, "", 1), offset)
    }

    fn keys(completion: &Completion) -> Vec<String> {
        completion
            .path
            .iter()
            .map(|segment| match segment {
                PathSegment::Key(key) => key.clone(),
                PathSegment::Index(index) => index.to_string(),
            })
            .collect()
    }

    #[test]
    fn properties_belong_to_the_mapping_at_their_indentation() {
        let source = "minecraft:entity:\n  description:\n    identifier: a\n  components:\n    minecraft:he‸\n";
        let completion = at(source).unwrap();
        assert_eq!(completion.kind, CompletionKind::Property);
        assert_eq!(keys(&completion), ["minecraft:entity", "components"]);
        assert_eq!(
            &source.replacen(CURSOR, "", 1)[completion.range],
            "minecraft:he"
        );

        let blank = at("a:\n  b: 1\n  ‸\n").unwrap();
        assert_eq!(keys(&blank), ["a"]);
        assert!(at("a:\n  b: 1\n‸\n").unwrap().path.is_empty());
    }

    #[test]
    fn values_belong_to_their_member() {
        let completion = at("a:\n  is_spawnable: tr‸\n").unwrap();
        assert_eq!(completion.kind, CompletionKind::Value);
        assert_eq!(keys(&completion), ["a", "is_spawnable"]);
        assert_eq!(completion.data & LEADING_SPACE, 0);
        assert_eq!(at("a:‸\n").unwrap().data, LEADING_SPACE);
    }

    #[test]
    fn tab_after_a_dash_starts_an_item() {
        let source = "list:\n -\tname: te‸";
        let slot = at(source).unwrap();
        assert_eq!(slot.kind, CompletionKind::Value);
        assert_eq!(keys(&slot), ["list", "0", "name"]);
        assert_eq!(&source[slot.range], "te");
    }

    #[test]
    fn incomplete_flow_quotes_never_replace_following_content() {
        for source in [
            "a: [‸\"red, 2, 3] # keep",
            r#"a: [‸"red, 2, "blue", 4] # keep"#,
            r#"a: [‸"red, 2, ",", 4]"#,
            r#"a: [‸"red, 2, 3] # use "," as separator"#,
            r#"a: [‸"red, 2, 3] # keep "note""#,
            "a: [‸'red, 2]\nkeep: true",
            "a: [‸\"red, 2]\nkeep: \"yes\"",
        ] {
            if let Some(slot) = at(source) {
                let text = source.replace(CURSOR, "");
                assert!(slot.range.end <= text.find(',').unwrap(), "{source}");
            }
        }
    }

    #[test]
    fn incomplete_quotes_inside_an_item_do_not_consume_the_next_item() {
        for source in [
            "-\t|\n  [\"r‸ed, 2, 3] # keep\n- untouched\n",
            "-\t[\"r‸ed, 2, 3] # keep\n- untouched\n",
        ] {
            assert!(at(source).is_none(), "{source}");
        }
    }

    #[test]
    fn rejected_flow_edits_do_not_fall_back_to_replacing_the_line() {
        for source in [
            "- [\n  ‸\"red, 2, 3] # keep",
            "- [\n  ‸\"red, 2, \"blue\"] # keep",
            "- |\n  a: [‸\"red, 2, 3] # keep \"note\"",
            "- >\n  a: [‸\"red, 2, 3] # keep \"note\"",
        ] {
            if let Some(slot) = at(source) {
                let text = source.replace(CURSOR, "");
                assert!(slot.range.end <= text.find(',').unwrap(), "{source}");
            }
        }
    }

    #[test]
    fn other_errors_leave_a_complete_flow_value_editable() {
        let source = "a: [‸\"red:blue\", 2, 3]\nb: *missing";
        let slot = at(source).unwrap();
        assert_eq!(&source.replace(CURSOR, "")[slot.range], "\"red:blue\"");
    }

    #[test]
    fn completes_before_a_flow_comment() {
        let source = "a: [‸\"red\" # keep\n  ]";
        let slot = at(source).unwrap();
        assert_eq!(&source.replace(CURSOR, "")[slot.range], "\"red\"");
    }

    #[test]
    fn replaces_whole_flow_values_at_the_opening_quote() {
        for source in [
            r#"a: [‸"red,blue"]"#,
            "a: [‸'it''s, blue']",
            r#"a: [‸"a\",b"]"#,
        ] {
            let slot = at(source).unwrap();
            assert_eq!(slot.kind, CompletionKind::Value);
            assert_eq!(keys(&slot), ["a", "0"]);
            let mut edited = source.replace(CURSOR, "");
            edited.replace_range(slot.range, "true");
            assert_eq!(edited, "a: [true]");
        }
    }

    #[test]
    fn sequence_items_have_indices() {
        let completion = at("list:\n  - name: a\n  - name: b\n    ty‸\n").unwrap();
        assert_eq!(keys(&completion), ["list", "1"]);
        let at_key_indent = at("list:\n- x\n- y\n- na‸\n").unwrap();
        assert_eq!(keys(&at_key_indent), ["list", "2"]);
        assert_eq!(at_key_indent.kind, CompletionKind::PropertyOrValue);
        let blank = at("list:\n  - ‸\n").unwrap();
        assert_eq!(blank.range, 10..10);
        assert_eq!(
            edit(
                &blank,
                Candidate {
                    key: None,
                    value: "true"
                }
            )
            .unwrap()
            .text,
            "true"
        );
        let bare = at("list:\n  -‸\n").unwrap();
        assert_eq!(
            edit(
                &bare,
                Candidate {
                    key: None,
                    value: "true"
                }
            )
            .unwrap()
            .text,
            " true"
        );
    }

    #[test]
    fn anchored_values_below_their_line_are_completed() {
        let mapping = at("a: &base\n  b: 1\n  c‸\n").unwrap();
        assert_eq!(keys(&mapping), ["a"]);
        let item = at("list:\n  - &item\n    na‸\n").unwrap();
        assert_eq!(keys(&item), ["list", "0"]);
        assert!(at("a: &ba‸\n").is_none());
        assert!(at("- &it‸\n").is_none());
    }

    #[test]
    fn completion_inside_flow_collections_but_not_block_text_or_comments() {
        let slot = at("a: [1, ‸]\n").unwrap();
        assert_eq!(keys(&slot), ["a", "1"]);
        assert_eq!(slot.kind, CompletionKind::Value);
        let slot = at("a: {b: [1,\n   {c: tru‸}]}\n").unwrap();
        assert_eq!(keys(&slot), ["a", "b", "1", "c"]);
        assert_eq!(slot.kind, CompletionKind::Value);
        let slot = at("a: {par‸t: true}\n").unwrap();
        assert_eq!(keys(&slot), ["a"]);
        assert_eq!(slot.data, FLOW | NAME_ONLY);
        assert!(at("a: |\n  te‸\n").is_none());
        assert!(at("a: 1 # no‸\n").is_none());
    }

    #[test]
    fn formats_yaml_members() {
        let property = |data| Completion {
            kind: CompletionKind::Property,
            range: 0..0,
            path: Vec::new(),
            data,
        };
        let candidate = |key, value| Candidate { key, value };
        assert_eq!(
            edit(&property(0), candidate(Some("minecraft:health"), "{}")),
            Some(CompletionEdit {
                text: "minecraft:health:\n  ".into(),
                cursor: Some(20)
            })
        );
        assert_eq!(
            edit(&property(NAME_ONLY), candidate(Some("has space"), "0"))
                .unwrap()
                .text,
            "\"has space\""
        );
        let value = Completion {
            kind: CompletionKind::Value,
            ..property(LEADING_SPACE)
        };
        assert_eq!(edit(&value, candidate(None, "true")).unwrap().text, " true");
        assert!(edit(&property(FLOW), candidate(Some("items"), "[]")).is_none());

        let list = edit(
            &property(4 << INDENT_SHIFT),
            candidate(Some("family"), "[]"),
        )
        .unwrap();
        assert_eq!(list.text, "family:\n      - ");
        assert_eq!(list.cursor, Some(list.text.len()));
    }

    #[test]
    fn keeps_literal_block_text_at_eof() {
        assert!(at("-\t|\n  [\"r‸ed, 2, 3] # keep\n").is_none());
    }

    #[test]
    fn completes_a_quoted_value_after_a_flow_comment() {
        let source = "-\t[1, # comment\n  \"r‸ed,blue\", 4]";
        let slot = at(source).unwrap();
        let mut edited = source.replace(CURSOR, "");
        edited.replace_range(slot.range, "true");
        assert_eq!(edited, "-\t[1, # comment\n  true, 4]");
    }

    #[test]
    fn rejects_a_quote_that_closes_in_a_later_value_or_comment() {
        for source in [
            "a: [1, # comment\n  \"‸red, 2, \"blue\", 4]",
            "-\t|\n  [\"‸red, 2, 3] # keep \"note\"",
        ] {
            if let Some(slot) = at(source) {
                let text = source.replace(CURSOR, "");
                assert!(!text[slot.range].contains(','), "{source}");
            }
        }
    }

    #[test]
    fn never_replaces_part_of_a_nested_collection() {
        for source in ["-\t[\n  ‸[1, 2], 3]", "-\t[\n  ‸{x: 1, y: 2}, 3]"] {
            assert!(at(source).is_none(), "{source}");
        }
    }
}
