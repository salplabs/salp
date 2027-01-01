//! The names a project gives one kind of thing, kept in order while files
//! change.

use std::cmp::Ordering;
use std::sync::atomic::{AtomicU64, Ordering::Relaxed};
use std::sync::Arc;

/// Names per chunk after a bulk build, and the most one may grow to.
const FILL: usize = 64;
const FULL: usize = 128;

/// Sorted, distinct names, each with the files that have it, in path order.
///
/// Names are packed in chunks behind `Arc`s: a clone is one pointer, and a
/// change copies the chunks of the names it adds or removes and the list of
/// chunks. Files are slots of `paths`, which their owner never moves.
#[derive(Clone, Default)]
pub struct Names(Arc<Table>);

#[derive(Clone, Default)]
struct Table {
    chunks: Vec<Arc<Chunk>>,
    /// How many names each chunk and those before it have.
    ends: Vec<u32>,
    /// Files with at least one of the names.
    files: usize,
    paths: Arc<Vec<Arc<str>>>,
    /// Moves when a name appears or disappears. No two tables with different
    /// names have the same one.
    epoch: u64,
    /// The same for which files have which name.
    files_epoch: u64,
}

#[derive(Default)]
struct Chunk {
    text: Box<str>,
    /// Where each name ends in `text`.
    ends: Box<[u32]>,
    /// Parallel to `ends`.
    files: Box<[Files]>,
}

/// The files of one name. Most names have one.
#[derive(Clone, PartialEq, Eq)]
enum Files {
    One(u32),
    Many(Arc<[u32]>),
}

impl Files {
    fn new(slots: &[u32]) -> Self {
        match slots {
            [slot] => Self::One(*slot),
            slots => Self::Many(slots.into()),
        }
    }

    fn as_slice(&self) -> &[u32] {
        match self {
            Self::One(slot) => std::slice::from_ref(slot),
            Self::Many(slots) => slots,
        }
    }
}

fn next_epoch() -> u64 {
    // The empty default has 0.
    static NEXT: AtomicU64 = AtomicU64::new(1);
    NEXT.fetch_add(1, Relaxed)
}

impl Chunk {
    fn new<'a>(names: impl Iterator<Item = (&'a str, Files)>) -> Arc<Self> {
        let (mut text, mut ends, mut files) = (String::new(), Vec::new(), Vec::new());
        for (name, slots) in names {
            text.push_str(name);
            ends.push(u32::try_from(text.len()).expect("names fit in u32 offsets"));
            files.push(slots);
        }
        Arc::new(Self {
            text: text.into(),
            ends: ends.into(),
            files: files.into(),
        })
    }

    fn len(&self) -> usize {
        self.ends.len()
    }

    fn name(&self, at: usize) -> &str {
        let start = at.checked_sub(1).map_or(0, |before| self.ends[before]);
        &self.text[start as usize..self.ends[at] as usize]
    }

    fn find(&self, name: &str) -> Result<usize, usize> {
        search(self.len(), |at| self.name(at).cmp(name))
    }

    fn iter(&self) -> impl Iterator<Item = (&str, &Files)> + Clone {
        (0..self.len()).map(|at| (self.name(at), &self.files[at]))
    }
}

fn search(len: usize, compare: impl Fn(usize) -> Ordering) -> Result<usize, usize> {
    let (mut low, mut high) = (0, len);
    while low < high {
        let middle = low + (high - low) / 2;
        match compare(middle) {
            Ordering::Less => low = middle + 1,
            Ordering::Greater => high = middle,
            Ordering::Equal => return Ok(middle),
        }
    }
    Err(low)
}

impl Names {
    fn new(chunks: Vec<Arc<Chunk>>, files: usize, paths: Arc<Vec<Arc<str>>>) -> Self {
        let mut table = Table {
            chunks,
            files,
            paths,
            epoch: next_epoch(),
            files_epoch: next_epoch(),
            ..Table::default()
        };
        table.count();
        Self(Arc::new(table))
    }

    /// The names of `pairs`, each `(name, slot)` once and sorted by name, then
    /// by the path of the slot; `files` is how many slots they have.
    pub fn from_pairs(pairs: &[(&str, u32)], files: usize, paths: Arc<Vec<Arc<str>>>) -> Self {
        if pairs.is_empty() {
            return Self::default();
        }
        let mut names = pairs.chunk_by(|a, b| a.0 == b.0).map(|group| {
            let slots: Vec<u32> = group.iter().map(|(_, slot)| *slot).collect();
            (group[0].0, Files::new(&slots))
        });
        let mut chunks = Vec::new();
        loop {
            let chunk = Chunk::new(names.by_ref().take(FILL));
            if chunk.len() == 0 {
                break;
            }
            chunks.push(chunk);
        }
        Self::new(chunks, files, paths)
    }

    /// Names with the paths of the files that have each.
    pub(crate) fn with_paths(names: impl IntoIterator<Item = (String, Vec<String>)>) -> Self {
        let mut names: Vec<_> = names.into_iter().collect();
        names.sort_by(|a, b| a.0.cmp(&b.0));
        names.dedup_by(|b, a| a.0 == b.0);
        let mut paths: Vec<Arc<str>> = Vec::new();
        let mut chunks = Vec::new();
        for names in names.chunks(FILL) {
            chunks.push(Chunk::new(names.iter().map(|(name, files)| {
                let start = paths.len() as u32;
                paths.extend(files.iter().map(|path| Arc::from(path.as_str())));
                let slots: Vec<u32> = (start..paths.len() as u32).collect();
                (name.as_str(), Files::new(&slots))
            })));
        }
        if chunks.is_empty() {
            return Self::default();
        }
        Self::new(chunks, paths.len(), Arc::new(paths))
    }

    /// The names after the file at `slot` had `old` and now has `new`, both
    /// sorted and distinct. `paths` are those of every slot now.
    pub fn change<'a>(
        &mut self,
        slot: u32,
        old: impl Iterator<Item = &'a str>,
        new: impl Iterator<Item = &'a str>,
        paths: &Arc<Vec<Arc<str>>>,
    ) {
        let (mut old, mut new) = (old.peekable(), new.peekable());
        let had = old.peek().is_some();
        let has = new.peek().is_some();
        let epoch = self.0.epoch;
        let mut changed = false;
        loop {
            let order = match (old.peek(), new.peek()) {
                (Some(a), Some(b)) => a.cmp(b),
                (Some(_), None) => Ordering::Less,
                (None, Some(_)) => Ordering::Greater,
                (None, None) => break,
            };
            if order == Ordering::Equal {
                old.next();
                new.next();
                continue;
            }
            let table = Arc::make_mut(&mut self.0);
            if !std::mem::replace(&mut changed, true) {
                table.files_epoch = next_epoch();
                table.paths = Arc::clone(paths);
            }
            match order {
                Ordering::Less => table.set(old.next().unwrap(), slot, false),
                _ => table.set(new.next().unwrap(), slot, true),
            }
        }
        if changed {
            let table = Arc::make_mut(&mut self.0);
            table.files = table.files + usize::from(has) - usize::from(had);
            if table.epoch != epoch {
                table.count();
            }
        }
    }

    pub fn len(&self) -> usize {
        self.0.ends.last().map_or(0, |end| *end as usize)
    }

    pub fn is_empty(&self) -> bool {
        self.0.ends.is_empty()
    }

    /// How many files have one of the names.
    pub fn file_count(&self) -> usize {
        self.0.files
    }

    /// See [`Self::same_names`].
    pub fn epoch(&self) -> u64 {
        self.0.epoch
    }

    /// Like [`Self::epoch`], and also moves when a file gains or loses a name
    /// another file has.
    pub fn files_epoch(&self) -> u64 {
        self.0.files_epoch
    }

    pub fn contains(&self, name: &str) -> bool {
        self.0.find(name).is_some()
    }

    /// The slots of the files that have `name`, in path order.
    pub fn slots(&self, name: &str) -> &[u32] {
        self.0
            .find(name)
            .map_or(&[], |(chunk, at)| self.0.chunks[chunk].files[at].as_slice())
    }

    /// The paths of the files that have `name`, in order.
    pub fn paths(&self, name: &str) -> impl ExactSizeIterator<Item = &str> + Clone {
        self.path_list(self.slots(name))
    }

    fn path_list<'a>(
        &'a self,
        slots: &'a [u32],
    ) -> impl ExactSizeIterator<Item = &'a str> + Clone + 'a {
        slots.iter().map(|&slot| &*self.0.paths[slot as usize])
    }

    /// Every name in order.
    pub fn iter(&self) -> impl Iterator<Item = &str> + Clone {
        let chunks = self.0.chunks.iter();
        chunks.flat_map(|chunk| (0..chunk.len()).map(|at| chunk.name(at)))
    }

    /// Every name in order, with the paths of its files.
    pub fn entries(
        &self,
    ) -> impl Iterator<Item = (&str, impl ExactSizeIterator<Item = &str> + Clone)> {
        let chunks = self.0.chunks.iter();
        chunks
            .flat_map(|chunk| chunk.iter())
            .map(|(name, files)| (name, self.path_list(files.as_slice())))
    }

    /// The name at `index` in order.
    pub fn get(&self, index: usize) -> Option<&str> {
        let at = self.0.ends.partition_point(|end| *end as usize <= index);
        let start = at.checked_sub(1).map_or(0, |before| self.0.ends[before]);
        Some(self.0.chunks.get(at)?.name(index - start as usize))
    }

    pub fn to_vec(&self) -> Vec<String> {
        self.iter().map(str::to_owned).collect()
    }

    /// Whether both are one table, not merely equal ones.
    pub(crate) fn is(&self, other: &Self) -> bool {
        Arc::ptr_eq(&self.0, &other.0)
    }

    /// Whether both have the same names. Epochs answer it for a table that did
    /// not change; others compare the chunks they don't share.
    pub fn same_names(&self, other: &Self) -> bool {
        self.0.epoch == other.0.epoch
            || self
                .same_chunks(other, |a, b| a.text == b.text && a.ends == b.ends)
                .unwrap_or_else(|| self.iter().eq(other.iter()))
    }

    /// [`Self::same_names`], in the same files.
    pub fn same_files(&self, other: &Self) -> bool {
        let same = |a: &Chunk, b: &Chunk| {
            a.text == b.text
                && a.ends == b.ends
                && a.files.iter().zip(&b.files).all(|(a, b)| {
                    let b = other.path_list(b.as_slice());
                    self.path_list(a.as_slice()).eq(b)
                })
        };
        self.0.files_epoch == other.0.files_epoch
            || self.same_chunks(other, same).unwrap_or_else(|| {
                let mut pairs = self.entries().zip(other.entries());
                pairs.all(|((a, a_files), (b, b_files))| a == b && a_files.eq(b_files))
            })
    }

    /// Whether all chunks are the same, or `None` when they are cut in other
    /// places. A shared chunk's slots stand for the same files in both: a slot
    /// is only used again after its file left every chunk.
    fn same_chunks(&self, other: &Self, same: impl Fn(&Chunk, &Chunk) -> bool) -> Option<bool> {
        if self.len() != other.len() {
            return Some(false);
        }
        let chunks = || self.0.chunks.iter().zip(&other.0.chunks);
        (self.0.chunks.len() == other.0.chunks.len() && chunks().all(|(a, b)| a.len() == b.len()))
            .then(|| chunks().all(|(a, b)| Arc::ptr_eq(a, b) || same(a, b)))
    }
}

impl Table {
    /// The chunk and place of `name`.
    fn find(&self, name: &str) -> Option<(usize, usize)> {
        let chunk = self.chunk_of(name);
        let at = self.chunks.get(chunk)?.find(name).ok()?;
        Some((chunk, at))
    }

    /// The last chunk starting at or before `name`.
    fn chunk_of(&self, name: &str) -> usize {
        match search(self.chunks.len(), |at| self.chunks[at].name(0).cmp(name)) {
            Ok(at) => at,
            Err(at) => at.saturating_sub(1),
        }
    }

    /// Add `slot` to the files of `name`, or remove it.
    fn set(&mut self, name: &str, slot: u32, add: bool) {
        let index = self.chunk_of(name);
        let Some(chunk) = self.chunks.get(index).cloned() else {
            debug_assert!(add, "a removed name is in the table");
            if add {
                self.epoch = next_epoch();
                self.chunks
                    .push(Chunk::new([(name, Files::One(slot))].into_iter()));
            }
            return;
        };
        let names = chunk.iter().map(|(name, files)| (name, files.clone()));
        let place = chunk.find(name);
        let Ok(at) = place else {
            debug_assert!(add, "a removed name is in the table");
            let Err(at) = place else { return };
            if !add {
                return;
            }
            self.epoch = next_epoch();
            let (before, after) = (names.clone().take(at), names.skip(at));
            let names = before.chain([(name, Files::One(slot))]).chain(after);
            self.replace(index..index + 1, chunk.len() + 1, names);
            return;
        };
        let held = chunk.files[at].as_slice();
        let path = |slot: u32| &*self.paths[slot as usize];
        let place = held.binary_search_by(|held| path(*held).cmp(path(slot)));
        let files = match (place, add) {
            (Err(to), true) => Files::Many([&held[..to], &[slot], &held[to..]].concat().into()),
            (Ok(_), false) if held.len() == 1 => {
                self.epoch = next_epoch();
                let names = names
                    .enumerate()
                    .filter(|(other, _)| *other != at)
                    .map(|(_, name)| name);
                let left = chunk.len() - 1;
                // Small neighbours join, so removals leave no trail of them.
                match self.chunks.get(index + 1).cloned() {
                    Some(next) if left + next.len() <= FILL => {
                        let all = names.chain(next.iter().map(|(n, files)| (n, files.clone())));
                        self.replace(index..index + 2, left + next.len(), all);
                    }
                    _ => self.replace(index..index + 1, left, names),
                }
                return;
            }
            (Ok(from), false) => Files::new(&[&held[..from], &held[from + 1..]].concat()),
            _ => {
                debug_assert!(false, "a file has each of its names once");
                return;
            }
        };
        let mut all = chunk.files.clone();
        all[at] = files;
        self.chunks[index] = Arc::new(Chunk {
            text: chunk.text.clone(),
            ends: chunk.ends.clone(),
            files: all,
        });
    }

    fn count(&mut self) {
        let mut end = 0;
        self.ends.clear();
        self.ends.extend(self.chunks.iter().map(|chunk| {
            end += chunk.len() as u32;
            end
        }));
    }

    /// Put `len` names in place of a run of chunks.
    fn replace<'a>(
        &mut self,
        range: std::ops::Range<usize>,
        len: usize,
        mut names: impl Iterator<Item = (&'a str, Files)>,
    ) {
        let first = if len > FULL { len / 2 } else { len };
        let chunks = [first, len - first]
            .into_iter()
            .filter(|len| *len != 0)
            .map(|len| Chunk::new(names.by_ref().take(len)))
            .collect::<Vec<_>>();
        self.chunks.splice(range, chunks);
    }
}

/// Sorted and distinct names of no file.
impl<S: AsRef<str>> FromIterator<S> for Names {
    fn from_iter<I: IntoIterator<Item = S>>(names: I) -> Self {
        Self::with_paths(
            names
                .into_iter()
                .map(|name| (name.as_ref().to_owned(), Vec::new())),
        )
    }
}

/// See [`Names::same_names`].
impl PartialEq for Names {
    fn eq(&self, other: &Self) -> bool {
        self.same_names(other)
    }
}
impl Eq for Names {}

impl std::hash::Hash for Names {
    fn hash<H: std::hash::Hasher>(&self, state: &mut H) {
        state.write_usize(self.len());
        self.iter().for_each(|name| name.hash(state));
    }
}

impl std::fmt::Debug for Names {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_list().entries(self.iter()).finish()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::{BTreeMap, BTreeSet};

    fn paths(count: u32) -> Arc<Vec<Arc<str>>> {
        // Slots are not in path order.
        let path = |slot: u32| format!("{:04}", (slot * 7919) % count).into();
        Arc::new((0..count).map(path).collect())
    }

    /// A table of `files`, which are names by slot, built at once.
    fn built(files: &BTreeMap<u32, BTreeSet<String>>, paths: &Arc<Vec<Arc<str>>>) -> Names {
        let mut pairs: Vec<(&str, u32)> = files
            .iter()
            .flat_map(|(slot, names)| names.iter().map(|name| (name.as_str(), *slot)))
            .collect();
        pairs.sort_by_key(|(name, slot)| (*name, &paths[*slot as usize]));
        let having = files.values().filter(|names| !names.is_empty()).count();
        Names::from_pairs(&pairs, having, Arc::clone(paths))
    }

    fn assert_same(changed: &Names, fresh: &Names) {
        assert_eq!(changed.to_vec(), fresh.to_vec());
        assert!(changed.same_names(fresh) && changed.same_files(fresh));
        assert_eq!(changed.len(), fresh.len());
        assert_eq!(changed.file_count(), fresh.file_count());
        for (at, (name, files)) in changed.entries().enumerate() {
            assert_eq!(changed.get(at), Some(name));
            assert_eq!(changed.slots(name), fresh.slots(name), "{name}");
            assert!(files.clone().is_sorted() && files.eq(fresh.paths(name)));
        }
        assert!(changed
            .0
            .chunks
            .iter()
            .all(|c| (1..=FULL).contains(&c.len())));
    }

    #[test]
    fn random_changes_equal_a_fresh_build_and_move_epochs_only_for_real_ones() {
        let mut seed = 0x9e37_79b9_u32;
        let mut next = move |bound: u32| {
            seed ^= seed << 13;
            seed ^= seed >> 17;
            seed ^= seed << 5;
            seed % bound
        };
        let count = 97;
        let paths = paths(count);
        let mut files: BTreeMap<u32, BTreeSet<String>> = BTreeMap::new();
        let mut names = Names::default();
        for round in 0..4000 {
            // Grow, then shrink to nothing.
            let most = if round < 2500 { 12 } else { 1 };
            let slot = next(count);
            let new: BTreeSet<String> =
                (0..next(most)).map(|_| format!("n{}", next(700))).collect();
            let old = files.insert(slot, new.clone()).unwrap_or_default();
            let before = names.clone();
            let held = before.to_vec();
            let old_names = old.iter().map(String::as_str);
            names.change(slot, old_names, new.iter().map(String::as_str), &paths);
            assert_eq!(before.epoch() == names.epoch(), held == names.to_vec());
            assert_eq!(before.files_epoch() == names.files_epoch(), old == new);
            // A clone keeps what it had.
            assert_eq!(before.to_vec(), held);
            if round % 16 == 0 {
                assert_same(&names, &built(&files, &paths));
            }
        }
        assert_same(&names, &built(&files, &paths));
        for (slot, old) in files {
            names.change(slot, old.iter().map(String::as_str), [].into_iter(), &paths);
        }
        assert!(names.is_empty() && names.0.chunks.is_empty() && names.file_count() == 0);
    }

    /// The work of one renamed name is its chunk, however many there are.
    #[test]
    fn a_change_copies_one_or_two_chunks_at_any_size() {
        for files in [1500, 6000] {
            let paths = paths(files);
            let held = (0..files).map(|slot| (slot, [format!("demo:e{slot:05}")].into()));
            let mut names = built(&held.collect(), &paths);
            let before = names.clone();
            let new = ["demo:e00700x"];
            names.change(700, ["demo:e00700"].into_iter(), new.into_iter(), &paths);
            let kept = |chunk: &&Arc<Chunk>| before.0.chunks.iter().any(|c| Arc::ptr_eq(c, chunk));
            assert_eq!(names.0.chunks.iter().filter(|c| !kept(c)).count(), 1);
            assert_eq!(names.0.chunks.len(), files.div_ceil(FILL as u32) as usize);
        }
    }
}
