use std::io::ErrorKind;

use camino::{Utf8Path, Utf8PathBuf};
use thiserror::Error;

use crate::ProjectFs;

#[derive(Debug, Error)]
pub enum FsError {
    #[error("failed to read `{path}`: {message}")]
    Read { path: Utf8PathBuf, message: String },

    #[error("failed to write `{path}`: {message}")]
    Write { path: Utf8PathBuf, message: String },

    #[error("failed to remove `{path}`: {message}")]
    Remove { path: Utf8PathBuf, message: String },

    #[error("failed to create directory `{path}`: {message}")]
    CreateDir { path: Utf8PathBuf, message: String },

    #[error("failed to read directory `{path}`: {message}")]
    ReadDir { path: Utf8PathBuf, message: String },

    #[error("path `{path}` is not valid UTF-8")]
    InvalidUtf8 {
        path: Utf8PathBuf,
        #[source]
        source: std::str::Utf8Error,
    },

    #[error("path `{path}` not found")]
    NotFound { path: Utf8PathBuf },

    #[error("path `{path}` has the wrong entry kind")]
    TypeMismatch { path: Utf8PathBuf },

    #[error("permission denied for `{path}`: {message}")]
    PermissionDenied { path: Utf8PathBuf, message: String },

    #[error("failed to {operation} `{path}`: {message}")]
    Io {
        path: Utf8PathBuf,
        operation: &'static str,
        kind: ErrorKind,
        message: String,
    },

    #[error("browser filesystem error `{name}` for `{path}`: {message}")]
    Browser {
        path: Utf8PathBuf,
        name: String,
        message: String,
    },

    /// The backend cannot implement this operation; callers may choose a
    /// portable fallback without inspecting human-readable error messages.
    #[error("{operation} is unsupported")]
    Unsupported { operation: &'static str },

    #[error("{0}")]
    Other(String),
}

impl FsError {
    /// Whether a read failed because no file is at `path`. There can be a
    /// folder, or one of its parents can be a file.
    pub async fn means_no_file(&self, fs: &dyn ProjectFs, path: &Utf8Path) -> bool {
        match self {
            Self::NotFound { .. }
            | Self::TypeMismatch { .. }
            | Self::Io {
                kind: ErrorKind::NotADirectory | ErrorKind::IsADirectory,
                ..
            } => true,
            // Windows denies access to a folder that is read as a file.
            Self::PermissionDenied { .. } => fs.is_dir(path).await.unwrap_or(false),
            _ => false,
        }
    }

    /// Whether a mutation needs no before-image for `path`, because it has no
    /// file there. The path can also be below a file that is removed first, or
    /// be a folder whose files are removed first.
    pub async fn absent_before_write<'a>(
        &self,
        fs: &dyn ProjectFs,
        path: &Utf8Path,
        mut removals: impl Iterator<Item = &'a Utf8Path>,
    ) -> bool {
        let (below_file, is_folder) = match self {
            Self::NotFound { .. } => return true,
            Self::Io {
                kind: ErrorKind::NotADirectory,
                ..
            } => (true, false),
            Self::Io {
                kind: ErrorKind::IsADirectory,
                ..
            } => (false, true),
            // Browsers report both like this.
            Self::TypeMismatch { .. } => (true, true),
            // Windows denies access to a folder that is read as a file.
            Self::PermissionDenied { .. } => (false, fs.is_dir(path).await.unwrap_or(false)),
            _ => return false,
        };
        let key = crate::file_mutation::mutation_key(fs);
        let path = key(path);
        removals.any(|removed| {
            let removed = key(removed);
            (below_file && crate::is_below(&path, &removed))
                || (is_folder && crate::is_below(&removed, &path))
        })
    }

    /// Keep native I/O identity before formatting detail, retaining the
    /// missing-file variant consumed by discovery and optional reads.
    pub fn from_io(path: Utf8PathBuf, operation: &'static str, error: std::io::Error) -> Self {
        match error.kind() {
            ErrorKind::NotFound => Self::NotFound { path },
            ErrorKind::PermissionDenied => Self::PermissionDenied {
                path,
                message: error.to_string(),
            },
            kind => Self::Io {
                path,
                operation,
                kind,
                message: error.to_string(),
            },
        }
    }

    /// Preserve DOM exception kinds before formatting their human-readable detail.
    pub fn from_dom_exception(path: Utf8PathBuf, name: &str, message: String) -> Self {
        match name {
            "NotFoundError" => Self::NotFound { path },
            "TypeMismatchError" => Self::TypeMismatch { path },
            "NotAllowedError" | "SecurityError" => Self::PermissionDenied { path, message },
            _ => Self::Browser {
                path,
                name: name.to_owned(),
                message,
            },
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn native_io_kinds_survive_without_message_classification() {
        use salp_protocol::{ErrorCode, HostError};
        for (kind, expected) in [
            (ErrorKind::NotFound, ErrorCode::NotFound),
            (ErrorKind::PermissionDenied, ErrorCode::PermissionDenied),
            (ErrorKind::NotADirectory, ErrorCode::InvalidInput),
            (ErrorKind::InvalidData, ErrorCode::InvalidInput),
            (ErrorKind::Interrupted, ErrorCode::Cancelled),
            (ErrorKind::Other, ErrorCode::Internal),
        ] {
            let error = FsError::from_io(
                "pack/file.json".into(),
                "read",
                std::io::Error::new(kind, "opaque localized detail"),
            );
            let projected: HostError = error.into();
            assert_eq!(projected.code, expected);
            assert_eq!(projected.paths, ["pack/file.json"]);
            if kind != ErrorKind::NotFound {
                assert_eq!(projected.causes, ["opaque localized detail"]);
            }
        }
    }

    #[tokio::test]
    async fn only_paths_without_a_file_are_absent_before_a_batch() {
        use crate::MemFs;
        let fs = MemFs::with_files([("pack/folder/a", "a"), ("pack/file", "b")]);
        let [folder, file] = ["pack/folder", "pack/file"].map(Utf8Path::new);
        let io = |path: &Utf8Path, kind: ErrorKind| {
            FsError::from_io(path.into(), "read", std::io::Error::new(kind, "detail"))
        };
        let mismatch = |path: &Utf8Path| FsError::TypeMismatch { path: path.into() };
        let inside = &folder.join("a");
        let below = &file.join("x");
        for (error, path, removed, absent) in [
            (io(folder, ErrorKind::IsADirectory), folder, inside, true),
            (io(folder, ErrorKind::IsADirectory), folder, below, false),
            (
                io(below, ErrorKind::NotADirectory),
                below,
                &file.into(),
                true,
            ),
            (io(below, ErrorKind::NotADirectory), below, inside, false),
            // Browsers use one error for both.
            (mismatch(folder), folder, inside, true),
            (mismatch(below), below, &file.into(), true),
            (mismatch(below), below, inside, false),
            // Windows reports a folder like this, but also a locked file.
            (
                io(folder, ErrorKind::PermissionDenied),
                folder,
                inside,
                true,
            ),
            (io(file, ErrorKind::PermissionDenied), file, below, false),
        ] {
            let removals = std::iter::once(removed.as_path());
            let found = error.absent_before_write(&fs, path, removals).await;
            assert_eq!(found, absent, "{error}, after removing {removed}");
        }
    }

    #[test]
    fn browser_error_kinds_do_not_depend_on_messages() {
        let error =
            |name| FsError::from_dom_exception("file.json".into(), name, "localized detail".into());
        assert!(matches!(error("NotFoundError"), FsError::NotFound { .. }));
        assert!(matches!(
            error("TypeMismatchError"),
            FsError::TypeMismatch { .. }
        ));
        assert!(matches!(
            error("NotAllowedError"),
            FsError::PermissionDenied { .. }
        ));
        assert!(matches!(
            error("SecurityError"),
            FsError::PermissionDenied { .. }
        ));
        use salp_protocol::{ErrorCode, HostError};
        for (name, expected) in [
            ("AbortError", ErrorCode::Cancelled),
            ("UnknownError", ErrorCode::Internal),
            ("", ErrorCode::Internal),
        ] {
            let projected: HostError = error(name).into();
            assert_eq!(projected.code, expected);
            assert_eq!(projected.paths, ["file.json"]);
            assert_eq!(projected.causes, ["localized detail"]);
            assert!(projected.message.contains(name));
        }
    }
}
