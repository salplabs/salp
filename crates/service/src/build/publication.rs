//! Browser permit requests and cancellation during publication.

use std::sync::atomic::Ordering;

use salp_protocol::{BuildStats, CommitPermit, HostError};

use super::{
    closed_session, BuildSession, BuildSessionId, BuildSessions, NextBuild, PreparedBuild, Refresh,
};
use crate::error::{self, invalid};

impl BuildSession {
    pub(super) async fn prepare_build(
        &mut self,
        next: NextBuild,
    ) -> Result<PreparedBuild, HostError> {
        if self.cancel.disposing.load(Ordering::SeqCst)
            || self.cancel.requested.load(Ordering::Acquire)
        {
            return Err(error::build(salp_project::BuildError::Cancelled));
        }
        let ticket = self.prepare_outputs(next.ticket).await?;
        self.session.abandon_prepared_build();
        let prepared = if next.uncached {
            self.session.prepare_uncached_build(&self.pipeline).await
        } else {
            self.session.prepare_build(&self.pipeline).await
        }
        .map_err(error::build)?;
        self.publish_effective_outputs(ticket, &prepared)
            .inspect_err(|_| self.session.abandon_prepared_build())?;
        Ok(prepared)
    }

    pub(super) async fn commit(
        &mut self,
        permit: CommitPermit,
        _root_path: &str,
    ) -> Result<BuildStats, HostError> {
        if !self.session.awaits_commit() {
            return Err(invalid(
                "commit requires a prepared build pending publication",
            ));
        }
        let committed = self
            .session
            .commit_build(permit, &self.pipeline)
            .await
            .map_err(|error| {
                // A stale request leaves the newer preparation available.
                if !matches!(error, salp_project::BuildError::StaleRevision { .. }) {
                    self.session.abandon_prepared_build();
                }
                error::build(error)
            })?;
        if self.refresh == Refresh::Unread {
            self.session.checking_sources();
        }
        #[cfg(not(target_arch = "wasm32"))]
        super::after_commit(_root_path, &committed);
        self.session.flush_cache().await;
        Ok(self.with_dash_warnings(committed.report()))
    }
}

impl BuildSessions {
    pub(crate) async fn build_session(
        &self,
        session_id: &BuildSessionId,
    ) -> Result<BuildStats, HostError> {
        let handles = self.lookup(session_id)?;
        let session_id = session_id.to_owned();
        let actor = handles.actor.clone();
        actor
            .call(move |entry| {
                Box::pin(async move {
                    let _operation = handles;
                    if entry.closed {
                        return Err(closed_session(&session_id));
                    }
                    #[cfg(not(target_arch = "wasm32"))]
                    _operation.ignore_outputs(entry);
                    let permit = entry.prepare().await?.into_permit();
                    if entry.closed {
                        entry.session.abandon_prepared_build();
                        return Err(error::build(salp_project::BuildError::Cancelled));
                    }
                    entry.commit(permit, _operation.admitted.root_path()).await
                })
            })
            .await?
    }

    pub(crate) async fn prepare_session(
        &self,
        session_id: &BuildSessionId,
    ) -> Result<(BuildStats, CommitPermit), HostError> {
        let handles = self.lookup(session_id)?;
        let session_id = session_id.to_owned();
        let actor = handles.actor.clone();
        actor
            .call(move |entry| {
                Box::pin(async move {
                    let _operation = handles;
                    if entry.closed {
                        return Err(closed_session(&session_id));
                    }
                    #[cfg(not(target_arch = "wasm32"))]
                    _operation.ignore_outputs(entry);
                    let prepared = entry.prepare().await?;
                    Ok((
                        entry.with_dash_warnings(prepared.report()),
                        prepared.into_permit(),
                    ))
                })
            })
            .await?
    }

    /// The browser refused publication. Accept edits and carry the writes forward.
    pub(crate) async fn abandon_prepared(
        &self,
        session_id: &BuildSessionId,
    ) -> Result<(), HostError> {
        let handles = self.lookup(session_id)?;
        let session_id = session_id.to_owned();
        let actor = handles.actor.clone();
        actor
            .call(move |entry| {
                Box::pin(async move {
                    let _operation = handles;
                    if entry.closed {
                        return Err(closed_session(&session_id));
                    }
                    entry.session.abandon_prepared_build();
                    Ok(())
                })
            })
            .await?
    }

    pub(crate) async fn commit_session(
        &self,
        session_id: &BuildSessionId,
        permit: CommitPermit,
    ) -> Result<BuildStats, HostError> {
        let handles = self.lookup(session_id)?;
        let session_id = session_id.to_owned();
        let actor = handles.actor.clone();
        actor
            .call(move |entry| {
                Box::pin(async move {
                    let _operation = handles;
                    if entry.closed {
                        return Err(closed_session(&session_id));
                    }
                    entry.commit(permit, _operation.admitted.root_path()).await
                })
            })
            .await?
    }
}
