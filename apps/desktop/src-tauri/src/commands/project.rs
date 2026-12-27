use crate::app_state::AppState;
use crate::error::AppError;
use crate::terminal::TerminalSessionDto;
use tauri::State;

#[tauri::command]
pub async fn open_native_terminal_session(
    state: State<'_, AppState>,
    request: crate::request::TypedRequest<salp_protocol::ProjectRootRequest>,
    on_output: tauri::ipc::Channel<salp_protocol::NativeTerminalEvent>,
) -> Result<TerminalSessionDto, AppError> {
    let crate::request::TypedRequest(request) = request;
    let salp_protocol::ProjectRootRequest { root_path } = request;
    let terminals = state.terminals.clone();
    terminals.open(on_output, &root_path).await
}

#[tauri::command]
pub async fn write_native_terminal_session(
    state: State<'_, AppState>,
    request: crate::request::TypedRequest<salp_protocol::TerminalWriteRequest>,
) -> Result<(), AppError> {
    let crate::request::TypedRequest(request) = request;
    let salp_protocol::TerminalWriteRequest { session_id, input } = request;
    let terminals = state.terminals.clone();
    terminals.write(&session_id, &input).await
}

#[tauri::command]
pub async fn interrupt_native_terminal_session(
    state: State<'_, AppState>,
    request: crate::request::TypedRequest<salp_protocol::SessionIdRequest>,
) -> Result<(), AppError> {
    let crate::request::TypedRequest(request) = request;
    let salp_protocol::SessionIdRequest { session_id } = request;
    let terminals = state.terminals.clone();
    terminals.interrupt(&session_id).await
}

#[tauri::command]
pub fn close_native_terminal_session(
    state: State<'_, AppState>,
    request: crate::request::TypedRequest<salp_protocol::SessionIdRequest>,
) -> Result<(), AppError> {
    let crate::request::TypedRequest(request) = request;
    let salp_protocol::SessionIdRequest { session_id } = request;
    state.terminals.close(&session_id)
}
