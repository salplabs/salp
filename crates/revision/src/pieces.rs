//! An edited text as pieces of older ones, until someone needs it in one.
//!
//! An edit of a large text makes a [`Split`]: the part before it, the new text
//! and the part after it. Readers that go piece by piece never copy. The first
//! reader that wants the whole text joins the pieces, in place when nobody else
//! holds the old text, and all others get what that one made.

use std::ops::Range;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock};

use salp_syntax::TextChanges;

use crate::text::{Syntax, Text};

#[derive(Debug)]
pub(crate) struct Split {
    pub(crate) len: usize,
    /// Joined with free space at both ends, for a text someone types in.
    pub(crate) editable: bool,
    pub(crate) syntax: Syntax,
    /// Taken by whoever fills `borrowed`.
    pieces: Mutex<Option<Arc<Vec<Piece>>>>,
    /// What handed out the first `&str`, which must stay as it is from then on.
    borrowed: OnceLock<Borrowed>,
    /// The whole text, when `borrowed` had to stay in pieces.
    joined: OnceLock<Arc<Text>>,
    /// Differs from that of every other text, also of dropped ones.
    serial: u64,
    /// The serial of the text an editor changed, and what it changed there.
    edit: OnceLock<(u64, TextChanges)>,
}

fn next_serial() -> u64 {
    static NEXT: AtomicU64 = AtomicU64::new(1);
    NEXT.fetch_add(1, Ordering::Relaxed)
}

#[derive(Debug)]
pub(crate) enum Borrowed {
    Whole(Piece),
    /// Someone holds a slice of one piece, so the pieces live on.
    Pieces(Arc<Vec<Piece>>),
}

/// The range `bytes` of `data`, which is at `start` in the revision.
#[derive(Clone, Debug)]
pub(crate) struct Piece {
    pub(crate) start: usize,
    pub(crate) data: Arc<Text>,
    pub(crate) bytes: Range<usize>,
}

impl Piece {
    /// The text with free space at both ends.
    fn padded<'a>(len: usize, parts: impl Iterator<Item = &'a str>) -> Self {
        const PAD: &str = match str::from_utf8(&[b' '; 64]) {
            Ok(pad) => pad,
            Err(_) => unreachable!(),
        };
        let padded = std::iter::once(PAD).chain(parts).chain([PAD]);
        let data = Text::join(len + 2 * PAD.len(), padded);
        Self::whole(data, PAD.len()..PAD.len() + len)
    }

    pub(crate) fn text(&self) -> &str {
        &self.data[self.bytes.clone()]
    }

    fn whole(data: Arc<Text>, bytes: Range<usize>) -> Self {
        Self {
            start: 0,
            data,
            bytes,
        }
    }
}

impl Split {
    pub(crate) fn new(pieces: Vec<Piece>, len: usize, editable: bool) -> Self {
        Self {
            len,
            editable,
            syntax: Syntax::default(),
            pieces: Mutex::new(Some(Arc::new(pieces))),
            borrowed: OnceLock::new(),
            joined: OnceLock::new(),
            serial: next_serial(),
            edit: OnceLock::new(),
        }
    }

    /// A whole text with free space at both ends.
    pub(crate) fn editable<'a>(len: usize, parts: impl Iterator<Item = &'a str>) -> Self {
        let piece = Piece::padded(len, parts);
        Self {
            len,
            editable: true,
            syntax: Syntax::default(),
            pieces: Mutex::new(None),
            borrowed: OnceLock::from(Borrowed::Whole(piece)),
            joined: OnceLock::new(),
            serial: next_serial(),
            edit: OnceLock::new(),
        }
    }

    /// Record that `changes` made this text from `before`.
    pub(crate) fn set_edit(&self, before: &Self, changes: TextChanges) {
        // Only the first record counts. Any that is true serves as well.
        let _ = self.edit.set((before.serial, changes));
    }

    /// The recorded changes, if they started from `before`.
    pub(crate) fn edit_from(&self, before: &Self) -> Option<&TextChanges> {
        let (serial, changes) = self.edit.get()?;
        (*serial == before.serial).then_some(changes)
    }

    /// The whole text if it already is in one piece.
    #[inline]
    pub(crate) fn contiguous(&self) -> Option<&str> {
        match self.borrowed.get()? {
            Borrowed::Whole(piece) => Some(piece.text()),
            Borrowed::Pieces(_) => self.joined.get().map(|text| &***text),
        }
    }

    pub(crate) fn text(&self) -> &str {
        match self.borrow(None) {
            Borrowed::Whole(piece) => piece.text(),
            Borrowed::Pieces(pieces) => self.join_beside(pieces),
        }
    }

    pub(crate) fn slice(&self, range: Range<usize>) -> &str {
        match self.borrow(Some(range.clone())) {
            Borrowed::Whole(piece) => &piece.text()[range],
            Borrowed::Pieces(pieces) => {
                if let Some(whole) = self.joined.get() {
                    return &whole[range];
                }
                containing(pieces, range.clone())
                    .unwrap_or_else(|| &self.join_beside(pieces)[range])
            }
        }
    }

    /// Read the pieces without keeping them from being joined later.
    pub(crate) fn with_pieces<T>(&self, read: impl FnOnce(&[Piece]) -> T) -> T {
        if self.borrowed.get().is_none() {
            let held = self.pieces.lock().unwrap().clone();
            if let Some(pieces) = held {
                return read(&pieces);
            }
        }
        // Another thread may have taken the pieces and still be joining them.
        match self.borrowed.wait() {
            Borrowed::Whole(piece) => read(std::slice::from_ref(piece)),
            Borrowed::Pieces(pieces) => read(pieces),
        }
    }

    /// Decide what `&str`s borrow from: the pieces when `range` is within one
    /// of them, else the whole text.
    fn borrow(&self, range: Option<Range<usize>>) -> &Borrowed {
        self.borrowed.get_or_init(|| {
            let mut pieces = self.pieces.lock().unwrap().take().unwrap();
            if range.is_some_and(|range| containing(&pieces, range).is_some()) {
                return Borrowed::Pieces(pieces);
            }
            let in_place = Arc::get_mut(&mut pieces).and_then(|pieces| join_in_place(pieces));
            Borrowed::Whole(in_place.unwrap_or_else(|| self.join(&pieces)))
        })
    }

    fn join(&self, pieces: &[Piece]) -> Piece {
        let parts = pieces.iter().map(Piece::text);
        if self.editable {
            return Piece::padded(self.len, parts);
        }
        Piece::whole(Text::join(self.len, parts), 0..self.len)
    }

    /// The whole text, for all who need it while others hold slices.
    fn join_beside(&self, pieces: &[Piece]) -> &str {
        self.joined
            .get_or_init(|| Text::join(self.len, pieces.iter().map(Piece::text)))
    }
}

/// Append or prepend `text` in the free space beside what `piece` shows.
fn extend(piece: &mut Piece, text: &str, bytes: Range<usize>, at: usize) -> Option<Piece> {
    Text::overwrite(&mut piece.data, at, text)?;
    Some(Piece::whole(Arc::clone(&piece.data), bytes))
}

/// Join the pieces of one edit inside the allocation they come from. `None` when
/// an older reader holds it, it lacks the space or there were several edits.
fn join_in_place(pieces: &mut [Piece]) -> Option<Piece> {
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
    // The two handles here must be the only ones. Give one up to write through
    // the other, and take it back if someone turned out to hold the text.
    if Arc::strong_count(&left.data) != 2 || Arc::weak_count(&left.data) != 0 {
        return None;
    }
    right.data = Text::empty();
    let gap = Text::close_gap(
        &mut left.data,
        left.bytes.clone(),
        inserted,
        right.bytes.clone(),
    );
    right.data = Arc::clone(&left.data);
    Some(Piece::whole(Arc::clone(&left.data), gap?))
}

/// `range` of the revision, when one piece has all of it.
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

/// How many bytes, up to `limit`, two texts share from their start or, in
/// `reverse`, from their end. Pieces both have are not even compared. The
/// result is a character boundary, as every piece ends on one.
pub(crate) fn common(mut a: &[Piece], mut b: &[Piece], limit: usize, reverse: bool) -> usize {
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
