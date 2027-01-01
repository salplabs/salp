//! Native application-data storage for JSON IDE extensions.

use crate::error::AppError;
use std::path::PathBuf;

fn extensions_root() -> Result<PathBuf, AppError> {
    let root = salp_host::device_dir(salp_protocol::StorageArea::InstalledExtensions.path());
    std::fs::create_dir_all(&root)?;
    Ok(root)
}

/// Absolute path of the global extension root; the IDE reads it through the
/// regular service `fs` domain.
pub fn root_string() -> Result<String, AppError> {
    extensions_root()?
        .into_os_string()
        .into_string()
        .map_err(|_| AppError::from("Extension directory path is not valid UTF-8"))
}

#[cfg(debug_assertions)]
const DEV_EXTENSION_FILES: &[(&str, &str)] = &[
    (
        "manifest.json",
        include_str!("dev_extensions/bridge.core.themes/manifest.json"),
    ),
    (
        "LICENSE.txt",
        include_str!("dev_extensions/bridge.core.themes/LICENSE.txt"),
    ),
    (
        "themes/bridge-default-light.json",
        include_str!("dev_extensions/bridge.core.themes/themes/bridge-default-light.json"),
    ),
    (
        "themes/bridge-default-dark.json",
        include_str!("dev_extensions/bridge.core.themes/themes/bridge-default-dark.json"),
    ),
    (
        "themes/classic-default-light.json",
        include_str!("dev_extensions/bridge.core.themes/themes/classic-default-light.json"),
    ),
    (
        "themes/classic-default-dark.json",
        include_str!("dev_extensions/bridge.core.themes/themes/classic-default-dark.json"),
    ),
    (
        "themes/coral-light.json",
        include_str!("dev_extensions/bridge.core.themes/themes/coral-light.json"),
    ),
    (
        "themes/coral-dark.json",
        include_str!("dev_extensions/bridge.core.themes/themes/coral-dark.json"),
    ),
    (
        "themes/halloween-light.json",
        include_str!("dev_extensions/bridge.core.themes/themes/halloween-light.json"),
    ),
    (
        "themes/halloween-dark.json",
        include_str!("dev_extensions/bridge.core.themes/themes/halloween-dark.json"),
    ),
    (
        "themes/orange-light.json",
        include_str!("dev_extensions/bridge.core.themes/themes/orange-light.json"),
    ),
    (
        "themes/orange-dark.json",
        include_str!("dev_extensions/bridge.core.themes/themes/orange-dark.json"),
    ),
    (
        "themes/soft-blue-light.json",
        include_str!("dev_extensions/bridge.core.themes/themes/soft-blue-light.json"),
    ),
    (
        "themes/soft-blue-dark.json",
        include_str!("dev_extensions/bridge.core.themes/themes/soft-blue-dark.json"),
    ),
];

/// Install missing files of the development theme extension, leaving edits alone.
#[cfg(debug_assertions)]
pub fn install_dev_extensions() -> Result<(), AppError> {
    let extension_root = extensions_root()?.join("bridge.core.themes");
    for (relative_path, contents) in DEV_EXTENSION_FILES {
        let path = extension_root.join(relative_path);
        if path.exists() {
            continue;
        }
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent)?;
        }
        std::fs::write(path, contents)?;
    }
    Ok(())
}
