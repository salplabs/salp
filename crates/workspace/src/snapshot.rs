use std::collections::BTreeMap;
use std::sync::Arc;

use crate::SourceMap;
use camino::{Utf8Path, Utf8PathBuf};
use salp_fs::PathKey;

/// Immutable authored contents shared by snapshot consumers.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SourceContent {
    Text(Arc<str>),
    Binary(Arc<[u8]>),
}

impl SourceContent {
    pub fn text(&self) -> Option<&str> {
        match self {
            Self::Text(source) => Some(source),
            Self::Binary(_) => None,
        }
    }

    /// Clone the shared text allocation for retained query inputs.
    pub fn shared_text(&self) -> Option<Arc<str>> {
        match self {
            Self::Text(source) => Some(Arc::clone(source)),
            Self::Binary(_) => None,
        }
    }

    pub fn bytes(&self) -> &[u8] {
        match self {
            Self::Text(source) => source.as_bytes(),
            Self::Binary(bytes) => bytes,
        }
    }

    /// The bytes as a shared allocation: binary content is shared, text that
    /// happened to decode is copied.
    pub fn shared_bytes(&self) -> Arc<[u8]> {
        match self {
            Self::Text(source) => Arc::from(source.as_bytes()),
            Self::Binary(bytes) => Arc::clone(bytes),
        }
    }
}

impl From<SourceContent> for salp_fs::SharedSource {
    fn from(source: SourceContent) -> Self {
        match source {
            SourceContent::Text(text) => Self::Text(text),
            SourceContent::Binary(bytes) => Self::Binary(bytes),
        }
    }
}

impl From<salp_fs::SharedSource> for SourceContent {
    fn from(source: salp_fs::SharedSource) -> Self {
        match source {
            salp_fs::SharedSource::Text(text) => Self::Text(text),
            salp_fs::SharedSource::Binary(bytes) => Self::Binary(bytes),
        }
    }
}

impl From<Arc<[u8]>> for SourceContent {
    fn from(bytes: Arc<[u8]>) -> Self {
        match std::str::from_utf8(&bytes) {
            Ok(source) => Self::Text(source.into()),
            Err(_) => Self::Binary(bytes),
        }
    }
}

impl From<Vec<u8>> for SourceContent {
    fn from(bytes: Vec<u8>) -> Self {
        match String::from_utf8(bytes) {
            Ok(source) => Self::Text(source.into()),
            Err(error) => Self::Binary(error.into_bytes().into()),
        }
    }
}

impl From<&str> for SourceContent {
    fn from(source: &str) -> Self {
        Self::Text(source.into())
    }
}

impl From<String> for SourceContent {
    fn from(source: String) -> Self {
        Self::Text(source.into())
    }
}

/// A change to the shared project snapshot. Build-specific graph changes are
/// handled by `salp_project`; these changes describe the state consumed by
/// lint, LSP, and other cache-backed tooling.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ProjectChange {
    Upsert {
        path: Utf8PathBuf,
        source: SourceContent,
    },
    Remove(Utf8PathBuf),
    Directory(Utf8PathBuf),
    EditorOverlay {
        path: Utf8PathBuf,
        source: SourceContent,
    },
    EditorOverlayRemoval(Utf8PathBuf),
}

impl ProjectChange {
    pub fn path(&self) -> &Utf8Path {
        match self {
            Self::Upsert { path, .. }
            | Self::Remove(path)
            | Self::Directory(path)
            | Self::EditorOverlay { path, .. }
            | Self::EditorOverlayRemoval(path) => path,
        }
    }
}

/// Immutable effective contents captured for build, language, or search requests.
///
/// The source map is shared via [`Arc`] so cloning an existing snapshot or
/// capturing an unoverlaid saved snapshot is O(1).
#[derive(Debug, Clone)]
pub struct SourceSnapshot {
    pub revision: u64,
    sources: Arc<SourceMap>,
}

impl SourceSnapshot {
    pub fn new(revision: u64, sources: BTreeMap<PathKey, SourceContent>) -> Self {
        Self::from_shared(
            revision,
            Arc::new(SourceMap::frozen(sources.into_iter().collect())),
        )
    }

    /// Build a one-shot snapshot without constructing an intermediate tree.
    /// Later entries win for a duplicate key, as for BTreeMap collection.
    pub fn from_entries(
        revision: u64,
        entries: impl Iterator<Item = (PathKey, SourceContent)>,
    ) -> Self {
        let mut rows = entries.collect::<Vec<_>>();
        if !rows.windows(2).all(|pair| pair[0].0 < pair[1].0) {
            rows.sort_by(|a, b| a.0.cmp(&b.0));
            rows.dedup_by(|later, earlier| {
                if later.0 != earlier.0 {
                    return false;
                }
                std::mem::swap(later, earlier);
                true
            });
        }
        Self::from_shared(revision, Arc::new(SourceMap::frozen(rows)))
    }

    pub(crate) fn from_shared(revision: u64, sources: Arc<SourceMap>) -> Self {
        Self { revision, sources }
    }

    pub fn source(&self, path: &Utf8Path) -> Option<&str> {
        self.sources.get_path(path).and_then(SourceContent::text)
    }

    pub fn content(&self, path: &Utf8Path) -> Option<&SourceContent> {
        self.sources.get_path(path)
    }

    pub fn bytes(&self, path: &Utf8Path) -> Option<&[u8]> {
        self.sources.get_path(path).map(SourceContent::bytes)
    }

    pub fn sources(&self) -> &SourceMap {
        &self.sources
    }
}

impl salp_fs::SourceLookup for SourceSnapshot {
    fn paths(&self) -> Vec<Utf8PathBuf> {
        self.sources.keys().map(|key| key.to_path_buf()).collect()
    }

    fn bytes(&self, path: &Utf8Path) -> Option<&[u8]> {
        self.bytes(path)
    }
}
