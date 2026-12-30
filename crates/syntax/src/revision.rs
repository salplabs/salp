//! An editor revision owns either one string or a directory of immutable
//! UTF-8 pieces. A contiguous consumer converts the directory once, dropping
//! its pieces. There is no parent link or second retained representation.
use std::{
    ops::{Deref, Range},
    sync::{Arc, Mutex, OnceLock},
};

#[derive(Debug, Clone)]
pub struct Revision(Storage);
#[derive(Debug, Clone)]
enum Storage {
    Flat(Arc<str>),
    Split(Arc<Split>),
}
#[derive(Debug)]
struct Split {
    len: usize,
    pieces: Mutex<Option<Arc<Vec<Piece>>>>,
    contiguous: OnceLock<Arc<str>>,
}
#[derive(Clone, Debug)]
struct Piece {
    start: usize,
    data: Arc<str>,
    bytes: Range<usize>,
}
impl Piece {
    fn text(&self) -> &str {
        &self.data[self.bytes.clone()]
    }
}

impl From<Arc<str>> for Revision {
    fn from(s: Arc<str>) -> Self {
        Self(Storage::Flat(s))
    }
}
impl From<&str> for Revision {
    fn from(s: &str) -> Self {
        Self::from(Arc::<str>::from(s))
    }
}
impl From<String> for Revision {
    fn from(s: String) -> Self {
        Self::from(Arc::<str>::from(s))
    }
}
impl Deref for Revision {
    type Target = Arc<str>;
    fn deref(&self) -> &Self::Target {
        match &self.0 {
            Storage::Flat(text) => text,
            Storage::Split(s) => s.contiguous.get_or_init(|| {
                let pieces = s.pieces.lock().unwrap().take().unwrap();
                join(s.len, pieces.iter().map(Piece::text))
            }),
        }
    }
}

fn join<'a>(len: usize, parts: impl Iterator<Item = &'a str>) -> Arc<str> {
    let mut buffer = Arc::<[u8]>::new_uninit_slice(len);
    let mut tail = Arc::get_mut(&mut buffer).unwrap();
    for part in parts {
        let (head, rest) = tail.split_at_mut(part.len());
        head.write_copy_of_slice(part.as_bytes());
        tail = rest;
    }
    assert!(tail.is_empty());
    // SAFETY: every byte was initialized from a complete UTF-8 slice.
    // str and [u8] have the same layout and length metadata.
    unsafe { Arc::from_raw(Arc::into_raw(buffer.assume_init()) as *const str) }
}

impl Revision {
    pub fn len(&self) -> usize {
        match &self.0 {
            Storage::Flat(s) => s.len(),
            Storage::Split(s) => s.len,
        }
    }
    pub fn is_empty(&self) -> bool {
        self.len() == 0
    }
    pub fn same(&self, other: &Self) -> bool {
        match (&self.0, &other.0) {
            (Storage::Flat(a), Storage::Flat(b)) => Arc::ptr_eq(a, b),
            (Storage::Split(a), Storage::Split(b)) => Arc::ptr_eq(a, b),
            _ => false,
        }
    }

    fn with_pieces<T>(&self, f: impl FnOnce(&[Piece]) -> T) -> T {
        if let Storage::Split(s) = &self.0 {
            if let Some(pieces) = {
                let guard = s.pieces.lock().unwrap();
                guard.clone()
            } {
                return f(&pieces);
            }
        }
        f(&[Piece {
            start: 0,
            data: Arc::clone(self),
            bytes: 0..self.len(),
        }])
    }

    /// Visit the complete UTF-8 document in order without allocating a flat
    /// string. The visitor runs without the directory lock, so it may reenter
    /// this revision, even if another reader requests contiguous text.
    pub fn for_each_chunk(&self, mut visit: impl FnMut(&str)) {
        self.with_pieces(|pieces| {
            for piece in pieces {
                visit(piece.text());
            }
        })
    }

    /// Borrow the requested bytes, joining only a range that crosses pieces.
    pub fn read<T>(&self, range: Range<usize>, f: impl FnOnce(&str) -> T) -> Option<T> {
        if range.start > range.end || range.end > self.len() {
            return None;
        }
        self.with_pieces(|pieces| {
            let first = pieces.partition_point(|p| p.start <= range.start) - 1;
            let p = &pieces[first];
            if range.end <= p.start + p.bytes.len() {
                return p
                    .text()
                    .get(range.start - p.start..range.end - p.start)
                    .map(f);
            }
            let mut s = String::with_capacity(range.len());
            for p in &pieces[first..] {
                if p.start >= range.end {
                    break;
                }
                s.push_str(p.text().get(
                    range.start.saturating_sub(p.start)..(range.end - p.start).min(p.bytes.len()),
                )?);
            }
            Some(f(&s))
        })
    }

    /// Boundaries are checked even for deletes. Adjacent small fragments
    /// coalesce, so a typing run doesn't create one piece per character.
    pub fn replace(&self, range: Range<usize>, text: &str) -> Option<Self> {
        if range.start > range.end || range.end > self.len() {
            return None;
        }
        let len = (self.len() - range.len()).checked_add(text.len())?;
        if len <= 4096 && matches!(self.0, Storage::Flat(_)) {
            return Some(
                join(
                    len,
                    [self.get(..range.start)?, text, self.get(range.end..)?].into_iter(),
                )
                .into(),
            );
        }
        self.with_pieces(|pieces| {
            let first = pieces.partition_point(|p| p.start <= range.start) - 1;
            let last = pieces.partition_point(|p| p.start <= range.end) - 1;
            let left = &pieces[first];
            let right = &pieces[last];
            let a = left.bytes.start + range.start - left.start;
            let b = right.bytes.start + range.end - right.start;
            if !left.data.is_char_boundary(a) || !right.data.is_char_boundary(b) {
                return None;
            }
            let mut next = Vec::<Piece>::with_capacity(pieces.len() + 2 - (last - first));
            next.extend_from_slice(&pieces[..first]);
            let mut start = left.start;
            let mut push = |data: &Arc<str>, bytes: Range<usize>| {
                if bytes.is_empty() {
                    return;
                }
                let size = bytes.len();
                if let Some(p) = next.last_mut() {
                    if Arc::ptr_eq(&p.data, data) && p.bytes.end == bytes.start {
                        p.bytes.end = bytes.end;
                        start += size;
                        return;
                    }
                    // Do not detach a short prefix of a large allocation.
                    // Undo can then rejoin the two original slices for free.
                    if p.data.len() <= 512 && data.len() <= 512 && p.bytes.len() + size <= 512 {
                        let n = p.bytes.len() + size;
                        p.data = join(n, [p.text(), &data[bytes]].into_iter());
                        p.bytes = 0..n;
                        start += size;
                        return;
                    }
                }
                next.push(Piece {
                    start,
                    data: data.clone(),
                    bytes,
                });
                start += size;
            };
            push(&left.data, left.bytes.start..a);
            if !text.is_empty() {
                push(&Arc::from(text), 0..text.len());
            }
            push(&right.data, b..right.bytes.end);
            for p in &pieces[last + 1..] {
                push(&p.data, p.bytes.clone())
            }
            if let [p] = next.as_slice() {
                if p.bytes.len() == p.data.len() {
                    return Some(p.data.clone().into());
                }
            }
            // Repeated deletes must not pin a large, nearly empty allocation.
            if len <= 4096 || next.iter().any(|piece| piece.data.len() / 2 > len) {
                return Some(join(len, next.iter().map(Piece::text)).into());
            }
            Some(Self(Storage::Split(Arc::new(Split {
                len,
                pieces: Mutex::new(Some(Arc::new(next))),
                contiguous: OnceLock::new(),
            }))))
        })
    }
}

impl Revision {
    pub fn equals(&self, text: &str) -> bool {
        if let Storage::Flat(current) = &self.0 {
            return std::ptr::eq(current.as_ref(), text) || current.as_ref() == text;
        }
        self.len() == text.len()
            && self.with_pieces(|pieces| {
                pieces.iter().all(|p| {
                    text.as_bytes().get(p.start..p.start + p.bytes.len())
                        == Some(p.text().as_bytes())
                })
            })
    }
}
impl PartialEq for Revision {
    fn eq(&self, other: &Self) -> bool {
        self.same(other)
            || (self.len() == other.len()
                && match (&self.0, &other.0) {
                    (Storage::Flat(s), _) => other.equals(s),
                    (_, Storage::Flat(s)) => self.equals(s),
                    _ => self.with_pieces(|pieces| {
                        other.with_pieces(|others| {
                            let mut i = 0;
                            for p in pieces {
                                let mut rest = p.text().as_bytes();
                                let mut start = p.start;
                                while !rest.is_empty() {
                                    let q = &others[i];
                                    let tail = &q.text().as_bytes()[start - q.start..];
                                    let n = tail.len().min(rest.len());
                                    if rest[..n] != tail[..n] {
                                        return false;
                                    }
                                    rest = &rest[n..];
                                    start += n;
                                    if n == tail.len() {
                                        i += 1
                                    }
                                }
                            }
                            true
                        })
                    }),
                })
    }
}
impl Eq for Revision {}
impl PartialEq<Revision> for Arc<str> {
    fn eq(&self, other: &Revision) -> bool {
        other.equals(self)
    }
}
impl PartialEq<Arc<str>> for Revision {
    fn eq(&self, other: &Arc<str>) -> bool {
        self.equals(other)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn undo_rejoins_the_original_and_large_deletes_release_it() {
        let original: Arc<str> = "abc".repeat(8192).into();
        let weak = Arc::downgrade(&original);
        let source = Revision::from(original);
        let undo = source
            .replace(1..1, "雪")
            .unwrap()
            .replace(1..4, "")
            .unwrap();
        assert!(source.same(&undo));
        let short = undo.replace(1..18001, "").unwrap();
        drop((source, undo));
        assert_eq!(short.len(), 6576);
        assert!(weak.upgrade().is_none());
    }

    #[test]
    fn full_scans_preserve_pieces_and_allow_reentrant_reads() {
        let input: Arc<str> = "😀\r\n".repeat(4096).into();
        let weak = Arc::downgrade(&input);
        let rev = Revision::from(input).replace(4..6, "雪").unwrap();
        let expected = "😀雪".to_owned() + &"😀\r\n".repeat(4095);
        let mut output = String::new();
        rev.for_each_chunk(|chunk| output.push_str(chunk));
        assert_eq!(output, expected);
        assert!(weak.upgrade().is_some(), "scan flattened the revision");
        output.clear();
        rev.for_each_chunk(|chunk| {
            assert_eq!(rev.as_ref(), expected);
            output.push_str(chunk);
        });
        assert_eq!(output, expected);
        assert!(weak.upgrade().is_none());
    }

    #[test]
    fn edits_are_independent_and_conversion_releases_old_storage() {
        let text: Arc<str> = "😀a\r\n".repeat(4096).into();
        let weak = Arc::downgrade(&text);
        let mut rev = Revision::from(text);
        let mut expected = rev.to_string();
        for i in 0..250 {
            let at = expected.floor_char_boundary((i * 401) % expected.len());
            let end = expected.ceil_char_boundary(at + i % 4);
            let inserted = ["x", "雪", "\r\n", ""][i % 4];
            let next = rev.replace(at..end, inserted).unwrap();
            assert!(rev.equals(&expected));
            expected.replace_range(at..end, inserted);
            assert!(next.equals(&expected));
            assert_eq!(
                next.read(at..at + inserted.len(), str::to_owned).as_deref(),
                Some(inserted)
            );
            rev = next;
        }
        assert!(weak.upgrade().is_some());
        assert_eq!(rev.as_ref(), expected);
        assert!(weak.upgrade().is_none());
    }
}
