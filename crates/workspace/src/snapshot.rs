use std::collections::BTreeMap;
use std::sync::Arc;

use camino::{Utf8Path, Utf8PathBuf};
use salp_fs::{PathKey, PathMapExt};
use salp_syntax::Revision;

/// Immutable authored contents shared by snapshot consumers.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SourceContent {
    Text(Revision),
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

impl From<SourceContent> for salp_fs::SharedSource {
    fn from(source: SourceContent) -> Self {
        match source {
            SourceContent::Text(text) => Self::Text(text.materialize_arc().clone()),
            SourceContent::Binary(bytes) => Self::Binary(bytes),
        }
    }
}

impl From<salp_fs::SharedSource> for SourceContent {
    fn from(source: salp_fs::SharedSource) -> Self {
        match source {
            salp_fs::SharedSource::Text(text) => Self::Text(text.into()),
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
    pub(crate) saved: Arc<crate::saved_sources::SavedSources>,
    pub(crate) overlays: Option<Arc<BTreeMap<PathKey, SourceContent>>>,
}

impl SourceSnapshot {
    pub fn new(revision: u64, sources: BTreeMap<PathKey, SourceContent>) -> Self {
        Self {
            revision,
            saved: Arc::new(crate::saved_sources::SavedSources::frozen(sources)),
            overlays: None,
        }
    }

    pub fn source(&self, path: &Utf8Path) -> Option<&str> {
        self.content(path)?.text()
    }

    pub fn content(&self, path: &Utf8Path) -> Option<&SourceContent> {
        self.overlays
            .as_ref()
            .and_then(|lane| lane.get_path(path))
            .or_else(|| self.saved.get_path(path))
    }

    pub fn bytes(&self, path: &Utf8Path) -> Option<&[u8]> {
        self.content(path).map(SourceContent::bytes)
    }

    pub fn is_empty(&self) -> bool {
        self.saved.is_empty() && self.overlays.as_ref().is_none_or(|o| o.is_empty())
    }

    pub fn len(&self) -> usize {
        self.saved.len()
            + self.overlays.as_ref().map_or(0, |lane| {
                lane.keys()
                    .filter(|key| !self.saved.contains_path(key))
                    .count()
            })
    }

    /// Merge the sorted lanes while walking them. An overlay wins on equal
    /// paths. Point lookups never walk or copy either map.
    pub fn entries(&self) -> impl Iterator<Item = (&PathKey, &SourceContent)> {
        let mut saved = self.saved.iter().peekable();
        let mut edits = self.overlays.iter().flat_map(|lane| lane.iter()).peekable();
        std::iter::from_fn(move || match (saved.peek(), edits.peek()) {
            (Some((a, _)), Some((b, _))) if a == b => {
                saved.next();
                edits.next()
            }
            (Some((a, _)), Some((b, _))) if a > b => edits.next(),
            (Some(_), _) => saved.next(),
            _ => edits.next(),
        })
    }
}

impl salp_fs::SourceLookup for SourceSnapshot {
    fn paths(&self) -> Vec<Utf8PathBuf> {
        self.entries().map(|(key, _)| key.to_path_buf()).collect()
    }

    fn bytes(&self, path: &Utf8Path) -> Option<&[u8]> {
        self.bytes(path)
    }
}
