//! A source path held once by the database and by the owner that finds the
//! file by it.

use std::borrow::Borrow;
use std::sync::Arc;

/// One pointer per holder. Orders and hashes as its text, so maps keyed by it
/// are searched with a `&str`.
#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub(crate) struct SourcePath(Arc<String>);

impl SourcePath {
    pub fn as_str(&self) -> &str {
        &self.0
    }

    pub fn as_string(&self) -> &String {
        &self.0
    }
}

impl From<String> for SourcePath {
    fn from(path: String) -> Self {
        Self(Arc::new(path))
    }
}

impl Borrow<str> for SourcePath {
    fn borrow(&self) -> &str {
        &self.0
    }
}
