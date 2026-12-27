use super::*;

pub async fn branches(root_path: &str) -> Result<Vec<GitBranch>, AppError> {
    let output = read_git(
        root_path,
        vec![
            "for-each-ref".into(),
            "--format=%(refname:strip=2)%00%(HEAD)%00%(objectname:short)%00%(subject)".into(),
            "refs/heads".into(),
        ],
    )
    .await?;
    Ok(output
        .split('\n')
        .filter(|line| !line.is_empty())
        .map(|line| {
            let mut fields = line.split('\0');
            GitBranch {
                name: fields.next().unwrap_or_default().into(),
                current: fields.next().unwrap_or_default() == "*",
                commit: fields
                    .next()
                    .filter(|value| !value.is_empty())
                    .map(str::to_string),
                subject: fields.next().unwrap_or_default().into(),
            }
        })
        .collect())
}

pub(crate) async fn validate_branch_name(root: &Path, name: &str) -> Result<(), AppError> {
    if name.trim().is_empty() {
        return Err("Branch name cannot be empty.".into());
    }
    checked_git(
        Some(root),
        vec!["check-ref-format".into(), "--branch".into(), name.into()],
    )
    .await
    .map(|_| ())
}

pub async fn checkout(request: GitBranchRequest) -> Result<GitOperationResult, AppError> {
    let root = ensure_repository(&request.root_path).await?;
    validate_branch_name(&root, &request.name).await?;
    let output = checked_git(Some(&root), vec!["switch".into(), request.name]).await?;
    Ok(GitOperationResult {
        output: output.trim().into(),
    })
}

pub async fn create_branch(request: GitBranchRequest) -> Result<GitOperationResult, AppError> {
    let root = ensure_repository(&request.root_path).await?;
    validate_branch_name(&root, &request.name).await?;
    let output = checked_git(
        Some(&root),
        vec!["switch".into(), "--create".into(), request.name],
    )
    .await?;
    Ok(GitOperationResult {
        output: output.trim().into(),
    })
}

pub async fn delete_branch(request: GitBranchRequest) -> Result<GitOperationResult, AppError> {
    let root = ensure_repository(&request.root_path).await?;
    validate_branch_name(&root, &request.name).await?;
    let output = checked_git(
        Some(&root),
        vec!["branch".into(), "--delete".into(), request.name],
    )
    .await?;
    Ok(GitOperationResult {
        output: output.trim().into(),
    })
}

pub async fn history(
    root_path: &str,
    path: Option<String>,
    limit: u32,
) -> Result<Vec<GitHistoryEntry>, AppError> {
    let limit = limit.clamp(1, 200);
    let mut args = vec![
        "log".into(),
        format!("-n{limit}"),
        "--date=iso-strict".into(),
        // Fields are NUL-separated; records end with RS because messages span lines.
        // `%B` is the raw message: `%s` would fold the first paragraph into one line.
        "--format=%H%x00%h%x00%an%x00%ae%x00%ad%x00%B%x1e".into(),
    ];
    if let Some(path) = path.as_deref() {
        args.push("--".into());
        args.push(normalize_git_path(path)?);
    }
    let output = read_git(root_path, args).await?;
    Ok(parse_history(&output))
}

/// Parse `git log` output produced with the history `--format` above.
fn parse_history(output: &str) -> Vec<GitHistoryEntry> {
    output
        .split('\x1e')
        .map(|record| record.trim_start_matches('\n'))
        .filter(|record| !record.is_empty())
        .map(|record| {
            let mut fields = record.splitn(6, '\0');
            let mut next = || fields.next().unwrap_or_default().to_owned();
            let (hash, short_hash, author, author_email, date) =
                (next(), next(), next(), next(), next());
            // First line is the title; everything after it is the body.
            let message = next();
            let (subject, body) = message.split_once('\n').unwrap_or((&message, ""));
            GitHistoryEntry {
                hash,
                short_hash,
                author,
                author_email,
                date,
                subject: subject.trim_end().to_owned(),
                body: body.trim_start_matches(['\r', '\n']).trim_end().to_owned(),
            }
        })
        .collect()
}

/// `git remote -v` rows as `(name, url, is_push)`. Rows are
/// `<name>\t<url> (fetch|push)`, and a local path may contain spaces.
pub(crate) fn remote_lines(output: &str) -> impl Iterator<Item = (&str, &str, bool)> {
    output.lines().filter_map(|line| {
        let (name, rest) = line.split_once('\t')?;
        match rest.strip_suffix(" (push)") {
            Some(url) => Some((name, url.trim(), true)),
            None => Some((name, rest.strip_suffix(" (fetch)")?.trim(), false)),
        }
    })
}

pub async fn remotes(root_path: &str) -> Result<Vec<GitRemote>, AppError> {
    let output = read_git(root_path, vec!["remote".into(), "-v".into()]).await?;
    let mut remotes = Vec::new();
    for (name, url, push) in remote_lines(&output) {
        let kind = if push { "(push)" } else { "(fetch)" };
        let Some(remote) = remotes
            .iter_mut()
            .find(|remote: &&mut GitRemote| remote.name == name)
        else {
            remotes.push(GitRemote {
                name: name.into(),
                fetch_url: (kind == "(fetch)").then(|| url.into()),
                push_url: (kind == "(push)").then(|| url.into()),
            });
            continue;
        };
        if kind == "(fetch)" {
            remote.fetch_url = Some(url.into());
        } else if kind == "(push)" {
            remote.push_url = Some(url.into());
        }
    }
    Ok(remotes)
}

pub async fn fetch(root_path: &str) -> Result<GitOperationResult, AppError> {
    let root = ensure_repository(root_path).await?;
    let output = checked_git(
        Some(&root),
        vec!["fetch".into(), "--all".into(), "--prune".into()],
    )
    .await?;
    Ok(GitOperationResult {
        output: output.trim().into(),
    })
}

pub async fn pull(root_path: &str) -> Result<GitOperationResult, AppError> {
    let root = ensure_repository(root_path).await?;
    let output = checked_git(Some(&root), vec!["pull".into()]).await?;
    Ok(GitOperationResult {
        output: output.trim().into(),
    })
}

pub async fn push(root_path: &str) -> Result<GitOperationResult, AppError> {
    let root = ensure_repository(root_path).await?;
    let output = checked_git(Some(&root), vec!["push".into()]).await?;
    Ok(GitOperationResult {
        output: output.trim().into(),
    })
}

#[cfg(test)]
mod history_tests {
    use super::{parse_history, remote_lines};

    #[test]
    fn reads_remote_rows_with_spaces_in_paths() {
        let output = "origin\t/srv/my packs/pack.git (fetch)\norigin\t/srv/my packs/pack.git (push)\nmirror\tgit@example.com:me/pack.git (push)\n";
        assert_eq!(
            remote_lines(output).collect::<Vec<_>>(),
            [
                ("origin", "/srv/my packs/pack.git", false),
                ("origin", "/srv/my packs/pack.git", true),
                ("mirror", "git@example.com:me/pack.git", true),
            ]
        );
    }

    #[test]
    fn parses_multiline_bodies_and_empty_bodies() {
        let output = "aaa\u{0}a\u{0}Ada\u{0}ada@example.com\u{0}2026-10-07T10:00:00+02:00\u{0}feat: thing\n\nLine one\n\nLine two\n\u{1e}\n\
                      bbb\u{0}b\u{0}Bob\u{0}bob@example.com\u{0}2026-10-06T10:00:00+02:00\u{0}fix: other\n\u{1e}\n\
                      ccc\u{0}c\u{0}Cy\u{0}cy@example.com\u{0}2026-10-05T10:00:00+02:00\u{0}Title\nsecond line\nthird line\n\u{1e}\n";
        let entries = parse_history(output);
        assert_eq!(entries.len(), 3);
        assert_eq!(entries[0].hash, "aaa");
        assert_eq!(entries[0].author_email, "ada@example.com");
        assert_eq!(entries[0].subject, "feat: thing");
        assert_eq!(entries[0].body, "Line one\n\nLine two");
        assert_eq!(entries[1].short_hash, "b");
        assert_eq!(entries[1].subject, "fix: other");
        assert_eq!(entries[1].body, "");
        assert_eq!(entries[2].subject, "Title");
        assert_eq!(entries[2].body, "second line\nthird line");
    }
}
