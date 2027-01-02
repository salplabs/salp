//! Per-session LSP engine state and snapshot journal.

use salp_lsp::{Dispatcher, IndexingProgress, WorkspaceError};
use salp_protocol::WorkspaceFileChange as WorkspaceFileChangeDto;
use salp_protocol::{Blob, HostError};
use salp_workspace::workspace_snapshot::SnapshotFileDiagnostics;
use serde_json::Value;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;

use super::{closed_lsp_session, LspMessageBatch, LSP_DEFERRED_POLL_BUDGET};
use files::SessionFiles;
use journal::FileJournal;
use types::TypeAcquisition;

mod files;
mod journal;
mod startup;
mod types;

/// Files read by the initial seed scan, written by the seed worker and read
/// by the session to report work-done progress.
#[derive(Debug)]
pub(crate) struct SeedProgress {
    wake: salp_lsp::BackgroundWake,
    read: AtomicUsize,
    /// `usize::MAX` until the pack files are discovered.
    total: AtomicUsize,
    /// The extension whose guest is compiling, once the scan loads languages.
    compiling: std::sync::Mutex<Option<String>>,
}

impl SeedProgress {
    fn new(wake: salp_lsp::BackgroundWake) -> Self {
        Self {
            wake,
            read: AtomicUsize::new(0),
            total: AtomicUsize::new(usize::MAX),
            compiling: std::sync::Mutex::new(None),
        }
    }

    pub(crate) fn compiling(&self, extension: &str) {
        *self.compiling.lock().expect("seed progress") = Some(extension.to_owned());
        self.wake.notify();
    }

    pub(crate) fn record(&self, read: usize, total: usize) {
        // The scan is the sole writer. Wake only on reportable progress,
        // including jumps over a step and the final partial step.
        let step = (total / PROGRESS_STEPS).max(1);
        let old = self.read.load(Ordering::Relaxed);
        let changed = self.total.load(Ordering::Relaxed) != total;
        self.read.store(read, Ordering::Release);
        self.total.store(total, Ordering::Release);
        if changed || old / step != read / step || (read == total && old != read) {
            self.wake.notify();
        }
    }

    fn snapshot(&self) -> Option<(usize, usize)> {
        let total = self.total.load(Ordering::Acquire);
        (total != usize::MAX).then(|| (self.read.load(Ordering::Acquire).min(total), total))
    }
}

/// Progress reports per scan; finer steps only add messages.
const PROGRESS_STEPS: usize = 50;

pub(super) enum WorkspaceChange {
    Text(WorkspaceFileChangeDto),
    Binary {
        path: String,
        bytes: Option<Arc<[u8]>>,
        revision: Option<u64>,
    },
}

impl WorkspaceChange {
    pub(super) fn text(&self) -> Option<&WorkspaceFileChangeDto> {
        match self {
            Self::Text(change) => Some(change),
            Self::Binary { .. } => None,
        }
    }
}

pub(super) fn validate_change_count(count: usize) -> Result<(), HostError> {
    if count > 256 {
        return Err(HostError::new(
            salp_protocol::ErrorCode::InvalidInput,
            "workspace change batch exceeds 256 entries",
        ));
    }
    Ok(())
}

/// Only the initial scan reports progress as it reads files.
#[derive(Debug, Clone)]
pub(super) enum SeedPhase {
    Collecting {
        progress: Option<ScanProgress>,
    },
    /// An unsuccessful scan left only the initial configuration.
    Abandoned,
    /// Seed installed or superseded by an explicit snapshot.
    Settled,
    Closed,
}

#[derive(Debug, Clone)]
pub(super) struct ScanProgress {
    counters: Arc<SeedProgress>,
    /// The last (read, total) sent. `None` until the client was told that the
    /// scan started.
    reported: Option<(usize, usize)>,
}

impl SeedPhase {
    pub(super) fn is_collecting(&self) -> bool {
        matches!(self, Self::Collecting { .. })
    }
}

/// The state of extension reloads. Reloads that overlap share one journal, and
/// only the newest result is used. A failed reload is retried only after all
/// workers have finished.
#[derive(Default)]
enum ReloadPhase {
    #[default]
    Idle,
    RetryOnChange(String),
    Running(ActiveReload),
}

#[derive(Default)]
struct ActiveReload {
    /// The number of running workers, without the first one.
    additional: usize,
    latest_ticket: u64,
    compiling: Arc<std::sync::Mutex<Option<String>>>,
    /// The path whose change retries a failed reload. Kept until the newest
    /// worker returns a result.
    retry: Option<String>,
}

pub(super) struct ReloadStart {
    pub root_uri: String,
    ticket: u64,
    snapshot_epoch: u64,
    pub files: Option<salp_workspace::ExtensionFiles>,
    pub compiling: Arc<std::sync::Mutex<Option<String>>>,
    pub wake: salp_lsp::BackgroundWake,
}

pub(crate) struct LspSessionState {
    pub(crate) server: Dispatcher,
    pub(super) files: SessionFiles,
    pub(super) seed: SeedPhase,
    /// A compile progress begin went out and still needs its end.
    compile_reported: bool,
    /// The ticket of the newest language load installed; an older load
    /// that finishes later is stale.
    languages_ticket: u64,
    reload: ReloadPhase,
    snapshot_epoch: u64,
    pub(super) extension_files: Option<salp_workspace::ExtensionFiles>,
    /// Notifications produced outside a client request, sent with the next batch.
    outbox: Vec<Value>,
    /// Pre-encoded JSON-RPC payloads (e.g., cached startup diagnostics) queued
    /// for the next batch without re-serializing.
    raw_outbox: Vec<Blob>,
    /// Saved diagnostics to publish once the client is initialized, whether or
    /// not the seed verifies them.
    pending_cached_diagnostics: Vec<SnapshotFileDiagnostics>,
    /// Completes when the last partial startup snapshot was written. The next
    /// write waits for it.
    partial_save: Option<futures_channel::oneshot::Receiver<()>>,
    pub(super) types: TypeAcquisition,
}

impl LspSessionState {
    pub(crate) fn new(server: Dispatcher, root_uri: String) -> Self {
        Self {
            server,
            files: SessionFiles::new(root_uri),
            seed: SeedPhase::Collecting { progress: None },
            compile_reported: false,
            languages_ticket: 0,
            reload: ReloadPhase::Idle,
            snapshot_epoch: 0,
            extension_files: None,
            outbox: Vec::new(),
            raw_outbox: Vec::new(),
            pending_cached_diagnostics: Vec::new(),
            partial_save: None,
            types: TypeAcquisition::default(),
        }
    }

    /// Report the seed scan as work-done progress while it runs.
    pub(crate) fn track_seed(&mut self) -> Arc<SeedProgress> {
        let progress = Arc::new(SeedProgress::new(self.server.background_wake()));
        if let SeedPhase::Collecting { progress: slot } = &mut self.seed {
            *slot = Some(ScanProgress {
                counters: Arc::clone(&progress),
                reported: None,
            });
        }
        progress
    }

    /// Queue progress notifications for a seed that is still running. Nothing
    /// is reported before the client initialized with `workDoneProgress`.
    fn report_seed_progress(&mut self) {
        let SeedPhase::Collecting {
            progress: Some(ScanProgress { counters, reported }),
        } = &mut self.seed
        else {
            return;
        };
        let compiling = counters.compiling.lock().expect("seed progress").take();
        if let Some(extension) = compiling {
            self.outbox
                .extend(self.server.extension_progress(Some(&extension)));
            self.compile_reported = true;
            return;
        }
        let Some(previous) = *reported else {
            let begin = self.server.indexing_progress(IndexingProgress::Begin);
            if !begin.is_empty() {
                self.outbox.extend(begin);
                *reported = Some((0, 0));
            }
            return;
        };
        let Some((read, total)) = counters.snapshot() else {
            return;
        };
        let step = (total / PROGRESS_STEPS).max(1);
        if (read, total) != previous
            && (read >= previous.0 + step || read == total || total != previous.1)
        {
            self.outbox.extend(
                self.server
                    .indexing_progress(IndexingProgress::Report { done: read, total }),
            );
            *reported = Some((read, total));
        }
    }

    /// End the initial scan and its progress notification.
    fn finish_seed(&mut self, files: Option<usize>) {
        self.server.background_wake().notify();
        let SeedPhase::Collecting { progress } =
            std::mem::replace(&mut self.seed, SeedPhase::Settled)
        else {
            return;
        };
        if progress.and_then(|scan| scan.reported).is_some() {
            self.outbox.extend(
                self.server
                    .indexing_progress(IndexingProgress::End { files }),
            );
        }
    }

    pub(super) fn is_closed(&self) -> bool {
        matches!(self.seed, SeedPhase::Closed)
    }

    pub(super) fn ensure_open(&self) -> Result<(), HostError> {
        if self.is_closed() {
            Err(closed_lsp_session())
        } else {
            Ok(())
        }
    }

    fn batch(&mut self, mut messages: Vec<Blob>) -> LspMessageBatch {
        if !self.is_closed() {
            self.report_seed_progress();
            self.report_reload_compile();
            self.outbox.extend(self.server.take_built_notification());
            messages.append(&mut self.raw_outbox);
            // Encoding a notification built from `json!` cannot fail.
            messages.extend(
                self.outbox
                    .drain(..)
                    .filter_map(|value| serde_json::to_vec(&value).ok().map(Blob::from)),
            );
        }
        LspMessageBatch {
            messages,
            // A running seed keeps the client listening for its progress, and
            // a background build for the findings its outputs change.
            pending: !self.is_closed()
                && (self.server.has_deferred_work()
                    || self.server.analysis().awaits_effective_outputs()
                    || matches!(self.seed, SeedPhase::Collecting { progress: Some(_) })
                    || self.reloading()
                    || self.types.pending()),
        }
    }

    /// Only a build can change the session without signalling the dispatcher.
    /// A busy cooperative warmup can continue after a host yield. Time spent
    /// waiting for the actor, or for a worker result, never counts as warmup.
    pub(crate) fn until_next_wake(
        &self,
        elapsed: std::time::Duration,
    ) -> Option<std::time::Duration> {
        if elapsed >= LSP_DEFERRED_POLL_BUDGET
            && self.server.analysis().has_index_warmup()
            && !self.server.analysis().has_pending_project_changes()
        {
            return Some(std::time::Duration::ZERO);
        }
        let wake = self.server.until_next_wake();
        if self.server.analysis().awaits_effective_outputs() {
            return Some(
                wake.unwrap_or(super::LSP_AWAIT_FALLBACK)
                    .min(super::LSP_AWAIT_FALLBACK),
            );
        }
        wake
    }

    pub(crate) fn close(&mut self) {
        self.seed = SeedPhase::Closed;
        self.reload = ReloadPhase::Idle;
        self.server.background_wake().notify();
        self.files.close();
        self.outbox.clear();
        self.raw_outbox.clear();
        self.invalidate_startup_snapshot();
        self.types = TypeAcquisition::default();
    }

    /// Apply already-decoded messages; [`decode_messages`] rejects a
    /// malformed batch before any of it reaches the server.
    #[cfg(test)]
    pub(crate) fn send_batch(
        &mut self,
        messages: Vec<Value>,
    ) -> Result<LspMessageBatch, HostError> {
        self.send_editor_batch(
            messages
                .into_iter()
                .map(salp_lsp::EditorMessage::Rpc)
                .collect(),
        )
        .map(|(batch, _)| batch)
    }

    pub(super) fn send_editor_batch(
        &mut self,
        messages: Vec<salp_lsp::EditorMessage>,
    ) -> Result<(LspMessageBatch, bool), HostError> {
        self.ensure_open()?;
        let mut responses = Vec::new();
        let mut reschedule = false;
        let events: Vec<_> = messages
            .into_iter()
            .filter_map(|value| {
                let dispatch = self.server.handle_editor(value);
                reschedule |= dispatch.reschedule;
                responses.extend(
                    dispatch
                        .replies
                        .into_iter()
                        .map(|message| Blob::from(message.into_editor_bytes())),
                );
                if dispatch.initialized {
                    self.initialize_diagnostics(&mut responses);
                }
                if matches!(
                    dispatch.document,
                    Some(salp_lsp::DocumentEvent::Saved { .. })
                ) {
                    self.invalidate_startup_snapshot();
                }
                dispatch.document
            })
            .collect();
        let edited = !events.is_empty();
        if edited {
            let changes = self
                .server
                .analysis()
                .document_changes(&self.files.root_uri, events);
            self.files
                .publish(&mut self.server, &mut self.types, changes);
        }
        if reschedule {
            self.server.background_wake().notify();
        }
        Ok((self.batch(responses), edited))
    }

    pub(crate) fn poll(&mut self, force: bool) -> Result<LspMessageBatch, HostError> {
        self.ensure_open()?;
        // Polling shares the session actor with interactive requests. Keep
        // each background tick deliberately short; unfinished jobs remain in
        // the server schedulers and are collected by a later tick.
        let responses = self
            .server
            .poll_encoded_diagnostics_with_budget(force, Some(LSP_DEFERRED_POLL_BUDGET))
            .into_iter()
            .map(|response| Blob::from(response.into_editor_bytes()))
            .collect();
        Ok(self.batch(responses))
    }

    #[cfg(test)]
    pub(crate) fn apply_file_change(
        &mut self,
        change: WorkspaceFileChangeDto,
    ) -> Result<LspMessageBatch, HostError> {
        self.apply_file_changes(vec![change])
    }

    fn update_saved_file(
        &mut self,
        changes: &mut salp_analysis::WorkspaceChanges,
        path: &str,
        text: Option<salp_revision::Revision>,
        revision: Option<u64>,
        from_disk: bool,
    ) {
        self.invalidate_startup_snapshot();
        let path = salp_fs::normalize_slashes(path.trim_start_matches('/'));
        let installed = path.split('/').any(|part| part == "node_modules");
        if text.is_some()
            && !salp_analysis::accepts_workspace_change(&path, || {
                // Direct editor saves already carry the new declaration text.
                // TypeScript selects the imported packages from these candidates.
                (installed
                    && (salp_typescript::is_declaration(&path) || path.ends_with("/package.json")))
                    || self.server.analysis().saved_project_source(&path).is_some()
            })
        {
            return;
        }
        let change = self
            .server
            .write_watched_file(changes, path, text, revision);
        if installed {
            self.types.installed_package_changed();
        } else {
            for (path, text) in change.visible() {
                self.types.saved(self.server.analysis(), path, text);
            }
        }
        self.files
            .publish(&mut self.server, &mut self.types, change.documents);
        let path = change.path;
        let content = change.saved.map(salp_workspace::SourceContent::Text);
        if let Some(sources) = self.files.sources() {
            if content.is_some() {
                // A disk read already stored the source with its timestamp.
                if from_disk {
                    sources.observe_saved_path(path.as_str().into());
                } else {
                    sources.set_saved(path.clone().into(), content.clone());
                }
            } else if !matches!(salp_fs::canonical_path_str(&path).as_ref(), "" | ".") {
                // A directory deletion stands for all its descendants.
                sources.forget(camino::Utf8Path::new(&path));
            }
        }
        self.files.journal_file_change(path, content);
    }

    fn update_saved_binary(
        &mut self,
        changes: &mut salp_analysis::WorkspaceChanges,
        path: &str,
        bytes: Option<Arc<[u8]>>,
        revision: Option<u64>,
    ) {
        self.invalidate_startup_snapshot();
        let path = salp_fs::normalize_slashes(path.trim_start_matches('/'));
        if bytes.is_some() && !salp_workspace::is_search_source_path(camino::Utf8Path::new(&path)) {
            return;
        }
        self.server
            .write_workspace_binary(changes, &path, bytes.clone(), revision);
        let content = bytes.map(salp_workspace::SourceContent::Binary);
        if let Some(sources) = self.files.sources() {
            sources.set_saved(path.clone().into(), content.clone());
        }
        self.files.journal_file_change(path, content);
    }

    #[cfg(test)]
    pub(crate) fn apply_file_changes(
        &mut self,
        changes: Vec<WorkspaceFileChangeDto>,
    ) -> Result<LspMessageBatch, HostError> {
        self.apply_workspace_changes(changes.into_iter().map(WorkspaceChange::Text).collect())
    }

    pub(super) fn apply_workspace_changes(
        &mut self,
        changes: Vec<WorkspaceChange>,
    ) -> Result<LspMessageBatch, HostError> {
        self.ensure_open()?;
        validate_change_count(changes.len())?;
        let mut batch = salp_analysis::WorkspaceChanges::default();
        for change in changes {
            match change {
                WorkspaceChange::Text(change) => {
                    let text = change.source.as_deref().map(Into::into);
                    self.update_saved_file(&mut batch, &change.path, text, change.revision, false);
                }
                WorkspaceChange::Binary {
                    path,
                    bytes,
                    revision,
                } => {
                    self.update_saved_binary(&mut batch, &path, bytes, revision);
                }
            }
        }
        self.server.commit_workspace_changes(batch);
        self.server.background_wake().notify();
        Ok(self.batch(Vec::new()))
    }

    /// Install fetched declarations only if their authored inputs are still current.
    pub(crate) fn install_types(
        &mut self,
        generation: u64,
        changes: Vec<(String, Option<salp_revision::Revision>)>,
        diagnostics: Vec<salp_typescript::AcquisitionDiagnostic>,
    ) -> bool {
        if !self.types.accepts(&mut self.server, generation) {
            return false;
        }
        let mut batch = salp_analysis::WorkspaceChanges::default();
        for (path, source) in changes {
            self.server
                .write_workspace_file(&mut batch, &path, source.clone(), None);
            // Fetched declarations belong to this analysis, outside the shared saved view.
            if let Some(journal) = &mut self.files.journal {
                journal.insert(path, source.map(salp_workspace::SourceContent::Text), false);
            }
        }
        self.server.commit_workspace_changes(batch);
        self.types.finish(&mut self.server);
        self.outbox.extend(diagnostics.into_iter().map(|diagnostic| {
            serde_json::json!({"jsonrpc":"2.0", "method":"window/logMessage", "params":{
                "type":if diagnostic.warning { 2 } else { 1 }, "message":format!("TypeScript declarations: {}", diagnostic.message)
            }})
        }));
        true
    }

    /// Install the initial seed scan, replaying changes that arrived while it
    /// ran. A seed that was superseded by an explicit snapshot is dropped.
    ///
    /// The seed worker, not the client, calls this, so notifications it
    /// produces stay in the outbox for the client's next batch.
    pub(crate) fn install_seed(
        &mut self,
        snapshot: salp_lsp::WorkspaceSnapshot,
        languages: salp_lsp::Languages,
        extension_files: salp_workspace::ExtensionFiles,
        ticket: u64,
    ) -> Result<(), HostError> {
        if self.is_closed() {
            return Ok(());
        }
        if !self.seed.is_collecting() {
            // A newer snapshot replaced the scan's files, but not the
            // project's languages, which only the seed and reloads load.
            self.set_languages(languages, ticket);
            return Ok(());
        }
        let files = snapshot.files.len();
        if let Err(error) = self.install(snapshot, true) {
            self.abandon_seed();
            return Err(error);
        }
        self.extension_files = Some(extension_files);
        self.set_languages(languages, ticket);
        self.finish_seed(Some(files));
        let reloading = self.reloading();
        self.files.end_seed(reloading);
        self.finish_verified_startup();
        Ok(())
    }

    /// Install extension languages the registry loaded as load `ticket`, and
    /// tell the client. Ending compile progress never waits on staleness.
    fn set_languages(&mut self, languages: salp_lsp::Languages, ticket: u64) {
        if self.is_closed() {
            return;
        }
        if std::mem::take(&mut self.compile_reported) {
            self.outbox.extend(self.server.extension_progress(None));
        }
        if ticket < self.languages_ticket {
            return;
        }
        self.languages_ticket = ticket;
        let notification = self.server.set_languages(languages);
        self.outbox.extend(notification);
    }

    /// Queue the begin of a background reload's compile.
    fn report_reload_compile(&mut self) {
        let ReloadPhase::Running(active) = &self.reload else {
            return;
        };
        let compiling = active.compiling.lock().expect("reload progress").take();
        if let Some(extension) = compiling {
            self.outbox
                .extend(self.server.extension_progress(Some(&extension)));
            self.compile_reported = true;
        }
    }

    /// Whether `change` calls for a reload: it may repair a failed one, or
    /// the project must be captured again, because it gets other extensions or
    /// its own loaders read other files.
    pub(super) fn needs_reload(&mut self, change: &WorkspaceFileChangeDto) -> bool {
        let path = salp_fs::normalize_slashes(change.path.trim_start_matches('/'));
        // The manifests of installed extensions come with a capture. One of the
        // project replaces that of an installed extension.
        let known = || self.server.analysis().saved_project_source(&path).is_some();
        if salp_fs::is_below(&path, salp_fs::layout::INSTALLED_DIR)
            || (salp_project_config::extension::is_manifest_path(&path)
                && known() != change.source.is_some())
        {
            self.extension_files = None;
            return true;
        }
        let extensions = self.extension_files.clone().unwrap_or_default();
        let loaders = |source: &str| {
            let config = salp_project_config::parse_project_config(source).ok()?;
            Some(salp_workspace::ProjectLoaders::new(&config, &extensions))
        };
        if path == "config.json" {
            use salp_project_config::extension::installed::listed_extensions;
            let old = self.server.analysis().project_config_source();
            let old = old.as_deref().map(listed_extensions).unwrap_or_default();
            if change
                .source
                .as_deref()
                .is_some_and(|new| listed_extensions(new) != old)
            {
                self.extension_files = None;
                return true;
            }
            if let Some(new) = change.source.as_deref().and_then(loaders) {
                let old = self.server.analysis().project_config_source();
                if new != old.as_deref().and_then(loaders).unwrap_or_default() {
                    // Unknown extension files make the reload capture.
                    self.extension_files = None;
                    return true;
                }
            }
        }
        self.should_retry_reload(&change.path)
    }

    pub(super) fn reloading(&self) -> bool {
        matches!(self.reload, ReloadPhase::Running(_))
    }

    pub(super) fn should_retry_reload(&self, changed_path: &str) -> bool {
        let ReloadPhase::RetryOnChange(path) = &self.reload else {
            return false;
        };
        let changed = salp_fs::normalize_slashes(changed_path.trim_start_matches('/'));
        salp_fs::is_within(path, &changed) || changed == "config.json"
    }

    /// A reload that reads all project files again, even if the extensions read
    /// the same ones as before.
    pub(super) fn begin_recapture(&mut self) -> Result<ReloadStart, HostError> {
        self.extension_files = None;
        self.begin_reload()
    }

    /// Start a reload. The journal has to record changes before the worker
    /// reads files. Tickets order reloads that overlap. The initial seed has
    /// ticket 1.
    pub(super) fn begin_reload(&mut self) -> Result<ReloadStart, HostError> {
        self.ensure_open()?;
        if !self.reloading() {
            self.files.journal.get_or_insert_default().begin_reload();
        }
        let mut active = match std::mem::take(&mut self.reload) {
            ReloadPhase::Running(mut active) => {
                active.additional += 1;
                active
            }
            idle => ActiveReload {
                latest_ticket: self.languages_ticket.max(1),
                retry: match idle {
                    ReloadPhase::RetryOnChange(path) => Some(path),
                    _ => None,
                },
                ..Default::default()
            },
        };
        active.latest_ticket += 1;
        let start = ReloadStart {
            root_uri: self.files.root_uri.clone(),
            ticket: active.latest_ticket,
            snapshot_epoch: self.snapshot_epoch,
            files: self.extension_files.clone(),
            compiling: Arc::clone(&active.compiling),
            wake: self.server.background_wake(),
        };
        self.reload = ReloadPhase::Running(active);
        Ok(start)
    }

    pub(super) fn finish_reload(&mut self) {
        // Report a compile that no batch has reported yet, so that the client
        // gets both its begin and its end.
        self.report_reload_compile();
        self.server.background_wake().notify();
        let ReloadPhase::Running(active) = &mut self.reload else {
            return;
        };
        if std::mem::take(&mut self.compile_reported) {
            self.outbox.extend(self.server.extension_progress(None));
        }
        if active.additional > 0 {
            active.additional -= 1;
        } else {
            if !self.seed.is_collecting() {
                self.files.journal = None;
            }
            self.reload = active
                .retry
                .take()
                .map_or(ReloadPhase::Idle, ReloadPhase::RetryOnChange);
        }
    }

    /// Apply the captured membership and its language registry in one actor turn.
    pub(super) fn install_reload(
        &mut self,
        reload: ReloadStart,
        languages: salp_lsp::Languages,
        files: salp_workspace::ExtensionFiles,
        snapshot: Result<Option<salp_lsp::WorkspaceSnapshot>, WorkspaceError>,
    ) {
        let ReloadPhase::Running(mut active) = std::mem::take(&mut self.reload) else {
            // Closing the session ended all reloads.
            return;
        };
        if reload.ticket == active.latest_ticket {
            active.retry = None;
            if reload.snapshot_epoch != self.snapshot_epoch {
                // The host supplied membership while this worker was reading.
                self.set_languages(languages, reload.ticket);
            } else {
                let retry_path = match &snapshot {
                    Err(WorkspaceError::File { path, .. }) => Some(path.clone()),
                    _ => None,
                };
                let result = snapshot
                    .map_err(crate::error::workspace)
                    .and_then(|snapshot| {
                        self.apply_reload(reload.ticket, languages, files, snapshot)
                    });
                if let Err(error) = result {
                    active.retry = Some(retry_path.unwrap_or_else(|| "config.json".to_owned()));
                    self.outbox.push(serde_json::json!({
                        "jsonrpc": "2.0", "method": "window/logMessage",
                        "params": {
                            "type": 2,
                            "message": format!("Extension language reload could not refresh the workspace: {error}")
                        }
                    }));
                }
            }
        }
        self.reload = ReloadPhase::Running(active);
        self.finish_reload();
    }

    fn apply_reload(
        &mut self,
        ticket: u64,
        languages: salp_lsp::Languages,
        files: salp_workspace::ExtensionFiles,
        snapshot: Option<salp_lsp::WorkspaceSnapshot>,
    ) -> Result<(), HostError> {
        if self.extension_files.as_ref() != Some(&files) {
            let Some(snapshot) = snapshot else {
                return Ok(());
            };
            self.install(snapshot, true)?;
            // A recapture supersedes the seed. Replay their common changes once.
            self.finish_seed(None);
            self.files.end_seed(true);
        }
        self.extension_files = Some(files);
        self.set_languages(languages, ticket);
        self.invalidate_startup_snapshot();
        Ok(())
    }

    pub(crate) fn abandon_seed(&mut self) {
        if self.seed.is_collecting() {
            self.finish_seed(None);
            self.seed = SeedPhase::Abandoned;
            self.files.end_seed(self.reloading());
            self.invalidate_startup_snapshot();
        }
        if std::mem::take(&mut self.compile_reported) {
            self.outbox.extend(self.server.extension_progress(None));
        }
    }

    /// Convert a wire snapshot, reusing the saved text the analysis holds.
    pub(crate) fn adopt_wire_snapshot(
        &self,
        snapshot: salp_protocol::LspWorkspaceSnapshot,
    ) -> salp_lsp::WorkspaceSnapshot {
        let analysis = self.server.analysis();
        crate::language::workspace_snapshot(snapshot, |path| analysis.saved_project_source(path))
    }

    /// Install a host-provided snapshot. It supersedes an in-flight seed.
    pub(crate) fn set_snapshot(
        &mut self,
        snapshot: salp_lsp::WorkspaceSnapshot,
    ) -> Result<LspMessageBatch, HostError> {
        self.ensure_open()?;
        let captured = snapshot.clone();
        self.install(snapshot, false)?;
        self.invalidate_startup_snapshot();
        self.finish_seed(None);
        self.snapshot_epoch += 1;
        self.files.journal = self.reloading().then(FileJournal::default);
        self.extension_files = None;
        if let Some(sources) = self.files.sources() {
            sources.set_saved(
                "config.json".into(),
                Some(salp_workspace::SourceContent::from(
                    captured.config_source.clone(),
                )),
            );
            if let Ok(config) = salp_project_config::parse_project_config(&captured.config_source) {
                sources.set_config_from_source(
                    camino::Utf8Path::new("config.json"),
                    &captured.config_source,
                    config,
                );
            }
            for file in captured.files {
                if salp_analysis::WorkspaceInput::builtin(file.path.as_str().into())
                    == salp_analysis::WorkspaceInput::Text
                {
                    sources.set_saved(
                        file.path.into(),
                        Some(salp_workspace::SourceContent::Text(file.source)),
                    );
                }
            }
        }
        self.server.background_wake().notify();
        Ok(self.batch(Vec::new()))
    }

    fn install(
        &mut self,
        snapshot: salp_lsp::WorkspaceSnapshot,
        replay: bool,
    ) -> Result<(), HostError> {
        if self.is_closed() {
            return Ok(());
        }
        self.types.invalidate();
        let previous = self
            .server
            .analysis()
            .document_paths(&self.files.root_uri)
            .collect();
        let root_uri = snapshot.root_uri.clone();
        self.server
            .set_workspace_snapshot(snapshot)
            .map_err(crate::error::lsp)?;
        // Replay can change which spelling owns an open editor.
        if replay {
            self.files.replay(&mut self.server);
        }
        self.files.root_uri = root_uri;
        let changes = self
            .server
            .analysis()
            .replaced_documents(&self.files.root_uri, previous);
        self.files
            .publish(&mut self.server, &mut self.types, changes);
        Ok(())
    }
}

/// Browsers cannot follow what other programs do.
#[cfg(not(target_arch = "wasm32"))]
impl LspSessionState {
    /// Take in files as other programs left them, all as one change. Returns
    /// the paths whose contents are new to the session, and whether each is
    /// gone. `note` learns of them before the index changes.
    pub(super) fn apply_outside_changes(
        &mut self,
        files: super::outside::OutsideFiles,
        note: impl FnOnce(&[(String, bool)]),
    ) -> Result<Vec<(String, bool)>, HostError> {
        self.ensure_open()?;
        let super::outside::OutsideFiles {
            removed,
            assets,
            mut texts,
        } = files;
        let analysis = self.server.analysis();
        texts.retain(|(path, _, text)| {
            let held = analysis.saved_project_source(path.as_str());
            match text.as_ref().and_then(salp_workspace::SourceContent::text) {
                Some(text) => !held.is_some_and(|held| held.equals(text)),
                None => held.is_some(),
            }
        });
        let removed = removed.into_iter().map(|path| {
            let kind = salp_analysis::WorkspaceInput::builtin(path.as_str().into());
            (path.into(), kind, None)
        });
        // First what is gone: a file can have made way for a folder.
        let news = removed.chain(assets).chain(texts).collect::<Vec<_>>();
        if news.is_empty() {
            return Ok(Vec::new());
        }
        let mut batch = salp_analysis::WorkspaceChanges::default();
        let paths = news.iter();
        let paths = paths.map(|(path, _, content)| (path.to_string(), content.is_none()));
        let paths = paths.collect::<Vec<_>>();
        note(&paths);
        for (path, kind, content) in news {
            let path = path.as_str();
            if kind == salp_analysis::WorkspaceInput::Bytes {
                let bytes = content
                    .as_ref()
                    .map(salp_workspace::SourceContent::shared_bytes);
                self.update_saved_binary(&mut batch, path, bytes, None);
            } else {
                let text = content
                    .as_ref()
                    .and_then(salp_workspace::SourceContent::revision);
                self.update_saved_file(&mut batch, path, text.cloned(), None, true);
            }
        }
        self.server.commit_workspace_changes(batch);
        self.server.background_wake().notify();
        Ok(paths)
    }

    pub(super) fn known_files(&self, path: &str) -> super::outside::Known {
        let analysis = self.server.analysis();
        let below = analysis.project_files_under(path).into_iter();
        let below = below.map(|file| {
            let text = analysis.saved_project_source(&file);
            (file, text)
        });
        // Nobody can tell what a path was once it is gone.
        let itself = analysis.saved_project_source(path);
        let itself = itself.map(|text| (path.to_owned(), Some(text)));
        itself.into_iter().chain(below).collect()
    }

    pub(super) fn extension_files(&self) -> salp_workspace::ExtensionFiles {
        self.extension_files.clone().unwrap_or_default()
    }

    /// What the client has to hear after outside changes.
    pub(super) fn outside_batch(&mut self) -> LspMessageBatch {
        self.batch(Vec::new())
    }
}

/// Parse a whole batch before mutating the server, so a malformed trailing
/// message cannot discard replies to edits already applied. Each message is
/// parsed exactly once, straight from its frame blob.
pub(crate) fn decode_messages(
    messages: &[Blob],
) -> Result<Vec<salp_lsp::EditorMessage>, HostError> {
    messages
        .iter()
        .map(|message| salp_lsp::EditorMessage::decode(message).map_err(crate::error::json))
        .collect()
}
