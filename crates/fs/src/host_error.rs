//! Filesystem-owned projection onto the shared transport error contract.
use crate::FsError;
use salp_protocol::{ErrorCode, HostError};

/// Classify an observed I/O kind before its human-readable detail is formatted.
pub fn io_error_code(kind: std::io::ErrorKind) -> ErrorCode {
    use std::io::ErrorKind;
    match kind {
        ErrorKind::NotFound => ErrorCode::NotFound,
        ErrorKind::PermissionDenied => ErrorCode::PermissionDenied,
        ErrorKind::InvalidInput
        | ErrorKind::InvalidData
        | ErrorKind::NotADirectory
        | ErrorKind::IsADirectory => ErrorCode::InvalidInput,
        ErrorKind::Interrupted => ErrorCode::Cancelled,
        _ => ErrorCode::Internal,
    }
}

fn host_internal_path_error(path: camino::Utf8PathBuf, verb: &str, message: String) -> HostError {
    HostError::new(
        ErrorCode::Internal,
        format!("failed to {verb} `{path}`: {message}"),
    )
    .with_paths([path.to_string()])
    .with_causes([message])
}

/// Convert a filesystem failure into the transport error contract.
pub fn host_error_from_fs(error: FsError) -> HostError {
    match error {
        FsError::NotFound { path } => {
            HostError::new(ErrorCode::NotFound, format!("path `{path}` not found"))
                .with_paths([path.to_string()])
        }
        FsError::PermissionDenied { path, message } => HostError::new(
            ErrorCode::PermissionDenied,
            format!("permission denied for `{path}`: {message}"),
        )
        .with_paths([path.to_string()])
        .with_causes([message]),
        FsError::TypeMismatch { path } => HostError::new(
            ErrorCode::InvalidInput,
            format!("path `{path}` has the wrong entry kind"),
        )
        .with_paths([path.to_string()]),
        FsError::InvalidUtf8 { path, source } => HostError::new(
            ErrorCode::InvalidInput,
            format!("path `{path}` is not valid UTF-8"),
        )
        .with_paths([path.to_string()])
        .with_causes([source.to_string()]),
        FsError::Read { path, message } => host_internal_path_error(path, "read", message),
        FsError::Write { path, message } => host_internal_path_error(path, "write", message),
        FsError::Remove { path, message } => host_internal_path_error(path, "remove", message),
        FsError::CreateDir { path, message } => {
            host_internal_path_error(path, "create directory", message)
        }
        FsError::ReadDir { path, message } => {
            host_internal_path_error(path, "read directory", message)
        }
        FsError::Io {
            path,
            operation,
            kind,
            message,
        } => HostError::new(
            io_error_code(kind),
            format!("failed to {operation} `{path}`: {message}"),
        )
        .with_paths([path.to_string()])
        .with_causes([message]),
        FsError::Browser {
            path,
            name,
            message,
        } => HostError::new(
            if name == "AbortError" {
                ErrorCode::Cancelled
            } else {
                ErrorCode::Internal
            },
            format!("browser filesystem error `{name}` for `{path}`: {message}"),
        )
        .with_paths([path.to_string()])
        .with_causes([message]),
        FsError::Unsupported { operation } => {
            HostError::new(ErrorCode::Internal, format!("{operation} is unsupported"))
        }
        FsError::Other(message) => HostError::new(ErrorCode::Internal, message),
    }
}

impl From<FsError> for HostError {
    fn from(error: FsError) -> Self {
        host_error_from_fs(error)
    }
}
