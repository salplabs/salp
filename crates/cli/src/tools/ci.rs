//! `salp ci`: check the project, make the `ci` profile's exports and report both.
//!
//! Everything a CI service needs beyond that is decided here: which channel a
//! run publishes to, where its versions come from and which label its packs
//! carry. The GitHub Action only installs Salp and uploads the files.

use std::fmt::Write as _;
use std::io::Write as _;
use std::path::{Path, PathBuf};
use std::time::Instant;

use camino::Utf8PathBuf;
use miette::{IntoDiagnostic, Result};
use salp_fs::{project_child, ProjectFsExt};
use salp_project_config::parse_project_config;
use salp_protocol::{CiCheck, CiEvent, CiReport, LintFixMode};
use salp_service::ci::{self as run_folder, REPORT};
use sha2::{Digest, Sha256};

use super::export::{self, ExportArgs, Versions};
use super::{format_duration, lint, project_root, ui, ProjectRoot};

mod changes;
mod init;
mod visuals;

pub use init::run as init;

const COMMAND: &str = "ci";
/// Longest channel name, and longest pack label, in characters.
const LABEL_LENGTH: usize = 31;

pub struct CiArgs {
    pub profile: String,
    pub config: String,
    pub output: Utf8PathBuf,
    pub no_check: bool,
    pub no_exports: bool,
    pub deny_warnings: bool,
    pub channel: Option<String>,
    pub build_number: Option<u64>,
    pub build_scope: Option<String>,
    pub label: Option<String>,
    /// The commit whose files and sizes to compare with.
    pub base: Option<String>,
    pub no_cache: bool,
    pub json: bool,
}

type Env<'a> = &'a dyn Fn(&str) -> Option<String>;

pub async fn run(args: CiArgs) -> Result<()> {
    let context = Context::detect(&|name| std::env::var(name).ok(), &args)?;
    run_in(args, context).await
}

async fn run_in(args: CiArgs, context: Context) -> Result<()> {
    let project = project_root(&args.config)?;
    super::extension::install_missing(&project).await?;
    let source = project
        .fs
        .read_to_string(&project.config_file)
        .await
        .into_diagnostic()?;
    let config = parse_project_config(&source).map_err(miette::Report::new)?;
    // A misspelled profile fails before the checks run.
    config
        .profile(&args.profile)
        .map_err(|error| miette::miette!("{error}"))?;
    let folder = project.path.join(&args.output);
    run_folder::claim(folder.as_std_path()).map_err(|error| {
        miette::miette!(
            help = "Pass an empty or new folder with --output.",
            "{error}"
        )
    })?;

    let mut report = CiReport {
        version: 1,
        project: config.name.clone(),
        profile: args.profile.clone(),
        event: context.event.clone(),
        channel: context.channel.clone(),
        check: None,
        exports: Vec::new(),
        changes: None,
        error: None,
    };
    let mut failure = None;
    if !args.no_check {
        let check = check(&args, &context, &project).await?;
        failure = check_failure(&check);
        report.check = Some(check);
    }
    let blocked = report.check.as_ref().is_some_and(|check| check.errors > 0);
    if !args.no_exports && !blocked {
        if let Err(error) = make_exports(&args, &context, &project, &folder, &mut report).await {
            // The report keeps the check and the exports made before the error.
            let message = match error.help() {
                Some(help) => format!("{error} ({help})"),
                None => error.to_string(),
            };
            if context.github && !args.json {
                println!("::error title=salp ci::{}", lint::escape_data(&message));
            }
            report.error = Some(message);
            failure = Some(error);
        }
    }

    if let Some(base) = &context.base {
        match changes::compare(
            &args,
            &context,
            base,
            &project,
            folder.as_std_path(),
            &mut report,
        )
        .await
        {
            Ok(()) => {}
            // Someone who named a commit wants to know; elsewhere it's a bonus.
            Err(error) if args.base.is_some() => return Err(error),
            Err(error) => eprintln!("{} {error}", ui::label("No comparison with the base:")),
        }
    }

    let summary = run_folder::write(folder.as_std_path(), &report).into_diagnostic()?;
    if let Some(path) = &context.summary {
        append(path, &summary)?;
    }
    if let Some(path) = &context.outputs {
        // Steps that run in Bash need `/` on Windows too.
        let folder = salp_fs::project_path(folder.clone());
        let mut lines = format!(
            "report={}\ndirectory={folder}\ncount={}\n",
            project_child(&folder, REPORT),
            report.exports.len()
        );
        let visuals = project_child(&folder, run_folder::VISUALS);
        if visuals.is_file() {
            let _ = writeln!(lines, "visuals={visuals}");
        }
        for (index, export) in report.exports.iter().enumerate() {
            let _ = writeln!(
                lines,
                "file-{}={}",
                index + 1,
                project_child(&folder, &export.file)
            );
        }
        append(path, &lines)?;
    }

    if args.json {
        super::report::outcome(COMMAND, failure.is_none(), &report)?;
    } else if blocked && !args.no_exports {
        println!("{} exports: fix the errors first", ui::label("Skipped"));
    }
    match failure {
        Some(error) if args.json => Err(super::report::ReportedFailure(error.to_string()).into()),
        Some(error) => Err(error),
        None => Ok(()),
    }
}

async fn check(args: &CiArgs, context: &Context, project: &ProjectRoot) -> Result<CiCheck> {
    let started = Instant::now();
    let report = lint::check_project(
        project,
        Vec::new(),
        Vec::new(),
        LintFixMode::None,
        args.no_cache,
    )
    .await?;
    // Stdout carries only the report in JSON mode, findings included.
    if !args.json {
        if context.github {
            lint::print_github(project, &report);
        } else {
            lint::print_pretty(project, &report).await;
        }
    }
    let check = run_folder::check(report, args.deny_warnings);
    if !args.json {
        let status = if check.passed {
            ui::success("Check passed")
        } else {
            ui::error("Check failed")
        };
        println!("{status}  {}", format_duration(started.elapsed()));
        println!("  {}", run_folder::check_counts(&check));
    }
    Ok(check)
}

fn check_failure(check: &CiCheck) -> Option<miette::Report> {
    if check.errors > 0 {
        Some(miette::miette!("check found {} error(s)", check.errors))
    } else if !check.passed {
        Some(miette::miette!(
            "check found {} warning(s) and --deny-warnings is set",
            check.warnings
        ))
    } else {
        None
    }
}

/// Make what `salp export --profile <profile>` makes, versioned for this run.
async fn make_exports(
    args: &CiArgs,
    context: &Context,
    project: &ProjectRoot,
    folder: &Utf8PathBuf,
    report: &mut CiReport,
) -> Result<()> {
    let export = export_args(args, context, args.config.clone(), folder);
    let started = Instant::now();
    let run = export::make(&export, project).await?;
    if !args.json {
        export::report(&export, &run, started.elapsed())?;
    }
    // The exports made before a failure stay in the report.
    for made in &run.made {
        let sizes = made.summary.report.as_ref();
        for path in &made.written {
            let bytes = std::fs::read(path).into_diagnostic()?;
            let file = path.strip_prefix(folder).unwrap_or(path);
            report.exports.push(run_folder::exported(
                made.summary.format,
                made.summary
                    .world
                    .as_ref()
                    .map(|summary| summary.world.clone()),
                salp_fs::normalize_slashes(&file.to_string_lossy()),
                made.summary.version,
                &bytes,
            ));
        }
        if let (Some(sizes), true) = (sizes, context.github && !args.json) {
            for warning in &sizes.warnings {
                println!("::warning title=salp ci::{}", lint::escape_data(warning));
            }
        }
    }
    run.failure.map_or(Ok(()), Err)
}

/// `salp export` of `config`, versioned for this run, into `folder`.
fn export_args(
    args: &CiArgs,
    context: &Context,
    config: String,
    folder: &camino::Utf8Path,
) -> ExportArgs {
    ExportArgs {
        profile: args.profile.clone(),
        mode: None,
        config,
        format: None,
        world: None,
        packs: None,
        output: None,
        channel: context.channel.as_deref().map(Into::into),
        min_version: None,
        versions: context.versions.clone(),
        label: context.label.clone(),
        strict: false,
        no_cache: args.no_cache,
        watch: false,
        quiet: false,
        json: args.json,
        folder: Some(folder.to_string()),
    }
}

/// How this run publishes.
#[derive(Debug)]
struct Context {
    event: CiEvent,
    /// Findings become annotations.
    github: bool,
    channel: Option<String>,
    versions: Versions,
    /// Overrides the profile's label; `""` turns it off.
    label: Option<String>,
    /// GitHub's job summary and step output files.
    summary: Option<PathBuf>,
    outputs: Option<PathBuf>,
    /// The revision to compare with.
    base: Option<Base>,
}

/// What a run is compared with.
#[derive(Debug, Clone, PartialEq, Eq)]
enum Base {
    /// `--base`: where the current branch left this revision.
    Named(String),
    /// The first parent of `merge`, the commit that GitHub tests for a pull request.
    PullRequest { merge: String },
}

impl Context {
    fn detect(env: Env, args: &CiArgs) -> Result<Self> {
        let explicit =
            args.channel.is_some() || args.build_number.is_some() || args.build_scope.is_some();
        let mut context = if env("GITHUB_ACTIONS").as_deref() == Some("true") {
            Self::github(env, args)?
        } else if explicit {
            Self {
                event: CiEvent::Custom,
                channel: args.channel.clone(),
                label: args.channel.clone(),
                versions: match (&args.channel, args.build_number, &args.build_scope) {
                    (Some(_), Some(number), Some(scope)) => Versions::Build {
                        scope: scope.clone(),
                        number,
                    },
                    _ => {
                        miette::bail!(
                        help = "The number must grow with every run, and the scope must name this repository and pipeline.",
                        "outside GitHub Actions, --channel, --build-number and --build-scope are needed together"
                    );
                    }
                },
                ..Self::local()
            }
        } else {
            Self::local()
        };
        if let Some(label) = &args.label {
            context.label = Some(label.clone());
        }
        if let Some(base) = &args.base {
            context.base = Some(Base::Named(base.clone()));
        }
        Ok(context)
    }

    /// A local run shows what a release holds, without touching a version history.
    fn local() -> Self {
        Self {
            event: CiEvent::Local,
            github: false,
            channel: None,
            versions: Versions::Release { expected: None },
            label: None,
            summary: None,
            outputs: None,
            base: None,
        }
    }

    fn github(env: Env, args: &CiArgs) -> Result<Self> {
        let required = |name: &str| {
            env(name)
                .filter(|value| !value.is_empty())
                .ok_or_else(|| miette::miette!("GitHub Actions did not set {name}"))
        };
        let file = |name: &str| {
            env(name)
                .filter(|value| !value.is_empty())
                .map(PathBuf::from)
        };
        // Its ref is the base branch, so a pull request's packs would replace
        // the ones made from that branch. It also runs their code with secrets.
        if env("GITHUB_EVENT_NAME").as_deref() == Some("pull_request_target") {
            miette::bail!(
                help =
                    "Build on `pull_request`, and comment from a separate `workflow_run` workflow.",
                "salp ci does not run on pull_request_target"
            );
        }
        let event = github_event(&required("GITHUB_REF")?);
        let base = Self {
            github: true,
            summary: file("GITHUB_STEP_SUMMARY"),
            outputs: file("GITHUB_OUTPUT"),
            ..Self::local()
        };
        let (channel, label) = match &event {
            CiEvent::Tag { name } => {
                if args.channel.is_some()
                    || args.build_number.is_some()
                    || args.build_scope.is_some()
                {
                    miette::bail!(
                        "a tag's packs keep the UUIDs and versions of their manifests; remove --channel, --build-number and --build-scope"
                    );
                }
                return Ok(Self {
                    versions: Versions::Release {
                        expected: tag_version(name),
                    },
                    event,
                    ..base
                });
            }
            CiEvent::PullRequest { number } => (format!("pr-{number}"), format!("PR {number}")),
            CiEvent::Branch { name } => (branch_label(name), branch_text(name)),
            CiEvent::Custom | CiEvent::Local => {
                unreachable!("every GitHub ref is one of the above")
            }
        };
        let number = match args.build_number {
            Some(number) => number,
            None => required("GITHUB_RUN_NUMBER")?.parse().into_diagnostic()?,
        };
        let scope = match &args.build_scope {
            Some(scope) => scope.clone(),
            None => {
                // `owner/repo/.github/workflows/salp-build.yml@refs/heads/main`: run
                // numbers count per workflow, and ids survive a renamed repository.
                let workflow = required("GITHUB_WORKFLOW_REF")?;
                let workflow = workflow.split('@').next().unwrap_or_default();
                let path = workflow.splitn(3, '/').nth(2).unwrap_or(workflow);
                format!("github:{}:{path}", required("GITHUB_REPOSITORY_ID")?)
            }
        };
        Ok(Self {
            label: Some(args.channel.clone().unwrap_or(label)),
            channel: Some(args.channel.clone().unwrap_or(channel)),
            versions: Versions::Build { scope, number },
            base: env("GITHUB_SHA")
                .filter(|_| matches!(event, CiEvent::PullRequest { .. }))
                .map(|merge| Base::PullRequest { merge }),
            event,
            ..base
        })
    }
}

fn github_event(reference: &str) -> CiEvent {
    if let Some(number) = reference
        .strip_prefix("refs/pull/")
        .and_then(|rest| rest.split('/').next())
        .and_then(|number| number.parse().ok())
    {
        return CiEvent::PullRequest { number };
    }
    if let Some(name) = reference.strip_prefix("refs/tags/") {
        return CiEvent::Tag { name: name.into() };
    }
    CiEvent::Branch {
        name: reference
            .strip_prefix("refs/heads/")
            .unwrap_or(reference)
            .into(),
    }
}

/// `v1.2.0` or `1.2.0`; other tags promise no version.
fn tag_version(tag: &str) -> Option<[u32; 3]> {
    salp_export::parse_version(tag.strip_prefix('v').unwrap_or(tag))
}

/// The channel of a branch. A name that isn't a label as it is gets a hash, so
/// `feature/a` and `feature-a` never replace each other's packs, nor does a
/// branch called `pr-42` those of the pull request.
fn branch_label(name: &str) -> String {
    let reserved = name.starts_with("pr-");
    if !reserved && salp_export::validate_label(name).is_ok() {
        return name.to_owned();
    }
    let words = name
        .to_ascii_lowercase()
        .split(|c: char| !c.is_ascii_alphanumeric())
        .filter(|word| !word.is_empty())
        .collect::<Vec<_>>()
        .join("-");
    let hash = hex(&Sha256::digest(name.as_bytes())[..4]);
    let words = &words[..words.len().min(LABEL_LENGTH - 1 - hash.len())];
    match words.trim_end_matches('-') {
        "" => format!("branch-{hash}"),
        words => format!("{words}-{hash}"),
    }
}

/// The label of a branch's packs: its name without what a label can't hold,
/// and its end if it is long, which says more than `feature/`.
fn branch_text(name: &str) -> String {
    let clean = name
        .chars()
        .filter(|c| !c.is_control() && !matches!(c, '[' | ']' | '#' | '='))
        .collect::<String>();
    let clean = clean.trim();
    let length = clean.chars().count();
    if clean.is_empty() {
        branch_label(name)
    } else if length <= LABEL_LENGTH {
        clean.to_owned()
    } else {
        let end = clean.chars().skip(length + 1 - LABEL_LENGTH);
        std::iter::once('…').chain(end).collect()
    }
}

fn append(path: &Path, text: &str) -> Result<()> {
    std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(path)
        .and_then(|mut file| file.write_all(text.as_bytes()))
        .into_diagnostic()
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().fold(String::new(), |mut hex, byte| {
        let _ = write!(hex, "{byte:02x}");
        hex
    })
}

#[cfg(test)]
mod tests {
    use std::collections::BTreeMap;

    use super::super::export::tests::fixture;
    use super::*;

    fn ci_args(config: &Path) -> CiArgs {
        CiArgs {
            profile: salp_project_config::CI_PROFILE.into(),
            config: config.to_string_lossy().into_owned(),
            output: "target/ci".into(),
            no_check: true,
            no_exports: false,
            deny_warnings: false,
            channel: None,
            build_number: None,
            build_scope: None,
            label: None,
            base: None,
            no_cache: true,
            json: true,
        }
    }

    fn github(reference: &str) -> BTreeMap<&'static str, String> {
        BTreeMap::from([
            ("GITHUB_ACTIONS", "true".into()),
            ("GITHUB_EVENT_NAME", "push".into()),
            ("GITHUB_REPOSITORY_ID", "123".into()),
            (
                "GITHUB_WORKFLOW_REF",
                format!("ada/blocks/.github/workflows/salp-build.yml@{reference}"),
            ),
            ("GITHUB_RUN_NUMBER", "57".into()),
            ("GITHUB_REF", reference.into()),
        ])
    }

    fn detect(env: &BTreeMap<&str, String>, args: &CiArgs) -> Result<Context> {
        Context::detect(&|name| env.get(name).cloned(), args)
    }

    async fn ci(env: &BTreeMap<&str, String>, args: CiArgs) -> Result<()> {
        let context = detect(env, &args)?;
        run_in(args, context).await
    }

    fn build(scope: &str, number: u64) -> Versions {
        Versions::Build {
            scope: scope.into(),
            number,
        }
    }

    fn report(dir: &Path) -> serde_json::Value {
        serde_json::from_slice(&std::fs::read(dir.join("target/ci").join(REPORT)).unwrap()).unwrap()
    }

    fn set_config(dir: &Path, salp: &str) {
        let path = dir.join("config.json");
        let source = std::fs::read_to_string(&path).unwrap();
        let end = source.rfind('}').unwrap();
        std::fs::write(&path, format!("{}, \"salp\": {salp} }}", &source[..end])).unwrap();
    }

    #[test]
    fn github_refs_choose_the_channel_versions_and_brand() {
        let args = ci_args(Path::new("config.json"));
        let scope = "github:123:.github/workflows/salp-build.yml";
        let pull = detect(&github("refs/pull/42/merge"), &args).unwrap();
        assert_eq!(pull.event, CiEvent::PullRequest { number: 42 });
        assert_eq!(pull.channel.as_deref(), Some("pr-42"));
        assert_eq!(pull.label.as_deref(), Some("PR 42"));
        assert_eq!(pull.versions, build(scope, 57));

        let main = detect(&github("refs/heads/main"), &args).unwrap();
        assert_eq!(main.channel.as_deref(), Some("main"));
        assert_eq!(main.label.as_deref(), Some("main"));

        let expected = |tag: &str| {
            let context = detect(&github(&format!("refs/tags/{tag}")), &args).unwrap();
            assert_eq!((context.channel, context.label), (None, None));
            context.versions
        };
        let version = Some([1, 2, 0]);
        assert_eq!(expected("v1.2.0"), Versions::Release { expected: version });
        assert_eq!(expected("1.2.0"), Versions::Release { expected: version });
        assert_eq!(expected("nightly"), Versions::Release { expected: None });

        // It would publish a pull request's code as the base branch's packs.
        let mut target = github("refs/heads/main");
        target.insert("GITHUB_EVENT_NAME", "pull_request_target".into());
        assert!(detect(&target, &args).is_err());
    }

    #[test]
    fn flags_describe_other_services_and_never_apply_to_tags() {
        let mut args = ci_args(Path::new("config.json"));
        let local = detect(&BTreeMap::new(), &args).unwrap();
        assert_eq!(local.event, CiEvent::Local);
        assert_eq!(local.versions, Versions::Release { expected: None });

        args.channel = Some("mr-7".into());
        args.build_number = Some(12);
        assert!(detect(&BTreeMap::new(), &args).is_err());
        args.build_scope = Some("gitlab:99".into());
        let custom = detect(&BTreeMap::new(), &args).unwrap();
        assert_eq!(custom.event, CiEvent::Custom);
        assert_eq!(custom.versions, build("gitlab:99", 12));
        assert_eq!(custom.label.as_deref(), Some("mr-7"));
        assert!(detect(&github("refs/tags/v1.0.0"), &args).is_err());

        // On GitHub each flag stands alone.
        args.build_number = None;
        args.build_scope = None;
        args.label = Some(String::new());
        let beta = detect(&github("refs/heads/main"), &args).unwrap();
        assert_eq!(beta.channel.as_deref(), Some("mr-7"));
        assert_eq!(beta.label.as_deref(), Some(""));
    }

    #[test]
    fn branch_labels_are_valid_and_distinct() {
        assert_eq!(branch_label("main"), "main");
        assert_eq!(branch_label("release-1.2"), "release-1.2");
        assert_ne!(branch_label("feature/a"), branch_label("feature-a"));
        assert_ne!(branch_label("pr-42"), "pr-42");
        let long = "x".repeat(80);
        for name in ["feature/a", "Feature/Ünïcode", &long, "///"] {
            let label = branch_label(name);
            salp_export::validate_label(&label).unwrap_or_else(|_| panic!("{name}: {label}"));
        }
        assert_eq!(branch_text("feat/[wip]"), "feat/wip");
        assert_eq!(branch_text("[]"), branch_label("[]"));
        let label = branch_text(&format!("feature/{}end", "y".repeat(40)));
        assert_eq!(label.chars().count(), LABEL_LENGTH);
        assert!(label.starts_with('…') && label.ends_with("end"));
    }

    #[tokio::test]
    async fn runs_of_a_pull_request_update_one_channel_and_tags_keep_the_manifests() {
        let dir = fixture("ci");
        let config = dir.join("config.json");
        let header = |file: &str| {
            let archive = std::fs::read(dir.join("target/ci").join(file)).unwrap();
            let files = salp_export::extract_zip_entries(&archive).unwrap();
            let manifest = &files
                .iter()
                .find(|(path, _)| path == "BP/manifest.json")
                .unwrap()
                .1;
            serde_json::from_slice::<serde_json::Value>(manifest).unwrap()["header"].clone()
        };
        let mut ids = Vec::new();
        for run in ["5", "6"] {
            let outputs = dir.join(format!("outputs-{run}"));
            let summary = dir.join(format!("summary-{run}"));
            let mut env = github("refs/pull/42/merge");
            env.insert("GITHUB_RUN_NUMBER", run.into());
            env.insert("GITHUB_OUTPUT", outputs.to_string_lossy().into_owned());
            env.insert(
                "GITHUB_STEP_SUMMARY",
                summary.to_string_lossy().into_owned(),
            );
            ci(&env, ci_args(&config)).await.unwrap();

            let file = format!("demo-addon-pr-42-v2_0_{run}.mcaddon");
            let report = report(&dir);
            assert_eq!(report["exports"].as_array().unwrap().len(), 1);
            assert_eq!(report["exports"][0]["file"], *file);
            assert_eq!(report["exports"][0]["version"], format!("2.0.{run}"));
            assert_eq!(report["event"]["number"], 42);
            let header = header(&file);
            assert_eq!(header["name"], "BP [PR 42]");
            ids.push(header["uuid"].clone());
            let outputs = std::fs::read_to_string(outputs).unwrap();
            assert!(outputs.contains("count=1\nfile-1="), "{outputs}");
            assert!(
                outputs.contains(&format!("target/ci/{file}\n")),
                "{outputs}"
            );
            assert!(std::fs::read_to_string(summary).unwrap().contains(run));
        }
        assert_eq!(ids[0], ids[1]);
        let authored = "11111111-1111-4111-8111-111111111111";
        assert_ne!(ids[0], authored);

        // Another pull request installs beside it.
        ci(&github("refs/pull/43/merge"), ci_args(&config))
            .await
            .unwrap();
        let other = header("demo-addon-pr-43-v2_0_57.mcaddon");
        assert_eq!(other["name"], "BP [PR 43]");
        assert_ne!(other["uuid"], ids[0]);

        ci(&github("refs/tags/v2.0.0"), ci_args(&config))
            .await
            .unwrap();
        let release = header("demo-addon-v2_0_0.mcaddon");
        assert_eq!(release["uuid"], authored);
        assert_eq!(release["name"], "BP");

        let error = ci(&github("refs/tags/v3.0.0"), ci_args(&config))
            .await
            .unwrap_err();
        assert_eq!(
            error.to_string(),
            "the packs' highest version is 2.0.0, not 3.0.0"
        );
        let report = report(&dir);
        assert!(report["error"].as_str().unwrap().contains("not 3.0.0"));
        assert_eq!(report["exports"], serde_json::json!([]));

        // A tag never ships packs whose version it can't be compared with.
        let manifest = dir.join("BP/manifest.json");
        let mut unreadable: serde_json::Value =
            serde_json::from_slice(&std::fs::read(&manifest).unwrap()).unwrap();
        unreadable["header"]["version"] = "2.0.0-beta".into();
        std::fs::write(&manifest, unreadable.to_string()).unwrap();
        let error = ci(&github("refs/tags/v2.0.0"), ci_args(&config))
            .await
            .unwrap_err();
        assert!(error.to_string().contains("can't be read"), "{error}");

        // A folder with other files stays as it is.
        std::fs::create_dir_all(dir.join("keep")).unwrap();
        std::fs::write(dir.join("keep/notes.txt"), "mine").unwrap();
        let mut args = ci_args(&config);
        args.output = "keep".into();
        assert!(ci(&BTreeMap::new(), args).await.is_err());
        assert_eq!(std::fs::read(dir.join("keep/notes.txt")).unwrap(), b"mine");
        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn exports_made_before_a_failing_one_stay_in_the_report() {
        let dir = fixture("ci-failure");
        let config = dir.join("config.json");
        set_config(
            &dir,
            r#"{ "profiles": { "ci": { "export": [
                { "format": "mcaddon" },
                { "format": "mcworld", "world": "worlds/missing" }
            ] } } }"#,
        );
        let error = ci(&github("refs/heads/main"), ci_args(&config))
            .await
            .unwrap_err();
        assert!(error.to_string().contains("missing"), "{error}");
        let report = report(&dir);
        let exports = report["exports"].as_array().unwrap();
        assert_eq!(exports.len(), 1, "{report}");
        assert_eq!(exports[0]["format"], "mcaddon");
        assert!(dir
            .join("target/ci")
            .join(exports[0]["file"].as_str().unwrap())
            .is_file());
        assert!(report["error"].as_str().unwrap().contains("missing"));
        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn exports_of_a_run_share_a_version_whatever_their_archives_hold() {
        let dir = fixture("ci-versions");
        let config = dir.join("config.json");
        std::fs::remove_dir_all(dir.join("worlds/other")).unwrap();
        for pack in ["BP", "RP"] {
            let path = dir.join(pack).join("manifest.json");
            let source = std::fs::read_to_string(&path).unwrap();
            let source = source.replace("[1, 0, 0]", "[0, 1, 0]");
            std::fs::write(&path, source.replace("[2, 0, 0]", "[0, 1, 0]")).unwrap();
        }
        // The template's own manifest starts at 1.0.0, above these packs, and
        // it packages the project's only world though another export names it.
        set_config(
            &dir,
            r#"{ "profiles": { "ci": { "export": [
                { "format": "mcaddon" },
                { "format": "mcworld", "world": "worlds/demo" },
                { "format": "mctemplate" }
            ] } } }"#,
        );
        ci(&github("refs/heads/main"), ci_args(&config))
            .await
            .unwrap();
        let report = report(&dir);
        let versions = report["exports"]
            .as_array()
            .unwrap()
            .iter()
            .map(|export| export["version"].as_str().unwrap())
            .collect::<Vec<_>>();
        assert_eq!(versions, ["1.0.57"; 3]);
        assert_eq!(report["exports"][2]["world"], "demo");
        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn the_ci_profile_lists_the_exports_and_errors_keep_the_report() {
        let dir = fixture("ci-profile");
        let config = dir.join("config.json");
        set_config(
            &dir,
            r#"{ "profiles": { "ci": { "export": [
                { "format": "mcpack" },
                { "format": "mcworld", "world": "worlds/demo" }
            ] } } }"#,
        );
        ci(&github("refs/heads/main"), ci_args(&config))
            .await
            .unwrap();
        let exports = report(&dir)["exports"].clone();
        let exports = exports.as_array().unwrap();
        assert_eq!(exports.len(), 3, "{exports:?}");
        for export in exports {
            assert_eq!(export["version"], "2.0.57");
            let file = export["file"].as_str().unwrap();
            assert!(dir.join("target/ci").join(file).is_file());
        }
        assert_eq!(exports[2]["world"], "demo");
        // A world to test keeps what Salp needs when it comes back; a released
        // one doesn't, and Minecraft would import it from a pack archive.
        let receipts = |exports: &serde_json::Value| {
            exports
                .as_array()
                .unwrap()
                .iter()
                .map(|export| {
                    let file = dir.join("target/ci").join(export["file"].as_str().unwrap());
                    salp_export::extract_zip_entries(&std::fs::read(file).unwrap())
                        .unwrap()
                        .iter()
                        .any(|(path, _)| path == "salp-export.json")
                })
                .collect::<Vec<_>>()
        };
        assert_eq!(receipts(&report(&dir)["exports"]), [false, false, true]);
        // Every build of a world imports as a new one, so its title says which.
        let title = |exports: &serde_json::Value| {
            let file = exports[2]["file"].as_str().unwrap();
            let archive = std::fs::read(dir.join("target/ci").join(file)).unwrap();
            let files = salp_export::extract_zip_entries(&archive).unwrap();
            let title = files.iter().find(|(path, _)| path == "levelname.txt");
            String::from_utf8(title.unwrap().1.clone()).unwrap()
        };
        assert_eq!(title(&report(&dir)["exports"]), "Demo World [main #57]\n");
        ci(&github("refs/tags/nightly"), ci_args(&config))
            .await
            .unwrap();
        assert_eq!(receipts(&report(&dir)["exports"]), [false, false, false]);

        // The check's findings are reported, and nothing is exported.
        std::fs::write(dir.join("BP/entities/cow.json"), "{ not json").unwrap();
        let mut args = ci_args(&config);
        args.no_check = false;
        let error = ci(&BTreeMap::new(), args).await.unwrap_err();
        assert!(error.to_string().contains("check found"), "{error}");
        let report = report(&dir);
        assert_eq!(report["check"]["passed"], false);
        assert_eq!(report["check"]["diagnostics"][0]["severity"], "error");
        assert_eq!(report["exports"], serde_json::json!([]));
        assert_eq!(report["error"], serde_json::Value::Null);
        let _ = std::fs::remove_dir_all(dir);
    }
}
