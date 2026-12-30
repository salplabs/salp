//! Saved files and immutable snapshots share sorted pages. A writer copies
//! the page handles and only pages it changes. Metadata never enters a
//! snapshot. It uses the same page and row positions under the owner lock.

use std::sync::Arc;

use camino::Utf8Path;
use salp_fs::{canonical_path_str, is_within, FsMetadata, PathKey, PathStr};

use crate::SourceContent;

type Row = (PathKey, SourceContent);
const PAGE: usize = 128;

/// Canonical paths in separator-first order. Partitioning is invisible to
/// readers, including equality and iteration.
#[derive(Clone, Debug, Default)]
pub struct SourceMap {
    pages: Vec<Arc<Vec<Row>>>,
    len: usize,
}

impl PartialEq for SourceMap {
    fn eq(&self, other: &Self) -> bool {
        self.len == other.len && self.iter().eq(other.iter())
    }
}
impl Eq for SourceMap {}

impl SourceMap {
    // One-shot build snapshots are never mutated. Keep their sorted buffer
    // intact instead of constructing a tree and copying it into pages.
    pub(crate) fn frozen(rows: Vec<Row>) -> Self {
        let len = rows.len();
        if len == 0 {
            return Self::default();
        }
        Self {
            pages: vec![Arc::new(rows)],
            len,
        }
    }

    pub fn len(&self) -> usize {
        self.len
    }
    pub fn is_empty(&self) -> bool {
        self.len == 0
    }

    pub fn iter(&self) -> impl Iterator<Item = (&PathKey, &SourceContent)> {
        self.pages
            .iter()
            .flat_map(|p| p.iter())
            .map(|(key, value)| (key, value))
    }

    pub fn keys(&self) -> impl Iterator<Item = &PathKey> {
        self.iter().map(|(key, _)| key)
    }

    // No directory keys or separator strings are copied into the page index.
    fn page(&self, key: &PathStr) -> usize {
        self.pages
            .partition_point(|p| p.last().unwrap().0.as_path_str() < key)
    }

    // A miss returns the insertion point, including a new last page.
    fn position(&self, key: &PathStr) -> (usize, Result<usize, usize>) {
        let p = self.page(key);
        if let Some(page) = self.pages.get(p) {
            (p, page.binary_search_by(|(k, _)| k.as_path_str().cmp(key)))
        } else {
            (p, Err(0))
        }
    }

    fn locate(&self, key: &PathStr) -> Option<(usize, usize)> {
        let (p, row) = self.position(key);
        Some((p, row.ok()?))
    }

    pub fn get_path(&self, path: &Utf8Path) -> Option<&SourceContent> {
        self.get(PathStr::new(&canonical_path_str(path.as_str())))
    }

    pub(crate) fn get(&self, key: &PathStr) -> Option<&SourceContent> {
        let (p, r) = self.locate(key)?;
        Some(&self.pages[p][r].1)
    }

    pub(crate) fn overlay(&mut self, key: PathKey, value: SourceContent) {
        let (p, row) = self.position(key.as_path_str());
        match row {
            Ok(r) => Arc::make_mut(&mut self.pages[p])[r].1 = value,
            Err(r) => self.insert_at(p, r, (key, value), None),
        }
    }

    fn insert_at(
        &mut self,
        mut p: usize,
        mut r: usize,
        row: Row,
        mut stamps: Option<(&mut Vec<Vec<Stamp>>, Stamp)>,
    ) {
        if p == self.pages.len() {
            if p == 0 || self.pages[p - 1].len() == PAGE {
                self.pages.push(Arc::new(Vec::new()));
                if let Some((rows, _)) = &mut stamps {
                    rows.push(Vec::new());
                }
            } else {
                p -= 1;
                r = self.pages[p].len();
            }
        }
        let page = Arc::make_mut(&mut self.pages[p]);
        if page.len() == PAGE {
            // Ordered discovery can have a trailing config or manifest.
            // Leave a nearly full prefix when inserting just before it.
            let split = if r >= PAGE - 4 { r } else { PAGE / 2 };
            let tail = page.split_off(split);
            self.pages.insert(p + 1, Arc::new(tail));
            if let Some((rows, _)) = &mut stamps {
                let tail = rows[p].split_off(split);
                rows.insert(p + 1, tail);
            }
            if r >= split {
                p += 1;
                r -= split;
            }
        }
        Arc::make_mut(&mut self.pages[p]).insert(r, row);
        if let Some((rows, stamp)) = stamps {
            rows[p].insert(r, stamp);
        }
        self.len += 1;
    }
}

impl std::ops::Index<&PathKey> for SourceMap {
    type Output = SourceContent;
    fn index(&self, key: &PathKey) -> &SourceContent {
        self.get(key.as_path_str()).expect("missing source")
    }
}

type Stamp = Option<SavedMetadata>;

#[derive(Default)]
pub(crate) struct SavedSources {
    pub(crate) map: Arc<SourceMap>,
    stamps: Vec<Vec<Stamp>>,
}

impl SavedSources {
    pub(crate) fn previous(&self, path: &Utf8Path) -> Option<(SourceContent, Option<FsMetadata>)> {
        let (p, r) = self
            .map
            .locate(PathStr::new(&canonical_path_str(path.as_str())))?;
        Some((
            self.map.pages[p][r].1.clone(),
            self.stamps[p][r].as_ref().map(FsMetadata::from),
        ))
    }

    pub(crate) fn set(
        &mut self,
        key: PathKey,
        source: &mut SourceContent,
        metadata: Option<&FsMetadata>,
    ) -> bool {
        let stamp = metadata.map(SavedMetadata::from);
        let (p, row) = self.map.position(key.as_path_str());
        match row {
            Ok(r) => {
                self.stamps[p][r] = stamp;
                let held = &self.map.pages[p][r].1;
                if held == source {
                    *source = held.clone();
                    return false;
                }
                Arc::make_mut(&mut Arc::make_mut(&mut self.map).pages[p])[r].1 = source.clone();
            }
            Err(r) => Arc::make_mut(&mut self.map).insert_at(
                p,
                r,
                (key, source.clone()),
                Some((&mut self.stamps, stamp)),
            ),
        }
        true
    }

    pub(crate) fn remove(&mut self, path: &Utf8Path) -> bool {
        let Some((p, r)) = self
            .map
            .locate(PathStr::new(&canonical_path_str(path.as_str())))
        else {
            return false;
        };
        self.drain(p, r..r + 1);
        true
    }

    fn drain(&mut self, p: usize, range: std::ops::Range<usize>) {
        let map = Arc::make_mut(&mut self.map);
        map.len -= range.len();
        if range.len() == map.pages[p].len() {
            map.pages.remove(p);
            self.stamps.remove(p);
        } else {
            Arc::make_mut(&mut map.pages[p]).drain(range.clone());
            self.stamps[p].drain(range);
        }
    }

    pub(crate) fn clear_scope(&mut self, root: &PathKey, forget: bool) -> bool {
        let before = self.map.len;
        if forget && root.as_str().is_empty() {
            *self = Self::default();
            return before != 0;
        }
        let mut p = self.map.page(root.as_path_str());
        while let Some(page) = self.map.pages.get(p) {
            let start = page.partition_point(|(key, _)| key < root);
            let count =
                page[start..].partition_point(|(key, _)| is_within(key.as_str(), root.as_str()));
            if count == 0 {
                break;
            }
            let full = count == page.len();
            if forget {
                if full {
                    // Drain whole pages together. Only the two boundary
                    // pages can need copying under a retained reader.
                    let end = p + self.map.pages[p..].partition_point(|rows| {
                        is_within(rows.last().unwrap().0.as_str(), root.as_str())
                    });
                    let map = Arc::make_mut(&mut self.map);
                    map.len -= map
                        .pages
                        .drain(p..end)
                        .map(|rows| rows.len())
                        .sum::<usize>();
                    self.stamps.drain(p..end);
                    continue;
                }
                self.drain(p, start..start + count);
            } else {
                for stamp in &mut self.stamps[p][start..start + count] {
                    *stamp = None;
                }
            }
            p += 1;
        }
        self.map.len != before
    }

    pub(crate) fn retain(&mut self, keep: impl Fn(&Utf8Path) -> bool) -> bool {
        let before = self.map.len;
        for p in (0..self.map.pages.len()).rev() {
            let page = &self.map.pages[p];
            let mut selected = [false; PAGE];
            let mut count = 0;
            for (slot, (key, _)) in selected.iter_mut().zip(page.iter()) {
                *slot = keep(key);
                count += usize::from(*slot);
            }
            if count == page.len() {
                continue;
            }
            if count == 0 {
                self.drain(p, 0..page.len());
                continue;
            }
            let map = Arc::make_mut(&mut self.map);
            map.len -= map.pages[p].len() - count;
            let mut rows = selected.iter();
            Arc::make_mut(&mut map.pages[p]).retain(|_| *rows.next().unwrap());
            let mut rows = selected.iter();
            self.stamps[p].retain(|_| *rows.next().unwrap());
        }
        before != self.map.len
    }

    #[cfg(test)]
    pub(crate) fn stamps(&self) -> impl Iterator<Item = bool> + '_ {
        self.stamps.iter().flatten().map(Option::is_some)
    }
}

/// Keep all timestamp bits without the padding of an aligned `Option<u128>`
/// per retained file. Never serialize this native-endian representation.
struct SavedMetadata {
    len: u64,
    modified_ns: Option<[u8; 16]>,
    is_dir: bool,
}

impl From<&FsMetadata> for SavedMetadata {
    fn from(meta: &FsMetadata) -> Self {
        Self {
            len: meta.len,
            modified_ns: meta.modified_ns.map(u128::to_ne_bytes),
            is_dir: meta.is_dir,
        }
    }
}
impl From<&SavedMetadata> for FsMetadata {
    fn from(meta: &SavedMetadata) -> Self {
        Self {
            len: meta.len,
            modified_ns: meta.modified_ns.map(u128::from_ne_bytes),
            is_dir: meta.is_dir,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::SourceSnapshot;
    use std::collections::BTreeMap;

    #[test]
    fn retained_metadata_round_trips_every_timestamp_bit() {
        for modified_ns in [None, Some(0), Some(u128::MAX)] {
            let metadata = FsMetadata {
                is_dir: true,
                len: u64::MAX,
                modified_ns,
            };
            assert_eq!(FsMetadata::from(&SavedMetadata::from(&metadata)), metadata);
        }
        assert!(size_of::<SavedMetadata>() <= size_of::<FsMetadata>());
    }

    #[test]
    fn exact_removal_leaves_children_and_forgetting_detaches_only_boundary_pages() {
        let mut saved = SavedSources::default();
        for path in ["a", "a/b", "a-b"] {
            saved.set(path.into(), &mut "saved".into(), None);
        }
        let prior = saved.map.clone();
        assert!(saved.remove(Utf8Path::new("a")));
        assert!(saved.map.get_path(Utf8Path::new("a/b")).is_some());
        assert!(saved.clear_scope(&PathKey::from("a"), true));
        assert_eq!(saved.map.keys().next().unwrap().as_str(), "a-b");
        assert_eq!(saved.map.len(), 1);
        assert_eq!(prior.len(), 3);
    }

    #[test]
    fn retained_readers_copy_only_the_edited_page() {
        let mut saved = SavedSources::default();
        for i in 0..(PAGE * 12) {
            saved.set(
                PathKey::from(format!("BP/{i:04}")),
                &mut "saved".into(),
                None,
            );
        }
        let held = saved.map.clone();
        let path = Utf8Path::new("BP/0612");
        assert!(saved.set(path.into(), &mut "new".into(), None));
        assert_eq!(held.get_path(path).unwrap().text(), Some("saved"));
        assert_eq!(saved.map.get_path(path).unwrap().text(), Some("new"));
        let changed = |a: &SourceMap, b: &SourceMap| {
            assert_eq!(a.pages.len(), b.pages.len());
            a.pages
                .iter()
                .zip(&b.pages)
                .filter(|(l, r)| !Arc::ptr_eq(l, r))
                .count()
        };
        assert_eq!(changed(&held, &saved.map), 1);
        let mut overlay = (*held).clone();
        overlay.overlay(path.into(), "draft".into());
        assert_eq!(changed(&held, &overlay), 1);
        assert_eq!(overlay.get_path(path).unwrap().text(), Some("draft"));
        assert_eq!(held.get_path(path).unwrap().text(), Some("saved"));
    }

    #[test]
    fn split_remove_and_retain_match_ordered_tree_and_keep_stamps_aligned() {
        let mut saved = SavedSources::default();
        let mut expected = BTreeMap::new();
        // Non-monotone arrivals split pages at different positions.
        for i in 0..4096 {
            let id = (i * 197) % 4096;
            let name = ["é", "é-other", "É", "x"][id % 4];
            let key = PathKey::from(format!("BP/{name}/{id:04}"));
            let meta = FsMetadata {
                len: id as u64,
                modified_ns: Some(u128::MAX - id as u128),
                is_dir: false,
            };
            let mut source = SourceContent::from(id.to_string());
            saved.set(key.clone(), &mut source, Some(&meta));
            expected.insert(key, (source, Some(meta)));
        }
        let before = saved.map.clone();
        let verify =
            |saved: &SavedSources,
             expected: &BTreeMap<PathKey, (SourceContent, Option<FsMetadata>)>| {
                assert_eq!(saved.map.len(), expected.len());
                assert_eq!(saved.stamps().count(), expected.len());
                assert!(saved.map.keys().eq(expected.keys()));
                for (key, row) in expected {
                    assert_eq!(saved.previous(key).as_ref(), Some(row));
                }
                for (page, stamps) in saved.map.pages.iter().zip(&saved.stamps) {
                    assert!((1..=PAGE).contains(&page.len()));
                    assert_eq!(page.len(), stamps.len());
                }
            };
        verify(&saved, &expected);
        for (root, forget) in [
            ("BP/é", false),
            ("BP/É", true),
            ("BP/é", true),
            ("BP/missing", true),
        ] {
            let root = PathKey::from(root);
            saved.clear_scope(&root, forget);
            expected.retain(|key, (_, stamp)| {
                if !key.starts_with(root.as_path()) {
                    return true;
                }
                *stamp = None;
                !forget
            });
            verify(&saved, &expected);
        }
        let keep = |path: &Utf8Path| !path.as_str().ends_with('1');
        saved.retain(keep);
        expected.retain(|key, _| keep(key));
        verify(&saved, &expected);
        assert_eq!(before.len(), 4096);
        assert!(saved.clear_scope(&PathKey::from(""), true));
        assert!(saved.map.is_empty());
        assert_eq!(saved.stamps().count(), 0);
    }

    #[test]
    fn build_snapshots_keep_the_last_canonical_duplicate() {
        let rows = [
            ("a-b", "one"),
            ("a/b", "old"),
            ("a", "parent"),
            ("a/./b", "middle"),
            ("a\\b", "last"),
        ];
        let entries = rows
            .into_iter()
            .map(|(key, value)| (PathKey::from(key), SourceContent::from(value)));
        let tree = SourceSnapshot::new(1, entries.clone().collect());
        let flat = SourceSnapshot::from_entries(1, entries);
        assert_eq!(tree.sources(), flat.sources());
        assert_eq!(flat.source(Utf8Path::new("a/b")), Some("last"));
        assert_eq!(
            flat.sources()
                .keys()
                .map(|k| k.as_str())
                .collect::<Vec<_>>(),
            ["a", "a/b", "a-b"]
        );
    }
}
