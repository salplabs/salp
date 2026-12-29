//! Retained host-owned authored bytes. Engine databases consume captured views.

use std::borrow::Cow;
use std::collections::BTreeMap;
use std::sync::{Arc, Mutex};

use camino::{Utf8Path, Utf8PathBuf};
use salp_fs::{
    canonical_path_str, remove_subtree, PathKey, PathMapExt, PathStr, PathSubtreeExt, PathTable,
};
use salp_fs::{DirEntry, FsError, FsFuture, FsMetadata, ProjectFs, SharedRead, SharedSource};

use crate::{SourceContent, SourceExclusions, SourceSnapshot};
use salp_project_config::ProjectConfig;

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

/// Stamps are live-owner state only. IDs never cross an await or escape
/// into a snapshot, so releasing a slot cannot change a reader's identity.
#[derive(Default)]
struct Stamps {
    paths: PathTable,
    rows: Vec<Option<SavedMetadata>>,
}

impl Stamps {
    fn get(&self, path: &Utf8Path) -> Option<FsMetadata> {
        self.rows[self.paths.get(path.as_str())?.index()]
            .as_ref()
            .map(FsMetadata::from)
    }

    fn insert(&mut self, key: &PathKey, metadata: &FsMetadata) {
        let id = self.paths.intern(key.as_str());
        let stamp = Some(SavedMetadata::from(metadata));
        if id.index() == self.rows.len() {
            self.rows.push(stamp);
        } else {
            self.rows[id.index()] = stamp;
        }
    }

    fn invalidate(&mut self, root: &PathKey) {
        if root.as_str().is_empty() {
            *self = Self::default();
        } else {
            for id in self.paths.within(root) {
                self.rows[id.index()] = None;
            }
        }
    }

    fn forget(&mut self, root: &PathKey) {
        if !root.as_str().is_empty() {
            self.paths.release_subtree(root);
        }
        if root.as_str().is_empty() || self.paths.live() == 0 {
            *self = Self::default();
        }
    }

    fn remove(&mut self, path: &Utf8Path) {
        if let Some(id) = self.paths.get(path.as_str()) {
            self.rows[id.index()] = None;
        }
    }

    fn retain(&mut self, keep: impl Fn(&Utf8Path) -> bool) {
        let gone = self
            .paths
            .ids()
            .filter(|&id| self.paths.is_live(id) && !keep(self.paths.path(id)))
            .collect::<Vec<_>>();
        self.paths.release(&gone);
        if self.paths.live() == 0 {
            *self = Self::default();
        }
    }

    #[cfg(test)]
    fn is_empty(&self) -> bool {
        self.paths
            .ids()
            .all(|id| !self.paths.is_live(id) || self.rows[id.index()].is_none())
    }
}

#[derive(Default)]
struct Sources {
    /// Shared saved-source map so `snapshot(None)` is O(1) and edits mutate in
    /// place via `Arc::make_mut` whenever no external snapshot retains it.
    saved_sources: Arc<BTreeMap<PathKey, SourceContent>>,
    /// Filesystem metadata observed with the current `saved_sources` entry.
    /// Kept separate so metadata invalidation never triggers copy-on-write on
    /// `saved_sources`.
    saved_meta: Stamps,
    overlays: BTreeMap<String, BTreeMap<PathKey, SourceContent>>,
    revision: u64,
    generation: u64,
    reads: BTreeMap<PathKey, u64>,
    config: Option<ProjectConfig>,
    config_path: Option<Utf8PathBuf>,
    exclusions: Option<Arc<SourceExclusions>>,
}

/// One saved-source owner, with independent editor lanes. Search overlays remain
/// request-local; build filesystems always read the saved view. No lock is held
/// while a host effect or engine query runs.
#[derive(Default)]
pub struct WorkspaceSources(Mutex<Sources>);

/// A dropped future (or a failed batch RPC) has no completion to retire its
/// tickets. Never remove a newer request for the same canonical path.
struct PendingReads<'a, P: AsRef<Utf8Path>> {
    owner: &'a WorkspaceSources,
    paths: &'a [P],
    tickets: &'a [u64],
}

impl<P: AsRef<Utf8Path>> Drop for PendingReads<'_, P> {
    fn drop(&mut self) {
        if self.paths.is_empty() {
            return;
        }
        let mut state = self.owner.lock();
        for (path, ticket) in self.paths.iter().zip(self.tickets) {
            let path = path.as_ref();
            if state.reads.get_path(path) == Some(ticket) {
                state.reads.remove_path(path);
            }
        }
    }
}

/// Borrow the original slice when a sorted, unique selection covers every path.
pub(crate) fn selected_paths<'a>(
    paths: &'a [Utf8PathBuf],
    indices: &[usize],
) -> Cow<'a, [Utf8PathBuf]> {
    if indices.len() == paths.len() {
        Cow::Borrowed(paths)
    } else {
        Cow::Owned(indices.iter().map(|&i| paths[i].clone()).collect())
    }
}

impl WorkspaceSources {
    fn lock(&self) -> std::sync::MutexGuard<'_, Sources> {
        self.0.lock().expect("workspace source owner poisoned")
    }

    /// An allocation another lane of this root holds for `path` with exactly
    /// `text` (an editor's overlay, or the saved text), so a second consumer
    /// of the same edit shares it instead of copying.
    pub fn equal_text(&self, path: &Utf8Path, text: &str) -> Option<Arc<str>> {
        let state = self.lock();
        state
            .overlays
            .values()
            .filter_map(|lane| lane.get_path(path))
            .chain(state.saved_sources.get_path(path))
            .find_map(|source| source.shared_text().filter(|held| held.as_ref() == text))
    }

    pub fn set_saved(&self, path: Utf8PathBuf, source: Option<SourceContent>) {
        let mut state = self.lock();
        state.reads.remove_path(&path);
        // Synchronous saves use config rules only. Reuse the loaded roots
        // when there are no additional .gitignore rules.
        let excluded = state
            .exclusions
            .as_ref()
            .filter(|rules| rules.ignore().rules_key().is_empty())
            .map_or_else(
                || SourceExclusions::from_config(state.config.as_ref()).contains_path(&path),
                |rules| rules.contains_path(&path),
            );
        if excluded {
            return;
        }
        if source.is_none() {
            state.saved_meta.paths.release_path(&path);
        } else {
            state.saved_meta.remove(&path);
        }
        if state.saved_sources.get_path(&path) != source.as_ref() {
            state.revision += 1;
            let saved = Arc::make_mut(&mut state.saved_sources);
            match source {
                Some(source) => {
                    saved.insert(PathKey::from(&path), source);
                }
                None => {
                    saved.remove_path(&path);
                }
            }
        }
        Self::refresh_config(&mut state, &path);
    }

    pub fn set_overlays(&self, owner: &str, sources: BTreeMap<PathKey, SourceContent>) {
        let mut state = self.lock();
        if state
            .overlays
            .get(owner)
            .map_or(sources.is_empty(), |current| *current == sources)
        {
            return;
        }
        state.revision += 1;
        if sources.is_empty() {
            state.overlays.remove(owner);
        } else {
            state.overlays.insert(owner.to_owned(), sources);
        }
    }

    /// Whether this owner would build from any unsaved inputs.
    pub fn has_overlays(&self, owner: &str) -> bool {
        self.lock().overlays.contains_key(owner)
    }

    /// The current saved text at a path, when the workspace has observed it.
    pub fn saved_text(&self, path: &Utf8Path) -> Option<Arc<str>> {
        self.lock().saved_sources.get_path(path)?.shared_text()
    }

    /// Metadata observed with exactly this saved text, in whichever allocation:
    /// overlapping reads of a file and copying consumers hold their own. Never
    /// pair a captured document with a newer read of other text or an unstamped
    /// editor save.
    pub fn saved_text_metadata(&self, path: &Utf8Path, text: &Arc<str>) -> Option<FsMetadata> {
        let state = self.lock();
        let SourceContent::Text(saved) = state.saved_sources.get_path(path)? else {
            return None;
        };
        // Pointer first, then length, then bytes.
        if !Arc::ptr_eq(saved, text) && saved != text {
            return None;
        }
        state.saved_meta.get(path)
    }

    /// The editor overlays `owner` published, without saved text.
    pub fn overlays_of(&self, owner: &str) -> BTreeMap<PathKey, SourceContent> {
        self.lock().overlays.get(owner).cloned().unwrap_or_default()
    }

    pub fn snapshot(&self, owner: Option<&str>) -> SourceSnapshot {
        let state = self.lock();
        let Some(overlays) = owner
            .and_then(|owner| state.overlays.get(owner))
            .filter(|overlays| !overlays.is_empty())
        else {
            return SourceSnapshot::from_shared(state.revision, Arc::clone(&state.saved_sources));
        };
        let mut sources = (*state.saved_sources).clone();
        sources.extend(
            overlays
                .iter()
                .map(|(path, source)| (path.clone(), source.clone())),
        );
        SourceSnapshot::new(state.revision, sources)
    }

    /// Explicit watch events invalidate even same-length edits with unchanged
    /// timestamps. A late physical read cannot overwrite a newer host update.
    pub fn invalidate(&self, path: &Utf8Path) {
        let scope = scope_of(path);
        let mut state = self.lock();
        remove_subtree(&mut state.reads, &scope);
        state.saved_meta.invalidate(&scope);
    }

    pub fn forget(&self, path: &Utf8Path) {
        let scope = scope_of(path);
        let mut state = self.lock();
        remove_subtree(&mut state.reads, &scope);
        state.saved_meta.forget(&scope);
        if state.saved_sources.any_within(scope.as_str()) {
            remove_subtree(Arc::make_mut(&mut state.saved_sources), &scope);
            state.revision += 1;
        }
    }

    /// Reconcile a discovered scope without copying retained source payloads or maps.
    pub fn retain_saved(&self, keep: impl Fn(&Utf8Path) -> bool) {
        let mut state = self.lock();
        state.reads.retain(|path, _| keep(path));
        state.saved_meta.retain(&keep);
        if state.saved_sources.keys().any(|path| !keep(path)) {
            Arc::make_mut(&mut state.saved_sources).retain(|path, _| keep(path));
            state.revision += 1;
        }
    }

    fn configure(state: &mut Sources, config: ProjectConfig) {
        if state.config.as_ref() == Some(&config) {
            return;
        }
        let exclusions = SourceExclusions::from_config(Some(&config));
        state
            .saved_meta
            .retain(|path| !exclusions.contains_path(path));
        if state
            .saved_sources
            .keys()
            .any(|path| exclusions.contains_path(path))
        {
            Arc::make_mut(&mut state.saved_sources)
                .retain(|path, _| !exclusions.contains_path(path));
        }
        state.reads.clear();
        state.config = Some(config);
        state.exclusions = None;
        state.revision += 1;
    }

    pub fn set_config(&self, config: ProjectConfig) {
        Self::configure(&mut self.lock(), config);
    }

    pub fn set_config_from_source(&self, path: &Utf8Path, source: &str, config: ProjectConfig) {
        let mut state = self.lock();
        if state
            .saved_sources
            .get_path(path)
            .and_then(SourceContent::text)
            == Some(source)
        {
            state.config_path = Some(path.to_owned());
            Self::configure(&mut state, config);
        }
    }

    pub fn config(&self) -> Option<ProjectConfig> {
        self.lock().config.clone()
    }

    fn refresh_config(state: &mut Sources, path: &Utf8Path) {
        if state.config_path.as_deref() != Some(path) {
            return;
        }
        if let Some(config) = state
            .saved_sources
            .get_path(path)
            .and_then(SourceContent::text)
            .and_then(|source| salp_project_config::parse_project_config(source).ok())
        {
            Self::configure(state, config);
        }
    }

    pub async fn exclusions(&self, fs: &(impl ProjectFs + ?Sized)) -> Arc<SourceExclusions> {
        let config = {
            let state = self.lock();
            if let Some(exclusions) = &state.exclusions {
                return exclusions.clone();
            }
            state.config.clone()
        };
        let exclusions = Arc::new(SourceExclusions::new(fs, config.as_ref()).await);
        let mut state = self.lock();
        if state.config == config {
            state.exclusions = Some(exclusions.clone());
        }
        exclusions
    }

    /// [`Self::exclusions`] as they are now: a changed `.gitignore` is not
    /// reported to every host.
    pub async fn current_exclusions(&self, fs: &(impl ProjectFs + ?Sized)) -> SourceExclusions {
        // The build may have selected a different configuration. Otherwise
        // read the saved one even when the query does not include config.json.
        let custom = {
            let mut state = self.lock();
            state.exclusions = None;
            state
                .config_path
                .as_deref()
                .is_some_and(|path| path != "config.json")
        };
        let mut exclusions = match crate::ProjectIgnore::load_project_config(fs).await {
            Some(config) if !custom => SourceExclusions::new(fs, Some(&config)).await,
            Some(config) => {
                let mut exclusions = (*self.exclusions(fs).await).clone();
                exclusions.include_project_ignore(&config);
                exclusions
            }
            // Keep the last valid configuration while edits are incomplete.
            // A deletion is definitive unless the build selected a different file.
            None if !custom
                && matches!(fs.exists(Utf8Path::new("config.json")).await, Ok(false)) =>
            {
                SourceExclusions::new(fs, None).await
            }
            None => (*self.exclusions(fs).await).clone(),
        };
        exclusions.include_listed_outputs(fs).await;
        exclusions
    }

    /// Admit before the first host effect. A completion may only update the
    /// owner while its path ticket still belongs to that operation.
    pub async fn read_shared(
        &self,
        fs: &(impl ProjectFs + ?Sized),
        path: &Utf8Path,
    ) -> Result<SourceContent, FsError> {
        self.read_shared_with_metadata(fs, path)
            .await
            .map(|(source, _)| source)
    }

    async fn read_shared_with_metadata(
        &self,
        fs: &(impl ProjectFs + ?Sized),
        path: &Utf8Path,
    ) -> Result<(SourceContent, FsMetadata), FsError> {
        let ticket = {
            let mut state = self.lock();
            state.generation += 1;
            let ticket = state.generation;
            state.reads.insert(PathKey::from(path.to_owned()), ticket);
            ticket
        };
        let mut pending = PendingReads {
            owner: self,
            paths: std::slice::from_ref(&path),
            tickets: std::slice::from_ref(&ticket),
        };
        let excluded = self.exclusions(fs).await.contains(fs, path).await;
        let previous = {
            let state = self.lock();
            (!excluded && state.reads.get_path(path) == Some(&ticket))
                .then(|| {
                    state
                        .saved_sources
                        .get_path(path)
                        .cloned()
                        .map(|source| (source, state.saved_meta.get(path)))
                })
                .flatten()
        };
        // Bytes equal to the held text keep its allocation, so every
        // consumer of the root keeps one copy (and one parse) of it.
        let held = previous.as_ref().map(|(source, _)| source.clone());
        let keep = |bytes: Vec<u8>| match &held {
            Some(source) if source.bytes() == bytes.as_slice() => source.clone(),
            _ => SourceContent::from(bytes),
        };
        let result: Result<_, FsError> = async {
            if let Some((source, Some(previous))) = previous {
                let metadata = fs.metadata(path).await?;
                if metadata.modified_ns.is_some()
                    && previous == metadata
                    && self.lock().reads.get_path(path) == Some(&ticket)
                {
                    return Ok((source, metadata));
                }
                return Ok((keep(fs.read(path).await?), metadata));
            }
            let (bytes, metadata) = fs.read_with_metadata(path).await?;
            Ok((keep(bytes), metadata))
        }
        .await;
        pending.paths = &[];
        Self::settle_read(&mut self.lock(), path, ticket, excluded, result)
    }

    /// [`Self::read_shared_with_metadata`] for each path, in order, with one
    /// batch of exclusion checks, metadata reads and file reads.
    pub async fn read_shared_batch(
        &self,
        fs: &(impl ProjectFs + ?Sized),
        paths: &[Utf8PathBuf],
    ) -> Result<Vec<Result<(SourceContent, FsMetadata), FsError>>, FsError> {
        self.read_batch(fs, paths, None).await
    }

    /// [`Self::read_shared_batch`] for paths a walk found, none of which
    /// [`Self::current_exclusions`] contain, so they need not be resolved again.
    pub async fn read_shared_found(
        &self,
        fs: &(impl ProjectFs + ?Sized),
        paths: &[Utf8PathBuf],
    ) -> Result<Vec<Result<(SourceContent, FsMetadata), FsError>>, FsError> {
        self.read_batch(fs, paths, Some(vec![false; paths.len()]))
            .await
    }

    async fn read_batch(
        &self,
        fs: &(impl ProjectFs + ?Sized),
        paths: &[Utf8PathBuf],
        excluded: Option<Vec<bool>>,
    ) -> Result<Vec<Result<(SourceContent, FsMetadata), FsError>>, FsError> {
        let tickets = {
            let mut state = self.lock();
            paths
                .iter()
                .map(|path| {
                    state.generation += 1;
                    let ticket = state.generation;
                    state.reads.insert(PathKey::from(path.clone()), ticket);
                    ticket
                })
                .collect::<Vec<_>>()
        };
        let mut pending = PendingReads {
            owner: self,
            paths,
            tickets: &tickets,
        };
        let excluded = match excluded {
            Some(excluded) => excluded,
            None => self.exclusions(fs).await.contains_batch(fs, paths).await,
        };
        let previous = {
            let state = self.lock();
            paths
                .iter()
                .zip(&tickets)
                .zip(&excluded)
                .map(|((path, ticket), excluded)| {
                    (!excluded && state.reads.get_path(path) == Some(ticket))
                        .then(|| {
                            state
                                .saved_sources
                                .get_path(path)
                                .cloned()
                                .map(|source| (source, state.saved_meta.get(path)))
                        })
                        .flatten()
                })
                .collect::<Vec<_>>()
        };
        // Held sources whose metadata is unchanged are kept without a read.
        let stamped = (0..paths.len())
            .filter(|&index| matches!(&previous[index], Some((_, Some(_)))))
            .collect::<Vec<_>>();
        let metadata = fs.metadata_batch(&selected_paths(paths, &stamped)).await?;
        let mut results = (0..paths.len()).map(|_| None).collect::<Vec<_>>();
        let mut refresh_config = false;
        {
            let state = self.lock();
            for (&index, metadata) in stamped.iter().zip(metadata) {
                let Some((source, Some(held))) = &previous[index] else {
                    continue;
                };
                if let Some(metadata) = metadata.filter(|metadata| {
                    metadata.modified_ns.is_some()
                        && metadata == held
                        && state.reads.get_path(&paths[index]) == Some(&tickets[index])
                }) {
                    refresh_config |= state.config_path.as_ref() == Some(&paths[index]);
                    results[index] = Some(Ok((source.clone(), metadata)));
                }
            }
        }
        let unread = (0..paths.len())
            .filter(|&index| results[index].is_none())
            .collect::<Vec<_>>();
        // Metadata hits already refer to the current saved allocation. If
        // every ticket matched under the same lock, only retire the tickets.
        if unread.is_empty() && !refresh_config {
            drop(pending);
            return Ok(results.into_iter().map(Option::unwrap).collect());
        }
        let reads = fs
            .read_batch_with_metadata(&selected_paths(paths, &unread))
            .await?;
        if reads.len() != unread.len() {
            return Err(FsError::Other("incomplete batch read".into()));
        }
        for (&index, read) in unread.iter().zip(reads) {
            // Bytes equal to the held text keep its allocation.
            let held = previous[index].as_ref().map(|(source, _)| source);
            results[index] = Some(read.map(|(bytes, metadata)| match held {
                Some(source) if source.bytes() == bytes.as_slice() => (source.clone(), metadata),
                _ => (SourceContent::from(bytes), metadata),
            }));
        }
        pending.paths = &[];
        let mut state = self.lock();
        Ok(results
            .into_iter()
            .enumerate()
            .map(|(index, result)| {
                let result = result.expect("every path is kept or read");
                Self::settle_read(
                    &mut state,
                    &paths[index],
                    tickets[index],
                    excluded[index],
                    result,
                )
            })
            .collect())
    }

    /// Record a finished read while its path ticket still belongs to it, and
    /// return the held allocation when it equals the read.
    fn settle_read(
        state: &mut Sources,
        path: &Utf8Path,
        ticket: u64,
        excluded: bool,
        result: Result<(SourceContent, FsMetadata), FsError>,
    ) -> Result<(SourceContent, FsMetadata), FsError> {
        let canonical = canonical_path_str(path.as_str());
        let lookup = PathStr::new(&canonical);
        if state.reads.get(lookup) == Some(&ticket) {
            // Transfer the ticket key to a changed source. Stamps own only
            // packed path text and do not keep another allocated key.
            let (key, _) = state.reads.remove_entry(lookup).expect("current ticket");
            match result {
                Ok((source, metadata)) if !excluded => {
                    state.saved_meta.insert(&key, &metadata);
                    let saved = match state.saved_sources.get(&key) {
                        Some(held) if held == &source => held.clone(),
                        _ => {
                            state.revision += 1;
                            Arc::make_mut(&mut state.saved_sources).insert(key, source.clone());
                            source
                        }
                    };
                    Self::refresh_config(state, path);
                    return Ok((saved, metadata));
                }
                Ok(_) | Err(FsError::NotFound { .. }) if state.saved_sources.contains_key(&key) => {
                    state.saved_meta.paths.release_path(&key);
                    Arc::make_mut(&mut state.saved_sources).remove(&key);
                    state.revision += 1;
                }
                _ => {}
            }
        }
        result.map(|(source, metadata)| {
            let source = state
                .saved_sources
                .get(lookup)
                .filter(|entry| *entry == &source)
                .cloned()
                .unwrap_or(source);
            (source, metadata)
        })
    }

    pub fn filesystem(self: &Arc<Self>, inner: Arc<dyn ProjectFs>) -> Arc<dyn ProjectFs> {
        Arc::new(SourceFs {
            inner,
            sources: Arc::clone(self),
        })
    }
}

/// `path` as the held sources spell theirs. The root holds all of them.
fn scope_of(path: &Utf8Path) -> PathKey {
    match PathKey::from(path.to_owned()) {
        root if root.as_str() == "." => PathKey::from(Utf8PathBuf::new()),
        scope => scope,
    }
}

struct SourceFs {
    inner: Arc<dyn ProjectFs>,
    sources: Arc<WorkspaceSources>,
}

impl ProjectFs for SourceFs {
    fn read<'a>(&'a self, path: &'a Utf8Path) -> FsFuture<'a, Vec<u8>> {
        Box::pin(async move {
            Ok(self
                .sources
                .read_shared(self.inner.as_ref(), path)
                .await?
                .bytes()
                .to_vec())
        })
    }
    fn read_with_metadata<'a>(&'a self, path: &'a Utf8Path) -> FsFuture<'a, (Vec<u8>, FsMetadata)> {
        Box::pin(async move {
            let (source, metadata) = self
                .sources
                .read_shared_with_metadata(self.inner.as_ref(), path)
                .await?;
            Ok((source.bytes().to_vec(), metadata))
        })
    }
    /// The saved source every consumer of this root reads, without a copy,
    /// so the build and language engines hold one allocation (and one parse).
    fn read_shared_source<'a>(
        &'a self,
        path: &'a Utf8Path,
    ) -> FsFuture<'a, Option<(SharedSource, FsMetadata)>> {
        Box::pin(async move {
            let (source, metadata) = self
                .sources
                .read_shared_with_metadata(self.inner.as_ref(), path)
                .await?;
            Ok(Some((source.into(), metadata)))
        })
    }
    fn read_shared_sources<'a>(
        &'a self,
        paths: &'a [Utf8PathBuf],
    ) -> FsFuture<'a, Option<Vec<SharedRead>>> {
        Box::pin(async move {
            let reads = self
                .sources
                .read_shared_batch(self.inner.as_ref(), paths)
                .await?;
            Ok(Some(
                reads
                    .into_iter()
                    .map(|read| read.map(|(source, metadata)| (source.into(), metadata)))
                    .collect(),
            ))
        })
    }
    fn lock_file<'a>(&'a self, path: &'a Utf8Path) -> FsFuture<'a, salp_fs::WriteLock> {
        self.inner.lock_file(path)
    }

    fn case_insensitive(&self) -> FsFuture<'_, bool> {
        self.inner.case_insensitive()
    }
    /// The folder on disk, so clones and link checks see through the wrapper.
    fn native_root(&self) -> Option<&std::path::Path> {
        self.inner.native_root()
    }
    fn write<'a>(&'a self, path: &'a Utf8Path, bytes: &'a [u8]) -> FsFuture<'a, ()> {
        Box::pin(async move {
            self.sources.invalidate(path);
            self.inner.write(path, bytes).await?;
            if !self
                .sources
                .exclusions(self.inner.as_ref())
                .await
                .contains(self.inner.as_ref(), path)
                .await
            {
                self.sources
                    .set_saved(path.to_owned(), Some(SourceContent::from(bytes.to_vec())));
            }
            Ok(())
        })
    }
    fn write_extended<'a>(
        &'a self,
        path: &'a Utf8Path,
        staging: &'a Utf8Path,
        original_len: Option<usize>,
        bytes: &'a [u8],
    ) -> FsFuture<'a, ()> {
        Box::pin(async move {
            self.sources.invalidate(path);
            self.inner
                .write_extended(path, staging, original_len, bytes)
                .await?;
            self.sources.forget(path);
            Ok(())
        })
    }

    fn publish_new<'a>(&'a self, from: &'a Utf8Path, to: &'a Utf8Path) -> FsFuture<'a, ()> {
        Box::pin(async move {
            self.sources.invalidate(from);
            self.sources.invalidate(to);
            self.inner.publish_new(from, to).await?;
            self.sources.forget(from);
            Ok(())
        })
    }

    fn rename<'a>(&'a self, from: &'a Utf8Path, to: &'a Utf8Path) -> FsFuture<'a, ()> {
        Box::pin(async move {
            self.sources.invalidate(from);
            self.sources.invalidate(to);
            self.inner.rename(from, to).await?;
            self.sources.forget(from);
            self.sources.forget(to);
            Ok(())
        })
    }
    fn remove_file<'a>(&'a self, path: &'a Utf8Path) -> FsFuture<'a, ()> {
        Box::pin(async move {
            self.sources.invalidate(path);
            self.inner.remove_file(path).await?;
            self.sources.forget(path);
            Ok(())
        })
    }
    fn remove_empty_dir<'a>(&'a self, path: &'a Utf8Path) -> FsFuture<'a, ()> {
        self.inner.remove_empty_dir(path)
    }

    fn remove_dir_all<'a>(&'a self, path: &'a Utf8Path) -> FsFuture<'a, ()> {
        Box::pin(async move {
            self.sources.invalidate(path);
            self.inner.remove_dir_all(path).await?;
            self.sources.forget(path);
            Ok(())
        })
    }
    fn create_dir_all<'a>(&'a self, path: &'a Utf8Path) -> FsFuture<'a, ()> {
        self.inner.create_dir_all(path)
    }
    fn exists<'a>(&'a self, path: &'a Utf8Path) -> FsFuture<'a, bool> {
        self.inner.exists(path)
    }
    fn is_link<'a>(&'a self, path: &'a Utf8Path) -> FsFuture<'a, bool> {
        self.inner.is_link(path)
    }
    fn is_dir<'a>(&'a self, path: &'a Utf8Path) -> FsFuture<'a, bool> {
        self.inner.is_dir(path)
    }
    fn metadata<'a>(&'a self, path: &'a Utf8Path) -> FsFuture<'a, FsMetadata> {
        self.inner.metadata(path)
    }
    fn metadata_batch<'a>(
        &'a self,
        paths: &'a [Utf8PathBuf],
    ) -> FsFuture<'a, Vec<Option<FsMetadata>>> {
        self.inner.metadata_batch(paths)
    }
    fn canonicalize<'a>(&'a self, path: &'a Utf8Path) -> FsFuture<'a, Utf8PathBuf> {
        self.inner.canonicalize(path)
    }
    fn canonicalize_batch<'a>(
        &'a self,
        paths: &'a [Utf8PathBuf],
    ) -> FsFuture<'a, Vec<Option<Utf8PathBuf>>> {
        self.inner.canonicalize_batch(paths)
    }
    fn read_dir<'a>(&'a self, path: &'a Utf8Path) -> FsFuture<'a, Vec<DirEntry>> {
        self.inner.read_dir(path)
    }
    fn walk_files<'a>(&'a self, root: &'a Utf8Path) -> FsFuture<'a, Vec<Utf8PathBuf>> {
        self.inner.walk_files(root)
    }
    fn walk_files_with_identity<'a>(
        &'a self,
        root: &'a Utf8Path,
        ignored: &'a [&'a str],
    ) -> FsFuture<'a, Vec<salp_fs::WalkFile>> {
        self.inner.walk_files_with_identity(root, ignored)
    }
    fn walk_files_filtered<'a>(
        &'a self,
        root: &'a Utf8Path,
        ignored: &'a [&'a str],
    ) -> FsFuture<'a, Vec<Utf8PathBuf>> {
        self.inner.walk_files_filtered(root, ignored)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use futures_util::FutureExt;
    use salp_fs::MemFs;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use tokio::sync::Notify;

    #[cfg(feature = "native")]
    #[tokio::test]
    async fn failed_verification_restores_a_parent_file_through_the_workspace() {
        use salp_fs::{FileMutation, FileMutationBatch, NativeFs};
        let root = tempfile::tempdir().unwrap();
        let fs =
            Arc::new(WorkspaceSources::default()).filesystem(Arc::new(NativeFs::new(root.path())));
        let file = Utf8Path::new("pack/items");
        let child = Utf8Path::new("pack/items/x");
        fs.write(file, b"old").await.unwrap();
        let batch = FileMutationBatch::prepare(
            fs.as_ref(),
            vec![
                FileMutation::Remove { path: file.into() },
                FileMutation::Write {
                    path: child.into(),
                    bytes: b"new",
                },
                FileMutation::Remove { path: child.into() },
            ],
        )
        .await
        .unwrap();
        assert!(batch.commit_verified(fs.as_ref()).await.is_err());
        assert_eq!(std::fs::read(root.path().join(file)).unwrap(), b"old");
    }

    struct TestFs {
        inner: MemFs,
        reads: AtomicUsize,
        hold: AtomicUsize,
        started: Notify,
        release: Notify,
        known_stamp: bool,
        snapshot_reads: AtomicUsize,
    }
    impl TestFs {
        fn new(hold: usize, known_stamp: bool) -> Self {
            Self {
                inner: MemFs::with_files([("BP/a.json", "old")]),
                reads: AtomicUsize::new(0),
                hold: AtomicUsize::new(hold),
                started: Notify::new(),
                release: Notify::new(),
                known_stamp,
                snapshot_reads: AtomicUsize::new(0),
            }
        }
    }
    impl ProjectFs for TestFs {
        fn read<'a>(&'a self, path: &'a Utf8Path) -> FsFuture<'a, Vec<u8>> {
            Box::pin(async move {
                self.reads.fetch_add(1, Ordering::SeqCst);
                let phase = self.hold.swap(0, Ordering::SeqCst);
                let result = if phase == 2 {
                    Err(FsError::NotFound {
                        path: path.to_owned(),
                    })
                } else {
                    self.inner.read(path).await
                };
                if phase == 2 || phase == 3 {
                    self.started.notify_one();
                    self.release.notified().await;
                }
                result
            })
        }
        fn read_with_metadata<'a>(
            &'a self,
            path: &'a Utf8Path,
        ) -> FsFuture<'a, (Vec<u8>, FsMetadata)> {
            Box::pin(async move {
                self.snapshot_reads.fetch_add(1, Ordering::SeqCst);
                let metadata = self.metadata(path).await?;
                Ok((self.read(path).await?, metadata))
            })
        }
        fn metadata<'a>(&'a self, path: &'a Utf8Path) -> FsFuture<'a, FsMetadata> {
            Box::pin(async move {
                if self
                    .hold
                    .compare_exchange(1, 0, Ordering::SeqCst, Ordering::SeqCst)
                    .is_ok()
                {
                    self.started.notify_one();
                    self.release.notified().await;
                    return Err(FsError::NotFound {
                        path: path.to_owned(),
                    });
                }
                let mut metadata = self.inner.metadata(path).await?;
                metadata.modified_ns = self.known_stamp.then_some(1);
                Ok(metadata)
            })
        }
        fn write<'a>(&'a self, path: &'a Utf8Path, bytes: &'a [u8]) -> FsFuture<'a, ()> {
            self.inner.write(path, bytes)
        }
        fn remove_file<'a>(&'a self, path: &'a Utf8Path) -> FsFuture<'a, ()> {
            self.inner.remove_file(path)
        }
        fn remove_dir_all<'a>(&'a self, path: &'a Utf8Path) -> FsFuture<'a, ()> {
            self.inner.remove_dir_all(path)
        }
        fn create_dir_all<'a>(&'a self, path: &'a Utf8Path) -> FsFuture<'a, ()> {
            self.inner.create_dir_all(path)
        }
        fn read_dir<'a>(&'a self, path: &'a Utf8Path) -> FsFuture<'a, Vec<DirEntry>> {
            self.inner.read_dir(path)
        }
        fn exists<'a>(&'a self, path: &'a Utf8Path) -> FsFuture<'a, bool> {
            self.inner.exists(path)
        }
        fn is_dir<'a>(&'a self, path: &'a Utf8Path) -> FsFuture<'a, bool> {
            self.inner.is_dir(path)
        }
    }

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

    #[tokio::test]
    async fn cancellation_retires_only_the_dropped_reads() {
        let sources = WorkspaceSources::default();
        let fs = TestFs::new(3, true);
        let paths = [
            Utf8PathBuf::from("BP/a.json"),
            Utf8PathBuf::from("BP/missing.json"),
        ];
        let mut batch = Box::pin(sources.read_shared_found(&fs, &paths));
        assert!(batch.as_mut().now_or_never().is_none());
        assert_eq!(sources.lock().reads.len(), 2);
        fs.hold.store(3, Ordering::SeqCst);
        let mut newer = Box::pin(sources.read_shared(&fs, &paths[0]));
        assert!(newer.as_mut().now_or_never().is_none());
        drop(batch);
        assert_eq!(sources.lock().reads.len(), 1);
        drop(newer);
        assert!(sources.lock().reads.is_empty());
    }

    #[tokio::test]
    async fn directory_event_during_batch_keeps_siblings_and_old_snapshots() {
        let sources = WorkspaceSources::default();
        let fs = TestFs::new(3, true);
        let paths = [
            Utf8PathBuf::from("BP/a.json"),
            Utf8PathBuf::from("BP-old/a.json"),
        ];
        fs.inner.write(&paths[1], b"sibling").await.unwrap();
        sources.set_saved(paths[0].clone(), Some(SourceContent::from("before")));
        let before = sources.snapshot(None);
        let mut batch = Box::pin(sources.read_shared_found(&fs, &paths));
        assert!(batch.as_mut().now_or_never().is_none());
        sources.forget(Utf8Path::new("./BP/"));
        fs.release.notify_one();
        let reads = batch.await.unwrap();
        assert_eq!(reads[0].as_ref().unwrap().0.text(), Some("old"));
        assert_eq!(before.source(&paths[0]), Some("before"));
        let after = sources.snapshot(None);
        assert_eq!(after.source(&paths[0]), None);
        assert_eq!(after.source(&paths[1]), Some("sibling"));
        assert!(sources.lock().reads.is_empty());
        sources.set_saved(paths[1].clone(), Some(SourceContent::from("sibling")));
        assert!(std::ptr::eq(
            after.sources(),
            sources.snapshot(None).sources()
        ));
        assert!(sources.lock().saved_meta.is_empty());
    }

    /// Every consumer of a root reads saved text as one allocation, and an
    /// overlay another lane holds is found for an equal edit.
    #[tokio::test]
    async fn consumers_of_a_root_share_saved_and_overlay_allocations() {
        let sources = Arc::new(WorkspaceSources::default());
        let inner: Arc<dyn ProjectFs> = Arc::new(MemFs::with_files([("BP/a.json", "{}")]));
        let fs = sources.filesystem(Arc::clone(&inner));
        let path = Utf8Path::new("BP/a.json");
        let text = |source: Option<(SharedSource, _)>| match source {
            Some((SharedSource::Text(text), _)) => text,
            _ => panic!("shared text"),
        };
        let first = text(fs.read_shared_source(path).await.unwrap());
        let second = text(fs.read_shared_source(path).await.unwrap());
        assert!(Arc::ptr_eq(&first, &second));
        let held = sources.read_shared(inner.as_ref(), path).await.unwrap();
        assert!(Arc::ptr_eq(&held.shared_text().unwrap(), &first));

        let draft: Arc<str> = Arc::from("{\"draft\":1}");
        sources.set_overlays(
            "editor",
            BTreeMap::from([(path.into(), SourceContent::Text(Arc::clone(&draft)))]),
        );
        assert!(Arc::ptr_eq(
            &sources.equal_text(path, "{\"draft\":1}").unwrap(),
            &draft
        ));
        assert!(sources.equal_text(path, "{\"other\":1}").is_none());
        assert!(Arc::ptr_eq(
            &sources.equal_text(path, "{}").unwrap(),
            &first
        ));
    }

    #[tokio::test]
    async fn a_rename_over_saved_contents_forgets_the_old_destination() {
        let sources = Arc::new(WorkspaceSources::default());
        let fs = sources.filesystem(Arc::new(MemFs::with_files([
            ("a.txt", "new"),
            ("b.txt", "old"),
        ])));
        let (from, to) = (Utf8Path::new("a.txt"), Utf8Path::new("b.txt"));
        fs.read(from).await.unwrap();
        fs.read(to).await.unwrap();
        let before = sources.snapshot(None);
        assert_eq!(before.source(to), Some("old"));
        fs.rename(from, to).await.unwrap();
        let after = sources.snapshot(None);
        assert!(after.source(from).is_none());
        assert_ne!(after.source(to), Some("old"));
        assert_ne!(sources.saved_text(to).as_deref(), Some("old"));
        assert_eq!(fs.read(to).await.unwrap(), b"new");
        assert_eq!(before.source(to), Some("old"));
    }

    #[tokio::test]
    async fn stamp_recycling_does_not_alias_an_older_snapshot() {
        let sources = WorkspaceSources::default();
        let fs = MemFs::with_files([("old", "first"), ("new", "second")]);
        let old = Utf8Path::new("old");
        let new = Utf8Path::new("new");
        sources.read_shared(&fs, old).await.unwrap();
        let snapshot = sources.snapshot(None);
        sources.set_saved(old.into(), None);
        sources.read_shared(&fs, new).await.unwrap();
        assert_eq!(sources.lock().saved_meta.rows.len(), 1);
        assert!(sources.lock().saved_meta.get(old).is_none());
        assert_eq!(sources.lock().saved_meta.get(new).unwrap().len, 6);
        assert_eq!(snapshot.source(old), Some("first"));
        assert_eq!(snapshot.source(new), None);
        assert_eq!(sources.snapshot(None).source(new), Some("second"));
    }

    #[tokio::test]
    async fn removed_files_are_forgotten_however_their_path_is_written() {
        for (path, folder) in [
            ("./BP/a.json", false),
            ("BP\\a.json", false),
            ("BP//a.json", false),
            ("./BP/", true),
            (".", true),
            ("", true),
        ] {
            let sources = Arc::new(WorkspaceSources::default());
            let fs = sources.filesystem(Arc::new(MemFs::with_files([("BP/a.json", "{}")])));
            fs.read(Utf8Path::new("BP/a.json")).await.unwrap();
            assert_eq!(sources.snapshot(None).sources().len(), 1);
            sources.invalidate(Utf8Path::new(path));
            assert!(sources.lock().saved_meta.is_empty(), "{path}");
            if folder {
                fs.remove_dir_all(Utf8Path::new(path)).await.unwrap();
            } else {
                fs.remove_file(Utf8Path::new(path)).await.unwrap();
            }
            assert!(sources.snapshot(None).sources().is_empty(), "{path}");
        }
    }

    #[tokio::test]
    async fn nested_retained_reads_keep_shared_sources_and_revalidate_changes() {
        let fs = Arc::new(TestFs::new(0, true));
        let sources = Arc::new(WorkspaceSources::default());
        let retained = sources.filesystem(fs.clone());
        let path = Utf8Path::new("BP/a.json");
        let first = sources
            .read_shared(retained.as_ref(), path)
            .await
            .unwrap()
            .shared_text()
            .unwrap();
        let second = sources
            .read_shared(retained.as_ref(), path)
            .await
            .unwrap()
            .shared_text()
            .unwrap();
        assert!(Arc::ptr_eq(&first, &second));
        assert_eq!(fs.snapshot_reads.load(Ordering::SeqCst), 1);
        assert_eq!(fs.reads.load(Ordering::SeqCst), 1);
        assert_eq!(sources.saved_text_metadata(path, &first).unwrap().len, 3);
        // Equal text in another allocation gets the same metadata.
        let copy = Arc::from("old");
        assert_eq!(sources.saved_text_metadata(path, &copy).unwrap().len, 3);
        for other in ["new", "older"] {
            let other = Arc::from(other);
            assert!(sources.saved_text_metadata(path, &other).is_none());
        }
        // The filesystem's combined operation also retains the saved source.
        sources.invalidate(path);
        assert!(sources.saved_text_metadata(path, &first).is_none());
        // An editor save has no stamp, even of the same text.
        sources.set_saved(path.to_owned(), Some(SourceContent::from("old")));
        assert!(sources.saved_text_metadata(path, &copy).is_none());
        fs.inner.write(path, b"new").await.unwrap();
        let (bytes, metadata) = retained.read_with_metadata(path).await.unwrap();
        assert_eq!(bytes, b"new");
        assert_eq!(metadata.len, 3);
        assert_eq!(sources.snapshot(None).source(path), Some("new"));
        assert_eq!(fs.snapshot_reads.load(Ordering::SeqCst), 2);
        assert_eq!(
            sources
                .read_shared(retained.as_ref(), path)
                .await
                .unwrap()
                .text(),
            Some("new")
        );
        assert_eq!(fs.reads.load(Ordering::SeqCst), 2);
    }

    #[tokio::test]
    async fn late_metadata_missing_read_missing_and_old_bytes_cannot_replace_newer_saved_input() {
        for phase in [1, 2, 3] {
            let fs = Arc::new(TestFs::new(phase, true));
            let sources = Arc::new(WorkspaceSources::default());
            let pending = {
                let sources = sources.clone();
                let fs = fs.clone();
                tokio::spawn(async move {
                    sources
                        .read_shared(fs.as_ref(), Utf8Path::new("BP/a.json"))
                        .await
                })
            };
            fs.started.notified().await;
            sources.set_saved("BP/a.json".into(), Some(SourceContent::from("new")));
            fs.release.notify_one();
            let _ = pending.await.unwrap();
            assert_eq!(
                sources.snapshot(None).source(Utf8Path::new("BP/a.json")),
                Some("new"),
                "phase {phase}"
            );
        }
    }

    #[tokio::test]
    async fn unchanged_native_inputs_reuse_the_same_payload_across_consumers() {
        let fs = TestFs::new(0, true);
        let sources = WorkspaceSources::default();
        let a = sources
            .read_shared(&fs, Utf8Path::new("BP/a.json"))
            .await
            .unwrap()
            .shared_text()
            .unwrap();
        let b = sources
            .read_shared(&fs, Utf8Path::new("BP/a.json"))
            .await
            .unwrap()
            .shared_text()
            .unwrap();
        assert!(Arc::ptr_eq(&a, &b));
        assert_eq!(fs.reads.load(Ordering::SeqCst), 1);
        sources.invalidate(Utf8Path::new("BP"));
        fs.inner
            .write(Utf8Path::new("BP/a.json"), b"new")
            .await
            .unwrap();
        assert_eq!(
            sources
                .read_shared(&fs, Utf8Path::new("BP/a.json"))
                .await
                .unwrap()
                .text(),
            Some("new")
        );
    }

    /// A batch keeps held sources whose metadata is unchanged, reads the
    /// rest once, excludes outputs, and leaves the owner as single reads do.
    #[tokio::test]
    async fn batch_reads_reuse_held_sources_and_skip_excluded_ones() {
        let fs = Arc::new(TestFs::new(0, true));
        fs.inner
            .write(Utf8Path::new("BP/b.json"), b"b")
            .await
            .unwrap();
        fs.inner
            .write(Utf8Path::new("salp/.local/cache/memo.json"), b"{}")
            .await
            .unwrap();
        let sources = WorkspaceSources::default();
        let held = sources
            .read_shared(fs.as_ref(), Utf8Path::new("BP/a.json"))
            .await
            .unwrap()
            .shared_text()
            .unwrap();
        let reads = fs.reads.load(Ordering::SeqCst);
        let paths = [
            "BP/a.json",
            "BP/b.json",
            "BP/missing.json",
            "salp/.local/cache/memo.json",
        ]
        .map(Utf8PathBuf::from);
        let batch = sources
            .read_shared_batch(fs.as_ref(), &paths)
            .await
            .unwrap();

        let (a, _) = batch[0].as_ref().unwrap();
        assert!(Arc::ptr_eq(&a.shared_text().unwrap(), &held));
        assert_eq!(batch[1].as_ref().unwrap().0.text(), Some("b"));
        assert!(matches!(batch[2], Err(FsError::NotFound { .. })));
        assert_eq!(batch[3].as_ref().unwrap().0.text(), Some("{}"));
        // `a.json` was kept by its metadata; `b.json` and the excluded
        // output were read, and the missing file failed before a read.
        assert_eq!(fs.reads.load(Ordering::SeqCst), reads + 2);
        let snapshot = sources.snapshot(None);
        assert_eq!(
            snapshot.content(Utf8Path::new("BP/b.json")).unwrap().text(),
            Some("b")
        );
        assert!(snapshot
            .content(Utf8Path::new("salp/.local/cache/memo.json"))
            .is_none());
        assert!(snapshot.content(Utf8Path::new("BP/missing.json")).is_none());
    }

    #[tokio::test]
    async fn unknown_timestamps_revalidate_same_length_changes() {
        let fs = TestFs::new(0, false);
        let sources = WorkspaceSources::default();
        sources
            .read_shared(&fs, Utf8Path::new("BP/a.json"))
            .await
            .unwrap();
        fs.inner
            .write(Utf8Path::new("BP/a.json"), b"new")
            .await
            .unwrap();
        assert_eq!(
            sources
                .read_shared(&fs, Utf8Path::new("BP/a.json"))
                .await
                .unwrap()
                .text(),
            Some("new")
        );
        assert_eq!(fs.reads.load(Ordering::SeqCst), 2);
    }

    #[tokio::test]
    async fn saved_build_view_and_independent_editor_lanes_keep_their_ownership() {
        let fs = Arc::new(TestFs::new(0, true));
        let sources = Arc::new(WorkspaceSources::default());
        sources.set_saved("BP/a.json".into(), Some(SourceContent::from("old")));
        sources.set_overlays(
            "language-a",
            BTreeMap::from([("BP/a.json".into(), SourceContent::from("editor a"))]),
        );
        sources.set_overlays(
            "language-b",
            BTreeMap::from([("BP/a.json".into(), SourceContent::from("editor b"))]),
        );
        assert_eq!(
            sources
                .snapshot(Some("language-a"))
                .source(Utf8Path::new("BP/a.json")),
            Some("editor a")
        );
        assert_eq!(
            sources
                .snapshot(Some("language-b"))
                .source(Utf8Path::new("BP/a.json")),
            Some("editor b")
        );
        assert_eq!(
            sources
                .filesystem(fs)
                .read(Utf8Path::new("BP/a.json"))
                .await
                .unwrap(),
            b"old"
        );
        sources.set_overlays("language-a", Default::default());
        assert_eq!(
            sources
                .snapshot(Some("language-a"))
                .source(Utf8Path::new("BP/a.json")),
            Some("old")
        );
        assert_eq!(
            sources
                .snapshot(Some("language-b"))
                .source(Utf8Path::new("BP/a.json")),
            Some("editor b")
        );
    }

    #[tokio::test]
    async fn retained_filesystem_refreshes_output_exclusions_after_config_save() {
        let fs = Arc::new(TestFs::new(0, true));
        let sources = Arc::new(WorkspaceSources::default());
        let config = |target: &str| {
            format!(
                r#"{{"name":"p","packs":{{"behaviorPack":"BP"}},"salp":{{"profiles":{{"dev":{{"target":"{target}"}}}}}}}}"#
            )
        };
        let old = config("outA");
        sources.set_saved("config.json".into(), Some(SourceContent::from(old.clone())));
        sources.set_config_from_source(
            Utf8Path::new("config.json"),
            &old,
            salp_project_config::parse_project_config(&old).unwrap(),
        );
        for path in ["outA/a.json", "outB/a.json", "salp/.local/cache/memo.json"] {
            fs.inner.write(Utf8Path::new(path), b"{}").await.unwrap();
        }
        let captured = sources.filesystem(fs.clone());
        captured.read(Utf8Path::new("outA/a.json")).await.unwrap();
        captured.read(Utf8Path::new("outB/a.json")).await.unwrap();
        captured
            .read(Utf8Path::new("salp/.local/cache/memo.json"))
            .await
            .unwrap();
        assert!(sources
            .snapshot(None)
            .content(Utf8Path::new("outA/a.json"))
            .is_none());
        assert!(sources
            .snapshot(None)
            .content(Utf8Path::new("salp/.local/cache/memo.json"))
            .is_none());
        assert!(sources
            .snapshot(None)
            .content(Utf8Path::new("outB/a.json"))
            .is_some());
        let new = config("outB");
        sources.set_saved("config.json".into(), Some(SourceContent::from(new)));
        captured.read(Utf8Path::new("outB/a.json")).await.unwrap();
        captured.read(Utf8Path::new("outA/a.json")).await.unwrap();
        assert!(sources
            .snapshot(None)
            .content(Utf8Path::new("outB/a.json"))
            .is_none());
        assert!(sources
            .snapshot(None)
            .content(Utf8Path::new("outA/a.json"))
            .is_some());
    }

    #[test]
    fn snapshots_share_saved_map_and_copy_on_write_only_when_held() {
        let sources = WorkspaceSources::default();
        sources.set_saved("BP/a.json".into(), Some(SourceContent::from("v1")));
        sources.set_saved("BP/b.json".into(), Some(SourceContent::from("b1")));

        let first = sources.snapshot(None);
        let second = sources.snapshot(None);
        let unoverlaid = sources.snapshot(Some("editor"));
        assert!(std::ptr::eq(first.sources(), second.sources()));
        assert!(std::ptr::eq(first.sources(), unoverlaid.sources()));

        // Editing while `first` is held copies on write so `first` stays immutable.
        sources.set_saved("BP/a.json".into(), Some(SourceContent::from("v2")));
        assert_eq!(first.source(Utf8Path::new("BP/a.json")), Some("v1"));
        let after_cow = sources.snapshot(None);
        assert_eq!(after_cow.source(Utf8Path::new("BP/a.json")), Some("v2"));
        assert!(!std::ptr::eq(first.sources(), after_cow.sources()));

        // Dropping all snapshots lets subsequent edits mutate in place.
        let addr_before = std::ptr::from_ref(after_cow.sources());
        drop(first);
        drop(second);
        drop(unoverlaid);
        drop(after_cow);
        sources.set_saved("BP/a.json".into(), Some(SourceContent::from("v3")));
        let after_in_place = sources.snapshot(None);
        assert_eq!(
            after_in_place.source(Utf8Path::new("BP/a.json")),
            Some("v3")
        );
        assert_eq!(std::ptr::from_ref(after_in_place.sources()), addr_before);
    }
}
