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
//! When `Facts::apply` carries the result over an effect instead, list that
//! under `updated_after: [..]`.
//!
//! The index tests check both directions. They do not compile until you say
//! in `COMPARISONS` how to compare your result with a fresh one. Then random
//! edits find an effect that is missing, and so does a read of a table that no
//! listed effect stands for (see `reads`). `every_rule_is_needed` finds an
//! effect that is listed for nothing.

use crate::facts::{Memo, Outputs, SchemaContexts};
use crate::index_queries::{FeatureGroups, JigsawPackView, ReadRows, SourceFile, UnusedFilesView};
#[cfg(test)]
use crate::reads::TEXTS;
use crate::reads::{Effects, Fact};
use crate::{BedrockProjectIndex, PackLayer, PackSpiderGraph, ReferenceGraph, SortedNames};
use std::collections::HashMap;
use std::sync::Arc;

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

#[cfg(test)]
impl Effect {
    const ALL: [Self; 9] = [
        Self::Files,
        Self::Mentions,
        Self::Rows,
        Self::Content,
        Self::Languages,
        Self::Words,
        Self::Jigsaw,
        Self::Blocks,
        Self::Settings,
    ];

    /// What of `reads` no effect in `declared` stands for.
    fn missing(reads: Effects, declared: Effects) -> impl Iterator<Item = String> {
        // Content is some of the rows.
        let content = Self::Rows.bit() & declared != 0;
        let declared = declared | if content { Self::Content.bit() } else { 0 };
        let missing = reads & !declared;
        let effects = Self::ALL.into_iter();
        effects
            .filter(move |effect| missing & effect.bit() != 0)
            .map(|effect| {
                format!("what `{effect:?}` changes, which its entry in `derived.rs` does not list")
            })
            .chain((missing & TEXTS != 0).then(|| {
                "texts of files; say with `reads::narrowed` which effect covers them".to_owned()
            }))
    }
}

/// Something the table can hold.
pub(crate) trait Forget {
    fn forget(&mut self);
    /// Where it is kept, if it was made. Another place later means it was made
    /// again.
    #[cfg(test)]
    fn place(&self) -> Option<usize> {
        None
    }
    /// What was read to make it.
    #[cfg(test)]
    fn reads(&self) -> Effects {
        0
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
    #[cfg(test)]
    fn reads(&self) -> Effects {
        Fact::reads(self)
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
    ($($(#[$doc:meta])* pub $name:ident: $type:ty, stale_after: [$($effect:ident),+ $(,)?]
        $(, updated_after: [$($updated:ident),+ $(,)?])?;)*) => {
        #[derive(Clone, Default)]
        pub(crate) struct Derived {
            $($(#[$doc])* pub $name: $type,)*
        }

        impl Derived {
            /// Drop what any of `effects` makes stale. Call it before changing a table
            /// that these hold too, so the table is changed in place.
            pub fn forget(&mut self, effects: Effects) {
                $(
                    let stale_after = 0 $(| Effect::$effect.bit())+;
                    if stale_after & !left_out(stringify!($name)) & effects != 0 {
                        self.$name.forget();
                    }
                )*
            }

            #[cfg(test)]
            pub fn places(&self) -> Vec<(&'static str, Option<usize>)> {
                vec![$((stringify!($name), self.$name.place())),*]
            }

            /// Facts that read what no effect in their entry stands for.
            #[cfg(test)]
            pub fn undeclared(&self) -> Vec<String> {
                let mut found = Vec::new();
                $(
                    let declared = 0 $(| Effect::$effect.bit())+ $($(| Effect::$updated.bit())+)?;
                    let missing = Effect::missing(self.$name.reads(), declared);
                    found.extend(missing.map(|what| format!("`{}` reads {what}", stringify!($name))));
                )*
                found
            }
        }

        /// Something for every fact, so that a new one cannot be forgotten.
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

        /// The table, for tests.
        #[cfg(test)]
        pub(crate) const RULES: &[(&str, &[Effect])] =
            &[$((stringify!($name), &[$(Effect::$effect),+])),*];
    };
    ($($(#[$doc:meta])* pub $name:ident: $type:ty $(, $list:ident: [$($effect:ident),* $(,)?])*;)*) => {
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
    pub schema_contexts: Fact<SchemaContexts>,
        stale_after: [Files, Settings], updated_after: [Rows];

    /// Translation keys that nothing uses.
    pub unused_keys: Fact<SortedNames>,
        stale_after: [Files, Content, Languages, Words, Settings];

    /// When words change, `Facts::apply` moves it to `reworded_index`.
    pub index: Fact<BedrockProjectIndex>,
        stale_after: [Files, Rows, Languages, Settings], updated_after: [Words];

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
const fn left_out(_: &str) -> Effects {
    0
}

#[cfg(test)]
thread_local! {
    /// A rule that edits on this thread ignore, to see whether tests notice.
    pub(crate) static LEFT_OUT: std::cell::Cell<Option<(&'static str, Effect)>> =
        const { std::cell::Cell::new(None) };
}

#[cfg(test)]
fn left_out(name: &str) -> Effects {
    let rule = LEFT_OUT.get().filter(|(fact, _)| *fact == name);
    rule.map_or(0, |(_, effect)| effect.bit())
}
