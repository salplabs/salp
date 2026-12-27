//! Byte offset and LSP position conversions for one file.

use salp_protocol::{LintPosition, LintRange};
use salp_text::LineIndex;

pub(crate) struct TextMap<'a> {
    source: &'a str,
    index: LineIndex,
}

impl<'a> TextMap<'a> {
    pub(crate) fn new(source: &'a str) -> Self {
        Self {
            source,
            index: LineIndex::new(source),
        }
    }

    pub(crate) fn position(&self, offset: usize) -> LintPosition {
        let offset = offset.min(self.source.len());
        let position = self.index.position(self.source, offset);
        LintPosition {
            line: position.line,
            character: position.character,
            offset: salp_text::char_boundary_at_or_before(self.source, offset) as u32,
        }
    }

    pub(crate) fn range(&self, start: usize, end: usize) -> LintRange {
        LintRange {
            start: self.position(start),
            end: self.position(end.max(start)),
        }
    }
}
