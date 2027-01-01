//! The state that equal databases derive once and share.
//!
//! Clones of a database share a [`Cell`] while neither is written, so what one
//! of them derives answers for all. A write gives the writer the next cell,
//! which starts from the last finished state. A database therefore only ever
//! updates its own earlier states, a snapshot keeps its answers, and neither
//! waits for the other.
//!
//! A write can come while a reader derives the state. Then the next cell has
//! to start from that state or from what the reader started from, whichever
//! order their steps have. So the reader first publishes the state and then
//! drops its start, and the writer looks for them the other way round: once
//! the start is gone, the state is there.

use std::sync::{Arc, Mutex, MutexGuard, OnceLock, PoisonError};

/// `S` is the state, `R` what the first one is made of.
pub(super) struct Cell<S, R> {
    /// `None` once `state` is there.
    start: Mutex<Option<Start<S, R>>>,
    state: OnceLock<Arc<S>>,
}

/// What a state is made from.
pub(super) enum Start<S, R> {
    /// The state before the writes since.
    State(Arc<S>),
    /// Rows read ahead, until a first state exists.
    Rows(R),
}

impl<S, R: Clone> Clone for Start<S, R> {
    fn clone(&self) -> Self {
        match self {
            Self::State(state) => Self::State(Arc::clone(state)),
            Self::Rows(rows) => Self::Rows(rows.clone()),
        }
    }
}

impl<S, R: Default> Default for Cell<S, R> {
    fn default() -> Self {
        Self::new(Start::Rows(R::default()))
    }
}

impl<S, R> Cell<S, R> {
    fn new(start: Start<S, R>) -> Self {
        Self {
            start: Mutex::new(Some(start)),
            state: OnceLock::new(),
        }
    }

    fn start(&self) -> MutexGuard<'_, Option<Start<S, R>>> {
        // Every critical section leaves its value whole.
        self.start.lock().unwrap_or_else(PoisonError::into_inner)
    }
}

impl<S, R: Clone + Default> Cell<S, R> {
    /// The state, made by the first who asks. Who is `alone` with this cell
    /// makes it out of the start itself, not of a copy: nobody else can write
    /// and need it. `make` gets `None` when it panicked before.
    pub fn state(&self, alone: bool, make: impl FnOnce(Option<Start<S, R>>) -> Arc<S>) -> &S {
        let mut made = false;
        let state = self.state.get_or_init(|| {
            made = true;
            make(self.take_start(alone))
        });
        if made {
            self.drop_start();
        }
        state
    }

    /// Returns before the state is made, so that no writer waits for that.
    fn take_start(&self, alone: bool) -> Option<Start<S, R>> {
        let mut start = self.start();
        if alone {
            start.take()
        } else {
            start.clone()
        }
    }

    pub fn ready(&self) -> Option<&S> {
        self.state.get().map(Arc::as_ref)
    }

    /// The rows that a first state will be made from, while there is none.
    pub fn rows(&self) -> Option<R> {
        match &*self.start() {
            Some(Start::Rows(rows)) if self.state.get().is_none() => Some(rows.clone()),
            _ => None,
        }
    }

    /// Go on to the next cell in place, for a write nobody else can see.
    pub fn advance(&mut self) {
        if let Some(state) = self.state.take() {
            *self.start() = Some(Start::State(state));
        }
    }

    /// The next cell, for a write while others keep this one.
    pub fn next(&self) -> Self {
        let start = self.start().clone();
        Self::new(self.latest(start))
    }

    /// The writer's second step, after it looked for the start. Both are gone
    /// only when making the state out of the start itself was cut short.
    fn latest(&self, start: Option<Start<S, R>>) -> Start<S, R> {
        match self.state.get() {
            Some(state) => Start::State(Arc::clone(state)),
            None => start.unwrap_or_else(|| Start::Rows(R::default())),
        }
    }

    /// The reader's second step, after it published the state.
    fn drop_start(&self) {
        self.start().take();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    type Numbers = Cell<u32, Option<u32>>;

    /// A reader that makes state 2 and a writer, in every order of their
    /// steps. The next cell starts from that state or from what it was made of.
    #[test]
    fn a_write_during_the_first_state_loses_neither_state_nor_start() {
        let starts = [Start::State(Arc::new(1)), Start::Rows(Some(1))];
        for start in starts {
            for writer_steps in [[0, 1], [0, 2], [0, 3], [1, 2], [1, 3], [2, 3]] {
                let cell = Numbers::new(start.clone());
                let mut seen = None;
                let mut next = None;
                let mut reader = [true, false].into_iter();
                for step in 0..4 {
                    if step == writer_steps[0] {
                        seen = cell.start().clone();
                    } else if step == writer_steps[1] {
                        next = Some(cell.latest(seen.take()));
                    } else if reader.next().unwrap() {
                        cell.state.set(Arc::new(2)).unwrap();
                    } else {
                        cell.drop_start();
                    }
                }
                let found = match next.unwrap() {
                    Start::State(state) => Some(*state),
                    Start::Rows(rows) => rows,
                };
                assert!(matches!(found, Some(1 | 2)), "{writer_steps:?}");
            }
        }
    }

    #[test]
    fn a_write_does_not_wait_for_the_state_being_made() {
        let cell = Numbers::new(Start::State(Arc::new(1)));
        cell.state(false, |_| {
            let next = cell.next();
            assert_eq!(*next.state(true, add_one), 2);
            Arc::new(5)
        });
        assert_eq!(*cell.next().state(true, add_one), 6);
    }

    #[test]
    fn a_write_starts_from_the_last_state() {
        let mut cell = Numbers::new(Start::Rows(Some(1)));
        assert_eq!(cell.rows(), Some(Some(1)));
        assert_eq!(*cell.state(false, |_| Arc::new(2)), 2);
        assert_eq!(*cell.state(false, |_| unreachable!()), 2);
        assert_eq!(cell.rows(), None);

        let next = cell.next();
        assert_eq!(*next.state(true, add_one), 3);
        assert_eq!(*cell.state(true, |_| unreachable!()), 2);
        cell.advance();
        cell.advance();
        assert_eq!(*cell.state(true, add_one), 3);
    }

    #[test]
    fn who_is_alone_gets_the_last_state_unshared() {
        let mut cell = Numbers::new(Start::State(Arc::new(1)));
        cell.state(true, |start| match start {
            Some(Start::State(last)) => {
                assert_eq!(Arc::strong_count(&last), 1);
                last
            }
            _ => unreachable!(),
        });
        cell.advance();
        assert_eq!(*cell.state(true, add_one), 2);
    }

    #[test]
    fn rows_stay_while_a_cell_can_start_from_them() {
        let rows = Arc::new(());
        let cell = Cell::<u32, Arc<()>>::new(Start::Rows(Arc::clone(&rows)));
        let next = cell.next();
        next.state(true, |_| Arc::new(1));
        assert_eq!(Arc::strong_count(&rows), 2);
        cell.state(false, |_| Arc::new(1));
        assert_eq!(Arc::strong_count(&rows), 1);
    }

    #[test]
    fn a_state_can_be_made_again_after_a_panic() {
        let cell = Numbers::new(Start::State(Arc::new(1)));
        let make = std::panic::AssertUnwindSafe(|| {
            cell.state(true, |_| panic!("on purpose"));
        });
        assert!(std::panic::catch_unwind(make).is_err());
        assert_eq!(
            *cell.state(true, |start| Arc::new(start.is_none().into())),
            1
        );
    }

    fn add_one(start: Option<Start<u32, Option<u32>>>) -> Arc<u32> {
        match start {
            Some(Start::State(last)) => Arc::new(*last + 1),
            _ => panic!("no state to start from"),
        }
    }
}
