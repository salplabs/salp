//! Retained build sessions and every request in the `build` domain.
//!
//! Each session runs on a dedicated [`Actor`] worker so `ProjectBuildHost` /
//! QuickJS pipeline state never needs to be `Send` across the async runtime.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};

#[cfg(test)]
use salp_fs::ProjectFs;
use salp_project::{BuildChange, BuildOptions, ProjectBuildHost};
use salp_project_config::{
    parse_project_config, BuildMode, OverwriteRule, ProjectConfig, TargetEntry, TargetPlan,
    TargetResolver, DEV_PROFILE, RELEASE_PROFILE,
};
use salp_protocol::{
    BuildOptions as BuildOptionsDto, BuildRequest, BuildResponse, BuildRunRequest, BuildSessionId,
    BuildSessionOpenRequest, BuildSessionOpened, BuildStats, CommitPermit, ErrorCode,
    ExportRequest, ExportResult, HostError, SessionChange, SourceDelta,
};
use salp_std::{BuiltinPipeline, PluginRegistry};
use uuid::Uuid;

use crate::error::{self, closed, invalid};
#[cfg(not(target_arch = "wasm32"))]
use crate::follow::{excluded_roots, Follower};
use crate::host::{AdmittedProject, Host};
use crate::runtime::Actor;
use crate::session_registry::{Lease, SessionRegistry};

pub(crate) mod dash;
mod export;
mod publication;
#[cfg(not(target_arch = "wasm32"))]
mod watch;
use dash::{DashBuild, Overlays};
pub use export::{
    build_exports, export_contents, export_report, publish_archives, resolve_export,
    resolve_exports, version_groups, ExportBuild, ExportContents, ExportFiles, ExportPack,
    ExportPlan,
};
use publication::{Phase, Publication};

struct BuildSession {
    session: ProjectBuildHost,
    pipeline: BuiltinPipeline,
    publication: Publication,
    closed: bool,
    sources: Arc<salp_workspace::WorkspaceSources>,
    /// The root's parse store; prepared outputs are published to it.
    artifacts: Arc<salp_source::ArtifactStore>,
    config_source: Arc<str>,
    editor_config: bool,
    saved_only: bool,
    /// Whether the next build has to read the whole project again: nothing
    /// was read yet, or changes may have gone unreported.
    reread: bool,
    /// Whether files were reported that no build reads before that.
    unread: bool,
    /// Whether the next build writes every output again.
    uncached: bool,
    /// Taken before the files were last reread, for the outputs built next.
    reread_ticket: Option<u64>,
    /// What the session was told about its files, while it is being watched.
    #[cfg(not(target_arch = "wasm32"))]
    reported: Option<watch::Reported>,
    cancel: Arc<AtomicBool>,
    /// Compiles the packs first in a bridge. project.
    dash: Option<DashBuild>,
}

impl BuildSession {
    /// Every unsaved edit of the session.
    fn overlays(&self) -> Overlays {
        let mut overlays = self.session.overlays();
        if let Some(dash) = &self.dash {
            overlays.extend(dash.overlays().clone());
        }
        overlays
    }

    /// Compile the packs of a bridge. project before the session reads them.
    async fn run_dash(&mut self) -> Result<(), HostError> {
        let overlays = match &self.dash {
            Some(_) => self.overlays(),
            None => return Ok(()),
        };
        if let Some(dash) = &mut self.dash {
            #[cfg(not(target_arch = "wasm32"))]
            if let Some(reported) = self.reported.as_mut().filter(|_| !dash.is_current()) {
                reported.unchecked = true;
            }
            dash.run(&mut self.session, overlays, &self.cancel).await?;
        }
        Ok(())
    }

    /// Bring the session up to date with every change it was told about.
    async fn prepare_sources(&mut self) -> Result<(), HostError> {
        self.run_dash().await?;
        if self.saved_only {
            self.session.trust_applied_changes();
        }
        Ok(())
    }

    /// Build without publishing, up to the permit to do so.
    async fn prepare(&mut self) -> Result<(BuildStats, CommitPermit), HostError> {
        let prepared = self.prepare_build().await;
        #[cfg(not(target_arch = "wasm32"))]
        {
            if let Some(reported) = &mut self.reported {
                reported.unchecked |= self.session.read_all_files();
            }
            self.check_reports();
        }
        prepared
    }

    async fn prepare_build(&mut self) -> Result<(BuildStats, CommitPermit), HostError> {
        // Only this build, even when it fails.
        let uncached = std::mem::take(&mut self.uncached);
        // Cancelled while the session was refreshed.
        if self.cancel.load(Ordering::Acquire) {
            self.reread_ticket = None;
            return Err(error::build(salp_project::BuildError::Cancelled));
        }
        let ticket = self.prepare_outputs().await?;
        let prepared = self
            .publication
            .compute_and_request_permit(&mut self.session, &self.pipeline, uncached)
            .await?;
        // They were reported after the sources were refreshed for this build.
        if self.unread {
            self.publication.mark_graph_stale();
        }
        self.publish_effective_outputs(ticket);
        Ok(prepared)
    }

    /// Tell the session about `changes` of its sources.
    async fn apply(
        &mut self,
        changes: &[BuildChange],
        #[cfg(not(target_arch = "wasm32"))] fs: &dyn salp_fs::ProjectFs,
        #[cfg(not(target_arch = "wasm32"))] watching: bool,
    ) -> Result<SourceDelta, HostError> {
        if changes.is_empty() {
            return Ok(SourceDelta {
                revision: self.session.revision(),
                changed: Vec::new(),
            });
        }
        if self.publication.blocks_source_refresh() {
            return Err(invalid(
                "Cannot apply source changes while output commit is in progress",
            ));
        }
        let planned = self
            .session
            .plan_changes(changes, Some(&self.sources), false, |path| {
                self.dash.as_ref().is_some_and(|dash| dash.stages(path))
            })
            .await
            .map_err(error::build)?;
        let mut files = planned.files;
        #[cfg(not(target_arch = "wasm32"))]
        if let Some(reported) = &mut self.reported {
            if !watching {
                for folder in &planned.folders {
                    reported.directory(folder, fs).await;
                }
            }
            let mut echoes = Vec::new();
            for (path, file) in &mut files {
                if let Some(disk) = &mut file.disk {
                    let is_new = reported.record(path, disk, fs, &self.sources).await;
                    // The session may have read the file before its event came.
                    // Of a compiled pack, it holds the compiled files.
                    let is_staged = self.dash.as_ref().is_some_and(|dash| dash.stages(path));
                    if watching && (!is_new || !is_staged && holds(&self.session, path, disk)) {
                        echoes.push(path.clone());
                    }
                }
            }
            for path in echoes {
                files.remove(&path);
            }
        }
        let compiled = self
            .dash
            .as_mut()
            .map(|dash| dash.apply(changes, &mut files));
        let applied = self.session.apply_files(files).await;
        #[cfg(not(target_arch = "wasm32"))]
        if applied.is_err() {
            // `reported` may contain saves of the failed batch that the session
            // didn't apply.
            if let Some(reported) = &mut self.reported {
                reported.unchecked = true;
            }
        } else {
            // The session got the contents of each save from `reported`. It
            // read folders itself, and their files may have changed in between.
            for folder in &planned.folders {
                self.forget_outdated_reports(folder);
            }
        }
        let mut delta = applied.map_err(error::build)?;
        let owner = self.session.output_session_id();
        if let Some(compiled) = compiled {
            self.sources.set_overlays(owner, self.overlays());
            delta.changed.extend(compiled);
        } else {
            self.session.share_overlays(&self.sources, owner);
        }
        if !delta.changed.is_empty() {
            self.publication.mark_graph_stale();
        }
        Ok(SourceDelta::from(delta))
    }

    /// Forget the reports of the file or files at `path` that the session, which
    /// just read them again, holds other contents of: they changed in between.
    #[cfg(not(target_arch = "wasm32"))]
    fn forget_outdated_reports(&mut self, path: &salp_fs::PathKey) {
        if let Some(reported) = &mut self.reported {
            reported.forget_outdated(path, |path| match self.dash {
                None => self.session.saved_source(path),
                // The session holds the compiled packs of a bridge. project.
                Some(_) => self.sources.saved_source(path),
            });
        }
    }

    /// [`Self::forget_outdated_reports`] of all files if the session read them
    /// since.
    #[cfg(not(target_arch = "wasm32"))]
    fn check_reports(&mut self) {
        let reported = self.reported.as_mut();
        if reported.is_some_and(|reported| std::mem::take(&mut reported.unchecked)) {
            self.forget_outdated_reports(&salp_fs::PathKey::from(""));
        }
    }

    /// Tell the session what the watcher saw, except what it knows already.
    #[cfg(not(target_arch = "wasm32"))]
    async fn take_in(
        &mut self,
        paths: Vec<crate::WatchedPath>,
        fs: &dyn salp_fs::ProjectFs,
    ) -> Result<SourceDelta, HostError> {
        self.check_reports();
        // The root stands for lost events, which the next build makes
        // up for. A large build into the project causes them too, so
        // they are no reason to build by themselves.
        if paths.iter().any(|changed| changed.path.as_str().is_empty()) {
            self.reread = true;
            let mut changed = Vec::new();
            for event in paths {
                if event.path.as_str().is_empty() {
                    continue;
                }
                // The editor's own save can arrive in such a batch too.
                if let Some(reported) = &self.reported {
                    if reported.confirms_save(&event, fs).await {
                        continue;
                    }
                }
                changed.push(event.path.into_string());
            }
            if !changed.is_empty() {
                self.unread = true;
                self.publication.mark_graph_stale();
            }
            return Ok(SourceDelta {
                revision: self.session.revision(),
                changed,
            });
        }
        let mut news = Vec::new();
        for changed in paths {
            if changed.rescan {
                if let Some(reported) = &mut self.reported {
                    if !reported.directory(&changed.path, fs).await {
                        continue;
                    }
                }
                news.push(BuildChange::Directory(changed.path));
            } else {
                news.push(BuildChange::Upsert(changed.path));
            }
        }
        match self.apply(&news, fs, true).await {
            Ok(delta) => Ok(delta),
            // These events don't come again, and an error would end the watch.
            // The next build reads everything and reports what is still wrong.
            Err(_) => {
                self.reread = true;
                self.unread = true;
                self.publication.mark_graph_stale();
                Ok(SourceDelta {
                    revision: self.session.revision(),
                    changed: news
                        .iter()
                        .map(|change| change.path().to_string())
                        .collect(),
                })
            }
        }
    }

    /// Folders of the project at `root` the watcher ignores.
    #[cfg(not(target_arch = "wasm32"))]
    fn unwatched(&self, root: &str) -> Vec<camino::Utf8PathBuf> {
        excluded_roots(root, self.session.config(), self.session.output_roots())
    }

    /// `stats` with the warnings of every stage.
    fn report(&self, mut stats: BuildStats) -> BuildStats {
        if let Some(dash) = &self.dash {
            dash.add_warnings(&mut stats.warnings);
        }
        stats
    }

    /// Bring the sources up to date for a build. Returns the ticket to publish
    /// its outputs with, if editors read them, taken before anything is read.
    /// A session that does not reread its files has been told of a change
    /// before editors are.
    async fn prepare_outputs(&mut self) -> Result<Option<u64>, HostError> {
        let reread = self.reread_ticket.take();
        let ticket = reread.unwrap_or_else(|| self.artifacts.begin_outputs());
        self.prepare_sources().await?;
        // Root-wide editor outputs come from the saved development view of
        // config.json.
        let published = self.editor_config
            && self.session.mode() == salp_project_config::BuildMode::Debug
            && !self.sources.has_overlays(self.session.output_session_id());
        Ok(published.then_some(ticket))
    }

    fn publish_effective_outputs(&mut self, ticket: Option<u64>) {
        let Some(ticket) = ticket else {
            return;
        };
        if self
            .sources
            .saved_text(camino::Utf8Path::new("config.json"))
            .as_ref()
            != Some(&self.config_source)
        {
            return;
        }
        let outputs = self.session.effective_outputs(
            salp_std::BuildPipeline::registry(&self.pipeline).has_project_global_hooks(),
        );
        let outputs = match &self.dash {
            Some(dash) => dash
                .effective_outputs(&outputs, |path| self.sources.saved_revision(path))
                .into(),
            None => outputs,
        };
        self.artifacts.publish_outputs(
            ticket,
            salp_source::OutputProvenance::Development {
                config: Arc::clone(&self.config_source),
                editor: None,
            },
            outputs,
        );
    }
}

impl Drop for BuildSession {
    fn drop(&mut self) {
        self.sources
            .set_overlays(self.session.output_session_id(), Default::default());
    }
}

/// Where a session rereads its saved configuration and sources.
#[derive(Clone)]
struct SavedSessionSource {
    config_path: camino::Utf8PathBuf,
    sources: Arc<salp_workspace::WorkspaceSources>,
}

struct SessionHandles {
    actor: Actor<BuildSession>,
    cancel: Arc<AtomicBool>,
    phase: Arc<Mutex<Phase>>,
    /// Keep the host-admitted filesystem generation even after a browser root's
    /// temporary registration is released or its public token is reused.
    admitted: AdmittedProject,
    /// Open options, with the mode the session was last switched to.
    options: Mutex<BuildOptionsDto>,
    saved_source: Option<SavedSessionSource>,
    #[cfg(not(target_arch = "wasm32"))]
    watch: Mutex<Option<Follower>>,
}

impl SessionHandles {
    #[cfg(not(target_arch = "wasm32"))]
    fn watch(&self) -> std::sync::MutexGuard<'_, Option<Follower>> {
        self.watch
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
    }

    /// Keep the watcher from reporting what `entry` is about to write.
    #[cfg(not(target_arch = "wasm32"))]
    fn ignore_outputs(&self, entry: &BuildSession) {
        if let Some(watch) = &*self.watch() {
            watch.exclude(entry.unwatched(self.admitted.root_path()));
        }
    }

    fn options(&self) -> BuildOptionsDto {
        self.options
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .clone()
    }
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
fn after_commit(root_path: &str, published: &[salp_project::PublishedDestination]) {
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

/// Whether `session` already has the saved contents that `disk` reports.
#[cfg(not(target_arch = "wasm32"))]
fn holds(
    session: &ProjectBuildHost,
    path: &camino::Utf8Path,
    disk: &salp_project::DiskChange,
) -> bool {
    let salp_project::DiskChange::Observed(saved, _) = disk else {
        return false;
    };
    session.saved_source(path).as_ref() == Some(saved)
}

/// Engine options of a session: the chosen profile with the request's overrides.
fn build_options(
    options: &BuildOptionsDto,
    config: &ProjectConfig,
    resolver: Arc<dyn TargetResolver>,
) -> Result<BuildOptions, HostError> {
    // Without a profile, the requested mode picks the matching built-in one.
    let name = options.profile.as_deref().unwrap_or(match options.mode {
        Some(salp_protocol::BuildMode::Production) => RELEASE_PROFILE,
        _ => DEV_PROFILE,
    });
    let profile = config.profile(name).map_err(invalid)?;
    let mode = options.mode.map(BuildMode::from).unwrap_or(profile.mode);
    let mut targets = TargetPlan::for_profile(&profile, mode, resolver).map_err(invalid)?;
    if let Some(entries) = &options.targets {
        targets.entries = entries
            .iter()
            .map(|entry| TargetEntry::parse(entry))
            .collect();
    }
    Ok(BuildOptions {
        mode,
        targets,
        strict: options.strict.unwrap_or(profile.strict),
        memory_outputs: options
            .memory_outputs
            .unwrap_or(false)
            .then(|| std::sync::Arc::new(salp_project::MemoryOutputState::default())),
        profile: options.timings.unwrap_or(false),
        trust_output: false,
        no_cache: options.no_cache.unwrap_or(false),
        evaluate_only: false,
        overwrite: options
            .overwrite
            .iter()
            .flatten()
            .map(|rule| OverwriteRule::parse(rule))
            .collect(),
    })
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
                self.abandon_prepared(&req.session_id).await?;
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

    async fn export<H: Host>(
        &self,
        host: &H,
        req: ExportRequest,
    ) -> Result<ExportResult, HostError> {
        let session = match &req.session_id {
            Some(session_id) => Some(self.export_sources(session_id).await?),
            None => None,
        };
        export::export(host, req, session).await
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

    pub(crate) async fn open_session<H: Host + ?Sized>(
        &self,
        host: &H,
        path: String,
        config_path: Option<String>,
        options: BuildOptionsDto,
    ) -> Result<BuildSessionId, HostError> {
        let session_id = BuildSessionId::from(Uuid::new_v4().to_string());
        let reservation = self.sessions.reserve(session_id.clone())?;
        let admitted = host.admit_project(&path)?;
        let sources = self.sources.get(&admitted.source_id)?;
        let artifacts = self.artifacts.get(&admitted.source_id)?;
        let config_path = config_path.unwrap_or_else(|| "config.json".into());
        let config_path = crate::paths::project_relative(&path, &config_path)?;
        let config_content = sources
            .read_shared(admitted.source_fs.as_ref(), &config_path)
            .await
            .map_err(error::fs)?;
        let config_source = std::str::from_utf8(config_content.bytes())
            .map(Arc::<str>::from)
            .map_err(|source| {
                error::fs(salp_fs::FsError::InvalidUtf8 {
                    path: config_path.clone(),
                    source,
                })
            })?;
        let config = parse_project_config(&config_source)
            .map_err(|error| HostError::new(ErrorCode::InvalidInput, error.to_string()))?;
        sources.set_config_from_source(&config_path, &config_source, config.clone());
        let saved_only = options.saved_only.unwrap_or(false);
        let saved_source = Some(SavedSessionSource {
            config_path: config_path.clone(),
            sources: Arc::clone(&sources),
        });
        let editor_config = config_path == "config.json";
        let build_opts = build_options(
            &options,
            &config,
            host.target_resolver(admitted.root_path()),
        )?;
        let output_fs = admitted.output_fs_for(host, &config, &build_opts.targets)?;
        let source_fs = sources.filesystem(Arc::clone(&admitted.source_fs));

        let cancel = Arc::new(AtomicBool::new(false));
        let cancel_for_init = Arc::clone(&cancel);
        let phase_slot = Arc::new(Mutex::new(Phase::Idle));
        let phase_for_init = Arc::clone(&phase_slot);

        let id = session_id.clone();
        let (actor, ()) = Actor::spawn(host, "salp-build-session", move || {
            Box::pin(async move {
                let pipeline = load_pipeline(source_fs.as_ref(), &cancel_for_init).await?;
                let dash = DashBuild::new(&source_fs, &config, &config_source, &build_opts);
                let source_fs = dash.as_ref().map_or(source_fs, DashBuild::fs);
                let mut session = ProjectBuildHost::open(source_fs, output_fs, &config, build_opts)
                    .await
                    .map_err(error::build)?;
                session.set_output_session_id(id.to_string());
                // Editor sessions (saved-only) serve the dependency graph and
                // effective outputs, which a build skipped by metadata leaves empty.
                if saved_only {
                    session.keep_first_build();
                }
                Ok((
                    BuildSession {
                        session,
                        pipeline,
                        publication: Publication::new(phase_for_init),
                        closed: false,
                        sources,
                        artifacts,
                        config_source,
                        editor_config,
                        saved_only,
                        reread: saved_only,
                        unread: false,
                        uncached: false,
                        reread_ticket: None,
                        #[cfg(not(target_arch = "wasm32"))]
                        reported: None,
                        cancel: cancel_for_init,
                        dash,
                    },
                    (),
                ))
            })
        })
        .await?;

        reservation.publish(SessionHandles {
            actor,
            cancel,
            phase: phase_slot,
            admitted: admitted.clone(),
            // Replacing covers the first build only; reopening must not repeat it.
            options: Mutex::new(BuildOptionsDto {
                overwrite: None,
                ..options
            }),
            saved_source,
            #[cfg(not(target_arch = "wasm32"))]
            watch: Mutex::default(),
        })?;
        Ok(session_id)
    }

    async fn refresh_for_run<H: Host>(
        &self,
        host: &H,
        run: &salp_protocol::BuildRunRequest,
    ) -> Result<(), HostError> {
        self.begin_run(&run.session_id).await?;
        let full = run.full.unwrap_or(false);
        let tracked = !full && run.tracked.unwrap_or(false);
        self.refresh_saved_session(host, &run.session_id, tracked, full)
            .await
    }

    /// Reread saved inputs through the root generation admitted at OpenSession.
    /// Incremental sessions refresh after observing a config change. Saved-only
    /// sessions also read all packs again, unless a `tracked` build trusts the
    /// changes they were told about. A `full` refresh opens the project anew,
    /// extensions included, as a changed config does without them.
    async fn refresh_saved_session<H: Host>(
        &self,
        host: &H,
        session_id: &BuildSessionId,
        tracked: bool,
        full: bool,
    ) -> Result<(), HostError> {
        let handles = self.lookup(session_id)?;
        let Some(saved) = handles.saved_source.clone() else {
            return Ok(());
        };
        let observed = saved.sources.saved_text(&saved.config_path);
        let (reread, config_changed) = handles
            .actor
            .call(move |entry| {
                Box::pin(async move {
                    entry.reread_ticket = Some(entry.artifacts.begin_outputs());
                    let config_changed = observed.as_ref() != Some(&entry.config_source);
                    entry.reread |= entry.saved_only && (!tracked || config_changed);
                    (entry.reread, config_changed)
                })
            })
            .await?;
        let reread = reread || full;
        if reread {
            // Observe saves even without a watcher event.
            saved.sources.invalidate(camino::Utf8Path::new(""));
        } else if config_changed {
            saved.sources.invalidate(&saved.config_path);
        } else {
            return Ok(());
        }
        let config_content = saved
            .sources
            .read_shared(handles.admitted.source_fs.as_ref(), &saved.config_path)
            .await
            .map_err(error::fs)?;
        let config_source = std::str::from_utf8(config_content.bytes())
            .map(Arc::<str>::from)
            .map_err(|source| {
                error::fs(salp_fs::FsError::InvalidUtf8 {
                    path: saved.config_path.clone(),
                    source,
                })
            })?;
        let config = parse_project_config(&config_source).map_err(error::invalid)?;
        saved
            .sources
            .set_config_from_source(&saved.config_path, &config_source, config.clone());
        let options = build_options(
            &handles.options(),
            &config,
            host.target_resolver(handles.admitted.root_path()),
        )?;
        let output_fs = handles
            .admitted
            .output_fs_for(host, &config, &options.targets)?;
        let source_fs = saved
            .sources
            .filesystem(Arc::clone(&handles.admitted.source_fs));
        let session_id = session_id.clone();
        let actor = handles.actor.clone();
        actor
            .call(move |entry| {
                Box::pin(async move {
                    let _operation = handles;
                    if entry.closed {
                        return Err(closed_session(&session_id));
                    }
                    if entry.publication.blocks_source_refresh() {
                        return Err(invalid(
                            "Cannot refresh saved sources while output commit is in progress",
                        ));
                    }
                    if reread {
                        entry.unread = false;
                    }
                    #[cfg(not(target_arch = "wasm32"))]
                    if let Some(reported) = entry.reported.as_mut().filter(|_| reread) {
                        reported.unchecked = true;
                    }
                    // Loaded first, so extensions that don't load leave the session as it was.
                    let pipeline = if full {
                        // Modules of earlier builds may hold state.
                        salp_std::reset_script_hosts();
                        Some(load_pipeline(source_fs.as_ref(), &entry.cancel).await?)
                    } else {
                        None
                    };
                    if full || entry.config_source != config_source {
                        let mut overlays = entry.overlays();
                        let mut dash =
                            DashBuild::new(&source_fs, &config, &config_source, &options);
                        let source_fs = dash.as_ref().map_or(source_fs, DashBuild::fs);
                        if let Some(dash) = &mut dash {
                            overlays = dash.take_overlays(overlays);
                        }
                        entry
                            .session
                            .reopen_saved_sources(source_fs, output_fs, &config, options, overlays)
                            .await
                            .map_err(error::build)?;
                        entry.dash = dash;
                        if let Some(pipeline) = pipeline {
                            entry.pipeline = pipeline;
                            entry.uncached = true;
                        }
                        entry.config_source = config_source;
                        entry.reread = false;
                        entry.publication.mark_graph_stale();
                    } else if let Some(dash) = entry.dash.as_mut().filter(|_| reread) {
                        dash.reread();
                        entry.reread = false;
                    } else if reread {
                        let delta = entry
                            .session
                            .refresh_saved_sources()
                            .await
                            .map_err(error::build)?;
                        entry.reread = false;
                        if !delta.changed.is_empty() {
                            entry.publication.mark_graph_stale();
                        }
                    }
                    Ok(())
                })
            })
            .await?
    }

    /// A cancel counts from here on, once the run before has ended.
    async fn begin_run(&self, session_id: &BuildSessionId) -> Result<(), HostError> {
        self.lookup(session_id)?
            .actor
            .call(|entry| {
                Box::pin(async move {
                    entry.cancel.store(false, Ordering::Release);
                    entry.publication.mark_graph_stale();
                })
            })
            .await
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
                    let mut nodes = if entry.publication.graph_is_current() {
                        entry.session.dependency_nodes()
                    } else {
                        Vec::new()
                    };
                    nodes.sort_by(|left, right| left.path.cmp(&right.path));
                    Ok(salp_protocol::BuildDependencyGraph {
                        current: entry.publication.graph_is_current(),
                        built: entry.publication.graph_is_built(),
                        nodes,
                    })
                })
            })
            .await?
    }

    pub(crate) async fn apply_changes(
        &self,
        session_id: &BuildSessionId,
        changes: Vec<SessionChange>,
    ) -> Result<SourceDelta, HostError> {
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
                    let changes = changes
                        .into_iter()
                        .filter(|change| {
                            if !entry.saved_only {
                                return true;
                            }
                            !matches!(
                                change,
                                SessionChange::Entry {
                                    kind: Some(
                                        salp_protocol::ChangeKind::Overlay
                                            | salp_protocol::ChangeKind::BinaryOverlay
                                            | salp_protocol::ChangeKind::OverlayRemove
                                    ),
                                    ..
                                }
                            )
                        })
                        .map(BuildChange::try_from)
                        .collect::<Result<Vec<_>, _>>()
                        .map_err(invalid)?;
                    #[cfg(not(target_arch = "wasm32"))]
                    entry.check_reports();
                    #[cfg(not(target_arch = "wasm32"))]
                    let applied = entry
                        .apply(&changes, _operation.admitted.source_fs.as_ref(), false)
                        .await;
                    #[cfg(target_arch = "wasm32")]
                    let applied = entry.apply(&changes).await;
                    // Events for changes noted above are ignored from now on.
                    #[cfg(not(target_arch = "wasm32"))]
                    if applied.is_err() && entry.reported.is_some() {
                        entry.reread = true;
                    }
                    applied
                })
            })
            .await?
    }

    /// Follow the project's files, or stop. Enabling again starts over.
    #[cfg(not(target_arch = "wasm32"))]
    async fn watch_session(
        &self,
        session_id: &BuildSessionId,
        enabled: bool,
    ) -> Result<(), HostError> {
        let handles = self.lookup(session_id)?;
        if enabled && salp_workspace::split_draft_root(handles.admitted.root_path()).is_some() {
            // Its folder doesn't hold the project's files.
            return Err(HostError::unsupported("Drafts cannot be followed"));
        }
        let actor = handles.actor.clone();
        let roots = Arc::clone(&self.sources);
        actor
            .call(move |entry| {
                Box::pin(async move {
                    *handles.watch() = None;
                    entry.reported = None;
                    if enabled {
                        let root = handles.admitted.root_path();
                        let excluded = entry.unwatched(root);
                        let watch = roots.follow(&handles.admitted.source_id, root, excluded)?;
                        *handles.watch() = Some(watch);
                        entry.reported = Some(watch::Reported::default());
                        // Whatever happened before went unseen.
                        entry.reread = true;
                    }
                    Ok(())
                })
            })
            .await?
    }

    /// Wait until something else changes files of the watched project and tell
    /// the session. Returns nothing changed for what the session knew already.
    #[cfg(not(target_arch = "wasm32"))]
    async fn next_changes(&self, session_id: &BuildSessionId) -> Result<SourceDelta, HostError> {
        // The session may close while this waits, so it holds no lease.
        let next = self
            .lookup(session_id)?
            .watch()
            .as_ref()
            .map(Follower::next)
            .ok_or_else(|| invalid("The build session is not watched"))?;
        let paths = next.await.ok_or_else(|| closed_session(session_id))?;
        let handles = self.lookup(session_id)?;
        let actor = handles.actor.clone();
        actor
            .call(move |entry| {
                Box::pin(async move {
                    let fs = handles.admitted.source_fs.as_ref();
                    entry.take_in(paths, fs).await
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
            handles.cancel.store(true, Ordering::SeqCst);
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
            let phase = handles
                .phase
                .lock()
                .map(|guard| *guard)
                .unwrap_or(Phase::Idle);
            if Publication::allows_dispose_cancel(phase) {
                handles.cancel.store(true, Ordering::SeqCst);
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
                        entry.publication.reset_idle();
                        flushed
                    })
                })
                .await
                .and_then(|result| result);
            close.finish(result).await
        })
        .await?
    }

    /// What an export of the open session builds: its configuration and unsaved edits.
    async fn export_sources(
        &self,
        session_id: &BuildSessionId,
    ) -> Result<export::SessionSources, HostError> {
        let handles = self.lookup(session_id)?;
        let session_id = session_id.to_owned();
        let actor = handles.actor.clone();
        let source_id = handles.admitted.source_id.clone();
        // The profile the session builds with, as `build_options` picks it.
        let options = handles.options();
        let profile = options.profile.clone().unwrap_or_else(|| {
            match options.mode {
                Some(salp_protocol::BuildMode::Production) => RELEASE_PROFILE,
                _ => DEV_PROFILE,
            }
            .to_owned()
        });
        actor
            .call(move |entry| {
                Box::pin(async move {
                    let config_path = handles
                        .saved_source
                        .as_ref()
                        .map(|saved| saved.config_path.clone());
                    let _operation = handles;
                    if entry.closed {
                        return Err(closed_session(&session_id));
                    }
                    Ok(export::SessionSources {
                        profile,
                        config_path,
                        source_id,
                        config: entry.session.config().clone(),
                        config_source: Arc::clone(&entry.config_source),
                        overlays: entry.overlays(),
                        built: entry
                            .dash
                            .as_ref()
                            .is_none_or(DashBuild::is_current)
                            .then(|| entry.session.built_files())
                            .flatten()
                            .map(|files| (entry.session.mode(), files)),
                    })
                })
            })
            .await?
    }

    pub(crate) async fn build_session(
        &self,
        session_id: &BuildSessionId,
    ) -> Result<BuildStats, HostError> {
        let handles = self.lookup(session_id)?;
        let session_id = session_id.to_owned();
        #[cfg(not(target_arch = "wasm32"))]
        let root_path = handles.admitted.root_path().to_owned();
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
                    let (_stats, permit) = entry.prepare().await?;
                    if entry.closed {
                        entry.publication.cancel_permit();
                        return Err(error::build(salp_project::BuildError::Cancelled));
                    }
                    let stats = entry
                        .publication
                        .commit(&mut entry.session, &entry.pipeline, permit)
                        .await?;
                    #[cfg(not(target_arch = "wasm32"))]
                    after_commit(&root_path, &stats.published);
                    entry.session.flush_cache().await;
                    Ok(entry.report(salp_project::build_stats_wire(&stats)))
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
                    let (stats, permit) = entry.prepare().await?;
                    Ok((entry.report(stats), permit))
                })
            })
            .await?
    }

    /// Return a prepared build that will not be published to `Idle`, so
    /// source edits are accepted again. The session keeps its unpublished
    /// outputs, and the next prepare carries them forward. Idempotent.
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
                    entry.publication.cancel_permit();
                    Ok(())
                })
            })
            .await?
    }

    /// Switch development/release without reopening the session, along with
    /// the matching built-in profile's targets.
    pub(crate) async fn set_mode<H: Host>(
        &self,
        host: &H,
        session_id: &BuildSessionId,
        mode: salp_protocol::BuildMode,
    ) -> Result<(), HostError> {
        self.reconfigure(host, session_id, |options| {
            // The app switches modes, not profiles, until its profile picker lands.
            options.profile = Some(
                match mode {
                    salp_protocol::BuildMode::Debug => DEV_PROFILE,
                    salp_protocol::BuildMode::Production => RELEASE_PROFILE,
                }
                .into(),
            );
            options.mode = Some(mode);
        })
        .await
    }

    /// Change a session's options in place; its sources stay and the next
    /// build takes the full path into the new mode and destinations.
    async fn reconfigure<H: Host>(
        &self,
        host: &H,
        session_id: &BuildSessionId,
        update: impl FnOnce(&mut BuildOptionsDto),
    ) -> Result<(), HostError> {
        let handles = self.lookup(session_id)?;
        let id = session_id.to_owned();
        let config = handles
            .actor
            .call(move |entry| {
                Box::pin(async move {
                    if entry.closed {
                        return Err(closed_session(&id));
                    }
                    Ok(entry.session.config().clone())
                })
            })
            .await??;
        let mut options = handles.options();
        update(&mut options);
        let build_opts = build_options(
            &options,
            &config,
            host.target_resolver(handles.admitted.root_path()),
        )?;
        let output_fs = handles
            .admitted
            .output_fs_for(host, &config, &build_opts.targets)?;
        let id = session_id.to_owned();
        let actor = handles.actor.clone();
        actor
            .call(move |entry| {
                Box::pin(async move {
                    if entry.closed {
                        return Err(closed_session(&id));
                    }
                    if entry.publication.blocks_source_refresh() {
                        return Err(invalid(
                            "Cannot change build options while output commit is in progress",
                        ));
                    }
                    if entry.session.config() != &config {
                        return Err(invalid(
                            "Project configuration changed while changing build options",
                        ));
                    }
                    if let Some(dash) = &mut entry.dash {
                        dash.set_options(&build_opts);
                    }
                    entry
                        .session
                        .set_mode(build_opts.mode, output_fs.clone())
                        .await;
                    // Another profile in the same mode may still publish elsewhere.
                    entry.session.set_targets(build_opts.targets, output_fs);
                    entry.session.set_strict(build_opts.strict);
                    entry.session.set_overwrite(build_opts.overwrite);
                    entry.publication.mark_graph_stale();
                    // Replacing is for the next publication only; reopening must not repeat it.
                    let mut options = options;
                    options.overwrite = None;
                    *handles
                        .options
                        .lock()
                        .unwrap_or_else(std::sync::PoisonError::into_inner) = options;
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
        #[cfg(not(target_arch = "wasm32"))]
        let root_path = handles.admitted.root_path().to_owned();
        let actor = handles.actor.clone();
        actor
            .call(move |entry| {
                Box::pin(async move {
                    let _operation = handles;
                    if entry.closed {
                        return Err(closed_session(&session_id));
                    }
                    let stats = entry
                        .publication
                        .commit(&mut entry.session, &entry.pipeline, permit)
                        .await?;
                    #[cfg(not(target_arch = "wasm32"))]
                    after_commit(&root_path, &stats.published);
                    entry.session.flush_cache().await;
                    Ok(entry.report(salp_project::build_stats_wire(&stats)))
                })
            })
            .await?
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::host::ProjectAdmit;
    use crate::test_support::MemHost;
    use crate::Service;
    use salp_fs::ProjectFsExt;
    use salp_protocol::{ChangeKind, Request, Response};

    fn assert_code(error: HostError, expected: ErrorCode) {
        assert_eq!(error.code, expected);
    }

    #[cfg(not(target_arch = "wasm32"))]
    #[test]
    fn desktop_can_send_the_build_request_future_to_its_runtime() {
        fn assert_send<T: Send>(_: T) {}
        let service = Service::new(crate::test_support::NativeHost::new());
        let request = BuildRequest::BuildSession(BuildSessionId::from("build".to_owned()).into());
        assert_send(service.handle(Request::Build(request)));
    }

    #[tokio::test]
    async fn unknown_session_commands_reject_with_closed() {
        let sessions = BuildSessions::default();
        assert_code(
            sessions.build_session(&"missing".into()).await.unwrap_err(),
            ErrorCode::Closed,
        );
        assert_code(
            sessions
                .apply_changes(&"missing".into(), vec![])
                .await
                .unwrap_err(),
            ErrorCode::Closed,
        );
        assert_code(
            sessions.flush_session(&"missing".into()).await.unwrap_err(),
            ErrorCode::Closed,
        );
    }

    #[tokio::test]
    async fn concurrent_dispose_callers_receive_the_same_stopped_worker_error() {
        use futures_util::FutureExt;
        let sessions = BuildSessions::default();
        let id = BuildSessionId::from("stopped".to_owned());
        sessions
            .sessions
            .reserve(id.clone())
            .unwrap()
            .publish(SessionHandles {
                actor: Actor::stopped_for_test(),
                cancel: Arc::new(AtomicBool::new(false)),
                phase: Arc::new(Mutex::new(Phase::Idle)),
                admitted: AdmittedProject::retained(
                    "test",
                    Arc::new(salp_fs::MemFs::new()),
                    "test",
                ),
                options: Mutex::default(),
                saved_source: None,
                watch: Mutex::default(),
            })
            .unwrap();
        let operation = sessions.lookup(&id).unwrap();
        let mut leader = Box::pin(sessions.dispose_session(&id));
        assert!(leader.as_mut().now_or_never().is_none());
        let mut follower = Box::pin(sessions.dispose_session(&id));
        assert!(follower.as_mut().now_or_never().is_none());
        drop(operation);
        let first = leader.await.unwrap_err();
        let second = follower.await.unwrap_err();
        assert_eq!(first.code, ErrorCode::Closed);
        assert_eq!(
            serde_json::to_value(first).unwrap(),
            serde_json::to_value(second).unwrap()
        );
    }

    #[tokio::test]
    async fn cancelled_dispose_reply_keeps_owned_cleanup_and_repeated_close_waits() {
        use futures_util::FutureExt;
        let sessions = BuildSessions::default();
        let host = MemHost::new(&[(
            "config.json",
            r#"{"name":"Demo","packs":{"behaviorPack":"BP"}}"#,
        )]);
        let id = sessions
            .open_session(
                &host,
                "/project".into(),
                None,
                BuildOptionsDto {
                    saved_only: None,
                    mode: None,
                    strict: None,
                    targets: Some(vec!["out".into()]),
                    profile: None,
                    timings: None,
                    no_cache: None,
                    overwrite: None,
                    memory_outputs: None,
                },
            )
            .await
            .unwrap();
        let operation = sessions.lookup(&id).unwrap();
        let actor = operation.actor.clone();
        let mut first = Box::pin(sessions.dispose_session(&id));
        assert!(first.as_mut().now_or_never().is_none());
        drop(first);
        assert!(sessions.lookup(&id).is_err());
        let mut repeated = Box::pin(sessions.dispose_session(&id));
        assert!(repeated.as_mut().now_or_never().is_none());
        drop(operation);
        repeated.await.unwrap();
        assert!(actor
            .call(|state| Box::pin(async move { state.closed }))
            .await
            .unwrap());
    }

    #[tokio::test]
    async fn source_changes_during_publication_reject() {
        let sessions = BuildSessions::default();
        let host = MemHost::new(&[
            (
                "config.json",
                r#"{"name":"Demo","namespace":"demo","targetVersion":"1.21.0","packs":{"behavior":"BP"}}"#,
            ),
            ("BP/hello.molang", "math.sin(1)"),
        ]);
        let id = sessions
            .open_session(
                &host,
                "/project".into(),
                None,
                BuildOptionsDto {
                    saved_only: None,
                    mode: None,
                    strict: None,
                    targets: Some(vec!["out".into()]),
                    profile: None,
                    timings: None,
                    no_cache: None,
                    overwrite: None,
                    memory_outputs: None,
                },
            )
            .await
            .expect("open");
        let handles = sessions.lookup(&id).unwrap();
        *handles.phase.lock().unwrap() = Phase::PermitRequested;
        handles
            .actor
            .call(|entry| {
                Box::pin(async move {
                    entry
                        .publication
                        .force_phase_for_test(Phase::PermitRequested);
                })
            })
            .await
            .unwrap();
        let error = sessions
            .apply_changes(
                &id,
                vec![SessionChange::Entry {
                    path: "BP/hello.molang".into(),
                    kind: Some(ChangeKind::Overlay),
                    source: Some("math.cos(2)".into()),
                    bytes: None,
                }],
            )
            .await
            .unwrap_err();
        assert_code(error, ErrorCode::InvalidInput);
        drop(handles);
        sessions.dispose_session(&id).await.unwrap();
    }

    #[tokio::test]
    async fn service_open_apply_prepare_commit_round_trip() {
        let host = MemHost::new(&[
            (
                "config.json",
                r#"{"name":"Demo","namespace":"demo","targetVersion":"1.21.0","packs":{"behavior":"BP"}}"#,
            ),
            ("BP/hello.molang", "math.sin(1)"),
        ]);
        let service = Service::new(host);
        let opened = service
            .handle(Request::Build(salp_protocol::BuildRequest::OpenSession(
                salp_protocol::BuildSessionOpenRequest {
                    path: "/project".into(),
                    config_path: None,
                    options: BuildOptionsDto {
                        saved_only: None,
                        mode: None,
                        strict: None,
                        targets: Some(vec!["out".into()]),
                        profile: None,
                        timings: None,
                        no_cache: None,
                        overwrite: None,
                        memory_outputs: None,
                    },
                },
            )))
            .await
            .expect("open");
        let Response::Build(salp_protocol::BuildResponse::SessionOpened(opened)) = opened else {
            panic!("expected session opened");
        };
        let session_id = opened.session_id;

        let delta = service
            .handle(Request::Build(salp_protocol::BuildRequest::ApplyChanges(
                salp_protocol::BuildSessionChangesRequest {
                    session_id: session_id.clone(),
                    changes: vec![SessionChange::Entry {
                        path: "BP/hello.molang".into(),
                        kind: Some(ChangeKind::Overlay),
                        source: Some("math.cos(2)".into()),
                        bytes: None,
                    }],
                },
            )))
            .await
            .expect("apply");
        let Response::Build(salp_protocol::BuildResponse::SourceDelta(delta)) = delta else {
            panic!("expected source delta");
        };
        assert!(delta.revision >= 1);

        let prepared = service
            .handle(Request::Build(salp_protocol::BuildRequest::PrepareSession(
                session_id.clone().into(),
            )))
            .await
            .expect("prepare");
        let Response::Build(salp_protocol::BuildResponse::Prepared { permit, .. }) = prepared
        else {
            panic!("expected prepared");
        };

        let committed = service
            .handle(Request::Build(salp_protocol::BuildRequest::CommitSession(
                salp_protocol::BuildCommitRequest {
                    session_id: session_id.clone(),
                    permit,
                },
            )))
            .await
            .expect("commit");
        assert!(matches!(
            committed,
            Response::Build(salp_protocol::BuildResponse::Stats(_))
        ));

        service
            .handle(Request::Build(salp_protocol::BuildRequest::DisposeSession(
                salp_protocol::BuildSessionRequest { session_id },
            )))
            .await
            .expect("dispose");
    }

    fn demo_host() -> MemHost {
        MemHost::new(&[
            (
                "config.json",
                r#"{"name":"Demo","namespace":"demo","targetVersion":"1.21.0","packs":{"behavior":"BP"}}"#,
            ),
            ("BP/hello.molang", "math.sin(1)"),
        ])
    }

    #[tokio::test]
    async fn set_mode_keeps_the_session_and_builds_into_the_new_target() {
        let service = Service::new(MemHost::new(&[
            (
                "config.json",
                r#"{"name":"Demo","packs":{"behavior":"BP"}}"#,
            ),
            ("BP/readme.txt", "saved text"),
        ]));
        let id = service
            .open_build(salp_protocol::BuildSessionOpenRequest {
                path: "/project".into(),
                config_path: None,
                options: BuildOptionsDto {
                    mode: Some(salp_protocol::BuildMode::Debug),
                    ..Default::default()
                },
            })
            .await
            .unwrap();
        let session = || salp_protocol::BuildRunRequest::from(id.clone());
        service.run_build(session()).await.unwrap();
        service
            .apply_build_changes(
                &id,
                vec![SessionChange::Entry {
                    path: "BP/readme.txt".into(),
                    kind: Some(ChangeKind::Overlay),
                    source: Some("unsaved text".into()),
                    bytes: None,
                }],
            )
            .await
            .unwrap();
        service
            .handle(Request::Build(BuildRequest::SetMode(
                salp_protocol::BuildSessionModeRequest {
                    session_id: id.clone(),
                    mode: salp_protocol::BuildMode::Production,
                },
            )))
            .await
            .unwrap();
        service.run_build(session()).await.unwrap();

        let fs = service.host().admit_project("/project").unwrap().source_fs;
        let read = |path: &'static str| {
            let fs = Arc::clone(&fs);
            async move {
                fs.read_to_string(camino::Utf8Path::new(path))
                    .await
                    .unwrap()
            }
        };
        // The overlay outlives the switch: the session kept its sources.
        assert_eq!(read("target/release/BP/readme.txt").await, "unsaved text");
        assert_eq!(read("target/packs/BP/readme.txt").await, "saved text");
        service.dispose_build(&id).await.unwrap();
    }

    #[tokio::test]
    async fn set_profile_publishes_the_next_build_to_the_new_targets() {
        let service = Service::new(MemHost::new(&[
            (
                "config.json",
                r#"{"name":"Demo","packs":{"behavior":"BP"},"salp":{"profiles":{"both":{"target":["one","two"]}}}}"#,
            ),
            ("BP/readme.txt", "saved text"),
        ]));
        let id = service
            .open_build(salp_protocol::BuildSessionOpenRequest {
                path: "/project".into(),
                config_path: None,
                options: BuildOptionsDto::default(),
            })
            .await
            .unwrap();
        let session = || salp_protocol::BuildRunRequest::from(id.clone());
        let fs = service.host().admit_project("/project").unwrap().source_fs;
        let exists = |path: &'static str| {
            let fs = Arc::clone(&fs);
            async move { fs.exists(camino::Utf8Path::new(path)).await.unwrap() }
        };
        service.run_build(session()).await.unwrap();
        assert!(exists("target/packs/BP/readme.txt").await);
        for (profile, targets, expected) in [
            (
                Some("both"),
                None,
                ["one/BP/readme.txt", "two/BP/readme.txt"],
            ),
            (
                None,
                Some(vec!["three".into(), "four".into()]),
                ["three/BP/readme.txt", "four/BP/readme.txt"],
            ),
        ] {
            service
                .handle(Request::Build(BuildRequest::SetProfile(
                    salp_protocol::BuildSessionProfileRequest {
                        session_id: id.clone(),
                        profile: profile.map(Into::into),
                        targets,
                        overwrite: None,
                    },
                )))
                .await
                .unwrap();
            service.run_build(session()).await.unwrap();
            for path in expected {
                assert!(exists(path).await, "{path}");
            }
        }
        let error = service
            .handle(Request::Build(BuildRequest::SetProfile(
                salp_protocol::BuildSessionProfileRequest {
                    session_id: id.clone(),
                    profile: Some("missing".into()),
                    targets: None,
                    overwrite: None,
                },
            )))
            .await
            .unwrap_err();
        assert!(
            error.message.contains("No profile named `missing`"),
            "{}",
            error.message
        );
    }

    #[tokio::test]
    async fn replacing_a_foreign_pack_names_the_rule_and_covers_one_build() {
        check_replacement(false).await;
        check_replacement(true).await;
    }

    async fn check_replacement(full: bool) {
        let service = Service::new(MemHost::new(&[
            (
                "config.json",
                r#"{"name":"Demo","packs":{"behavior":"BP"}}"#,
            ),
            ("BP/manifest.json", r#"{"header":{"name":"ours"}}"#),
            ("target/packs/BP/manifest.json", "someone else's"),
        ]));
        let id = service
            .open_build(salp_protocol::BuildSessionOpenRequest {
                path: "/project".into(),
                config_path: None,
                options: BuildOptionsDto::default(),
            })
            .await
            .unwrap();
        let build = || {
            service.run_build(salp_protocol::BuildRunRequest {
                session_id: id.clone(),
                tracked: None,
                full: Some(full),
            })
        };
        let error = build().await.unwrap_err();
        assert_eq!(error.code, salp_protocol::ErrorCode::UnmanagedPack);
        assert_eq!(error.overwrite.as_deref(), Some("behavior@minecraft"));
        service
            .handle(Request::Build(BuildRequest::SetProfile(
                salp_protocol::BuildSessionProfileRequest {
                    session_id: id.clone(),
                    profile: None,
                    targets: None,
                    overwrite: error.overwrite.clone().map(|rule| vec![rule]),
                },
            )))
            .await
            .unwrap();
        build().await.unwrap();
        // Another foreign pack in the same place needs its own Replace.
        let fs = service.host().admit_project("/project").unwrap().source_fs;
        fs.write(
            camino::Utf8Path::new("target/packs/BP/manifest.json"),
            b"replaced again",
        )
        .await
        .unwrap();
        service
            .apply_build_changes(&id, vec![SessionChange::Path("BP/manifest.json".into())])
            .await
            .unwrap();
        let error = build().await.unwrap_err();
        assert_eq!(error.code, salp_protocol::ErrorCode::UnmanagedPack);
    }

    #[tokio::test]
    async fn saved_only_sessions_ignore_drafts_and_reread_saved_files_and_config_before_builds() {
        let service = Service::new(MemHost::new(&[
            (
                "config.json",
                r#"{"name":"Demo","packs":{"behavior":"BP"}}"#,
            ),
            ("BP/readme.txt", "saved text"),
            ("BP/texture.png", "saved pixels"),
            ("NewBP/readme.txt", "new pack saved text"),
        ]));
        let id = service
            .open_build(salp_protocol::BuildSessionOpenRequest {
                path: "/project".into(),
                config_path: None,
                options: BuildOptionsDto {
                    mode: Some(salp_protocol::BuildMode::Production),
                    saved_only: Some(true),
                    ..Default::default()
                },
            })
            .await
            .unwrap();
        let sources = service
            .state
            .builds
            .lookup(&id)
            .unwrap()
            .saved_source
            .as_ref()
            .unwrap()
            .sources
            .clone();
        sources.set_overlays(
            "language-test",
            std::collections::BTreeMap::from([(
                "BP/readme.txt".into(),
                salp_workspace::SourceContent::from("language draft"),
            )]),
        );
        let delta = service
            .apply_build_changes(
                &id,
                vec![
                    SessionChange::Entry {
                        path: "BP/readme.txt".into(),
                        kind: Some(ChangeKind::Overlay),
                        source: Some("unsaved text".into()),
                        bytes: None,
                    },
                    SessionChange::Entry {
                        path: "BP/texture.png".into(),
                        kind: Some(ChangeKind::BinaryOverlay),
                        source: None,
                        bytes: Some(vec![7, 8]),
                    },
                    SessionChange::Entry {
                        path: "config.json".into(),
                        kind: Some(ChangeKind::Overlay),
                        source: Some("invalid unsaved config".into()),
                        bytes: None,
                    },
                ],
            )
            .await
            .unwrap();
        assert!(delta.changed.is_empty());
        assert_eq!(delta.revision, 0);
        let Response::Build(BuildResponse::Prepared { permit, .. }) = service
            .handle(Request::Build(BuildRequest::PrepareSession(
                id.clone().into(),
            )))
            .await
            .unwrap()
        else {
            panic!("expected prepared build")
        };
        let initial_revision = permit.revision;
        // Draft changes while prepared leave the saved-source permit valid.
        service
            .apply_build_changes(
                &id,
                vec![SessionChange::Entry {
                    path: "BP/readme.txt".into(),
                    kind: Some(ChangeKind::Overlay),
                    source: Some("another draft".into()),
                    bytes: None,
                }],
            )
            .await
            .unwrap();
        service
            .handle(Request::Build(BuildRequest::CommitSession(
                salp_protocol::BuildCommitRequest {
                    session_id: id.clone(),
                    permit,
                },
            )))
            .await
            .unwrap();
        let fs = service.host().admit_project("/project").unwrap().source_fs;
        assert_eq!(
            fs.read_to_string(camino::Utf8Path::new("target/release/BP/readme.txt"))
                .await
                .unwrap(),
            "saved text"
        );
        assert_eq!(
            fs.read(camino::Utf8Path::new("target/release/BP/texture.png"))
                .await
                .unwrap(),
            b"saved pixels"
        );
        assert_eq!(
            fs.read_to_string(camino::Utf8Path::new("BP/readme.txt"))
                .await
                .unwrap(),
            "saved text"
        );

        fs.write(camino::Utf8Path::new("config.json"), br#"{"name":"Demo","packs":{"behavior":"NewBP"},"salp":{"profiles":{"release":{"target":"custom"}}}}"#).await.unwrap();
        let reconfigured = service.run_build(id.clone().into()).await.unwrap();
        assert!(reconfigured.input_revision > initial_revision);
        assert_eq!(
            fs.read_to_string(camino::Utf8Path::new("custom/NewBP/readme.txt"))
                .await
                .unwrap(),
            "new pack saved text"
        );

        // No explicit apply/watch event is needed for the next saved build.
        fs.write(camino::Utf8Path::new("NewBP/readme.txt"), b"later save")
            .await
            .unwrap();
        service.run_build(id.clone().into()).await.unwrap();
        assert_eq!(
            fs.read_to_string(camino::Utf8Path::new("custom/NewBP/readme.txt"))
                .await
                .unwrap(),
            "later save"
        );
        service.dispose_build(&id).await.unwrap();
        assert_eq!(
            sources
                .snapshot(Some("language-test"))
                .source(camino::Utf8Path::new("BP/readme.txt")),
            Some("language draft")
        );
    }

    /// A build hands its JSON outputs to the root's language engine: a
    /// transformed file's output (here an `@extend`) with the authored text
    /// it was built from, so the index can read effective content.
    #[tokio::test]
    async fn only_development_builds_publish_editor_outputs() {
        use salp_fs::MemFs;

        let host = crate::BrowserHost::new(|| 0);
        host.register_root(
            "project",
            Arc::new(MemFs::with_files([
                (
                    "config.json",
                    r#"{"name":"Demo","packs":{"behavior":"BP"},"salp":{"build":{"loaders":[{"name":"json","include":["**/*.json"]}]}}}"#,
                ),
                (
                    "BP/entities/base.json",
                    r#"{"format_version":"1.21.0","minecraft:entity":{"description":{"identifier":"demo:base"}}}"#,
                ),
                (
                    "BP/entities/child.json",
                    "/** @extend(./base.json) */\n{\"minecraft:entity\":{\"components\":{\"minecraft:health\":{\"value\":5}}}}",
                ),
            ])),
        );
        let sessions = BuildSessions::default();
        let options = BuildOptionsDto {
            mode: Some(salp_protocol::BuildMode::Debug),
            strict: Some(true),
            ..Default::default()
        };
        let id = sessions
            .open_session(&host, "project".into(), None, options)
            .await
            .unwrap();
        let built = sessions
            .handle(&host, BuildRequest::BuildSession(id.clone().into()))
            .await
            .unwrap();
        assert!(matches!(built, BuildResponse::Stats(_)));
        let source_id = host.admit_project("project").unwrap().source_id;
        let artifacts = sessions.artifacts.get(&source_id).unwrap();
        let outputs = artifacts.outputs();
        assert_eq!(outputs.generation, 1);
        let child = outputs
            .outputs
            .iter()
            .find(|output| output.path == "BP/entities/child.json")
            .expect("the transformed file is an effective output");
        assert!(child.text.contains("demo:base"), "{}", child.text.as_ref());
        assert!(child.text.contains("minecraft:health"));
        assert!(child
            .authored
            .as_deref()
            .is_some_and(|text| text.contains("@extend")));
        // The base it extends is an input: editing it makes this output stale.
        let base = child
            .inputs
            .iter()
            .find(|(path, _)| path == "BP/entities/base.json")
            .expect("the extended base is an input");
        assert!(base.1.contains("demo:base"));

        sessions
            .set_mode(&host, &id, salp_protocol::BuildMode::Production)
            .await
            .unwrap();
        sessions.build_session(&id).await.unwrap();
        assert!(Arc::ptr_eq(&outputs, &artifacts.outputs()));
        let release = host
            .admit_project("project")
            .unwrap()
            .source_fs
            .read_to_string(camino::Utf8Path::new(
                "target/release/BP/entities/child.json",
            ))
            .await
            .unwrap();
        assert!(release.contains("minecraft:health"));

        sessions
            .set_mode(&host, &id, salp_protocol::BuildMode::Debug)
            .await
            .unwrap();
        sessions.build_session(&id).await.unwrap();
        let next = artifacts.outputs();
        assert_eq!(next.generation, outputs.generation + 1);

        let source = "BP/entities/child.json";
        host.admit_project("project")
            .unwrap()
            .source_fs
            .write(camino::Utf8Path::new(source), b"{")
            .await
            .unwrap();
        sessions
            .apply_changes(&id, vec![SessionChange::Path(source.into())])
            .await
            .unwrap();
        assert!(sessions.prepare_session(&id).await.is_err());
        assert!(Arc::ptr_eq(&next, &artifacts.outputs()));
        sessions.dispose_session(&id).await.unwrap();
    }

    #[tokio::test]
    async fn incremental_session_rebinds_observed_config_and_preserves_overlays() {
        use camino::Utf8Path;

        let old_config = r#"{"name":"Before","packs":{"behavior":"BP"},"salp":{"build":{"loaders":[{"name":"json","include":["**/*.json"]}]}}}"#;
        let new_config = r#"{"name":"After","packs":{"behavior":"BP"},"salp":{"build":{"loaders":[{"name":"json","include":["**/*.json"]}]}}}"#;
        let file = "BP/entity.json";
        let host = MemHost::new(&[("config.json", old_config), (file, "{}")]);
        let sessions = BuildSessions::default();
        let id = sessions
            .open_session(
                &host,
                "/project".into(),
                None,
                BuildOptionsDto {
                    mode: Some(salp_protocol::BuildMode::Debug),
                    ..Default::default()
                },
            )
            .await
            .unwrap();
        let build = || sessions.handle(&host, BuildRequest::BuildSession(id.clone().into()));
        build().await.unwrap();
        let admitted = host.admit_project("/project").unwrap();
        let artifacts = sessions.artifacts.get(&admitted.source_id).unwrap();
        let first = artifacts.outputs();
        assert_eq!(first.generation, 1);
        admitted
            .source_fs
            .write(Utf8Path::new("config.json"), new_config.as_bytes())
            .await
            .unwrap();

        sessions
            .apply_changes(
                &id,
                vec![
                    SessionChange::Path("config.json".into()),
                    SessionChange::Entry {
                        path: file.into(),
                        kind: Some(ChangeKind::Overlay),
                        source: Some(r#"{"overlay":true}"#.into()),
                        bytes: None,
                    },
                ],
            )
            .await
            .unwrap();
        build().await.unwrap();
        let written = admitted
            .source_fs
            .read_to_string(Utf8Path::new("target/packs/BP/entity.json"))
            .await
            .unwrap();
        assert!(written.contains("overlay"));
        assert!(Arc::ptr_eq(&artifacts.outputs(), &first));

        sessions
            .apply_changes(
                &id,
                vec![SessionChange::Entry {
                    path: file.into(),
                    kind: Some(ChangeKind::OverlayRemove),
                    source: None,
                    bytes: None,
                }],
            )
            .await
            .unwrap();
        build().await.unwrap();
        let updated = artifacts.outputs();
        assert_eq!(updated.generation, first.generation + 1);
        assert!(matches!(
            &updated.provenance,
            Some(salp_source::OutputProvenance::Development { config, editor: None })
                if config.as_ref() == new_config
        ));
        let source = updated
            .outputs
            .iter()
            .find(|output| output.path == file)
            .unwrap();
        assert_eq!(source.text.as_ref(), "{}");
        sessions.dispose_session(&id).await.unwrap();
    }

    #[tokio::test]
    async fn tracked_builds_read_only_reported_changes_after_the_first_build() {
        let host = MemHost::new(&[
            (
                "config.json",
                r#"{"name":"Demo","packs":{"behavior":"BP"},"salp":{"profiles":{"dev":{"target":"out"}}}}"#,
            ),
            ("BP/a.txt", "a"),
            ("BP/b.txt", "b"),
        ]);
        let sessions = BuildSessions::default();
        let options = BuildOptionsDto {
            saved_only: Some(true),
            ..Default::default()
        };
        let id = sessions
            .open_session(&host, "/project".into(), None, options)
            .await
            .unwrap();
        let build = |tracked| {
            let request = salp_protocol::BuildRunRequest {
                session_id: id.clone(),
                tracked: Some(tracked),
                full: None,
            };
            let built = sessions.handle(&host, BuildRequest::BuildSession(request));
            async move {
                match built.await.unwrap() {
                    BuildResponse::Stats(stats) => stats.files_written,
                    other => panic!("{other:?}"),
                }
            }
        };
        let fs = host.admit_project("/project").unwrap().source_fs;
        let write = |path: &'static str, text: &'static str| {
            let fs = Arc::clone(&fs);
            async move {
                let path = camino::Utf8Path::new(path);
                fs.write_string(path, text).await.unwrap();
            }
        };
        let output = |path: &'static str| {
            let fs = Arc::clone(&fs);
            async move {
                fs.read_to_string(camino::Utf8Path::new(path))
                    .await
                    .unwrap()
            }
        };
        let tell = |path: &str| {
            let changes = vec![SessionChange::Path(path.into())];
            let (sessions, id) = (&sessions, &id);
            async move { sessions.apply_changes(id, changes).await.unwrap() }
        };
        build(true).await;
        write("BP/a.txt", "new a").await;
        write("BP/b.txt", "new b").await;
        assert_eq!(build(true).await, 0);
        tell("BP/a.txt").await;
        assert_eq!(build(true).await, 1);
        assert_eq!(output("out/BP/a.txt").await, "new a");
        assert_eq!(output("out/BP/b.txt").await, "b");
        assert_eq!(build(false).await, 1);
        assert_eq!(output("out/BP/b.txt").await, "new b");

        // A changed config opens the project anew.
        write(
            "config.json",
            r#"{"name":"Demo","packs":{"behavior":"BP"},"salp":{"profiles":{"dev":{"target":"other"}}}}"#,
        )
        .await;
        write("BP/a.txt", "newer a").await;
        tell("config.json").await;
        build(true).await;
        assert_eq!(output("other/BP/a.txt").await, "newer a");
    }

    #[tokio::test]
    async fn cancelling_while_a_full_build_refreshes_stops_it() {
        let host = MemHost::new(&[
            (
                "config.json",
                r#"{"name":"Demo","packs":{"behavior":"BP"},"salp":{"profiles":{"dev":{"target":"out"}}}}"#,
            ),
            ("BP/a.txt", "a"),
        ]);
        let sessions = BuildSessions::default();
        let options = BuildOptionsDto {
            saved_only: Some(true),
            ..Default::default()
        };
        let id = sessions
            .open_session(&host, "/project".into(), None, options)
            .await
            .unwrap();
        let mut run = salp_protocol::BuildRunRequest::from(id.clone());
        run.full = Some(true);
        sessions.refresh_for_run(&host, &run).await.unwrap();
        sessions.cancel_session(&id);
        assert_code(
            sessions.build_session(&id).await.unwrap_err(),
            ErrorCode::Cancelled,
        );
        let fs = host.admit_project("/project").unwrap().source_fs;
        let output = camino::Utf8Path::new("out/BP/a.txt");
        assert!(fs.read(output).await.is_err());

        let next = BuildRequest::BuildSession(id.into());
        sessions.handle(&host, next).await.unwrap();
        assert_eq!(fs.read(output).await.unwrap(), b"a");
    }

    /// Both ways to build: at once, and prepared for the browser's permit.
    #[tokio::test]
    async fn full_builds_start_over_once() {
        for prepared in [false, true] {
            let config = r#"{"name":"Demo","packs":{"behavior":"BP"},"salp":{"profiles":{"dev":{"target":"out"}},"build":{"loaders":[{"name":"stamp","include":["**/*.src"]},{"name":"script","include":["BP/scripts/main.js"],"options":{"entry":true}},"json"]}}}"#;
            let host = MemHost::new(&[
                ("config.json", config),
                (
                    "salp/extensions/stamp/manifest.json",
                    r#"{"id":"stamp","name":"Stamp","version":"1.0.0","contributes":{"loaders":[{"name":"stamp","path":"./stamp.js"}]}}"#,
                ),
                (
                    "salp/extensions/stamp/stamp.js",
                    "export function load(path, source) { return `one ${source}` }",
                ),
                (
                    "node_modules/dep/package.json",
                    r#"{"name":"dep","version":"1.0.0","main":"index.js"}"#,
                ),
                (
                    "node_modules/dep/index.js",
                    "export const dep = 'first dep'",
                ),
                (
                    "BP/scripts/main.js",
                    "import { dep } from 'dep'; console.warn(dep)",
                ),
                ("BP/a.src", "a"),
                ("BP/b.json", "{}"),
            ]);
            let sessions = BuildSessions::default();
            let options = BuildOptionsDto {
                saved_only: Some(true),
                ..Default::default()
            };
            let id = sessions
                .open_session(&host, "/project".into(), None, options)
                .await
                .unwrap();
            let build = |full: bool| {
                let run = salp_protocol::BuildRunRequest {
                    session_id: id.clone(),
                    tracked: Some(true),
                    full: Some(full),
                };
                let (sessions, host, id) = (&sessions, &host, id.clone());
                async move {
                    if !prepared {
                        let built = sessions.handle(host, BuildRequest::BuildSession(run));
                        let BuildResponse::Stats(stats) = built.await? else {
                            panic!("expected stats");
                        };
                        return Ok(stats.files_written);
                    }
                    let built = sessions.handle(host, BuildRequest::PrepareSession(run));
                    let BuildResponse::Prepared { permit, .. } = built.await? else {
                        panic!("expected a prepared build");
                    };
                    let stats = sessions.commit_session(&id, permit).await?;
                    Ok::<_, HostError>(stats.files_written)
                }
            };
            let fs = host.admit_project("/project").unwrap().source_fs;
            let write = |path: &'static str, text: &'static str| {
                let fs = Arc::clone(&fs);
                async move {
                    let path = camino::Utf8Path::new(path);
                    fs.write_string(path, text).await.unwrap();
                }
            };
            let output = |path: &'static str| {
                let fs = Arc::clone(&fs);
                async move {
                    fs.read_to_string(camino::Utf8Path::new(path))
                        .await
                        .unwrap()
                }
            };

            let plugin = "salp/extensions/stamp/stamp.js";
            let all = build(false).await.unwrap();
            assert_eq!(output("out/BP/a.src").await, "one a");
            assert_eq!(build(true).await.unwrap(), all);

            write(
                plugin,
                "export function load(path, source) { return `two ${source}` }",
            )
            .await;
            write(
                "node_modules/dep/index.js",
                "export const dep = 'second dep'",
            )
            .await;
            write("BP/a.src", "unreported").await;
            assert_eq!(build(true).await.unwrap(), all);
            assert_eq!(output("out/BP/a.src").await, "two unreported");
            assert!(output("out/BP/scripts/main.js")
                .await
                .contains("second dep"));

            // Later builds are incremental again.
            assert_eq!(build(false).await.unwrap(), 0);
            write("BP/a.src", "a").await;
            let changes = vec![SessionChange::Path("BP/a.src".into())];
            sessions.apply_changes(&id, changes).await.unwrap();
            assert_eq!(build(false).await.unwrap(), 1);
            assert_eq!(output("out/BP/a.src").await, "two a");

            // An extension that doesn't load leaves the session as it was,
            // except that the next build reads everything.
            write("BP/a.src", "again").await;
            write("salp/extensions/stamp/manifest.json", "{").await;
            assert!(build(true).await.is_err());
            assert_eq!(build(false).await.unwrap(), 1);
            assert_eq!(output("out/BP/a.src").await, "two again");

            // After a full build that fails later, the next one evaluates the
            // whole project but writes only what changed.
            write(
                "salp/extensions/stamp/manifest.json",
                r#"{"id":"stamp","name":"Stamp","version":"1.0.0","contributes":{"loaders":[{"name":"stamp","path":"./stamp.js"}]}}"#,
            )
            .await;
            write(
                plugin,
                "export function load(path, source) { return `three ${source}` }",
            )
            .await;
            write("BP/b.json", "{invalid").await;
            assert!(build(true).await.is_err());
            assert_eq!(output("out/BP/a.src").await, "two again");
            write("BP/b.json", "{}").await;
            let changes = vec![SessionChange::Path("BP/b.json".into())];
            sessions.apply_changes(&id, changes).await.unwrap();
            assert_eq!(build(false).await.unwrap(), 1);
            assert_eq!(output("out/BP/a.src").await, "three again");
            sessions.dispose_session(&id).await.unwrap();
        }
    }

    #[tokio::test]
    async fn saved_only_refresh_keeps_the_admitted_browser_root_and_source_owner() {
        use camino::Utf8Path;
        use salp_fs::MemFs;

        let config = r#"{"name":"Demo","packs":{"behavior":"BP"}}"#;
        let original = Arc::new(MemFs::with_files([
            ("config.json", config),
            ("BP/readme.txt", "original saved source"),
            ("NewBP/readme.txt", "original reconfigured source"),
        ]));
        let replacement = Arc::new(MemFs::with_files([
            ("config.json", config),
            ("BP/readme.txt", "replacement saved source"),
        ]));
        let host = crate::BrowserHost::new(|| 0);
        host.register_root("project", original.clone());
        let sessions = BuildSessions::default();
        let options = || BuildOptionsDto {
            saved_only: Some(true),
            mode: Some(salp_protocol::BuildMode::Production),
            ..Default::default()
        };
        let first = sessions
            .open_session(&host, "project".into(), None, options())
            .await
            .unwrap();
        let first_sources = sessions
            .lookup(&first)
            .unwrap()
            .saved_source
            .as_ref()
            .unwrap()
            .sources
            .clone();
        host.unregister_root("project");
        // Temporary worker registrations can be released immediately after open.
        sessions
            .handle(&host, BuildRequest::BuildSession(first.clone().into()))
            .await
            .unwrap();
        assert_eq!(
            original
                .read_to_string(Utf8Path::new("target/release/BP/readme.txt"))
                .await
                .unwrap(),
            "original saved source"
        );

        host.register_root("project", replacement.clone());
        let second = sessions
            .open_session(&host, "project".into(), None, options())
            .await
            .unwrap();
        let second_sources = sessions
            .lookup(&second)
            .unwrap()
            .saved_source
            .as_ref()
            .unwrap()
            .sources
            .clone();
        assert!(!Arc::ptr_eq(&first_sources, &second_sources));
        for session_id in [&first, &second] {
            sessions
                .handle(&host, BuildRequest::BuildSession(session_id.clone().into()))
                .await
                .unwrap();
        }
        assert_eq!(
            original
                .read_to_string(Utf8Path::new("target/release/BP/readme.txt"))
                .await
                .unwrap(),
            "original saved source"
        );
        assert_eq!(
            replacement
                .read_to_string(Utf8Path::new("target/release/BP/readme.txt"))
                .await
                .unwrap(),
            "replacement saved source"
        );

        // Config reopen must use both the original saved view and its output FS.
        original.write(Utf8Path::new("config.json"), br#"{"name":"Demo","packs":{"behavior":"NewBP"},"salp":{"profiles":{"release":{"target":"custom"}}}}"#).await.unwrap();
        sessions
            .handle(&host, BuildRequest::BuildSession(first.clone().into()))
            .await
            .unwrap();
        assert_eq!(
            original
                .read_to_string(Utf8Path::new("custom/NewBP/readme.txt"))
                .await
                .unwrap(),
            "original reconfigured source"
        );
        assert!(!replacement
            .exists(Utf8Path::new("custom/NewBP/readme.txt"))
            .await
            .unwrap());
        assert_eq!(first_sources.config().unwrap().packs["behavior"], "NewBP");
        assert_eq!(second_sources.config().unwrap().packs["behavior"], "BP");
        for session_id in [&first, &second] {
            sessions.dispose_session(session_id).await.unwrap();
        }
    }

    #[tokio::test]
    async fn saved_only_refresh_observes_same_length_saves_with_unchanged_timestamps() {
        use camino::Utf8Path;

        let fs = Arc::new(RefreshGateFs {
            inner: salp_fs::MemFs::with_files([
                (
                    "config.json",
                    r#"{"name":"Demo","packs":{"behavior":"BP"}}"#,
                ),
                ("BP/readme.txt", "first saved"),
            ]),
            read_gate: Mutex::new(None),
        });
        let host = crate::BrowserHost::new(|| 0);
        host.register_root("project", fs.clone());
        let sessions = BuildSessions::default();
        let id = sessions
            .open_session(
                &host,
                "project".into(),
                None,
                BuildOptionsDto {
                    mode: Some(salp_protocol::BuildMode::Production),
                    saved_only: Some(true),
                    ..Default::default()
                },
            )
            .await
            .unwrap();
        let actor = sessions.lookup(&id).unwrap().actor.clone();
        let BuildResponse::Stats(first) = sessions
            .handle(&host, BuildRequest::BuildSession(id.clone().into()))
            .await
            .unwrap()
        else {
            panic!("expected build statistics");
        };
        assert_eq!(
            fs.inner
                .read_to_string(Utf8Path::new("target/release/BP/readme.txt"))
                .await
                .unwrap(),
            "first saved"
        );

        // No watcher event; both versions have equal lengths and fixed stamps.
        fs.inner
            .write(Utf8Path::new("BP/readme.txt"), b"later saved")
            .await
            .unwrap();
        let BuildResponse::Stats(second) = sessions
            .handle(&host, BuildRequest::BuildSession(id.clone().into()))
            .await
            .unwrap()
        else {
            panic!("expected build statistics");
        };
        assert!(second.input_revision > first.input_revision);
        assert_eq!(
            fs.inner
                .read_to_string(Utf8Path::new("target/release/BP/readme.txt"))
                .await
                .unwrap(),
            "later saved"
        );

        // Rereading byte-identical saved sources keeps the retained source state.
        sessions
            .refresh_saved_session(&host, &id, false, false)
            .await
            .unwrap();
        let revision = actor
            .call(|entry| Box::pin(async move { entry.session.revision() }))
            .await
            .unwrap();
        assert_eq!(revision, second.input_revision);
        sessions.dispose_session(&id).await.unwrap();
    }

    type RefreshReadGate = (
        tokio::sync::oneshot::Sender<()>,
        tokio::sync::oneshot::Receiver<()>,
    );

    struct RefreshGateFs {
        inner: salp_fs::MemFs,
        read_gate: Mutex<Option<RefreshReadGate>>,
    }

    impl ProjectFs for RefreshGateFs {
        fn read<'a>(&'a self, path: &'a camino::Utf8Path) -> salp_fs::FsFuture<'a, Vec<u8>> {
            Box::pin(async move {
                let gate = if path.as_str() == "BP/readme.txt" {
                    self.read_gate.lock().unwrap().take()
                } else {
                    None
                };
                if let Some((started, release)) = gate {
                    let _ = started.send(());
                    let _ = release.await;
                }
                self.inner.read(path).await
            })
        }
        fn metadata<'a>(
            &'a self,
            path: &'a camino::Utf8Path,
        ) -> salp_fs::FsFuture<'a, salp_fs::FsMetadata> {
            Box::pin(async move {
                let mut metadata = self.inner.metadata(path).await?;
                // Browser FSA lastModified has only millisecond precision.
                metadata.modified_ns = Some(123);
                Ok(metadata)
            })
        }
        fn write<'a>(
            &'a self,
            path: &'a camino::Utf8Path,
            bytes: &'a [u8],
        ) -> salp_fs::FsFuture<'a, ()> {
            self.inner.write(path, bytes)
        }
        fn remove_file<'a>(&'a self, path: &'a camino::Utf8Path) -> salp_fs::FsFuture<'a, ()> {
            self.inner.remove_file(path)
        }
        fn create_dir_all<'a>(&'a self, path: &'a camino::Utf8Path) -> salp_fs::FsFuture<'a, ()> {
            self.inner.create_dir_all(path)
        }
        fn remove_dir_all<'a>(&'a self, path: &'a camino::Utf8Path) -> salp_fs::FsFuture<'a, ()> {
            self.inner.remove_dir_all(path)
        }
        fn exists<'a>(&'a self, path: &'a camino::Utf8Path) -> salp_fs::FsFuture<'a, bool> {
            self.inner.exists(path)
        }
        fn is_dir<'a>(&'a self, path: &'a camino::Utf8Path) -> salp_fs::FsFuture<'a, bool> {
            self.inner.is_dir(path)
        }
        fn canonicalize<'a>(
            &'a self,
            path: &'a camino::Utf8Path,
        ) -> salp_fs::FsFuture<'a, camino::Utf8PathBuf> {
            self.inner.canonicalize(path)
        }
        fn read_dir<'a>(
            &'a self,
            path: &'a camino::Utf8Path,
        ) -> salp_fs::FsFuture<'a, Vec<salp_fs::DirEntry>> {
            self.inner.read_dir(path)
        }
    }

    #[tokio::test]
    async fn cancelled_saved_refresh_reply_keeps_its_actor_lease_until_close_drains() {
        use camino::Utf8Path;
        use futures_util::FutureExt;
        use std::time::Duration;

        let fs = Arc::new(RefreshGateFs {
            inner: salp_fs::MemFs::with_files([
                (
                    "config.json",
                    r#"{"name":"Demo","packs":{"behavior":"BP"}}"#,
                ),
                ("BP/readme.txt", "saved source"),
            ]),
            read_gate: Mutex::new(None),
        });
        let host = Arc::new(crate::BrowserHost::new(|| 0));
        host.register_root("project", fs.clone());
        let sessions = Arc::new(BuildSessions::default());
        let id = sessions
            .open_session(
                host.as_ref(),
                "project".into(),
                None,
                BuildOptionsDto {
                    saved_only: Some(true),
                    ..Default::default()
                },
            )
            .await
            .unwrap();
        let actor = sessions.lookup(&id).unwrap().actor.clone();
        let (started, entered) = tokio::sync::oneshot::channel();
        let (release, held) = tokio::sync::oneshot::channel();
        *fs.read_gate.lock().unwrap() = Some((started, held));
        let refresh = {
            let host = host.clone();
            let sessions = sessions.clone();
            let id = id.clone();
            tokio::spawn(async move {
                sessions
                    .refresh_saved_session(host.as_ref(), &id, false, false)
                    .await
            })
        };
        tokio::time::timeout(Duration::from_secs(10), entered)
            .await
            .unwrap()
            .unwrap();
        refresh.abort();
        assert!(refresh.await.unwrap_err().is_cancelled());
        let mut closing = Box::pin(sessions.dispose_session(&id));
        assert!(closing.as_mut().now_or_never().is_none());
        assert!(sessions.lookup(&id).is_err());
        release.send(()).unwrap();
        tokio::time::timeout(Duration::from_secs(10), closing)
            .await
            .unwrap()
            .unwrap();
        assert!(actor
            .call(|state| Box::pin(async move { state.closed }))
            .await
            .unwrap());
        assert!(!fs
            .inner
            .exists(Utf8Path::new("target/packs/BP/readme.txt"))
            .await
            .unwrap());
    }

    fn demo_options() -> BuildOptionsDto {
        BuildOptionsDto {
            saved_only: None,
            mode: None,
            strict: None,
            targets: Some(vec!["out".into()]),
            profile: None,
            timings: None,
            no_cache: None,
            overwrite: None,
            memory_outputs: None,
        }
    }

    #[tokio::test]
    async fn abandoning_a_prepare_accepts_edits_again_and_keeps_unpublished_output() {
        let host = demo_host();
        let sessions = BuildSessions::default();
        let id = sessions
            .open_session(&host, "/project".into(), None, demo_options())
            .await
            .unwrap();
        let edit = |source: &str| {
            vec![SessionChange::Entry {
                path: "BP/hello.molang".into(),
                kind: Some(ChangeKind::Overlay),
                source: Some(source.into()),
                bytes: None,
            }]
        };

        sessions.prepare_session(&id).await.unwrap();
        let refused = sessions.apply_changes(&id, edit("math.cos(1)")).await;
        assert_code(refused.unwrap_err(), ErrorCode::InvalidInput);

        sessions.abandon_prepared(&id).await.unwrap();
        sessions.abandon_prepared(&id).await.unwrap(); // idempotent
        sessions
            .apply_changes(&id, edit("math.cos(2)"))
            .await
            .unwrap();
        let (_, permit) = sessions.prepare_session(&id).await.unwrap();
        let stats = sessions.commit_session(&id, permit).await.unwrap();
        assert!(stats.files_written >= 1);
        sessions.dispose_session(&id).await.unwrap();
    }

    /// Replays the exact requests the browser build worker sends when an edit
    /// supersedes a prepared build (`packages/ide-runtime` asserts the worker
    /// side of the same fixture).
    #[tokio::test]
    async fn browser_refused_publication_sequence_is_accepted() {
        let fixture: serde_json::Value = serde_json::from_str(include_str!(
            "../../../fixtures/service/refused-publication.json"
        ))
        .unwrap();
        let service = Service::new(demo_host());
        let Response::Build(salp_protocol::BuildResponse::SessionOpened(opened)) = service
            .handle(Request::Build(salp_protocol::BuildRequest::OpenSession(
                salp_protocol::BuildSessionOpenRequest {
                    path: "/project".into(),
                    config_path: None,
                    options: demo_options(),
                },
            )))
            .await
            .unwrap()
        else {
            panic!("expected an opened session");
        };
        let mut permit = serde_json::Value::Null;
        for step in fixture["requests"].as_array().unwrap() {
            let text = step
                .to_string()
                .replace(
                    "\"$SESSION\"",
                    &serde_json::to_string(&opened.session_id).unwrap(),
                )
                .replace("\"$PERMIT\"", &permit.to_string());
            let request: Request = serde_json::from_str(&text).unwrap();
            let response = service
                .handle(request)
                .await
                .unwrap_or_else(|error| panic!("{step} was rejected: {error}"));
            if let Response::Build(BuildResponse::Prepared { permit: next, .. }) = response {
                permit = serde_json::to_value(next).unwrap();
            }
        }
    }
}

#[cfg(test)]
mod dependency_graph_tests {
    use super::*;
    use crate::host::ProjectAdmit;
    use crate::test_support::MemHost;
    use salp_protocol::ChangeKind;

    #[tokio::test]
    async fn dependency_graph_is_cold_until_commit_and_never_exposes_stale_or_failed_build_imports()
    {
        let host = MemHost::new(&[
            (
                "config.json",
                r#"{"name":"Graph","packs":{"behaviorPack":"BP"},"salp":{"build":{"loaders":[{"name":"json","include":["**/*.json"]}]}}}"#,
            ),
            (
                "BP/entities/demo.json",
                "/** @import(../shared/base.json) */\n{}",
            ),
            ("BP/shared/base.json", "{\"saved\":true}"),
        ]);
        let sessions = BuildSessions::default();
        let id = sessions
            .open_session(
                &host,
                "/project".into(),
                None,
                BuildOptionsDto {
                    saved_only: Some(true),
                    targets: Some(vec!["out".into()]),
                    no_cache: Some(true),
                    ..Default::default()
                },
            )
            .await
            .unwrap();
        let cold = sessions.dependency_graph(&id).await.unwrap();
        assert!(!cold.built && !cold.current && cold.nodes.is_empty());
        let (_, permit) = sessions.prepare_session(&id).await.unwrap();
        assert!(!sessions.dependency_graph(&id).await.unwrap().current);
        sessions.commit_session(&id, permit).await.unwrap();
        let graph = sessions.dependency_graph(&id).await.unwrap();
        assert!(graph.built && graph.current);
        assert_eq!(
            graph
                .nodes
                .iter()
                .find(|node| node.path == "BP/entities/demo.json")
                .unwrap()
                .imports,
            ["BP/shared/base.json"]
        );
        sessions
            .apply_changes(
                &id,
                vec![SessionChange::Entry {
                    path: "BP/entities/demo.json".into(),
                    kind: Some(ChangeKind::Overlay),
                    source: Some("invalid draft".into()),
                    bytes: None,
                }],
            )
            .await
            .unwrap();
        assert!(sessions.dependency_graph(&id).await.unwrap().current);
        let source = host.admit_project("/project").unwrap().source_fs;
        source
            .write(
                camino::Utf8Path::new("BP/entities/demo.json"),
                b"{invalid saved",
            )
            .await
            .unwrap();
        sessions
            .apply_changes(
                &id,
                vec![SessionChange::Path("BP/entities/demo.json".into())],
            )
            .await
            .unwrap();
        let stale = sessions.dependency_graph(&id).await.unwrap();
        assert!(stale.built && !stale.current && stale.nodes.is_empty());
        assert!(sessions.build_session(&id).await.is_err());
        assert!(!sessions.dependency_graph(&id).await.unwrap().current);
        source
            .write(camino::Utf8Path::new("BP/entities/demo.json"), b"{}")
            .await
            .unwrap();
        sessions
            .apply_changes(
                &id,
                vec![SessionChange::Path("BP/entities/demo.json".into())],
            )
            .await
            .unwrap();
        sessions.build_session(&id).await.unwrap();
        let graph = sessions.dependency_graph(&id).await.unwrap();
        assert!(graph.current);
        assert!(graph
            .nodes
            .iter()
            .find(|node| node.path == "BP/entities/demo.json")
            .unwrap()
            .imports
            .is_empty());
        sessions.dispose_session(&id).await.unwrap();
        assert!(sessions.dependency_graph(&id).await.is_err());
    }
}
