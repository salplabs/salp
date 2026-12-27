//! A text change between two revisions of a source.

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

/// Bytes that are compared at once before looking at single ones.
const BLOCK: usize = 64;

/// How many bytes `a` and `b` have in common at their starts.
fn common_prefix(a: &[u8], b: &[u8]) -> usize {
    let blocks = a.as_chunks::<BLOCK>().0.iter().zip(b.as_chunks().0);
    let same = blocks.take_while(|(a, b)| a == b).count() * BLOCK;
    let rest = a[same..].iter().zip(&b[same..]);
    same + rest.take_while(|(a, b)| a == b).count()
}

/// How many bytes `a` and `b` have in common at their ends.
fn common_suffix(a: &[u8], b: &[u8]) -> usize {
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
