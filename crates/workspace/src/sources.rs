//! The saved files of a workspace and the overlays of each session.

use std::collections::BTreeMap;
use std::sync::{Arc, Mutex};

use crate::coverage::Coverage;
use crate::saved_sources::{host_prefix, SavedSources, SourcePages};
use camino::{Utf8Path, Utf8PathBuf};
use salp_fs::{canonical_path_str, remove_subtree, PathKey, PathMapExt, PathStr};
use salp_fs::{DirEntry, FsError, FsFuture, FsMetadata, ProjectFs, SharedRead, SharedSource};

use crate::{SourceContent, SourceExclusions, SourceSnapshot};
use salp_project_config::ProjectConfig;
use salp_revision::Revision;

#[derive(Default)]
struct PendingSave {
    journals: usize,
    published: Option<Utf8PathBuf>,
}

#[derive(Default)]
pub(crate) struct Sources {
    // Only folded paths with saves awaiting a seed or reload need an alias.
    pending_saves: BTreeMap<String, PendingSave>,
    pub(crate) saved: SavedSources,
    overlays: BTreeMap<String, Arc<SourcePages>>,
    pub(crate) revision: u64,
    generation: u64,
    reads: BTreeMap<PathKey, u64>,
    config: Option<ProjectConfig>,
    config_path: Option<Utf8PathBuf>,
    exclusions: Option<Arc<SourceExclusions>>,
    pub(crate) coverage: Coverage,
}

/// Read tickets are consecutive within a batch. On cancellation or a host
/// error discard only this batch's still-pending tickets, never a later read.
struct ReadTickets<'a> {
    owner: &'a WorkspaceSources,
    range: std::ops::Range<u64>,
}

impl ReadTickets<'_> {
    fn settle(mut self) {
        self.range.end = self.range.start;
    }
}

impl Drop for ReadTickets<'_> {
    fn drop(&mut self) {
        if !self.range.is_empty() {
            self.owner
                .lock()
                .reads
                .retain(|_, ticket| !self.range.contains(ticket));
        }
    }
}

impl Sources {
    fn publish(&mut self, owner: &str, edits: Option<Arc<SourcePages>>) {
        if let Some(edits) = edits {
            match self.overlays.get_mut(owner) {
                Some(held) if Arc::ptr_eq(held, &edits) => return,
                Some(held) => *held = edits,
                None => {
                    self.overlays.insert(owner.to_owned(), edits);
                }
            }
        } else if self.overlays.remove(owner).is_none() {
            return;
        }
        self.revision += 1;
    }

    /// If an overlay has the same contents as a newly read save, use its
    /// allocation for both.
    fn share_edit(&self, key: &PathStr, source: &mut SourceContent) {
        // The contents are the ones that are already stored.
        if self.overlays.is_empty()
            || self
                .saved
                .view
                .get(key)
                .is_some_and(|held| held.same(source))
        {
            return;
        }
        let mut edits = self.overlays.values().filter_map(|lane| lane.get(key));
        if let Some(edit) = edits.find(|edit| *edit == &*source) {
            *source = edit.clone();
        }
    }

    pub(crate) fn retain_saved(&mut self, keep: impl Fn(&Utf8Path) -> bool) {
        self.reads.retain(|path, _| keep(path));
        if self.saved.retain(keep) {
            self.revision += 1;
        }
    }

    fn previous(
        &self,
        path: &Utf8Path,
        ticket: u64,
        excluded: bool,
    ) -> Option<(SourceContent, Option<FsMetadata>)> {
        if excluded || self.saved.view.is_empty() {
            return None;
        }
        let path = canonical_path_str(path.as_str());
        let key = PathStr::new(&path);
        if self.reads.get(key) != Some(&ticket) {
            return None;
        }
        let (source, stamp) = self.saved.get(key)?;
        // An unknown timestamp can never validate a read. Skip the
        // preliminary stat and get the next stamp with the file itself.
        let stamp = stamp.filter(|stamp| stamp.version().is_some());
        Some((source.clone(), stamp))
    }

    /// Revoke the pending reads in `scope`, visiting only those. Volume and
    /// absolute paths have several spellings that do not sort together.
    fn revoke_reads(&mut self, scope: &PathKey) {
        if host_prefix(scope) {
            self.reads.retain(|path, _| !path.starts_with(&**scope));
        } else {
            remove_subtree(&mut self.reads, scope);
        }
    }

    /// Have the next reads in `scope` take the files from the disk.
    pub(crate) fn expire(&mut self, scope: &PathKey) {
        self.revoke_reads(scope);
        self.saved.invalidate(scope);
    }

    /// Have the next search look at `scope` again.
    pub(crate) fn note_change(&mut self, scope: &PathKey) {
        self.coverage.change(scope, self.config_path.as_deref());
    }
}

/// One saved-source owner, with independent editor lanes. Search overlays remain
/// request-local; build filesystems always read the saved view. No lock is held
/// while a host effect or engine query runs.
#[derive(Default)]
pub struct WorkspaceSources(Mutex<Sources>);

impl WorkspaceSources {
    pub(crate) fn lock(&self) -> std::sync::MutexGuard<'_, Sources> {
        self.0.lock().expect("workspace source owner poisoned")
    }

    /// An allocation another lane of this root holds for `path` with exactly
    /// `text` (an editor's overlay, or the saved text), so a second consumer
    /// of the same edit shares it instead of copying.
    pub fn equal_text(&self, path: &Utf8Path, text: &str) -> Option<Revision> {
        let path = canonical_path_str(path.as_str());
        let key = PathStr::new(&path);
        let state = self.lock();
        state
            .overlays
            .values()
            .filter_map(|lane| lane.get(key))
            .chain(state.saved.view.get(key))
            .find_map(|source| match source {
                SourceContent::Text(s) if s.equals(text) => Some(s.clone()),
                _ => None,
            })
    }

    pub fn set_saved(&self, path: Utf8PathBuf, source: Option<SourceContent>) {
        Self::write_saved(&mut self.lock(), path, source);
    }

    pub fn track_pending_save(&self, key: &str) {
        self.lock()
            .pending_saves
            .entry(key.to_owned())
            .or_default()
            .journals += 1;
    }

    pub fn release_pending_save(&self, key: &str) {
        let mut state = self.lock();
        let pending = state
            .pending_saves
            .get_mut(key)
            .expect("tracked editor save");
        pending.journals -= 1;
        if pending.journals == 0 {
            state.pending_saves.remove(key);
        }
    }

    /// Publication and alias retirement share the saved-view lock. A replay
    /// moves the latest publication, even if a different session wrote it.
    fn publish_spelling(state: &mut Sources, key: &str, path: &Utf8Path) {
        let Some(pending) = state.pending_saves.get_mut(key) else {
            return;
        };
        if pending.published.as_deref() == Some(path) {
            return;
        }
        if let Some(old) = pending.published.replace(path.to_owned()) {
            Self::write_saved(state, old, None);
        }
    }

    /// The watcher read has already stored the source with its timestamp.
    pub fn observe_saved_path(&self, path: &Utf8Path) {
        let mut state = self.lock();
        if !state.pending_saves.is_empty() {
            Self::publish_spelling(&mut state, &path.as_str().to_ascii_lowercase(), path);
        }
    }

    /// The saved view owns both later writes and deletions. Only excluded
    /// files rely on journal text because they never enter the saved view.
    pub fn reconcile_save(
        &self,
        folded: Option<&str>,
        path: &Utf8Path,
        journaled: &SourceContent,
    ) -> Option<SourceContent> {
        let mut state = self.lock();
        let published = folded
            .and_then(|key| state.pending_saves.get(key))
            .and_then(|save| save.published.as_deref())
            .unwrap_or(path);
        let Some(source) = state.saved.view.get_path(published).cloned() else {
            return SourceExclusions::excludes_save(
                state.exclusions.as_deref(),
                state.config.as_ref(),
                published,
            )
            .then(|| journaled.clone());
        };
        if published != path {
            Self::write_saved(&mut state, path.to_owned(), Some(source.clone()));
        }
        Some(source)
    }

    fn write_saved(state: &mut Sources, path: Utf8PathBuf, source: Option<SourceContent>) {
        let refresh = state.config_path.as_deref() == Some(&path);
        let excluded = SourceExclusions::excludes_save(
            state.exclusions.as_deref(),
            state.config.as_ref(),
            &path,
        );
        if !excluded && source.is_some() && !state.pending_saves.is_empty() {
            Self::publish_spelling(state, &path.as_str().to_ascii_lowercase(), &path);
        }
        let key = PathKey::from(path);
        state.reads.remove(&key);
        if excluded {
            return;
        }
        state.note_change(&key);
        let changed = match source {
            Some(mut source) => {
                state.share_edit(key.as_path_str(), &mut source);
                state.saved.insert(key, source, None)
            }
            None => state.saved.remove(key.as_path_str()),
        };
        state.revision += u64::from(changed);
        if refresh {
            Self::refresh_config(state);
        }
    }

    /// Set the overlays of some files of `owner` as one change and keep its
    /// others. `None` removes an overlay.
    pub fn update_overlays(
        &self,
        owner: &str,
        edits: impl IntoIterator<Item = (PathKey, Option<SourceContent>)>,
    ) {
        Self::write_overlays(&mut self.lock(), owner, edits);
    }

    /// A build snapshot sees a whole editor batch, including any saves made
    /// before the last edit or close of a document.
    pub fn publish_documents(
        &self,
        owner: &str,
        saves: impl Iterator<Item = (Utf8PathBuf, Option<Revision>)>,
        edits: impl Iterator<Item = (PathKey, Option<Revision>)>,
    ) {
        let mut state = self.lock();
        for (path, text) in saves {
            Self::write_saved(&mut state, path, text.map(SourceContent::Text));
        }
        Self::write_overlays(
            &mut state,
            owner,
            edits.map(|(path, text)| (path, text.map(SourceContent::Text))),
        );
    }

    fn write_overlays(
        state: &mut Sources,
        owner: &str,
        edits: impl IntoIterator<Item = (PathKey, Option<SourceContent>)>,
    ) {
        let lane = state.overlays.entry(owner.to_owned()).or_default();
        let mut changed = false;
        for (path, content) in edits {
            changed |= SourcePages::set(lane, path.as_path_str(), content);
        }
        if lane.is_empty() {
            state.overlays.remove(owner);
        }
        state.revision += u64::from(changed);
    }

    pub fn set_overlays(&self, owner: &str, sources: BTreeMap<PathKey, SourceContent>) {
        let mut state = self.lock();
        if state
            .overlays
            .get(owner)
            .map_or(sources.is_empty(), |held| {
                held.len() == sources.len()
                    && held.iter().eq(sources
                        .iter()
                        .map(|(path, text)| (path.as_path_str(), text)))
            })
        {
            return;
        }
        let lane = SourcePages::from_sorted(sources.into_iter());
        state.publish(owner, (!lane.is_empty()).then(|| Arc::new(lane)));
    }

    /// Replace the overlays of `owner` with those of `view`, without copying
    /// them. The saved files of `view` aren't used, because a build may have
    /// older or fewer ones.
    pub fn share_overlays(&self, owner: &str, view: &SourceSnapshot) {
        self.lock().publish(owner, view.overlays.clone());
    }

    /// Whether this owner would build from any unsaved inputs.
    pub fn has_overlays(&self, owner: &str) -> bool {
        self.lock().overlays.contains_key(owner)
    }

    /// The current saved text at a path, when the workspace has observed it.
    pub fn saved_text(&self, path: &Utf8Path) -> Option<Arc<str>> {
        Some(self.saved_revision(path)?.to_arc())
    }

    pub fn saved_revision(&self, path: &Utf8Path) -> Option<Revision> {
        match self.saved_source(path)? {
            SourceContent::Text(text) => Some(text),
            SourceContent::Binary(_) => None,
        }
    }

    /// The contents `path` had when it was last read.
    pub fn saved_source(&self, path: &Utf8Path) -> Option<SourceContent> {
        self.lock().saved.view.get_path(path).cloned()
    }

    /// Metadata observed with exactly this saved text, in whichever allocation:
    /// overlapping reads of a file and copying consumers hold their own. Never
    /// pair a captured document with a newer read of other text or an unstamped
    /// editor save.
    pub fn saved_text_metadata(&self, path: &Utf8Path, text: &Revision) -> Option<FsMetadata> {
        let state = self.lock();
        let path = canonical_path_str(path.as_str());
        let (source, metadata) = state.saved.get(PathStr::new(&path))?;
        metadata.filter(|_| source.revision() == Some(text))
    }

    /// The editor overlays `owner` published, without saved text.
    pub fn overlays_of(&self, owner: &str) -> BTreeMap<PathKey, SourceContent> {
        let lane = self.lock().overlays.get(owner).cloned();
        lane.map(|lane| {
            lane.iter()
                .map(|(key, value)| (PathKey::new(key.as_str()), value.clone()))
                .collect()
        })
        .unwrap_or_default()
    }

    pub fn snapshot(&self, owner: Option<&str>) -> SourceSnapshot {
        let state = self.lock();
        SourceSnapshot {
            revision: state.revision,
            saved: state.saved.view.clone(),
            overlays: owner.and_then(|owner| state.overlays.get(owner)).cloned(),
        }
    }

    /// Explicit watch events invalidate even same-length edits with unchanged
    /// timestamps. A late physical read cannot overwrite a newer host update.
    pub fn invalidate(&self, path: &Utf8Path) {
        let scope = scope_of(path);
        let mut state = self.lock();
        state.expire(&scope);
        state.note_change(&scope);
    }

    pub fn forget(&self, path: &Utf8Path) {
        let scope = scope_of(path);
        let mut state = self.lock();
        state.revoke_reads(&scope);
        if state.saved.forget(&scope) {
            state.revision += 1;
        }
        state.note_change(&scope);
    }

    fn configure(state: &mut Sources, config: ProjectConfig) {
        if state.config.as_ref() == Some(&config) {
            return;
        }
        let exclusions = SourceExclusions::from_config(Some(&config));
        state.saved.retain(|path| !exclusions.contains_path(path));
        state.reads.clear();
        state.coverage.lose();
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
            .saved
            .view
            .get_path(path)
            .and_then(SourceContent::text)
            == Some(source)
        {
            if state.config_path.as_deref() != Some(path) {
                state.config_path = Some(path.to_owned());
                state.coverage.lose();
            }
            Self::configure(&mut state, config);
        }
    }

    pub fn config(&self) -> Option<ProjectConfig> {
        self.lock().config.clone()
    }

    fn refresh_config(state: &mut Sources) {
        let Some(path) = state.config_path.as_deref() else {
            return;
        };
        if let Some(config) = state
            .saved
            .view
            .get_path(path)
            .and_then(SourceContent::text)
            .and_then(|source| salp_project_config::parse_project_config(source).ok())
        {
            Self::configure(state, config);
        }
    }

    pub async fn exclusions(&self, fs: &dyn ProjectFs) -> Arc<SourceExclusions> {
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
    pub async fn current_exclusions(&self, fs: &dyn ProjectFs) -> SourceExclusions {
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

    fn admit<'a>(&self, paths: impl IntoIterator<Item = &'a Utf8Path>) -> ReadTickets<'_> {
        let mut state = self.lock();
        let first = state.generation;
        for path in paths {
            let ticket = state.generation;
            state.generation += 1;
            state.reads.insert(PathKey::from(path), ticket);
        }
        ReadTickets {
            owner: self,
            range: first..state.generation,
        }
    }

    /// Admit before the first host effect. A completion may only update the
    /// owner while its path ticket still belongs to that operation.
    pub async fn read_shared(
        &self,
        fs: &dyn ProjectFs,
        path: &Utf8Path,
    ) -> Result<SourceContent, FsError> {
        self.read_shared_with_metadata(fs, path)
            .await
            .map(|(source, _)| source)
    }

    pub async fn read_shared_with_metadata(
        &self,
        fs: &dyn ProjectFs,
        path: &Utf8Path,
    ) -> Result<(SourceContent, FsMetadata), FsError> {
        let tickets = self.admit([path]);
        let ticket = tickets.range.start;
        let excluded = self.exclusions(fs).await.contains(fs, path).await;
        let previous = self.lock().previous(path, ticket, excluded);
        let held = previous.as_ref().map(|(source, _)| source);
        let result: Result<_, FsError> = async {
            if let Some((source, Some(previous))) = &previous {
                let metadata = fs.metadata(path).await?;
                if previous.same_contents(&metadata)
                    && self.lock().reads.get_path(path) == Some(&ticket)
                {
                    return Ok((source.clone(), metadata));
                }
                return Ok((reuse_source(held, fs.read(path).await?), metadata));
            }
            let (bytes, metadata) = fs.read_with_metadata(path).await?;
            Ok((reuse_source(held, bytes), metadata))
        }
        .await;
        tickets.settle();
        Self::settle_read(&mut self.lock(), path, ticket, excluded, result)
    }

    /// [`Self::read_shared_with_metadata`] for each path, in order, with one
    /// batch of exclusion checks, metadata reads and file reads.
    pub async fn read_shared_batch(
        &self,
        fs: &dyn ProjectFs,
        paths: &[Utf8PathBuf],
    ) -> Result<Vec<Result<(SourceContent, FsMetadata), FsError>>, FsError> {
        self.read_batch(fs, paths, None).await
    }

    /// [`Self::read_shared_batch`] for paths a walk found, none of which
    /// [`Self::current_exclusions`] contain, so they need not be resolved again.
    pub async fn read_shared_found(
        &self,
        fs: &dyn ProjectFs,
        paths: &[Utf8PathBuf],
    ) -> Result<Vec<Result<(SourceContent, FsMetadata), FsError>>, FsError> {
        self.read_batch(fs, paths, Some(vec![false; paths.len()]))
            .await
    }

    /// [`Self::read_shared_batch`] for files that source discovery just
    /// listed. It left out links into generated output, so only the paths
    /// themselves are checked, without asking the file system about each.
    pub async fn read_shared_listed(
        &self,
        fs: &dyn ProjectFs,
        paths: &[Utf8PathBuf],
    ) -> Result<Vec<Result<(SourceContent, FsMetadata), FsError>>, FsError> {
        let exclusions = self.exclusions(fs).await;
        let excluded = paths.iter().map(|path| exclusions.contains_path(path));
        self.read_batch(fs, paths, Some(excluded.collect())).await
    }

    async fn read_batch(
        &self,
        fs: &dyn ProjectFs,
        paths: &[Utf8PathBuf],
        excluded: Option<Vec<bool>>,
    ) -> Result<Vec<Result<(SourceContent, FsMetadata), FsError>>, FsError> {
        let tickets = self.admit(paths.iter().map(|path| path.as_path()));
        let first = tickets.range.start;
        let excluded = match excluded {
            Some(excluded) => excluded,
            None => self.exclusions(fs).await.contains_batch(fs, paths).await,
        };
        let previous = {
            let state = self.lock();
            paths
                .iter()
                .zip(&excluded)
                .enumerate()
                .map(|(i, (path, &excluded))| state.previous(path, first + i as u64, excluded))
                .collect::<Vec<_>>()
        };
        // Held sources whose metadata is unchanged are kept without a read.
        let stamped = (0..paths.len())
            .filter(|&index| matches!(&previous[index], Some((_, Some(_)))))
            .collect::<Vec<_>>();
        // A fresh capture or a watch burst has none.
        let metadata = if stamped.is_empty() {
            Vec::new()
        } else {
            let paths = crate::discover::selected_paths(paths, &stamped);
            fs.metadata_batch(&paths).await?
        };
        let mut refresh_config = false;
        let mut results = (0..paths.len()).map(|_| None).collect::<Vec<_>>();
        {
            let state = self.lock();
            for (&index, metadata) in stamped.iter().zip(metadata) {
                let Some((source, Some(held))) = &previous[index] else {
                    continue;
                };
                if let Some(metadata) = metadata.filter(|metadata| {
                    metadata.same_contents(held)
                        && state.reads.get_path(&paths[index]) == Some(&(first + index as u64))
                }) {
                    refresh_config |= state.config_path.as_ref() == Some(&paths[index]);
                    results[index] = Some(Ok((source.clone(), metadata)));
                }
            }
        }
        let unread = (0..paths.len())
            .filter(|&index| results[index].is_none())
            .collect::<Vec<_>>();
        // The owner already holds these sources and stamps. Only the
        // configuration may still have to be read from its source.
        if unread.is_empty() && !refresh_config {
            return Ok(results.into_iter().flatten().collect());
        }
        let reads = if unread.is_empty() {
            Vec::new()
        } else {
            let paths = crate::discover::selected_paths(paths, &unread);
            fs.read_batch_with_metadata(&paths).await?
        };
        if reads.len() != unread.len() {
            return Err(FsError::Other("incomplete batch read".into()));
        }
        for (&index, read) in unread.iter().zip(reads) {
            // Bytes equal to the held text keep its allocation.
            let held = previous[index].as_ref().map(|(source, _)| source);
            results[index] =
                Some(read.map(|(bytes, metadata)| (reuse_source(held, bytes), metadata)));
        }
        tickets.settle();
        let mut state = self.lock();
        Ok(results
            .into_iter()
            .enumerate()
            .map(|(index, result)| {
                let result = result.expect("every path is kept or read");
                Self::settle_read(
                    &mut state,
                    &paths[index],
                    first + index as u64,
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
        mut result: Result<(SourceContent, FsMetadata), FsError>,
    ) -> Result<(SourceContent, FsMetadata), FsError> {
        let canonical = canonical_path_str(path.as_str());
        let key = PathStr::new(&canonical);
        if state.reads.get(key) == Some(&ticket) {
            let (owned, _) = state.reads.remove_entry(key).unwrap();
            match &mut result {
                Ok((source, metadata)) if !excluded => {
                    state.share_edit(key, source);
                    let changed = state
                        .saved
                        .insert(owned, source.clone(), Some(metadata.clone()));
                    state.revision += u64::from(changed);
                    if state.config_path.as_deref() == Some(path) {
                        Self::refresh_config(state);
                    }
                    return result;
                }
                Ok(_) | Err(FsError::NotFound { .. }) => {
                    if state.saved.remove(key) {
                        state.revision += 1;
                    }
                }
                _ => {}
            }
        }
        result.map(|(source, metadata)| {
            let source = state
                .saved
                .view
                .get(key)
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

/// Compare file bytes against the original pieces without joining a split
/// editor revision just to discover that the bytes have not changed.
fn reuse_source(held: Option<&SourceContent>, bytes: Vec<u8>) -> SourceContent {
    match held {
        Some(SourceContent::Text(text)) if text.len() == bytes.len() => {
            let mut rest = Some(bytes.as_slice());
            text.for_each_chunk(|chunk| {
                rest = rest.and_then(|tail| tail.strip_prefix(chunk.as_bytes()))
            });
            if rest == Some(&[]) {
                return SourceContent::Text(text.clone());
            }
        }
        Some(SourceContent::Binary(data)) if data.as_ref() == bytes => {
            return SourceContent::Binary(data.clone());
        }
        _ => {}
    }
    SourceContent::from(bytes)
}

/// `path` as the held sources spell theirs. The root holds all of them.
pub(crate) fn scope_of(path: &Utf8Path) -> PathKey {
    match PathKey::from(path) {
        root if root.as_str() == "." => PathKey::from(Utf8PathBuf::new()),
        scope => scope,
    }
}

struct SourceFs {
    inner: Arc<dyn ProjectFs>,
    sources: Arc<WorkspaceSources>,
}

impl SourceFs {
    async fn remember(&self, path: &Utf8Path, bytes: &[u8]) {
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
    }

    /// Run `write`, which gives `path` these bytes, and remember them.
    fn written<'a>(
        &'a self,
        path: &'a Utf8Path,
        bytes: &'a [u8],
        write: FsFuture<'a, ()>,
    ) -> FsFuture<'a, ()> {
        Box::pin(async move {
            self.sources.invalidate(path);
            write.await?;
            self.remember(path, bytes).await;
            Ok(())
        })
    }
}

impl ProjectFs for SourceFs {
    fn installed_extensions(&self) -> Option<&salp_fs::InstalledExtensions> {
        self.inner.installed_extensions()
    }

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
    /// so the build and language engines hold one allocation.
    fn read_shared_source<'a>(
        &'a self,
        path: &'a Utf8Path,
    ) -> FsFuture<'a, Option<(SharedSource, FsMetadata)>> {
        Box::pin(async move {
            let (source, metadata) = self
                .sources
                .read_shared_with_metadata(self.inner.as_ref(), path)
                .await?;
            Ok(Some((source, metadata)))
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
            Ok(Some(reads))
        })
    }
    fn read_listed_sources<'a>(
        &'a self,
        paths: &'a [Utf8PathBuf],
    ) -> FsFuture<'a, Option<Vec<SharedRead>>> {
        Box::pin(async move {
            let reads = self
                .sources
                .read_shared_listed(self.inner.as_ref(), paths)
                .await?;
            Ok(Some(reads))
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
        self.written(path, bytes, self.inner.write(path, bytes))
    }
    fn save<'a>(&'a self, path: &'a Utf8Path, bytes: &'a [u8]) -> FsFuture<'a, ()> {
        self.written(path, bytes, self.inner.save(path, bytes))
    }
    fn save_batch<'a>(
        &'a self,
        files: &'a [(&'a Utf8Path, &'a [u8])],
    ) -> FsFuture<'a, Vec<Result<(), FsError>>> {
        Box::pin(async move {
            for (path, _) in files {
                self.sources.invalidate(path);
            }
            let results = self.inner.save_batch(files).await?;
            for ((path, bytes), result) in files.iter().zip(&results) {
                if result.is_ok() {
                    self.remember(path, bytes).await;
                }
            }
            Ok(results)
        })
    }
    fn append<'a>(&'a self, path: &'a Utf8Path, bytes: &'a [u8]) -> FsFuture<'a, ()> {
        Box::pin(async move {
            self.sources.invalidate(path);
            self.inner.append(path, bytes).await?;
            self.sources.forget(path);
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
    fn read_dir_with_links<'a>(
        &'a self,
        path: &'a Utf8Path,
    ) -> FsFuture<'a, (Vec<DirEntry>, bool)> {
        self.inner.read_dir_with_links(path)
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
    ) -> FsFuture<'a, salp_fs::Walk> {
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
        assert!(first.same(&second));
        let held = sources.read_shared(inner.as_ref(), path).await.unwrap();
        assert!(held.revision().unwrap().same(&first));

        let draft = Revision::from("{\"draft\":1}");
        sources.set_overlays(
            "editor",
            BTreeMap::from([(path.into(), SourceContent::Text(draft.clone()))]),
        );
        assert!(sources
            .equal_text(path, "{\"draft\":1}")
            .unwrap()
            .same(&draft));
        assert!(sources.equal_text(path, "{\"other\":1}").is_none());
        assert!(sources.equal_text(path, "{}").unwrap().same(&first));

        inner.write(path, draft.as_bytes()).await.unwrap();
        sources.invalidate(path);
        let saved = text(fs.read_shared_source(path).await.unwrap());
        assert!(saved.same(&draft));
        assert!(sources.saved_revision(path).unwrap().same(&draft));
        sources.forget(path);
        sources.set_saved(path.into(), Some("{\"draft\":1}".into()));
        assert!(sources.saved_revision(path).unwrap().same(&draft));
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
            assert_eq!(sources.snapshot(None).len(), 1);
            sources.invalidate(Utf8Path::new(path));
            assert!(
                sources
                    .saved_text_metadata("BP/a.json".into(), &Revision::from("{}"))
                    .is_none(),
                "{path}"
            );
            if folder {
                fs.remove_dir_all(Utf8Path::new(path)).await.unwrap();
            } else {
                fs.remove_file(Utf8Path::new(path)).await.unwrap();
            }
            assert!(sources.snapshot(None).is_empty(), "{path}");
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
            .revision()
            .cloned()
            .unwrap();
        let second = sources
            .read_shared(retained.as_ref(), path)
            .await
            .unwrap()
            .revision()
            .cloned()
            .unwrap();
        assert!(first.same(&second));
        assert_eq!(fs.snapshot_reads.load(Ordering::SeqCst), 1);
        assert_eq!(fs.reads.load(Ordering::SeqCst), 1);
        assert_eq!(sources.saved_text_metadata(path, &first).unwrap().len, 3);
        // Equal text in another allocation gets the same metadata.
        let copy = Revision::from("old");
        assert_eq!(sources.saved_text_metadata(path, &copy).unwrap().len, 3);
        for other in ["new", "older"] {
            let other = Revision::from(other);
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
    async fn matching_disk_reads_preserve_split_editor_text() {
        let path = Utf8Path::new("BP/test.json");
        let text = Revision::from("a".repeat(9000))
            .replace(3..3, "雪")
            .unwrap();
        let fs = MemFs::with_files([(path.as_str(), format!("aaa雪{}", "a".repeat(8997)))]);
        let sources = WorkspaceSources::default();
        sources.set_saved(path.to_owned(), Some(SourceContent::Text(text.clone())));
        let single = sources.read_shared(&fs, path).await.unwrap();
        let batch = sources
            .read_shared_found(&fs, &[path.to_owned()])
            .await
            .unwrap();
        assert!(single.revision().unwrap().same(&text));
        assert!(batch[0].as_ref().unwrap().0.revision().unwrap().same(&text));
        let mut chunks = 0;
        text.for_each_chunk(|_| chunks += 1);
        assert_eq!(chunks, 3);
    }

    #[cfg(all(unix, feature = "native"))]
    #[tokio::test]
    async fn listed_sources_are_read_without_resolving_them_again() {
        struct Unresolved(salp_fs::NativeFs, AtomicUsize);
        impl ProjectFs for Unresolved {
            salp_fs::delegate_project_fs!(0; read, write, metadata, remove_file, create_dir_all, remove_dir_all, exists, is_dir, read_dir);
            fn walk_files_with_identity<'a>(
                &'a self,
                root: &'a Utf8Path,
                ignored: &'a [&'a str],
            ) -> FsFuture<'a, salp_fs::Walk> {
                self.0.walk_files_with_identity(root, ignored)
            }
            fn canonicalize_batch<'a>(
                &'a self,
                paths: &'a [Utf8PathBuf],
            ) -> FsFuture<'a, Vec<Option<Utf8PathBuf>>> {
                self.1.fetch_add(1, Ordering::SeqCst);
                self.0.canonicalize_batch(paths)
            }
        }
        let dir = tempfile::tempdir().unwrap();
        for folder in ["BP", "target/packs"] {
            std::fs::create_dir_all(dir.path().join(folder)).unwrap();
        }
        std::fs::write(dir.path().join("BP/a.json"), "{}").unwrap();
        std::fs::write(dir.path().join("target/packs/built.json"), "{}").unwrap();
        let link = dir.path().join("BP/link.json");
        std::os::unix::fs::symlink("../target/packs/built.json", link).unwrap();
        let config = salp_project_config::parse_project_config(
            r#"{"name":"p","packs":{"behaviorPack":"BP"}}"#,
        )
        .unwrap();
        let sources = Arc::new(WorkspaceSources::default());
        sources.set_config(config.clone());
        let native = Arc::new(Unresolved(
            salp_fs::NativeFs::new(dir.path()),
            AtomicUsize::new(0),
        ));
        let fs = sources.filesystem(native.clone());

        // The listing already leaves out the link into the output.
        let listed = crate::discover_source_files(fs.as_ref(), &config)
            .await
            .unwrap();
        assert_eq!(listed, ["BP/a.json"]);
        let reads = fs.read_listed_sources(&listed).await.unwrap().unwrap();
        assert_eq!(reads[0].as_ref().unwrap().0.text(), Some("{}"));
        assert_eq!(native.1.load(Ordering::SeqCst), 0);
        assert_eq!(sources.snapshot(None).source(&listed[0]), Some("{}"));

        // A link named by anyone else is still resolved, and not kept.
        let link = [Utf8PathBuf::from("BP/link.json")];
        fs.read_shared_sources(&link).await.unwrap();
        assert_eq!(native.1.load(Ordering::SeqCst), 1);
        assert_eq!(sources.snapshot(None).source(&link[0]), None);
    }

    #[tokio::test]
    async fn cancelling_a_batch_releases_only_its_own_tickets() {
        use std::{
            future::Future,
            task::{Context, Waker},
        };
        let mut cx = Context::from_waker(Waker::noop());
        let fs = TestFs::new(3, true);
        let sources = WorkspaceSources::default();
        let paths = ["BP/a.json".into(), "BP/b.json".into()];
        let mut pending = Box::pin(sources.read_shared_found(&fs, &paths));
        assert!(pending.as_mut().poll(&mut cx).is_pending());
        assert_eq!(sources.lock().reads.len(), 2);

        fs.hold.store(3, Ordering::SeqCst);
        let mut newer = Box::pin(sources.read_shared(&fs, &paths[0]));
        assert!(newer.as_mut().poll(&mut cx).is_pending());
        drop(pending);
        assert_eq!(sources.lock().reads.len(), 1);
        fs.release.notify_one();
        assert_eq!(newer.await.unwrap().text(), Some("old"));
        assert!(sources.lock().reads.is_empty());
        assert_eq!(sources.snapshot(None).source(&paths[0]), Some("old"));
    }

    #[tokio::test]
    async fn a_folder_event_during_a_batch_spares_siblings_and_old_snapshots() {
        use std::{
            future::Future,
            task::{Context, Waker},
        };
        let mut cx = Context::from_waker(Waker::noop());
        let sources = WorkspaceSources::default();
        let fs = TestFs::new(3, true);
        let paths = ["BP/a.json", "BP-old/a.json"].map(Utf8PathBuf::from);
        fs.inner.write(&paths[1], b"sibling").await.unwrap();
        sources.set_saved(paths[0].clone(), Some("before".into()));
        let before = sources.snapshot(None);
        let mut batch = Box::pin(sources.read_shared_found(&fs, &paths));
        assert!(batch.as_mut().poll(&mut cx).is_pending());
        sources.forget(Utf8Path::new("./BP/"));
        assert_eq!(sources.lock().reads.len(), 1);
        fs.release.notify_one();
        let reads = batch.await.unwrap();
        assert_eq!(reads[0].as_ref().unwrap().0.text(), Some("old"));
        assert_eq!(before.source(&paths[0]), Some("before"));
        let after = sources.snapshot(None);
        assert_eq!(after.source(&paths[0]), None);
        assert_eq!(after.source(&paths[1]), Some("sibling"));
        assert!(sources.lock().reads.is_empty());

        // Saving the same text clears the stamp and keeps the shared map.
        let text = Revision::from("sibling");
        assert!(sources.saved_text_metadata(&paths[1], &text).is_some());
        sources.set_saved(paths[1].clone(), Some("sibling".into()));
        assert!(sources.saved_text_metadata(&paths[1], &text).is_none());
        assert!(Arc::ptr_eq(&after.saved, &sources.snapshot(None).saved));
    }

    #[tokio::test]
    async fn an_unchanged_batch_reads_nothing_and_retires_its_tickets() {
        let sources = WorkspaceSources::default();
        let fs = TestFs::new(0, true);
        let config = r#"{"name":"p","packs":{"behaviorPack":"BP"}}"#;
        let config_path = Utf8Path::new("config.json");
        fs.inner
            .write(config_path, config.as_bytes())
            .await
            .unwrap();
        let paths = ["BP/a.json".into(), config_path.to_owned()];
        sources.read_shared_batch(&fs, &paths).await.unwrap();
        let reads = fs.reads.load(Ordering::SeqCst);
        let before = sources.snapshot(None);
        let again = sources.read_shared_batch(&fs, &paths).await.unwrap();
        assert_eq!(again[0].as_ref().unwrap().0.text(), Some("old"));
        assert_eq!(fs.reads.load(Ordering::SeqCst), reads);
        assert!(sources.lock().reads.is_empty());
        let after = sources.snapshot(None);
        assert_eq!(after.revision, before.revision);
        assert!(Arc::ptr_eq(&before.saved, &after.saved));

        // A batch that validates the selected config still applies it.
        let parse = |text: &str| salp_project_config::parse_project_config(text).unwrap();
        sources.set_config_from_source(config_path, config, parse(config));
        let other = r#"{"name":"other","packs":{"behaviorPack":"BP"}}"#;
        sources.set_config(parse(other));
        sources.read_shared_batch(&fs, &paths).await.unwrap();
        assert_eq!(fs.reads.load(Ordering::SeqCst), reads);
        assert_eq!(sources.config(), Some(parse(config)));
        assert!(sources.lock().reads.is_empty());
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
            .revision()
            .cloned()
            .unwrap();
        let b = sources
            .read_shared(&fs, Utf8Path::new("BP/a.json"))
            .await
            .unwrap()
            .revision()
            .cloned()
            .unwrap();
        assert!(a.same(&b));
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
            .revision()
            .cloned()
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
        assert!(a.revision().unwrap().same(&held));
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
    async fn loading_gitignore_does_not_change_config_only_save_rules() {
        let fs = MemFs::with_files([(".gitignore", "BP/ignored.json")]);
        let sources = WorkspaceSources::default();
        let config = salp_project_config::parse_project_config(
            r#"{"name":"p","packs":{"behaviorPack":"BP"},"salp":{"profiles":{"dev":{"target":"out"}}}}"#
        ).unwrap();
        sources.set_config(config);
        sources.exclusions(&fs).await;
        sources.set_saved("BP/ignored.json".into(), Some("saved".into()));
        sources.set_saved(r"out\x.json".into(), Some("generated".into()));
        assert_eq!(sources.snapshot(None).len(), 1);
        assert_eq!(
            sources.snapshot(None).source("BP/ignored.json".into()),
            Some("saved")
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
    fn capturing_an_edit_shares_both_maps_and_keeps_split_text() {
        let sources = WorkspaceSources::default();
        for path in ["b", "c"] {
            sources.set_saved(path.into(), Some(SourceContent::from("on disk")));
        }
        let rev = Revision::from("a".repeat(9000))
            .replace(3..3, "雪")
            .unwrap();
        sources.set_overlays(
            "editor",
            [
                ("a".into(), SourceContent::from("first")),
                ("b".into(), SourceContent::Text(rev.clone())),
                ("d".into(), SourceContent::from("last")),
            ]
            .into(),
        );
        let snapshot = sources.snapshot(Some("editor"));
        let next = sources.snapshot(Some("editor"));
        assert!(Arc::ptr_eq(&snapshot.saved, &sources.snapshot(None).saved));
        assert!(Arc::ptr_eq(
            snapshot.overlays.as_ref().unwrap(),
            next.overlays.as_ref().unwrap()
        ));
        assert_eq!(snapshot.len(), 4);
        assert!(snapshot
            .entries()
            .map(|(p, _)| p.as_str())
            .eq(["a", "b", "c", "d"]));
        let path = Utf8Path::new("b");
        sources.update_overlays("editor", [(path.into(), Some("new".into()))]);
        sources.set_saved("b".into(), Some(SourceContent::Text(rev.clone())));
        for view in [&snapshot, &sources.snapshot(None)] {
            let Some(SourceContent::Text(text)) = view.content(path) else {
                panic!()
            };
            assert!(rev.same(text));
            let mut chunks = 0;
            text.for_each_chunk(|_| chunks += 1);
            assert_eq!(chunks, 3);
        }
        assert_eq!(sources.snapshot(Some("editor")).source(path), Some("new"));
    }

    fn rows<'a>(
        entries: impl Iterator<Item = (&'a PathStr, &'a SourceContent)>,
    ) -> impl Iterator<Item = (&'a str, &'a SourceContent)> {
        entries.map(|(path, source)| (path.as_str(), source))
    }

    #[test]
    fn sparse_multi_page_lanes_merge_like_an_ordered_map() {
        let sources = WorkspaceSources::default();
        let mut expected = BTreeMap::<PathKey, SourceContent>::new();
        for i in 0..4096 {
            let path = PathKey::new(format!("BP/{i:05}"));
            if i % 5 != 0 {
                sources.set_saved(path.to_path_buf(), Some("disk".into()));
                expected.insert(path, "disk".into());
            }
        }
        let edits = (0..4096)
            .step_by(5)
            .chain((1..4096).step_by(17))
            .map(|i| {
                (
                    PathKey::new(format!("BP/{i:05}")),
                    SourceContent::from(format!("edit{i}")),
                )
            })
            .collect::<BTreeMap<_, _>>();
        sources.set_overlays("e", edits.clone());
        expected.extend(edits);
        let before = sources.snapshot(Some("e"));
        assert_eq!(before.len(), expected.len());
        assert!(rows(before.entries()).eq(rows(expected.iter().map(|(p, s)| (p.as_path_str(), s)))));
        for i in (0..4096).step_by(95) {
            let path = PathKey::new(format!("BP/{i:05}"));
            sources.update_overlays("e", [(path.clone(), Some("changed".into()))]);
            assert_eq!(before.source(&path), expected[&path].text());
            expected.insert(path, "changed".into());
        }
        assert!(rows(sources.snapshot(Some("e")).entries())
            .eq(rows(expected.iter().map(|(p, s)| (p.as_path_str(), s)))));
        sources.set_overlays("e", Default::default());
        assert!(sources
            .snapshot(Some("e"))
            .entries()
            .eq(sources.snapshot(None).entries()));
    }

    #[test]
    fn overlays_survive_saved_deletion_and_reopen_without_changing_held_views() {
        let sources = WorkspaceSources::default();
        let path = Utf8Path::new("BP/雪.json");
        sources.set_saved(path.into(), Some("saved".into()));
        let mut edits = (0..1000)
            .map(|i| (PathKey::new(format!("BP/{i}.json")), "other".into()))
            .collect::<BTreeMap<_, _>>();
        edits.insert(path.into(), "first".into());
        sources.set_overlays("e", edits);
        let before = sources.snapshot(Some("e"));
        sources.forget("BP".into());
        sources.update_overlays("e", [(r"BP\雪.json".into(), Some("edited".into()))]);
        let edit = sources.snapshot(Some("e"));
        assert_eq!(edit.len(), 1001);
        sources.set_overlays("e", BTreeMap::new());
        assert!(sources.snapshot(Some("e")).is_empty());
        sources.set_overlays("e", [(path.into(), "again".into())].into());
        assert_eq!(sources.snapshot(Some("e")).source(path), Some("again"));
        assert_eq!(before.source(path), Some("first"));
        assert_eq!(edit.source(path), Some("edited"));
    }

    #[test]
    fn snapshots_share_saved_map_and_copy_on_write_only_when_held() {
        let sources = WorkspaceSources::default();
        sources.set_saved("BP/a.json".into(), Some(SourceContent::from("v1")));
        sources.set_saved("BP/b.json".into(), Some(SourceContent::from("b1")));

        let first = sources.snapshot(None);
        let second = sources.snapshot(None);
        let unoverlaid = sources.snapshot(Some("editor"));
        assert!(std::ptr::eq(first.saved.as_ref(), second.saved.as_ref()));
        assert!(std::ptr::eq(
            first.saved.as_ref(),
            unoverlaid.saved.as_ref()
        ));

        // Editing while `first` is held copies on write so `first` stays immutable.
        sources.set_saved("BP/a.json".into(), Some(SourceContent::from("v2")));
        assert_eq!(first.source(Utf8Path::new("BP/a.json")), Some("v1"));
        let after_cow = sources.snapshot(None);
        assert_eq!(after_cow.source(Utf8Path::new("BP/a.json")), Some("v2"));
        assert!(!std::ptr::eq(
            first.saved.as_ref(),
            after_cow.saved.as_ref()
        ));

        // Dropping all snapshots lets subsequent edits mutate in place.
        let addr_before = std::ptr::from_ref(after_cow.saved.as_ref());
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
        assert_eq!(
            std::ptr::from_ref(after_in_place.saved.as_ref()),
            addr_before
        );
    }
}
