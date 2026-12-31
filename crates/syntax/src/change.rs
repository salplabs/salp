//! A text change between two revisions of a source.

use crate::Span;

/// A text change: bytes `start..old_end` of the previous source became
/// `start..new_end` of the new one.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct TextChange {
    pub start: u32,
    pub old_end: u32,
    pub new_end: u32,
}

impl TextChange {
    /// The smallest change turning `old` into `new` (common prefix and
    /// suffix, on character boundaries); `None` when they are equal.
    pub fn between(old: &str, new: &str) -> Option<Self> {
        if old == new {
            return None;
        }
        let (old_bytes, new_bytes) = (old.as_bytes(), new.as_bytes());
        let mut start = common_prefix(old_bytes, new_bytes);
        while !old.is_char_boundary(start) || !new.is_char_boundary(start) {
            start -= 1;
        }
        let limit = old.len().min(new.len()) - start;
        let mut suffix = common_suffix(
            &old_bytes[old.len() - limit..],
            &new_bytes[new.len() - limit..],
        );
        while !old.is_char_boundary(old.len() - suffix) || !new.is_char_boundary(new.len() - suffix)
        {
            suffix -= 1;
        }
        Some(Self {
            start: u32::try_from(start).ok()?,
            old_end: u32::try_from(old.len() - suffix).ok()?,
            new_end: u32::try_from(new.len() - suffix).ok()?,
        })
    }
}

/// All changes between two texts, in text order and apart from each other.
/// Each is in the text that the changes before it made, so that applying one
/// after another gives the new text.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct TextChanges(Vec<TextChange>);

impl From<TextChange> for TextChanges {
    fn from(change: TextChange) -> Self {
        Self(vec![change])
    }
}

impl std::ops::Deref for TextChanges {
    type Target = [TextChange];
    fn deref(&self) -> &[TextChange] {
        &self.0
    }
}

impl TextChanges {
    /// Add a change of the text these made. One that touches earlier ones
    /// becomes one change with them.
    pub fn push(&mut self, change: TextChange) {
        let first = self.0.partition_point(|held| held.new_end < change.start);
        let last = self.0.partition_point(|held| held.start <= change.old_end);
        let grown = change.new_end.wrapping_sub(change.old_end);
        let mut joined = change;
        let touched = &self.0[first..last];
        if let (Some(from), Some(to)) = (touched.first(), touched.last()) {
            joined.start = change.start.min(from.start);
            let end = change.old_end.max(to.new_end);
            joined.new_end = end.wrapping_add(grown);
            joined.old_end = touched.iter().fold(end, |end, held| {
                end.wrapping_add(held.old_end).wrapping_sub(held.new_end)
            });
        }
        for held in &mut self.0[last..] {
            for offset in [&mut held.start, &mut held.old_end, &mut held.new_end] {
                *offset = offset.wrapping_add(grown);
            }
        }
        self.0.splice(first..last, [joined]);
    }

    /// Changes that are in order and apart already.
    pub(crate) fn from_apart(changes: Vec<TextChange>) -> Self {
        Self(changes)
    }

    /// The one change that holds all of these, from the old text to the new.
    pub fn joined(&self) -> Option<TextChange> {
        let (first, last) = (self.0.first()?, self.0.last()?);
        let grown = self.0.iter().fold(0u32, |sum, change| {
            sum.wrapping_add(change.new_end)
                .wrapping_sub(change.old_end)
        });
        Some(TextChange {
            start: first.start,
            old_end: last.new_end.wrapping_sub(grown),
            new_end: last.new_end,
        })
    }

    /// Each change with its start in the old text.
    pub fn with_old_starts(&self) -> impl Iterator<Item = (u32, TextChange)> + '_ {
        let mut grown = 0u32;
        self.0.iter().map(move |change| {
            let start = change.start.wrapping_sub(grown);
            grown = grown
                .wrapping_add(change.new_end)
                .wrapping_sub(change.old_end);
            (start, *change)
        })
    }

    /// Where `range` of the old text is in the new one; `None` when a change
    /// is in it.
    pub fn moved(&self, range: Span) -> Option<Span> {
        let mut place = range;
        for (start, change) in self.with_old_starts() {
            if range.end <= start {
                break;
            }
            if range.start < start + (change.old_end - change.start) {
                return None;
            }
            let moved = |at: u32| at - change.old_end + change.new_end;
            place = Span::new(moved(place.start), moved(place.end));
        }
        Some(place)
    }
}

/// Pegea's mark-set rule for byte spans. All endpoints from one pivot
/// onwards move together. No prior revision or list of changes is kept.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct SuffixShift {
    pivot: u32,
    delta: u32,
}

impl TextChange {
    /// Check the byte geometry once, before translating any spans. Callers
    /// establish that the text outside the change is the same in both revisions.
    pub fn suffix_shift(self, old_len: usize, new_len: usize) -> Option<SuffixShift> {
        let before = u32::try_from(old_len).ok()?.checked_sub(self.old_end)?;
        let after = u32::try_from(new_len).ok()?.checked_sub(self.new_end)?;
        if before != after || self.start > self.old_end.min(self.new_end) {
            return None;
        }
        Some(SuffixShift {
            pivot: self.old_end,
            delta: self.new_end.wrapping_sub(self.old_end),
        })
    }
}

impl SuffixShift {
    #[inline]
    pub fn is_identity(self) -> bool {
        self.delta == 0
    }

    /// Translate an endpoint in the original document. A boundary exactly
    /// at an insertion follows the suffix. Prefix-only spans ending there
    /// should be copied unchanged. Reparse spans cut by the edit.
    #[inline]
    pub fn offset(self, value: u32) -> u32 {
        if value >= self.pivot {
            value.wrapping_add(self.delta)
        } else {
            value
        }
    }

    /// Both endpoints belong to the unchanged suffix. The checked source
    /// lengths allow wrapping arithmetic even for deletions larger than 2 GiB.
    #[inline]
    pub fn suffix(self, span: crate::Span) -> crate::Span {
        debug_assert!(span.start >= self.pivot);
        crate::Span::new(
            span.start.wrapping_add(self.delta),
            span.end.wrapping_add(self.delta),
        )
    }

    /// Fold another edit strictly inside the same leaf into one shift.
    /// No endpoint lies inside that leaf. Its original end is the pivot
    /// for the entire run. Changing a second leaf requires rebasing.
    pub fn within(
        self,
        leaf: crate::Span,
        change: TextChange,
        old_len: usize,
        new_len: usize,
    ) -> Option<Self> {
        let next = change.suffix_shift(old_len, new_len)?;
        if !self.is_identity() && self.pivot != leaf.end {
            return None;
        }
        let current_end = self.offset(leaf.end);
        if change.start <= leaf.start
            || change.old_end >= current_end
            || current_end as usize > old_len
        {
            return None;
        }
        Some(Self {
            pivot: leaf.end,
            delta: self.delta.wrapping_add(next.delta),
        })
    }
}

/// Bytes that are compared at once before looking at single ones.
const BLOCK: usize = 64;

/// How many bytes `a` and `b` have in common at their starts.
pub(super) fn common_prefix(a: &[u8], b: &[u8]) -> usize {
    let blocks = a.as_chunks::<BLOCK>().0.iter().zip(b.as_chunks().0);
    let same = blocks.take_while(|(a, b)| a == b).count() * BLOCK;
    let rest = a[same..].iter().zip(&b[same..]);
    same + rest.take_while(|(a, b)| a == b).count()
}

/// How many bytes `a` and `b` have in common at their ends.
pub(super) fn common_suffix(a: &[u8], b: &[u8]) -> usize {
    let (a_blocks, b_blocks) = (a.as_rchunks::<BLOCK>().1, b.as_rchunks().1);
    let blocks = a_blocks.iter().rev().zip(b_blocks.iter().rev());
    let same = blocks.take_while(|(a, b)| a == b).count() * BLOCK;
    let (a, b) = (&a[..a.len() - same], &b[..b.len() - same]);
    let rest = a.iter().rev().zip(b.iter().rev());
    same + rest.take_while(|(a, b)| a == b).count()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn suffixes_move_both_ways_without_signed_overflow() {
        use crate::Span;
        let change = TextChange {
            start: 0,
            old_end: u32::MAX - 2,
            new_end: 0,
        };
        let left = change.suffix_shift(u32::MAX as usize, 2).unwrap();
        assert_eq!(
            left.suffix(Span::new(u32::MAX - 2, u32::MAX)),
            Span::new(0, 2)
        );
        let insert = TextChange {
            start: 0,
            old_end: 0,
            new_end: u32::MAX - 2,
        };
        let right = insert.suffix_shift(2, u32::MAX as usize).unwrap();
        assert_eq!(right.suffix(Span::empty(0)), Span::empty(u32::MAX - 2));
        assert_eq!(right.offset(2), u32::MAX);
        assert!(change.suffix_shift(1, 1).is_none());
        assert!(insert.suffix_shift(3, u32::MAX as usize).is_none());
        assert!(TextChange {
            start: 5,
            old_end: 4,
            new_end: 4
        }
        .suffix_shift(6, 6)
        .is_none());
    }

    #[test]
    fn shifts_compose_only_inside_one_leaf() {
        use crate::Span;
        let leaf = Span::new(2, 8);
        let insert = TextChange {
            start: 4,
            old_end: 4,
            new_end: 9,
        };
        let first = SuffixShift::default().within(leaf, insert, 12, 17).unwrap();
        assert_eq!(
            (first.offset(2), first.offset(8), first.offset(12)),
            (2, 13, 17)
        );
        let delete = TextChange {
            start: 3,
            old_end: 10,
            new_end: 3,
        };
        let second = first.within(leaf, delete, 17, 10).unwrap();
        assert_eq!(
            (second.offset(2), second.offset(8), second.offset(12)),
            (2, 6, 10)
        );
        assert!(second.within(Span::new(1, 5), insert, 10, 15).is_none());
        for at in [2, 8] {
            let at_edge = TextChange {
                start: at,
                old_end: at,
                new_end: at + 1,
            };
            assert!(SuffixShift::default()
                .within(leaf, at_edge, 12, 13)
                .is_none());
        }
    }

    #[test]
    fn finds_changes_at_every_distance_from_the_ends() {
        for before in 0..130 {
            for after in [0, 1, 63, 64, 65, 129] {
                let (start, end) = ("a".repeat(before), "a".repeat(after));
                let change = |old: &str, new: &str| {
                    let old = format!("{start}{old}{end}");
                    let new = format!("{start}{new}{end}");
                    let change = TextChange::between(&old, &new).unwrap();
                    (change.start, change.old_end, change.new_end)
                };
                let at = before as u32;
                assert_eq!(change("é", "è"), (at, at + 2, at + 2));
                assert_eq!(change("b", "cdb"), (at, at, at + 2));
                // What is added could be anywhere among equal characters.
                let all = at + after as u32;
                assert_eq!(change("", "aa"), (all, all, all + 2));
            }
        }
    }
}
