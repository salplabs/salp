#[cfg(feature = "build")]
use salp_protocol::{BuildRequest, BuildResponse};
use salp_protocol::{
    DraftDiscardRequest, DraftKeepRequest, DraftKnownChange, DraftOpenRequest, FsRequest,
    ProjectRootRequest, Request, Response,
};

use super::*;
use crate::test_support::MemHost;

const CONFIG: &str =
    r#"{"name":"moth","namespace":"moth","packs":{"behaviorPack":"BP","resourcePack":"RP"}}"#;

fn item(name: &str) -> String {
    format!(
        r#"{{
  "format_version": "1.21.0",
  "minecraft:item": {{
    "description": {{ "identifier": "moth:{name}" }},
    "components": {{ "minecraft:max_stack_size": 16 }}
  }}
}}
"#
    )
}

fn service() -> Service<MemHost> {
    let lamp = item("lamp");
    Service::new(MemHost::new(&[
        ("config.json", CONFIG),
        ("BP/items/lamp.json", &lamp),
        ("BP/functions/start.mcfunction", "say hi\n"),
    ]))
}

async fn draft(service: &Service<impl Host>, request: DraftRequest) -> DraftResponse {
    match service.handle(Request::Draft(request)).await.unwrap() {
        Response::Draft(response) => response,
        other => panic!("unexpected response {other:?}"),
    }
}

async fn open(service: &Service<impl Host>, id: &str) -> String {
    let request = DraftOpenRequest {
        root_path: "/moth".into(),
        id: id.into(),
        title: "Glow".into(),
    };
    match draft(service, DraftRequest::Open(request)).await {
        DraftResponse::Draft(summary) => summary.root_path,
        other => panic!("unexpected response {other:?}"),
    }
}

async fn read(service: &Service<impl Host>, root: &str, path: &str) -> Option<String> {
    let fs = service.host.admit_project(root).unwrap().source_fs;
    let bytes = fs.read(camino::Utf8Path::new(path)).await.ok()?;
    Some(String::from_utf8(bytes).unwrap())
}

fn apply_request(root: &str, edits: Vec<DraftEdit>) -> DraftRequest {
    DraftRequest::Apply(DraftApplyRequest {
        root_path: root.into(),
        edits,
        check: true,
    })
}

fn replace(path: &str, find: &str, with: &str) -> DraftEdit {
    DraftEdit::Replace {
        path: path.into(),
        find: find.into(),
        replace: with.into(),
        all: false,
    }
}

#[cfg(all(feature = "language", feature = "lint"))]
#[tokio::test]
async fn a_batch_edits_the_draft_only_and_reports_what_it_broke() {
    let service = service();
    let root = open(&service, "glow").await;
    let edits = vec![
        replace("BP/items/lamp.json", "16", "\"many\""),
        DraftEdit::Write {
            path: "BP/items/moth.json".into(),
            text: item("moth"),
            expected: Some(DraftExpectation::Missing),
        },
    ];
    let DraftResponse::Applied { paths, check } =
        draft(&service, apply_request(&root, edits)).await
    else {
        panic!("edits were not applied");
    };
    assert_eq!(paths, ["BP/items/lamp.json", "BP/items/moth.json"]);
    let check = check.expect("the check ran");
    assert!(!check.introduced.is_empty());
    assert!(check
        .introduced
        .iter()
        .all(|finding| finding.path.as_deref() == Some("BP/items/lamp.json")));
    assert_eq!(
        read(&service, "/moth", "BP/items/lamp.json").await,
        Some(item("lamp"))
    );
    assert_eq!(read(&service, "/moth", "BP/items/moth.json").await, None);

    // Fixed again: nothing introduced.
    let edits = vec![replace("BP/items/lamp.json", "\"many\"", "32")];
    let DraftResponse::Applied { check, .. } = draft(&service, apply_request(&root, edits)).await
    else {
        panic!("edits were not applied");
    };
    assert_eq!(check.unwrap().introduced, []);
}

#[tokio::test]
async fn a_batch_with_one_stale_edit_changes_nothing() {
    let service = service();
    let root = open(&service, "glow").await;
    for edits in [
        vec![
            replace("BP/items/lamp.json", "16", "1"),
            replace("BP/items/lamp.json", "gone", "1"),
        ],
        vec![
            replace("BP/items/lamp.json", "16", "1"),
            DraftEdit::Write {
                path: "BP/functions/start.mcfunction".into(),
                text: "say bye\n".into(),
                expected: Some(DraftExpectation::Text {
                    text: "say hello\n".into(),
                }),
            },
        ],
    ] {
        let failure = service
            .handle(Request::Draft(apply_request(&root, edits)))
            .await
            .unwrap_err();
        assert_eq!(failure.code, ErrorCode::StaleRevision, "{failure:?}");
    }
    assert_eq!(
        read(&service, &root, "BP/items/lamp.json").await,
        Some(item("lamp"))
    );
}

#[cfg(not(target_arch = "wasm32"))]
#[tokio::test]
async fn concurrent_writes_cannot_both_use_the_same_expected_text() {
    check_concurrent_writes("/moth/salp/.local/drafts/glow").await;
}

#[cfg(not(target_arch = "wasm32"))]
#[tokio::test]
async fn equivalent_draft_addresses_share_the_write_lock() {
    check_concurrent_writes(r"/moth/salp/.local/drafts\glow").await;
}

#[cfg(not(target_arch = "wasm32"))]
async fn check_concurrent_writes(other_root: &str) {
    struct YieldingFs(salp_fs::MemFs);
    impl ProjectFs for YieldingFs {
        salp_fs::delegate_project_fs!(0; write, remove_file, create_dir_all, remove_dir_all, exists, is_dir, read_dir);

        fn read<'a>(&'a self, path: &'a camino::Utf8Path) -> salp_fs::FsFuture<'a, Vec<u8>> {
            Box::pin(async move {
                let bytes = self.0.read(path).await?;
                // Let the other request run while this read is in flight.
                if path == "notes.txt" {
                    tokio::task::yield_now().await;
                }
                Ok(bytes)
            })
        }
    }

    let service = Service::new(crate::BrowserHost::new(|| 0));
    let fs = YieldingFs(salp_fs::MemFs::with_files([("notes.txt", "start")]));
    service.host().register_root("/moth", Arc::new(fs));
    let root = open(&service, "glow").await;
    let write = |root_path: &str, text: &str| {
        service.handle(Request::Draft(DraftRequest::Apply(DraftApplyRequest {
            root_path: root_path.into(),
            edits: vec![DraftEdit::Write {
                path: "notes.txt".into(),
                text: text.into(),
                expected: Some(DraftExpectation::Text {
                    text: "start".into(),
                }),
            }],
            check: false,
        })))
    };
    let (a, b) = tokio::join!(write(&root, "one"), write(other_root, "two"));
    let (winner, failure) = match (a, b) {
        (Ok(_), Err(stale)) => ("one", stale),
        (Err(stale), Ok(_)) => ("two", stale),
        results => panic!("expected exactly one successful edit, got {results:?}"),
    };
    assert_eq!(failure.code, ErrorCode::StaleRevision);
    let saved = read(&service, &root, "notes.txt").await;
    assert_eq!(saved.as_deref(), Some(winner));
}

#[cfg(all(feature = "language", feature = "lint"))]
#[tokio::test]
async fn draft_checks_use_the_current_browser_registration() {
    const PATH: &str = "BP/functions/start.mcfunction";
    let service = Service::new(crate::BrowserHost::new(|| 0));
    for (original, expected) in [("function missing_one\n", 0), ("say hi\n", 1)] {
        let fs = salp_fs::MemFs::with_files([("config.json", CONFIG), (PATH, original)]);
        service.host().register_root("/moth", Arc::new(fs));
        let root = open(&service, "glow").await;
        let edits = vec![DraftEdit::Write {
            path: PATH.into(),
            text: "say hi\nfunction missing_one\n".into(),
            expected: None,
        }];
        let DraftResponse::Applied {
            check: Some(check), ..
        } = draft(&service, apply_request(&root, edits)).await
        else {
            panic!("expected checked edits");
        };
        assert_eq!(check.introduced.len(), expected, "base: {original:?}");
    }
}

#[tokio::test]
async fn a_draft_cannot_turn_a_virtual_case_alias_into_a_distinct_folder() {
    use camino::Utf8Path;
    let service = Service::new(crate::BrowserHost::new(|| 0));
    let fs = Arc::new(salp_fs::CaselessFs::default());
    fs.write(Utf8Path::new("bp/a.json"), b"{}").await.unwrap();
    fs.write(Utf8Path::new("ä/a.json"), b"{}").await.unwrap();
    fs.write(Utf8Path::new("bp/ß/a.json"), b"{}").await.unwrap();
    fs.write(Utf8Path::new("bp/ss/b.json"), b"{}")
        .await
        .unwrap();
    fs.write(Utf8Path::new("bp/straße/a.json"), b"{}")
        .await
        .unwrap();
    service.host().register_root("/moth", fs);
    let root = open(&service, "glow").await;
    let draft = service.host.admit_project(&root).unwrap().source_fs;
    for (from, to) in [
        ("Fresh", "fresh/copy"),
        ("BP", "bp/copy"),
        ("BP/fresh", "bp/fresh/copy"),
        ("BP/fresh", "bp/FRESH/copy"),
        ("BP/fresh", "BP/FRESH/copy"),
        ("Ä/fresh", "ä/FRESH/copy"),
        ("Ä/Ä", "ä/ä/copy"),
        ("ä/Ä", "ä/ä/copy"),
        ("Ä/fresh", "Ä/FRESH/copy"),
        ("bp/straße/fresh", "bp/straße/FRESH/copy"),
        ("bp/ß/fresh", "bp/ß/FRESH/copy"),
    ] {
        draft
            .write(&Utf8Path::new(from).join("new.json"), b"{}")
            .await
            .unwrap();
        let result = service
            .handle(Request::Fs(FsRequest::CopyPath(
                salp_protocol::ProjectPathTransferRequest {
                    root_path: root.clone(),
                    from: from.into(),
                    to: to.into(),
                },
            )))
            .await;
        assert!(!draft.exists(Utf8Path::new(to)).await.unwrap());
        assert_eq!(
            result.unwrap_err().code,
            salp_protocol::ErrorCode::InvalidInput
        );
    }
}

#[cfg(feature = "build")]
#[tokio::test]
async fn other_requests_work_in_a_draft_by_its_root() {
    let service = service();
    let root = open(&service, "glow").await;
    let request: FsRequest = serde_json::from_value(serde_json::json!({
        "type": "writeText",
        "rootPath": root,
        "path": "BP/functions/start.mcfunction",
        "content": "say draft\n",
    }))
    .unwrap();
    service.handle(Request::Fs(request)).await.unwrap();
    assert_eq!(
        read(&service, "/moth", "BP/functions/start.mcfunction").await,
        Some("say hi\n".into())
    );
    let request = DraftChangesRequest {
        root_path: root.clone(),
        since: None,
        contents: false,
        known: Vec::new(),
    };
    let DraftResponse::Changes { changes } = draft(&service, DraftRequest::Changes(request)).await
    else {
        panic!("no changes");
    };
    assert_eq!(changes.len(), 1);
    assert_eq!((changes[0].added, changes[0].removed), (1, 1));

    // A build publishes to the project's output folder, not into the draft.
    let build = |request: serde_json::Value| {
        let request: BuildRequest = serde_json::from_value(request).unwrap();
        service.handle(Request::Build(request))
    };
    let opened = build(serde_json::json!({
        "type": "openSession",
        "path": root,
        "options": { "targets": ["dist"], "savedOnly": true },
    }));
    let Response::Build(BuildResponse::SessionOpened(opened)) = opened.await.unwrap() else {
        panic!("no build session");
    };
    let session_id = opened.session_id;
    build(serde_json::json!({ "type": "buildSession", "sessionId": session_id }))
        .await
        .unwrap();
    let project = service.host.admit_project("/moth").unwrap().source_fs;
    let built = project
        .walk_files(camino::Utf8Path::new("dist"))
        .await
        .unwrap();
    let function = built
        .iter()
        .find(|path| path.ends_with("functions/start.mcfunction"))
        .expect("the function was built");
    assert_eq!(project.read(function).await.unwrap(), b"say draft\n");
    // The session stays open while the draft goes on, and reads what it has now.
    let edit = DraftEdit::Write {
        path: "BP/functions/start.mcfunction".into(),
        text: "say again\n".into(),
        expected: None,
    };
    draft(&service, apply_request(&root, vec![edit])).await;
    build(serde_json::json!({ "type": "buildSession", "sessionId": session_id }))
        .await
        .unwrap();
    assert_eq!(project.read(function).await.unwrap(), b"say again\n");
    let request = DraftChangesRequest {
        root_path: root,
        since: None,
        contents: false,
        known: Vec::new(),
    };
    let DraftResponse::Changes { changes } = draft(&service, DraftRequest::Changes(request)).await
    else {
        panic!("no changes");
    };
    assert_eq!(changes.len(), 1, "{changes:?}");
}

/// A device gets the draft, the project and the draft again: each installs over the last.
#[cfg(feature = "build")]
#[tokio::test]
async fn exports_of_a_draft_and_its_project_share_one_version_history() {
    const MANIFEST: &str = r#"{"format_version":2,"header":{"name":"Moth","uuid":"11111111-1111-4111-8111-111111111111","version":[1,0,0]},"modules":[{"type":"data","uuid":"aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa","version":[1,0,0]}]}"#;
    let service = Service::new(MemHost::new(&[
        (
            "config.json",
            r#"{"name":"moth","namespace":"moth","packs":{"behaviorPack":"BP"}}"#,
        ),
        ("BP/manifest.json", MANIFEST),
        ("BP/functions/start.mcfunction", "say hi\n"),
    ]));
    let root = open(&service, "glow").await;
    let edit = DraftEdit::Write {
        path: "BP/functions/start.mcfunction".into(),
        text: "say draft\n".into(),
        expected: None,
    };
    draft(&service, apply_request(&root, vec![edit])).await;
    let build = |request: serde_json::Value| {
        let request: BuildRequest = serde_json::from_value(request).unwrap();
        service.handle(Request::Build(request))
    };
    let mut identities = Vec::new();
    for (index, path) in [root.as_str(), "/moth", root.as_str()]
        .into_iter()
        .enumerate()
    {
        let opened = build(serde_json::json!({
            "type": "openSession",
            "path": path,
            "options": { "profile": "dev", "savedOnly": true },
        }))
        .await
        .unwrap();
        let Response::Build(BuildResponse::SessionOpened(opened)) = opened else {
            panic!("no build session");
        };
        let exported = build(serde_json::json!({
            "type": "export",
            "path": path,
            "sessionId": opened.session_id,
            "profile": "dev",
            "format": "mcaddon",
        }))
        .await
        .unwrap();
        let Response::Build(BuildResponse::Exported(exported)) = exported else {
            panic!("nothing exported");
        };
        let export = &exported.exports[0];
        let files = salp_export::extract_zip_entries(&export.archives[0].bytes).unwrap();
        let (_, function) = files
            .iter()
            .find(|(path, _)| path.to_string().ends_with("functions/start.mcfunction"))
            .expect("the function was exported");
        let expected = if path == "/moth" {
            "say hi\n"
        } else {
            "say draft\n"
        };
        assert_eq!(function, expected.as_bytes());
        let identity = &export.export_allocation.as_ref().unwrap().identity;
        assert_eq!(identity.version, [1, 0, index as u32 + 1]);
        identities.push(identity.channel.clone());
    }
    identities.dedup();
    assert_eq!(identities.len(), 1);
}

#[tokio::test]
async fn known_changes_come_back_without_contents() {
    let service = service();
    let root = open(&service, "glow").await;
    let file = |path: &str, text: &str| DraftEdit::Write {
        path: path.into(),
        text: text.into(),
        expected: None,
    };
    let edits = vec![file("BP/a.txt", "a\n"), file("BP/b.txt", "b\n")];
    draft(&service, apply_request(&root, edits)).await;
    let read = |known: Vec<DraftKnownChange>| {
        let request = DraftChangesRequest {
            root_path: root.clone(),
            since: None,
            contents: true,
            known,
        };
        async {
            match draft(&service, DraftRequest::Changes(request)).await {
                DraftResponse::Changes { changes } => changes,
                _ => panic!("no changes"),
            }
        }
    };
    let known = read(Vec::new())
        .await
        .into_iter()
        .map(|change| DraftKnownChange {
            path: change.path,
            revision: change.revision,
        })
        .collect();
    draft(
        &service,
        apply_request(&root, vec![file("BP/b.txt", "b\nmore\n")]),
    )
    .await;
    let changes = read(known).await;
    assert!(changes[0].unchanged && changes[0].after.is_none());
    assert!(!changes[1].unchanged && changes[1].after.is_some());
    assert_eq!(changes[1].added, 2);
}

#[tokio::test]
async fn keep_merges_and_discard_removes() {
    let service = service();
    let root = open(&service, "glow").await;
    let other = open(&service, "other").await;
    let edits = vec![replace("BP/functions/start.mcfunction", "hi", "kept")];
    draft(&service, apply_request(&root, edits)).await;
    let kept = keep(&service, &root).await;
    assert_eq!(kept.written, ["BP/functions/start.mcfunction"]);
    assert_eq!(
        read(&service, "/moth", "BP/functions/start.mcfunction").await,
        Some("say kept\n".into())
    );
    // The other draft did not touch the file, so it shows the kept version.
    assert_eq!(
        read(&service, &other, "BP/functions/start.mcfunction").await,
        Some("say kept\n".into())
    );
    let request = DraftDiscardRequest {
        root_path: root,
        paths: None,
    };
    draft(&service, DraftRequest::Discard(request)).await;
    let drafts = list(&service).await;
    assert_eq!(drafts.len(), 1);
    assert_eq!(drafts[0].id, "other");
}

#[cfg(all(feature = "language", feature = "lint"))]
#[tokio::test]
async fn the_full_check_covers_files_the_draft_did_not_touch() {
    let service = service();
    let root = open(&service, "glow").await;
    let edits = vec![DraftEdit::Write {
        path: "BP/functions/bad.mcfunction".into(),
        text: "function missing_one\n".into(),
        expected: None,
    }];
    draft(&service, apply_request(&root, edits)).await;
    let request = ProjectRootRequest { root_path: root };
    let DraftResponse::Checked(check) = draft(&service, DraftRequest::Check(request)).await else {
        panic!("not checked");
    };
    assert!(check.files_checked >= 3, "{check:?}");
    assert!(check
        .introduced
        .iter()
        .all(|finding| finding.path.as_deref() == Some("BP/functions/bad.mcfunction")));
}

async fn stack(service: &Service<MemHost>, over: &str, id: &str) -> String {
    let request = DraftOpenRequest {
        root_path: over.into(),
        id: id.into(),
        title: "Part".into(),
    };
    match draft(service, DraftRequest::Open(request)).await {
        DraftResponse::Draft(summary) => summary.root_path,
        other => panic!("unexpected response {other:?}"),
    }
}

async fn keep(service: &Service<MemHost>, root: &str) -> DraftKept {
    let request = DraftKeepRequest {
        root_path: root.into(),
        paths: None,
        prefer: None,
    };
    match draft(service, DraftRequest::Keep(request)).await {
        DraftResponse::Kept(kept) => kept,
        other => panic!("unexpected response {other:?}"),
    }
}

async fn list(service: &Service<MemHost>) -> Vec<DraftSummary> {
    let request = ProjectRootRequest {
        root_path: "/moth".into(),
    };
    match draft(service, DraftRequest::List(request)).await {
        DraftResponse::Drafts { drafts } => drafts,
        other => panic!("unexpected response {other:?}"),
    }
}

#[tokio::test]
async fn stacked_drafts_meet_in_the_one_below_them() {
    const START: &str = "BP/functions/start.mcfunction";
    let service = service();
    let job = open(&service, "job").await;
    let one = stack(&service, &job, "one").await;
    let two = stack(&service, &job, "two").await;
    assert_eq!(one, "/moth/salp/.local/drafts/job/salp/.local/drafts/one");

    let edits = vec![replace(START, "say hi", "say one\nsay hi")];
    draft(&service, apply_request(&one, edits)).await;
    assert_eq!(
        read(&service, &job, START).await,
        Some("say hi\n".into()),
        "nothing arrives before it is kept"
    );
    assert_eq!(keep(&service, &one).await.written, [START]);
    let merged = Some("say one\nsay hi\n".to_owned());
    assert_eq!(read(&service, &job, START).await, merged);
    assert_eq!(
        read(&service, &two, START).await,
        merged,
        "a part sees the others' results"
    );
    assert_eq!(
        read(&service, "/moth", START).await,
        Some("say hi\n".into())
    );

    // The same root for every draft, however it was reached.
    let mut roots = list(&service)
        .await
        .into_iter()
        .map(|draft| (draft.id, draft.over, draft.root_path))
        .collect::<Vec<_>>();
    roots.sort();
    assert_eq!(
        roots,
        [
            ("job".into(), None, job.clone()),
            ("one".into(), Some("job".into()), one),
            ("two".into(), Some("job".into()), two.clone()),
        ]
    );

    assert_eq!(keep(&service, &job).await.written, [START]);
    assert_eq!(read(&service, "/moth", START).await, merged);

    // Dropping the job leaves its parts something to stand on.
    let request = DraftDiscardRequest {
        root_path: job,
        paths: None,
    };
    draft(&service, DraftRequest::Discard(request)).await;
    assert_eq!(read(&service, &two, START).await, merged);
}

#[tokio::test]
async fn keeping_a_stacked_draft_by_its_short_root_cannot_bypass_the_parent() {
    let service = service();
    let job = open(&service, "job").await;
    let part = stack(&service, &job, "part").await;
    let edits = vec![DraftEdit::Write {
        path: "notes.txt".into(),
        text: "pending".into(),
        expected: Some(DraftExpectation::Missing),
    }];
    draft(&service, apply_request(&part, edits)).await;
    let request = DraftKeepRequest {
        root_path: draft_root("/moth", "part"),
        paths: None,
        prefer: None,
    };
    let result = service
        .handle(Request::Draft(DraftRequest::Keep(request)))
        .await;
    assert_eq!(
        read(&service, "/moth", "notes.txt").await,
        None,
        "{result:?}"
    );
    let owner = if result.is_err() { &part } else { &job };
    assert_eq!(
        read(&service, owner, "notes.txt").await.as_deref(),
        Some("pending")
    );
}

#[tokio::test]
async fn a_shortened_address_cannot_edit_the_same_draft_through_another_handle() {
    let service = service();
    let job = open(&service, "job").await;
    let part = stack(&service, &job, "part").await;
    let leaf = stack(&service, &part, "leaf").await;
    let short = draft_root("/moth", "part");
    for root in [&short, &draft_root(&short, "leaf")] {
        let edits = vec![DraftEdit::Write {
            path: "notes.txt".into(),
            text: "wrong base".into(),
            expected: None,
        }];
        let failure = service
            .handle(Request::Draft(apply_request(root, edits)))
            .await
            .unwrap_err();
        assert_eq!(failure.code, ErrorCode::InvalidInput);
    }
    assert_eq!(read(&service, &part, "notes.txt").await, None);
    assert_eq!(read(&service, &leaf, "notes.txt").await, None);
}

#[tokio::test]
async fn a_draft_stays_on_the_one_it_was_stacked_on() {
    let service = service();
    let job = open(&service, "job").await;
    stack(&service, &job, "part").await;
    let request = DraftOpenRequest {
        root_path: "/moth".into(),
        id: "part".into(),
        title: String::new(),
    };
    let moved = service
        .handle(Request::Draft(DraftRequest::Open(request)))
        .await;
    assert!(moved.unwrap_err().message.contains("part of draft `job`"));
}

#[cfg(all(feature = "language", feature = "lint"))]
#[tokio::test]
async fn a_part_answers_for_its_own_problems_only() {
    let service = service();
    let job = open(&service, "job").await;
    let broken = vec![replace("BP/items/lamp.json", "16", "\"many\"")];
    draft(&service, apply_request(&job, broken)).await;
    let part = stack(&service, &job, "part").await;
    let edits = vec![DraftEdit::Write {
        path: "BP/items/moth.json".into(),
        text: item("moth"),
        expected: None,
    }];
    let DraftResponse::Applied { check, .. } = draft(&service, apply_request(&part, edits)).await
    else {
        panic!("not applied");
    };
    assert_eq!(check.unwrap().introduced, []);
    let request = ProjectRootRequest {
        root_path: part.clone(),
    };
    let DraftResponse::Checked(check) = draft(&service, DraftRequest::Check(request)).await else {
        panic!("not checked");
    };
    assert_eq!(check.introduced, []);

    let edits = vec![replace("BP/items/moth.json", "16", "\"many\"")];
    let DraftResponse::Applied { check, .. } = draft(&service, apply_request(&part, edits)).await
    else {
        panic!("not applied");
    };
    let paths = check
        .unwrap()
        .introduced
        .into_iter()
        .filter_map(|finding| finding.path)
        .collect::<Vec<_>>();
    assert_eq!(paths, ["BP/items/moth.json"]);
}

/// The project's problem is new again in a part that brings it back.
#[cfg(all(feature = "language", feature = "lint"))]
#[tokio::test]
async fn a_part_is_checked_against_the_draft_below_it() {
    const BAD: &str = "BP/functions/bad.mcfunction";
    let write = |text: &str| {
        vec![DraftEdit::Write {
            path: BAD.into(),
            text: text.into(),
            expected: None,
        }]
    };
    let service = Service::new(MemHost::new(&[
        ("config.json", CONFIG),
        (BAD, "function missing_one\n"),
    ]));
    let checked = |response| match response {
        DraftResponse::Applied {
            check: Some(check), ..
        }
        | DraftResponse::Checked(check) => check.introduced.len(),
        other => panic!("unexpected response {other:?}"),
    };
    let apply = |root: &str, text: &str| {
        let DraftRequest::Apply(mut request) = apply_request(root, write(text)) else {
            unreachable!()
        };
        request.check = true;
        DraftRequest::Apply(request)
    };
    let job = open(&service, "job").await;
    assert_eq!(checked(draft(&service, apply(&job, "say hi\n")).await), 0);
    let part = stack(&service, &job, "part").await;
    let broken = apply(&part, "say hi\nfunction missing_one\n");
    assert_eq!(checked(draft(&service, broken).await), 1);
    let request = ProjectRootRequest { root_path: part };
    assert_eq!(
        checked(draft(&service, DraftRequest::Check(request)).await),
        1
    );
}

/// Keeping a draft writes to the project like a file request, so a link whose
/// target doesn't exist yet must not take the write outside of it.
#[cfg(unix)]
#[tokio::test]
async fn keeping_writes_nothing_through_links_to_nothing() {
    let dir = tempfile::tempdir().unwrap();
    let outside = dir.path().join("outside");
    let project = dir.path().join("project");
    std::fs::create_dir(&outside).unwrap();
    std::fs::create_dir_all(project.join("BP")).unwrap();
    std::fs::write(project.join("config.json"), CONFIG).unwrap();
    std::os::unix::fs::symlink("../../outside/new", project.join("BP/x.json")).unwrap();
    let service = Service::new(crate::test_support::NativeHost::new());
    let root = project.to_str().unwrap();
    let request = DraftOpenRequest {
        root_path: root.into(),
        id: "glow".into(),
        title: "Glow".into(),
    };
    let response = service.handle(Request::Draft(DraftRequest::Open(request)));
    let Response::Draft(DraftResponse::Draft(summary)) = response.await.unwrap() else {
        panic!("not opened");
    };
    let edits = vec![DraftEdit::Write {
        path: "BP/x.json".into(),
        text: "{}".into(),
        expected: None,
    }];
    let request = apply_request(&summary.root_path, edits);
    let _ = service.handle(Request::Draft(request)).await;
    let request = DraftKeepRequest {
        root_path: summary.root_path.clone(),
        paths: None,
        prefer: None,
    };
    let kept = service
        .handle(Request::Draft(DraftRequest::Keep(request)))
        .await;
    assert!(kept.is_err(), "{kept:?}");
    assert_eq!(std::fs::read_dir(&outside).unwrap().count(), 0);
}
