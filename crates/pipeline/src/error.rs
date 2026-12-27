//! Leaf build failures raised by pipeline implementations (`salp_std`).

use miette::Diagnostic;
use salp_fs::FsError;
use thiserror::Error;

/// Errors produced by loaders, transformers, and other pipeline hooks.
///
/// The build engine wraps these into its fuller [`salp_project::BuildError`]
/// surface (config, discovery, commit, collision, …).
#[derive(Debug, Error, Diagnostic)]
pub enum PipelineError {
    #[error("Salp build cancelled")]
    Cancelled,
    #[error(transparent)]
    Fs(#[from] FsError),
    /// Pretty diagnostic (including script errors with source spans).
    #[error(transparent)]
    #[diagnostic(transparent)]
    Diagnostic(#[diagnostic(transparent)] Box<dyn Diagnostic + Send + Sync>),
    #[error("{0}")]
    Other(String),
}

impl PipelineError {
    pub fn other(message: impl Into<String>) -> Self {
        Self::Other(message.into())
    }
}

impl From<crate::PluginError> for PipelineError {
    fn from(error: crate::PluginError) -> Self {
        Self::other(error.to_string())
    }
}
