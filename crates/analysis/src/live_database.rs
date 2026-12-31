//! The analysis' own database. Jobs read snapshots of it, and a write tells
//! those it outdates to stop.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;

use crate::queries::{IndexInputs, SalpDatabase};

pub(crate) struct LiveDatabase {
    db: SalpDatabase,
    /// Shared with the jobs prepared since the last write.
    superseded: Arc<AtomicBool>,
}

impl LiveDatabase {
    pub fn new(db: SalpDatabase) -> Self {
        Self {
            db,
            superseded: Arc::default(),
        }
    }

    /// The only way to change what jobs read. It waits for none of them: those
    /// prepared before it stop at their next check. Call it for other changes
    /// that outdate their answers too, such as new rules.
    pub fn write(&mut self) -> &mut IndexInputs {
        if Arc::strong_count(&self.superseded) > 1 {
            self.superseded.store(true, Ordering::Release);
            self.superseded = Arc::default();
        }
        self.db.write()
    }

    /// For a job: set once a write outdates the snapshot it reads.
    pub fn superseded(&self) -> Arc<AtomicBool> {
        Arc::clone(&self.superseded)
    }
}

impl std::ops::Deref for LiveDatabase {
    type Target = SalpDatabase;
    fn deref(&self) -> &Self::Target {
        &self.db
    }
}
