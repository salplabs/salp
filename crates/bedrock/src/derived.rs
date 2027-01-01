//! Everything the index derives from more than one file.
//!
//! To add a result, put its type into the table at the end and say how it is
//! made:
//!
//! ```text
//! /// Which file uses which.
//! references: ReferenceGraph;
//!
//! impl Derive for ReferenceGraph {
//!     type From<'a> = (Rows<'a>, Fact<'a, PackSpiderGraph>);
//!     fn derive((rows, graph): Self::From<'_>) -> Self { .. }
//! }
//! ```
//!
//! `derive` reads only its parameter: the [`Input`]s in `facts/inputs.rs` and
//! other results. They also tell which edits outdate the result, so nothing
//! else has to be listed. Queries read it with `State::fact`.
//!
//! The index tests don't compile until `COMPARISONS` says how to compare the
//! result with a fresh one. They find an input that misses an edit, and
//! `every_rule_is_needed` one that no edit needs.

use crate::facts::{Effects, Input, Memo, OtherRows, Outputs};
use crate::facts::{Project, SchemaContexts, UnusedKeys};
use crate::index_queries::{FeatureGroups, JigsawPackView, UnusedFilesView};
use crate::{BedrockProjectIndex, PackLayer, PackSpiderGraph, ReferenceGraph};
use std::marker::PhantomData;
use std::sync::{Arc, OnceLock};

/// A result that is kept until an edit changes what it was made from.
pub(crate) trait Derive: Kept {
    /// All that [`Self::derive`] reads.
    type From<'a>: Input<'a>;

    /// Effects that don't drop the result: the next reader makes the new one
    /// from it with [`Self::revise`].
    const REVISED_AFTER: Effects = 0;

    fn derive(from: Self::From<'_>) -> Self;

    /// The result after edits with no other effects than
    /// [`Self::REVISED_AFTER`].
    fn revise(_last: Arc<Self>, from: Self::From<'_>) -> Arc<Self> {
        Arc::new(Self::derive(from))
    }
}

/// A result as an input of others. It is made when one of them asks for it.
pub(crate) struct Fact<'a, T> {
    project: Project<'a>,
    made: PhantomData<T>,
}

impl<'a, T: Derive> Fact<'a, T> {
    pub fn get(&self) -> &'a Arc<T> {
        T::slot(&self.project.facts.derived).get_or_make(self.project)
    }
}

impl<'a, T: Derive> Input<'a> for Fact<'a, T> {
    const EFFECTS: Effects = <T::From<'static> as Input<'static>>::EFFECTS;
    fn read(project: Project<'a>) -> Self {
        Self {
            project,
            made: PhantomData,
        }
    }
}

/// Where a result is kept. A copy of its owner shares what is made.
pub(crate) struct Slot<T> {
    made: OnceLock<Arc<T>>,
    /// The result that the next one is made from.
    last: Memo<Option<Arc<T>>>,
}

impl<T> Default for Slot<T> {
    fn default() -> Self {
        Self {
            made: OnceLock::new(),
            last: Memo::default(),
        }
    }
}

impl<T: Derive> Clone for Slot<T> {
    fn clone(&self) -> Self {
        Self {
            made: self.made.clone(),
            last: if T::REVISED_AFTER == 0 {
                Memo::default()
            } else {
                self.last.clone()
            },
        }
    }
}

impl<T: Derive> Slot<T> {
    fn get_or_make(&self, project: Project<'_>) -> &Arc<T> {
        self.made.get_or_init(|| {
            let from = T::From::read(project);
            let last = self.last.lock().take();
            match last {
                Some(last) => T::revise(last, from),
                None => Arc::new(T::derive(from)),
            }
        })
    }

    pub fn get(&self) -> Option<&Arc<T>> {
        self.made.get()
    }

    fn forget(&mut self, effects: Effects) {
        let effects = effects & Fact::<T>::EFFECTS;
        if effects & !T::REVISED_AFTER != 0 {
            *self = Self::default();
        } else if effects != 0 {
            if let Some(made) = self.made.take() {
                *self.last.get_mut() = Some(made);
            }
        }
    }
}

/// A type with a slot in [`Derived`].
pub(crate) trait Kept: Sized + 'static {
    fn slot(derived: &Derived) -> &Slot<Self>;
}

macro_rules! derived {
    ($($(#[$doc:meta])* $name:ident: $type:ty;)*) => {
        #[derive(Clone, Default)]
        pub(crate) struct Derived {
            $($(#[$doc])* pub $name: Slot<$type>,)*
        }

        $(impl Kept for $type {
            fn slot(derived: &Derived) -> &Slot<Self> {
                &derived.$name
            }
        })*

        impl Derived {
            /// Drop or outdate what was made from anything `effects` change.
            /// Call it before changing a table that these hold too, so the
            /// table is changed in place.
            pub fn forget(&mut self, effects: Effects) {
                $({
                    #[cfg(test)]
                    let effects = effects & !left_out(stringify!($name));
                    self.$name.forget(effects);
                })*
            }

            /// Where each result is kept, if it was made. Another place later
            /// means it was made again.
            #[cfg(test)]
            pub fn places(&self) -> Vec<(&'static str, Option<usize>)> {
                vec![$((
                    stringify!($name),
                    self.$name.get().map(|made| Arc::as_ptr(made) as usize),
                )),*]
            }
        }

        /// Something for every result, so that a new one cannot be forgotten.
        #[cfg(test)]
        pub(crate) struct ForEachFact<T> {
            $(pub $name: T,)*
        }

        #[cfg(test)]
        impl<T: Copy> ForEachFact<T> {
            pub fn named(&self) -> impl Iterator<Item = (&'static str, T)> {
                [$((stringify!($name), self.$name)),*].into_iter()
            }
        }

        /// The effects that outdate each result.
        #[cfg(test)]
        pub(crate) const RULES: ForEachFact<Effects> = ForEachFact {
            $($name: Fact::<$type>::EFFECTS,)*
        };
    };
}

derived! {
    /// What builds left that the index does not hold itself.
    outputs: Outputs;

    /// Rows of files beside the project's own.
    others: OtherRows;

    /// What schemas read.
    schema_contexts: SchemaContexts;

    /// Translation keys that nothing uses.
    unused_keys: UnusedKeys;

    index: BedrockProjectIndex;

    layer: PackLayer;

    /// Which declaration names which.
    graph: PackSpiderGraph;

    /// Which file uses which.
    references: ReferenceGraph;

    feature_groups: FeatureGroups;

    jigsaw: JigsawPackView;

    /// Files that nothing uses.
    unused_files: UnusedFilesView;
}

#[cfg(test)]
thread_local! {
    /// Effects that don't outdate one result on this thread, to see whether
    /// tests notice.
    pub(crate) static LEFT_OUT: std::cell::Cell<Option<(&'static str, Effects)>> =
        const { std::cell::Cell::new(None) };
}

#[cfg(test)]
fn left_out(name: &str) -> Effects {
    let rule = LEFT_OUT.get().filter(|(fact, _)| *fact == name);
    rule.map_or(0, |(_, effects)| effects)
}
