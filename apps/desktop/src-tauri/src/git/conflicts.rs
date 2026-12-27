use super::*;

pub(crate) async fn read_conflict(
    root: &Path,
    path: &str,
) -> Result<Option<GitConflict>, AppError> {
    let unmerged = checked_git(
        Some(root),
        vec![
            "ls-files".into(),
            "--unmerged".into(),
            "-z".into(),
            "--".into(),
            path.into(),
        ],
    )
    .await?;
    if unmerged.is_empty() {
        return Ok(None);
    }
    let present = |stage: &str| {
        unmerged.split('\0').any(|record| {
            record
                .split_once('\t')
                .and_then(|(metadata, _)| metadata.split_whitespace().nth(2))
                == Some(stage)
        })
    };
    let [base, ours, theirs] = [1, 2, 3].map(|stage| format!(":{stage}:{path}"));
    let ((base_exists, base), (ours_exists, ours), (theirs_exists, theirs)) = tokio::join!(
        git_text_blob(root, &base),
        git_text_blob(root, &ours),
        git_text_blob(root, &theirs),
    );
    if (present("1") && !base_exists)
        || (present("2") && !ours_exists)
        || (present("3") && !theirs_exists)
    {
        return Err(
            "A conflict version could not be read from the Git index. No resolution was applied."
                .into(),
        );
    }
    let binary = (base_exists && base.is_none())
        || (ours_exists && ours.is_none())
        || (theirs_exists && theirs.is_none())
        || [&base, &ours, &theirs]
            .into_iter()
            .flatten()
            .any(|text| text.contains('\0'));
    Ok(Some(GitConflict {
        base: base_exists.then_some(base).flatten(),
        ours: ours_exists.then_some(ours).flatten(),
        theirs: theirs_exists.then_some(theirs).flatten(),
        ours_deleted: !present("2"),
        theirs_deleted: !present("3"),
        binary,
    }))
}

pub async fn resolve_conflict(request: GitResolveRequest) -> Result<GitOperationResult, AppError> {
    let root = ensure_repository(&request.root_path).await?;
    let path = normalize_git_path(&request.path)?;
    let conflict = read_conflict(&root, &path).await?.ok_or_else(|| {
        AppError::from("This file has no unresolved conflict. Refresh Source Control.")
    })?;
    let (side, deleted) = match request.resolution {
        GitConflictResolution::Ours => (Some("--ours"), conflict.ours_deleted),
        GitConflictResolution::Theirs => (Some("--theirs"), conflict.theirs_deleted),
        GitConflictResolution::WorkingTree => (None, false),
    };
    let output = if deleted {
        checked_git(
            Some(&root),
            vec!["rm".into(), "--force".into(), "--".into(), path],
        )
        .await?
    } else {
        if let Some(side) = side {
            checked_git(
                Some(&root),
                vec!["checkout".into(), side.into(), "--".into(), path.clone()],
            )
            .await?;
        } else {
            // Git applies working-tree-encoding before it compares with the
            // index. Inspect the same text Git would stage, including UTF-16.
            let (_, text) = worktree_text(&root, &path).await;
            let text = match text {
                Some(text) if !text.contains('\0') => text,
                _ => {
                    let side = if conflict.ours_deleted {
                        "--theirs"
                    } else {
                        "--ours"
                    };
                    let patch = checked_git(
                        Some(&root),
                        vec![
                            "diff".into(),
                            side.into(),
                            "--no-ext-diff".into(),
                            "--no-color".into(),
                            "--no-textconv".into(),
                            "--text".into(),
                            "--unified=0".into(),
                            "--".into(),
                            path.clone(),
                        ],
                    )
                    .await?;
                    patch
                        .lines()
                        .filter_map(|line| line.strip_prefix('+'))
                        .collect::<Vec<_>>()
                        .join("\n")
                }
            };
            let attribute = checked_git(
                Some(&root),
                vec![
                    "check-attr".into(),
                    "-z".into(),
                    "conflict-marker-size".into(),
                    "--".into(),
                    path.clone(),
                ],
            )
            .await?;
            // With -z Git returns path, attribute and value as separate fields.
            let width = attribute
                .split('\0')
                .nth(2)
                .and_then(|value| value.parse::<usize>().ok())
                .filter(|width| *width > 0)
                .unwrap_or(7);
            let mut configured_marker = None;
            let mut openings = std::collections::BTreeMap::new();
            // Attributes can change as part of the merge. A nested conflict
            // can also have wider markers. Look for an entire matching block
            // before treating another width as a conflict.
            if text.lines().any(|line| {
                let Some(&first) = line.as_bytes().first() else {
                    return false;
                };
                let count = line.bytes().take_while(|&c| c == first).count();
                // A lone quotation is ambiguous unless explicitly configured.
                // Keep each width separate so Markdown underlines and nested
                // blocks cannot erase an outer conflict.
                if count == 1 && width != 1 {
                    return false;
                }
                let valid = match first {
                    b'=' => count == line.len(),
                    b'<' | b'>' => line.as_bytes().get(count) == Some(&b' '),
                    _ => false,
                };
                if !valid {
                    return false;
                }
                // Keep the standard guard when a merge changes attributes.
                // A custom underline or quotation on its own can be prose.
                if count == 7 {
                    return true;
                }
                if count == width {
                    return *configured_marker.get_or_insert(first) != first;
                }
                match first {
                    b'<' => {
                        openings.entry(count).or_insert(false);
                    }
                    b'=' => {
                        if let Some(separator) = openings.get_mut(&count) {
                            *separator = true;
                        }
                    }
                    b'>' => return openings.get(&count) == Some(&true),
                    _ => unreachable!(),
                }
                false
            }) {
                return Err(
                    "Remove the conflict markers before marking this file as resolved.".into(),
                );
            }
        }
        checked_git(
            Some(&root),
            vec!["add".into(), "-A".into(), "--".into(), path],
        )
        .await?
    };
    Ok(GitOperationResult {
        output: output.trim().into(),
    })
}

pub async fn sequence(
    request: GitSequenceRequest,
    rebase: bool,
) -> Result<GitOperationResult, AppError> {
    let root = ensure_repository(&request.root_path).await?;
    let state = status(&request.root_path).await?;
    if if rebase {
        !state.rebase_in_progress
    } else {
        !state.merge_in_progress
    } {
        return Err("No matching Git operation is in progress.".into());
    }
    let action = match request.action {
        GitSequenceAction::Continue => "--continue",
        GitSequenceAction::Abort => "--abort",
    };
    let output = checked_git(
        Some(&root),
        vec![
            if rebase { "rebase" } else { "merge" }.into(),
            action.into(),
        ],
    )
    .await?;
    Ok(GitOperationResult {
        output: output.trim().into(),
    })
}
