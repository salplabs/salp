//! One allocation of text. All `unsafe` code of the crate is in this file.
//!
//! The blocks rely on three rules, and nothing outside this file can break
//! them:
//!
//! 1. **UTF-8.** All bytes of a [`Text`] are UTF-8 as a whole, also the ones
//!    that no revision shows.
//! 2. **Alone.** Bytes change only through `Arc::get_mut`, so while no other
//!    handle exists. Whoever reads a text holds a handle and never sees a write.
//! 3. **Layout.** `Text` is `repr(C)`: a byte, then a `str`. That is the size,
//!    alignment and length count of the bytes it is allocated as.

use std::ops::{Deref, Range};
use std::sync::atomic::{AtomicU8, Ordering};
use std::sync::{Arc, LazyLock};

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
#[repr(transparent)] // `Text::join` writes it as a byte.
#[derive(Debug, Default)]
pub(crate) struct Syntax(AtomicU8);

impl Syntax {
    // One byte that says something about text that never changes: whoever
    // reads an old value only parses once more.
    pub(crate) fn get(&self) -> JsonSyntax {
        match self.0.load(Ordering::Relaxed) {
            0 => JsonSyntax::Unknown,
            1 => JsonSyntax::Clean,
            _ => JsonSyntax::HasIssues,
        }
    }

    pub(crate) fn set(&self, clean: bool) {
        self.0.store(if clean { 1 } else { 2 }, Ordering::Relaxed);
    }
}

/// A text and its syntax byte.
#[repr(C)]
#[derive(Debug)]
pub(crate) struct Text {
    pub(crate) syntax: Syntax,
    text: str,
}

impl Text {
    /// The `parts` one after another, `len` bytes in all.
    pub(crate) fn join<'a>(len: usize, parts: impl Iterator<Item = &'a str>) -> Arc<Self> {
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
        // SAFETY: every byte is initialized, since `tail` is empty. All but the
        // first are whole `str`s (rule 1), and zero is a valid `AtomicU8`. By
        // rule 3 the allocation can be used and freed as a `Text`.
        unsafe {
            let bytes = Arc::into_raw(buffer.assume_init()).cast::<u8>();
            Arc::from_raw(std::ptr::slice_from_raw_parts(bytes, len) as *const Self)
        }
    }

    pub(crate) fn empty() -> Arc<Self> {
        static EMPTY: LazyLock<Arc<Text>> = LazyLock::new(|| Text::join(0, std::iter::empty()));
        Arc::clone(&EMPTY)
    }

    /// The text for writing, which makes what was known about it void. `None`
    /// while anyone else holds it.
    fn get_mut(this: &mut Arc<Self>) -> Option<&mut str> {
        let text = Arc::get_mut(this)?;
        text.syntax = Syntax::default();
        Some(&mut text.text)
    }

    /// Put `new` over the bytes from `at` on. `None`, with nothing changed,
    /// while anyone else holds the text or when that would cut a character.
    pub(crate) fn overwrite(this: &mut Arc<Self>, at: usize, new: &str) -> Option<()> {
        let range = at..at.checked_add(new.len())?;
        this.get(range.clone())?;
        let old = &mut Self::get_mut(this)?[range];
        // SAFETY: `old` is a `str`, so it is whole characters. Other whole
        // characters of the same length replace them, which keeps rule 1.
        // Equal lengths cannot panic.
        unsafe { old.as_bytes_mut().copy_from_slice(new.as_bytes()) };
        Some(())
    }

    /// Move the parts `left` and `right` of the text so that `inserted` fits
    /// exactly between them, and return where the three are now. The longer
    /// part stays in place, and spaces replace all else. `None`, with nothing
    /// changed, while anyone else holds the text or when they do not fit.
    pub(crate) fn close_gap(
        this: &mut Arc<Self>,
        left: Range<usize>,
        inserted: &str,
        right: Range<usize>,
    ) -> Option<Range<usize>> {
        this.get(left.clone())?;
        this.get(right.clone())?;
        if left.end > right.start {
            return None;
        }
        let len = left.len() + inserted.len() + right.len();
        let start = if left.len() < right.len() {
            right.end.checked_sub(len)?
        } else {
            left.start
        };
        let end = start + len;
        if end > this.len() {
            return None;
        }
        let middle = start + left.len();
        let tail = middle + inserted.len();
        let text = Self::get_mut(this)?;
        // SAFETY: `left` and `right` are whole characters, which `get` checked,
        // and do not overlap. One stays and the other moves as it is, without
        // reaching the one that stays, because the three fill `start..end` in
        // this order. Spaces replace all other bytes, so rule 1 holds again.
        // Every range lies in `..end` or was checked, so nothing panics between
        // the first and the last write.
        unsafe {
            let bytes = text.as_bytes_mut();
            if start != left.start {
                bytes.copy_within(left, start);
            } else if tail != right.start {
                bytes.copy_within(right, tail);
            }
            bytes[middle..tail].copy_from_slice(inserted.as_bytes());
            bytes[..start].fill(b' ');
            bytes[end..].fill(b' ');
        }
        Some(start..end)
    }
}

impl Deref for Text {
    type Target = str;
    #[inline]
    fn deref(&self) -> &str {
        &self.text
    }
}
