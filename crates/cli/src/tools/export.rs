//! `salp export`: build the project once in memory, then version and write the
//! `.mcaddon`, `.mcpack`, `.mcworld` or `.mctemplate` of each export the profile
//! lists.

use std::path::{Path, PathBuf};
use std::time::{Duration, Instant, SystemTime};

use camino::{Utf8Path, Utf8PathBuf};
use miette::{IntoDiagnostic, Result};
use salp_fs::ProjectFsExt;
use salp_project::BuildStats;
use salp_project_config::{parse_project_config, BuildMode, ProjectConfig};
use salp_protocol::{ExportChannel, ExportRequest};
use salp_service::ci::size;
use salp_service::{ExportBuild, ExportFiles};

use super::archive_reuse::{self, ArchiveKey, Previous, Records, Written};
use super::watch::{source_exclusions, ProjectWatcher};
use super::{print_build_stats, project_root, ui, ProjectRoot};
use crate::cli::ArchiveFormat;
use crate::native_host::CliHost;

const COMMAND: &str = "export";
/// The folder archives go to unless `--output` or [`ExportArgs::folder`] says otherwise.
const FOLDER: &str = "target";

/// What numbers this run's exports.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Versions {
    /// The version history file. `named` when the command line chose it, which
    /// is a mistake if no export uses it.
    History { path: PathBuf, named: bool },
    /// A number that grows with every build of `scope`, so nothing is stored.
    Build { scope: String, number: u64 },
    /// The manifests' own, for a CI release. `expected` is the version they must have.
    Release { expected: Option<[u32; 3]> },
}

impl Versions {
    /// The version history file, for exports that need one.
    fn history(&self) -> Option<&Path> {
        match self {
            Self::History { path, .. } => Some(path),
            Self::Build { .. } | Self::Release { .. } => None,
        }
    }
}

#[derive(Clone)]
pub struct ExportArgs {
    pub profile: String,
    /// Overrides the profile's compile mode.
    pub mode: Option<BuildMode>,
    pub config: String,
    /// Makes only the profile's export of this format, with this format.
    pub format: Option<ArchiveFormat>,
    pub world: Option<String>,
    /// Overrides the profile's pack selection.
    pub packs: Option<Vec<String>>,
    pub output: Option<String>,
    /// Overrides the profile's export channel.
    pub channel: Option<ExportChannel>,
    pub min_version: Option<String>,
    pub versions: Versions,
    pub label: Option<String>,
    pub strict: bool,
    /// Build again even when the last archives are still current.
    pub no_cache: bool,
    pub watch: bool,
    pub quiet: bool,
    pub json: bool,
    /// Folder for the archives Salp names, instead of `target`.
    pub folder: Option<String>,
}

pub async fn run(mut args: ExportArgs) -> Result<()> {
    let project = project_root(&args.config)?;
    if !args.watch {
        return export(&args, &project, &mut Vec::new()).await;
    }
    // Watching reruns the same one-shot export: it builds in memory in tens of
    // milliseconds, so there's no staging folder or retained session to keep.
    let root = project.fs.root().canonicalize().into_diagnostic()?;
    // --state is relative to the invocation directory, --output to the project.
    let history = args
        .versions
        .history()
        .map(std::path::absolute)
        .transpose()
        .into_diagnostic()?;
    let lock = history.as_ref().map(|path| path.with_extension("lock"));
    let output = args
        .output
        .as_ref()
        .map(|path| project.fs.root().join(path));
    let watcher = ProjectWatcher::new(&project)?;
    let excluded = source_exclusions(&project).await;
    let mut first = true;
    loop {
        // The first write may also create directories, including --output
        // itself for .mcpack. Ignore only their creation, never their children.
        let missing = history
            .iter()
            .chain(&output)
            .flat_map(|path| path.ancestors().take_while(|path| !path.exists()))
            .collect::<Vec<_>>();
        // Opening a dangling lock symlink can create its target, which
        // the watcher reports under the target's own name.
        let new_lock = lock.as_ref().filter(|path| !path.exists());
        let mut changed = Vec::new();
        let result = export(&args, &project, &mut changed).await;
        let failed = result.is_err();
        // `--no-cache` distrusts earlier runs, not the export just made. An
        // event can name a file that didn't change since, such as one written
        // right before the watcher started, and must not use up a version.
        args.no_cache &= failed;
        if let Err(error) = result {
            if args.json {
                super::report::failure(COMMAND, &error)?;
            }
            eprintln!("{error:?}");
            eprintln!(
                "{} waiting for the next change to retry",
                ui::warning("Watch:")
            );
        }
        // Compare writes and events through the same directory, even with
        // symlink aliases or "..". A temporary or replaced file may be gone.
        let normalize =
            |path: &Path| Some(path.parent()?.canonicalize().ok()?.join(path.file_name()?));
        let ledger = history.as_deref().and_then(normalize);
        // Retry after a manual repair, including a permissions change to
        // the ledger or lock. Failed publishes can also write both files.
        let history_state = || {
            history
                .as_ref()
                .zip(lock.as_ref())
                .filter(|_| failed)
                .map(|(path, lock)| {
                    [path, lock].map(|file| {
                        // A dangling symlink still occupies the lock path.
                        file.metadata()
                            .or_else(|_| file.symlink_metadata())
                            .ok()
                            .map(|m| (m.file_type(), m.len(), m.modified().ok(), m.permissions()))
                    })
                })
        };
        let after_export = history_state();
        let files = changed
            .iter()
            .filter_map(|path| normalize(path))
            .collect::<Vec<_>>();
        let mut created = missing
            .into_iter()
            .filter(|path| path.is_dir())
            .chain(new_lock.map(PathBuf::as_path))
            .filter_map(|path| path.canonicalize().ok())
            .filter_map(|path| Written::read(&path))
            .collect::<Vec<_>>();
        if std::mem::take(&mut first) {
            eprintln!("{} for changes (Ctrl+C to stop)", ui::heading("Watching"));
        }
        loop {
            let changes = watcher.next_paths(&excluded).await?;
            if changes.iter().any(|change| {
                let Some(path) = normalize(&root.join(&change.path)) else {
                    return true;
                };
                // A later rename can replace a directory and all its sources
                // with just one event. Ignore the initial creation only once.
                if let Some(index) = created.iter().position(|entry| entry.path == path) {
                    return !created.swap_remove(index).unchanged();
                }
                if ledger
                    .as_ref()
                    .is_some_and(|history| salp_export::is_history_write(history, &path))
                {
                    return history_state() != after_export;
                }
                !files.contains(&path)
            }) {
                break;
            }
        }
    }
}

/// One export's settings: the command line over the profile's `export` section.
struct Plan {
    settings: salp_service::ExportPlan,
    world: Option<PathBuf>,
    /// The archive, or for `.mcpack` the folder that holds one per pack.
    destination: PathBuf,
    /// `--output` names the single `.mcpack` to write.
    mcpack_file: bool,
    /// Salp names the archives, so they carry their label and version, such as
    /// `target/my-addon-dev-v1_0_3.mcaddon`. Paths given with `--output` are kept.
    versioned: bool,
}

/// Everything a run needs before it builds.
struct Setup {
    config_source: String,
    config: ProjectConfig,
    request: ExportRequest,
    /// One per export, in the profile's order.
    plans: Vec<Plan>,
}

impl Setup {
    async fn resolve(args: &ExportArgs, project: &ProjectRoot) -> Result<Self> {
        let config_source = project
            .fs
            .read_to_string(&project.config_file)
            .await
            .into_diagnostic()?;
        let config = parse_project_config(&config_source).map_err(miette::Report::new)?;
        let mut request = ExportRequest {
            path: project.path.to_string(),
            config_path: Some(project.config_file.to_string()),
            profile: Some(args.profile.clone()),
            mode: args.mode.map(Into::into),
            format: args.format.map(Into::into),
            packs: args.packs.clone(),
            world_path: None,
            channel: match args.versions {
                Versions::Release { .. } => Some(ExportChannel::Off),
                _ => args.channel.clone(),
            },
            for_device: false,
            min_version: args
                .min_version
                .as_deref()
                .map(|version| {
                    salp_export::parse_version(version)
                        .ok_or_else(|| miette::miette!("--min-version must be A.B.C"))
                })
                .transpose()?,
            strict: args.strict.then_some(true),
            item: None,
            label: args.label.clone(),
            session_id: None,
            export_ledger: None,
        };
        let resolve = |request: &ExportRequest| {
            salp_service::resolve_exports(&config, request)
                .map_err(super::diagnostics::host_error_report)
        };
        let mut settings = resolve(&request)?;
        // `--world` names a project world; without it, worlds the profile
        // doesn't name are the project's only one.
        if let Some(name) = &args.world {
            let world = select_world(project.path.as_std_path(), &config, Some(name))?;
            request.world_path = Some(world.to_string_lossy().into_owned());
            settings = resolve(&request)?;
        }
        let mut unnamed = settings
            .iter_mut()
            .filter(|plan| plan.format.is_world() && plan.world_path.is_none())
            .peekable();
        if unnamed.peek().is_some() {
            let world = select_world(project.path.as_std_path(), &config, None)?;
            let world = world.to_string_lossy().into_owned();
            unnamed.for_each(|plan| plan.world_path = Some(world.clone()));
        }
        let unused = match &args.versions {
            Versions::History { named: true, .. } => Some("--state"),
            Versions::Build { .. } => Some("--build-number"),
            _ => None,
        };
        if let Some(option) = unused.filter(|_| settings.iter().all(|plan| plan.channel.is_none()))
        {
            miette::bail!(
                help = "Add `--channel <name>` for a test build with its own UUIDs and rising versions, or raise the version with `salp version`.",
                "profile `{}` keeps the UUIDs and versions of the manifests, so {option} has no effect",
                args.profile
            );
        }
        if settings.len() > 1 && args.output.is_some() {
            miette::bail!(
                "profile `{}` lists {} exports; pass --format to make one with --output",
                args.profile,
                settings.len()
            );
        }
        let all = settings;
        let mut plans = Vec::with_capacity(all.len());
        for (index, settings) in all.iter().cloned().enumerate() {
            let format = settings.format.into();
            let mcpack_file = format == ArchiveFormat::Mcpack
                && args
                    .output
                    .as_deref()
                    .is_some_and(|path| path.ends_with(".mcpack"));
            // One `.mcpack` file holds one pack; say so before building or allocating.
            if mcpack_file {
                let selected = settings.packs.as_ref().map_or(config.packs.len(), Vec::len);
                if selected != 1 {
                    miette::bail!(
                        "--output names one .mcpack, but {selected} packs are selected; pass a folder or one pack with --packs"
                    );
                }
            }
            // Several exports of one format get numbered names.
            let name = salp_service::ci::export_name(&config.name, &all, index);
            // A later `.mcpack` export gets its own folder, as its archives are
            // named after the packs.
            let folder = args.folder.as_deref().unwrap_or(FOLDER);
            let output = match (&args.output, format) {
                (None, ArchiveFormat::Mcpack) if name != config.name => {
                    Utf8Path::new(folder).join(&name)
                }
                _ => output_path(args.output.clone(), folder, &name, format),
            };
            let destination = if output.is_absolute() {
                output.as_std_path().to_path_buf()
            } else {
                project.fs.root().join(output.as_std_path())
            };
            plans.push(Plan {
                world: settings.world_path.as_ref().map(PathBuf::from),
                settings,
                destination,
                mcpack_file,
                versioned: args.output.is_none()
                    || (format == ArchiveFormat::Mcpack && !mcpack_file),
            });
        }
        Ok(Self {
            config_source,
            config,
            request,
            plans,
        })
    }

    /// The key under which unchanged archives are kept.
    async fn reuse_key(
        &self,
        plan: &Plan,
        args: &ExportArgs,
        project: &ProjectRoot,
    ) -> Option<ArchiveKey> {
        let settings = &plan.settings;
        if args.versions.history().is_none() {
            return None;
        }
        Some(ArchiveKey {
            salp: salp_build(),
            config: self.config_source.clone(),
            profile: settings.profile.clone(),
            mode: settings.mode.as_str().to_owned(),
            strict: settings.strict,
            format: settings.format.extension().to_owned(),
            versioned: Some(plan.versioned),
            packs: settings.packs.clone(),
            world: plan.world.clone(),
            channel: settings.channel.clone(),
            minimum: settings.min_version,
            label: settings.label.clone(),
            pipeline: archive_reuse::pipeline_key(project).await?,
        })
    }
}

/// Keep file changes even when publishing or reporting fails, so a watch
/// doesn't retry a failed write in response to its own temporary file.
async fn export(
    args: &ExportArgs,
    project: &ProjectRoot,
    changed: &mut Vec<PathBuf>,
) -> Result<()> {
    let started = Instant::now();
    let mut run = make(args, project).await?;
    *changed = std::mem::take(&mut run.changed);
    if run.failure.is_none() || !args.json {
        report(args, &run, started.elapsed())?;
    }
    run.failure.map_or(Ok(()), Err)
}

/// One export made.
pub(super) struct Made {
    pub summary: Summary,
    /// The archives on disk, in the order of `summary.outputs`.
    pub written: Vec<PathBuf>,
}

/// A run's exports: what was made before a failure stays.
#[derive(Default)]
pub(super) struct Run {
    /// The build's stats, once there is a build or unchanged archives to report.
    pub stats: Option<BuildStats>,
    pub made: Vec<Made>,
    /// Archive writes, temporary siblings and removals made by this run.
    changed: Vec<PathBuf>,
    /// What stopped the run.
    pub failure: Option<miette::Report>,
}

/// Make every export of the run from one build. Archives that are still
/// current are kept; the project builds only when one is not.
pub(super) async fn make(args: &ExportArgs, project: &ProjectRoot) -> Result<Run> {
    let setup = Setup::resolve(args, project).await?;
    let mut run = Run::default();
    if let Err(error) = setup.make(args, project, &mut run).await {
        run.failure = Some(error);
    }
    Ok(run)
}

/// What a run needs to keep an export's archives next time.
struct Reuse {
    key: ArchiveKey,
    /// The packaged world's files before the build read them; empty for pack
    /// archives, `None` when they can't be trusted by metadata.
    world: Option<Vec<Written>>,
    previous: Option<Previous>,
}

impl Setup {
    async fn make(&self, args: &ExportArgs, project: &ProjectRoot, run: &mut Run) -> Result<()> {
        let started = SystemTime::now();
        let mut records = Records::load(project, &self.config);
        let mut reuse = Vec::new();
        for plan in &self.plans {
            reuse.push(match self.reuse_key(plan, args, project).await {
                Some(key) => {
                    let world = match &plan.world {
                        Some(world) => {
                            archive_reuse::world_files(&project.fs.root().join(world), started)
                        }
                        None => Some(Vec::new()),
                    };
                    let previous = if args.no_cache {
                        None
                    } else {
                        records
                            .previous(&plan.destination, &key, world.as_deref())
                            .await
                    };
                    Some(Reuse {
                        key,
                        world,
                        previous,
                    })
                }
                None => None,
            });
        }
        // The exports on one channel get one version, so they are kept or made
        // together.
        let settings = self
            .plans
            .iter()
            .map(|plan| plan.settings.clone())
            .collect::<Vec<_>>();
        let groups = salp_service::version_groups(&settings);
        let mut made = self.plans.iter().map(|_| None).collect::<Vec<_>>();
        let mut stale = Vec::new();
        for group in groups {
            let previous = group
                .iter()
                .map(|index| reuse[*index].as_ref()?.previous.as_ref())
                .collect::<Option<Vec<_>>>();
            match (previous, args.versions.history()) {
                (Some(previous), Some(history)) if archive_reuse::current(&previous, history) => {
                    for (index, previous) in group.iter().zip(previous) {
                        let inputs = previous.unchanged.unwrap_or_default();
                        run.stats.get_or_insert_with(|| BuildStats {
                            files_discovered: inputs,
                            files_cached: inputs,
                            ..BuildStats::default()
                        });
                        made[*index] = Some(self.kept(*index, project, previous));
                    }
                }
                _ => stale.push(group),
            }
        }
        let result = if stale.is_empty() {
            Ok(())
        } else {
            self.build(args, project, stale, reuse, run, &mut made)
                .await
        };
        run.made = made.into_iter().flatten().collect();
        result
    }

    /// Export `index` as the last run left it.
    fn kept(&self, index: usize, project: &ProjectRoot, previous: &Previous) -> Made {
        Made {
            summary: Summary {
                format: self.plans[index].settings.format,
                outputs: previous
                    .archives
                    .iter()
                    .map(|path| shown(project, path))
                    .collect(),
                world: previous.world.clone(),
                version: previous.version,
                version_reused: false,
                allocation: previous.allocation.clone(),
                report: None,
            },
            written: previous.archives.clone(),
        }
    }

    /// Build the project once and publish `groups` of exports, each group at
    /// one version. A group in a version history is written only once all of it
    /// is packaged; numbered builds keep the exports before a failing one.
    async fn build(
        &self,
        args: &ExportArgs,
        project: &ProjectRoot,
        groups: Vec<Vec<usize>>,
        mut reuse: Vec<Option<Reuse>>,
        run: &mut Run,
        made: &mut [Option<Made>],
    ) -> Result<()> {
        let build = salp_service::build_exports(&CliHost::new(), &self.request)
            .await
            .map_err(super::diagnostics::host_error_report)?;
        run.stats = Some(build.stats.clone());
        for group in groups {
            let mut exports = Vec::with_capacity(group.len());
            let mut failure = None;
            for index in &group {
                let world = self.plans[*index].settings.world_path.clone();
                match build.package(*index, world).await {
                    Ok(export) => exports.push(export),
                    Err(error) => {
                        failure = Some(super::diagnostics::host_error_report(error));
                        break;
                    }
                }
            }
            if let Some(error) =
                failure.take_if(|_| exports.is_empty() || args.versions.history().is_some())
            {
                return Err(error);
            }
            let previous = group
                .iter()
                .map(|index| {
                    reuse[*index]
                        .as_ref()?
                        .previous
                        .as_ref()?
                        .allocation
                        .as_ref()
                })
                .collect::<Vec<_>>();
            let allocations = self.version(args, &build, &group, &exports, &previous)?;
            for ((index, mut export), allocation) in group.into_iter().zip(exports).zip(allocations)
            {
                let reuse = reuse[index].take();
                // Only builds for testing are numbered; people send those worlds back.
                if let Versions::Build { number, .. } = args.versions {
                    export.receipt = true;
                    export.build_number = Some(number);
                }
                let taken = made
                    .iter()
                    .flatten()
                    .flat_map(|made: &Made| made.written.iter().cloned())
                    .collect::<Vec<_>>();
                made[index] = Some(self.publish(
                    project,
                    &build,
                    index,
                    export,
                    allocation,
                    reuse,
                    &taken,
                    &mut run.changed,
                )?);
            }
            if let Some(error) = failure {
                return Err(error);
            }
        }
        if let Some(path) = args.versions.history() {
            let (reused, _) = build.note_releases(salp_export::History::File(path));
            for (made, reused) in made.iter_mut().zip(reused) {
                if let Some(made) = made {
                    made.summary.version_reused = reused;
                }
            }
        }
        Ok(())
    }

    /// The version of each of `exports`, which share a channel. `None` keeps
    /// the UUIDs and versions of the manifests.
    fn version(
        &self,
        args: &ExportArgs,
        build: &ExportBuild,
        group: &[usize],
        exports: &[ExportFiles],
        previous: &[Option<&salp_protocol::ExportAllocation>],
    ) -> Result<Vec<Option<salp_protocol::ExportAllocation>>> {
        let Some(channel) = &self.plans[group[0]].settings.channel else {
            if let Versions::Release {
                expected: Some(expected),
            } = &args.versions
            {
                let Some(authored) = build.authored_version else {
                    miette::bail!(
                        help =
                            "Give every pack a version like [1, 2, 0]; `salp version` shows them.",
                        "the version of the packs can't be read, so it can't be compared with {}",
                        dotted(*expected)
                    );
                };
                if *expected != authored {
                    miette::bail!(
                        help = "Set the version with `salp version`, commit it and move the tag.",
                        "the packs' highest version is {}, not {}",
                        dotted(authored),
                        dotted(*expected)
                    );
                }
            }
            return Ok(vec![None; exports.len()]);
        };
        let minimum = group
            .iter()
            .filter_map(|index| self.plans[*index].settings.min_version)
            .max();
        let (history, minimum) = match &args.versions {
            // Packs an export leaves out count too, so runs with other exports agree.
            Versions::Build { scope, number } => (
                salp_export::History::Build {
                    scope,
                    number: *number,
                },
                minimum.max(build.authored_version),
            ),
            Versions::History { path, .. } => (salp_export::History::File(path), minimum),
            Versions::Release { .. } => unreachable!("releases returned above"),
        };
        let archives = exports
            .iter()
            .zip(previous)
            .map(|(export, previous)| salp_export::Archive {
                files: &export.files,
                previous: *previous,
            })
            .collect::<Vec<_>>();
        let assigned = salp_export::Channel {
            label: channel,
            history,
            minimum,
        }
        .assign(&archives)?;
        Ok(assigned.allocations.into_iter().map(Some).collect())
    }

    /// Write export `index` of `build` at its version.
    #[allow(clippy::too_many_arguments)]
    fn publish(
        &self,
        project: &ProjectRoot,
        build: &ExportBuild,
        index: usize,
        mut export: ExportFiles,
        allocation: Option<salp_protocol::ExportAllocation>,
        reuse: Option<Reuse>,
        // Archives other exports of this run wrote.
        taken: &[PathBuf],
        changed: &mut Vec<PathBuf>,
    ) -> Result<Made> {
        let plan = &self.plans[index];
        let version = export.version(allocation.as_ref());
        let manifests = reuse.is_some().then(|| {
            export
                .files
                .iter()
                .filter(|(path, _)| archive_reuse::is_manifest(path))
                .map(|(path, bytes)| (path.clone(), bytes.clone()))
                .collect::<salp_export::ArchiveFiles>()
        });
        let world_packs = export.world_packs.take();
        let mcpack = plan.settings.format == salp_protocol::ExportFormat::Mcpack;
        let contents = salp_service::export_contents(&export);
        let mut archives =
            salp_service::publish_archives(export, allocation.as_ref(), plan.versioned)
                .map_err(super::diagnostics::host_error_report)?;
        if plan.mcpack_file && archives.len() != 1 {
            miette::bail!(
                "--output names one .mcpack, but {} packs are selected; pass a folder or one pack with --packs",
                archives.len()
            );
        }
        let world = plan
            .world
            .as_deref()
            .zip(world_packs)
            .map(|(world, (behavior, resource))| WorldSummary {
                world: world
                    .file_name()
                    .map(|name| name.to_string_lossy().into_owned())
                    .unwrap_or_default(),
                packs: behavior
                    .into_iter()
                    .map(|folder| format!("behavior:{folder}"))
                    .chain(
                        resource
                            .into_iter()
                            .map(|folder| format!("resource:{folder}")),
                    )
                    .collect(),
            });
        let mut written = Vec::new();
        for (name, _) in &mut archives {
            let path = if mcpack && !plan.mcpack_file {
                plan.destination.join(name.as_str())
            } else if let (true, Some(stem)) = (plan.versioned, plan.destination.file_stem()) {
                if plan.settings.file_name.is_none() {
                    // The default path may number the export, as `target/<name>-2.mcaddon`.
                    *name = salp_service::ci::default_archive_name(
                        &stem.to_string_lossy(),
                        &plan.settings,
                        version,
                    );
                }
                plan.destination.with_file_name(name.as_str())
            } else {
                if let Some(file) = plan.destination.file_name() {
                    *name = file.to_string_lossy().into_owned();
                }
                plan.destination.clone()
            };
            if taken.contains(&path) {
                miette::bail!(
                    help = "Give each export of the profile its own `fileName`.",
                    "two exports would both write `{}`",
                    shown(project, &path)
                );
            }
            written.push(path);
        }
        let export_report = salp_service::export_report(contents, &archives);
        for (path, (_, bytes)) in written.iter().zip(archives) {
            write_archive(path, bytes, changed)?;
        }
        if let (Some(reuse), Some(manifests)) = (reuse, manifests) {
            let archives = written
                .iter()
                .map(|path| Written::read(path))
                .collect::<Option<Vec<_>>>();
            if let Some(archives) = archives {
                archive_reuse::record(
                    project.fs.root(),
                    &plan.destination,
                    reuse.key,
                    build
                        .inputs
                        .clone()
                        .zip(reuse.world)
                        .map(|(sources, world)| archive_reuse::Inputs { sources, world }),
                    &manifests,
                    world.clone(),
                    version,
                    allocation.as_ref(),
                    archives,
                );
            }
        }
        // Each version gets a new name; drop the archives the last export here
        // wrote, unless something changed them since.
        if plan.versioned {
            let archives = written
                .iter()
                .filter_map(|path| Written::read(path))
                .collect();
            let replaced =
                archive_reuse::replace_written(project.fs.root(), &plan.destination, archives);
            for archive in replaced {
                if !written.contains(&archive.path)
                    && archive.unchanged()
                    && std::fs::remove_file(&archive.path).is_ok()
                {
                    changed.push(archive.path);
                }
            }
        }
        Ok(Made {
            summary: Summary {
                format: plan.settings.format,
                outputs: written.iter().map(|path| shown(project, path)).collect(),
                world,
                version,
                version_reused: false,
                allocation,
                report: Some(export_report),
            },
            written,
        })
    }
}

/// `path` relative to the project when it's inside, as `--output` takes it.
fn shown(project: &ProjectRoot, path: &Path) -> Utf8PathBuf {
    let path = path.strip_prefix(project.fs.root()).unwrap_or(path);
    Utf8PathBuf::from(path.to_string_lossy().as_ref())
}

/// Write an archive beside its destination, then move it into place, so a
/// failed export never leaves a partial archive where the previous one was.
fn write_archive(destination: &Path, bytes: Vec<u8>, changed: &mut Vec<PathBuf>) -> Result<()> {
    if let Some(parent) = destination.parent() {
        std::fs::create_dir_all(parent).into_diagnostic()?;
    }
    let temporary = temporary_path(destination);
    let written = std::fs::write(&temporary, bytes)
        .and_then(|()| std::fs::rename(&temporary, destination))
        .into_diagnostic();
    if written.is_err() {
        let _ = std::fs::remove_file(&temporary);
    } else {
        changed.push(destination.to_owned());
    }
    changed.push(temporary);
    written
}

fn temporary_path(destination: &Path) -> PathBuf {
    let mut name = destination.file_name().unwrap_or_default().to_os_string();
    name.push(format!(".tmp-{}", std::process::id()));
    destination.with_file_name(name)
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
pub(super) struct WorldSummary {
    pub world: String,
    packs: Vec<String>,
}

pub(super) struct Summary {
    pub format: salp_protocol::ExportFormat,
    outputs: Vec<Utf8PathBuf>,
    pub world: Option<WorldSummary>,
    /// The packs' version.
    pub version: Option<[u32; 3]>,
    /// The packs differ from the last export with their manifests' version.
    pub version_reused: bool,
    /// Absent when the packs keep their manifests' UUIDs and versions.
    pub allocation: Option<salp_protocol::ExportAllocation>,
    /// Absent when nothing was built.
    pub report: Option<salp_protocol::ExportReport>,
}

/// Print or emit JSON for a run: the build once, then each export.
pub(super) fn report(args: &ExportArgs, run: &Run, elapsed: Duration) -> Result<()> {
    let Some(stats) = &run.stats else {
        return Ok(());
    };
    let first = run
        .made
        .first()
        .and_then(|made| made.summary.outputs.first())
        .cloned()
        .unwrap_or_default();
    if args.json {
        let mut result = super::report::build_result(stats, &first, elapsed);
        result["exports"] = run
            .made
            .iter()
            .map(|made| made.summary.json())
            .collect::<Vec<_>>()
            .into();
        return super::report::success(COMMAND, result);
    }
    if args.quiet {
        return Ok(());
    }
    print_build_stats(stats, &first, elapsed, false);
    for made in &run.made {
        made.summary.print();
    }
    Ok(())
}

impl Summary {
    fn json(&self) -> serde_json::Value {
        serde_json::json!({
            "format": self.format.extension(),
            "outputs": self.outputs.iter().map(|output| output.as_str()).collect::<Vec<_>>(),
            "packVersion": self.version,
            "versionReused": self.version_reused,
            "exportIdentity": self.allocation.as_ref().map(|allocation| &allocation.identity),
            "exportAllocation": self.allocation,
            "world": self.world.as_ref().map(|summary| &summary.world),
            "packs": self.world.as_ref().map(|summary| &summary.packs),
            "report": self.report,
        })
    }

    fn print(&self) {
        for output in &self.outputs {
            println!("{} {}", ui::success("Exported"), ui::path(output));
        }
        if let Some(allocation) = &self.allocation {
            let identity = &allocation.identity;
            println!(
                "  Export channel {} version {}",
                identity.channel,
                dotted(identity.version)
            );
        } else if let Some(version) = self.version {
            println!(
                "  Version {} with the UUIDs of your manifests",
                dotted(version)
            );
            if self.version_reused {
                println!(
                    "  {} the packs differ from the last {} export, and Minecraft doesn't update a pack to the version it has. Run `salp version patch` before you publish.",
                    ui::warning("Same version:"),
                    dotted(version)
                );
            }
        }
        if let Some(summary) = &self.world {
            println!("  {} {}", ui::label("World"), summary.world);
            if summary.packs.is_empty() {
                println!("  {}", ui::label("Packs (none)"));
            } else {
                println!("  {} {}", ui::label("Packs"), summary.packs.join(", "));
            }
        }
        if let Some(report) = &self.report {
            for pack in &report.packs {
                println!(
                    "  {} {} files, {}",
                    ui::label(&pack.id),
                    pack.files,
                    size(pack.bytes)
                );
            }
            for archive in &report.archives {
                println!("  {} {}", ui::label(&archive.name), size(archive.bytes));
            }
            for warning in &report.warnings {
                println!("  {} {warning}", ui::warning("Large"));
            }
        }
    }
}

pub(super) fn dotted([major, minor, patch]: [u32; 3]) -> String {
    format!("{major}.{minor}.{patch}")
}

/// The archive path, or for `.mcpack` the folder of one archive per pack
/// unless `output` names a single `.mcpack`.
fn output_path(
    output: Option<String>,
    folder: &str,
    project_name: &str,
    format: ArchiveFormat,
) -> Utf8PathBuf {
    output
        .map(Utf8PathBuf::from)
        .unwrap_or_else(|| match format {
            ArchiveFormat::Mcpack => Utf8PathBuf::from(folder),
            _ => Utf8Path::new(folder).join(format!("{project_name}.{}", format.extension())),
        })
}

fn select_world(
    project: &Path,
    config: &ProjectConfig,
    requested: Option<&str>,
) -> Result<PathBuf> {
    let worlds =
        salp_world::list_configured_worlds(project, Some(config)).map_err(miette::Report::new)?;
    let available = worlds
        .iter()
        .map(|world| format!("  {}", world.name))
        .collect::<Vec<_>>()
        .join("\n");
    match requested {
        Some(name) => {
            let mut matches = worlds
                .into_iter()
                .filter(|world| world.name == name)
                .collect::<Vec<_>>();
            match matches.len() {
                1 => Ok(matches.remove(0).path),
                0 => Err(miette::miette!(
                    "world `{name}` was not found among the project worlds.\n{available}"
                )),
                count => Err(miette::miette!(
                    "world `{name}` matches {count} directories. Use a unique world directory name.\n{available}"
                )),
            }
        }
        None if worlds.len() == 1 => Ok(worlds.into_iter().next().expect("one world").path),
        None if worlds.is_empty() => Err(miette::miette!(
            "no project worlds to package. Create a world under worlds/ or set config.json `worlds`."
        )),
        None => Err(miette::miette!(
            "multiple project worlds; pass --world <name>.\n{available}"
        )),
    }
}

/// This Salp: its version and its binary's size and modification time, so a
/// rebuilt binary of the same version never keeps archives the old one made.
fn salp_build() -> String {
    let binary = std::env::current_exe()
        .and_then(std::fs::metadata)
        .ok()
        .map(|metadata| {
            let modified = metadata
                .modified()
                .ok()
                .and_then(|time| time.duration_since(std::time::UNIX_EPOCH).ok())
                .map_or(0, |time| time.as_nanos());
            format!("{}:{modified}", metadata.len())
        })
        .unwrap_or_default();
    format!("{} {binary}", env!("CARGO_PKG_VERSION"))
}

#[cfg(test)]
pub(super) mod tests {
    use super::*;
    use salp_export::extract_zip_entries;
    use salp_fs::NativeFs;

    #[tokio::test]
    async fn explicit_export_identity_rewrites_all_three_formats_without_editing_sources() {
        let authority = fixture("shared-authority");
        let mut previous_id = None;
        let mut sequence = 0;
        for format in [
            ArchiveFormat::Mcaddon,
            ArchiveFormat::Mcworld,
            ArchiveFormat::Mctemplate,
        ] {
            let dir = fixture(&format!("identity-{}", format.extension()));
            let original = std::fs::read(dir.join("BP/manifest.json")).unwrap();
            let output = dir.join(format!("preview.{}", format.extension()));
            run(ExportArgs {
                profile: salp_project_config::RELEASE_PROFILE.into(),
                mode: None,
                config: dir.join("config.json").to_string_lossy().into_owned(),
                format: Some(format),
                packs: None,
                world: (format != ArchiveFormat::Mcaddon).then(|| "demo".into()),
                output: Some(output.to_string_lossy().into_owned()),
                channel: Some("pr-42".into()),
                min_version: Some("1.0.7".into()),
                label: None,
                versions: Versions::History {
                    path: authority.join("authority.json"),
                    named: false,
                },
                strict: false,
                no_cache: false,
                watch: false,
                quiet: true,
                json: false,
                folder: None,
            })
            .await
            .unwrap();
            let files: std::collections::BTreeMap<_, _> =
                extract_zip_entries(&std::fs::read(&output).unwrap())
                    .unwrap()
                    .into_iter()
                    .collect();
            let mut ids = std::collections::BTreeSet::new();
            sequence += 1;
            let version = serde_json::json!([2, 0, sequence]);
            assert!(!files.contains_key(Utf8Path::new("salp-export.json")));
            for (path, bytes) in &files {
                if path.file_name() != Some("manifest.json") {
                    continue;
                }
                let value: serde_json::Value = serde_json::from_slice(bytes).unwrap();
                assert_eq!(value["header"]["version"], version);
                if path.as_str().ends_with("BP/manifest.json") {
                    if let Some(previous) = &previous_id {
                        assert_eq!(&value["header"]["uuid"], previous);
                    }
                    previous_id = Some(value["header"]["uuid"].clone());
                }
                assert_ne!(
                    value["header"]["uuid"],
                    "11111111-1111-4111-8111-111111111111"
                );
                ids.insert(value["header"]["uuid"].as_str().unwrap().to_owned());
                for module in value["modules"].as_array().unwrap() {
                    assert_eq!(module["version"], version);
                }
            }
            for name in ["world_behavior_packs.json", "world_resource_packs.json"] {
                if let Some(bytes) = files.get(Utf8Path::new(name)) {
                    let refs: serde_json::Value = serde_json::from_slice(bytes).unwrap();
                    for reference in refs.as_array().unwrap() {
                        assert!(ids.contains(reference["pack_id"].as_str().unwrap()));
                        assert_eq!(reference["version"], version);
                    }
                }
            }
            assert_eq!(
                std::fs::read(dir.join("BP/manifest.json")).unwrap(),
                original
            );
            std::fs::remove_dir_all(dir).unwrap();
        }
        std::fs::remove_dir_all(authority).unwrap();
    }

    #[tokio::test]
    async fn exports_of_one_profile_share_a_build_and_keep_their_labels_and_channels_apart() {
        let dir = fixture("several");
        let config = dir.join("config.json");
        let source = std::fs::read_to_string(&config).unwrap();
        let end = source.rfind('}').unwrap();
        std::fs::write(
            &config,
            format!(
                r#"{}, "salp": {{ "profiles": {{ "pair": {{ "extends": "release", "channel": "test", "export": [
                    {{ "format": "mcaddon" }},
                    {{ "format": "mcaddon", "label": "beta", "channel": "beta" }},
                    {{ "format": "mcworld", "world": "worlds/demo" }}
                ] }} }} }} }}"#,
                &source[..end]
            ),
        )
        .unwrap();
        let args = ExportArgs {
            profile: "pair".into(),
            mode: None,
            config: config.to_string_lossy().into_owned(),
            format: None,
            packs: None,
            world: None,
            output: None,
            channel: None,
            min_version: None,
            versions: Versions::History {
                path: dir.join("authority.json"),
                named: false,
            },
            label: None,
            strict: false,
            no_cache: true,
            watch: false,
            quiet: true,
            json: false,
            folder: None,
        };
        let project = project_root(&args.config).unwrap();
        let run = make(&args, &project).await.unwrap();
        assert!(run.failure.is_none(), "{:?}", run.failure);
        assert!(run.stats.is_some());
        let names = run
            .made
            .iter()
            .flat_map(|made| &made.summary.outputs)
            .map(|path| path.file_name().unwrap().to_owned())
            .collect::<Vec<_>>();
        assert_eq!(names.len(), 3, "{names:?}");
        assert!(names[0].starts_with("demo-addon-v") && names[0].ends_with(".mcaddon"));
        assert!(names[1].starts_with("demo-addon-2-beta-v"), "{names:?}");
        assert!(names[2].starts_with("demo-addon-v") && names[2].ends_with(".mcworld"));
        let manifest = |made: &Made| -> serde_json::Value {
            let files = extract_zip_entries(&std::fs::read(&made.written[0]).unwrap()).unwrap();
            let (_, bytes) = files
                .iter()
                .find(|(path, _)| path.as_str().ends_with("BP/manifest.json"))
                .unwrap();
            serde_json::from_slice(bytes).unwrap()
        };
        // The label and channel of one export never reach another.
        assert_eq!(manifest(&run.made[0])["header"]["name"], "BP");
        assert_eq!(manifest(&run.made[1])["header"]["name"], "BP [beta]");
        assert_eq!(manifest(&run.made[2])["header"]["name"], "BP");
        let channel = |index: usize| {
            run.made[index]
                .summary
                .allocation
                .as_ref()
                .unwrap()
                .identity
                .channel
                .clone()
        };
        assert!(channel(1).starts_with("beta-"));
        assert_eq!(channel(0), channel(2));
        // Exports on one channel share a version, so the world matches the add-on.
        let version = |index: usize| run.made[index].summary.version;
        assert_eq!(version(0), version(2));
        assert_ne!(channel(0), channel(1));
        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn bundles_scaffolded_skin_packs_without_changing_their_source_manifest() {
        let directory = tempfile::tempdir().unwrap();
        let fs = NativeFs::new(directory.path());
        let mut options = salp_project::ScaffoldOptions::new("skin-export");
        options.pack_types = [
            salp_project::ScaffoldPackType::BehaviorPack,
            salp_project::ScaffoldPackType::ResourcePack,
            salp_project::ScaffoldPackType::SkinPack,
        ]
        .into();
        salp_project::scaffold_project(&fs, &options).await.unwrap();
        let source = std::fs::read(directory.path().join("SP/manifest.json")).unwrap();
        let output = directory.path().join("skin.mcaddon");
        run(ExportArgs {
            profile: salp_project_config::RELEASE_PROFILE.into(),
            mode: None,
            config: directory
                .path()
                .join("config.json")
                .to_string_lossy()
                .into_owned(),
            format: Some(ArchiveFormat::Mcaddon),
            packs: None,
            world: None,
            output: Some(output.to_string_lossy().into_owned()),
            channel: Some("test".into()),
            min_version: None,
            label: None,
            versions: Versions::History {
                path: directory.path().join("authority.json"),
                named: false,
            },
            strict: false,
            no_cache: false,
            watch: false,
            quiet: true,
            json: false,
            folder: None,
        })
        .await
        .unwrap();
        let files: std::collections::BTreeMap<_, _> =
            extract_zip_entries(&std::fs::read(output).unwrap())
                .unwrap()
                .into_iter()
                .collect();
        let manifest: serde_json::Value =
            serde_json::from_slice(&files[Utf8Path::new("SP/manifest.json")]).unwrap();
        assert_eq!(manifest["format_version"], 1);
        assert_eq!(manifest["header"]["version"], serde_json::json!([0, 0, 2]));
        assert_ne!(
            manifest["header"]["uuid"],
            serde_json::from_slice::<serde_json::Value>(&source).unwrap()["header"]["uuid"]
        );
        assert_eq!(
            std::fs::read(directory.path().join("SP/manifest.json")).unwrap(),
            source
        );
    }

    pub(crate) fn fixture(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "salp-bundle-{name}-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(dir.join("BP")).unwrap();
        std::fs::create_dir_all(dir.join("RP")).unwrap();
        std::fs::create_dir_all(dir.join("worlds/demo")).unwrap();
        std::fs::create_dir_all(dir.join("worlds/other")).unwrap();
        std::fs::write(
            dir.join("config.json"),
            r#"{
              "name": "demo-addon",
              "description": "A packaged world",
              "authors": ["Ada"],
              "targetVersion": "1.21.44",
              "packs": { "behaviorPack": "BP", "resourcePack": "RP" },
              "worlds": ["./worlds/*"]
            }"#,
        )
        .unwrap();
        std::fs::write(
            dir.join("BP/manifest.json"),
            r#"{
              "format_version": 2,
              "header": {
                "name": "BP",
                "description": "BP",
                "uuid": "11111111-1111-4111-8111-111111111111",
                "version": [1, 0, 0],
                "min_engine_version": [1, 21, 0]
              },
              "modules": [{
                "type": "data",
                "uuid": "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
                "version": [1, 0, 0]
              }]
            }"#,
        )
        .unwrap();
        std::fs::create_dir_all(dir.join("BP/entities")).unwrap();
        std::fs::write(
            dir.join("BP/entities/cow.json"),
            br#"{"minecraft:entity":{}}"#,
        )
        .unwrap();
        std::fs::write(
            dir.join("RP/manifest.json"),
            r#"{
              "format_version": 2,
              "header": {
                "name": "RP",
                "description": "RP",
                "uuid": "22222222-2222-4222-8222-222222222222",
                "version": [2, 0, 0],
                "min_engine_version": [1, 21, 0]
              },
              "modules": [{
                "type": "resources",
                "uuid": "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
                "version": [2, 0, 0]
              }]
            }"#,
        )
        .unwrap();
        std::fs::write(dir.join("worlds/demo/level.dat"), b"level-bytes").unwrap();
        std::fs::write(dir.join("worlds/demo/levelname.txt"), b"Demo World\n").unwrap();
        std::fs::create_dir_all(dir.join("worlds/demo/db")).unwrap();
        std::fs::write(dir.join("worlds/demo/db/CURRENT"), b"MANIFEST-1\n").unwrap();
        std::fs::write(dir.join("worlds/other/level.dat"), b"other").unwrap();
        dir
    }

    #[test]
    fn selects_the_only_world_and_reports_ambiguous_names() {
        let dir = fixture("select");
        let config = salp_world::read_project_config(&dir).unwrap().unwrap();
        let error = select_world(&dir, &config, None).unwrap_err();
        assert!(error.to_string().contains("--world"));
        let demo = select_world(&dir, &config, Some("demo")).unwrap();
        assert_eq!(demo.file_name().unwrap(), "demo");
        assert!(select_world(&dir, &config, Some("missing")).is_err());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn output_paths_follow_the_format_and_temporaries_sit_beside_them() {
        let format = ArchiveFormat::Mcworld;
        let output = output_path(None, "target", "demo-addon", format);
        assert_eq!(output, Utf8Path::new("target/demo-addon.mcworld"));
        let custom = output_path(
            Some("dist/custom.mcworld".into()),
            "target",
            "demo-addon",
            format,
        );
        assert_eq!(custom, Utf8Path::new("dist/custom.mcworld"));
        assert_eq!(
            output_path(None, "target", "demo-addon", ArchiveFormat::Mcpack),
            Utf8Path::new("target")
        );
        assert_eq!(
            temporary_path(Path::new("dist/custom.mcworld")),
            Path::new(&format!("dist/custom.mcworld.tmp-{}", std::process::id()))
        );
    }

    #[tokio::test]
    async fn rejects_world_selection_for_mcaddon() {
        let dir = fixture("reject-world");
        let error = run(ExportArgs {
            profile: salp_project_config::RELEASE_PROFILE.into(),
            mode: None,
            config: dir.join("config.json").to_string_lossy().into_owned(),
            format: Some(ArchiveFormat::Mcaddon),
            packs: None,
            world: Some("demo".into()),
            output: None,
            channel: None,
            min_version: None,
            versions: Versions::Release { expected: None },
            label: None,
            strict: false,
            no_cache: false,
            watch: false,
            quiet: true,
            json: false,
            folder: None,
        })
        .await
        .unwrap_err();
        assert!(error
            .to_string()
            .contains("only exported as .mcworld or .mctemplate"));
        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn bundle_writes_each_world_format_with_built_packs_for_the_selected_world() {
        for format in [ArchiveFormat::Mcworld, ArchiveFormat::Mctemplate] {
            let dir = fixture(format.extension());
            let output = dir.join(format!("dist/demo.{}", format.extension()));
            run(ExportArgs {
                profile: salp_project_config::RELEASE_PROFILE.into(),
                mode: None,
                config: dir.join("config.json").to_string_lossy().into_owned(),
                format: Some(format),
                packs: None,
                world: Some("demo".into()),
                output: Some(output.to_string_lossy().into_owned()),
                channel: Some("test".into()),
                min_version: None,
                label: None,
                versions: Versions::History {
                    path: dir.join("authority.json"),
                    named: false,
                },
                strict: false,
                no_cache: false,
                watch: false,
                quiet: true,
                json: false,
                folder: None,
            })
            .await
            .expect("bundle");

            let bytes = std::fs::read(&output).unwrap();
            let files = extract_zip_entries(&bytes)
                .unwrap()
                .into_iter()
                .collect::<std::collections::BTreeMap<_, _>>();
            assert_eq!(files[Utf8Path::new("level.dat")], b"level-bytes");
            assert_eq!(files[Utf8Path::new("db/CURRENT")], b"MANIFEST-1\n");
            assert_eq!(files[Utf8Path::new("levelname.txt")], b"Demo World\n");
            let template = format == ArchiveFormat::Mctemplate;
            assert_eq!(files.contains_key(Utf8Path::new("manifest.json")), template);
            assert_eq!(
                files.contains_key(Utf8Path::new("texts/en_US.lang")),
                template
            );
            assert!(files.contains_key(Utf8Path::new("behavior_packs/BP/manifest.json")));
            assert!(files.contains_key(Utf8Path::new("resource_packs/RP/manifest.json")));
            assert!(!files.keys().any(|path| path.starts_with("demo")));
            for (path, manifest_path) in [
                (
                    "world_behavior_packs.json",
                    "behavior_packs/BP/manifest.json",
                ),
                (
                    "world_resource_packs.json",
                    "resource_packs/RP/manifest.json",
                ),
            ] {
                let list: serde_json::Value =
                    serde_json::from_slice(&files[Utf8Path::new(path)]).unwrap();
                let manifest: serde_json::Value =
                    serde_json::from_slice(&files[Utf8Path::new(manifest_path)]).unwrap();
                assert_eq!(
                    list,
                    serde_json::json!([{"pack_id": manifest["header"]["uuid"], "version": manifest["header"]["version"]}])
                );
            }
            assert!(!output
                .with_extension(format!("{}.tmp-{}", format.extension(), std::process::id()))
                .exists());
            let _ = std::fs::remove_dir_all(&dir);
        }
    }
}
