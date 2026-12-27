use crate::error::AppError;
use crate::lifecycle;
use tauri::{Manager, State};

fn pick_directory(title: &str) -> Result<String, AppError> {
    let folder = rfd::FileDialog::new()
        .set_title(title)
        .pick_folder()
        .ok_or_else(|| {
            salp_protocol::HostError::new(
                salp_protocol::ErrorCode::Cancelled,
                "Folder selection cancelled",
            )
        })?;
    let path = folder
        .canonicalize()
        .map_err(AppError::from)?
        .to_string_lossy()
        .into_owned();
    Ok(path)
}

#[tauri::command]
pub fn pick_project_directory() -> Result<String, AppError> {
    pick_directory("Open Salp project")
}

#[tauri::command]
pub fn pick_project_library_directory() -> Result<String, AppError> {
    pick_directory("Link Salp project folder")
}

#[tauri::command]
pub fn pick_minecraft_directory() -> Result<String, AppError> {
    pick_directory("Choose Minecraft's com.mojang folder")
}

#[tauri::command]
pub fn set_native_close_ready(
    request: crate::request::TypedRequest<salp_protocol::NativeCloseReadyRequest>,
    guard: State<'_, lifecycle::CloseGuard>,
) {
    let crate::request::TypedRequest(salp_protocol::NativeCloseReadyRequest { ready }) = request;
    guard.set_ready(ready);
}

#[tauri::command]
pub fn resolve_native_close(
    request: crate::request::TypedRequest<salp_protocol::NativeCloseResolveRequest>,
    app: tauri::AppHandle,
    guard: State<'_, lifecycle::CloseGuard>,
) {
    let crate::request::TypedRequest(salp_protocol::NativeCloseResolveRequest { allow_exit }) =
        request;
    let quit = guard.resolve(allow_exit);
    if !allow_exit {
        return;
    }
    // On macOS closing the window keeps the app running (see `run`); elsewhere the
    // window is the app.
    if quit || !cfg!(target_os = "macos") {
        app.exit(0);
    } else if let Some(window) = app.get_webview_window("main") {
        if let Err(error) = window.destroy() {
            log::error!("Could not close the window: {error}");
        }
    }
}
