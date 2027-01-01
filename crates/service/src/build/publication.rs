//! Permit and dependency graph state for one retained build session.

use std::sync::{atomic::Ordering, Arc, Mutex};

use salp_protocol::{BuildStats, CommitPermit, HostError};

use super::{BuildSession, NextBuild, Refresh};
use crate::error::{self, invalid};

pub(super) struct Prepared {
    pub stats: salp_project::BuildStats,
    pub permit: CommitPermit,
}

/// Dispose can read the phase without waiting on the actor.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum Phase {
    Idle,
    Computing,
    PermitRequested,
    Committing,
    Committed,
    RolledBack,
    RecoveryFailed,
}

impl Phase {
    fn blocks_source_refresh(self) -> bool {
        matches!(self, Self::PermitRequested | Self::Committing)
    }

    pub(super) fn allows_dispose_cancel(self) -> bool {
        matches!(self, Self::Computing | Self::Idle)
    }
}

fn failure_phase(phase: Phase, error: &salp_project::BuildError) -> Phase {
    use salp_project::BuildError;
    match error {
        BuildError::OutputRollback { .. } => Phase::RecoveryFailed,
        BuildError::Cancelled
        | BuildError::StaleRevision { .. }
        | BuildError::PermitConsumed { .. } => Phase::Idle,
        _ if phase == Phase::Committing => Phase::RolledBack,
        _ => Phase::Idle,
    }
}

pub(super) struct Publication {
    phase: Arc<Mutex<Phase>>,
    built: bool,
    /// The graph may match the sources before the permit is committed.
    matches_sources: bool,
}

impl Publication {
    pub(super) fn new(phase: Arc<Mutex<Phase>>) -> Self {
        Self {
            phase,
            built: false,
            matches_sources: false,
        }
    }

    fn phase(&self) -> std::sync::MutexGuard<'_, Phase> {
        self.phase
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
    }

    pub(super) fn blocks_source_refresh(&self) -> bool {
        self.phase().blocks_source_refresh()
    }

    pub(super) fn mark_graph_stale(&mut self) {
        self.matches_sources = false;
    }

    pub(super) fn graph_is_current(&self) -> bool {
        self.matches_sources && *self.phase() == Phase::Committed
    }

    pub(super) fn graph_is_built(&self) -> bool {
        self.built
    }

    /// Keep encoded outputs for the next build when the browser refuses a permit.
    pub(super) fn cancel_permit(&self) {
        let mut phase = self.phase();
        if *phase == Phase::PermitRequested {
            *phase = Phase::Idle;
        }
    }
}

impl BuildSession {
    pub(super) async fn prepare_build(&mut self, next: NextBuild) -> Result<Prepared, HostError> {
        if self.cancel.load(Ordering::Acquire) {
            return Err(error::build(salp_project::BuildError::Cancelled));
        }
        let ticket = self.prepare_outputs(next.ticket).await?;
        self.publication.mark_graph_stale();
        *self.publication.phase() = Phase::Computing;
        let result = if next.uncached {
            self.session.prepare_uncached_build(&self.pipeline).await
        } else {
            self.session.prepare_build(&self.pipeline).await
        };
        let (stats, permit) = result.map_err(|error| {
            *self.publication.phase() = failure_phase(Phase::Computing, &error);
            error::build(error)
        })?;
        self.publication.matches_sources = self.refresh != Refresh::Unread;
        *self.publication.phase() = Phase::PermitRequested;
        self.publish_effective_outputs(ticket);
        Ok(Prepared { stats, permit })
    }

    pub(super) async fn commit(
        &mut self,
        permit: CommitPermit,
        _root_path: &str,
    ) -> Result<BuildStats, HostError> {
        if *self.publication.phase() != Phase::PermitRequested {
            return Err(invalid(
                "commit requires a prepared build pending publication",
            ));
        }
        *self.publication.phase() = Phase::Committing;
        let stats = self
            .session
            .commit_build(permit, &self.pipeline)
            .await
            .map_err(|error| {
                *self.publication.phase() = failure_phase(Phase::Committing, &error);
                error::build(error)
            })?;
        self.publication.built = true;
        *self.publication.phase() = Phase::Committed;
        #[cfg(not(target_arch = "wasm32"))]
        super::after_commit(_root_path, &stats.published);
        self.session.flush_cache().await;
        Ok(self.report(&stats))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn failure_phase_uses_domain_error_and_publication_state() {
        let misleading =
            salp_project::BuildError::Other("plugin says rollback failed OutputRollback".into());
        assert_eq!(failure_phase(Phase::Computing, &misleading), Phase::Idle);
        assert_eq!(
            failure_phase(Phase::Committing, &misleading),
            Phase::RolledBack
        );
        assert_eq!(
            failure_phase(Phase::Committing, &salp_project::BuildError::Cancelled),
            Phase::Idle
        );
        let recovery = salp_project::BuildError::OutputRollback {
            cause: Box::new(salp_project::BuildError::Other("publication failed".into())),
            failures: vec![(
                "out/a.json".into(),
                salp_fs::FsError::Write {
                    path: "out/a.json".into(),
                    message: "opaque filesystem failure".into(),
                },
            )],
        };
        assert_eq!(
            failure_phase(Phase::Committing, &recovery),
            Phase::RecoveryFailed
        );
    }
}
