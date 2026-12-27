use super::*;

pub async fn stage(request: GitPathRequest) -> Result<GitOperationResult, AppError> {
    let root = ensure_repository(&request.root_path).await?;
    let paths = validate_paths(&request.paths)?;
    let mut args = vec!["add".into(), "--".into()];
    args.extend(paths);
    let output = checked_git(Some(&root), args).await?;
    Ok(GitOperationResult {
        output: output.trim().into(),
    })
}

pub async fn unstage(request: GitPathRequest) -> Result<GitOperationResult, AppError> {
    let root = ensure_repository(&request.root_path).await?;
    let paths = validate_paths(&request.paths)?;
    let mut args = vec!["restore".into(), "--staged".into(), "--".into()];
    args.extend(paths.clone());
    let output = match checked_git(Some(&root), args).await {
        Ok(output) => output,
        Err(first_error) => {
            // `git restore --staged` cannot resolve HEAD in an unborn
            // repository. `git reset` is the compatible fallback there.
            let mut fallback = vec!["reset".into(), "--".into()];
            fallback.extend(paths);
            checked_git(Some(&root), fallback)
                .await
                .map_err(|_| first_error)?
        }
    };
    Ok(GitOperationResult {
        output: output.trim().into(),
    })
}

pub async fn discard(request: GitPathRequest) -> Result<GitOperationResult, AppError> {
    let root = ensure_repository(&request.root_path).await?;
    let paths = validate_paths(&request.paths)?;
    let mut args = vec!["restore".into(), "--worktree".into(), "--".into()];
    args.extend(paths);
    let output = checked_git(Some(&root), args).await?;
    Ok(GitOperationResult {
        output: output.trim().into(),
    })
}

pub async fn commit(request: GitCommitRequest) -> Result<GitOperationResult, AppError> {
    let root = ensure_repository(&request.root_path).await?;
    let message = request.message.trim();
    if message.is_empty() {
        return Err("Commit message cannot be empty.".into());
    }
    let output = checked_git(
        Some(&root),
        vec!["commit".into(), "-m".into(), message.into()],
    )
    .await?;
    Ok(GitOperationResult {
        output: output.trim().into(),
    })
}
