//! What a fact reads, noticed in test builds.
//!
//! A fact that reads something without listing it in `derived.rs` goes stale
//! unnoticed. So in tests every [`Table`] knows which effect stands for its
//! changes, every [`Fact`] records the tables read while it was made, and
//! `Derived::undeclared` compares that with the list. A fact read by another
//! counts as everything it read itself.
//!
//! Other builds record nothing: a `Table` is its value, a `Fact` its memo.

use crate::derived::Effect;
use std::ops::{Deref, DerefMut};
#[cfg(test)]
use std::sync::atomic::{AtomicU16, Ordering};
use std::sync::{Arc, OnceLock};

/// Several [`Effect`]s, one bit each.
pub(crate) type Effects = u16;

impl Effect {
    pub const fn bit(self) -> Effects {
        self as Effects
    }
}

/// The text of files. No effect stands for all of it: a reader says with
/// [`narrowed`] which one covers the files it reads.
pub(crate) const TEXTS: Effects = 1 << 15;

/// A table of [`crate::facts::Facts`] whose changes cause `CHANGE`.
#[derive(Clone, Default)]
pub(crate) struct Table<T, const CHANGE: Effects>(T);

impl<T, const CHANGE: Effects> Deref for Table<T, CHANGE> {
    type Target = T;
    fn deref(&self) -> &T {
        note(CHANGE);
        &self.0
    }
}

impl<T, const CHANGE: Effects> DerefMut for Table<T, CHANGE> {
    fn deref_mut(&mut self) -> &mut T {
        &mut self.0
    }
}

/// Made by the first who asks. A copy of its owner shares it.
pub(crate) struct Fact<T> {
    made: OnceLock<Arc<T>>,
    /// Of every time it was made, since each can read something else.
    #[cfg(test)]
    reads: AtomicU16,
}

impl<T> Default for Fact<T> {
    fn default() -> Self {
        Self {
            made: OnceLock::new(),
            #[cfg(test)]
            reads: AtomicU16::default(),
        }
    }
}

impl<T> Clone for Fact<T> {
    fn clone(&self) -> Self {
        Self {
            made: self.made.clone(),
            #[cfg(test)]
            reads: self.reads().into(),
        }
    }
}

impl<T> Fact<T> {
    pub fn get_or_init(&self, make: impl FnOnce() -> Arc<T>) -> &Arc<T> {
        #[cfg(test)]
        let make = || {
            let (fact, reads) = recorded(make);
            self.reads.fetch_or(reads, Ordering::Relaxed);
            fact
        };
        let fact = self.made.get_or_init(make);
        #[cfg(test)]
        note(self.reads());
        fact
    }

    pub fn get(&self) -> Option<&Arc<T>> {
        self.made.get()
    }

    pub fn take(&mut self) -> Option<Arc<T>> {
        self.made.take()
    }

    /// Make the next one from the last, if there is one.
    pub fn update(&mut self, next: impl FnOnce(&T) -> Arc<T>) {
        if let Some(last) = self.made.take() {
            self.made = OnceLock::from(next(&last));
        }
    }

    #[cfg(test)]
    pub fn reads(&self) -> Effects {
        self.reads.load(Ordering::Relaxed)
    }
}

/// `make`, which reads of all that causes `all` only what causes `part`.
#[cfg(not(test))]
#[inline(always)]
pub(crate) fn narrowed<T>(_all: Effects, _part: Effects, make: impl FnOnce() -> T) -> T {
    make()
}

#[cfg(not(test))]
#[inline(always)]
pub(crate) fn note(_: Effects) {}

#[cfg(test)]
pub(crate) use recording::{narrowed, note, recorded};

#[cfg(test)]
mod recording {
    use super::Effects;
    use std::cell::Cell;

    thread_local! {
        static READS: Cell<Effects> = const { Cell::new(0) };
    }

    pub(crate) fn note(effects: Effects) {
        READS.set(READS.get() | effects);
    }

    /// `make` and what it read.
    pub(crate) fn recorded<T>(make: impl FnOnce() -> T) -> (T, Effects) {
        let outer = READS.replace(0);
        let made = make();
        (made, READS.replace(outer))
    }

    pub(crate) fn narrowed<T>(all: Effects, part: Effects, make: impl FnOnce() -> T) -> T {
        let (made, reads) = recorded(make);
        let narrow = if reads & all == 0 { 0 } else { part };
        note(reads & !all | narrow);
        made
    }
}
