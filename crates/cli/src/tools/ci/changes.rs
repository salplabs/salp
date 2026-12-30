//! What a run's project changed since its base commit: the files by what they
//! are in Minecraft, how they look, and the sizes of the same exports.
//!
//! Names of files and commits come from the pull request, so Git only takes
//! them as data: no external diff tools, and revisions never as options.

use salp_syntax::CollectSorted as _;
use std::collections::BTreeMap;
use std::ffi::OsStr;
use std::path::Path;
use std::process::Command;

use miette::{IntoDiagnostic, Result};
use salp_bedrock_catalog::{BedrockCatalog, PackRoots};
use salp_project_config::{parse_project_config, ProjectConfig};
use salp_protocol::{CiChange, CiChanges, CiReport};

use super::super::export::{self, Versions};
use super::super::{project_root, ui, ProjectRoot};
use super::{export_args, visuals, Base, CiArgs, Context};

/// Larger files are classified by their path alone.
const MAX_READ: u64 = 4 * 1024 * 1024;

/// Add the changes since `base` to `report`, and the base's sizes if it builds.
/// How they look goes to a file of its own in `folder`.
pub(super) async fn compare(
    args: &CiArgs,
    context: &Context,
    base: &Base,
    project: &ProjectRoot,
    folder: &Path,
    report: &mut CiReport,
) -> Result<()> {
    let root = project.path.as_std_path();
    let commit = resolve(root, base)?;
    let source = std::fs::read_to_string(root.join(&project.config_file)).into_diagnostic()?;
    let config = parse_project_config(&source).map_err(miette::Report::new)?;
    let files = changed_files(root, &commit, base)?;
    report.changes = Some(CiChanges {
        base: commit.clone(),
        kinds: count(root, &config, project.config_file.as_str(), &files)?,
    });
    let visible = visuals::any(&config, &files);
    if report.exports.is_empty() && !visible {
        return Ok(());
    }
    let before = match BaseProject::extract(project, &commit) {
        Ok(before) => before,
        Err(error) => {
            eprintln!("{} {error}", ui::label("No files of the base:"));
            return Ok(());
        }
    };
    if visible {
        if let Err(error) = visuals::write(project, &config, &before.root, &files, folder).await {
            eprintln!("{} {error}", ui::label("No visual comparison:"));
        }
    }
    if !report.exports.is_empty() {
        if let Err(error) = base_sizes(args, context, &before.root, report).await {
            eprintln!("{} {error}", ui::label("No sizes of the base:"));
        }
    }
    Ok(())
}

fn resolve(root: &Path, base: &Base) -> Result<String> {
    let commit = |revision: &str| {
        let revision = format!("{revision}^{{commit}}");
        git(
            root,
            [
                "rev-parse",
                "--verify",
                "--quiet",
                "--end-of-options",
                &revision,
            ],
        )
        .map(|output| line(&output))
    };
    match base {
        Base::Named(revision) => {
            let named = commit(revision).map_err(|_| {
                miette::miette!(
                    help = "Fetch it first, or pass another branch, tag or commit.",
                    "Git doesn't know the commit `{revision}`"
                )
            })?;
            git(root, ["merge-base", &named, "HEAD"])
                .map(|output| line(&output))
                .map_err(|_| miette::miette!("`{revision}` and HEAD have no common commit here"))
        }
        Base::PullRequest { merge } => {
            let help =
                "Check out the pull request's merge commit with `fetch-depth: 2` to compare with its base.";
            if commit("HEAD")? != *merge {
                miette::bail!(
                    help = help,
                    "the checkout isn't the pull request's merge commit"
                );
            }
            let parents = line(&git(root, ["rev-list", "--parents", "-n", "1", "HEAD"])?);
            match parents.split(' ').collect::<Vec<_>>().as_slice() {
                [_, base, _] => Ok((*base).to_owned()),
                _ => Err(miette::miette!(
                    help = help,
                    "the base commit isn't in this checkout"
                )),
            }
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum Change {
    Added,
    Modified,
    Removed,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) struct ChangedFile {
    pub change: Change,
    pub path: String,
    /// Where a moved file was in the base commit.
    pub moved_from: Option<String>,
}

impl ChangedFile {
    fn new(change: Change, path: String) -> Self {
        Self {
            change,
            path,
            moved_from: None,
        }
    }
}

/// Files of the project that differ from `commit`, relative to the project.
fn changed_files(root: &Path, commit: &str, base: &Base) -> Result<Vec<ChangedFile>> {
    let mut args = vec![
        "diff",
        "--name-status",
        "-z",
        "--find-renames",
        "--relative",
        "--no-ext-diff",
        "--no-textconv",
        "--ignore-submodules",
        commit,
    ];
    // On a computer, files that aren't committed yet count too.
    let working_tree = matches!(base, Base::Named(_));
    if !working_tree {
        args.push("HEAD");
    }
    args.push("--");
    let mut files = parse_changes(&git(root, args)?);
    if working_tree {
        let untracked = git(root, ["ls-files", "--others", "--exclude-standard", "-z"])?;
        files.extend(fields(&untracked).map(|path| ChangedFile::new(Change::Added, path)));
    }
    Ok(files)
}

/// `git diff --name-status -z`: a status and its path, or two paths for renames.
fn parse_changes(output: &[u8]) -> Vec<ChangedFile> {
    let mut fields = fields(output);
    let mut files = Vec::new();
    while let (Some(status), Some(path)) = (fields.next(), fields.next()) {
        files.push(match status.as_bytes().first() {
            Some(b'A') => ChangedFile::new(Change::Added, path),
            Some(b'D') => ChangedFile::new(Change::Removed, path),
            // A moved file is still the same entity or texture.
            Some(b'R') => ChangedFile {
                change: Change::Modified,
                path: fields.next().unwrap_or_else(|| path.clone()),
                moved_from: Some(path),
            },
            Some(b'C') => ChangedFile::new(Change::Added, fields.next().unwrap_or(path)),
            _ => ChangedFile::new(Change::Modified, path),
        });
    }
    files
}

fn fields(output: &[u8]) -> impl Iterator<Item = String> + '_ {
    output
        .split(|byte| *byte == 0)
        .filter(|field| !field.is_empty())
        .map(|field| String::from_utf8_lossy(field).into_owned())
}

pub(super) fn pack_roots(config: &ProjectConfig) -> PackRoots {
    let pack = |id: &str| config.packs.get(id).map(ToString::to_string);
    PackRoots {
        behavior_pack: pack("behaviorPack"),
        resource_pack: pack("resourcePack"),
        skin_pack: pack("skinPack"),
        world_template: pack("worldTemplate"),
    }
}

pub(super) fn in_pack(config: &ProjectConfig, path: &str) -> bool {
    config
        .packs
        .values()
        .any(|root| salp_project_config::strip_pack_root(path, root).is_some())
}

fn count(
    root: &Path,
    config: &ProjectConfig,
    config_file: &str,
    files: &[ChangedFile],
) -> Result<Vec<CiChange>> {
    let catalog = BedrockCatalog::bundled().map_err(|error| miette::miette!("{error}"))?;
    let categories = catalog
        .file_feature_views()
        .map(|(kind, view)| (kind, view.category.as_str()))
        .into_map();
    let roots = pack_roots(config);
    let mut kinds = BTreeMap::<&str, CiChange>::new();
    for ChangedFile { change, path, .. } in files {
        let kind = if path == config_file {
            "Project configuration"
        } else if in_pack(config, path) {
            let content = || {
                let file = root.join(path);
                let metadata = file.symlink_metadata().ok()?;
                if !metadata.is_file() || metadata.len() > MAX_READ {
                    return None;
                }
                let text = std::fs::read_to_string(file).ok()?;
                Some(salp_json::JsonDocument::parse(text))
            };
            catalog
                .classify_with_content(catalog.classify_pack_path(path, &roots), content)
                .and_then(|id| categories.get(id).copied())
                .unwrap_or("Other pack files")
        } else if path.starts_with("worlds/") {
            "World files"
        } else if path.starts_with("salp/") {
            "Salp extensions and files"
        } else {
            // Documentation, tooling and the like don't change the game.
            continue;
        };
        let entry = kinds.entry(kind).or_insert_with(|| CiChange {
            kind: kind.to_owned(),
            ..CiChange::default()
        });
        match change {
            Change::Added => entry.added += 1,
            Change::Modified => entry.modified += 1,
            Change::Removed => entry.removed += 1,
        }
    }
    let mut kinds = kinds.into_values().collect::<Vec<_>>();
    kinds.sort_by_key(|kind| std::cmp::Reverse(kind.added + kind.modified + kind.removed));
    Ok(kinds)
}

/// The project as it is in the base commit, until this is dropped.
struct BaseProject {
    root: ProjectRoot,
    _folder: tempfile::TempDir,
}

impl BaseProject {
    fn extract(project: &ProjectRoot, commit: &str) -> Result<Self> {
        let root = project.path.as_std_path();
        // Git archives only the folder that it runs in.
        let archive = git(root, ["archive", "--format=zip", commit])
            .map_err(|_| miette::miette!("the project isn't in the base commit"))?;
        let files = salp_export::extract_zip_entries(&archive)
            .map_err(|error| miette::miette!("the base commit can't be read: {error}"))?;
        let folder = tempfile::tempdir().into_diagnostic()?;
        for (path, bytes) in files {
            let path = folder.path().join(path);
            if let Some(parent) = path.parent() {
                std::fs::create_dir_all(parent).into_diagnostic()?;
            }
            std::fs::write(path, bytes).into_diagnostic()?;
        }
        let config = folder.path().join(&project.config_file);
        if !config.is_file() {
            miette::bail!("the base commit has no {}", project.config_file);
        }
        Ok(Self {
            root: project_root(&config.to_string_lossy())?,
            _folder: folder,
        })
    }
}

/// Make the same exports of the project at `base`.
async fn base_sizes(
    args: &CiArgs,
    context: &Context,
    base: &ProjectRoot,
    report: &mut CiReport,
) -> Result<()> {
    let output = base.path.join("target/ci");
    let mut export = export_args(
        args,
        context,
        base.path.join(&base.config_file).into_string(),
        &output,
    );
    if let Versions::Release { expected } = &mut export.versions {
        *expected = None;
    }
    let run = export::make(&export, base).await?;
    if let Some(error) = run.failure {
        miette::bail!("the base commit doesn't build: {error}");
    }
    // Exports are compared by what they are: the version is in their names.
    let mut sizes = Vec::new();
    for made in &run.made {
        for path in &made.written {
            sizes.push((
                made.summary.format,
                std::fs::metadata(path).into_diagnostic()?.len(),
            ));
        }
    }
    let same = sizes.len() == report.exports.len()
        && sizes
            .iter()
            .zip(&report.exports)
            .all(|((format, _), export)| *format == export.format);
    if !same {
        miette::bail!("the base commit makes other exports");
    }
    for (export, (_, bytes)) in report.exports.iter_mut().zip(sizes) {
        export.base_bytes = Some(bytes);
    }
    Ok(())
}

fn line(output: &[u8]) -> String {
    String::from_utf8_lossy(output).trim().to_owned()
}

/// Run Git in `root`. Its messages are for people, so errors carry them as they are.
pub(super) fn git<S: AsRef<OsStr>>(
    root: &Path,
    args: impl IntoIterator<Item = S>,
) -> Result<Vec<u8>> {
    let output = Command::new("git")
        .arg("-C")
        .arg(root)
        .args(args)
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("GIT_OPTIONAL_LOCKS", "0")
        .output()
        .map_err(|error| miette::miette!("Git can't run: {error}"))?;
    if !output.status.success() {
        miette::bail!(
            "Git failed: {}",
            String::from_utf8_lossy(&output.stderr).trim()
        );
    }
    Ok(output.stdout)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn statuses_come_with_one_path_or_two() {
        let output = b"A\0BP/a.json\0R100\0BP/old.json\0BP/new.json\0D\0BP/gone\n.json\0T\0x\0";
        assert_eq!(
            parse_changes(output),
            [
                ChangedFile::new(Change::Added, "BP/a.json".into()),
                ChangedFile {
                    moved_from: Some("BP/old.json".into()),
                    ..ChangedFile::new(Change::Modified, "BP/new.json".into())
                },
                ChangedFile::new(Change::Removed, "BP/gone\n.json".into()),
                ChangedFile::new(Change::Modified, "x".into()),
            ]
        );
    }

    #[test]
    fn files_count_as_what_minecraft_makes_of_them() {
        let config = parse_project_config(
            r#"{"name":"d","packs":{"behaviorPack":"packs/BP","resourcePack":"packs/RP"}}"#,
        )
        .unwrap();
        let file = |change, path: &str| ChangedFile::new(change, path.to_owned());
        let files = [
            file(Change::Added, "packs/BP/entities/a.json"),
            file(Change::Added, "packs/BP/entities/b.json"),
            file(Change::Removed, "packs/RP/textures/a.png"),
            file(Change::Modified, "packs/BP/notes.xyz"),
            file(Change::Modified, "config.json"),
            file(Change::Modified, "README.md"),
        ];
        let kinds = count(Path::new("/nowhere"), &config, "config.json", &files).unwrap();
        let of = |kind: &str| {
            kinds
                .iter()
                .find(|entry| entry.kind == kind)
                .map(|entry| (entry.added, entry.modified, entry.removed))
        };
        assert_eq!(kinds[0].kind, "Entities");
        assert_eq!(of("Entities"), Some((2, 0, 0)));
        assert_eq!(of("Textures"), Some((0, 0, 1)));
        assert_eq!(of("Other pack files"), Some((0, 1, 0)));
        assert_eq!(of("Project configuration"), Some((0, 1, 0)));
        assert_eq!(kinds.len(), 4);
    }
}
