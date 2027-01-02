use std::fs;
use std::path::PathBuf;
use std::time::Duration;

use salp_protocol::{
    ErrorCode, LanguageQuery, LanguageQueryResult, LanguageRequest, LanguageResponse,
    LspFileChangeRequest, LspOpenRequest, Request, Response, SessionIdRequest, WorkspaceFileChange,
};

use super::*;
use crate::test_support::NativeHost;
use crate::Service;

const PACKS: &str = r#"{"name":"Demo","packs":{"behaviorPack":"BP","resourcePack":"RP"}}"#;
const KING: &str = r#"{"format_version":"1.10.0","minecraft:client_entity":{"description":{"identifier":"demo:king","geometry":{"default":"geometry.king"}}}}"#;
const MODEL: &str = r#"{"format_version":"1.8.0","geometry.king":{"bones":[]}}"#;

struct Project {
    service: Service<NativeHost>,
    folder: tempfile::TempDir,
    id: String,
}

fn write_in(folder: &std::path::Path, path: &str, text: &str) {
    let path = folder.join(path);
    fs::create_dir_all(path.parent().unwrap()).unwrap();
    fs::write(path, text).unwrap();
}

async fn language(service: &Service<NativeHost>, request: LanguageRequest) -> LanguageResponse {
    match service.handle(Request::Language(request)).await.unwrap() {
        Response::Language(response) => response,
        other => panic!("unexpected response: {other:?}"),
    }
}

async fn open_in(service: &Service<NativeHost>, folder: &std::path::Path) -> String {
    let open = LanguageRequest::OpenSession(LspOpenRequest {
        path: folder.to_str().unwrap().into(),
        root_uri: None,
    });
    let LanguageResponse::SessionOpened(opened) = language(service, open).await else {
        panic!("expected a session")
    };
    let session_id = opened.session_id.clone();
    let seed = LanguageRequest::AwaitWorkspaceSeed(SessionIdRequest { session_id });
    language(service, seed).await;
    opened.session_id
}

impl Project {
    async fn open(files: &[(&str, &str)]) -> Self {
        let folder = tempfile::tempdir().unwrap();
        write_in(folder.path(), "config.json", PACKS);
        for (path, text) in files {
            write_in(folder.path(), path, text);
        }
        let service = Service::new(NativeHost::new());
        let id = open_in(&service, folder.path()).await;
        Self {
            service,
            folder,
            id,
        }
    }

    fn path(&self, path: &str) -> PathBuf {
        self.folder.path().join(path)
    }

    fn write(&self, path: &str, text: &str) {
        write_in(self.folder.path(), path, text);
    }

    async fn next(&self) -> LspOutsideChanges {
        let next = self
            .service
            .state
            .languages
            .next_outside_changes(&self.service.host, &self.id);
        let next = tokio::time::timeout(Duration::from_secs(30), next);
        next.await.expect("outside changes").unwrap()
    }

    async fn changed(&self, paths: &[&str]) -> Option<LspOutsideChanges> {
        let paths = paths.iter().map(|&path| WatchedPath {
            path: path.into(),
            rescan: !self.path(path).is_file(),
        });
        self.service
            .state
            .languages
            .take_in(&self.service.host, &self.id, paths.collect())
            .await
            .unwrap()
    }

    /// Every changed path up to and with `last`, and in how many updates.
    async fn next_until(&self, last: &str) -> (Vec<String>, usize) {
        let mut paths = Vec::new();
        let mut updates = 0;
        while !paths.iter().any(|path| path == last) {
            let changes = self.next().await;
            assert!(!changes.everything);
            paths.extend(changes.paths);
            updates += 1;
        }
        paths.sort();
        (paths, updates)
    }

    async fn quiet(&self) {
        let next = self
            .service
            .state
            .languages
            .next_outside_changes(&self.service.host, &self.id);
        let news = tokio::time::timeout(Duration::from_millis(600), next).await;
        assert!(news.is_err(), "{news:?}");
    }

    async fn saved(&self, path: &'static str) -> Option<String> {
        let languages = &self.service.state.languages;
        let text = languages.with_analysis(&self.id, move |analysis| {
            analysis
                .saved_project_source(path)
                .map(|text| text.to_string())
        });
        text.await.unwrap()
    }

    async fn report(&self, path: &str, source: Option<&str>) {
        let change = WorkspaceFileChange {
            path: path.into(),
            source: source.map(str::to_owned),
            revision: None,
        };
        let request = LspFileChangeRequest {
            session_id: self.id.clone(),
            change,
        };
        let request = LanguageRequest::ApplyWorkspaceFileChange(request);
        language(&self.service, request).await;
    }

    /// The file with the model of the king, as the previews ask for it.
    async fn model(&self) -> Option<String> {
        let query = LanguageQuery::ModelAssets {
            path: "RP/entity/king.entity.json".into(),
            vanilla: None,
        };
        let languages = &self.service.state.languages;
        let answer = languages.query(&self.service.host, self.id.clone(), query);
        match answer.await.unwrap() {
            LanguageQueryResult::ModelAssets { assets } => {
                assets.owners[0].geometries[0].path.clone()
            }
            other => panic!("unexpected answer: {other:?}"),
        }
    }
}

#[tokio::test]
async fn an_open_session_sees_files_other_programs_write_change_and_delete() {
    let project = Project::open(&[("RP/entity/king.entity.json", KING)]).await;
    assert_eq!(project.model().await, None);

    project.write("RP/models/entity/king.json", MODEL);
    project.next_until("RP/models/entity/king.json").await;
    let path = "RP/models/entity/king.json";
    assert_eq!(project.model().await.as_deref(), Some(path));

    project.write(path, &MODEL.replace("king", "queen"));
    assert_eq!(project.next().await.paths, [path]);
    assert_eq!(project.model().await, None);

    project.write(path, MODEL);
    project.next().await;
    fs::remove_file(project.path(path)).unwrap();
    assert_eq!(project.next().await.paths, [path]);
    assert_eq!(project.model().await, None);
    assert_eq!(project.saved(path).await, None);
}

#[tokio::test]
async fn a_renamed_file_and_a_moved_folder_leave_nothing_behind() {
    let project = Project::open(&[
        ("BP/items/a.json", "{\"a\":1}"),
        ("BP/items/old/b.json", "{\"b\":1}"),
        ("BP/items/old/deep/c.json", "{\"c\":1}"),
    ])
    .await;
    fs::rename(
        project.path("BP/items/a.json"),
        project.path("BP/items/z.json"),
    )
    .unwrap();
    let mut seen = project.next_until("BP/items/z.json").await.0;
    if seen.len() < 2 {
        seen.extend(project.next().await.paths);
    }
    seen.sort();
    assert_eq!(seen, ["BP/items/a.json", "BP/items/z.json"]);
    assert_eq!(project.saved("BP/items/a.json").await, None);
    assert_eq!(project.saved("BP/items/z.json").await.unwrap(), "{\"a\":1}");

    fs::rename(project.path("BP/items/old"), project.path("BP/items/new")).unwrap();
    let mut seen = Vec::new();
    while seen.len() < 4 {
        seen.extend(project.next().await.paths);
    }
    seen.sort();
    assert_eq!(
        seen,
        [
            "BP/items/new/b.json",
            "BP/items/new/deep/c.json",
            "BP/items/old/b.json",
            "BP/items/old/deep/c.json",
        ]
    );
    assert_eq!(project.saved("BP/items/old/deep/c.json").await, None);
    assert_eq!(
        project.saved("BP/items/new/deep/c.json").await.unwrap(),
        "{\"c\":1}"
    );
}

#[tokio::test]
async fn a_file_in_place_of_a_folder_retires_its_descendants() {
    const OLD: &str = "BP/items/old.json/deep/item.json";
    const REPLACEMENT: &str = "BP/items/old.json";
    let project = Project::open(&[(OLD, "{}")]).await;
    fs::remove_dir_all(project.path(REPLACEMENT)).unwrap();
    project.write(REPLACEMENT, "[]");

    let changes = project.changed(&[REPLACEMENT]).await.unwrap();
    assert_eq!(project.saved(OLD).await, None);
    assert_eq!(project.saved(REPLACEMENT).await.as_deref(), Some("[]"));
    assert_eq!(changes.paths, [OLD, REPLACEMENT]);
}

#[tokio::test]
async fn a_file_that_comes_and_goes_within_one_burst_is_no_change() {
    let project = Project::open(&[]).await;
    project.write("BP/items/brief.json", "{}");
    fs::remove_file(project.path("BP/items/brief.json")).unwrap();
    project.quiet().await;
    assert_eq!(project.saved("BP/items/brief.json").await, None);
}

#[cfg(unix)]
#[tokio::test]
async fn new_permissions_of_the_project_folder_are_no_change() {
    use std::os::unix::fs::PermissionsExt;
    let project = Project::open(&[("BP/items/a.json", "{}")]).await;
    let shared = fs::Permissions::from_mode(0o755);
    fs::set_permissions(project.folder.path(), shared).unwrap();
    project.quiet().await;
}

#[tokio::test]
async fn what_the_editors_saved_is_no_change() {
    let project = Project::open(&[("BP/items/a.json", "{}")]).await;
    project.write("BP/items/a.json", "{\"a\":1}");
    project.report("BP/items/a.json", Some("{\"a\":1}")).await;
    project.write("RP/textures/a.png", "pixels");
    project.report("RP/textures/a.png", Some("")).await;
    project.quiet().await;

    // Textures have no text to compare, but others still change them.
    project.write("RP/textures/a.png", "other pixels");
    assert_eq!(project.next().await.paths, ["RP/textures/a.png"]);
    fs::remove_file(project.path("RP/textures/a.png")).unwrap();
    assert_eq!(project.next().await.paths, ["RP/textures/a.png"]);
}

#[tokio::test]
async fn an_open_file_keeps_its_unsaved_text() {
    let project = Project::open(&[("BP/items/a.json", "{}")]).await;
    let languages = &project.service.state.languages;
    let uri = languages
        .with_analysis(&project.id, |analysis| {
            analysis.project_file_uri("BP/items/a.json").unwrap()
        })
        .await
        .unwrap();
    let open = serde_json::json!({
        "jsonrpc": "2.0",
        "method": "textDocument/didOpen",
        "params": { "textDocument": {
            "uri": uri, "languageId": "json", "version": 1, "text": "{\"unsaved\":1}"
        }}
    });
    languages
        .send_batch(project.id.clone(), vec![open])
        .await
        .unwrap();
    project.write("BP/items/a.json", "{\"outside\":1}");
    assert_eq!(project.next().await.paths, ["BP/items/a.json"]);
    assert_eq!(
        project.saved("BP/items/a.json").await.unwrap(),
        "{\"outside\":1}"
    );
    let text = languages.with_analysis(&project.id, move |analysis| {
        analysis.document_info(&uri).unwrap().text.to_string()
    });
    assert_eq!(text.await.unwrap(), "{\"unsaved\":1}");
}

#[tokio::test]
async fn a_checkout_is_few_updates_and_one_file_costs_only_itself() {
    const FILES: usize = 500;
    let project = Project::open(&[("BP/items/one.json", "{}")]).await;
    for index in 0..FILES {
        let path = format!("BP/items/{}/{index}.json", index % 10);
        project.write(&path, "{\"a\":1}");
    }
    let mut files = std::collections::BTreeSet::new();
    let mut updates = 0;
    while files.len() < FILES {
        let changes = project.next().await;
        updates += 1;
        files.extend(changes.paths);
        // A busy system may drop events. Then one look at the project has to do.
        if changes.everything {
            break;
        }
    }
    assert!(updates <= 3, "{updates}");
    let languages = &project.service.state.languages;
    let known = languages.with_analysis(&project.id, |analysis| {
        analysis.project_files_under("BP/items").len()
    });
    assert_eq!(known.await.unwrap(), FILES + 1);

    let one = WatchedPath {
        path: "BP/items/one.json".into(),
        rescan: false,
    };
    project.write("BP/items/one.json", "{\"b\":1}");
    let changes = languages.take_in(&project.service.host, &project.id, vec![one]);
    assert_eq!(changes.await.unwrap().unwrap().paths, ["BP/items/one.json"]);
}

#[tokio::test]
async fn repairing_one_file_retries_the_whole_failed_checkout() {
    const A: &str = "BP/items/a.json";
    const B: &str = "BP/items/b.json";
    let project = Project::open(&[(A, "{}"), (B, "{}")]).await;
    project.write(".gitignore", "ignored/");
    project.write(A, r#"{"new":true}"#);
    fs::write(project.path(B), [0xff]).unwrap();
    project.changed(&[".gitignore", A, B]).await;
    assert_eq!(project.saved(A).await.as_deref(), Some("{}"));

    project.write(B, "{}");
    let changes = project.changed(&[B]).await;
    assert_eq!(project.saved(A).await.as_deref(), Some(r#"{"new":true}"#));
    assert!(changes.unwrap().everything);
}

#[tokio::test]
async fn a_full_scan_follows_files_that_are_no_longer_outputs() {
    const FILE: &str = "BP/generated/a.json";
    let config = r#"{"name":"Demo","packs":{"behaviorPack":"BP"},"salp":{"profiles":{"dev":{"target":"BP/generated"}}}}"#;
    let project = Project::open(&[(CONFIG, config), (FILE, "{}")]).await;
    assert_eq!(project.saved(FILE).await, None);
    project.write(CONFIG, PACKS);
    project.write(".gitignore", "ignored/");
    assert!(
        project
            .changed(&[".gitignore", CONFIG])
            .await
            .unwrap()
            .everything
    );
    assert_eq!(project.saved(FILE).await.as_deref(), Some("{}"));

    project.write(FILE, "[]");
    // The configuration events may still be in the queue.
    let languages = &project.service.state.languages;
    let next = async {
        loop {
            let paths = languages.next_paths(&project.id).await.unwrap();
            if paths.iter().any(|change| change.path == FILE) {
                return paths;
            }
        }
    };
    let paths = tokio::time::timeout(Duration::from_secs(3), next)
        .await
        .unwrap();
    languages
        .take_in(&project.service.host, &project.id, paths)
        .await
        .unwrap();
    assert_eq!(project.saved(FILE).await.as_deref(), Some("[]"));
}

#[tokio::test]
async fn a_changed_config_and_lost_events_read_the_project_again() {
    let project = Project::open(&[("other/items/a.json", "{\"a\":1}")]).await;
    project.write("config.json", &PACKS.replace("BP", "other"));
    assert!(project.next().await.everything);
    let changed = project.saved("config.json").await.unwrap();
    assert!(changed.contains("other"));

    // Changed without an event that names it.
    project.write("other/items/a.json", "{\"a\":2}");
    let languages = &project.service.state.languages;
    let lost = vec![WatchedPath {
        path: "".into(),
        rescan: true,
    }];
    let changes = languages.take_in(&project.service.host, &project.id, lost);
    assert!(changes.await.unwrap().unwrap().everything);
    assert_eq!(
        project.saved("other/items/a.json").await.unwrap(),
        "{\"a\":2}"
    );
}

#[tokio::test]
async fn sessions_share_the_watcher_and_each_follows_its_own_project() {
    let project = Project::open(&[]).await;
    let second = tempfile::tempdir().unwrap();
    write_in(second.path(), "config.json", PACKS);
    let other = Project {
        id: open_in(&project.service, second.path()).await,
        service: Service::new(NativeHost::new()),
        folder: second,
    };
    let languages = &project.service.state.languages;
    write_in(other.folder.path(), "BP/items/b.json", "{}");
    let next = languages.next_outside_changes(&project.service.host, &other.id);
    let mut paths = next.await.unwrap().paths;
    assert_eq!(paths.pop().as_deref(), Some("BP/items/b.json"));

    // Waiting ends with the session, and the next one of the project follows.
    let waiting = languages.next_outside_changes(&project.service.host, &project.id);
    let close = async {
        tokio::time::sleep(Duration::from_millis(50)).await;
        languages.dispose_session(project.id.clone()).await.unwrap();
    };
    let (ended, ()) = tokio::join!(waiting, close);
    assert_eq!(ended.unwrap_err().code, ErrorCode::Closed);
    let id = open_in(&project.service, project.folder.path()).await;
    project.write("BP/items/c.json", "{}");
    let next = languages.next_outside_changes(&project.service.host, &id);
    assert_eq!(next.await.unwrap().paths, ["BP/items/c.json"]);
}

#[tokio::test]
async fn a_new_import_in_a_closed_script_schedules_type_acquisition() {
    const SCRIPT: &str = "BP/scripts/main.ts";
    let project = Project::open(&[(SCRIPT, "export {};")]).await;
    let languages = &project.service.state.languages;
    languages
        .call_session(&project.id, "initial imports", |state| {
            Box::pin(async move {
                state.types.capture_for_test(&mut state.server);
            })
        })
        .await
        .unwrap();
    let paused = crate::lsp_sessions::tests::PausedTypeHost {
        inner: crate::test_support::MemHost::new(&[]),
        tasks: Mutex::default(),
    };
    project.write(SCRIPT, "import { world } from '@minecraft/server';");
    let next = languages.next_outside_changes(&paused, &project.id);
    let changes = tokio::time::timeout(Duration::from_secs(30), next)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(changes.paths, [SCRIPT]);
    assert_eq!(paused.tasks.lock().unwrap().len(), 1);
    assert!(changes.batch.pending);
}

#[tokio::test]
async fn a_changed_extension_is_loaded_again() {
    let project = Project::open(&[("salp/extensions/demo/notes.txt", "one")]).await;
    project.write("salp/extensions/demo/notes.txt", "two");
    let changes = project.next().await;
    assert!(changes.paths.is_empty() && !changes.everything);
    fs::remove_dir_all(project.path("salp/extensions/demo")).unwrap();
    assert!(project.next().await.paths.is_empty());
}

#[tokio::test]
async fn a_copy_in_the_project_replaces_an_installed_manifest() {
    let project = Project::open(&[]).await;
    // The first change of an extension captures the project anyway.
    project.write("salp/extensions/other/notes.txt", "one");
    project.next().await;
    let languages = &project.service.state.languages;
    let installed = "salp/.local/extensions/demo/manifest.json";
    let add = |analysis: &mut salp_analysis::Analysis| {
        analysis.apply_workspace_file_change(installed, Some("{}"), None)
    };
    assert!(languages.with_analysis(&project.id, add).await.unwrap());
    let manifest = r#"{"id":"demo","name":"Demo","version":"1.0.0","contributes":{}}"#;
    project.write("salp/extensions/demo/manifest.json", manifest);
    project.next().await;
    let known = languages.with_analysis(&project.id, |analysis| {
        analysis.saved_project_source(installed).is_some()
    });
    assert!(!known.await.unwrap());
}

/// Windows reports a folder when anything directly in it changes.
#[tokio::test]
async fn a_folder_event_reads_only_the_named_file_even_with_matching_stamps() {
    const FILE: &str = "BP/items/a.json";
    let project = Project::open(&[(FILE, "{}"), ("BP/items/b.json", "[]")]).await;
    project.write("BP/items/b.json", "{}");
    project.next_until("BP/items/b.json").await;
    let languages = &project.service.state.languages;
    let handles = languages.sessions.lease(&project.id).unwrap().unwrap();
    let sources = &handles.sources;
    let fs = handles.fs.as_ref();
    let folder = Utf8Path::new("BP/items");
    sources.watched_change(folder);
    sources.watched_change(FILE.into());
    // Another consumer can have read this file before the language session.
    sources.read_shared(fs, FILE.into()).await.unwrap();
    let paths = vec![
        WatchedPath {
            path: folder.into(),
            rescan: true,
        },
        WatchedPath {
            path: FILE.into(),
            rescan: false,
        },
    ];
    let mut plan = languages
        .call_session(&project.id, "plan", move |state| {
            Box::pin(async move { Plan::new(state, paths).unwrap() })
        })
        .await
        .unwrap();
    let excluded = sources.exclusions(fs).await;
    plan.scan(sources, fs, &excluded).await;
    assert_eq!(plan.found, [FILE]);
    assert!(plan.removed.is_empty());
}

/// A rename changes the folders, but nothing about the files in them.
#[tokio::test]
async fn swapped_folders_with_files_of_the_same_size_and_time_are_read() {
    const FILE: &str = "BP/items/a.json";
    let project = Project::open(&[(FILE, "{}"), ("spare/a.json", "[]")]).await;
    let time = fs::metadata(project.path(FILE))
        .unwrap()
        .modified()
        .unwrap();
    let spare = fs::File::options()
        .write(true)
        .open(project.path("spare/a.json"));
    spare.unwrap().set_modified(time).unwrap();
    for (from, to) in [
        ("BP/items", "away"),
        ("spare", "BP/items"),
        ("away", "spare"),
    ] {
        fs::rename(project.path(from), project.path(to)).unwrap();
    }
    let changes = project.changed(&["BP/items"]).await.unwrap();
    assert_eq!(changes.paths, [FILE]);
    assert_eq!(project.saved(FILE).await.as_deref(), Some("[]"));
}

#[tokio::test]
async fn a_folder_that_only_looks_changed_is_no_change() {
    const TYPES: &str = "salp/.local/types/@minecraft/server/index.d.ts";
    let project = Project::open(&[
        ("BP/items/a.json", "{}"),
        ("BP/scripts/main.ts", "export {};"),
    ])
    .await;
    let languages = &project.service.state.languages;
    // Types that were acquired are part of the index, but no files on disk.
    let install = languages.call_session(&project.id, "types", |state| {
        assert!(state.types.reserve());
        let (generation, _) = state.types.capture(&mut state.server).unwrap();
        let types = vec![(TYPES.to_owned(), Some("export {}".into()))];
        assert!(state.install_types(generation, types, Vec::new()));
        Box::pin(async {})
    });
    install.await.unwrap();
    assert_eq!(project.saved(TYPES).await.as_deref(), Some("export {}"));
    let folders = ["BP", "BP/items", "salp"].map(|path| WatchedPath {
        path: path.into(),
        rescan: true,
    });
    let changes = languages.take_in(&project.service.host, &project.id, folders.to_vec());
    assert!(changes.await.unwrap().is_none());
    assert_eq!(
        project.saved("BP/items/a.json").await.as_deref(),
        Some("{}")
    );
    assert_eq!(project.saved(TYPES).await.as_deref(), Some("export {}"));
}
