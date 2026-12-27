//! Serializable command errors for the desktop IPC surface.

use salp_protocol::{ErrorCode, HostError};
use serde::Serialize;

/// Error returned from Tauri commands.
///
/// Serialized as [`HostError`] so frontend adapters share one typed reject
/// payload with the browser host.
#[derive(Debug, thiserror::Error)]
#[error("{0}")]
pub struct AppError(HostError);

impl AppError {
    fn internal(message: impl Into<String>) -> Self {
        Self(HostError::new(ErrorCode::Internal, message))
    }

    /// Convert any displayable failure into the IPC error surface.
    ///
    /// Prefer typed [`From`] impls. Untyped display strings are Internal —
    /// they must not be substring-classified into semantic codes.
    pub fn from_display(error: impl std::fmt::Display) -> Self {
        Self::internal(error.to_string())
    }
}

impl From<HostError> for AppError {
    fn from(value: HostError) -> Self {
        Self(value)
    }
}

impl From<String> for AppError {
    fn from(value: String) -> Self {
        Self::internal(value)
    }
}

impl From<&str> for AppError {
    fn from(value: &str) -> Self {
        Self::internal(value)
    }
}

impl From<std::io::Error> for AppError {
    fn from(value: std::io::Error) -> Self {
        Self(HostError::new(
            salp_fs::io_error_code(value.kind()),
            value.to_string(),
        ))
    }
}

impl From<serde_json::Error> for AppError {
    fn from(value: serde_json::Error) -> Self {
        Self(HostError::new(ErrorCode::InvalidInput, value.to_string()))
    }
}

impl<T> From<std::sync::PoisonError<T>> for AppError {
    fn from(value: std::sync::PoisonError<T>) -> Self {
        Self::internal(value.to_string())
    }
}

impl Serialize for AppError {
    fn serialize<S>(&self, serializer: S) -> Result<S::Ok, S::Error>
    where
        S: serde::Serializer,
    {
        self.0.serialize(serializer)
    }
}

impl From<AppError> for salp_protocol::HostError {
    fn from(value: AppError) -> Self {
        value.0
    }
}
