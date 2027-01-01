//! Source formatting without running a build or language server.

use std::collections::BTreeSet;
use std::fs::FileType;

use camino::{Utf8Path, Utf8PathBuf};
use miette::{IntoDiagnostic, Result};
use rayon::prelude::*;
use salp_fs::{project_child, project_path, FsError, ProjectFs, ProjectFsExt};
use salp_json::Indent;
use serde::Serialize;

use super::{project_root, report, ui, ProjectRoot};

pub struct FormatArgs {
    pub config: String,
    pub paths: Vec<String>,
    pub check: bool,
    pub json: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct FormatReport {
    check: bool,
    files_checked: usize,
    changed_files: Vec<String>,
}

pub async fn run(args: FormatArgs) -> Result<()> {
    let project = project_root(&args.config)?;
    let config = match project.fs.read_to_string(&project.config_file).await {
        Ok(source) => Some(source),
        Err(FsError::NotFound { .. }) => None,
        Err(error) => return Err(error).into_diagnostic(),
    };
    let indent = config
        .as_deref()
        .map(salp_project_config::parse_indent)
        .transpose()
        .map_err(miette::Report::new)?
        .unwrap_or_default();
    let packs = config
        .as_deref()
        .and_then(|s| salp_project_config::parse_project_config(s).ok())
        .map(|config| salp_bedrock::bedrock_pack_roots(&config))
        .unwrap_or_default();
    let mut excluded = super::watch::exclusions_from_config(config.as_deref());
    // Explicitly selected aliases resolve to their destination. Exclude those
    // destinations too when a configured output directory is itself a link.
    let canonical =
        futures_util::future::join_all(excluded.iter().map(|root| project.fs.canonicalize(root)))
            .await;
    excluded.extend(canonical.into_iter().flatten());
    let roots = if args.paths.is_empty() {
        vec![Utf8PathBuf::new()]
    } else {
        args.paths
            .iter()
            .map(|path| selected_path(&project, path))
            .collect::<Result<Vec<_>>>()?
    };
    let mut files = BTreeSet::new();
    let is_source = |path: &Utf8Path| {
        !path.components().any(|component| {
            matches!(
                component.as_str(),
                ".git" | "node_modules" | ".pnpm" | "target"
            )
        }) && salp_service::is_relevant(
            project.path.join(path).as_std_path(),
            project.path.as_std_path(),
            &excluded,
        )
    };
    for path in roots {
        if !is_source(&path) {
            continue;
        }
        let full = project.path.join(&path);
        let kind = if path.as_str().is_empty() {
            // The selected project root may itself be a directory symlink.
            std::fs::metadata(&full)
        } else {
            std::fs::symlink_metadata(&full)
        }
        .into_diagnostic()?
        .file_type();
        let mut found = vec![(path, kind)];
        while let Some((path, kind)) = found.pop() {
            // A discovered symlink can escape the project, alias generated
            // output, or cycle back to an ancestor. Only explicitly selected
            // paths follow links, after selected_path has checked their
            // canonical destination.
            if kind.is_symlink() || !is_source(&path) {
                continue;
            }
            if kind.is_dir() {
                found.extend(children(&project, &path)?);
            } else if matches!(
                salp_analysis::Language::detect(path.as_str(), ""),
                salp_analysis::Language::Json
                    | salp_analysis::Language::Script
                    | salp_analysis::Language::Mcfunction
            ) {
                files.insert(path);
            }
        }
    }
    let mut edits = Vec::new();
    let mut result = FormatReport {
        check: args.check,
        files_checked: files.len(),
        changed_files: Vec::new(),
    };
    let files: Vec<_> = files.into_iter().collect();
    let formatted: Vec<_> = files
        .par_iter()
        .map(|path| format_file(&project, path, indent, &packs))
        .collect();
    // Every file is read and valid before the first is written.
    for (path, formatted) in files.iter().zip(formatted) {
        if let Some(contents) = formatted? {
            result.changed_files.push(path.to_string());
            edits.push((path.as_path(), contents));
        }
    }
    if !args.check {
        let writes: Vec<_> = edits
            .iter()
            .map(|(path, contents)| (*path, contents.as_bytes()))
            .collect();
        for written in project.fs.write_batch(&writes).await.into_diagnostic()? {
            written.into_diagnostic()?;
        }
    }
    let failed = args.check && !result.changed_files.is_empty();
    if args.json {
        report::outcome("fmt", !failed, &result)?;
    } else {
        for path in &result.changed_files {
            println!(
                "{} {}",
                if args.check {
                    "Would format"
                } else {
                    "Formatted"
                },
                ui::path(path)
            );
        }
        if !failed {
            println!(
                "{} {} files checked",
                ui::success("Format complete:"),
                result.files_checked
            );
        }
    }
    if failed {
        let message = format!("{} file(s) need formatting", result.changed_files.len());
        if args.json {
            return Err(report::ReportedFailure(message).into());
        }
        miette::bail!("{message}");
    }
    Ok(())
}

/// What is in the folder `path`, without following links.
fn children(project: &ProjectRoot, path: &Utf8Path) -> Result<Vec<(Utf8PathBuf, FileType)>> {
    let failed = |error| FsError::from_io(path.to_owned(), "read directory", error);
    let mut children = Vec::new();
    for entry in std::fs::read_dir(project.path.join(path))
        .map_err(failed)
        .into_diagnostic()?
    {
        let entry = entry.map_err(failed).into_diagnostic()?;
        let kind = entry.file_type().map_err(failed).into_diagnostic()?;
        let name = entry.file_name().into_string().map_err(|name| {
            miette::miette!(
                "`{}` is not valid UTF-8",
                path.as_std_path().join(name).display()
            )
        })?;
        children.push((project_child(path, &name), kind));
    }
    Ok(children)
}

/// The formatted text of a file, or nothing if it is formatted already.
fn format_file(
    project: &ProjectRoot,
    path: &Utf8Path,
    indent: Indent,
    packs: &salp_bedrock_catalog::PackRoots,
) -> Result<Option<String>> {
    let bytes = std::fs::read(project.path.join(path))
        .map_err(|error| FsError::from_io(path.to_owned(), "read", error))
        .into_diagnostic()?;
    let source = String::from_utf8(bytes)
        .map_err(|error| FsError::InvalidUtf8 {
            path: path.to_owned(),
            source: error.utf8_error(),
        })
        .into_diagnostic()?;
    let formatted =
        salp_analysis::format_source(&packs.classification_path(path.as_str()), &source, indent)
            .map_err(|error| {
                miette::Report::new(error).wrap_err(format!("cannot format `{path}`"))
            })?;
    Ok(formatted.filter(|formatted| *formatted != source))
}

fn selected_path(project: &ProjectRoot, path: &str) -> Result<Utf8PathBuf> {
    let cwd = std::env::current_dir().into_diagnostic()?;
    let candidate = cwd.join(path);
    let candidate = if candidate.exists() {
        candidate
    } else {
        project.path.as_std_path().join(path)
    };
    let absolute = candidate.canonicalize().into_diagnostic()?;
    let root = project
        .path
        .as_std_path()
        .canonicalize()
        .into_diagnostic()?;
    let relative = absolute
        .strip_prefix(root)
        .map_err(|_| miette::miette!("`{path}` is outside the project"))?;
    Utf8PathBuf::from_path_buf(relative.to_owned())
        .map(project_path)
        .map_err(|_| miette::miette!("`{path}` is not valid UTF-8"))
}
