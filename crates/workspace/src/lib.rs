//! Project source state and nonexecuting indexes shared by build and editor tooling.

mod draft;
mod line_diff;
mod merge;
pub use draft::{
    draft_root, split_draft_root, valid_draft_id, DraftChange, DraftConflict, DraftFs, DraftInfo,
    DraftKept, DraftSide, DraftWrite,
};
pub use merge::unified_diff;

mod coverage;
pub use coverage::{Found, SourceWatch, Trust, Unverified, WalkStart};
mod saved_sources;
pub use saved_sources::Searched;
mod sources;
pub use sources::WorkspaceSources;

mod snapshot;
pub use snapshot::{ProjectChange, SourceContent, SourceSnapshot};

pub mod discover;
pub use discover::*;
pub use salp_cache::workspace_snapshot;

pub use salp_project_config::builtins::{
    transformer_catalog, TransformerArgumentKind, TransformerArgumentsSpec,
    TransformerCatalogEntry, TransformerOptionSpec,
};

pub mod search;
pub use search::{
    assert_search_revision, find_in_documents, find_in_text_sources, plan_source_replacements,
    SearchDocument, SearchError, SearchMatch, SearchMatcher, SearchQuery, SourceReplacement,
};
