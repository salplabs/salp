use salp_syntax::Revision;
use std::sync::Arc;

/// Immutable authored contents shared by snapshot consumers.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SharedSource {
    Text(Revision),
    Binary(Arc<[u8]>),
}

impl SharedSource {
    pub fn text(&self) -> Option<&str> {
        match self {
            Self::Text(source) => Some(source),
            Self::Binary(_) => None,
        }
    }

    pub fn revision(&self) -> Option<&Revision> {
        match self {
            Self::Text(source) => Some(source),
            Self::Binary(_) => None,
        }
    }

    /// For callers requiring an exact allocation, including legacy host APIs.
    pub fn shared_text(&self) -> Option<Arc<str>> {
        match self {
            Self::Text(source) => Some(source.materialize_arc().clone()),
            Self::Binary(_) => None,
        }
    }

    pub fn bytes(&self) -> &[u8] {
        match self {
            Self::Text(source) => source.as_bytes(),
            Self::Binary(bytes) => bytes,
        }
    }

    /// An exact shared byte allocation for binary consumers.
    pub fn shared_bytes(&self) -> Arc<[u8]> {
        match self {
            Self::Text(source) => source.materialize_arc().clone().into(),
            Self::Binary(bytes) => Arc::clone(bytes),
        }
    }
}

impl From<Arc<[u8]>> for SharedSource {
    fn from(bytes: Arc<[u8]>) -> Self {
        match std::str::from_utf8(&bytes) {
            Ok(source) => Self::Text(source.into()),
            Err(_) => Self::Binary(bytes),
        }
    }
}

impl From<Vec<u8>> for SharedSource {
    fn from(bytes: Vec<u8>) -> Self {
        match String::from_utf8(bytes) {
            Ok(source) => Self::Text(source.into()),
            Err(error) => Self::Binary(error.into_bytes().into()),
        }
    }
}

impl From<&str> for SharedSource {
    fn from(source: &str) -> Self {
        Self::Text(source.into())
    }
}

impl From<String> for SharedSource {
    fn from(source: String) -> Self {
        Self::Text(source.into())
    }
}
