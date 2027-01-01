use std::collections::BTreeMap;
use std::sync::Arc;

use crate::saved_sources::SourcePages;
use camino::{Utf8Path, Utf8PathBuf};
pub use salp_fs::SharedSource as SourceContent;
use salp_fs::{canonical_path_str, PathKey, PathStr};

/// The saved files and overlays that a build, language or search request reads.
///
/// Cloning is O(1), and changes to one copy don't affect the others.
#[derive(Debug, Clone, Default)]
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

    pub fn saved(&self, path: &Utf8Path) -> Option<&SourceContent> {
        self.saved.get_path(path)
    }

    pub fn overlay(&self, path: &Utf8Path) -> Option<&SourceContent> {
        self.overlays.as_ref()?.get_path(path)
    }

    pub fn has_overlays(&self) -> bool {
        self.overlays.is_some()
    }

    pub fn overlays(&self) -> impl Iterator<Item = (&PathStr, &SourceContent)> {
        self.overlays.iter().flat_map(|pages| pages.iter())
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
        self.saved.is_empty() && !self.has_overlays()
    }

    pub fn len(&self) -> usize {
        self.saved.len()
            + self.overlays.as_ref().map_or(0, |lane| {
                lane.iter()
                    .filter(|(key, _)| self.saved.get(key).is_none())
                    .count()
            })
    }

    /// Merge the sorted lanes while walking them. An overlay wins on equal
    /// paths. Point lookups never walk or copy either map.
    pub fn entries(&self) -> impl Iterator<Item = (&PathStr, &SourceContent)> {
        let mut saved = self.saved.iter().peekable();
        let mut edits = self.overlays().peekable();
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

    /// Set or remove the saved source of one file. This changes neither its
    /// overlay nor `revision`.
    pub fn set_saved(&mut self, key: &PathKey, source: Option<SourceContent>) {
        SourcePages::set(&mut self.saved, key.as_path_str(), source);
    }

    /// Remove all saved sources before a new discovery and keep the overlays.
    pub fn clear_saved(&mut self) {
        self.saved = Arc::default();
        self.revision += 1;
    }

    /// Replace all saved sources after a discovery and return the changed
    /// paths. A removed file with an overlay isn't returned, because the
    /// overlay stays in use until it is closed.
    pub fn replace_saved(&mut self, next: BTreeMap<PathKey, SourceContent>) -> Vec<Utf8PathBuf> {
        let mut changes = Vec::new();
        let mut previous = self.saved.iter().peekable();
        for (path, source) in next {
            while let Some((old, _)) = previous.next_if(|(old, _)| *old < path.as_path_str()) {
                changes.push((PathKey::new(old.as_str()), None));
            }
            let held = previous.next_if(|(old, _)| *old == path.as_path_str());
            if held.is_none_or(|(_, held)| held != &source) {
                changes.push((path, Some(source)));
            }
        }
        changes.extend(previous.map(|(key, _)| (PathKey::new(key.as_str()), None)));
        let mut changed = Vec::with_capacity(changes.len());
        for (path, source) in changes {
            let hidden_removal = source.is_none() && self.overlay(&path).is_some();
            self.write_saved(&path, source);
            if !hidden_removal {
                changed.push(path.into_path_buf());
            }
        }
        self.revision += u64::from(!changed.is_empty());
        changed
    }

    fn write_saved(&mut self, path: &PathKey, source: Option<SourceContent>) {
        let source = source.map(|source| {
            self.overlay(path)
                .filter(|held| *held == &source)
                .cloned()
                .unwrap_or(source)
        });
        SourcePages::set(&mut self.saved, path.as_path_str(), source);
    }

    /// Set or remove the overlay of one file. The caller updates `revision`,
    /// once for a whole batch.
    pub fn set_overlay(&mut self, path: &PathKey, source: Option<SourceContent>) {
        let key = path.as_path_str();
        if let Some(source) = source {
            let source = self
                .saved
                .get(key)
                .filter(|held| *held == &source)
                .cloned()
                .unwrap_or(source);
            SourcePages::set(self.overlays.get_or_insert_default(), key, Some(source));
        } else if let Some(edits) = &mut self.overlays {
            SourcePages::set(edits, key, None);
            if edits.is_empty() {
                self.overlays = None;
            }
        }
    }
}

impl salp_fs::SourceLookup for SourceSnapshot {
    fn paths(&self) -> Vec<Utf8PathBuf> {
        self.entries().map(|(key, _)| key.as_str().into()).collect()
    }

    fn bytes(&self, path: &Utf8Path) -> Option<&[u8]> {
        self.bytes(path)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn changes_branch_without_copying_equal_sources_or_losing_hidden_saves() {
        let path = Utf8Path::new("BP/a.json");
        let original = SourceContent::from("first");
        let mut view =
            SourceSnapshot::from_sorted(7, [(PathKey::from(path), original.clone())].into_iter());
        let before = view.clone();
        let key = PathKey::from(path);
        view.set_overlay(&key, Some("first".into()));
        view.set_saved(&key, Some("second".into()));
        assert!(view.overlay(path).unwrap().same(&original));
        assert_eq!(view.saved(path).unwrap().text(), Some("second"));
        let open = view.clone();
        assert!(view.replace_saved(BTreeMap::new()).is_empty());
        assert_eq!(view.revision, 7);
        view.set_overlay(&key, None);
        assert!(view.is_empty());
        assert!(before.content(path).unwrap().same(&original));
        assert!(before.overlay(path).is_none());
        assert_eq!(open.saved(path).unwrap().text(), Some("second"));
    }

    #[test]
    fn edits_split_and_join_pages_without_changing_earlier_readers() {
        let path = |i| Utf8PathBuf::from(format!("BP/{i:04}"));
        let mut view = SourceSnapshot::default();
        for i in 0..600 {
            let key = PathKey::from(path(i * 193 % 600));
            view.set_overlay(&key, Some(i.to_string().into()));
        }
        let before = view.clone();
        for i in 0..590 {
            view.set_overlay(&PathKey::from(path(i)), None);
        }
        assert_eq!(view.len(), 10);
        assert!(view.entries().eq(before.entries().skip(590)));
        assert_eq!(before.len(), 600);
        for i in 0..600 {
            let key = path(i * 193 % 600);
            assert_eq!(before.source(&key), Some(i.to_string().as_str()));
        }
    }
}
