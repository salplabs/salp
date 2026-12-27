//! `salp ci init`: add the GitHub workflows to an existing project.

use std::path::Path;

use camino::{Utf8Path, Utf8PathBuf};
use miette::{IntoDiagnostic, Result};
use salp_fs::NativeFs;
use salp_project::{install_ci_workflows, CiWorkflowOptions, CiWorkflowState};
use serde_json::json;

use super::super::{project_root, report, ui};
use super::changes::git;

pub async fn run(config: &str, json: bool) -> Result<()> {
    let project = project_root(config)?;
    if !project
        .path
        .join(&project.config_file)
        .as_std_path()
        .is_file()
    {
        miette::bail!(
            help = "Run it in a project's folder, or make a project here with `salp create .`.",
            "there is no {} in `{}`",
            project.config_file,
            project.path
        );
    }
    let repository = repository(project.path.as_std_path());
    // GitHub only runs workflows at the root of a repository.
    let (root, directory) = match &repository {
        Some(root) => (root.clone(), relative(&project.path, root)?),
        None => (project.path.clone(), String::new()),
    };
    let branch = repository
        .as_ref()
        .and_then(|root| default_branch(root.as_std_path()));
    let options = CiWorkflowOptions {
        working_directory: directory,
        default_branch: branch.clone().unwrap_or_else(|| "main".into()),
        update: true,
    };
    let files = install_ci_workflows(&NativeFs::new(&root), &options)
        .await
        .into_diagnostic()?;

    let state = |state| match state {
        CiWorkflowState::Created => "created",
        CiWorkflowState::Updated => "updated",
        CiWorkflowState::Current => "current",
        CiWorkflowState::Kept => "kept",
    };
    if json {
        return report::success(
            "ci init",
            json!({
                "root": root.as_str(),
                "repository": repository.is_some(),
                "files": files.iter().map(|file| json!({
                    "path": file.path.as_str(),
                    "state": state(file.state),
                    "advice": file.advice,
                })).collect::<Vec<_>>(),
            }),
        );
    }
    for file in &files {
        let label = match file.state {
            CiWorkflowState::Created => ui::success("Created"),
            CiWorkflowState::Updated => ui::success("Updated"),
            CiWorkflowState::Current => ui::label("Up to date"),
            CiWorkflowState::Kept => ui::warning("Kept your"),
        };
        println!("{label} {}", ui::path(&file.path));
        if let Some(advice) = &file.advice {
            println!("  {advice}");
        } else if file.state == CiWorkflowState::Kept {
            println!("  To get Salp's version, remove the file and run `salp ci init` again.");
        }
    }
    let changed = files.iter().any(|file| {
        matches!(
            file.state,
            CiWorkflowState::Created | CiWorkflowState::Updated
        )
    });
    if repository.is_none() {
        println!(
            "\n{} this folder isn't in a Git repository yet. Publish it on GitHub to use the workflows.",
            ui::warning("Next:")
        );
    } else if changed {
        println!(
            "\n{} commit these files to `{}`. Previews appear on pull requests once they are there.",
            ui::heading("Next:"),
            options.default_branch
        );
    }
    if repository.is_some() && branch.is_none() && changed {
        println!(
            "  If that isn't the default branch, change `branches` in the build workflow to its name."
        );
    }
    println!("  Try the build now with `salp ci`. Guide: https://salp.app/docs/cli/ci");
    Ok(())
}

/// The root of the Git repository that holds `project`.
fn repository(project: &Path) -> Option<Utf8PathBuf> {
    // Works without Git installed; a worktree has a file instead of a folder.
    let project = project.canonicalize().ok()?;
    let root = project
        .ancestors()
        .find(|folder| folder.join(".git").exists())?;
    Utf8PathBuf::from_path_buf(root.to_path_buf()).ok()
}

fn relative(project: &Utf8Path, root: &Utf8Path) -> Result<String> {
    let project = project.canonicalize_utf8().into_diagnostic()?;
    let relative = project.strip_prefix(root).into_diagnostic()?;
    Ok(salp_fs::normalize_slashes(relative.as_str()))
}

/// The default branch of `origin` as Git last heard of it.
fn default_branch(root: &Path) -> Option<String> {
    let head = git(
        root,
        ["symbolic-ref", "--quiet", "refs/remotes/origin/HEAD"],
    )
    .ok()?;
    let name = String::from_utf8(head).ok()?;
    let name = name.trim().strip_prefix("refs/remotes/origin/")?;
    // Written into the workflow as it is.
    let plain = |c: char| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.' | '/');
    (!name.is_empty() && name.chars().all(plain)).then(|| name.to_owned())
}
