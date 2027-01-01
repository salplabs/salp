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
pub use editor::{EditorDispatch, EditorMessage, EditorReply};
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
    Dispatcher, DocumentEvent, IndexingProgress, BUILT_NOTIFICATION, LANGUAGES_NOTIFICATION,
};
#[cfg(all(feature = "native", not(target_arch = "wasm32")))]
pub use native_workspace::{changes_installed_packages, load_watched_file_batch, WatchedFile};
pub use outbound::Outbound;
pub use salp_analysis::{
    capture, capture_config_only, file_uri, join_workspace_uri, Analysis, AnalysisError,
    CapturePolicy, DocumentSnapshot, Language, Languages, WorkspaceError, WorkspaceFileEntry,
    WorkspaceSnapshot,
};
pub use schedulers::StartupDiagnostics;
#[cfg(all(feature = "native", not(target_arch = "wasm32")))]
pub use transport::run_stdio;
pub use transport::{read_message, write_message, ServerError};
