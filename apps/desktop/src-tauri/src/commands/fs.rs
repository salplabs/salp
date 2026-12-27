use crate::error::AppError;
use crate::extensions;

/// Root of the global extension store; reads go through `salp_dispatch`.
#[tauri::command]
pub fn global_extension_root() -> Result<String, AppError> {
    extensions::root_string()
}
