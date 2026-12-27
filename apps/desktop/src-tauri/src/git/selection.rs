use super::*;
use std::collections::BTreeSet;
use std::process::Stdio;
use tokio::io::AsyncWriteExt;

fn range(value: &str) -> Result<(i64, usize), AppError> {
    let mut values = value[1..].split(',');
    let start = values
        .next()
        .and_then(|v| v.parse().ok())
        .ok_or_else(|| AppError::from("Invalid diff range."))?;
    let count = values
        .next()
        .unwrap_or("1")
        .parse()
        .map_err(|_| AppError::from("Invalid diff range."))?;
    Ok((start, count))
}

/// Build a patch against the side currently in the index. Unselected changes
/// become context on that side, so both directions preserve other staged work.
fn selection_patch(patch: &str, selected: &[u32], reverse: bool) -> Result<String, AppError> {
    let selected: BTreeSet<usize> = selected.iter().map(|line| *line as usize).collect();
    if selected.is_empty() {
        return Err("Select at least one changed line.".into());
    }
    let lines: Vec<&str> = patch.split_inclusive('\n').collect();
    let mut found = BTreeSet::new();
    let mut result = String::new();
    let mut cursor = 0;
    let mut delta = 0_i64;
    while cursor < lines.len() && !lines[cursor].starts_with("@@ ") {
        let line = lines[cursor];
        if line.starts_with("new file ")
            || line.starts_with("deleted file ")
            || line.starts_with("old mode ")
            || line.starts_with("new mode ")
            || line.starts_with("rename ")
            || line.starts_with("copy ")
            || line.starts_with("GIT binary")
            || line.contains("160000")
        {
            return Err("Stage or unstage this file as a whole; partial staging supports existing text files without renames or mode changes.".into());
        }
        if line.starts_with("diff --git ") || line.starts_with("--- ") || line.starts_with("+++ ") {
            result.push_str(line);
        }
        cursor += 1;
    }
    while cursor < lines.len() {
        let header = lines[cursor];
        let fields: Vec<&str> = header.split_whitespace().collect();
        if fields.len() < 4 || fields[0] != "@@" {
            return Err("This diff cannot be partially staged.".into());
        }
        let (old_start, old_count) = range(fields[1])?;
        let (new_start, new_count) = range(fields[2])?;
        cursor += 1;
        let mut body = String::new();
        let mut before = 0_usize;
        let mut after = 0_usize;
        let mut changed = false;
        let mut emitted = false;
        while cursor < lines.len() && !lines[cursor].starts_with("@@ ") {
            let line = lines[cursor];
            let select = selected.contains(&(cursor + 1));
            let prefix = line.as_bytes().first().copied();
            if select && matches!(prefix, Some(b'+' | b'-')) {
                found.insert(cursor + 1);
                changed = true;
            }
            emitted = match prefix {
                Some(b' ') => {
                    before += 1;
                    after += 1;
                    body.push_str(line);
                    true
                }
                Some(b'+' | b'-') if select => {
                    if prefix == Some(b'-') {
                        before += 1;
                    } else {
                        after += 1;
                    }
                    body.push_str(line);
                    true
                }
                Some(b'-') if !reverse => {
                    before += 1;
                    after += 1;
                    body.push(' ');
                    body.push_str(&line[1..]);
                    true
                }
                Some(b'+') if reverse => {
                    before += 1;
                    after += 1;
                    body.push(' ');
                    body.push_str(&line[1..]);
                    true
                }
                Some(b'\\') if emitted => {
                    body.push_str(line);
                    true
                }
                _ => false,
            };
            cursor += 1;
        }
        if !changed {
            continue;
        }
        let (old_offset, new_offset) = if reverse {
            let offset = new_start - i64::from(new_count > 0);
            (offset - delta, offset)
        } else {
            let offset = old_start - i64::from(old_count > 0);
            (offset, offset + delta)
        };
        result.push_str(&format!(
            "@@ -{},{} +{},{} @@\n",
            old_offset + i64::from(before > 0),
            before,
            new_offset + i64::from(after > 0),
            after
        ));
        result.push_str(&body);
        delta += after as i64 - before as i64;
    }
    if found != selected {
        return Err("Select only added or removed patch lines.".into());
    }
    Ok(result)
}

pub async fn apply_selection(request: GitSelectionRequest) -> Result<GitOperationResult, AppError> {
    let root = ensure_repository(&request.root_path).await?;
    let path = normalize_git_path(&request.path)?;
    let current = diff(GitDiffRequest {
        root_path: request.root_path,
        path: Some(path),
        original_path: None,
        staged: request.staged,
    })
    .await?;
    if current.conflict.is_some() {
        return Err("Resolve merge conflicts before partially staging.".into());
    }
    if current.patch != request.expected_patch {
        return Err("This diff changed. Refresh it and select the changes again.".into());
    }
    let patch = selection_patch(&current.patch, &request.selected_lines, request.staged)?;
    let mut args = vec![
        "apply".into(),
        "--cached".into(),
        "--unidiff-zero".into(),
        "--whitespace=nowarn".into(),
    ];
    if request.staged {
        args.push("--reverse".into());
    }
    args.push("-".into());
    let output = apply_patch_to_index(&root, &args, patch.as_bytes()).await?;
    if !output.status.success() {
        return Err(command_failure(&args, &output).into());
    }
    Ok(GitOperationResult {
        output: output_text(&output.stdout).trim().into(),
    })
}

async fn apply_patch_to_index(
    root: &Path,
    args: &[String],
    patch: &[u8],
) -> Result<Output, AppError> {
    // Reuse the resolved executable candidates and the same timeout as other operations.
    let mut last_error = None;
    for executable in super::exec::git_candidates() {
        let mut command = super::exec::git_command(&executable);
        command
            .args(args)
            .current_dir(root)
            .kill_on_drop(true)
            .env("GIT_TERMINAL_PROMPT", "0")
            .env("GIT_LITERAL_PATHSPECS", "1")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        let mut child = match command.spawn() {
            Ok(child) => child,
            Err(error) => {
                last_error = Some(error);
                continue;
            }
        };
        return timeout(GIT_COMMAND_TIMEOUT, async {
            child
                .stdin
                .take()
                .ok_or_else(|| AppError::from("Cannot open Git input."))?
                .write_all(patch)
                .await
                .map_err(|error| AppError::from(error.to_string()))?;
            child
                .wait_with_output()
                .await
                .map_err(|error| AppError::from(error.to_string()))
        })
        .await
        .map_err(|_| AppError::from("Git apply timed out."))?;
    }
    Err(format!("Git is not available: {last_error:?}").into())
}
