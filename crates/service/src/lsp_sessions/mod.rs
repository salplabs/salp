//! Embedded Salp language-server sessions owned by `salp_service`.
//!
//! Every session runs on a dedicated [`crate::runtime::Actor`] worker (matching
//! project build sessions) so the LSP engine never needs to be `Send` across the
//! async runtime and one stalled project cannot block a replacement session.
//!
//! Pack indexing is intentionally split from session open: the actor seeds
//! config immediately so initialize/handshake can proceed, while a background
//! host worker loads the full workspace snapshot and applies it via
//! `SetSnapshot`.

use std::time::Duration;

use salp_protocol::{ErrorCode, HostError};

#[cfg(not(target_arch = "wasm32"))]
pub(crate) const LSP_SESSION_REPLY_TIMEOUT: Duration = Duration::from_secs(15);
pub(crate) const LSP_DEFERRED_POLL_BUDGET: Duration = Duration::from_millis(4);
/// Longest sleep while deferred work reports no deadline. Debounce deadlines
/// and worker completions wake sooner.
pub(crate) const LSP_AWAIT_FALLBACK: Duration = Duration::from_millis(250);
/// Poll interval while seed, reload or type-acquisition progress is pending;
/// that progress is read on each poll rather than signalled.
pub(crate) const LSP_PROGRESS_INTERVAL: Duration = Duration::from_millis(10);
/// Longest an `AwaitMessages` request is held before answering anyway, well
/// under client request watchdogs.
pub(crate) const LSP_AWAIT_LIMIT_MILLIS: u64 = 5_000;

mod queries;
mod registry;
mod session;

pub(crate) use queries::answer_without_session;
pub(crate) use registry::{is_extension_path, LanguageSessions};
pub use salp_protocol::LspMessageBatch;

pub(crate) fn closed_lsp_session() -> HostError {
    HostError::new(ErrorCode::Closed, "LSP session not found")
}

#[cfg(test)]
mod tests;
