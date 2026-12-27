//! Deep publication controller for a retained build session.
//!
//! Owns legal prepare/permit/commit sequencing and graph-readiness transitions.
//! Call sites ask for compute, commit, cancel, or publish — they do not step
//! phase vocabularies by hand.

use std::sync::{Arc, Mutex};

use salp_project::{build_stats_wire, ProjectBuildHost};
use salp_protocol::{BuildStats, CommitPermit, HostError};
use salp_std::BuiltinPipeline;

use crate::error::{self, invalid};

/// Publication phases mirrored for dispose/cancel without waiting on the actor.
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

    fn allows_dispose_cancel(self) -> bool {
        matches!(self, Self::Computing | Self::Idle)
    }
}

/// Whether the retained project graph matches current sources / a successful commit.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum GraphReadiness {
    /// Sources changed since the last successful commit graph.
    Stale { ever_built: bool },
    /// Waiting for publication. A watcher rescan can still invalidate it.
    Prepared { ever_built: bool },
    /// Last commit graph matches current sources.
    Current,
}

impl GraphReadiness {
    fn initial() -> Self {
        Self::Stale { ever_built: false }
    }

    fn mark_stale(self) -> Self {
        Self::Stale {
            ever_built: self.is_built(),
        }
    }

    fn committed(self) -> Self {
        match self {
            Self::Prepared { .. } => Self::Current,
            _ => Self::Stale { ever_built: true },
        }
    }

    fn is_current(self) -> bool {
        matches!(self, Self::Current)
    }

    fn is_built(self) -> bool {
        match self {
            Self::Current => true,
            Self::Prepared { ever_built } | Self::Stale { ever_built } => ever_built,
        }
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

/// Owns prepare → permit → commit legality for one build session.
pub(super) struct Publication {
    phase: Phase,
    graph: GraphReadiness,
    mirror: Arc<Mutex<Phase>>,
}

impl Publication {
    pub(super) fn new(mirror: Arc<Mutex<Phase>>) -> Self {
        let phase = Phase::Idle;
        if let Ok(mut guard) = mirror.lock() {
            *guard = phase;
        }
        Self {
            phase,
            graph: GraphReadiness::initial(),
            mirror,
        }
    }

    fn set_phase(&mut self, phase: Phase) {
        self.phase = phase;
        if let Ok(mut guard) = self.mirror.lock() {
            *guard = phase;
        }
    }

    pub(super) fn blocks_source_refresh(&self) -> bool {
        self.phase.blocks_source_refresh()
    }

    pub(super) fn allows_dispose_cancel(phase: Phase) -> bool {
        phase.allows_dispose_cancel()
    }

    pub(super) fn mark_graph_stale(&mut self) {
        self.graph = self.graph.mark_stale();
    }

    pub(super) fn graph_is_current(&self) -> bool {
        self.graph.is_current()
    }

    pub(super) fn graph_is_built(&self) -> bool {
        self.graph.is_built()
    }

    pub(super) fn cancel_permit(&mut self) {
        if self.phase == Phase::PermitRequested {
            self.set_phase(Phase::Idle);
        }
    }

    pub(super) fn reset_idle(&mut self) {
        self.set_phase(Phase::Idle);
    }

    /// Prepare outputs and enter the permit-requested state for the browser path.
    /// An `uncached` build writes every output again.
    pub(super) async fn compute_and_request_permit(
        &mut self,
        session: &mut ProjectBuildHost,
        pipeline: &BuiltinPipeline,
        uncached: bool,
    ) -> Result<(BuildStats, CommitPermit), HostError> {
        self.mark_graph_stale();
        self.set_phase(Phase::Computing);
        let prepared = if uncached {
            session.prepare_uncached_build(pipeline).await
        } else {
            session.prepare_build(pipeline).await
        };
        match prepared {
            Ok((stats, permit)) => {
                self.graph = GraphReadiness::Prepared {
                    ever_built: self.graph.is_built(),
                };
                self.set_phase(Phase::PermitRequested);
                Ok((build_stats_wire(&stats), permit))
            }
            Err(error) => {
                self.set_phase(failure_phase(self.phase, &error));
                Err(error::build(error))
            }
        }
    }

    /// Publish a previously prepared permit. Requires [`Phase::PermitRequested`].
    pub(super) async fn commit(
        &mut self,
        session: &mut ProjectBuildHost,
        pipeline: &BuiltinPipeline,
        permit: CommitPermit,
    ) -> Result<salp_project::BuildStats, HostError> {
        if self.phase != Phase::PermitRequested {
            return Err(invalid(
                "commit requires a prepared build pending publication",
            ));
        }
        self.set_phase(Phase::Committing);
        match session.commit_build(permit, pipeline).await {
            Ok(stats) => {
                self.graph = self.graph.committed();
                self.set_phase(Phase::Committed);
                Ok(stats)
            }
            Err(error) => {
                self.set_phase(failure_phase(self.phase, &error));
                Err(error::build(error))
            }
        }
    }

    #[cfg(test)]
    pub(super) fn force_phase_for_test(&mut self, phase: Phase) {
        self.set_phase(phase);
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
