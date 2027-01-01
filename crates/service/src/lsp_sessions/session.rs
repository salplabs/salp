//! Per-session LSP engine state and snapshot journal.

use salp_lsp::{Dispatcher, IndexingProgress, StartupDiagnostics, WorkspaceError};
use salp_protocol::WorkspaceFileChange as WorkspaceFileChangeDto;
use salp_protocol::{Blob, HostError};
use salp_workspace::workspace_snapshot::{SnapshotFileDiagnostics, WorkspaceStartupSnapshot};
use serde_json::Value;
use std::collections::BTreeMap;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;

use super::open_documents::OpenDocuments;
use super::{closed_lsp_session, LspMessageBatch, LSP_DEFERRED_POLL_BUDGET};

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

/// The state of the initial project scan. The changes to replay and the
/// progress are only needed while it runs.
#[derive(Debug, Clone)]
pub(super) enum SeedPhase {
    Collecting {
        journal: FileJournal,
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
    journal: FileJournal,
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

/// The files that type acquisition depends on, with the digest of what it uses
/// from each. Configs also have their text. Missing configs that another one
/// extends are included without text or digest.
type TypeInputKeys = BTreeMap<String, (Option<salp_revision::Revision>, Option<u64>)>;

/// The state of type acquisition. If an input changes during a fetch, the state
/// returns to `Reserved` and the same worker starts over. The keys are kept to
/// reuse the digests of unchanged files.
enum TypeAcquisition {
    Needed(TypeInputKeys),
    Reserved(TypeInputKeys),
    Fetching(TypeInputKeys),
    Current(TypeInputKeys),
    NoScripts,
}

impl TypeAcquisition {
    fn current_keys(&self) -> Option<&TypeInputKeys> {
        static EMPTY: TypeInputKeys = BTreeMap::new();
        match self {
            Self::Fetching(keys) | Self::Current(keys) => Some(keys),
            Self::NoScripts => Some(&EMPTY),
            Self::Needed(_) | Self::Reserved(_) => None,
        }
    }
}

pub(crate) struct LspSessionState {
    pub(crate) server: Dispatcher,
    sources: Option<(Arc<salp_workspace::WorkspaceSources>, String)>,
    open: OpenDocuments,
    pub(crate) root_uri: String,
    pub(super) seed: SeedPhase,
    /// A compile progress begin went out and still needs its end.
    compile_reported: bool,
    /// The ticket of the newest language load installed; an older load
    /// that finishes later is stale.
    languages_ticket: u64,
    reload: ReloadPhase,
    snapshot_epoch: u64,
    extension_files: Option<salp_workspace::ExtensionFiles>,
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
    pub(super) partial_save: Option<futures_channel::oneshot::Receiver<()>>,
    /// Advances only when an edit can change the acquisition plan; results
    /// captured for an older generation are rejected and re-planned.
    pub(crate) type_inputs_generation: u64,
    types: TypeAcquisition,
}

impl LspSessionState {
    pub(crate) fn new(server: Dispatcher, root_uri: String) -> Self {
        Self {
            server,
            sources: None,
            open: OpenDocuments::default(),
            root_uri,
            seed: SeedPhase::Collecting {
                journal: FileJournal::default(),
                progress: None,
            },
            compile_reported: false,
            languages_ticket: 0,
            reload: ReloadPhase::Idle,
            snapshot_epoch: 0,
            extension_files: None,
            outbox: Vec::new(),
            raw_outbox: Vec::new(),
            pending_cached_diagnostics: Vec::new(),
            partial_save: None,
            type_inputs_generation: 0,
            types: TypeAcquisition::Needed(BTreeMap::new()),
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

    /// Share the unsaved text of these documents with builds. Call this for
    /// documents that were opened, edited or closed, or that may show another
    /// file now.
    fn share_documents(&mut self, mut uris: Vec<String>) {
        let Some((sources, owner)) = self.sources.as_ref().filter(|_| !uris.is_empty()) else {
            return;
        };
        let analysis = self.server.analysis();
        // If the host ignores case, a change to one document can also change
        // which file is shown by documents whose paths differ only in case.
        let mut others = Vec::new();
        for uri in &uris {
            if let Some(path) = document_path(analysis, &self.root_uri, uri) {
                others.extend(self.open.spelled_like(&path).filter(|other| other != uri));
            }
        }
        uris.append(&mut others);
        uris.sort_unstable();
        uris.dedup();
        let mut files = Vec::with_capacity(uris.len());
        for uri in &uris {
            let open = analysis.is_open(uri);
            let path = open.then(|| document_path(analysis, &self.root_uri, uri));
            let path = path.flatten().map(salp_fs::PathKey::from);
            files.extend(self.open.bind(uri, path.as_ref()));
            files.extend(path);
        }
        let edits = files.into_iter().map(|path| {
            let text = self.open.text(analysis, &path);
            (path, text.map(salp_workspace::SourceContent::Text))
        });
        sources.update_overlays(owner, edits);
        self.server.share_edits();
    }

    /// Report the seed scan as work-done progress while it runs.
    pub(crate) fn track_seed(&mut self) -> Arc<SeedProgress> {
        let progress = Arc::new(SeedProgress::new(self.server.background_wake()));
        if let SeedPhase::Collecting { progress: slot, .. } = &mut self.seed {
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
            ..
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

    /// End the initial scan and its progress notification. Returns the changes
    /// to replay if the scan was still running.
    fn finish_seed(&mut self, files: Option<usize>) -> Option<FileJournal> {
        self.server.background_wake().notify();
        let SeedPhase::Collecting { journal, progress } =
            std::mem::replace(&mut self.seed, SeedPhase::Settled)
        else {
            return None;
        };
        if progress.and_then(|scan| scan.reported).is_some() {
            self.outbox.extend(
                self.server
                    .indexing_progress(IndexingProgress::End { files }),
            );
        }
        Some(journal)
    }

    pub(super) fn is_closed(&self) -> bool {
        matches!(self.seed, SeedPhase::Closed)
    }

    fn ensure_open(&self) -> Result<(), HostError> {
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
                    || matches!(
                        self.seed,
                        SeedPhase::Collecting {
                            progress: Some(_),
                            ..
                        }
                    )
                    || self.reloading()
                    || self.type_acquisition_running()),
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

    /// Publish saved diagnostics once the client enables them. If the file
    /// stamps match, the seed also compares the inputs and paths, to skip the
    /// first sweep.
    pub(crate) fn seed_cached_startup_diagnostics(
        &mut self,
        cached: WorkspaceStartupSnapshot,
        stamps_match: bool,
    ) {
        if !self.seed.is_collecting() || self.server.workspace_diagnostics_declined() {
            return;
        }
        if stamps_match {
            self.server
                .set_startup_diagnostics(StartupDiagnostics::AwaitingSeed {
                    inputs: cached.inputs,
                    paths: cached.files.into_iter().map(|file| file.path).collect(),
                });
        }
        let entries = cached.diagnostics;
        if entries.is_empty() {
            return;
        }
        if self.server.workspace_diagnostics_enabled() {
            self.server.background_wake().notify();
            let emitted = self.server.seed_cached_workspace_diagnostics(entries);
            self.raw_outbox.extend(
                emitted
                    .into_iter()
                    .map(|msg| Blob::from(msg.into_json().into_bytes())),
            );
        } else {
            self.pending_cached_diagnostics = entries;
        }
    }

    /// Skip the first sweep if the saved diagnostics were verified. Call this
    /// after both the seed and `initialize`, which can finish in either order.
    /// Unsaved text prevents this, because it can change the diagnostics of
    /// closed files.
    fn finish_verified_startup(&mut self) {
        if self.seed.is_collecting()
            || !self.server.workspace_diagnostics_enabled()
            || !matches!(
                self.server.startup_diagnostics(),
                StartupDiagnostics::Verified
            )
        {
            return;
        }
        if self.has_dirty_overlays() {
            self.server.set_startup_diagnostics(StartupDiagnostics::Off);
        } else {
            self.server.skip_verified_sweep();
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

    /// The startup snapshot to save, once all diagnostics are up to date.
    ///
    /// Returns `None` while an open document has unsaved edits. Open files are
    /// left out of `files`. Their diagnostics are missing, so the next start
    /// must not skip the sweep because of them.
    pub(crate) fn take_snapshot_to_persist(&mut self) -> Option<WorkspaceStartupSnapshot> {
        let StartupDiagnostics::Collecting { snapshot, .. } = self.server.startup_diagnostics()
        else {
            return None;
        };
        if self.reloading()
            || !self.server.workspace_diagnostics_enabled()
            || self.server.has_deferred_work()
            || self.has_dirty_overlays()
        {
            return None;
        }
        let open_paths = self
            .server
            .analysis()
            .open_documents()
            .filter_map(|(uri, _)| document_path(self.server.analysis(), &self.root_uri, uri))
            .filter(|path| {
                snapshot
                    .files
                    .binary_search_by(|stamp| stamp.path.cmp(path))
                    .is_ok()
            })
            .collect();
        self.server.take_startup_snapshot(open_paths)
    }

    pub(crate) fn close(&mut self) {
        self.seed = SeedPhase::Closed;
        self.reload = ReloadPhase::Idle;
        self.server.background_wake().notify();
        if let Some((sources, owner)) = &self.sources {
            sources.set_overlays(owner, Default::default());
        }
        self.outbox.clear();
        self.raw_outbox.clear();
        self.invalidate_startup_snapshot();
        self.types = TypeAcquisition::Needed(BTreeMap::new());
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
        let mut shown: Vec<String> = Vec::new();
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
            if let Some(uri) = type_input.as_ref().filter(|uri| shown.last() != Some(*uri)) {
                shown.push(uri.clone());
            }
            let closing_path = type_input
                .as_deref()
                .filter(|_| method == Some("textDocument/didClose"))
                .and_then(|uri| self.server.analysis().project_document_revision(uri))
                .map(|(path, _)| path.to_owned());
            // Keep didOpen/didChange lightweight — diagnostics are drained by
            // the client poll loop.
            let saved = method == Some("textDocument/didSave");
            let initializing = method == Some("initialize");
            if saved {
                self.invalidate_startup_snapshot();
            }
            responses.extend(
                self.server
                    .handle_editor(value)
                    .into_iter()
                    .map(|message| Blob::from(message.into_editor_bytes())),
            );
            if initializing && self.server.workspace_diagnostics_declined() {
                self.invalidate_startup_snapshot();
            } else if initializing {
                if !self.pending_cached_diagnostics.is_empty() {
                    let entries = std::mem::take(&mut self.pending_cached_diagnostics);
                    let emitted = self.server.seed_cached_workspace_diagnostics(entries);
                    responses.extend(
                        emitted
                            .into_iter()
                            .map(|msg| Blob::from(msg.into_json().into_bytes())),
                    );
                }
                self.finish_verified_startup();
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
                    if self.seed.is_collecting() || self.reloading() {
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
        // Share all documents of the batch at once, so that builds see one
        // change.
        self.share_documents(shown);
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
        self.share_documents(self.open.spelled_like(&path).collect());
        // Installs and removals on disk change what is already present. A
        // project without scripts has nothing to acquire for; its first
        // script re-plans through `compare_type_input`.
        if installed {
            if !matches!(self.types, TypeAcquisition::NoScripts) {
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
        if let SeedPhase::Collecting { journal, .. } = &mut self.seed {
            update(journal);
        }
        if let ReloadPhase::Running(active) = &mut self.reload {
            update(&mut active.journal);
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
        self.types = match &mut self.types {
            TypeAcquisition::Fetching(keys) => TypeAcquisition::Reserved(std::mem::take(keys)),
            TypeAcquisition::Current(keys) => TypeAcquisition::Needed(std::mem::take(keys)),
            TypeAcquisition::NoScripts => TypeAcquisition::Needed(BTreeMap::new()),
            TypeAcquisition::Reserved(_) | TypeAcquisition::Needed(_) => return,
        };
    }

    /// An editor event changed `uri`; its effective text is the open buffer,
    /// or the saved source once closed.
    fn note_type_input(&mut self, uri: &str, closing_path: Option<String>) {
        let Some(keys) = self.types.current_keys() else {
            return;
        };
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
        if !keys.contains_key(&path)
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
        let Some(keys) = self.types.current_keys() else {
            return;
        };
        if matches!(self.types, TypeAcquisition::NoScripts) && salp_typescript::is_script(path) {
            self.invalidate_type_inputs();
            return;
        }
        let key = text.and_then(|text| salp_typescript::acquisition_input(path, text));
        let previous = keys.get(path);
        // Even a script with no imports can satisfy a local alias. An inherited
        // config can have any JSON filename and was selected at capture time.
        let script_set_changed = salp_typescript::is_script(path)
            && previous.is_some() != text.is_some()
            && (keys.contains_key("tsconfig.json") || keys.contains_key("jsconfig.json"));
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
        self.types.current_keys().is_some()
    }

    pub(super) fn type_acquisition_running(&self) -> bool {
        matches!(
            self.types,
            TypeAcquisition::Reserved(_) | TypeAcquisition::Fetching(_)
        )
    }

    /// Reserve the worker for type acquisition. The worker captures the sources
    /// later, because that can commit pending project changes.
    pub(crate) fn reserve_type_acquisition(&mut self) -> bool {
        if self.is_closed() {
            return false;
        }
        let TypeAcquisition::Needed(previous) = &mut self.types else {
            return false;
        };
        self.types = TypeAcquisition::Reserved(std::mem::take(previous));
        true
    }

    /// Plan type acquisition again after the worker stopped early, because its
    /// results weren't installed.
    pub(super) fn abandon_type_acquisition(&mut self) {
        if let TypeAcquisition::Reserved(keys) | TypeAcquisition::Fetching(keys) = &mut self.types {
            self.types = TypeAcquisition::Needed(std::mem::take(keys));
        }
        self.server.background_wake().notify();
    }

    pub(crate) fn finish_type_acquisition(&mut self) {
        if let TypeAcquisition::Fetching(keys) = &mut self.types {
            self.types = TypeAcquisition::Current(std::mem::take(keys));
        }
        self.server.background_wake().notify();
    }

    #[cfg(test)]
    pub(super) fn capture_type_sources(&mut self) -> Option<(u64, Arc<salp_typescript::Sources>)> {
        if !self.reserve_type_acquisition() {
            return None;
        }
        let inputs = self.capture_reserved_type_sources()?;
        self.finish_type_acquisition();
        Some(inputs)
    }

    pub(crate) fn capture_reserved_type_sources(
        &mut self,
    ) -> Option<(u64, Arc<salp_typescript::Sources>)> {
        let TypeAcquisition::Reserved(previous) = &mut self.types else {
            return None;
        };
        let Some(mut sources) = self.server.typescript_sources() else {
            // Remember that there are no scripts, so that edits to JSON files
            // don't capture the sources again.
            self.types = TypeAcquisition::NoScripts;
            self.server.background_wake().notify();
            return None;
        };
        // Its `targetVersion` picks the Script API builds.
        if let Some(config) = self.server.analysis().project_config_source() {
            Arc::make_mut(&mut sources)
                .files
                .insert("config.json".to_owned(), config.into());
        }
        let mut configs = salp_typescript::acquisition_configuration_paths(&sources);
        let mut keys: TypeInputKeys = sources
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
        keys.extend(configs.into_iter().map(|path| (path, (None, None))));
        self.types = TypeAcquisition::Fetching(keys);
        Some((self.type_inputs_generation, sources))
    }

    /// Install fetched declarations only if their authored inputs are still current.
    pub(crate) fn install_types(
        &mut self,
        generation: u64,
        changes: Vec<(String, Option<salp_revision::Revision>)>,
        diagnostics: Vec<salp_typescript::AcquisitionDiagnostic>,
    ) {
        if !matches!(self.types, TypeAcquisition::Fetching(_))
            || generation != self.type_inputs_generation
        {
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
        self.server.set_startup_diagnostics(StartupDiagnostics::Off);
        self.pending_cached_diagnostics = Vec::new();
    }

    pub(super) fn set_seed_snapshot_meta(
        &mut self,
        snapshot: &salp_lsp::WorkspaceSnapshot,
        startup: WorkspaceStartupSnapshot,
    ) {
        let SeedPhase::Collecting { journal, .. } = &self.seed else {
            return;
        };
        if !journal.is_empty() || self.server.workspace_diagnostics_declined() {
            self.server.set_startup_diagnostics(StartupDiagnostics::Off);
            return;
        }
        if let StartupDiagnostics::AwaitingSeed { inputs, paths } =
            self.server.startup_diagnostics()
        {
            // Both lists are sorted by path.
            if inputs == &startup.inputs
                && paths.len() == snapshot.files.len()
                && paths
                    .iter()
                    .eq(snapshot.files.iter().map(|file| &file.path))
            {
                self.server
                    .set_startup_diagnostics(StartupDiagnostics::Verified);
                return;
            }
        }
        self.server
            .set_startup_diagnostics(if startup.files.is_empty() {
                StartupDiagnostics::Off
            } else {
                StartupDiagnostics::Collecting {
                    snapshot: startup,
                    exported: false,
                }
            });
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
        if let Err(error) = self.install(snapshot) {
            self.abandon_seed();
            return Err(error);
        }
        self.extension_files = Some(extension_files);
        self.set_languages(languages, ticket);
        let journal = self.finish_seed(Some(files)).expect("collecting seed");
        self.replay_file_changes(&journal);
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
            root_uri: self.root_uri.clone(),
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
                        self.apply_reload(
                            reload.ticket,
                            languages,
                            files,
                            snapshot,
                            &active.journal,
                        )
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
        journal: &FileJournal,
    ) -> Result<(), HostError> {
        if self.extension_files.as_ref() != Some(&files) {
            let Some(snapshot) = snapshot else {
                return Ok(());
            };
            self.install(snapshot)?;
            // A recapture supersedes a seed that is still scanning. Apply
            // its earlier edits first, then the latest values from the reload.
            if let Some(journal) = self.finish_seed(None) {
                self.replay_file_changes(&journal);
            }
            self.replay_file_changes(journal);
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
            self.finish_seed(None);
            self.seed = SeedPhase::Abandoned;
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
        self.install(snapshot)?;
        self.invalidate_startup_snapshot();
        self.finish_seed(None);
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
        if self.is_closed() {
            return Ok(());
        }
        self.invalidate_type_inputs();
        let root_uri = snapshot.root_uri.clone();
        self.server
            .set_workspace_snapshot(snapshot)
            .map_err(crate::error::lsp)?;
        self.root_uri = root_uri;
        // The new snapshot can change which file each document shows.
        let documents = self.server.analysis().open_documents();
        let uris = documents.map(|(uri, _)| uri.to_owned());
        self.share_documents(uris.collect());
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

    fn startup(path: &str) -> WorkspaceStartupSnapshot {
        WorkspaceStartupSnapshot::new(
            "old",
            "inputs".into(),
            vec![salp_workspace::workspace_snapshot::SnapshotFileStamp {
                path: path.into(),
                length: 2,
                version: Some(salp_fs::FileVersion(1)),
            }],
            Vec::new(),
        )
    }

    fn seeded(cached_path: &str) -> LspSessionState {
        let mut state = LspSessionState::new(
            Dispatcher::with_workspace(snapshot()).unwrap(),
            snapshot().root_uri,
        );
        state.seed_cached_startup_diagnostics(startup(cached_path), true);
        state.set_seed_snapshot_meta(&snapshot(), startup("BP/a.json"));
        state
            .install_seed(
                snapshot(),
                salp_lsp::Languages::bundled(),
                Default::default(),
                1,
            )
            .unwrap();
        state
    }

    fn enable_diagnostics(state: &mut LspSessionState) {
        state
            .send_batch(vec![serde_json::json!({
                "jsonrpc": "2.0", "id": 1, "method": "initialize",
                "params": {
                    "capabilities": {},
                    "initializationOptions": { "workspaceDiagnostics": true }
                }
            })])
            .unwrap();
    }

    fn settle(state: &mut LspSessionState) -> Vec<Value> {
        let mut responses = Vec::new();
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(10);
        while state.server.has_deferred_work() && std::time::Instant::now() < deadline {
            responses.extend(state.server.poll_diagnostics(true));
            std::thread::sleep(std::time::Duration::from_millis(1));
        }
        assert!(!state.server.has_deferred_work());
        responses
    }

    fn two_files() -> (salp_lsp::WorkspaceSnapshot, WorkspaceStartupSnapshot) {
        let project = test_snapshot(
            "file:///salp/test",
            &[("BP/a.json", "{}"), ("BP/b.json", "{")],
        );
        let mut captured = startup("BP/a.json");
        captured
            .files
            .push(salp_workspace::workspace_snapshot::SnapshotFileStamp {
                path: "BP/b.json".into(),
                length: 1,
                version: Some(salp_fs::FileVersion(2)),
            });
        (project, captured)
    }

    #[test]
    fn a_partial_snapshot_becomes_complete_when_the_editor_closes() {
        let (project, captured) = two_files();
        let mut state = LspSessionState::new(
            Dispatcher::with_workspace(project.clone()).unwrap(),
            project.root_uri.clone(),
        );
        state.set_seed_snapshot_meta(&project, captured.clone());
        state
            .install_seed(
                project.clone(),
                salp_lsp::Languages::bundled(),
                Default::default(),
                1,
            )
            .unwrap();
        enable_diagnostics(&mut state);
        let uri = "file:///salp/test/BP/a.json";
        state.send_batch(vec![serde_json::json!({
            "jsonrpc": "2.0", "method": "textDocument/didOpen",
            "params": {"textDocument": {"uri": uri, "languageId": "json", "version": 1, "text": "{}"}}
        })]).unwrap();
        settle(&mut state);
        let partial = state.take_snapshot_to_persist().unwrap();
        assert_eq!(partial.files, captured.files[1..]);
        assert_eq!(partial.diagnostics.len(), 1);
        assert_eq!(partial.diagnostics[0].path, "BP/b.json");
        assert!(state.take_snapshot_to_persist().is_none());
        state
            .send_batch(vec![serde_json::json!({
                "jsonrpc": "2.0", "method": "textDocument/didClose",
                "params": {"textDocument": {"uri": uri}}
            })])
            .unwrap();
        settle(&mut state);
        let full = state.take_snapshot_to_persist().unwrap();
        assert_eq!(full.files, captured.files);
        assert!(full.diagnostics.contains(&partial.diagnostics[0]));
        assert!(state.take_snapshot_to_persist().is_none());

        let mut next = LspSessionState::new(
            Dispatcher::with_workspace(project.clone()).unwrap(),
            project.root_uri.clone(),
        );
        next.seed_cached_startup_diagnostics(full, true);
        next.set_seed_snapshot_meta(&project, captured);
        assert!(matches!(
            next.server.startup_diagnostics(),
            StartupDiagnostics::Verified
        ));
    }

    #[test]
    fn only_the_first_set_of_open_files_makes_a_partial_snapshot() {
        let (project, captured) = two_files();
        let mut state = LspSessionState::new(
            Dispatcher::with_workspace(project.clone()).unwrap(),
            project.root_uri.clone(),
        );
        state.set_seed_snapshot_meta(&project, captured.clone());
        let languages = salp_lsp::Languages::bundled();
        state
            .install_seed(project, languages, Default::default(), 1)
            .unwrap();
        enable_diagnostics(&mut state);
        let mut snapshot_after = |method: &str, path: &str| {
            // A document with unsaved edits would prevent every snapshot.
            let text = if path == "BP/a.json" { "{}" } else { "{" };
            let document = serde_json::json!({
                "uri": format!("file:///salp/test/{path}"), "languageId": "json", "version": 1, "text": text
            });
            let message = serde_json::json!({
                "jsonrpc": "2.0", "method": method, "params": {"textDocument": document}
            });
            state.send_batch(vec![message]).unwrap();
            settle(&mut state);
            state.take_snapshot_to_persist()
        };
        let (open, close) = ("textDocument/didOpen", "textDocument/didClose");
        let partial = snapshot_after(open, "BP/a.json").unwrap();
        assert_eq!(partial.files, captured.files[1..]);
        for (method, path) in [
            (open, "BP/b.json"),
            (close, "BP/a.json"),
            (open, "BP/a.json"),
            (close, "BP/b.json"),
        ] {
            assert!(snapshot_after(method, path).is_none(), "{method} {path}");
        }
        let full = snapshot_after(close, "BP/a.json").unwrap();
        assert_eq!(full.files, captured.files);
        assert!(snapshot_after(open, "BP/a.json").is_none());
    }

    #[test]
    fn handing_off_a_snapshot_ends_collection_even_after_an_editor_event() {
        let mut state = seeded("BP/old.json");
        enable_diagnostics(&mut state);
        settle(&mut state);
        let snapshot = state.take_snapshot_to_persist().unwrap();
        assert_eq!(snapshot.key, "old");
        assert_eq!(snapshot.files[0].path, "BP/a.json");
        assert!(state.take_snapshot_to_persist().is_none());
        state
            .send_batch(vec![serde_json::json!({
                "jsonrpc": "2.0", "method": "textDocument/didOpen",
                "params": {"textDocument": {
                    "uri": "file:///salp/test/BP/a.json", "languageId": "json",
                    "version": 1, "text": "{}"
                }}
            })])
            .unwrap();
        assert!(matches!(
            state.server.startup_diagnostics(),
            StartupDiagnostics::Off
        ));
    }

    #[test]
    fn verified_membership_skips_only_the_initial_sweep() {
        let mut state = seeded("BP/a.json");
        assert!(matches!(
            state.server.startup_diagnostics(),
            StartupDiagnostics::Verified
        ));
        enable_diagnostics(&mut state);
        assert!(matches!(
            state.server.startup_diagnostics(),
            StartupDiagnostics::Off
        ));
        assert!(state.take_snapshot_to_persist().is_none());
    }

    #[test]
    fn initialize_before_the_scan_still_checks_the_captured_inputs() {
        for inputs in ["inputs", "changed"] {
            let mut state = LspSessionState::new(
                Dispatcher::with_workspace(snapshot()).unwrap(),
                snapshot().root_uri,
            );
            enable_diagnostics(&mut state);
            state.seed_cached_startup_diagnostics(startup("BP/a.json"), true);
            let mut captured = startup("BP/a.json");
            captured.inputs = inputs.into();
            state.set_seed_snapshot_meta(&snapshot(), captured);
            state
                .install_seed(
                    snapshot(),
                    salp_lsp::Languages::bundled(),
                    Default::default(),
                    1,
                )
                .unwrap();
            match state.server.startup_diagnostics() {
                StartupDiagnostics::Off => assert_eq!(inputs, "inputs"),
                StartupDiagnostics::Collecting { .. } => assert_eq!(inputs, "changed"),
                phase => panic!("unexpected phase {phase:?}"),
            }
        }
    }

    #[test]
    fn acquisition_keys_do_not_hold_closed_script_text() {
        let mut state = seeded("BP/a.json");
        let path = "BP/scripts/main.ts";
        let uri = "file:///salp/test/BP/scripts/main.ts";
        state
            .set_snapshot(test_snapshot(
                "file:///salp/test",
                &[(path, "import 'test';")],
            ))
            .unwrap();
        enable_diagnostics(&mut state);
        state
            .send_batch(vec![serde_json::json!({
            "jsonrpc":"2.0","method":"textDocument/didOpen",
            "params":{"textDocument":{"uri":uri,"languageId":"typescript","version":1,
                "text":"import 'test'; const unsaved = 1;"}}})])
            .unwrap();
        state.capture_type_sources().unwrap();
        state.send_batch(vec![serde_json::json!({
            "jsonrpc":"2.0","method":"textDocument/didClose","params":{"textDocument":{"uri":uri}}
        })]).unwrap();
        assert!(state.type_inputs_current());
        let (source, key) = &state.types.current_keys().unwrap()[path];
        assert!(source.is_none());
        assert!(key.is_some());
    }

    #[test]
    fn unsaved_text_during_the_seed_keeps_the_first_diagnostics_sweep() {
        for (text, skipped) in [("{}", true), ("{", false)] {
            let (project, captured) = two_files();
            let mut state = LspSessionState::new(
                Dispatcher::with_workspace(project.clone()).unwrap(),
                project.root_uri.clone(),
            );
            state.seed_cached_startup_diagnostics(captured.clone(), true);
            state.set_seed_snapshot_meta(&project, captured);
            enable_diagnostics(&mut state);
            state
                .send_batch(vec![serde_json::json!({
                    "jsonrpc": "2.0", "method": "textDocument/didOpen",
                    "params": {"textDocument": {
                        "uri": "file:///salp/test/BP/a.json", "languageId": "json",
                        "version": 1, "text": text
                    }}
                })])
                .unwrap();
            state
                .install_seed(
                    project,
                    salp_lsp::Languages::bundled(),
                    Default::default(),
                    1,
                )
                .unwrap();
            assert!(matches!(
                state.server.startup_diagnostics(),
                StartupDiagnostics::Off
            ));
            let closed = settle(&mut state).iter().any(|message| {
                message["method"] == "textDocument/publishDiagnostics"
                    && message["params"]["uri"] == "file:///salp/test/BP/b.json"
            });
            assert_eq!(closed, !skipped, "{text}");
        }
    }

    #[test]
    fn an_edit_before_initialize_keeps_the_first_diagnostics_sweep() {
        let mut state = seeded("BP/a.json");
        state
            .apply_file_change(WorkspaceFileChangeDto {
                path: "BP/a.json".into(),
                source: Some("{".into()),
                revision: None,
            })
            .unwrap();
        enable_diagnostics(&mut state);
        assert!(state.server.workspace_diagnostics_enabled());
        assert!(matches!(
            state.server.startup_diagnostics(),
            StartupDiagnostics::Off
        ));
        assert!(
            state.server.has_deferred_work(),
            "dirty files skipped diagnostics"
        );
    }

    #[test]
    fn replacing_the_workspace_discards_the_seed_stamps() {
        let mut state = seeded("BP/old.json");
        assert!(matches!(
            state.server.startup_diagnostics(),
            StartupDiagnostics::Collecting { .. }
        ));
        let mut replacement = snapshot();
        replacement.files[0].source = "{".into();
        state.set_snapshot(replacement).unwrap();
        assert!(matches!(
            state.server.startup_diagnostics(),
            StartupDiagnostics::Off
        ));
    }
}
