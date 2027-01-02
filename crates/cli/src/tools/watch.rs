//! Shared filesystem watch support for build-like CLI commands.

use std::path::Path;
use std::sync::{Arc, Mutex, PoisonError};
use std::time::{Duration, Instant};

use camino::Utf8PathBuf;
use miette::Result;
use salp_fs::ProjectFsExt;
use salp_project::BuildStats;
use salp_service::WatchedPath;

use super::session::{build_new, BuildSession, CliService, SessionTarget};
use super::{ui, BuildFlags, ProjectRoot};

/// A live project watcher, reporting errors as the CLI prints them.
pub(crate) struct ProjectWatcher {
    watcher: Arc<Mutex<salp_service::ProjectWatcher>>,
    /// Project-relative directory of the watched draft.
    draft: Option<Utf8PathBuf>,
}

impl ProjectWatcher {
    pub(crate) fn new(project: &ProjectRoot) -> Result<Self> {
        Self::of_folder(project.path.as_std_path())
    }

    pub(crate) fn of_folder(folder: &Path) -> Result<Self> {
        salp_service::ProjectWatcher::new(folder.to_path_buf())
            .map(|watcher| Self {
                watcher: Arc::new(Mutex::new(watcher)),
                draft: None,
            })
            .map_err(super::diagnostics::host_error_report)
    }

    /// Report changes of the project's open draft too.
    fn with_draft(mut self, project: &ProjectRoot) -> Self {
        self.draft = project.draft.as_ref().map(|id| {
            Utf8PathBuf::from(salp_workspace::draft_root("", id).trim_start_matches('/'))
        });
        self.watcher
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .set_draft(self.draft.clone());
        self
    }

    /// Wait for a debounced batch of relevant, project-relative paths, or
    /// until nobody reads what this command prints.
    pub(crate) async fn next_paths(
        &self,
        excluded_roots: &[Utf8PathBuf],
    ) -> Result<Vec<WatchedPath>> {
        let (sender, paths) = tokio::sync::oneshot::channel();
        let watcher = Arc::clone(&self.watcher);
        let excluded_roots = excluded_roots.to_vec();
        // The wait blocks. The runtime would wait for a blocking task of its
        // own when the command ends, but not for a thread.
        std::thread::spawn(move || {
            let watcher = watcher.lock().unwrap_or_else(PoisonError::into_inner);
            let _ = sender.send(watcher.next_paths(&excluded_roots));
        });
        tokio::select! {
            biased;
            closed = crate::output::closed() => Err(closed),
            paths = paths => paths
                .map_err(|_| miette::miette!("The filesystem watcher stopped"))?
                .map_err(super::diagnostics::host_error_report),
        }
    }
}

/// Source-only tools must ignore generated outputs of every profile.
/// Invalid configs are retried by watchers; keep their default output roots
/// excluded even while they cannot be parsed.
pub(crate) async fn source_exclusions(project: &ProjectRoot) -> Vec<Utf8PathBuf> {
    let source = project.fs.read_to_string(&project.config_file).await.ok();
    exclusions_from_config(source.as_deref())
}

pub(super) fn exclusions_from_config(source: Option<&str>) -> Vec<Utf8PathBuf> {
    let mut roots = vec![
        Utf8PathBuf::from("target"),
        Utf8PathBuf::from("node_modules"),
    ];
    if let Some(source) = source {
        if let Ok(config) = salp_project_config::parse_project_config(source) {
            roots.extend(salp_project_config::output::project_output_roots(&config));
        }
    }
    roots.sort();
    roots.dedup();
    roots
}

pub(crate) fn invalidates_pipeline<'a>(
    paths: impl IntoIterator<Item = &'a Utf8PathBuf>,
    config: &Path,
) -> bool {
    paths.into_iter().any(|path| {
        // The project root stands for missed events: rebuild from scratch.
        path.as_str().is_empty()
            || path.as_std_path() == config
            // Moving the whole folder reports only the folder.
            || path == salp_fs::layout::PROJECT_DIR
            || path.starts_with("salp/extensions")
    })
}

/// Keeps the types of the scripts on disk current for other editors while
/// builds run.
struct TypeFiles {
    config: Utf8PathBuf,
    outdated: Arc<tokio::sync::Notify>,
    worker: tokio::task::JoinHandle<()>,
}

impl TypeFiles {
    fn follow(project: &ProjectRoot) -> Self {
        let outdated = Arc::new(tokio::sync::Notify::new());
        let (fs, config) = (Arc::clone(&project.fs), project.config_file.clone());
        let wake = Arc::clone(&outdated);
        let worker = tokio::spawn(async move {
            loop {
                wake.notified().await;
                if let Ok(config) = fs.read_to_string(&config).await {
                    // `salp check` reports what can't be read or downloaded.
                    let _ = salp_typescript::sync_type_files(fs.as_ref(), &config).await;
                }
            }
        });
        outdated.notify_one();
        Self {
            config: project.config_file.clone(),
            outdated,
            worker,
        }
    }

    fn changed(&self, paths: &[WatchedPath]) {
        let affects = |changed: &WatchedPath| {
            // A folder can hold anything, and any file name can be the config.
            changed.rescan
                || changed.path.as_str().is_empty()
                || changed.path == self.config
                || salp_typescript::acquisition_input(changed.path.as_str(), "").is_some()
        };
        if paths.iter().any(affects) {
            self.outdated.notify_one();
        }
    }
}

impl Drop for TypeFiles {
    fn drop(&mut self) {
        self.worker.abort();
    }
}

/// Build the project, then rebuild on every relevant change until interrupted.
///
/// The watcher subscribes before the first build, so edits made during it are
/// not lost, and a failing first build is reported and retried instead of
/// ending the command. Until a session opens successfully, and after a
/// plugin or config change, every relevant change reopens the session.
/// Every output root seen so far, plus `excluded`, never triggers a rebuild.
/// `after_build` runs after each successful build.
pub(crate) async fn watch_builds(
    service: &CliService,
    project: &ProjectRoot,
    flags: &BuildFlags,
    excluded: &[Utf8PathBuf],
    mut after_build: impl AsyncFnMut(&BuildSession<'_>, &BuildStats, Duration) -> Result<()>,
) -> Result<()> {
    let watcher = ProjectWatcher::new(project)?.with_draft(project);
    // Files the draft changed as of the last build. One that leaves the draft
    // must be read again too.
    let mut drafted = draft_paths(service, project).await?;
    let mut ignored = excluded.to_vec();
    // Folder targets only: `minecraft` or `server` name a destination, not a
    // project folder whose edits should be ignored.
    ignored.extend(flags.targets.iter().filter_map(|target| {
        match salp_project_config::TargetEntry::parse(target) {
            salp_project_config::TargetEntry::Path(path) => Some(Utf8PathBuf::from(path)),
            _ => None,
        }
    }));
    let mut session: Option<BuildSession<'_>> = None;
    let mut reopen_pending = true;
    let mut changed: Vec<WatchedPath> = Vec::new();
    let types = TypeFiles::follow(project);
    loop {
        let started = Instant::now();
        let reuse = !reopen_pending
            && !invalidates_pipeline(
                changed.iter().map(|changed| &changed.path),
                project.config_file.as_std_path(),
            );
        let result = match session.as_ref().filter(|_| reuse) {
            Some(current) => match rebuild(current, &changed).await {
                Ok(stats) => after_build(current, &stats, started.elapsed()).await,
                Err(error) => Err(error),
            },
            None => match reopen(service, project, flags, &mut ignored).await {
                Ok((next, stats)) => {
                    reopen_pending = false;
                    if let Some(previous) = session.take() {
                        previous.dispose().await;
                    }
                    let current = session.insert(next);
                    after_build(current, &stats, started.elapsed()).await
                }
                Err(error) => {
                    reopen_pending = true;
                    Err(error)
                }
            },
        };
        if let Err(error) = result {
            if let Some(command) = flags.json_command {
                super::report::failure(command, &error)?;
            }
            eprintln!("{error:?}");
            eprintln!(
                "{} waiting for the next change to retry",
                ui::warning("Watch:")
            );
        }
        if changed.is_empty() {
            // Only the initial pass has no changed paths.
            eprintln!("{} for changes (Ctrl+C to stop)", ui::heading("Watching"));
        }
        changed = match watcher.next_paths(&ignored).await {
            Ok(mut changed) => {
                let project_changes = changed.len();
                changed.retain(|changed| match &watcher.draft {
                    Some(draft) => !changed.path.starts_with(draft),
                    None => true,
                });
                if changed.len() < project_changes {
                    super::draft::take_folder_changes(service, project).await?;
                    let now = draft_paths(service, project).await?;
                    changed.extend(drafted.iter().chain(&now).map(|path| WatchedPath {
                        path: path.clone(),
                        rescan: false,
                    }));
                    changed.sort();
                    changed.dedup();
                    drafted = now;
                }
                types.changed(&changed);
                changed
            }
            Err(error) => {
                if let Some(current) = session.take() {
                    current.dispose().await;
                }
                return Err(error);
            }
        };
    }
}

async fn draft_paths(service: &CliService, project: &ProjectRoot) -> Result<Vec<Utf8PathBuf>> {
    if project.draft.is_none() {
        return Ok(Vec::new());
    }
    let changes = super::draft::changes(service, project.request_root(), false).await?;
    Ok(changes
        .into_iter()
        .map(|change| change.path.into())
        .collect())
}

async fn rebuild(session: &BuildSession<'_>, changed: &[WatchedPath]) -> Result<BuildStats> {
    session.apply_paths(changed).await?;
    session.build().await
}

/// Resolve the target (excluding its outputs from the watch even if the build
/// then fails), open a fresh session and run its first build.
async fn reopen<'a>(
    service: &'a CliService,
    project: &ProjectRoot,
    flags: &BuildFlags,
    ignored: &mut Vec<Utf8PathBuf>,
) -> Result<(BuildSession<'a>, BuildStats)> {
    let target = SessionTarget::resolve(project, flags).await?;
    ignored.extend(target.output_roots.iter().cloned());
    ignored.sort();
    ignored.dedup();
    let (session, stats, _) = build_new(service, project, flags, target).await?;
    Ok((session, stats))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn config_and_plugin_changes_invalidate_the_pipeline() {
        assert!(invalidates_pipeline(
            &[Utf8PathBuf::from("")],
            Path::new("config.json")
        ));
        assert!(invalidates_pipeline(
            &[Utf8PathBuf::from("config.json")],
            Path::new("config.json")
        ));
        assert!(invalidates_pipeline(
            &[Utf8PathBuf::from("salp/extensions/test/loader.js")],
            Path::new("config.json")
        ));
        assert!(invalidates_pipeline(
            &[Utf8PathBuf::from("salp")],
            Path::new("config.json")
        ));
        assert!(!invalidates_pipeline(
            &[Utf8PathBuf::from("BP/entities/demo.json")],
            Path::new("config.json")
        ));
    }
}
