//! Browser permit requests and cancellation during publication.

use salp_protocol::{BuildStats, CommitPermit, HostError};

use super::{
    closed_session, BuildPlan, BuildRunRequest, BuildSession, BuildSessionId, BuildSessions, Host,
    Refresh,
};
use crate::error::{self, invalid};

impl BuildSession {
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
            .commit_build(permit.clone(), &self.pipeline)
            .await
            .map_err(|error| {
                self.session.abandon_permit(&permit);
                error::build(error)
            })?;
        if self.refresh == Refresh::Unread {
            self.session.checking_sources();
        }
        #[cfg(not(target_arch = "wasm32"))]
        super::after_commit(_root_path, &committed);
        Ok(self.with_dash_warnings(committed.report()))
    }
}

impl BuildPlan {
    pub(super) async fn build(self) -> Result<BuildStats, HostError> {
        let Self { handles, work } = self;
        let actor = handles.actor.clone();
        actor
            .call(move |entry| {
                Box::pin(async move {
                    let permit = entry.prepare(work, &handles).await?.into_permit();
                    entry.commit(permit, handles.admitted.root_path()).await
                })
            })
            .await?
    }
}

impl BuildSessions {
    pub(super) async fn prepare_session<H: Host>(
        &self,
        host: &H,
        request: BuildRunRequest,
    ) -> Result<(BuildStats, CommitPermit), HostError> {
        let BuildPlan { handles, work } = self.refresh_for_run(host, request).await?;
        let actor = handles.actor.clone();
        actor
            .call(move |entry| {
                Box::pin(async move {
                    let prepared = entry.prepare(work, &handles).await?;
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
        permit: CommitPermit,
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
                    entry.session.abandon_permit(&permit);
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
