//! Product CLI command implementations.

mod archive_reuse;
mod build;
mod ci;
mod clean;
pub(crate) mod completions;
mod create;
mod data;
mod dev;
mod device;
mod diagnostics;
mod draft;
mod export;
mod extension;
mod fmt;
mod lint;
mod mcp;
pub(crate) mod report;
pub(crate) mod server;
mod session;
pub(crate) mod ui;
mod upgrade;
mod version;
mod watch;
mod without_minecraft;
mod world;

pub use build::run as build;
pub use ci::{init as ci_init, run as ci, CiArgs};
pub use clean::run as clean;
pub use completions::run as completions;
pub use create::{run as create, type_parser as create_type_parser};
pub use data::run as data;
pub use dev::run as dev;
pub use dev::DevServer;
pub use draft::run as draft;
pub use export::{run as export, ExportArgs, Versions};
pub use extension::run as create_extension;
pub use extension::status as extension_status;
pub use fmt::{run as fmt, FormatArgs};
pub use lint::{run as lint, LintArgs};
pub use mcp::run as mcp;
pub use server::run as server;
pub use upgrade::run as upgrade;
pub use version::{run as version, VersionChange};
pub use world::run as world;

use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use crate::native_host::CliHost;
use camino::{Utf8Path, Utf8PathBuf};
use miette::{IntoDiagnostic, Result};
use salp_fs::{NativeFs, ProjectFs};
use salp_project::BuildStats;
use salp_project_config::BuildMode;
use salp_workspace::DraftFs;
use session::SessionTarget;

/// Shared flags for build-like commands.
#[derive(Clone)]
pub(crate) struct BuildFlags {
    /// Profile name; each command supplies its default.
    pub profile: String,
    /// Overrides the profile's compile mode.
    pub mode: Option<BuildMode>,
    pub config: String,
    /// Build this draft of the project.
    pub draft: Option<String>,
    /// Target names or folders replacing the profile's targets.
    pub targets: Vec<String>,
    pub strict: bool,
    pub timings: bool,
    pub no_cache: bool,
    /// Overwrite rules, `<pack>[@<target>]`.
    pub overwrite: Vec<String>,
    /// Keep the output manifest in memory between incremental rebuilds.
    pub memory_outputs: bool,
    /// Report each failed watch iteration to stdout using the command envelope.
    pub json_command: Option<&'static str>,
}

/// Filesystem and paths for a project addressed by `--config`.
///
/// Build-like commands are project-rooted: every relative pack, target, plugin,
/// and cache path is relative to the directory holding the config file, never
/// the process working directory.
#[derive(Clone)]
pub(crate) struct ProjectRoot {
    pub fs: Arc<NativeFs>,
    pub config_file: Utf8PathBuf,
    pub path: Utf8PathBuf,
    /// The draft requests address instead of the project itself.
    pub draft: Option<String>,
}

impl ProjectRoot {
    /// `rootPath` of requests: the project, or its draft.
    pub(crate) fn request_root(&self) -> String {
        match &self.draft {
            Some(id) => salp_workspace::draft_root(self.path.as_str(), id),
            None => self.path.to_string(),
        }
    }

    pub(crate) fn draft_fs(&self) -> Option<DraftFs> {
        let fs = Arc::clone(&self.fs) as Arc<dyn ProjectFs>;
        self.draft.as_ref().map(|id| DraftFs::new(fs, id))
    }

    /// The files requests see.
    pub(crate) fn sources(&self) -> Arc<dyn ProjectFs> {
        match self.draft_fs() {
            Some(draft) => Arc::new(draft),
            None => Arc::clone(&self.fs) as Arc<dyn ProjectFs>,
        }
    }
}

/// Resolve a project from an explicit config path or by walking parents for
/// `config.json` when the caller passes the default bare name from CWD.
pub(crate) fn project_root(config: &str) -> Result<ProjectRoot> {
    let cwd = std::env::current_dir().into_diagnostic()?;
    let requested = PathBuf::from(config);
    let path = if requested.is_absolute() {
        requested
    } else if config == "config.json" {
        discover_config(&cwd)?.unwrap_or_else(|| cwd.join("config.json"))
    } else {
        cwd.join(requested)
    };
    let root = path
        .parent()
        .ok_or_else(|| miette::miette!("config path `{config}` has no parent directory"))?;
    let config_file = path
        .file_name()
        .ok_or_else(|| miette::miette!("config path `{config}` has no file name"))?;
    let path = Utf8PathBuf::from_path_buf(root.to_path_buf()).map_err(|path| {
        miette::miette!("config directory is not valid UTF-8: {}", path.display())
    })?;
    let config_file = Utf8PathBuf::from_path_buf(PathBuf::from(config_file)).map_err(|path| {
        miette::miette!("config file name is not valid UTF-8: {}", path.display())
    })?;
    Ok(ProjectRoot {
        fs: Arc::new(NativeFs::new(root)),
        config_file,
        path,
        draft: None,
    })
}

fn discover_config(start: &Path) -> Result<Option<PathBuf>> {
    let mut current = Some(start);
    while let Some(dir) = current {
        let candidate = dir.join("config.json");
        if candidate.is_file() {
            return Ok(Some(candidate));
        }
        current = dir.parent();
    }
    Ok(None)
}

/// One-shot project build through the shared in-process [`salp_service::Service`].
pub(crate) async fn run_build(flags: &BuildFlags) -> Result<(SessionTarget, BuildStats, Duration)> {
    let mut project = project_root(&flags.config)?;
    let service = CliHost::service();
    if let Some(name) = &flags.draft {
        draft::enter(&service, &mut project, name).await?;
        draft::take_folder_changes(&service, &project).await?;
    }
    let (session, stats, elapsed) = session::open_and_build(&service, &project, flags).await?;
    Ok((session.dispose().await, stats, elapsed))
}

pub(crate) fn print_build_stats(
    stats: &BuildStats,
    target_dir: &Utf8Path,
    elapsed: Duration,
    quiet: bool,
) {
    if quiet {
        return;
    }
    let action = if stats.files_written == 0 {
        "Build up to date"
    } else {
        "Build complete"
    };
    println!("{}  {}", ui::success(action), format_duration(elapsed));
    println!("  {} {}", ui::label("Output "), ui::path(target_dir));
    println!(
        "  {} {} written · {} processed · {} discovered",
        ui::label("Files  "),
        stats.files_written,
        stats.files_rebuilt,
        stats.files_discovered
    );
    let mut details = Vec::new();
    if stats.files_cached > 0 {
        details.push(format!("{} cached", stats.files_cached));
    }
    if stats.files_omitted > 0 {
        details.push(format!("{} omitted", stats.files_omitted));
    }
    if stats.files_pruned > 0 {
        details.push(format!("{} pruned", stats.files_pruned));
    }
    if !details.is_empty() {
        println!("  {} {}", ui::label("Changes"), details.join(" · "));
    }
    if !stats.warnings.is_empty() {
        println!(
            "  {} {} (details above)",
            ui::label("Warnings"),
            stats.warnings.len()
        );
    }
    if let Some(profile) = &stats.profile {
        println!(
            "  {} discovery {}ms · read {}ms · load {}ms · transform {}ms · encode {}ms · validate {}ms · write {}ms · prune {}ms · cache save {}ms",
            ui::label("Profile "),
            profile.discovery_ms,
            profile.read_ms,
            profile.load_ms,
            profile.transform_ms,
            profile.encode_ms,
            profile.output_validation_ms,
            profile.write_ms,
            profile.prune_ms,
            profile.cache_save_ms,
        );
        println!(
            "           artifacts {} hit / {} miss · parallelism {}",
            stats.artifact_hits, stats.artifact_misses, profile.peak_parallelism,
        );
        if !profile.plugin_hooks.is_empty() {
            println!("  {}", ui::label("Plugin Profile"));
            let width = profile
                .plugin_hooks
                .iter()
                .map(|hook| hook.plugin.len() + hook.hook.len() + 1)
                .max()
                .unwrap_or_default();
            for hook in &profile.plugin_hooks {
                let label = format!("{}:{}", hook.plugin, hook.hook);
                println!(
                    "    {label:<width$}  {:>8.2}ms  {} calls",
                    hook.total_us as f64 / 1_000.0,
                    hook.calls,
                );
            }
        }
        if !profile.generators.is_empty() {
            println!("  {}", ui::label("Generator Profile"));
            for generator in &profile.generators {
                println!(
                    "    {}  setup {:.2}ms · compile {:.2}ms · execute {:.2}ms",
                    generator.path,
                    generator.setup_us as f64 / 1_000.0,
                    generator.compile_us as f64 / 1_000.0,
                    generator.execute_us as f64 / 1_000.0,
                );
            }
        }
    }
}

fn format_duration(duration: Duration) -> String {
    if duration.as_secs_f64() >= 1.0 {
        format!("{:.2}s", duration.as_secs_f64())
    } else {
        format!("{}ms", duration.as_millis())
    }
}
