//! Editor revisions share immutable byte ranges. A contiguous read can consume
//! the directory. When no snapshot still sees the old bytes, a short edit
//! can reuse the allocation by moving the shorter side into spare space.
use std::{
    ops::{Deref, Range},
    sync::{
        atomic::{AtomicU64, AtomicU8, Ordering},
        Arc, Mutex, OnceLock,
    },
};

use salp_syntax::{TextChange, TextChanges};

/// What a parse of a text as JSON found. It holds for the text itself, so
/// everyone who shares the text learns it from whoever parsed first.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum JsonSyntax {
    /// Nobody has parsed the text yet.
    Unknown,
    /// The text is strict JSON; comments are allowed.
    Clean,
    HasIssues,
}

/// The [`JsonSyntax`] of the text it is stored with.
#[derive(Debug, Default)]
struct Syntax(AtomicU8);

impl Syntax {
    // One byte that says something about text that never changes: whoever
    // reads an old value only parses once more.
    fn get(&self) -> JsonSyntax {
        match self.0.load(Ordering::Relaxed) {
            0 => JsonSyntax::Unknown,
            1 => JsonSyntax::Clean,
            _ => JsonSyntax::HasIssues,
        }
    }

    fn set(&self, clean: bool) {
        self.0.store(if clean { 1 } else { 2 }, Ordering::Relaxed);
    }
}

/// A text and its syntax byte in one allocation.
#[repr(C)]
#[derive(Debug)]
struct Text {
    syntax: Syntax,
    text: str,
}

impl Text {
    fn join<'a>(len: usize, parts: impl Iterator<Item = &'a str>) -> Arc<Self> {
        let mut buffer = Arc::<[u8]>::new_uninit_slice(1 + len);
        let (syntax, mut tail) = Arc::get_mut(&mut buffer)
            .and_then(|bytes| bytes.split_first_mut())
            .expect("a new buffer of at least one byte");
        syntax.write(0);
        for part in parts {
            let (head, rest) = tail.split_at_mut(part.len());
            head.write_copy_of_slice(part.as_bytes());
            tail = rest;
        }
        assert!(tail.is_empty());
        // SAFETY: every byte was initialized: the syntax byte, then complete
        // UTF-8 slices. `Text` is `repr(C)` with an alignment of one, so it
        // has the layout of `1 + len` bytes, and like `str` it counts only
        // the bytes of its text.
        unsafe {
            let bytes = Arc::into_raw(buffer.assume_init()).cast::<u8>();
            Arc::from_raw(std::ptr::slice_from_raw_parts(bytes, len) as *const Self)
        }
    }

    /// The text for writing, which makes what was known about it void.
    fn get_mut(this: &mut Arc<Self>) -> Option<&mut str> {
        let text = Arc::get_mut(this)?;
        text.syntax = Syntax::default();
        Some(&mut text.text)
    }
}

impl Deref for Text {
    type Target = str;
    #[inline]
    fn deref(&self) -> &str {
        &self.text
    }
}

#[derive(Debug, Clone)]
pub struct Revision(Storage);
#[derive(Debug, Clone)]
enum Storage {
    Flat(Arc<Text>),
    Split(Arc<Split>),
}
#[derive(Debug)]
struct Split {
    len: usize,
    editable: bool,
    syntax: Syntax,
    pieces: Mutex<Option<Arc<Vec<Piece>>>>,
    // The first escaping borrow decides which storage must remain valid.
    borrowed: OnceLock<Borrowed>,
    exact: OnceLock<Arc<Text>>,
    /// Tells this revision from every other one, also from dropped ones.
    serial: u64,
    /// The serial of the revision an editor changed, and what it changed.
    made: OnceLock<(u64, TextChanges)>,
}

fn next_serial() -> u64 {
    static NEXT: AtomicU64 = AtomicU64::new(1);
    NEXT.fetch_add(1, Ordering::Relaxed)
}

#[derive(Debug)]
enum Borrowed {
    Whole(Piece),
    // A caller can keep a slice into a piece while another asks for the
    // whole string. The directory then has to live as long as the revision.
    Pieces(Arc<Vec<Piece>>),
}

#[derive(Clone, Debug)]
struct Piece {
    start: usize,
    data: Arc<Text>,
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
            data: Text::join(len + 2 * PAD.len(), padded),
            bytes: PAD.len()..PAD.len() + len,
        }
    }

    fn text(&self) -> &str {
        &self.data[self.bytes.clone()]
    }
}

impl Default for Revision {
    fn default() -> Self {
        static EMPTY: std::sync::LazyLock<Arc<Text>> =
            std::sync::LazyLock::new(|| Text::join(0, std::iter::empty()));
        Self(Storage::Flat(Arc::clone(&EMPTY)))
    }
}

/// Copies the text: a revision keeps its own allocation.
impl From<Arc<str>> for Revision {
    fn from(s: Arc<str>) -> Self {
        Self::from(&*s)
    }
}
impl From<&str> for Revision {
    fn from(s: &str) -> Self {
        Self(Storage::Flat(Text::join(s.len(), std::iter::once(s))))
    }
}
impl From<String> for Revision {
    fn from(s: String) -> Self {
        Self::from(s.as_str())
    }
}
fn extend(piece: &mut Piece, text: &str, bytes: Range<usize>, at: usize) -> Option<Piece> {
    let dst = Text::get_mut(&mut piece.data)?.get_mut(at..at + text.len())?;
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
    let Storage::Flat(empty) = Revision::default().0 else {
        unreachable!("the empty text is flat");
    };
    right.data = empty;
    let Some(data) = Text::get_mut(&mut left.data) else {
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
                salp_syntax::common_suffix(p, q)
            } else {
                salp_syntax::common_prefix(p, q)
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

fn containing(pieces: &[Piece], range: Range<usize>) -> Option<&str> {
    if range.start > range.end {
        return None;
    }
    let i = pieces.partition_point(|p| p.start <= range.start) - 1;
    let piece = &pieces[i];
    piece
        .text()
        .get(range.start - piece.start..range.end - piece.start)
}

impl Split {
    fn join(&self, pieces: &[Piece], borrow: bool) -> Piece {
        let parts = pieces.iter().map(Piece::text);
        if borrow && self.editable {
            return Piece::padded(self.len, parts);
        }
        Piece {
            start: 0,
            data: Text::join(self.len, parts),
            bytes: 0..self.len,
        }
    }

    fn borrow(&self, range: Option<Range<usize>>, padded: bool) -> &Borrowed {
        self.borrowed.get_or_init(|| {
            let mut pieces = self.pieces.lock().unwrap().take().unwrap();
            if range.is_some_and(|range| containing(&pieces, range).is_some()) {
                return Borrowed::Pieces(pieces);
            }
            if padded || (pieces.len() == 3 && pieces[0].data.len() == self.len) {
                if let Some(piece) = Arc::get_mut(&mut pieces).and_then(|v| reuse(v, self.len)) {
                    return Borrowed::Whole(piece);
                }
            }
            Borrowed::Whole(self.join(&pieces, padded))
        })
    }

    // A slice already pins the directory. If someone now needs the entire
    // text, join it once for all of its readers.
    fn joined(&self, pieces: &[Piece]) -> &str {
        self.exact
            .get_or_init(|| Text::join(self.len, pieces.iter().map(Piece::text)))
    }
}

impl AsRef<str> for Revision {
    #[inline]
    fn as_ref(&self) -> &str {
        match &self.0 {
            Storage::Flat(text) => text,
            Storage::Split(s) => match s.borrow(None, true) {
                Borrowed::Whole(piece) => piece.text(),
                Borrowed::Pieces(pieces) => s.joined(pieces),
            },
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
            syntax: Syntax::default(),
            pieces: Mutex::new(None),
            borrowed: OnceLock::from(Borrowed::Whole(piece)),
            exact: OnceLock::new(),
            serial: next_serial(),
            made: OnceLock::new(),
        })))
    }

    /// Borrow an existing slice without making a split edit contiguous.
    #[inline]
    pub fn contiguous(&self) -> Option<&str> {
        match &self.0 {
            Storage::Flat(text) => Some(text),
            Storage::Split(s) => match s.borrowed.get()? {
                Borrowed::Whole(piece) => Some(piece.text()),
                Borrowed::Pieces(_) => s.exact.get().map(|text| &***text),
            },
        }
    }

    /// A copy for the few interfaces that own an `Arc<str>`. Two copies are
    /// two allocations: hold the revision and ask [`Self::same`] to tell
    /// whether a text is still the one seen before.
    pub fn to_arc(&self) -> Arc<str> {
        Arc::from(self.as_ref())
    }

    /// What is known about this text as JSON, without parsing it.
    pub fn json_syntax(&self) -> JsonSyntax {
        self.syntax().get()
    }

    /// Record what a parse of this whole text as JSON found.
    pub fn set_json_syntax(&self, clean: bool) {
        self.syntax().set(clean);
    }

    fn syntax(&self) -> &Syntax {
        match &self.0 {
            Storage::Flat(text) => &text.syntax,
            Storage::Split(split) => &split.syntax,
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
    /// Address of this revision's owner. Stable across contiguous reads.
    /// A weak lookup must still check `same` after upgrading its result,
    /// since the allocator may reuse an address after the last drop.
    pub fn identity(&self) -> usize {
        match &self.0 {
            Storage::Flat(text) => text.as_ptr() as usize,
            Storage::Split(split) => Arc::as_ptr(split) as usize,
        }
    }

    pub fn same(&self, other: &Self) -> bool {
        match (&self.0, &other.0) {
            (Storage::Flat(a), Storage::Flat(b)) => Arc::ptr_eq(a, b),
            (Storage::Split(a), Storage::Split(b)) => Arc::ptr_eq(a, b),
            _ => false,
        }
    }

    fn with_pieces<T>(&self, f: impl FnOnce(&[Piece]) -> T) -> T {
        let split = match &self.0 {
            Storage::Flat(text) => {
                return f(&[Piece {
                    start: 0,
                    data: text.clone(),
                    bytes: 0..text.len(),
                }])
            }
            Storage::Split(split) => split,
        };
        if split.borrowed.get().is_none() {
            let held = split.pieces.lock().unwrap().clone();
            if let Some(pieces) = held {
                return f(&pieces);
            }
        }
        // A concurrent first borrow may have taken the directory and
        // still be publishing it. Wait for that initialization to finish.
        let borrowed = split.borrowed.wait();
        match borrowed {
            Borrowed::Whole(piece) => f(std::slice::from_ref(piece)),
            Borrowed::Pieces(pieces) => f(pieces),
        }
    }

    /// Borrow a range for the lifetime of the revision. A single-piece
    /// range keeps the directory alive. A range spanning pieces requires
    /// contiguous storage. Prefer `read` for temporary access.
    pub fn slice(&self, range: Range<usize>) -> &str {
        match &self.0 {
            Storage::Flat(text) => &text[range],
            Storage::Split(s) => match s.borrow(Some(range.clone()), true) {
                Borrowed::Whole(piece) => &piece.text()[range],
                Borrowed::Pieces(pieces) => {
                    if let Some(whole) = s.exact.get() {
                        return &whole[range];
                    }
                    containing(pieces, range.clone()).unwrap_or_else(|| &s.joined(pieces)[range])
                }
            },
        }
    }

    /// Remember that `changes` made this text from `before`, so that nobody
    /// has to compare the two. Short texts are compared.
    pub fn set_edit(&self, before: &Self, changes: TextChanges) {
        if self.same(before) {
            return;
        }
        let (Storage::Split(split), Storage::Split(before)) = (&self.0, &before.0) else {
            return;
        };
        let _ = split.made.set((before.serial, changes));
    }

    /// The recorded changes from this revision to `next`, without what they
    /// left as it was.
    fn recorded_changes(&self, next: &Self) -> Option<Vec<TextChange>> {
        let (Storage::Split(old), Storage::Split(new)) = (&self.0, &next.0) else {
            return None;
        };
        let (before, changes) = new.made.get()?;
        if *before != old.serial {
            return None;
        }
        let mut least = Vec::with_capacity(changes.len());
        for (at, change) in changes.with_old_starts() {
            let end = at + (change.old_end - change.start);
            let inner = self.read(at as usize..end as usize, |old| {
                next.read(change.start as usize..change.new_end as usize, |new| {
                    TextChange::between(old, new)
                })
            })??;
            least.extend(inner.map(|inner| TextChange {
                start: change.start + inner.start,
                old_end: change.start + inner.old_end,
                new_end: change.start + inner.new_end,
            }));
        }
        Some(least)
    }

    /// Where `next` differs from this text: the edits between the two, or
    /// what a comparison finds. `None` when they are equal.
    pub fn changes_to(&self, next: &Self) -> Option<TextChanges> {
        if self.same(next) {
            return None;
        }
        match self.recorded_changes(next) {
            Some(changes) => (!changes.is_empty()).then(|| TextChanges::from_apart(changes)),
            None => self.compared_to(next).map(TextChanges::from),
        }
    }

    /// One change that holds everything in which `next` differs. A retained
    /// previous parse never forces a flat copy.
    pub fn change_to(&self, next: &Self) -> Option<TextChange> {
        self.changes_to(next)?.joined()
    }

    /// The same minimal UTF-8 edit as TextChange::between, including for
    /// repeated text.
    fn compared_to(&self, next: &Self) -> Option<TextChange> {
        if let (Some(a), Some(b)) = (self.contiguous(), next.contiguous()) {
            return TextChange::between(a, b);
        }
        let limit = self.len().min(next.len());
        self.with_pieces(|old| {
            next.with_pieces(|new| {
                let start = common(old, new, limit, false);
                if start == limit && self.len() == next.len() {
                    return None;
                }
                let suffix = common(old, new, limit - start, true);
                Some(TextChange {
                    start: start.try_into().ok()?,
                    old_end: (self.len() - suffix).try_into().ok()?,
                    new_end: (next.len() - suffix).try_into().ok()?,
                })
            })
        })
    }

    /// Scan a stable sequence of chunks without pinning the directory after
    /// the scan. The callback may reenter this revision or stop early.
    pub fn with_chunks<T>(&self, read: impl FnOnce(&mut dyn Iterator<Item = &str>) -> T) -> T {
        if let Some(text) = self.contiguous() {
            return read(&mut std::iter::once(text));
        }
        self.with_pieces(|pieces| read(&mut pieces.iter().map(Piece::text)))
    }

    pub fn for_each_chunk(&self, visit: impl FnMut(&str)) {
        self.with_chunks(|chunks| chunks.for_each(visit))
    }

    /// Try a parser on a growing window from `start`. The first piece is
    /// borrowed directly. Only an incomplete token or header needs a larger
    /// window. The second argument is true at EOF, where no more can be read.
    pub fn read_from<T>(
        &self,
        start: usize,
        mut parse: impl FnMut(&str, bool) -> Option<T>,
    ) -> Option<T> {
        if let Some(text) = self.contiguous() {
            return parse(text.get(start..)?, true);
        }
        self.with_pieces(|pieces| {
            let at = pieces.partition_point(|p| p.start <= start) - 1;
            let first = pieces[at].text().get(start - pieces[at].start..)?;
            if let Some(result) = parse(first, at + 1 == pieces.len()) {
                return Some(result);
            }
            if at + 1 == pieces.len() {
                return None;
            }
            let mut prefix = first.to_owned();
            let mut target = prefix.len().max(64).saturating_mul(2);
            for piece in &pieces[at + 1..] {
                let mut tail = piece.text();
                while !tail.is_empty() {
                    let end = tail.ceil_char_boundary((target - prefix.len()).min(tail.len()));
                    prefix.push_str(&tail[..end]);
                    tail = &tail[end..];
                    let eof = prefix.len() == self.len() - start;
                    if prefix.len() >= target || eof {
                        if let Some(result) = parse(&prefix, eof) {
                            return Some(result);
                        }
                        target = prefix.len().saturating_mul(2);
                    }
                }
            }
            None
        })
    }

    /// Search across piece boundaries without joining the revision. The
    /// overlap contains at most one marker minus a byte on either side.
    pub fn contains_str(&self, marker: &str) -> bool {
        if marker.is_empty() || marker.len() > self.len() {
            return marker.is_empty();
        }
        let finder = memchr::memmem::Finder::new(marker.as_bytes());
        if let Some(text) = self.contiguous() {
            return finder.find(text.as_bytes()).is_some();
        }
        self.with_pieces(|pieces| {
            let width = marker.len() - 1;
            let mut overlap = Vec::new();
            for piece in pieces {
                let bytes = piece.text().as_bytes();
                if finder.find(bytes).is_some() {
                    return true;
                }
                if width == 0 {
                    continue;
                }
                let prefix = bytes.len().min(width);
                overlap.extend_from_slice(&bytes[..prefix]);
                if finder.find(&overlap).is_some() {
                    return true;
                }
                if bytes.len() > width {
                    overlap.clear();
                    overlap.extend_from_slice(&bytes[bytes.len() - width..]);
                } else if overlap.len() > width {
                    overlap.drain(..overlap.len() - width);
                }
            }
            false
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
            return Some(Self(Storage::Flat(Text::join(
                len,
                [self.get(..range.start)?, text, self.get(range.end..)?].into_iter(),
            ))));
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
            let fragments = usize::from(a > left.bytes.start)
                + usize::from(!text.is_empty())
                + usize::from(b < right.bytes.end);
            let mut next =
                Vec::<Piece>::with_capacity(pieces.len() - (last - first + 1) + fragments);
            next.extend_from_slice(&pieces[..first]);
            let mut start = left.start;
            let mut push = |data: &Arc<Text>, bytes: Range<usize>| {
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
                        p.data = Text::join(n, [p.text(), &data[bytes]].into_iter());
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
                push(
                    &Text::join(text.len(), std::iter::once(text)),
                    0..text.len(),
                );
            }
            push(&right.data, b..right.bytes.end);
            for p in &pieces[last + 1..] {
                push(&p.data, p.bytes.clone())
            }
            if let [p] = next.as_slice() {
                if p.bytes.len() == p.data.len() {
                    return Some(Self(Storage::Flat(p.data.clone())));
                }
            }
            // Repeated deletes must not pin a large, nearly empty allocation.
            if len <= 4096 || next.iter().any(|piece| piece.data.len() / 2 > len) {
                return Some(Self(Storage::Flat(Text::join(
                    len,
                    next.iter().map(Piece::text),
                ))));
            }
            Some(Self(Storage::Split(Arc::new(Split {
                len,
                editable: matches!(&self.0, Storage::Split(s) if s.editable),
                syntax: Syntax::default(),
                pieces: Mutex::new(Some(Arc::new(next))),
                borrowed: OnceLock::new(),
                exact: OnceLock::new(),
                serial: next_serial(),
                made: OnceLock::new(),
            }))))
        })
    }
}

impl Revision {
    /// Compare a temporary byte range without joining pieces or pinning them.
    pub fn matches_at(&self, start: usize, text: &str) -> bool {
        if start > self.len() || text.len() > self.len() - start {
            return false;
        }
        if let Some(flat) = self.contiguous() {
            return &flat.as_bytes()[start..start + text.len()] == text.as_bytes();
        }
        self.with_pieces(|pieces| {
            let first = pieces.partition_point(|p| p.start + p.bytes.len() <= start);
            let mut rest = text.as_bytes();
            for p in &pieces[first..] {
                let bytes = &p.text().as_bytes()[start.saturating_sub(p.start)..];
                let n = rest.len().min(bytes.len());
                if rest[..n] != bytes[..n] {
                    return false;
                }
                rest = &rest[n..];
                if rest.is_empty() {
                    break;
                }
            }
            rest.is_empty()
        })
    }

    pub fn equals(&self, text: &str) -> bool {
        if let Storage::Flat(current) = &self.0 {
            return std::ptr::eq(&current.text, text) || current.text == *text;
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

    /// The allocation of a text nobody has edited.
    fn allocation(revision: &Revision) -> std::sync::Weak<Text> {
        match &revision.0 {
            Storage::Flat(text) => Arc::downgrade(text),
            Storage::Split(_) => panic!("a new text is flat"),
        }
    }

    #[test]
    fn a_text_and_its_syntax_share_one_allocation() {
        for text in ["", "x", "雪", &"{\"a\": 1}".repeat(2000)] {
            let revision = Revision::from(text);
            assert_eq!(&*revision, text);
            assert_eq!(revision.json_syntax(), JsonSyntax::Unknown);
            let shared = revision.clone();
            shared.set_json_syntax(true);
            assert_eq!(revision.json_syntax(), JsonSyntax::Clean);
            shared.set_json_syntax(false);
            assert_eq!(revision.json_syntax(), JsonSyntax::HasIssues);
            // Equal text elsewhere has its own byte.
            assert_eq!(Revision::from(text).json_syntax(), JsonSyntax::Unknown);
            assert_eq!(
                std::mem::size_of_val(&*allocation(&revision).upgrade().unwrap()),
                text.len() + 1
            );
        }
        assert_eq!(std::mem::size_of::<Revision>(), 16);
    }

    /// An edit is another text, also when it reuses the bytes of the old one.
    #[test]
    fn an_edit_forgets_what_was_known_about_the_old_text() {
        for (size, editable) in [(100, false), (9000, false), (90_000, true)] {
            let text = format!("[{}]", " ".repeat(size));
            let mut revision = if editable {
                Revision::editable(text)
            } else {
                Revision::from(text)
            };
            for _ in 0..4 {
                revision.set_json_syntax(true);
                let at = revision.len() - 1;
                revision = revision.replace(at..at, " ").unwrap();
                assert_eq!(revision.json_syntax(), JsonSyntax::Unknown);
                // Joins the pieces, in place where it can.
                assert!(revision.ends_with(" ]"));
                assert_eq!(revision.json_syntax(), JsonSyntax::Unknown);
            }
            // Deleting down to one piece must not find an old answer either.
            revision.set_json_syntax(true);
            let half = revision.len() / 2;
            let short = revision.replace(half..revision.len(), "").unwrap();
            assert_eq!(short.json_syntax(), JsonSyntax::Unknown);
        }
        // Undo that gives back the first text gives back what it knew.
        let first = Revision::from("[1]".repeat(4000));
        first.set_json_syntax(false);
        let undone = first.replace(1..1, "2").unwrap().replace(1..2, "").unwrap();
        assert!(undone.same(&first));
        assert_eq!(undone.json_syntax(), JsonSyntax::HasIssues);
    }

    #[test]
    fn compare_across_pieces_without_materializing() {
        let r = Revision::from("a".repeat(8192))
            .replace(4000..4001, "é🌿")
            .unwrap();
        assert!(r.matches_at(3999, "aé🌿a"));
        assert!(!r.matches_at(3999, "aé🌿b"));
        assert!(!r.matches_at(4001, "é"));
        assert!(r.matches_at(r.len(), ""));
        assert!(!r.matches_at(r.len(), "a"));
        assert!(!r.matches_at(usize::MAX, ""));
        assert!(r.contiguous().is_none());
    }

    #[test]
    fn borrowed_ranges_survive_a_concurrent_flat_read() {
        let original = Revision::editable("a雪\r\n😀".repeat(9000));
        let split = original.replace(4..4, "😀").unwrap();
        let borrowed = split.slice(1..4);
        assert_eq!(borrowed.as_ptr(), original[1..4].as_ptr());
        assert_eq!(split.slice(4..8), "😀");
        assert!(split.contiguous().is_none());
        let copy = split.clone();
        let reader = std::thread::spawn(move || {
            assert_eq!(copy.slice(1..10), "雪😀\r\n");
            assert_eq!(copy.to_arc().as_ref(), copy.as_ref());
            assert_eq!(copy.contiguous().unwrap().as_ptr(), copy.as_ptr());
        });
        reader.join().unwrap();
        assert_eq!(borrowed, "雪");
        assert_eq!(&original[..6], "a雪\r\n");
    }

    #[test]
    fn markers_and_prefixes_span_several_pieces() {
        let rev = Revision::from("a雪\r\n😀".repeat(9000))
            .replace(4..4, "use")
            .unwrap()
            .replace(4..4, "@")
            .unwrap();
        for marker in [
            "",
            "a雪@use",
            "雪@use\r\n😀",
            "😀a雪@",
            "😀a雪\r",
            "@uses",
            "a雪u",
            "a雪@us\n",
        ] {
            let expected = "a雪@use\r\n😀a雪\r\n😀".contains(marker);
            assert_eq!(rev.contains_str(marker), expected, "{marker}");
        }
        assert_eq!(rev.read_from(1, |s, _| s.find('😀')), Some(9));
        assert_eq!(rev.read_from(2, |_, _| Some(())), None);
        assert!(rev.contiguous().is_none());
    }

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
                TextChange::between(&text, &expected)
            );
            assert_eq!(
                next.change_to(&current),
                TextChange::between(&expected, &text)
            );
            assert_eq!(next.change_to(&Revision::from(expected.as_str())), None);
            assert_eq!(next.contiguous().is_none(), split);
            current = next;
            text = expected;
        }
    }

    #[test]
    fn undo_rejoins_the_original_and_large_deletes_release_it() {
        let source = Revision::from("abc".repeat(8192));
        let weak = allocation(&source);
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
        assert_eq!(revision.to_arc().as_ref(), expected);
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
        assert_eq!(rev.to_arc().as_ref(), rev.as_ref());
        let mut exact = Revision::from(input);
        let ptr = exact.as_ptr();
        exact = exact.replace(6..9, "abc").unwrap();
        assert_eq!(exact.as_ptr(), ptr);
        assert_eq!(&exact[6..9], "abc");
    }

    #[test]
    fn full_scans_preserve_pieces_and_allow_reentrant_reads() {
        let input = Revision::from("😀\r\n".repeat(4096));
        let weak = allocation(&input);
        let rev = input.replace(4..6, "雪").unwrap();
        drop(input);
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
        let mut rev = Revision::from("😀a\r\n".repeat(4096));
        let weak = allocation(&rev);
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

    /// Edits at several places, one after another, some at places that
    /// earlier ones touched or that put back what was there.
    #[test]
    fn recorded_edits_are_the_changes_between_any_two_versions() {
        let mut seed = 7usize;
        let mut next = |bound: usize| {
            seed = seed.wrapping_mul(6_364_136_223_846_793_005).wrapping_add(1);
            (seed >> 33) % bound
        };
        let mut apart = 0;
        for round in 0..60 {
            let mut versions = vec![Revision::editable("ab雪 ".repeat(1500 + round * 400))];
            for _ in 0..40 {
                let before = versions.last().unwrap();
                let (mut text, mut changes) = (before.clone(), TextChanges::default());
                let mut known = text.to_string();
                for _ in 0..=next(4) {
                    let mut start = next(known.len());
                    let mut end = (start + [0, 0, 3, 40][next(4)]).min(known.len());
                    while !known.is_char_boundary(start) {
                        start -= 1;
                    }
                    while !known.is_char_boundary(end) {
                        end += 1;
                    }
                    let same = known[start..end].to_owned();
                    let new = ["x", "", "雪", "ab雪 ", &same][next(5)];
                    text = text.replace(start..end, new).unwrap();
                    known.replace_range(start..end, new);
                    changes.push(TextChange {
                        start: start as u32,
                        old_end: end as u32,
                        new_end: (start + new.len()) as u32,
                    });
                }
                assert_eq!(&*text, known);
                text.set_edit(before, changes);
                versions.push(text);
            }
            for _ in 0..40 {
                let old = next(versions.len());
                let new = (old + next(3)).min(versions.len() - 1);
                let (old, new) = (&versions[old], &versions[new]);
                let Some(changes) = old.changes_to(new) else {
                    assert_eq!(&**old, &**new);
                    continue;
                };
                apart += usize::from(changes.len() > 1);
                let mut text = old.to_string();
                let mut end = 0;
                for change in changes.iter() {
                    assert!(
                        change.start >= end && change.start < change.old_end.max(change.new_end)
                    );
                    end = change.new_end;
                    let typed = &new[change.start as usize..change.new_end as usize];
                    text.replace_range(change.start as usize..change.old_end as usize, typed);
                }
                assert_eq!(text, **new);
                // In repeated text an insertion has several places.
                let whole = old.change_to(new).unwrap();
                let mut text = old.to_string();
                let typed = &new[whole.start as usize..whole.new_end as usize];
                text.replace_range(whole.start as usize..whole.old_end as usize, typed);
                assert_eq!(text, **new);
            }
        }
        assert!(apart > 100, "{apart}");
    }
}
