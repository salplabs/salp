//! Background analysis: debounced diagnostics and semantic-token requests.
//!
//! Jobs run on a [`Worker`]: a thread on native hosts and inline at submit
//! time on WASM, which has no threads. Debouncing, superseding, cancellation
//! and stale-result checks are shared by both. Results are validated on the
//! actor against the current document version and project revision before
//! anything is published.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::Duration;

use crate::outbound::{Encoding, Outbound};
use crate::rpc::error_response;
use crate::slots::{Slot, SlotId, Slots};
use crate::BackgroundWake;
use lsp_types::Range;
use salp_analysis::{
    run_diagnostics, run_index, run_semantic_tokens, Analysis, DiagnosticJob, DiagnosticResult,
    IndexJob, IndexResult, PublishDiagnostics, SemanticJob, SemanticResult,
};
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
const WORKER_QUEUE_CAPACITY: usize = 8;

/// The deadline limits starting new work, never delivery of completed work.
fn can_dispatch(deadline: Option<Instant>) -> bool {
    deadline.is_none_or(|deadline| Instant::now() < deadline)
}

// WASM runs jobs inline, so submission never fails there.
#[cfg_attr(target_arch = "wasm32", allow(dead_code))]
pub(crate) enum SubmitError<J> {
    /// The worker queue is full; retry later.
    Full(J),
    /// The worker is gone.
    Closed(J),
}

/// Jobs that wait for a worker thread. Unlike in a channel, those that nobody
/// needs any more can be taken out.
#[cfg(not(target_arch = "wasm32"))]
struct JobQueue<J> {
    /// The waiting jobs, or `None` once either side is gone.
    waiting: std::sync::Mutex<Option<std::collections::VecDeque<J>>>,
    changed: std::sync::Condvar,
}

#[cfg(not(target_arch = "wasm32"))]
impl<J> JobQueue<J> {
    fn waiting(&self) -> std::sync::MutexGuard<'_, Option<std::collections::VecDeque<J>>> {
        self.waiting
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    fn next(&self) -> Option<J> {
        let mut waiting = self.waiting();
        loop {
            if let Some(job) = waiting.as_mut()?.pop_front() {
                return Some(job);
            }
            waiting = self
                .changed
                .wait(waiting)
                .unwrap_or_else(|poisoned| poisoned.into_inner());
        }
    }
}

/// Closes the queue when the worker or its thread goes away.
#[cfg(not(target_arch = "wasm32"))]
struct QueueEnd<J>(Arc<JobQueue<J>>);

#[cfg(not(target_arch = "wasm32"))]
impl<J> Drop for QueueEnd<J> {
    fn drop(&mut self) {
        let jobs = self.0.waiting().take();
        self.0.changed.notify_all();
        drop(jobs);
    }
}

/// Runs jobs off the actor where the platform allows it.
pub(crate) struct Worker<J, R> {
    #[cfg(not(target_arch = "wasm32"))]
    jobs: QueueEnd<J>,
    #[cfg(not(target_arch = "wasm32"))]
    results: std::sync::mpsc::Receiver<R>,
    #[cfg(target_arch = "wasm32")]
    run: fn(J) -> R,
    /// Accepted jobs with no result collected yet. The actor keeps pending
    /// requests as IDs until a worker is free, so they hold no database view.
    #[cfg(not(target_arch = "wasm32"))]
    outstanding: usize,
    /// Results produced inline (WASM) or injected by tests.
    done: Vec<R>,
}

impl<J, R> std::fmt::Debug for Worker<J, R> {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Worker").finish_non_exhaustive()
    }
}

impl<J: Send + 'static, R: Send + 'static> Worker<J, R> {
    pub(crate) fn spawn(name: &str, run: fn(J) -> R, wake: BackgroundWake) -> Self {
        #[cfg(not(target_arch = "wasm32"))]
        {
            let jobs = Arc::new(JobQueue {
                waiting: std::sync::Mutex::new(Some(Default::default())),
                changed: Default::default(),
            });
            let queue = QueueEnd(Arc::clone(&jobs));
            let (results, result_receiver) = std::sync::mpsc::channel::<R>();
            std::thread::Builder::new()
                .name(name.into())
                .spawn(move || {
                    while let Some(job) = queue.0.next() {
                        if results.send(run(job)).is_err() {
                            break;
                        }
                        wake.notify();
                    }
                })
                .expect("failed to start LSP worker thread");
            Self {
                jobs: QueueEnd(jobs),
                results: result_receiver,
                outstanding: 0,
                done: Vec::new(),
            }
        }
        #[cfg(target_arch = "wasm32")]
        {
            let _ = (name, wake, WORKER_QUEUE_CAPACITY);
            Self {
                run,
                done: Vec::new(),
            }
        }
    }

    fn available(&self) -> bool {
        #[cfg(not(target_arch = "wasm32"))]
        {
            self.outstanding == 0
        }
        #[cfg(target_arch = "wasm32")]
        {
            true
        }
    }

    pub(crate) fn submit(&mut self, job: J) -> Result<(), SubmitError<J>> {
        #[cfg(not(target_arch = "wasm32"))]
        {
            let queue = &self.jobs.0;
            match queue.waiting().as_mut() {
                None => return Err(SubmitError::Closed(job)),
                Some(waiting) if waiting.len() >= WORKER_QUEUE_CAPACITY => {
                    return Err(SubmitError::Full(job))
                }
                Some(waiting) => waiting.push_back(job),
            }
            self.outstanding += 1;
            queue.changed.notify_one();
            Ok(())
        }
        #[cfg(target_arch = "wasm32")]
        {
            self.done.push((self.run)(job));
            Ok(())
        }
    }

    /// Drop the jobs that have not started and are of no use any more. Each
    /// holds a database handle, and an edit waits until all of them are gone,
    /// while the job that is running can take long to finish without one.
    pub(crate) fn drop_waiting(&mut self, is_cancelled: fn(&J) -> bool) {
        #[cfg(not(target_arch = "wasm32"))]
        if let Some(waiting) = self.jobs.0.waiting().as_mut() {
            let before = waiting.len();
            waiting.retain(|job| !is_cancelled(job));
            self.outstanding -= before - waiting.len();
        }
        #[cfg(target_arch = "wasm32")]
        let _ = is_cancelled;
    }

    /// Results finished since the last call.
    pub(crate) fn completed(&mut self) -> Vec<R> {
        #[cfg(not(target_arch = "wasm32"))]
        let done = {
            let mut done = std::mem::take(&mut self.done);
            let injected = done.len();
            done.extend(self.results.try_iter());
            self.outstanding -= done.len() - injected;
            done
        };
        #[cfg(target_arch = "wasm32")]
        let done = std::mem::take(&mut self.done);
        done
    }

    #[cfg(test)]
    pub(crate) fn inject(&mut self, result: R) {
        self.done.push(result);
    }
}

/// Parallel native workers for independent closed-file diagnostic jobs.
///
/// Open-document analysis stays on a single [`Worker`] so interactive edits
/// keep a predictable latency budget. Workspace sweeps fan out across a small
/// pool because each [`DiagnosticJob`] already owns an immutable database view.
pub(crate) struct WorkerPool<J, R> {
    workers: Vec<Worker<J, R>>,
    next: usize,
}

impl<J, R> std::fmt::Debug for WorkerPool<J, R> {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("WorkerPool")
            .field("workers", &self.workers.len())
            .finish_non_exhaustive()
    }
}

impl<J: Send + 'static, R: Send + 'static> WorkerPool<J, R> {
    pub(crate) fn spawn(name: &str, run: fn(J) -> R, workers: usize, wake: BackgroundWake) -> Self {
        let workers = workers.max(1);
        Self {
            workers: (0..workers)
                .map(|index| Worker::spawn(&format!("{name}-{index}"), run, wake.clone()))
                .collect(),
            next: 0,
        }
    }

    pub(crate) fn worker_count(&self) -> usize {
        self.workers.len()
    }

    pub(crate) fn submit(&mut self, mut job: J) -> Result<(), SubmitError<J>> {
        let count = self.workers.len();
        for attempt in 0..count {
            let index = (self.next + attempt) % count;
            if !self.workers[index].available() {
                continue;
            }
            match self.workers[index].submit(job) {
                Ok(()) => {
                    self.next = (index + 1) % count;
                    return Ok(());
                }
                Err(SubmitError::Full(rejected)) => job = rejected,
                Err(SubmitError::Closed(rejected)) => return Err(SubmitError::Closed(rejected)),
            }
        }
        Err(SubmitError::Full(job))
    }

    /// See [`Worker::drop_waiting`].
    pub(crate) fn drop_waiting(&mut self, is_cancelled: fn(&J) -> bool) {
        for worker in &mut self.workers {
            worker.drop_waiting(is_cancelled);
        }
    }

    pub(crate) fn completed(&mut self) -> Vec<R> {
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
    /// Cancel flag of the job handed to the worker but not yet collected.
    in_flight: Option<Arc<AtomicBool>>,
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

    /// A new version of `uri` is about to be written: cancel its running job
    /// so the worker releases its database handle instead of finishing stale
    /// work while the write waits for it.
    pub(crate) fn cancel_in_flight(&mut self, uri: &str) {
        if let Some(id) = self.documents.find(uri) {
            cancel(&mut self.documents.get_mut(id).in_flight);
            self.documents.release(id);
        }
        self.worker.drop_waiting(DiagnosticJob::is_cancelled);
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

    /// A newer version supersedes the in-flight job: its flag is set so the
    /// worker can skip it, and its result is no longer the one `poll` accepts.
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
        cancel(&mut document.in_flight);
        document.pending = Some((version, Instant::now() + delay));
    }

    /// A closed document must not receive a late result, even if it is
    /// reopened at the same version.
    pub(crate) fn cancel_document(&mut self, uri: &str) {
        if let Some(id) = self.documents.find(uri) {
            let document = self.documents.get_mut(id);
            document.pending = None;
            cancel(&mut document.in_flight);
            self.documents.release(id);
            self.worker.drop_waiting(DiagnosticJob::is_cancelled);
        }
    }

    /// Start due jobs and publish finished ones. With `dispatch` false (a
    /// project update is still pending) finished results are kept for a later
    /// poll instead of being published against the previous project view.
    pub(crate) fn poll(
        &mut self,
        analysis: &Analysis,
        force: bool,
        dispatch: bool,
        deadline: Option<Instant>,
        encoding: Encoding,
    ) -> Vec<Outbound> {
        let now = Instant::now();
        let revision = analysis.project_revision();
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
            let cancelled = Arc::new(AtomicBool::new(false));
            let job = analysis
                .document_version(uri)
                .filter(|&v| v == version)
                .and_then(|_| analysis.prepare_document_diagnostics(uri, Arc::clone(&cancelled)));
            let Some(job) = job else {
                self.documents.release(id);
                continue;
            };
            match self.worker.submit(job) {
                Ok(()) => {
                    #[cfg(test)]
                    self.submitted.push(self.documents.key(id).to_owned());
                    self.documents.get_mut(id).in_flight = Some(cancelled);
                }
                Err(SubmitError::Full(_)) => {
                    // A full queue cannot take the remaining jobs either.
                    self.documents.get_mut(id).pending = Some((version, now));
                    break;
                }
                Err(SubmitError::Closed(_)) => {
                    self.documents.release(id);
                    break;
                }
            }
        }
        if !dispatch {
            return Vec::new();
        }
        let mut responses = Vec::new();
        for result in self.worker.completed() {
            // Only the job currently in flight for a document may publish. A
            // superseded or closed job's flag no longer matches, even when the
            // document was reopened at the same version.
            let Some(id) = self.documents.find(&result.uri).filter(|&id| {
                self.documents
                    .get(id)
                    .in_flight
                    .as_ref()
                    .is_some_and(|cancelled| Arc::ptr_eq(cancelled, &result.cancelled))
            }) else {
                continue;
            };
            self.documents.get_mut(id).in_flight = None;
            self.documents.release(id);
            let current = analysis.document_version(&result.uri) == Some(result.version);
            if !current || result.cancelled.load(Ordering::Acquire) || result.revision != revision {
                continue;
            }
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
        self.track_in_flight(&result.uri, Arc::clone(&result.cancelled));
        self.worker.inject(result);
    }

    #[cfg(test)]
    pub(crate) fn track_in_flight(&mut self, uri: &str, cancelled: Arc<AtomicBool>) {
        let id = self.documents.intern(uri);
        self.documents.get_mut(id).in_flight = Some(cancelled);
    }
}

/// Set a job's cancel flag and forget it.
fn cancel(in_flight: &mut Option<Arc<AtomicBool>>) {
    if let Some(cancelled) = in_flight.take() {
        cancelled.store(true, Ordering::Release);
    }
}

/// Wait for the project to settle before a workspace sweep starts...
pub(crate) const WORKSPACE_SWEEP_DEBOUNCE: Duration = Duration::from_millis(500);
/// ...but never postpone it longer than this while changes keep arriving.
const WORKSPACE_SWEEP_MAX_DELAY: Duration = Duration::from_secs(3);
/// A due sweep waits this long at most for the index worker. Edits that keep
/// cancelling its build then get the fold on the actor, as before the worker.
const WORKSPACE_INDEX_MAX_WAIT: Duration = Duration::from_secs(1);

/// What the client shows for a closed file.
#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
enum Published {
    /// Nothing, or an empty list.
    #[default]
    Nothing,
    /// The diagnostics of an editor that just closed the file. The next
    /// result replaces them, even when empty.
    Editor,
    /// Our diagnostics, by fingerprint.
    Diagnostics(u64),
}

/// A closed project file's diagnostic state.
#[derive(Debug, Default)]
struct ClosedFile {
    queued: bool,
    in_flight: Option<Arc<AtomicBool>>,
    published: Published,
    cached_wire: Option<(String, Vec<u8>)>,
}

impl Slot for ClosedFile {
    fn is_idle(&self) -> bool {
        !self.queued
            && self.in_flight.is_none()
            && self.published == Published::Nothing
            && self.cached_wire.is_none()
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
    pub(crate) wake: BackgroundWake,
    worker: Option<WorkerPool<DiagnosticJob, DiagnosticResult>>,
    files: Slots<ClosedFile>,
    /// Files left to analyze, in descending path order: the next is last.
    queue: Vec<SlotId>,
    /// Files whose job the workers hold; at most the pool's queue capacity.
    in_flight: Vec<SlotId>,
    /// The last dispatch found the pool's queues full. Queued files then
    /// wait for a worker completion, which wakes the host, not a deadline.
    saturated: bool,
    /// When the next sweep starts, and when it was first requested.
    sweep: Option<(Instant, Instant)>,
    /// Builds a new revision's project index before a sweep reads it, so
    /// [`Analysis::sweep_inputs`] never folds every file on the actor.
    index: Option<Worker<IndexJob, IndexResult>>,
    /// Project revision of the index build in flight.
    indexing: Option<u64>,
    /// Latest project revision whose index is built.
    indexed: Option<u64>,
    /// When the due sweep started waiting for the index worker.
    index_wait: Option<Instant>,
    /// [`Analysis::sweep_inputs`] of the last planned sweep.
    swept: Option<salp_analysis::SweepInputs>,
    /// Compare once after the open documents finish. A real sweep still
    /// waits for its ordinary deadline.
    check_after_edit: bool,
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
            && (self.sweep.is_some() || !self.queue.is_empty() || !self.in_flight.is_empty())
    }

    /// When a poll can next make progress, given when closed-file work may
    /// resume after typing (`resume`). Running jobs wake the host through
    /// their workers, so only debounce and wait deadlines are reported.
    pub(crate) fn next_due(&self, resume: Instant) -> Option<Instant> {
        if !self.enabled() {
            return None;
        }
        let queued = (!self.queue.is_empty() && !self.saturated).then_some(resume);
        let sweep = self
            .sweep
            .filter(|_| self.queue.is_empty() && self.in_flight.is_empty())
            .map(|(due, _)| {
                let due = due.max(resume);
                // A sweep waiting for the index worker plans anyway once the
                // wait expires; the worker's completion wakes it sooner.
                self.index_wait
                    .map_or(due, |waiting| due.max(waiting + WORKSPACE_INDEX_MAX_WAIT))
            });
        queued.into_iter().chain(sweep).min()
    }

    /// Relative paths can be reused by the new project. Clear the old
    /// publications before queued work can replace their URIs or fingerprints.
    pub(crate) fn retire_root(&mut self, root: &str, responses: &mut Vec<Value>) {
        for id in self.in_flight.drain(..) {
            cancel(&mut self.files.get_mut(id).in_flight);
        }
        self.queue.clear();
        self.saturated = false;
        let files = std::mem::take(&mut self.files);
        for id in files.ids() {
            let file = files.get(id);
            if file.published != Published::Nothing {
                // A just-closed editor has no cached workspace notification.
                let uri = file.cached_wire.as_ref().map_or_else(
                    || salp_analysis::join_workspace_uri(root, files.key(id)),
                    |(uri, _)| uri.clone(),
                );
                responses.push(
                    Encoding::Value
                        .publish(&uri, None, &PublishDiagnostics::default())
                        .into_value(),
                );
            }
        }
    }

    /// Every file may have changed (a replaced workspace snapshot): the next
    /// sweep analyzes all closed files whatever its inputs compare as.
    pub(crate) fn invalidate(&mut self) {
        self.swept = None;
        self.sweep_started = false;
        self.request_sweep();
    }

    /// Project inputs changed: sweep again once they settle.
    pub(crate) fn request_sweep(&mut self) {
        if !self.enabled() {
            return;
        }
        let now = Instant::now();
        let first = self.sweep.map_or(now, |(_, first)| first);
        // Complete snapshots and first enable already provide a coherent
        // project. Only subsequent edits need the settle window.
        let delay = if !self.sweep_started {
            Duration::ZERO
        } else {
            WORKSPACE_SWEEP_DEBOUNCE
        };
        let due = (now + delay).min(first + WORKSPACE_SWEEP_MAX_DELAY);
        self.sweep = Some((due, first));
        // Script projects collect every importable path for the comparison.
        // Leave that work on the debounced sweep instead of the typing path.
        self.check_after_edit = self.swept.as_ref().is_some_and(|s| !s.has_script_inputs());
    }

    #[cfg(test)]
    pub(crate) fn take_submitted(&mut self) -> Vec<String> {
        std::mem::take(&mut self.submitted)
    }

    #[cfg(test)]
    pub(crate) fn swept_inputs(&self) -> Option<&salp_analysis::SweepInputs> {
        self.swept.as_ref()
    }

    /// Replace the pool with one that holds each job until an edit cancels it.
    #[cfg(test)]
    pub(crate) fn hold_jobs(&mut self) {
        fn hold(job: DiagnosticJob) -> DiagnosticResult {
            let started = Instant::now();
            while !job.is_cancelled() && started.elapsed() < Duration::from_secs(10) {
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
        (self.queue.len(), self.in_flight.len())
    }

    /// Queue `id` in path order, once.
    fn enqueue(&mut self, id: SlotId) {
        let file = self.files.get_mut(id);
        // An edit can supersede an uncollected result. Retire its slot
        // before dispatch can replace the flag used to match that result.
        if file.in_flight.is_some() {
            cancel(&mut file.in_flight);
            self.in_flight.retain(|&running| running != id);
        }
        if std::mem::replace(&mut file.queued, true) {
            return;
        }
        let files = &self.files;
        let path = files.key(id);
        let position = self
            .queue
            .binary_search_by(|&queued| path.cmp(files.key(queued)))
            .unwrap_or_else(|position| position);
        self.queue.insert(position, id);
    }

    fn dequeue(&mut self) -> Option<SlotId> {
        let id = self.queue.pop()?;
        self.files.get_mut(id).queued = false;
        Some(id)
    }

    /// An edit is about to write the database. Queued and running jobs each
    /// hold a database handle the write must wait for; cancelled jobs release
    /// theirs early. Their files are analyzed later.
    pub(crate) fn yield_to_edit(&mut self) {
        for id in std::mem::take(&mut self.in_flight) {
            cancel(&mut self.files.get_mut(id).in_flight);
            self.enqueue(id);
        }
        if let Some(worker) = &mut self.worker {
            worker.drop_waiting(DiagnosticJob::is_cancelled);
        }
        // The queues are empty now, so nothing has to wait for a completion,
        // which could come while typing still keeps closed files waiting.
        self.saturated = false;
    }

    /// A project file's text changed on disk (or it was created or deleted).
    pub(crate) fn file_changed(&mut self, relative_path: &str) {
        if self.enabled() {
            let id = self.files.intern(relative_path);
            self.enqueue(id);
        }
    }

    /// An editor opened the file; its own diagnostics replace ours.
    pub(crate) fn document_opened(&mut self, relative_path: &str) {
        let Some(id) = self.files.find(relative_path) else {
            return;
        };
        if std::mem::take(&mut self.files.get_mut(id).queued) {
            self.queue.retain(|&queued| queued != id);
        }
        self.in_flight.retain(|&running| running != id);
        let file = self.files.get_mut(id);
        cancel(&mut file.in_flight);
        file.published = Published::Nothing;
        file.cached_wire = None;
        self.files.release(id);
    }

    /// An editor closed the file; analyze its project version again.
    pub(crate) fn document_closed(&mut self, relative_path: &str) {
        if self.enabled() {
            let id = self.files.intern(relative_path);
            self.enqueue(id);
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
        file.cached_wire = None;
        if published != Published::Nothing {
            if let Some(uri) = analysis.project_file_uri(self.files.key(id)) {
                if !analysis.is_open(&uri) {
                    responses.push(encoding.publish(&uri, None, &PublishDiagnostics::default()));
                }
            }
        }
        self.files.release(id);
    }

    /// Body-only edits often leave no closed-file work. Check the same
    /// inputs as a full sweep after open diagnostics have warmed the index.
    /// Never start closed-file jobs here or consume their debounce window.
    pub(crate) fn finish_unchanged_edit(&mut self, analysis: &Analysis, deadline: Option<Instant>) {
        if !self.check_after_edit
            || self.sweep.is_none()
            || !self.queue.is_empty()
            || !self.in_flight.is_empty()
            || !can_dispatch(deadline)
        {
            return;
        }
        let ready = self.index_ready(analysis, Instant::now());
        // A speculative build must not extend the next actual sweep deadline.
        self.index_wait = None;
        if ready {
            self.check_after_edit = false;
            if self.indexed == Some(analysis.project_revision())
                && self.swept == analysis.sweep_inputs()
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
        let sweep_due = self.sweep.is_some_and(|(due, _)| force || due <= now);
        if dispatch
            && sweep_due
            && self.queue.is_empty()
            && self.in_flight.is_empty()
            && self.index_ready(analysis, now)
        {
            self.sweep = None;
            self.index_wait = None;
            let inputs = analysis.sweep_inputs();
            if inputs.is_some() && inputs == self.swept {
                // Changed files were queued individually.
                self.collect(analysis, &mut responses, encoding);
                return responses;
            }
            let scripts_only = inputs
                .as_ref()
                .zip(self.swept.as_ref())
                .is_some_and(|(inputs, swept)| inputs.same_bedrock_inputs(swept));
            self.swept = inputs;
            self.sweep_started = true;
            self.plan_sweep(analysis, scripts_only, encoding, &mut responses);
        }
        if dispatch {
            self.dispatch(analysis, deadline, encoding, &mut responses);
        }
        self.collect(analysis, &mut responses, encoding);
        responses
    }

    /// Whether the sweep may plan: the current revision's project index is
    /// built, or the index worker had [`WORKSPACE_INDEX_MAX_WAIT`] to build
    /// it, or is gone. Otherwise the worker builds it, and a later poll plans.
    fn index_ready(&mut self, analysis: &Analysis, now: Instant) -> bool {
        let revision = analysis.project_revision();
        for attempt in 0..2 {
            let Some(index) = self.index.as_mut() else {
                return true;
            };
            for result in index.completed() {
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
            // A threadless worker builds at submit time; look once more.
            if attempt == 0 && self.indexing.is_none() {
                let Some(job) = analysis.prepare_index() else {
                    // Without a project there is no index to build.
                    return true;
                };
                match index.submit(job) {
                    Ok(()) => self.indexing = Some(revision),
                    Err(SubmitError::Full(_)) => {}
                    Err(SubmitError::Closed(_)) => {
                        // The worker panicked: fold on the actor from now on.
                        self.index = None;
                        return true;
                    }
                }
            }
        }
        let waiting = *self.index_wait.get_or_insert(now);
        if now.saturating_duration_since(waiting) < WORKSPACE_INDEX_MAX_WAIT {
            return false;
        }
        // The next sweep submits a build of its own revision, even if this
        // one is still running, or its worker died while building it.
        self.indexing = None;
        true
    }

    /// Clear files that were deleted (or opened) since they last published,
    /// then queue the affected language families in path order.
    fn plan_sweep(
        &mut self,
        analysis: &Analysis,
        scripts_only: bool,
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
                    && self.files.get(id).published != Published::Nothing
            })
            .collect::<Vec<_>>();
        for id in stale {
            self.clear(id, analysis, encoding, responses);
        }
        // Script diagnostics depend on imported JSON and compiler/package
        // inputs too. Preserve those updates without re-running unrelated
        // Bedrock validation when declarations and settings stayed equal.
        let queued = self.files.intern_sorted(closed.into_iter().filter(|path| {
            !scripts_only
                || salp_analysis::Language::detect(path, "") == salp_analysis::Language::Script
        }));
        for &id in &queued {
            self.files.get_mut(id).queued = true;
        }
        self.queue = queued;
        self.queue.reverse();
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
            if !self
                .worker
                .as_ref()
                .expect("enabled")
                .workers
                .iter()
                .any(Worker::available)
            {
                self.saturated = true;
                break;
            }
            let Some(id) = self.dequeue() else {
                break;
            };
            let cancelled = Arc::new(AtomicBool::new(false));
            let Some(job) = analysis
                .prepare_project_file_diagnostics(self.files.key(id), Arc::clone(&cancelled))
            else {
                self.clear(id, analysis, encoding, responses);
                continue;
            };
            if analysis.is_open(job.uri()) {
                self.files.release(id);
                continue;
            }
            #[cfg(test)]
            let uri = job.uri().to_owned();
            let worker = self.worker.as_mut().expect("enabled");
            match worker.submit(job) {
                Ok(()) => {
                    #[cfg(test)]
                    self.submitted.push(uri);
                    self.files.get_mut(id).in_flight = Some(cancelled);
                    self.in_flight.push(id);
                }
                Err(SubmitError::Full(_)) => {
                    self.enqueue(id);
                    self.saturated = true;
                    break;
                }
                Err(SubmitError::Closed(_)) => {
                    self.files.release(id);
                    break;
                }
            }
        }
    }

    fn collect(&mut self, analysis: &Analysis, responses: &mut Vec<Outbound>, encoding: Encoding) {
        let completed = self.worker.as_mut().expect("enabled").completed();
        if !completed.is_empty() {
            self.saturated = false;
        }
        for result in completed {
            // Results match their job by cancel flag, not by path.
            let Some(position) = self.in_flight.iter().position(|&id| {
                self.files
                    .get(id)
                    .in_flight
                    .as_ref()
                    .is_some_and(|cancelled| Arc::ptr_eq(cancelled, &result.cancelled))
            }) else {
                continue;
            };
            let id = self.in_flight.swap_remove(position);
            self.files.get_mut(id).in_flight = None;
            // A result from an older project revision is still the best
            // answer for this file until the follow-up sweep replaces it.
            let Some(findings) = result
                .findings
                .as_deref()
                .filter(|_| !result.cancelled.load(Ordering::Acquire))
                .filter(|_| !analysis.is_open(&result.uri))
            else {
                self.files.release(id);
                continue;
            };
            if findings.is_empty() {
                self.clear(id, analysis, encoding, responses);
                continue;
            }
            // Fingerprint the wire form before writing it, so an unchanged
            // file never reaches the writer.
            let diagnostics = result.publish_diagnostics().expect("findings");
            let fingerprint = Published::Diagnostics(diagnostics.fingerprint());
            let file = self.files.get_mut(id);
            if file.published != fingerprint {
                file.published = fingerprint;
                let outbound = encoding.publish(&result.uri, None, &diagnostics);
                if let Ok(json) = outbound.clone().into_encoded() {
                    file.cached_wire = Some((result.uri.clone(), json.into_bytes()));
                } else {
                    file.cached_wire = Some((
                        result.uri.clone(),
                        outbound.clone().into_json().into_bytes(),
                    ));
                }
                responses.push(outbound);
            }
        }
    }

    /// Pre-seed closed-file diagnostics from a persisted startup snapshot.
    ///
    /// Emits pre-encoded `publishDiagnostics` notifications immediately so UI
    /// problem counts and markers appear without waiting for a full workspace
    /// sweep. When `skip_sweep` is true (verified fresh via `metadata_batch`),
    /// the pending initial sweep is suppressed until a real edit occurs.
    pub(crate) fn seed_cached_diagnostics(
        &mut self,
        entries: Vec<(String, String, Vec<u8>)>,
        skip_sweep: bool,
    ) -> Vec<Outbound> {
        let mut responses = Vec::with_capacity(entries.len());
        for (path, uri, payload) in entries {
            let Ok(json) = String::from_utf8(payload) else {
                continue;
            };
            let id = self.files.intern(&path);
            let file = self.files.get_mut(id);
            file.published = Published::Editor;
            file.cached_wire = Some((uri, json.as_bytes().to_vec()));
            responses.push(Outbound::json(json));
        }
        if skip_sweep {
            self.sweep = None;
            self.sweep_started = true;
            self.queue.clear();
        }
        responses
    }

    /// Export currently published closed-file diagnostics as `(path, uri, wire_json)`
    /// tuples suitable for persisting in `salp_cache::WorkspaceStartupSnapshot`.
    pub(crate) fn export_published_diagnostics(&self) -> Vec<(String, String, Vec<u8>)> {
        self.files
            .ids()
            .filter_map(|id| {
                let file = self.files.get(id);
                let (uri, payload) = file.cached_wire.as_ref()?;
                Some((self.files.key(id).to_owned(), uri.clone(), payload.clone()))
            })
            .collect()
    }

    #[cfg(test)]
    pub(crate) fn track_in_flight(&mut self, relative_path: &str, cancelled: Arc<AtomicBool>) {
        let id = self.files.intern(relative_path);
        self.files.get_mut(id).in_flight = Some(cancelled);
        self.in_flight.push(id);
    }

    #[cfg(test)]
    pub(crate) fn is_queued(&self, relative_path: &str) -> bool {
        self.files
            .find(relative_path)
            .is_some_and(|id| self.files.get(id).queued)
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
    due: Option<Instant>,
    cancelled: Arc<AtomicBool>,
}

#[derive(Debug)]
pub(crate) struct TokenReply {
    pub(crate) packed: bool,
    pub(crate) id: Value,
    pub(crate) previous_result_id: Option<String>,
}

impl SemanticRequest {
    fn terminate(&mut self, responses: &mut Vec<Value>, code: i32, message: &str) {
        self.cancelled.store(true, Ordering::Release);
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
        self.requests.iter().filter_map(|request| request.due).min()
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
                due: Some(due),
                cancelled: Arc::default(),
            });
        }
    }

    pub(crate) fn cancel(&mut self, id: &Value) -> Vec<Value> {
        for (i, request) in self.requests.iter_mut().enumerate() {
            if let Some(j) = request.replies.iter().position(|r| r.id == *id) {
                let reply = request.replies.remove(j);
                if request.replies.is_empty() {
                    request.cancelled.store(true, Ordering::Release);
                    self.requests.remove(i);
                    self.worker.drop_waiting(SemanticJob::is_cancelled);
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
        if !responses.is_empty() {
            self.worker.drop_waiting(SemanticJob::is_cancelled);
        }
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
                || !request.due.is_some_and(|due| force || due <= now)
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
                Arc::clone(&request.cancelled),
            ) else {
                return true;
            };
            match self.worker.submit(job) {
                Ok(()) => {
                    request.due = None;
                    full = !self.worker.available();
                }
                Err(SubmitError::Full(_)) => full = true,
                Err(SubmitError::Closed(_)) => {
                    request.terminate(&mut responses, -32603, "semantic-token worker disconnected");
                    return false;
                }
            }
            true
        });
        // A worker without a thread has its answers already.
        finished.extend(self.worker.completed());
        let mut completed = Vec::new();
        for result in finished {
            // The cancellation flag lives through delivery. Its identity is
            // unique even across a close/reopen with reused version and id.
            let Some(i) = self
                .requests
                .iter()
                .position(|r| r.due.is_none() && Arc::ptr_eq(&r.cancelled, &result.cancelled))
            else {
                continue;
            };
            let mut request = self.requests.remove(i);
            let current = analysis.document_version(&request.uri) == Some(result.version);
            match result.tokens {
                Some(tokens) if current && !result.cancelled.load(Ordering::Acquire) => completed
                    .push(CompletedTokens {
                        replies: request.replies,
                        uri: request.uri,
                        version: request.version,
                        range: request.range,
                        tokens,
                    }),
                _ => request.terminate(&mut responses, -32800, "document changed"),
            }
        }
        (responses, completed)
    }

    #[cfg(test)]
    pub(crate) fn inject(&mut self, id: Value, mut result: SemanticResult) {
        if let Some(request) = self
            .requests
            .iter_mut()
            .find(|r| r.replies.iter().any(|reply| reply.id == id))
        {
            request.due = None;
            if !result.cancelled.load(Ordering::Acquire) {
                result.cancelled = Arc::clone(&request.cancelled);
            }
        }
        self.worker.inject(result);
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
        let original = Arc::clone(&scheduler.requests[0].cancelled);
        assert_eq!(scheduler.cancel(&json!(1))[0]["id"], json!(1));
        assert!(!original.load(Ordering::Acquire));
        scheduler.schedule(json!(1), uri.into(), 1, Some(Range::default()), None, due);
        assert_eq!(scheduler.requests.len(), 2);
        scheduler.requests[0].due = None;
        scheduler.worker.inject(SemanticResult {
            version: 1,
            tokens: Some(Box::new([0, 0, 4, 0, 0])),
            cancelled: original,
        });
        let (errors, done) = scheduler.poll(&analysis, false, Some(Instant::now()));
        assert!(errors.is_empty());
        assert_eq!(done.len(), 1);
        assert_eq!(done[0].replies.len(), 2);
        assert!(done[0].replies.iter().any(|r| r.id == json!("1")));
        assert!(done[0].replies.iter().any(|r| r.id == json!(3)));
        let last = Arc::clone(&scheduler.requests[0].cancelled);
        assert_eq!(scheduler.cancel_document(uri)[0]["id"], json!(1));
        assert!(last.load(Ordering::Acquire));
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
        let mut worker = Worker::spawn("wake-test", |value: u32| value + 1, wake.clone());
        assert!(worker.submit(41).is_ok());
        rx.recv_timeout(Duration::from_secs(2))
            .expect("worker must wake the host");
        assert!(cursor.poll(&waker).is_ready());
        assert_eq!(worker.completed(), vec![42]);
    }

    #[cfg(not(target_arch = "wasm32"))]
    #[test]
    fn waiting_jobs_that_were_cancelled_let_go_of_what_they_hold() {
        struct Job {
            cancelled: bool,
            started: std::sync::mpsc::Sender<()>,
            go: std::sync::mpsc::Receiver<()>,
            _database: Arc<()>,
        }
        fn run(job: Job) {
            let _ = job.started.send(());
            let _ = job.go.recv();
        }
        let database = Arc::new(());
        let mut worker = Worker::spawn("drop-test", run, BackgroundWake::default());
        let (started, has_started) = std::sync::mpsc::channel();
        let mut submit = |cancelled| {
            let (go, wait) = std::sync::mpsc::channel();
            let job = Job {
                cancelled,
                started: started.clone(),
                go: wait,
                _database: Arc::clone(&database),
            };
            assert!(worker.submit(job).is_ok());
            go
        };
        let first = submit(true);
        has_started.recv().unwrap();
        let _second = submit(true);
        let _third = submit(false);
        assert_eq!(Arc::strong_count(&database), 4);
        worker.drop_waiting(|job| job.cancelled);
        // The running job and the one that is still of use keep theirs.
        assert_eq!(Arc::strong_count(&database), 3);
        first.send(()).unwrap();
        has_started.recv().unwrap();
    }

    #[test]
    fn complete_snapshots_start_promptly_but_later_edits_debounce() {
        let mut scheduler = WorkspaceDiagnosticScheduler::default();
        scheduler.enable_with_workers(1);
        assert!(scheduler.sweep.unwrap().0 <= Instant::now());
        scheduler.sweep_started = true;
        scheduler.sweep = None;
        let before = Instant::now();
        scheduler.request_sweep();
        assert!(scheduler.sweep.unwrap().0 >= before + WORKSPACE_SWEEP_DEBOUNCE);
        scheduler.invalidate();
        assert!(scheduler.sweep.unwrap().0 <= Instant::now());
    }

    #[test]
    fn edits_debounce_after_the_first_sweep_even_without_a_fingerprint() {
        let mut scheduler = WorkspaceDiagnosticScheduler::default();
        scheduler.enable_with_workers(1);
        scheduler.sweep_started = true;
        assert!(scheduler.swept.is_none());
        scheduler.sweep = None;
        let before = Instant::now();
        scheduler.request_sweep();
        assert!(scheduler.sweep.unwrap().0 >= before + WORKSPACE_SWEEP_DEBOUNCE);
    }

    #[test]
    fn a_new_sweep_waits_for_cancelled_and_queued_full_sweep_work() {
        let mut analysis = Analysis::try_new().unwrap();
        analysis
            .install_project(salp_analysis::WorkspaceSnapshot {
                root_uri: "file:///workspace".into(),
                config_source: r#"{"name":"test","packs":{"behaviorPack":"BP"}}"#.into(),
                files: Vec::new(),
                revision: 0,
            })
            .unwrap();
        let mut scheduler = WorkspaceDiagnosticScheduler::default();
        scheduler.enable();
        let pending = "BP/functions/pending.mcfunction";
        let running = "BP/functions/running.mcfunction";
        let cancelled = Arc::new(AtomicBool::new(false));
        scheduler.file_changed(pending);
        scheduler.track_in_flight(running, Arc::clone(&cancelled));
        scheduler.swept = analysis.sweep_inputs();
        scheduler.yield_to_edit();
        assert!(cancelled.load(Ordering::Acquire));
        assert!(scheduler.is_queued(running));
        scheduler.request_sweep();
        // The expired deadline prevents submission, making the partial sweep
        // deterministic. The newly requested script-only sweep must wait.
        scheduler.poll(&analysis, true, true, Some(Instant::now()), Encoding::Value);
        assert!(scheduler.is_queued(pending));
        assert!(scheduler.is_queued(running));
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
        analysis.commit_project(None);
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
        scheduler.swept = analysis.sweep_inputs();
        assert!(scheduler.swept.as_ref().unwrap().has_script_inputs());
        scheduler.request_sweep();
        assert!(!scheduler.check_after_edit);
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
        let due = scheduler.sweep;
        let limit = Instant::now() + Duration::from_secs(10);
        while scheduler.check_after_edit && Instant::now() < limit {
            scheduler.finish_unchanged_edit(&analysis, None);
            std::thread::sleep(Duration::from_millis(1));
        }
        assert!(!scheduler.check_after_edit);
        assert_eq!(scheduler.sweep, due);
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
    fn sweeps_stop_waiting_for_an_index_worker_that_never_answers() {
        fn die(_: IndexJob) -> IndexResult {
            panic!("index worker died");
        }
        let mut analysis = entity_project();
        let mut scheduler = WorkspaceDiagnosticScheduler::default();
        scheduler.enable_with_workers(1);
        scheduler.index = Some(Worker::spawn(
            "salp-lsp-test-index",
            die,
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
        // The next sweep finds the worker gone and plans without waiting.
        redeclare(&mut analysis, &mut scheduler, "b");
        scheduler.poll(&analysis, true, true, None, Encoding::Value);
        assert!(scheduler.index.is_none());
        assert!(scheduler.sweep.is_none(), "planned in the same poll");
        drain(&mut scheduler, &analysis);
        assert_eq!(scheduler.take_submitted().len(), 1, "the sweep ran");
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

    #[test]
    fn closing_and_superseding_cancel_only_that_documents_job() {
        let mut scheduler = DiagnosticScheduler::new(BackgroundWake::default());
        let one = Arc::new(AtomicBool::new(false));
        let two = Arc::new(AtomicBool::new(false));
        scheduler.track_in_flight("file:///one.json", Arc::clone(&one));
        scheduler.track_in_flight("file:///two.json", Arc::clone(&two));
        scheduler.cancel_document("file:///one.json");
        assert!(one.load(Ordering::Acquire));
        assert!(!two.load(Ordering::Acquire));
        // A newer version supersedes the running job.
        scheduler.schedule("file:///two.json".into(), 2);
        assert!(two.load(Ordering::Acquire));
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
        let stale = Arc::new(AtomicBool::new(false));
        server.diagnostics.track_in_flight(uri, Arc::clone(&stale));
        // An edit supersedes the job, then the document is closed and
        // reopened at the version the stale job analyzed.
        server.diagnostics.schedule(uri.into(), 2);
        server.handle(json!({
            "method": "textDocument/didClose",
            "params": {"textDocument": {"uri": uri}}
        }));
        server.handle(open);
        stale.store(false, Ordering::Release);
        server.diagnostics.worker.inject(DiagnosticResult {
            uri: uri.into(),
            version: 1,
            revision: server.analysis.project_revision(),
            findings: Some(Vec::new()),
            source: "".into(),
            cancelled: stale,
            lines: None,
        });
        assert!(server
            .diagnostics
            .poll(&server.analysis, false, true, None, Encoding::Value)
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
        // An edit takes the waiting jobs out, which leaves room for others.
        scheduler.yield_to_edit();
        assert_eq!(scheduler.next_due(resume), Some(resume));
    }
}
