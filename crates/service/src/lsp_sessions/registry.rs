//! Actor-backed LSP sessions owned by one [`crate::Service`].
//!
//! Open is config-only; pack indexing runs on a background host worker and
//! installs through the mutation Actor so initialize/completions stay responsive.

use std::fmt::Write;
use std::sync::Arc;
#[cfg(feature = "build")]
use std::sync::Mutex;

use futures_channel::oneshot;
use futures_util::future::{AbortHandle, Abortable, Shared};
use futures_util::FutureExt;
use salp_analysis::SweepFingerprint;
use salp_lsp::{capture, capture_config_only, CapturePolicy, Dispatcher};
use salp_protocol::HostError;
use salp_protocol::WorkspaceFileChange as WorkspaceFileChangeDto;
use salp_workspace::workspace_snapshot::{
    SnapshotFileDiagnostics, SnapshotFileStamp, WorkspaceStartupSnapshot,
};
use salp_workspace::ExtensionManifests;
use uuid::Uuid;

use crate::host::Host;
use crate::runtime::{Actor, Turn};
use crate::session_registry::SessionRegistry;

use super::session::LspSessionState;
#[cfg(not(target_arch = "wasm32"))]
use super::LSP_SESSION_REPLY_TIMEOUT;
use super::{closed_lsp_session, LspMessageBatch, LSP_AWAIT_LIMIT_MILLIS};

/// Capture already read metadata alongside authored text. Only assets
/// can be stamped independently of the captured text.
/// The post-sweep check still reads every stamp from disk.
pub(super) async fn seed_stamps(
    sources: &salp_workspace::WorkspaceSources,
    fs: &dyn salp_fs::ProjectFs,
    files: &[salp_lsp::WorkspaceFileEntry],
    extension_files: &salp_workspace::ExtensionFiles,
) -> Option<Vec<SnapshotFileStamp>> {
    let mut stamps = Vec::with_capacity(files.len());
    let mut missing = Vec::new();
    for file in files {
        let path = camino::Utf8Path::new(&file.path);
        if let Some(meta) = sources.saved_text_metadata(path, &file.source) {
            stamps.push(SnapshotFileStamp {
                path: file.path.clone(),
                length: meta.len,
                modified_ns: meta.modified_ns,
            });
        } else if file.source.is_empty()
            && salp_workspace::classify_workspace_path_in(path, extension_files)
                != salp_workspace::WorkspacePathKind::Text
        {
            missing.push(path.to_owned());
        } else {
            // A new stat might stamp an old capture with a later edit's time.
            return None;
        }
    }
    if !missing.is_empty() {
        stamps.extend(WorkspaceStartupSnapshot::collect_stamps(fs, &missing).await?);
        stamps.sort_unstable_by(|a, b| a.path.cmp(&b.path));
    }
    (stamps.len() == files.len()).then_some(stamps)
}

pub(super) struct SessionHandles {
    pub(super) actor: Actor<LspSessionState>,
    /// The project files, for loading extension languages again.
    pub(super) fs: Arc<dyn salp_fs::ProjectFs>,
    /// Sources to recapture when the language extension files change.
    pub(super) sources: Arc<salp_workspace::WorkspaceSources>,
    /// What other programs change, on hosts that can watch the project.
    #[cfg(not(target_arch = "wasm32"))]
    pub(super) outside: Arc<super::outside::Outside>,
    seed: Option<Shared<oneshot::Receiver<Result<(), HostError>>>>,
    seed_abort: AbortHandle,
    /// Different registered projects may share one language server root URI.
    #[cfg(feature = "lint")]
    source_id: String,
    /// What the root's speculative host opens from, and the host once open.
    #[cfg(feature = "build")]
    pub(super) speculation: Option<SpeculationSeed>,
}

#[cfg(feature = "build")]
pub(super) struct SpeculationSeed {
    /// The session, which names its editor lane.
    editor: String,
    path: String,
    source_id: String,
    sources: Arc<salp_workspace::WorkspaceSources>,
    pub(super) artifacts: Arc<salp_source::ArtifactStore>,
    opened: Mutex<Option<Arc<crate::speculation::Speculation>>>,
}

#[cfg(feature = "build")]
impl Drop for SpeculationSeed {
    fn drop(&mut self) {
        if let Ok(Some(speculation)) = self.opened.get_mut() {
            speculation.forget(&self.editor);
        }
        self.artifacts.forget_editor(&self.editor);
    }
}

impl Drop for SessionHandles {
    fn drop(&mut self) {
        // The scan owns another actor handle; stop it when the registry owner
        // disappears so closed projects release their worker and filesystem.
        self.seed_abort.abort();
    }
}

/// Open language sessions, owned by one [`crate::Service`].
#[derive(Default)]
pub(crate) struct LanguageSessions {
    pub(super) sessions: SessionRegistry<String, SessionHandles>,
    sources: Arc<crate::workspace_sources::WorkspaceRoots>,
    artifacts: Arc<crate::workspace_sources::ArtifactRoots>,
    #[cfg(feature = "build")]
    speculations: crate::speculation::Speculations,
}

/// A host may accept a task but drop it before its runtime starts. Keep
/// cleanup armed until the actor itself finishes the reservation.
struct WorkerReservation {
    actor: Actor<LspSessionState>,
    cleanup: Option<fn(&mut LspSessionState)>,
}

impl Drop for WorkerReservation {
    fn drop(&mut self) {
        if let Some(cleanup) = self.cleanup {
            let _ = self
                .actor
                .detach(move |state| Box::pin(async move { cleanup(state) }));
        }
    }
}

impl WorkerReservation {
    fn reserve_types(actor: Actor<LspSessionState>, state: &mut LspSessionState) -> Option<Self> {
        if !state.reserve_type_acquisition() {
            return None;
        }
        Some(Self {
            actor,
            cleanup: Some(LspSessionState::abandon_type_acquisition),
        })
    }

    fn complete(mut self) {
        self.cleanup = None;
    }

    fn capture_types(
        self,
        state: &mut LspSessionState,
    ) -> Option<(Self, u64, Arc<salp_typescript::Sources>)> {
        if let Some((generation, sources)) = state.capture_type_sources() {
            return Some((self, generation, sources));
        }
        state.finish_type_acquisition();
        self.complete();
        None
    }
}

impl LanguageSessions {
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

    /// Run `f` on a session's analysis inside its actor.
    #[cfg(test)]
    pub(crate) async fn with_analysis<R: Send + 'static>(
        &self,
        session_id: &str,
        f: impl FnOnce(&mut salp_analysis::Analysis) -> R + Send + 'static,
    ) -> Result<R, HostError> {
        self.lookup_actor(session_id)?
            .call(move |state| Box::pin(async move { f(state.server.analysis_mut_for_test()) }))
            .await
    }

    /// Reload languages after an extension change or a potential fix to a
    /// failed capture. The client polls for progress and the new languages.
    /// The receiver resolves once they are installed.
    pub(super) async fn reload_languages<H: Host + ?Sized>(
        &self,
        host: &H,
        session_id: &str,
        batch: &mut LspMessageBatch,
        recapture: bool,
    ) -> Result<oneshot::Receiver<()>, HostError> {
        let handles = self
            .sessions
            .lease(session_id)?
            .ok_or_else(closed_lsp_session)?;
        let fs = Arc::clone(&handles.fs);
        let actor = handles.actor.clone();
        let sources = Arc::clone(&handles.sources);
        let owner = actor.clone();
        let (reload, reservation) = actor
            .call(move |state| {
                Box::pin(async move {
                    let reload = match recapture {
                        true => state.begin_recapture(),
                        false => state.begin_reload(),
                    }?;
                    Ok::<_, HostError>((
                        reload,
                        WorkerReservation {
                            actor: owner,
                            cleanup: Some(LspSessionState::finish_reload),
                        },
                    ))
                })
            })
            .await??;
        batch.pending = true;
        let (installed, reloaded) = oneshot::channel();
        host.spawn_worker(
            "salp-lsp-languages",
            Box::new(move || {
                Box::pin(async move {
                    let manifests = ExtensionManifests::capture(fs.as_ref(), Some(&sources)).await;
                    let languages = salp_lsp::Languages::load_captured(
                        fs.as_ref(),
                        &manifests,
                        &mut |extension| {
                            *reload.compiling.lock().expect("reload progress") =
                                Some(extension.to_owned());
                            reload.wake.notify();
                        },
                    )
                    .await;
                    let snapshot = if reload.files.as_ref() == Some(&manifests.files) {
                        Ok(None)
                    } else {
                        let policy =
                            CapturePolicy::packs(camino::Utf8Path::new("config.json"), false)
                                .with_manifests(&manifests);
                        let scan =
                            || capture(&sources, fs.as_ref(), &reload.root_uri, policy, &|_, _| {});
                        let snapshot = match scan().await {
                            Err(salp_lsp::WorkspaceError::File { .. }) => scan().await,
                            result => result,
                        };
                        snapshot.map(Some)
                    };
                    let _ = actor
                        .call(move |state| {
                            Box::pin(async move {
                                state.install_reload(reload, languages, manifests.files, snapshot);
                                reservation.complete();
                            })
                        })
                        .await;
                    let _ = installed.send(());
                })
            }),
        )?;
        Ok(reloaded)
    }

    fn lookup_actor(&self, session_id: &str) -> Result<Actor<LspSessionState>, HostError> {
        self.sessions
            .lease(session_id)?
            .map(|handles| handles.actor.clone())
            .ok_or_else(closed_lsp_session)
    }

    #[cfg(not(target_arch = "wasm32"))]
    pub(crate) fn open_ids(&self) -> Vec<String> {
        self.sessions.ids()
    }

    #[cfg(not(target_arch = "wasm32"))]
    pub(crate) fn evict_session(&self, session_id: &str) {
        if let Ok(Some(close)) = self.sessions.begin_close(session_id) {
            if let Some(handles) = close.value() {
                handles.seed_abort.abort();
            }
        }
    }

    pub(super) async fn call_session<R, F>(
        &self,
        session_id: &str,
        operation: &str,
        f: F,
    ) -> Result<R, HostError>
    where
        R: crate::host::MaybeSend + 'static,
        F: for<'a> FnOnce(&'a mut LspSessionState) -> crate::host::LocalBoxFuture<'a, R>
            + crate::host::MaybeSend
            + 'static,
    {
        let actor = self.lookup_actor(session_id)?;
        self.call_actor(&actor, session_id, operation, Turn::Ordered, f)
            .await
    }

    async fn call_actor<R, F>(
        &self,
        actor: &Actor<LspSessionState>,
        session_id: &str,
        operation: &str,
        turn: Turn,
        f: F,
    ) -> Result<R, HostError>
    where
        R: crate::host::MaybeSend + 'static,
        F: for<'a> FnOnce(&'a mut LspSessionState) -> crate::host::LocalBoxFuture<'a, R>
            + crate::host::MaybeSend
            + 'static,
    {
        let lease = self
            .sessions
            .lease(session_id)?
            .ok_or_else(closed_lsp_session)?;
        let reply = actor.call_as(turn, move |state| {
            let pending = f(state);
            Box::pin(async move {
                let _operation = lease;
                pending.await
            })
        });
        #[cfg(not(target_arch = "wasm32"))]
        match tokio::time::timeout(LSP_SESSION_REPLY_TIMEOUT, reply).await {
            Ok(result) => result,
            Err(_) => {
                self.evict_session(session_id);
                Err(crate::error::internal(format!(
                    "LSP session timed out during {operation}"
                )))
            }
        }
        #[cfg(target_arch = "wasm32")]
        {
            let _ = operation;
            reply.await
        }
    }

    pub(crate) async fn open_session<H: Host + ?Sized>(
        &self,
        host: &H,
        path: String,
        root_uri: Option<String>,
    ) -> Result<(String, String), HostError> {
        let session_id = Uuid::new_v4().to_string();
        let reservation = self.sessions.reserve(session_id.clone())?;
        let (fs, source_identity) = host
            .admit_project(&path)
            .map(|a| (a.source_fs, a.source_id))?;
        let sources = self.sources.get(&source_identity)?;
        let artifacts = self.artifacts.get(&source_identity)?;
        #[cfg(feature = "build")]
        let speculation = Some(SpeculationSeed {
            editor: session_id.clone(),
            path: path.clone(),
            source_id: source_identity.clone(),
            sources: Arc::clone(&sources),
            artifacts: Arc::clone(&artifacts),
            opened: Mutex::new(None),
        });
        let fs = sources.filesystem(fs);
        let root_uri = root_uri
            .filter(|value| !value.trim().is_empty())
            .unwrap_or_else(|| host.lsp_root_uri(&path));

        let fs_for_init = Arc::clone(&fs);
        let sources_for_init = Arc::clone(&sources);
        let root_uri_for_init = root_uri.clone();
        let id = session_id.clone();
        let (actor, (root_uri, config_source, seed_progress)) =
            Actor::spawn(host, "salp-lsp-session", move || {
                Box::pin(async move {
                    let config_snapshot = capture_config_only(
                        fs_for_init.as_ref(),
                        &root_uri_for_init,
                        camino::Utf8Path::new("config.json"),
                    )
                    .await
                    .map_err(crate::error::workspace)?;
                    let config_source = config_snapshot.config_source.clone();
                    let case_insensitive = fs_for_init.case_insensitive().await.unwrap_or(false);
                    let mut server = Dispatcher::try_new().map_err(crate::error::lsp)?;
                    server.set_case_insensitive_paths(case_insensitive);
                    server
                        .set_workspace_config(config_snapshot)
                        .map_err(crate::error::lsp)?;
                    server.share_artifacts(artifacts, id.clone());
                    let mut state = LspSessionState::new(server, root_uri_for_init.clone());
                    state.bind_sources(sources_for_init, id.clone());
                    let progress = state.track_seed();
                    Ok((state, (root_uri_for_init, config_source, progress)))
                })
            })
            .await?;

        #[cfg(not(target_arch = "wasm32"))]
        let outside = Arc::<super::outside::Outside>::default();
        #[cfg(not(target_arch = "wasm32"))]
        let (roots, watch_id) = (Arc::clone(&self.sources), source_identity.clone());
        let (seed_tx, seed_rx) = oneshot::channel();
        let (seed_abort, seed_registration) = AbortHandle::new_pair();
        let handles = SessionHandles {
            actor: actor.clone(),
            fs: Arc::clone(&fs),
            sources: Arc::clone(&sources),
            #[cfg(not(target_arch = "wasm32"))]
            outside: Arc::clone(&outside),
            seed: Some(seed_rx.shared()),
            seed_abort,
            #[cfg(feature = "lint")]
            source_id: source_identity,
            #[cfg(feature = "build")]
            speculation,
        };

        let seed_fs = Arc::clone(&fs);
        let seed_uri = root_uri.clone();
        let seed_actor = actor;
        host.spawn_worker(
            "salp-lsp-seed",
            Box::new(move || {
                let seed = async move {
                    let result = async {
                        // Before anything is read, so that no change is missed.
                        #[cfg(not(target_arch = "wasm32"))]
                        outside
                            .follow(&roots, &watch_id, seed_fs.as_ref(), &config_source)
                            .await;
                        let manifests =
                            ExtensionManifests::capture(seed_fs.as_ref(), Some(&sources)).await;
                        let bedrock_digest = salp_bedrock_data::bedrock_data()
                            .ok()
                            .and_then(|data| data.bundle_digest_hex())
                            .unwrap_or_default();
                        let snapshot_key = WorkspaceStartupSnapshot::key_for_workspace(
                            env!("CARGO_PKG_VERSION"),
                            &bedrock_digest,
                            &seed_uri,
                            &config_source,
                            &manifests.fingerprint(),
                        );
                        let mut cached_inputs = None;
                        if let Some(cached) = WorkspaceStartupSnapshot::load_from(
                            &WorkspaceStartupSnapshot::db_store(),
                            seed_fs.as_ref(),
                            &snapshot_key,
                        )
                        .await
                        {
                            let paths: Vec<camino::Utf8PathBuf> = cached
                                .files
                                .iter()
                                .map(|entry| camino::Utf8PathBuf::from(&entry.path))
                                .collect();
                            let verified_fresh =
                                WorkspaceStartupSnapshot::collect_stamps(seed_fs.as_ref(), &paths)
                                    .await
                                    .is_some_and(|stamps| {
                                        stamps.len() == cached.files.len()
                                            && cached.diff_stamps(&stamps).is_fresh()
                                    });
                            cached_inputs = Some(cached.inputs);
                            let snapshot_paths: Vec<String> =
                                cached.files.into_iter().map(|entry| entry.path).collect();
                            let entries: Vec<(String, String, Vec<u8>)> = cached
                                .diagnostics
                                .into_iter()
                                .map(|entry| (entry.path, entry.uri, entry.payload))
                                .collect();
                            if verified_fresh || !entries.is_empty() {
                                let _ = seed_actor
                                    .call(move |state| {
                                        Box::pin(async move {
                                            state.seed_cached_startup_diagnostics(
                                                entries,
                                                verified_fresh,
                                                snapshot_paths,
                                            );
                                        })
                                    })
                                    .await;
                            }
                        }
                        let snapshot = capture(
                            &sources,
                            seed_fs.as_ref(),
                            &seed_uri,
                            CapturePolicy::packs(camino::Utf8Path::new("config.json"), false)
                                .with_manifests(&manifests),
                            &|read, total| seed_progress.record(read, total),
                        )
                        .await
                        .map_err(crate::error::workspace)?;
                        let mut inputs = WorkspaceStartupSnapshot::fingerprint_inputs(
                            snapshot.files.iter().map(|file| {
                                (
                                    file.path.as_str(),
                                    file.bytes
                                        .as_deref()
                                        .unwrap_or_else(|| file.source.as_bytes()),
                                )
                            }),
                        );
                        let pre_sweep_stamps = seed_stamps(
                            &sources,
                            seed_fs.as_ref(),
                            &snapshot.files,
                            &manifests.files,
                        )
                        .await;
                        let languages = salp_lsp::Languages::load_captured(
                            seed_fs.as_ref(),
                            &manifests,
                            &mut |extension| seed_progress.compiling(extension),
                        )
                        .await;
                        // A guest can be rebuilt without a new manifest.
                        let _ = write!(inputs, ":{:016x}", languages.fingerprint());
                        seed_actor
                            .call(move |state| {
                                Box::pin(async move {
                                    if state.seed.is_collecting() {
                                        state.set_seed_snapshot_meta(
                                            snapshot_key,
                                            inputs,
                                            cached_inputs,
                                            pre_sweep_stamps,
                                        );
                                    }
                                    state.install_seed(snapshot, languages, manifests.files, 1)
                                })
                            })
                            .await??;
                        Ok(())
                    }
                    .await;
                    if result.is_err() {
                        let _ = seed_actor
                            .call(move |state| {
                                Box::pin(async move {
                                    state.abandon_seed();
                                })
                            })
                            .await;
                    }
                    let _ = seed_tx.send(result);
                };
                Box::pin(async move {
                    // Cancel pending I/O and actor replies together. Reads already
                    // dispatched to the OS may finish; the scan stops scheduling
                    // work as soon as cancellation is observed at a poll boundary.
                    let _ = Abortable::new(seed, seed_registration).await;
                })
            }),
        )?;

        // Publish only after both workers started. On either a spawn failure or
        // a poisoned registry, dropping `handles` cancels the seed and actor.
        reservation.publish(handles)?;
        Ok((session_id, root_uri))
    }

    #[cfg(feature = "lint")]
    /// An open session analyzing `root_uri`, so lint reuses its source
    /// snapshot and editor overlays instead of indexing the project again.
    /// Multiple sessions for the same project are ambiguous.
    pub(crate) async fn lint_session(&self, source_id: &str, root_uri: &str) -> Option<String> {
        let root = root_uri.trim_end_matches('/');
        let mut found = None;
        let candidates = self
            .sessions
            .leases()
            .ok()?
            .into_iter()
            .filter(|(_, handles)| handles.source_id == source_id)
            .map(|(id, handles)| (id, handles.actor.clone()))
            .collect::<Vec<_>>();
        for (id, actor) in candidates {
            // Explicit snapshots can change the root after opening.
            let current = actor
                .call(|state| Box::pin(async move { state.root_uri.clone() }))
                .await
                .ok()?;
            if current.trim_end_matches('/') == root && found.replace(id).is_some() {
                return None;
            }
        }
        found
    }

    #[cfg(feature = "lint")]
    /// Language sources of a seeded session; `None` while its workspace scan
    /// is still running or it closed, so the caller falls back to a standalone analysis.
    /// The last part is the project revision, for [`Self::prepare_lint`].
    pub(crate) async fn lint_sources(
        &self,
        session_id: &str,
        root_uri: &str,
    ) -> Result<
        Option<(
            Vec<(String, salp_revision::Revision)>,
            Option<SweepFingerprint>,
            u64,
        )>,
        HostError,
    > {
        // Linting a project analyzes every file; it must not trip the
        // interactive reply timeout that evicts stalled sessions.
        let Some(lease) = self.sessions.lease(session_id)? else {
            return Ok(None);
        };
        let actor = lease.actor.clone();
        let root = root_uri.trim_end_matches('/').to_owned();
        actor
            .call(move |state: &mut LspSessionState| {
                Box::pin(async move {
                    let _operation = lease;
                    if state.root_uri.trim_end_matches('/') != root
                        || !matches!(state.seed, super::session::SeedPhase::Settled)
                    {
                        return None;
                    }
                    let sources = state.server.lint_sources();
                    let fingerprint = state.server.lint_fingerprint();
                    let revision = state.server.analysis().project_revision();
                    Some((sources, fingerprint, revision))
                }) as crate::host::LocalBoxFuture<'_, _>
            })
            .await
    }

    #[cfg(feature = "lint")]
    /// Prepare lint jobs for `paths`, or `None` when the project is no longer
    /// at `revision`. Only this preparation runs on the actor; the caller runs
    /// the jobs elsewhere, so editor requests are not queued behind them.
    pub(crate) async fn prepare_lint(
        &self,
        session_id: &str,
        paths: Vec<String>,
        revision: u64,
    ) -> Result<Option<salp_analysis::LintJobs>, HostError> {
        let lease = self
            .sessions
            .lease(session_id)?
            .ok_or_else(closed_lsp_session)?;
        let actor = lease.actor.clone();
        actor
            .call(move |state: &mut LspSessionState| {
                Box::pin(async move {
                    let _operation = lease;
                    let jobs = state.server.prepare_lint(&paths);
                    // Preparing takes in pending edits.
                    (state.server.analysis().project_revision() == revision).then_some(jobs)
                }) as crate::host::LocalBoxFuture<'_, _>
            })
            .await
    }

    pub(crate) async fn await_seed(&self, session_id: String) -> Result<(), HostError> {
        let (rx, abort) = {
            let Some(handles) = self.sessions.lease(&session_id)? else {
                return Ok(());
            };
            (handles.seed.clone(), handles.seed_abort.clone())
        };
        let Some(rx) = rx else {
            return Ok(());
        };
        match rx.await {
            Ok(result) => result,
            // Closing a session cancels its scan and drops the sender. Existing
            // waiters settle just like requests made after the session closed.
            Err(_) if abort.is_aborted() => Ok(()),
            Err(_) => Err(crate::error::internal("LSP workspace seed channel closed")),
        }
    }

    /// Apply a parsed batch without type acquisition or speculation.
    #[cfg(test)]
    pub(crate) async fn send_batch(
        &self,
        session_id: String,
        messages: Vec<serde_json::Value>,
    ) -> Result<LspMessageBatch, HostError> {
        self.call_session(&session_id, "request", move |state| {
            Box::pin(async move { state.send_batch(messages) })
        })
        .await?
    }

    pub(crate) async fn send_batch_with_types<H: Host + ?Sized>(
        &self,
        host: &H,
        session_id: String,
        messages: Vec<salp_protocol::Blob>,
    ) -> Result<LspMessageBatch, HostError> {
        let messages = super::session::decode_messages(&messages)?;
        let acquire = messages.iter().any(|message| {
            message
                .method()
                .is_some_and(super::session::type_inputs_changed)
        });
        let actor = self.lookup_actor(&session_id)?;
        // Reserve acquisition in the batch's own job: a second actor call would
        // queue the reply behind diagnostics jobs that arrived meanwhile. The
        // capture itself commits the project and walks every script, so the
        // worker runs it, outside this job's reply deadline.
        let owner = acquire.then(|| actor.clone());
        let (mut batch, reserved) = self
            .call_actor(
                &actor,
                &session_id,
                "request",
                Turn::Ordered,
                move |state| {
                    Box::pin(async move {
                        let batch = state.send_editor_batch(messages)?;
                        let reserved =
                            owner.and_then(|actor| WorkerReservation::reserve_types(actor, state));
                        Ok::<_, HostError>((batch, reserved))
                    })
                },
            )
            .await??;
        if let Some(reservation) = reserved {
            Self::start_reserved_acquisition(host, actor, reservation, &mut batch);
        }
        // Off in the browser, where a background build would run on this same
        // thread: it delays requests while typing, and an endless project
        // script would stop the session, because nothing can interrupt it.
        #[cfg(feature = "build")]
        if acquire && !cfg!(target_arch = "wasm32") {
            self.speculate(host, &session_id).await;
            self.await_outputs(&session_id, &mut batch);
        }
        Ok(batch)
    }

    /// Run the root's pipeline speculatively on this session's unsaved text,
    /// in the background. Best effort: a root that cannot build (no config,
    /// no packs) simply has no speculative outputs.
    #[cfg(feature = "build")]
    async fn speculate<H: Host + ?Sized>(&self, host: &H, session_id: &str) {
        let Ok(Some(handles)) = self.sessions.lease(session_id) else {
            return;
        };
        let Some(seed) = handles.speculation.as_ref() else {
            return;
        };
        let opened = seed.opened.lock().ok().and_then(|opened| opened.clone());
        let speculation = match opened {
            Some(speculation) => speculation,
            None => {
                let Ok(Some(speculation)) = self
                    .speculations
                    .get(
                        host,
                        &seed.path,
                        &seed.source_id,
                        &seed.sources,
                        &seed.artifacts,
                    )
                    .await
                else {
                    return;
                };
                if let Ok(mut opened) = seed.opened.lock() {
                    *opened = Some(Arc::clone(&speculation));
                }
                speculation
            }
        };
        let _ = speculation.request(session_id);
    }

    /// Tell the index, before a session takes `changes` in, that the outputs
    /// it reads miss them.
    #[cfg(feature = "build")]
    pub(super) fn outdate_outputs(
        &self,
        session_id: &str,
        changes: &crate::speculation::SavedChanges,
    ) {
        if let Ok(Some(handles)) = self.sessions.lease(session_id) {
            if let Some(seed) = handles.speculation.as_ref() {
                changes.note(&seed.artifacts);
            }
        }
    }

    /// Keep the client listening while a background build runs.
    #[cfg(feature = "build")]
    fn await_outputs(&self, session_id: &str, batch: &mut LspMessageBatch) {
        if let Ok(Some(handles)) = self.sessions.lease(session_id) {
            let seed = handles.speculation.as_ref();
            batch.pending |= seed.is_some_and(|seed| seed.artifacts.expects_outputs());
        }
    }

    /// Tell the root's speculative host, if one is open, what changed on disk.
    #[cfg(feature = "build")]
    pub(super) fn note_saved(
        &self,
        session_id: &str,
        changes: crate::speculation::SavedChanges,
        batch: &mut LspMessageBatch,
    ) {
        let Ok(Some(handles)) = self.sessions.lease(session_id) else {
            return;
        };
        if let Some(seed) = handles.speculation.as_ref() {
            self.speculations
                .note_saved(&seed.source_id, session_id, changes);
        }
        self.await_outputs(session_id, batch);
    }

    /// One coalescing host worker performs npm I/O outside both the actor and
    /// the serialized transport queue. New edits remain live while it fetches.
    /// Nothing is scheduled unless an edit since the last capture can change
    /// the acquisition plan.
    pub(crate) async fn schedule_types<H: Host + ?Sized>(
        &self,
        host: &H,
        session_id: &str,
        batch: &mut LspMessageBatch,
    ) -> Result<(), HostError> {
        let actor = self.lookup_actor(session_id)?;
        let owner = actor.clone();
        let reserved = actor
            .call(move |state| {
                Box::pin(async move { WorkerReservation::reserve_types(owner, state) })
            })
            .await?;
        if let Some(reservation) = reserved {
            Self::start_reserved_acquisition(host, actor, reservation, batch);
        }
        Ok(())
    }

    /// Start a reserved run for `batch`'s reply. The batch's edits are
    /// applied either way, so a worker that cannot start is reported in the
    /// reply instead of failing it and dropping its responses.
    fn start_reserved_acquisition<H: Host + ?Sized>(
        host: &H,
        actor: Actor<LspSessionState>,
        reservation: WorkerReservation,
        batch: &mut LspMessageBatch,
    ) {
        match Self::spawn_type_acquisition(host, actor, reservation) {
            Ok(()) => batch.pending = true,
            Err(error) => {
                let message = serde_json::json!({
                    "jsonrpc": "2.0",
                    "method": "window/logMessage",
                    "params": {
                        "type": 1,
                        "message": format!("TypeScript declarations could not start: {}", error.message),
                    },
                });
                batch
                    .messages
                    .push(salp_protocol::Blob::from(message.to_string().into_bytes()));
            }
        }
    }

    /// Capture and fetch declarations for a reserved run on a worker,
    /// re-capturing until the authored plan stops changing. Clears the
    /// session's running flag.
    fn spawn_type_acquisition<H: Host + ?Sized>(
        host: &H,
        actor: Actor<LspSessionState>,
        reservation: WorkerReservation,
    ) -> Result<(), HostError> {
        host.spawn_worker(
            "salp-type-acquisition",
            Box::new(move || {
                Box::pin(async move {
                    let mut next = actor
                        .call(move |state| {
                            Box::pin(async move { reservation.capture_types(state) })
                        })
                        .await;
                    while let Ok(Some((reservation, generation, previous))) = next {
                        let mut sources = previous.as_ref().clone();
                        let report = salp_typescript::acquire_default_sources(&mut sources).await;
                        let mut changes = previous
                            .files
                            .keys()
                            .filter(|path| !sources.files.contains_key(*path))
                            .map(|path| (path.clone(), None))
                            .collect::<Vec<_>>();
                        changes.extend(
                            sources
                                .files
                                .into_iter()
                                .filter(|(path, source)| previous.files.get(path) != Some(source))
                                .map(|(path, source)| (path, Some(source))),
                        );
                        next = actor
                            .call(move |state| {
                                Box::pin(async move {
                                    if generation != state.type_inputs_generation {
                                        return reservation.capture_types(state);
                                    }
                                    state.install_types(generation, changes, report.diagnostics);
                                    state.finish_type_acquisition();
                                    reservation.complete();
                                    None
                                })
                            })
                            .await;
                    }
                })
            }),
        )
    }

    pub(crate) async fn poll(
        &self,
        session_id: String,
        force: bool,
    ) -> Result<LspMessageBatch, HostError> {
        self.call_session(&session_id, "deferred diagnostics", move |state| {
            Box::pin(async move { state.poll(force) })
        })
        .await?
    }

    /// Hold the request until background analysis has messages, nothing is
    /// pending any more, or the await limit passes. Clients keep exactly one
    /// of these outstanding instead of polling on timers.
    pub(crate) async fn await_messages<H: Host + ?Sized>(
        &self,
        host: &H,
        session_id: String,
    ) -> Result<LspMessageBatch, HostError> {
        let started = web_time::Instant::now();
        let limit = std::time::Duration::from_millis(LSP_AWAIT_LIMIT_MILLIS);
        loop {
            let (batch, until_due, mut wake) = self
                .call_actor(
                    &self.lookup_actor(&session_id)?,
                    &session_id,
                    "deferred diagnostics",
                    Turn::Background,
                    |state| {
                        Box::pin(async move {
                            // Arm before polling. A wake while waiting in the queue
                            // is already accounted for by this turn.
                            let cursor = state.server.background_wake().subscribe();
                            let start = web_time::Instant::now();
                            let batch = state.poll(false)?;
                            let due = state.until_next_wake(start.elapsed());
                            Ok::<_, HostError>((batch, due, cursor))
                        })
                    },
                )
                .await??;
            let remaining = limit.saturating_sub(started.elapsed());
            if !batch.messages.is_empty() || !batch.pending || remaining.is_zero() {
                if !batch.pending {
                    self.maybe_persist_startup_snapshot(host, &session_id).await;
                }
                return Ok(batch);
            }
            let interval =
                until_due.map_or(remaining, |due| salp_lsp::timer_slice(due).min(remaining));
            if interval.is_zero() {
                // Yield an actual browser task between inline slices.
                host.sleep(interval).await;
            } else {
                let notified = wake.wait();
                futures_util::pin_mut!(notified);
                futures_util::future::select(notified, host.sleep(interval)).await;
            }
        }
    }

    async fn maybe_persist_startup_snapshot<H: Host + ?Sized>(&self, host: &H, session_id: &str) {
        let Ok(Some(handles)) = self.sessions.lease(session_id) else {
            return;
        };
        let fs = Arc::clone(&handles.fs);
        let Ok(Some(((key, inputs), pre_stamps, raw_diagnostics))) = handles
            .actor
            .call(|state| Box::pin(async move { state.take_snapshot_to_persist() }))
            .await
        else {
            return;
        };
        let _ = host.spawn_worker(
            "salp-lsp-snapshot-save",
            Box::new(move || {
                Box::pin(async move {
                    let paths: Vec<camino::Utf8PathBuf> = pre_stamps
                        .iter()
                        .map(|stamp| camino::Utf8PathBuf::from(&stamp.path))
                        .collect();
                    let Some(post_stamps) =
                        WorkspaceStartupSnapshot::collect_stamps(fs.as_ref(), &paths).await
                    else {
                        return;
                    };
                    // Abort persistence if any file changed on disk between seed
                    // capture and diagnostics settling.
                    if post_stamps != pre_stamps {
                        return;
                    }
                    let diagnostics = raw_diagnostics
                        .into_iter()
                        .map(|(path, uri, payload)| SnapshotFileDiagnostics { path, uri, payload })
                        .collect();
                    let snapshot =
                        WorkspaceStartupSnapshot::new(key, inputs, pre_stamps, diagnostics);
                    let _ = snapshot
                        .save_to(&WorkspaceStartupSnapshot::db_store(), fs.as_ref())
                        .await;
                })
            }),
        );
    }

    #[cfg(test)]
    pub(crate) async fn query<H: Host + ?Sized>(
        &self,
        host: &H,
        session_id: String,
        query: salp_protocol::LanguageQuery,
    ) -> Result<salp_protocol::LanguageQueryResult, HostError> {
        self.query_layered(host, session_id, query, None).await
    }

    /// The session's pack layer and the filesystem its files read through
    /// (unsaved text buffers over the project), for work that runs off the
    /// session actor.
    pub(crate) async fn texture_layer(
        &self,
        session_id: &str,
    ) -> Result<(Option<salp_bedrock::PackLayer>, Arc<dyn salp_fs::ProjectFs>), HostError> {
        let fs = self
            .sessions
            .lease(session_id)?
            .map(|handles| Arc::clone(&handles.fs))
            .ok_or_else(closed_lsp_session)?;
        let layer = self
            .call_session(session_id, "texture layer", |state| {
                Box::pin(async move { state.texture_layer() })
            })
            .await??;
        Ok((layer, fs))
    }

    /// What a jigsaw preview reads from the session's index, committed
    /// buffers included, for assembly off the session actor.
    pub(crate) async fn jigsaw_preview_sources(
        &self,
        session_id: &str,
        source_path: &str,
    ) -> Result<salp_bedrock::index_queries::JigsawPreviewSources, HostError> {
        let source_path = source_path.to_owned();
        self.call_session(session_id, "jigsaw sources", move |state| {
            Box::pin(async move { state.jigsaw_preview_sources(&source_path) })
        })
        .await?
    }

    /// Answer a project query, layered over `vanilla` when it carries one.
    pub(crate) async fn query_layered<H: Host + ?Sized>(
        &self,
        host: &H,
        session_id: String,
        query: salp_protocol::LanguageQuery,
        vanilla: Option<std::sync::Arc<salp_bedrock::VanillaLayer>>,
    ) -> Result<salp_protocol::LanguageQueryResult, HostError> {
        use salp_protocol::{LanguageQuery, LanguageQueryResult};
        let (uri, pointers, recursive, skip_validation, known) = match query {
            LanguageQuery::JsonEditorModels {
                uri,
                pointers,
                recursive,
                skip_validation,
                known,
            } => (
                uri,
                pointers,
                recursive,
                skip_validation.unwrap_or(false),
                known,
            ),
            query => {
                return self
                    .call_session(&session_id, "query", move |state| {
                        Box::pin(async move { state.query_layered(query, vanilla.as_deref()) })
                    })
                    .await?
            }
        };
        let actor = self.lookup_actor(&session_id)?;
        let job = self
            .call_actor(
                &actor,
                &session_id,
                "prepare editor models",
                Turn::Ordered,
                move |state| {
                    Box::pin(async move {
                        if state.closed {
                            return Err(closed_lsp_session());
                        }
                        state
                            .server
                            .analysis()
                            .prepare_json_editor_models(&uri, pointers, recursive, skip_validation)
                            .map(|job| job.without_known(known))
                            .map_err(model_error)
                    })
                },
            )
            .await??;
        let _cancel = CancelModelOnDrop(job.stop().clone());
        let job = run_editor_model_job(host, job).await?;
        let answer = self
            .call_actor(
                &actor,
                &session_id,
                "editor model delivery",
                Turn::Ordered,
                move |state| {
                    Box::pin(async move {
                        if state.closed {
                            return Err(closed_lsp_session());
                        }
                        if !job.is_current(state.server.analysis()) {
                            return Err(model_error(
                                salp_analysis::JsonEditorModelError::Cancelled,
                            ));
                        }
                        Ok(job.into_answer())
                    })
                },
            )
            .await??;
        Ok(LanguageQueryResult::JsonEditorModels {
            models: answer.models,
            shapes: answer.shapes,
        })
    }

    pub(crate) async fn apply_file_changes<H: Host + ?Sized>(
        &self,
        host: &H,
        session_id: String,
        changes: Vec<WorkspaceFileChangeDto>,
    ) -> Result<LspMessageBatch, HostError> {
        super::session::validate_change_count(changes.len())?;
        #[cfg(feature = "build")]
        let saved = crate::speculation::SavedChanges::files(&changes);
        #[cfg(feature = "build")]
        self.outdate_outputs(&session_id, &saved);
        let (changes, binaries) = self.load_binary_changes(&session_id, changes).await?;
        if !binaries.is_empty() {
            self.call_session(&session_id, "workspace binary update", move |state| {
                Box::pin(async move { state.apply_binary_changes(binaries) })
            })
            .await??;
        }
        #[cfg(not(target_arch = "wasm32"))]
        self.note_own_saves(&session_id, &changes).await;
        let reload = changes.iter().any(|change| is_extension_path(&change.path));
        let (mut batch, retry) = self
            .call_session(&session_id, "workspace batch update", move |state| {
                Box::pin(async move {
                    let retry = changes.iter().any(|change| state.needs_reload(change));
                    let batch = state.apply_file_changes(changes)?;
                    Ok::<_, HostError>((batch, retry))
                })
            })
            .await??;
        #[cfg(feature = "build")]
        self.note_saved(&session_id, saved, &mut batch);
        if reload || retry {
            let reload = self.reload_languages(host, &session_id, &mut batch, false);
            drop(reload.await?);
        }
        Ok(batch)
    }

    pub(crate) async fn apply_file_change<H: Host + ?Sized>(
        &self,
        host: &H,
        session_id: String,
        change: WorkspaceFileChangeDto,
    ) -> Result<LspMessageBatch, HostError> {
        #[cfg(feature = "build")]
        let saved = crate::speculation::SavedChanges::files(std::slice::from_ref(&change));
        #[cfg(feature = "build")]
        self.outdate_outputs(&session_id, &saved);
        if salp_analysis::indexes_binary_contents(&change.path) {
            let (_, binaries) = self.load_binary_changes(&session_id, vec![change]).await?;
            #[cfg_attr(not(feature = "build"), allow(unused_mut))]
            let mut batch = self
                .call_session(&session_id, "workspace binary update", move |state| {
                    Box::pin(async move { state.apply_binary_changes(binaries) })
                })
                .await??;
            #[cfg(feature = "build")]
            self.note_saved(&session_id, saved, &mut batch);
            return Ok(batch);
        }
        #[cfg(not(target_arch = "wasm32"))]
        self.note_own_saves(&session_id, std::slice::from_ref(&change))
            .await;
        let reload = is_extension_path(&change.path);
        let (mut batch, retry) = self
            .call_session(&session_id, "workspace update", move |state| {
                Box::pin(async move {
                    let retry = state.needs_reload(&change);
                    let batch = state.apply_file_change(change)?;
                    Ok::<_, HostError>((batch, retry))
                })
            })
            .await??;
        #[cfg(feature = "build")]
        self.note_saved(&session_id, saved, &mut batch);
        if reload || retry {
            let reload = self.reload_languages(host, &session_id, &mut batch, false);
            drop(reload.await?);
        }
        Ok(batch)
    }

    /// Split off changes to binary files the index reads and load their
    /// bytes from the session's project files: hosts report only that such
    /// a file changed. A file that cannot be read counts as deleted.
    async fn load_binary_changes(
        &self,
        session_id: &str,
        changes: Vec<WorkspaceFileChangeDto>,
    ) -> Result<
        (
            Vec<WorkspaceFileChangeDto>,
            Vec<super::session::BinaryChange>,
        ),
        HostError,
    > {
        let (binary, text): (Vec<_>, Vec<_>) = changes
            .into_iter()
            .partition(|change| salp_analysis::indexes_binary_contents(&change.path));
        if binary.is_empty() {
            return Ok((text, Vec::new()));
        }
        let fs = {
            let handles = self
                .sessions
                .lease(session_id)?
                .ok_or_else(closed_lsp_session)?;
            Arc::clone(&handles.fs)
        };
        let mut loaded = Vec::with_capacity(binary.len());
        for change in binary {
            let path = salp_fs::normalize_slashes(change.path.trim_start_matches('/'));
            let bytes = match change.source {
                None => None,
                Some(_) => fs
                    .read(camino::Utf8Path::new(&path))
                    .await
                    .ok()
                    .map(Arc::<[u8]>::from),
            };
            loaded.push((path, bytes, change.revision));
        }
        Ok((text, loaded))
    }

    #[cfg(test)]
    pub(crate) async fn set_snapshot(
        &self,
        session_id: String,
        snapshot: salp_lsp::WorkspaceSnapshot,
    ) -> Result<LspMessageBatch, HostError> {
        // The snapshot is already loaded, so installing it is one actor turn.
        // Taking a fresh generation still supersedes a slower initial seed.
        self.call_session(&session_id, "workspace snapshot", move |state| {
            Box::pin(async move { state.set_snapshot(snapshot) })
        })
        .await?
    }

    /// Install a wire snapshot, converted inside the session so text it
    /// already holds is reused instead of copied.
    pub(crate) async fn set_wire_snapshot(
        &self,
        session_id: String,
        snapshot: salp_protocol::LspWorkspaceSnapshot,
    ) -> Result<LspMessageBatch, HostError> {
        #[cfg(feature = "build")]
        let saved = crate::speculation::SavedChanges::everything();
        #[cfg(feature = "build")]
        self.outdate_outputs(&session_id, &saved);
        #[cfg_attr(not(feature = "build"), allow(unused_mut))]
        let mut batch = self
            .call_session(&session_id, "workspace snapshot", move |state| {
                Box::pin(async move {
                    let snapshot = state.adopt_wire_snapshot(snapshot);
                    state.set_snapshot(snapshot)
                })
            })
            .await??;
        #[cfg(feature = "build")]
        self.note_saved(&session_id, saved, &mut batch);
        Ok(batch)
    }

    pub(crate) async fn dispose_session(&self, session_id: String) -> Result<(), HostError> {
        let Some(close) = self.sessions.begin_close(&session_id)? else {
            return Ok(());
        };
        if !close.is_leader() {
            return close.wait().await;
        }
        if let Some(handles) = close.value() {
            handles.seed_abort.abort();
        }
        crate::runtime::owned(async move {
            close.drained().await;
            let Some(handles) = close.value() else {
                return close.finish(Ok(())).await;
            };
            let actor = handles.actor.clone();
            let result = actor
                .call(|state| {
                    Box::pin(async move {
                        state.close();
                    })
                })
                .await;
            close.finish(result).await
        })
        .await?
    }

    #[cfg(all(test, not(target_arch = "wasm32")))]
    pub(crate) async fn send_batch_with_timeout(
        &self,
        session_id: String,
        messages: Vec<serde_json::Value>,
        timeout: std::time::Duration,
    ) -> Result<LspMessageBatch, HostError> {
        let actor = self.lookup_actor(&session_id)?;
        let reply = actor.call(move |state| Box::pin(async move { state.send_batch(messages) }));
        match tokio::time::timeout(timeout, reply).await {
            Ok(result) => result?,
            Err(_) => {
                self.evict_session(&session_id);
                Err(crate::error::internal(
                    "LSP session timed out during request",
                ))
            }
        }
    }

    #[cfg(all(test, not(target_arch = "wasm32")))]
    pub(crate) fn insert_test_session(
        &self,
        session_id: String,
        actor: Actor<LspSessionState>,
    ) -> Result<(), HostError> {
        self.sessions.reserve(session_id)?.publish(SessionHandles {
            actor,
            fs: Arc::new(salp_fs::MemFs::new()),
            sources: Default::default(),
            outside: Default::default(),
            seed: None,
            seed_abort: AbortHandle::new_pair().0,
            #[cfg(feature = "lint")]
            source_id: String::new(),
            #[cfg(feature = "build")]
            speculation: None,
        })?;
        Ok(())
    }

    #[cfg(all(test, not(target_arch = "wasm32")))]
    pub(crate) fn session_registered(&self, session_id: &str) -> bool {
        self.sessions
            .lease(session_id)
            .is_ok_and(|lease| lease.is_some())
    }
}

struct CancelModelOnDrop(salp_analysis::JobStop);
impl Drop for CancelModelOnDrop {
    fn drop(&mut self) {
        self.0.cancel();
    }
}

fn model_error(error: salp_analysis::JsonEditorModelError) -> HostError {
    match error {
        salp_analysis::JsonEditorModelError::Cancelled => {
            HostError::new(salp_protocol::ErrorCode::Cancelled, error.to_string())
        }
        _ => crate::error::invalid(error.to_string()),
    }
}

async fn run_editor_model_job<H: Host + ?Sized>(
    host: &H,
    job: salp_analysis::JsonEditorModelJob,
) -> Result<salp_analysis::JsonEditorModelJob, HostError> {
    #[cfg(not(target_arch = "wasm32"))]
    {
        let mut job = job;
        host.spawn_blocking(move || {
            while job.run_next().map_err(model_error)? {}
            Ok(job)
        })
        .await
    }
    #[cfg(target_arch = "wasm32")]
    {
        run_editor_model_steps(host, job).await
    }
}

/// A real host task between bounded pointers lets worker messages apply edits/cancellation.
#[cfg(any(target_arch = "wasm32", test))]
async fn run_editor_model_steps<H: Host + ?Sized>(
    host: &H,
    mut job: salp_analysis::JsonEditorModelJob,
) -> Result<salp_analysis::JsonEditorModelJob, HostError> {
    loop {
        host.sleep(std::time::Duration::ZERO).await;
        if !job.run_next().map_err(model_error)? {
            return Ok(job);
        }
    }
}

/// Whether a changed project path can change the extension languages.
pub(crate) fn is_extension_path(path: &str) -> bool {
    salp_fs::normalize_slashes(path.trim_start_matches('/')).starts_with("salp/extensions/")
}

#[cfg(test)]
#[path = "model_query_tests.rs"]
mod model_tests;

#[cfg(all(test, not(target_arch = "wasm32")))]
mod registry_lifetime_tests {
    use super::*;
    use futures_util::FutureExt;

    #[tokio::test]
    async fn concurrent_dispose_callers_receive_the_same_stopped_worker_error() {
        let sessions = LanguageSessions::default();
        let id = "stopped".to_owned();
        sessions
            .insert_test_session(id.clone(), Actor::stopped_for_test())
            .unwrap();
        let operation = sessions.sessions.lease(&id).unwrap().unwrap();
        let mut leader = Box::pin(sessions.dispose_session(id.clone()));
        assert!(leader.as_mut().now_or_never().is_none());
        let mut follower = Box::pin(sessions.dispose_session(id));
        assert!(follower.as_mut().now_or_never().is_none());
        drop(operation);
        let first = leader.await.unwrap_err();
        let second = follower.await.unwrap_err();
        assert_eq!(first.code, salp_protocol::ErrorCode::Closed);
        assert_eq!(
            serde_json::to_value(first).unwrap(),
            serde_json::to_value(second).unwrap()
        );
    }

    #[tokio::test]
    async fn cancelled_dispose_reply_still_closes_actor_and_clears_source_lane() {
        let host = crate::test_support::MemHost::new(&[(
            "config.json",
            r#"{"name":"Demo","packs":{"behaviorPack":"BP"}}"#,
        )]);
        let sessions = LanguageSessions::default();
        let (id, _) = sessions
            .open_session(&host, "/project".into(), None)
            .await
            .unwrap();
        sessions.await_seed(id.clone()).await.unwrap();
        let operation = sessions.sessions.lease(&id).unwrap().unwrap();
        let actor = operation.actor.clone();
        let mut first = Box::pin(sessions.dispose_session(id.clone()));
        assert!(first.as_mut().now_or_never().is_none());
        drop(first);
        let mut repeated = Box::pin(sessions.dispose_session(id.clone()));
        assert!(repeated.as_mut().now_or_never().is_none());
        drop(operation);
        repeated.await.unwrap();
        assert!(actor
            .call(|state| Box::pin(async move { state.closed }))
            .await
            .unwrap());
        assert!(!sessions.session_registered(&id));
    }
}
