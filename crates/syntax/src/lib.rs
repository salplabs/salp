//! Language-neutral building blocks for Salp's data-oriented parsers.
//!
//! Every parser (JSON, mcfunction, Molang, `.lang`) records its syntax in flat,
//! document-owned buffers addressed by compact indices. Text is never copied
//! into nodes: a node carries a [`Span`] into the immutable source, so dropping
//! a document frees a handful of vectors rather than walking a tree.
//!
//! This crate owns only the shared vocabulary. Lexers, node layouts and views
//! belong to the language crates, which differ in what a node needs to store.

mod change;
mod revision;
pub use revision::{JsonSyntax, Revision};
mod hash;
mod ignore;
mod index;
mod issue;
mod json_string;
mod order;
mod span;
mod trivia;

pub use change::{SuffixShift, TextChange, TextChanges};
pub use hash::{FastHasher, FastMap, FastSet};
pub use ignore::{
    is_ecmascript_line_break, is_file_rule, is_ignore_line, is_syntax_rule, mentions_ignore,
    IgnorePart, IgnorePass, Ignores, UnusedIgnore, UNUSED_IGNORE_RULE,
};
pub use index::{Idx, IndexVec};
pub use issue::{Issue, IssueKind, Severity};
pub use json_string::{decode_escaped, decode_string_literal};
pub use order::{order_positions, CollectSorted, Order};
pub use span::Span;
pub use trivia::{Comment, CommentKind, Trivia};
