//! Drafts: changes held beside a project until they are kept.
//!
//! A draft is addressed by its own root, `<project>/salp/.local/drafts/<id>`
//! ([`DraftSummary::root_path`]). Every request that takes a `rootPath` also
//! takes a draft's, so files, search, builds and lint work in a draft as they
//! do in a project. These requests manage the draft itself.
//!
//! A draft can be stacked on another one, whose root then takes the place of
//! the project's in its address.

use super::*;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct DraftOpenRequest {
    /// The project's root, or that of a draft to stack this one on: it then
    /// starts from that draft's files and is kept into it.
    pub root_path: String,
    /// Lowercase letters, digits and `_`.
    pub id: String,
    /// Used when the draft does not exist yet.
    #[serde(default)]
    pub title: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct DraftSummary {
    pub id: String,
    pub title: String,
    /// The draft this one is stacked on.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typescript", ts(optional))]
    pub over: Option<String>,
    /// Address of the draft in every other request.
    pub root_path: String,
    #[cfg_attr(feature = "typescript", ts(type = "number"))]
    pub created_ms: u64,
    #[cfg_attr(feature = "typescript", ts(type = "number"))]
    pub updated_ms: u64,
    pub files: usize,
    /// Whether other programs were given a folder of it.
    pub folder: bool,
}

/// One edit of a batch. Edits apply in order, each to the result of the last.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum DraftEdit {
    Write {
        path: String,
        text: String,
        /// What the edit was planned against; an edit without it always applies.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[cfg_attr(feature = "typescript", ts(optional))]
        expected: Option<DraftExpectation>,
    },
    WriteBytes {
        path: String,
        #[cfg_attr(feature = "typescript", ts(type = "Uint8Array"))]
        contents: Blob,
    },
    /// Replace `find`, which must occur once unless `all` is set.
    Replace {
        path: String,
        find: String,
        replace: String,
        #[serde(default)]
        all: bool,
    },
    Delete {
        path: String,
    },
}

/// What a file must hold for an edit to apply.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum DraftExpectation {
    Missing,
    Text { text: String },
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct DraftApplyRequest {
    /// The draft's root.
    pub root_path: String,
    /// All of them apply, or none.
    pub edits: Vec<DraftEdit>,
    /// Report the problems the draft introduces after these edits.
    #[serde(default)]
    pub check: bool,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct DraftCheck {
    /// Problems the project does not have without this draft.
    pub introduced: Vec<LintDiagnostic>,
    pub files_checked: usize,
    #[cfg_attr(feature = "typescript", ts(type = "number"))]
    pub elapsed_ms: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct DraftChangesRequest {
    pub root_path: String,
    /// Only what changed since this checkpoint.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typescript", ts(optional))]
    pub since: Option<String>,
    /// Include file contents.
    #[serde(default)]
    pub contents: bool,
    /// Changes the caller has already. Those that are the same come back as
    /// `unchanged`, without contents or line counts.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    #[cfg_attr(
        feature = "typescript",
        ts(as = "Option<Vec<DraftKnownChange>>", optional)
    )]
    pub known: Vec<DraftKnownChange>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct DraftKnownChange {
    pub path: String,
    /// [`DraftFileChange::revision`] of the change the caller has.
    pub revision: String,
}

wire_enum! {
    #[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
    #[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
    #[serde(rename_all = "camelCase")]
    pub enum DraftAction {
        Created,
        Edited,
        Deleted,
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct DraftFileChange {
    pub path: String,
    /// The same while the file's contents on both sides are.
    pub revision: String,
    /// The caller knows this change; only `path`, `revision` and `action` say
    /// something.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    #[cfg_attr(feature = "typescript", ts(as = "Option<bool>", optional))]
    pub unchanged: bool,
    pub action: DraftAction,
    pub binary: bool,
    /// Lines added and removed; zero for binary files.
    pub added: usize,
    pub removed: usize,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typescript", ts(optional, type = "Uint8Array"))]
    pub before: Option<Blob>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typescript", ts(optional, type = "Uint8Array"))]
    pub after: Option<Blob>,
}

wire_enum! {
    /// Which contents win where draft and project changed the same lines.
    #[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
    #[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
    #[serde(rename_all = "camelCase")]
    pub enum DraftPreference {
        Draft,
        Project,
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct DraftKeepRequest {
    pub root_path: String,
    /// Changed files to merge into the project; all of them when unset.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typescript", ts(optional))]
    pub paths: Option<Vec<String>>,
    /// Settles conflicts; without it a conflicting file stays in the draft.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typescript", ts(optional))]
    pub prefer: Option<DraftPreference>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct DraftConflict {
    pub path: String,
    pub reason: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct DraftKept {
    pub written: Vec<String>,
    pub deleted: Vec<String>,
    pub conflicts: Vec<DraftConflict>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct DraftDiscardRequest {
    pub root_path: String,
    /// Changes to drop; without it the whole draft is removed.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typescript", ts(optional))]
    pub paths: Option<Vec<String>>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct DraftCheckpointRequest {
    pub root_path: String,
    pub checkpoint: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[serde(
    tag = "type",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum DraftResponse {
    Draft(DraftSummary),
    Drafts {
        drafts: Vec<DraftSummary>,
    },
    Changes {
        changes: Vec<DraftFileChange>,
    },
    Applied {
        /// Files the edits changed.
        paths: Vec<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[cfg_attr(feature = "typescript", ts(optional))]
        check: Option<DraftCheck>,
    },
    Checked(DraftCheck),
    Kept(DraftKept),
    /// The folder other programs can work in.
    Materialized {
        path: String,
        /// Files other programs changed there, now part of the draft.
        taken: Vec<String>,
    },
    Empty,
}
