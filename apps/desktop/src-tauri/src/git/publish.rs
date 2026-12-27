use super::history::remote_lines;
use super::*;

pub async fn publish_plan(request: GitPublishPlanRequest) -> Result<GitPublishPlan, AppError> {
    let root = ensure_repository(&request.root_path).await?;
    let remotes = configured_remotes(&root).await?;
    read_plan(&root, remotes, request.new_remote.as_ref()).await
}

/// Push the reviewed commit to the reviewed remote and make it the branch's
/// upstream, as `git push --set-upstream` would. Never forces: a
/// non-fast-forward rejection stays an error.
pub async fn publish(request: GitPublishRequest) -> Result<GitPublishOutcome, AppError> {
    let root = ensure_repository(&request.root_path).await?;
    let remotes = configured_remotes(&root).await?;
    let name = request.remote.trim();
    // A remote added by an earlier, failed publish is now an existing remote.
    let new_remote = request
        .new_remote_url
        .as_ref()
        .filter(|_| !remotes.iter().any(|remote| remote.name == name))
        .map(|url| GitNewRemote {
            name: name.into(),
            url: url.trim().into(),
        });
    let plan = read_plan(&root, remotes, new_remote.as_ref()).await?;
    let target = if new_remote.is_some() {
        plan.new_remote.as_ref()
    } else {
        plan.remotes.iter().find(|remote| remote.name == name)
    };
    if plan.branch != request.branch
        || plan.head != request.head
        || target.map(|remote| &remote.push_urls) != Some(&request.push_urls)
    {
        return Ok(GitPublishOutcome::Stale { plan });
    }
    if let Some(remote) = &new_remote {
        checked_git(
            Some(&root),
            vec![
                "remote".into(),
                "add".into(),
                remote.name.clone(),
                remote.url.clone(),
            ],
        )
        .await?;
    }
    let remote = name.to_owned();
    // Push the reviewed commit, not whatever the branch points to by now; so
    // `--set-upstream` cannot apply and the upstream is configured below.
    let args = vec![
        "push".into(),
        "--".into(),
        remote.clone(),
        format!("{}:refs/heads/{}", plan.head, plan.branch),
    ];
    let pushed = run_git(Some(&root), &args).await.and_then(|output| {
        if output.status.success() {
            // Push reports what it updated on stderr.
            Ok(output_text(&output.stderr))
        } else {
            Err(command_failure(&args, &output).into())
        }
    });
    let output = pushed.map_err(|error| match &new_remote {
        Some(remote) => AppError::from(format!(
            "Added remote `{}`, but publishing failed. The remote was kept; publish again to retry.\n\n{error}",
            remote.name
        )),
        None => error,
    })?;
    for (key, value) in [
        ("remote", remote),
        ("merge", format!("refs/heads/{}", plan.branch)),
    ] {
        checked_git(
            Some(&root),
            vec![
                "config".into(),
                format!("branch.{}.{key}", plan.branch),
                value,
            ],
        )
        .await
        .map_err(|error| {
            AppError::from(format!(
                "Published `{}`, but could not set its upstream.\n\n{error}",
                plan.branch
            ))
        })?;
    }
    Ok(GitPublishOutcome::Published {
        output: output.trim().into(),
    })
}

async fn read_plan(
    root: &Path,
    remotes: Vec<GitPublishRemote>,
    new_remote: Option<&GitNewRemote>,
) -> Result<GitPublishPlan, AppError> {
    // Not `--short`: it yields `heads/<name>` when a tag shares the branch name.
    let branch = run_git(
        Some(root),
        &["symbolic-ref".into(), "--quiet".into(), "HEAD".into()],
    )
    .await?;
    let branch = output_text(&branch.stdout);
    let Some(branch) = branch
        .trim()
        .strip_prefix("refs/heads/")
        .filter(|name| !name.is_empty())
    else {
        return Err("Check out a branch before publishing.".into());
    };
    let branch = branch.to_owned();
    let head = run_git(
        Some(root),
        &[
            "log".into(),
            "-1".into(),
            // `log.showSignature` would print verification lines into stdout.
            "--no-show-signature".into(),
            "--format=%H%x00%s".into(),
            "HEAD".into(),
        ],
    )
    .await?;
    if !head.status.success() {
        return Err("Commit before publishing the branch.".into());
    }
    let head = output_text(&head.stdout);
    let (head, subject) = head.trim_end().split_once('\0').unwrap_or((&head, ""));
    let new_remote = match new_remote {
        Some(remote) => {
            let name = remote.name.trim();
            let url = remote.url.trim();
            validate_remote_name(root, name).await?;
            if remotes.iter().any(|existing| existing.name == name) {
                return Err(format!("A remote named `{name}` already exists.").into());
            }
            // `ls-remote --get-url` would resolve a remote name to that remote's URL.
            if url.is_empty()
                || url.starts_with('-')
                || url.chars().any(char::is_control)
                || remotes.iter().any(|existing| existing.name == url)
            {
                return Err(invalid_remote_url());
            }
            // Validate what Git will use, so `insteadOf` shortcuts keep working.
            let push_url = preview_push_url(root, url).await?;
            validate_remote_url(&push_url)?;
            Some(GitPublishRemote {
                name: name.into(),
                push_urls: vec![push_url],
            })
        }
        None => None,
    };
    Ok(GitPublishPlan {
        branch,
        head: head.trim().into(),
        subject: subject.into(),
        remotes,
        new_remote,
    })
}

/// Configured remotes in `git remote` order, each with every URL Git pushes
/// to after `insteadOf` and `pushInsteadOf` rewrites.
async fn configured_remotes(root: &Path) -> Result<Vec<GitPublishRemote>, AppError> {
    let output = checked_git(Some(root), vec!["remote".into(), "-v".into()]).await?;
    let mut remotes: Vec<GitPublishRemote> = Vec::new();
    for (name, url, push) in remote_lines(&output) {
        if !push {
            continue;
        }
        let url = url.to_owned();
        match remotes.iter_mut().find(|remote| remote.name == name) {
            Some(remote) => remote.push_urls.push(url),
            None => remotes.push(GitPublishRemote {
                name: name.into(),
                push_urls: vec![url],
            }),
        }
    }
    Ok(remotes)
}

/// `push_url` for a remote that is not configured yet. `remote get-url`
/// ignores remotes from `-c`, so this applies Git's rule directly: the
/// longest matching `pushInsteadOf`, otherwise `insteadOf`.
async fn preview_push_url(root: &Path, url: &str) -> Result<String, AppError> {
    let output = run_git(
        Some(root),
        &[
            "config".into(),
            "-z".into(),
            "--get-regexp".into(),
            r"^url\..*\.pushinsteadof$".into(),
        ],
    )
    .await?;
    let rewrites = output_text(&output.stdout);
    let rewrite = rewrites
        .split('\0')
        .filter_map(|entry| {
            let (key, prefix) = entry.split_once('\n')?;
            let base = key.strip_prefix("url.")?.strip_suffix(".pushinsteadof")?;
            url.starts_with(prefix).then_some((base, prefix))
        })
        .max_by_key(|(_, prefix)| prefix.len());
    if let Some((base, prefix)) = rewrite {
        return Ok(format!("{base}{}", &url[prefix.len()..]));
    }
    let output = checked_git(
        Some(root),
        vec!["ls-remote".into(), "--get-url".into(), url.into()],
    )
    .await?;
    Ok(output.trim().into())
}

async fn validate_remote_name(root: &Path, name: &str) -> Result<(), AppError> {
    let invalid = || AppError::from(format!("`{name}` is not a valid remote name."));
    if name.is_empty() || name.starts_with('-') {
        return Err(invalid());
    }
    let output = run_git(
        Some(root),
        &[
            "check-ref-format".into(),
            format!("refs/remotes/{name}/test"),
        ],
    )
    .await?;
    if output.status.success() {
        Ok(())
    } else {
        Err(invalid())
    }
}

fn invalid_remote_url() -> AppError {
    "Use an HTTPS URL, an SSH address such as git@host:owner/repo.git, or a local path.".into()
}

/// Accept HTTPS, SSH (`ssh://` or `user@host:path`) and local paths.
pub(crate) fn validate_remote_url(url: &str) -> Result<(), AppError> {
    let invalid = invalid_remote_url;
    if url.is_empty() || url.starts_with('-') || url.chars().any(char::is_control) {
        return Err(invalid());
    }
    let lower = url.to_ascii_lowercase();
    let with_host = |scheme: &str| {
        lower
            .strip_prefix(scheme)
            .is_some_and(|rest| !rest.is_empty() && !rest.starts_with('/'))
    };
    if with_host("https://") || with_host("ssh://") {
        return Ok(());
    }
    if lower.starts_with("file://")
        || ["/", "./", "../", "\\\\", ".\\", "..\\"]
            .iter()
            .any(|prefix| url.starts_with(prefix))
    {
        return Ok(());
    }
    let bytes = url.as_bytes();
    if bytes.len() > 2
        && bytes[0].is_ascii_alphabetic()
        && bytes[1] == b':'
        && matches!(bytes[2], b'\\' | b'/')
    {
        return Ok(());
    }
    if !url.contains("://") {
        if let Some((user_host, path)) = url.split_once(':') {
            if let Some((user, host)) = user_host.split_once('@') {
                if !user.is_empty()
                    && !host.is_empty()
                    && !path.is_empty()
                    && !user_host.contains(['/', ' '])
                {
                    return Ok(());
                }
            }
        }
    }
    Err(invalid())
}
