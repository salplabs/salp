//! Background analysis: debounced diagnostics and semantic-token requests.
//!
//! Jobs run on a [`Worker`]: a thread on native hosts and inline at submit
//! time on WASM, which has no threads. Debouncing and cancellation are shared
//! by both.
//!
//! Jobs read snapshots, so no edit waits for them. A write stops those it
//! outdates instead, through their [`JobStop`]. A stopped job comes back
//! without a result, and its scheduler starts it again.

use std::collections::BTreeSet;
use std::panic::{catch_unwind, AssertUnwindSafe};
#[cfg(not(target_arch = "wasm32"))]
use std::sync::mpsc::{channel, Receiver, Sender};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use crate::outbound::{Encoding, Outbound};
use crate::rpc::error_response;
use crate::slots::{Slot, SlotId, Slots};
use crate::BackgroundWake;
use lsp_types::Range;
use salp_analysis::{
    run_diagnostics, run_index, run_semantic_tokens, Analysis, DiagnosticJob, DiagnosticResult,
    IndexJob, IndexResult, JobStop, PublishDiagnostics, SemanticJob, SemanticResult, SweepInputs,
};
use salp_workspace::workspace_snapshot::{SnapshotFileDiagnostics, WorkspaceStartupSnapshot};
use serde_json::Value;
use web_time::Instant;

/// Native hosts analyze on a worker thread, so diagnostics can follow an edit
/// quickly. WASM analyzes on the request thread: a pass over a large file
/// takes tens of milliseconds, and a completion request arriving meanwhile
/// waits for it. Waiting for a pause in typing keeps those passes out of the
/// way of the completion requests that follow each keystroke.
#[cfg(not(target_arch = "wasm32"))]
pub(crate) const DIAGNOSTIC_DEBOUNCE: Duration = Duration::from_millis(40);
#[cfg(target_arch = "wasm32")]
pub(crate) const DIAGNOSTIC_DEBOUNCE: Duration = Duration::from_millis(150);
/// Cooperative index warmup takes one budgeted step per this interval.
pub(crate) const WARMUP_STEP_INTERVAL: Duration = Duration::from_millis(10);
/// Closed-file analysis waits until editing has paused this long.
pub(crate) const WORKSPACE_DIAGNOSTICS_IDLE: Duration = Duration::from_millis(400);

/// The deadline limits starting new work, never delivery of completed work.
fn can_dispatch(deadline: Option<Instant>) -> bool {
    deadline.is_none_or(|deadline| Instant::now() < deadline)
}

/// Work for a [`Worker`].
pub(crate) trait Job: Send + 'static {
    /// Names the job, and tells it to stop.
    fn stop(&self) -> &JobStop;
}

impl Job for DiagnosticJob {
    fn stop(&self) -> &JobStop {
        self.stop()
    }
}

impl Job for IndexJob {
    fn stop(&self) -> &JobStop {
        self.stop()
    }
}

impl Job for SemanticJob {
    fn stop(&self) -> &JobStop {
        self.stop()
    }
}

/// A job that ended.
pub(crate) struct Finished<R> {
    /// The [`Job::stop`] of the job.
    stop: JobStop,
    /// `None` when the job panicked.
    result: Option<R>,
}

/// Runs jobs off the actor where the platform allows it.
pub(crate) struct Worker<J, R> {
    run: fn(J) -> R,
    #[cfg(not(target_arch = "wasm32"))]
    tasks: Sender<Task>,
    /// Jobs submitted and not collected yet. The actor keeps pending requests
    /// as IDs until a worker is free, so they hold no database view.
    outstanding: usize,
    done: Arc<Mutex<Vec<Finished<R>>>>,
}

/// Runs one job and stores its result.
#[cfg(not(target_arch = "wasm32"))]
type Task = Box<dyn FnOnce() + Send>;

/// The thread of a worker, until that is dropped.
#[cfg(not(target_arch = "wasm32"))]
fn work(tasks: Receiver<Task>, wake: BackgroundWake) {
    for task in tasks {
        task();
        wake.notify();
    }
}

impl<J, R> std::fmt::Debug for Worker<J, R> {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Worker").finish_non_exhaustive()
    }
}

impl<J: Job, R: Send + 'static> Worker<J, R> {
    pub(crate) fn spawn(name: &str, run: fn(J) -> R, wake: BackgroundWake) -> Self {
        #[cfg(target_arch = "wasm32")]
        let _ = (name, wake);
        #[cfg(not(target_arch = "wasm32"))]
        let (tasks, queue) = channel();
        #[cfg(not(target_arch = "wasm32"))]
        std::thread::Builder::new()
            .name(name.into())
            .spawn(move || work(queue, wake))
            .expect("failed to start LSP worker thread");
        Self {
            run,
            #[cfg(not(target_arch = "wasm32"))]
            tasks,
            outstanding: 0,
            done: Arc::default(),
        }
    }

    /// Without threads, a job has ended when [`Self::submit`] returns.
    fn available(&self) -> bool {
        cfg!(target_arch = "wasm32") || self.outstanding == 0
    }

    /// Start a job, on an [`Self::available`] worker right away.
    pub(crate) fn submit(&mut self, job: J) {
        let (run, done) = (self.run, Arc::clone(&self.done));
        let task = move || {
            let stop = job.stop().clone();
            // The panic hook has logged a panic already. The job owns all it
            // can leave half done.
            let result = catch_unwind(AssertUnwindSafe(|| run(job))).ok();
            done.lock().unwrap().push(Finished { stop, result });
        };
        self.outstanding += 1;
        #[cfg(target_arch = "wasm32")]
        task();
        #[cfg(not(target_arch = "wasm32"))]
        self.tasks
            .send(Box::new(task))
            .expect("the thread outlives its worker");
    }

    /// Jobs finished since the last call.
    pub(crate) fn completed(&mut self) -> Vec<Finished<R>> {
        let done = std::mem::take(&mut *self.done.lock().unwrap());
        self.outstanding -= done.len();
        done
    }

    #[cfg(test)]
    pub(crate) fn inject(&mut self, stop: JobStop, result: R) {
        self.outstanding += 1;
        let result = Some(result);
        self.done.lock().unwrap().push(Finished { stop, result });
    }
}

/// Parallel native workers for independent closed-file diagnostic jobs.
///
/// Open-document analysis stays on a single [`Worker`] so interactive edits
/// keep a predictable latency budget. Workspace sweeps fan out across a small
/// pool because each [`DiagnosticJob`] already owns an immutable database view.
pub(crate) struct WorkerPool<J, R> {
    workers: Vec<Worker<J, R>>,
}

impl<J, R> std::fmt::Debug for WorkerPool<J, R> {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("WorkerPool")
            .field("workers", &self.workers.len())
            .finish_non_exhaustive()
    }
}

impl<J: Job, R: Send + 'static> WorkerPool<J, R> {
    pub(crate) fn spawn(name: &str, run: fn(J) -> R, workers: usize, wake: BackgroundWake) -> Self {
        let workers = workers.max(1);
        Self {
            workers: (0..workers)
                .map(|index| Worker::spawn(&format!("{name}-{index}"), run, wake.clone()))
                .collect(),
        }
    }

    pub(crate) fn worker_count(&self) -> usize {
        self.workers.len()
    }

    fn available(&mut self) -> Option<&mut Worker<J, R>> {
        self.workers.iter_mut().find(|worker| worker.available())
    }

    pub(crate) fn completed(&mut self) -> Vec<Finished<R>> {
        let mut done = Vec::new();
        for worker in &mut self.workers {
            done.extend(worker.completed());
        }
        done
    }
}

/// Native hosts fan workspace diagnostics across a few threads; WASM stays at 1.
pub(crate) fn default_workspace_diag_workers() -> usize {
    #[cfg(target_arch = "wasm32")]
    {
        1
    }
    #[cfg(not(target_arch = "wasm32"))]
    {
        std::thread::available_parallelism()
            .map(|parallelism| parallelism.get().clamp(1, 4))
            .unwrap_or(2)
    }
}

/// An open document's diagnostic state.
#[derive(Debug, Default)]
struct OpenDocument {
    /// Version and due time while waiting for analysis.
    pending: Option<(i32, Instant)>,
    /// Version and stop of the job handed to the worker but not yet collected.
    in_flight: Option<(i32, JobStop)>,
    /// A write to another file stopped the last job. The next one waits for a
    /// pause in typing, or a long check would start over with every key.
    interrupted: bool,
}

impl OpenDocument {
    /// Forget the running job. Returns its version.
    fn cancel(&mut self) -> Option<i32> {
        let (version, stop) = self.in_flight.take()?;
        stop.cancel();
        Some(version)
    }
}

impl Slot for OpenDocument {
    fn is_idle(&self) -> bool {
        self.pending.is_none() && self.in_flight.is_none()
    }
}

/// Debounced per-document diagnostics, keyed by URI.
#[derive(Debug)]
pub(crate) struct DiagnosticScheduler {
    worker: Worker<DiagnosticJob, DiagnosticResult>,
    documents: Slots<OpenDocument>,
    #[cfg(test)]
    submitted: Vec<String>,
}

impl DiagnosticScheduler {
    pub(crate) fn new(wake: BackgroundWake) -> Self {
        Self {
            worker: Worker::spawn("salp-lsp-diagnostics", run_diagnostics, wake),
            documents: Slots::default(),
            #[cfg(test)]
            submitted: Vec::new(),
        }
    }

    /// Every tracked document is pending or in flight; idle ones are released.
    pub(crate) fn has_work(&self) -> bool {
        !self.worker.available() || !self.documents.is_empty()
    }

    /// When the earliest pending document becomes due. In-flight jobs wake
    /// the host through the worker, so they need no deadline.
    pub(crate) fn next_due(&self) -> Option<Instant> {
        if !self.worker.available() {
            return None;
        }
        self.documents
            .ids()
            .filter_map(|id| self.documents.get(id).pending.map(|(_, due)| due))
            .min()
    }

    /// When `uri`'s pending analysis is due, while its edits still settle.
    pub(crate) fn pending_due(&self, uri: &str) -> Option<Instant> {
        let id = self.documents.find(uri)?;
        self.documents.get(id).pending.map(|(_, due)| due)
    }

    /// Open documents still wait for analysis to start.
    pub(crate) fn has_pending(&self) -> bool {
        self.documents
            .ids()
            .any(|id| self.documents.get(id).pending.is_some())
    }

    /// Analyze a new version, in place of the one a job may still work on.
    pub(crate) fn schedule(&mut self, uri: String, version: i32) {
        self.schedule_after(uri, version, DIAGNOSTIC_DEBOUNCE);
    }

    /// Schedule diagnostics immediately without typing debounce (used on initial document open).
    pub(crate) fn schedule_immediate(&mut self, uri: String, version: i32) {
        self.schedule_after(uri, version, Duration::ZERO);
    }

    fn schedule_after(&mut self, uri: String, version: i32, delay: Duration) {
        let id = self.documents.intern(&uri);
        let document = self.documents.get_mut(id);
        document.cancel();
        document.interrupted = false;
        document.pending = Some((version, Instant::now() + delay));
    }

    /// The project changed around `uri`, whose text may be as it was. `resume`
    /// is when typing counts as paused.
    pub(crate) fn reschedule(&mut self, uri: &str, version: i32, due: Instant, resume: Instant) {
        let id = self.documents.intern(uri);
        let document = self.documents.get_mut(id);
        document.interrupted |= document.cancel() == Some(version);
        let due = if document.interrupted {
            due.max(resume)
        } else {
            due
        };
        document.pending = Some((version, due));
    }

    /// A closed document must not receive a late result, even if it is
    /// reopened at the same version.
    pub(crate) fn cancel_document(&mut self, uri: &str) {
        if let Some(id) = self.documents.find(uri) {
            let document = self.documents.get_mut(id);
            document.pending = None;
            document.cancel();
            self.documents.release(id);
        }
    }

    /// Start due jobs and publish finished ones. With `dispatch` false (a
    /// project update is still pending) finished results are kept for a later
    /// poll instead of being published against the previous project view.
    /// Checks that a write interrupted start again at `resume`.
    pub(crate) fn poll(
        &mut self,
        analysis: &Analysis,
        force: bool,
        dispatch: bool,
        deadline: Option<Instant>,
        resume: Instant,
        encoding: Encoding,
    ) -> Vec<Outbound> {
        let now = Instant::now();
        // Inline workers can finish a whole batch in this turn. Scan once.
        #[cfg(target_arch = "wasm32")]
        let mut due_ids = self
            .documents
            .ids()
            .filter(|&id| {
                self.documents
                    .get(id)
                    .pending
                    .is_some_and(|(_, due)| force || due <= now)
            })
            .collect::<Vec<_>>()
            .into_iter();
        while dispatch && self.worker.available() && can_dispatch(deadline) {
            #[cfg(target_arch = "wasm32")]
            let Some(id) = due_ids.next() else {
                break;
            };
            #[cfg(not(target_arch = "wasm32"))]
            // Oldest due first. A frequently edited early URI cannot starve
            // another document and a saturated turn allocates nothing.
            let Some(id) = self
                .documents
                .ids()
                .filter_map(|id| {
                    let (_, due) = self.documents.get(id).pending?;
                    (force || due <= now).then_some((due, id))
                })
                .min_by_key(|(due, _)| *due)
                .map(|(_, id)| id)
            else {
                break;
            };
            let Some((version, _)) = self.documents.get_mut(id).pending.take() else {
                continue;
            };
            let uri = self.documents.key(id);
            let job = analysis
                .document_version(uri)
                .filter(|&v| v == version)
                .and_then(|_| analysis.prepare_document_diagnostics(uri));
            let Some(job) = job else {
                self.documents.release(id);
                continue;
            };
            let stop = job.stop().clone();
            self.worker.submit(job);
            #[cfg(test)]
            self.submitted.push(self.documents.key(id).to_owned());
            self.documents.get_mut(id).in_flight = Some((version, stop));
        }
        if !dispatch {
            return Vec::new();
        }
        let mut responses = Vec::new();
        for finished in self.worker.completed() {
            // Only the job in flight for a document may publish, not one that
            // was cancelled, even when its version was opened again.
            let in_flight = |&id: &SlotId| {
                let in_flight = self.documents.get(id).in_flight.as_ref();
                in_flight.is_some_and(|(_, running)| running.is_same(&finished.stop))
            };
            let Some(id) = self.documents.ids().find(in_flight) else {
                continue;
            };
            let document = self.documents.get_mut(id);
            document.in_flight = None;
            // The next version gets another try.
            let Some(result) = finished.result else {
                self.documents.release(id);
                continue;
            };
            if analysis.document_version(&result.uri) != Some(result.version) {
                self.documents.release(id);
                continue;
            }
            if result.stop.is_set() {
                document.interrupted = true;
                document.pending = Some((result.version, now.max(resume)));
                continue;
            }
            self.documents.release(id);
            if let Some(diagnostics) = result.publish_diagnostics() {
                responses.push(encoding.publish(&result.uri, Some(result.version), &diagnostics));
            }
        }
        responses
    }

    #[cfg(test)]
    pub(crate) fn take_submitted(&mut self) -> Vec<String> {
        std::mem::take(&mut self.submitted)
    }

    #[cfg(test)]
    pub(crate) fn inject(&mut self, result: DiagnosticResult) {
        self.track_in_flight(&result.uri, result.version, result.stop.clone());
        self.worker.inject(result.stop.clone(), result);
    }

    #[cfg(test)]
    pub(crate) fn track_in_flight(&mut self, uri: &str, version: i32, stop: JobStop) {
        let id = self.documents.intern(uri);
        self.documents.get_mut(id).in_flight = Some((version, stop));
    }
}

/// Stop a job and forget it.
fn cancel(in_flight: &mut Option<JobStop>) {
    if let Some(stop) = in_flight.take() {
        stop.cancel();
    }
}

/// Wait for the project to settle before a workspace sweep starts...
pub(crate) const WORKSPACE_SWEEP_DEBOUNCE: Duration = Duration::from_millis(500);
/// ...but never postpone it longer than this while changes keep arriving.
const WORKSPACE_SWEEP_MAX_DELAY: Duration = Duration::from_secs(3);
/// After this wait the actor builds the index itself so a stalled worker
/// cannot block diagnostics indefinitely.
const WORKSPACE_INDEX_MAX_WAIT: Duration = Duration::from_secs(1);

/// Whether saved diagnostics can replace the first sweep, or the results of
/// that sweep are collected to save them for the next start. Encoded
/// notifications are only kept for the latter.
#[derive(Debug, Default)]
pub enum StartupDiagnostics {
    #[default]
    Off,
    /// The file stamps match the saved snapshot. The seed still has to compare
    /// the inputs and paths.
    AwaitingSeed { inputs: String, paths: Vec<String> },
    /// The seed matches the saved snapshot. The first sweep is skipped once the
    /// client enables workspace diagnostics.
    Verified,
    /// Results are collected until a snapshot with all files was returned.
    Collecting {
        snapshot: WorkspaceStartupSnapshot,
        /// Whether a snapshot without the open files was already returned.
        exported: bool,
    },
}

/// What the client shows for a closed file.
#[derive(Debug, Default)]
enum Published {
    /// Nothing, or an empty list.
    #[default]
    Nothing,
    /// The diagnostics of an editor that just closed the file. The next
    /// result replaces them, even when empty.
    Editor,
    /// Diagnostics from a saved snapshot, without a fingerprint to compare.
    /// Clearing them needs the URI that the client received.
    Cached {
        uri: String,
        json: Option<Box<[u8]>>,
    },
    /// The result of a check. Its fingerprint is enough to skip equal results
    /// later. Keeping the findings would also keep the source revisions they
    /// refer to in memory.
    Diagnostics {
        fingerprint: u64,
        snapshot: Option<(String, Box<[u8]>)>,
    },
}

impl Published {
    /// The URI to clear, which has to be the one the client received. In a
    /// saved snapshot, it can be written differently than the project's URI for
    /// this path.
    fn into_uri(self, project_uri: impl FnOnce() -> Option<String>) -> Option<String> {
        match self {
            Self::Nothing => None,
            Self::Cached { uri, .. }
            | Self::Diagnostics {
                snapshot: Some((uri, _)),
                ..
            } => Some(uri),
            Self::Editor | Self::Diagnostics { .. } => project_uri(),
        }
    }
}

/// A closed project file's diagnostic state.
#[derive(Debug, Default)]
struct ClosedFile {
    in_flight: Option<JobStop>,
    published: Published,
}

impl Slot for ClosedFile {
    fn is_idle(&self) -> bool {
        self.in_flight.is_none() && matches!(self.published, Published::Nothing)
    }
}

#[derive(Debug, Clone, Copy)]
struct PendingSweep {
    first: Instant,
    due: Instant,
    /// Compare inputs once after open documents finish, before the deadline.
    check_after_edit: bool,
}

#[derive(Debug, PartialEq, Eq)]
enum SweepScope {
    All,
    Scripts,
}

/// Files checked between sweeps can see different inputs. An undo can restore
/// the original inputs while leaving the results of those checks on screen.
#[derive(Debug)]
struct SweepBaseline {
    inputs: SweepInputs,
    compared: u64,
    scripts_changed: bool,
}

impl SweepBaseline {
    fn new(inputs: SweepInputs, revision: u64) -> Self {
        Self {
            inputs,
            compared: revision,
            scripts_changed: false,
        }
    }

    fn covers(&self, inputs: &SweepInputs) -> bool {
        !self.scripts_changed && self.inputs == *inputs
    }

    fn required(previous: Option<&Self>, inputs: Option<&SweepInputs>) -> Option<SweepScope> {
        match previous.zip(inputs) {
            Some((last, current)) if last.covers(current) => None,
            Some((last, current)) if last.inputs.same_bedrock_inputs(current) => {
                Some(SweepScope::Scripts)
            }
            _ => Some(SweepScope::All),
        }
    }
}

/// Diagnostics for project files that no editor has open, so clients can list
/// problems across the whole project. Disabled until the client opts in.
///
/// A file whose own text changed is analyzed again right away. A sweep over
/// every closed file runs only when the project's declarations or validation
/// settings change (see [`Analysis::sweep_inputs`]), since
/// that is how one file's edit changes another file's diagnostics; typing in
/// an open document usually leaves them unchanged. Jobs run on their own
/// worker after the open-document scheduler has had its turn. A project change
/// during a sweep does not restart it; another check follows once it drains.
/// Results publish only when a file's diagnostics changed, and files that
/// become clean, open or deleted are cleared.
///
/// Files are keyed by project-relative path, so a sweep plans from the
/// project's path-ordered file list without building a URI per file.
#[derive(Debug, Default)]
pub(crate) struct WorkspaceDiagnosticScheduler {
    pub(crate) startup: StartupDiagnostics,
    pub(crate) wake: BackgroundWake,
    worker: Option<WorkerPool<DiagnosticJob, DiagnosticResult>>,
    /// Closed files by path; the queued ones are left to analyze.
    files: Slots<ClosedFile>,
    /// Files whose job the workers hold; at most one per worker.
    in_flight: Vec<SlotId>,
    /// The last dispatch found all workers busy. Queued files then
    /// wait for a worker completion, which wakes the host, not a deadline.
    saturated: bool,
    sweep: Option<PendingSweep>,
    /// Builds a new revision's project index before a sweep reads it, so
    /// [`Analysis::sweep_inputs`] never folds every file on the actor.
    index: Option<Worker<IndexJob, IndexResult>>,
    /// Project revision of the index build in flight.
    indexing: Option<u64>,
    /// Latest project revision whose index is built.
    indexed: Option<u64>,
    /// When the due sweep started waiting for the index worker.
    index_wait: Option<Instant>,
    baseline: Option<SweepBaseline>,
    /// A sweep has started since the project was last replaced. Until then
    /// the project is already coherent and sweeps need no settle window.
    sweep_started: bool,
    #[cfg(test)]
    submitted: Vec<String>,
}

impl WorkspaceDiagnosticScheduler {
    pub(crate) fn new(wake: BackgroundWake) -> Self {
        Self {
            wake,
            ..Default::default()
        }
    }

    pub(crate) fn enable(&mut self) {
        self.enable_with_workers(default_workspace_diag_workers());
    }

    /// Start the closed-file worker pool with an explicit thread count.
    pub(crate) fn enable_with_workers(&mut self, workers: usize) {
        if self.worker.is_none() {
            self.worker = Some(WorkerPool::spawn(
                "salp-lsp-workspace-diagnostics",
                run_diagnostics,
                workers,
                self.wake.clone(),
            ));
            self.index = Some(Worker::spawn(
                "salp-lsp-workspace-index",
                run_index,
                self.wake.clone(),
            ));
            self.request_sweep();
        }
    }

    pub(crate) fn enabled(&self) -> bool {
        self.worker.is_some()
    }

    pub(crate) fn worker_count(&self) -> usize {
        self.worker
            .as_ref()
            .map(WorkerPool::worker_count)
            .unwrap_or(0)
    }

    pub(crate) fn has_work(&self) -> bool {
        self.enabled()
            && (self.sweep.is_some() || self.files.has_queued() || !self.in_flight.is_empty())
    }

    /// When a poll can next make progress, given when closed-file work may
    /// resume after typing (`resume`). Running jobs wake the host through
    /// their workers, so only debounce and wait deadlines are reported.
    pub(crate) fn next_due(&self, resume: Instant) -> Option<Instant> {
        if !self.enabled() {
            return None;
        }
        let queued = (self.files.has_queued() && !self.saturated).then_some(resume);
        let sweep = self
            .sweep
            .filter(|_| !self.files.has_queued() && self.in_flight.is_empty())
            .map(|sweep| sweep.due.max(resume));
        let due = queued.into_iter().chain(sweep).min()?;
        // Work waiting for the index worker goes on anyway once the wait
        // expires; the worker's completion wakes it sooner.
        let waited = self
            .index_wait
            .map(|since| since + WORKSPACE_INDEX_MAX_WAIT);
        Some(waited.map_or(due, |waited| due.max(waited)))
    }

    /// Relative paths can be reused by the new project. Clear the old
    /// publications before queued work can replace their URIs or fingerprints.
    pub(crate) fn clear_root(&mut self, root: &str, responses: &mut Vec<Value>) {
        self.cancel_jobs();
        self.startup = StartupDiagnostics::Off;
        let mut files = std::mem::take(&mut self.files);
        files.for_each_mut(|path, file| {
            let published = std::mem::take(&mut file.published);
            if let Some(uri) =
                published.into_uri(|| Some(salp_analysis::join_workspace_uri(root, path)))
            {
                responses.push(
                    Encoding::Value
                        .publish(&uri, None, &PublishDiagnostics::default())
                        .into_value(),
                );
            }
        });
    }

    /// Stop all jobs, and drop the results of those that finished.
    fn cancel_jobs(&mut self) {
        for id in self.in_flight.drain(..) {
            cancel(&mut self.files.get_mut(id).in_flight);
            self.files.release(id);
        }
        self.saturated = false;
    }

    /// Every file may have changed (a replaced workspace snapshot): the next
    /// sweep analyzes all closed files whatever its inputs compare as.
    pub(crate) fn invalidate(&mut self) {
        self.cancel_jobs();
        self.baseline = None;
        self.sweep_started = false;
        self.request_sweep();
    }

    /// Project inputs changed: sweep again once they settle.
    pub(crate) fn request_sweep(&mut self) {
        if !self.enabled() {
            return;
        }
        let now = Instant::now();
        let first = self.sweep.map_or(now, |sweep| sweep.first);
        // Complete snapshots and first enable already provide a coherent
        // project. Only subsequent edits need the settle window.
        let delay = if !self.sweep_started {
            Duration::ZERO
        } else {
            WORKSPACE_SWEEP_DEBOUNCE
        };
        let due = (now + delay).min(first + WORKSPACE_SWEEP_MAX_DELAY);
        // Script projects collect every importable path for the comparison.
        // Leave that work on the debounced sweep instead of the typing path.
        self.sweep = Some(PendingSweep {
            first,
            due,
            check_after_edit: self.swept_inputs().is_some_and(|s| !s.has_script_inputs()),
        });
    }

    #[cfg(test)]
    pub(crate) fn take_submitted(&mut self) -> Vec<String> {
        std::mem::take(&mut self.submitted)
    }

    pub(crate) fn swept_inputs(&self) -> Option<&SweepInputs> {
        self.baseline.as_ref().map(|last| &last.inputs)
    }

    /// Replace the pool with one that holds each job until an edit stops it.
    #[cfg(test)]
    pub(crate) fn hold_jobs(&mut self) {
        fn hold(job: DiagnosticJob) -> DiagnosticResult {
            let started = Instant::now();
            while !job.stop().is_set() && started.elapsed() < Duration::from_secs(10) {
                std::thread::sleep(Duration::from_millis(1));
            }
            run_diagnostics(job)
        }
        self.worker = Some(WorkerPool::spawn("held", hold, 2, self.wake.clone()));
    }

    /// Undo [`Self::hold_jobs`].
    #[cfg(test)]
    pub(crate) fn release_jobs(&mut self) {
        self.worker = None;
        self.enable();
    }

    #[cfg(test)]
    pub(crate) fn queued_and_in_flight(&self) -> (usize, usize) {
        (self.files.queued("").0, self.in_flight.len())
    }

    /// An edit can supersede an uncollected result. Retire its job before
    /// dispatch can replace the flag used to match that result.
    fn supersede(&mut self, id: SlotId) {
        let file = self.files.get_mut(id);
        if file.in_flight.is_some() {
            cancel(&mut file.in_flight);
            self.in_flight.retain(|&running| running != id);
        }
    }

    /// A project file's text changed on disk (or it was created or deleted).
    pub(crate) fn file_changed(&mut self, relative_path: &str) {
        if self.enabled() {
            if let Some(id) = self.files.queue(relative_path) {
                self.supersede(id);
            }
        }
    }

    /// An editor opened the file; its own diagnostics replace ours.
    pub(crate) fn document_opened(&mut self, relative_path: &str) {
        self.files.settle();
        let Some(id) = self.files.find(relative_path) else {
            return;
        };
        self.files.unqueue(id);
        self.in_flight.retain(|&running| running != id);
        let file = self.files.get_mut(id);
        cancel(&mut file.in_flight);
        file.published = Published::Nothing;
        self.files.release(id);
    }

    /// An editor closed the file; analyze its project version again.
    pub(crate) fn document_closed(&mut self, relative_path: &str) {
        if self.enabled() {
            let id = self.files.intern(relative_path);
            self.supersede(id);
            self.files.requeue(id);
            // The client still shows the editor's diagnostics.
            self.files.get_mut(id).published = Published::Editor;
        }
    }

    /// Forget what the client shows for `id`, and clear it there.
    fn clear(
        &mut self,
        id: SlotId,
        analysis: &Analysis,
        encoding: Encoding,
        responses: &mut Vec<Outbound>,
    ) {
        let file = self.files.get_mut(id);
        let published = std::mem::take(&mut file.published);
        if let Some(uri) = published.into_uri(|| analysis.project_file_uri(self.files.key(id))) {
            if !analysis.is_open(&uri) {
                responses.push(encoding.publish(&uri, None, &PublishDiagnostics::default()));
            }
        }
        self.files.release(id);
    }

    /// Body-only edits often leave no closed-file work. Check the same
    /// inputs as a full sweep after open diagnostics have warmed the index.
    /// Never start closed-file jobs here or consume their debounce window.
    pub(crate) fn finish_unchanged_edit(&mut self, analysis: &Analysis, deadline: Option<Instant>) {
        let Some(mut sweep) = self.sweep else { return };
        if !sweep.check_after_edit
            || self.files.has_queued()
            || !self.in_flight.is_empty()
            || !can_dispatch(deadline)
        {
            return;
        }
        let ready = self.index_ready(analysis, Instant::now());
        // A speculative build must not extend the next actual sweep deadline.
        self.index_wait = None;
        if ready {
            sweep.check_after_edit = false;
            self.sweep = Some(sweep);
            if self.indexed == Some(analysis.project_revision())
                && self.baseline.as_ref().is_some_and(|last| {
                    analysis
                        .sweep_inputs()
                        .is_some_and(|inputs| last.covers(&inputs))
                })
            {
                self.sweep = None;
            }
        }
    }

    /// `force` starts a requested sweep without waiting for its debounce.
    pub(crate) fn poll(
        &mut self,
        analysis: &Analysis,
        force: bool,
        dispatch: bool,
        deadline: Option<Instant>,
        encoding: Encoding,
    ) -> Vec<Outbound> {
        if !self.enabled() {
            return Vec::new();
        }
        let mut responses = Vec::new();
        let now = Instant::now();
        let sweep_due = self.sweep.is_some_and(|sweep| force || sweep.due <= now);
        if dispatch
            && sweep_due
            && !self.files.has_queued()
            && self.in_flight.is_empty()
            && self.index_ready(analysis, now)
        {
            self.sweep = None;
            self.index_wait = None;
            let inputs = analysis.sweep_inputs();
            let Some(scope) = SweepBaseline::required(self.baseline.as_ref(), inputs.as_ref())
            else {
                // Changed files were queued individually.
                self.collect(analysis, &mut responses, encoding);
                return responses;
            };
            self.baseline =
                inputs.map(|inputs| SweepBaseline::new(inputs, analysis.project_revision()));
            self.sweep_started = true;
            self.plan_sweep(analysis, scope, encoding, &mut responses);
        }
        if dispatch && self.compare_inputs(analysis, now) {
            self.dispatch(analysis, deadline, encoding, &mut responses);
        }
        self.collect(analysis, &mut responses, encoding);
        responses
    }

    /// Queued files are checked in the project as it is now. When that has
    /// other inputs than the last sweep, the next one has to check all files,
    /// even if an undo brings the old inputs back. `false` while the index for
    /// the comparison is being built, which those checks need as well.
    fn compare_inputs(&mut self, analysis: &Analysis, now: Instant) -> bool {
        let revision = analysis.project_revision();
        if !self.files.has_queued()
            || self
                .baseline
                .as_ref()
                .is_none_or(|last| last.compared == revision)
        {
            return true;
        }
        if !self.index_ready(analysis, now) {
            return false;
        }
        self.index_wait = None;
        if let Some(last) = &mut self.baseline {
            last.compared = revision;
            match SweepBaseline::required(Some(last), analysis.sweep_inputs().as_ref()) {
                None => {}
                Some(SweepScope::Scripts) => last.scripts_changed = true,
                Some(SweepScope::All) => self.baseline = None,
            }
        }
        true
    }

    /// Whether the sweep may plan: the current revision's project index is
    /// built, or the index worker had [`WORKSPACE_INDEX_MAX_WAIT`] to build
    /// it, or panicked on it. Otherwise the worker builds it, and a later poll plans.
    fn index_ready(&mut self, analysis: &Analysis, now: Instant) -> bool {
        let revision = analysis.project_revision();
        for attempt in 0..2 {
            let Some(index) = self.index.as_mut() else {
                return true;
            };
            let mut panicked = false;
            for finished in index.completed() {
                let Some(result) = finished.result else {
                    // An outdated build says nothing about this revision.
                    panicked |= !finished.stop.is_set();
                    self.indexing = None;
                    continue;
                };
                if self.indexing == Some(result.revision) {
                    self.indexing = None;
                }
                if result.complete {
                    self.indexed = self.indexed.max(Some(result.revision));
                }
            }
            if self.indexed == Some(revision) {
                return true;
            }
            if panicked {
                // Fold on the actor this time. The worker's thread survives,
                // so the next revision goes to it again.
                return true;
            }
            // A threadless worker builds at submit time; look once more.
            if attempt == 0 && self.indexing.is_none() {
                let Some(job) = analysis.prepare_index() else {
                    // Without a project there is no index to build.
                    return true;
                };
                index.submit(job);
                self.indexing = Some(revision);
            }
        }
        let waiting = *self.index_wait.get_or_insert(now);
        if now.saturating_duration_since(waiting) < WORKSPACE_INDEX_MAX_WAIT {
            return false;
        }
        // The next sweep submits a build of its own revision, even if this
        // one is still running.
        self.indexing = None;
        true
    }

    /// Clear files that were deleted (or opened) since they last published,
    /// then queue the affected language families in path order.
    fn plan_sweep(
        &mut self,
        analysis: &Analysis,
        scope: SweepScope,
        encoding: Encoding,
        responses: &mut Vec<Outbound>,
    ) {
        let closed = analysis.closed_project_files();
        // Both lists are in path order: one merge finds the stale files.
        let mut remaining = closed.iter().copied().peekable();
        let stale = self
            .files
            .ids()
            .filter(|&id| {
                let path = self.files.key(id);
                while remaining.next_if(|closed| *closed < path).is_some() {}
                remaining.peek().is_none_or(|closed| *closed != path)
                    && !matches!(self.files.get(id).published, Published::Nothing)
            })
            .collect::<Vec<_>>();
        for id in stale {
            self.clear(id, analysis, encoding, responses);
        }
        // Script diagnostics depend on imported JSON and compiler/package
        // inputs too. Preserve those updates without re-running unrelated
        // Bedrock validation when declarations and settings stayed equal.
        self.files.queue_sorted(
            closed.into_iter().filter(|path| {
                scope == SweepScope::All || salp_analysis::reads_script_inputs(path)
            }),
        );
    }

    fn dispatch(
        &mut self,
        analysis: &Analysis,
        deadline: Option<Instant>,
        encoding: Encoding,
        responses: &mut Vec<Outbound>,
    ) {
        self.saturated = false;
        while can_dispatch(deadline) {
            let workers = self.worker.as_mut().expect("enabled");
            let Some(worker) = workers.available() else {
                self.saturated = true;
                break;
            };
            let Some(id) = self.files.dequeue() else {
                break;
            };
            let Some(job) = analysis.prepare_project_file_diagnostics(self.files.key(id)) else {
                self.clear(id, analysis, encoding, responses);
                continue;
            };
            if analysis.is_open(job.uri()) {
                self.files.release(id);
                continue;
            }
            #[cfg(test)]
            let uri = job.uri().to_owned();
            let stop = job.stop().clone();
            worker.submit(job);
            #[cfg(test)]
            self.submitted.push(uri);
            self.files.get_mut(id).in_flight = Some(stop);
            self.in_flight.push(id);
        }
    }

    fn collect(&mut self, analysis: &Analysis, responses: &mut Vec<Outbound>, encoding: Encoding) {
        let completed = self.worker.as_mut().expect("enabled").completed();
        if !completed.is_empty() {
            self.saturated = false;
        }
        for finished in completed {
            // Results match their job by its stop, not by path.
            let Some(position) = self.in_flight.iter().position(|&id| {
                self.files
                    .get(id)
                    .in_flight
                    .as_ref()
                    .is_some_and(|running| running.is_same(&finished.stop))
            }) else {
                continue;
            };
            let id = self.in_flight.swap_remove(position);
            self.files.get_mut(id).in_flight = None;
            // The next change of the file or the project gets another try.
            let Some(result) = finished.result else {
                // A failed sweep cannot be persisted or reused on the next edit.
                self.baseline = None;
                // What it found before may be fixed by now.
                self.clear(id, analysis, encoding, responses);
                continue;
            };
            // Findings from before a write are still the best answer for this
            // file until the follow-up sweep replaces them.
            let Some(findings) = result.findings.as_deref() else {
                self.files.requeue(id);
                continue;
            };
            if analysis.is_open(&result.uri) {
                self.files.release(id);
                continue;
            }
            if findings.is_empty() {
                self.clear(id, analysis, encoding, responses);
                continue;
            }
            let diagnostics = result.publish_diagnostics().expect("findings");
            let fingerprint = diagnostics.fingerprint();
            let file = self.files.get_mut(id);
            let collecting = matches!(self.startup, StartupDiagnostics::Collecting { .. });
            match &mut file.published {
                Published::Diagnostics {
                    fingerprint: last,
                    snapshot,
                } if *last == fingerprint => {
                    // The client may have received this result before
                    // collecting started. Add it to the snapshot without
                    // sending it again.
                    if collecting && snapshot.is_none() {
                        let json = encoding
                            .publish(&result.uri, None, &diagnostics)
                            .into_json();
                        drop(diagnostics);
                        *snapshot = Some((result.uri, json.into_bytes().into()));
                    }
                }
                published => {
                    let outbound = encoding.publish(&result.uri, None, &diagnostics);
                    drop(diagnostics);
                    *published = Published::Diagnostics {
                        fingerprint,
                        snapshot: collecting.then(|| (result.uri, outbound.snapshot_json())),
                    };
                    responses.push(outbound);
                }
            }
        }
    }

    /// Publish saved diagnostics right away, even if they aren't verified yet.
    pub(crate) fn seed_cached_diagnostics(
        &mut self,
        entries: Vec<SnapshotFileDiagnostics>,
    ) -> Vec<Outbound> {
        let mut responses = Vec::with_capacity(entries.len());
        for SnapshotFileDiagnostics { path, uri, payload } in entries {
            let Ok(json) = String::from_utf8(payload) else {
                continue;
            };
            let id = self.files.intern(&path);
            let file = self.files.get_mut(id);
            file.published = Published::Cached {
                uri,
                json: matches!(self.startup, StartupDiagnostics::Collecting { .. })
                    .then(|| json.as_bytes().into()),
            };
            responses.push(Outbound::json(json));
        }
        responses
    }

    /// Cancel the first sweep if the saved diagnostics were verified. Call this
    /// after both `initialize` and the seed, which can finish in either order.
    /// It works only once, so later changes start sweeps as usual.
    pub(crate) fn skip_verified_sweep(&mut self) {
        if self.enabled() && matches!(self.startup, StartupDiagnostics::Verified) {
            self.startup = StartupDiagnostics::Off;
            self.sweep = None;
            self.sweep_started = true;
            self.files.clear_queue();
        }
    }

    /// Set the startup state. If a snapshot was being collected, its encoded
    /// notifications are dropped. This doesn't change what the client shows.
    pub(crate) fn set_startup(&mut self, next: StartupDiagnostics) {
        if matches!(self.startup, StartupDiagnostics::Collecting { .. }) {
            self.files
                .for_each_mut(|_, file| match &mut file.published {
                    Published::Cached { json, .. } => *json = None,
                    Published::Diagnostics { snapshot, .. } => *snapshot = None,
                    Published::Nothing | Published::Editor => {}
                });
        }
        self.startup = next;
    }

    /// The startup snapshot to save, or `None` if no new one is ready. While
    /// files are open, this returns one copy without them. Once no file is
    /// open, it returns the complete snapshot and ends collecting. More partial
    /// snapshots in between would cost as much as the first and save little.
    pub(crate) fn take_startup_snapshot(
        &mut self,
        open: BTreeSet<String>,
    ) -> Option<WorkspaceStartupSnapshot> {
        let complete = open.is_empty();
        let mut output = if complete {
            let phase = std::mem::take(&mut self.startup);
            let StartupDiagnostics::Collecting { snapshot, .. } = phase else {
                self.startup = phase;
                return None;
            };
            snapshot
        } else {
            let StartupDiagnostics::Collecting { snapshot, exported } = &mut self.startup else {
                return None;
            };
            if *exported || open.len() == snapshot.files.len() {
                return None;
            }
            let files = snapshot
                .files
                .iter()
                .filter(|stamp| !open.contains(&stamp.path))
                .cloned()
                .collect();
            *exported = true;
            WorkspaceStartupSnapshot::new(
                snapshot.key.clone(),
                snapshot.inputs.clone(),
                files,
                Vec::new(),
            )
        };
        self.files.for_each_mut(|path, file| {
            if open.contains(path) {
                return;
            }
            let entry = match &mut file.published {
                Published::Cached { uri, json } => {
                    let json = if complete { json.take() } else { json.clone() };
                    json.map(|json| (uri.clone(), json))
                }
                Published::Diagnostics { snapshot, .. } => {
                    if complete {
                        snapshot.take()
                    } else {
                        snapshot.clone()
                    }
                }
                Published::Nothing | Published::Editor => None,
            };
            if let Some((uri, json)) = entry {
                output.diagnostics.push(SnapshotFileDiagnostics {
                    path: path.to_owned(),
                    uri,
                    payload: json.into_vec(),
                });
            }
        });
        Some(output)
    }

    #[cfg(test)]
    pub(crate) fn track_in_flight(&mut self, relative_path: &str, stop: JobStop) {
        let id = self.files.intern(relative_path);
        self.files.get_mut(id).in_flight = Some(stop);
        self.in_flight.push(id);
    }

    #[cfg(test)]
    fn inject(&mut self, result: DiagnosticResult) {
        self.worker.as_mut().expect("enabled").workers[0].inject(result.stop.clone(), result);
    }

    #[cfg(test)]
    pub(crate) fn is_queued(&self, relative_path: &str) -> bool {
        self.files.queued(relative_path).1
    }
}

/// Views of one revision share computation, even when they want deltas
/// against different baselines. Only the last cancellation stops the job.
#[derive(Debug)]
struct SemanticRequest {
    replies: Vec<TokenReply>,
    uri: String,
    version: i32,
    range: Option<Range>,
    due: Instant,
    /// The job that computes them, once a worker has it.
    running: Option<JobStop>,
}

#[derive(Debug)]
pub(crate) struct TokenReply {
    pub(crate) packed: bool,
    pub(crate) id: Value,
    pub(crate) previous_result_id: Option<String>,
}

impl SemanticRequest {
    fn terminate(&mut self, responses: &mut Vec<Value>, code: i32, message: &str) {
        cancel(&mut self.running);
        for reply in self.replies.drain(..) {
            responses.extend(error_response(Some(reply.id), code, message));
        }
    }
}

pub(crate) struct CompletedTokens {
    pub(crate) replies: Vec<TokenReply>,
    pub(crate) uri: String,
    pub(crate) version: i32,
    pub(crate) range: Option<Range>,
    pub(crate) tokens: Box<[u32]>,
}

#[derive(Debug)]
pub(crate) struct SemanticScheduler {
    worker: Worker<SemanticJob, SemanticResult>,
    requests: Vec<SemanticRequest>,
}

impl SemanticScheduler {
    pub(crate) fn new(wake: BackgroundWake) -> Self {
        Self {
            worker: Worker::spawn("salp-lsp-semantic-tokens", run_semantic_tokens, wake),
            requests: Vec::new(),
        }
    }

    pub(crate) fn has_work(&self) -> bool {
        !self.worker.available() || !self.requests.is_empty()
    }

    pub(crate) fn next_due(&self) -> Option<Instant> {
        if !self.worker.available() {
            return None;
        }
        self.requests
            .iter()
            .filter(|request| request.running.is_none())
            .map(|request| request.due)
            .min()
    }

    pub(crate) fn schedule(
        &mut self,
        id: Value,
        uri: String,
        version: i32,
        range: Option<Range>,
        previous_result_id: Option<String>,
        due: Instant,
    ) {
        self.schedule_reply(
            TokenReply {
                id,
                previous_result_id,
                packed: false,
            },
            uri,
            version,
            range,
            due,
        );
    }
    pub(crate) fn schedule_reply(
        &mut self,
        reply: TokenReply,
        uri: String,
        version: i32,
        range: Option<Range>,
        due: Instant,
    ) {
        if let Some(request) = self
            .requests
            .iter_mut()
            .find(|r| r.version == version && r.range == range && r.uri == uri)
        {
            request.replies.push(reply);
        } else {
            self.requests.push(SemanticRequest {
                replies: vec![reply],
                uri,
                version,
                range,
                due,
                running: None,
            });
        }
    }

    pub(crate) fn cancel(&mut self, id: &Value) -> Vec<Value> {
        for (i, request) in self.requests.iter_mut().enumerate() {
            if let Some(j) = request.replies.iter().position(|r| r.id == *id) {
                let reply = request.replies.remove(j);
                if request.replies.is_empty() {
                    cancel(&mut request.running);
                    self.requests.remove(i);
                }
                return error_response(Some(reply.id), -32800, "request cancelled");
            }
        }
        Vec::new()
    }

    pub(crate) fn cancel_document(&mut self, uri: &str) -> Vec<Value> {
        let mut responses = Vec::new();
        self.requests.retain_mut(|request| {
            if request.uri != uri {
                return true;
            }
            request.terminate(&mut responses, -32800, "request cancelled");
            false
        });
        responses
    }

    pub(crate) fn poll(
        &mut self,
        analysis: &Analysis,
        force: bool,
        deadline: Option<Instant>,
    ) -> (Vec<Value>, Vec<CompletedTokens>) {
        let now = Instant::now();
        let mut responses = Vec::new();
        // Collect first: a finished job frees the worker for the next request.
        let mut finished = self.worker.completed();
        let mut full = !self.worker.available();
        self.requests.retain_mut(|request| {
            if full
                || request.running.is_some()
                || !(force || request.due <= now)
                || !can_dispatch(deadline)
            {
                return true;
            }
            match analysis.document_version(&request.uri) {
                Some(version) if version == request.version => {}
                stale => {
                    request.terminate(
                        &mut responses,
                        -32800,
                        if stale.is_some() {
                            "document changed"
                        } else {
                            "document closed"
                        },
                    );
                    return false;
                }
            }
            let Some(job) = analysis.prepare_semantic_tokens(
                &request.uri,
                request.range.map(|range| {
                    (
                        (range.start.line, range.start.character),
                        (range.end.line, range.end.character),
                    )
                }),
            ) else {
                return true;
            };
            request.running = Some(job.stop().clone());
            self.worker.submit(job);
            full = !self.worker.available();
            true
        });
        // A worker without a thread has its answers already.
        finished.extend(self.worker.completed());
        let mut completed = Vec::new();
        for finished in finished {
            // The stop names the job, even across a close and reopen with
            // the same version and id.
            let Some(i) = self.requests.iter().position(|request| {
                let running = request.running.as_ref();
                running.is_some_and(|running| running.is_same(&finished.stop))
            }) else {
                continue;
            };
            let request = &mut self.requests[i];
            let Some(result) = finished.result else {
                request.terminate(&mut responses, -32603, "semantic tokens failed");
                self.requests.remove(i);
                continue;
            };
            if analysis.document_version(&request.uri) != Some(result.version) {
                request.terminate(&mut responses, -32800, "document changed");
                self.requests.remove(i);
                continue;
            }
            let Some(tokens) = result.tokens.filter(|_| !result.stop.is_set()) else {
                // The configuration changed: compute them again.
                request.running = None;
                request.due = now;
                continue;
            };
            let request = self.requests.remove(i);
            completed.push(CompletedTokens {
                replies: request.replies,
                uri: request.uri,
                version: request.version,
                range: request.range,
                tokens,
            });
        }
        (responses, completed)
    }

    #[cfg(test)]
    pub(crate) fn inject(&mut self, id: Value, result: SemanticResult) {
        if let Some(request) = self
            .requests
            .iter_mut()
            .find(|r| r.replies.iter().any(|reply| reply.id == id))
        {
            if !result.stop.is_cancelled() {
                request.running = Some(result.stop.clone());
            }
        }
        self.worker.inject(result.stop.clone(), result);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(not(target_arch = "wasm32"))]
    #[test]
    fn a_blocked_semantic_worker_leaves_new_requests_without_database_views() {
        use serde_json::json;
        use std::sync::{mpsc, Mutex, OnceLock};
        static GATE: OnceLock<(mpsc::Sender<()>, Mutex<mpsc::Receiver<()>>)> = OnceLock::new();
        let (entered, started) = mpsc::channel();
        let (resume, wait) = mpsc::channel();
        GATE.set((entered, Mutex::new(wait))).unwrap();
        let mut server = crate::Dispatcher::try_new().unwrap();
        server.semantic_tokens.worker = Worker::spawn(
            "delayed-semantic",
            |job| {
                let result = run_semantic_tokens(job);
                let (entered, wait) = GATE.get().unwrap();
                entered.send(()).unwrap();
                wait.lock()
                    .unwrap()
                    .recv_timeout(Duration::from_secs(5))
                    .unwrap();
                result
            },
            BackgroundWake::default(),
        );
        let uri = "file:///workspace/a.json";
        for i in 0..16 {
            let (language, text) = [("json", "{}"), ("molang", "true"), ("lang", "a=b")][i % 3];
            let path = format!("file:///workspace/{i}.{language}");
            server
                .analysis
                .open_document(path.clone(), language.into(), 1, text.into(), true);
            server
                .semantic_tokens
                .schedule(json!(i), path, 1, None, None, Instant::now());
        }
        server.semantic_tokens.poll(&server.analysis, true, None);
        started.recv_timeout(Duration::from_secs(5)).unwrap();
        assert_eq!(server.semantic_tokens.worker.outstanding, 1);
        assert!(server.semantic_tokens.next_due().is_none());
        let started_at = Instant::now();
        server
            .analysis
            .open_document(uri.into(), "json".into(), 1, "{}".into(), true);
        server.handle_deferred(json!({"method":"textDocument/didChange","params":{"textDocument":{"uri":uri,"version":2},"contentChanges":[{"text":"{\"x\":1}"}]}}));
        let answer = server.handle_deferred(json!({"method":"textDocument/completion","id":90,"params":{"textDocument":{"uri":uri},"position":{"line":0,"character":1}}}));
        assert_eq!(answer[0]["id"], 90);
        assert_eq!(server.analysis.document_version(uri), Some(2));
        assert!(started_at.elapsed() < Duration::from_secs(5));
        for id in 0..16 {
            assert_eq!(server.semantic_tokens.cancel(&json!(id)).len(), 1);
        }
        resume.send(()).unwrap();
        let until = Instant::now() + Duration::from_secs(5);
        while server.semantic_tokens.has_work() {
            let (errors, done) = server.semantic_tokens.poll(&server.analysis, true, None);
            assert!(errors.is_empty() && done.is_empty());
            assert!(Instant::now() < until);
            std::thread::yield_now();
        }
    }

    #[test]
    fn shared_tokens_cancel_per_view_and_match_the_job_after_id_reuse() {
        use serde_json::json;
        let mut analysis = Analysis::try_new().unwrap();
        let uri = "file:///workspace/view.molang";
        analysis.open_document(uri.into(), "molang".into(), 1, "true".into(), true);
        let mut scheduler = SemanticScheduler::new(BackgroundWake::default());
        let due = Instant::now();
        for id in [json!(1), json!("1"), json!(3)] {
            scheduler.schedule(id, uri.into(), 1, None, None, due);
        }
        assert_eq!(scheduler.requests.len(), 1);
        let original = JobStop::default();
        scheduler.requests[0].running = Some(original.clone());
        assert_eq!(scheduler.cancel(&json!(1))[0]["id"], json!(1));
        assert!(!original.is_set());
        scheduler.schedule(json!(1), uri.into(), 1, Some(Range::default()), None, due);
        assert_eq!(scheduler.requests.len(), 2);
        scheduler.worker.inject(
            original.clone(),
            SemanticResult {
                version: 1,
                tokens: Some(Box::new([0, 0, 4, 0, 0])),
                stop: original,
            },
        );
        let (errors, done) = scheduler.poll(&analysis, false, Some(Instant::now()));
        assert!(errors.is_empty());
        assert_eq!(done.len(), 1);
        assert_eq!(done[0].replies.len(), 2);
        assert!(done[0].replies.iter().any(|r| r.id == json!("1")));
        assert!(done[0].replies.iter().any(|r| r.id == json!(3)));
        let last = JobStop::default();
        scheduler.requests[0].running = Some(last.clone());
        assert_eq!(scheduler.cancel_document(uri)[0]["id"], json!(1));
        assert!(last.is_set());
        assert!(!scheduler.has_work());
    }

    #[cfg(not(target_arch = "wasm32"))]
    #[test]
    fn worker_completion_wakes_the_host_after_queuing_its_result() {
        struct Sender(std::sync::mpsc::Sender<()>);
        impl std::task::Wake for Sender {
            fn wake(self: Arc<Self>) {
                let _ = self.0.send(());
            }
        }
        let wake = BackgroundWake::default();
        let mut cursor = wake.subscribe();
        let (tx, rx) = std::sync::mpsc::channel();
        let waker = std::task::Waker::from(Arc::new(Sender(tx)));
        assert!(cursor.poll(&waker).is_pending());
        let mut worker = Worker::spawn("wake-test", run_index, wake.clone());
        worker.submit(entity_project().prepare_index().unwrap());
        rx.recv_timeout(Duration::from_secs(2))
            .expect("worker must wake the host");
        assert!(cursor.poll(&waker).is_ready());
        assert_eq!(worker.completed().len(), 1);
    }

    fn collecting() -> StartupDiagnostics {
        StartupDiagnostics::Collecting {
            snapshot: WorkspaceStartupSnapshot::new("key", "inputs".into(), Vec::new(), Vec::new()),
            exported: false,
        }
    }

    #[test]
    fn snapshots_keep_the_last_notification_until_the_file_opens() {
        let analysis = entity_project();
        let path = "BP/entities/a.json";
        let uri = "file:///workspace/BP/entities/a.json";
        for encoding in [Encoding::Json, Encoding::Value] {
            let mut scheduler = WorkspaceDiagnosticScheduler {
                startup: collecting(),
                ..Default::default()
            };
            scheduler.enable_with_workers(1);
            let publish = |scheduler: &mut WorkspaceDiagnosticScheduler| {
                let stop = JobStop::default();
                scheduler.track_in_flight(path, stop.clone());
                scheduler.inject(DiagnosticResult {
                    uri: uri.into(),
                    version: 1,
                    findings: Some(vec![salp_analysis::Finding {
                        message: "Missing name".into(),
                        ..Default::default()
                    }]),
                    source: "".into(),
                    stop,
                    lines: None,
                });
                let mut responses = Vec::new();
                scheduler.collect(&analysis, &mut responses, encoding);
                responses
            };
            let json = publish(&mut scheduler).pop().unwrap().into_json();
            let entries = vec![SnapshotFileDiagnostics {
                path: path.into(),
                uri: uri.into(),
                payload: json.as_bytes().to_vec(),
            }];
            assert!(publish(&mut scheduler).is_empty());
            let snapshot = scheduler.take_startup_snapshot(BTreeSet::new()).unwrap();
            assert_eq!(snapshot.diagnostics, entries);
            assert!(scheduler.take_startup_snapshot(BTreeSet::new()).is_none());
            assert!(publish(&mut scheduler).is_empty());
            scheduler.document_opened(path);

            scheduler.set_startup(collecting());
            assert_eq!(publish(&mut scheduler).pop().unwrap().into_json(), json);
            scheduler.document_opened(path);
            assert!(scheduler
                .take_startup_snapshot(BTreeSet::new())
                .unwrap()
                .diagnostics
                .is_empty());

            scheduler.set_startup(collecting());
            let mut seeded = scheduler.seed_cached_diagnostics(snapshot.diagnostics);
            assert_eq!(seeded.pop().unwrap().into_json(), json);
            // Diagnostics from a snapshot have no fingerprint, so the first
            // check publishes them again.
            assert_eq!(publish(&mut scheduler).pop().unwrap().into_json(), json);
            assert!(publish(&mut scheduler).is_empty());
            assert_eq!(
                scheduler
                    .take_startup_snapshot(BTreeSet::new())
                    .unwrap()
                    .diagnostics,
                entries
            );
            let id = scheduler.files.find(path).unwrap();
            assert!(matches!(
                scheduler.files.get(id).published,
                Published::Diagnostics { snapshot: None, .. }
            ));

            // A check can finish before collecting starts. The result of the
            // next check has to be in the snapshot even if the client already
            // has it.
            scheduler.set_startup(collecting());
            assert!(publish(&mut scheduler).is_empty());
            assert_eq!(
                scheduler
                    .take_startup_snapshot(BTreeSet::new())
                    .unwrap()
                    .diagnostics,
                entries
            );
        }
    }

    #[test]
    fn only_a_pending_snapshot_keeps_wire_diagnostics() {
        let path = "BP/entities/a.json";
        let uri = "file:///workspace/BP/entities/%61.json";
        let entry = || SnapshotFileDiagnostics {
            path: path.into(),
            uri: uri.into(),
            payload: b"{}".to_vec(),
        };
        let mut scheduler = WorkspaceDiagnosticScheduler {
            startup: collecting(),
            ..Default::default()
        };
        scheduler.seed_cached_diagnostics(vec![entry()]);
        scheduler.document_opened(path);
        assert!(scheduler
            .take_startup_snapshot(BTreeSet::new())
            .unwrap()
            .diagnostics
            .is_empty());
        scheduler.set_startup(collecting());
        scheduler.seed_cached_diagnostics(vec![entry()]);
        assert_eq!(
            scheduler
                .take_startup_snapshot(BTreeSet::new())
                .unwrap()
                .diagnostics,
            [entry()]
        );
        assert_eq!(scheduler.seed_cached_diagnostics(vec![entry()]).len(), 1);
        assert!(matches!(scheduler.startup, StartupDiagnostics::Off));

        scheduler.set_startup(collecting());
        scheduler.seed_cached_diagnostics(vec![entry()]);
        scheduler.set_startup(StartupDiagnostics::Off);
        let id = scheduler.files.find(path).unwrap();
        assert!(matches!(
            scheduler.files.get(id).published,
            Published::Cached { json: None, .. }
        ));
        let mut clears = Vec::new();
        scheduler.clear_root("file:///workspace", &mut clears);
        assert_eq!(clears[0]["params"]["uri"], uri);

        scheduler.set_startup(collecting());
        scheduler.seed_cached_diagnostics(vec![entry()]);
        let id = scheduler.files.find(path).unwrap();
        let mut responses = Vec::new();
        scheduler.clear(id, &entity_project(), Encoding::Json, &mut responses);
        assert_eq!(responses.pop().unwrap().into_value()["params"]["uri"], uri);
        assert!(scheduler
            .take_startup_snapshot(BTreeSet::new())
            .unwrap()
            .diagnostics
            .is_empty());
    }

    #[test]
    fn only_a_verified_seed_can_cancel_the_first_sweep() {
        let mut scheduler = WorkspaceDiagnosticScheduler::default();
        scheduler.set_startup(StartupDiagnostics::Verified);
        scheduler.skip_verified_sweep();
        assert!(matches!(scheduler.startup, StartupDiagnostics::Verified));
        scheduler.enable_with_workers(1);
        scheduler.file_changed("BP/entities/a.json");
        scheduler.skip_verified_sweep();
        assert!(!scheduler.has_work());
        scheduler.request_sweep();
        scheduler.skip_verified_sweep();
        assert!(scheduler.has_work());
    }

    #[test]
    fn complete_snapshots_start_promptly_but_later_edits_debounce() {
        let mut scheduler = WorkspaceDiagnosticScheduler::default();
        scheduler.enable_with_workers(1);
        assert!(scheduler.sweep.unwrap().due <= Instant::now());
        scheduler.sweep_started = true;
        scheduler.sweep = None;
        let before = Instant::now();
        scheduler.request_sweep();
        assert!(scheduler.sweep.unwrap().due >= before + WORKSPACE_SWEEP_DEBOUNCE);
        scheduler.invalidate();
        assert!(scheduler.sweep.unwrap().due <= Instant::now());
    }

    #[test]
    fn edits_debounce_after_the_first_sweep_even_without_a_fingerprint() {
        let mut scheduler = WorkspaceDiagnosticScheduler::default();
        scheduler.enable_with_workers(1);
        scheduler.sweep_started = true;
        assert!(scheduler.swept_inputs().is_none());
        scheduler.sweep = None;
        let before = Instant::now();
        scheduler.request_sweep();
        assert!(scheduler.sweep.unwrap().due >= before + WORKSPACE_SWEEP_DEBOUNCE);
    }

    #[test]
    fn a_new_sweep_waits_for_stopped_and_queued_full_sweep_work() {
        let mut analysis = entity_project();
        let mut scheduler = WorkspaceDiagnosticScheduler::default();
        scheduler.enable_with_workers(1);
        let (pending, running) = ("BP/functions/pending.mcfunction", "BP/entities/a.json");
        scheduler.file_changed(pending);
        let job = analysis.prepare_project_file_diagnostics(running).unwrap();
        scheduler.track_in_flight(running, job.stop().clone());
        scheduler.baseline = analysis
            .sweep_inputs()
            .map(|inputs| SweepBaseline::new(inputs, analysis.project_revision()));
        redeclare(&mut analysis, &mut scheduler, "b");
        scheduler.inject(run_diagnostics(job));
        // The expired deadline prevents submission, making the partial sweep
        // deterministic. The newly requested sweep must wait.
        scheduler.poll(&analysis, true, true, Some(Instant::now()), Encoding::Value);
        assert!(scheduler.is_queued(pending));
        assert!(scheduler.is_queued(running), "it has no result yet");
        assert!(scheduler.sweep.is_some());
    }

    #[test]
    fn sweeps_run_in_path_order_and_release_clean_files() {
        let mut analysis = Analysis::try_new().unwrap();
        let paths = [
            "BP/functions/c.mcfunction",
            "BP/functions/a.mcfunction",
            "BP/functions/b.mcfunction",
        ];
        analysis
            .install_project(salp_analysis::WorkspaceSnapshot {
                root_uri: "file:///workspace".into(),
                config_source: r#"{"name":"test","packs":{"behaviorPack":"BP"}}"#.into(),
                files: paths
                    .iter()
                    .map(|path| salp_analysis::WorkspaceFileEntry {
                        bytes: None,
                        path: (*path).into(),
                        source: "say hi\n".into(),
                    })
                    .collect(),
                revision: 0,
            })
            .unwrap();
        let mut scheduler = WorkspaceDiagnosticScheduler::default();
        scheduler.enable_with_workers(1);
        let deadline = Instant::now() + Duration::from_secs(60);
        while scheduler.has_work() && Instant::now() < deadline {
            assert!(scheduler
                .poll(&analysis, true, true, None, Encoding::Value)
                .is_empty());
            std::thread::sleep(Duration::from_millis(1));
        }
        assert_eq!(
            scheduler.take_submitted(),
            [
                "file:///workspace/BP/functions/a.mcfunction",
                "file:///workspace/BP/functions/b.mcfunction",
                "file:///workspace/BP/functions/c.mcfunction",
            ]
        );
        assert!(scheduler.files.is_empty(), "clean files hold no slot");
    }

    fn entity(id: &str) -> String {
        format!(
            r#"{{"format_version":"1.21.0","minecraft:entity":{{"description":{{"identifier":"demo:{id}"}},"components":{{}}}}}}"#
        )
    }

    /// An analysis of a project with one entity, `BP/entities/a.json`.
    fn entity_project() -> Analysis {
        let mut analysis = Analysis::try_new().unwrap();
        analysis
            .install_project(salp_analysis::WorkspaceSnapshot {
                root_uri: "file:///workspace".into(),
                config_source: r#"{"name":"test","packs":{"behaviorPack":"BP"}}"#.into(),
                files: vec![salp_analysis::WorkspaceFileEntry {
                    bytes: None,
                    path: "BP/entities/a.json".into(),
                    source: entity("a").into(),
                }],
                revision: 0,
            })
            .unwrap();
        analysis
    }

    /// Change the entity's declaration and request the sweep it needs.
    fn redeclare(analysis: &mut Analysis, scheduler: &mut WorkspaceDiagnosticScheduler, id: &str) {
        analysis.apply_workspace_file_change("BP/entities/a.json", Some(&entity(id)), None);
        analysis.commit_project();
        scheduler.request_sweep();
    }

    fn drain(scheduler: &mut WorkspaceDiagnosticScheduler, analysis: &Analysis) {
        let deadline = Instant::now() + Duration::from_secs(60);
        while scheduler.has_work() && Instant::now() < deadline {
            scheduler.poll(analysis, true, true, None, Encoding::Value);
            std::thread::sleep(Duration::from_millis(1));
        }
    }

    #[test]
    fn script_inputs_stay_on_the_debounced_sweep() {
        let mut analysis = Analysis::try_new().unwrap();
        analysis
            .install_project(salp_analysis::WorkspaceSnapshot {
                root_uri: "file:///workspace".into(),
                config_source: r#"{"name":"test","packs":{"behaviorPack":"BP"}}"#.into(),
                files: vec![salp_analysis::WorkspaceFileEntry {
                    bytes: None,
                    path: "BP/scripts/main.js".into(),
                    source: "export const x = 1".into(),
                }],
                revision: 0,
            })
            .unwrap();
        let mut scheduler = WorkspaceDiagnosticScheduler::default();
        scheduler.enable_with_workers(1);
        scheduler.baseline = analysis
            .sweep_inputs()
            .map(|inputs| SweepBaseline::new(inputs, analysis.project_revision()));
        assert!(scheduler.swept_inputs().unwrap().has_script_inputs());
        scheduler.request_sweep();
        assert!(!scheduler.sweep.unwrap().check_after_edit);
        assert!(scheduler.sweep.is_some());
    }

    #[test]
    fn early_check_only_retires_unchanged_sweeps() {
        let mut analysis = entity_project();
        let mut scheduler = WorkspaceDiagnosticScheduler::default();
        scheduler.enable_with_workers(1);
        drain(&mut scheduler, &analysis);
        scheduler.take_submitted();
        scheduler.request_sweep();
        scheduler.finish_unchanged_edit(&analysis, Some(Instant::now()));
        assert!(scheduler.has_work(), "a spent budget skips the check");
        scheduler.finish_unchanged_edit(&analysis, None);
        assert!(!scheduler.has_work());
        redeclare(&mut analysis, &mut scheduler, "b");
        let sweep = scheduler.sweep.unwrap();
        let limit = Instant::now() + Duration::from_secs(10);
        while scheduler.sweep.unwrap().check_after_edit && Instant::now() < limit {
            scheduler.finish_unchanged_edit(&analysis, None);
            std::thread::sleep(Duration::from_millis(1));
        }
        assert!(!scheduler.sweep.unwrap().check_after_edit);
        assert_eq!(scheduler.sweep.unwrap().due, sweep.due);
        assert_eq!(scheduler.sweep.unwrap().first, sweep.first);
        assert!(scheduler.take_submitted().is_empty());
        drain(&mut scheduler, &analysis);
        assert_eq!(scheduler.take_submitted().len(), 1);
    }

    #[cfg(not(target_arch = "wasm32"))]
    #[test]
    fn changing_a_closed_file_before_collecting_its_result_allows_the_next_sweep() {
        let mut analysis = entity_project();
        let mut scheduler = WorkspaceDiagnosticScheduler::default();
        scheduler.enable_with_workers(1);
        drain(&mut scheduler, &analysis);

        let path = "BP/entities/a.json";
        redeclare(&mut analysis, &mut scheduler, "b");
        scheduler.file_changed(path);
        // Stop at submission so the next disk edit arrives before collection,
        // even if the worker has already finished.
        scheduler.dispatch(&analysis, None, Encoding::Value, &mut Vec::new());
        redeclare(&mut analysis, &mut scheduler, "c");
        scheduler.file_changed(path);
        drain(&mut scheduler, &analysis);

        assert!(
            !scheduler.has_work(),
            "the second edit stalled the workspace sweep"
        );
        assert_eq!(scheduler.swept_inputs(), analysis.sweep_inputs().as_ref());
    }

    #[test]
    fn sweeps_wait_for_the_index_worker_to_build_each_revision() {
        let mut analysis = entity_project();
        let mut scheduler = WorkspaceDiagnosticScheduler::default();
        scheduler.enable_with_workers(1);
        drain(&mut scheduler, &analysis);
        assert_eq!(scheduler.indexed, Some(analysis.project_revision()));
        assert_eq!(scheduler.take_submitted().len(), 1);
        // A declaration change needs a new index before its sweep plans.
        redeclare(&mut analysis, &mut scheduler, "b");
        assert_ne!(scheduler.indexed, Some(analysis.project_revision()));
        drain(&mut scheduler, &analysis);
        assert_eq!(scheduler.indexed, Some(analysis.project_revision()));
        assert_eq!(scheduler.take_submitted().len(), 1, "the sweep still ran");
    }

    #[cfg(not(target_arch = "wasm32"))]
    #[test]
    fn an_edit_overtakes_an_index_build_that_has_not_started() {
        use std::sync::{mpsc, Mutex, OnceLock};
        static GATE: OnceLock<(mpsc::Sender<()>, Mutex<mpsc::Receiver<()>>)> = OnceLock::new();
        fn delayed(job: IndexJob) -> IndexResult {
            let (taken, go) = GATE.get().unwrap();
            let _ = taken.send(());
            // A closed gate lets every later build through.
            let _ = go.lock().unwrap().recv();
            run_index(job)
        }
        let limit = Duration::from_secs(60);
        let (taken, is_taken) = mpsc::channel();
        let (go, wait) = mpsc::channel();
        assert!(GATE.set((taken, Mutex::new(wait))).is_ok());
        let mut analysis = entity_project();
        let mut scheduler = WorkspaceDiagnosticScheduler::default();
        scheduler.enable_with_workers(1);
        scheduler.index = Some(Worker::spawn(
            "salp-lsp-test-index",
            delayed,
            scheduler.wake.clone(),
        ));
        scheduler.poll(&analysis, true, true, None, Encoding::Value);
        is_taken.recv_timeout(limit).unwrap();
        let stale = scheduler.indexing.expect("a build is waiting");
        let (done, finished) = mpsc::channel();
        std::thread::spawn(move || {
            redeclare(&mut analysis, &mut scheduler, "b");
            let _ = done.send((analysis, scheduler));
        });
        let (analysis, mut scheduler) = finished
            .recv_timeout(limit)
            .expect("the edit waited for a build that had not started");
        assert_ne!(stale, analysis.project_revision());
        // The overtaken build answers without marking any revision as built.
        go.send(()).unwrap();
        is_taken.try_iter().for_each(drop);
        let start = Instant::now();
        while scheduler.indexing == Some(stale) && start.elapsed() < limit {
            scheduler.poll(&analysis, true, true, None, Encoding::Value);
            std::thread::sleep(Duration::from_millis(1));
        }
        assert_eq!(scheduler.indexed, None);
        assert_eq!(scheduler.indexing, Some(analysis.project_revision()));
        drop(go);
        drain(&mut scheduler, &analysis);
        assert_eq!(scheduler.indexed, Some(analysis.project_revision()));
        assert_eq!(scheduler.take_submitted().len(), 1, "the sweep ran");
    }

    #[test]
    fn the_index_worker_goes_on_after_a_panic() {
        use std::sync::atomic::{AtomicBool, Ordering};
        static HAS_FAILED: AtomicBool = AtomicBool::new(false);
        fn failing_once(job: IndexJob) -> IndexResult {
            assert!(HAS_FAILED.swap(true, Ordering::Relaxed), "test");
            run_index(job)
        }
        let mut analysis = entity_project();
        let mut scheduler = WorkspaceDiagnosticScheduler::default();
        scheduler.enable_with_workers(1);
        let wake = BackgroundWake::default();
        scheduler.index = Some(Worker::spawn("failing", failing_once, wake));
        redeclare(&mut analysis, &mut scheduler, "b");
        drain(&mut scheduler, &analysis);
        assert_eq!(scheduler.indexed, None);
        assert_eq!(scheduler.take_submitted().len(), 1, "the sweep still ran");
        redeclare(&mut analysis, &mut scheduler, "c");
        drain(&mut scheduler, &analysis);
        assert_eq!(scheduler.indexed, Some(analysis.project_revision()));
        assert_eq!(scheduler.take_submitted().len(), 1);
    }

    #[cfg(not(target_arch = "wasm32"))]
    #[test]
    fn a_panic_for_an_older_revision_leaves_the_next_one_to_the_index_worker() {
        use std::sync::{mpsc, Mutex, OnceLock};
        static GATE: OnceLock<Mutex<mpsc::Receiver<()>>> = OnceLock::new();
        fn failing_late(job: IndexJob) -> IndexResult {
            // A closed gate lets every later build through.
            assert!(GATE.get().unwrap().lock().unwrap().recv().is_err(), "test");
            run_index(job)
        }
        let (fail, gate) = mpsc::channel();
        assert!(GATE.set(Mutex::new(gate)).is_ok());
        let mut analysis = entity_project();
        let mut scheduler = WorkspaceDiagnosticScheduler::default();
        scheduler.enable_with_workers(1);
        let wake = BackgroundWake::default();
        scheduler.index = Some(Worker::spawn("failing", failing_late, wake));
        scheduler.poll(&analysis, true, true, None, Encoding::Value);
        let stale = scheduler.indexing.expect("a build is waiting");
        redeclare(&mut analysis, &mut scheduler, "b");
        fail.send(()).unwrap();
        let start = Instant::now();
        while scheduler.indexing == Some(stale) && start.elapsed() < Duration::from_secs(60) {
            scheduler.poll(&analysis, true, true, None, Encoding::Value);
            std::thread::sleep(Duration::from_millis(1));
        }
        assert_eq!(scheduler.indexing, Some(analysis.project_revision()));
        drop(fail);
        drain(&mut scheduler, &analysis);
        assert_eq!(scheduler.indexed, Some(analysis.project_revision()));
        assert_eq!(scheduler.take_submitted().len(), 1);
    }

    #[cfg(not(target_arch = "wasm32"))]
    #[test]
    fn sweeps_stop_waiting_for_an_index_worker_that_never_answers() {
        fn hang(_: IndexJob) -> IndexResult {
            loop {
                std::thread::park();
            }
        }
        let analysis = entity_project();
        let mut scheduler = WorkspaceDiagnosticScheduler::default();
        scheduler.enable_with_workers(1);
        scheduler.index = Some(Worker::spawn(
            "salp-lsp-test-index",
            hang,
            scheduler.wake.clone(),
        ));
        scheduler.poll(&analysis, true, true, None, Encoding::Value);
        assert!(scheduler.sweep.is_some(), "the sweep waits for its index");
        assert!(scheduler.indexing.is_some());
        // Once the wait runs out, the sweep plans on the actor.
        scheduler.index_wait = Instant::now().checked_sub(WORKSPACE_INDEX_MAX_WAIT);
        drain(&mut scheduler, &analysis);
        assert_eq!(scheduler.take_submitted().len(), 1);
        assert_eq!(scheduler.indexed, None);
    }

    #[test]
    fn an_undo_during_a_sweep_checks_the_same_files_again() {
        let function = "BP/functions/a.mcfunction";
        let [script, importer] = ["BP/scripts/a.js", "BP/scripts/b.js"];
        let [one, two] = ["export const x = 1", "export const x = 2"];
        let (cow, pig) = (entity("a"), entity("b"));
        // What is edited and undone, a file still queued then, and how many
        // files that concerns.
        let cases = [
            ("BP/entities/a.json", &*cow, &*pig, function, 4),
            (script, one, two, importer, 2),
        ];
        for (path, before, after, queued, concerned) in cases {
            let mut analysis = entity_project();
            for (path, text) in [(function, "say a"), (script, one), (importer, one)] {
                analysis.apply_workspace_file_change(path, Some(text), None);
            }
            analysis.commit_project();
            let mut scheduler = WorkspaceDiagnosticScheduler::default();
            scheduler.enable_with_workers(1);
            drain(&mut scheduler, &analysis);
            scheduler.take_submitted();
            let mut write = |scheduler: &mut WorkspaceDiagnosticScheduler, text: &str| {
                analysis.apply_workspace_file_change(path, Some(text), None);
                analysis.commit_project();
                scheduler.request_sweep();
                let limit = Instant::now() + Duration::from_secs(10);
                while scheduler.queued_and_in_flight() != (0, 0) && Instant::now() < limit {
                    scheduler.poll(&analysis, false, true, None, Encoding::Value);
                    std::thread::sleep(Duration::from_millis(1));
                }
            };
            scheduler.file_changed(queued);
            write(&mut scheduler, after);
            assert_eq!(scheduler.take_submitted().len(), 1);
            write(&mut scheduler, before);
            drain(&mut scheduler, &analysis);
            assert_eq!(scheduler.take_submitted().len(), concerned, "{path}");
        }
    }

    /// Poll until nothing is left to do, or for five seconds.
    fn settle(mut is_busy: impl FnMut() -> bool) {
        let limit = Instant::now() + Duration::from_secs(5);
        while is_busy() && Instant::now() < limit {
            std::thread::sleep(Duration::from_millis(1));
        }
    }

    #[cfg(not(target_arch = "wasm32"))]
    #[test]
    fn a_finished_check_of_a_replaced_project_is_not_published() {
        let path = "BP/functions/a.mcfunction";
        let mut analysis = entity_project();
        analysis.apply_workspace_file_change(path, Some("notacommand at all"), None);
        analysis.commit_project();
        let mut scheduler = WorkspaceDiagnosticScheduler::default();
        scheduler.enable_with_workers(1);
        scheduler.file_changed(path);
        scheduler.dispatch(&analysis, None, Encoding::Value, &mut Vec::new());
        let worker = &scheduler.worker.as_ref().unwrap().workers[0];
        settle(|| worker.done.lock().unwrap().is_empty());
        assert_eq!(worker.done.lock().unwrap().len(), 1);

        analysis.apply_workspace_file_change(path, Some("say hi"), None);
        analysis.commit_project();
        scheduler.invalidate();
        let mut published = Vec::new();
        settle(|| {
            published.extend(scheduler.poll(&analysis, true, true, None, Encoding::Value));
            scheduler.has_work()
        });
        assert!(published.is_empty(), "{published:?}");
    }

    #[test]
    fn a_panic_ends_the_check_of_that_version_only() {
        let mut analysis = Analysis::try_new().unwrap();
        let uri = "file:///a.molang";
        let mut scheduler = DiagnosticScheduler::new(BackgroundWake::default());
        scheduler.worker = Worker::spawn("failing", |_| panic!("test"), BackgroundWake::default());
        for version in 1..3 {
            analysis.open_document(uri.into(), "molang".into(), version, "1".into(), true);
            scheduler.schedule_immediate(uri.into(), version);
            settle(|| {
                let now = Instant::now();
                scheduler.poll(&analysis, false, true, None, now, Encoding::Value);
                scheduler.has_work()
            });
            assert!(!scheduler.has_work());
            assert_eq!(scheduler.take_submitted(), [uri]);
        }
    }

    #[test]
    fn a_panic_leaves_the_next_sweep_to_run() {
        let mut analysis = entity_project();
        let mut scheduler = WorkspaceDiagnosticScheduler::default();
        scheduler.enable_with_workers(1);
        let wake = BackgroundWake::default();
        scheduler.worker = Some(WorkerPool::spawn("failing", |_| panic!("test"), 1, wake));
        for id in ["b", "c"] {
            redeclare(&mut analysis, &mut scheduler, id);
            settle(|| {
                scheduler.poll(&analysis, true, true, None, Encoding::Value);
                scheduler.has_work()
            });
            assert!(!scheduler.has_work());
            assert_eq!(scheduler.take_submitted().len(), 1);
        }
    }

    #[test]
    fn a_failed_sweep_must_recheck_unchanged_files_before_persistence() {
        let mut analysis = entity_project();
        analysis.apply_workspace_file_change("BP/entities/a.json", Some("{"), None);
        analysis.commit_project();
        let mut scheduler = WorkspaceDiagnosticScheduler::default();
        scheduler.set_startup(collecting());
        scheduler.enable_with_workers(1);
        scheduler.worker = Some(WorkerPool::spawn(
            "failing",
            |_| panic!("test"),
            1,
            BackgroundWake::default(),
        ));
        drain(&mut scheduler, &analysis);
        assert_eq!(scheduler.take_submitted().len(), 1);
        assert!(!scheduler.has_work());
        assert_eq!(
            SweepBaseline::required(
                scheduler.baseline.as_ref(),
                analysis.sweep_inputs().as_ref()
            ),
            Some(SweepScope::All)
        );
        assert!(scheduler.swept_inputs().is_none());

        scheduler.release_jobs();
        drain(&mut scheduler, &analysis);
        assert_eq!(scheduler.take_submitted().len(), 1);
        assert!(scheduler.swept_inputs().is_some());
        let snapshot = scheduler.take_startup_snapshot(BTreeSet::new()).unwrap();
        assert_eq!(snapshot.diagnostics[0].path, "BP/entities/a.json");
    }

    #[test]
    fn a_failed_check_takes_back_what_the_last_one_found() {
        let mut analysis = entity_project();
        analysis.apply_workspace_file_change("BP/entities/a.json", Some("{"), None);
        analysis.commit_project();
        let mut scheduler = WorkspaceDiagnosticScheduler::default();
        scheduler.set_startup(collecting());
        scheduler.enable_with_workers(1);
        drain(&mut scheduler, &analysis);
        let snapshot = scheduler.take_startup_snapshot(BTreeSet::new()).unwrap();
        assert_eq!(snapshot.diagnostics.len(), 1);

        scheduler.worker = Some(WorkerPool::spawn(
            "failing",
            |_| panic!("test"),
            1,
            BackgroundWake::default(),
        ));
        redeclare(&mut analysis, &mut scheduler, "b");
        let mut sent = Vec::new();
        settle(|| {
            sent.extend(scheduler.poll(&analysis, true, true, None, Encoding::Value));
            scheduler.has_work()
        });
        let sent = sent
            .into_iter()
            .map(Outbound::into_value)
            .collect::<Vec<_>>();
        assert_eq!(sent.len(), 1, "{sent:?}");
        assert_eq!(sent[0]["params"]["diagnostics"], serde_json::json!([]));
    }

    #[test]
    fn a_panic_answers_the_token_request_with_an_error() {
        let mut analysis = Analysis::try_new().unwrap();
        let uri = "file:///a.molang";
        analysis.open_document(uri.into(), "molang".into(), 1, "1".into(), true);
        let mut scheduler = SemanticScheduler::new(BackgroundWake::default());
        scheduler.worker = Worker::spawn("failing", |_| panic!("test"), BackgroundWake::default());
        for id in 1..3 {
            let id = serde_json::json!(id);
            scheduler.schedule(id.clone(), uri.into(), 1, None, None, Instant::now());
            let mut errors = Vec::new();
            settle(|| {
                errors.extend(scheduler.poll(&analysis, false, None).0);
                scheduler.has_work()
            });
            assert!(!scheduler.has_work());
            assert_eq!(errors.len(), 1);
            assert_eq!(errors[0]["id"], id);
        }
    }

    #[test]
    fn edits_coalesce_to_the_latest_version() {
        let mut scheduler = DiagnosticScheduler::new(BackgroundWake::default());
        scheduler.schedule("file:///demo.json".into(), 1);
        scheduler.schedule("file:///demo.json".into(), 2);
        assert_eq!(scheduler.documents.len(), 1);
        let id = scheduler.documents.find("file:///demo.json").unwrap();
        assert_eq!(scheduler.documents.get(id).pending.unwrap().0, 2);
    }

    /// Typing in one file must not start another file's long check over with
    /// every key, nor leave that file without an answer.
    #[test]
    fn an_interrupted_check_waits_for_a_typing_pause_and_then_answers() {
        let mut analysis = Analysis::try_new().unwrap();
        let (typed, other) = ("file:///typed.molang", "file:///other.molang");
        let open = |analysis: &mut Analysis, uri: &str, version, text: &str| {
            analysis.open_document(uri.into(), "molang".into(), version, text.into(), true);
        };
        open(&mut analysis, typed, 1, "1");
        open(&mut analysis, other, 1, "???");
        let mut scheduler = DiagnosticScheduler::new(BackgroundWake::default());
        // A check that is still running when the next key comes.
        let job = analysis.prepare_document_diagnostics(other).unwrap();
        scheduler.track_in_flight(other, 1, job.stop().clone());
        let mut now = Instant::now();
        for version in 2..10 {
            open(&mut analysis, typed, version, "2");
            now += DIAGNOSTIC_DEBOUNCE;
            let pause = now + WORKSPACE_DIAGNOSTICS_IDLE;
            scheduler.schedule(typed.into(), version);
            let due = now + DIAGNOSTIC_DEBOUNCE;
            scheduler.reschedule(typed, version, due, pause);
            scheduler.reschedule(other, 1, due, pause);
            assert_eq!(scheduler.pending_due(other), Some(pause));
            assert_eq!(
                scheduler.pending_due(typed),
                Some(now + DIAGNOSTIC_DEBOUNCE)
            );
        }
        assert!(run_diagnostics(job).findings.is_none());
        let mut published = Vec::new();
        settle(|| {
            published.extend(scheduler.poll(&analysis, true, true, None, now, Encoding::Value));
            scheduler.has_work()
        });
        assert_eq!(scheduler.take_submitted(), [typed, other]);
        let last = published.pop().unwrap().into_value();
        assert_eq!(last["params"]["uri"], other);
        assert_ne!(last["params"]["diagnostics"], serde_json::json!([]));
    }

    /// Writes that change no project, as in files outside of it, reschedule
    /// nothing. What they stop still gets its answer.
    #[test]
    fn a_stopped_check_starts_again_by_itself() {
        let mut analysis = Analysis::try_new().unwrap();
        let uri = "file:///a.molang";
        analysis.open_document(uri.into(), "molang".into(), 1, "???".into(), true);
        let job = analysis.prepare_document_diagnostics(uri).unwrap();
        analysis.open_document("file:///b.lang".into(), "lang".into(), 1, "".into(), true);
        let mut scheduler = DiagnosticScheduler::new(BackgroundWake::default());
        scheduler.inject(run_diagnostics(job));
        let start = Instant::now();
        let mut published = Vec::new();
        while scheduler.has_work() && start.elapsed() < Duration::from_secs(10) {
            let now = Instant::now();
            published.extend(scheduler.poll(&analysis, false, true, None, now, Encoding::Value));
            std::thread::sleep(Duration::from_millis(1));
        }
        assert_eq!(scheduler.take_submitted(), [uri]);
        assert_eq!(published.len(), 1);
    }

    #[test]
    fn tokens_are_computed_again_when_the_configuration_changes_meanwhile() {
        let mut analysis = entity_project();
        let uri = "file:///workspace/BP/functions/a.mcfunction";
        analysis.open_document(uri.into(), "mcfunction".into(), 1, "say a".into(), true);
        let mut scheduler = SemanticScheduler::new(BackgroundWake::default());
        let id = serde_json::json!(1);
        scheduler.schedule(id.clone(), uri.into(), 1, None, None, Instant::now());
        let job = analysis.prepare_semantic_tokens(uri, None).unwrap();
        let config = r#"{"name":"test","packs":{"behaviorPack":"packs/BP"}}"#;
        analysis.apply_workspace_file_change("config.json", Some(config), None);
        scheduler.inject(id, run_semantic_tokens(job));
        let start = Instant::now();
        let mut completed = Vec::new();
        while scheduler.has_work() && start.elapsed() < Duration::from_secs(10) {
            let (errors, done) = scheduler.poll(&analysis, false, None);
            assert!(errors.is_empty());
            completed.extend(done);
            std::thread::sleep(Duration::from_millis(1));
        }
        assert_eq!(completed.len(), 1);
        assert_eq!(completed[0].tokens, analysis.semantic_token_data(uri, None));
    }

    #[test]
    fn closing_and_superseding_cancel_only_that_documents_job() {
        let mut scheduler = DiagnosticScheduler::new(BackgroundWake::default());
        let (one, two) = (JobStop::default(), JobStop::default());
        scheduler.track_in_flight("file:///one.json", 1, one.clone());
        scheduler.track_in_flight("file:///two.json", 1, two.clone());
        scheduler.cancel_document("file:///one.json");
        assert!(one.is_set());
        assert!(!two.is_set());
        // A newer version supersedes the running job.
        scheduler.schedule("file:///two.json".into(), 2);
        assert!(two.is_set());
    }

    #[test]
    fn superseded_results_do_not_publish_after_a_reopen_at_the_same_version() {
        use serde_json::json;

        let mut server = crate::Dispatcher::try_new().expect("language server init");
        let uri = "file:///workspace/stale.molang";
        let open = json!({
            "method": "textDocument/didOpen",
            "params": {"textDocument": {"uri": uri, "languageId": "molang", "version": 1, "text": "1"}}
        });
        server.handle(open.clone());
        let stale = JobStop::default();
        server.diagnostics.track_in_flight(uri, 1, stale);
        // An edit supersedes the job, then the document is closed and
        // reopened at the version the stale job analyzed.
        server.diagnostics.schedule(uri.into(), 2);
        server.handle(json!({
            "method": "textDocument/didClose",
            "params": {"textDocument": {"uri": uri}}
        }));
        server.handle(open);
        server.diagnostics.worker.inject(
            JobStop::default(),
            DiagnosticResult {
                uri: uri.into(),
                version: 1,
                findings: Some(Vec::new()),
                source: "".into(),
                stop: JobStop::default(),
                lines: None,
            },
        );
        assert!(server
            .diagnostics
            .poll(
                &server.analysis,
                false,
                true,
                None,
                Instant::now(),
                Encoding::Value
            )
            .is_empty());
    }
}

#[cfg(test)]
mod wake_tests {
    use super::*;

    /// A full worker pool waits for a completion, which wakes the host;
    /// reporting its queue as due would make hosts poll back to back.
    #[test]
    fn a_saturated_closed_file_queue_reports_no_deadline() {
        let mut scheduler = WorkspaceDiagnosticScheduler::new(BackgroundWake::default());
        scheduler.enable_with_workers(1);
        scheduler.sweep = None;
        let resume = Instant::now();
        scheduler.file_changed("BP/entities/a.json");
        assert_eq!(scheduler.next_due(resume), Some(resume));
        scheduler.saturated = true;
        assert_eq!(scheduler.next_due(resume), None);
    }
}
