//! Source spans, findings and UTF-16 / byte / LSP position conversion.

mod findings;
pub use findings::{Severity, SourceDiagnostic};

use std::ops::Range;
use std::sync::Arc;

use lsp_types::{CompletionItem, CompletionTextEdit, Position, Range as LspRange};

/// Snap `offset` to the nearest valid UTF-8 character boundary at or before it.
pub fn char_boundary_at_or_before(text: &str, offset: usize) -> usize {
    let mut offset = offset.min(text.len());
    while offset > 0 && !text.is_char_boundary(offset) {
        offset -= 1;
    }
    offset
}

/// Remap completion item text-edit ranges through `map_range`.
pub fn remap_completion_item_ranges(
    items: &mut [CompletionItem],
    map_range: impl Fn(LspRange) -> LspRange,
) {
    for item in items {
        if let Some(edit) = item.text_edit.as_mut() {
            match edit {
                CompletionTextEdit::Edit(edit) => {
                    edit.range = map_range(edit.range);
                }
                CompletionTextEdit::InsertAndReplace(edit) => {
                    edit.insert = map_range(edit.insert);
                    edit.replace = map_range(edit.replace);
                }
            }
        }
        if let Some(edits) = item.additional_text_edits.as_mut() {
            for edit in edits {
                edit.range = map_range(edit.range);
            }
        }
    }
}

/// Shared position index with byte offsets only for line starts and runs of
/// non-ASCII characters. ASCII columns map directly to UTF-16 columns, so storing every
/// character boundary wastes memory and makes snapshot clones and edits scale
/// with all characters in the document.
#[derive(Debug, Clone)]
pub struct LineIndex {
    starts: Arc<Vec<usize>>,
    lines: Arc<Vec<LineInfo>>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct LineInfo {
    byte_len: usize,
    /// Offsets are relative to this line, so an earlier edit never needs to
    /// rewrite the character data for untouched lines.
    non_ascii: Option<Arc<[NonAsciiRun]>>,
}

/// Neighbouring characters that all take the same bytes, 2 to 4. Those of 4
/// bytes are two UTF-16 units, the others one.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct NonAsciiRun {
    byte_start: usize,
    byte_end: usize,
    utf16_start: u32,
    utf16_end: u32,
    character_bytes: u8,
}

impl NonAsciiRun {
    fn character_units(&self) -> u32 {
        if self.character_bytes == 4 {
            2
        } else {
            1
        }
    }
}

/// `runs` is a buffer that lines share.
fn non_ascii_runs(source: &str, runs: &mut Vec<NonAsciiRun>) -> Arc<[NonAsciiRun]> {
    let bytes = source.as_bytes();
    runs.clear();
    let mut byte = 0;
    let mut utf16 = 0;
    while let Some(ascii) = bytes[byte..].iter().position(|byte| !byte.is_ascii()) {
        byte += ascii;
        utf16 += ascii as u32;
        // The first byte of a character tells how many it has.
        let size = |first: u8| match first {
            0..0xc0 => 1,
            0xc0..0xe0 => 2,
            0xe0..0xf0 => 3,
            0xf0.. => 4,
        };
        let mut run = NonAsciiRun {
            byte_start: byte,
            byte_end: byte,
            utf16_start: utf16,
            utf16_end: utf16,
            character_bytes: size(bytes[byte]),
        };
        let units = run.character_units();
        while byte < bytes.len() && size(bytes[byte]) == run.character_bytes {
            byte += usize::from(run.character_bytes);
            utf16 += units;
        }
        run.byte_end = byte;
        run.utf16_end = utf16;
        runs.push(run);
    }
    Arc::from(runs.as_slice())
}

impl LineInfo {
    fn new(source: &str, runs: &mut Vec<NonAsciiRun>) -> Self {
        Self {
            byte_len: source.len(),
            non_ascii: (!source.is_ascii()).then(|| non_ascii_runs(source, runs)),
        }
    }

    fn utf16_column(&self, byte_column: usize) -> u32 {
        let byte_column = byte_column.min(self.byte_len);
        let Some(runs) = self.non_ascii.as_deref() else {
            return byte_column as u32;
        };
        let before = runs.partition_point(|run| run.byte_start < byte_column);
        let Some(run) = before.checked_sub(1).map(|index| runs[index]) else {
            return byte_column as u32;
        };
        if byte_column < run.byte_end {
            let characters = (byte_column - run.byte_start) / usize::from(run.character_bytes);
            return run.utf16_start + characters as u32 * run.character_units();
        }
        run.utf16_end + (byte_column - run.byte_end) as u32
    }

    fn byte_column(&self, utf16_column: u32) -> usize {
        let Some(runs) = self.non_ascii.as_deref() else {
            return (utf16_column as usize).min(self.byte_len);
        };
        let before = runs.partition_point(|run| run.utf16_start < utf16_column);
        let Some(run) = before.checked_sub(1).map(|index| runs[index]) else {
            return (utf16_column as usize).min(self.byte_len);
        };
        if utf16_column < run.utf16_end {
            let characters = (utf16_column - run.utf16_start) / run.character_units();
            return run.byte_start + characters as usize * usize::from(run.character_bytes);
        }
        (run.byte_end + (utf16_column - run.utf16_end) as usize).min(self.byte_len)
    }
}

fn index_lines(source: &str) -> (Vec<usize>, Vec<LineInfo>) {
    let mut starts = Vec::new();
    let mut lines = Vec::new();
    let mut runs = Vec::new();
    let mut line_start = 0;
    for line in source.split('\n') {
        starts.push(line_start);
        // CR is a terminator only when immediately followed by LF.
        let content = if line_start + line.len() < source.len() {
            line.strip_suffix('\r').unwrap_or(line)
        } else {
            line
        };
        lines.push(LineInfo::new(content, &mut runs));
        line_start += line.len() + 1;
    }
    (starts, lines)
}

impl LineIndex {
    pub fn new(source: &str) -> Self {
        let (starts, lines) = index_lines(source);
        Self {
            starts: Arc::new(starts),
            lines: Arc::new(lines),
        }
    }

    /// Reindex only the lines touched by an edit. Both single-line and
    /// multiline changes retain the shared character data of untouched lines.
    pub fn apply_replace(&mut self, source: &str, start: usize, end: usize, replacement: &str) {
        debug_assert!(start <= end && end <= source.len());
        let start_line = self
            .starts
            .partition_point(|&line_start| line_start <= start)
            .saturating_sub(1);
        let end_line = self
            .starts
            .partition_point(|&line_start| line_start <= end)
            .saturating_sub(1);
        let line_start = self.starts[start_line];
        let segment_end = self
            .starts
            .get(end_line + 1)
            .copied()
            .unwrap_or(source.len());
        let delta = replacement.len() as isize - (end - start) as isize;
        let mut segment =
            String::with_capacity((segment_end - line_start).saturating_add_signed(delta));
        segment.push_str(&source[line_start..start]);
        segment.push_str(replacement);
        segment.push_str(&source[end..segment_end]);
        let (mut updated_starts, mut updated_lines) = index_lines(&segment);
        let suffix = end_line + 1;
        if suffix < self.lines.len() {
            // The trailing empty line belongs to the untouched suffix.
            updated_starts.pop();
            updated_lines.pop();
        }
        let updated_count = updated_starts.len();
        let touched = start_line..suffix;
        let shifts_suffix = delta != 0 && suffix < self.starts.len();
        // Edits that preserve positions can keep sharing the original vectors.
        if shifts_suffix
            || !self.starts[touched.clone()]
                .iter()
                .copied()
                .eq(updated_starts.iter().map(|offset| line_start + offset))
        {
            let new_starts = updated_starts.into_iter().map(|offset| line_start + offset);
            let new_segment_end = line_start + segment.len();
            let shifted = |offset| new_segment_end + (offset - segment_end);
            if let Some(starts) = Arc::get_mut(&mut self.starts) {
                starts.splice(touched.clone(), new_starts);
                if shifts_suffix {
                    for offset in &mut starts[start_line + updated_count..] {
                        *offset = shifted(*offset);
                    }
                }
            } else {
                // Build the new snapshot directly, shifting the suffix as it is copied.
                let mut starts =
                    Vec::with_capacity(self.starts.len() - touched.len() + updated_count);
                starts.extend_from_slice(&self.starts[..start_line]);
                starts.extend(new_starts);
                let old_suffix = &self.starts[suffix..];
                if shifts_suffix {
                    starts.extend(old_suffix.iter().copied().map(shifted));
                } else {
                    starts.extend_from_slice(old_suffix);
                }
                self.starts = Arc::new(starts);
            }
        }
        if self.lines[touched.clone()] != updated_lines {
            if let Some(lines) = Arc::get_mut(&mut self.lines) {
                lines.splice(touched, updated_lines);
            } else {
                let mut lines =
                    Vec::with_capacity(self.lines.len() - touched.len() + updated_count);
                lines.extend_from_slice(&self.lines[..start_line]);
                lines.extend(updated_lines);
                lines.extend_from_slice(&self.lines[suffix..]);
                self.lines = Arc::new(lines);
            }
        }
    }

    pub fn position(&self, source: &str, offset: usize) -> Position {
        let offset = char_boundary_at_or_before(source, offset);
        let line = self
            .starts
            .partition_point(|&start| start <= offset)
            .saturating_sub(1);
        Position::new(
            line as u32,
            self.lines[line].utf16_column(offset - self.starts[line]),
        )
    }

    pub fn byte_range_to_lsp(&self, source: &str, range: Range<usize>) -> LspRange {
        LspRange::new(
            self.position(source, range.start),
            self.position(source, range.end),
        )
    }

    pub fn line_start(&self, line: usize) -> usize {
        self.starts[line]
    }

    /// A cursor for offsets that arrive mostly in order, such as a token
    /// stream: each lookup costs the lines it passes instead of a search.
    pub fn cursor(&self) -> LineCursor<'_> {
        LineCursor {
            index: self,
            line: 0,
        }
    }

    pub fn line_end(&self, line: usize) -> usize {
        self.starts[line] + self.lines[line].byte_len
    }

    pub fn offset(&self, source_len: usize, position: Position) -> usize {
        let line = position.line as usize;
        let Some(info) = self.lines.get(line) else {
            return source_len;
        };
        (self.starts[line] + info.byte_column(position.character)).min(source_len)
    }
}

/// Forward walk over a [`LineIndex`]; see [`LineIndex::cursor`].
#[derive(Debug, Clone)]
pub struct LineCursor<'a> {
    index: &'a LineIndex,
    line: usize,
}

impl LineCursor<'_> {
    /// Lines scanned one by one before a forward jump falls back to a search.
    const WALK: usize = 8;

    /// The line containing byte `offset`. Moving forward walks a few lines
    /// and then searches only what lies ahead; moving back searches.
    pub fn line(&mut self, offset: usize) -> usize {
        let starts = &self.index.starts;
        if offset < starts[self.line] {
            self.line = starts
                .partition_point(|&start| start <= offset)
                .saturating_sub(1);
            return self.line;
        }
        for _ in 0..Self::WALK {
            match starts.get(self.line + 1) {
                Some(&next) if next <= offset => self.line += 1,
                _ => return self.line,
            }
        }
        let ahead = &starts[self.line + 1..];
        self.line += ahead.partition_point(|&start| start <= offset);
        self.line
    }

    /// Same as [`LineIndex::position`].
    pub fn position(&mut self, source: &str, offset: usize) -> Position {
        let offset = char_boundary_at_or_before(source, offset);
        let line = self.line(offset);
        Position::new(line as u32, self.column(line, offset))
    }

    /// UTF-16 column of byte `offset` on `line`, clamped to its content.
    pub fn column(&self, line: usize, offset: usize) -> u32 {
        let start = self.index.starts[line];
        self.index.lines[line].utf16_column(offset.saturating_sub(start))
    }

    pub fn index(&self) -> &LineIndex {
        self.index
    }
}

/// [`LineIndex::position`] for offsets visited in ascending order, without
/// indexing the whole source. Each step scans only the bytes since the
/// previous offset, so a few positions in a large file stay cheap.
#[derive(Debug, Clone)]
pub struct LinePositions<'a> {
    source: &'a str,
    /// Newlines before this offset are counted.
    cursor: usize,
    line: u32,
    line_start: usize,
    /// End of the current line's content, without its terminator.
    content_end: Option<usize>,
    /// The UTF-16 length of `line_start..column_byte`.
    column_byte: usize,
    column_utf16: u32,
}

impl<'a> LinePositions<'a> {
    pub fn new(source: &'a str) -> Self {
        Self {
            source,
            cursor: 0,
            line: 0,
            line_start: 0,
            content_end: None,
            column_byte: 0,
            column_utf16: 0,
        }
    }

    /// Same as [`LineIndex::position`]; an offset before the previous one
    /// restarts from the beginning of the source.
    pub fn position(&mut self, offset: usize) -> Position {
        let offset = char_boundary_at_or_before(self.source, offset);
        if offset < self.cursor {
            *self = Self::new(self.source);
        }
        let bytes = self.source.as_bytes();
        for (index, byte) in bytes[self.cursor..offset].iter().enumerate() {
            if *byte == b'\n' {
                self.line += 1;
                self.line_start = self.cursor + index + 1;
                self.content_end = None;
                self.column_byte = self.line_start;
                self.column_utf16 = 0;
            }
        }
        self.cursor = offset;
        let line_start = self.line_start;
        let content_end = *self.content_end.get_or_insert_with(|| {
            match bytes[line_start..].iter().position(|byte| *byte == b'\n') {
                // CR is a terminator only when immediately followed by LF.
                Some(length) if length > 0 && bytes[line_start + length - 1] == b'\r' => {
                    line_start + length - 1
                }
                Some(length) => line_start + length,
                None => bytes.len(),
            }
        });
        let target = offset.min(content_end);
        if target > self.column_byte {
            let text = &self.source[self.column_byte..target];
            self.column_utf16 += if text.is_ascii() {
                text.len() as u32
            } else {
                text.encode_utf16().count() as u32
            };
            self.column_byte = target;
        }
        Position::new(self.line, self.column_utf16)
    }

    /// Same as [`LineIndex::byte_range_to_lsp`].
    pub fn byte_range_to_lsp(&mut self, range: Range<usize>) -> LspRange {
        LspRange::new(self.position(range.start), self.position(range.end))
    }
}

#[cfg(test)]
mod line_index_tests {
    use super::*;

    /// Independent reference implementation that walks UTF-16 scalar widths.
    fn check_positions(source: &str, index: &LineIndex) {
        let mut line_start = 0;
        for (line_number, line) in source.split('\n').enumerate() {
            let content = if line_start + line.len() < source.len() {
                line.strip_suffix('\r').unwrap_or(line)
            } else {
                line
            };
            for column in 0..=content.encode_utf16().count() + 2 {
                let mut expected_byte = 0;
                let mut units = 0;
                for character in content.chars() {
                    if units + character.len_utf16() > column {
                        break;
                    }
                    units += character.len_utf16();
                    expected_byte += character.len_utf8();
                }
                assert_eq!(
                    index.offset(
                        source.len(),
                        Position::new(line_number as u32, column as u32)
                    ),
                    line_start + expected_byte,
                    "UTF-16 position {line_number}:{column} in {source:?}"
                );
            }
            for byte_column in 0..=line.len() {
                let mut end = byte_column.min(content.len());
                while !content.is_char_boundary(end) {
                    end -= 1;
                }
                assert_eq!(
                    index.position(source, line_start + byte_column),
                    Position::new(
                        line_number as u32,
                        content[..end].encode_utf16().count() as u32
                    ),
                    "byte offset {} in {source:?}",
                    line_start + byte_column
                );
            }
            line_start += line.len() + 1;
        }
        assert_eq!(
            index.offset(source.len(), Position::new(u32::MAX, 0)),
            source.len()
        );
    }

    #[test]
    fn sparse_line_index_matches_utf16_reference_after_arbitrary_edits() {
        for original in [
            "",
            "ascii",
            "a😀é中b",
            "a\r\nb\n",
            "😀\r\né\n中",
            "中文é😀🌟éü x中文\n",
            "\r",
            "\n\n",
        ] {
            let initial = LineIndex::new(original);
            check_positions(original, &initial);
            let boundaries = original
                .char_indices()
                .map(|(offset, _)| offset)
                .chain(std::iter::once(original.len()))
                .collect::<Vec<_>>();
            for &start in &boundaries {
                for &end in boundaries.iter().filter(|&&end| end >= start) {
                    for replacement in ["", "x", "😀", "é\n中", "\r", "\n", "\r\n"] {
                        let mut index = initial.clone();
                        index.apply_replace(original, start, end, replacement);
                        let mut edited = original.to_owned();
                        edited.replace_range(start..end, replacement);
                        check_positions(&edited, &index);
                    }
                }
            }
            // Editor and background snapshots may continue reading the old index.
            check_positions(original, &initial);
        }
    }

    #[test]
    fn cloned_line_indexes_share_storage_and_keep_untouched_unicode_lines() {
        let source = "first\n😀 second\nlast";
        let original = LineIndex::new(source);
        let mut edited = original.clone();
        assert!(Arc::ptr_eq(&original.starts, &edited.starts));
        assert!(Arc::ptr_eq(&original.lines, &edited.lines));
        assert!(original.lines[0].non_ascii.is_none());
        edited.apply_replace(source, 0, 0, "new\n");
        assert!(Arc::ptr_eq(
            original.lines[1].non_ascii.as_ref().unwrap(),
            edited.lines[2].non_ascii.as_ref().unwrap(),
        ));
        check_positions(source, &original);
        check_positions(&format!("new\n{source}"), &edited);
    }

    #[test]
    fn mapping_preserving_edits_keep_shared_index_vectors() {
        let source = "alpha\r\n😀é\nlast\n";
        let original = LineIndex::new(source);
        let mut edited = original.clone();
        let emoji_start = source.find('😀').unwrap();
        edited.apply_replace(source, emoji_start, emoji_start + '😀'.len_utf8(), "🌟");
        assert!(Arc::ptr_eq(&original.starts, &edited.starts));
        assert!(Arc::ptr_eq(&original.lines, &edited.lines));
        let mut source = source.replace('😀', "🌟");
        check_positions(&source, &edited);

        // Changing a line terminator shifts following starts while keeping
        // every line's UTF-16 mapping.
        let newline = source.find("é\n").unwrap() + 'é'.len_utf8();
        edited.apply_replace(&source, newline, newline, "\r");
        source.insert(newline, '\r');
        assert!(!Arc::ptr_eq(&original.starts, &edited.starts));
        assert!(Arc::ptr_eq(&original.lines, &edited.lines));
        check_positions(&source, &edited);

        // Another edit can now shift the unshared starts in place.
        edited.apply_replace(&source, newline, newline + 1, "");
        source.remove(newline);
        assert!(Arc::ptr_eq(&original.lines, &edited.lines));
        check_positions(&source, &edited);
    }

    #[test]
    fn line_positions_match_line_index() {
        for source in [
            "",
            "ascii",
            "a😀é中b",
            "a\r\nb\n",
            "😀\r\né\n中",
            "\r",
            "a\rb\r",
            "\n\n",
            "\u{feff}key=😀\r\n\r\nzwei=中文\nlast😀",
        ] {
            let index = LineIndex::new(source);
            let mut positions = LinePositions::new(source);
            for offset in 0..=source.len() + 2 {
                assert_eq!(
                    positions.position(offset),
                    index.position(source, offset),
                    "offset {offset} in {source:?}"
                );
            }
            // Revisiting an earlier offset restarts the scan.
            for offset in (0..=source.len()).rev().step_by(3) {
                assert_eq!(
                    positions.byte_range_to_lsp(offset..source.len()),
                    index.byte_range_to_lsp(source, offset..source.len()),
                    "range {offset}.. in {source:?}"
                );
            }
        }
    }
}

#[cfg(test)]
mod line_cursor_tests {
    use super::*;

    #[test]
    fn cursor_positions_match_the_index_in_any_order() {
        let mut source = String::new();
        for line in 0..40 {
            source.push_str(match line % 4 {
                0 => "plain ascii line\n",
                1 => "naïve 😀 text\r\n",
                2 => "\n",
                _ => "{\"key\": \"välue\"}\n",
            });
        }
        let empty = LineIndex::new("");
        assert_eq!(empty.cursor().position("", 0), empty.position("", 0));
        let index = LineIndex::new(&source);
        let offsets = (0..=source.len()).collect::<Vec<_>>();
        // Forward one byte at a time, then long jumps, then backwards.
        let mut orders = vec![offsets.clone()];
        orders.push(offsets.iter().copied().step_by(97).collect());
        orders.push(offsets.iter().rev().copied().collect());
        for order in orders {
            let mut cursor = index.cursor();
            for offset in order {
                assert_eq!(
                    cursor.position(&source, offset),
                    index.position(&source, offset),
                    "offset {offset}"
                );
            }
        }
    }
}
