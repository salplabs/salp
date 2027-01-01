//! Project-relative path normalization shared by filesystem handlers.

use std::path::{Component, Path, PathBuf};

use camino::{Utf8Path, Utf8PathBuf};
use salp_fs::normalize_slashes;
use salp_protocol::{ErrorCode, HostError};

pub(crate) fn normalize_relative(relative: &str) -> Result<Utf8PathBuf, HostError> {
    let relative = normalize_slashes(relative);
    if salp_fs::has_root_or_prefix(Path::new(&relative)) {
        return Err(HostError::new(
            ErrorCode::InvalidInput,
            format!("absolute paths are not allowed: {relative}"),
        ));
    }

    let mut normalized = PathBuf::new();
    for component in Path::new(&relative).components() {
        match component {
            Component::Normal(part) if !salp_fs::has_root_or_prefix(Path::new(part)) => {
                normalized.push(part)
            }
            Component::CurDir => {}
            Component::ParentDir => {
                if !normalized.pop() {
                    return Err(HostError::new(
                        ErrorCode::InvalidInput,
                        format!("path escapes project root: {relative}"),
                    ));
                }
            }
            Component::RootDir | Component::Prefix(_) | Component::Normal(_) => {
                return Err(HostError::new(
                    ErrorCode::InvalidInput,
                    format!("invalid path component in `{relative}`"),
                ));
            }
        }
    }

    Utf8PathBuf::from_path_buf(normalized)
        .map(salp_fs::project_path)
        .map_err(|path| {
            HostError::new(
                ErrorCode::InvalidInput,
                format!("path is not valid UTF-8: {}", path.display()),
            )
        })
}

/// `path` in the project, to read or remove what is there. Use [`project_target`]
/// to write to it.
pub fn project_relative(root_path: &str, path: &str) -> Result<Utf8PathBuf, HostError> {
    let relative = normalize_relative(path)?;
    confine_under_root(Path::new(root_path), &relative, false)?;
    Ok(relative)
}

/// `path` in the project, to write to. A link whose target doesn't exist counts
/// as missing, but writing makes the target, which may be outside of the project.
pub fn project_target(root_path: &str, path: &str) -> Result<Utf8PathBuf, HostError> {
    let relative = normalize_relative(path)?;
    confine_under_root(Path::new(root_path), &relative, true)?;
    Ok(relative)
}

fn confine_under_root(root: &Path, relative: &Utf8Path, writes: bool) -> Result<(), HostError> {
    // Virtual / in-memory hosts (e.g. MemFs contract tests) use non-OS roots.
    // Lexical confinement still rejects `..` escapes via [`normalize_relative`].
    let Ok(root_canon) = root.canonicalize() else {
        return Ok(());
    };

    let components: Vec<_> = relative.as_std_path().components().collect();
    let mut current = root_canon.clone();
    for (index, component) in components.iter().enumerate() {
        let Component::Normal(part) = component else {
            continue;
        };
        let next = current.join(part);
        if next.exists() {
            let canon = next.canonicalize().map_err(|error| {
                HostError::new(
                    ErrorCode::InvalidInput,
                    format!("failed to resolve `{relative}`: {error}"),
                )
            })?;
            if !canon.starts_with(&root_canon) {
                return Err(HostError::new(
                    ErrorCode::PermissionDenied,
                    format!("path escapes project root: {relative}"),
                ));
            }
            current = canon;
            continue;
        }
        if writes && next.is_symlink() {
            return Err(HostError::new(
                ErrorCode::PermissionDenied,
                format!(
                    "refusing to write `{relative}` through a link whose target does not exist"
                ),
            ));
        }

        for remaining in &components[index..] {
            if let Component::Normal(name) = remaining {
                current.push(name);
            }
        }
        break;
    }

    if !current.starts_with(&root_canon) {
        return Err(HostError::new(
            ErrorCode::PermissionDenied,
            format!("path escapes project root: {relative}"),
        ));
    }
    Ok(())
}

#[cfg(all(test, windows))]
#[test]
fn rooted_and_drive_relative_names_cannot_replace_the_project_root() {
    for path in [
        r"\outside",
        "/outside",
        "C:outside",
        "C:/outside",
        "./C:outside",
        "BP/C:outside",
    ] {
        assert!(normalize_relative(path).is_err(), "{path}");
    }
}
