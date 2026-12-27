//! Native Git integration for the desktop IDE.
//!
//! Git is deliberately executed as a child process instead of being embedded
//! in the Tauri shell. This preserves the user's Git configuration,
//! credential helpers, SSH agent, hooks, and LFS installation.

use crate::error::AppError;
use std::path::{Path, PathBuf};
use std::process::Output;
use tokio::process::Command;
use tokio::time::{timeout, Duration};

const GIT_COMMAND_TIMEOUT: Duration = Duration::from_secs(120);
const MAX_TEXTURE_DIFF_BYTES: usize = 32 * 1024 * 1024;

pub use salp_protocol::{
    GitBranch, GitBranchRequest, GitCommitRequest, GitConflict, GitConflictResolution, GitDiff,
    GitDiffRequest, GitFileStatus, GitHistoryEntry, GitIndexTextRequest, GitNewRemote,
    GitOperationResult, GitPathRequest, GitPublishOutcome, GitPublishPlan, GitPublishPlanRequest,
    GitPublishRemote, GitPublishRequest, GitRemote, GitResolveRequest, GitSelectionRequest,
    GitSequenceAction, GitSequenceRequest, GitStatus, GitTextureDiff,
};

mod conflicts;
mod diff;
mod exec;
mod history;
mod ops;
mod paths;
mod publish;
mod selection;
mod status;

pub(crate) use exec::*;

pub use conflicts::{resolve_conflict, sequence};
pub use diff::{diff, index_text};
pub use history::{
    branches, checkout, create_branch, delete_branch, fetch, history, pull, push, remotes,
};
pub use ops::{commit, discard, stage, unstage};
pub(crate) use paths::{normalize_git_path, validate_paths};
pub use publish::{publish, publish_plan};
pub use selection::apply_selection;
pub use status::init;
pub use status::status;

#[cfg(test)]
mod publish_tests;
#[cfg(test)]
mod tests;
