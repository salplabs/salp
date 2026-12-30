//! LSP protocol adapter over the shared `salp_analysis` engine.
mod background_wake;
mod capabilities;
#[cfg(test)]
mod change_batch_tests;
mod completion;
#[cfg(test)]
mod diagnostic_probe;
mod diagnostics;
mod dispatcher;
mod editor;
pub use editor::{EditorMessage, EditorReply};
mod handlers;
#[cfg(all(feature = "native", not(target_arch = "wasm32")))]
mod native_workspace;
mod outbound;
mod rpc;
mod schedulers;
mod semantic_tokens;
mod slots;
#[cfg(test)]
mod tests;
mod transport;
pub use background_wake::{timer_slice, BackgroundWake, WakeCursor};
pub use dispatcher::{
    escape_non_ascii_uri, Dispatcher, IndexingProgress, BUILT_NOTIFICATION,
    EXTENSION_PROGRESS_TOKEN, INDEXING_PROGRESS_TOKEN, LANGUAGES_NOTIFICATION,
};
#[cfg(all(feature = "native", not(target_arch = "wasm32")))]
pub use native_workspace::{load_watched_file_batch, NativeWorkspace};
pub use outbound::Outbound;
pub use salp_analysis::{
    capture, capture_config_only, classify_workspace_path, file_uri, join_workspace_uri,
    relative_path_from_workspace_uri, Analysis, AnalysisError, CapturePolicy, CaptureScope,
    DocumentSnapshot, Language, Languages, WorkspaceError, WorkspaceFileEntry, WorkspacePathKind,
    WorkspaceSnapshot,
};
#[cfg(all(feature = "native", not(target_arch = "wasm32")))]
pub use transport::run_stdio;
pub use transport::{read_message, write_encoded, write_message, ServerError};
