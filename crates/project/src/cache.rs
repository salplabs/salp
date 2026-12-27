//! Persistent ownership and fingerprints of successfully published outputs.
//! Transform memoization belongs to the query database.

use std::borrow::Cow;
use std::collections::{btree_map::Entry, BTreeMap, BTreeSet};

use camino::{Utf8Path, Utf8PathBuf};
use salp_cache::{hash, CacheCatalog};
use salp_fs::{PathKey, ProjectFs};
use salp_project_config::BuildMode;
use serde::{Deserialize, Serialize};

const CACHE_VERSION: u8 = salp_cache::CACHE_FORMAT_VERSION;

#[cfg(feature = "native")]
pub(crate) fn should_hash_in_parallel(lengths: impl Iterator<Item = usize>) -> bool {
    // XXH3-128 hashes ~10 GB/s per core; below ~2 MiB waking Rayon costs more
    // than hashing sequentially.
    let mut largest = 0;
    let mut total = 0;
    for length in lengths {
        largest = largest.max(length);
        total += length;
        if total - largest >= 2 * 1024 * 1024 {
            return true;
        }
    }
    false
}

/// How long after its last modification an output's time is trusted. Like
/// git's racy-clean rule, an output written shortly before it was checked
/// could change again within the filesystem's timestamp granularity (two
/// seconds on FAT) without its time changing, so it is read again next time.
const SETTLED_NS: u128 = 2_000_000_000;

#[derive(Debug, Default, Serialize, Deserialize)]
struct CacheFile {
    version: u8,
    #[serde(default)]
    entries: BTreeMap<String, CachedOutput>,
    #[serde(default)]
    observed: BTreeMap<String, u64>,
}

/// [`CacheFile`] serialized from borrowed entries.
#[derive(Serialize)]
struct CacheFileRef<'a> {
    version: u8,
    entries: &'a BTreeMap<String, CachedOutput>,
    #[serde(skip_serializing_if = "BTreeMap::is_empty")]
    observed: &'a BTreeMap<String, u64>,
}

/// The manifests of a publication that isn't saved yet. Like [`CacheFile`] it
/// says what Salp owns, which can't be computed again, so it holds for every
/// Salp version that reads its format.
#[derive(Serialize, Deserialize)]
struct PublishingFile<'a> {
    version: u8,
    manifests: Cow<'a, BTreeMap<String, Vec<CachedOutput>>>,
}

/// Cache key of an output path; borrowed unless it has backslashes.
fn entry_key(output: &Utf8Path) -> Cow<'_, str> {
    let path = output.as_str();
    if path.contains('\\') {
        Cow::Owned(path.replace('\\', "/"))
    } else {
        Cow::Borrowed(path)
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, salsa::SalsaValue)]
pub(crate) struct CachedOutput {
    pub(crate) length: u64,
    pub(crate) fingerprint: String,
}

impl CachedOutput {
    pub(crate) fn from_bytes(bytes: &[u8]) -> Self {
        Self {
            length: bytes.len() as u64,
            fingerprint: hash(bytes),
        }
    }
}

/// Versioned ownership and output hashes for one compile mode.
#[derive(Debug, Clone)]
pub struct BuildCache {
    mode: BuildMode,
    entries: BTreeMap<String, CachedOutput>,
    /// Modification time of each output when it was last read and found to
    /// hold its entry's bytes: while size and time are unchanged, a build
    /// trusts the output without reading it. Dropped when the entry changes.
    observed: BTreeMap<String, u64>,
    /// Entries recorded or removed since the cache was last saved. They hold
    /// even where the saved file says otherwise.
    unsaved: BTreeSet<String>,
    /// What else each pack manifest may hold: what a publication that isn't
    /// saved yet writes, also one an earlier process never finished, and what
    /// the other mode or another process published.
    publishing: BTreeMap<String, Vec<CachedOutput>>,
    /// Whether this mode's file of `publishing` exists.
    noted: bool,
    dirty: bool,
}

pub(crate) fn is_manifest(output: &Utf8Path) -> bool {
    output.file_name() == Some("manifest.json")
}

fn filename(mode: BuildMode) -> String {
    format!("{}.json", mode.as_str())
}

fn publishing_filename(mode: BuildMode) -> String {
    format!("{}_publishing.json", mode.as_str())
}

/// What builds of `mode` that never saved their cache were writing to pack manifests.
async fn load_publishing(
    fs: &dyn ProjectFs,
    mode: BuildMode,
) -> Option<BTreeMap<String, Vec<CachedOutput>>> {
    CacheCatalog::project()
        .build()
        .load::<PublishingFile>(fs, &publishing_filename(mode))
        .await
        .filter(|file| file.version == CACHE_VERSION)
        .map(|file| file.manifests.into_owned())
}

async fn load_file(fs: &dyn ProjectFs, mode: BuildMode) -> Option<CacheFile> {
    CacheCatalog::project()
        .build()
        .load::<CacheFile>(fs, &filename(mode))
        .await
        .filter(|cache| cache.version == CACHE_VERSION)
}

impl BuildCache {
    pub fn empty(mode: BuildMode) -> Self {
        Self {
            mode,
            entries: BTreeMap::new(),
            observed: BTreeMap::new(),
            unsaved: BTreeSet::new(),
            publishing: BTreeMap::new(),
            noted: false,
            dirty: false,
        }
    }

    /// The saved cache with what this one hasn't saved yet: another process may
    /// have saved since, but only this one knows its own latest outputs.
    pub(crate) async fn reload(&self, fs: &dyn ProjectFs) -> Self {
        let mut cache = Self::load(fs, self.mode).await;
        cache.adopt_unsaved(self);
        cache
    }

    /// An unloaded cache of `mode` with only what this one hasn't saved yet.
    pub(crate) fn reopened(&self, mode: BuildMode) -> Self {
        let mut cache = Self::empty(mode);
        cache.adopt_unsaved(self);
        cache
    }

    fn adopt_unsaved(&mut self, previous: &Self) {
        for key in &previous.unsaved {
            // Another process may have written this manifest after it was
            // recorded here, and that pack is this project's own as well.
            if let Some(saved) = self.entries.get(key).filter(|saved| {
                is_manifest(Utf8Path::new(key)) && previous.entries.get(key) != Some(saved)
            }) {
                let outputs = self.publishing.entry(key.clone()).or_default();
                outputs.push(saved.clone());
            }
            match previous.entries.get(key) {
                Some(entry) => {
                    self.record_encoded(Utf8Path::new(key), entry.clone());
                    // Unsaved however the saved entry came to equal it.
                    self.unsaved.insert(key.clone());
                    if let Some(&modified) = previous.observed.get(key) {
                        self.observed.insert(key.clone(), modified);
                    }
                }
                None => {
                    self.remove(Utf8Path::new(key));
                    self.unsaved.insert(key.clone());
                }
            }
            self.dirty = true;
        }
    }

    pub async fn load(fs: &dyn ProjectFs, mode: BuildMode) -> Self {
        // Carry ownership across modes so release can remove development-only
        // maps when they publish to the same target. The active mode wins on
        // shared paths; output owners filter roots before removing files.
        let other = match mode {
            BuildMode::Debug => BuildMode::Production,
            BuildMode::Production => BuildMode::Debug,
        };
        let (file, inherited, publishing, other_publishing) = futures_util::future::join4(
            load_file(fs, mode),
            load_file(fs, other),
            load_publishing(fs, mode),
            load_publishing(fs, other),
        )
        .await;
        let file = file.unwrap_or_default();
        let mut cache = Self {
            mode,
            entries: file.entries,
            observed: file.observed,
            unsaved: BTreeSet::new(),
            noted: publishing.is_some(),
            publishing: publishing.unwrap_or_default(),
            dirty: false,
        };
        for (path, outputs) in other_publishing.into_iter().flatten() {
            cache.publishing.entry(path).or_default().extend(outputs);
        }
        if let Some(inherited) = inherited {
            for (path, output) in inherited.entries {
                match cache.entries.entry(path) {
                    Entry::Vacant(entry) => {
                        entry.insert(output);
                        cache.dirty = true;
                    }
                    // The other mode may have published last.
                    Entry::Occupied(entry)
                        if is_manifest(Utf8Path::new(entry.key())) && *entry.get() != output =>
                    {
                        let outputs = cache.publishing.entry(entry.key().clone()).or_default();
                        outputs.push(output);
                    }
                    Entry::Occupied(_) => {}
                }
            }
        }
        cache
    }

    pub async fn is_hit(&self, fs: &dyn ProjectFs, output: &Utf8Path, bytes: &[u8]) -> bool {
        let Some(expected_hash) = self.validation_hash(output, bytes) else {
            return false;
        };
        Self::output_matches_hash(fs, output, &expected_hash).await
    }

    pub fn validation_hash(&self, output: &Utf8Path, bytes: &[u8]) -> Option<String> {
        let record = CachedOutput::from_bytes(bytes);
        self.matches_record(output, &record)
            .then_some(record.fingerprint)
    }

    pub(crate) fn was_published(&self, output: &Utf8Path) -> bool {
        self.entries.contains_key(&*entry_key(output))
    }

    pub(crate) fn matches_record(&self, output: &Utf8Path, expected: &CachedOutput) -> bool {
        self.entries.get(&*entry_key(output)) == Some(expected)
    }

    /// Whether Salp wrote these bytes to a name that differs from `output` only
    /// in case, as before its pack was renamed so.
    pub(crate) fn owns_respelled(&self, output: &Utf8Path, bytes: &[u8]) -> bool {
        let found = CachedOutput::from_bytes(bytes);
        let name = salp_fs::caseless(output);
        let published = self.publishing.iter();
        let published = published.filter(|(_, outputs)| outputs.contains(&found));
        let entries = self.entries.iter().filter(|(_, entry)| **entry == found);
        published
            .map(|(path, _)| path)
            .chain(entries.map(|(path, _)| path))
            .any(|path| salp_fs::caseless(Utf8Path::new(path)) == name)
    }

    /// Ownership is valid only while the previously published bytes still exist.
    pub fn owns_bytes(&self, output: &Utf8Path, bytes: &[u8]) -> bool {
        let found = CachedOutput::from_bytes(bytes);
        self.matches_record(output, &found)
            || self
                .publishing
                .get(&*entry_key(output))
                .is_some_and(|outputs| outputs.contains(&found))
    }

    /// Save which bytes the pack manifests among `writes` to `output_fs` are
    /// about to get, also halfway through. If this process ends before it saves
    /// the cache, the next one still knows those packs as its own.
    pub(crate) async fn note_publishing<'a>(
        &mut self,
        fs: &dyn ProjectFs,
        output_fs: &dyn ProjectFs,
        writes: impl Iterator<Item = (&'a Utf8Path, &'a [u8])>,
    ) {
        let mut added = false;
        for (path, bytes) in writes.filter(|(path, _)| is_manifest(path)) {
            let current = output_fs.read(path).await.unwrap_or_default();
            if current == bytes && self.owns_bytes(path, bytes) {
                continue;
            }
            // A new file is empty until its bytes arrive, and a longer one is cut
            // to their length first.
            let mut states = vec![
                CachedOutput::from_bytes(bytes),
                CachedOutput::from_bytes(b""),
            ];
            if current.len() > bytes.len() {
                states.push(CachedOutput::from_bytes(&current[..bytes.len()]));
            }
            let outputs = self
                .publishing
                .entry(entry_key(path).into_owned())
                .or_default();
            for output in states {
                if !outputs.contains(&output) {
                    outputs.push(output);
                    added = true;
                }
            }
        }
        if added {
            self.noted |= CacheCatalog::project()
                .build()
                .save(
                    fs,
                    &publishing_filename(self.mode),
                    &PublishingFile {
                        version: CACHE_VERSION,
                        manifests: Cow::Borrowed(&self.publishing),
                    },
                )
                .await
                .is_ok();
        }
    }

    /// Rewriting an output invalidates the old time even on a repair that
    /// leaves the cache entry (the expected bytes) unchanged.
    pub(crate) fn forget_time(&mut self, output: &Utf8Path) {
        if self.observed.remove(&*entry_key(output)).is_some() {
            self.dirty = true;
        }
    }

    /// When `output` was last seen holding its entry's bytes.
    #[cfg(any(feature = "native", test))]
    pub(crate) fn observed(&self, output: &Utf8Path) -> Option<u64> {
        self.observed.get(&*entry_key(output)).copied()
    }

    /// Stamped outputs are sorted by cache key. Walk their times once,
    /// skipping keys from other targets, instead of searching per output.
    pub(crate) fn observed_sorted<'a>(
        &'a self,
        outputs: &'a [(&str, &CachedOutput)],
    ) -> impl Iterator<Item = Option<u64>> + 'a {
        let start = outputs.first().map_or("", |(path, _)| *path);
        let mut times = self
            .observed
            .range::<str, _>((std::ops::Bound::Included(start), std::ops::Bound::Unbounded))
            .peekable();
        outputs.iter().map(move |&(path, _)| {
            while times.next_if(|(key, _)| key.as_str() < path).is_some() {}
            times
                .next_if(|(key, _)| key.as_str() == path)
                .map(|(_, time)| *time)
        })
    }

    /// The records were read before preparation reloaded the cache. Only
    /// transfer times that still describe that entry. These keys come
    /// directly from the cache, so they already use normalized slashes.
    #[cfg(not(target_arch = "wasm32"))]
    pub(crate) fn observe_matching(
        &mut self,
        times: impl Iterator<Item = (Utf8PathBuf, CachedOutput, u64)>,
    ) {
        for (path, record, time) in times {
            if self.entries.get(path.as_str()) == Some(&record) {
                self.dirty |= self.observed.insert(path.into_string(), time) != Some(time);
            }
        }
    }

    /// Record that `output`, modified at `modified_ns`, holds its entry's bytes.
    pub(crate) fn observe(&mut self, output: &Utf8Path, modified_ns: u64) {
        let key = entry_key(output);
        if !self.entries.contains_key(&*key) {
            return;
        }
        if self.observed.get(&*key) != Some(&modified_ns) {
            self.observed.insert(key.into_owned(), modified_ns);
            self.dirty = true;
        }
    }

    pub async fn output_matches_hash(
        fs: &dyn ProjectFs,
        output: &Utf8Path,
        expected_hash: &str,
    ) -> bool {
        fs.read(output)
            .await
            .map(|existing| hash(&existing) == expected_hash)
            .unwrap_or(false)
    }

    pub fn record(&mut self, output: &Utf8Path, bytes: &[u8]) {
        self.record_encoded(output, CachedOutput::from_bytes(bytes));
    }

    pub(crate) fn record_encoded(&mut self, output: &Utf8Path, entry: CachedOutput) {
        let key = entry_key(output);
        if self.entries.get(&*key) != Some(&entry) {
            self.observed.remove(&*key);
            self.unsaved.insert(key.to_string());
            self.entries.insert(key.into_owned(), entry);
            self.dirty = true;
        }
    }

    /// Apply a publication: record every written output, then drop removals.
    pub(crate) fn record_published(
        &mut self,
        records: &[(Utf8PathBuf, CachedOutput)],
        removals: &BTreeSet<PathKey>,
    ) {
        // A dev rebuild publishes a few outputs; update those in place. A
        // full build publishes most of the cache; merge it in one pass.
        if records.len() * 8 < self.entries.len() {
            for (path, record) in records {
                self.record_encoded(path, record.clone());
            }
        } else {
            self.merge_records(records);
        }
        for path in removals {
            self.remove(path);
        }
    }

    fn merge_records(&mut self, records: &[(Utf8PathBuf, CachedOutput)]) {
        let mut updates = records
            .iter()
            .map(|(path, record)| (entry_key(path), record))
            .collect::<Vec<_>>();
        // Stable, so the last record of a path is the last of its run.
        updates.sort_by(|left, right| left.0.cmp(&right.0));
        let mut updates = updates.into_iter().peekable();
        let mut previous = std::mem::take(&mut self.entries).into_iter().peekable();
        let mut merged = Vec::with_capacity(previous.len() + updates.len());
        while let Some((key, mut record)) = updates.next() {
            while let Some((_, later)) = updates.next_if(|(next, _)| *next == key) {
                record = later;
            }
            while let Some(entry) = previous.next_if(|(path, _)| path.as_str() < &*key) {
                merged.push(entry);
            }
            match previous.next_if(|(path, _)| path.as_str() == &*key) {
                Some((path, existing)) => {
                    if existing != *record {
                        self.observed.remove(&path);
                        self.unsaved.insert(path.clone());
                        self.dirty = true;
                    }
                    merged.push((path, record.clone()));
                }
                None => {
                    self.dirty = true;
                    self.unsaved.insert(key.to_string());
                    merged.push((key.into_owned(), record.clone()));
                }
            }
        }
        merged.extend(previous);
        self.entries = merged.into_iter().collect();
    }

    pub fn remove(&mut self, output: &Utf8Path) {
        let key = salp_fs::normalize_slashes(output.as_str());
        self.observed.remove(&key);
        if self.entries.remove(&key).is_some() {
            self.unsaved.insert(key);
            self.dirty = true;
        }
    }

    pub fn outputs_under(&self, root: &Utf8Path) -> Vec<Utf8PathBuf> {
        self.entries_under(root)
            .map(|(path, _)| Utf8PathBuf::from(path))
            .collect()
    }

    /// Owned outputs at or below `root`, in key order. Keys are normalized
    /// strings, so outputs under `root` are one contiguous range of them.
    pub(crate) fn entries_under<'a>(
        &'a self,
        root: &Utf8Path,
    ) -> impl Iterator<Item = (&'a str, &'a CachedOutput)> + 'a {
        let root = salp_fs::normalize_slashes(root.as_str());
        let root = match root.trim_end_matches('/') {
            "." => String::new(),
            trimmed => trimmed.to_owned(),
        };
        self.entries
            .range::<str, _>((
                std::ops::Bound::Included(root.as_str()),
                std::ops::Bound::Unbounded,
            ))
            .take_while({
                let root = root.clone();
                move |(path, _)| path.starts_with(root.as_str())
            })
            .filter(move |(path, _)| salp_fs::is_within(path, &root))
            .map(|(path, output)| (path.as_str(), output))
    }

    pub async fn save(&mut self, fs: &dyn ProjectFs) {
        let store = CacheCatalog::project().build();
        if self.dirty {
            let payload = CacheFileRef {
                version: CACHE_VERSION,
                entries: &self.entries,
                observed: &self.observed,
            };
            if store
                .save(fs, &filename(self.mode), &payload)
                .await
                .is_err()
            {
                return;
            }
            self.dirty = false;
            self.unsaved.clear();
        }
        if self.noted {
            let note = store.path(&publishing_filename(self.mode));
            self.noted = fs.remove_file(&note).await.is_err();
        }
        self.publishing.clear();
    }
}

/// A timestamp must already be settled when validation starts. A slow read
/// must not age a recent write into a trusted timestamp.
pub(crate) struct OutputTimes<T = usize> {
    cutoff: u128,
    paths: Vec<Utf8PathBuf>,
    candidates: Vec<(T, u64, u64)>,
}

impl OutputTimes {
    pub(crate) fn start() -> Self {
        let now = web_time::SystemTime::now()
            .duration_since(web_time::UNIX_EPOCH)
            .unwrap_or_default()
            .as_nanos();
        Self {
            cutoff: now.saturating_sub(SETTLED_NS),
            paths: Vec::new(),
            candidates: Vec::new(),
        }
    }

    pub(crate) fn settled(&self, time: u64) -> bool {
        u128::from(time) < self.cutoff
    }

    pub(crate) fn checked(
        &mut self,
        index: usize,
        path: &Utf8Path,
        len: u64,
        metadata: salp_fs::FsMetadata,
    ) {
        let Some(time) = metadata.modified_ns.and_then(|t| u64::try_from(t).ok()) else {
            return;
        };
        if self.settled(time) && !metadata.is_dir && metadata.len == len {
            self.paths.push(path.to_owned());
            self.candidates.push((index, len, time));
        }
    }

    #[cfg(not(target_arch = "wasm32"))]
    pub(crate) fn with_records(
        self,
        outputs: &[(&str, &CachedOutput)],
    ) -> OutputTimes<CachedOutput> {
        OutputTimes {
            cutoff: self.cutoff,
            paths: self.paths,
            candidates: self
                .candidates
                .into_iter()
                .map(|(index, len, time)| (outputs[index].1.clone(), len, time))
                .collect(),
        }
    }

    #[cfg(any(feature = "native", test))]
    pub(crate) async fn confirmed(self, fs: &dyn ProjectFs) -> Vec<(usize, u64)> {
        self.verified(fs)
            .await
            .map(|(_, index, time)| (index, time))
            .collect()
    }
}

impl<T> OutputTimes<T> {
    /// The open file's metadata can predate the read. Keep its time only
    /// if the path still describes the same size and time after the read.
    pub(crate) async fn verified(
        self,
        fs: &dyn ProjectFs,
    ) -> impl Iterator<Item = (Utf8PathBuf, T, u64)> {
        let current = if self.paths.is_empty() {
            Vec::new()
        } else {
            fs.metadata_batch(&self.paths).await.unwrap_or_default()
        };
        self.paths
            .into_iter()
            .zip(self.candidates)
            .zip(current)
            .filter_map(|((path, (value, len, time)), meta)| {
                let meta = meta?;
                (!meta.is_dir && meta.len == len && meta.modified_ns == Some(u128::from(time)))
                    .then_some((path, value, time))
            })
    }
}

#[cfg(test)]
mod tests {
    use std::sync::Arc;

    use salp_fs::{MemFs, ProjectFs};

    use super::*;

    #[cfg(not(target_arch = "wasm32"))]
    #[test]
    fn observations_follow_only_the_records_that_were_verified() {
        let mut cache = BuildCache::empty(BuildMode::Production);
        let path = Utf8Path::new("out/a");
        cache.record(path, b"new");
        cache.observe_matching(
            [
                (path.to_owned(), CachedOutput::from_bytes(b"old"), 1),
                ("out/removed".into(), CachedOutput::from_bytes(b"x"), 2),
            ]
            .into_iter(),
        );
        assert!(cache.observed.is_empty());
    }

    #[test]
    fn sorted_observations_skip_unrelated_targets_and_gaps() {
        let mut cache = BuildCache::empty(BuildMode::Production);
        let record = CachedOutput::from_bytes(b"x");
        for (path, time) in [("a", 1), ("c", 2), ("d", 3), ("f", 4), ("h", 5)] {
            cache.record_encoded(Utf8Path::new(path), record.clone());
            cache.observe(Utf8Path::new(path), time);
        }
        let outputs = ["b", "c", "e", "f", "g"].map(|path| (path, &record));
        assert_eq!(
            cache.observed_sorted(&outputs).collect::<Vec<_>>(),
            [None, Some(2), None, Some(4), None]
        );
    }

    #[test]
    fn published_batches_merge_like_single_records() {
        let record = |bytes: &[u8]| CachedOutput::from_bytes(bytes);
        let mut cache = BuildCache::empty(BuildMode::Production);
        for path in ["out/a", "out/c", "out/gone"] {
            cache.record(Utf8Path::new(path), b"old");
        }
        cache.dirty = false;
        // Unchanged entries leave the cache clean.
        cache.record_published(
            &[
                ("out/c".into(), record(b"old")),
                ("out/a".into(), record(b"old")),
            ],
            &BTreeSet::new(),
        );
        assert!(!cache.dirty);

        let records = [
            ("out/c".into(), record(b"first")),
            ("out\\b".into(), record(b"b")),
            ("out/c".into(), record(b"last")),
        ];
        cache.record_published(&records, &BTreeSet::from([PathKey::from("out/gone")]));
        assert!(cache.dirty);
        let entries = cache
            .entries
            .iter()
            .map(|(path, output)| (path.as_str(), output.clone()))
            .collect::<Vec<_>>();
        assert_eq!(
            entries,
            [
                ("out/a", record(b"old")),
                ("out/b", record(b"b")),
                ("out/c", record(b"last")),
            ]
        );
    }

    #[test]
    fn outputs_under_a_root_exclude_name_prefixed_siblings() {
        let mut cache = BuildCache::empty(BuildMode::Production);
        for path in [
            "out",
            "out/BP/a.json",
            "out-old/BP/a.json",
            "outer.json",
            "build/x",
        ] {
            cache.record(Utf8Path::new(path), b"x");
        }
        assert_eq!(
            cache.outputs_under(Utf8Path::new("out")),
            ["out", "out/BP/a.json"].map(Utf8PathBuf::from)
        );
        assert_eq!(
            cache.outputs_under(Utf8Path::new("out/")),
            ["out", "out/BP/a.json"].map(Utf8PathBuf::from)
        );
        assert_eq!(cache.outputs_under(Utf8Path::new(".")).len(), 5);
    }

    #[tokio::test]
    async fn persisted_entry_requires_matching_output_bytes() {
        let source = Arc::new(MemFs::default());
        let output = Arc::new(MemFs::with_files([("out/a.json", b"one".as_slice())]));
        let path = Utf8Path::new("out/a.json");
        let mut cache = BuildCache::load(source.as_ref(), BuildMode::Debug).await;
        cache.record(path, b"one");
        cache.save(source.as_ref()).await;

        let cache = BuildCache::load(source.as_ref(), BuildMode::Debug).await;
        assert!(cache.is_hit(output.as_ref(), path, b"one").await);
        output.write(path, b"changed").await.unwrap();
        assert!(!cache.is_hit(output.as_ref(), path, b"one").await);
    }

    #[tokio::test]
    async fn corrupt_manifest_is_a_cold_cache() {
        let source = Arc::new(MemFs::with_files([(
            "salp/.local/cache/build/production.json",
            b"not json".as_slice(),
        )]));
        let output = Arc::new(MemFs::with_files([("out/a.json", b"one".as_slice())]));
        let cache = BuildCache::load(source.as_ref(), BuildMode::Production).await;
        assert!(
            !cache
                .is_hit(output.as_ref(), Utf8Path::new("out/a.json"), b"one")
                .await
        );
    }

    #[tokio::test]
    async fn legacy_transform_records_do_not_erase_output_ownership() {
        let manifest = serde_json::to_vec(&serde_json::json!({
            "version": CACHE_VERSION,
            "entries": {"out/a.json": {"length": 3, "fingerprint": hash(b"one")}},
            "transforms": {"BP/a.json": "obsolete-transform-record"}
        }))
        .unwrap();
        let source =
            MemFs::with_files([("salp/.local/cache/build/debug.json", manifest.as_slice())]);
        let mut cache = BuildCache::load(&source, BuildMode::Debug).await;
        assert!(cache
            .validation_hash(Utf8Path::new("out/a.json"), b"one")
            .is_some());
        cache.record(Utf8Path::new("out/b.json"), b"two");
        cache.save(&source).await;
        let saved: serde_json::Value = serde_json::from_slice(
            &source
                .read(Utf8Path::new("salp/.local/cache/build/debug.json"))
                .await
                .unwrap(),
        )
        .unwrap();
        assert_eq!(
            saved,
            serde_json::json!({
                "version": CACHE_VERSION,
                "entries": {
                    "out/a.json": {"length": 3, "fingerprint": hash(b"one")},
                    "out/b.json": {"length": 3, "fingerprint": hash(b"two")},
                },
            })
        );
    }

    #[tokio::test]
    async fn both_modes_inherit_ownership_without_replacing_the_active_fingerprint() {
        for mode in [BuildMode::Debug, BuildMode::Production] {
            let source = MemFs::default();
            for (name, bytes) in [
                ("debug", b"dev".as_slice()),
                ("production", b"release".as_slice()),
            ] {
                source
                    .write(
                        &Utf8PathBuf::from(format!("salp/.local/cache/build/{name}.json")),
                        &serde_json::to_vec(&serde_json::json!({
                            "version": CACHE_VERSION,
                            "entries": {
                                (format!("out/{name}.json")): {"length": bytes.len(), "fingerprint": hash(bytes)},
                                "out/shared.json": {"length": bytes.len(), "fingerprint": hash(bytes)},
                            },
                        }))
                        .unwrap(),
                    )
                    .await
                    .unwrap();
            }
            let mut cache = BuildCache::load(&source, mode).await;
            assert_eq!(cache.outputs_under(Utf8Path::new("out")).len(), 3);
            let active: &[u8] = match mode {
                BuildMode::Debug => b"dev",
                BuildMode::Production => b"release",
            };
            assert_eq!(
                cache.validation_hash(Utf8Path::new("out/shared.json"), active),
                Some(hash(active))
            );
            // Inherited ownership must persist even without new outputs.
            cache.save(&source).await;
            let saved: serde_json::Value = serde_json::from_slice(
                &source
                    .read(&Utf8PathBuf::from(format!(
                        "salp/.local/cache/build/{}.json",
                        mode.as_str()
                    )))
                    .await
                    .unwrap(),
            )
            .unwrap();
            assert_eq!(saved["version"], CACHE_VERSION);
            assert_eq!(saved["entries"].as_object().unwrap().len(), 3);
            assert_eq!(
                saved["entries"]["out/shared.json"]["fingerprint"],
                hash(active)
            );
        }
    }

    #[tokio::test]
    async fn incompatible_versions_do_not_confer_output_ownership() {
        let manifest = serde_json::to_vec(&serde_json::json!({
            "version": 5,
            "entries": {"out/a.json": {"length": 3, "fingerprint": hash(b"one")}},
        }))
        .unwrap();
        let source = MemFs::with_files([
            ("salp/.local/cache/build/debug.json", manifest.as_slice()),
            (
                "salp/.local/cache/build/production.json",
                manifest.as_slice(),
            ),
        ]);
        for mode in [BuildMode::Debug, BuildMode::Production] {
            assert!(BuildCache::load(&source, mode)
                .await
                .outputs_under(Utf8Path::new("out"))
                .is_empty());
        }
    }
}
