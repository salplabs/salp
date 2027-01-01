//! Saved files and overlays share ordered pages. A snapshot holds one
//! directory handle. Replacing text copies at most the directory and the
//! affected page's values, even when a build still sees the previous text.
//! Neighboring pages that lost most of their files are joined.
//!
//! A page keeps its paths in one text, so a file costs its path's bytes and an
//! offset instead of an allocation, and copying them copies no strings.
use crate::SourceContent;
use camino::Utf8Path;
use salp_fs::{canonical_path_str, is_below, is_within, FileVersion, FsMetadata, PathKey, PathStr};
use std::cmp::Ordering;
use std::sync::Arc;

/// An edit under a snapshot copies one page's values and one pointer per page.
/// For 3,000 to 30,000 files this is where the two together are smallest.
const PAGE_SIZE: usize = 128;

/// Canonical paths in order, end to end in `text`.
#[derive(Clone, Debug, Default)]
struct Paths {
    text: String,
    ends: Vec<u32>,
}

impl Paths {
    fn len(&self) -> usize {
        self.ends.len()
    }

    fn start(&self, at: usize) -> usize {
        at.checked_sub(1).map_or(0, |last| self.ends[last] as usize)
    }

    fn get(&self, at: usize) -> &PathStr {
        PathStr::new(&self.text[self.start(at)..self.ends[at] as usize])
    }

    fn iter(&self) -> impl Iterator<Item = &PathStr> {
        (0..self.len()).map(|at| self.get(at))
    }

    /// The end of the text, once it is known to fit the offsets.
    fn end(&self) -> u32 {
        u32::try_from(self.text.len()).expect("a page's paths are below 4 GiB")
    }

    fn push(&mut self, path: &str) {
        self.text.push_str(path);
        self.ends.push(self.end());
    }

    fn insert(&mut self, at: usize, path: &str) {
        let start = self.start(at);
        self.text.insert_str(start, path);
        self.end();
        for end in &mut self.ends[at..] {
            *end += path.len() as u32;
        }
        insert_row(&mut self.ends, at, (start + path.len()) as u32);
        if self.len() == PAGE_SIZE {
            self.text.shrink_to_fit();
        }
    }

    fn remove(&mut self, at: usize) {
        let range = self.start(at)..self.ends.remove(at) as usize;
        for end in &mut self.ends[at..] {
            *end -= range.len() as u32;
        }
        self.text.replace_range(range, "");
    }

    fn split_off(&mut self, at: usize) -> Self {
        let start = self.start(at);
        let text = self.text.split_off(start);
        let mut ends = self.ends.split_off(at);
        for end in &mut ends {
            *end -= start as u32;
        }
        Self { text, ends }
    }

    fn append(&mut self, next: &Self) {
        let start = self.end();
        self.text.push_str(&next.text);
        self.end();
        self.ends.extend(next.ends.iter().map(|end| end + start));
    }

    /// The paths whose bit is set.
    fn select(&self, mask: &[bool]) -> Self {
        let mut kept = Self::default();
        for (path, _) in self.iter().zip(mask).filter(|(_, &keep)| keep) {
            kept.push(path.as_str());
        }
        kept.shrink_to(0);
        kept
    }

    /// Room for `rows` paths of the present average length.
    fn shrink_to(&mut self, rows: usize) {
        let text = self.text.len() * rows / self.len().max(1);
        self.text.shrink_to(text);
        self.ends.shrink_to(rows);
    }
}

#[derive(Clone, Debug, Default)]
struct Page {
    keys: Arc<Paths>,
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
            let mut keys = Paths::default();
            keys.ends.reserve_exact(count);
            let mut values = Vec::with_capacity(count);
            if len > 0 {
                starts.push(Arc::from(first.0.as_str()));
            }
            keys.push(first.0.as_str());
            values.push(first.1);
            for (key, value) in entries.by_ref().take(PAGE_SIZE - 1) {
                keys.push(key.as_str());
                values.push(value);
            }
            // A filtered iterator can promise more than it yields.
            keys.shrink_to(0);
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

    pub fn iter(&self) -> impl Iterator<Item = (&PathStr, &SourceContent)> {
        self.pages
            .iter()
            .flat_map(|page| page.keys.iter().zip(&page.values))
    }

    /// The page that holds `key` or would receive it, and its place there.
    fn search(&self, key: &PathStr) -> (usize, Result<usize, usize>) {
        let i = self.starts.as_ref().map_or(0, |starts| {
            search_keys(starts.len(), key, |i| PathStr::new(&starts[i]))
                .map_or_else(|i| i, |i| i + 1)
        });
        let place = self.pages.get(i).map_or(Err(0), |page| {
            search_keys(page.keys.len(), key, |j| page.keys.get(j))
        });
        (i, place)
    }

    fn find(&self, key: &PathStr) -> Option<(usize, usize)> {
        let (i, place) = self.search(key);
        Some((i, place.ok()?))
    }

    fn insert_page(&mut self, i: usize, page: Page) {
        if i > 0 {
            let start = Arc::from(page.keys.get(0).as_str());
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

    fn replace_at(pages: &mut Arc<Self>, i: usize, j: usize, value: SourceContent) -> bool {
        let changed = pages.pages[i].values[j] != value;
        if changed {
            Arc::make_mut(&mut Arc::make_mut(pages).pages[i]).values[j] = value;
        }
        changed
    }
}

/// File metadata with [`FsMetadata::version`] as its only time, and without
/// the padding an aligned `u128` needs: 26 bytes per file instead of 48, with
/// every bit of it. The spare bits of the last byte tell whether there is
/// any, and whether searches look at the file.
#[derive(Clone, Copy, Debug, Default)]
struct Stamp {
    len: [u8; 8],
    version: Option<[u8; 16]>,
    flags: u8,
}

impl Stamp {
    const KNOWN: u8 = 1;
    const IS_DIR: u8 = 2;
    const SEARCHED: u8 = 4;

    fn new(metadata: Option<FsMetadata>) -> Self {
        metadata.map_or_else(Self::default, |metadata| Self {
            len: metadata.len.to_ne_bytes(),
            version: metadata.version().map(|version| version.0.to_ne_bytes()),
            flags: Self::KNOWN | if metadata.is_dir { Self::IS_DIR } else { 0 },
        })
    }

    fn metadata(&self) -> Option<FsMetadata> {
        (self.flags & Self::KNOWN != 0).then(|| FsMetadata {
            len: u64::from_ne_bytes(self.len),
            modified_ns: None,
            version: self
                .version
                .map(|bytes| FileVersion(u128::from_ne_bytes(bytes))),
            is_dir: self.flags & Self::IS_DIR != 0,
        })
    }

    fn is_empty(&self) -> bool {
        self.flags == 0
    }

    /// Replace the metadata alone.
    fn renew(&mut self, stamp: Self) {
        let searched = self.flags & Self::SEARCHED;
        *self = stamp;
        self.flags |= searched;
    }
}

/// The files searches look at, in path order, as they were when this was taken.
pub struct Searched {
    view: Arc<SourcePages>,
    /// A bit for each file of a page.
    marks: Vec<u128>,
}

impl Searched {
    pub fn texts(&self) -> impl Iterator<Item = (&str, &salp_revision::Revision)> {
        let pages = self.view.pages.iter().zip(&self.marks);
        pages.flat_map(|(page, marks)| {
            let files = page.keys.iter().zip(&page.values).enumerate();
            files.filter_map(move |(i, (path, source))| match source {
                SourceContent::Text(text) if marks >> i & 1 == 1 => Some((path.as_str(), text)),
                _ => None,
            })
        })
    }
}

/// Only the live owner needs filesystem stamps. Their indices follow the
/// source pages, so a stamp has no second path and invalidating it leaves
/// snapshots alone. An empty column means no file on that page has one.
#[derive(Default)]
pub(crate) struct SavedSources {
    pub view: Arc<SourcePages>,
    stamps: Vec<Vec<Stamp>>,
}

impl SavedSources {
    pub fn get(&self, key: &PathStr) -> Option<(&SourceContent, Option<FsMetadata>)> {
        let (i, j) = self.view.find(key)?;
        Some((
            &self.view.pages[i].values[j],
            self.stamps[i].get(j).and_then(Stamp::metadata),
        ))
    }

    pub fn insert(
        &mut self,
        key: PathKey,
        value: SourceContent,
        stamp: Option<FsMetadata>,
    ) -> bool {
        SourcePages::insert(
            &mut self.view,
            key.as_path_str(),
            value,
            Some(&mut self.stamps),
            Stamp::new(stamp),
        )
    }

    pub fn remove(&mut self, key: &PathStr) -> bool {
        SourcePages::remove(&mut self.view, key, Some(&mut self.stamps))
    }
}

impl SourcePages {
    /// Set or remove a file in a view without filesystem stamps. Only
    /// [`SavedSources`] has stamps.
    pub(crate) fn set(view: &mut Arc<Self>, key: &PathStr, value: Option<SourceContent>) -> bool {
        match value {
            Some(value) => Self::insert(view, key, value, None, Stamp::default()),
            None => Self::remove(view, key, None),
        }
    }

    fn insert(
        view: &mut Arc<Self>,
        key: &PathStr,
        value: SourceContent,
        mut stamps: Option<&mut Vec<Vec<Stamp>>>,
        stamp: Stamp,
    ) -> bool {
        let (mut i, place) = view.search(key);
        let mut j = match place {
            Ok(j) => {
                if let Some(columns) = stamps {
                    let column = &mut columns[i];
                    if column.is_empty() && !stamp.is_empty() {
                        column.resize(view.pages[i].keys.len(), Stamp::default());
                    }
                    if !column.is_empty() {
                        column[j].renew(stamp);
                    }
                }
                return Self::replace_at(view, i, j, value);
            }
            Err(j) => j,
        };
        let view = Arc::make_mut(view);
        view.len += 1;
        let full = view.pages.get(i).is_none_or(|p| p.keys.len() == PAGE_SIZE);
        if full && i + 1 >= view.pages.len() && (view.pages.is_empty() || j == PAGE_SIZE) {
            // Appending in path order leaves full pages behind.
            let i = view.pages.len();
            let mut keys = Paths::default();
            keys.push(key.as_str());
            let page = Page {
                keys: Arc::new(keys),
                values: vec![value],
            };
            view.insert_page(i, page);
            if let Some(columns) = stamps {
                columns.push(if stamp.is_empty() {
                    Vec::new()
                } else {
                    vec![stamp]
                });
            }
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
            if let Some(columns) = &mut stamps {
                let column = &mut columns[i];
                let right = column.split_off(mid.min(column.len()));
                columns.insert(i + 1, right);
            }
            if j > mid {
                i += 1;
                j -= mid;
            }
        }
        let page = Arc::make_mut(&mut view.pages[i]);
        if let Some(columns) = stamps {
            let column = &mut columns[i];
            if column.is_empty() && !stamp.is_empty() {
                column.resize(page.keys.len(), Stamp::default());
            }
            if !column.is_empty() {
                insert_row(column, j, stamp);
            }
        }
        Arc::make_mut(&mut page.keys).insert(j, key.as_str());
        insert_row(&mut page.values, j, value);
        true
    }

    fn remove(
        view: &mut Arc<Self>,
        key: &PathStr,
        mut stamps: Option<&mut Vec<Vec<Stamp>>>,
    ) -> bool {
        let Some((i, j)) = view.find(key) else {
            return false;
        };
        let view = Arc::make_mut(view);
        view.len -= 1;
        if view.pages[i].keys.len() == 1 {
            view.remove_page(i);
            if let Some(columns) = stamps {
                columns.remove(i);
            }
            return true;
        }
        let page = Arc::make_mut(&mut view.pages[i]);
        Arc::make_mut(&mut page.keys).remove(j);
        page.values.remove(j);
        if let Some(columns) = &mut stamps {
            if !columns[i].is_empty() {
                columns[i].remove(j);
            }
        }
        view.compact(i, stamps.as_deref_mut());
        if i > 0 {
            view.compact(i - 1, stamps);
        }
        true
    }

    /// Join the page after `i` into it when both fit half a page, and return
    /// spare capacity. Half a page of room keeps later inserts from splitting
    /// it right away.
    fn compact(&mut self, i: usize, mut stamps: Option<&mut Vec<Vec<Stamp>>>) {
        let pages = &self.pages;
        let len = pages[i].keys.len();
        let join = pages
            .get(i + 1)
            .is_some_and(|next| len + next.keys.len() <= PAGE_SIZE / 2);
        if !join && len >= pages[i].values.capacity() / 4 {
            return;
        }
        let next = join.then(|| self.remove_page(i + 1));
        let page = Arc::make_mut(&mut self.pages[i]);
        let keys = Arc::make_mut(&mut page.keys);
        if let Some(next) = next {
            if let Some(columns) = &mut stamps {
                let mut right = columns.remove(i + 1);
                let column = &mut columns[i];
                if !column.is_empty() || !right.is_empty() {
                    column.resize(keys.len(), Stamp::default());
                    right.resize(next.keys.len(), Stamp::default());
                    column.append(&mut right);
                }
            }
            let next = Arc::unwrap_or_clone(next);
            keys.append(&next.keys);
            page.values.extend(next.values);
        }
        let room = keys.len() * 2;
        keys.shrink_to(room);
        page.values.shrink_to(room);
        if let Some(columns) = stamps {
            columns[i].shrink_to(room);
        }
    }
}

impl SavedSources {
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
            .is_none_or(|page| !is_within(page.keys.get(j).as_str(), root.as_str()))
        {
            return start..start;
        }
        let count =
            pages[1..].partition_point(|page| is_within(page.keys.get(0).as_str(), root.as_str()));
        start..start + 1 + count
    }

    pub(crate) fn invalidate_file(&mut self, path: &PathKey) {
        if path.as_str().is_empty() {
            self.invalidate(path);
        } else if let Some(stamp) = self.stamp_mut(path.as_path_str()) {
            stamp.renew(Stamp::default());
        }
    }

    pub fn invalidate(&mut self, root: &PathKey) {
        if root.as_str().is_empty() {
            // The owner stops trusting its marks when everything may differ.
            for stamps in &mut self.stamps {
                *stamps = Vec::new();
            }
            return;
        }
        let matches = subtree(root);
        for i in self.scope(root) {
            let keys = &self.view.pages[i].keys;
            for (key, stamp) in keys.iter().zip(&mut self.stamps[i]) {
                if matches(key.as_str().into()) {
                    stamp.renew(Stamp::default());
                }
            }
        }
    }

    pub(crate) fn has_below(&self, root: &PathKey) -> bool {
        let mut pages = self.scope(root).map(|i| &self.view.pages[i]);
        pages.any(|page| (page.keys.iter()).any(|key| is_below(key.as_str(), root.as_str())))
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

    /// Let searches look at a file while it holds `text`. Returns whether it does.
    pub(crate) fn mark_searched(&mut self, key: &PathStr, text: &salp_revision::Revision) -> bool {
        let Some((i, j)) = self.view.find(key) else {
            return false;
        };
        let page = &self.view.pages[i];
        if page.values[j].revision() != Some(text) {
            return false;
        }
        let stamps = &mut self.stamps[i];
        if stamps.is_empty() {
            stamps.resize(page.keys.len(), Stamp::default());
        }
        stamps[j].flags |= Stamp::SEARCHED;
        true
    }

    fn stamp_mut(&mut self, key: &PathStr) -> Option<&mut Stamp> {
        let (i, j) = self.view.find(key)?;
        self.stamps[i].get_mut(j)
    }

    pub(crate) fn unmark_searched(&mut self, key: &PathStr) {
        if let Some(stamp) = self.stamp_mut(key) {
            stamp.flags &= !Stamp::SEARCHED;
        }
    }

    pub(crate) fn clear_searched(&mut self) {
        for stamp in self.stamps.iter_mut().flatten() {
            stamp.flags &= !Stamp::SEARCHED;
        }
    }

    pub fn is_searched(&self, key: &PathStr) -> bool {
        self.view
            .find(key)
            .and_then(|(i, j)| self.stamps[i].get(j))
            .is_some_and(|stamp| stamp.flags & Stamp::SEARCHED != 0)
    }

    pub fn searched(&self) -> Searched {
        const { assert!(PAGE_SIZE <= u128::BITS as usize) };
        let marks = |stamps: &Vec<Stamp>| {
            stamps.iter().enumerate().fold(0, |marks, (i, stamp)| {
                marks | u128::from(stamp.flags & Stamp::SEARCHED != 0) << i
            })
        };
        Searched {
            view: self.view.clone(),
            marks: self.stamps.iter().map(marks).collect(),
        }
    }

    pub fn retain(&mut self, keep: impl Fn(&Utf8Path) -> bool) -> bool {
        self.retain_pages(0..self.view.pages.len(), keep)
    }

    fn retain_pages(
        &mut self,
        range: std::ops::Range<usize>,
        keep: impl Fn(&Utf8Path) -> bool,
    ) -> bool {
        let before = self.view.len;
        for i in range.rev() {
            let keys = &self.view.pages[i].keys;
            let mut mask = [false; PAGE_SIZE];
            let mut kept = 0;
            for (bit, key) in mask.iter_mut().zip(keys.iter()) {
                *bit = keep(key.as_str().into());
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
            page.keys = Arc::new(page.keys.select(&mask));
            apply(&mut page.values, &mask);
            apply(&mut self.stamps[i], &mask);
            view.compact(i, Some(&mut self.stamps));
        }
        self.view.len != before
    }
}

/// Unlike the standard search this branches on every comparison. Comparing
/// paths is slow, and the processor can start on the next one before the last
/// has finished.
fn search_keys<'a>(
    len: usize,
    key: &PathStr,
    text: impl Fn(usize) -> &'a PathStr,
) -> Result<usize, usize> {
    let (mut low, mut high) = (0, len);
    while low < high {
        let mid = low + (high - low) / 2;
        match text(mid).cmp(key) {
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

fn subtree(root: &PathKey) -> impl Fn(&Utf8Path) -> bool + '_ {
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

    fn rows(view: &SourcePages) -> impl Iterator<Item = (&str, &SourceContent)> {
        view.iter().map(|(key, value)| (key.as_str(), value))
    }

    fn is_items(path: &PathStr) -> bool {
        is_within(path.as_str(), "BP/items")
    }

    #[test]
    fn page_paths_match_a_list_of_strings() {
        let mut paths = Paths::default();
        let mut plain = Vec::<String>::new();
        let check = |paths: &Paths, plain: &[String]| {
            assert!(paths.iter().map(PathStr::as_str).eq(plain));
            assert_eq!(paths.end() as usize, paths.text.len());
        };
        for i in 0..PAGE_SIZE {
            let (at, path) = (i * 7 % (i + 1), format!("雪/x{}", "a".repeat(i % 5)));
            paths.insert(at, &path);
            plain.insert(at, path);
            check(&paths, &plain);
        }
        assert_eq!(paths.ends.capacity(), PAGE_SIZE);
        assert_eq!(paths.text.capacity(), paths.text.len());
        let mut right = paths.split_off(50);
        let mut plain_right = plain.split_off(50);
        check(&paths, &plain);
        for at in [0, 20, right.len() - 3] {
            right.remove(at);
            plain_right.remove(at);
            check(&right, &plain_right);
        }
        paths.append(&right);
        plain.append(&mut plain_right);
        check(&paths, &plain);
        let mask = (0..plain.len()).map(|i| i % 3 == 1).collect::<Vec<_>>();
        let mut bits = mask.iter();
        plain.retain(|_| *bits.next().unwrap());
        check(&paths.select(&mask), &plain);
        check(&paths.split_off(paths.len()), &[]);
    }

    #[test]
    #[cfg(target_pointer_width = "64")]
    fn a_saved_file_costs_its_path_an_offset_and_its_source() {
        assert_eq!(size_of::<SourceContent>(), 24);
        let key = |i: usize| PathKey::new(format!("BP/entities/{i:05}.json"));
        let mut one_by_one = SavedSources::default();
        for i in 0..1000 {
            one_by_one.insert(key(i), "{}".into(), None);
        }
        let bulk = SourcePages::from_sorted((0..1000).map(|i| (key(i), "{}".into())));
        for view in [&bulk, &*one_by_one.view] {
            assert!(rows(view).eq(rows(&bulk)));
            for page in view
                .pages
                .iter()
                .filter(|page| page.values.len() == PAGE_SIZE)
            {
                assert_eq!(page.keys.text.capacity(), PAGE_SIZE * 22);
                assert_eq!(page.keys.ends.capacity(), PAGE_SIZE);
                assert_eq!(page.values.capacity(), PAGE_SIZE);
            }
        }
    }

    #[test]
    fn stamps_keep_every_bit_without_padding() {
        for version in [None, Some(FileVersion(0)), Some(FileVersion(u128::MAX))] {
            let metadata = FsMetadata {
                is_dir: true,
                len: u64::MAX,
                modified_ns: None,
                version,
            };
            let mut stamp = Stamp::new(Some(metadata.clone()));
            stamp.flags |= Stamp::SEARCHED;
            assert_eq!(stamp.metadata(), Some(metadata));
            stamp.renew(Stamp::default());
            assert_eq!(stamp.metadata(), None);
            assert_eq!(stamp.flags, Stamp::SEARCHED);
        }
        assert_eq!(size_of::<Stamp>(), 26);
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
            let stamp = files.get(path).unwrap().1;
            assert_eq!(stamp.is_none(), is_items(path));
        }
        assert!(files.forget(&root));
        assert_eq!(files.view.len(), 2400);
        assert!(!files.forget(&root));
        assert!(files
            .view
            .iter()
            .eq(old.iter().filter(|(path, _)| !is_items(path))));
        for (path, _) in files.view.iter() {
            let stamp = files.get(path).unwrap().1.unwrap();
            assert!(path.as_str().ends_with(&format!("/{:04}", stamp.len)));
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
            assert!(page.keys.ends.capacity().max(page.values.capacity()) <= PAGE_SIZE);
        }
        for (start, pages) in starts.iter().zip(view.pages.windows(2)) {
            let start = PathStr::new(start);
            assert!(pages[0].keys.get(pages[0].keys.len() - 1) < start);
            assert!(start <= pages[1].keys.get(0));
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
                assert!(rows(&files.view).eq(expected
                    .iter()
                    .map(|(key, (value, _))| (key.as_str(), value))));
                for (path, (source, stamp)) in &expected {
                    let found = files.get(path.as_path_str());
                    assert_eq!(found, Some((source, stamp.clone())));
                }
                held.push_back((files.view.clone(), expected.clone()));
                if held.len() > 3 {
                    let (view, then) = held.pop_front().unwrap();
                    assert!(
                        rows(&view).eq(then.iter().map(|(key, (value, _))| (key.as_str(), value)))
                    );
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
            assert!(files.view.pages.len() <= 8);
            let room = |page: &Arc<Page>| page.keys.ends.capacity() + page.values.capacity();
            assert!(files.view.pages.iter().map(room).sum::<usize>() <= 4 * 400);
            let text = |page: &Arc<Page>| page.keys.text.capacity();
            assert!(files.view.pages.iter().map(text).sum::<usize>() <= 4 * 200 * 13);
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
            assert!(rows(&before).eq(held.iter().map(|(key, (value, _))| (key.as_str(), value))));
            assert_eq!(files.view.len(), expected.len());
            assert!(rows(&files.view).eq(expected
                .iter()
                .map(|(key, (value, _))| (key.as_str(), value))));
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
        assert!(rows(&files.view).eq(expected.iter().map(|(key, value)| (key.as_str(), value))));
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
        assert!(rows(&files.view).eq(expected.iter().map(|(key, value)| (key.as_str(), value))));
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
