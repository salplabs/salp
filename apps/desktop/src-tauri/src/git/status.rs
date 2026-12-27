use super::*;
use std::future::Future;

pub(crate) fn status_counts(x: char, y: char) -> (bool, bool, bool, bool) {
    let untracked = x == '?' || y == '?';
    let staged = x != ' ' && x != '?' && x != '!';
    let unstaged = y != ' ' && y != '?' && y != '!';
    let conflict = matches!(
        (x, y),
        ('D', 'D') | ('A', 'U') | ('U', 'D') | ('U', 'A') | ('D', 'U') | ('A', 'A') | ('U', 'U')
    );
    (staged, unstaged, conflict, untracked)
}

fn parse_branch_header(header: &str) -> (Option<String>, Option<String>, u32, u32, bool) {
    let value = header.trim_start_matches("## ");
    if value.starts_with("HEAD (no branch)") {
        return (None, None, 0, 0, true);
    }
    if let Some(branch) = value.strip_prefix("No commits yet on ") {
        return (Some(branch.trim().to_string()), None, 0, 0, false);
    }

    let (name_part, tracking_part) = value
        .split_once("...")
        .map_or((value, None), |(name, rest)| (name, Some(rest)));
    let name = if name_part == "HEAD" {
        None
    } else {
        Some(name_part.trim().to_string())
    };
    let Some(tracking) = tracking_part else {
        let detached = name.is_none();
        return (name, None, 0, 0, detached);
    };
    let (upstream, counts) = tracking
        .split_once(" [")
        .map_or((tracking, None), |(remote, counts)| (remote, Some(counts)));
    let mut ahead = 0;
    let mut behind = 0;
    if let Some(counts) = counts {
        for part in counts.trim_end_matches(']').split(", ") {
            if let Some(value) = part.strip_prefix("ahead ") {
                ahead = value.parse().unwrap_or(0);
            } else if let Some(value) = part.strip_prefix("behind ") {
                behind = value.parse().unwrap_or(0);
            }
        }
    }
    (
        name,
        Some(upstream.trim().to_string()),
        ahead,
        behind,
        false,
    )
}

pub(crate) fn parse_status(
    text: &str,
) -> (
    Option<String>,
    Option<String>,
    u32,
    u32,
    bool,
    Vec<GitFileStatus>,
) {
    let mut parts = text.split('\0');
    let mut branch = None;
    let mut upstream = None;
    let mut ahead = 0;
    let mut behind = 0;
    let mut detached = false;
    let mut entries = Vec::new();

    while let Some(part) = parts.next() {
        if part.is_empty() {
            continue;
        }
        if part.starts_with("## ") {
            (branch, upstream, ahead, behind, detached) = parse_branch_header(part);
            continue;
        }
        if part.len() < 3 {
            continue;
        }
        let mut chars = part.chars();
        let x = chars.next().unwrap_or(' ');
        let y = chars.next().unwrap_or(' ');
        let path = part[3..].to_string();
        let directory = path.ends_with('/');
        let original_path = if matches!(x, 'R' | 'C') || matches!(y, 'R' | 'C') {
            parts
                .next()
                .filter(|value| !value.is_empty())
                .map(str::to_string)
        } else {
            None
        };
        let (staged, unstaged, conflict, untracked) = status_counts(x, y);
        entries.push(GitFileStatus {
            path,
            original_path,
            directory,
            index_status: x.to_string(),
            worktree_status: y.to_string(),
            staged,
            unstaged,
            conflict,
            untracked,
        });
    }
    (branch, upstream, ahead, behind, detached, entries)
}

pub async fn status(root_path: &str) -> Result<GitStatus, AppError> {
    let project_root = canonical_root(root_path)?;
    // All of these only read, and starting Git takes longer than most of its
    // answers. A check that ends the request stops the reads: below the root of
    // a large repository, its status can take long and is not needed.
    let checks = async {
        let version_args = ["--version".into()];
        let (version, root) =
            tokio::join!(run_git(None, &version_args), repository_root(&project_root));
        let version_output = match version {
            Ok(output) if output.status.success() => {
                Some(output_text(&output.stdout).trim().to_string())
            }
            Ok(_) | Err(_) => {
                return Err(Ok(GitStatus {
                    available: false,
                    git_version: None,
                    is_repository: false,
                    supported: false,
                    message: Some(
                        "Git is not available. Install Git to use Source Control.".into(),
                    ),
                    project_root: project_root.to_string_lossy().into_owned(),
                    repository_root: None,
                    branch: None,
                    upstream: None,
                    head: None,
                    ahead: 0,
                    behind: 0,
                    detached: false,
                    merge_in_progress: false,
                    rebase_in_progress: false,
                    entries: Vec::new(),
                }));
            }
        };

        let repository_root = match root.map_err(Err)? {
            Some(root) => root,
            None => {
                return Err(Ok(GitStatus {
                    available: true,
                    git_version: version_output,
                    is_repository: false,
                    supported: false,
                    message: Some("This project is not a Git repository.".into()),
                    project_root: project_root.to_string_lossy().into_owned(),
                    repository_root: None,
                    branch: None,
                    upstream: None,
                    head: None,
                    ahead: 0,
                    behind: 0,
                    detached: false,
                    merge_in_progress: false,
                    rebase_in_progress: false,
                    entries: Vec::new(),
                }));
            }
        };

        if repository_root != project_root {
            return Err(Ok(GitStatus {
                available: true,
                git_version: version_output,
                is_repository: true,
                supported: false,
                message: Some(format!(
                    "The Git repository is rooted at `{}`. Open that folder as the IDE project.",
                    repository_root.display()
                )),
                project_root: project_root.to_string_lossy().into_owned(),
                repository_root: Some(repository_root.to_string_lossy().into_owned()),
                branch: None,
                upstream: None,
                head: None,
                ahead: 0,
                behind: 0,
                detached: false,
                merge_in_progress: false,
                rebase_in_progress: false,
                entries: Vec::new(),
            }));
        }

        Ok((version_output, repository_root))
    };
    let reads = async {
        Ok(read_repository_status(
            repository_git_dir(&project_root),
            checked_git(
                Some(&project_root),
                vec![
                    "--no-optional-locks".into(),
                    "status".into(),
                    "--porcelain=v1".into(),
                    "-z".into(),
                    "--branch".into(),
                    // Match VS Code's file-oriented Source Control view: report every
                    // untracked file, including files nested in newly created folders.
                    "--untracked-files=all".into(),
                ],
            ),
            checked_git(Some(&project_root), vec!["rev-parse".into(), "HEAD".into()]),
        )
        .await)
    };
    let ((version_output, repository_root), repository) = match tokio::try_join!(checks, reads) {
        Ok(found) => found,
        Err(answer) => return answer,
    };
    let (git_dir, status_text, head) = repository?;
    let (branch, upstream, ahead, behind, detached, entries) = parse_status(&status_text);
    Ok(GitStatus {
        available: true,
        git_version: version_output,
        is_repository: true,
        supported: true,
        message: None,
        project_root: project_root.to_string_lossy().into_owned(),
        repository_root: Some(repository_root.to_string_lossy().into_owned()),
        branch,
        upstream,
        head,
        ahead,
        behind,
        detached,
        merge_in_progress: git_dir.join("MERGE_HEAD").exists(),
        rebase_in_progress: git_dir.join("rebase-merge").exists()
            || git_dir.join("rebase-apply").exists(),
        entries,
    })
}

/// These reads have no dependency on one another once the repository is known.
/// Inspect results in the previous serial order so a metadata error still wins
/// over a status error; HEAD is optional for an unborn branch.
pub(crate) async fn read_repository_status(
    git_dir: impl Future<Output = Result<PathBuf, AppError>>,
    status: impl Future<Output = Result<String, AppError>>,
    head: impl Future<Output = Result<String, AppError>>,
) -> Result<(PathBuf, String, Option<String>), AppError> {
    let (git_dir, status, head) = tokio::join!(git_dir, status, head);
    Ok((
        git_dir?,
        status?,
        head.ok().map(|value| value.trim().to_string()),
    ))
}

pub async fn init(root_path: &str) -> Result<GitOperationResult, AppError> {
    let root = canonical_root(root_path)?;
    if let Some(repository_root) = repository_root(&root).await? {
        if repository_root == root {
            return Err("This folder is already a Git repository.".into());
        }
        return Err((format!(
            "The Git repository is rooted at `{}`. A nested repository was not created.",
            repository_root.display()
        ))
        .into());
    }
    let output = checked_git(Some(&root), vec!["init".into()]).await?;
    Ok(GitOperationResult {
        output: output.trim().into(),
    })
}
