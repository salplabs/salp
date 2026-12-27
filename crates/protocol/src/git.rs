//! Git transport contracts.

use super::*;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct GitFileStatus {
    pub path: String,
    pub original_path: Option<String>,
    pub directory: bool,
    pub index_status: String,
    pub worktree_status: String,
    pub staged: bool,
    pub unstaged: bool,
    pub conflict: bool,
    pub untracked: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct GitStatus {
    pub available: bool,
    pub git_version: Option<String>,
    pub is_repository: bool,
    pub supported: bool,
    pub message: Option<String>,
    pub project_root: String,
    pub repository_root: Option<String>,
    pub branch: Option<String>,
    pub upstream: Option<String>,
    pub head: Option<String>,
    pub ahead: u32,
    pub behind: u32,
    pub detached: bool,
    pub merge_in_progress: bool,
    pub rebase_in_progress: bool,
    pub entries: Vec<GitFileStatus>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct GitDiff {
    pub path: Option<String>,
    pub original_path: Option<String>,
    pub staged: bool,
    pub patch: String,
    pub original: Option<String>,
    pub modified: Option<String>,
    pub texture: Option<GitTextureDiff>,
    #[serde(default)]
    pub conflict: Option<GitConflict>,
}

/// The three index stages of an unresolved merge (missing stages mean deletion).
#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct GitConflict {
    pub base: Option<String>,
    pub ours: Option<String>,
    pub theirs: Option<String>,
    pub ours_deleted: bool,
    pub theirs_deleted: bool,
    pub binary: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct GitSelectionRequest {
    pub root_path: String,
    pub path: String,
    /// Snapshot returned by `diff`; changed snapshots must be reviewed again.
    pub expected_patch: String,
    /// One-based patch line numbers (only addition/removal lines are selectable).
    pub selected_lines: Vec<u32>,
    pub staged: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub enum GitConflictResolution {
    Ours,
    Theirs,
    WorkingTree,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct GitResolveRequest {
    pub root_path: String,
    pub path: String,
    pub resolution: GitConflictResolution,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub enum GitSequenceAction {
    Continue,
    Abort,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct GitSequenceRequest {
    pub root_path: String,
    pub action: GitSequenceAction,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct GitTextureDiff {
    pub mime: String,
    #[cfg_attr(feature = "typescript", ts(type = "Uint8Array | null"))]
    pub before: Option<Blob>,
    #[cfg_attr(feature = "typescript", ts(type = "Uint8Array | null"))]
    pub after: Option<Blob>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct GitBranch {
    pub name: String,
    pub current: bool,
    pub commit: Option<String>,
    pub subject: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct GitHistoryEntry {
    pub hash: String,
    pub short_hash: String,
    pub author: String,
    /// Author email; empty when the host does not report it.
    #[serde(default)]
    pub author_email: String,
    pub date: String,
    pub subject: String,
    /// Commit message after the subject line (may be empty).
    #[serde(default)]
    pub body: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct GitRemote {
    pub name: String,
    pub fetch_url: Option<String>,
    pub push_url: Option<String>,
}

/// A remote and every URL Git pushes to for it, with `insteadOf` and
/// `pushInsteadOf` rewrites applied. Several `pushurl` entries mean one push
/// goes to each of them.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct GitPublishRemote {
    pub name: String,
    pub push_urls: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct GitNewRemote {
    pub name: String,
    pub url: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct GitPublishPlanRequest {
    pub root_path: String,
    /// A remote to review before it is added; validated but not written.
    pub new_remote: Option<GitNewRemote>,
}

/// What publishing the current branch would push, and where it could go.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct GitPublishPlan {
    pub branch: String,
    pub head: String,
    pub subject: String,
    /// Configured remotes, in `git remote` order.
    pub remotes: Vec<GitPublishRemote>,
    /// The requested new remote, when it is valid and not configured yet.
    pub new_remote: Option<GitPublishRemote>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct GitPublishRequest {
    pub root_path: String,
    pub remote: String,
    /// Adds `remote` with this URL before pushing.
    pub new_remote_url: Option<String>,
    /// The reviewed effective push URLs, branch and commit; any mismatch refuses the push.
    pub push_urls: Vec<String>,
    pub branch: String,
    pub head: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[serde(
    tag = "type",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum GitPublishOutcome {
    Published {
        output: String,
    },
    /// The reviewed branch, commit or remote changed; nothing was pushed.
    Stale {
        plan: GitPublishPlan,
    },
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct GitOperationResult {
    pub output: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct GitPathRequest {
    pub root_path: String,
    pub paths: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct GitDiffRequest {
    pub root_path: String,
    pub path: Option<String>,
    pub original_path: Option<String>,
    pub staged: bool,
}

/// One file's text in the Git index, without diffing it.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct GitIndexTextRequest {
    pub root_path: String,
    pub path: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct GitBranchRequest {
    pub root_path: String,
    pub name: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct GitCommitRequest {
    pub root_path: String,
    pub message: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct ProjectRootRequest {
    pub root_path: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct GitHistoryRequest {
    pub root_path: String,
    pub path: Option<String>,
    pub limit: Option<u32>,
}
