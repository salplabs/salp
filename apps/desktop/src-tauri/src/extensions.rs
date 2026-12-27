//! Native application-data storage for JSON IDE extensions.

use crate::error::AppError;
#[cfg(debug_assertions)]
use serde_json::Value;
#[cfg(debug_assertions)]
use std::path::Path;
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

#[cfg(debug_assertions)]
fn merge_dev_manifest(path: &Path, bundled: &str) -> Result<(), AppError> {
    if !path.exists() {
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent)?;
        }
        std::fs::write(path, bundled)?;
        return Ok(());
    }

    let existing_contents = std::fs::read_to_string(path)?;
    let Ok(mut existing) = serde_json::from_str::<Value>(&existing_contents) else {
        // Leave a user-edited or malformed manifest untouched so the IDE can
        // continue to report it as an isolated extension validation error.
        return Ok(());
    };
    let bundled: Value = serde_json::from_str(bundled).map_err(|error| {
        AppError::from(format!("Bundled extension manifest is invalid: {error}"))
    })?;

    if existing.get("id") != bundled.get("id") {
        return Ok(());
    }

    let Some(existing_themes) = existing
        .get_mut("contributes")
        .and_then(Value::as_object_mut)
        .and_then(|contributes| contributes.get_mut("themes"))
        .and_then(Value::as_array_mut)
    else {
        return Ok(());
    };
    let Some(bundled_themes) = bundled
        .get("contributes")
        .and_then(Value::as_object)
        .and_then(|contributes| contributes.get("themes"))
        .and_then(Value::as_array)
    else {
        return Ok(());
    };

    let mut changed = false;
    for theme in bundled_themes {
        let Some(theme_id) = theme.get("id") else {
            continue;
        };
        if !existing_themes
            .iter()
            .any(|existing_theme| existing_theme.get("id") == Some(theme_id))
        {
            existing_themes.push(theme.clone());
            changed = true;
        }
    }

    if changed {
        let serialized = serde_json::to_string_pretty(&existing).map_err(|error| {
            AppError::from(format!("Failed to serialize extension manifest: {error}"))
        })?;
        std::fs::write(path, format!("{serialized}\n"))?;
    }
    Ok(())
}

/// Adds top-level sections that a newer bundled theme introduced (such as
/// `chrome`) to an installed copy. Values already present stay untouched.
#[cfg(debug_assertions)]
fn merge_dev_theme(path: &Path, bundled: &str) -> Result<(), AppError> {
    let existing_contents = std::fs::read_to_string(path)?;
    let Ok(Value::Object(mut existing)) = serde_json::from_str::<Value>(&existing_contents) else {
        return Ok(());
    };
    let bundled: Value = serde_json::from_str(bundled)
        .map_err(|error| AppError::from(format!("Bundled theme is invalid: {error}")))?;
    let Some(bundled) = bundled.as_object() else {
        return Ok(());
    };
    let mut changed = false;
    for (key, value) in bundled {
        if !existing.contains_key(key) {
            existing.insert(key.clone(), value.clone());
            changed = true;
        }
    }
    if changed {
        let serialized = serde_json::to_string_pretty(&Value::Object(existing))
            .map_err(|error| AppError::from(format!("Failed to serialize theme: {error}")))?;
        std::fs::write(path, format!("{serialized}\n"))?;
    }
    Ok(())
}

/// Installs the bundled theme extension into the native global extension root
/// when running a Tauri development build. This is intentionally unavailable
/// in release builds. Missing bundled files are restored at application
/// startup, an existing matching manifest receives only newly bundled theme
/// contributions, and installed themes gain only newly bundled sections;
/// other installed content is left untouched.
#[cfg(debug_assertions)]
pub fn install_dev_extensions() -> Result<(), AppError> {
    let extension_root = extensions_root()?.join("bridge.core.themes");
    for (relative_path, contents) in DEV_EXTENSION_FILES {
        let path = extension_root.join(relative_path);
        if *relative_path == "manifest.json" {
            merge_dev_manifest(&path, contents)?;
            continue;
        }
        if path.exists() {
            if relative_path.starts_with("themes/") {
                merge_dev_theme(&path, contents)?;
            }
            continue;
        }
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent)?;
        }
        std::fs::write(path, contents)?;
    }
    Ok(())
}

#[cfg(all(test, debug_assertions))]
mod tests {
    use super::*;

    #[test]
    fn installed_themes_gain_new_sections_without_losing_edits() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("theme.json");
        std::fs::write(&path, r##"{"mode":"dark","ui":{"primary":"#123456"}}"##).unwrap();
        let bundled =
            r##"{"mode":"dark","ui":{"primary":"#ef6f6c"},"chrome":{"glow":"#ef6f6c38"}}"##;

        merge_dev_theme(&path, bundled).unwrap();

        let merged: Value = serde_json::from_str(&std::fs::read_to_string(&path).unwrap()).unwrap();
        assert_eq!(merged["ui"]["primary"], "#123456");
        assert_eq!(merged["chrome"]["glow"], "#ef6f6c38");
    }
}
