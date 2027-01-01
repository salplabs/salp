//! JSON-RPC dispatch, request lifecycle, and cancellation.

use std::borrow::Cow;
use std::collections::{BTreeMap, BTreeSet};
use std::time::Duration;

use serde::de::DeserializeOwned;
use serde::Serialize;
use serde_json::Value;
use web_time::Instant;

use crate::capabilities::initialize_result;
use crate::completion::{CompletionDefaults, ItemDefaults, ScriptCompletionOrigin};
use crate::outbound::{Encoding, Outbound};
use crate::rpc::decode;
use crate::rpc::{encoded_response, error_response, invalid_params, response, typed_response};
use crate::schedulers::{DiagnosticScheduler, SemanticScheduler, WorkspaceDiagnosticScheduler};
use crate::AnalysisError;
use salp_analysis::WorkspaceSnapshot;
use salp_analysis::{Analysis, CompletionOrigin, WorkspaceChanges};
use salp_workspace::workspace_snapshot::{SnapshotFileDiagnostics, WorkspaceStartupSnapshot};

pub(crate) const MAX_COMPLETION_RESOLVE_REQUESTS: usize = 128;

/// Work-done progress token for compiling extension guests.
pub(crate) const EXTENSION_PROGRESS_TOKEN: &str = "salp/extensions";

/// Server notification listing the extension languages the server reads.
pub const LANGUAGES_NOTIFICATION: &str = "salp/languages";

/// Server notification that the index took in a finished build of the project,
/// so answers about unused files may have changed without an edit.
pub const BUILT_NOTIFICATION: &str = "salp/built";

/// [`Dispatcher::extension_progress`] for a client that accepts progress
/// when `enabled`, usable while the dispatcher is borrowed.
pub fn extension_progress(enabled: bool, compiling: Option<&str>) -> Vec<Value> {
    if !enabled {
        return Vec::new();
    }
    let value = match compiling {
        Some(extension) => serde_json::json!({
            "kind": "begin",
            "title": format!("Compiling extension `{extension}`"),
            "message": "First use of this version; later loads are cached",
            "cancellable": false,
        }),
        None => serde_json::json!({ "kind": "end" }),
    };
    vec![serde_json::json!({
        "jsonrpc": "2.0",
        "method": "$/progress",
        "params": { "token": EXTENSION_PROGRESS_TOKEN, "value": value },
    })]
}

/// Work-done progress token for the initial workspace scan.
pub(crate) const INDEXING_PROGRESS_TOKEN: &str = "salp/indexing";

/// A step of the initial workspace scan, reported to the client as
/// work-done progress by [`Dispatcher::indexing_progress`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum IndexingProgress {
    Begin,
    Report {
        done: usize,
        total: usize,
    },
    /// `files` is `None` when the scan failed or was superseded.
    End {
        files: Option<usize>,
    },
}

/// Protocol driver over [`Analysis`]: request routing, background scheduling,
/// cancellation and the per-client state the protocol needs between requests.
#[derive(Debug)]
pub struct Dispatcher {
    background_wake: crate::BackgroundWake,
    pub(crate) analysis: Analysis,
    pub(crate) diagnostics: DiagnosticScheduler,
    pub(crate) semantic_tokens: SemanticScheduler,
    /// Diagnostics for closed project files, when the client asked for them.
    pub(crate) workspace_diagnostics: WorkspaceDiagnosticScheduler,
    /// The client accepts server-initiated `$/progress` notifications.
    pub(crate) work_done_progress: bool,
    /// The initialize request was answered, so notifications may be sent.
    initialized: bool,
    /// The finished builds the client knows of.
    reported_builds: u64,
    /// When a document was last opened or edited. Closed-file analysis yields
    /// to interactive work while the user is typing.
    pub(crate) last_edit: Option<Instant>,
    /// When background work was last polled; paces cooperative index warmup.
    last_poll: Option<Instant>,
    pub(crate) completion_defaults: CompletionDefaults,
    /// Completion requests whose items may still be resolved, by handle.
    pub(crate) completion_origins: BTreeMap<u64, (CompletionOrigin, ItemDefaults)>,
    pub(crate) next_completion_origin: u64,
    /// The same for scripts. These outlive edits: clients keep filtering one
    /// list while its word is typed, and resolve items of it afterwards.
    pub(crate) script_completions: BTreeMap<u64, ScriptCompletionOrigin>,
    /// Session-wide so closing or reopening a document cannot reuse an old result ID.
    pub(crate) next_token_result: u64,
    /// Prior full semantic-token data by document, for delta responses.
    pub(crate) semantic_token_results: BTreeMap<String, Vec<crate::semantic_tokens::TokenRevision>>,
    pub(crate) pending_responses: Vec<Value>,
    pub(crate) defer_diagnostics: bool,
    pub(crate) exiting: bool,
}

/// A document notification that changed the session. A close retains the
/// project spelling that was bound to the document before it disappeared.
#[derive(Debug)]
pub enum DocumentEvent {
    Opened(lsp_types::Uri),
    Changed(lsp_types::Uri),
    Saved(lsp_types::Uri),
    Closed(lsp_types::Uri, Option<String>),
}

impl Dispatcher {
    pub fn try_new() -> Result<Self, AnalysisError> {
        let wake = crate::BackgroundWake::default();
        Ok(Self {
            background_wake: wake.clone(),
            analysis: Analysis::try_new()?,
            diagnostics: DiagnosticScheduler::new(wake.clone()),
            semantic_tokens: SemanticScheduler::new(wake.clone()),
            workspace_diagnostics: WorkspaceDiagnosticScheduler::new(wake),
            work_done_progress: false,
            initialized: false,
            reported_builds: 0,
            last_edit: None,
            last_poll: None,
            completion_defaults: CompletionDefaults::default(),
            completion_origins: BTreeMap::new(),
            next_completion_origin: 0,
            script_completions: BTreeMap::new(),
            next_token_result: 0,
            semantic_token_results: BTreeMap::new(),
            pending_responses: Vec::new(),
            defer_diagnostics: false,
            exiting: false,
        })
    }

    /// Worker completions wake a host's deferred-analysis loop immediately.
    pub fn background_wake(&self) -> crate::BackgroundWake {
        self.background_wake.clone()
    }

    /// Create a language server pre-seeded with a host-loaded workspace snapshot.
    pub fn with_workspace(snapshot: WorkspaceSnapshot) -> Result<Self, AnalysisError> {
        let mut server = Self::try_new()?;
        server.set_workspace_snapshot(snapshot)?;
        Ok(server)
    }

    /// Replace the active workspace snapshot (project settings + pack files).
    ///
    /// Only project inputs are written here; the project index is derived lazily
    /// (and warmed by the diagnostics worker), never built twice.
    pub fn set_workspace_snapshot(
        &mut self,
        snapshot: WorkspaceSnapshot,
    ) -> Result<(), AnalysisError> {
        let previous = self.workspace_root_uri();
        self.analysis.install_project(snapshot)?;
        self.workspace_replaced(previous);
        Ok(())
    }

    /// Open a workspace with its configuration alone, before its files are
    /// read. [`Self::set_workspace_snapshot`] installs them.
    pub fn set_workspace_config(
        &mut self,
        snapshot: WorkspaceSnapshot,
    ) -> Result<(), AnalysisError> {
        let previous = self.workspace_root_uri();
        self.analysis.install_project_config(snapshot)?;
        self.workspace_replaced(previous);
        Ok(())
    }

    fn workspace_replaced(&mut self, previous: Option<String>) {
        if let Some(root) = previous.filter(|root| self.workspace_root_uri().as_ref() != Some(root))
        {
            self.workspace_diagnostics
                .clear_root(&root, &mut self.pending_responses);
        }
        for uri in self.analysis.open_documents().map(|(uri, _)| uri) {
            let cancelled = self.semantic_tokens.cancel_document(uri);
            self.pending_responses.extend(cancelled);
        }
        // A snapshot does not say which files changed; re-check them all.
        self.workspace_diagnostics.invalidate();
        self.project_changed();
    }

    /// Install extension languages loaded by the host. Open documents are
    /// detected again and re-checked. Returns the `salp/languages`
    /// notification that tells the client which files the server reads.
    /// Before the client initialized, the list goes out with the initialize
    /// response instead.
    pub fn set_languages(&mut self, languages: salp_analysis::Languages) -> Vec<Value> {
        if self.analysis.set_languages(languages) {
            for uri in self.analysis.open_documents().map(|(uri, _)| uri) {
                let cancelled = self.semantic_tokens.cancel_document(uri);
                self.pending_responses.extend(cancelled);
            }
            self.workspace_diagnostics.invalidate();
            self.project_changed();
        }
        if self.initialized {
            vec![self.languages_notification()]
        } else {
            Vec::new()
        }
    }

    /// The extension languages the server reads, for client editor routing.
    fn language_registrations(&self) -> Vec<Value> {
        self.analysis
            .languages()
            .iter()
            .map(|language| {
                let contribution = &language.contribution;
                serde_json::json!({
                    "id": contribution.id,
                    "extension": language.extension,
                    "extensions": contribution.extensions,
                    "lineComment": contribution.line_comment,
                    "lexer": contribution.lexer,
                    "completionTriggers": contribution.completion_triggers,
                    "indentation": contribution.indentation,
                })
            })
            .collect()
    }

    pub(crate) fn languages_notification(&self) -> Value {
        let languages = &self.analysis.languages();
        serde_json::json!({
            "jsonrpc": "2.0",
            "method": LANGUAGES_NOTIFICATION,
            "params": { "languages": self.language_registrations(), "errors": languages.errors() },
        })
    }

    /// The [`BUILT_NOTIFICATION`] of builds taken in since the last call.
    pub fn take_built_notification(&mut self) -> Option<Value> {
        let builds = self.analysis.finished_builds();
        if !self.initialized || builds == self.reported_builds {
            return None;
        }
        self.reported_builds = builds;
        Some(serde_json::json!({"jsonrpc": "2.0", "method": BUILT_NOTIFICATION}))
    }

    /// Report compiling an extension guest as work-done progress: `Some`
    /// begins with the extension's id, `None` ends.
    pub fn extension_progress(&self, compiling: Option<&str>) -> Vec<Value> {
        extension_progress(self.work_done_progress, compiling)
    }

    /// Whether the client accepts server-initiated `$/progress`.
    #[cfg(all(feature = "native", not(target_arch = "wasm32")))]
    pub(crate) fn reports_progress(&self) -> bool {
        self.work_done_progress
    }

    /// Apply a host file change. `revision` is the host's workspace revision
    /// for the change, when it has one.
    pub fn apply_workspace_file_change(
        &mut self,
        relative_path: &str,
        source: Option<&str>,
        revision: Option<u64>,
    ) {
        let source = source.map(|text| self.analysis.reuse_saved_text(relative_path, text));
        let mut changes = WorkspaceChanges::default();
        self.write_workspace_file(&mut changes, relative_path, source, revision);
        self.commit_workspace_changes(changes);
    }

    /// See [`Analysis::write_workspace_file`].
    pub fn write_workspace_file(
        &mut self,
        changes: &mut WorkspaceChanges,
        relative_path: &str,
        source: Option<salp_revision::Revision>,
        revision: Option<u64>,
    ) {
        self.analysis
            .write_workspace_file(changes, relative_path, source, revision);
    }

    /// See [`Analysis::write_workspace_binary`].
    pub fn write_workspace_binary(
        &mut self,
        changes: &mut WorkspaceChanges,
        relative_path: &str,
        bytes: Option<std::sync::Arc<[u8]>>,
        revision: Option<u64>,
    ) {
        self.analysis
            .write_workspace_binary(changes, relative_path, bytes, revision);
    }

    /// Publish a batch of writes: one file list, one project revision and
    /// one round of open-document diagnostics, however many files changed.
    pub fn commit_workspace_changes(&mut self, changes: WorkspaceChanges) {
        if let Some(files) = self.analysis.commit_workspace_changes(changes) {
            for path in &files {
                if let Some(uri) = self.analysis.project_file_uri(path) {
                    if !self.analysis.is_open(&uri) {
                        self.workspace_diagnostics.file_changed(path);
                    }
                }
            }
            self.project_changed();
        }
    }

    /// The retained analysis driven by this client's document and workspace updates.
    /// Service adapters borrow it inside the existing session actor.
    pub fn analysis(&self) -> &Analysis {
        &self.analysis
    }

    #[doc(hidden)]
    pub fn analysis_mut_for_test(&mut self) -> &mut Analysis {
        &mut self.analysis
    }

    /// See [`salp_analysis::Analysis::set_case_insensitive_paths`].
    pub fn set_case_insensitive_paths(&mut self, case_insensitive: bool) {
        self.analysis.set_case_insensitive_paths(case_insensitive);
    }

    /// Share JSON parses with the build engine of this workspace root.
    pub fn share_artifacts(
        &mut self,
        store: std::sync::Arc<salp_analysis::ArtifactStore>,
        editor: String,
    ) {
        self.analysis.share_artifacts(store, Some(editor));
    }

    /// See [`salp_analysis::Analysis::share_edits`].
    pub fn share_edits(&mut self) {
        self.analysis.share_edits();
    }

    /// Semantic project queries must include accepted, still-debounced editor
    /// overlays before capturing a revision or cross-file reference graph.
    pub fn commit_project_query_inputs(&mut self) {
        if self.analysis.commit_project_now() {
            self.project_changed();
        }
    }

    pub fn workspace_root_uri(&self) -> Option<String> {
        self.analysis.workspace_root_uri()
    }

    pub fn workspace_revision(&self) -> Option<u64> {
        self.analysis.workspace_revision()
    }

    /// Project files the linter's language rules cover with their current
    /// text, including unsaved editor overlays.
    pub fn lint_sources(&mut self) -> Vec<(String, salp_revision::Revision)> {
        if self.analysis.has_pending_project_changes() {
            self.commit_project_query_inputs();
        }
        self.analysis.lint_sources()
    }

    /// Captured script inputs, including open buffers and acquired declarations.
    pub fn typescript_sources(&mut self) -> Option<std::sync::Arc<salp_analysis::ScriptSources>> {
        if self.analysis.has_pending_project_changes() {
            self.commit_project_query_inputs();
        }
        self.analysis.typescript_sources()
    }

    /// See [`salp_analysis::ProjectDiagnostics::fingerprint`].
    pub fn lint_fingerprint(&self) -> Option<salp_analysis::SweepFingerprint> {
        self.analysis.project_sweep_fingerprint()
    }

    /// Prepare language diagnostics for `paths` against this session's
    /// snapshot. Pending editor overlays are committed first, so unsaved
    /// buffers are linted as the editor shows them.
    ///
    /// Preparing is cheap; run the returned jobs off the session's thread.
    /// A later edit to the session cancels queued jobs ([`salp_analysis::LintJobs::run`]
    /// returns `None`).
    pub fn prepare_lint(&mut self, paths: &[String]) -> salp_analysis::LintJobs {
        if self.analysis.has_pending_project_changes() {
            self.commit_project_query_inputs();
        }
        self.analysis.prepare_lint(paths)
    }

    /// Build the project index ahead of the first request that needs it.
    pub fn warm_project_index(&self) {
        let _ = self.analysis.project_index();
    }

    /// Project inputs changed: drop protocol state derived from the old
    /// project and re-run diagnostics for every open document. Completion
    /// handles stay: they name a document version, and every edit commits to
    /// the project while the menu it opened is still showing.
    pub(crate) fn project_changed(&mut self) {
        self.semantic_token_results.clear();
        self.reschedule_open_diagnostics();
        self.workspace_diagnostics.request_sweep();
    }

    /// Report workspace indexing as LSP work-done progress. Returns nothing
    /// when the client did not declare `window.workDoneProgress`.
    pub fn indexing_progress(&self, progress: IndexingProgress) -> Vec<Value> {
        if !self.work_done_progress {
            return Vec::new();
        }
        let value = match progress {
            IndexingProgress::Begin => serde_json::json!({
                "kind": "begin",
                "title": "Indexing project",
                "cancellable": false,
                "percentage": 0,
            }),
            IndexingProgress::Report { done, total } => {
                let percentage = (done.min(total) * 100).checked_div(total).unwrap_or(0);
                serde_json::json!({
                    "kind": "report",
                    "message": format!("{done}/{total} files"),
                    "percentage": percentage,
                })
            }
            IndexingProgress::End { files } => serde_json::json!({
                "kind": "end",
                "message": files.map(|files| format!("Indexed {files} files")),
            }),
        };
        vec![serde_json::json!({
            "jsonrpc": "2.0",
            "method": "$/progress",
            "params": { "token": INDEXING_PROGRESS_TOKEN, "value": value },
        })]
    }

    fn initialize(&mut self, id: Option<Value>, params: Value) -> Vec<Value> {
        self.completion_defaults = CompletionDefaults::from_initialize(&params);
        self.work_done_progress = params
            .pointer("/capabilities/window/workDoneProgress")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        if params
            .pointer("/initializationOptions/workspaceDiagnostics")
            .and_then(Value::as_bool)
            .unwrap_or(false)
        {
            self.workspace_diagnostics.enable();
        }
        self.initialized = true;
        let mut result = initialize_result();
        result.capabilities.experimental = Some(serde_json::json!({
            "salpLanguages": self.language_registrations(),
        }));
        let mut messages = typed_response(id, result);
        // Server notifications may only follow the initialize response.
        messages.push(self.languages_notification());
        messages
    }

    /// Enable closed-file diagnostics with an explicit worker-pool size.
    ///
    /// Used by throughput benches to compare a serial worker against a small
    /// native pool. Ordinary clients go through `initialize`.
    pub fn enable_workspace_diagnostics(&mut self, workers: usize) {
        self.workspace_diagnostics.enable_with_workers(workers);
    }

    /// Number of native threads in the closed-file diagnostic pool.
    pub fn workspace_diagnostic_workers(&self) -> usize {
        self.workspace_diagnostics.worker_count()
    }

    /// True when closed-file workspace diagnostics were enabled by `initialize`.
    pub fn workspace_diagnostics_enabled(&self) -> bool {
        self.workspace_diagnostics.enabled()
    }

    /// Whether the client finished `initialize` without enabling workspace
    /// diagnostics.
    pub fn workspace_diagnostics_declined(&self) -> bool {
        self.initialized && !self.workspace_diagnostics.enabled()
    }

    /// Hydrate closed-file diagnostics immediately from a persisted startup snapshot.
    pub fn seed_cached_workspace_diagnostics(
        &mut self,
        entries: Vec<SnapshotFileDiagnostics>,
    ) -> Vec<Outbound> {
        self.workspace_diagnostics.seed_cached_diagnostics(entries)
    }

    /// Skip the first sweep if the saved diagnostics were verified. Call this
    /// after both `initialize` and the seed.
    pub fn skip_verified_sweep(&mut self) {
        self.workspace_diagnostics.skip_verified_sweep();
    }

    /// The startup state of workspace diagnostics, which the session and the
    /// scheduler share.
    pub fn startup_diagnostics(&self) -> &crate::StartupDiagnostics {
        &self.workspace_diagnostics.startup
    }

    /// Set the startup state. If a snapshot was being collected, its encoded
    /// notifications are dropped.
    pub fn set_startup_diagnostics(&mut self, next: crate::StartupDiagnostics) {
        self.workspace_diagnostics.set_startup(next);
    }

    /// The startup snapshot to save, without the files in `open`. Returns
    /// `None` if no new one is ready.
    pub fn take_startup_snapshot(
        &mut self,
        open: BTreeSet<String>,
    ) -> Option<WorkspaceStartupSnapshot> {
        // After a failed check, a file without a result would look free of problems.
        self.workspace_diagnostics.swept_inputs()?;
        self.workspace_diagnostics.take_startup_snapshot(open)
    }

    pub(crate) fn reschedule_open_diagnostics(&mut self) {
        let now = Instant::now();
        let resume = self.typing_pause();
        for (uri, version) in self.analysis.open_documents() {
            self.diagnostics.reschedule(uri, version, now, resume);
        }
    }

    /// When typing counts as paused, or now when nobody typed.
    fn typing_pause(&self) -> Instant {
        self.last_edit.map_or_else(Instant::now, |edit| {
            edit + crate::schedulers::WORKSPACE_DIAGNOSTICS_IDLE
        })
    }

    /// Drop what resolves the items of earlier menus. An edit keeps it: a menu
    /// of properties is filtered while its name is typed, and other items are
    /// stale by their document version.
    pub(crate) fn forget_completions(&mut self, uri: &str) {
        self.completion_origins
            .retain(|_, (origin, _)| origin.uri != uri);
    }

    /// Drop all protocol state for a closed document.
    pub(crate) fn forget_document(&mut self, uri: &str) {
        self.forget_completions(uri);
        self.script_completions
            .retain(|_, origin| origin.uri != uri);
        self.semantic_token_results.remove(uri);
    }

    pub(crate) fn next_completion_handle(&mut self) -> u64 {
        self.next_completion_origin = self.next_completion_origin.wrapping_add(1);
        self.next_completion_origin
    }

    /// Remember a completion request so its items can be resolved later.
    pub(crate) fn remember_completion(
        &mut self,
        origin: CompletionOrigin,
        defaults: ItemDefaults,
    ) -> u64 {
        let handle = self.next_completion_handle();
        self.completion_origins.insert(handle, (origin, defaults));
        while self.completion_origins.len() > MAX_COMPLETION_RESOLVE_REQUESTS {
            self.completion_origins.pop_first();
        }
        handle
    }

    pub fn handle(&mut self, message: Value) -> Vec<Value> {
        self.defer_diagnostics = false;
        values_of(self.dispatch_with(message, Encoding::Value).0)
    }

    /// [`Self::handle_deferred`] for transports that write JSON as it is:
    /// typed results serialize straight to their body, without a `Value` tree.
    pub fn handle_deferred_encoded(&mut self, message: Value) -> Vec<Outbound> {
        self.deferred(message, Encoding::Json).0
    }

    /// Dispatch one decoded JSON-RPC payload using the deferred stdio path:
    /// keep text-change handling lightweight and schedule background analysis.
    pub fn handle_deferred(&mut self, message: Value) -> Vec<Value> {
        values_of(self.deferred(message, Encoding::Value).0)
    }

    pub(crate) fn deferred(
        &mut self,
        message: Value,
        encoding: Encoding,
    ) -> (Vec<Outbound>, Option<DocumentEvent>) {
        let method = message.get("method").and_then(Value::as_str);
        let defer = method.is_some_and(|method| {
            matches!(
                method,
                "textDocument/didOpen" | "textDocument/didChange" | "textDocument/didSave"
            )
        });
        self.defer_diagnostics = if cfg!(target_arch = "wasm32") {
            defer
        } else {
            true
        };
        let responses = self.dispatch_with(message, encoding);
        self.defer_diagnostics = false;
        responses
    }

    /// Poll due diagnostic and semantic-token jobs. A forced poll drains the
    /// diagnostic/semantic debounce window immediately (useful for tests and
    /// idle flushes). Project overlays retain their own debounce window even
    /// when force is used to drain already-queued analysis.
    pub fn poll_diagnostics(&mut self, force: bool) -> Vec<Value> {
        self.poll_diagnostics_with_budget(force, None)
    }

    /// Poll with a wall-clock budget so one host poll cannot monopolize the
    /// worker thread while an interactive request (completion, hover) waits in
    /// the mailbox. `None` means unlimited; embedded hosts routinely pass a
    /// few milliseconds.
    pub fn poll_diagnostics_with_budget(
        &mut self,
        force: bool,
        budget: Option<Duration>,
    ) -> Vec<Value> {
        self.poll_with_encoding(force, budget, Encoding::Value)
            .into_iter()
            .map(Outbound::into_value)
            .collect()
    }

    /// [`Self::poll_diagnostics_with_budget`] for transports that write JSON:
    /// diagnostic notifications arrive already encoded, straight from findings.
    pub fn poll_encoded_diagnostics_with_budget(
        &mut self,
        force: bool,
        budget: Option<Duration>,
    ) -> Vec<Outbound> {
        self.poll_with_encoding(force, budget, Encoding::Json)
    }

    fn poll_with_encoding(
        &mut self,
        force: bool,
        budget: Option<Duration>,
        encoding: Encoding,
    ) -> Vec<Outbound> {
        let started = Instant::now();
        self.last_poll = Some(started);
        let deadline = budget.and_then(|budget| started.checked_add(budget));
        let project_update_pending = self.analysis.has_pending_project_changes();
        let project_changed = self.analysis.commit_project();
        if project_changed {
            self.project_changed();
        }
        // Do not let a forced diagnostic poll publish against the previous
        // project view just before its debounced commit. Once the overlay is
        // committed, force the newly scheduled diagnostic job immediately.
        let diagnostic_force = project_changed || (force && !project_update_pending);
        // Pending overlays prevent new diagnostics against the previous index.
        // Completed results (including semantic requests) are always collected,
        // even when project work consumed this poll's entire dispatch budget.
        let mut dispatch_diagnostics = !self.analysis.has_pending_project_changes();
        // Diagnostics read the whole project index and would build what is
        // left of it in one pass. Warm it in steps first, so requests that
        // arrive meanwhile wait at most one step. Requested semantic tokens
        // keep priority.
        if dispatch_diagnostics && self.analysis.has_index_warmup() {
            if !self.semantic_tokens.has_work() {
                self.analysis.warm_index(deadline);
            }
            dispatch_diagnostics = !self.analysis.has_index_warmup();
        }
        let mut responses = std::mem::take(&mut self.pending_responses)
            .into_iter()
            .map(Outbound::value)
            .collect::<Vec<_>>();
        // Give requested highlighting the first dispatch slot before background
        // diagnostics can spend the turn's budget. Keep delivery order below.
        let resume = self.typing_pause();
        let (errors, completed) = self.semantic_tokens.poll(&self.analysis, force, deadline);
        responses.extend(self.diagnostics.poll(
            &self.analysis,
            diagnostic_force,
            dispatch_diagnostics,
            deadline,
            resume,
            encoding,
        ));
        // Closed files only get the budget open documents left over, and
        // only once typing has paused.
        let typing = Instant::now() < resume;
        if typing
            && dispatch_diagnostics
            && !self.diagnostics.has_work()
            && !self.semantic_tokens.has_work()
            && !force
        {
            self.workspace_diagnostics
                .finish_unchanged_edit(&self.analysis, deadline);
        }
        let dispatch_workspace =
            dispatch_diagnostics && !self.diagnostics.has_pending() && (force || !typing);
        responses.extend(self.workspace_diagnostics.poll(
            &self.analysis,
            force,
            dispatch_workspace,
            deadline,
            encoding,
        ));
        responses.extend(errors.into_iter().map(Outbound::value));
        for done in completed {
            responses.extend(self.finish_semantic_tokens(done, encoding));
        }
        responses
    }

    /// How long a host may wait before its next poll can make progress.
    /// `None` means only new input or a worker completion (signalled through
    /// [`Self::background_wake`]) can; `Some(ZERO)` means poll right away.
    /// Hosts sleep for this instead of polling on a fixed interval, so a
    /// debounced result is delivered when it is due, not on the next tick.
    pub fn until_next_wake(&self) -> Option<Duration> {
        let now = Instant::now();
        if !self.pending_responses.is_empty() {
            return Some(Duration::ZERO);
        }
        // Warmup advances in budgeted steps; keep the previous fixed pace.
        let warmup = self.analysis.has_index_warmup().then(|| {
            self.last_poll.map_or(now, |polled| {
                polled + crate::schedulers::WARMUP_STEP_INTERVAL
            })
        });
        let commit = self.analysis.next_project_commit();
        // Diagnostics start only once pending overlays are committed and the
        // index is warm; a due document must not make hosts spin before then.
        let gate = commit.into_iter().chain(warmup).max();
        let diagnostics = self
            .diagnostics
            .next_due()
            .map(|due| gate.map_or(due, |gate| due.max(gate)));
        // Closed-file work also waits for typing to pause and for open
        // documents to start, whose own deadlines are reported above.
        let resume = [Some(self.typing_pause()), gate, diagnostics]
            .into_iter()
            .flatten()
            .fold(now, Instant::max);
        let wake = [
            warmup,
            commit,
            diagnostics,
            self.semantic_tokens.next_due(),
            // While another open file waits for a busy worker, only that
            // worker can unblock the workspace queue. Its result wakes us.
            if diagnostics.is_none() && self.diagnostics.has_pending() {
                None
            } else {
                self.workspace_diagnostics.next_due(resume)
            },
        ]
        .into_iter()
        .flatten()
        .min()?;
        Some(wake.saturating_duration_since(now))
    }

    /// True while debounce queues or background workers still have work that a
    /// later `poll_diagnostics` must collect (embedded hosts need this).
    pub fn has_deferred_work(&self) -> bool {
        !self.pending_responses.is_empty()
            || self.analysis.has_pending_project_changes()
            || self.diagnostics.has_work()
            || self.semantic_tokens.has_work()
            || self.workspace_diagnostics.has_work()
            || self.analysis.has_index_warmup()
    }

    pub(crate) fn dispatch_with(
        &mut self,
        message: Value,
        encoding: Encoding,
    ) -> (Vec<Outbound>, Option<DocumentEvent>) {
        let Value::Object(mut message) = message else {
            return (Vec::new(), None);
        };
        let Some(Value::String(method)) = message.remove("method") else {
            return (Vec::new(), None);
        };
        // Take ownership of document text instead of deep-cloning the entire
        // params tree on every open/change and completion request.
        let id = message.remove("id");
        let mut params = message.remove("params").unwrap_or(Value::Null);
        if method == "$/cancelRequest" {
            if let Some(cancelled_id) = params.get("id") {
                // Synchronous requests have already completed by the time a
                // cancellation can arrive. Unknown IDs must not become
                // tombstones that accumulate or cancel a later reused ID.
                return (outbound(self.semantic_tokens.cancel(cancelled_id)), None);
            }
            return (Vec::new(), None);
        }
        if method == "completionItem/resolve" {
            self.expand_script_item(&mut params);
        }
        if method.starts_with("textDocument/") {
            if let Some(Value::String(uri)) = params.pointer_mut("/textDocument/uri") {
                if let Cow::Owned(encoded) = escape_non_ascii_uri(uri) {
                    *uri = encoded;
                }
            }
        }
        if let Some(result) = self.analysis.typescript_request(&method, &params) {
            return (
                outbound(match result {
                    Ok(mut result) => {
                        if method == "textDocument/completion" {
                            self.compact_script_items(&mut result);
                        }
                        response(id, result)
                    }
                    Err(message) => error_response(id, -32603, &message),
                }),
                None,
            );
        }
        let replies = match method.as_str() {
            "initialize" => outbound(self.initialize(id, params)),
            "initialized" | "workspace/didChangeConfiguration" => Vec::new(),
            "shutdown" => outbound(response(id, Value::Null)),
            "exit" => {
                self.exiting = true;
                Vec::new()
            }
            "textDocument/didOpen" => return notify(params, |p| self.did_open(p)),
            "textDocument/didChange" => return notify(params, |p| self.did_change(p)),
            "textDocument/didSave" => return notify(params, |p| self.did_save(p)),
            // Hosts feed captured changes through apply_workspace_file_change.
            "workspace/didChangeWatchedFiles" => Vec::new(),
            "textDocument/didClose" => return notify(params, |p| self.did_close(p)),
            "textDocument/completion" => match decode(params) {
                Ok(params) => self.completion(params).response(id, encoding),
                Err(_) => outbound(invalid_params(id)),
            },
            "completionItem/resolve" => {
                let text = params.get_mut("textEditText").map(Value::take);
                reply(id, params, encoding, |p| self.resolve_completion(p, text))
            }
            "textDocument/hover" => reply(id, params, encoding, |p| self.analysis.hover(p)),
            "textDocument/signatureHelp" => {
                reply(id, params, encoding, |p| self.analysis.signature_help(p))
            }
            "textDocument/definition" => {
                reply(id, params, encoding, |p| self.analysis.definition(p))
            }
            "textDocument/codeLens" => {
                reply(id, params, encoding, |p: lsp_types::CodeLensParams| {
                    self.analysis.lens_places(p.text_document.uri.as_str())
                })
            }
            "salp/lensReferences" => {
                reply(id, params, encoding, |p| self.analysis.lens_references(p))
            }
            "salp/codeLensCounts" => {
                reply(id, params, encoding, |p: salp_analysis::LensRequest| {
                    self.analysis.lens_counts(&p)
                })
            }
            "textDocument/selectionRange" => {
                reply(id, params, encoding, |p| self.analysis.selection_ranges(p))
            }
            "textDocument/documentHighlight" => reply(id, params, encoding, |p| {
                self.analysis.document_highlights(p)
            }),
            "textDocument/linkedEditingRange" => {
                reply(id, params, encoding, |p| self.analysis.linked_ranges(p))
            }
            "textDocument/references" => {
                reply(id, params, encoding, |p| self.analysis.references(p))
            }
            "textDocument/prepareCallHierarchy" => reply(id, params, encoding, |p| {
                self.analysis.prepare_call_hierarchy(p)
            }),
            "callHierarchy/incomingCalls" => {
                reply(id, params, encoding, |p| self.analysis.incoming_calls(p))
            }
            "callHierarchy/outgoingCalls" => {
                reply(id, params, encoding, |p| self.analysis.outgoing_calls(p))
            }
            "textDocument/prepareRename" => {
                reply(id, params, encoding, |p| self.analysis.prepare_rename(p))
            }
            "textDocument/rename" => reply(id, params, encoding, |p| {
                self.analysis.with_sources(self.analysis.rename(p))
            }),
            "workspace/willRenameFiles" => reply(id, params, encoding, |p| {
                self.analysis
                    .with_sources(self.analysis.will_rename_files(p))
            }),
            "textDocument/semanticTokens/full" => outbound(with_params(id, params, |id, p| {
                self.semantic_tokens(id, p, None)
            })),
            "textDocument/semanticTokens/full/delta" => {
                outbound(with_params(id, params, |id, p| {
                    self.semantic_tokens_delta(id, p)
                }))
            }
            "textDocument/semanticTokens/range" => outbound(with_params(id, params, |id, p| {
                self.semantic_tokens_range(id, p)
            })),
            "textDocument/documentSymbol" => {
                reply(id, params, encoding, |p| self.analysis.document_symbols(p))
            }
            "textDocument/foldingRange" => {
                reply(id, params, encoding, |p| self.analysis.folding_ranges(p))
            }
            "textDocument/formatting" => {
                reply(id, params, encoding, |p| self.analysis.format_document(p))
            }
            "textDocument/rangeFormatting" => {
                reply(id, params, encoding, |p| self.analysis.format_range(p))
            }
            "textDocument/documentLink" => {
                reply(id, params, encoding, |p| self.analysis.document_links(p))
            }
            "textDocument/codeAction" => {
                reply(id, params, encoding, |p| self.analysis.code_actions(p))
            }
            "workspace/symbol" => {
                reply(id, params, encoding, |p| self.analysis.workspace_symbols(p))
            }
            "textDocument/inlayHint" => {
                reply(id, params, encoding, |p| self.analysis.inlay_hints(p))
            }
            "textDocument/documentColor" => {
                reply(id, params, encoding, |p| self.analysis.document_colors(p))
            }
            "textDocument/colorPresentation" => reply(id, params, encoding, |p| {
                self.analysis.color_presentations(p)
            }),
            _ if id.is_some() => outbound(error_response(id, -32601, "method not found")),
            _ => Vec::new(),
        };
        (replies, None)
    }

    #[cfg(all(feature = "native", not(target_arch = "wasm32")))]
    pub(crate) fn exiting(&self) -> bool {
        self.exiting
    }
}

/// Decode request params and serialize the handler's typed result.
fn reply<P: DeserializeOwned, R: Serialize>(
    id: Option<Value>,
    params: Value,
    encoding: Encoding,
    handler: impl FnOnce(P) -> R,
) -> Vec<Outbound> {
    match decode::<P>(params) {
        Ok(params) => encoded_response(id, &handler(params), encoding),
        Err(_) => outbound(invalid_params(id)),
    }
}

fn outbound(values: Vec<Value>) -> Vec<Outbound> {
    values.into_iter().map(Outbound::value).collect()
}

fn values_of(messages: Vec<Outbound>) -> Vec<Value> {
    messages.into_iter().map(Outbound::into_value).collect()
}

/// For handlers that produce their own (possibly deferred) responses.
fn with_params<P: DeserializeOwned>(
    id: Option<Value>,
    params: Value,
    handler: impl FnOnce(Option<Value>, P) -> Vec<Value>,
) -> Vec<Value> {
    match decode::<P>(params) {
        Ok(params) => handler(id, params),
        Err(_) => invalid_params(id),
    }
}

/// Notifications ignore malformed params; the result is outgoing notifications.
fn notify<P: DeserializeOwned>(
    params: Value,
    handler: impl FnOnce(P) -> (Vec<Value>, Option<DocumentEvent>),
) -> (Vec<Outbound>, Option<DocumentEvent>) {
    let (responses, event) = decode::<P>(params).map(handler).unwrap_or_default();
    (outbound(responses), event)
}

/// Escape raw UTF-8 bytes before decoding a typed LSP document URI.
/// Delimiters and existing escapes retain their spelling.
pub(crate) fn escape_non_ascii_uri(uri: &str) -> Cow<'_, str> {
    use std::fmt::Write;
    if uri.is_ascii() {
        return Cow::Borrowed(uri);
    }
    let mut encoded = String::with_capacity(uri.len());
    for byte in uri.bytes() {
        if byte.is_ascii() {
            encoded.push(char::from(byte));
        } else {
            write!(encoded, "%{byte:02X}").unwrap();
        }
    }
    Cow::Owned(encoded)
}
