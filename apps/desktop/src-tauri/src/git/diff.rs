use super::*;

/// One file's index text for editors that compare against it. A single
/// `git show :path`: no diff, worktree read, conflict or texture probe, and no
/// repository check, since status has already established one; outside a
/// repository the show fails and the result is `None`.
pub async fn index_text(request: GitIndexTextRequest) -> Result<Option<String>, AppError> {
    let root = canonical_root(&request.root_path)?;
    let path = normalize_git_path(&request.path)?;
    let (exists, text) = git_text_blob(&root, &format!(":{path}")).await;
    Ok(exists.then_some(text).flatten())
}

pub async fn diff(request: GitDiffRequest) -> Result<GitDiff, AppError> {
    let root = canonical_root(&request.root_path)?;
    let path = request
        .path
        .as_deref()
        .map(normalize_git_path)
        .transpose()?;
    let original_path = request
        .original_path
        .as_deref()
        .map(normalize_git_path)
        .transpose()?;
    let staged = request.staged;
    let mut args = vec![
        "diff".into(),
        "--no-ext-diff".into(),
        "--no-color".into(),
        "--src-prefix=a/".into(),
        "--dst-prefix=b/".into(),
        "--binary".into(),
    ];
    if staged {
        args.push("--cached".into());
    }
    if let Some(path) = path.as_deref() {
        args.push("--".into());
        args.push(path.into());
    }
    let original = match path.as_deref() {
        Some(path) => original_spec(&root, path, original_path.as_deref(), staged).await?,
        None => String::new(),
    };
    let sides = async {
        let Some(path) = path.as_deref() else {
            return (Some(String::new()), Some(String::new()));
        };
        let modified = async {
            if staged {
                git_text_blob(&root, &format!(":{path}")).await
            } else {
                worktree_text(&root, path).await
            }
        };
        let (original, modified) = tokio::join!(git_text_blob(&root, &original), modified);
        // The readers already distinguish a missing path (empty text) from
        // a binary file or failed read (no text).
        (original.1, modified.1)
    };
    let texture = async { texture_diff(&root, path.as_deref()?, &original, staged).await };
    let conflict = async {
        match path.as_deref() {
            Some(path) => super::conflicts::read_conflict(&root, path).await,
            None => Ok(None),
        }
    };
    // Starting Git takes longer than most of its answers, so everything that
    // only reads runs together. The first error in this order counts.
    let reads = async { tokio::join!(checked_git(Some(&root), args), sides, texture, conflict) };
    let (patch, sides, texture, conflict) =
        with_repository_check(&request.root_path, reads).await?;
    let patch = patch?;
    let conflict = conflict?;
    let (original, modified) =
        if patch.contains("Binary files") || patch.contains("GIT binary patch") {
            (None, None)
        } else {
            sides
        };
    Ok(GitDiff {
        path,
        original_path,
        staged,
        patch,
        original,
        modified,
        texture,
        conflict,
    })
}
