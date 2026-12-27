use super::*;

pub(super) fn git_candidates() -> Vec<PathBuf> {
    vec![
        PathBuf::from("git"),
        PathBuf::from("/usr/bin/git"),
        PathBuf::from("/usr/local/bin/git"),
        PathBuf::from("/opt/homebrew/bin/git"),
        PathBuf::from("/opt/local/bin/git"),
    ]
}

/// `git` without a console window, which Windows would open for each call of the windowed app.
pub(super) fn git_command(executable: &Path) -> Command {
    #[cfg_attr(not(windows), allow(unused_mut))]
    let mut command = Command::new(executable);
    #[cfg(windows)]
    command.creation_flags(0x08000000); // CREATE_NO_WINDOW
    command
}

pub(crate) async fn run_git(root: Option<&Path>, args: &[String]) -> Result<Output, AppError> {
    let mut last_error = None;
    for executable in git_candidates() {
        let mut command = git_command(&executable);
        command.args(args);
        command.kill_on_drop(true);
        if let Some(root) = root {
            command.current_dir(root);
        }
        command.env("GIT_TERMINAL_PROMPT", "0");
        command.env("GIT_EDITOR", "true");
        command.env("GIT_SEQUENCE_EDITOR", "true");
        command.env("GIT_LITERAL_PATHSPECS", "1");
        // Callers read git's messages (`not a git repository`, `Binary files`), which
        // translate. Untranslated messages keep the user's character encoding.
        if let Some(all) = std::env::var_os("LC_ALL").filter(|value| !value.is_empty()) {
            if std::env::var_os("LC_CTYPE").is_none() {
                command.env("LC_CTYPE", all);
            }
        }
        command.env_remove("LC_ALL");
        command.env_remove("LANGUAGE");
        command.env("LC_MESSAGES", "C");
        match timeout(GIT_COMMAND_TIMEOUT, command.output()).await {
            Ok(Ok(output)) => return Ok(output),
            Ok(Err(error)) => last_error = Some(error.to_string()),
            Err(_) => {
                return Err((format!(
                    "Git command timed out after {} seconds: git {}",
                    GIT_COMMAND_TIMEOUT.as_secs(),
                    args.join(" ")
                ))
                .into());
            }
        }
    }

    Err((format!(
        "Git is not available. Install Git or configure it on PATH.{}",
        last_error
            .map(|error| format!(" Last error: {error}"))
            .unwrap_or_default()
    ))
    .into())
}

pub(crate) fn output_text(bytes: &[u8]) -> String {
    String::from_utf8_lossy(bytes).into_owned()
}

pub(crate) fn command_failure(args: &[String], output: &Output) -> String {
    let stderr = output_text(&output.stderr).trim().to_string();
    let stdout = output_text(&output.stdout).trim().to_string();
    let detail = if !stderr.is_empty() { stderr } else { stdout };
    if detail.is_empty() {
        format!("Git command failed: git {}", args.join(" "))
    } else {
        detail
    }
}

pub(crate) async fn checked_git(
    root: Option<&Path>,
    args: Vec<String>,
) -> Result<String, AppError> {
    let output = run_git(root, &args).await?;
    if !output.status.success() {
        return Err(command_failure(&args, &output).into());
    }
    Ok(output_text(&output.stdout))
}

pub(crate) async fn git_text_blob(root: &Path, spec: &str) -> (bool, Option<String>) {
    let Ok(output) = run_git(Some(root), &["show".into(), spec.into()]).await else {
        return (false, Some(String::new()));
    };
    if !output.status.success() {
        return (false, Some(String::new()));
    }
    (true, String::from_utf8(output.stdout).ok())
}

pub(crate) async fn git_binary_blob(root: &Path, spec: &str) -> Option<Vec<u8>> {
    let Ok(output) = run_git(Some(root), &["show".into(), spec.into()]).await else {
        return None;
    };
    output.status.success().then_some(output.stdout)
}

pub(crate) async fn worktree_text(root: &Path, path: &str) -> (bool, Option<String>) {
    let full_path = root.join(path);
    if let Ok(metadata) = tokio::fs::symlink_metadata(&full_path).await {
        if metadata.file_type().is_symlink() {
            return match tokio::fs::read_link(&full_path).await {
                Ok(target) => (true, Some(target.to_string_lossy().into_owned())),
                Err(_) => (false, None),
            };
        }
    }
    match tokio::fs::read(full_path).await {
        Ok(bytes) => (true, String::from_utf8(bytes).ok()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => (false, Some(String::new())),
        Err(_) => (false, None),
    }
}

pub(crate) async fn worktree_bytes(root: &Path, path: &str) -> Option<Vec<u8>> {
    tokio::fs::read(root.join(path)).await.ok()
}

pub(crate) fn texture_mime(path: &str) -> Option<&'static str> {
    match path
        .rsplit('.')
        .next()
        .unwrap_or_default()
        .to_ascii_lowercase()
        .as_str()
    {
        "png" => Some("image/png"),
        "jpg" | "jpeg" => Some("image/jpeg"),
        "webp" => Some("image/webp"),
        "tga" => Some("image/x-tga"),
        _ => None,
    }
}

fn encode_texture_side(bytes: Option<Vec<u8>>) -> Result<Option<salp_protocol::Blob>, ()> {
    let Some(bytes) = bytes else {
        return Ok(None);
    };
    if bytes.len() > MAX_TEXTURE_DIFF_BYTES {
        return Err(());
    }
    Ok(Some(bytes.into()))
}

pub(crate) async fn original_spec(
    root: &Path,
    path: &str,
    original_path: Option<&str>,
    staged: bool,
) -> Result<String, AppError> {
    if staged {
        return Ok(format!("HEAD:{}", original_path.unwrap_or(path)));
    }
    if let Some(old) = original_path {
        // A staged rename has moved the index entry. With an unstaged
        // rename or copy the new path can be an empty intent-to-add entry.
        let renamed = checked_git(
            Some(root),
            vec![
                "diff".into(),
                "--name-status".into(),
                "-z".into(),
                "--find-copies".into(),
                "--diff-filter=RC".into(),
                "--".into(),
                old.into(),
                path.into(),
            ],
        )
        .await?;
        let mut fields = renamed.split('\0').skip(1);
        if fields.next() == Some(old) && fields.next() == Some(path) {
            return Ok(format!(":{old}"));
        }
    }
    Ok(format!(":{path}"))
}

pub(crate) async fn texture_diff(
    root: &Path,
    path: &str,
    original_spec: &str,
    staged: bool,
) -> Option<GitTextureDiff> {
    let mime = texture_mime(path)?;
    let after = async {
        if staged {
            git_binary_blob(root, &format!(":{path}")).await
        } else {
            worktree_bytes(root, path).await
        }
    };
    let (before, after) = tokio::join!(git_binary_blob(root, original_spec), after);
    Some(GitTextureDiff {
        mime: mime.into(),
        before: encode_texture_side(before).ok()?,
        after: encode_texture_side(after).ok()?,
    })
}

pub(crate) fn canonical_root(path: &str) -> Result<PathBuf, AppError> {
    std::fs::canonicalize(path)
        .map_err(|error| AppError::from(format!("Project folder is not accessible: {error}")))
}

pub(crate) fn is_missing_repository(output: &Output) -> bool {
    let detail = format!(
        "{}\n{}",
        output_text(&output.stderr),
        output_text(&output.stdout)
    )
    .to_ascii_lowercase();
    detail.contains("not a git repository")
}

pub(crate) async fn repository_root(project_root: &Path) -> Result<Option<PathBuf>, AppError> {
    let output = run_git(
        Some(project_root),
        &["rev-parse".into(), "--show-toplevel".into()],
    )
    .await?;
    if !output.status.success() {
        if is_missing_repository(&output) {
            return Ok(None);
        }
        return Err(
            (command_failure(&["rev-parse".into(), "--show-toplevel".into()], &output)).into(),
        );
    }
    canonical_root(output_text(&output.stdout).trim()).map(Some)
}

pub(crate) async fn repository_git_dir(project_root: &Path) -> Result<PathBuf, AppError> {
    let output = checked_git(
        Some(project_root),
        vec!["rev-parse".into(), "--git-dir".into()],
    )
    .await?;
    let path = PathBuf::from(output.trim());
    let path = if path.is_absolute() {
        path
    } else {
        project_root.join(path)
    };
    std::fs::canonicalize(&path)
        .map_err(|error| AppError::from(format!("Git metadata is not accessible: {error}")))
}

pub(crate) async fn ensure_repository(root_path: &str) -> Result<PathBuf, AppError> {
    let project_root = canonical_root(root_path)?;
    let Some(repository_root) = repository_root(&project_root).await? else {
        return Err("This project is not a Git repository.".into());
    };
    if repository_root != project_root {
        return Err((format!(
            "The Git repository is rooted at `{}`. Open that folder as the IDE project before using Source Control.",
            repository_root.display()
        )).into());
    }
    Ok(project_root)
}

/// [`ensure_repository`] together with `reads`. An error of the check counts
/// first. A folder without `.git` is hardly ever the root of a repository, so
/// there the check comes first: below the root of a large repository, the
/// reads can take long and are not needed.
pub(crate) async fn with_repository_check<T>(
    root_path: &str,
    reads: impl std::future::Future<Output = T>,
) -> Result<T, AppError> {
    if !canonical_root(root_path)?.join(".git").exists() {
        ensure_repository(root_path).await?;
        return Ok(reads.await);
    }
    let (repository, found) = tokio::join!(ensure_repository(root_path), reads);
    repository?;
    Ok(found)
}

/// The output of a command that only reads, for the root of a repository.
pub(crate) async fn read_git(root_path: &str, args: Vec<String>) -> Result<String, AppError> {
    let root = canonical_root(root_path)?;
    with_repository_check(root_path, checked_git(Some(&root), args)).await?
}
