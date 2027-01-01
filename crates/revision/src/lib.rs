//! [`Revision`]: the text of a source file, as every parser, index and host
//! holds it.
//!
//! Use it like an immutable `Arc<str>`: a clone is a pointer, it derefs to
//! `&str`, and threads can share it. Two things go beyond that.
//!
//! - **Edits are cheap.** [`Revision::replace`] gives a new revision and leaves
//!   this one as it is. The two share the bytes that did not change, so an old
//!   parse or a running job can keep its text while someone types.
//! - **It knows about itself.** Clones share an identity ([`Revision::same`])
//!   and what the last parse found ([`Revision::json_syntax`]).
//!
//! ```
//! # use salp_revision::Revision;
//! let saved = Revision::from("{\"health\": 10}");
//! let typed = saved.replace(11..13, "20").unwrap();
//! assert_eq!(&*typed, "{\"health\": 20}");
//! assert_eq!(&*saved, "{\"health\": 10}");
//! ```
//!
//! A large text is in pieces after an edit. Taking a `&str` of all of it copies
//! them into one, at most once for all clones, so code that needs the whole text
//! just derefs. What an editor waits for on each key must not: it uses
//! [`Revision::read`], [`Revision::with_chunks`], [`Revision::change_to`] and the
//! other methods that say so. A test of `salp_lsp` checks that for each language.
//!
//! `text.rs` has the storage and all `unsafe` code, `pieces.rs` the edited
//! texts. `tests/random.rs` compares the type with plain strings and between
//! threads. Run it in Miri after a change there (see `CONTRIBUTING.md`).

mod pieces;
#[cfg(test)]
mod tests;
mod text;

use std::ops::{Deref, Range};
use std::sync::Arc;

use pieces::{common, Piece, Split};
use salp_syntax::{TextChange, TextChanges};
use text::{Syntax, Text};

pub use text::JsonSyntax;

/// A shared text with cheap clones and edits. See the [crate](self).
#[derive(Debug, Clone)]
pub struct Revision(Storage);
#[derive(Debug, Clone)]
enum Storage {
    Flat(Arc<Text>),
    Split(Arc<Split>),
}

impl Default for Revision {
    fn default() -> Self {
        Self(Storage::Flat(Text::empty()))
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

impl AsRef<str> for Revision {
    #[inline]
    fn as_ref(&self) -> &str {
        match &self.0 {
            Storage::Flat(text) => text,
            Storage::Split(split) => split.text(),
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
    /// A text someone types in. A large one gets free space at both ends, so
    /// that most edits move only the shorter side of the text.
    pub fn editable(text: String) -> Self {
        Self::editable_from_parts(&[&text])
    }

    /// Like [`Self::editable`], copying the parts straight into the new buffer.
    pub fn editable_from_parts(parts: &[&str]) -> Self {
        let len = parts.iter().map(|part| part.len()).sum();
        let parts = parts.iter().copied();
        if len < 64 * 1024 {
            return Self(Storage::Flat(Text::join(len, parts)));
        }
        Self(Storage::Split(Arc::new(Split::editable(len, parts))))
    }

    /// The whole text if it is in one piece already. Use it to take a shortcut,
    /// and [`Self::with_chunks`] or [`Self::read`] when it is not.
    #[inline]
    pub fn contiguous(&self) -> Option<&str> {
        match &self.0 {
            Storage::Flat(text) => Some(text),
            Storage::Split(split) => split.contiguous(),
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
    /// A number for this text that no other living text has. A later one may
    /// get it again, so a table that outlives its texts must check `same` too.
    pub fn identity(&self) -> usize {
        match &self.0 {
            Storage::Flat(text) => text.as_ptr() as usize,
            Storage::Split(split) => Arc::as_ptr(split) as usize,
        }
    }

    /// Whether both are clones of one text. Equal texts may still be two.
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
        split.with_pieces(f)
    }

    /// A range to hold on to. It may join the text, or keep it in pieces for
    /// as long as the revision lives. Prefer [`Self::read`] for a short look.
    pub fn slice(&self, range: Range<usize>) -> &str {
        match &self.0 {
            Storage::Flat(text) => &text[range],
            Storage::Split(split) => split.slice(range),
        }
    }

    /// Record that `changes` made this text from `before`, so that nobody has to
    /// compare the two. Texts that are not edited in pieces are compared anyway.
    pub fn set_edit(&self, before: &Self, changes: TextChanges) {
        if self.same(before) {
            return;
        }
        if let (Storage::Split(after), Storage::Split(before)) = (&self.0, &before.0) {
            after.set_edit(before, changes);
        }
    }

    /// The recorded changes from this text to `next`, without the parts of them
    /// that put back what was there.
    fn recorded_changes(&self, next: &Self) -> Option<Vec<TextChange>> {
        let (Storage::Split(old), Storage::Split(new)) = (&self.0, &next.0) else {
            return None;
        };
        let changes = new.edit_from(old)?;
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

    /// One change that holds everything in which `next` differs, without joining
    /// either text. `None` when they are equal.
    pub fn change_to(&self, next: &Self) -> Option<TextChange> {
        self.changes_to(next)?.joined()
    }

    /// [`TextChange::between`] the two texts, without joining either.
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

    /// Read the text chunk by chunk, without joining it. `read` may stop early
    /// and may use the revision itself.
    pub fn with_chunks<T>(&self, read: impl FnOnce(&mut dyn Iterator<Item = &str>) -> T) -> T {
        if let Some(text) = self.contiguous() {
            return read(&mut std::iter::once(text));
        }
        self.with_pieces(|pieces| read(&mut pieces.iter().map(Piece::text)))
    }

    /// Read the chunks of a range in either direction, without joining them.
    /// Returns `None` unless both ends are character boundaries in the text, as
    /// for [`Self::read`].
    pub fn with_chunks_in<T>(
        &self,
        range: Range<usize>,
        read: impl FnOnce(&mut dyn DoubleEndedIterator<Item = &str>) -> T,
    ) -> Option<T> {
        let mut read = Some(read);
        let mut result = None;
        self.visit_chunks_in(range, &mut |chunks| {
            result = read.take().map(|read| read(chunks));
        });
        result
    }

    /// [`Self::with_chunks_in`], compiled once for all callers.
    fn visit_chunks_in(
        &self,
        range: Range<usize>,
        read: &mut dyn FnMut(&mut dyn DoubleEndedIterator<Item = &str>),
    ) -> Option<()> {
        if let Some(text) = self.contiguous() {
            read(&mut std::iter::once(text.get(range)?));
            return Some(());
        }
        if range.start > range.end || range.end > self.len() {
            return None;
        }
        self.with_pieces(|pieces| {
            let first = pieces.partition_point(|p| p.start <= range.start) - 1;
            let last = first + pieces[first + 1..].partition_point(|p| p.start < range.end);
            let left = &pieces[first];
            let right = &pieces[last];
            left.text().get(range.start - left.start..)?;
            right.text().get(..range.end - right.start)?;
            let mut chunks = pieces[first..=last].iter().map(|p| {
                let start = range.start.saturating_sub(p.start);
                let end = (range.end - p.start).min(p.bytes.len());
                &p.text()[start..end]
            });
            read(&mut chunks);
            Some(())
        })
    }

    /// [`Self::with_chunks`] for reading all of them.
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
        let mut result = None;
        self.visit_from(start, &mut |text, eof| {
            result = parse(text, eof);
            result.is_some()
        });
        result
    }

    /// [`Self::read_from`], compiled once for all callers. `parse` returns
    /// whether it is done.
    fn visit_from(&self, start: usize, parse: &mut dyn FnMut(&str, bool) -> bool) -> Option<()> {
        if let Some(text) = self.contiguous() {
            parse(text.get(start..)?, true);
            return Some(());
        }
        self.with_pieces(|pieces| {
            let at = pieces.partition_point(|p| p.start <= start) - 1;
            let first = pieces[at].text().get(start - pieces[at].start..)?;
            let eof = at + 1 == pieces.len();
            if parse(first, eof) || eof {
                return Some(());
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
                        if parse(&prefix, eof) {
                            return Some(());
                        }
                        target = prefix.len().saturating_mul(2);
                    }
                }
            }
            Some(())
        })
    }

    /// Whether the text contains `marker`, without joining it.
    pub fn contains_str(&self, marker: &str) -> bool {
        self.contains_str_in(0..self.len(), marker)
    }

    /// Whether `range` contains `marker`, without joining the text. `false` if
    /// the range isn't valid.
    pub fn contains_str_in(&self, range: Range<usize>, marker: &str) -> bool {
        if marker.len() > range.len() {
            return false;
        }
        let finder = memchr::memmem::Finder::new(marker.as_bytes());
        self.with_chunks_in(range, |chunks| {
            let width = marker.len().saturating_sub(1);
            let mut overlap = Vec::new();
            let mut chunks = chunks.peekable();
            while let Some(chunk) = chunks.next() {
                let bytes = chunk.as_bytes();
                if finder.find(bytes).is_some() {
                    return true;
                }
                if width == 0 {
                    continue;
                }
                if !overlap.is_empty() {
                    overlap.extend_from_slice(&bytes[..bytes.len().min(width)]);
                    if finder.find(&overlap).is_some() {
                        return true;
                    }
                }
                if chunks.peek().is_none() {
                    break;
                }
                if overlap.is_empty() || bytes.len() > width {
                    overlap.clear();
                    overlap.extend_from_slice(&bytes[bytes.len().saturating_sub(width)..]);
                } else if overlap.len() > width {
                    overlap.drain(..overlap.len() - width);
                }
            }
            false
        })
        .unwrap_or(false)
    }

    /// Look at a range, or `None` when it is not one of this text. Only a range
    /// across an edit is copied.
    pub fn read<T>(&self, range: Range<usize>, f: impl FnOnce(&str) -> T) -> Option<T> {
        let mut f = Some(f);
        let mut result = None;
        self.visit_range(range, &mut |text| result = f.take().map(|f| f(text)));
        result
    }

    /// [`Self::read`], compiled once for all callers.
    fn visit_range(&self, range: Range<usize>, read: &mut dyn FnMut(&str)) -> Option<()> {
        if range.start > range.end || range.end > self.len() {
            return None;
        }
        if range.start == 0 && range.end == self.len() {
            read(self.as_ref());
            return Some(());
        }
        if let Some(text) = self.contiguous() {
            read(text.get(range)?);
            return Some(());
        }
        self.with_pieces(|pieces| {
            let first = pieces.partition_point(|p| p.start <= range.start) - 1;
            let p = &pieces[first];
            if range.end <= p.start + p.bytes.len() {
                read(p.text().get(range.start - p.start..range.end - p.start)?);
                return Some(());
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
            read(&s);
            Some(())
        })
    }

    /// The text with `range` replaced, or `None` when the range is not one of
    /// this text or cuts a character. Large texts are not copied: the new one
    /// shares what is the same, and typing on grows one piece instead of adding
    /// one for each character.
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
            let editable = matches!(&self.0, Storage::Split(split) if split.editable);
            Some(Self(Storage::Split(Arc::new(Split::new(
                next, len, editable,
            )))))
        })
    }

    /// Whether `text` is what follows at `start`, without joining.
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

    /// Compare with a plain text, without joining.
    pub fn equals(&self, text: &str) -> bool {
        if let Storage::Flat(current) = &self.0 {
            let current: &str = current;
            return std::ptr::eq(current, text) || current == text;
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
