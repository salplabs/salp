//! Browser permit requests and cancellation during publication.

use std::sync::atomic::Ordering;

use salp_protocol::{BuildStats, CommitPermit, HostError};

use super::{BuildSession, NextBuild, PreparedBuild, Refresh};
use crate::error::{self, invalid};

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

impl BuildSession {
    fn phase(&self) -> std::sync::MutexGuard<'_, Phase> {
        self.phase
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
    }

    pub(super) fn blocks_source_refresh(&self) -> bool {
        self.phase().blocks_source_refresh()
    }

    /// Keep encoded outputs for the next build when the browser refuses a permit.
    pub(super) fn cancel_permit(&self) {
        let mut phase = self.phase();
        if *phase == Phase::PermitRequested {
            *phase = Phase::Idle;
        }
    }

    pub(super) async fn prepare_build(
        &mut self,
        next: NextBuild,
    ) -> Result<PreparedBuild, HostError> {
        if self.cancel.load(Ordering::Acquire) {
            return Err(error::build(salp_project::BuildError::Cancelled));
        }
        let ticket = self.prepare_outputs(next.ticket).await?;
        *self.phase() = Phase::Computing;
        let result = if next.uncached {
            self.session.prepare_uncached_build(&self.pipeline).await
        } else {
            self.session.prepare_build(&self.pipeline).await
        };
        let prepared = result.map_err(|error| {
            *self.phase() = failure_phase(Phase::Computing, &error);
            error::build(error)
        })?;
        *self.phase() = Phase::PermitRequested;
        self.publish_effective_outputs(ticket, &prepared)
            .inspect_err(|_| {
                *self.phase() = Phase::Idle;
            })?;
        Ok(prepared)
    }

    pub(super) async fn commit(
        &mut self,
        permit: CommitPermit,
        _root_path: &str,
    ) -> Result<BuildStats, HostError> {
        if *self.phase() != Phase::PermitRequested {
            return Err(invalid(
                "commit requires a prepared build pending publication",
            ));
        }
        *self.phase() = Phase::Committing;
        let committed = self
            .session
            .commit_build(permit, &self.pipeline)
            .await
            .map_err(|error| {
                let stale = matches!(error, salp_project::BuildError::StaleRevision { .. });
                *self.phase() = if stale && self.session.awaits_commit() {
                    // The permit belongs to an earlier preparation.
                    Phase::PermitRequested
                } else {
                    failure_phase(Phase::Committing, &error)
                };
                error::build(error)
            })?;
        if self.refresh == Refresh::Unread {
            self.session.checking_sources();
        }
        *self.phase() = Phase::Committed;
        #[cfg(not(target_arch = "wasm32"))]
        super::after_commit(_root_path, &committed);
        self.session.flush_cache().await;
        Ok(self.with_dash_warnings(committed.report()))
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
