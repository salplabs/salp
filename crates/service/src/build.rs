//! Retained build sessions and every request in the `build` domain.
//!
//! Each session runs on a dedicated [`Actor`] worker so `ProjectBuildHost` /
//! QuickJS pipeline state never needs to be `Send` across the async runtime.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
#[cfg(not(target_arch = "wasm32"))]
use std::sync::Mutex;

#[cfg(test)]
use salp_fs::ProjectFs;
use salp_project::{BuildChange, PreparedBuild, ProjectBuildHost};
use salp_project_config::DEV_PROFILE;
use salp_protocol::{
    BuildOptions as BuildOptionsDto, BuildRequest, BuildResponse, BuildRunRequest, BuildSessionId,
    BuildSessionOpenRequest, BuildSessionOpened, BuildStats, ExportRequest, ExportResult,
    HostError, SessionChange, SourceDelta,
};
use salp_std::{BuiltinPipeline, PluginRegistry};

use crate::error::{self, closed, invalid};
#[cfg(not(target_arch = "wasm32"))]
use crate::follow::{excluded_roots, Follower};
use crate::host::{AdmittedProject, Host};
use crate::runtime::Actor;
use crate::session_registry::{Lease, SessionRegistry};

pub(crate) mod dash;
mod export;
mod options;
mod publication;
mod session;
#[cfg(not(target_arch = "wasm32"))]
mod watch;
use dash::{DashBuild, Overlays};
pub use export::{
    build_exports, export_contents, export_report, publish_archives, resolve_export,
    resolve_exports, version_groups, ExportBuild, ExportContents, ExportFiles, ExportPack,
    ExportPlan,
};

/// Disposal interrupts preparation, but an admitted commit must finish.
/// Explicit cancellation also applies while the browser decides.
#[derive(Default)]
struct Cancellation {
    requested: Arc<AtomicBool>,
    preparing: AtomicBool,
    disposing: AtomicBool,
}

#[derive(Default)]
struct NextBuild {
    /// Taken before rereading any sources, for publishing editor outputs.
    ticket: Option<u64>,
    /// A full refresh writes every output again, for one build only.
    uncached: bool,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Refresh {
    Tracked,
    /// The watcher may have missed events.
    Reread,
    /// Known changes weren't applied. Even a pending commit will be stale.
    Unread,
}

impl Refresh {
    fn request_reread(&mut self) {
        if *self == Self::Tracked {
            *self = Self::Reread;
        }
    }
}

struct BuildSession {
    session: ProjectBuildHost,
    pipeline: BuiltinPipeline,
    closed: bool,
    sources: Arc<salp_workspace::WorkspaceSources>,
    /// The root's parse store; prepared outputs are published to it.
    artifacts: Arc<salp_source::ArtifactStore>,
    config_source: Arc<str>,
    editor_config: bool,
    options: Arc<BuildOptionsDto>,
    refresh: Refresh,
    next_build: NextBuild,
    /// What the session was told about its files, while it is being watched.
    #[cfg(not(target_arch = "wasm32"))]
    reported: Option<watch::Reported>,
    cancel: Arc<Cancellation>,
    /// Compiles the packs first in a bridge. project.
    dash: Option<DashBuild>,
}

/// Where a session rereads its saved configuration and sources.
struct SavedSessionSource {
    config_path: camino::Utf8PathBuf,
    sources: Arc<salp_workspace::WorkspaceSources>,
}

struct SessionHandles {
    actor: Actor<BuildSession>,
    cancel: Arc<Cancellation>,
    /// Keep the host-admitted filesystem generation even after a browser root's
    /// temporary registration is released or its public token is reused.
    admitted: AdmittedProject,
    saved_source: SavedSessionSource,
    #[cfg(not(target_arch = "wasm32"))]
    watch: Mutex<Option<Follower>>,
}

/// Open build sessions, owned by one [`crate::Service`].
#[derive(Default)]
pub(crate) struct BuildSessions {
    sessions: SessionRegistry<BuildSessionId, SessionHandles>,
    sources: Arc<crate::workspace_sources::WorkspaceRoots>,
    artifacts: Arc<crate::workspace_sources::ArtifactRoots>,
}

/// Let the games running from what a build published pick it up.
#[cfg(not(target_arch = "wasm32"))]
fn after_commit(root_path: &str, build: &salp_project::CommittedBuild) {
    let published = build.published();
    // A draft plays in the games of its project.
    let root_path = crate::drafts::project_root(root_path);
    #[cfg(feature = "bds")]
    crate::bds::after_commit(root_path, published);
    #[cfg(feature = "device")]
    crate::LiveReload::process().after_build(
        std::path::Path::new(root_path),
        crate::live_reload::minecraft_build(published),
    );
    let _ = (root_path, published);
}

fn closed_session(session_id: &BuildSessionId) -> HostError {
    closed(format!("Build session `{session_id}` is closed"))
}

/// The build pipeline with the extensions `source_fs` holds now.
async fn load_pipeline(
    source_fs: &dyn salp_fs::ProjectFs,
    cancel: &Arc<AtomicBool>,
) -> Result<BuiltinPipeline, HostError> {
    let plugins = PluginRegistry::load(source_fs)
        .await
        .map_err(error::internal)?;
    Ok(BuiltinPipeline::with_plugins(plugins).with_cancellation(Arc::clone(cancel)))
}

impl<H: Host> crate::Service<H> {
    pub async fn open_build(
        &self,
        req: BuildSessionOpenRequest,
    ) -> Result<BuildSessionId, HostError> {
        self.state
            .builds
            .open_session(&self.host, req.path, req.config_path, req.options)
            .await
    }

    pub async fn run_build(&self, req: BuildRunRequest) -> Result<BuildStats, HostError> {
        self.state.builds.run(&self.host, req).await
    }

    pub async fn flush_build(&self, id: &BuildSessionId) -> Result<(), HostError> {
        self.state.builds.flush_session(id).await
    }

    pub async fn apply_build_changes(
        &self,
        id: &BuildSessionId,
        changes: Vec<SessionChange>,
    ) -> Result<SourceDelta, HostError> {
        self.state.builds.apply_changes(id, changes).await
    }

    pub async fn dispose_build(&self, id: &BuildSessionId) -> Result<(), HostError> {
        self.state.builds.dispose_session(id).await
    }

    pub async fn export(&self, req: ExportRequest) -> Result<ExportResult, HostError> {
        self.state.builds.export(&self.host, req).await
    }
}

impl BuildSessions {
    pub(crate) fn with_sources(
        sources: Arc<crate::workspace_sources::WorkspaceRoots>,
        artifacts: Arc<crate::workspace_sources::ArtifactRoots>,
    ) -> Self {
        Self {
            sources,
            artifacts,
            ..Self::default()
        }
    }

    pub(crate) async fn handle<H: Host>(
        &self,
        host: &H,
        request: BuildRequest,
    ) -> Result<BuildResponse, HostError> {
        match request {
            BuildRequest::Export(req) => self.export(host, req).await.map(BuildResponse::Exported),
            BuildRequest::DependencyGraph(req) => self
                .dependency_graph(&req.session_id)
                .await
                .map(BuildResponse::DependencyGraph),
            BuildRequest::OpenSession(req) => {
                let session_id = self
                    .open_session(host, req.path, req.config_path, req.options)
                    .await?;
                Ok(BuildResponse::SessionOpened(BuildSessionOpened {
                    session_id,
                }))
            }
            BuildRequest::ApplyChanges(req) => self
                .apply_changes(&req.session_id, req.changes)
                .await
                .map(BuildResponse::SourceDelta),
            #[cfg(not(target_arch = "wasm32"))]
            BuildRequest::WatchSession(req) => {
                self.watch_session(&req.session_id, req.enabled).await?;
                Ok(BuildResponse::Empty)
            }
            #[cfg(not(target_arch = "wasm32"))]
            BuildRequest::NextChanges(req) => self
                .next_changes(&req.session_id)
                .await
                .map(BuildResponse::SourceDelta),
            #[cfg(target_arch = "wasm32")]
            BuildRequest::WatchSession(_) | BuildRequest::NextChanges(_) => Err(
                HostError::unsupported("Browsers cannot follow project files"),
            ),
            BuildRequest::FlushSession(req) => {
                self.flush_session(&req.session_id).await?;
                Ok(BuildResponse::Empty)
            }
            BuildRequest::CancelSession(req) => {
                self.cancel_session(&req.session_id);
                Ok(BuildResponse::Empty)
            }
            BuildRequest::DisposeSession(req) => {
                self.dispose_session(&req.session_id).await?;
                Ok(BuildResponse::Empty)
            }
            BuildRequest::BuildSession(req) => self.run(host, req).await.map(BuildResponse::Stats),
            BuildRequest::PrepareSession(req) => {
                self.refresh_for_run(host, &req).await?;
                let (stats, permit) = self.prepare_session(&req.session_id).await?;
                Ok(BuildResponse::Prepared { stats, permit })
            }
            BuildRequest::AbandonPrepared(req) => {
                self.abandon_prepared(&req.session_id, req.permit).await?;
                Ok(BuildResponse::Empty)
            }
            BuildRequest::SetMode(req) => {
                self.set_mode(host, &req.session_id, req.mode).await?;
                Ok(BuildResponse::Empty)
            }
            BuildRequest::SetProfile(req) => {
                self.reconfigure(host, &req.session_id, |options| {
                    options.profile = Some(req.profile.unwrap_or_else(|| DEV_PROFILE.into()));
                    options.targets = req.targets;
                    options.overwrite = req.overwrite;
                    options.mode = None;
                    // The new profile's strictness applies, not the one opened with.
                    options.strict = None;
                })
                .await?;
                Ok(BuildResponse::Empty)
            }
            BuildRequest::CommitSession(req) => self
                .commit_session(&req.session_id, req.permit)
                .await
                .map(BuildResponse::Stats),
        }
    }

    async fn run<H: Host>(&self, host: &H, req: BuildRunRequest) -> Result<BuildStats, HostError> {
        self.refresh_for_run(host, &req).await?;
        self.build_session(&req.session_id).await
    }

    fn lookup(
        &self,
        session_id: &BuildSessionId,
    ) -> Result<Lease<BuildSessionId, SessionHandles>, HostError> {
        self.sessions
            .lease(session_id)?
            .ok_or_else(|| closed_session(session_id))
    }

    #[cfg(not(target_arch = "wasm32"))]
    pub(crate) fn open_ids(&self) -> Vec<BuildSessionId> {
        self.sessions.ids()
    }

    pub(crate) async fn dependency_graph(
        &self,
        session_id: &BuildSessionId,
    ) -> Result<salp_protocol::BuildDependencyGraph, HostError> {
        let id = session_id.clone();
        self.lookup(session_id)?
            .actor
            .call(move |entry| {
                Box::pin(async move {
                    if entry.closed {
                        return Err(closed_session(&id));
                    }
                    Ok(entry.session.dependency_graph())
                })
            })
            .await?
    }

    pub(crate) async fn flush_session(&self, session_id: &BuildSessionId) -> Result<(), HostError> {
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
                    entry.session.flush_cache().await;
                    Ok(())
                })
            })
            .await?
    }

    pub(crate) fn cancel_session(&self, session_id: &BuildSessionId) {
        if let Ok(Some(handles)) = self.sessions.lease(session_id) {
            handles.cancel.requested.store(true, Ordering::SeqCst);
        }
    }

    pub(crate) async fn dispose_session(
        &self,
        session_id: &BuildSessionId,
    ) -> Result<(), HostError> {
        let close = self
            .sessions
            .begin_close(session_id)?
            .ok_or_else(|| closed_session(session_id))?;
        if !close.is_leader() {
            return close.wait().await;
        }
        if let Some(handles) = close.value() {
            #[cfg(not(target_arch = "wasm32"))]
            handles.watch().take();
            handles.cancel.disposing.store(true, Ordering::SeqCst);
            if handles.cancel.preparing.load(Ordering::SeqCst) {
                handles.cancel.requested.store(true, Ordering::SeqCst);
            }
        }
        let session_id_owned = session_id.to_owned();
        crate::runtime::owned(async move {
            close.drained().await;
            let Some(handles) = close.value() else {
                return close.finish(Ok(())).await;
            };
            let actor = handles.actor.clone();
            let result = actor
                .call(move |entry| {
                    Box::pin(async move {
                        let flushed = if entry.closed {
                            Err(closed_session(&session_id_owned))
                        } else {
                            entry.session.flush_cache().await;
                            Ok(())
                        };
                        entry.closed = true;
                        flushed
                    })
                })
                .await
                .and_then(|result| result);
            close.finish(result).await
        })
        .await?
    }
}

#[cfg(test)]
mod tests;
