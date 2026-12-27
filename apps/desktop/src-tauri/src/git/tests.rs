use super::{diff, normalize_git_path, status, texture_mime, GitDiffRequest};
use crate::git::status::{parse_status, read_repository_status, status_counts};
use std::path::Path;
use std::process::Command;
use tempfile::tempdir;

fn init_test_repository(root: &Path, contents: &str) {
    test_git(root, &["init", "-q", "-b", "main"]);
    test_git(root, &["config", "user.email", "test@example.com"]);
    test_git(root, &["config", "user.name", "Salp Tests"]);
    std::fs::write(root.join("file.txt"), contents).unwrap();
    test_git(root, &["add", "file.txt"]);
    test_git(root, &["commit", "-qm", "initial"]);
}

fn edit_icon(root: &Path) {
    test_git(root, &["init", "-q"]);
    test_git(root, &["config", "user.email", "test@example.com"]);
    test_git(root, &["config", "user.name", "Salp Tests"]);
    std::fs::create_dir_all(root.join("RP/textures/ui")).unwrap();
    std::fs::write(root.join("RP/textures/ui/icon.png"), [1_u8, 2, 3]).unwrap();
    test_git(root, &["add", "-A"]);
    test_git(root, &["commit", "-qm", "initial"]);
    std::fs::write(root.join("RP/textures/ui/icon.png"), [4_u8, 5, 6, 7]).unwrap();
}

fn git_stdout(root: &Path, args: &[&str]) -> String {
    let output = test_git(root, args);
    String::from_utf8(output.stdout).unwrap()
}

async fn text_diff(root: &Path, staged: bool) -> super::GitDiff {
    diff(GitDiffRequest {
        root_path: root.to_string_lossy().into(),
        path: Some("file.txt".into()),
        original_path: None,
        staged,
    })
    .await
    .unwrap()
}

fn changed_lines(patch: &str, text: &[&str]) -> Vec<u32> {
    patch
        .lines()
        .enumerate()
        .filter(|(_, line)| text.contains(line))
        .map(|(index, _)| index as u32 + 1)
        .collect()
}

#[tokio::test]
async fn stages_and_unstages_selected_lines_without_changing_worktree_or_other_staged_edits() {
    let directory = tempdir().unwrap();
    let root = directory.path();
    let original: String = (1..=30).map(|i| format!("line {i}\n")).collect();
    init_test_repository(root, &original);
    let modified = original
        .replace("line 2\n", "changed 2\nextra 2\n")
        .replace("line 25\n", "changed 25\n");
    std::fs::write(root.join("file.txt"), &modified).unwrap();
    let snapshot = text_diff(root, false).await;
    super::apply_selection(super::GitSelectionRequest {
        root_path: root.to_string_lossy().into(),
        path: "file.txt".into(),
        selected_lines: changed_lines(&snapshot.patch, &["-line 25", "+changed 25"]),
        expected_patch: snapshot.patch,
        staged: false,
    })
    .await
    .unwrap();
    let only_last = original.replace("line 25\n", "changed 25\n");
    assert_eq!(git_stdout(root, &["show", ":file.txt"]), only_last);
    let snapshot = text_diff(root, false).await;
    super::apply_selection(super::GitSelectionRequest {
        root_path: root.to_string_lossy().into(),
        path: "file.txt".into(),
        selected_lines: changed_lines(&snapshot.patch, &["+extra 2"]),
        expected_patch: snapshot.patch,
        staged: false,
    })
    .await
    .unwrap();
    assert_eq!(
        git_stdout(root, &["show", ":file.txt"]),
        only_last.replace("line 2\n", "line 2\nextra 2\n")
    );
    test_git(root, &["add", "file.txt"]);
    let snapshot = text_diff(root, true).await;
    super::apply_selection(super::GitSelectionRequest {
        root_path: root.to_string_lossy().into(),
        path: "file.txt".into(),
        selected_lines: changed_lines(&snapshot.patch, &["-line 25", "+changed 25"]),
        expected_patch: snapshot.patch,
        staged: true,
    })
    .await
    .unwrap();
    assert_eq!(
        git_stdout(root, &["show", ":file.txt"]),
        original.replace("line 2\n", "changed 2\nextra 2\n")
    );
    assert_eq!(
        std::fs::read_to_string(root.join("file.txt")).unwrap(),
        modified
    );
}

#[tokio::test]
async fn partial_staging_rejects_stale_and_non_change_selections() {
    let directory = tempdir().unwrap();
    let root = directory.path();
    init_test_repository(root, "before\n");
    std::fs::write(root.join("file.txt"), "after\n").unwrap();
    let snapshot = text_diff(root, false).await;
    let request = super::GitSelectionRequest {
        root_path: root.to_string_lossy().into(),
        path: "file.txt".into(),
        selected_lines: vec![1],
        expected_patch: snapshot.patch.clone(),
        staged: false,
    };
    assert!(super::apply_selection(request.clone()).await.is_err());
    std::fs::write(root.join("file.txt"), "newer\n").unwrap();
    assert!(super::apply_selection(request).await.is_err());
    assert_eq!(git_stdout(root, &["show", ":file.txt"]), "before\n");
}

#[tokio::test]
async fn partial_staging_preserves_missing_final_newlines() {
    let directory = tempdir().unwrap();
    let root = directory.path();
    init_test_repository(root, "before");
    std::fs::write(root.join("file.txt"), "after").unwrap();
    let snapshot = text_diff(root, false).await;
    super::apply_selection(super::GitSelectionRequest {
        root_path: root.to_string_lossy().into(),
        path: "file.txt".into(),
        selected_lines: changed_lines(&snapshot.patch, &["-before", "+after"]),
        expected_patch: snapshot.patch,
        staged: false,
    })
    .await
    .unwrap();
    assert_eq!(git_stdout(root, &["show", ":file.txt"]), "after");
}

#[tokio::test]
async fn individual_additions_and_removals_can_be_selected_in_either_direction() {
    for staged in [false, true] {
        for (chosen, expected) in [
            ("-before", if staged { "before\nafter\n" } else { "" }),
            ("+after", if staged { "" } else { "before\nafter\n" }),
        ] {
            let directory = tempdir().unwrap();
            let root = directory.path();
            init_test_repository(root, "before\n");
            std::fs::write(root.join("file.txt"), "after\n").unwrap();
            if staged {
                test_git(root, &["add", "file.txt"]);
            }
            let snapshot = text_diff(root, staged).await;
            super::apply_selection(super::GitSelectionRequest {
                root_path: root.to_string_lossy().into(),
                path: "file.txt".into(),
                selected_lines: changed_lines(&snapshot.patch, &[chosen]),
                expected_patch: snapshot.patch,
                staged,
            })
            .await
            .unwrap();
            assert_eq!(
                git_stdout(root, &["show", ":file.txt"]),
                expected,
                "staged={staged}, chosen={chosen}"
            );
            assert_eq!(
                std::fs::read_to_string(root.join("file.txt")).unwrap(),
                "after\n"
            );
        }
    }
}

#[tokio::test]
async fn partial_staging_applies_to_empty_files_and_multiple_hunks() {
    let directory = tempdir().unwrap();
    let root = directory.path();
    init_test_repository(root, "");
    std::fs::write(root.join("file.txt"), "one\ntwo\n").unwrap();
    let snapshot = text_diff(root, false).await;
    super::apply_selection(super::GitSelectionRequest {
        root_path: root.to_string_lossy().into(),
        path: "file.txt".into(),
        selected_lines: changed_lines(&snapshot.patch, &["+two"]),
        expected_patch: snapshot.patch,
        staged: false,
    })
    .await
    .unwrap();
    assert_eq!(git_stdout(root, &["show", ":file.txt"]), "two\n");
}

#[tokio::test]
async fn rebase_can_continue_after_resolution_and_abort_a_later_conflict() {
    let directory = tempdir().unwrap();
    let root = directory.path();
    create_merge_conflict(root, false);
    test_git(root, &["merge", "--abort"]);
    let output = Command::new("git")
        .args(["rebase", "incoming"])
        .current_dir(root)
        .output()
        .unwrap();
    assert!(!output.status.success());
    let state = status(&root.to_string_lossy()).await.unwrap();
    assert!(state.rebase_in_progress);
    super::resolve_conflict(super::GitResolveRequest {
        root_path: root.to_string_lossy().into(),
        path: "file.txt".into(),
        resolution: super::GitConflictResolution::Ours,
    })
    .await
    .unwrap();
    super::sequence(
        super::GitSequenceRequest {
            root_path: root.to_string_lossy().into(),
            action: super::GitSequenceAction::Continue,
        },
        true,
    )
    .await
    .unwrap();
    assert!(
        !status(&root.to_string_lossy())
            .await
            .unwrap()
            .rebase_in_progress
    );

    let directory = tempdir().unwrap();
    let root = directory.path();
    create_merge_conflict(root, false);
    test_git(root, &["merge", "--abort"]);
    let _ = Command::new("git")
        .args(["rebase", "incoming"])
        .current_dir(root)
        .output()
        .unwrap();
    super::sequence(
        super::GitSequenceRequest {
            root_path: root.to_string_lossy().into(),
            action: super::GitSequenceAction::Abort,
        },
        true,
    )
    .await
    .unwrap();
    assert_eq!(
        std::fs::read_to_string(root.join("file.txt")).unwrap(),
        "ours\n"
    );
}

fn create_merge_conflict(root: &Path, delete_theirs: bool) {
    init_test_repository(root, "base\n");
    test_git(root, &["checkout", "-qb", "incoming"]);
    if delete_theirs {
        test_git(root, &["rm", "file.txt"]);
    } else {
        std::fs::write(root.join("file.txt"), "theirs\n").unwrap();
    }
    test_git(root, &["add", "-A"]);
    test_git(root, &["commit", "-qm", "incoming"]);
    test_git(root, &["checkout", "-q", "main"]);
    std::fs::write(root.join("file.txt"), "ours\n").unwrap();
    test_git(root, &["commit", "-qam", "ours"]);
    let output = Command::new("git")
        .args(["merge", "incoming"])
        .current_dir(root)
        .output()
        .unwrap();
    assert!(!output.status.success());
}

#[tokio::test]
async fn working_tree_resolution_checks_the_markers_git_actually_wrote() {
    let directory = tempdir().unwrap();
    let root = directory.path();
    create_merge_conflict(root, false);
    std::fs::write(
        root.join(".gitattributes"),
        "file.txt conflict-marker-size=10\n",
    )
    .unwrap();
    let resolution = || super::GitResolveRequest {
        root_path: root.to_string_lossy().into(),
        path: "file.txt".into(),
        resolution: super::GitConflictResolution::WorkingTree,
    };
    // A merge may itself change the attribute after Git has written the markers.
    let original = std::fs::read_to_string(root.join("file.txt")).unwrap();
    assert!(original.contains("<<<<<<< "));
    let standard = super::resolve_conflict(resolution()).await;
    assert!(standard.is_err());
    // A nested rename conflict can use one more than the configured size.
    let nested = original
        .replace("<<<<<<< ", "<<<<<<<<<<< ")
        .replace("=======", "===========")
        .replace(">>>>>>> ", ">>>>>>>>>>> ");
    std::fs::write(root.join("file.txt"), nested).unwrap();
    assert!(super::resolve_conflict(resolution()).await.is_err());
    assert!(!git_stdout(root, &["ls-files", "-u", "--", "file.txt"]).is_empty());
}

#[tokio::test]
async fn working_tree_resolution_respects_the_configured_marker_width() {
    let directory = tempdir().unwrap();
    let root = directory.path();
    create_merge_conflict(root, false);
    std::fs::write(
        root.join(".gitattributes"),
        "file.txt conflict-marker-size=10\n",
    )
    .unwrap();
    test_git(root, &["checkout", "--conflict=merge", "--", "file.txt"]);
    let worktree = std::fs::read_to_string(root.join("file.txt")).unwrap();
    assert!(worktree.contains("<<<<<<<<<< "), "{worktree}");
    let resolution = || super::GitResolveRequest {
        root_path: root.to_string_lossy().into(),
        path: "file.txt".into(),
        resolution: super::GitConflictResolution::WorkingTree,
    };
    assert!(super::resolve_conflict(resolution()).await.is_err());
    assert!(!git_stdout(root, &["ls-files", "-u", "--", "file.txt"]).is_empty());
    std::fs::write(root.join("file.txt"), "resolved\n").unwrap();
    super::resolve_conflict(resolution()).await.unwrap();
    assert_eq!(git_stdout(root, &["show", ":file.txt"]), "resolved\n");
}

#[tokio::test]
async fn a_worktree_read_failure_is_not_an_empty_file() {
    let directory = tempdir().unwrap();
    let root = directory.path();
    init_test_repository(root, "base\n");
    let file = root.join("file.txt");
    std::fs::remove_file(&file).unwrap();
    assert_eq!(text_diff(root, false).await.modified.as_deref(), Some(""));
    // A directory cannot be read as a file, even by privileged test runners.
    std::fs::create_dir(&file).unwrap();
    assert_eq!(text_diff(root, false).await.modified, None);
}

#[tokio::test]
async fn unstaged_texture_edits_use_the_renamed_index_entry() {
    let directory = tempdir().unwrap();
    let root = directory.path();
    init_test_repository(root, "base\n");
    std::fs::write(root.join("old.png"), [0, 1, 2]).unwrap();
    test_git(root, &["add", "old.png"]);
    test_git(root, &["commit", "-qm", "add texture"]);
    test_git(root, &["mv", "old.png", "new.png"]);
    std::fs::write(root.join("new.png"), [0, 3, 4]).unwrap();
    let diff = diff(GitDiffRequest {
        root_path: root.to_string_lossy().into(),
        path: Some("new.png".into()),
        original_path: Some("old.png".into()),
        staged: false,
    })
    .await
    .unwrap();
    let texture = diff.texture.unwrap();
    assert_eq!(texture.before.as_deref(), Some(&[0_u8, 1, 2][..]));
    assert_eq!(texture.after.as_deref(), Some(&[0_u8, 3, 4][..]));
}

#[tokio::test]
async fn branch_and_tag_with_one_name_leave_the_branch_selectable() {
    let directory = tempdir().unwrap();
    let root = directory.path();
    init_test_repository(root, "base\n");
    test_git(root, &["branch", "release"]);
    test_git(root, &["tag", "release"]);
    let branches = super::branches(&root.to_string_lossy()).await.unwrap();
    assert!(branches.iter().any(|branch| branch.name == "release"));
}

#[tokio::test]
async fn partial_staging_is_independent_of_git_diff_prefixes() {
    let directory = tempdir().unwrap();
    let root = directory.path();
    init_test_repository(root, "base\n");
    test_git(root, &["config", "diff.noprefix", "true"]);
    std::fs::write(root.join("file.txt"), "base\nstage me\nleave me\n").unwrap();
    let snapshot = text_diff(root, false).await;
    super::apply_selection(super::GitSelectionRequest {
        root_path: root.to_string_lossy().into(),
        path: "file.txt".into(),
        selected_lines: changed_lines(&snapshot.patch, &["+stage me"]),
        expected_patch: snapshot.patch,
        staged: false,
    })
    .await
    .unwrap();
    assert_eq!(git_stdout(root, &["show", ":file.txt"]), "base\nstage me\n");
}

#[tokio::test]
async fn compares_merge_stages_and_accepts_a_side_then_continues_merge() {
    let directory = tempdir().unwrap();
    let root = directory.path();
    create_merge_conflict(root, false);
    let conflict = text_diff(root, false).await.conflict.unwrap();
    assert_eq!(conflict.base.as_deref(), Some("base\n"));
    assert_eq!(conflict.ours.as_deref(), Some("ours\n"));
    assert_eq!(conflict.theirs.as_deref(), Some("theirs\n"));
    assert!(super::resolve_conflict(super::GitResolveRequest {
        root_path: root.to_string_lossy().into(),
        path: "file.txt".into(),
        resolution: super::GitConflictResolution::WorkingTree,
    })
    .await
    .is_err());
    super::resolve_conflict(super::GitResolveRequest {
        root_path: root.to_string_lossy().into(),
        path: "file.txt".into(),
        resolution: super::GitConflictResolution::Theirs,
    })
    .await
    .unwrap();
    assert_eq!(git_stdout(root, &["show", ":file.txt"]), "theirs\n");
    assert!(text_diff(root, false).await.conflict.is_none());
    super::sequence(
        super::GitSequenceRequest {
            root_path: root.to_string_lossy().into(),
            action: super::GitSequenceAction::Continue,
        },
        false,
    )
    .await
    .unwrap();
    assert!(
        !status(&root.to_string_lossy())
            .await
            .unwrap()
            .merge_in_progress
    );
}

#[tokio::test]
async fn resolves_modify_delete_conflicts_and_can_abort_merge() {
    let directory = tempdir().unwrap();
    let root = directory.path();
    create_merge_conflict(root, true);
    assert!(
        text_diff(root, false)
            .await
            .conflict
            .unwrap()
            .theirs_deleted
    );
    super::resolve_conflict(super::GitResolveRequest {
        root_path: root.to_string_lossy().into(),
        path: "file.txt".into(),
        resolution: super::GitConflictResolution::Theirs,
    })
    .await
    .unwrap();
    assert!(!root.join("file.txt").exists());
    super::sequence(
        super::GitSequenceRequest {
            root_path: root.to_string_lossy().into(),
            action: super::GitSequenceAction::Abort,
        },
        false,
    )
    .await
    .unwrap();
    assert_eq!(
        std::fs::read_to_string(root.join("file.txt")).unwrap(),
        "ours\n"
    );
}

fn test_git(root: &Path, args: &[&str]) -> std::process::Output {
    let output = Command::new("git")
        .args(args)
        .current_dir(root)
        .output()
        .expect("git should be installed for desktop Git tests");
    assert!(
        output.status.success(),
        "git {:?} failed: {}",
        args,
        String::from_utf8_lossy(&output.stderr)
    );
    output
}

#[test]
fn parses_branch_tracking_and_porcelain_entries() {
    let text = concat!(
        "## main...origin/main [ahead 2, behind 1]\0",
        " M BP/entities/demo.json\0",
        "?? RP/textures/\0",
        "R  RP/entities/new.json\0RP/entities/old.json\0",
    );
    let (branch, upstream, ahead, behind, detached, entries) = parse_status(text);

    assert_eq!(branch.as_deref(), Some("main"));
    assert_eq!(upstream.as_deref(), Some("origin/main"));
    assert_eq!(ahead, 2);
    assert_eq!(behind, 1);
    assert!(!detached);
    assert_eq!(entries.len(), 3);
    assert!(entries[0].unstaged);
    assert!(entries[1].untracked);
    assert!(entries[1].directory);
    assert_eq!(
        entries[2].original_path.as_deref(),
        Some("RP/entities/old.json")
    );
}

#[test]
fn identifies_conflicts_without_treating_untracked_files_as_staged() {
    assert_eq!(status_counts('U', 'U'), (true, true, true, false));
    assert_eq!(status_counts('?', '?'), (false, false, false, true));
}

#[test]
fn normalizes_safe_relative_paths() {
    assert_eq!(
        normalize_git_path(r"textures\new.png").unwrap(),
        "textures/new.png"
    );
    assert_eq!(
        normalize_git_path("pack/./manifest.json").unwrap(),
        "pack/./manifest.json"
    );
}

#[test]
fn rejects_paths_that_escape_the_project() {
    assert!(normalize_git_path("../outside.json").is_err());
    assert!(normalize_git_path("pack/../../outside.json").is_err());
    assert!(normalize_git_path("/outside.json").is_err());
    assert!(normalize_git_path("C:/outside.json").is_err());
}

#[test]
fn gates_texture_diff_formats() {
    assert_eq!(texture_mime("RP/textures/ui/icon.PNG"), Some("image/png"));
    assert_eq!(texture_mime("RP/textures/ui/icon.webp"), Some("image/webp"));
    assert_eq!(texture_mime("RP/textures/ui/icon.tga"), Some("image/x-tga"));
    assert_eq!(texture_mime("RP/sounds/ui.ogg"), None);
}

#[tokio::test]
async fn loads_both_sides_of_a_staged_rename() {
    let directory = tempdir().unwrap();
    let root = directory.path();
    test_git(root, &["init", "-q"]);
    test_git(root, &["config", "user.email", "test@example.com"]);
    test_git(root, &["config", "user.name", "Salp Tests"]);
    std::fs::write(root.join("old.txt"), "old\n").unwrap();
    test_git(root, &["add", "old.txt"]);
    test_git(root, &["commit", "-qm", "initial"]);
    test_git(root, &["mv", "old.txt", "new.txt"]);
    std::fs::write(root.join("new.txt"), "new\n").unwrap();
    test_git(root, &["add", "-A"]);

    let staged = diff(GitDiffRequest {
        root_path: root.to_string_lossy().into_owned(),
        path: Some("new.txt".into()),
        original_path: Some("old.txt".into()),
        staged: true,
    })
    .await
    .unwrap();
    assert_eq!(staged.original.as_deref(), Some("old\n"));
    assert_eq!(staged.modified.as_deref(), Some("new\n"));

    std::fs::write(root.join("new.txt"), "new worktree\n").unwrap();
    let unstaged = diff(GitDiffRequest {
        root_path: root.to_string_lossy().into_owned(),
        path: Some("new.txt".into()),
        original_path: Some("old.txt".into()),
        staged: false,
    })
    .await
    .unwrap();
    assert_eq!(unstaged.original.as_deref(), Some("new\n"));
    assert_eq!(unstaged.modified.as_deref(), Some("new worktree\n"));
}

#[tokio::test]
async fn loads_before_and_after_bytes_for_a_staged_texture() {
    let directory = tempdir().unwrap();
    let root = directory.path();
    edit_icon(root);
    test_git(root, &["add", "-A"]);

    let result = diff(GitDiffRequest {
        root_path: root.to_string_lossy().into_owned(),
        path: Some("RP/textures/ui/icon.png".into()),
        original_path: None,
        staged: true,
    })
    .await
    .unwrap();
    let texture = result.texture.expect("texture diff should be present");
    assert_eq!(texture.mime, "image/png");
    assert_eq!(texture.before.as_deref(), Some(&[1_u8, 2, 3][..]));
    assert_eq!(texture.after.as_deref(), Some(&[4_u8, 5, 6, 7][..]));
}

#[tokio::test]
async fn loads_the_new_bytes_for_an_untracked_texture() {
    let directory = tempdir().unwrap();
    let root = directory.path();
    test_git(root, &["init", "-q"]);
    std::fs::create_dir_all(root.join("RP/textures/ui")).unwrap();
    std::fs::write(root.join("RP/textures/ui/new.png"), [8_u8, 9, 10]).unwrap();

    let result = diff(GitDiffRequest {
        root_path: root.to_string_lossy().into_owned(),
        path: Some("RP/textures/ui/new.png".into()),
        original_path: None,
        staged: false,
    })
    .await
    .unwrap();
    let texture = result.texture.expect("texture diff should be present");
    assert_eq!(texture.mime, "image/png");
    assert_eq!(texture.before, None);
    assert_eq!(texture.after.as_deref(), Some(&[8_u8, 9, 10][..]));
}

#[tokio::test]
async fn loads_previous_and_new_bytes_for_an_unstaged_texture() {
    let directory = tempdir().unwrap();
    let root = directory.path();
    edit_icon(root);

    let result = diff(GitDiffRequest {
        root_path: root.to_string_lossy().into_owned(),
        path: Some("RP/textures/ui/icon.png".into()),
        original_path: None,
        staged: false,
    })
    .await
    .unwrap();
    let texture = result.texture.expect("texture diff should be present");
    assert_eq!(texture.before.as_deref(), Some(&[1_u8, 2, 3][..]));
    assert_eq!(texture.after.as_deref(), Some(&[4_u8, 5, 6, 7][..]));
}

#[tokio::test]
async fn loads_status_for_a_git_repository_with_an_untracked_folder() {
    let directory = tempdir().unwrap();
    let root = directory.path();
    test_git(root, &["init", "-q"]);
    std::fs::create_dir_all(root.join("untracked/nested")).unwrap();
    std::fs::write(root.join("untracked/nested/file.txt"), "new\n").unwrap();

    let result = tokio::time::timeout(
        std::time::Duration::from_secs(2),
        status(&root.to_string_lossy()),
    )
    .await
    .expect("Git status should finish promptly")
    .unwrap();

    assert!(result.available);
    assert!(result.is_repository);
    assert!(result.supported);
    assert!(!result
        .entries
        .iter()
        .any(|entry| entry.directory && entry.path == "untracked/"));
    assert!(result.entries.iter().any(|entry| !entry.directory
        && entry.untracked
        && entry.path == "untracked/nested/file.txt"));
}

#[tokio::test]
async fn status_preserves_unborn_detached_and_non_repository_results() {
    let directory = tempdir().unwrap();
    let root = directory.path();
    let non_repository = status(&root.to_string_lossy()).await.unwrap();
    assert!(non_repository.available);
    assert!(!non_repository.is_repository);
    assert!(!non_repository.supported);
    assert!(non_repository.head.is_none());
    assert!(non_repository.entries.is_empty());

    test_git(root, &["init", "-q", "-b", "main"]);
    let unborn = status(&root.to_string_lossy()).await.unwrap();
    assert!(unborn.supported);
    assert_eq!(unborn.branch.as_deref(), Some("main"));
    assert!(unborn.head.is_none());
    assert!(!unborn.detached);
    test_git(root, &["config", "user.email", "test@example.com"]);
    test_git(root, &["config", "user.name", "Salp Tests"]);
    std::fs::write(root.join("file.txt"), "initial\n").unwrap();
    test_git(root, &["add", "file.txt"]);
    test_git(root, &["commit", "-qm", "initial"]);
    let attached = status(&root.to_string_lossy()).await.unwrap();
    let head = attached.head.expect("committed HEAD");
    assert_eq!(attached.branch.as_deref(), Some("main"));
    test_git(root, &["checkout", "--detach", "-q"]);
    let detached = status(&root.to_string_lossy()).await.unwrap();
    assert!(detached.supported);
    assert!(detached.detached);
    assert!(detached.branch.is_none());
    assert_eq!(detached.head.as_deref(), Some(head.as_str()));
}

#[tokio::test]
async fn status_reads_linked_worktree_metadata_and_rejects_subdirectories() {
    let directory = tempdir().unwrap();
    let root = directory.path().join("main");
    let linked = directory.path().join("linked");
    std::fs::create_dir(&root).unwrap();
    test_git(&root, &["init", "-q"]);
    test_git(&root, &["config", "user.email", "test@example.com"]);
    test_git(&root, &["config", "user.name", "Salp Tests"]);
    std::fs::write(root.join("file.txt"), "initial\n").unwrap();
    test_git(&root, &["add", "file.txt"]);
    test_git(&root, &["commit", "-qm", "initial"]);
    test_git(
        &root,
        &["worktree", "add", "-qb", "linked", linked.to_str().unwrap()],
    );
    let git_dir = super::repository_git_dir(&linked).await.unwrap();
    assert!(!linked.join(".git").is_dir());
    std::fs::write(
        git_dir.join("MERGE_HEAD"),
        "0000000000000000000000000000000000000000\n",
    )
    .unwrap();
    std::fs::create_dir(git_dir.join("rebase-merge")).unwrap();
    let result = status(&linked.to_string_lossy()).await.unwrap();
    assert!(result.supported);
    assert_eq!(result.branch.as_deref(), Some("linked"));
    assert!(result.merge_in_progress);
    assert!(result.rebase_in_progress);

    let subdirectory = linked.join("nested");
    std::fs::create_dir(&subdirectory).unwrap();
    let nested = status(&subdirectory.to_string_lossy()).await.unwrap();
    assert!(nested.available);
    assert!(nested.is_repository);
    assert!(!nested.supported);
    assert!(nested.head.is_none());
    assert!(nested.entries.is_empty());
    assert!(!nested.merge_in_progress);
    assert!(!nested.rebase_in_progress);
}

#[cfg(unix)]
#[tokio::test]
async fn reads_below_a_repository_root_do_not_wait_for_the_whole_repository() {
    use std::os::unix::fs::PermissionsExt;
    let directory = tempdir().unwrap();
    let root = directory.path();
    init_test_repository(root, "initial\n");
    // Git asks this program about changes, so a status or diff takes this long.
    let monitor = root.join(".git/slow-monitor");
    std::fs::write(&monitor, "#!/bin/sh\nexec sleep 10\n").unwrap();
    std::fs::set_permissions(&monitor, std::fs::Permissions::from_mode(0o755)).unwrap();
    test_git(
        root,
        &["config", "core.fsmonitor", monitor.to_str().unwrap()],
    );
    let nested = root.join("nested");
    std::fs::create_dir(&nested).unwrap();

    let result = tokio::time::timeout(
        std::time::Duration::from_secs(5),
        status(&nested.to_string_lossy()),
    )
    .await
    .expect("the status of the whole repository is not needed")
    .unwrap();
    assert!(result.is_repository && !result.supported);

    let error = tokio::time::timeout(
        std::time::Duration::from_secs(5),
        diff(GitDiffRequest {
            root_path: nested.to_string_lossy().into_owned(),
            path: Some("file.txt".into()),
            original_path: None,
            staged: false,
        }),
    )
    .await
    .expect("nor is its diff")
    .unwrap_err();
    assert!(error.to_string().contains("is rooted at"), "{error}");
}

/// Invoke the real desktop status path without including process/test startup.
#[tokio::test]
#[ignore = "requires SALP_GIT_STATUS_BENCH_ROOT and an isolated measurement run"]
async fn benchmark_native_git_status() {
    let root = std::env::var("SALP_GIT_STATUS_BENCH_ROOT").expect("benchmark repository");
    let started = std::time::Instant::now();
    let result = status(&root).await.unwrap();
    let elapsed_ns = started.elapsed().as_nanos();
    assert!(result.supported);
    println!(
        "SALP_GIT_STATUS_SAMPLE {elapsed_ns} {}",
        result.entries.len()
    );
}

#[tokio::test]
async fn repository_status_reads_start_together() {
    let started = tokio::sync::Barrier::new(3);
    let (git_dir, status_text, head) = tokio::time::timeout(
        std::time::Duration::from_secs(2),
        read_repository_status(
            async {
                started.wait().await;
                Ok(std::path::PathBuf::from("metadata"))
            },
            async {
                started.wait().await;
                Ok("status".to_string())
            },
            async {
                started.wait().await;
                Ok("head\n".to_string())
            },
        ),
    )
    .await
    .expect("all three reads must start before any one completes")
    .unwrap();
    assert_eq!(git_dir, std::path::PathBuf::from("metadata"));
    assert_eq!(status_text, "status");
    assert_eq!(head.as_deref(), Some("head"));
}

#[tokio::test]
async fn repository_status_preserves_required_error_order_and_optional_head() {
    let metadata_error = read_repository_status(
        async { Err("metadata failed".into()) },
        async { Err("status failed".into()) },
        async { Err("HEAD failed".into()) },
    )
    .await
    .unwrap_err();
    assert_eq!(metadata_error.to_string(), "metadata failed");

    let status_error = read_repository_status(
        async { Ok(std::path::PathBuf::from("metadata")) },
        async { Err("status failed".into()) },
        async { Err("HEAD failed".into()) },
    )
    .await
    .unwrap_err();
    assert_eq!(status_error.to_string(), "status failed");

    let (_, _, head) = read_repository_status(
        async { Ok(std::path::PathBuf::from("metadata")) },
        async { Ok("status".to_string()) },
        async { Err("HEAD failed".into()) },
    )
    .await
    .unwrap();
    assert!(head.is_none());
}

#[tokio::test]
async fn index_text_reads_only_the_index_version() {
    let directory = tempdir().unwrap();
    let root = directory.path();
    init_test_repository(root, "committed\n");
    std::fs::write(root.join("file.txt"), "staged\n").unwrap();
    test_git(root, &["add", "file.txt"]);
    std::fs::write(root.join("file.txt"), "worktree\n").unwrap();
    let read = |path: &str| {
        super::index_text(super::GitIndexTextRequest {
            root_path: root.to_string_lossy().into(),
            path: path.into(),
        })
    };
    assert_eq!(read("file.txt").await.unwrap().as_deref(), Some("staged\n"));
    assert_eq!(read("missing.txt").await.unwrap(), None);
    assert!(read("../outside.txt").await.is_err());
}

fn resolve_worktree(root: &Path) -> super::GitResolveRequest {
    super::GitResolveRequest {
        root_path: root.to_string_lossy().into(),
        path: "file.txt".into(),
        resolution: super::GitConflictResolution::WorkingTree,
    }
}

#[tokio::test]
async fn changing_attributes_cannot_hide_partial_standard_markers() {
    let directory = tempdir().unwrap();
    let root = directory.path();
    create_merge_conflict(root, false);
    std::fs::write(
        root.join(".gitattributes"),
        "file.txt conflict-marker-size=10\n",
    )
    .unwrap();
    let path = root.join("file.txt");
    let conflict = std::fs::read_to_string(&path).unwrap();
    let (_, partial) = conflict.split_once('\n').unwrap();
    assert!(partial.contains("=======\n") && partial.contains(">>>>>>> "));
    std::fs::write(&path, partial).unwrap();
    assert!(super::resolve_conflict(resolve_worktree(root))
        .await
        .is_err());
    assert!(!git_stdout(root, &["ls-files", "-u", "--", "file.txt"]).is_empty());
}

#[tokio::test]
async fn a_heading_matching_custom_marker_width_can_be_staged() {
    let directory = tempdir().unwrap();
    let root = directory.path();
    create_merge_conflict(root, false);
    std::fs::write(
        root.join(".gitattributes"),
        "file.txt conflict-marker-size=10\n",
    )
    .unwrap();
    let path = root.join("file.txt");
    for partial in [
        "<<<<<<<<<< ours\n==========\n",
        "==========\n>>>>>>>>>> theirs\n",
        "<<<<<<<<<< ours\n>>>>>>>>>> theirs\n",
    ] {
        std::fs::write(&path, partial).unwrap();
        assert!(super::resolve_conflict(resolve_worktree(root))
            .await
            .is_err());
    }
    let text = "Resolution\n==========\n\nAgreed\n";
    std::fs::write(&path, text).unwrap();
    super::resolve_conflict(resolve_worktree(root))
        .await
        .unwrap();
    assert_eq!(git_stdout(root, &["show", ":file.txt"]), text);
}

#[tokio::test]
async fn conflict_blocks_survive_unrelated_lines_inside_the_merge() {
    for body in ["Heading\n===\n", "< 20\n"] {
        let directory = tempdir().unwrap();
        let root = directory.path();
        create_merge_conflict(root, false);
        std::fs::write(
            root.join(".gitattributes"),
            "file.txt conflict-marker-size=10\n",
        )
        .unwrap();
        let file = root.join("file.txt");
        let text = std::fs::read_to_string(&file)
            .unwrap()
            .replace("theirs\n", body);
        std::fs::write(file, text).unwrap();
        assert!(super::resolve_conflict(resolve_worktree(root))
            .await
            .is_err());
        assert!(!git_stdout(root, &["ls-files", "-u", "--", "file.txt"]).is_empty());
    }
}

#[tokio::test]
async fn conflict_blocks_in_latin1_are_still_text_to_git() {
    let directory = tempdir().unwrap();
    let root = directory.path();
    init_test_repository(root, "base\n");
    test_git(root, &["checkout", "-qb", "incoming"]);
    std::fs::write(root.join("file.txt"), b"caf\xe9\n").unwrap();
    test_git(root, &["commit", "-qam", "incoming"]);
    test_git(root, &["checkout", "-q", "main"]);
    std::fs::write(root.join("file.txt"), "ours\n").unwrap();
    test_git(root, &["commit", "-qam", "ours"]);
    std::fs::write(
        root.join(".gitattributes"),
        "file.txt conflict-marker-size=10\n",
    )
    .unwrap();
    let output = Command::new("git")
        .args(["merge", "incoming"])
        .current_dir(root)
        .output()
        .unwrap();
    assert!(!output.status.success());
    assert!(std::fs::read(root.join("file.txt"))
        .unwrap()
        .starts_with(b"<<<<<<<<<< "));
    assert!(super::resolve_conflict(resolve_worktree(root))
        .await
        .is_err());
    assert!(!git_stdout(root, &["ls-files", "-u", "--", "file.txt"]).is_empty());
}

#[tokio::test]
async fn unrelated_single_character_quotations_can_be_staged() {
    let directory = tempdir().unwrap();
    let root = directory.path();
    create_merge_conflict(root, false);
    std::fs::write(
        root.join(".gitattributes"),
        "file.txt conflict-marker-size=10\n",
    )
    .unwrap();
    let text = "< Alice\nhello\n=\n> Bob\n";
    std::fs::write(root.join("file.txt"), text).unwrap();
    super::resolve_conflict(resolve_worktree(root))
        .await
        .unwrap();
    assert_eq!(git_stdout(root, &["show", ":file.txt"]), text);
}

#[tokio::test]
async fn unstaged_texture_copy_keeps_the_original_index_image() {
    let directory = tempdir().unwrap();
    let root = directory.path();
    init_test_repository(root, "base\n");
    let before = [0, 1, 2];
    std::fs::write(root.join("old.png"), before).unwrap();
    test_git(root, &["add", "old.png"]);
    test_git(root, &["commit", "-qm", "add texture"]);
    test_git(root, &["config", "status.renames", "copies"]);
    std::fs::copy(root.join("old.png"), root.join("new.png")).unwrap();
    test_git(root, &["add", "-N", "new.png"]);
    std::fs::write(root.join("old.png"), [0, 3, 4]).unwrap();
    let changes = git_stdout(root, &["status", "--porcelain"]);
    assert!(changes.contains("C old.png -> new.png"), "{changes}");
    let result = diff(GitDiffRequest {
        root_path: root.to_string_lossy().into(),
        path: Some("new.png".into()),
        original_path: Some("old.png".into()),
        staged: false,
    })
    .await
    .unwrap();
    assert_eq!(
        result.texture.unwrap().before.as_deref(),
        Some(before.as_slice())
    );
}

#[tokio::test]
async fn working_tree_resolution_checks_short_markers_after_attributes_change() {
    let directory = tempdir().unwrap();
    let root = directory.path();
    create_merge_conflict(root, false);
    std::fs::write(
        root.join(".gitattributes"),
        "file.txt conflict-marker-size=4\n",
    )
    .unwrap();
    test_git(root, &["checkout", "--conflict=merge", "--", "file.txt"]);
    let text = std::fs::read_to_string(root.join("file.txt")).unwrap();
    assert!(text.contains("<<<< "), "{text}");
    std::fs::write(
        root.join(".gitattributes"),
        "file.txt conflict-marker-size=10\n",
    )
    .unwrap();
    assert!(super::resolve_conflict(super::GitResolveRequest {
        root_path: root.to_string_lossy().into(),
        path: "file.txt".into(),
        resolution: super::GitConflictResolution::WorkingTree,
    })
    .await
    .is_err());
    assert!(!git_stdout(root, &["ls-files", "-u", "--", "file.txt"]).is_empty());
}

#[tokio::test]
async fn working_tree_resolution_checks_encoded_conflict_markers() {
    let directory = tempdir().unwrap();
    let root = directory.path();
    create_merge_conflict(root, false);
    std::fs::write(
        root.join(".gitattributes"),
        "file.txt working-tree-encoding=UTF-16 -diff conflict-marker-size=10\n",
    )
    .unwrap();
    test_git(root, &["checkout", "--conflict=merge", "--", "file.txt"]);
    let file = root.join("file.txt");
    let bytes = std::fs::read(&file).unwrap();
    assert!(bytes.starts_with(&[0xff, 0xfe]) || bytes.starts_with(&[0xfe, 0xff]));
    let resolution = || super::GitResolveRequest {
        root_path: root.to_string_lossy().into(),
        path: "file.txt".into(),
        resolution: super::GitConflictResolution::WorkingTree,
    };
    assert!(super::resolve_conflict(resolution()).await.is_err());
    assert!(!git_stdout(root, &["ls-files", "-u", "--", "file.txt"]).is_empty());
    let resolved: Vec<_> = "\u{feff}resolved\n"
        .encode_utf16()
        .flat_map(u16::to_le_bytes)
        .collect();
    std::fs::write(file, resolved).unwrap();
    super::resolve_conflict(resolution()).await.unwrap();
    assert_eq!(git_stdout(root, &["show", ":file.txt"]), "resolved\n");
}

#[tokio::test]
async fn working_tree_resolution_accepts_an_unrelated_quotation() {
    let directory = tempdir().unwrap();
    let root = directory.path();
    create_merge_conflict(root, false);
    std::fs::write(
        root.join(".gitattributes"),
        "file.txt conflict-marker-size=10\n",
    )
    .unwrap();
    std::fs::write(root.join("file.txt"), ">>>>>>>> quoted text\n").unwrap();
    super::resolve_conflict(super::GitResolveRequest {
        root_path: root.to_string_lossy().into(),
        path: "file.txt".into(),
        resolution: super::GitConflictResolution::WorkingTree,
    })
    .await
    .unwrap();
    assert_eq!(
        git_stdout(root, &["show", ":file.txt"]),
        ">>>>>>>> quoted text\n"
    );
}

#[tokio::test]
async fn unstaged_texture_rename_can_start_with_an_intent_to_add_entry() {
    let directory = tempdir().unwrap();
    let root = directory.path();
    init_test_repository(root, "base\n");
    let before = [0, 1, 2];
    std::fs::write(root.join("old.png"), before).unwrap();
    test_git(root, &["add", "old.png"]);
    test_git(root, &["commit", "-qm", "add texture"]);
    std::fs::rename(root.join("old.png"), root.join("new.png")).unwrap();
    test_git(root, &["add", "-N", "new.png"]);
    let changes = git_stdout(root, &["diff", "--name-status", "-M"]);
    assert!(changes.contains("R100"), "{changes}");
    let result = diff(GitDiffRequest {
        root_path: root.to_string_lossy().into(),
        path: Some("new.png".into()),
        original_path: Some("old.png".into()),
        staged: false,
    })
    .await
    .unwrap();
    let texture = result.texture.unwrap();
    assert_eq!(texture.before.as_deref(), Some(before.as_slice()));
    assert_eq!(texture.after.as_deref(), Some(before.as_slice()));
}
