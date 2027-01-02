//! Opening a build session and keeping its inputs up to date.

use super::options::build_options;
use super::*;
use salp_project_config::{parse_project_config, ProjectConfig};
use uuid::Uuid;

/// The request owns all work done outside the actor. A later request
/// cannot inherit an earlier full rewrite or its editor publication order.
pub(super) struct BuildPlan {
    pub(super) handles: Lease<BuildSessionId, SessionHandles>,
    pub(super) work: RunInputs,
}

pub(super) struct RunInputs {
    run: salp_project::BuildRun,
    ticket: u64,
    inputs: Option<Box<SavedInputs>>,
}

struct SavedInputs {
    config_source: Arc<str>,
    config: ProjectConfig,
    options: salp_project::BuildOptions,
    output_fs: Arc<dyn salp_fs::ProjectFs>,
    reread: bool,
    full: bool,
}

/// A preview may reach the language engine even if the browser refuses
/// the disk write. It carries no destinations or authority to commit.
struct EditorPreview {
    ticket: u64,
    config: Arc<str>,
    outputs: salp_source::OutputList,
}

impl EditorPreview {
    fn publish(self, artifacts: &salp_source::ArtifactStore) {
        artifacts.publish_outputs(
            self.ticket,
            salp_source::OutputProvenance::Development {
                config: self.config,
                editor: None,
            },
            self.outputs,
        );
    }
}

impl SavedSessionSource {
    pub(super) fn matches(&self, expected: &str) -> bool {
        self.sources
            .saved_revision(&self.config_path)
            .is_some_and(|text| text.equals(expected))
    }

    async fn read_config(
        &self,
        admitted: &AdmittedProject,
    ) -> Result<(Arc<str>, ProjectConfig), HostError> {
        let content = self
            .sources
            .read_shared(admitted.source_fs.as_ref(), &self.config_path)
            .await
            .map_err(error::fs)?;
        let text = std::str::from_utf8(content.bytes())
            .map(Arc::<str>::from)
            .map_err(|source| {
                error::fs(salp_fs::FsError::InvalidUtf8 {
                    path: self.config_path.clone().into(),
                    source,
                })
            })?;
        let config = parse_project_config(&text).map_err(invalid)?;
        self.sources
            .set_config_from_source(&self.config_path, &text, config.clone());
        Ok((text, config))
    }
}

impl BuildSession {
    /// Every unsaved edit of the session.
    pub(super) fn overlays(&self) -> Overlays {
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
            dash.run(&mut self.session, overlays, &self.cancel.requested)
                .await?;
        }
        Ok(())
    }

    /// Check the run once on actor reentry. Installation and preparation
    /// hold the same exclusive session borrow.
    pub(super) async fn prepare(
        &mut self,
        plan: RunInputs,
        handles: &SessionHandles,
    ) -> Result<PreparedBuild, HostError> {
        self.session.check_run(&plan.run).map_err(error::build)?;
        // A save from the language server can reach the shared workspace
        // before this actor receives its own file event. A tracked run may
        // also be reusing the installed config without a separate read.
        let expected = plan
            .inputs
            .as_ref()
            .map_or(&self.config_source, |inputs| &inputs.config_source);
        if !self.saved_source.matches(expected) {
            return Err(HostError::new(
                salp_protocol::ErrorCode::StaleRevision,
                "The project configuration changed while preparing the build",
            )
            .with_paths([self.saved_source.config_path.to_string()]));
        }
        self.cancel.begin_prepare()?;
        let prepared = self.prepare_build(plan, handles).await;
        self.cancel.finish_prepare();
        #[cfg(not(target_arch = "wasm32"))]
        {
            if let Some(reported) = &mut self.reported {
                reported.unchecked |= self.session.read_all_files();
            }
            self.check_reports();
        }
        prepared
    }

    /// Tell the session about `changes` of its sources.
    pub(super) async fn apply(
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
        if self.session.awaits_commit() {
            return Err(invalid(
                "Cannot apply source changes while output commit is in progress",
            ));
        }
        let planned = self
            .session
            .plan_changes(changes, Some(&self.saved_source.sources), false, |path| {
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
                    let is_new = reported
                        .record(path, disk, fs, &self.saved_source.sources)
                        .await;
                    // The session may have read the file before its event came.
                    // Of a compiled pack, it holds the compiled files.
                    let is_staged = self.dash.as_ref().is_some_and(|dash| dash.stages(path));
                    if watching
                        && (!is_new || !is_staged && watch::holds(&self.session, path, disk))
                    {
                        echoes.push(path.clone());
                    }
                }
            }
            for path in echoes {
                files.remove(&path);
            }
        }
        // The run read its configuration outside the actor. Ordinary edits
        // are picked up during preparation, but that captured input is stale.
        if files
            .get(&self.saved_source.config_path)
            .is_some_and(|file| file.disk.is_some())
        {
            self.session.invalidate_refresh();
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
            self.saved_source
                .sources
                .set_overlays(owner, self.overlays());
            if !compiled.is_empty() {
                self.session.checking_sources();
            }
            delta.changed.extend(compiled);
        } else {
            self.session
                .share_overlays(&self.saved_source.sources, owner);
        }
        Ok(SourceDelta::from(delta))
    }

    /// `stats` with the warnings of every stage and the extensions it needed.
    pub(super) fn with_findings(&self, mut stats: BuildStats) -> BuildStats {
        stats.unlisted_extensions =
            salp_std::BuildPipeline::registry(&self.pipeline).used_unlisted_extensions();
        if let Some(dash) = &self.dash {
            dash.add_warnings(&mut stats.warnings);
        }
        stats
    }

    async fn install(
        &mut self,
        inputs: SavedInputs,
        admitted: &AdmittedProject,
    ) -> Result<(), HostError> {
        let SavedInputs {
            config_source,
            config,
            options,
            output_fs,
            reread,
            full,
        } = inputs;
        let source_fs = self
            .saved_source
            .sources
            .filesystem(Arc::clone(&admitted.source_fs));
        if reread && self.refresh == Refresh::Unread {
            self.refresh = Refresh::Reread;
        }
        #[cfg(not(target_arch = "wasm32"))]
        if let Some(reported) = self.reported.as_mut().filter(|_| reread) {
            reported.unchecked = true;
        }
        // Loaded first, so extensions that don't load leave the session as it was.
        let pipeline = if full {
            // Modules of earlier builds may hold state.
            salp_std::reset_script_hosts();
            Some(load_pipeline(source_fs.as_ref(), &self.cancel.requested).await?)
        } else {
            None
        };
        if full || self.config_source != config_source {
            let mut overlays = self.overlays();
            let mut dash = DashBuild::new(&source_fs, &config, &config_source, &options);
            let source_fs = dash.as_ref().map_or(source_fs, DashBuild::fs);
            if let Some(dash) = &mut dash {
                overlays = dash.take_overlays(overlays);
            }
            self.session
                .reopen_saved_sources(source_fs, output_fs, &config, options, overlays)
                .await
                .map_err(error::build)?;
            self.dash = dash;
            if let Some((pipeline, extensions)) = pipeline {
                self.pipeline = pipeline;
                self.extensions = extensions;
            }
            self.config_source = config_source;
        } else if let Some(dash) = self.dash.as_mut().filter(|_| reread) {
            dash.reread();
        } else if reread {
            self.session
                .refresh_saved_sources()
                .await
                .map_err(error::build)?;
        }
        // A config-only read can race a new request to rescan the packs.
        if reread {
            self.refresh = Refresh::Tracked;
        }
        Ok(())
    }

    async fn prepare_build(
        &mut self,
        plan: RunInputs,
        handles: &SessionHandles,
    ) -> Result<PreparedBuild, HostError> {
        let full = plan.inputs.as_ref().is_some_and(|inputs| inputs.full);
        if let Some(inputs) = plan.inputs {
            self.install(*inputs, &handles.admitted).await?;
        }
        #[cfg(not(target_arch = "wasm32"))]
        handles.ignore_outputs(self);
        self.run_dash().await?;
        if self.options.saved_only.unwrap_or(false) {
            self.session.trust_applied_changes();
        }
        let prepared = self
            .session
            .prepare_run(plan.run, &self.pipeline, full)
            .await
            .map_err(error::build)?;
        match self.editor_preview(plan.ticket, &prepared) {
            Ok(Some(preview)) => preview.publish(&self.artifacts),
            Ok(None) => {}
            Err(error) => {
                self.session.abandon_permit(&prepared.into_permit());
                return Err(error);
            }
        }
        Ok(prepared)
    }

    fn editor_preview(
        &mut self,
        ticket: u64,
        prepared: &PreparedBuild,
    ) -> Result<Option<EditorPreview>, HostError> {
        if self.saved_source.config_path.as_str() != "config.json"
            || self.session.mode() != salp_project_config::BuildMode::Debug
            || self
                .saved_source
                .sources
                .has_overlays(self.session.output_session_id())
            || !self.saved_source.matches(&self.config_source)
        {
            return Ok(None);
        }
        let outputs = prepared
            .editor_outputs(
                &mut self.session,
                salp_std::BuildPipeline::registry(&self.pipeline).has_project_global_hooks(),
            )
            .map_err(error::build)?;
        let outputs = match &self.dash {
            Some(dash) => dash
                .effective_outputs(&outputs, |path| {
                    self.saved_source.sources.saved_revision(path)
                })
                .into(),
            None => outputs,
        };
        Ok(Some(EditorPreview {
            ticket,
            config: Arc::clone(&self.config_source),
            outputs,
        }))
    }
}

impl Drop for BuildSession {
    fn drop(&mut self) {
        self.saved_source
            .sources
            .set_overlays(self.session.output_session_id(), Default::default());
    }
}

impl BuildSessions {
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
        let saved_source = Arc::new(SavedSessionSource {
            config_path: config_path.into(),
            sources,
        });
        let saved_for_init = Arc::clone(&saved_source);
        let (config_source, config) = saved_source.read_config(&admitted).await?;
        let saved_only = options.saved_only.unwrap_or(false);
        let build_opts = build_options(
            &options,
            &config,
            host.target_resolver(admitted.root_path()),
        )?;
        let output_fs = admitted.output_fs_for(host, &config, &build_opts.targets)?;
        let source_fs = saved_source
            .sources
            .filesystem(Arc::clone(&admitted.source_fs));

        let cancel = Arc::new(Cancellation::default());
        let cancel_for_init = Arc::clone(&cancel);

        let id = session_id.clone();
        let (actor, ()) = Actor::spawn(host, "salp-build-session", move || {
            Box::pin(async move {
                let (pipeline, extensions) =
                    load_pipeline(source_fs.as_ref(), &cancel_for_init.requested).await?;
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
                        extensions,
                        closed: false,
                        saved_source: saved_for_init,
                        artifacts,
                        config_source,
                        // Replacing a foreign pack covers one publication.
                        options: Arc::new(BuildOptionsDto {
                            overwrite: None,
                            ..options
                        }),
                        refresh: if saved_only {
                            Refresh::Reread
                        } else {
                            Refresh::Tracked
                        },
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
            admitted,
            saved_source,
            #[cfg(not(target_arch = "wasm32"))]
            watch: Mutex::default(),
        })?;
        Ok(session_id)
    }

    /// Read through the root generation admitted at OpenSession. Only host
    /// calls and configuration I/O need to happen outside the actor.
    pub(super) async fn refresh_for_run<H: Host>(
        &self,
        host: &H,
        request: BuildRunRequest,
    ) -> Result<BuildPlan, HostError> {
        let full = request.full.unwrap_or(false);
        let tracked = !full && request.tracked.unwrap_or(false);
        let session_id = request.session_id;
        let handles = self.lookup(&session_id)?;
        let actor = handles.actor.clone();
        let queued_at = handles.cancel.state().cancellations;
        let (mut plan, refresh) = actor
            .call(move |entry| {
                Box::pin(async move {
                    if entry.closed {
                        return Err(closed_session(&session_id));
                    }
                    entry.cancel.begin_run(queued_at)?;
                    let work = RunInputs {
                        run: entry.session.begin_run(),
                        ticket: entry.artifacts.begin_outputs(),
                        inputs: None,
                    };
                    // Another window or process may have changed the installed extensions.
                    let full = full
                        || entry.extensions
                            != project_extensions(handles.admitted.source_fs.as_ref())
                                .await
                                .map_err(error::fs)?;
                    let saved = &handles.saved_source;
                    let config_changed = !saved.matches(&entry.config_source);
                    if entry.options.saved_only.unwrap_or(false) && (!tracked || config_changed) {
                        entry.refresh.request_reread();
                    }
                    let reread = full || entry.refresh != Refresh::Tracked;
                    if reread {
                        // Observe saves even without a watcher event.
                        saved.sources.invalidate(camino::Utf8Path::new(""));
                    } else if config_changed {
                        saved.sources.invalidate(&saved.config_path);
                    }
                    let refresh = (reread || config_changed)
                        .then(|| (reread, full, Arc::clone(&entry.options)));
                    Ok((BuildPlan { handles, work }, refresh))
                })
            })
            .await??;
        let Some((reread, full, open_options)) = refresh else {
            return Ok(plan);
        };
        let handles = &plan.handles;
        let saved = &handles.saved_source;
        let (config_source, config) = saved.read_config(&handles.admitted).await?;
        let options = build_options(
            &open_options,
            &config,
            host.target_resolver(handles.admitted.root_path()),
        )?;
        let output_fs = handles
            .admitted
            .output_fs_for(host, &config, &options.targets)?;
        plan.work.inputs = Some(Box::new(SavedInputs {
            config_source,
            config,
            options,
            output_fs,
            reread,
            full,
        }));
        Ok(plan)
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
                            if !entry.options.saved_only.unwrap_or(false) {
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
                        entry.refresh.request_reread();
                    }
                    applied
                })
            })
            .await?
    }
}
