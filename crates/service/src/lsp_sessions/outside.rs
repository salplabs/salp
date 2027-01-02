//! Files other programs change while a session is open: a texture saved in
//! another editor, a checkout, an agent in a terminal.

use std::collections::{BTreeMap, BTreeSet};
use std::sync::{Arc, Mutex, OnceLock, PoisonError};

use camino::{Utf8Path, Utf8PathBuf};
use futures_util::FutureExt;
use salp_analysis::WorkspaceInput;
use salp_fs::{FsMetadata, PathKey, ProjectFs};
use salp_project_config::extension::EXTENSION_ROOT;
use salp_protocol::{HostError, LspOutsideChanges};
use salp_workspace::{
    ExtensionFiles, ProjectLoaders, SourceContent, SourceExclusions, WorkspaceSources,
};

use super::closed_lsp_session;
use super::registry::{is_extension_path, LanguageSessions};
use super::session::{LspSessionState, WorkspaceChange};
use crate::follow::{excluded_roots, Follower};
use crate::host::Host;
#[cfg(feature = "build")]
use crate::speculation::SavedChanges;
use crate::watch::WatchedPath;
use crate::workspace_sources::WorkspaceRoots;

const CONFIG: &str = "config.json";

/// What other programs did to the files of the project.
#[derive(Default)]
pub(super) struct OutsideFiles {
    pub(super) removed: Vec<String>,
    /// Files the index knows only by name, or by other contents than text.
    pub(super) assets: Vec<salp_lsp::WatchedFile>,
    pub(super) texts: Vec<salp_lsp::WatchedFile>,
}

/// The files the index has at and below a path, with their saved text.
pub(super) type Known = Vec<(String, Option<salp_revision::Revision>)>;

/// Follows the project of one session.
#[derive(Default)]
pub(super) struct Outside {
    follower: OnceLock<Follower>,
    /// The assets and extension files last reported, by the editors or by this.
    /// The index holds no contents to compare them with.
    seen: Mutex<BTreeMap<PathKey, FsMetadata>>,
}

impl Outside {
    /// Start following, if the project is a folder on disk. A session works
    /// without: its files then change only when the editors say so.
    pub(super) async fn follow(
        &self,
        roots: &WorkspaceRoots,
        source_id: &str,
        fs: &dyn ProjectFs,
        config: &str,
    ) {
        let Some(root) = fs.native_root().and_then(|root| root.to_str()) else {
            return;
        };
        // The folder of a draft doesn't hold the project's files.
        if salp_workspace::split_draft_root(root).is_some() {
            return;
        }
        let config = salp_project_config::parse_project_config(config).ok();
        if let Ok(follower) = roots.follow(source_id, root, ignored(root, config.as_ref())) {
            let _ = self.follower.set(follower);
            let extensions = Utf8Path::new(EXTENSION_ROOT);
            self.note(extensions, fs.metadata(extensions).await.ok());
        }
    }

    /// Remember `path` as it is now. Returns whether it is news.
    fn note(&self, path: &Utf8Path, now: Option<FsMetadata>) -> bool {
        let mut seen = self.seen.lock().unwrap_or_else(PoisonError::into_inner);
        match now {
            Some(now) => seen.insert(path.into(), now.clone()) != Some(now),
            None => seen.remove(&PathKey::from(path)).is_some(),
        }
    }

    /// Those of `paths` that are not as last seen. A file that is gone by now is
    /// left to the event of its removal.
    async fn news(&self, fs: &dyn ProjectFs, paths: Vec<Utf8PathBuf>) -> Vec<Utf8PathBuf> {
        if paths.is_empty() {
            return paths;
        }
        let now = fs.metadata_batch(&paths).await.unwrap_or_default();
        let news = paths.into_iter().zip(now);
        let news = news.filter(|(path, now)| self.note(path, now.clone()));
        news.map(|(path, _)| path).collect()
    }

    /// Whether any of `paths` can change what the extensions do.
    async fn extensions_changed(&self, fs: &dyn ProjectFs, paths: &[WatchedPath]) -> bool {
        let folder = Utf8Path::new(EXTENSION_ROOT);
        let mut changed = false;
        for WatchedPath { path, rescan } in paths {
            if path != folder && path.starts_with(folder) {
                let now = fs.metadata(path).await.ok();
                changed |= self.note(path, now.clone()) || now.is_none();
            } else if *rescan && folder.starts_with(path) {
                changed |= self.note(folder, fs.metadata(folder).await.ok());
            }
        }
        changed
    }
}

/// The folders of the project at `root` that hold no sources.
fn ignored(root: &str, config: Option<&salp_project_config::ProjectConfig>) -> Vec<Utf8PathBuf> {
    config
        .map(|config| excluded_roots(root, config, Vec::new()))
        .unwrap_or_default()
}

/// Changed files, not loaded yet.
#[derive(Default)]
struct Plan {
    removed: Vec<String>,
    found: Vec<Utf8PathBuf>,
    folders: Vec<(Utf8PathBuf, Known)>,
}

impl Plan {
    /// Lost events, membership changes and repairs of a failed scan need a
    /// full scan, even if the repaired file has its old text again.
    fn new(state: &LspSessionState, paths: Vec<WatchedPath>) -> Option<Self> {
        let mut plan = Self::default();
        for WatchedPath { path, rescan } in paths {
            if matches!(path.as_str(), "" | ".gitignore")
                || salp_lsp::changes_installed_packages(&path)
                || state.should_retry_reload(path.as_str())
            {
                return None;
            }
            let covered = plan
                .folders
                .last()
                .is_some_and(|(above, _)| path.starts_with(above));
            if !rescan {
                if !covered {
                    // A moved folder and the file replacing it can share one event.
                    let below = state.server.analysis().project_files_under(path.as_str());
                    plan.removed.extend(below);
                }
                plan.found.push(path);
            } else if !covered {
                let known = state.known_files(path.as_str());
                plan.folders.push((path, known));
            }
        }
        Some(plan)
    }

    /// Compare changed folders and vanished paths with the disk. Costs nothing
    /// for the single files most changes are.
    async fn scan(
        &mut self,
        sources: &WorkspaceSources,
        fs: &dyn ProjectFs,
        excluded: &SourceExclusions,
    ) {
        let named = self.found.len();
        let pruned = excluded.ignore().prune_rules();
        for (path, known) in self.folders.drain(..) {
            // Acquired types are part of the index, but no files on disk.
            let known = known.into_iter().filter(|(file, _)| {
                salp_fs::layout::types_path(file).is_none() && !file.contains("node_modules/")
            });
            let (names, texts): (Vec<_>, Vec<_>) = known
                .map(|(file, text)| (Utf8PathBuf::from(file), text))
                .unzip();
            let now = fs.metadata_batch(&names).await.unwrap_or_default();
            let mut unchanged = BTreeSet::new();
            for ((file, text), now) in names.into_iter().zip(texts).zip(now) {
                let Some(now) = now.filter(|now| !now.is_dir) else {
                    self.removed.push(file.into_string());
                    continue;
                };
                // Windows reports the folder of every changed file. Those that
                // still have their size and time need no reading.
                let read = text.and_then(|text| sources.saved_text_metadata(&file, &text));
                let same = read.is_some_and(|read| read.same_contents(&now));
                if now.version().is_some() && same {
                    unchanged.insert(file);
                }
            }
            if !salp_fs::is_pruned_directory(&path, &pruned) {
                let files = fs.walk_files_filtered(&path, &pruned).await;
                for file in files.unwrap_or_default() {
                    if !unchanged.contains(&file)
                        && self.found[..named].binary_search(&file).is_err()
                    {
                        self.found.push(file);
                    }
                }
            }
        }
    }

    async fn load(
        mut self,
        outside: &Outside,
        sources: &Arc<WorkspaceSources>,
        fs: &dyn ProjectFs,
        excluded: &SourceExclusions,
        extensions: &ExtensionFiles,
        loaders: &ProjectLoaders,
    ) -> OutsideFiles {
        self.scan(sources, fs, excluded).await;
        let mut texts = Vec::new();
        let mut assets = Vec::new();
        for path in self.found {
            // Installed packages are captured again, not taken in one by one.
            if !salp_analysis::accepts_workspace_change(path.as_str(), || false) {
                continue;
            }
            match WorkspaceInput::in_project(&path, extensions, loaders) {
                WorkspaceInput::Path | WorkspaceInput::Bytes => assets.push(path),
                WorkspaceInput::Skip => {}
                WorkspaceInput::Text => texts.push((path, None, WorkspaceInput::Text)),
            }
        }
        let assets = outside.news(fs, assets).await.into_iter();
        let assets = assets.map(|path| {
            let kind = WorkspaceInput::asset(path.as_str());
            (path, None, kind)
        });
        for path in &self.removed {
            outside.note(path.as_str().into(), None);
        }
        let load = |files| {
            salp_lsp::load_watched_file_batch(sources, fs, CONFIG.into(), excluded, files, true)
        };
        OutsideFiles {
            removed: self.removed,
            assets: load(assets.collect()).await,
            texts: load(texts).await,
        }
    }
}

impl LanguageSessions {
    /// Wait until other programs change files of the project and take them in.
    /// What the session knows already, such as its own saves, is no change.
    pub(crate) async fn next_outside_changes<H: Host + ?Sized>(
        &self,
        host: &H,
        session_id: &str,
    ) -> Result<LspOutsideChanges, HostError> {
        self.await_seed(session_id.to_owned()).await?;
        loop {
            let paths = self.next_paths(session_id).await?;
            if let Some(changes) = self.take_in(host, session_id, paths).await? {
                return Ok(changes);
            }
        }
    }

    async fn next_paths(&self, session_id: &str) -> Result<Vec<WatchedPath>, HostError> {
        // The session may close while this waits, so it holds no lease.
        let outside = {
            let handles = self.sessions.lease(session_id)?;
            Arc::downgrade(&handles.ok_or_else(closed_lsp_session)?.outside)
        };
        let next = || Some(outside.upgrade()?.follower.get()?.next());
        let next_batch =
            next().ok_or_else(|| HostError::unsupported("This project cannot be followed"))?;
        let mut paths = next_batch.await.ok_or_else(closed_lsp_session)?;
        // Bursts that piled up meanwhile become one update as well.
        while let Some(more) = next().and_then(|next| next.now_or_never().flatten()) {
            paths.extend(more);
        }
        paths.sort();
        paths.dedup();
        Ok(paths)
    }

    /// `None` if the session knows all of it already.
    async fn take_in<H: Host + ?Sized>(
        &self,
        host: &H,
        session_id: &str,
        paths: Vec<WatchedPath>,
    ) -> Result<Option<LspOutsideChanges>, HostError> {
        let Some((mut changes, reload)) = self.update_index(session_id, paths).await? else {
            return Ok(None);
        };
        if reload {
            // A copy in the project can replace an installed extension, or stop to.
            let reloaded = self.reload_languages(host, session_id, &mut changes.batch, true);
            // The answer means that the index is up to date.
            reloaded.await?.await.map_err(|_| closed_lsp_session())?;
        }
        self.schedule_types(host, session_id, &mut changes.batch)
            .await?;
        Ok(Some(changes))
    }

    /// Returns what is new, and whether the languages have to be loaded again.
    /// Every kind of host shares this code.
    async fn update_index(
        &self,
        session_id: &str,
        paths: Vec<WatchedPath>,
    ) -> Result<Option<(LspOutsideChanges, bool)>, HostError> {
        let (fs, outside, sources) = {
            let handles = self.sessions.lease(session_id)?;
            let handles = handles.ok_or_else(closed_lsp_session)?;
            (
                Arc::clone(&handles.fs),
                Arc::clone(&handles.outside),
                Arc::clone(&handles.sources),
            )
        };
        let reload = outside.extensions_changed(fs.as_ref(), &paths).await;
        let config_event = paths.iter().any(|changed| changed.path == CONFIG);
        if config_event {
            sources.invalidate(CONFIG.into());
        }
        let plan = self
            .call_session(session_id, "outside changes", move |state| {
                Box::pin(async move {
                    Plan::new(state, paths).map(|plan| (plan, state.extension_files()))
                })
            })
            .await?;
        let mut everything = plan.is_none();
        let source = sources.read_shared(fs.as_ref(), CONFIG.into()).await.ok();
        let source = source.as_ref().and_then(SourceContent::text);
        let config = source.and_then(|text| salp_project_config::parse_project_config(text).ok());
        // Start listening before the scan reaches folders that used to be outputs.
        if everything || config_event {
            let root = fs.native_root().and_then(|root| root.to_str());
            if let (Some(follower), Some(root)) = (outside.follower.get(), root) {
                follower.exclude(ignored(root, config.as_ref()));
            }
        }
        let mut news = Vec::new();
        if let Some((plan, extensions)) = plan {
            let excluded = SourceExclusions::new(fs.as_ref(), config.as_ref()).await;
            let loaders = config
                .map(|config| ProjectLoaders::new(&config, &extensions))
                .unwrap_or_default();
            let files = plan
                .load(
                    &outside,
                    &sources,
                    fs.as_ref(),
                    &excluded,
                    &extensions,
                    &loaders,
                )
                .await;
            news = self.apply(session_id, files).await?;
            // The config names the packs, so it decides which files count.
            everything = source.is_some() && news.iter().any(|(path, _)| path == CONFIG);
        } else {
            #[cfg(feature = "build")]
            self.outdate_outputs(session_id, &SavedChanges::everything());
        }
        if !everything && !reload && news.is_empty() {
            return Ok(None);
        }
        let batch = self
            .call_session(session_id, "outside changes", |state| {
                Box::pin(async move { state.outside_batch() })
            })
            .await?;
        #[cfg(feature = "build")]
        let batch = {
            let mut batch = batch;
            let saved = match everything {
                true => SavedChanges::everything(),
                false => SavedChanges::paths(news.iter().map(|(path, gone)| (&**path, *gone))),
            };
            self.note_saved(session_id, saved, &mut batch);
            batch
        };
        let changes = LspOutsideChanges {
            batch,
            paths: news.into_iter().map(|(path, _)| path).collect(),
            everything,
        };
        Ok(Some((changes, everything || reload)))
    }

    /// Returns the changed paths, and whether each is gone.
    async fn apply(
        &self,
        session_id: &str,
        files: OutsideFiles,
    ) -> Result<Vec<(String, bool)>, HostError> {
        #[cfg(feature = "build")]
        let artifacts = {
            let handles = self.sessions.lease(session_id)?;
            let handles = handles.ok_or_else(closed_lsp_session)?;
            let seed = handles.speculation.as_ref();
            seed.map(|seed| Arc::clone(&seed.artifacts))
        };
        self.call_session(session_id, "outside changes", move |state| {
            Box::pin(async move {
                state.apply_outside_changes(files, |_news| {
                    #[cfg(feature = "build")]
                    if let Some(artifacts) = artifacts {
                        let news = _news.iter();
                        SavedChanges::paths(news.map(|(path, gone)| (path.as_str(), *gone)))
                            .note(&artifacts);
                    }
                })
            })
        })
        .await?
    }

    /// Remember how the editors saved files the index cannot compare, so that
    /// the watcher's word of them is no news.
    pub(super) async fn note_own_saves(&self, session_id: &str, changes: &[WorkspaceChange]) {
        let saved = changes
            .iter()
            .filter_map(WorkspaceChange::text)
            .filter(|change| change.source.is_some())
            .map(|change| salp_fs::normalize_slashes(change.path.trim_start_matches('/')))
            .filter(|path| {
                is_extension_path(path)
                    || matches!(
                        WorkspaceInput::builtin(path.as_str().into()),
                        WorkspaceInput::Path | WorkspaceInput::Bytes
                    )
            })
            .map(Utf8PathBuf::from)
            .collect::<Vec<_>>();
        let Ok(Some(handles)) = self.sessions.lease(session_id) else {
            return;
        };
        if !saved.is_empty() && handles.outside.follower.get().is_some() {
            handles.outside.news(handles.fs.as_ref(), saved).await;
        }
    }
}

#[cfg(test)]
#[path = "outside_tests.rs"]
mod tests;
