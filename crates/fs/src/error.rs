use camino::{Utf8Path, Utf8PathBuf};
use thiserror::Error;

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
        kind: std::io::ErrorKind,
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
    /// Whether a mutation needs no before-image for `path`, because it has no
    /// file there. The path can also be below a file that is removed first, or
    /// be a folder whose files are removed first.
    pub fn absent_before_write<'a>(
        &self,
        fs: &dyn crate::ProjectFs,
        path: &Utf8Path,
        mut removals: impl Iterator<Item = &'a Utf8Path>,
    ) -> bool {
        use std::io::ErrorKind;
        let is_folder = match self {
            Self::NotFound { .. } => return true,
            Self::Io {
                kind: ErrorKind::NotADirectory,
                ..
            } => false,
            // Windows denies access to a folder that is read as a file.
            Self::Io {
                kind: ErrorKind::IsADirectory,
                ..
            }
            | Self::PermissionDenied { .. }
            | Self::TypeMismatch { .. } => true,
            _ => return false,
        };
        let key = crate::file_mutation::mutation_key(fs);
        let path = key(path);
        removals.any(|removed| {
            let removed = key(removed);
            if is_folder {
                crate::is_below(&removed, &path)
            } else {
                crate::is_below(&path, &removed)
            }
        })
    }

    /// Keep native I/O identity before formatting detail, retaining the
    /// missing-file variant consumed by discovery and optional reads.
    pub fn from_io(path: Utf8PathBuf, operation: &'static str, error: std::io::Error) -> Self {
        match error.kind() {
            std::io::ErrorKind::NotFound => Self::NotFound { path },
            std::io::ErrorKind::PermissionDenied => Self::PermissionDenied {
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
        use std::io::ErrorKind;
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
