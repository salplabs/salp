use salp_revision::Revision;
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

    /// A copy for callers that own an `Arc<str>`.
    pub fn shared_text(&self) -> Option<Arc<str>> {
        match self {
            Self::Text(source) => Some(source.to_arc()),
            Self::Binary(_) => None,
        }
    }

    pub fn bytes(&self) -> &[u8] {
        match self {
            Self::Text(source) => source.as_bytes(),
            Self::Binary(bytes) => bytes,
        }
    }

    /// Whether both share one allocation.
    pub fn same(&self, other: &Self) -> bool {
        match (self, other) {
            (Self::Text(a), Self::Text(b)) => a.same(b),
            (Self::Binary(a), Self::Binary(b)) => Arc::ptr_eq(a, b),
            _ => false,
        }
    }

    /// The bytes for a caller that owns an `Arc<[u8]>`: shared when binary,
    /// a copy of text.
    pub fn shared_bytes(&self) -> Arc<[u8]> {
        match self {
            Self::Text(source) => Arc::from(source.as_bytes()),
            Self::Binary(bytes) => Arc::clone(bytes),
        }
    }
}

impl std::ops::Deref for SharedSource {
    type Target = [u8];

    fn deref(&self) -> &[u8] {
        self.bytes()
    }
}

impl AsRef<[u8]> for SharedSource {
    fn as_ref(&self) -> &[u8] {
        self.bytes()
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
