//! Opening a build session and keeping its inputs up to date.

use super::options::build_options;
use super::*;
use salp_project_config::{parse_project_config, ProjectConfig};
use uuid::Uuid;

impl SavedSessionSource {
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
                    path: self.config_path.clone(),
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

    /// Reconcile watcher reports even when preparation failed.
    pub(super) async fn prepare(&mut self) -> Result<PreparedBuild, HostError> {
        let next = std::mem::take(&mut self.next_build);
        self.cancel.preparing.store(true, Ordering::SeqCst);
        let prepared = self.prepare_build(next).await;
        self.cancel.preparing.store(false, Ordering::SeqCst);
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
            if !compiled.is_empty() {
                self.session.checking_sources();
            }
            delta.changed.extend(compiled);
        } else {
            self.session.share_overlays(&self.sources, owner);
        }
        Ok(SourceDelta::from(delta))
    }

    /// `stats` with the warnings of every stage.
    pub(super) fn with_dash_warnings(&self, mut stats: BuildStats) -> BuildStats {
        if let Some(dash) = &self.dash {
            dash.add_warnings(&mut stats.warnings);
        }
        stats
    }

    /// Bring the sources up to date for a build. Returns the ticket to publish
    /// its outputs with, if editors read them, taken before anything is read.
    /// A session that does not reread its files has been told of a change
    /// before editors are.
    pub(super) async fn prepare_outputs(
        &mut self,
        reread: Option<u64>,
    ) -> Result<Option<u64>, HostError> {
        let ticket = reread.unwrap_or_else(|| self.artifacts.begin_outputs());
        self.run_dash().await?;
        if self.options.saved_only.unwrap_or(false) {
            self.session.trust_applied_changes();
        }
        // Root-wide editor outputs come from the saved development view of
        // config.json.
        let published = self.editor_config
            && self.session.mode() == salp_project_config::BuildMode::Debug
            && !self.sources.has_overlays(self.session.output_session_id());
        Ok(published.then_some(ticket))
    }

    pub(super) fn publish_effective_outputs(
        &mut self,
        ticket: Option<u64>,
        prepared: &PreparedBuild,
    ) -> Result<(), HostError> {
        let Some(ticket) = ticket else {
            return Ok(());
        };
        if self
            .sources
            .saved_text(camino::Utf8Path::new("config.json"))
            .as_ref()
            != Some(&self.config_source)
        {
            return Ok(());
        }
        let outputs = prepared
            .editor_outputs(
                &mut self.session,
                salp_std::BuildPipeline::registry(&self.pipeline).has_project_global_hooks(),
            )
            .map_err(error::build)?;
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
        Ok(())
    }
}

impl Drop for BuildSession {
    fn drop(&mut self) {
        self.sources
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
        let editor_config = config_path == "config.json";
        let saved_source = SavedSessionSource {
            config_path,
            sources: Arc::clone(&sources),
        };
        let (config_source, config) = saved_source.read_config(&admitted).await?;
        let saved_only = options.saved_only.unwrap_or(false);
        let build_opts = build_options(
            &options,
            &config,
            host.target_resolver(admitted.root_path()),
        )?;
        let output_fs = admitted.output_fs_for(host, &config, &build_opts.targets)?;
        let source_fs = sources.filesystem(Arc::clone(&admitted.source_fs));

        let cancel = Arc::new(Cancellation::default());
        let cancel_for_init = Arc::clone(&cancel);

        let id = session_id.clone();
        let (actor, ()) = Actor::spawn(host, "salp-build-session", move || {
            Box::pin(async move {
                let pipeline =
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
                        closed: false,
                        sources,
                        artifacts,
                        config_source,
                        editor_config,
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
                        next_build: NextBuild::default(),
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

    pub(super) async fn refresh_for_run<H: Host>(
        &self,
        host: &H,
        run: &salp_protocol::BuildRunRequest,
    ) -> Result<(), HostError> {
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
    pub(super) async fn refresh_saved_session<H: Host>(
        &self,
        host: &H,
        session_id: &BuildSessionId,
        tracked: bool,
        full: bool,
    ) -> Result<(), HostError> {
        let handles = self.lookup(session_id)?;
        let saved = &handles.saved_source;
        let observed = saved.sources.saved_text(&saved.config_path);
        let (reread, config_changed, open_options) = handles
            .actor
            .call(move |entry| {
                Box::pin(async move {
                    // Cancellation counts from the end of the previous run.
                    entry.cancel.requested.store(false, Ordering::Release);
                    entry.session.checking_sources();
                    entry.next_build.ticket = Some(entry.artifacts.begin_outputs());
                    let config_changed = observed.as_ref() != Some(&entry.config_source);
                    if entry.options.saved_only.unwrap_or(false) && (!tracked || config_changed) {
                        entry.refresh.request_reread();
                    }
                    (
                        entry.refresh != Refresh::Tracked,
                        config_changed,
                        Arc::clone(&entry.options),
                    )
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
        let (config_source, config) = saved.read_config(&handles.admitted).await?;
        let options = build_options(
            &open_options,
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
                    if entry.session.awaits_commit() {
                        return Err(invalid(
                            "Cannot refresh saved sources while output commit is in progress",
                        ));
                    }
                    if !Arc::ptr_eq(&entry.options, &open_options) {
                        return Err(invalid(
                            "Build options changed while refreshing saved sources",
                        ));
                    }
                    if reread && entry.refresh == Refresh::Unread {
                        entry.refresh = Refresh::Reread;
                    }
                    #[cfg(not(target_arch = "wasm32"))]
                    if let Some(reported) = entry.reported.as_mut().filter(|_| reread) {
                        reported.unchecked = true;
                    }
                    // Loaded first, so extensions that don't load leave the session as it was.
                    let pipeline = if full {
                        // Modules of earlier builds may hold state.
                        salp_std::reset_script_hosts();
                        Some(load_pipeline(source_fs.as_ref(), &entry.cancel.requested).await?)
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
                            entry.next_build.uncached = true;
                        }
                        entry.config_source = config_source;
                    } else if let Some(dash) = entry.dash.as_mut().filter(|_| reread) {
                        dash.reread();
                    } else if reread {
                        entry
                            .session
                            .refresh_saved_sources()
                            .await
                            .map_err(error::build)?;
                    }
                    // A config-only read can race a new request to rescan the packs.
                    if reread {
                        entry.refresh = Refresh::Tracked;
                    }
                    Ok(())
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
