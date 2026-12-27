//! Failures retained by pure load and transform queries.

use miette::Diagnostic;
use salp_pipeline::BuiltinLoadError;
use std::{
    hash::{Hash, Hasher},
    sync::Arc,
};
use thiserror::Error;

/// A failed pure query is distinct from a load that requires host effects.
/// Native load diagnostics are retained intact, including source, labels and help.
#[derive(Debug, Clone, Error, Diagnostic)]
pub enum BuildQueryError {
    #[error("{0}")]
    Message(String),
    #[error("{path}: {source}")]
    #[diagnostic(forward(source))]
    Load {
        path: String,
        loader: String,
        #[source]
        source: Arc<BuiltinLoadError>,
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
            source: Arc::new(source),
        }
    }
}

// Native diagnostic types intentionally do not implement value equality. A
// recomputed failure conservatively counts as changed; clones of a retained
// query result share the same diagnostic identity. Never discard new source or
// span metadata merely because two errors have the same display message.
impl PartialEq for BuildQueryError {
    fn eq(&self, other: &Self) -> bool {
        match (self, other) {
            (Self::Message(left), Self::Message(right)) => left == right,
            (
                Self::Load {
                    path: left_path,
                    loader: left_loader,
                    source: left,
                },
                Self::Load {
                    path: right_path,
                    loader: right_loader,
                    source: right,
                },
            ) => left_path == right_path && left_loader == right_loader && Arc::ptr_eq(left, right),
            _ => false,
        }
    }
}
impl Eq for BuildQueryError {}
impl Hash for BuildQueryError {
    fn hash<H: Hasher>(&self, state: &mut H) {
        std::mem::discriminant(self).hash(state);
        match self {
            Self::Message(message) => message.hash(state),
            Self::Load {
                path,
                loader,
                source,
            } => {
                path.hash(state);
                loader.hash(state);
                Arc::as_ptr(source).hash(state);
            }
        }
    }
}
