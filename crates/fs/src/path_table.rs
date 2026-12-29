//! Interned project paths.
//!
//! Build structures key the same few thousand paths over and over. A
//! [`PathTable`] canonicalizes each path once, stores its text in one arena and
//! hands out a dense [`FileId`]; structures then key by `u32` and index plain
//! `Vec`s instead of comparing strings. An id stays the same until its owner
//! releases it, so retained sessions keep ids across rebuilds; a released id
//! and its text are reused for later paths, so a long session holds only the
//! paths it still refers to.
//!
//! The table also keeps its ids in [`PathKey`] order. Lookups by text are a
//! binary search, and every directory is one contiguous run of that order.
//! Callers on hot paths should carry ids instead of looking paths up.

use std::cmp::Ordering;
use std::fmt;

use camino::Utf8Path;

use crate::path_key::{canonical_path_str, is_canonical, PathKey, PathStr};

/// Dense id of a path in one [`PathTable`].
#[derive(Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub struct FileId(u32);

impl FileId {
    /// Bounds for range queries over `(FileId, FileId)` pairs.
    pub const MIN: Self = Self(0);
    pub const MAX: Self = Self(u32::MAX);

    pub fn index(self) -> usize {
        self.0 as usize
    }
}

impl fmt::Debug for FileId {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "FileId({})", self.0)
    }
}

/// New ids wait in the recent run until it outgrows this share of the
/// sorted run, so merging stays amortized constant work per path.
const RECENT_SHARE: usize = 8;
const MIN_RECENT: usize = 32;

/// Text of released ids is compacted away once it is at least this much and
/// at least half the arena.
const MIN_GARBAGE: usize = 4096;

/// Span of a released id.
const FREE: (u32, u32) = (u32::MAX, u32::MAX);

/// Arena of canonical paths with dense ids that stay stable until released.
#[derive(Clone, Default)]
pub struct PathTable {
    text: String,
    /// Each id's path as a range of `text`, or [`FREE`].
    spans: Vec<(u32, u32)>,
    /// Ids in path order.
    sorted: Vec<FileId>,
    /// Ids added since the last merge, also in path order.
    recent: Vec<FileId>,
    /// Released ids, reused before new ones.
    free: Vec<FileId>,
    /// Bytes of `text` no live id covers.
    garbage: usize,
}

impl PathTable {
    pub fn new() -> Self {
        Self::default()
    }

    /// Table of `paths` with ids in the order given. Canonical, strictly
    /// monotone input builds the ordered run in linear time. Only the ID
    /// run is reversed for descending input, never the caller's IDs.
    pub fn from_paths<I>(paths: I) -> (Self, Vec<FileId>)
    where
        I: IntoIterator,
        I::Item: AsRef<str>,
    {
        let mut table = Self::default();
        let mut paths = paths.into_iter();
        let count = paths.size_hint().0;
        table.spans.reserve_exact(count);
        table.sorted.reserve_exact(count);
        let mut ids = Vec::with_capacity(count);
        let mut direction = Ordering::Equal;
        while let Some(path) = paths.next() {
            let path = path.as_ref();
            let follows = is_canonical(path)
                && table.sorted.last().is_none_or(|&last| {
                    let order = table.cmp_to(last, PathStr::new_unchecked(path));
                    if direction == Ordering::Equal {
                        direction = order;
                    }
                    order != Ordering::Equal && order == direction
                });
            if !follows {
                // A duplicate, alias or change of direction needs normal
                // lookup against the prefix already assigned IDs.
                if direction == Ordering::Greater {
                    table.sorted.reverse();
                }
                ids.push(table.intern(path));
                ids.extend(paths.map(|path| table.intern(path)));
                return (table, ids);
            }
            let id = table.push_text(path);
            table.sorted.push(id);
            ids.push(id);
        }
        if direction == Ordering::Greater {
            table.sorted.reverse();
        }
        (table, ids)
    }

    /// Number of ids handed out, released ones included.
    pub fn len(&self) -> usize {
        self.spans.len()
    }

    pub fn is_empty(&self) -> bool {
        self.spans.is_empty()
    }

    /// Number of paths currently interned.
    pub fn live(&self) -> usize {
        self.spans.len() - self.free.len()
    }

    /// A fresh or released id holding `path` at the end of the arena.
    fn push_text(&mut self, path: &str) -> FileId {
        let start = u32::try_from(self.text.len()).expect("path arena under 4 GiB");
        self.text.push_str(path);
        let span = (
            start,
            u32::try_from(self.text.len()).expect("path arena under 4 GiB"),
        );
        match self.free.pop() {
            Some(id) => {
                self.spans[id.index()] = span;
                id
            }
            None => {
                self.spans.push(span);
                FileId(u32::try_from(self.spans.len() - 1).expect("fewer than 2^32 paths"))
            }
        }
    }

    /// Id of `path`, adding it when new.
    pub fn intern(&mut self, path: impl AsRef<str>) -> FileId {
        let path = canonical_path_str(path.as_ref());
        // Discovery usually feeds a sorted stream. A small out-of-order
        // prefix (for example config.json) can remain in the recent run.
        let key = PathStr::new_unchecked(&path);
        if self
            .sorted
            .last()
            .is_none_or(|&last| self.cmp_to(last, key).is_lt())
            && self
                .recent
                .first()
                .is_none_or(|&first| self.cmp_to(first, key).is_gt())
        {
            let id = self.push_text(&path);
            self.sorted.push(id);
            return id;
        }
        let position = match self.find(&path) {
            Ok(id) => return id,
            Err(position) => position,
        };
        let id = self.push_text(&path);
        self.recent.insert(position, id);
        if self.recent.len() > MIN_RECENT.max(self.sorted.len() / RECENT_SHARE) {
            self.merge_recent();
        }
        id
    }

    /// Id of `path` when interned.
    pub fn get(&self, path: impl AsRef<str>) -> Option<FileId> {
        self.find(&canonical_path_str(path.as_ref())).ok()
    }

    /// The id of canonical `path`, or its insertion position in `recent`.
    fn find(&self, path: &str) -> Result<FileId, usize> {
        let path = PathStr::new_unchecked(path);
        let search = |run: &[FileId]| run.binary_search_by(|&id| self.cmp_to(id, path));
        if let Ok(index) = search(&self.sorted) {
            return Ok(self.sorted[index]);
        }
        search(&self.recent).map(|index| self.recent[index])
    }

    #[inline]
    fn cmp_to(&self, id: FileId, path: &PathStr) -> Ordering {
        PathStr::new_unchecked(self.str(id)).cmp(path)
    }

    fn merge_recent(&mut self) {
        let mut merged = Vec::with_capacity(self.sorted.len() + self.recent.len());
        let (mut sorted, mut recent) =
            (self.sorted.iter().peekable(), self.recent.iter().peekable());
        while let (Some(&&left), Some(&&right)) = (sorted.peek(), recent.peek()) {
            if self.cmp_to(left, PathStr::new_unchecked(self.str(right))) == Ordering::Less {
                merged.push(left);
                sorted.next();
            } else {
                merged.push(right);
                recent.next();
            }
        }
        merged.extend(sorted.chain(recent));
        self.sorted = merged;
        self.recent.clear();
    }

    /// The two ordered runs each contain at most one range under a
    /// canonical root. Ordinary updates leave the order and IDs intact.
    fn subtree(&self, run: &[FileId], root: &PathKey) -> std::ops::Range<usize> {
        let start = run.partition_point(|&id| self.cmp_to(id, root.as_path_str()).is_lt());
        let count =
            run[start..].partition_point(|&id| crate::is_within(self.str(id), root.as_str()));
        start..start + count
    }

    /// IDs at or below a canonical root. No ordering between runs.
    pub fn within(&self, root: &PathKey) -> impl Iterator<Item = FileId> + '_ {
        self.sorted[self.subtree(&self.sorted, root)]
            .iter()
            .chain(&self.recent[self.subtree(&self.recent, root)])
            .copied()
    }

    /// Remove a subtree without scanning unrelated IDs. As with [Self::release],
    /// the caller must retire any references before another insertion.
    pub fn release_subtree(&mut self, root: &PathKey) {
        let sorted = self.subtree(&self.sorted, root);
        let recent = self.subtree(&self.recent, root);
        for id in self.sorted.drain(sorted).chain(self.recent.drain(recent)) {
            let (start, end) = std::mem::replace(&mut self.spans[id.index()], FREE);
            self.garbage += (end - start) as usize;
            self.free.push(id);
        }
        self.compact_if_needed();
    }

    /// Release just this path, preserving any children. Removing an ID
    /// shifts the suffix of one run, without inspecting its path strings.
    pub fn release_path(&mut self, path: &Utf8Path) {
        let path = canonical_path_str(path.as_str());
        let key = PathStr::new_unchecked(&path);
        let id = if let Ok(i) = self.sorted.binary_search_by(|&id| self.cmp_to(id, key)) {
            self.sorted.remove(i)
        } else if let Ok(i) = self.recent.binary_search_by(|&id| self.cmp_to(id, key)) {
            self.recent.remove(i)
        } else {
            return;
        };
        let (start, end) = std::mem::replace(&mut self.spans[id.index()], FREE);
        self.garbage += (end - start) as usize;
        self.free.push(id);
        self.compact_if_needed();
    }

    /// Forget `ids`, each live and listed once; later paths reuse them. The
    /// caller guarantees that nothing refers to them any more.
    pub fn release(&mut self, ids: &[FileId]) {
        if ids.is_empty() {
            return;
        }
        for &id in ids {
            let (start, end) = self.spans[id.index()];
            debug_assert_ne!((start, end), FREE, "{id:?} released twice");
            self.garbage += (end - start) as usize;
            self.spans[id.index()] = FREE;
        }
        let spans = &self.spans;
        self.sorted.retain(|id| spans[id.index()] != FREE);
        self.recent.retain(|id| spans[id.index()] != FREE);
        self.free.extend_from_slice(ids);
        self.compact_if_needed();
    }

    fn compact_if_needed(&mut self) {
        if self.garbage >= MIN_GARBAGE && self.garbage * 2 >= self.text.len() {
            self.compact();
        }
    }

    /// Copy live text into a fresh arena; ids keep their values.
    fn compact(&mut self) {
        let mut text = String::with_capacity(self.text.len() - self.garbage);
        for span in &mut self.spans {
            if *span == FREE {
                continue;
            }
            let start = text.len() as u32;
            text.push_str(&self.text[span.0 as usize..span.1 as usize]);
            *span = (start, text.len() as u32);
        }
        self.text = text;
        self.garbage = 0;
    }

    fn str(&self, id: FileId) -> &str {
        let (start, end) = self.spans[id.index()];
        debug_assert_ne!((start, end), FREE, "{id:?} was released");
        &self.text[start as usize..end as usize]
    }

    /// Canonical path of `id`.
    pub fn path(&self, id: FileId) -> &Utf8Path {
        Utf8Path::new(self.str(id))
    }

    /// Owned key of `id`, without checking its canonical text again.
    pub fn key(&self, id: FileId) -> PathKey {
        PathKey::from_canonical(self.str(id))
    }

    /// Every id handed out, in id order, released ones included; their slots
    /// in id-indexed columns are empty.
    pub fn ids(&self) -> impl ExactSizeIterator<Item = FileId> {
        (0..self.spans.len() as u32).map(FileId)
    }

    /// Whether `id` holds a path rather than being released.
    pub fn is_live(&self, id: FileId) -> bool {
        self.spans.get(id.index()).is_some_and(|&span| span != FREE)
    }
}

impl fmt::Debug for PathTable {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_map()
            .entries(
                self.ids()
                    .filter(|&id| self.is_live(id))
                    .map(|id| (id, self.str(id))),
            )
            .finish()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn interning_is_canonical_and_stable() {
        let mut table = PathTable::new();
        let a = table.intern("BP/entities/a.json");
        let b = table.intern("BP\\entities\\b.json");
        assert_ne!(a, b);
        assert_eq!(table.intern("BP/./entities/a.json"), a);
        assert_eq!(table.get("BP/entities/b.json"), Some(b));
        assert_eq!(table.get("BP/entities/c.json"), None);
        assert_eq!(table.path(b), "BP/entities/b.json");
        assert_eq!(table.path(a), "BP/entities/a.json");
        assert_eq!(table.len(), 2);
    }

    #[test]
    fn lookups_find_paths_on_both_sides_of_a_merge() {
        let mut table = PathTable::new();
        // Interleaved order forces merges to interleave both runs.
        let paths: Vec<String> = (0..500)
            .map(|index| format!("BP/{}/entity-{index}.json", index % 7))
            .collect();
        let ids: Vec<_> = paths.iter().map(|path| table.intern(path)).collect();
        assert!(!table.sorted.is_empty() && table.sorted.len() + table.recent.len() == 500);
        for (path, id) in paths.iter().zip(&ids) {
            assert_eq!(table.get(path), Some(*id));
            assert_eq!(table.intern(path), *id);
            assert_eq!(table.path(*id), path.as_str());
        }
        assert_eq!(table.get("BP/0"), None);
        table.merge_recent();
        let order: Vec<_> = table.sorted.iter().map(|&id| table.key(id)).collect();
        assert!(order.windows(2).all(|pair| pair[0] < pair[1]));
    }

    #[test]
    fn sorted_input_is_taken_in_order_and_unsorted_input_interned() {
        let (table, ids) = PathTable::from_paths(["a", "a/b", "a-b"]);
        assert_eq!(ids, [FileId(0), FileId(1), FileId(2)]);
        assert_eq!(table.sorted, ids);
        assert!(table.recent.is_empty());

        let (table, ids) = PathTable::from_paths(["b", "a", "a\\c", "b"]);
        assert_eq!(ids, [FileId(0), FileId(1), FileId(2), FileId(0)]);
        assert_eq!(table.get("a/c"), Some(FileId(2)));
        assert_eq!(table.get("b"), Some(FileId(0)));
    }

    #[test]
    fn descending_discovery_keeps_input_ids_even_when_the_order_breaks() {
        let (table, ids) = PathTable::from_paths(["b", "a-b", "a/b", "a"]);
        assert_eq!(ids, [FileId(0), FileId(1), FileId(2), FileId(3)]);
        assert_eq!(table.sorted, [ids[3], ids[2], ids[1], ids[0]]);
        assert!(table.recent.is_empty());
        for tail in ["a/b", "a/./b", "c"] {
            let (table, ids) = PathTable::from_paths(["b", "a-b", "a/b", tail, "b"]);
            assert_eq!(ids[3], if tail == "c" { FileId(3) } else { ids[2] });
            assert_eq!(table.get("b"), Some(ids[0]));
            assert_eq!(ids[4], ids[0]);
        }
    }

    #[test]
    fn a_path_that_is_not_canonical_ends_the_sorted_input() {
        let (table, ids) = PathTable::from_paths(["a", "b\\c", "b//d", "c/"]);
        assert_eq!(ids, [FileId(0), FileId(1), FileId(2), FileId(3)]);
        assert_eq!(table.path(ids[1]), "b/c");
        assert_eq!(table.path(ids[3]), "c");
    }

    #[test]
    fn order_places_directories_before_name_prefixed_siblings() {
        let mut table = PathTable::new();
        for path in ["a-b", "a/c", "a", "a/b/c"] {
            table.intern(path);
        }
        table.merge_recent();
        let order: Vec<_> = table.sorted.iter().map(|&id| table.str(id)).collect();
        assert_eq!(order, ["a", "a/b/c", "a/c", "a-b"]);
    }

    #[test]
    fn bulk_ids_match_incremental_interning_and_recycling_is_owner_local() {
        let paths = (0..4096)
            .map(|i| format!("BP/{:03}/./é-{}.json", i % 19, i % 97))
            .collect::<Vec<_>>();
        let mut reference = PathTable::new();
        let expected = paths
            .iter()
            .map(|p| reference.intern(p))
            .collect::<Vec<_>>();
        let (mut table, ids) = PathTable::from_paths(&paths);
        assert_eq!(ids, expected);
        let reader = table.clone();
        let old = ids[0];
        table.release(&[old]);
        let reused = table.intern("BP/new.json");
        assert_eq!(reused, old);
        assert_eq!(reader.path(old), "BP/000/é-0.json");
        assert_eq!(table.path(reused), "BP/new.json");
        assert_eq!(table.get(&paths[0]), None);
    }

    #[test]
    fn subtree_matches_a_scan_across_both_runs_and_recycling() {
        let (mut table, _) = PathTable::from_paths((0..512).map(|i| format!("BP/é/{i:03}.json")));
        let sibling = table.intern("BP/é-extra");
        let nested = table.intern("BP/é/001/a");
        table.intern("BP/é");
        let root = PathKey::from("BP/é");
        assert!(!table.recent.is_empty());
        for path in ["", "BP", "BP/é", "BP/é/001", "BP/É", "BP/é-"] {
            let mut ids = table.within(&PathKey::from(path)).collect::<Vec<_>>();
            ids.sort_unstable();
            assert_eq!(
                ids,
                table
                    .ids()
                    .filter(|&id| crate::is_within(table.str(id), path))
                    .collect::<Vec<_>>()
            );
        }
        table.release_path(Utf8Path::new("BP/é"));
        assert!(table.is_live(nested));
        table.release_subtree(&root);
        assert_eq!(table.live(), 1);
        assert_eq!(table.str(sibling), "BP/é-extra");
        assert_eq!(table.garbage, 0);
        let length = table.len();
        for i in 0..513 {
            table.intern(format!("RP/{i}"));
        }
        assert_eq!(table.len(), length);
        assert_eq!(table.within(&root).count(), 0);
    }

    #[test]
    fn released_ids_are_reused_and_their_text_compacted() {
        let mut table = PathTable::new();
        let ids = (0..200)
            .map(|index| table.intern(format!("BP/entities/entity-{index:03}.json")))
            .collect::<Vec<_>>();
        let kept = ids[7];
        let released = ids
            .iter()
            .copied()
            .filter(|&id| id != kept)
            .collect::<Vec<_>>();
        let arena = table.text.len();
        table.release(&released);
        assert_eq!(table.live(), 1);
        assert!(!table.is_live(ids[0]) && table.is_live(kept));
        assert!(table.text.len() < arena / 10, "garbage was compacted");
        assert_eq!(table.path(kept), "BP/entities/entity-007.json");
        assert_eq!(table.get("BP/entities/entity-000.json"), None);

        // New paths take released ids instead of growing the table.
        let reused = table.intern("RP/textures/a.png");
        assert!(released.contains(&reused));
        assert_eq!(table.len(), 200);
        assert_eq!(table.get("RP/textures/a.png"), Some(reused));
        assert_eq!(table.intern("BP/entities/entity-007.json"), kept);
        table.merge_recent();
        let order: Vec<_> = table.sorted.iter().map(|&id| table.str(id)).collect();
        assert_eq!(order, ["BP/entities/entity-007.json", "RP/textures/a.png"]);
    }
}
