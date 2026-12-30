//! Editor revisions share immutable byte ranges. A contiguous read consumes
//! the directory. When no snapshot still sees the old bytes, a short edit
//! can reuse the allocation by moving the shorter side into spare space.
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
    editable: bool,
    pieces: Mutex<Option<Arc<Vec<Piece>>>>,
    contiguous: OnceLock<Piece>,
    exact: OnceLock<Arc<str>>,
}
#[derive(Clone, Debug)]
struct Piece {
    start: usize,
    data: Arc<str>,
    bytes: Range<usize>,
}
impl Piece {
    fn padded<'a>(len: usize, parts: impl Iterator<Item = &'a str>) -> Self {
        const PAD: &str = match str::from_utf8(&[b' '; 64]) {
            Ok(pad) => pad,
            Err(_) => unreachable!(),
        };
        let padded = std::iter::once(PAD).chain(parts).chain([PAD]);
        Self {
            start: 0,
            data: join(len + 2 * PAD.len(), padded),
            bytes: PAD.len()..PAD.len() + len,
        }
    }

    fn text(&self) -> &str {
        &self.data[self.bytes.clone()]
    }
}

impl Default for Revision {
    fn default() -> Self {
        Self(Storage::Flat(Arc::default()))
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
fn extend(piece: &mut Piece, text: &str, bytes: Range<usize>, at: usize) -> Option<Piece> {
    let dst = Arc::get_mut(&mut piece.data)?.get_mut(at..at + text.len())?;
    // SAFETY: dst covers complete characters and is replaced by valid
    // UTF-8 of exactly the same byte length.
    unsafe { dst.as_bytes_mut().copy_from_slice(text.as_bytes()) };
    Some(Piece {
        start: 0,
        data: piece.data.clone(),
        bytes,
    })
}

/// Recognize a single splice. The unchanged pieces refer to the same
/// allocation. An older reader, even a weak handle, rules out mutation.
fn reuse(pieces: &mut [Piece], len: usize) -> Option<Piece> {
    // An insertion exactly at an end has only one unchanged piece.
    if let [a, b] = pieces {
        if !Arc::ptr_eq(&a.data, &b.data) && a.bytes.end.checked_add(b.bytes.len())? <= a.data.len()
        {
            return extend(
                a,
                b.text(),
                a.bytes.start..a.bytes.end + b.bytes.len(),
                a.bytes.end,
            );
        }
        if !Arc::ptr_eq(&a.data, &b.data) && b.bytes.start >= a.bytes.len() {
            let start = b.bytes.start - a.bytes.len();
            return extend(b, a.text(), start..b.bytes.end, start);
        }
    }
    let (left, inserted, right) = match pieces {
        [one] => return Some(one.clone()),
        [l, r] if Arc::ptr_eq(&l.data, &r.data) => (l, "", r),
        [l, mid, r] if Arc::ptr_eq(&l.data, &r.data) => (l, mid.text(), r),
        _ => return None,
    };
    let a = left.bytes.clone();
    let b = right.bytes.clone();
    let start = if a.len() < b.len() {
        b.end.checked_sub(len)?
    } else {
        a.start
    };
    let end = start.checked_add(len)?;
    if end > left.data.len()
        || Arc::strong_count(&left.data) != 2
        || Arc::weak_count(&left.data) != 0
    {
        return None;
    }
    // Leave the directory readable on failure: a weak upgrade can race the
    // count checks. The right reference must be restored in that case.
    right.data = Arc::default();
    let Some(data) = Arc::get_mut(&mut left.data) else {
        right.data = Arc::clone(&left.data);
        return None;
    };
    let middle = start + a.len();
    let tail = middle + inserted.len();
    // SAFETY: the ranges are valid UTF-8 fragments of one backing. One of
    // the two stays put. The other moves intact, followed by a whole UTF-8
    // insertion. Clear unused boundary bytes to preserve UTF-8 outside the
    // window too. All bounds follow from the checked span above.
    unsafe {
        let bytes = data.as_bytes_mut();
        if start != a.start {
            bytes.copy_within(a, start);
        } else if tail != b.start {
            bytes.copy_within(b, tail);
        }
        bytes[middle..tail].copy_from_slice(inserted.as_bytes());
        bytes[..start].fill(b' ');
        bytes[end..].fill(b' ');
    }
    Some(Piece {
        start: 0,
        data: Arc::clone(&left.data),
        bytes: start..end,
    })
}

/// Match from either end. Equal windows into one allocation skip even the
/// byte comparison. Every completed piece ends on a character boundary.
fn common(mut a: &[Piece], mut b: &[Piece], limit: usize, reverse: bool) -> usize {
    let mut matched = 0;
    let (mut i, mut j) = (0, 0);
    while matched < limit {
        let x = a[if reverse { a.len() - 1 } else { 0 }].text();
        let y = b[if reverse { b.len() - 1 } else { 0 }].text();
        let n = (x.len() - i).min(y.len() - j).min(limit - matched);
        let offset = |len: usize, used| if reverse { len - used - n } else { used };
        let (u, v) = (offset(x.len(), i), offset(y.len(), j));
        let p = &x.as_bytes()[u..u + n];
        let q = &y.as_bytes()[v..v + n];
        if !std::ptr::eq(p.as_ptr(), q.as_ptr()) {
            let mut k = if reverse {
                crate::change::common_suffix(p, q)
            } else {
                crate::change::common_prefix(p, q)
            };
            if k != n {
                let boundary = |s: &str, at: usize, k| {
                    s.is_char_boundary(if reverse { at + n - k } else { at + k })
                };
                while !boundary(x, u, k) || !boundary(y, v, k) {
                    k -= 1;
                }
                return matched + k;
            }
        }
        matched += n;
        i += n;
        j += n;
        if i == x.len() {
            a = if reverse { &a[..a.len() - 1] } else { &a[1..] };
            i = 0;
        }
        if j == y.len() {
            b = if reverse { &b[..b.len() - 1] } else { &b[1..] };
            j = 0;
        }
    }
    matched
}

impl Split {
    #[inline]
    fn flat(&self, borrow: bool) -> &Piece {
        self.contiguous.get_or_init(|| {
            let mut pieces = self.pieces.lock().unwrap().take().unwrap();
            if borrow || (pieces.len() == 3 && pieces[0].data.len() == self.len) {
                if let Some(piece) = Arc::get_mut(&mut pieces).and_then(|v| reuse(v, self.len)) {
                    return piece;
                }
            }
            let parts = pieces.iter().map(Piece::text);
            // After a long typing run or a concurrent reader, pay for one
            // join and leave room for the next run of edits.
            if borrow && self.editable {
                return Piece::padded(self.len, parts);
            }
            Piece {
                start: 0,
                data: join(self.len, parts),
                bytes: 0..self.len,
            }
        })
    }
}

impl AsRef<str> for Revision {
    #[inline]
    fn as_ref(&self) -> &str {
        match &self.0 {
            Storage::Flat(text) => text,
            Storage::Split(s) => s.flat(true).text(),
        }
    }
}

impl Deref for Revision {
    type Target = str;
    #[inline]
    fn deref(&self) -> &str {
        self.as_ref()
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
    /// Reserve room at both ends of a large editor-owned buffer. A small
    /// insertion near either end can keep the longer side at its address.
    pub fn editable(text: String) -> Self {
        let len = text.len();
        if len < 64 * 1024 {
            return text.into();
        }
        let piece = Piece::padded(len, std::iter::once(text.as_str()));
        Self(Storage::Split(Arc::new(Split {
            len,
            editable: true,
            pieces: Mutex::new(None),
            contiguous: OnceLock::from(piece),
            exact: OnceLock::new(),
        })))
    }

    /// Borrow an existing slice without making a split edit contiguous.
    #[inline]
    pub fn contiguous(&self) -> Option<&str> {
        match &self.0 {
            Storage::Flat(text) => Some(text),
            Storage::Split(s) => s.contiguous.get().map(Piece::text),
        }
    }

    /// The few ownership boundaries that need exactly an Arc<str> cannot
    /// represent a subrange. Prefer borrowing this revision for queries.
    pub fn materialize_arc(&self) -> &Arc<str> {
        match &self.0 {
            Storage::Flat(s) => s,
            Storage::Split(s) => {
                let piece = s.flat(false);
                if piece.data.len() == s.len {
                    &piece.data
                } else {
                    s.exact.get_or_init(|| Arc::from(piece.text()))
                }
            }
        }
    }

    #[inline]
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
            return f(std::slice::from_ref(s.flat(true)));
        }
        f(&[Piece {
            start: 0,
            data: Arc::clone(self.materialize_arc()),
            bytes: 0..self.len(),
        }])
    }

    /// The same minimal UTF-8 edit as TextChange::between, including for
    /// repeated text. A retained previous parse never forces a flat copy.
    pub fn change_to(&self, next: &Self) -> Option<crate::TextChange> {
        if self.same(next) {
            return None;
        }
        if let (Some(a), Some(b)) = (self.contiguous(), next.contiguous()) {
            return crate::TextChange::between(a, b);
        }
        let limit = self.len().min(next.len());
        self.with_pieces(|old| {
            next.with_pieces(|new| {
                let start = common(old, new, limit, false);
                if start == limit && self.len() == next.len() {
                    return None;
                }
                let suffix = common(old, new, limit - start, true);
                Some(crate::TextChange {
                    start: start.try_into().ok()?,
                    old_end: (self.len() - suffix).try_into().ok()?,
                    new_end: (next.len() - suffix).try_into().ok()?,
                })
            })
        })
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
        if range.start == 0 && range.end == self.len() {
            return Some(f(self.as_ref()));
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
                editable: matches!(&self.0, Storage::Split(s) if s.editable),
                pieces: Mutex::new(Some(Arc::new(next))),
                contiguous: OnceLock::new(),
                exact: OnceLock::new(),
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
    fn split_changes_match_flat_utf8_edits_in_both_directions() {
        let mut text = "aé雪🦀aaaaaaaa".repeat(640);
        let mut current = Revision::from(text.as_str());
        let mut state = 101u32;
        let mut random = || {
            state = state.wrapping_mul(1664525).wrapping_add(1013904223);
            state as usize
        };
        for i in 0..512 {
            let mut start = match i % 8 {
                0 => 0,
                1 => text.len(),
                _ => random() % text.len(),
            };
            while !text.is_char_boundary(start) {
                start -= 1;
            }
            let mut end = (start + random() % 7).min(text.len());
            while !text.is_char_boundary(end) {
                end += 1;
            }
            let insert = ["", "aa", "ê", "雪", "🦁", "🦀a", "ab", "aaaa"][random() % 8];
            let next = current.replace(start..end, insert).unwrap();
            let mut expected = text.clone();
            expected.replace_range(start..end, insert);
            let split = next.contiguous().is_none();
            assert_eq!(
                current.change_to(&next),
                crate::TextChange::between(&text, &expected)
            );
            assert_eq!(
                next.change_to(&current),
                crate::TextChange::between(&expected, &text)
            );
            assert_eq!(next.change_to(&Revision::from(expected.as_str())), None);
            assert_eq!(next.contiguous().is_none(), split);
            current = next;
            text = expected;
        }
    }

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
    fn contiguous_reads_keep_the_long_side_in_place() {
        let mut expected = "😀a雪".repeat(12_000);
        let mut revision = Revision::editable(expected.clone());
        for i in 0..40 {
            let at = if i % 2 == 0 { 4 } else { expected.len() - 3 };
            let old = revision.as_ptr() as usize;
            let edit = if i % 4 < 2 { "é" } else { "" };
            let start = if i % 4 == 3 { at - 2 } else { at };
            let end = if i % 4 == 2 { start + 2 } else { at };
            revision = revision.replace(start..end, edit).unwrap();
            expected.replace_range(start..end, edit);
            assert_eq!(revision.as_ref(), expected);
            let delta = if i % 2 == 0 {
                end as isize - start as isize - edit.len() as isize
            } else {
                0
            };
            assert_eq!(revision.as_ptr() as usize, old.wrapping_add_signed(delta));
        }
        let previous = revision.clone();
        revision = revision.replace(4..5, "λ").unwrap();
        assert_eq!(previous.as_ref(), expected);
        expected.replace_range(4..5, "λ");
        assert_eq!(revision.as_ref(), expected);
        assert_eq!(previous.as_ref(), "😀a雪".repeat(12_000));
        assert_eq!(revision.materialize_arc().as_ref(), expected);
    }

    #[test]
    fn consecutive_whole_reads_renew_space_after_exhaustion() {
        let mut expected = "雪".repeat(32_000);
        let mut rev = Revision::editable(expected.clone());
        let mut moves = 0;
        for _ in 0..150 {
            let old = rev.as_ptr();
            rev = rev.replace(3..3, "a").unwrap();
            expected.insert(3, 'a');
            rev.read(0..rev.len(), |text| {
                assert_eq!(text, expected);
                moves += usize::from(text.as_ptr().wrapping_add(1) != old);
            })
            .unwrap();
        }
        assert_eq!(moves, 2);
    }

    #[test]
    fn insertions_at_both_ends_and_same_size_shared_reads_reuse_storage() {
        let input = "雪".repeat(32_000);
        let mut rev = Revision::editable(input.clone());
        let addr = rev.as_ptr();
        rev = rev.replace(0..0, "α").unwrap();
        assert_eq!(rev.as_ptr().wrapping_add(2), addr);
        rev = rev.replace(rev.len()..rev.len(), "β").unwrap();
        assert_eq!(rev.as_ptr().wrapping_add(2), addr);
        assert_eq!(rev.as_ref(), format!("α{input}β"));
        assert_eq!(rev.materialize_arc().as_ref(), rev.as_ref());
        let mut exact = Revision::from(input);
        let ptr = exact.as_ptr();
        exact = exact.replace(6..9, "abc").unwrap();
        assert_eq!(exact.materialize_arc().as_ptr(), ptr);
        assert_eq!(&exact[6..9], "abc");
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
