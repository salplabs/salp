//! The analysis' own database. Jobs read snapshots of it, and a write tells
//! those it outdates to stop.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;

use crate::queries::{IndexInputs, SalpDatabase};

/// Whether a job should stop. The job and whoever started it share it.
///
/// A stopped job has no result. Whoever still wants one starts another job,
/// which reads what is there by then.
#[derive(Debug, Clone, Default)]
pub struct JobStop {
    cancelled: Arc<AtomicBool>,
    /// Shared with all jobs that the same write outdates.
    outdated: Arc<AtomicBool>,
}

impl JobStop {
    fn when(outdated: &Arc<AtomicBool>) -> Self {
        Self {
            cancelled: Arc::default(),
            outdated: Arc::clone(outdated),
        }
    }

    /// Nobody wants the result any more.
    pub fn cancel(&self) {
        self.cancelled.store(true, Ordering::Release);
    }

    pub fn is_set(&self) -> bool {
        #[cfg(test)]
        tests::count_check(self);
        self.is_cancelled() || self.outdated.load(Ordering::Acquire)
    }

    pub fn is_cancelled(&self) -> bool {
        self.cancelled.load(Ordering::Acquire)
    }

    /// For work on the document's own text alone, which no write outdates.
    pub(crate) fn cancelled(&self) -> &Arc<AtomicBool> {
        &self.cancelled
    }

    /// Whether both belong to one job.
    pub fn is_same(&self, other: &Self) -> bool {
        Arc::ptr_eq(&self.cancelled, &other.cancelled)
    }
}

pub(crate) struct LiveDatabase {
    db: SalpDatabase,
    /// Raised by the next write.
    written: Arc<AtomicBool>,
    /// Raised by the next change of the configuration.
    reconfigured: Arc<AtomicBool>,
}

impl LiveDatabase {
    pub fn new(db: SalpDatabase) -> Self {
        Self {
            db,
            written: Arc::default(),
            reconfigured: Arc::default(),
        }
    }

    /// The only way to change what jobs read. It waits for none of them: those
    /// that read the project stop at their next check.
    pub fn write(&mut self) -> &mut IndexInputs {
        raise(&mut self.written);
        self.db.write()
    }

    /// Languages, rules or settings outside the database are about to change,
    /// which outdates the answers of all jobs.
    pub fn reconfigure(&mut self) {
        raise(&mut self.reconfigured);
        raise(&mut self.written);
    }

    /// For a job that reads the project.
    pub(crate) fn stop_on_write(&self) -> JobStop {
        JobStop::when(&self.written)
    }

    /// For a job that reads one document and the configuration.
    pub(crate) fn stop_on_reconfigure(&self) -> JobStop {
        JobStop::when(&self.reconfigured)
    }
}

/// Stop the jobs that share `flag`. Later ones get another.
fn raise(flag: &mut Arc<AtomicBool>) {
    if Arc::strong_count(flag) > 1 {
        flag.store(true, Ordering::Release);
        *flag = Arc::default();
    }
}

impl std::ops::Deref for LiveDatabase {
    type Target = SalpDatabase;
    fn deref(&self) -> &Self::Target {
        &self.db
    }
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use std::cell::Cell;

    type OnCheck = Box<dyn FnOnce(&JobStop)>;

    thread_local! {
        static CHECKS_LEFT: Cell<usize> = const { Cell::new(usize::MAX) };
        static ON_CHECK: Cell<Option<OnCheck>> = const { Cell::new(None) };
    }

    pub(super) fn count_check(stop: &JobStop) {
        CHECKS_LEFT.with(|left| match left.get().checked_sub(1) {
            Some(rest) => left.set(rest),
            None => {
                if let Some(action) = ON_CHECK.take() {
                    action(stop);
                }
            }
        });
    }

    /// Run a job that is cancelled at its check number `checks`, from zero.
    pub(crate) fn cancelled_at_check<T>(checks: usize, job: impl FnOnce() -> T) -> T {
        at_check(checks, JobStop::cancel, job)
    }

    pub(crate) fn at_check<T>(
        checks: usize,
        action: impl FnOnce(&JobStop) + 'static,
        job: impl FnOnce() -> T,
    ) -> T {
        CHECKS_LEFT.set(checks);
        ON_CHECK.set(Some(Box::new(action)));
        let result = job();
        CHECKS_LEFT.set(usize::MAX);
        ON_CHECK.set(None);
        result
    }

    #[test]
    fn writes_stop_project_jobs_and_configurations_stop_all() {
        let mut db = LiveDatabase::new(SalpDatabase::default());
        let (project, document) = (db.stop_on_write(), db.stop_on_reconfigure());
        db.write();
        assert!(project.is_set() && !document.is_set());
        let project = db.stop_on_write();
        assert!(!project.is_set(), "started after the write");
        db.reconfigure();
        assert!(project.is_set() && document.is_set());
    }
}
