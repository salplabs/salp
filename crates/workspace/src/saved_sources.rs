//! Saved files and editor lanes share ordered pages. A snapshot holds one
//! directory handle. Replacing text copies at most the directory and the
//! affected page's values, even when a build still sees the previous text.
use crate::SourceContent;
use camino::Utf8Path;
use salp_fs::{canonical_path_str, is_within, FsMetadata, PathKey, PathStr};
use std::sync::Arc;

const PAGE_SIZE: usize = 256;

#[derive(Clone, Debug, Default)]
struct Page {
    keys: Arc<Vec<PathKey>>,
    values: Vec<SourceContent>,
}

#[derive(Clone, Debug, Default)]
pub(crate) struct SourcePages {
    pages: Vec<Arc<Page>>,
    len: usize,
}

impl SourcePages {
    pub fn from_sorted(mut entries: impl Iterator<Item = (PathKey, SourceContent)>) -> Self {
        let mut pages = Vec::with_capacity(entries.size_hint().0.div_ceil(PAGE_SIZE));
        let mut len = 0;
        while let Some(first) = entries.next() {
            let count = entries
                .size_hint()
                .1
                .unwrap_or(PAGE_SIZE)
                .min(PAGE_SIZE - 1)
                + 1;
            let mut keys = Vec::with_capacity(count);
            let mut values = Vec::with_capacity(count);
            keys.push(first.0);
            values.push(first.1);
            for (key, value) in entries.by_ref().take(PAGE_SIZE - 1) {
                keys.push(key);
                values.push(value);
            }
            len += keys.len();
            pages.push(Arc::new(Page {
                keys: Arc::new(keys),
                values,
            }));
        }
        Self { pages, len }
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
            .flat_map(|page| page.keys.iter().zip(&page.values))
    }

    // Nonempty, disjoint pages. A missing key belongs at the lower bound,
    // possibly just after the last page.
    fn lower_bound(&self, key: &PathStr) -> (usize, usize) {
        let i = self
            .pages
            .partition_point(|p| p.keys.last().unwrap().as_path_str() < key);
        let j = self
            .pages
            .get(i)
            .map_or(0, |p| p.keys.partition_point(|k| k.as_path_str() < key));
        (i, j)
    }

    fn find(&self, key: &PathStr) -> Option<(usize, usize)> {
        if self.len == 1 {
            return (self.pages[0].keys[0].as_path_str() == key).then_some((0, 0));
        }
        let (i, j) = self.lower_bound(key);
        (self.pages.get(i)?.keys[j].as_path_str() == key).then_some((i, j))
    }

    pub fn get(&self, key: &PathStr) -> Option<&SourceContent> {
        let (i, j) = self.find(key)?;
        Some(&self.pages[i].values[j])
    }

    pub fn get_path(&self, path: &Utf8Path) -> Option<&SourceContent> {
        self.get(PathStr::new(&canonical_path_str(path.as_str())))
    }

    pub fn replace(lane: &mut Arc<Self>, key: &PathStr, value: SourceContent) -> Option<bool> {
        let (i, j) = lane.find(key)?;
        Some(Self::replace_at(lane, i, j, value))
    }

    fn replace_at(lane: &mut Arc<Self>, i: usize, j: usize, value: SourceContent) -> bool {
        let changed = lane.pages[i].values[j] != value;
        if changed {
            Arc::make_mut(&mut Arc::make_mut(lane).pages[i]).values[j] = value;
        }
        changed
    }
}

/// Only the live owner needs filesystem stamps. Their indices follow the
/// source pages, so a stamp has no second path and invalidating it leaves
/// snapshots alone. An empty column means no file on that page has a stamp.
#[derive(Default)]
pub(crate) struct SavedSources {
    pub view: Arc<SourcePages>,
    stamps: Vec<Vec<Option<FsMetadata>>>,
}

impl SavedSources {
    pub fn get(&self, key: &PathStr) -> Option<(&SourceContent, Option<&FsMetadata>)> {
        let (i, j) = self.view.find(key)?;
        Some((
            &self.view.pages[i].values[j],
            self.stamps[i].get(j).and_then(Option::as_ref),
        ))
    }

    pub fn insert(
        &mut self,
        key: PathKey,
        value: SourceContent,
        stamp: Option<FsMetadata>,
    ) -> bool {
        let (mut i, mut j) = self.view.lower_bound(key.as_path_str());
        if let Some(page) = self.view.pages.get(i) {
            if page.keys[j] == key {
                let stamps = &mut self.stamps[i];
                if stamps.is_empty() && stamp.is_some() {
                    stamps.resize(page.keys.len(), None);
                }
                if !stamps.is_empty() {
                    stamps[j] = stamp;
                }
                return SourcePages::replace_at(&mut self.view, i, j, value);
            }
        }
        let view = Arc::make_mut(&mut self.view);
        if i == view.pages.len() {
            if i > 0 && view.pages[i - 1].keys.len() < PAGE_SIZE {
                i -= 1;
                j = view.pages[i].keys.len();
            } else {
                view.pages.push(Arc::default());
                self.stamps.push(Vec::new());
            }
        } else if view.pages[i].keys.len() == PAGE_SIZE {
            let page = Arc::make_mut(&mut view.pages[i]);
            let mid = PAGE_SIZE / 2;
            let right = Page {
                keys: Arc::new(Arc::make_mut(&mut page.keys).split_off(mid)),
                values: page.values.split_off(mid),
            };
            view.pages.insert(i + 1, Arc::new(right));
            let right = if self.stamps[i].is_empty() {
                Vec::new()
            } else {
                self.stamps[i].split_off(mid)
            };
            self.stamps.insert(i + 1, right);
            if j >= mid {
                i += 1;
                j -= mid;
            }
        }
        let page = Arc::make_mut(&mut view.pages[i]);
        let stamps = &mut self.stamps[i];
        if !stamps.is_empty() || stamp.is_some() {
            if stamps.is_empty() {
                stamps.resize(page.keys.len(), None);
            }
            stamps.insert(j, stamp);
        }
        Arc::make_mut(&mut page.keys).insert(j, key);
        page.values.insert(j, value);
        view.len += 1;
        true
    }

    pub fn remove(&mut self, key: &PathStr) -> bool {
        let Some((i, j)) = self.view.find(key) else {
            return false;
        };
        let view = Arc::make_mut(&mut self.view);
        if view.pages[i].keys.len() == 1 {
            view.pages.remove(i);
            self.stamps.remove(i);
        } else {
            let page = Arc::make_mut(&mut view.pages[i]);
            Arc::make_mut(&mut page.keys).remove(j);
            page.values.remove(j);
            if !self.stamps[i].is_empty() {
                self.stamps[i].remove(j);
            }
        }
        view.len -= 1;
        true
    }

    /// Walk only the pages that can intersect a relative project subtree.
    /// Volume and absolute paths use host component semantics, which may
    /// equate differently spelled prefixes (e.g. /server and //server).
    fn scope(&self, root: &PathKey) -> std::ops::Range<usize> {
        if root.as_str().is_empty() || host_prefix(root) {
            return 0..self.view.pages.len();
        }
        let (start, j) = self.view.lower_bound(root.as_path_str());
        let pages = &self.view.pages[start..];
        if pages
            .first()
            .is_none_or(|page| !is_within(page.keys[j].as_str(), root.as_str()))
        {
            return start..start;
        }
        let count =
            pages[1..].partition_point(|page| is_within(page.keys[0].as_str(), root.as_str()));
        start..start + 1 + count
    }

    pub fn invalidate(&mut self, root: &PathKey) {
        if root.as_str().is_empty() {
            for stamps in &mut self.stamps {
                *stamps = Vec::new();
            }
            return;
        }
        let matches = subtree(root);
        for i in self.scope(root) {
            let keys = &self.view.pages[i].keys;
            for (key, stamp) in keys.iter().zip(&mut self.stamps[i]) {
                if matches(key) {
                    *stamp = None;
                }
            }
        }
    }

    pub fn forget(&mut self, root: &PathKey) -> bool {
        if root.as_str().is_empty() {
            let changed = !self.view.is_empty();
            if changed {
                *self = Self::default();
            }
            return changed;
        }
        let matches = subtree(root);
        self.retain_pages(self.scope(root), |key| !matches(key))
    }

    pub fn retain(&mut self, keep: impl Fn(&PathKey) -> bool) -> bool {
        self.retain_pages(0..self.view.pages.len(), keep)
    }

    fn retain_pages(
        &mut self,
        range: std::ops::Range<usize>,
        keep: impl Fn(&PathKey) -> bool,
    ) -> bool {
        let before = self.view.len;
        for i in range.rev() {
            let keys = &self.view.pages[i].keys;
            let mut mask = [false; PAGE_SIZE];
            let mut kept = 0;
            for (bit, key) in mask.iter_mut().zip(keys.iter()) {
                *bit = keep(key);
                kept += usize::from(*bit);
            }
            if kept == keys.len() {
                continue;
            }
            let removed = keys.len() - kept;
            let view = Arc::make_mut(&mut self.view);
            view.len -= removed;
            if kept == 0 {
                view.pages.remove(i);
                self.stamps.remove(i);
                continue;
            }
            let page = Arc::make_mut(&mut view.pages[i]);
            fn apply<T>(column: &mut Vec<T>, mask: &[bool]) {
                let mut bits = mask.iter();
                column.retain(|_| *bits.next().unwrap());
            }
            apply(Arc::make_mut(&mut page.keys), &mask);
            apply(&mut page.values, &mask);
            apply(&mut self.stamps[i], &mask);
        }
        self.view.len != before
    }
}

fn host_prefix(path: &PathKey) -> bool {
    path.as_str().starts_with('/') || path.as_str().as_bytes().get(1) == Some(&b':')
}

fn subtree(root: &PathKey) -> impl Fn(&PathKey) -> bool + '_ {
    let host = host_prefix(root);
    move |key| {
        if host {
            key.starts_with(root.as_path())
        } else {
            is_within(key.as_str(), root.as_str())
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::BTreeMap;
    #[test]
    fn subtree_changes_keep_siblings_stamps_and_old_snapshots() {
        let mut files = SavedSources::default();
        for folder in ["A", "BP/items", "BP/items-old", "BP/items.json", "RP"] {
            for i in 0..600 {
                let key = PathKey::new(format!("{folder}/{i:04}"));
                files.insert(
                    key,
                    "old".into(),
                    Some(FsMetadata {
                        len: i,
                        ..Default::default()
                    }),
                );
            }
        }
        let old = files.view.clone();
        let root = PathKey::new("BP/items");
        files.invalidate(&root);
        assert!(Arc::ptr_eq(&old, &files.view));
        for (path, _) in old.iter() {
            let stamp = files.get(path.as_path_str()).unwrap().1;
            assert_eq!(stamp.is_none(), path.starts_with("BP/items"));
        }
        assert!(files.forget(&root));
        assert_eq!(files.view.len(), 2400);
        assert!(!files.forget(&root));
        assert!(files
            .view
            .iter()
            .eq(old.iter().filter(|(p, _)| !p.starts_with("BP/items"))));
        for (path, _) in files.view.iter() {
            let stamp = files.get(path.as_path_str()).unwrap().1.unwrap();
            assert_eq!(path.file_name().unwrap(), format!("{:04}", stamp.len));
        }
    }

    #[test]
    fn sparse_page_churn_matches_an_ordered_map() {
        let mut files = SavedSources::default();
        let mut expected = BTreeMap::new();
        let key = |n: usize| PathKey::new(format!("BP/{n:05}.json"));
        for n in 0..4096 {
            files.insert(key(n), "seed".into(), None);
            expected.insert(key(n), ("seed".into(), None));
        }
        for pass in 0..12 {
            let before = files.view.clone();
            let held = expected.clone();
            for index in 0..4096 {
                let n = (index * 919 + pass * 13) % 4096;
                let path = key(n);
                if (n + pass).is_multiple_of(257) || pass % 2 == 1 && n % 3 == 0 {
                    let source: SourceContent = format!("v{pass}-{n}").into();
                    let stamp = (n % 2 == 1).then_some(FsMetadata {
                        len: n as u64,
                        ..Default::default()
                    });
                    files.insert(path.clone(), source.clone(), stamp.clone());
                    expected.insert(path, (source, stamp));
                } else {
                    assert_eq!(
                        files.remove(path.as_path_str()),
                        expected.remove(&path).is_some()
                    );
                }
            }
            assert!(before
                .iter()
                .eq(held.iter().map(|(key, (value, _))| (key, value))));
            assert_eq!(files.view.len(), expected.len());
            assert!(files
                .view
                .iter()
                .eq(expected.iter().map(|(key, (value, _))| (key, value))));
            for (path, (source, stamp)) in &expected {
                assert_eq!(
                    files.get(path.as_path_str()),
                    Some((source, stamp.as_ref()))
                );
            }
        }
    }

    #[test]
    fn saves_split_only_changed_pages_and_preserve_path_order() {
        let mut files = SavedSources::default();
        let mut expected = BTreeMap::new();
        for i in 0..2000 {
            let path = PathKey::new(format!("BP/{:04}.json", (i * 919) % 2000));
            files.insert(
                path.clone(),
                "old".into(),
                Some(FsMetadata {
                    len: i,
                    ..Default::default()
                }),
            );
            expected.insert(path, "old".into());
        }
        assert!(files.view.iter().eq(expected.iter()));
        let before = files.view.clone();
        files.insert("BP/1000.json".into(), "new".into(), None);
        assert_eq!(
            files
                .view
                .pages
                .iter()
                .zip(&before.pages)
                .filter(|(a, b)| !Arc::ptr_eq(a, b))
                .count(),
            1
        );
        assert!(files
            .view
            .pages
            .iter()
            .zip(&before.pages)
            .all(|(a, b)| Arc::ptr_eq(&a.keys, &b.keys)));
        assert_eq!(
            before.get_path("BP/1000.json".into()).unwrap().text(),
            Some("old")
        );
        assert_eq!(
            files.view.get_path("BP/1000.json".into()).unwrap().text(),
            Some("new")
        );
        for i in 0..1500 {
            let path = PathKey::new(format!("BP/{i:04}.json"));
            files.remove(path.as_path_str());
            expected.remove(&path);
        }
        files.retain(|p| p.starts_with("BP") && p.as_str().ends_with("3.json"));
        expected.retain(|p, _| p.as_str().ends_with("3.json"));
        assert!(files.view.iter().eq(expected.iter()));
        assert_eq!(files.view.len(), expected.len());
        for path in expected.keys() {
            let i = files.get(path.as_path_str()).unwrap().1.unwrap().len;
            assert_eq!(path.as_str(), format!("BP/{:04}.json", (i * 919) % 2000));
        }
        files.retain(|_| false);
        assert!(files.view.is_empty());
        assert!(files.view.get_path("BP/1000.json".into()).is_none());
    }
}
