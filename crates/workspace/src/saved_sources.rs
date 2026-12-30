//! Saved files and editor lanes share ordered pages. A snapshot holds one
//! directory handle. Replacing text copies at most the directory and the
//! affected page's values, even when a build still sees the previous text.
//! Neighboring pages that lost most of their files are joined.
use crate::SourceContent;
use camino::Utf8Path;
use salp_fs::{canonical_path_str, is_within, FsMetadata, PathKey, PathStr};
use std::cmp::Ordering;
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
    /// `starts[i]` is above every key before page `i + 1` and at most that
    /// page's first key. Searching these visits no page but the right one.
    /// A single page has none.
    starts: Option<Arc<Vec<Arc<str>>>>,
    len: usize,
}

impl SourcePages {
    pub fn from_sorted(mut entries: impl Iterator<Item = (PathKey, SourceContent)>) -> Self {
        let mut pages = Vec::with_capacity(entries.size_hint().0.div_ceil(PAGE_SIZE));
        let mut starts = Vec::with_capacity(pages.capacity().saturating_sub(1));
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
            if len > 0 {
                starts.push(Arc::from(first.0.as_str()));
            }
            keys.push(first.0);
            values.push(first.1);
            for (key, value) in entries.by_ref().take(PAGE_SIZE - 1) {
                keys.push(key);
                values.push(value);
            }
            // A filtered iterator can promise more than it yields.
            keys.shrink_to_fit();
            values.shrink_to_fit();
            len += keys.len();
            pages.push(Arc::new(Page {
                keys: Arc::new(keys),
                values,
            }));
        }
        Self {
            pages,
            starts: (!starts.is_empty()).then(|| Arc::new(starts)),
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
            .flat_map(|page| page.keys.iter().zip(&page.values))
    }

    /// The page that holds `key` or would receive it, and its place there.
    fn search(&self, key: &PathStr) -> (usize, Result<usize, usize>) {
        let i = self.starts.as_ref().map_or(0, |starts| {
            search_keys(starts, key, |start| PathStr::new(start)).map_or_else(|i| i, |i| i + 1)
        });
        let place = self.pages.get(i).map_or(Err(0), |page| {
            search_keys(&page.keys, key, PathKey::as_path_str)
        });
        (i, place)
    }

    fn find(&self, key: &PathStr) -> Option<(usize, usize)> {
        let (i, place) = self.search(key);
        Some((i, place.ok()?))
    }

    fn insert_page(&mut self, i: usize, page: Page) {
        if i > 0 {
            let start = Arc::from(page.keys[0].as_str());
            Arc::make_mut(self.starts.get_or_insert_default()).insert(i - 1, start);
        }
        self.pages.insert(i, Arc::new(page));
    }

    fn remove_page(&mut self, i: usize) -> Arc<Page> {
        if self.pages.len() <= 2 {
            self.starts = None;
        } else if let Some(starts) = &mut self.starts {
            Arc::make_mut(starts).remove(i.saturating_sub(1));
        }
        self.pages.remove(i)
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

/// File metadata without the padding an aligned `u128` needs: 26 bytes per
/// file instead of 48, with every timestamp bit.
#[derive(Clone, Debug)]
struct Stamp {
    len: [u8; 8],
    modified_ns: Option<[u8; 16]>,
    is_dir: bool,
}

impl From<FsMetadata> for Stamp {
    fn from(metadata: FsMetadata) -> Self {
        Self {
            len: metadata.len.to_ne_bytes(),
            modified_ns: metadata.modified_ns.map(u128::to_ne_bytes),
            is_dir: metadata.is_dir,
        }
    }
}

impl From<&Stamp> for FsMetadata {
    fn from(stamp: &Stamp) -> Self {
        Self {
            len: u64::from_ne_bytes(stamp.len),
            modified_ns: stamp.modified_ns.map(u128::from_ne_bytes),
            is_dir: stamp.is_dir,
        }
    }
}

/// Only the live owner needs filesystem stamps. Their indices follow the
/// source pages, so a stamp has no second path and invalidating it leaves
/// snapshots alone. An empty column means no file on that page has a stamp.
#[derive(Default)]
pub(crate) struct SavedSources {
    pub view: Arc<SourcePages>,
    stamps: Vec<Vec<Option<Stamp>>>,
}

impl SavedSources {
    pub fn get(&self, key: &PathStr) -> Option<(&SourceContent, Option<FsMetadata>)> {
        let (i, j) = self.view.find(key)?;
        Some((
            &self.view.pages[i].values[j],
            self.stamps[i]
                .get(j)
                .and_then(Option::as_ref)
                .map(FsMetadata::from),
        ))
    }

    pub fn insert(
        &mut self,
        key: PathKey,
        value: SourceContent,
        stamp: Option<FsMetadata>,
    ) -> bool {
        let stamp = stamp.map(Stamp::from);
        let (mut i, place) = self.view.search(key.as_path_str());
        let mut j = match place {
            Ok(j) => {
                let stamps = &mut self.stamps[i];
                if stamps.is_empty() && stamp.is_some() {
                    stamps.resize(self.view.pages[i].keys.len(), None);
                }
                if !stamps.is_empty() {
                    stamps[j] = stamp;
                }
                return SourcePages::replace_at(&mut self.view, i, j, value);
            }
            Err(j) => j,
        };
        let view = Arc::make_mut(&mut self.view);
        view.len += 1;
        let full = view.pages.get(i).is_none_or(|p| p.keys.len() == PAGE_SIZE);
        if full && i + 1 >= view.pages.len() && (view.pages.is_empty() || j == PAGE_SIZE) {
            // Appending in path order leaves full pages behind.
            let i = view.pages.len();
            let page = Page {
                keys: Arc::new(vec![key]),
                values: vec![value],
            };
            view.insert_page(i, page);
            self.stamps
                .push(stamp.map_or_else(Vec::new, |stamp| vec![Some(stamp)]));
            return true;
        }
        if full {
            let page = Arc::make_mut(&mut view.pages[i]);
            let mid = PAGE_SIZE / 2;
            let right = Page {
                keys: Arc::new(Arc::make_mut(&mut page.keys).split_off(mid)),
                values: page.values.split_off(mid),
            };
            view.insert_page(i + 1, right);
            let stamps = &mut self.stamps[i];
            let right = stamps.split_off(mid.min(stamps.len()));
            self.stamps.insert(i + 1, right);
            if j > mid {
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
            insert_row(stamps, j, stamp);
        }
        insert_row(Arc::make_mut(&mut page.keys), j, key);
        insert_row(&mut page.values, j, value);
        true
    }

    pub fn remove(&mut self, key: &PathStr) -> bool {
        let Some((i, j)) = self.view.find(key) else {
            return false;
        };
        let view = Arc::make_mut(&mut self.view);
        view.len -= 1;
        if view.pages[i].keys.len() == 1 {
            view.remove_page(i);
            self.stamps.remove(i);
            return true;
        }
        let page = Arc::make_mut(&mut view.pages[i]);
        Arc::make_mut(&mut page.keys).remove(j);
        page.values.remove(j);
        if !self.stamps[i].is_empty() {
            self.stamps[i].remove(j);
        }
        self.compact(i);
        if i > 0 {
            self.compact(i - 1);
        }
        true
    }

    /// Join the page after `i` into it when both fit half a page, and return
    /// spare capacity. Half a page of room keeps later inserts from splitting
    /// it right away.
    fn compact(&mut self, i: usize) {
        let pages = &self.view.pages;
        let len = pages[i].keys.len();
        let join = pages
            .get(i + 1)
            .is_some_and(|next| len + next.keys.len() <= PAGE_SIZE / 2);
        if !join && len >= pages[i].values.capacity() / 4 {
            return;
        }
        let view = Arc::make_mut(&mut self.view);
        let next = join.then(|| view.remove_page(i + 1));
        let page = Arc::make_mut(&mut view.pages[i]);
        let keys = Arc::make_mut(&mut page.keys);
        if let Some(next) = next {
            let mut right = self.stamps.remove(i + 1);
            let stamps = &mut self.stamps[i];
            if !stamps.is_empty() || !right.is_empty() {
                stamps.resize(keys.len(), None);
                right.resize(next.keys.len(), None);
                stamps.append(&mut right);
            }
            let next = Arc::unwrap_or_clone(next);
            keys.append(&mut Arc::unwrap_or_clone(next.keys));
            page.values.extend(next.values);
        }
        let room = keys.len() * 2;
        keys.shrink_to(room);
        page.values.shrink_to(room);
        self.stamps[i].shrink_to(room);
    }

    /// Walk only the pages that can intersect a relative project subtree.
    /// Volume and absolute paths use host component semantics, which may
    /// equate differently spelled prefixes (e.g. /server and //server).
    fn scope(&self, root: &PathKey) -> std::ops::Range<usize> {
        if root.as_str().is_empty() || host_prefix(root) {
            return 0..self.view.pages.len();
        }
        let (mut start, place) = self.view.search(root.as_path_str());
        let mut j = place.unwrap_or_else(|j| j);
        if self
            .view
            .pages
            .get(start)
            .is_some_and(|page| j == page.keys.len())
        {
            (start, j) = (start + 1, 0);
        }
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
                view.remove_page(i);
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
            self.compact(i);
        }
        self.view.len != before
    }
}

/// Unlike the standard search this branches on every comparison. Comparing
/// paths is slow, and the processor can start on the next one before the last
/// has finished.
fn search_keys<K>(
    keys: &[K],
    key: &PathStr,
    text: impl Fn(&K) -> &PathStr,
) -> Result<usize, usize> {
    let (mut low, mut high) = (0, keys.len());
    while low < high {
        let mid = low + (high - low) / 2;
        match text(&keys[mid]).cmp(key) {
            Ordering::Less => low = mid + 1,
            Ordering::Greater => high = mid,
            Ordering::Equal => return Ok(mid),
        }
    }
    Err(low)
}

/// Grow by doubling, but never past a page.
fn insert_row<T>(column: &mut Vec<T>, at: usize, row: T) {
    let len = column.len();
    if len == column.capacity() {
        column.reserve_exact(len.clamp(4, PAGE_SIZE / 2).min(PAGE_SIZE - len));
    }
    column.insert(at, row);
}

pub(crate) fn host_prefix(path: &PathKey) -> bool {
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
    fn stamps_keep_every_bit_without_padding() {
        for modified_ns in [None, Some(0), Some(u128::MAX)] {
            let metadata = FsMetadata {
                is_dir: true,
                len: u64::MAX,
                modified_ns,
            };
            assert_eq!(FsMetadata::from(&Stamp::from(metadata.clone())), metadata);
        }
        assert_eq!(size_of::<Option<Stamp>>(), 26);
    }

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

    fn check_pages(files: &SavedSources) {
        let view = &files.view;
        let starts = view.starts.as_ref().map_or(&[][..], |starts| starts);
        assert_eq!(files.stamps.len(), view.pages.len());
        assert_eq!(starts.len(), view.pages.len().saturating_sub(1));
        assert_eq!(view.len, view.iter().count());
        for (page, stamps) in view.pages.iter().zip(&files.stamps) {
            assert!((1..=PAGE_SIZE).contains(&page.keys.len()));
            assert_eq!(page.keys.len(), page.values.len());
            assert!(stamps.is_empty() || stamps.len() == page.keys.len());
            assert!(page.keys.capacity().max(page.values.capacity()) <= PAGE_SIZE);
        }
        for (start, pages) in starts.iter().zip(view.pages.windows(2)) {
            let start = PathStr::new(start);
            assert!(pages[0].keys.last().unwrap().as_path_str() < start);
            assert!(start <= pages[1].keys[0].as_path_str());
        }
    }

    #[test]
    fn random_subtree_changes_match_an_ordered_map_and_keep_old_views() {
        let mut files = SavedSources::default();
        let mut expected = BTreeMap::<PathKey, (SourceContent, Option<FsMetadata>)>::new();
        let mut held = std::collections::VecDeque::new();
        let mut seed = 0x9e37_79b9_7f4a_7c15_u64;
        let mut next = |end: u64| {
            seed ^= seed << 13;
            seed ^= seed >> 7;
            seed ^= seed << 17;
            seed % end
        };
        let folders = [
            "BP",
            "BP/items",
            "BP/items-old",
            "BP/items/雪",
            "RP",
            "C:/a",
        ];
        for step in 0..30_000 {
            let folder = folders[next(6) as usize];
            let key = PathKey::new(format!("{folder}/{}", next(700)));
            // Long phases of growth and shrinkage split and join pages.
            let grow = if step / 5000 % 2 == 0 { 90 } else { 15 };
            if next(100) < grow {
                let source: SourceContent = format!("{}", next(3)).into();
                let stamp = (next(2) == 0).then(|| FsMetadata {
                    len: step,
                    ..Default::default()
                });
                let old = expected.insert(key.clone(), (source.clone(), stamp.clone()));
                let changed = old.is_none_or(|(old, _)| old != source);
                assert_eq!(files.insert(key, source, stamp), changed);
            } else {
                assert_eq!(
                    files.remove(key.as_path_str()),
                    expected.remove(&key).is_some()
                );
            }
            if step % 500 == 499 {
                let root = PathKey::new(folders[next(6) as usize]);
                files.invalidate(&root);
                for (path, (_, stamp)) in &mut expected {
                    if path.starts_with(&*root) {
                        *stamp = None;
                    }
                }
                let before = expected.len();
                if next(4) == 0 {
                    expected.retain(|path, _| !path.starts_with(&*root));
                    assert_eq!(files.forget(&root), before != expected.len());
                } else {
                    let digit = char::from(b'0' + next(10) as u8);
                    expected.retain(|path, _| !path.as_str().ends_with(digit));
                    let changed = files.retain(|path| !path.as_str().ends_with(digit));
                    assert_eq!(changed, before != expected.len());
                }
            }
            if step % 250 == 0 {
                check_pages(&files);
                assert!(files
                    .view
                    .iter()
                    .eq(expected.iter().map(|(key, (value, _))| (key, value))));
                for (path, (source, stamp)) in &expected {
                    let found = files.get(path.as_path_str());
                    assert_eq!(found, Some((source, stamp.clone())));
                }
                held.push_back((files.view.clone(), expected.clone()));
                if held.len() > 3 {
                    let (view, then) = held.pop_front().unwrap();
                    assert!(view
                        .iter()
                        .eq(then.iter().map(|(key, (value, _))| (key, value))));
                }
            }
        }
    }

    #[test]
    fn scattered_removals_release_their_pages() {
        let key = |n: usize| PathKey::new(format!("BP/{n:05}.json"));
        for bulk in [false, true] {
            let mut files = SavedSources::default();
            for n in 0..20_000 {
                files.insert(key(n), "{}".into(), Some(FsMetadata::default()));
            }
            assert_eq!(files.view.pages.len(), 20_000_usize.div_ceil(PAGE_SIZE));
            if bulk {
                files.retain(|path| path.as_str().ends_with("00.json"));
            } else {
                for n in (0..20_000).filter(|n| n % 100 != 0) {
                    assert!(files.remove(key(n).as_path_str()));
                }
            }
            check_pages(&files);
            assert_eq!(files.view.len(), 200);
            assert!(files.view.pages.len() <= 4);
            let room = |page: &Arc<Page>| page.keys.capacity() + page.values.capacity();
            assert!(files.view.pages.iter().map(room).sum::<usize>() <= 4 * 400);
            for n in (0..20_000).step_by(100) {
                assert!(files.get(key(n).as_path_str()).unwrap().1.is_some());
            }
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
                assert_eq!(files.get(path.as_path_str()), Some((source, stamp.clone())));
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
