use super::*;
use salp_fs::{CaselessFs, MemFs, ProjectFsExt};

fn project() -> Arc<dyn ProjectFs> {
    Arc::new(MemFs::with_files([
        ("config.json", "{}"),
        ("BP/entities/pig.json", "one\ntwo\nthree\nfour\n"),
        ("BP/items/sword.json", "sword\n"),
        ("RP/textures/pig.png", "png"),
        ("salp/.local/cache/db/lint.json", "memo"),
    ]))
}

async fn draft(base: &Arc<dyn ProjectFs>, id: &str) -> DraftFs {
    let draft = DraftFs::new(Arc::clone(base), id);
    draft.create("Test", None).await.unwrap();
    draft
}

async fn text(fs: &dyn ProjectFs, path: &str) -> Option<String> {
    fs.read_to_string(Utf8Path::new(path)).await.ok()
}

fn names(paths: &[Utf8PathBuf]) -> Vec<&str> {
    paths.iter().map(|path| path.as_str()).collect()
}

#[test]
fn draft_roots_are_addresses_below_a_project() {
    let root = draft_root("/home/me/moth", "glow_1");
    assert_eq!(root, "/home/me/moth/salp/.local/drafts/glow_1");
    assert_eq!(split_draft_root(&root), Some(("/home/me/moth", "glow_1")));
    assert_eq!(
        split_draft_root(r"C:\moth\salp\.local\drafts\glow"),
        Some((r"C:\moth", "glow"))
    );
    assert_eq!(
        split_draft_root("project/salp/.local/drafts/a"),
        Some(("project", "a"))
    );
    for root in [
        "/home/me/moth",
        "/home/me/moth/salp/.local/drafts",
        "/home/me/moth/salp/.local/drafts/",
        "/home/me/moth/salp/.local/drafts/..",
        "/home/me/moth/xsalp/.local/drafts/a",
        "ésalp/.local/drafts/a",
        "",
    ] {
        assert_eq!(split_draft_root(root), None, "{root}");
    }
}

#[tokio::test]
async fn a_draft_reads_its_changes_over_the_project() {
    let base = project();
    let draft = draft(&base, "a").await;
    draft
        .apply(vec![
            ("BP/entities/pig.json".into(), Some(b"changed\n".to_vec())),
            ("BP/blocks/new.json".into(), Some(b"new\n".to_vec())),
            ("BP/items/sword.json".into(), None),
        ])
        .await
        .unwrap();

    assert_eq!(
        text(&draft, "BP/entities/pig.json").await.unwrap(),
        "changed\n"
    );
    assert_eq!(text(&draft, "BP/items/sword.json").await, None);
    assert_eq!(text(&draft, "RP/textures/pig.png").await.unwrap(), "png");
    assert_eq!(
        names(
            &draft
                .walk_files_filtered(Utf8Path::new(""), &["salp"])
                .await
                .unwrap()
        ),
        [
            "BP/blocks/new.json",
            "BP/entities/pig.json",
            "RP/textures/pig.png",
            "config.json"
        ]
    );
    let listed = draft.read_dir(Utf8Path::new("BP")).await.unwrap();
    assert_eq!(
        listed
            .iter()
            .map(|entry| (entry.name.as_str(), entry.is_dir))
            .collect::<Vec<_>>(),
        [("blocks", true), ("entities", true), ("items", true)]
    );
    assert!(draft.is_dir(Utf8Path::new("BP/blocks")).await.unwrap());
    let found = draft
        .metadata_batch(&["BP/blocks".into(), "BP/items/sword.json".into()])
        .await
        .unwrap();
    assert!(found[0].as_ref().unwrap().is_dir && found[1].is_none());
    let batch = [
        Utf8PathBuf::from("BP/items/sword.json"),
        "RP/textures/pig.png".into(),
        "BP/blocks/new.json".into(),
    ];
    let read = draft.read_batch_with_metadata(&batch).await.unwrap();
    assert!(read[0].is_err());
    assert_eq!(read[1].as_ref().unwrap().0, b"png");
    assert_eq!(read[2].as_ref().unwrap().0, b"new\n");

    // The project itself is untouched, and its caches are shared.
    assert_eq!(
        text(base.as_ref(), "BP/items/sword.json").await.unwrap(),
        "sword\n"
    );
    assert_eq!(text(base.as_ref(), "BP/blocks/new.json").await, None);
    assert_eq!(
        text(&draft, "salp/.local/cache/db/lint.json")
            .await
            .unwrap(),
        "memo"
    );
}

#[tokio::test]
async fn drafts_are_separate_and_follow_project_edits_elsewhere() {
    let base = project();
    let (one, two) = (draft(&base, "one").await, draft(&base, "two").await);
    one.write_string(Utf8Path::new("BP/items/sword.json"), "one\n")
        .await
        .unwrap();
    base.write_string(Utf8Path::new("BP/entities/pig.json"), "live\n")
        .await
        .unwrap();
    assert_eq!(text(&two, "BP/items/sword.json").await.unwrap(), "sword\n");
    assert_eq!(text(&one, "BP/entities/pig.json").await.unwrap(), "live\n");
    let listed = DraftFs::list(&base).await.unwrap();
    assert_eq!(listed.iter().map(|info| info.files).sum::<usize>(), 1);
}

#[tokio::test]
async fn another_handle_reads_and_continues_a_stored_draft() {
    let base = project();
    let first = draft(&base, "a").await;
    first
        .write_string(Utf8Path::new("a.txt"), "1")
        .await
        .unwrap();
    let second = DraftFs::new(Arc::clone(&base), "a");
    assert_eq!(text(&second, "a.txt").await.unwrap(), "1");
    second
        .write_string(Utf8Path::new("b.txt"), "2")
        .await
        .unwrap();
    // A change first picks up what the other process stored.
    first
        .write_string(Utf8Path::new("c.txt"), "3")
        .await
        .unwrap();
    assert_eq!(first.changes().await.unwrap().len(), 3);
    second.refresh().await.unwrap();
    assert_eq!(text(&second, "c.txt").await.unwrap(), "3");

    first.delete().await.unwrap();
    assert!(second.refresh().await.is_err());
    assert!(DraftFs::list(&base).await.unwrap().is_empty());
    let unknown = DraftFs::new(base, "nope");
    assert!(matches!(
        unknown.read(Utf8Path::new("config.json")).await,
        Err(FsError::NotFound { .. })
    ));
}

#[tokio::test]
async fn editing_back_to_the_start_is_no_change() {
    let base = project();
    let draft = draft(&base, "a").await;
    let path = Utf8Path::new("BP/items/sword.json");
    draft.write_string(path, "axe\n").await.unwrap();
    draft.write_string(path, "sword\n").await.unwrap();
    draft.write_string(Utf8Path::new("x"), "x").await.unwrap();
    draft.remove_file(Utf8Path::new("x")).await.unwrap();
    assert!(draft.changes().await.unwrap().is_empty());
}

#[tokio::test]
async fn directories_are_removed_moved_and_recreated() {
    let base = project();
    let draft = draft(&base, "a").await;
    draft
        .rename(Utf8Path::new("BP/entities"), Utf8Path::new("BP/mobs"))
        .await
        .unwrap();
    assert!(draft
        .exists(Utf8Path::new("BP/mobs/pig.json"))
        .await
        .unwrap());
    draft
        .remove_dir_all(Utf8Path::new("BP/items"))
        .await
        .unwrap();
    assert!(!draft.exists(Utf8Path::new("BP/items")).await.unwrap());
    // A file the project adds later in a removed folder stays hidden.
    base.write_string(Utf8Path::new("BP/items/late.json"), "x")
        .await
        .unwrap();
    assert!(!draft
        .exists(Utf8Path::new("BP/items/late.json"))
        .await
        .unwrap());
    draft
        .write_string(Utf8Path::new("BP/items/axe.json"), "axe")
        .await
        .unwrap();
    let items = draft.read_dir(Utf8Path::new("BP/items")).await.unwrap();
    assert_eq!(
        items
            .iter()
            .map(|entry| entry.name.as_str())
            .collect::<Vec<_>>(),
        ["axe.json"]
    );
    draft
        .create_dir_all(Utf8Path::new("BP/empty/deep"))
        .await
        .unwrap();
    assert!(draft.is_dir(Utf8Path::new("BP/empty")).await.unwrap());
}

#[tokio::test]
async fn paths_outside_the_project_files_are_refused() {
    let base = project();
    let draft = draft(&base, "a").await;
    for path in ["../out", "/etc/passwd", "BP/../../out", "", "."] {
        assert!(
            draft.write(Utf8Path::new(path), b"x").await.is_err(),
            "{path}"
        );
    }
    assert!(draft
        .apply(vec![
            ("ok".into(), Some(vec![])),
            ("../no".into(), Some(vec![]))
        ])
        .await
        .is_err());
    assert!(draft.changes().await.unwrap().is_empty());
}

#[tokio::test]
async fn keep_merges_and_leaves_conflicts_in_the_draft() {
    let base = project();
    let draft = draft(&base, "a").await;
    draft
        .apply(vec![
            (
                "BP/entities/pig.json".into(),
                Some(b"ONE\ntwo\nthree\nfour\n".to_vec()),
            ),
            ("BP/items/sword.json".into(), Some(b"axe\n".to_vec())),
            ("RP/textures/pig.png".into(), None),
            ("BP/new.json".into(), Some(b"new".to_vec())),
        ])
        .await
        .unwrap();
    base.write_string(
        Utf8Path::new("BP/entities/pig.json"),
        "one\ntwo\nthree\nFOUR\n",
    )
    .await
    .unwrap();
    base.write_string(Utf8Path::new("BP/items/sword.json"), "bow\n")
        .await
        .unwrap();

    let kept = draft.keep(None, None).await.unwrap();
    assert_eq!(kept.written, ["BP/entities/pig.json", "BP/new.json"]);
    assert_eq!(kept.deleted, ["RP/textures/pig.png"]);
    assert_eq!(kept.conflicts.len(), 1);
    assert_eq!(
        text(base.as_ref(), "BP/entities/pig.json").await.unwrap(),
        "ONE\ntwo\nthree\nFOUR\n"
    );
    assert_eq!(
        text(base.as_ref(), "BP/items/sword.json").await.unwrap(),
        "bow\n"
    );
    assert_eq!(draft.changes().await.unwrap().len(), 1);

    let path = ["BP/items/sword.json".to_owned()];
    draft
        .keep(Some(&path), Some(DraftSide::Draft))
        .await
        .unwrap();
    assert_eq!(
        text(base.as_ref(), "BP/items/sword.json").await.unwrap(),
        "axe\n"
    );
    assert!(draft.changes().await.unwrap().is_empty());
}

#[tokio::test]
async fn checkpoints_show_and_undo_later_changes() {
    let base = project();
    let draft = draft(&base, "a").await;
    let sword = Utf8Path::new("BP/items/sword.json");
    draft.checkpoint("t1").await.unwrap();
    draft.write_string(sword, "axe\n").await.unwrap();
    draft.checkpoint("t2").await.unwrap();
    draft.write_string(sword, "bow\n").await.unwrap();
    draft.write_string(Utf8Path::new("new"), "n").await.unwrap();

    let since = draft.changes_since("t2").await.unwrap();
    assert_eq!(since.len(), 2);
    assert_eq!(since[0].before.as_deref(), Some(b"axe\n".as_slice()));
    assert_eq!(
        draft.changes_since("t1").await.unwrap()[0]
            .before
            .as_deref(),
        Some(b"sword\n".as_slice())
    );

    // A file kept meanwhile is the same as before, not back at its start.
    draft.keep(Some(&[sword.to_string()]), None).await.unwrap();
    let since = draft.changes_since("t2").await.unwrap();
    assert_eq!(since[0].before.as_deref(), Some(b"axe\n".as_slice()));
    assert_eq!(since[0].after.as_deref(), Some(b"bow\n".as_slice()));

    // Restoring works from storage too.
    let reopened = DraftFs::new(Arc::clone(&base), "a");
    reopened.restore("t2").await.unwrap();
    assert_eq!(text(&reopened, sword.as_str()).await.unwrap(), "axe\n");
    assert_eq!(reopened.checkpoints().await.unwrap(), ["t1"]);
    reopened.restore("t1").await.unwrap();
    assert!(reopened.changes().await.unwrap().is_empty());
    assert!(reopened.restore("t2").await.is_err());
}

#[tokio::test]
async fn discard_drops_named_files_or_everything() {
    let base = project();
    let draft = draft(&base, "a").await;
    draft
        .apply(vec![
            ("a".into(), Some(vec![1])),
            ("b".into(), Some(vec![2])),
        ])
        .await
        .unwrap();
    draft.discard(Some(&["a".into()])).await.unwrap();
    assert_eq!(draft.changes().await.unwrap()[0].path, "b");
    draft.discard(None).await.unwrap();
    assert!(draft.changes().await.unwrap().is_empty());
}

#[tokio::test]
async fn caches_of_the_projects_own_listing_are_not_shared() {
    let base = project();
    let record = Utf8Path::new("salp/.local/cache/discovery/sources.json");
    base.write(record, b"project").await.unwrap();
    let draft = draft(&base, "a").await;
    assert!(draft.read(record).await.is_err());
    draft.write(record, b"draft").await.unwrap();
    assert_eq!(base.read(record).await.unwrap(), b"project");
    let memo = Utf8Path::new("salp/.local/cache/db/other.json");
    draft.write(memo, b"shared").await.unwrap();
    assert_eq!(base.read(memo).await.unwrap(), b"shared");
}

#[test]
fn changes_count_their_lines() {
    let change = |before: Option<&[u8]>, after: Option<&[u8]>| DraftChange {
        path: "a".into(),
        revision: String::new(),
        before: before.map(Arc::from),
        after: after.map(Arc::from),
    };
    assert_eq!(
        change(Some(b"a\nb\nc\n"), Some(b"a\nB\nc\nd\n")).line_counts(),
        (2, 1)
    );
    assert_eq!(change(None, Some(b"a\nb\n")).line_counts(), (2, 0));
    assert_eq!(change(Some(b"a\0"), None).line_counts(), (0, 0));
}

#[cfg(feature = "native")]
#[tokio::test]
async fn a_folder_follows_the_draft_and_gives_back_changes() {
    let root = tempfile::tempdir().unwrap();
    let base: Arc<dyn ProjectFs> = Arc::new(salp_fs::NativeFs::new(root.path()));
    for (path, text) in [
        ("config.json", "{}"),
        ("BP/a.json", "a"),
        ("BP/b.json", "b"),
        ("dist/out.json", "output"),
        ("BP/functions/target/select.mcfunction", "say hi"),
    ] {
        base.write(Utf8Path::new(path), text.as_bytes())
            .await
            .unwrap();
    }
    let draft = draft(&base, "a").await;
    draft
        .apply(vec![
            ("BP/a.json".into(), Some(b"draft a".to_vec())),
            ("BP/b.json".into(), None),
        ])
        .await
        .unwrap();
    let (folder, taken) = draft.sync_folder().await.unwrap();
    assert_eq!(taken, Vec::<String>::new());
    let at = |path: &str| root.path().join(folder.as_str()).join(path);
    assert_eq!(std::fs::read_to_string(at("BP/a.json")).unwrap(), "draft a");
    assert!(!at("BP/b.json").exists());
    assert!(!at("dist").exists());
    assert!(at("BP/functions/target/select.mcfunction").exists());
    assert!(draft.has_folder().await.unwrap());

    std::fs::write(at("BP/new.json"), "from a script").unwrap();
    std::fs::write(at("BP/functions/target/new.mcfunction"), "say new").unwrap();
    std::fs::remove_file(at("config.json")).unwrap();
    draft.discard(Some(&["BP/a.json".into()])).await.unwrap();
    let (_, taken) = draft.sync_folder().await.unwrap();
    assert_eq!(
        taken,
        [
            "BP/functions/target/new.mcfunction",
            "BP/new.json",
            "config.json"
        ]
    );
    assert_eq!(text(&draft, "BP/new.json").await.unwrap(), "from a script");
    assert!(!draft.exists(Utf8Path::new("config.json")).await.unwrap());
    assert_eq!(std::fs::read_to_string(at("BP/a.json")).unwrap(), "a");
    assert_eq!(
        std::fs::read_to_string(root.path().join("config.json")).unwrap(),
        "{}"
    );
    assert_eq!(draft.sync_folder().await.unwrap().1, Vec::<String>::new());

    // A file the draft holds itself is not written back over what a program made of it.
    std::fs::write(at("BP/a.json"), "script a").unwrap();
    let written = std::fs::metadata(at("BP/a.json")).unwrap().modified();
    assert_eq!(draft.sync_folder().await.unwrap().1, ["BP/a.json"]);
    assert_eq!(text(&draft, "BP/a.json").await.unwrap(), "script a");
    assert_eq!(
        std::fs::metadata(at("BP/a.json"))
            .unwrap()
            .modified()
            .unwrap(),
        written.unwrap()
    );
    assert_eq!(draft.sync_folder().await.unwrap().1, Vec::<String>::new());
}

#[tokio::test]
async fn contents_nothing_refers_to_are_deleted() {
    let base = project();
    let draft = draft(&base, "a").await;
    let path = Utf8Path::new("BP/new.json");
    let blobs = || async {
        let directory = Utf8Path::new("salp/.local/drafts/a/blobs");
        base.read_dir(directory).await.unwrap().len()
    };
    draft.write_string(path, "first").await.unwrap();
    draft.checkpoint("t1").await.unwrap();
    for version in 0..20 {
        draft
            .write_string(path, &format!("version {version}"))
            .await
            .unwrap();
    }
    // The checkpoint's, the current one, and the one before it until the next change.
    assert_eq!(blobs().await, 3);
    draft.write_string(path, "version 18").await.unwrap();
    assert_eq!(text(&draft, "BP/new.json").await.unwrap(), "version 18");
    let reopened = DraftFs::new(Arc::clone(&base), "a");
    assert_eq!(text(&reopened, "BP/new.json").await.unwrap(), "version 18");
    reopened.restore("t1").await.unwrap();
    assert_eq!(text(&reopened, "BP/new.json").await.unwrap(), "first");
}

#[tokio::test]
async fn the_projects_files_show_again_after_a_directory_was_removed() {
    let sword = "BP/items/sword.json";
    let base = project();
    let draft = draft(&base, "a").await;
    let items = Utf8Path::new("BP/items");

    draft.remove_dir_all(items).await.unwrap();
    draft
        .write_string(Utf8Path::new(sword), "sword\n")
        .await
        .unwrap();
    assert!(draft.changes().await.unwrap().is_empty());
    assert_eq!(text(&draft, sword).await.unwrap(), "sword\n");

    draft.remove_dir_all(items).await.unwrap();
    draft.discard(Some(&[sword.to_owned()])).await.unwrap();
    assert_eq!(text(&draft, sword).await.unwrap(), "sword\n");

    draft.remove_dir_all(items).await.unwrap();
    draft.keep(None, None).await.unwrap();
    assert_eq!(text(base.as_ref(), sword).await, None);
    base.write_string(Utf8Path::new(sword), "back")
        .await
        .unwrap();
    assert_eq!(text(&draft, sword).await.unwrap(), "back");
}

#[tokio::test]
async fn an_unreadable_draft_does_not_hide_the_others() {
    let base = project();
    draft(&base, "good").await;
    base.write_string(Utf8Path::new("salp/.local/drafts/bad/draft.json"), "{")
        .await
        .unwrap();
    let listed = DraftFs::list(&base).await.unwrap();
    assert_eq!(listed.len(), 1);
    assert_eq!(listed[0].id, "good");
}

#[tokio::test]
async fn changing_the_salp_folder_leaves_its_internal_folder_to_the_project() {
    let base: Arc<dyn ProjectFs> = Arc::new(MemFs::with_files([
        ("salp/extensions/a/manifest.json", "{}"),
        ("salp/notes.txt", "BP/**\n"),
        ("salp/.local/cache/db/lint.json", "memo"),
    ]));
    let memo = Utf8Path::new("salp/.local/cache/db/lint.json");

    let moved = draft(&base, "moved").await;
    moved
        .rename(Utf8Path::new("salp"), Utf8Path::new("other"))
        .await
        .unwrap();
    assert_eq!(text(&moved, "other/notes.txt").await.unwrap(), "BP/**\n");
    assert!(!moved.exists(Utf8Path::new("other/.local")).await.unwrap());

    let removed = draft(&base, "removed").await;
    removed.remove_dir_all(Utf8Path::new("salp")).await.unwrap();
    assert_eq!(text(&removed, "salp/notes.txt").await, None);
    assert_eq!(removed.changes().await.unwrap().len(), 2);
    let read = removed
        .read_batch_with_metadata(&[memo.to_owned()])
        .await
        .unwrap();
    assert_eq!(read[0].as_ref().unwrap().0, b"memo");

    // The folder for other programs holds the user's files only.
    let whole = draft(&base, "whole").await;
    let (folder, _) = whole.sync_folder().await.unwrap();
    assert!(base.exists(&folder.join("salp/notes.txt")).await.unwrap());
    assert!(!base.exists(&folder.join("salp/.local")).await.unwrap());
}

#[tokio::test]
async fn a_draft_folder_skips_every_internal_folder_but_no_folder_of_the_users() {
    let base: Arc<dyn ProjectFs> = Arc::new(MemFs::with_files([
        ("salp/backups/notes.json", "{}"),
        ("salp/.local/cache/a.json", "{}"),
        ("examples/pig/salp/notes.txt", "BP/**\n"),
        ("examples/pig/salp/.local/cache/a.json", "{}"),
    ]));
    let draft = draft(&base, "a").await;
    let (folder, _) = draft.sync_folder().await.unwrap();
    let files = base.walk_files(&folder).await.unwrap();
    let files = files
        .iter()
        .map(|file| file.strip_prefix(&folder).unwrap().as_str())
        .collect::<Vec<_>>();
    assert_eq!(
        files,
        ["examples/pig/salp/notes.txt", "salp/backups/notes.json"]
    );
    assert_eq!(draft.sync_folder().await.unwrap().1, Vec::<String>::new());
}

#[cfg(unix)]
#[tokio::test]
async fn a_failed_write_keeps_only_its_own_change_in_the_draft() {
    use std::os::unix::fs::PermissionsExt;
    let dir = tempfile::tempdir().unwrap();
    let base: Arc<dyn ProjectFs> = Arc::new(salp_fs::NativeFs::new(dir.path()));
    for path in ["BP/a.txt", "BP/gone.txt", "BP/locked/b.txt"] {
        base.write_string(Utf8Path::new(path), "old").await.unwrap();
    }
    let draft = draft(&base, "a").await;
    draft
        .apply(vec![
            ("BP/a.txt".into(), Some(b"new".to_vec())),
            ("BP/gone.txt".into(), None),
            ("BP/locked/c.txt".into(), Some(b"new".to_vec())),
            ("BP/z.txt".into(), Some(b"new".to_vec())),
        ])
        .await
        .unwrap();
    let locked = dir.path().join("BP/locked");
    std::fs::set_permissions(&locked, std::fs::Permissions::from_mode(0o555)).unwrap();
    assert!(draft.keep(None, None).await.is_err());
    std::fs::set_permissions(&locked, std::fs::Permissions::from_mode(0o755)).unwrap();

    let left = draft.changes().await.unwrap();
    let left: Vec<_> = left.iter().map(|change| change.path.as_str()).collect();
    assert_eq!(left, ["BP/locked/c.txt"]);
    assert_eq!(text(&*base, "BP/a.txt").await.unwrap(), "new");
    assert_eq!(text(&*base, "BP/z.txt").await.unwrap(), "new");
    assert!(!dir.path().join("BP/gone.txt").exists());
}

/// On volumes that ignore case, the old and the new name are one file.
#[tokio::test]
async fn a_rename_that_only_changes_case_keeps_the_file() {
    for edited in [false, true] {
        let dir = tempfile::tempdir().unwrap();
        let base: Arc<dyn ProjectFs> = Arc::new(salp_fs::NativeFs::new(dir.path()));
        let (old, new) = (Utf8Path::new("BP/pig.json"), Utf8Path::new("BP/Pig.json"));
        base.write_string(old, "old").await.unwrap();
        let draft = draft(&base, "a").await;
        let (folder, _) = draft.sync_folder().await.unwrap();
        draft.rename(old, new).await.unwrap();
        let expected = if edited { "new" } else { "old" };
        if edited {
            draft.write_string(new, "new").await.unwrap();
        }
        let listed = draft.walk_files(Utf8Path::new("BP")).await.unwrap();
        assert_eq!(names(&listed), ["BP/Pig.json"], "edited: {edited}");

        draft.sync_folder().await.unwrap();
        let listed = base.walk_files(&folder).await.unwrap();
        assert_eq!(listed, [folder.join(new)], "edited: {edited}");
        assert_eq!(
            text(&*base, folder.join(new).as_str()).await.unwrap(),
            expected
        );
        assert!(draft.sync_folder().await.unwrap().1.is_empty());

        draft.keep(None, None).await.unwrap();
        let listed = base.walk_files(Utf8Path::new("BP")).await.unwrap();
        assert_eq!(names(&listed), ["BP/Pig.json"], "edited: {edited}");
        assert_eq!(text(&*base, new.as_str()).await.unwrap(), expected);
    }
}

#[tokio::test]
async fn keeping_a_case_only_rename_under_a_numeric_project_preserves_the_contents() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().join("2026");
    std::fs::create_dir(&root).unwrap();
    let base: Arc<dyn ProjectFs> = Arc::new(salp_fs::NativeFs::new(&root));
    let old = Utf8Path::new("BP/pig.json");
    let new = Utf8Path::new("BP/Pig.json");
    base.write_string(old, "original").await.unwrap();
    let draft = draft(&base, "a").await;
    draft.rename(old, new).await.unwrap();
    draft.keep(None, None).await.unwrap();
    assert_eq!(
        text(&*base, new.as_str()).await.as_deref(),
        Some("original")
    );
    assert_eq!(
        names(&base.walk_files(Utf8Path::new("BP")).await.unwrap()),
        ["BP/Pig.json"]
    );
}

/// A project on a volume with room for `room` more bytes. Only a file that is saved
/// keeps its text when the new one doesn't fit.
struct FullFs {
    inner: MemFs,
    room: std::sync::atomic::AtomicI64,
}

impl ProjectFs for FullFs {
    fn read<'a>(&'a self, path: &'a Utf8Path) -> FsFuture<'a, Vec<u8>> {
        self.inner.read(path)
    }
    fn write<'a>(&'a self, path: &'a Utf8Path, bytes: &'a [u8]) -> FsFuture<'a, ()> {
        Box::pin(async move {
            let saved = self.save(path, bytes).await;
            if saved.is_err() {
                self.inner.write(path, b"").await?;
            }
            saved
        })
    }
    fn save<'a>(&'a self, path: &'a Utf8Path, bytes: &'a [u8]) -> FsFuture<'a, ()> {
        Box::pin(async move {
            if !is_internal(path.as_str()) {
                let before = self.inner.read(path).await.unwrap_or_default();
                let needed = bytes.len() as i64 - before.len() as i64;
                if self.room.fetch_sub(needed, Ordering::SeqCst) < needed {
                    self.room.fetch_add(needed, Ordering::SeqCst);
                    return Err(FsError::Other("no space left on device".into()));
                }
            }
            self.inner.write(path, bytes).await
        })
    }
    fn remove_file<'a>(&'a self, path: &'a Utf8Path) -> FsFuture<'a, ()> {
        self.inner.remove_file(path)
    }
    fn create_dir_all<'a>(&'a self, path: &'a Utf8Path) -> FsFuture<'a, ()> {
        self.inner.create_dir_all(path)
    }
    fn remove_dir_all<'a>(&'a self, path: &'a Utf8Path) -> FsFuture<'a, ()> {
        self.inner.remove_dir_all(path)
    }
    fn exists<'a>(&'a self, path: &'a Utf8Path) -> FsFuture<'a, bool> {
        self.inner.exists(path)
    }
    fn is_dir<'a>(&'a self, path: &'a Utf8Path) -> FsFuture<'a, bool> {
        self.inner.is_dir(path)
    }
    fn read_dir<'a>(&'a self, path: &'a Utf8Path) -> FsFuture<'a, Vec<DirEntry>> {
        self.inner.read_dir(path)
    }
}

#[tokio::test]
async fn keeping_on_a_full_disk_empties_no_file() {
    let paths = (0..200).map(|index| format!("BP/{index}.txt"));
    let paths = paths.collect::<Vec<_>>();
    let base: Arc<dyn ProjectFs> = Arc::new(FullFs {
        inner: MemFs::with_files(paths.iter().map(|path| (path.as_str(), "old"))),
        room: 250.into(),
    });
    let draft = draft(&base, "a").await;
    let edits = paths
        .iter()
        .map(|path| (path.into(), Some(b"longer".to_vec())))
        .collect();
    draft.apply(edits).await.unwrap();
    assert!(draft.keep(None, None).await.is_err());

    let left = draft.changes().await.unwrap();
    assert!(left.len() > 100 && left.len() < 200, "{}", left.len());
    for path in &paths {
        let waits = left.iter().any(|change| change.path == *path);
        let expected = if waits { "old" } else { "longer" };
        assert_eq!(text(&*base, path).await.unwrap(), expected, "{path}");
    }
}

#[cfg(feature = "native")]
#[tokio::test]
async fn keeping_the_new_name_then_the_old_one_preserves_the_file() {
    let dir = tempfile::tempdir().unwrap();
    let base: Arc<dyn ProjectFs> = Arc::new(salp_fs::NativeFs::new(dir.path()));
    base.write_string(Utf8Path::new("pig.json"), "original")
        .await
        .unwrap();
    let draft = draft(&base, "a").await;
    draft
        .rename(Utf8Path::new("pig.json"), Utf8Path::new("Pig.json"))
        .await
        .unwrap();
    for path in ["Pig.json", "pig.json"] {
        draft.keep(Some(&[path.into()]), None).await.unwrap();
    }
    assert_eq!(text(&*base, "Pig.json").await.as_deref(), Some("original"));
    assert!(draft.changes().await.unwrap().is_empty());
}

#[cfg(feature = "native")]
#[tokio::test]
async fn keeping_a_unicode_case_rename_preserves_the_file() {
    let dir = tempfile::tempdir().unwrap();
    let base: Arc<dyn ProjectFs> = Arc::new(salp_fs::NativeFs::new(dir.path()));
    base.write_string(Utf8Path::new("ä.json"), "original")
        .await
        .unwrap();
    let draft = draft(&base, "a").await;
    draft
        .rename(Utf8Path::new("ä.json"), Utf8Path::new("Ä.json"))
        .await
        .unwrap();
    draft.keep(None, None).await.unwrap();
    assert_eq!(text(&*base, "Ä.json").await.as_deref(), Some("original"));
}

#[tokio::test]
async fn keeping_binary_changes_does_not_merge_lines() {
    let base = project();
    let path = Utf8Path::new("file.bin");
    base.write(path, b"a\0\nb\nc\n").await.unwrap();
    let draft = draft(&base, "a").await;
    draft.write(path, b"A\0\nb\nc\n").await.unwrap();
    base.write(path, b"a\0\nb\nC\n").await.unwrap();
    assert!(!draft.changes().await.unwrap()[0].is_text());
    assert_eq!(draft.keep(None, None).await.unwrap().conflicts.len(), 1);
    assert_eq!(base.read(path).await.unwrap(), b"a\0\nb\nC\n");
    draft.keep(None, Some(DraftSide::Draft)).await.unwrap();
    assert_eq!(base.read(path).await.unwrap(), b"A\0\nb\nc\n");
}

async fn overlapping_writes(base: Arc<dyn ProjectFs>, other: Arc<dyn ProjectFs>) {
    let first = draft(&base, "a").await;
    let second = DraftFs::new(other, "a");
    let writing = first.begin_write().await.unwrap();
    let edit = || vec![("b.txt".into(), Some(b"two".to_vec()))];
    let save_first = writing.apply(vec![("a.txt".into(), Some(b"one".to_vec()))]);
    if base.native_root().is_some() {
        let concurrent = second.apply(edit()).await;
        save_first.await.unwrap();
        if concurrent.is_err() {
            second.apply(edit()).await.unwrap();
        }
    } else {
        // With an unlocked MemFs the second edit completes in the first
        // poll, before the first handle publishes its stale manifest.
        let (second, first) = tokio::join!(biased; second.apply(edit()), save_first);
        second.unwrap();
        first.unwrap();
    }
    first.refresh().await.unwrap();
    second.refresh().await.unwrap();
    for fs in [&first, &second] {
        assert_eq!(text(fs, "a.txt").await.as_deref(), Some("one"));
        assert_eq!(text(fs, "b.txt").await.as_deref(), Some("two"));
    }
}

#[tokio::test]
async fn two_handles_cannot_overwrite_the_same_revision() {
    let base = project();
    overlapping_writes(base.clone(), base).await;
}

#[cfg(feature = "native")]
#[tokio::test]
async fn two_native_handles_cannot_overwrite_the_same_revision() {
    let dir = tempfile::tempdir().unwrap();
    let open = || Arc::new(salp_fs::NativeFs::new(dir.path())) as Arc<dyn ProjectFs>;
    overlapping_writes(open(), open()).await;
}

#[cfg(feature = "native")]
#[tokio::test]
async fn partial_keep_of_a_rename_checks_the_original_for_conflicts() {
    let dir = tempfile::tempdir().unwrap();
    let base: Arc<dyn ProjectFs> = Arc::new(salp_fs::NativeFs::new(dir.path()));
    let old = Utf8Path::new("pig.json");
    base.write(old, b"old").await.unwrap();
    if !base.case_insensitive().await.unwrap() {
        return;
    }
    let draft = draft(&base, "a").await;
    draft.rename(old, Utf8Path::new("Pig.json")).await.unwrap();
    base.write(old, b"project").await.unwrap();
    let selection = ["Pig.json".to_owned()];
    let kept = draft.keep(Some(&selection), None).await.unwrap();
    assert_eq!(kept.conflicts.len(), 1);
    assert_eq!(draft.changes().await.unwrap().len(), 2);
    assert_eq!(base.read(old).await.unwrap(), b"project");
    draft
        .keep(Some(&selection), Some(DraftSide::Project))
        .await
        .unwrap();
    assert!(draft.changes().await.unwrap().is_empty());
    assert_eq!(base.read(old).await.unwrap(), b"project");
}

/// Keep `one` and `other`, which may be one file on disk, and check that what
/// didn't reach the project is still in the draft.
#[cfg(feature = "native")]
async fn keep_both(base: &Arc<dyn ProjectFs>, one: &str, other: &str) -> DraftKept {
    let draft = draft(base, "a").await;
    draft.write(Utf8Path::new(one), b"one").await.unwrap();
    draft.write(Utf8Path::new(other), b"other").await.unwrap();
    let kept = draft.keep(None, None).await.unwrap();
    let left = draft.changes().await.unwrap();
    for (path, content) in [(one, "one"), (other, "other")] {
        let conflict = kept.conflicts.iter().any(|conflict| conflict.path == path);
        assert_ne!(conflict, kept.written.iter().any(|written| written == path));
        assert_eq!(left.iter().any(|change| change.path == path), conflict);
        let seen: &dyn ProjectFs = if conflict { &draft } else { &**base };
        assert_eq!(text(seen, path).await.as_deref(), Some(content), "{path}");
    }
    kept
}

#[cfg(feature = "native")]
#[tokio::test]
async fn drafts_that_are_one_file_on_disk_do_not_replace_each_other() {
    for (one, other) in [
        ("caf\u{e9}/a.txt", "cafe\u{301}/a.txt"),
        ("Folder/a.txt", "folder/a.txt"),
        ("caf\u{e9}.txt", "cafe\u{301}.txt"),
        ("BP/Pig.json", "BP/pig.json"),
        ("S.json", "\u{17f}.json"),
    ] {
        for exists in [false, true] {
            let dir = tempfile::tempdir().unwrap();
            let base: Arc<dyn ProjectFs> = Arc::new(salp_fs::NativeFs::new(dir.path()));
            let mut same = false;
            if exists {
                base.write(Utf8Path::new(one), b"project").await.unwrap();
                same = base.exists(Utf8Path::new(other)).await.unwrap();
            }
            let kept = keep_both(&base, one, other).await;
            if exists {
                assert_eq!(kept.conflicts.len(), usize::from(same), "{one}");
            }
            for conflict in kept.conflicts {
                let written = &kept.written[0];
                let expected = format!("`{written}` is the same file on this disk.");
                assert_eq!(conflict.reason, expected);
            }
        }
    }
}

#[cfg(unix)]
#[cfg(feature = "native")]
#[tokio::test]
async fn drafts_that_are_one_file_through_a_link_do_not_replace_each_other() {
    for (link, target, one, other) in [
        ("alias", "authored", "BP/alias/x.json", "BP/authored/x.json"),
        // In a folder that the draft creates.
        (
            "alias",
            "authored",
            "BP/alias/new/x.json",
            "BP/authored/new/x.json",
        ),
        // Also when the folder it leads to doesn't exist yet.
        ("alias", "later", "BP/alias/x.json", "BP/later/x.json"),
        (
            "alias",
            "later",
            "BP/alias/new/x.json",
            "BP/later/new/x.json",
        ),
        (
            "alias",
            "later",
            "BP/alias/\u{e9}.json",
            "BP/later/\u{e9}.json",
        ),
        // With another case where the disk ignores it.
        ("alias", "authored", "BP/alias/X.json", "BP/authored/x.json"),
        // Also when the file it leads to doesn't exist yet.
        ("alias.json", "x.json", "BP/alias.json", "BP/x.json"),
    ] {
        for exists in [false, true] {
            let dir = tempfile::tempdir().unwrap();
            let base: Arc<dyn ProjectFs> = Arc::new(salp_fs::NativeFs::new(dir.path()));
            std::fs::create_dir_all(dir.path().join("BP/authored")).unwrap();
            if exists {
                base.write(Utf8Path::new(other), b"project").await.unwrap();
            }
            std::os::unix::fs::symlink(target, dir.path().join("BP").join(link)).unwrap();
            let same = !one.ends_with("X.json") || base.case_insensitive().await.unwrap();
            let kept = keep_both(&base, one, other).await;
            assert_eq!(kept.conflicts.len(), usize::from(same), "{one}");
        }
    }
}

#[cfg(unix)]
#[cfg(feature = "native")]
#[tokio::test]
async fn a_link_is_followed_once_the_draft_has_created_its_folder() {
    let dir = tempfile::tempdir().unwrap();
    let base: Arc<dyn ProjectFs> = Arc::new(salp_fs::NativeFs::new(dir.path()));
    std::fs::create_dir(dir.path().join("BP")).unwrap();
    std::os::unix::fs::symlink("later", dir.path().join("BP/alias")).unwrap();
    let kept = keep_both(&base, "BP/alias/y.json", "BP/later/\u{e9}.json").await;
    assert!(kept.conflicts.is_empty(), "{:?}", kept.conflicts);
}

/// The old and new names of a file that a draft spells differently.
const RESPELLED: [(&str, &str); 3] = [
    ("BP/pig.json", "BP/Pig.json"),
    ("Gr\u{f6}\u{df}e/pig.json", "Gr\u{f6}\u{df}e/Pig.json"),
    ("\u{e9}.json", "e\u{301}.json"),
];

#[cfg(feature = "native")]
#[tokio::test]
async fn a_file_that_is_edited_and_respelled_stays_in_the_project() {
    for (old, new) in RESPELLED {
        let dir = tempfile::tempdir().unwrap();
        let base: Arc<dyn ProjectFs> = Arc::new(salp_fs::NativeFs::new(dir.path()));
        base.write(Utf8Path::new(old), b"old").await.unwrap();
        let draft = draft(&base, "a").await;
        draft.write(Utf8Path::new(new), b"new").await.unwrap();
        draft.remove_file(Utf8Path::new(old)).await.unwrap();
        let kept = draft.keep(None, None).await.unwrap();
        assert!(kept.conflicts.is_empty(), "{:?}", kept.conflicts);
        assert_eq!(text(&*base, new).await.as_deref(), Some("new"), "{new}");
        assert!(draft.changes().await.unwrap().is_empty());
    }
}

/// The draft edits `new` while the project has "one", and removes `old` when it
/// has `theirs`. `third` is one more spelling that the draft had before.
#[cfg(feature = "native")]
async fn edit_two_versions(base: &dyn ProjectFs, theirs: &str, draft: &DraftFs, names: [&str; 3]) {
    let [old, new, third] = names.map(Utf8Path::new);
    draft.write(new, b"mine").await.unwrap();
    draft.write(third, b"temporary").await.unwrap();
    base.write(old, theirs.as_bytes()).await.unwrap();
    draft.remove_file(old).await.unwrap();
    if third != new {
        draft.remove_file(third).await.unwrap();
    } else {
        draft.write(new, b"mine").await.unwrap();
    }
}

#[cfg(feature = "native")]
#[tokio::test]
async fn two_spellings_from_different_versions_of_a_file_are_a_conflict() {
    for names in [
        ["BP/pig.json", "BP/Pig.json", "BP/Pig.json"],
        ["BP/pig.json", "BP/Pig.json", "BP/PIG.json"],
        [
            "Gr\u{f6}\u{df}e/pig.json",
            "Gr\u{f6}\u{df}e/Pig.json",
            "Gr\u{f6}\u{df}e/PIG.json",
        ],
        ["\u{e9}.json", "e\u{301}.json", "\u{c9}.json"],
        ["\u{c9}.json", "\u{e9}.json", "\u{e9}.json"],
    ] {
        for (prefer, in_child, theirs) in [
            (DraftSide::Draft, false, "two"),
            (DraftSide::Project, false, "two"),
            (DraftSide::Draft, true, "two"),
            (DraftSide::Project, true, "two"),
            // The project got the same text in another way.
            (DraftSide::Draft, false, "mine"),
            (DraftSide::Draft, true, "mine"),
        ] {
            let dir = tempfile::tempdir().unwrap();
            let base: Arc<dyn ProjectFs> = Arc::new(salp_fs::NativeFs::new(dir.path()));
            let [old, new, _] = names;
            base.write(Utf8Path::new(old), b"one").await.unwrap();
            if !base.exists(Utf8Path::new(new)).await.unwrap() {
                continue;
            }
            let outer = Arc::new(draft(&base, "a").await);
            let inner = DraftFs::new(outer.clone(), "child");
            let edited = if in_child {
                inner.create("Child", Some("a")).await.unwrap();
                &inner
            } else {
                &*outer
            };
            edit_two_versions(&*base, theirs, edited, names).await;

            let kept = edited.keep(None, None).await.unwrap();
            assert_eq!(kept.conflicts.len(), 1, "{names:?}: {:?}", kept.conflicts);
            assert_eq!(kept.conflicts[0].path, new);
            assert!(kept.deleted.is_empty() && kept.written.is_empty());
            assert_eq!(text(&*base, old).await.as_deref(), Some(theirs));
            assert_eq!(text(edited, new).await.as_deref(), Some("mine"));

            edited.keep(None, Some(prefer)).await.unwrap();
            assert!(edited.changes().await.unwrap().is_empty());
            if in_child {
                outer.keep(None, None).await.unwrap();
                assert!(outer.changes().await.unwrap().is_empty());
            }
            let chosen = match prefer {
                DraftSide::Draft => "mine",
                DraftSide::Project => theirs,
            };
            let found = text(&*base, new).await;
            assert_eq!(
                found.as_deref(),
                Some(chosen),
                "{names:?}, {in_child}, {theirs}"
            );
        }
    }
}

/// A disk that ignores case and has no space for the new content of a file.
struct StuckFs(CaselessFs, &'static str);

impl ProjectFs for StuckFs {
    salp_fs::delegate_project_fs!(
        0; read, remove_file, create_dir_all, remove_dir_all, exists, is_dir, read_dir
    );
    fn write<'a>(&'a self, path: &'a Utf8Path, bytes: &'a [u8]) -> FsFuture<'a, ()> {
        Box::pin(async move {
            if path == self.1 && bytes == b"new" {
                return Err(FsError::Other("disk is full".into()));
            }
            self.0.write(path, bytes).await
        })
    }
}

/// [`StuckFs`] on a disk that can rename. A file that went missing would stay so.
struct MovingFs(StuckFs);

impl ProjectFs for MovingFs {
    salp_fs::delegate_project_fs!(
        0; read, write, create_dir_all, remove_dir_all, exists, is_dir, read_dir
    );
    fn case_insensitive(&self) -> FsFuture<'_, bool> {
        Box::pin(async { Ok(true) })
    }
    fn remove_file<'a>(&'a self, path: &'a Utf8Path) -> FsFuture<'a, ()> {
        Box::pin(async move {
            assert!(is_internal(path.as_str()), "{path} was removed");
            self.0.remove_file(path).await
        })
    }
    /// Both spellings of a project file are one name here, so there is nothing to do.
    fn rename<'a>(&'a self, from: &'a Utf8Path, to: &'a Utf8Path) -> FsFuture<'a, ()> {
        if is_internal(from.as_str()) {
            return self.0.rename(from, to);
        }
        Box::pin(async { Ok(()) })
    }
}

#[tokio::test]
async fn a_respelled_file_stays_in_the_project_when_a_write_fails() {
    for (old, new) in &RESPELLED[..2] {
        for stuck in ["BP/a.json", new] {
            let base: Arc<dyn ProjectFs> = Arc::new(StuckFs(CaselessFs::default(), stuck));
            base.write(Utf8Path::new(old), b"old").await.unwrap();
            let draft = draft(&base, "a").await;
            draft.write(Utf8Path::new(stuck), b"new").await.unwrap();
            draft.write(Utf8Path::new(new), b"new").await.unwrap();
            draft.remove_file(Utf8Path::new(old)).await.unwrap();
            assert!(draft.keep(None, None).await.is_err());
            let left = draft.changes().await.unwrap();
            let waits = left.iter().any(|change| change.path == *new);
            let expected = if waits { "old" } else { "new" };
            assert_eq!(text(&*base, new).await.as_deref(), Some(expected), "{new}");
            assert_eq!(text(&draft, new).await.as_deref(), Some("new"), "{new}");
        }
    }
}

#[tokio::test]
async fn a_renamed_file_is_never_missing_when_its_write_fails() {
    for (old, new) in &RESPELLED[..2] {
        for in_one_step in [true, false] {
            let disk = StuckFs(CaselessFs::default(), new);
            let base: Arc<dyn ProjectFs> = Arc::new(MovingFs(disk));
            let (old, name) = (Utf8Path::new(old), Utf8Path::new(new));
            base.write(old, b"old").await.unwrap();
            let draft = draft(&base, "a").await;
            if in_one_step {
                draft.rename(old, name).await.unwrap();
            }
            draft.write(name, b"new").await.unwrap();
            if !in_one_step {
                draft.remove_file(old).await.unwrap();
            }
            assert!(draft.keep(None, None).await.is_err());
            assert_eq!(text(&*base, new).await.as_deref(), Some("old"));
            assert_eq!(draft.changes().await.unwrap().len(), 2, "both halves wait");
        }
    }
}

#[cfg(feature = "native")]
#[tokio::test]
async fn a_respelled_file_can_be_kept_again_after_a_write_failed() {
    for (old, new) in RESPELLED {
        let dir = tempfile::tempdir().unwrap();
        let base: Arc<dyn ProjectFs> = Arc::new(salp_fs::NativeFs::new(dir.path()));
        base.write(Utf8Path::new(old), b"old").await.unwrap();
        let other = Utf8Path::new("BP/a.json");
        base.write(other, b"old").await.unwrap();
        let draft = draft(&base, "a").await;
        draft.write(other, b"new").await.unwrap();
        draft.remove_file(Utf8Path::new(old)).await.unwrap();
        draft.write(Utf8Path::new(new), b"new").await.unwrap();
        // As while another program has the file open on Windows.
        let locked = dir.path().join(other);
        let writable = std::fs::metadata(&locked).unwrap().permissions();
        let mut readonly = writable.clone();
        readonly.set_readonly(true);
        std::fs::set_permissions(&locked, readonly).unwrap();
        assert!(draft.keep(None, None).await.is_err());
        std::fs::set_permissions(&locked, writable).unwrap();
        let kept = draft.keep(None, None).await.unwrap();
        assert!(kept.conflicts.is_empty(), "{:?}", kept.conflicts);
        assert_eq!(text(&*base, new).await.as_deref(), Some("new"), "{new}");
        assert!(draft.changes().await.unwrap().is_empty());
    }
}

#[test]
fn a_target_is_one_name_however_its_folders_are_joined() {
    // As `resolve_target` and `canonicalize` spell it on Windows.
    let (new, written) = ("BP\\new/pig.json", "BP/new/Pig.json");
    assert_eq!(caseless_ascii(new.into()), caseless_ascii(written.into()));
}

#[cfg(feature = "native")]
#[tokio::test]
async fn drafts_with_other_names_are_all_kept() {
    let dir = tempfile::tempdir().unwrap();
    let base: Arc<dyn ProjectFs> = Arc::new(salp_fs::NativeFs::new(dir.path()));
    let kept = keep_both(&base, "BP/\u{e4}.json", "BP/\u{f6}.json").await;
    assert!(kept.conflicts.is_empty());
    let kept = keep_both(&base, "BP/x.json", "RP/x.json").await;
    assert!(kept.conflicts.is_empty());
}

#[cfg(feature = "native")]
#[tokio::test]
async fn case_rename_across_ascii_and_unicode_uses_the_volume_spelling() {
    let dir = tempfile::tempdir().unwrap();
    let base: Arc<dyn ProjectFs> = Arc::new(salp_fs::NativeFs::new(dir.path()));
    let old = Utf8Path::new("ſ.json");
    base.write(old, b"original").await.unwrap();
    let draft = draft(&base, "a").await;
    draft.rename(old, Utf8Path::new("S.json")).await.unwrap();
    draft.keep(None, None).await.unwrap();
    assert_eq!(text(&*base, "S.json").await.as_deref(), Some("original"));
}

#[cfg(feature = "native")]
#[tokio::test]
async fn a_rename_consumes_all_removals_of_the_same_file() {
    let dir = tempfile::tempdir().unwrap();
    let base: Arc<dyn ProjectFs> = Arc::new(salp_fs::NativeFs::new(dir.path()));
    let old = Utf8Path::new("pig.json");
    base.write(old, b"original").await.unwrap();
    let draft = draft(&base, "a").await;
    draft.remove_file(Utf8Path::new("PIG.json")).await.unwrap();
    draft.rename(old, Utf8Path::new("Pig.json")).await.unwrap();
    draft.keep(Some(&["Pig.json".into()]), None).await.unwrap();
    draft.keep(None, None).await.unwrap();
    assert_eq!(text(&*base, "Pig.json").await.as_deref(), Some("original"));
}

#[cfg(feature = "native")]
#[tokio::test]
async fn retrying_the_reported_conflict_keeps_the_rename() {
    let dir = tempfile::tempdir().unwrap();
    let base: Arc<dyn ProjectFs> = Arc::new(salp_fs::NativeFs::new(dir.path()));
    let old = Utf8Path::new("pig.json");
    base.write(old, b"original").await.unwrap();
    if !base.case_insensitive().await.unwrap() {
        return;
    }
    let draft = draft(&base, "a").await;
    draft.rename(old, Utf8Path::new("Pig.json")).await.unwrap();
    base.write(old, b"project").await.unwrap();
    let conflict = draft.keep(None, None).await.unwrap().conflicts.remove(0);
    draft
        .keep(Some(&[conflict.path]), Some(DraftSide::Draft))
        .await
        .unwrap();
    assert_eq!(text(&*base, "Pig.json").await.as_deref(), Some("original"));
    assert!(draft.changes().await.unwrap().is_empty());
}

#[tokio::test]
async fn two_virtual_views_cannot_overwrite_the_same_revision() {
    struct View(Arc<MemFs>);
    impl ProjectFs for View {
        salp_fs::delegate_project_fs!(0; read, write, remove_file, create_dir_all, remove_dir_all, exists, is_dir, read_dir);
    }
    let fs = Arc::new(MemFs::new());
    overlapping_writes(Arc::new(View(fs.clone())), Arc::new(View(fs))).await;
}

#[cfg(feature = "native")]
#[tokio::test]
async fn a_later_deletion_alias_cannot_hide_a_rename_conflict() {
    let dir = tempfile::tempdir().unwrap();
    let base: Arc<dyn ProjectFs> = Arc::new(salp_fs::NativeFs::new(dir.path()));
    let old = Utf8Path::new("pig.json");
    base.write(old, b"original").await.unwrap();
    if !base.case_insensitive().await.unwrap() {
        return;
    }
    let draft = draft(&base, "a").await;
    draft.rename(old, Utf8Path::new("Pig.json")).await.unwrap();
    base.write(old, b"external").await.unwrap();
    draft.remove_file(Utf8Path::new("PIG.json")).await.unwrap();
    let kept = draft.keep(Some(&["Pig.json".into()]), None).await.unwrap();
    assert_eq!(base.read(old).await.unwrap(), b"external");
    assert_eq!(kept.conflicts.len(), 1);
}

#[cfg(all(unix, feature = "native"))]
#[tokio::test]
async fn keeping_a_target_does_not_remove_an_unselected_link() {
    let dir = tempfile::tempdir().unwrap();
    let base: Arc<dyn ProjectFs> = Arc::new(salp_fs::NativeFs::new(dir.path()));
    let path = Utf8Path::new("pig.json");
    base.write(path, b"original").await.unwrap();
    std::os::unix::fs::symlink("pig.json", dir.path().join("link.json")).unwrap();
    let draft = draft(&base, "a").await;
    draft.remove_file(Utf8Path::new("link.json")).await.unwrap();
    draft.write(path, b"edited").await.unwrap();
    draft.keep(Some(&["pig.json".into()]), None).await.unwrap();
    assert!(dir.path().join("link.json").is_symlink());
    assert_eq!(base.read(path).await.unwrap(), b"edited");
}

#[cfg(feature = "native")]
#[tokio::test]
async fn keeping_a_rename_after_the_project_file_disappears_keeps_the_replacement() {
    let dir = tempfile::tempdir().unwrap();
    let base: Arc<dyn ProjectFs> = Arc::new(salp_fs::NativeFs::new(dir.path()));
    let old = Utf8Path::new("pig.json");
    base.write(old, b"original").await.unwrap();
    let draft = draft(&base, "a").await;
    draft.rename(old, Utf8Path::new("Pig.json")).await.unwrap();
    base.remove_file(old).await.unwrap();
    let reopened = DraftFs::new(base.clone(), "a");
    reopened
        .keep(Some(&["Pig.json".into()]), None)
        .await
        .unwrap();
    reopened.keep(None, None).await.unwrap();
    assert_eq!(text(&*base, "Pig.json").await.as_deref(), Some("original"));
}

#[cfg(feature = "native")]
#[tokio::test]
async fn removing_a_child_does_not_block_edits_when_its_parent_becomes_a_file() {
    let dir = tempfile::tempdir().unwrap();
    let base: Arc<dyn ProjectFs> = Arc::new(salp_fs::NativeFs::new(dir.path()));
    let path = Utf8Path::new("gone/file.json");
    base.write(path, b"old").await.unwrap();
    let draft = draft(&base, "a").await;
    draft.remove_file(path).await.unwrap();
    base.remove_dir_all(Utf8Path::new("gone")).await.unwrap();
    base.write(Utf8Path::new("gone"), b"file").await.unwrap();
    draft
        .write(Utf8Path::new("other.txt"), b"unrelated")
        .await
        .unwrap();
}

#[cfg(feature = "native")]
#[tokio::test]
async fn keeping_a_rename_with_a_decomposed_accent_preserves_the_file() {
    let dir = tempfile::tempdir().unwrap();
    let base: Arc<dyn ProjectFs> = Arc::new(salp_fs::NativeFs::new(dir.path()));
    let old = Utf8Path::new("ä.json");
    let new = Utf8Path::new("A\u{308}.json");
    base.write(old, b"original").await.unwrap();
    let draft = draft(&base, "a").await;
    draft.rename(old, new).await.unwrap();
    draft.keep(None, None).await.unwrap();
    assert_eq!(
        text(&*base, new.as_str()).await.as_deref(),
        Some("original")
    );
}

#[cfg(feature = "native")]
#[tokio::test]
async fn keeping_a_rename_checks_each_possible_spelling() {
    let dir = tempfile::tempdir().unwrap();
    let base: Arc<dyn ProjectFs> = Arc::new(salp_fs::NativeFs::new(dir.path()));
    let old = Utf8Path::new("ı.json");
    let other = Utf8Path::new("I.json");
    base.write(old, b"original").await.unwrap();
    if base.exists(other).await.unwrap() {
        return;
    }
    base.write(other, b"different").await.unwrap();
    let draft = draft(&base, "a").await;
    draft.remove_file(other).await.unwrap();
    draft.rename(old, Utf8Path::new("ı.JSON")).await.unwrap();
    draft.keep(None, None).await.unwrap();
    assert_eq!(text(&*base, "ı.JSON").await.as_deref(), Some("original"));
    assert_eq!(text(&*base, "I.json").await, None);
}

#[cfg(all(unix, feature = "native"))]
#[tokio::test]
async fn a_link_with_the_same_uppercase_name_is_a_separate_entry() {
    let dir = tempfile::tempdir().unwrap();
    let base: Arc<dyn ProjectFs> = Arc::new(salp_fs::NativeFs::new(dir.path()));
    let path = Utf8Path::new("ı.json");
    base.write(path, b"original").await.unwrap();
    let link = dir.path().join("I.json");
    if link.exists() {
        return;
    }
    std::os::unix::fs::symlink("ı.json", &link).unwrap();
    let draft = draft(&base, "a").await;
    draft.remove_file(Utf8Path::new("I.json")).await.unwrap();
    draft.write(path, b"edited").await.unwrap();
    draft.keep(Some(&["ı.json".into()]), None).await.unwrap();
    assert!(link.is_symlink());
    assert_eq!(base.read(path).await.unwrap(), b"edited");
}

#[tokio::test]
async fn an_unreadable_sync_record_preserves_external_edits() {
    let base = project();
    let draft = draft(&base, "a").await;
    let (folder, _) = draft.sync_folder().await.unwrap();
    let path = folder.join("config.json");
    base.write(&path, b"external").await.unwrap();
    base.write(&draft.directory.join("files.json"), b"{")
        .await
        .unwrap();
    let result = draft.sync_folder().await;
    assert_eq!(base.read(&path).await.unwrap(), b"external");
    assert!(result.is_err());
}

#[tokio::test]
async fn a_folder_edit_cannot_replace_a_concurrent_project_edit() {
    let base: Arc<dyn ProjectFs> = Arc::new(MemFs::with_files([("notes.txt", "one")]));
    let draft = draft(&base, "a").await;
    let (folder, _) = draft.sync_folder().await.unwrap();
    let path = Utf8Path::new("notes.txt");
    base.write(&folder.join(path), b"external").await.unwrap();
    base.write(path, b"project").await.unwrap();
    match draft.sync_folder().await {
        Ok(_) => {
            let kept = draft.keep(None, None).await.unwrap();
            assert_eq!(kept.conflicts.len(), 1);
            assert_eq!(draft.read(path).await.unwrap(), b"external");
        }
        Err(error) => assert!(error.to_string().contains("notes.txt"), "{error}"),
    }
    assert_eq!(base.read(path).await.unwrap(), b"project");
    assert_eq!(base.read(&folder.join(path)).await.unwrap(), b"external");
}

#[derive(Default)]
struct FolderFs {
    inner: MemFs,
    lose_folder: AtomicBool,
    fail_stat: AtomicBool,
    edit_displaced: AtomicBool,
    replace_before: AtomicBool,
    replace: AtomicBool,
}

impl FolderFs {
    async fn after_write(&self, path: &Utf8Path) {
        if path.ends_with("files/notes.txt") && self.replace.swap(false, Ordering::SeqCst) {
            self.inner.write(path, b"concurrent edit").await.unwrap();
        }
    }
}

impl ProjectFs for FolderFs {
    salp_fs::delegate_project_fs!(inner; read, remove_file, create_dir_all, remove_dir_all, exists, is_dir);

    fn read_dir<'a>(&'a self, path: &'a Utf8Path) -> FsFuture<'a, Vec<DirEntry>> {
        Box::pin(async move {
            if path.ends_with("files") && self.lose_folder.swap(false, Ordering::SeqCst) {
                self.inner.remove_dir_all(path).await?;
                return Err(missing(path));
            }
            self.inner.read_dir(path).await
        })
    }

    fn metadata<'a>(&'a self, path: &'a Utf8Path) -> FsFuture<'a, FsMetadata> {
        Box::pin(async move {
            if path == "notes.txt" && self.fail_stat.load(Ordering::SeqCst) {
                return Err(FsError::Other("cannot stat notes.txt".into()));
            }
            self.inner.metadata(path).await
        })
    }

    fn write<'a>(&'a self, path: &'a Utf8Path, bytes: &'a [u8]) -> FsFuture<'a, ()> {
        Box::pin(async move {
            self.inner.write(path, bytes).await?;
            self.after_write(path).await;
            Ok(())
        })
    }

    fn rename<'a>(&'a self, from: &'a Utf8Path, to: &'a Utf8Path) -> FsFuture<'a, ()> {
        self.inner.rename(from, to)
    }

    fn publish_new<'a>(&'a self, from: &'a Utf8Path, to: &'a Utf8Path) -> FsFuture<'a, ()> {
        Box::pin(async move {
            if to.ends_with("files/notes.txt") && self.replace_before.swap(false, Ordering::SeqCst)
            {
                self.inner.write(to, b"late edit").await?;
            }
            if self.edit_displaced.swap(false, Ordering::SeqCst) {
                // A still-open file handle follows the old file across a rename.
                self.inner
                    .write(
                        &to.parent().unwrap().parent().unwrap().join("displaced"),
                        b"open handle",
                    )
                    .await?;
            }
            self.inner.publish_new(from, to).await?;
            self.after_write(to).await;
            Ok(())
        })
    }
}

#[tokio::test]
async fn a_listed_source_with_missing_metadata_keeps_its_folder_copy() {
    let fs = Arc::new(FolderFs::default());
    let base: Arc<dyn ProjectFs> = fs.clone();
    base.write(Utf8Path::new("notes.txt"), b"one")
        .await
        .unwrap();
    let draft = draft(&base, "a").await;
    let (folder, _) = draft.sync_folder().await.unwrap();
    fs.fail_stat.store(true, Ordering::SeqCst);
    let result = draft.sync_folder().await;
    assert_eq!(
        text(&*base, folder.join("notes.txt").as_str())
            .await
            .as_deref(),
        Some("one")
    );
    assert!(result.is_err());
}

#[tokio::test]
async fn an_edit_during_folder_publication_is_imported_on_the_next_sync() {
    for inherited in [true, false] {
        let fs = Arc::new(FolderFs::default());
        let base: Arc<dyn ProjectFs> = fs.clone();
        let path = Utf8Path::new("notes.txt");
        base.write(path, b"one").await.unwrap();
        let draft = draft(&base, "a").await;
        let (folder, _) = draft.sync_folder().await.unwrap();
        let source: &dyn ProjectFs = if inherited { &*base } else { &draft };
        source.write(path, b"second").await.unwrap();
        fs.replace.store(true, Ordering::SeqCst);
        draft.sync_folder().await.unwrap();
        assert_eq!(
            base.read(&folder.join(path)).await.unwrap(),
            b"concurrent edit"
        );
        assert_eq!(draft.sync_folder().await.unwrap().1, ["notes.txt"]);
        assert_eq!(draft.read(path).await.unwrap(), b"concurrent edit");
    }
}

#[cfg(feature = "native")]
#[tokio::test]
async fn a_case_only_rename_in_the_folder_is_not_a_project_conflict() {
    let dir = tempfile::tempdir().unwrap();
    let base: Arc<dyn ProjectFs> = Arc::new(salp_fs::NativeFs::new(dir.path()));
    base.write(Utf8Path::new("pig.json"), b"original")
        .await
        .unwrap();
    let draft = draft(&base, "a").await;
    let (folder, _) = draft.sync_folder().await.unwrap();
    base.rename(&folder.join("pig.json"), &folder.join("Pig.json"))
        .await
        .unwrap();
    draft.sync_folder().await.unwrap();
    draft.keep(None, None).await.unwrap();
    assert_eq!(text(&*base, "Pig.json").await.as_deref(), Some("original"));
}

#[cfg(feature = "native")]
#[tokio::test]
async fn a_disappeared_original_does_not_break_a_decomposed_rename() {
    let dir = tempfile::tempdir().unwrap();
    let base: Arc<dyn ProjectFs> = Arc::new(salp_fs::NativeFs::new(dir.path()));
    let old = Utf8Path::new("ä.json");
    let new = "A\u{308}.json";
    base.write(old, b"saved").await.unwrap();
    let draft = draft(&base, "a").await;
    draft.rename(old, Utf8Path::new(new)).await.unwrap();
    base.remove_file(old).await.unwrap();
    let reopened = DraftFs::new(base.clone(), "a");
    reopened.keep(Some(&[new.into()]), None).await.unwrap();
    reopened.keep(None, None).await.unwrap();
    assert_eq!(text(&*base, new).await.as_deref(), Some("saved"));
}

#[tokio::test]
async fn a_missing_sync_record_does_not_erase_a_published_folder() {
    let base = project();
    let draft = draft(&base, "a").await;
    let (folder, _) = draft.sync_folder().await.unwrap();
    let path = folder.join("config.json");
    base.write(&path, b"external").await.unwrap();
    base.remove_file(&draft.directory.join("files.json"))
        .await
        .unwrap();
    let found = draft.has_folder().await.unwrap();
    let synced = draft.sync_folder().await;
    assert_eq!(base.read(&path).await.unwrap(), b"external");
    assert!(found && synced.is_err());
}

#[tokio::test]
async fn keeping_one_import_does_not_block_the_next_folder_edit() {
    let base = project();
    let draft = draft(&base, "a").await;
    let (folder, _) = draft.sync_folder().await.unwrap();
    let path = folder.join("config.json");
    base.write(&path, b"first").await.unwrap();
    draft.sync_folder().await.unwrap();
    draft
        .keep(Some(&["config.json".into()]), None)
        .await
        .unwrap();
    base.write(&path, b"second").await.unwrap();
    assert_eq!(draft.sync_folder().await.unwrap().1, ["config.json"]);
}

#[tokio::test]
async fn a_same_size_project_edit_with_the_same_stamp_is_still_a_conflict() {
    let base: Arc<dyn ProjectFs> = Arc::new(MemFs::with_files([("notes.txt", "one")]));
    let draft = draft(&base, "a").await;
    let (folder, _) = draft.sync_folder().await.unwrap();
    let path = Utf8Path::new("notes.txt");
    base.write(path, b"two").await.unwrap();
    base.write(&folder.join(path), b"external").await.unwrap();
    assert!(draft.sync_folder().await.is_err());
    assert_eq!(base.read(path).await.unwrap(), b"two");
    assert_eq!(base.read(&folder.join(path)).await.unwrap(), b"external");
}

#[tokio::test]
async fn a_folder_revert_cannot_acknowledge_unseen_project_changes() {
    let base: Arc<dyn ProjectFs> = Arc::new(MemFs::with_files([("notes.txt", "one")]));
    let draft = draft(&base, "a").await;
    let path = Utf8Path::new("notes.txt");
    draft.write(path, b"draft").await.unwrap();
    let (folder, _) = draft.sync_folder().await.unwrap();
    base.write(path, b"changed project").await.unwrap();
    base.write(&folder.join(path), b"one").await.unwrap();
    if draft.sync_folder().await.is_ok() {
        base.write(&folder.join(path), b"external").await.unwrap();
        if draft.sync_folder().await.is_ok() {
            draft.keep(None, None).await.unwrap();
        }
    }
    assert_eq!(base.read(path).await.unwrap(), b"changed project");
}

#[tokio::test]
async fn reopening_a_parent_draft_does_not_conflict_with_a_folder_edit() {
    let base = project();
    let mut parent = draft(&base, "parent").await;
    parent.now_ms = || 1;
    let path = Utf8Path::new("config.json");
    parent.write(path, b"parent").await.unwrap();
    let child = DraftFs::new(Arc::new(parent), "child");
    child.create("Child", Some("parent")).await.unwrap();
    let (folder, _) = child.sync_folder().await.unwrap();
    base.write(&folder.join(path), b"external").await.unwrap();
    let mut parent = DraftFs::new(base, "parent");
    parent.now_ms = || 2;
    let child = DraftFs::new(Arc::new(parent), "child");
    assert_eq!(child.sync_folder().await.unwrap().1, ["config.json"]);
    assert_eq!(child.read(path).await.unwrap(), b"external");
}

#[tokio::test]
async fn an_edit_immediately_before_publication_survives() {
    let fs = Arc::new(FolderFs::default());
    let base: Arc<dyn ProjectFs> = fs.clone();
    let path = Utf8Path::new("notes.txt");
    base.write(path, b"one").await.unwrap();
    let draft = draft(&base, "a").await;
    let (folder, _) = draft.sync_folder().await.unwrap();
    draft.write(path, b"second").await.unwrap();
    fs.replace_before.store(true, Ordering::SeqCst);
    let result = draft.sync_folder().await;
    assert_eq!(base.read(&folder.join(path)).await.unwrap(), b"late edit");
    assert!(result.is_err());
}

#[tokio::test]
async fn an_old_sync_record_explains_how_to_recover_both_copies() {
    let base = project();
    let draft = draft(&base, "a").await;
    let (folder, _) = draft.sync_folder().await.unwrap();
    let file = folder.join("config.json");
    base.write(&file, b"external").await.unwrap();
    base.write(
        &draft.directory.join("files.json"),
        br#"{"config.json":[2,null]}"#,
    )
    .await
    .unwrap();
    let error = draft.sync_folder().await.unwrap_err().to_string();
    assert!(
        error.contains(folder.as_str())
            && error.contains("files.json")
            && error.contains("kept")
            && error.contains("again"),
        "{error}"
    );
    assert_eq!(base.read(&file).await.unwrap(), b"external");
    assert_eq!(
        draft.read(Utf8Path::new("config.json")).await.unwrap(),
        b"{}"
    );
    assert_eq!(DraftFs::list(&base).await.unwrap().len(), 1);
}

#[tokio::test]
async fn an_interrupted_first_copy_is_not_imported_as_a_folder_edit() {
    let base = project();
    let draft = draft(&base, "a").await;
    let (folder, _) = draft.sync_folder().await.unwrap();
    let path = Utf8Path::new("added.txt");
    draft.write(path, b"complete").await.unwrap();
    let staged = draft.directory.join("staging").join(path);
    base.write(&staged, b"complete").await.unwrap();
    base.write(&folder.join(path), b"part").await.unwrap();
    let result = draft.sync_folder().await;
    assert_eq!(draft.read(path).await.unwrap(), b"complete");
    assert_eq!(base.read(&folder.join(path)).await.unwrap(), b"part");
    assert!(result.unwrap_err().to_string().contains("added.txt"));
}

#[cfg(feature = "native")]
#[tokio::test]
async fn a_rename_is_kept_even_without_a_recorded_destination_alias() {
    let dir = tempfile::tempdir().unwrap();
    let base: Arc<dyn ProjectFs> = Arc::new(salp_fs::NativeFs::new(dir.path()));
    let old = Utf8Path::new("pig.json");
    base.write(old, b"saved").await.unwrap();
    let draft = draft(&base, "a").await;
    draft.rename(old, Utf8Path::new("Pig.json")).await.unwrap();
    clear_recorded_aliases(&draft, &*base).await;
    let reopened = DraftFs::new(base.clone(), "a");
    reopened.keep(None, None).await.unwrap();
    assert_eq!(text(&*base, "Pig.json").await.as_deref(), Some("saved"));
}

#[cfg(feature = "native")]
#[tokio::test]
async fn a_second_rename_after_the_original_disappears_keeps_the_replacement() {
    let dir = tempfile::tempdir().unwrap();
    let base: Arc<dyn ProjectFs> = Arc::new(salp_fs::NativeFs::new(dir.path()));
    let old = Utf8Path::new("pig.json");
    let middle = Utf8Path::new("Pig.json");
    base.write(old, b"saved").await.unwrap();
    let draft = draft(&base, "a").await;
    draft.rename(old, middle).await.unwrap();
    base.remove_file(old).await.unwrap();
    draft
        .rename(middle, Utf8Path::new("PIG.json"))
        .await
        .unwrap();
    draft.keep(Some(&["PIG.json".into()]), None).await.unwrap();
    draft.keep(None, None).await.unwrap();
    assert_eq!(text(&*base, "PIG.json").await.as_deref(), Some("saved"));
}

#[tokio::test]
async fn simultaneous_edits_in_the_draft_and_folder_do_not_discard_either() {
    let base = project();
    let draft = draft(&base, "a").await;
    let (folder, _) = draft.sync_folder().await.unwrap();
    let path = Utf8Path::new("config.json");
    base.write(path, b"project").await.unwrap();
    draft.write(path, b"draft").await.unwrap();
    base.write(&folder.join(path), b"folder").await.unwrap();
    let result = draft.sync_folder().await;
    assert_eq!(draft.read(path).await.unwrap(), b"draft");
    assert_eq!(base.read(path).await.unwrap(), b"project");
    assert_eq!(base.read(&folder.join(path)).await.unwrap(), b"folder");
    assert!(result.is_err());
}

#[tokio::test]
async fn removing_the_working_folder_is_not_a_project_wide_delete() {
    let base = project();
    let draft = draft(&base, "a").await;
    let (folder, _) = draft.sync_folder().await.unwrap();
    base.remove_dir_all(&folder).await.unwrap();
    let result = draft.sync_folder().await;
    assert!(draft.changes().await.unwrap().is_empty());
    assert!(result.is_err());
}

#[cfg(feature = "native")]
#[tokio::test]
async fn a_folder_edit_that_preserves_size_and_time_is_imported() {
    let dir = tempfile::tempdir().unwrap();
    let base: Arc<dyn ProjectFs> = Arc::new(salp_fs::NativeFs::new(dir.path()));
    let path = Utf8Path::new("notes.txt");
    base.write(path, b"one").await.unwrap();
    let draft = draft(&base, "a").await;
    let (folder, _) = draft.sync_folder().await.unwrap();
    let target = dir.path().join(folder.join(path));
    let before = std::fs::metadata(&target).unwrap().modified().unwrap();
    std::fs::write(&target, b"two").unwrap();
    std::fs::File::options()
        .write(true)
        .open(target)
        .unwrap()
        .set_modified(before)
        .unwrap();
    assert_eq!(draft.sync_folder().await.unwrap().1, ["notes.txt"]);
    assert_eq!(draft.read(path).await.unwrap(), b"two");
}

#[tokio::test]
async fn a_write_to_the_displaced_file_survives_publication() {
    let fs = Arc::new(FolderFs::default());
    let base: Arc<dyn ProjectFs> = fs.clone();
    let path = Utf8Path::new("notes.txt");
    base.write(path, b"one").await.unwrap();
    let draft = draft(&base, "a").await;
    draft.sync_folder().await.unwrap();
    draft.write(path, b"changed").await.unwrap();
    fs.edit_displaced.store(true, Ordering::SeqCst);
    let result = draft.sync_folder().await;
    assert_eq!(
        base.read(&draft.directory.join("displaced")).await.unwrap(),
        b"open handle"
    );
    assert!(result.unwrap_err().to_string().contains("displaced"));
}

#[tokio::test]
async fn a_removed_draft_directory_does_not_hide_competing_new_files() {
    let base = project();
    let draft = draft(&base, "a").await;
    draft.remove_dir_all(Utf8Path::new("BP")).await.unwrap();
    let (folder, _) = draft.sync_folder().await.unwrap();
    let new = Utf8Path::new("BP/new.json");
    base.write(new, b"project").await.unwrap();
    base.write(&folder.join(new), b"folder").await.unwrap();
    let result = draft.sync_folder().await;
    assert!(!draft.exists(new).await.unwrap());
    assert!(result.is_err());
    assert_eq!(base.read(new).await.unwrap(), b"project");
    assert_eq!(base.read(&folder.join(new)).await.unwrap(), b"folder");
}

#[tokio::test]
async fn a_working_directory_lost_during_listing_cannot_delete_the_project() {
    let fs = Arc::new(FolderFs::default());
    let base: Arc<dyn ProjectFs> = fs.clone();
    base.write(Utf8Path::new("notes.txt"), b"one")
        .await
        .unwrap();
    let draft = draft(&base, "a").await;
    draft.sync_folder().await.unwrap();
    fs.lose_folder.store(true, Ordering::SeqCst);
    let result = draft.sync_folder().await;
    assert!(draft.changes().await.unwrap().is_empty());
    assert!(result.is_err());
}

#[cfg(feature = "native")]
#[tokio::test]
async fn a_chained_rename_with_a_decomposed_accent_survives_partial_keep() {
    let dir = tempfile::tempdir().unwrap();
    let base: Arc<dyn ProjectFs> = Arc::new(salp_fs::NativeFs::new(dir.path()));
    let old = Utf8Path::new("ä.json");
    let middle = Utf8Path::new("Ä.json");
    let destination = "A\u{308}.json";
    base.write(old, b"saved").await.unwrap();
    let draft = draft(&base, "a").await;
    draft.rename(old, middle).await.unwrap();
    base.remove_file(old).await.unwrap();
    draft
        .rename(middle, Utf8Path::new(destination))
        .await
        .unwrap();
    let reopened = DraftFs::new(base.clone(), "a");
    reopened
        .keep(Some(&[destination.into()]), None)
        .await
        .unwrap();
    reopened.keep(None, None).await.unwrap();
    assert_eq!(text(&*base, destination).await.as_deref(), Some("saved"));
}

#[tokio::test]
async fn a_stored_alias_is_checked_on_the_destination_volume() {
    let base: Arc<dyn ProjectFs> = Arc::new(MemFs::with_files([("pig.json", "original")]));
    let draft = draft(&base, "a").await;
    draft
        .rename(Utf8Path::new("pig.json"), Utf8Path::new("Pig.json"))
        .await
        .unwrap();
    // Simulate a manifest copied from a case-insensitive disk.
    let path = draft.directory.join(MANIFEST);
    let mut manifest: serde_json::Value =
        serde_json::from_slice(&base.read(&path).await.unwrap()).unwrap();
    let added = manifest["files"]
        .as_array_mut()
        .unwrap()
        .iter_mut()
        .find(|file| file["path"] == "Pig.json")
        .unwrap();
    added["replaces"] = serde_json::json!("pig.json");
    base.write(&path, &serde_json::to_vec(&manifest).unwrap())
        .await
        .unwrap();
    base.write(Utf8Path::new("Pig.json"), b"independent")
        .await
        .unwrap();
    let reopened = DraftFs::new(base.clone(), "a");
    let kept = reopened
        .keep(Some(&["Pig.json".into()]), None)
        .await
        .unwrap();
    assert_eq!(
        text(&*base, "Pig.json").await.as_deref(),
        Some("independent")
    );
    assert_eq!(kept.conflicts.len(), 1);
}

#[cfg(feature = "native")]
async fn clear_recorded_aliases(draft: &DraftFs, base: &dyn ProjectFs) {
    let path = draft.directory.join(MANIFEST);
    let mut manifest: serde_json::Value =
        serde_json::from_slice(&base.read(&path).await.unwrap()).unwrap();
    for file in manifest["files"].as_array_mut().unwrap() {
        file.as_object_mut().unwrap().remove("replaces");
    }
    base.write(&path, &serde_json::to_vec(&manifest).unwrap())
        .await
        .unwrap();
}

#[cfg(feature = "native")]
async fn keep_replacement(base: &Arc<dyn ProjectFs>) {
    let reopened = DraftFs::new(base.clone(), "a");
    let first = reopened.keep(Some(&["Ä.json".into()]), None).await.unwrap();
    assert!(first.conflicts.is_empty());
    assert_eq!(text(&**base, "Ä.json").await.as_deref(), Some("saved"));
    let rest = reopened.keep(None, None).await.unwrap();
    assert!(rest.conflicts.is_empty() && rest.deleted.is_empty());
    assert_eq!(text(&**base, "Ä.json").await.as_deref(), Some("saved"));
}

#[cfg(feature = "native")]
#[tokio::test]
async fn partial_keep_recovers_a_unicode_alias_absent_from_the_manifest() {
    let dir = tempfile::tempdir().unwrap();
    let base: Arc<dyn ProjectFs> = Arc::new(salp_fs::NativeFs::new(dir.path()));
    let old = Utf8Path::new("ä.json");
    base.write(old, b"saved").await.unwrap();
    let draft = draft(&base, "a").await;
    draft.rename(old, Utf8Path::new("Ä.json")).await.unwrap();
    clear_recorded_aliases(&draft, &*base).await;
    base.remove_file(old).await.unwrap();
    keep_replacement(&base).await;
}

#[cfg(feature = "native")]
#[tokio::test]
async fn partial_keep_recovers_a_unicode_alias_after_a_temporary_name() {
    let dir = tempfile::tempdir().unwrap();
    let base: Arc<dyn ProjectFs> = Arc::new(salp_fs::NativeFs::new(dir.path()));
    let old = Utf8Path::new("ä.json");
    let middle = Utf8Path::new("temporary.json");
    base.write(old, b"saved").await.unwrap();
    let draft = draft(&base, "a").await;
    draft.rename(old, middle).await.unwrap();
    base.remove_file(old).await.unwrap();
    draft.rename(middle, Utf8Path::new("Ä.json")).await.unwrap();
    keep_replacement(&base).await;
}

#[cfg(feature = "native")]
#[tokio::test]
async fn partial_keep_recovers_a_unicode_alias_renamed_in_the_folder() {
    let dir = tempfile::tempdir().unwrap();
    let base: Arc<dyn ProjectFs> = Arc::new(salp_fs::NativeFs::new(dir.path()));
    let old = Utf8Path::new("ä.json");
    base.write(old, b"saved").await.unwrap();
    let draft = draft(&base, "a").await;
    draft.rename(old, Utf8Path::new("ä.JSON")).await.unwrap();
    let (folder, _) = draft.sync_folder().await.unwrap();
    base.remove_file(old).await.unwrap();
    base.rename(&folder.join("ä.JSON"), &folder.join("Ä.json"))
        .await
        .unwrap();
    draft.sync_folder().await.unwrap();
    keep_replacement(&base).await;
}

#[cfg(feature = "native")]
#[tokio::test]
async fn a_removed_unicode_path_under_a_file_does_not_block_an_existing_edit() {
    let dir = tempfile::tempdir().unwrap();
    let base: Arc<dyn ProjectFs> = Arc::new(salp_fs::NativeFs::new(dir.path()));
    let old = Utf8Path::new("gone/ä.json");
    let other = Utf8Path::new("other.txt");
    base.write(old, b"old").await.unwrap();
    base.write(other, b"previous").await.unwrap();
    let draft = draft(&base, "a").await;
    draft.remove_file(old).await.unwrap();
    base.remove_dir_all(Utf8Path::new("gone")).await.unwrap();
    base.write(Utf8Path::new("gone"), b"file").await.unwrap();
    draft.write(other, b"unrelated").await.unwrap();
    assert_eq!(draft.read(other).await.unwrap(), b"unrelated");
}

#[tokio::test]
async fn a_draft_edit_does_not_hide_an_inherited_listing_failure() {
    struct FailingDirectory(MemFs);
    impl ProjectFs for FailingDirectory {
        salp_fs::delegate_project_fs!(0; read, write, remove_file, create_dir_all, remove_dir_all, exists, is_dir);
        fn read_dir<'a>(&'a self, path: &'a Utf8Path) -> FsFuture<'a, Vec<DirEntry>> {
            if path == "BP" {
                return Box::pin(async { Err(FsError::Other("cannot list BP".into())) });
            }
            self.0.read_dir(path)
        }
    }
    let base: Arc<dyn ProjectFs> = Arc::new(FailingDirectory(MemFs::with_files([(
        "BP/old.json",
        "old",
    )])));
    let draft = draft(&base, "a").await;
    draft
        .write(Utf8Path::new("BP/new.json"), b"new")
        .await
        .unwrap();
    draft
        .write(Utf8Path::new("RP/only.json"), b"only")
        .await
        .unwrap();
    let error = draft.read_dir(Utf8Path::new("BP")).await.unwrap_err();
    assert!(error.to_string().contains("cannot list BP"));
    assert_eq!(
        draft.read_dir(Utf8Path::new("RP")).await.unwrap()[0].name,
        "only.json"
    );
}

#[tokio::test]
async fn opposite_draft_stacks_in_separate_virtual_projects_can_both_keep() {
    check_opposite_stacks(false).await;
    check_opposite_stacks(true).await;
}

async fn check_opposite_stacks(checkpoint: bool) {
    #[derive(Default)]
    struct PausingProject {
        inner: MemFs,
        pause: AtomicBool,
    }
    impl ProjectFs for PausingProject {
        salp_fs::delegate_project_fs!(inner; write, remove_file, create_dir_all, remove_dir_all, exists, is_dir, read_dir);
        fn read<'a>(&'a self, path: &'a Utf8Path) -> FsFuture<'a, Vec<u8>> {
            Box::pin(async move {
                // Yield once after taking the child lock, before writing the parent.
                if path.ends_with(MANIFEST) && self.pause.swap(false, Ordering::SeqCst) {
                    tokio::task::yield_now().await;
                }
                self.inner.read(path).await
            })
        }
    }
    async fn stack(parent: &str, child: &str) -> DraftFs {
        let project = Arc::new(PausingProject::default());
        let base: Arc<dyn ProjectFs> = project.clone();
        let lower = draft(&base, parent).await;
        let upper = DraftFs::new(Arc::new(lower), child);
        upper.create("Child", Some(parent)).await.unwrap();
        upper
            .write(Utf8Path::new("notes.txt"), child.as_bytes())
            .await
            .unwrap();
        project.pause.store(true, Ordering::SeqCst);
        upper
    }
    let (a, b) = if checkpoint {
        ("checkpoint_left", "checkpoint_right")
    } else {
        ("stack_left", "stack_right")
    };
    let left = stack(a, b).await;
    let right = stack(b, a).await;
    let both = futures_util::future::join(left.keep(None, None), async {
        if checkpoint {
            right.checkpoint("saved").await.unwrap();
        } else {
            assert_eq!(right.keep(None, None).await.unwrap().written, ["notes.txt"]);
        }
    });
    tokio::pin!(both);
    // Another test may hold a lock on the same path for a moment, a deadlock lasts.
    let mut context = std::task::Context::from_waker(std::task::Waker::noop());
    let started = std::time::Instant::now();
    while started.elapsed() < std::time::Duration::from_secs(10) {
        if let std::task::Poll::Ready((first, ())) =
            std::future::Future::poll(both.as_mut(), &mut context)
        {
            assert_eq!(first.unwrap().written, ["notes.txt"]);
            return;
        }
        std::thread::yield_now();
    }
    panic!("each child is waiting on the other project's lock");
}

#[tokio::test]
async fn moving_a_directory_reads_another_handles_parent_edit() {
    let base = project();
    let parent = draft(&base, "parent").await;
    let other = DraftFs::new(base.clone(), "parent");
    let path = Utf8Path::new("BP/entities/pig.json");
    other.write(path, b"new parent edit").await.unwrap();
    let child = DraftFs::new(Arc::new(parent), "child");
    child.create("Child", Some("parent")).await.unwrap();
    child
        .rename(Utf8Path::new("BP/entities"), Utf8Path::new("BP/mobs"))
        .await
        .unwrap();
    let kept = child.keep(None, None).await.unwrap();
    let reopened = DraftFs::new(base, "parent");
    assert!(kept.conflicts.is_empty());
    assert_eq!(
        text(&reopened, "BP/mobs/pig.json").await.as_deref(),
        Some("new parent edit")
    );
}

#[tokio::test]
async fn a_stacked_keep_preserves_a_project_addition_beside_a_restored_file() {
    check_added_sibling("zebra", false, false, 0).await;
}

#[tokio::test]
async fn a_hidden_addition_conflicts_before_or_after_a_restored_file() {
    for name in ["ant", "zebra"] {
        for reverse in [true, false] {
            check_added_sibling(name, reverse, true, 0).await;
        }
    }
}

#[tokio::test]
async fn a_restored_sibling_in_an_earlier_batch_does_not_change_the_base() {
    check_added_sibling("zebra", false, true, KEEP_BATCH - 1).await;
}

async fn check_added_sibling(name: &str, reverse: bool, only_added: bool, extra: usize) {
    let base = project();
    let parent = Arc::new(draft(&base, "parent").await);
    let source = Utf8Path::new("BP/entities");
    let pig = salp_fs::project_child(source, "pig.json");
    let added = salp_fs::project_child(source, &format!("{name}.json"));
    let original = base.read(&pig).await.unwrap();
    parent
        .rename(source, Utf8Path::new("BP/mobs"))
        .await
        .unwrap();
    let child = DraftFs::new(parent.clone(), "child");
    child.create("Child", Some("parent")).await.unwrap();
    let mut edits = [
        (added.clone(), Some(b"draft".to_vec())),
        (pig.clone(), Some(original.clone())),
    ];
    if reverse {
        edits.reverse();
    }
    let filler = (0..extra).map(|i| (source.join(format!("q{i}.json")), Some(vec![1])));
    child
        .apply(edits.into_iter().chain(filler).collect())
        .await
        .unwrap();
    base.write(&added, b"project-only").await.unwrap();
    let kept = child.keep(None, None).await.unwrap();
    assert!(kept.conflicts.is_empty());
    assert_eq!(base.read(&added).await.unwrap(), b"project-only");
    assert_eq!(parent.read(&added).await.unwrap(), b"draft");
    let changes = parent.changes().await.unwrap();
    let change = changes.iter().find(|c| c.path == added.as_str()).unwrap();
    assert_eq!(change.before, None);
    assert_eq!(change.after.as_deref(), Some(b"draft".as_slice()));
    let selected = [added.to_string()];
    let kept = parent
        .keep(only_added.then_some(&selected[..]), None)
        .await
        .unwrap();
    assert_eq!(kept.conflicts.len(), 1);
    assert_eq!(kept.conflicts[0].path, added.as_str());
    assert_eq!(base.read(&added).await.unwrap(), b"project-only");
    assert_eq!(base.read(&pig).await.unwrap(), original);
    if only_added {
        assert!(kept.written.is_empty() && kept.deleted.is_empty());
        assert!(!base
            .exists(Utf8Path::new("BP/mobs/pig.json"))
            .await
            .unwrap());
    }
    assert_eq!(parent.read(&added).await.unwrap(), b"draft");
    parent.discard(None).await.unwrap();
    assert_eq!(base.read(&added).await.unwrap(), b"project-only");
    assert_eq!(parent.read(&added).await.unwrap(), b"project-only");
}

#[tokio::test]
async fn renaming_a_directory_hides_the_original_in_the_reopened_draft() {
    let base = project();
    let draft = draft(&base, "a").await;
    let old = Utf8Path::new("BP/entities");
    draft.rename(old, Utf8Path::new("BP/mobs")).await.unwrap();
    let reopened = DraftFs::new(base.clone(), "a");
    for view in [&draft, &reopened] {
        assert!(!view.exists(old).await.unwrap());
        assert!(!view.is_dir(old).await.unwrap());
        assert!(!view
            .read_dir(Utf8Path::new("BP"))
            .await
            .unwrap()
            .iter()
            .any(|entry| entry.name == "entities"));
        assert_eq!(
            text(view, "BP/mobs/pig.json").await.as_deref(),
            Some("one\ntwo\nthree\nfour\n")
        );
    }
    assert!(base.is_dir(old).await.unwrap());
    draft.discard(None).await.unwrap();
    assert!(draft.is_dir(old).await.unwrap());
    assert!(!draft.exists(Utf8Path::new("BP/mobs")).await.unwrap());
}

#[tokio::test]
async fn discarding_an_empty_directory_rename_restores_the_project_view() {
    let base = project();
    let old = Utf8Path::new("empty");
    let new = Utf8Path::new("moved");
    base.create_dir_all(old).await.unwrap();
    let draft = draft(&base, "a").await;
    draft.rename(old, new).await.unwrap();
    assert!(draft.is_dir(new).await.unwrap());
    assert!(!draft.exists(old).await.unwrap());
    draft.discard(None).await.unwrap();
    assert!(draft.is_dir(old).await.unwrap());
    assert!(!draft.exists(new).await.unwrap());
}

#[tokio::test]
async fn keeping_an_empty_directory_rename_does_not_hide_the_project_directory() {
    let base = project();
    let old = Utf8Path::new("empty");
    let new = Utf8Path::new("moved");
    base.create_dir_all(old).await.unwrap();
    let draft = draft(&base, "a").await;
    draft.rename(old, new).await.unwrap();
    draft.keep(None, None).await.unwrap();
    let reopened = DraftFs::new(base.clone(), "a");
    assert!(base.is_dir(old).await.unwrap());
    assert!(reopened.is_dir(old).await.unwrap());
    assert!(!reopened.exists(new).await.unwrap());
}

#[tokio::test]
async fn a_directory_move_preserves_empty_draft_subdirectories() {
    let base = project();
    let draft = draft(&base, "a").await;
    draft
        .create_dir_all(Utf8Path::new("BP/entities/blank/deep"))
        .await
        .unwrap();
    draft
        .rename(Utf8Path::new("BP/entities"), Utf8Path::new("BP/mobs"))
        .await
        .unwrap();
    assert!(draft
        .is_dir(Utf8Path::new("BP/mobs/blank/deep"))
        .await
        .unwrap());
    assert!(!draft
        .exists(Utf8Path::new("BP/entities/blank"))
        .await
        .unwrap());
}

#[tokio::test]
async fn a_directory_move_uses_the_files_another_handle_saved() {
    let base = project();
    let draft = draft(&base, "a").await;
    let other = DraftFs::new(base.clone(), "a");
    other
        .apply(vec![
            ("BP/entities/pig.json".into(), Some(b"updated".to_vec())),
            ("BP/entities/new.json".into(), Some(b"added".to_vec())),
        ])
        .await
        .unwrap();
    draft
        .rename(Utf8Path::new("BP/entities"), Utf8Path::new("BP/mobs"))
        .await
        .unwrap();
    assert_eq!(
        text(&draft, "BP/mobs/pig.json").await.as_deref(),
        Some("updated")
    );
    assert_eq!(
        text(&draft, "BP/mobs/new.json").await.as_deref(),
        Some("added")
    );
}

#[tokio::test]
async fn a_directory_move_cannot_overwrite_its_own_subtree() {
    let base: Arc<dyn ProjectFs> = Arc::new(MemFs::with_files([
        ("dir/f", "first"),
        ("dir/sub/f", "second"),
    ]));
    let draft = draft(&base, "a").await;
    let root = Utf8Path::new("dir");
    let sub = Utf8Path::new("dir/sub");
    assert!(draft.rename(root, sub).await.is_err());
    assert!(draft.rename(sub, root).await.is_err());
    assert!(draft.changes().await.unwrap().is_empty());
    assert_eq!(text(&draft, "dir/f").await.as_deref(), Some("first"));
    assert_eq!(text(&draft, "dir/sub/f").await.as_deref(), Some("second"));
}

#[tokio::test]
async fn moving_a_directory_does_not_replace_a_later_project_addition() {
    let base = project();
    let draft = draft(&base, "move_new").await;
    draft
        .rename(Utf8Path::new("BP/entities"), Utf8Path::new("BP/mobs"))
        .await
        .unwrap();
    let file = Utf8Path::new("BP/entities/new.json");
    base.write(file, b"project-only").await.unwrap();
    let reopened = DraftFs::new(base.clone(), "move_new");
    assert!(!reopened.exists(file).await.unwrap());
    reopened.write(file, b"draft").await.unwrap();
    let kept = reopened.keep(None, None).await.unwrap();
    assert_eq!(kept.conflicts.len(), 1);
    assert_eq!(kept.conflicts[0].path, file.as_str());
    assert_eq!(reopened.read(file).await.unwrap(), b"draft");
    assert_eq!(base.read(file).await.unwrap(), b"project-only");
}

#[tokio::test]
async fn moving_a_directory_preserves_inherited_empty_children() {
    let base = project();
    let old = Utf8Path::new("BP/entities/blank/deep");
    let new = Utf8Path::new("BP/mobs/blank/deep");
    base.create_dir_all(old).await.unwrap();
    let draft = draft(&base, "inherited_empty").await;
    draft
        .rename(Utf8Path::new("BP/entities"), Utf8Path::new("BP/mobs"))
        .await
        .unwrap();
    assert!(draft.is_dir(new).await.unwrap());
    assert!(!draft.exists(old).await.unwrap());
}

#[tokio::test]
async fn moving_a_directory_preserves_another_handles_destination() {
    let base = project();
    let draft = draft(&base, "destination").await;
    let other = DraftFs::new(base.clone(), "destination");
    let dst = Utf8Path::new("BP/mobs/pig.json");
    assert!(!draft.exists(Utf8Path::new("BP/mobs")).await.unwrap());
    other.write(dst, b"new draft edit").await.unwrap();
    let result = draft
        .rename(Utf8Path::new("BP/entities"), Utf8Path::new("BP/mobs"))
        .await;
    assert!(result.is_err());
    let reopened = DraftFs::new(base, "destination");
    assert!(reopened
        .exists(Utf8Path::new("BP/entities/pig.json"))
        .await
        .unwrap());
    assert_eq!(
        reopened.read(dst).await.unwrap(),
        b"new draft edit",
        "{result:?}"
    );
}

#[tokio::test]
async fn moving_a_directory_protects_the_projects_destination() {
    let base = project();
    let draft = draft(&base, "destination").await;
    let dst = Utf8Path::new("BP/mobs/pig.json");
    base.write(dst, b"project-only").await.unwrap();
    let result = draft
        .rename(Utf8Path::new("BP/entities"), Utf8Path::new("BP/mobs"))
        .await;
    assert!(result.is_err());
    assert!(draft.changes().await.unwrap().is_empty());
    assert_eq!(draft.read(dst).await.unwrap(), b"project-only");
}

#[cfg(feature = "native")]
#[tokio::test]
async fn a_case_only_directory_move_cannot_replace_a_draft_edit() {
    let dir = tempfile::tempdir().unwrap();
    let base: Arc<dyn ProjectFs> = Arc::new(salp_fs::NativeFs::new(dir.path()));
    let old = Utf8Path::new("BP/entities");
    let new = Utf8Path::new("BP/Entities");
    let original = old.join("pig.json");
    base.write(&original, b"original").await.unwrap();
    if !base.case_insensitive().await.unwrap() {
        return;
    }
    let draft = draft(&base, "alias").await;
    let other = DraftFs::new(base.clone(), "alias");
    let edited = new.join("pig.json");
    other.write(&edited, b"edited").await.unwrap();
    assert!(draft.rename(old, new).await.is_err());
    assert_eq!(draft.read(&edited).await.unwrap(), b"edited");
    draft.keep(None, None).await.unwrap();
    assert_eq!(base.read(&original).await.unwrap(), b"edited");
}

#[tokio::test]
async fn moving_an_empty_folder_back_restores_it_after_reopening() {
    let base = project();
    let old = Utf8Path::new("empty");
    let new = Utf8Path::new("moved");
    base.create_dir_all(old).await.unwrap();
    let draft = draft(&base, "roundtrip").await;
    draft.rename(old, new).await.unwrap();
    draft.rename(new, old).await.unwrap();
    assert!(draft.changes().await.unwrap().is_empty());
    assert!(DraftFs::new(base, "roundtrip").is_dir(old).await.unwrap());
}

#[tokio::test]
async fn refreshing_a_moved_directory_drops_local_creation_markers() {
    let base = project();
    let draft = draft(&base, "refresh").await;
    let old = Utf8Path::new("BP/entities");
    draft.create_dir_all(old).await.unwrap();
    DraftFs::new(base, "refresh")
        .rename(old, Utf8Path::new("BP/mobs"))
        .await
        .unwrap();
    draft.refresh().await.unwrap();
    assert!(!draft.exists(old).await.unwrap());
}

#[tokio::test]
async fn restoring_a_checkpoint_drops_the_moved_empty_directory() {
    for restart in [true, false] {
        let base = project();
        let draft = draft(&base, "checkpoint").await;
        let old = Utf8Path::new("BP/entities");
        let blank = old.join("blank");
        let new = Utf8Path::new("BP/mobs");
        draft.create_dir_all(&blank).await.unwrap();
        draft.checkpoint("before").await.unwrap();
        draft.rename(old, new).await.unwrap();
        let draft = if restart {
            DraftFs::new(base, "checkpoint")
        } else {
            draft
        };
        draft.restore("before").await.unwrap();
        assert!(draft.changes().await.unwrap().is_empty());
        assert!(!draft.exists(new).await.unwrap());
        assert_eq!(draft.is_dir(&blank).await.unwrap(), !restart);
        assert!(draft.is_dir(old).await.unwrap());
    }
}

#[tokio::test]
async fn refreshing_preserves_parents_of_empty_folders_after_a_file_is_deleted() {
    let base = project();
    let draft = draft(&base, "refresh").await;
    let folder = Utf8Path::new("BP/only");
    let blank = folder.join("blank");
    let file = folder.join("a.txt");
    draft.create_dir_all(&blank).await.unwrap();
    draft.write(&file, b"a").await.unwrap();
    DraftFs::new(base, "refresh")
        .remove_file(&file)
        .await
        .unwrap();
    draft.refresh().await.unwrap();
    assert!(draft.is_dir(&blank).await.unwrap());
    assert!(draft.is_dir(folder).await.unwrap());
}

#[tokio::test]
async fn refreshing_preserves_checkpoint_folders_after_an_unrelated_edit() {
    let base = project();
    let draft = draft(&base, "checkpoint").await;
    let blank = Utf8Path::new("BP/empty");
    draft.create_dir_all(blank).await.unwrap();
    draft.checkpoint("before").await.unwrap();
    DraftFs::new(base, "checkpoint")
        .write(Utf8Path::new("BP/edited"), b"new")
        .await
        .unwrap();
    draft.restore("before").await.unwrap();
    assert!(draft.is_dir(blank).await.unwrap());
}

#[tokio::test]
async fn replacing_a_checkpoint_with_identical_files_drops_old_empty_folders() {
    let base = project();
    let draft = draft(&base, "checkpoint").await;
    let blank = Utf8Path::new("BP/empty");
    draft.create_dir_all(blank).await.unwrap();
    draft.checkpoint("before").await.unwrap();
    draft.remove_dir_all(blank).await.unwrap();
    DraftFs::new(base, "checkpoint")
        .checkpoint("before")
        .await
        .unwrap();
    draft.restore("before").await.unwrap();
    assert!(!draft.exists(blank).await.unwrap());
}

#[tokio::test]
async fn an_empty_addition_is_distinct_from_a_missing_base() {
    let path = Utf8Path::new("BP/new.txt");
    for (project_bytes, draft_bytes) in [
        (b"".as_slice(), b"text".as_slice()),
        (b"text".as_slice(), b"".as_slice()),
    ] {
        let base = project();
        let draft = draft(&base, "added").await;
        draft.write(path, draft_bytes).await.unwrap();
        base.write(path, project_bytes).await.unwrap();
        let kept = draft.keep(None, None).await.unwrap();
        assert_eq!(kept.conflicts.len(), 1);
        assert_eq!(base.read(path).await.unwrap(), project_bytes);
        assert_eq!(draft.read(path).await.unwrap(), draft_bytes);
        draft.keep(None, Some(DraftSide::Draft)).await.unwrap();
        assert_eq!(base.read(path).await.unwrap(), draft_bytes);
    }
}

#[cfg(feature = "native")]
#[tokio::test]
async fn a_child_case_rename_preserves_an_earlier_parent_edit() {
    check_parent_alias("pig.json", Some(("BP/Entities/pig.json", true))).await;
}

#[cfg(feature = "native")]
#[tokio::test]
async fn a_child_case_rename_preserves_a_later_parent_edit() {
    check_parent_alias("pig.json", Some(("BP/Entities/pig.json", false))).await;
}

#[cfg(feature = "native")]
#[tokio::test]
async fn a_child_case_rename_without_competing_edits_keeps_the_file() {
    check_parent_alias("pig.json", None).await;
}

#[cfg(feature = "native")]
#[tokio::test]
async fn a_child_case_rename_preserves_a_parent_edit_at_a_third_spelling() {
    check_parent_alias("pig.json", Some(("BP/ENTITIES/pig.json", true))).await;
}

#[cfg(feature = "native")]
#[tokio::test]
async fn a_child_case_rename_preserves_a_parent_edit_at_a_third_spelling_after_the_move() {
    check_parent_alias("pig.json", Some(("BP/entities/PIG.json", false))).await;
}

#[cfg(feature = "native")]
#[tokio::test]
async fn a_child_case_rename_preserves_a_parent_edit_at_a_third_spelling_with_unicode() {
    check_parent_alias("pîg.json", Some(("BP/ENTITIES/PÎG.json", false))).await;
}

#[cfg(feature = "native")]
async fn check_parent_alias(name: &str, edit: Option<(&str, bool)>) {
    let dir = tempfile::tempdir().unwrap();
    let base: Arc<dyn ProjectFs> = Arc::new(salp_fs::NativeFs::new(dir.path()));
    let old = Utf8Path::new("BP/entities");
    let new = Utf8Path::new("BP/Entities");
    let original = old.join(name);
    base.write(&original, b"original").await.unwrap();
    if !base.case_insensitive().await.unwrap() {
        return;
    }
    if let Some((alias, _)) = edit {
        if !base.exists(Utf8Path::new(alias)).await.unwrap() {
            return;
        }
    }
    let parent = Arc::new(draft(&base, "parent").await);
    let child = DraftFs::new(parent.clone(), "child");
    child.create("Child", Some("parent")).await.unwrap();
    let target = new.join(name);
    if let Some((path, true)) = edit {
        parent.write(Utf8Path::new(path), b"parent").await.unwrap();
    }
    child.rename(old, new).await.unwrap();
    if let Some((path, false)) = edit {
        DraftFs::new(base.clone(), "parent")
            .write(Utf8Path::new(path), b"parent")
            .await
            .unwrap();
    }
    let kept = child.keep(None, None).await;
    if let Some((path, _)) = edit {
        assert!(kept.unwrap_err().to_string().contains("parent draft"));
        assert_eq!(parent.changes().await.unwrap().len(), 1);
        assert_eq!(parent.read(Utf8Path::new(path)).await.unwrap(), b"parent");
        assert_eq!(child.read(&target).await.unwrap(), b"original");
        assert_eq!(base.read(&original).await.unwrap(), b"original");
        assert!(parent.keep(None, None).await.unwrap().conflicts.is_empty());
        assert_eq!(base.read(&target).await.unwrap(), b"parent");
    } else {
        assert!(kept.unwrap().conflicts.is_empty());
        assert!(parent.keep(None, None).await.unwrap().conflicts.is_empty());
        assert_eq!(base.read(&target).await.unwrap(), b"original");
    }
}

#[cfg(feature = "native")]
#[tokio::test]
async fn a_child_case_rename_can_move_a_parent_only_addition() {
    check_parent_source(false).await;
}

#[cfg(feature = "native")]
#[tokio::test]
async fn a_child_case_rename_can_move_an_edited_source() {
    check_parent_source(true).await;
}

#[cfg(feature = "native")]
async fn check_parent_source(existing: bool) {
    let dir = tempfile::tempdir().unwrap();
    let base: Arc<dyn ProjectFs> = Arc::new(salp_fs::NativeFs::new(dir.path()));
    if !base.case_insensitive().await.unwrap() {
        return;
    }
    let old = Utf8Path::new("BP/entities");
    let new = Utf8Path::new("BP/Entities");
    if existing {
        base.write(&old.join("pig.json"), b"original")
            .await
            .unwrap();
    }
    let parent = Arc::new(draft(&base, "parent").await);
    parent
        .write(&old.join("pig.json"), b"parent")
        .await
        .unwrap();
    let child = DraftFs::new(parent.clone(), "child");
    child.create("Child", Some("parent")).await.unwrap();
    child.rename(old, new).await.unwrap();
    assert!(child.keep(None, None).await.unwrap().conflicts.is_empty());
    assert!(parent.keep(None, None).await.unwrap().conflicts.is_empty());
    assert_eq!(base.read(&new.join("pig.json")).await.unwrap(), b"parent");
}

#[cfg(feature = "native")]
#[tokio::test]
async fn keeping_a_renamed_child_after_the_original_disappears_preserves_parent_edits() {
    for (original, added) in [
        ("pîg.json", "PÎG.json"),
        ("straße.json", "STRAẞE.json"),
        ("pîg.json", "PI\u{0302}G.json"),
        ("pig.json", "PıG.json"),
    ] {
        let dir = tempfile::tempdir().unwrap();
        let base: Arc<dyn ProjectFs> = Arc::new(salp_fs::NativeFs::new(dir.path()));
        let old = Utf8Path::new("BP/entities");
        let new = Utf8Path::new("BP/Entities");
        let source = old.join(original);
        let destination = new.join(original);
        let added = Utf8Path::new("BP/ENTITIES").join(added);
        base.write(&source, b"original").await.unwrap();
        // Ask this volume before the original disappears. Uppercasing cannot
        // distinguish all of these names and misses some equivalent ones.
        let aliases = base.exists(&added).await.unwrap();
        let parent = Arc::new(draft(&base, "parent").await);
        let child = DraftFs::new(parent.clone(), "child");
        child.create("Child", Some("parent")).await.unwrap();
        child.rename(old, new).await.unwrap();
        base.remove_file(&source).await.unwrap();
        parent.write(&added, b"parent").await.unwrap();

        assert!(child.keep(None, None).await.unwrap().conflicts.is_empty());
        let kept = parent.keep(None, None).await.unwrap();
        if aliases {
            // Whichever version reached disk, the other must remain available.
            assert_eq!(
                kept.conflicts.len(),
                1,
                "{added} aliases {destination}: {kept:?}"
            );
            let saved = base.read(&added).await.unwrap();
            let pending = parent
                .read(Utf8Path::new(&kept.conflicts[0].path))
                .await
                .unwrap();
            assert!(
                saved == b"parent" && pending == b"original"
                    || saved == b"original" && pending == b"parent"
            );
        } else {
            assert!(
                kept.conflicts.is_empty(),
                "{added} differs from {destination}: {kept:?}"
            );
            assert_eq!(base.read(&added).await.unwrap(), b"parent");
            assert_eq!(base.read(&destination).await.unwrap(), b"original");
        }
    }
}

#[cfg(feature = "native")]
#[tokio::test]
async fn a_child_can_reverse_a_parent_case_rename() {
    let dir = tempfile::tempdir().unwrap();
    let base: Arc<dyn ProjectFs> = Arc::new(salp_fs::NativeFs::new(dir.path()));
    let old = Utf8Path::new("BP/entities");
    let new = Utf8Path::new("BP/Entities");
    let path = old.join("pig.json");
    base.write(&path, b"original").await.unwrap();
    if !base.case_insensitive().await.unwrap() {
        return;
    }
    let parent = Arc::new(draft(&base, "parent").await);
    parent.rename(old, new).await.unwrap();
    let child = DraftFs::new(parent.clone(), "child");
    child.create("Child", Some("parent")).await.unwrap();
    child.rename(new, old).await.unwrap();
    child.write(&path, b"edited").await.unwrap();
    assert!(child.keep(None, None).await.unwrap().conflicts.is_empty());
    assert_eq!(parent.read(&path).await.unwrap(), b"edited");
    assert!(parent.keep(None, None).await.unwrap().conflicts.is_empty());
    assert_eq!(base.read(&path).await.unwrap(), b"edited");
}

#[cfg(feature = "native")]
#[tokio::test]
async fn a_child_rename_ignores_a_parent_edit_below_an_unrelated_file() {
    check_blocked_parent_edit(|path| std::fs::write(path, b"file").unwrap()).await;
}

#[cfg(all(unix, feature = "native"))]
#[tokio::test]
async fn a_child_rename_ignores_a_parent_edit_below_an_unrelated_link_loop() {
    check_blocked_parent_edit(|path| std::os::unix::fs::symlink("other", path).unwrap()).await;
}

#[cfg(feature = "native")]
async fn check_blocked_parent_edit(block: impl FnOnce(&std::path::Path)) {
    let dir = tempfile::tempdir().unwrap();
    let base: Arc<dyn ProjectFs> = Arc::new(salp_fs::NativeFs::new(dir.path()));
    let old = Utf8Path::new("BP/entities");
    let new = Utf8Path::new("BP/Entities");
    base.write(&old.join("pig.json"), b"original")
        .await
        .unwrap();
    if !base.case_insensitive().await.unwrap() {
        return;
    }
    let other = Utf8Path::new("other/ä.txt");
    base.write(other, b"saved").await.unwrap();
    let parent = Arc::new(draft(&base, "parent").await);
    parent.write(other, b"parent").await.unwrap();
    let child = DraftFs::new(parent.clone(), "child");
    child.create("Child", Some("parent")).await.unwrap();
    child.rename(old, new).await.unwrap();
    base.remove_dir_all(Utf8Path::new("other")).await.unwrap();
    block(&dir.path().join("other"));
    assert!(child.keep(None, None).await.unwrap().conflicts.is_empty());
    assert_eq!(parent.read(other).await.unwrap(), b"parent");
    assert_eq!(
        parent.read(&new.join("pig.json")).await.unwrap(),
        b"original"
    );
}
