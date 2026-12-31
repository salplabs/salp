//! Everything the index derives from more than one file, and what makes it
//! stale.
//!
//! To add something, write one entry in the table below:
//!
//! ```text
//! /// Which file uses which.
//! pub references: Fact<ReferenceGraph>, stale_after: [Files, Rows];
//! ```
//!
//! and read it with `derived.references.get_or_init(..)`. An edit drops it
//! when it causes one of the listed effects, and the next reader makes it
//! again. List every effect that can change the result.
//!
//! The index tests check both directions. Compare your result in
//! `assert_matches_fresh`, and random edits find an effect that is missing.
//! `every_rule_is_needed` finds one that is listed for nothing.

use crate::facts::{Memo, Outputs, SchemaContexts};
use crate::index_queries::{FeatureGroups, JigsawPackView, ReadRows, SourceFile, UnusedFilesView};
use crate::{BedrockProjectIndex, PackLayer, PackSpiderGraph, ReferenceGraph, SortedNames};
use std::collections::HashMap;
use std::sync::{Arc, OnceLock};

/// What an edit can change for others.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[repr(u16)]
pub(crate) enum Effect {
    /// A path was added or removed.
    Files = 1,
    /// The words in which commands, scripts and JSON UI can name a file.
    Mentions = 1 << 1,
    /// What the index reads of a file, even if only its place in the text.
    Rows = 1 << 2,
    /// Which entities, items and blocks there are, or which kinds of files a
    /// build may still change.
    Content = 1 << 3,
    /// A `.lang` file or `languages.json`.
    Languages = 1 << 4,
    /// The words in which a translation key can be used.
    Words = 1 << 5,
    /// A file that jigsaw structures are made of.
    Jigsaw = 1 << 6,
    /// A document that block previews read.
    Blocks = 1 << 7,
    /// Settings, the state of the build, or its outputs.
    Settings = 1 << 8,
}

/// Made by the first who asks. A copy of its owner shares it.
pub(crate) type Fact<T> = OnceLock<Arc<T>>;

/// Something the table can hold.
pub(crate) trait Forget {
    fn forget(&mut self);
    /// Where it is kept, if it was made. Another place later means it was made
    /// again.
    #[cfg(test)]
    fn place(&self) -> Option<usize> {
        None
    }
}

impl<T> Forget for Fact<T> {
    fn forget(&mut self) {
        self.take();
    }
    #[cfg(test)]
    fn place(&self) -> Option<usize> {
        self.get().map(|fact| Arc::as_ptr(fact) as usize)
    }
}

impl<T> Forget for Option<T> {
    fn forget(&mut self) {
        *self = None;
    }
}

impl<K, V> Forget for Memo<HashMap<K, V>> {
    fn forget(&mut self) {
        self.get_mut().clear();
    }
}

macro_rules! derived {
    ($($(#[$doc:meta])* pub $name:ident: $type:ty, stale_after: [$($effect:ident),+ $(,)?];)*) => {
        #[derive(Clone, Default)]
        pub(crate) struct Derived {
            $($(#[$doc])* pub $name: $type,)*
        }

        impl Derived {
            /// Drop what `effect` makes stale. Call it before changing a table
            /// that these hold too, so the table is changed in place.
            pub fn forget(&mut self, effect: Effect) {
                $(
                    if (0 $(| Effect::$effect as u16)+) & effect as u16 != 0
                        && !left_out(stringify!($name), effect)
                    {
                        self.$name.forget();
                    }
                )*
            }

            #[cfg(test)]
            pub fn places(&self) -> Vec<(&'static str, Option<usize>)> {
                vec![$((stringify!($name), self.$name.place())),*]
            }
        }

        /// The table, for tests.
        #[cfg(test)]
        pub(crate) const RULES: &[(&str, &[Effect])] =
            &[$((stringify!($name), &[$(Effect::$effect),+])),*];
    };
    ($($(#[$doc:meta])* pub $name:ident: $type:ty $(, stale_after: [$($effect:ident),* $(,)?])?;)*) => {
        compile_error!(
            "every entry says which edits make it stale: `pub name: Type, stale_after: [Files, Rows];`"
        );
    };
}

derived! {
    /// What builds left that the index does not hold itself.
    pub outputs: Fact<Outputs>, stale_after: [Files, Settings];

    /// Rows of files beside the project's own: stale outputs, and files open
    /// beside the output that stands for them. Each is read again after an
    /// edit of its file.
    pub others: Memo<HashMap<SourceFile, ReadRows>>, stale_after: [Files];

    /// What schemas read. When rows name something else, `Facts::apply` makes
    /// the next one from the last, whose answers mostly still hold.
    pub schema_contexts: Fact<SchemaContexts>, stale_after: [Files, Settings];

    /// Translation keys that nothing uses.
    pub unused_keys: Fact<SortedNames>,
        stale_after: [Files, Content, Languages, Words, Settings];

    /// When words change, `Facts::apply` moves it to `reworded_index`.
    pub index: Fact<BedrockProjectIndex>, stale_after: [Files, Rows, Languages, Settings];

    /// The index before edits that only changed words. It is still right
    /// unless a key gained its first use or lost its last.
    pub reworded_index: Option<Arc<BedrockProjectIndex>>,
        stale_after: [Files, Rows, Languages, Settings];

    pub layer: Fact<PackLayer>, stale_after: [Files, Rows, Blocks];

    /// Which declaration names which.
    pub graph: Fact<PackSpiderGraph>, stale_after: [Files, Rows];

    /// Which file uses which.
    pub references: Fact<ReferenceGraph>, stale_after: [Files, Rows];

    pub feature_groups: Fact<FeatureGroups>, stale_after: [Files, Rows];

    pub jigsaw: Fact<JigsawPackView>, stale_after: [Files, Jigsaw];

    /// Files that nothing uses.
    pub unused_files: Fact<UnusedFilesView>, stale_after: [Files, Rows, Mentions, Settings];
}

#[cfg(not(test))]
const fn left_out(_: &str, _: Effect) -> bool {
    false
}

#[cfg(test)]
thread_local! {
    /// A rule that edits on this thread ignore, to see whether tests notice.
    pub(crate) static LEFT_OUT: std::cell::Cell<Option<(&'static str, Effect)>> =
        const { std::cell::Cell::new(None) };
}

#[cfg(test)]
fn left_out(name: &str, effect: Effect) -> bool {
    LEFT_OUT.get() == Some((name, effect))
}
