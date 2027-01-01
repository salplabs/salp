//! Persistent ownership and fingerprints of successfully published outputs.
//! Loads and compiled scripts stay with the build session's sources.

use std::borrow::Cow;
use std::collections::{btree_map::Entry, BTreeMap, BTreeSet};

use camino::{Utf8Path, Utf8PathBuf};
use salp_cache::ownership::{self, Owned};
use salp_cache::{hash, hash128, CacheCatalog};
use salp_fs::{FsMetadata, PathKey, ProjectFs};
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

/// The file earlier versions of Salp kept, read once to convert it.
#[derive(Deserialize)]
struct JsonFile {
    version: u8,
    #[serde(default)]
    entries: BTreeMap<String, CachedOutput>,
    #[serde(default)]
    observed: BTreeMap<String, u64>,
}

/// What a mode's file holds.
#[derive(Default)]
struct SavedFile {
    entries: BTreeMap<String, CachedOutput>,
    observed: BTreeMap<String, u64>,
    /// Set when all of it could be read and later saves can add to it.
    saved: Option<Saved>,
    json: bool,
}

/// A mode's file as this process last saw it.
#[derive(Debug, Clone)]
struct Saved {
    /// Another process can leave a file of the same length, but not the same time.
    metadata: FsMetadata,
    /// The part before its log.
    base: u64,
}

/// The manifests of a publication that isn't saved yet. Like a mode's file it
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

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub(crate) struct CachedOutput {
    pub(crate) length: u64,
    #[serde(with = "hex")]
    pub(crate) fingerprint: u128,
}

/// A fingerprint in JSON.
mod hex {
    use serde::{Deserialize, Deserializer, Serializer};

    pub(super) fn serialize<S: Serializer>(value: &u128, to: S) -> Result<S::Ok, S::Error> {
        to.collect_str(&format_args!("{value:032x}"))
    }

    pub(super) fn deserialize<'de, D: Deserializer<'de>>(from: D) -> Result<u128, D::Error> {
        let text = std::borrow::Cow::<str>::deserialize(from)?;
        salp_cache::parse_hash(&text)
            .ok_or_else(|| serde::de::Error::custom("not an output fingerprint"))
    }
}

impl CachedOutput {
    pub(crate) fn from_bytes(bytes: &[u8]) -> Self {
        Self {
            length: bytes.len() as u64,
            fingerprint: hash128(bytes),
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
    /// Other entries the saved file lacks: ones the other mode's file had, and
    /// ones with another observed time. The saved file wins over these.
    touched: BTreeSet<String>,
    /// Outputs taken over from the other mode's file, which this mode's lacks.
    inherited: BTreeSet<String>,
    /// The file as this cache last read or wrote it.
    saved: Option<Saved>,
    /// Saving this publication took over records from another writer.
    pub(crate) merged: bool,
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
    format!("{}.outputs", mode.as_str())
}

fn json_filename(mode: BuildMode) -> String {
    format!("{}.json", mode.as_str())
}

/// Held while a process adds to a mode's file or replaces it.
const LOCK: &str = "outputs.lock";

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

async fn load_file(fs: &dyn ProjectFs, mode: BuildMode) -> SavedFile {
    let store = CacheCatalog::project().build();
    let path = store.path(&filename(mode));
    // Before the file is read, so a change meanwhile shows later.
    let metadata = fs.metadata(&path).await.ok();
    read_ownership(fs, &store, mode, &path, metadata)
        .await
        .unwrap_or_default()
}

async fn read_ownership(
    fs: &dyn ProjectFs,
    store: &salp_cache::CacheStore,
    mode: BuildMode,
    path: &Utf8Path,
    metadata: Option<FsMetadata>,
) -> Option<SavedFile> {
    let json = json_filename(mode);
    let binary = match fs.read(path).await {
        Ok(bytes) => {
            let modified = metadata.as_ref().and_then(|meta| meta.modified_ns);
            let file = read_file(&bytes, metadata)?;
            // A previous CLI may have published more files since the conversion.
            let Ok(legacy) = fs.metadata(&store.path(&json)).await else {
                return Some(file);
            };
            if legacy
                .modified_ns
                .zip(modified)
                .is_some_and(|(old, current)| old < current)
            {
                return Some(file);
            }
            Some(file)
        }
        Err(_) => None,
    };
    let Some(mut legacy) = store
        .load::<JsonFile>(fs, &json)
        .await
        .filter(|json| json.version == CACHE_VERSION)
    else {
        return binary;
    };
    let mut file = binary.unwrap_or_default();
    for (path, output) in legacy.entries {
        if let Entry::Vacant(entry) = file.entries.entry(path) {
            if let Some(time) = legacy.observed.remove(entry.key()) {
                file.observed.insert(entry.key().clone(), time);
            }
            entry.insert(output);
        }
    }
    file.json = true;
    file.saved = None;
    Some(file)
}

fn read_file(bytes: &[u8], metadata: Option<FsMetadata>) -> Option<SavedFile> {
    let read = ownership::decode(bytes)?;
    let mut observed = Vec::new();
    let mut entries = Vec::with_capacity(read.entries.len());
    for (path, owned) in read.entries {
        observed.extend(owned.time.map(|time| (path.clone(), time)));
        entries.push((
            path,
            CachedOutput {
                length: owned.length,
                fingerprint: owned.hash,
            },
        ));
    }
    Some(SavedFile {
        entries: entries.into_iter().collect(),
        observed: observed.into_iter().collect(),
        saved: metadata
            .filter(|_| read.valid == bytes.len())
            .map(|metadata| Saved {
                metadata,
                base: read.base as u64,
            }),
        json: false,
    })
}

/// Wait for other processes that save the ownership of this project. Their
/// saves take milliseconds; one that hangs does not stop this one.
async fn lock(fs: &dyn ProjectFs, path: &Utf8Path) -> Option<salp_fs::WriteLock> {
    #[cfg(feature = "native")]
    for _ in 0..200 {
        match fs.lock_file(path).await {
            Err(salp_fs::FsError::Io {
                kind: std::io::ErrorKind::WouldBlock,
                ..
            }) => {
                let pause = || std::thread::sleep(std::time::Duration::from_millis(5));
                let _ = tokio::task::spawn_blocking(pause).await;
            }
            lock => return lock.ok(),
        }
    }
    // A browser has no other process to wait for.
    fs.lock_file(path).await.ok()
}

impl BuildCache {
    pub fn empty(mode: BuildMode) -> Self {
        Self {
            mode,
            entries: BTreeMap::new(),
            observed: BTreeMap::new(),
            unsaved: BTreeSet::new(),
            touched: BTreeSet::new(),
            inherited: BTreeSet::new(),
            saved: None,
            merged: false,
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
                outputs.push(*saved);
            }
            match previous.entries.get(key) {
                Some(entry) => {
                    self.record_encoded(Utf8Path::new(key), *entry);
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
        let mut cache = Self {
            mode,
            entries: file.entries,
            observed: file.observed,
            unsaved: BTreeSet::new(),
            touched: BTreeSet::new(),
            inherited: BTreeSet::new(),
            saved: file.saved,
            merged: false,
            noted: publishing.is_some(),
            publishing: publishing.unwrap_or_default(),
            // Converting the old file is a change by itself.
            dirty: file.json,
        };
        for (path, outputs) in other_publishing.into_iter().flatten() {
            cache.publishing.entry(path).or_default().extend(outputs);
        }
        for (path, output) in inherited.entries {
            match cache.entries.entry(path) {
                Entry::Vacant(entry) => {
                    cache.inherited.insert(entry.key().clone());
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
        cache
    }

    pub async fn is_hit(&self, fs: &dyn ProjectFs, output: &Utf8Path, bytes: &[u8]) -> bool {
        let Some(expected_hash) = self.validation_hash(output, bytes) else {
            return false;
        };
        Self::output_matches_hash(fs, output, &expected_hash).await
    }

    pub(crate) fn validation_hash(&self, output: &Utf8Path, bytes: &[u8]) -> Option<String> {
        let record = CachedOutput::from_bytes(bytes);
        self.matches_record(output, &record)
            .then(|| format!("{:032x}", record.fingerprint))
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
    pub(crate) fn owns_bytes(&self, output: &Utf8Path, bytes: &[u8]) -> bool {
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
        let key = entry_key(output);
        if self.observed.remove(&*key).is_some() {
            self.touched.insert(key.into_owned());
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
                self.observe(&path, time);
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
            self.touched.insert(key.to_string());
            self.observed.insert(key.into_owned(), modified_ns);
            self.dirty = true;
        }
    }

    pub(crate) async fn output_matches_hash(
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
        self.merged = false;
        // A dev rebuild publishes a few outputs; update those in place. A
        // full build publishes most of the cache; merge it in one pass.
        if records.len() * 8 < self.entries.len() {
            for (path, record) in records {
                self.record_encoded(path, *record);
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
                    merged.push((path, *record));
                }
                None => {
                    self.dirty = true;
                    self.unsaved.insert(key.to_string());
                    merged.push((key.into_owned(), *record));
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

    pub(crate) fn outputs_under(&self, root: &Utf8Path) -> Vec<Utf8PathBuf> {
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
            if self.write(fs, &store).await.is_err() {
                // Look at the file again before the next save.
                self.saved = None;
                return;
            }
            self.dirty = false;
            self.unsaved.clear();
            self.touched.clear();
            self.inherited.clear();
        }
        if self.noted {
            let note = store.path(&publishing_filename(self.mode));
            self.noted = fs.remove_file(&note).await.is_err();
        }
        self.publishing.clear();
    }

    /// Add what changed to this mode's file, or replace the file once its log
    /// has grown to a quarter of the rest.
    async fn write(
        &mut self,
        fs: &dyn ProjectFs,
        store: &salp_cache::CacheStore,
    ) -> Result<(), salp_cache::CacheError> {
        let path = store.path(&filename(self.mode));
        let _lock = lock(fs, &store.path(LOCK)).await;
        let found = fs.metadata(&path).await.ok();
        let saved = self.saved.as_ref().map(|saved| &saved.metadata);
        if found.is_none() || found.as_ref() != saved {
            // Another process saved since, or this file is new or damaged.
            match read_ownership(fs, store, self.mode, &path, found).await {
                Some(file) => self.adopt_file(file),
                None => self.saved = None,
            }
        }
        if let Some(saved) = &mut self.saved {
            let mut records = Vec::new();
            let changed = self.unsaved.iter().chain(&self.touched);
            let changed = changed.chain(&self.inherited).collect::<BTreeSet<_>>();
            for key in changed {
                let owned = self.entries.get(key).map(|entry| Owned {
                    length: entry.length,
                    hash: entry.fingerprint,
                    time: self.observed.get(key).copied(),
                });
                ownership::append(&mut records, key, owned);
            }
            let length = saved.metadata.len + records.len() as u64;
            if length - saved.base <= saved.base / 4 {
                fs.append(&path, &records).await?;
                saved.metadata = fs.metadata(&path).await?;
                return Ok(());
            }
        }
        let mut observed = self.observed.iter().peekable();
        let entries = self
            .entries
            .iter()
            .map(|(path, entry)| {
                while observed.next_if(|(key, _)| *key < path).is_some() {}
                let time = observed.next_if(|(key, _)| *key == path);
                let owned = Owned {
                    length: entry.length,
                    hash: entry.fingerprint,
                    time: time.map(|(_, time)| *time),
                };
                (path.as_str(), owned)
            })
            .collect::<Vec<_>>();
        let bytes = ownership::encode(entries.iter().copied());
        store.save_binary(fs, &filename(self.mode), &bytes).await?;
        self.saved = Some(Saved {
            metadata: fs.metadata(&path).await?,
            base: bytes.len() as u64,
        });
        let _ = fs.remove_file(&store.path(&json_filename(self.mode))).await;
        Ok(())
    }

    /// Take over what other processes saved, except where this one knows better.
    fn adopt_file(&mut self, mut file: SavedFile) {
        self.merged = true;
        for key in &self.unsaved {
            file.observed.remove(key);
            match self.entries.remove(key) {
                Some(entry) => {
                    if let Some(time) = self.observed.remove(key) {
                        file.observed.insert(key.clone(), time);
                    }
                    file.entries.insert(key.clone(), entry);
                }
                None => {
                    file.entries.remove(key);
                }
            }
        }
        for key in &self.inherited {
            if let (Some(entry), Entry::Vacant(vacant)) =
                (self.entries.get(key), file.entries.entry(key.clone()))
            {
                vacant.insert(*entry);
            }
        }
        // A time belongs to the bytes it was seen with. An output another
        // process removed stays removed.
        self.touched.retain(|key| {
            let same = self.entries.get(key);
            let same = same.is_some_and(|entry| file.entries.get(key) == Some(entry));
            if same {
                match self.observed.remove(key) {
                    Some(time) => file.observed.insert(key.clone(), time),
                    None => file.observed.remove(key),
                };
            }
            same || self.unsaved.contains(key)
        });
        self.entries = file.entries;
        self.observed = file.observed;
        self.saved = file.saved;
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
                .map(|(index, len, time)| (*outputs[index].1, len, time))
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
            cache.record_encoded(Utf8Path::new(path), record);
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
            .map(|(path, output)| (path.as_str(), *output))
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
            "observed": {"out/a.json": 5},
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
        // The old file is read once: the new one replaces it.
        assert_eq!(names(&source).await, ["debug.outputs"]);
        let read = BuildCache::load(&source, BuildMode::Debug).await;
        assert_eq!(read.entries, cache.entries);
        assert_eq!(read.entries.len(), 2);
        assert_eq!(read.observed(Utf8Path::new("out/a.json")), Some(5));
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
            let other = match mode {
                BuildMode::Debug => "production.json",
                BuildMode::Production => "debug.json",
            };
            source
                .remove_file(&Utf8Path::new(FOLDER).join(other))
                .await
                .unwrap();
            let read = BuildCache::load(&source, mode).await;
            assert_eq!(read.entries, cache.entries);
            assert_eq!(read.entries.len(), 3);
            assert_eq!(
                read.validation_hash(Utf8Path::new("out/shared.json"), active),
                Some(hash(active))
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

    const FOLDER: &str = "salp/.local/cache/build";
    const FILE: &str = "salp/.local/cache/build/debug.outputs";

    async fn names(fs: &dyn ProjectFs) -> Vec<String> {
        let entries = fs.read_dir(Utf8Path::new(FOLDER)).await.unwrap();
        let mut names: Vec<_> = entries.into_iter().map(|entry| entry.name).collect();
        names.sort();
        names
    }

    /// A saved cache of `count` outputs.
    async fn saved(fs: &dyn ProjectFs, count: usize) -> BuildCache {
        let mut cache = BuildCache::load(fs, BuildMode::Debug).await;
        for index in 0..count {
            cache.record(&Utf8PathBuf::from(format!("out/{index}.json")), b"x");
        }
        cache.save(fs).await;
        cache
    }

    #[tokio::test]
    async fn a_save_adds_only_what_changed_until_the_log_is_a_quarter() {
        let fs = MemFs::new();
        let mut cache = saved(&fs, 100).await;
        let base = fs.read(Utf8Path::new(FILE)).await.unwrap();
        let mut previous = base.clone();
        let mut folds = 0;
        for round in 0..40_u8 {
            let path = Utf8PathBuf::from(format!("out/{}.json", round % 3));
            if round % 5 == 4 {
                cache.remove(&path);
            } else {
                cache.record(&path, &[round]);
                cache.observe(&path, u64::from(round) + 1);
            }
            cache.save(&fs).await;
            let file = fs.read(Utf8Path::new(FILE)).await.unwrap();
            if file.starts_with(&previous) {
                assert!(file.len() - previous.len() < 80);
            } else {
                folds += 1;
            }
            previous = file;
            let read = BuildCache::load(&fs, BuildMode::Debug).await;
            assert_eq!(read.entries, cache.entries, "round {round}");
            assert_eq!(read.observed, cache.observed, "round {round}");
            assert!(previous.len() <= base.len() + base.len() / 4);
        }
        assert_eq!(folds, 1);
    }

    #[tokio::test]
    async fn a_file_cut_at_any_byte_owns_only_what_was_saved() {
        let fs = MemFs::new();
        let mut cache = saved(&fs, 40).await;
        let mut states = vec![(
            fs.read(Utf8Path::new(FILE)).await.unwrap().len(),
            cache.entries.clone(),
        )];
        cache.record(Utf8Path::new("out/new.json"), b"new");
        cache.save(&fs).await;
        for change in [Some(b"changed".as_slice()), None] {
            let whole = fs.read(Utf8Path::new(FILE)).await.unwrap();
            states.push((whole.len(), cache.entries.clone()));
            match change {
                Some(bytes) => cache.record(Utf8Path::new("out/3.json"), bytes),
                None => cache.remove(Utf8Path::new("out/new.json")),
            }
            cache.save(&fs).await;
        }
        let whole = fs.read(Utf8Path::new(FILE)).await.unwrap();
        states.push((whole.len(), cache.entries.clone()));
        for length in 0..=whole.len() {
            let fs = MemFs::with_files([(FILE, &whole[..length])]);
            let mut read = BuildCache::load(&fs, BuildMode::Debug).await;
            let expected = states.iter().rev().find(|(end, _)| *end <= length);
            let expected = expected.map(|(_, entries)| entries.clone());
            assert_eq!(
                read.entries,
                expected.unwrap_or_default(),
                "cut at {length}"
            );
            // What is saved next is read again, whatever was left of the file.
            read.record(Utf8Path::new("out/later.json"), b"later");
            read.save(&fs).await;
            let again = BuildCache::load(&fs, BuildMode::Debug).await;
            assert_eq!(again.entries, read.entries, "cut at {length}");
        }
    }

    #[cfg(feature = "native")]
    #[tokio::test]
    async fn a_newer_json_file_contributes_only_missing_outputs() {
        let dir = tempfile::tempdir().unwrap();
        let fs = salp_fs::NativeFs::new(dir.path());
        saved(&fs, 30).await;
        let json = dir.path().join(FOLDER).join("debug.json");
        let bytes = serde_json::to_vec(&serde_json::json!({
            "version": CACHE_VERSION,
            "entries": {
                "out/0.json": CachedOutput::from_bytes(b"other"),
                "out/extra.json": CachedOutput::from_bytes(b"extra")
            }
        }))
        .unwrap();
        std::fs::write(&json, &bytes).unwrap();
        std::fs::File::options()
            .write(true)
            .open(&json)
            .unwrap()
            .set_modified(std::time::UNIX_EPOCH)
            .unwrap();
        let extra = Utf8Path::new("out/extra.json");
        assert!(!BuildCache::load(&fs, BuildMode::Debug)
            .await
            .was_published(extra));

        std::fs::write(&json, bytes).unwrap();
        let mut cache = BuildCache::load(&fs, BuildMode::Debug).await;
        assert!(cache.owns_bytes(extra, b"extra"));
        assert!(cache.owns_bytes(Utf8Path::new("out/0.json"), b"x"));
        cache.save(&fs).await;
        assert!(!json.exists());
        assert_eq!(
            BuildCache::load(&fs, BuildMode::Debug).await.entries,
            cache.entries
        );
    }

    #[tokio::test]
    async fn a_damaged_file_does_not_bring_an_older_one_back() {
        let old = serde_json::to_vec(&serde_json::json!({
            "version": CACHE_VERSION,
            "entries": {"out/a.json": {"length": 3, "fingerprint": hash(b"one")}},
        }))
        .unwrap();
        let fs = MemFs::with_files([
            (FILE, b"damaged".as_slice()),
            ("salp/.local/cache/build/debug.json", &old),
        ]);
        let cache = BuildCache::load(&fs, BuildMode::Debug).await;
        assert!(cache.entries.is_empty());
    }

    #[tokio::test]
    async fn a_save_keeps_readable_records_when_metadata_fails() {
        use std::sync::atomic::{AtomicBool, Ordering};
        struct MissingOnce(MemFs, AtomicBool);
        impl ProjectFs for MissingOnce {
            salp_fs::delegate_project_fs!(0; read, write, remove_file, create_dir_all, remove_dir_all, exists, is_dir, read_dir);

            fn metadata<'a>(&'a self, path: &'a Utf8Path) -> salp_fs::FsFuture<'a, FsMetadata> {
                if self.1.swap(false, Ordering::Relaxed) {
                    return Box::pin(async {
                        Err(salp_fs::FsError::Other("metadata failed".into()))
                    });
                }
                self.0.metadata(path)
            }
        }

        let fs = MissingOnce(MemFs::new(), AtomicBool::new(true));
        let mut other = BuildCache::load(&fs.0, BuildMode::Debug).await;
        saved(&fs.0, 30).await;
        other.record(Utf8Path::new("out/new.json"), b"new");
        other.save(&fs).await;
        assert!(!other.dirty);
        let read = BuildCache::load(&fs.0, BuildMode::Debug).await;
        assert_eq!(read.entries.len(), 31);
    }

    #[tokio::test]
    async fn sessions_that_save_in_turn_keep_each_others_outputs() {
        let fs = MemFs::new();
        let mut first = saved(&fs, 30).await;
        let mut second = BuildCache::load(&fs, BuildMode::Debug).await;
        first.record(Utf8Path::new("out/first.json"), b"1");
        first.record(Utf8Path::new("out/both.json"), b"1");
        first.remove(Utf8Path::new("out/0.json"));
        first.save(&fs).await;
        second.record(Utf8Path::new("out/second.json"), b"2");
        second.record(Utf8Path::new("out/both.json"), b"2");
        // A time says nothing about an output that is gone.
        second.observe(Utf8Path::new("out/0.json"), 9);
        second.save(&fs).await;
        let read = BuildCache::load(&fs, BuildMode::Debug).await;
        assert_eq!(read.entries, second.entries);
        assert_eq!(read.entries.len(), 32);
        assert!(!read.was_published(Utf8Path::new("out/0.json")));
        assert!(read.observed.is_empty());
        assert!(read
            .validation_hash(Utf8Path::new("out/both.json"), b"2")
            .is_some());
        // The first one replaces the file without losing the other's output.
        for index in 0..30 {
            first.record(&Utf8PathBuf::from(format!("out/{index}.json")), b"y");
        }
        first.save(&fs).await;
        let read = BuildCache::load(&fs, BuildMode::Debug).await;
        assert_eq!(read.entries.len(), 33);
        assert!(read.was_published(Utf8Path::new("out/second.json")));
    }

    #[cfg(feature = "native")]
    #[tokio::test]
    async fn a_session_notices_another_file_of_the_same_length() {
        let dir = tempfile::tempdir().unwrap();
        let fs = salp_fs::NativeFs::new(dir.path());
        let mut first = saved(&fs, 2).await;
        let mut second = BuildCache::load(&fs, BuildMode::Debug).await;
        let length = || std::fs::metadata(dir.path().join(FILE)).unwrap().len();
        let before = length();
        first.remove(Utf8Path::new("out/0.json"));
        first.record(Utf8Path::new("out/2.json"), b"x");
        first.save(&fs).await;
        assert_eq!(length(), before);
        second.record(Utf8Path::new("out/3.json"), b"x");
        second.save(&fs).await;
        let read = BuildCache::load(&fs, BuildMode::Debug).await;
        let paths: Vec<_> = read.entries.keys().collect();
        assert_eq!(paths, ["out/1.json", "out/2.json", "out/3.json"]);
    }

    /// Two processes add to one file at once and replace it now and then.
    #[cfg(feature = "native")]
    #[tokio::test]
    async fn processes_that_save_at_once_keep_every_record() {
        const ROOT: &str = "SALP_TEST_OWNERSHIP_ROOT";
        const SAVES: usize = 60;
        let load = |fs: salp_fs::NativeFs| async move {
            let cache = BuildCache::load(&fs, BuildMode::Debug).await;
            (fs, cache)
        };
        if let Ok(root) = std::env::var(ROOT) {
            let (fs, mut cache) = load(salp_fs::NativeFs::new(root)).await;
            let id = std::process::id();
            for index in 0..SAVES {
                cache.record(&Utf8PathBuf::from(format!("out/{id}/{index}")), b"x");
                cache.save(&fs).await;
                assert!(!cache.dirty);
            }
            return;
        }
        let dir = tempfile::tempdir().unwrap();
        saved(&salp_fs::NativeFs::new(dir.path()), 20).await;
        let test = "cache::tests::processes_that_save_at_once_keep_every_record";
        let writers: Vec<_> = (0..2)
            .map(|_| {
                std::process::Command::new(std::env::current_exe().unwrap())
                    .args(["--exact", test])
                    .env(ROOT, dir.path())
                    .stdout(std::process::Stdio::null())
                    .spawn()
                    .unwrap()
            })
            .collect();
        for mut writer in writers {
            assert!(writer.wait().unwrap().success());
        }
        let (_, cache) = load(salp_fs::NativeFs::new(dir.path())).await;
        assert!(cache.saved.is_some(), "a record was cut off");
        assert_eq!(cache.entries.len(), 20 + 2 * SAVES);
    }
}
