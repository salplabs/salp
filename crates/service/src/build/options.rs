//! Profile selection and changes to a running build session.

use super::{
    closed_session, invalid, BuildOptionsDto, BuildSessionId, BuildSessions, Host, HostError,
};
use salp_project::BuildOptions;
use salp_project_config::{
    BuildMode, OverwriteRule, ProjectConfig, TargetEntry, TargetPlan, TargetResolver, DEV_PROFILE,
    RELEASE_PROFILE,
};
use std::sync::Arc;

pub(super) fn profile_name(options: &BuildOptionsDto) -> &str {
    options.profile.as_deref().unwrap_or(match options.mode {
        Some(salp_protocol::BuildMode::Production) => RELEASE_PROFILE,
        _ => DEV_PROFILE,
    })
}

/// Engine options of a session: the chosen profile with the request's overrides.
pub(super) fn build_options(
    options: &BuildOptionsDto,
    config: &ProjectConfig,
    resolver: Arc<dyn TargetResolver>,
) -> Result<BuildOptions, HostError> {
    let name = profile_name(options);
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

impl BuildSessions {
    /// Switch development/release without reopening the session, along with
    /// the matching built-in profile's targets.
    pub(crate) async fn set_mode<H: Host>(
        &self,
        host: &H,
        session_id: &BuildSessionId,
        mode: salp_protocol::BuildMode,
    ) -> Result<(), HostError> {
        self.reconfigure(host, session_id, |options| {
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
    pub(super) async fn reconfigure<H: Host>(
        &self,
        host: &H,
        session_id: &BuildSessionId,
        update: impl FnOnce(&mut BuildOptionsDto),
    ) -> Result<(), HostError> {
        let handles = self.lookup(session_id)?;
        let id = session_id.to_owned();
        let (config, previous) = handles
            .actor
            .call(move |entry| {
                Box::pin(async move {
                    if entry.closed {
                        return Err(closed_session(&id));
                    }
                    Ok((entry.session.config().clone(), Arc::clone(&entry.options)))
                })
            })
            .await??;
        let mut options = (*previous).clone();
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
                    let _operation = handles;
                    if entry.closed {
                        return Err(closed_session(&id));
                    }
                    if entry.session.awaits_commit() {
                        return Err(invalid(
                            "Cannot change build options while output commit is in progress",
                        ));
                    }
                    if entry.session.config() != &config || !Arc::ptr_eq(&entry.options, &previous)
                    {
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
                    // Replacing is for the next publication only; reopening must not repeat it.
                    options.overwrite = None;
                    entry.options = Arc::new(options);
                    Ok(())
                })
            })
            .await?
    }
}
