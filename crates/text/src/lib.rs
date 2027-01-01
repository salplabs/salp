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
    pages: Arc<Vec<Page>>,
    // The original start of the row after one edited ASCII line. All
    // positions from here move together. Zero means no pending change.
    pivot: usize,
    delta: usize,
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct LineInfo<'a> {
    byte_len: usize,
    /// Offsets are relative to this line, so an earlier edit never needs to
    /// rewrite the character data for untouched lines.
    non_ascii: Option<&'a Arc<[NonAsciiRun]>>,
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

impl LineInfo<'_> {
    fn utf16_column(&self, byte_column: usize) -> u32 {
        let byte_column = byte_column.min(self.byte_len);
        let Some(runs) = self.non_ascii else {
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
        let Some(runs) = self.non_ascii else {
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
        // A client can send any column, which 32 bits may not hold in bytes.
        run.byte_end
            .saturating_add((utf16_column - run.utf16_end) as usize)
            .min(self.byte_len)
    }
}

/// Each page owns relative line ends. The low bit records CRLF. Count a
/// virtual LF on the last line too, so no lookup needs the source.
const PAGE: usize = 512;

#[derive(Debug, Clone)]
struct Page {
    line: usize,
    byte: usize,
    ends: Arc<[usize]>,
    unicode: Arc<[UnicodeRow]>,
}

impl Page {
    fn start(&self, row: usize) -> usize {
        self.byte + if row == 0 { 0 } else { self.ends[row - 1] >> 1 }
    }

    fn row(&self, offset: usize) -> usize {
        self.ends
            .partition_point(|end| end >> 1 <= offset - self.byte)
            .min(self.ends.len() - 1)
    }

    fn info(&self, row: usize) -> LineInfo<'_> {
        let end = self.ends[row];
        let byte_len = self.byte + (end >> 1) - self.start(row) - 1 - (end & 1);
        let non_ascii = self
            .unicode
            .binary_search_by_key(&row, |entry| entry.0)
            .ok()
            .map(|i| &self.unicode[i].1);
        LineInfo {
            byte_len,
            non_ascii,
        }
    }

    fn rows(&self, range: Range<usize>) -> impl Iterator<Item = Row> + '_ {
        range.map(|i| {
            let info = self.info(i);
            (info.byte_len, self.ends[i] & 1, info.non_ascii.cloned())
        })
    }
}

type UnicodeRow = (usize, Arc<[NonAsciiRun]>);
type Row = (usize, usize, Option<Arc<[NonAsciiRun]>>);

fn scan(source: &str) -> impl Iterator<Item = Row> + '_ {
    let mut runs = Vec::new();
    let ascii = source.is_ascii();
    let mut offset = 0;
    let bytes = source.as_bytes();
    memchr::memchr_iter(b'\n', bytes)
        .chain(std::iter::once(bytes.len()))
        .map(move |end| {
            let cr = usize::from(end < bytes.len() && end > offset && bytes[end - 1] == b'\r');
            let content = &source[offset..end - cr];
            offset = end + 1;
            (
                content.len(),
                cr,
                (!ascii && !content.is_ascii()).then(|| non_ascii_runs(content, &mut runs)),
            )
        })
}

fn pages(
    mut line: usize,
    mut byte: usize,
    rows: impl Iterator<Item = Row>,
    page_size: usize,
) -> Vec<Page> {
    // Most workspace files fit in one page.
    let mut pages = Vec::with_capacity(1);
    let mut ends = Vec::new();
    let mut unicode = Vec::new();
    let mut len = 0;
    let page = |line, byte, ends: &[usize], unicode: &[UnicodeRow], previous: Option<&Page>| Page {
        line,
        byte,
        // As in Pegea, neighbouring chunks with the same line layout can
        // share break offsets, even if none of their text is the same.
        ends: match previous {
            Some(prev) if prev.ends.as_ref() == ends => Arc::clone(&prev.ends),
            _ => Arc::from(ends),
        },
        unicode: if unicode.is_empty() {
            Arc::default()
        } else {
            Arc::from(unicode)
        },
    };
    for (width, cr, runs) in rows {
        if let Some(runs) = runs {
            unicode.push((ends.len(), runs));
        }
        len += width + cr + 1;
        ends.push((len << 1) | cr);
        if ends.len() == page_size {
            pages.push(page(line, byte, &ends, &unicode, pages.last()));
            line += ends.len();
            byte += len;
            ends.clear();
            unicode.clear();
            len = 0;
        }
    }
    if !ends.is_empty() {
        pages.push(page(line, byte, &ends, &unicode, pages.last()));
    }
    pages
}

impl LineIndex {
    pub fn new(source: &str) -> Self {
        Self {
            pages: Arc::new(pages(0, 0, scan(source), PAGE)),
            pivot: 0,
            delta: 0,
        }
    }

    #[inline]
    fn current(&self, byte: usize) -> usize {
        if byte >= self.pivot {
            byte.wrapping_add(self.delta)
        } else {
            byte
        }
    }

    // Only the row lookup needs an old coordinate. For a growing line all
    // additional bytes still belong to that same row, including its LF.
    #[inline]
    fn original(&self, byte: usize) -> usize {
        if byte >= self.pivot.wrapping_add(self.delta) {
            byte.wrapping_sub(self.delta)
        } else {
            byte.min(self.pivot - 1)
        }
    }

    #[inline]
    fn info<'a>(&self, page: &'a Page, row: usize) -> LineInfo<'a> {
        let mut info = page.info(row);
        if self.pivot != 0 && page.start(row + 1) == self.pivot {
            info.byte_len = info.byte_len.wrapping_add(self.delta);
        }
        info
    }

    fn flush_shift(&mut self) {
        if self.pivot != 0 {
            let at = self.pivot - 1;
            let a = self.page_at(at);
            self.shift_row(a, self.pages[a].row(at), self.delta, 0);
            self.pivot = 0;
            self.delta = 0;
        }
    }

    fn page_at(&self, offset: usize) -> usize {
        self.pages.partition_point(|p| p.byte <= offset) - 1
    }

    fn locate(&self, line: usize) -> (&Page, usize) {
        let page = &self.pages[self.pages.partition_point(|p| p.line <= line) - 1];
        (page, line - page.line)
    }

    /// Re-scan only touched lines. Copy at most two partial pages of
    /// unaffected rows. Other pages shift by changing their directory entry.
    /// `start..end` addresses the previous source, `source` is the new one.
    pub fn update_after_replace(
        &mut self,
        source: &str,
        start: usize,
        end: usize,
        inserted_len: usize,
    ) {
        let range = self.changed_lines(source.len(), start, end, inserted_len);
        self.update_lines(&source[range], source.len(), start, end, inserted_len);
    }

    /// A splice strictly inside an ASCII row leaves its terminator and
    /// column mapping unchanged. Avoid joining even a giant minified line.
    pub fn edit_ascii_row(&mut self, start: usize, end: usize, text: &str) -> bool {
        let old = self.original(start);
        let page = &self.pages[self.page_at(old)];
        let row = page.row(old);
        let info = self.info(page, row);
        if info.non_ascii.is_some()
            || end >= self.current(page.start(row)) + info.byte_len
            || !text.is_ascii()
            || text.contains('\n')
        {
            return false;
        }
        let delta = text.len().wrapping_sub(end - start);
        if delta != 0 {
            let pivot = page.start(row + 1);
            if self.pivot != pivot {
                let current = self.current(pivot);
                self.flush_shift();
                self.pivot = current;
            }
            self.delta = self.delta.wrapping_add(delta);
            if self.delta == 0 {
                self.pivot = 0;
            }
        }
        true
    }

    fn shift_row(&mut self, a: usize, from: usize, delta: usize, toggle_cr: usize) {
        // The row count and sparse Unicode column are unchanged.
        // Shift packed ends directly, preserving the other CRLF bits.
        let directory = Arc::make_mut(&mut self.pages);
        let ends = Arc::make_mut(&mut directory[a].ends);
        for packed in &mut ends[from..] {
            *packed = packed.wrapping_add(delta << 1);
        }
        ends[from] ^= toggle_cr;
        for page in &mut directory[a + 1..] {
            page.byte = page.byte.wrapping_add(delta);
        }
    }

    /// The new bytes needed for a splice, including both boundary rows.
    pub fn changed_lines(
        &self,
        len: usize,
        start: usize,
        end: usize,
        inserted_len: usize,
    ) -> Range<usize> {
        let left = self.original(start);
        let right = self.original(end);
        let first = &self.pages[self.page_at(left)];
        let last = &self.pages[self.page_at(right)];
        self.current(first.start(first.row(left)))
            ..(self.current(last.start(last.row(right) + 1)) - (end - start) + inserted_len)
                .min(len)
    }

    /// Same update from just the segment returned by `changed_lines`.
    pub fn update_lines(
        &mut self,
        segment: &str,
        len: usize,
        start: usize,
        end: usize,
        inserted_len: usize,
    ) {
        self.flush_shift();
        let a = self.page_at(start);
        let b = self.page_at(end);
        let first = &self.pages[a];
        let last = &self.pages[b];
        let from = first.row(start);
        let to = last.row(end) + 1;
        let right = last.start(to) - (end - start) + inserted_len;
        // An actual LF ends the last touched row before an unchanged
        // suffix. At EOF the virtual LF adds one final (possibly empty) row.
        let changed_count =
            memchr::memchr_iter(b'\n', segment.as_bytes()).count() + usize::from(right > len);
        let mut changed = scan(segment).take(changed_count).peekable();
        if a == b && to == from + 1 && changed_count == 1 {
            let old = first.rows(from..to).next().unwrap();
            let new = changed.peek().unwrap();
            if old.2 == new.2 {
                if old.0 == new.0 && old.1 == new.1 {
                    return;
                }
                self.shift_row(
                    a,
                    from,
                    inserted_len.wrapping_sub(end - start),
                    old.1 ^ new.1,
                );
                return;
            }
        }
        // Split a growing page evenly. Repeated newline inserts at the
        // same position must not leave one tiny page per keystroke.
        let count = from + changed_count + last.ends.len() - to;
        let size = count.div_ceil(count.div_ceil(PAGE));
        let rows = first
            .rows(0..from)
            .chain(changed)
            .chain(last.rows(to..last.ends.len()));
        let mut updated = pages(first.line, first.byte, rows, size);
        if a == b && updated.len() == 1 && first.unicode == updated[0].unicode {
            updated[0].unicode = Arc::clone(&first.unicode);
        }
        let after = a + updated.len();
        let directory = Arc::make_mut(&mut self.pages);
        directory.splice(a..=b, updated);
        for i in after..directory.len() {
            let prev = &directory[i - 1];
            let line = prev.line + prev.ends.len();
            let byte = prev.start(prev.ends.len());
            directory[i].line = line;
            directory[i].byte = byte;
        }
    }

    pub fn position(&self, source: &str, offset: usize) -> Position {
        let offset = char_boundary_at_or_before(source, offset);
        let old = self.original(offset);
        let page = &self.pages[self.page_at(old)];
        let row = page.row(old);
        Position::new(
            (page.line + row) as u32,
            self.info(page, row)
                .utf16_column(offset - self.current(page.start(row))),
        )
    }

    pub fn byte_range_to_lsp(&self, source: &str, range: Range<usize>) -> LspRange {
        LspRange::new(
            self.position(source, range.start),
            self.position(source, range.end),
        )
    }

    pub fn line_start(&self, line: usize) -> usize {
        let (page, row) = self.locate(line);
        self.current(page.start(row))
    }

    pub fn line_end(&self, line: usize) -> usize {
        let (page, row) = self.locate(line);
        self.current(page.start(row)) + self.info(page, row).byte_len
    }

    /// Where a line is, without its line break. `None` after the last line.
    pub fn line_range(&self, line: usize) -> Option<Range<usize>> {
        let (page, row) = self.locate(line);
        let start = (row < page.ends.len()).then(|| self.current(page.start(row)))?;
        Some(start..start + self.info(page, row).byte_len)
    }

    pub fn offset(&self, source_len: usize, position: Position) -> usize {
        let (page, row) = self.locate(position.line as usize);
        if row >= page.ends.len() {
            return source_len;
        }
        (self.current(page.start(row)) + self.info(page, row).byte_column(position.character))
            .min(source_len)
    }

    pub fn cursor(&self) -> LineCursor<'_> {
        LineCursor::new(self, 0, 0)
    }
}

/// A forward walk keeps the current row's UTF-16 mapping and bounds.
#[derive(Debug, Clone)]
pub struct LineCursor<'a> {
    index: &'a LineIndex,
    page: usize,
    row: usize,
    start: usize,
    next: usize,
    info: LineInfo<'a>,
}

impl<'a> LineCursor<'a> {
    fn new(index: &'a LineIndex, page: usize, row: usize) -> Self {
        let p = &index.pages[page];
        Self {
            index,
            page,
            row,
            start: index.current(p.start(row)),
            next: index.current(p.start(row + 1)),
            info: index.info(p, row),
        }
    }

    pub fn line(&mut self, offset: usize) -> usize {
        if offset < self.start || offset >= self.next {
            let page = &self.index.pages[self.page];
            if offset >= self.next
                && self.row + 1 < page.ends.len()
                && offset < self.index.current(page.start(self.row + 2))
            {
                *self = Self::new(self.index, self.page, self.row + 1);
            } else {
                let offset = self.index.original(offset);
                let page = self.index.page_at(offset);
                *self = Self::new(self.index, page, self.index.pages[page].row(offset));
            }
        }
        self.index.pages[self.page].line + self.row
    }

    pub fn position(&mut self, source: &str, offset: usize) -> Position {
        let offset = char_boundary_at_or_before(source, offset);
        Position::new(
            self.line(offset) as u32,
            self.info.utf16_column(offset - self.start),
        )
    }

    /// Byte range of the cursor's current line without its terminator.
    pub fn bounds(&self) -> Range<usize> {
        self.start..self.start + self.info.byte_len
    }

    pub fn column(&self, line: usize, offset: usize) -> u32 {
        if line == self.index.pages[self.page].line + self.row {
            return self.info.utf16_column(offset.saturating_sub(self.start));
        }
        let (page, row) = self.index.locate(line);
        self.index
            .info(page, row)
            .utf16_column(offset.saturating_sub(self.index.current(page.start(row))))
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

    impl LineIndex {
        fn apply_replace(&mut self, source: &str, start: usize, end: usize, replacement: &str) {
            let mut updated = source.to_owned();
            updated.replace_range(start..end, replacement);
            self.update_after_replace(&updated, start, end, replacement.len());
        }
    }

    /// Independent reference implementation that walks UTF-16 scalar widths.
    fn check_positions(source: &str, index: &LineIndex) {
        let mut line_start = 0;
        for (line_number, line) in source.split('\n').enumerate() {
            let content = if line_start + line.len() < source.len() {
                line.strip_suffix('\r').unwrap_or(line)
            } else {
                line
            };
            let range = index.line_range(line_number).unwrap();
            assert_eq!(range, line_start..line_start + content.len());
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
        assert_eq!(index.line_range(source.split('\n').count()), None);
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
                        let mut direct = initial.clone();
                        if direct.edit_ascii_row(start, end, replacement) {
                            check_positions(&edited, &direct);
                        }
                    }
                }
            }
            // Editor and background snapshots may continue reading the old index.
            check_positions(original, &initial);
        }
    }

    #[test]
    fn typing_shares_the_directory_across_page_boundaries_and_undo() {
        let mut text = "abcd\r\n".repeat(PAGE + 2) + "😀\nend";
        let mut index = LineIndex::new(&text);
        for line in [PAGE - 1, PAGE, 0, PAGE + 3] {
            let start = index.line_start(line) + 1;
            for (n, insert) in [(0, "123456789"), (10, ""), (0, "b")] {
                assert!(index.edit_ascii_row(start, start + n, insert));
                text.replace_range(start..start + n, insert);
                check_positions(&text, &index);
                let mut cursor = index.cursor();
                for offset in (0..=text.len()).chain((0..text.len()).rev()) {
                    assert_eq!(
                        cursor.position(&text, offset),
                        index.position(&text, offset)
                    );
                }
            }
        }
        let old = index.clone();
        assert!(index.edit_ascii_row(1, 1, "bytes"));
        text.insert_str(1, "bytes");
        assert!(Arc::ptr_eq(&old.pages, &index.pages));
        assert!(index.edit_ascii_row(2, 3, ""));
        text.remove(2);
        assert!(Arc::ptr_eq(&old.pages, &index.pages));
        let next = index.line_start(PAGE);
        assert!(index.edit_ascii_row(next, next, "more"));
        text.insert_str(next, "more");
        check_positions(&text, &index);
        text.replace_range(2..next + 2, "😀\r\n");
        index.update_after_replace(&text, 2, next + 2, 6);
        check_positions(&text, &index);
    }

    #[test]
    fn repeated_layout_shares_offsets_and_edits_detach_only_the_changed_page() {
        let mut text = "x\n".repeat(PAGE) + "y\n".repeat(PAGE).as_str();
        let mut index = LineIndex::new(&text);
        assert!(Arc::ptr_eq(&index.pages[0].ends, &index.pages[1].ends));
        let before = index.clone();
        for insert in ["\r", "abc"] {
            text.insert_str(1, insert);
            index.update_after_replace(&text, 1, 1, insert.len());
            check_positions(&text, &index);
            assert!(!Arc::ptr_eq(&before.pages[0].ends, &index.pages[0].ends));
            assert!(Arc::ptr_eq(&before.pages[1].ends, &index.pages[1].ends));
        }
    }

    #[test]
    fn edits_cross_page_boundaries_and_keep_untouched_pages() {
        let mut source = "a😀\r\nß\n".repeat(PAGE * 2);
        let mut index = LineIndex::new(&source);
        let initial = index.clone();
        let pos = index.line_start(PAGE - 1);
        index.apply_replace(&source, pos, pos, "a\n");
        source.insert_str(pos, "a\n");
        check_positions(&source, &index);
        let untouched = initial.pages.last().unwrap();
        let shifted = index.pages.last().unwrap();
        assert!(Arc::ptr_eq(&untouched.ends, &shifted.ends));
        assert!(Arc::ptr_eq(&untouched.unicode, &shifted.unicode));
        let mut cursor = index.cursor();
        for offset in (0..source.len())
            .step_by(5)
            .chain((0..source.len()).rev().step_by(7))
        {
            assert_eq!(
                cursor.position(&source, offset),
                index.position(&source, offset)
            );
        }
        let end = index.offset(source.len(), Position::new((PAGE * 3) as u32, 1));
        index.apply_replace(&source, pos, end, "中\r\n");
        source.replace_range(pos..end, "中\r\n");
        check_positions(&source, &index);
        let mut snapshot = index.clone();
        for _ in 0..PAGE {
            snapshot.apply_replace(&source, 0, 0, "\n");
            source.insert(0, '\n');
        }
        assert!(snapshot.pages.len() <= index.pages.len() + 3);
        check_positions(&source, &snapshot);
    }

    #[test]
    fn cloned_line_indexes_share_storage_and_keep_untouched_unicode_lines() {
        let source = "first\n😀 second\nlast";
        let original = LineIndex::new(source);
        let mut edited = original.clone();
        assert!(Arc::ptr_eq(&original.pages[0].ends, &edited.pages[0].ends));
        assert!(Arc::ptr_eq(
            &original.pages[0].unicode,
            &edited.pages[0].unicode
        ));
        assert!(original.pages[0].info(0).non_ascii.is_none());
        edited.apply_replace(source, 0, 0, "new\n");
        assert!(Arc::ptr_eq(
            original.pages[0].info(1).non_ascii.unwrap(),
            edited.pages[0].info(2).non_ascii.unwrap(),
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
        assert!(Arc::ptr_eq(&original.pages[0].ends, &edited.pages[0].ends));
        assert!(Arc::ptr_eq(
            &original.pages[0].unicode,
            &edited.pages[0].unicode
        ));
        let mut source = source.replace('😀', "🌟");
        check_positions(&source, &edited);

        // Changing a line terminator shifts following starts while keeping
        // every line's UTF-16 mapping.
        let newline = source.find("é\n").unwrap() + 'é'.len_utf8();
        edited.apply_replace(&source, newline, newline, "\r");
        source.insert(newline, '\r');
        assert!(!Arc::ptr_eq(&original.pages[0].ends, &edited.pages[0].ends));
        assert!(Arc::ptr_eq(
            &original.pages[0].unicode,
            &edited.pages[0].unicode
        ));
        check_positions(&source, &edited);

        // Reversing the edit also retains the Unicode mapping.
        edited.apply_replace(&source, newline, newline + 1, "");
        source.remove(newline);
        assert!(Arc::ptr_eq(
            &original.pages[0].unicode,
            &edited.pages[0].unicode
        ));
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
