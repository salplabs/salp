use crate::terminal::TerminalManager;

#[derive(Default)]
pub struct AppState {
    /// Facade only — terminal session state lives on dedicated worker threads.
    pub(crate) terminals: TerminalManager,
}
