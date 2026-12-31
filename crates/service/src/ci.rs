//! CI runs: what `salp ci` and the app's local run share. A run checks the
//! project, makes a profile's exports in one folder and reports both there as
//! [`REPORT`] and [`SUMMARY`].

use std::fmt::Write as _;
use std::io::Write as _;
use std::path::Path;

use camino::{Utf8Path, Utf8PathBuf};
use salp_protocol::{
    CiChanges, CiCheck, CiEvent, CiExport, CiReport, CiRequest, CiVisuals, ExportChannel,
    ExportFormat, ExportRequest, HostError, LintReport, LintRunRequest, LintSeverity,
};
use sha2::{Digest, Sha256};

use crate::build::{build_exports, publish_archives, ExportPlan};
use crate::error;
use crate::host::{Host, ProjectAdmit};
use crate::Service;

/// The machine-readable report. It also marks a folder as written by a CI run.
pub const REPORT: &str = "salp-ci.json";
/// The report as Markdown.
pub(crate) const SUMMARY: &str = "summary.md";
/// What changed files look like before and after, when there are any.
pub const VISUALS: &str = "salp-visuals.json";
/// The report while a run is going.
const INCOMPLETE: &[u8] = br#"{ "version": 1, "incomplete": true }"#;
/// Where runs write, relative to the project, unless told otherwise.
pub const FOLDER: &str = "target/ci";
/// Findings listed in the summary; GitHub shows ten annotations per step.
const SUMMARY_FINDINGS: usize = 50;
/// Kinds of changed files the summary lists.
const SUMMARY_KINDS: usize = 12;

/// Run `salp ci` as it runs on a computer: saved files only, with the UUIDs and
/// versions of the manifests.
pub(crate) async fn run<H: Host>(
    service: &Service<H>,
    request: CiRequest,
) -> Result<CiReport, HostError> {
    let host = &service.host;
    let profile = request
        .profile
        .unwrap_or_else(|| salp_project_config::CI_PROFILE.to_owned());
    let root = Utf8PathBuf::from(&request.root_path);
    let fs = host.admit_project(&request.root_path)?.source_fs;
    let source = fs
        .read(Utf8Path::new("config.json"))
        .await
        .map_err(error::fs)?;
    let config = salp_project_config::parse_project_config(&String::from_utf8_lossy(&source))
        .map_err(|failure| error::host(salp_project::host_error_from_config(failure)))?;
    // A misspelled profile fails before the checks run.
    config.profile(&profile).map_err(error::invalid)?;
    let folder = root.join(FOLDER);
    let claimed = folder.clone();
    host.spawn_blocking(move || claim(claimed.as_std_path()).map_err(error::invalid))
        .await?;

    let findings = crate::lint::run(service, LintRunRequest::new(root.as_str()), false).await?;
    let mut report = CiReport {
        version: 1,
        project: config.name.clone(),
        profile: profile.clone(),
        event: CiEvent::Local,
        channel: None,
        check: Some(check(findings, false)),
        exports: Vec::new(),
        changes: None,
        error: None,
    };
    if report.check.as_ref().is_some_and(|check| check.errors == 0) {
        let made = release(
            host,
            &root,
            &folder,
            &config.name,
            profile,
            &mut report.exports,
        );
        report.error = made.await.err().map(|error| error.message);
    }
    let written = report.clone();
    host.spawn_blocking(move || {
        write(folder.as_std_path(), &written)
            .map(drop)
            .map_err(error::internal)
    })
    .await?;
    Ok(report)
}

/// Make every export of `profile` as a release. Those before a failure stay.
async fn release<H: Host>(
    host: &H,
    root: &Utf8Path,
    folder: &Utf8Path,
    project: &str,
    profile: String,
    made: &mut Vec<CiExport>,
) -> Result<(), HostError> {
    let request = ExportRequest {
        path: root.to_string(),
        config_path: None,
        profile: Some(profile),
        mode: None,
        format: None,
        packs: None,
        world_path: None,
        channel: Some(ExportChannel::Off),
        for_device: false,
        min_version: None,
        item: None,
        label: None,
        strict: None,
        session_id: None,
        export_ledger: None,
    };
    let build = build_exports(host, &request).await?;
    for index in 0..build.plans.len() {
        let plan = &build.plans[index];
        let world = match plan.format.is_world() && plan.world_path.is_none() {
            true => Some(only_world(host, root).await?),
            false => None,
        };
        let export = build.package(index, world).await?;
        let version = export.version(None);
        let world = export.world_name.clone();
        let name = export_name(project, &build.plans, index);
        let mcpack = plan.format == ExportFormat::Mcpack;
        let destination = match mcpack && name != project {
            true => folder.join(&name),
            false => folder.to_owned(),
        };
        let archives = publish_archives(export, None, true)?
            .into_iter()
            .map(|(own, bytes)| match mcpack || plan.file_name.is_some() {
                true => (own, bytes),
                false => (default_archive_name(&name, plan, version), bytes),
            })
            .collect::<Vec<_>>();
        let folder = folder.to_owned();
        let format = plan.format;
        let taken = made
            .iter()
            .map(|export| export.file.clone())
            .collect::<Vec<_>>();
        let written = host
            .spawn_blocking(move || {
                archives
                    .into_iter()
                    .map(|(name, bytes)| {
                        let path = destination.join(name);
                        let file = path.strip_prefix(&folder).unwrap_or(&path);
                        let file = salp_fs::normalize_slashes(file.as_str());
                        if taken.contains(&file) {
                            return Err(error::invalid(format!(
                                "two exports would both write `{file}`; give each its own `fileName`"
                            )));
                        }
                        std::fs::create_dir_all(&destination)
                            .and_then(|()| std::fs::write(&path, &bytes))
                            .map_err(error::internal)?;
                        Ok(exported(format, world.clone(), file, version, &bytes))
                    })
                    .collect::<Result<Vec<_>, _>>()
            })
            .await?;
        made.extend(written);
    }
    Ok(())
}

/// The project's world, for exports that name none.
async fn only_world<H: Host>(host: &H, root: &Utf8Path) -> Result<String, HostError> {
    let root = root.to_owned();
    host.spawn_blocking(move || {
        let worlds =
            salp_world::list_configured_worlds(root.as_std_path(), None).map_err(error::invalid)?;
        match worlds.as_slice() {
            [world] => Ok(world.path.to_string_lossy().into_owned()),
            worlds => Err(error::invalid(format!(
                "the profile exports a world without naming one of the project's {}; set `world` in its export",
                worlds.len()
            ))),
        }
    })
    .await
}

/// What export `index` calls the project: later exports of one format are numbered.
pub fn export_name(project: &str, plans: &[ExportPlan], index: usize) -> String {
    match plans[..index]
        .iter()
        .any(|earlier| earlier.format == plans[index].format)
    {
        true => format!("{project}-{}", index + 1),
        false => project.to_owned(),
    }
}

/// The file name of an export without its own `fileName`, for the name of [`export_name`].
pub fn default_archive_name(name: &str, plan: &ExportPlan, version: Option<[u32; 3]>) -> String {
    crate::archive_name(
        None,
        &crate::ArchiveName {
            project: name,
            world: None,
            pack: None,
            profile: &plan.profile,
            label: plan.label.as_deref(),
            version,
        },
        plan.format.extension(),
    )
}

/// One archive in the report. `file` is relative to the run's folder.
pub fn exported(
    format: ExportFormat,
    world: Option<String>,
    file: String,
    version: Option<[u32; 3]>,
    bytes: &[u8],
) -> CiExport {
    CiExport {
        format,
        world,
        file,
        version: version.map(|[major, minor, patch]| format!("{major}.{minor}.{patch}")),
        bytes: bytes.len() as u64,
        base_bytes: None,
        sha256: sha256(bytes),
    }
}

/// Empty `folder` for a run. Files no run wrote are never deleted.
pub fn claim(folder: &Path) -> Result<(), String> {
    let failed = |error: std::io::Error| format!("cannot write `{}`: {error}", folder.display());
    let unrelated = || {
        format!(
            "`{}` holds files that `salp ci` didn't write",
            folder.display()
        )
    };
    std::fs::create_dir_all(folder).map_err(failed)?;
    if folder.is_symlink() {
        return Err(unrelated());
    }
    let marker = folder.join(REPORT);
    if folder.read_dir().map_err(failed)?.next().is_some() {
        if marker.is_symlink() || !marker.is_file() {
            return Err(unrelated());
        }
        let bytes = std::fs::read(&marker).map_err(failed)?;
        let report = if bytes == INCOMPLETE {
            None
        } else {
            Some(
                serde_json::from_slice::<CiReport>(&bytes)
                    .ok()
                    .filter(|report| report.version == 1)
                    .ok_or_else(unrelated)?,
            )
        };

        // Walk actual entries, never paths supplied by the report. Later
        // .mcpack exports can have their own subdirectories.
        let mut files = Vec::new();
        let mut dirs = vec![folder.to_owned()];
        let mut index = 0;
        while index < dirs.len() {
            for entry in dirs[index].read_dir().map_err(failed)? {
                let entry = entry.map_err(failed)?;
                let kind = entry.file_type().map_err(failed)?;
                let path = entry.path();
                if path == marker {
                    continue;
                }
                let report = report.as_ref().ok_or_else(unrelated)?;
                let relative = path.strip_prefix(folder).expect("entry under output");
                if kind.is_dir()
                    && report.exports.iter().any(|export| {
                        Path::new(&export.file)
                            .parent()
                            .is_some_and(|parent| parent.starts_with(relative))
                    })
                {
                    dirs.push(path);
                    continue;
                }
                if !kind.is_file() || !owns_file(report, folder, relative).map_err(failed)? {
                    return Err(unrelated());
                }
                files.push(path);
            }
            index += 1;
        }
        // Validate the entire tree first. A late arrival must never be
        // swept up by a recursive delete.
        for file in files {
            std::fs::remove_file(file).map_err(failed)?;
        }
        for dir in dirs.into_iter().skip(1).rev() {
            std::fs::remove_dir(dir).map_err(failed)?;
        }
        std::fs::remove_file(&marker).map_err(failed)?;
    }
    std::fs::File::create_new(marker)
        .and_then(|mut file| file.write_all(INCOMPLETE))
        .map_err(failed)
}

/// Whether the run of `report` wrote the file at `relative` and nobody changed it since.
fn owns_file(report: &CiReport, folder: &Path, relative: &Path) -> std::io::Result<bool> {
    let path = folder.join(relative);
    if relative == Path::new(SUMMARY) {
        return Ok(std::fs::read(path)? == summary(report).as_bytes());
    }
    if relative == Path::new(VISUALS) {
        let visuals = serde_json::from_slice::<CiVisuals>(&std::fs::read(path)?);
        return Ok(report.changes.is_some() && visuals.is_ok());
    }
    let Some(export) = report
        .exports
        .iter()
        .find(|export| Path::new(&export.file) == relative)
    else {
        return Ok(false);
    };
    if std::fs::metadata(&path)?.len() != export.bytes {
        return Ok(false);
    }
    Ok(sha256(&std::fs::read(path)?) == export.sha256)
}

fn sha256(bytes: &[u8]) -> String {
    Sha256::digest(bytes)
        .iter()
        .fold(String::new(), |mut hex, byte| {
            let _ = write!(hex, "{byte:02x}");
            hex
        })
}

/// Write `report` into a claimed folder. Returns its summary.
pub fn write(folder: &Path, report: &CiReport) -> std::io::Result<String> {
    std::fs::write(folder.join(REPORT), serde_json::to_vec_pretty(report)?)?;
    let summary = summary(report);
    std::fs::write(folder.join(SUMMARY), &summary)?;
    Ok(summary)
}

pub fn check(report: LintReport, deny_warnings: bool) -> CiCheck {
    let mut diagnostics = report.diagnostics;
    diagnostics.sort_by_key(|diagnostic| match diagnostic.severity {
        LintSeverity::Error => 0,
        LintSeverity::Warning => 1,
        LintSeverity::Info | LintSeverity::Hint => 2,
    });
    CiCheck {
        passed: report.errors == 0 && !(deny_warnings && report.warnings > 0),
        deny_warnings,
        errors: report.errors,
        warnings: report.warnings,
        files_checked: report.files_checked,
        diagnostics,
    }
}

pub fn check_counts(check: &CiCheck) -> String {
    format!(
        "{} error(s), {} warning(s) in {} file(s)",
        check.errors, check.warnings, check.files_checked
    )
}

/// The job summary. Annotations are capped per step, so findings repeat here.
pub fn summary(report: &CiReport) -> String {
    let mut out = format!("## {}\n\n", cell(&report.project));
    if let Some(check) = &report.check {
        findings(check, &mut out);
    }
    if let Some(error) = &report.error {
        let _ = writeln!(out, "❌ Export failed: {}\n", cell(error));
    }
    if !report.exports.is_empty() {
        out.push_str("| Export | Version | Size |\n| --- | --- | --- |\n");
        for export in &report.exports {
            let delta = export.base_bytes.map_or(String::new(), |base| {
                format!(" ({})", delta(base, export.bytes))
            });
            let _ = writeln!(
                out,
                "| {} | {} | {}{delta} |",
                cell(&export.file),
                export.version.as_deref().unwrap_or("–"),
                size(export.bytes)
            );
        }
        out.push('\n');
    }
    if let Some(changes) = &report.changes {
        changed(changes, &mut out);
    }
    if let Some(command) = reproduction(report) {
        let _ = writeln!(
            out,
            "To see this on your computer, run `{command}` in the project's folder.\n"
        );
    }
    out
}

/// The command that repeats a failed run elsewhere. Profiles are configuration
/// keys, so one that a shell would read differently gets no command.
fn reproduction(report: &CiReport) -> Option<String> {
    let denied = report
        .check
        .as_ref()
        .is_some_and(|check| !check.passed && check.errors == 0);
    let failed = report.error.is_some() || report.check.as_ref().is_some_and(|check| !check.passed);
    if !failed || report.event == CiEvent::Local {
        return None;
    }
    let mut command = "salp ci".to_owned();
    if report.profile != salp_project_config::CI_PROFILE {
        let plain = |c: char| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.');
        if !report.profile.chars().all(plain) || report.profile.starts_with('-') {
            return None;
        }
        let _ = write!(command, " --profile {}", report.profile);
    }
    if denied {
        command.push_str(" --deny-warnings");
    }
    Some(command)
}

fn findings(check: &CiCheck, out: &mut String) {
    let status = if check.passed {
        "✅ Check passed"
    } else {
        "❌ Check failed"
    };
    let denied = if check.deny_warnings && !check.passed && check.errors == 0 {
        "; warnings are denied"
    } else {
        ""
    };
    let _ = writeln!(out, "{status}: {}{denied}.\n", check_counts(check));
    if check.diagnostics.is_empty() {
        return;
    }
    out.push_str("| | Location | Message | Rule |\n| --- | --- | --- | --- |\n");
    for diagnostic in check.diagnostics.iter().take(SUMMARY_FINDINGS) {
        let icon = match diagnostic.severity {
            LintSeverity::Error => "❌",
            LintSeverity::Warning => "⚠️",
            LintSeverity::Info | LintSeverity::Hint => "ℹ️",
        };
        let location = match (&diagnostic.path, diagnostic.range) {
            (Some(path), Some(range)) => format!("{path}:{}", range.start.line + 1),
            (Some(path), None) => path.clone(),
            (None, _) => String::new(),
        };
        let _ = writeln!(
            out,
            "| {icon} | {} | {} | {} |",
            cell(&location),
            cell(&diagnostic.message),
            cell(&diagnostic.rule)
        );
    }
    if let Some(more @ 1..) = check.diagnostics.len().checked_sub(SUMMARY_FINDINGS) {
        let _ = writeln!(out, "\n…and {more} more. `salp check` lists them all.");
    }
    out.push('\n');
}

fn changed(changes: &CiChanges, out: &mut String) {
    let base = &changes.base[..changes.base.len().min(7)];
    if changes.kinds.is_empty() {
        let _ = writeln!(out, "No Minecraft files changed since {base}.\n");
        return;
    }
    let _ = writeln!(
        out,
        "| Changed since {base} | Added | Modified | Removed |\n| --- | --- | --- | --- |"
    );
    for change in changes.kinds.iter().take(SUMMARY_KINDS) {
        let _ = writeln!(
            out,
            "| {} | {} | {} | {} |",
            cell(&change.kind),
            change.added,
            change.modified,
            change.removed
        );
    }
    if let Some(more @ 1..) = changes.kinds.len().checked_sub(SUMMARY_KINDS) {
        let _ = writeln!(out, "\n…and {more} more kinds of files.");
    }
    out.push('\n');
}

pub fn size(bytes: u64) -> String {
    match bytes {
        0..1024 => format!("{bytes} B"),
        1024..1_048_576 => format!("{:.1} KiB", bytes as f64 / 1024.0),
        _ => format!("{:.1} MiB", bytes as f64 / 1_048_576.0),
    }
}

fn delta(base: u64, bytes: u64) -> String {
    match bytes.cmp(&base) {
        std::cmp::Ordering::Equal => "same size".into(),
        std::cmp::Ordering::Greater => format!("+{}", size(bytes - base)),
        std::cmp::Ordering::Less => format!("−{}", size(base - bytes)),
    }
}

/// Text from the project inside a Markdown table: no markup and no mentions.
fn cell(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    for c in text.chars() {
        match c {
            '\r' | '\n' => out.push(' '),
            '<' => out.push_str("&lt;"),
            '&' => out.push_str("&amp;"),
            '@' => out.push_str("&#64;"),
            '\\' | '|' | '`' | '*' | '_' | '[' | ']' | '~' | '#' => {
                out.push('\\');
                out.push(c);
            }
            _ => out.push(c),
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use salp_protocol::{CiChange, LintCategory, LintDiagnostic};

    use super::*;
    use crate::test_support::NativeHost;

    fn report(event: CiEvent, check: Option<CiCheck>) -> CiReport {
        CiReport {
            version: 1,
            project: "Blocks".into(),
            profile: "ci".into(),
            event,
            channel: None,
            check,
            exports: Vec::new(),
            changes: None,
            error: None,
        }
    }

    #[test]
    fn summaries_list_findings_beyond_the_annotation_limit_as_plain_text() {
        let finding = LintDiagnostic {
            rule: "std/json".into(),
            category: LintCategory::Language,
            severity: LintSeverity::Error,
            path: Some("BP/a.json".into()),
            message: "a | <b>\n@ada".into(),
            help: None,
            range: None,
            fixes: Vec::new(),
        };
        let findings = LintReport {
            diagnostics: vec![finding; 60],
            errors: 60,
            files_checked: 3,
            ..LintReport::default()
        };
        let pull = CiEvent::PullRequest { number: 1 };
        let summary = summary(&report(pull, Some(check(findings, false))));
        assert!(summary.contains("❌ Check failed: 60 error(s), 0 warning(s) in 3 file(s)."));
        assert_eq!(summary.matches("| ❌ |").count(), SUMMARY_FINDINGS);
        assert!(summary.contains("…and 10 more."));
        assert!(summary.contains("a \\| &lt;b> &#64;ada"));
        assert!(summary.contains("run `salp ci` in the project's folder"));
    }

    #[test]
    fn failed_runs_name_the_command_that_repeats_them() {
        let warned = LintReport {
            warnings: 1,
            ..LintReport::default()
        };
        let mut failed = report(CiEvent::Custom, Some(check(warned, true)));
        failed.profile = "beta".into();
        assert_eq!(
            reproduction(&failed).unwrap(),
            "salp ci --profile beta --deny-warnings"
        );
        failed.profile = "a; rm".into();
        assert_eq!(reproduction(&failed), None);
        assert_eq!(reproduction(&report(CiEvent::Custom, None)), None);
    }

    #[test]
    fn summaries_show_changes_and_sizes_against_the_base() {
        let mut report = report(CiEvent::Local, None);
        let mut export = exported(
            ExportFormat::Mcaddon,
            None,
            "a.mcaddon".into(),
            Some([1, 2, 3]),
            &[0; 2048],
        );
        export.base_bytes = Some(1024);
        report.exports.push(export);
        report.changes = Some(CiChanges {
            base: "0123456789".into(),
            kinds: vec![CiChange {
                kind: "Entities".into(),
                added: 2,
                modified: 1,
                removed: 0,
            }],
        });
        let text = summary(&report);
        assert!(text.contains("| a.mcaddon | 1.2.3 | 2.0 KiB (+1.0 KiB) |"));
        assert!(text.contains("| Changed since 0123456 | Added"));
        assert!(text.contains("| Entities | 2 | 1 | 0 |"));
        assert_eq!(delta(2048, 1024), "−1.0 KiB");
    }

    #[tokio::test]
    async fn local_runs_write_the_exports_and_report_of_a_release() {
        let dir = tempfile::tempdir().unwrap();
        let write = |path: &str, text: &str| {
            let path = dir.path().join(path);
            std::fs::create_dir_all(path.parent().unwrap()).unwrap();
            std::fs::write(path, text).unwrap();
        };
        write(
            "config.json",
            r#"{"name":"demo","namespace":"demo","targetVersion":"1.21.44","packs":{"behaviorPack":"BP"},"salp":{"profiles":{"ci":{"export":[{"format":"mcaddon"},{"format":"mcaddon"}]}}}}"#,
        );
        write(
            "BP/manifest.json",
            r#"{"format_version":2,"header":{"name":"BP","description":"BP","uuid":"11111111-1111-4111-8111-111111111111","version":[1,2,0],"min_engine_version":[1,21,0]},"modules":[{"type":"data","uuid":"aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa","version":[1,2,0]}]}"#,
        );
        let service = Service::new(NativeHost::new());
        let run = async || {
            use salp_protocol::{LintRequest, LintResponse, Request, Response};

            let request = LintRequest::Ci(CiRequest {
                root_path: dir.path().to_string_lossy().into_owned(),
                profile: None,
            });
            let Response::Lint(LintResponse::Ci(report)) =
                service.handle(Request::Lint(request)).await?
            else {
                panic!("expected CI report")
            };
            Ok::<_, HostError>(report)
        };
        let report = run().await.unwrap();
        let check = report.check.as_ref().unwrap();
        assert_eq!(check.errors, 0, "{:?}", check.diagnostics);
        assert_eq!(report.error, None);
        assert_eq!(report.event, CiEvent::Local);
        let files = report.exports.iter().map(|export| export.file.as_str());
        assert_eq!(
            files.collect::<Vec<_>>(),
            ["demo-v1_2_0.mcaddon", "demo-2-v1_2_0.mcaddon"]
        );
        let folder = dir.path().join(FOLDER);
        assert!(folder.join("demo-v1_2_0.mcaddon").is_file());
        assert!(folder.join(SUMMARY).is_file());
        let saved: CiReport =
            serde_json::from_slice(&std::fs::read(folder.join(REPORT)).unwrap()).unwrap();
        assert_eq!(saved.exports.len(), 2);

        // Errors block the exports, and the last run's files are gone.
        write("BP/entities/cow.json", "{ not json");
        let report = run().await.unwrap();
        assert!(!report.check.unwrap().passed);
        assert!(report.exports.is_empty());
        assert!(!folder.join("demo-v1_2_0.mcaddon").exists());

        // A folder of somebody else's files is left alone.
        std::fs::remove_file(folder.join(REPORT)).unwrap();
        let error = run().await.unwrap_err();
        assert!(error.message.contains("didn't write"), "{error}");
        assert!(folder.join(SUMMARY).exists());
    }
}
