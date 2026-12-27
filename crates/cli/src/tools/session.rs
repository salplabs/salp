//! Typed in-process client for one build session on the shared service.

use camino::Utf8PathBuf;
use miette::Result;
use salp_fs::ProjectFsExt;
use salp_project_config::target::FALLBACK_TARGET;
use salp_project_config::{TargetEntry, TargetName, TargetPlan};
use salp_protocol::{
    BuildRequest, BuildSessionChangesRequest, BuildSessionId, BuildSessionOpenRequest,
    BuildSessionRequest, ExportRequest, ExportResult, TypedRequest,
};
use salp_service::{Service, WatchedPath};

use super::{ui, BuildFlags, ProjectRoot};
use crate::native_host::CliHost;

pub(crate) type CliService = Service<CliHost>;

/// What a session builds into, resolved from the project config and flags.
pub(crate) struct SessionTarget {
    /// Strict from the flags or the profile.
    pub strict: bool,
    /// Directory reported to the user as the build output.
    pub target_dir: Utf8PathBuf,
    /// Every directory the build writes to; watchers ignore these.
    pub output_roots: Vec<Utf8PathBuf>,
}

impl SessionTarget {
    /// Read the project config and resolve where a build with `flags` writes.
    pub(crate) async fn resolve(project: &ProjectRoot, flags: &BuildFlags) -> Result<Self> {
        let config_source = project
            .sources()
            .read_to_string(&project.config_file)
            .await
            .map_err(|error| miette::miette!("{error}"))?;
        let config = salp_project_config::parse_project_config(&config_source)
            .map_err(miette::Error::from)?;
        let profile = config
            .profile(&flags.profile)
            .map_err(|error| miette::miette!("{error}"))?;
        // The resolver the service builds with, so `server` names the project's server.
        let mut plan = TargetPlan::for_profile(
            &profile,
            flags.mode.map_or(profile.mode, Into::into),
            salp_service::machine_target_resolver(project.path.as_str()),
        )
        .map_err(|error| miette::miette!("{error}"))?;
        if !flags.targets.is_empty() {
            plan.entries = flags
                .targets
                .iter()
                .map(|entry| TargetEntry::parse(entry))
                .collect();
        }
        let targets = plan.resolve(&config, |_| None);
        let strict = flags.strict || profile.strict;
        for name in targets.fallbacks() {
            // The variable names a release install only.
            let hint = if name != TargetName::Minecraft {
                ""
            } else if std::env::var_os("SALP_COM_MOJANG_PATH").is_some() {
                "; SALP_COM_MOJANG_PATH doesn't name an existing folder"
            } else {
                "; set SALP_COM_MOJANG_PATH if Minecraft is installed elsewhere, or test on another device with `salp dev --profile server` or `--profile device`"
            };
            let message = format!(
                "`{name}` is not available on this machine, so packs go to `{FALLBACK_TARGET}`{hint}"
            );
            if strict {
                miette::bail!("{message}.");
            }
            eprintln!("{} {message}.", ui::warning("warning:"));
        }
        let target_dir = targets.destinations()[0].root().to_owned();
        Ok(Self {
            strict,
            target_dir,
            output_roots: targets.emit_roots(),
        })
    }
}

pub(crate) struct BuildSession<'a> {
    service: &'a CliService,
    id: BuildSessionId,
    pub target: SessionTarget,
}

impl<'a> BuildSession<'a> {
    pub(crate) async fn open(
        service: &'a CliService,
        project: &ProjectRoot,
        flags: &BuildFlags,
        target: SessionTarget,
    ) -> Result<Self> {
        let request = BuildRequest::open_session(BuildSessionOpenRequest {
            path: project.request_root(),
            config_path: Some(project.config_file.to_string()),
            options: salp_protocol::BuildOptions {
                saved_only: None,
                mode: flags.mode.map(Into::into),
                strict: Some(target.strict),
                profile: Some(flags.profile.clone()),
                targets: (!flags.targets.is_empty()).then(|| flags.targets.clone()),
                timings: Some(flags.timings),
                no_cache: Some(flags.no_cache),
                overwrite: (!flags.overwrite.is_empty()).then(|| flags.overwrite.clone()),
                memory_outputs: Some(flags.memory_outputs),
            },
        });
        let opened = call(service, request).await?;
        Ok(Self {
            service,
            id: opened.session_id,
            target,
        })
    }

    /// Build every pending change and persist the build cache.
    pub(crate) async fn build(&self) -> Result<salp_project::BuildStats> {
        let stats = call(
            self.service,
            BuildRequest::build_session(self.id.clone().into()),
        )
        .await?;
        call(self.service, BuildRequest::flush_session(self.id_request())).await?;
        Ok(stats.into())
    }

    /// Package what the last build made, as the app's Send to Device does.
    pub(crate) async fn export(
        &self,
        project: &ProjectRoot,
        flags: &BuildFlags,
    ) -> Result<ExportResult> {
        let request = BuildRequest::export(ExportRequest {
            path: project.request_root(),
            config_path: Some(project.config_file.to_string()),
            profile: Some(flags.profile.clone()),
            mode: flags.mode.map(Into::into),
            format: None,
            packs: None,
            world_path: None,
            channel: None,
            for_device: true,
            min_version: None,
            item: None,
            label: None,
            strict: Some(self.target.strict),
            session_id: Some(self.id.clone()),
            export_ledger: None,
        });
        call(self.service, request).await
    }

    /// Mark watched paths as changed; the next [`Self::build`] picks them up.
    pub(crate) async fn apply_paths(&self, changed: &[WatchedPath]) -> Result<()> {
        call(
            self.service,
            BuildRequest::apply_changes(BuildSessionChangesRequest {
                session_id: self.id.clone(),
                changes: changed.iter().map(WatchedPath::change).collect(),
            }),
        )
        .await
        .map(drop)
    }

    /// Close the session, handing back what it built into.
    pub(crate) async fn dispose(self) -> SessionTarget {
        let _ = call(
            self.service,
            BuildRequest::dispose_session(self.id_request()),
        )
        .await;
        self.target
    }

    fn id_request(&self) -> BuildSessionRequest {
        BuildSessionRequest {
            session_id: self.id.clone(),
        }
    }
}

async fn call<T>(service: &CliService, request: TypedRequest<T>) -> Result<T> {
    service
        .request(request)
        .await
        .map_err(super::diagnostics::host_error_report)
}

/// Open a session and run its first build, disposing it if that build fails.
pub(crate) async fn open_and_build<'a>(
    service: &'a CliService,
    project: &ProjectRoot,
    flags: &BuildFlags,
) -> Result<(
    BuildSession<'a>,
    salp_project::BuildStats,
    std::time::Duration,
)> {
    let target = SessionTarget::resolve(project, flags).await?;
    build_new(service, project, flags, target).await
}

/// Open a session for an already resolved target and run its first build,
/// disposing it if that build fails.
pub(crate) async fn build_new<'a>(
    service: &'a CliService,
    project: &ProjectRoot,
    flags: &BuildFlags,
    target: SessionTarget,
) -> Result<(
    BuildSession<'a>,
    salp_project::BuildStats,
    std::time::Duration,
)> {
    let started = std::time::Instant::now();
    let session = BuildSession::open(service, project, flags, target).await?;
    match session.build().await {
        Ok(stats) => Ok((session, stats, started.elapsed())),
        Err(error) => {
            session.dispose().await;
            Err(error)
        }
    }
}
