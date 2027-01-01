//! Per-session LSP engine state and snapshot journal.

use salp_lsp::{Dispatcher, IndexingProgress, WorkspaceError};
use salp_protocol::WorkspaceFileChange as WorkspaceFileChangeDto;
use salp_protocol::{Blob, HostError};
use serde_json::Value;
use std::collections::BTreeMap;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;

use super::{closed_lsp_session, LspMessageBatch, LSP_DEFERRED_POLL_BUDGET};

/// `((key, inputs fingerprint), pre-sweep stamps, diagnostics)` of settled workspace diagnostics.
type SnapshotToPersist = (
    (String, String),
    Vec<salp_workspace::workspace_snapshot::SnapshotFileStamp>,
    Vec<(String, String, Vec<u8>)>,
);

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

/// A file change kept for replay: its saved text or bytes, `None` once deleted.
pub(crate) type Journaled = Option<salp_workspace::SourceContent>;

/// Watcher changes keep exact spellings, including both sides of a
/// case-only rename. A later write supersedes a pending editor save even
/// when it uses another spelling, but deleting the old spelling does not.
#[derive(Debug, Default, Clone, PartialEq, Eq)]
pub(crate) struct FileJournal {
    changes: BTreeMap<salp_fs::PathKey, Journaled>,
    folded_saves: BTreeMap<String, (String, Journaled)>,
}

impl FileJournal {
    pub(super) fn is_empty(&self) -> bool {
        self.changes.is_empty() && self.folded_saves.is_empty()
    }

    fn save(&mut self, path: &str, text: &salp_revision::Revision) {
        // The save replaces a previous write at this spelling. Retain
        // tombstones in case a later save uses a different spelling.
        let key = salp_fs::PathKey::new(path);
        if self.changes.get(&key).is_some_and(Option::is_some) {
            self.changes.remove(&key);
        }
        let source = salp_workspace::SourceContent::Text(text.clone());
        self.folded_saves
            .insert(path.to_ascii_lowercase(), (path.to_owned(), Some(source)));
    }

    /// Returns the other spelling of a save that this change supersedes.
    fn insert(&mut self, path: String, source: Journaled) -> Option<String> {
        let mut superseded = None;
        let path = salp_fs::PathKey::from(path);
        // A later deletion supersedes writes below the folder in either journal.
        if source.is_none() {
            if matches!(path.as_str(), "" | ".") {
                return None;
            }
            salp_fs::remove_subtree(&mut self.changes, &path);
        }
        if !self.folded_saves.is_empty() {
            let key = path.as_str().to_ascii_lowercase();
            if source.is_none() {
                self.folded_saves
                    .retain(|saved, _| !salp_fs::is_below(saved, &key));
            }
            if source.is_some()
                || self
                    .folded_saves
                    .get(&key)
                    .is_some_and(|(saved, _)| saved == path.as_str())
            {
                superseded = self
                    .folded_saves
                    .remove(&key)
                    .map(|(saved, _)| saved)
                    .filter(|saved| saved != path.as_str());
            }
        }
        self.changes.insert(path, source);
        superseded
    }
}

/// A binary file the index reads: its path, its saved bytes (`None` once
/// deleted) and the host revision of the change.
pub(crate) type BinaryChange = (String, Option<Arc<[u8]>>, Option<u64>);

pub(super) fn validate_change_count(count: usize) -> Result<(), HostError> {
    if count > 256 {
        return Err(HostError::new(
            salp_protocol::ErrorCode::InvalidInput,
            "workspace change batch exceeds 256 entries",
        ));
    }
    Ok(())
}

/// Initial workspace seed: journal live edits until the off-actor scan lands.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum SeedPhase {
    /// File changes received while the seed scan runs; replayed on install.
    Collecting(FileJournal),
    /// An unsuccessful scan left only the initial configuration.
    Abandoned,
    /// Seed installed or superseded by an explicit snapshot.
    Settled,
}

impl SeedPhase {
    fn collecting() -> Self {
        Self::Collecting(FileJournal::default())
    }

    pub(crate) fn is_collecting(&self) -> bool {
        matches!(self, Self::Collecting(_))
    }

    fn journal_mut(&mut self) -> Option<&mut FileJournal> {
        match self {
            Self::Collecting(journal) => Some(journal),
            Self::Settled | Self::Abandoned => None,
        }
    }

    fn take_journal(&mut self) -> Option<FileJournal> {
        match std::mem::replace(self, Self::Settled) {
            Self::Collecting(journal) => Some(journal),
            Self::Settled | Self::Abandoned => None,
        }
    }

    fn settle(&mut self) {
        *self = Self::Settled;
    }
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
    sources: Option<(Arc<salp_workspace::WorkspaceSources>, String)>,
    pub(crate) root_uri: String,
    pub(crate) closed: bool,
    pub(crate) seed: SeedPhase,
    /// Scan counters while the seed runs.
    seed_progress: Option<Arc<SeedProgress>>,
    /// Last `(read, total)` reported, once progress has begun.
    progress_reported: Option<(usize, usize)>,
    /// A compile progress begin went out and still needs its end.
    compile_reported: bool,
    /// The ticket of the newest language load installed; an older load
    /// that finishes later is stale.
    languages_ticket: u64,
    /// Ticket 1 is reserved for the initial seed.
    latest_reload_ticket: u64,
    snapshot_epoch: u64,
    /// The file that prevented recapture, or the config for errors without a path.
    reload_retry_path: Option<String>,
    extension_files: Option<salp_workspace::ExtensionFiles>,
    reload_journal: FileJournal,
    /// Language reloads running in the background, which keep the client
    /// polling.
    pub(crate) reloads: usize,
    /// The extension a background reload is compiling, reported by the
    /// next batch while the compile still runs.
    reload_compiling: Arc<std::sync::Mutex<Option<String>>>,
    /// Notifications produced outside a client request, sent with the next batch.
    outbox: Vec<Value>,
    /// Pre-encoded JSON-RPC payloads (e.g., cached startup diagnostics) queued
    /// for the next batch without re-serializing.
    raw_outbox: Vec<Blob>,
    /// Cache key and fingerprint of the files captured for this session.
    startup_snapshot_key: Option<(String, String)>,
    /// Cached diagnostics loaded from disk before `initialize` enabled
    /// workspace diagnostics; always emitted with `skip_sweep = false`.
    pending_cached_diagnostics: Option<Vec<(String, String, Vec<u8>)>>,
    /// Candidate `(sorted_snapshot_paths, verified_fresh)` from a loaded startup
    /// snapshot, evaluated once at the single skip-sweep decision point after
    /// both `initialize` and `install_seed` have completed.
    fresh_snapshot_candidate: Option<(Vec<String>, bool)>,
    /// Sorted captured file paths from `install_seed` when the seed journal was
    /// empty (no live edits raced with the scan).
    seed_clean_paths: Option<Vec<String>>,
    /// File stamps collected at seed capture time, verified unchanged after
    /// diagnostics settle before persisting a snapshot to disk.
    pre_sweep_stamps: Option<Vec<salp_workspace::workspace_snapshot::SnapshotFileStamp>>,
    /// True once the settled diagnostics for the current workspace revision have
    /// been handed off for background persistence.
    snapshot_persisted: bool,
    /// Advances only when an edit can change the acquisition plan; results
    /// captured for an older generation are rejected and re-planned.
    pub(crate) type_inputs_generation: u64,
    /// Generation of the sources last captured for acquisition.
    type_inputs_captured: Option<u64>,
    /// Script membership and plan digests. Only configs need their exact text.
    type_input_keys: BTreeMap<String, (Option<salp_revision::Revision>, Option<u64>)>,
    /// The last capture found no scripts. Until one appears, edits keep that
    /// capture instead of rebuilding script sources on every keystroke.
    type_sources_absent: bool,
    pub(crate) type_acquisition_running: bool,
}

impl LspSessionState {
    pub(crate) fn new(server: Dispatcher, root_uri: String) -> Self {
        Self {
            server,
            sources: None,
            root_uri,
            closed: false,
            seed: SeedPhase::collecting(),
            seed_progress: None,
            progress_reported: None,
            compile_reported: false,
            languages_ticket: 0,
            latest_reload_ticket: 1,
            snapshot_epoch: 0,
            reload_retry_path: None,
            extension_files: None,
            reload_journal: FileJournal::default(),
            reloads: 0,
            reload_compiling: Default::default(),
            outbox: Vec::new(),
            raw_outbox: Vec::new(),
            startup_snapshot_key: None,
            pending_cached_diagnostics: None,
            fresh_snapshot_candidate: None,
            seed_clean_paths: None,
            pre_sweep_stamps: None,
            snapshot_persisted: false,
            type_inputs_generation: 0,
            type_inputs_captured: None,
            type_input_keys: BTreeMap::new(),
            type_sources_absent: false,
            type_acquisition_running: false,
        }
    }

    pub(crate) fn bind_sources(
        &mut self,
        sources: Arc<salp_workspace::WorkspaceSources>,
        owner: String,
    ) {
        if let Some(source) = sources
            .snapshot(None)
            .source(camino::Utf8Path::new("config.json"))
        {
            if let Ok(config) = salp_project_config::parse_project_config(source) {
                sources.set_config_from_source(
                    camino::Utf8Path::new("config.json"),
                    source,
                    config,
                );
            }
        }
        self.sources = Some((sources, owner));
    }

    fn sync_overlays(&mut self) {
        if let Some((sources, owner)) = &self.sources {
            let analysis = self.server.analysis();
            let documents = analysis.open_documents().filter_map(|(uri, _)| {
                let (path, active) = match analysis.project_document_revision(uri) {
                    Some((path, active)) => (path.to_owned(), Some(active)),
                    None => (analysis.workspace_relative_path(&self.root_uri, uri)?, None),
                };
                Some((path.into(), analysis.document_revision(uri)?, active))
            });
            sources.sync_documents(owner, documents);
            self.server.share_edits();
        }
    }

    /// Report the seed scan as work-done progress while it runs.
    pub(crate) fn track_seed(&mut self) -> Arc<SeedProgress> {
        let progress = Arc::new(SeedProgress::new(self.server.background_wake()));
        if self.seed.is_collecting() {
            self.seed_progress = Some(Arc::clone(&progress));
        }
        progress
    }

    /// Queue progress notifications for a seed that is still running. Nothing
    /// is reported before the client initialized with `workDoneProgress`.
    fn report_seed_progress(&mut self) {
        let Some(progress) = self.seed_progress.as_ref() else {
            return;
        };
        let compiling = progress.compiling.lock().expect("seed progress").take();
        if let Some(extension) = compiling {
            self.outbox
                .extend(self.server.extension_progress(Some(&extension)));
            self.compile_reported = true;
            return;
        }
        let snapshot = progress.snapshot();
        let Some(reported) = self.progress_reported else {
            let begin = self.server.indexing_progress(IndexingProgress::Begin);
            if !begin.is_empty() {
                self.outbox.extend(begin);
                self.progress_reported = Some((0, 0));
            }
            return;
        };
        let Some((read, total)) = snapshot else {
            return;
        };
        let step = (total / PROGRESS_STEPS).max(1);
        if (read, total) != reported
            && (read >= reported.0 + step || read == total || total != reported.1)
        {
            self.outbox.extend(
                self.server
                    .indexing_progress(IndexingProgress::Report { done: read, total }),
            );
            self.progress_reported = Some((read, total));
        }
    }

    /// The seed finished, failed or was superseded: end its progress.
    fn finish_seed_progress(&mut self, files: Option<usize>) {
        self.server.background_wake().notify();
        let tracked = self.seed_progress.take().is_some();
        if tracked && self.progress_reported.take().is_some() {
            self.outbox.extend(
                self.server
                    .indexing_progress(IndexingProgress::End { files }),
            );
        }
    }

    fn ensure_open(&self) -> Result<(), HostError> {
        if self.closed {
            Err(closed_lsp_session())
        } else {
            Ok(())
        }
    }

    fn batch(&mut self, mut messages: Vec<Blob>) -> LspMessageBatch {
        if !self.closed {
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
            pending: !self.closed
                && (self.server.has_deferred_work()
                    || self.server.analysis().awaits_effective_outputs()
                    || self.seed_progress.is_some()
                    || self.reloads > 0
                    || self.type_acquisition_running),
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

    /// Apply cached startup diagnostics loaded from `salp/.local/cache/db/lsp_snapshot.bin`.
    /// Always emits early with `skip_sweep = false`; the single skip-sweep
    /// decision runs in [`maybe_skip_initial_sweep`] once both `initialize` and
    /// `install_seed` have completed and membership matches.
    pub(crate) fn seed_cached_startup_diagnostics(
        &mut self,
        entries: Vec<(String, String, Vec<u8>)>,
        verified_fresh: bool,
        mut snapshot_paths: Vec<String>,
    ) {
        if self.closed || !self.seed.is_collecting() {
            return;
        }
        snapshot_paths.sort();
        if verified_fresh {
            self.fresh_snapshot_candidate = Some((snapshot_paths, true));
        }
        if entries.is_empty() {
            return;
        }
        if self.server.workspace_diagnostics_enabled() {
            self.server.background_wake().notify();
            let emitted = self
                .server
                .seed_cached_workspace_diagnostics(entries, false);
            self.raw_outbox.extend(
                emitted
                    .into_iter()
                    .map(|msg| Blob::from(msg.into_json().into_bytes())),
            );
        } else {
            self.pending_cached_diagnostics = Some(entries);
        }
    }

    /// Single skip-sweep decision point: suppresses the initial full workspace
    /// sweep ONLY after both `initialize` and `install_seed` have completed,
    /// the seed journal was empty, and the verified-fresh snapshot file list
    /// matches the captured workspace membership exactly. Unsaved text can
    /// change the findings of closed files, so that needs the sweep too.
    fn maybe_skip_initial_sweep(&mut self) {
        if !self.server.workspace_diagnostics_enabled() || self.seed.is_collecting() {
            return;
        }
        let Some((cached_paths, verified_fresh)) = self.fresh_snapshot_candidate.take() else {
            return;
        };
        if verified_fresh
            && self
                .seed_clean_paths
                .as_deref()
                .is_some_and(|captured| captured == cached_paths.as_slice())
            && !self.has_dirty_overlays()
        {
            let _ = self
                .server
                .seed_cached_workspace_diagnostics(Vec::new(), true);
            self.snapshot_persisted = true;
        }
    }

    fn has_dirty_overlays(&self) -> bool {
        let analysis = self.server.analysis();
        analysis.open_documents().into_iter().any(|(uri, _)| {
            let Some(doc) = analysis.document_info(uri) else {
                return false;
            };
            let Some(rel) = document_path(analysis, &self.root_uri, uri) else {
                return false;
            };
            analysis
                .saved_project_source(&rel)
                .is_none_or(|saved| doc.text != saved)
        })
    }

    /// If workspace diagnostics have settled for the current clean disk revision
    /// and have not yet been persisted, return `(key, pre_sweep_stamps, diagnostics)`.
    ///
    /// Never persists while any open document has unsaved edits (dirty overlays),
    /// and excludes currently open file paths from `files` so missing open-file
    /// diagnostics can never cause a future launch to skip the sweep.
    pub(crate) fn take_snapshot_to_persist(&mut self) -> Option<SnapshotToPersist> {
        if self.closed
            || self.snapshot_persisted
            || self.seed.is_collecting()
            || self.reloads > 0
            || !self.server.workspace_diagnostics_enabled()
            || self.server.has_deferred_work()
            || self.has_dirty_overlays()
        {
            return None;
        }
        let key = self.startup_snapshot_key.clone()?;
        let pre_stamps = self.pre_sweep_stamps.clone()?;
        if pre_stamps.is_empty() {
            return None;
        }
        let open_paths: std::collections::BTreeSet<String> = self
            .server
            .analysis()
            .open_documents()
            .filter_map(|(uri, _)| document_path(self.server.analysis(), &self.root_uri, uri))
            .collect();
        let covered_stamps: Vec<_> = pre_stamps
            .into_iter()
            .filter(|stamp| !open_paths.contains(&stamp.path))
            .collect();
        if covered_stamps.is_empty() {
            return None;
        }
        let diagnostics = self.server.export_workspace_diagnostics()?;
        self.snapshot_persisted = true;
        Some((key, covered_stamps, diagnostics))
    }

    pub(crate) fn close(&mut self) {
        self.closed = true;
        self.server.background_wake().notify();
        if let Some((sources, owner)) = &self.sources {
            sources.set_overlays(owner, Default::default());
        }
        self.seed.settle();
        self.seed_progress = None;
        self.outbox.clear();
        self.raw_outbox.clear();
        self.pending_cached_diagnostics = None;
        self.fresh_snapshot_candidate = None;
        self.seed_clean_paths = None;
        self.pre_sweep_stamps = None;
        self.type_acquisition_running = false;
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
    }

    pub(crate) fn send_editor_batch(
        &mut self,
        messages: Vec<salp_lsp::EditorMessage>,
    ) -> Result<LspMessageBatch, HostError> {
        self.ensure_open()?;
        let mut responses = Vec::new();
        let mut edited = None;
        let mut reconcile = false;
        let mut reschedule = false;
        for value in messages {
            let method = value.method();
            // The common completion/resolve pair changes no deadlines.
            reschedule |= !matches!(
                method,
                Some("textDocument/completion" | "completionItem/resolve" | "textDocument/hover")
            );
            let type_input = method
                .filter(|method| type_inputs_changed(method))
                .and_then(|_| value.uri())
                .map(|uri| salp_lsp::escape_non_ascii_uri(uri).into_owned());
            match (method, type_input.as_ref()) {
                (Some("textDocument/didChange" | "textDocument/didSave"), Some(uri)) => {
                    if edited.as_ref().is_some_and(|previous| previous != uri) {
                        reconcile = true;
                    } else if edited.is_none() {
                        edited = Some(uri.clone())
                    }
                }
                (Some("completionItem/resolve"), _) => {}
                (Some(method), _)
                    if method.starts_with("textDocument/") && !type_inputs_changed(method) => {}
                _ => reconcile = true,
            }
            let closing_path = type_input
                .as_deref()
                .filter(|_| method == Some("textDocument/didClose"))
                .and_then(|uri| self.server.analysis().project_document_revision(uri))
                .map(|(path, _)| path.to_owned());
            // Keep didOpen/didChange lightweight — diagnostics are drained by
            // the client poll loop.
            let saved = method == Some("textDocument/didSave");
            if matches!(
                method,
                Some(
                    "textDocument/didOpen"
                        | "textDocument/didClose"
                        | "textDocument/didChange"
                        | "textDocument/didSave"
                )
            ) {
                self.snapshot_persisted = false;
                if matches!(method, Some("textDocument/didSave")) {
                    self.invalidate_startup_snapshot();
                }
            }
            responses.extend(
                self.server
                    .handle_editor(value)
                    .into_iter()
                    .map(|message| Blob::from(message.into_editor_bytes())),
            );
            if self.server.workspace_diagnostics_enabled() {
                if let Some(entries) = self.pending_cached_diagnostics.take() {
                    let emitted = self
                        .server
                        .seed_cached_workspace_diagnostics(entries, false);
                    responses.extend(
                        emitted
                            .into_iter()
                            .map(|msg| Blob::from(msg.into_json().into_bytes())),
                    );
                }
                self.maybe_skip_initial_sweep();
            }
            if let Some(uri) = type_input.as_deref() {
                self.note_type_input(uri, closing_path);
            }
            if let Some(uri) = type_input.filter(|_| saved) {
                if let (Some(path), Some(document)) = (
                    self.server
                        .analysis()
                        .workspace_relative_path(&self.root_uri, &uri),
                    self.server.analysis().document_info(&uri),
                ) {
                    if self.seed.is_collecting() || self.reloads > 0 {
                        if self.server.analysis().case_insensitive_paths() {
                            self.update_journals(|journal| journal.save(&path, &document.text));
                        } else {
                            self.journal_file_change(
                                path.clone(),
                                Some(salp_workspace::SourceContent::Text(document.text.clone())),
                            );
                        }
                    }
                    if let Some((sources, _)) = &self.sources {
                        let path = document_path(self.server.analysis(), &self.root_uri, &uri)
                            .unwrap_or(path);
                        sources.set_saved(
                            path.into(),
                            Some(salp_workspace::SourceContent::Text(document.text.clone())),
                        );
                    }
                }
            }
        }
        // Requests about a document leave the text of all documents as it is.
        if reconcile {
            self.sync_overlays();
        } else if let (Some(uri), Some((sources, owner))) = (edited, &self.sources) {
            // Alias URIs bind to the same input. Publish the winning revision
            // exactly as a full reconciliation would, after the whole batch.
            let replaced = self
                .server
                .analysis()
                .project_document_revision(&uri)
                .is_some_and(|(path, rev)| {
                    sources.replace_overlay(
                        owner,
                        camino::Utf8Path::new(path),
                        salp_workspace::SourceContent::Text(rev.clone()),
                    )
                });
            if replaced {
                self.server.share_edits()
            } else {
                self.sync_overlays()
            }
        }
        if reschedule {
            self.server.background_wake().notify();
        }
        Ok(self.batch(responses))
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
    pub(crate) fn query(
        &mut self,
        query: salp_protocol::LanguageQuery,
    ) -> Result<salp_protocol::LanguageQueryResult, HostError> {
        self.query_layered(query, None)
    }

    pub(crate) fn query_layered(
        &mut self,
        query: salp_protocol::LanguageQuery,
        vanilla: Option<&salp_bedrock::VanillaLayer>,
    ) -> Result<salp_protocol::LanguageQueryResult, HostError> {
        self.ensure_open()?;
        // Previews layer unsaved buffers over project files over vanilla:
        // commit pending buffer edits so the index answers with their text.
        if matches!(
            &query,
            salp_protocol::LanguageQuery::ProjectRevision
                | salp_protocol::LanguageQuery::SymbolReferences { .. }
                | salp_protocol::LanguageQuery::RenamePlan { .. }
                | salp_protocol::LanguageQuery::CodeActionPlans { .. }
                | salp_protocol::LanguageQuery::FeatureGroup { .. }
                | salp_protocol::LanguageQuery::FeatureGroups
                | salp_protocol::LanguageQuery::FileReferences { .. }
                | salp_protocol::LanguageQuery::UnusedFiles
                | salp_protocol::LanguageQuery::FeatureCatalog { .. }
                | salp_protocol::LanguageQuery::TranslationFiles
                | salp_protocol::LanguageQuery::TranslationLookup { .. }
                | salp_protocol::LanguageQuery::ModelAssets { .. }
                | salp_protocol::LanguageQuery::FeatureVisual { .. }
                | salp_protocol::LanguageQuery::LightningFind { .. }
                | salp_protocol::LanguageQuery::LightningCacheData { .. }
                | salp_protocol::LanguageQuery::SchemaValues { .. }
                | salp_protocol::LanguageQuery::Materials
                | salp_protocol::LanguageQuery::TextureFiles { .. }
                | salp_protocol::LanguageQuery::WorldBlocks { .. }
                | salp_protocol::LanguageQuery::BiomeTints { .. }
                | salp_protocol::LanguageQuery::Definitions { .. }
        ) {
            self.server.commit_project_query_inputs();
        }
        super::queries::answer_layered(self.server.analysis(), query, vanilla)
    }

    /// The project's packs as a layer for reading block textures off the
    /// session: committed buffers included, shared by `Arc`, never copied.
    pub(crate) fn texture_layer(&mut self) -> Result<Option<salp_bedrock::PackLayer>, HostError> {
        self.ensure_open()?;
        self.server.commit_project_query_inputs();
        Ok(self.server.analysis().pack_layer())
    }

    /// The jigsaw view, template entries and bytes the index holds, with
    /// pending buffer edits committed first.
    pub(crate) fn jigsaw_preview_sources(
        &mut self,
        source_path: &str,
    ) -> Result<salp_bedrock::index_queries::JigsawPreviewSources, HostError> {
        self.ensure_open()?;
        self.server.commit_project_query_inputs();
        self.server
            .analysis()
            .jigsaw_preview_sources(source_path)
            .ok_or_else(|| crate::error::internal("the project is not indexed yet"))?
            .map_err(crate::error::internal)
    }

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
        // The index, the sources and the journals share one allocation.
        let text = text.map(|text| {
            let held = self.server.analysis().saved_project_source(&path);
            held.filter(|held| held.equals(&text)).unwrap_or(text)
        });
        self.server
            .write_workspace_file(changes, &path, text.clone(), revision);
        // Installs and removals on disk change what is already present. A
        // project without scripts has nothing to acquire for; its first
        // script re-plans through `compare_type_input`.
        if installed {
            if !self.type_sources_absent {
                self.invalidate_type_inputs();
            }
        } else {
            self.compare_type_input(&path, text.as_deref());
        }
        let content = text.map(salp_workspace::SourceContent::Text);
        if let Some((sources, _)) = &self.sources {
            if content.is_some() {
                // A disk read already stored the source with its timestamp.
                if !from_disk {
                    sources.set_saved(path.clone().into(), content.clone());
                }
            } else if !matches!(salp_fs::canonical_path_str(&path).as_ref(), "" | ".") {
                // A directory deletion stands for all its descendants.
                sources.forget(camino::Utf8Path::new(&path));
            }
        }
        self.journal_file_change(path, content);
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
        if let Some((sources, _)) = &self.sources {
            sources.set_saved(path.clone().into(), content.clone());
        }
        self.journal_file_change(path, content);
    }

    fn journal_file_change(&mut self, path: String, source: Journaled) {
        let mut superseded = None;
        self.update_journals(|journal| {
            if let Some(saved) = journal.insert(path.clone(), source.clone()) {
                superseded = Some(saved);
            }
        });
        if let (Some(saved), Some((sources, _))) = (superseded, &self.sources) {
            sources.set_saved(saved.into(), None);
        }
    }

    fn update_journals(&mut self, mut update: impl FnMut(&mut FileJournal)) {
        if let Some(journal) = self.seed.journal_mut() {
            update(journal);
        }
        if self.reloads > 0 {
            update(&mut self.reload_journal);
        }
    }

    pub(crate) fn apply_file_changes(
        &mut self,
        changes: Vec<WorkspaceFileChangeDto>,
    ) -> Result<LspMessageBatch, HostError> {
        self.apply_workspace_changes(changes, Vec::new())
    }

    pub(super) fn apply_workspace_changes(
        &mut self,
        changes: Vec<WorkspaceFileChangeDto>,
        binaries: Vec<BinaryChange>,
    ) -> Result<LspMessageBatch, HostError> {
        self.ensure_open()?;
        validate_change_count(changes.len() + binaries.len())?;
        let mut batch = salp_analysis::WorkspaceChanges::default();
        for (path, bytes, revision) in binaries {
            self.update_saved_binary(&mut batch, &path, bytes, revision);
        }
        for change in changes {
            let text = change.source.as_deref().map(Into::into);
            self.update_saved_file(&mut batch, &change.path, text, change.revision, false);
        }
        self.server.commit_workspace_changes(batch);
        self.server.background_wake().notify();
        Ok(self.batch(Vec::new()))
    }

    fn invalidate_type_inputs(&mut self) {
        self.type_inputs_generation = self.type_inputs_generation.wrapping_add(1);
    }

    /// An editor event changed `uri`; its effective text is the open buffer,
    /// or the saved source once closed.
    fn note_type_input(&mut self, uri: &str, closing_path: Option<String>) {
        if self.type_inputs_captured != Some(self.type_inputs_generation) {
            return;
        }
        let analysis = self.server.analysis();
        let Some(path) = closing_path
            .or_else(|| {
                analysis
                    .project_document_revision(uri)
                    .map(|(path, _)| path.to_owned())
            })
            .or_else(|| analysis.workspace_relative_path(&self.root_uri, uri))
        else {
            return;
        };
        if salp_fs::layout::types_path(&path).is_some()
            || path.split('/').any(|part| part == "node_modules")
        {
            return;
        }
        if !self.type_input_keys.contains_key(&path)
            && !salp_typescript::is_script(&path)
            && salp_typescript::acquisition_input(&path, "").is_none()
        {
            return;
        }
        let text = match self.server.analysis().document_info(uri) {
            Some(document) => Some(document.text),
            None if path == "config.json" => self
                .server
                .analysis()
                .project_config_source()
                .map(Into::into),
            None => self
                .server
                .typescript_sources()
                .and_then(|sources| sources.files.get(path.as_str()).cloned()),
        };
        self.compare_type_input(&path, text.as_deref());
    }

    /// Advance the generation only when `path` changes the acquisition plan.
    /// Body edits keep the same imports, so typing never re-runs acquisition.
    fn compare_type_input(&mut self, path: &str, text: Option<&str>) {
        if self.type_inputs_captured != Some(self.type_inputs_generation) {
            return;
        }
        if self.type_sources_absent && salp_typescript::is_script(path) {
            self.invalidate_type_inputs();
            return;
        }
        let key = text.and_then(|text| salp_typescript::acquisition_input(path, text));
        let previous = self.type_input_keys.get(path);
        // Even a script with no imports can satisfy a local alias. An inherited
        // config can have any JSON filename and was selected at capture time.
        let script_set_changed = salp_typescript::is_script(path)
            && previous.is_some() != text.is_some()
            && (self.type_input_keys.contains_key("tsconfig.json")
                || self.type_input_keys.contains_key("jsconfig.json"));
        let selected_json_changed = (path.ends_with(".json") || path.ends_with(".jsonc"))
            && previous.is_some_and(|(old, _)| old.as_deref() != text);
        if script_set_changed || selected_json_changed || key != previous.and_then(|(_, key)| *key)
        {
            self.invalidate_type_inputs();
        }
    }

    /// Whether the last capture still describes the current type inputs.
    #[cfg(test)]
    pub(crate) fn type_inputs_current(&self) -> bool {
        self.type_inputs_captured == Some(self.type_inputs_generation)
    }

    /// Reserve an acquisition run when none is active and the plan may have
    /// changed since the last capture. This only compares generations, so a
    /// batch's reply never waits for the capture; the acquisition worker
    /// captures with [`Self::capture_type_sources`].
    pub(crate) fn reserve_type_acquisition(&mut self) -> bool {
        if self.closed
            || self.type_acquisition_running
            || self.type_inputs_captured == Some(self.type_inputs_generation)
        {
            return false;
        }
        self.type_acquisition_running = true;
        true
    }

    pub(super) fn abandon_type_acquisition(&mut self) {
        self.type_inputs_captured = None;
        self.finish_type_acquisition();
    }

    pub(crate) fn finish_type_acquisition(&mut self) {
        self.type_acquisition_running = false;
        self.server.background_wake().notify();
    }

    /// Capture script sources for acquisition when the plan may have changed
    /// since the last capture, recording the plan inputs they contain.
    pub(crate) fn capture_type_sources(&mut self) -> Option<(u64, Arc<salp_typescript::Sources>)> {
        if self.closed || self.type_inputs_captured == Some(self.type_inputs_generation) {
            return None;
        }
        let Some(mut sources) = self.server.typescript_sources() else {
            // Nothing to acquire for, but remember that: capturing again
            // commits pending project changes and rebuilds the source table.
            self.type_input_keys.clear();
            self.type_sources_absent = true;
            self.type_inputs_captured = Some(self.type_inputs_generation);
            return None;
        };
        self.type_sources_absent = false;
        // Its `targetVersion` picks the Script API builds.
        if let Some(config) = self.server.analysis().project_config_source() {
            Arc::make_mut(&mut sources)
                .files
                .insert("config.json".to_owned(), config.into());
        }
        let mut configs = salp_typescript::acquisition_configuration_paths(&sources);
        let mut previous = std::mem::take(&mut self.type_input_keys);
        self.type_input_keys = sources
            .files
            .iter()
            .filter_map(|(path, text)| {
                let key = match previous.remove(path) {
                    Some((Some(old), key)) if old == *text => key,
                    _ => salp_typescript::acquisition_input(path, text),
                };
                let config = configs.remove(path);
                if salp_typescript::is_script(path) {
                    Some((path.clone(), (None, key)))
                } else if config || key.is_some() {
                    Some((path.clone(), (Some(text.clone()), key)))
                } else {
                    None
                }
            })
            .collect();
        // Keep unresolved references too, so restoring a deleted base config
        // invalidates any fallback request still in flight.
        self.type_input_keys
            .extend(configs.into_iter().map(|path| (path, (None, None))));
        self.type_inputs_captured = Some(self.type_inputs_generation);
        Some((self.type_inputs_generation, sources))
    }

    /// Install fetched declarations only if their authored inputs are still current.
    pub(crate) fn install_types(
        &mut self,
        generation: u64,
        changes: Vec<(String, Option<salp_revision::Revision>)>,
        diagnostics: Vec<salp_typescript::AcquisitionDiagnostic>,
    ) {
        if self.closed || generation != self.type_inputs_generation {
            return;
        }
        let mut batch = salp_analysis::WorkspaceChanges::default();
        for (path, source) in changes {
            self.server
                .write_workspace_file(&mut batch, &path, source.clone(), None);
            self.journal_file_change(path, source.map(salp_workspace::SourceContent::Text));
        }
        self.server.commit_workspace_changes(batch);
        self.outbox.extend(diagnostics.into_iter().map(|diagnostic| {
            serde_json::json!({"jsonrpc":"2.0", "method":"window/logMessage", "params":{
                "type":if diagnostic.warning { 2 } else { 1 }, "message":format!("TypeScript declarations: {}", diagnostic.message)
            }})
        }));
    }

    fn invalidate_startup_snapshot(&mut self) {
        self.snapshot_persisted = false;
        self.pre_sweep_stamps = None;
        self.fresh_snapshot_candidate = None;
        self.pending_cached_diagnostics = None;
    }

    pub(crate) fn set_seed_snapshot_meta(
        &mut self,
        snapshot_key: String,
        inputs: String,
        cached_inputs: Option<String>,
        pre_sweep_stamps: Option<Vec<salp_workspace::workspace_snapshot::SnapshotFileStamp>>,
    ) {
        if cached_inputs.as_ref() != Some(&inputs) {
            self.fresh_snapshot_candidate = None;
        }
        self.startup_snapshot_key = Some((snapshot_key, inputs));
        self.pre_sweep_stamps = pre_sweep_stamps;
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
        if self.closed {
            return Ok(());
        }
        let Some(journal) = self.seed.take_journal() else {
            // A newer snapshot replaced the scan's files, but not the
            // project's languages, which only the seed and reloads load.
            self.set_languages(languages, ticket);
            return Ok(());
        };
        let files = snapshot.files.len();
        let mut captured_paths: Vec<String> = snapshot
            .files
            .iter()
            .map(|file| file.path.clone())
            .collect();
        captured_paths.sort();
        self.seed_clean_paths = journal.is_empty().then_some(captured_paths);
        if !journal.is_empty() {
            self.pre_sweep_stamps = None;
        }
        self.snapshot_persisted = false;
        if let Err(error) = self.install(snapshot) {
            self.seed = SeedPhase::Abandoned;
            return Err(error);
        }
        self.extension_files = Some(extension_files);
        self.set_languages(languages, ticket);
        self.finish_seed_progress(Some(files));
        self.replay_file_changes(&journal);
        self.maybe_skip_initial_sweep();
        Ok(())
    }

    /// Install extension languages the registry loaded as load `ticket`, and
    /// tell the client. Ending compile progress never waits on staleness.
    fn set_languages(&mut self, languages: salp_lsp::Languages, ticket: u64) {
        if self.closed {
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
        let compiling = self
            .reload_compiling
            .lock()
            .expect("reload progress")
            .take();
        if let Some(extension) = compiling {
            self.outbox
                .extend(self.server.extension_progress(Some(&extension)));
            self.compile_reported = true;
        }
    }

    /// Whether `change` calls for a reload: it may repair a failed one, or
    /// it changes which files the project's own loaders read, so that the
    /// project must be captured again.
    pub(super) fn needs_reload(&mut self, change: &WorkspaceFileChangeDto) -> bool {
        let extensions = self.extension_files.clone().unwrap_or_default();
        let loaders = |source: &str| {
            let config = salp_project_config::parse_project_config(source).ok()?;
            Some(salp_workspace::ProjectLoaders::new(&config, &extensions))
        };
        if change.path.trim_start_matches('/') == "config.json" {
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

    pub(super) fn should_retry_reload(&self, changed_path: &str) -> bool {
        if self.reloads != 0 {
            return false;
        }
        self.reload_retry_path.as_ref().is_some_and(|retry_path| {
            let changed_path = salp_fs::normalize_slashes(changed_path.trim_start_matches('/'));
            salp_fs::is_within(retry_path, &changed_path) || changed_path == "config.json"
        })
    }

    /// A reload that reads all project files again, even if the extensions read
    /// the same ones as before.
    pub(super) fn begin_recapture(&mut self) -> Result<ReloadStart, HostError> {
        self.extension_files = None;
        self.begin_reload()
    }

    /// Remember what the installed extensions read and start journaling before the worker reads.
    pub(super) fn begin_reload(&mut self) -> Result<ReloadStart, HostError> {
        self.ensure_open()?;
        self.latest_reload_ticket += 1;
        self.reloads += 1;
        Ok(ReloadStart {
            root_uri: self.root_uri.clone(),
            ticket: self.latest_reload_ticket,
            snapshot_epoch: self.snapshot_epoch,
            files: self.extension_files.clone(),
            compiling: Arc::clone(&self.reload_compiling),
            wake: self.server.background_wake(),
        })
    }

    pub(super) fn finish_reload(&mut self) {
        if !self.closed {
            // A compile no batch reported yet still gets its begin and end.
            self.report_reload_compile();
            if std::mem::take(&mut self.compile_reported) {
                self.outbox.extend(self.server.extension_progress(None));
            }
        }
        self.reloads = self.reloads.saturating_sub(1);
        self.server.background_wake().notify();
        if self.reloads == 0 {
            self.reload_journal = FileJournal::default();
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
        if !self.closed && reload.ticket == self.latest_reload_ticket {
            if reload.snapshot_epoch != self.snapshot_epoch {
                // The host supplied membership while this worker was reading.
                self.set_languages(languages, reload.ticket);
                self.reload_retry_path = None;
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
                self.reload_retry_path = result
                    .as_ref()
                    .err()
                    .map(|_| retry_path.unwrap_or_else(|| "config.json".to_owned()));
                if let Err(error) = result {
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
            self.install(snapshot)?;
            // A recapture supersedes a seed that is still scanning. Apply
            // its earlier edits first, then the latest values from the reload.
            if let Some(journal) = self.seed.take_journal() {
                self.replay_file_changes(&journal);
                self.finish_seed_progress(None);
            }
            // Reloads still running replay the same changes.
            let journal = std::mem::take(&mut self.reload_journal);
            self.replay_file_changes(&journal);
            self.reload_journal = journal;
        }
        self.extension_files = Some(files);
        self.set_languages(languages, ticket);
        self.invalidate_startup_snapshot();
        Ok(())
    }

    fn replay_file_changes(&mut self, journal: &FileJournal) {
        let mut batch = salp_analysis::WorkspaceChanges::default();
        for (path, source) in &journal.changes {
            self.replay_file_change(&mut batch, path.as_str(), source);
        }
        for (path, source) in journal.folded_saves.values() {
            // The editor saved before the scan knew the file's own spelling.
            let live = self.server.analysis().project_spelling(path);
            if live != *path {
                if let Some((sources, _)) = &self.sources {
                    sources.set_saved(path.into(), None);
                    sources.set_saved(live.clone().into(), source.clone());
                }
            }
            self.replay_file_change(&mut batch, &live, source);
        }
        self.server.commit_workspace_changes(batch);
    }

    fn replay_file_change(
        &mut self,
        changes: &mut salp_analysis::WorkspaceChanges,
        path: &str,
        source: &Journaled,
    ) {
        if salp_analysis::indexes_binary_contents(path) {
            let bytes = source
                .as_ref()
                .map(salp_workspace::SourceContent::shared_bytes);
            self.server
                .write_workspace_binary(changes, path, bytes, None);
            return;
        }
        self.server.write_workspace_file(
            changes,
            path,
            source
                .as_ref()
                .and_then(salp_workspace::SourceContent::revision)
                .cloned(),
            None,
        );
    }

    pub(crate) fn abandon_seed(&mut self) {
        if self.seed.is_collecting() {
            self.seed = SeedPhase::Abandoned;
        }
        self.finish_seed_progress(None);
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
        self.install(snapshot)?;
        self.invalidate_startup_snapshot();
        self.seed.settle();
        self.finish_seed_progress(None);
        self.snapshot_epoch += 1;
        self.extension_files = None;
        if let Some((sources, _)) = &self.sources {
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
                if salp_workspace::classify_workspace_path(camino::Utf8Path::new(&file.path))
                    == salp_workspace::WorkspacePathKind::Text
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

    fn install(&mut self, snapshot: salp_lsp::WorkspaceSnapshot) -> Result<(), HostError> {
        if self.closed {
            return Ok(());
        }
        self.invalidate_type_inputs();
        let root_uri = snapshot.root_uri.clone();
        self.server
            .set_workspace_snapshot(snapshot)
            .map_err(crate::error::lsp)?;
        self.root_uri = root_uri;
        self.sync_overlays();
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
        texts.retain(|(path, text)| {
            let held = analysis.saved_project_source(path.as_str());
            match text.as_ref().and_then(salp_workspace::SourceContent::text) {
                Some(text) => !held.is_some_and(|held| held.equals(text)),
                None => held.is_some(),
            }
        });
        let removed = removed.into_iter().map(|path| (path.into(), None));
        // First what is gone: a file can have made way for a folder.
        let news = removed.chain(assets).chain(texts).collect::<Vec<_>>();
        if news.is_empty() {
            return Ok(Vec::new());
        }
        let mut batch = salp_analysis::WorkspaceChanges::default();
        let paths = news.iter();
        let paths = paths.map(|(path, content)| (path.to_string(), content.is_none()));
        let paths = paths.collect::<Vec<_>>();
        note(&paths);
        for (path, content) in news {
            let path = path.as_str();
            if salp_analysis::indexes_binary_contents(path) {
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

impl Drop for LspSessionState {
    fn drop(&mut self) {
        if let Some((sources, owner)) = &self.sources {
            sources.set_overlays(owner, Default::default());
        }
    }
}

/// The project file an editor writes, in the project's own spelling, else
/// the spelling of its URI.
fn document_path(analysis: &salp_analysis::Analysis, root: &str, uri: &str) -> Option<String> {
    match analysis.project_document_revision(uri) {
        Some((path, _)) => Some(path.to_owned()),
        None => analysis.workspace_relative_path(root, uri),
    }
}

pub(super) fn type_inputs_changed(method: &str) -> bool {
    matches!(
        method,
        "textDocument/didOpen"
            | "textDocument/didChange"
            | "textDocument/didClose"
            | "textDocument/didSave"
    )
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

#[cfg(test)]
mod startup_tests {
    use super::super::tests::test_snapshot;
    use super::*;

    fn snapshot() -> salp_lsp::WorkspaceSnapshot {
        test_snapshot("file:///salp/test", &[("BP/a.json", "{}")])
    }

    fn seeding() -> LspSessionState {
        let mut state = LspSessionState::new(
            Dispatcher::with_workspace(snapshot()).unwrap(),
            snapshot().root_uri,
        );
        state.seed_cached_startup_diagnostics(Vec::new(), true, vec!["BP/a.json".into()]);
        state.set_seed_snapshot_meta(
            "old".into(),
            "inputs".into(),
            Some("inputs".into()),
            Some(vec![
                salp_workspace::workspace_snapshot::SnapshotFileStamp {
                    path: "BP/a.json".into(),
                    length: 2,
                    version: Some(salp_fs::FileVersion(1)),
                },
            ]),
        );
        state
    }

    fn install(state: &mut LspSessionState) {
        state
            .install_seed(
                snapshot(),
                salp_lsp::Languages::bundled(),
                Default::default(),
                1,
            )
            .unwrap();
    }

    fn seeded() -> LspSessionState {
        let mut state = seeding();
        install(&mut state);
        state
    }

    fn initialize() -> Value {
        serde_json::json!({"jsonrpc":"2.0","id":1,"method":"initialize","params":{"capabilities":{},"initializationOptions":{"workspaceDiagnostics":true}}})
    }

    #[test]
    fn acquisition_keys_do_not_hold_closed_script_text() {
        let mut state = seeded();
        let path = "BP/scripts/main.ts";
        let uri = "file:///salp/test/BP/scripts/main.ts";
        state
            .set_snapshot(test_snapshot(
                "file:///salp/test",
                &[(path, "import 'test';")],
            ))
            .unwrap();
        state
            .send_batch(vec![
                initialize(),
                serde_json::json!({
            "jsonrpc":"2.0","method":"textDocument/didOpen",
            "params":{"textDocument":{"uri":uri,"languageId":"typescript","version":1,
                "text":"import 'test'; const unsaved = 1;"}}}),
            ])
            .unwrap();
        state.capture_type_sources().unwrap();
        state.send_batch(vec![serde_json::json!({
            "jsonrpc":"2.0","method":"textDocument/didClose","params":{"textDocument":{"uri":uri}}
        })]).unwrap();
        assert!(state.type_inputs_current());
        let (source, key) = &state.type_input_keys[path];
        assert!(source.is_none());
        assert!(key.is_some());
    }

    #[test]
    fn unsaved_text_during_the_seed_keeps_the_first_diagnostics_sweep() {
        for (text, skipped) in [("{}", true), ("{", false)] {
            let mut state = seeding();
            let open = serde_json::json!({"jsonrpc":"2.0","method":"textDocument/didOpen","params":{"textDocument":{"uri":"file:///salp/test/BP/a.json","languageId":"json","version":1,"text":text}}});
            state.send_batch(vec![initialize(), open]).unwrap();
            install(&mut state);
            assert_eq!(state.snapshot_persisted, skipped, "{text}");
        }
    }

    #[test]
    fn an_edit_before_initialize_keeps_the_first_diagnostics_sweep() {
        let mut state = seeded();
        state
            .apply_file_change(WorkspaceFileChangeDto {
                path: "BP/a.json".into(),
                source: Some("{".into()),
                revision: None,
            })
            .unwrap();
        state.send_batch(vec![initialize()]).unwrap();
        assert!(state.server.workspace_diagnostics_enabled());
        assert!(!state.snapshot_persisted, "dirty files skipped diagnostics");
    }

    #[test]
    fn replacing_the_workspace_discards_the_seed_stamps() {
        let mut state = seeded();
        let mut replacement = snapshot();
        replacement.files[0].source = "{".into();
        state.set_snapshot(replacement).unwrap();
        assert!(state.pre_sweep_stamps.is_none());
        assert!(state.fresh_snapshot_candidate.is_none());
    }
}
