//! Failures of pure loads.

use miette::Diagnostic;
use salp_pipeline::BuiltinLoadError;
use thiserror::Error;

/// A failed pure load is distinct from a load that requires host effects.
/// Native load diagnostics are retained intact, including source, labels and help.
#[derive(Debug, Error, Diagnostic)]
pub enum BuildQueryError {
    #[error("{0}")]
    Message(String),
    #[error("{path}: {source}")]
    #[diagnostic(forward(source))]
    Load {
        path: String,
        loader: String,
        #[source]
        source: Box<BuiltinLoadError>,
    },
}

impl BuildQueryError {
    pub fn message(message: impl Into<String>) -> Self {
        Self::Message(message.into())
    }

    pub fn load(
        path: impl Into<String>,
        loader: impl Into<String>,
        source: BuiltinLoadError,
    ) -> Self {
        Self::Load {
            path: path.into(),
            loader: loader.into(),
            source: Box::new(source),
        }
    }
}
