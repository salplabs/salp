use std::sync::Arc;

use crate::saved_sources::SourcePages;
use camino::{Utf8Path, Utf8PathBuf};
pub use salp_fs::SharedSource as SourceContent;
use salp_fs::{canonical_path_str, PathKey, PathStr};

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
    pub(crate) saved: Arc<SourcePages>,
    pub(crate) overlays: Option<Arc<SourcePages>>,
}

impl SourceSnapshot {
    /// Build directly from entries in strictly increasing [`PathKey`] order.
    /// Callers holding an ordered inventory need no intermediate map.
    pub fn from_sorted(
        revision: u64,
        entries: impl Iterator<Item = (PathKey, SourceContent)>,
    ) -> Self {
        let saved = SourcePages::from_sorted(entries);
        assert!(
            saved.iter().map(|(key, _)| key).is_sorted_by(|a, b| a < b),
            "snapshot paths must be unique and in PathKey order"
        );
        Self {
            revision,
            saved: Arc::new(saved),
            overlays: None,
        }
    }

    pub fn source(&self, path: &Utf8Path) -> Option<&str> {
        self.content(path)?.text()
    }

    pub fn content(&self, path: &Utf8Path) -> Option<&SourceContent> {
        let path = canonical_path_str(path.as_str());
        let key = PathStr::new(&path);
        self.overlays
            .as_ref()
            .and_then(|lane| lane.get(key))
            .or_else(|| self.saved.get(key))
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
                lane.iter()
                    .filter(|(key, _)| self.saved.get(key.as_path_str()).is_none())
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
