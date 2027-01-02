use super::registry::LanguageSessions;
use super::session::LspSessionState;
use super::*;
use crate::host::{Host, HostConfig, HostFs, ProjectAdmit, WorkerTask};
use crate::runtime::Actor;
use crate::test_support::MemHost;
use salp_lsp::{join_workspace_uri, Dispatcher, WorkspaceFileEntry, WorkspaceSnapshot};
use salp_protocol::Blob;
use salp_protocol::WorkspaceFileChange as WorkspaceFileChangeDto;
use serde_json::Value;
use std::collections::BTreeSet;
use std::fs;
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};
use uuid::Uuid;

pub(super) fn test_snapshot(root: &str, files: &[(&str, &str)]) -> WorkspaceSnapshot {
    WorkspaceSnapshot {
        root_uri: root.into(),
        config_source: r#"{"name":"Demo","namespace":"demo","targetVersion":"1.21.0","packs":{"behavior":"BP"}}"#.into(),
        files: files
            .iter()
            .map(|(path, source)| WorkspaceFileEntry { bytes: None,
                path: (*path).into(),
                source: (*source).into(),
            })
            .collect(),
        revision: 0,
    }
}

fn test_state() -> LspSessionState {
    let snapshot = test_snapshot("file:///salp/test", &[]);
    LspSessionState::new(
        Dispatcher::with_workspace(snapshot).unwrap(),
        "file:///salp/test".into(),
    )
}

fn folded_session(uri: &str) -> (LspSessionState, Arc<salp_workspace::WorkspaceSources>) {
    let root = "file:///Work/Pack";
    let path = "BP/scripts/main.ts";
    let mut state = LspSessionState::new(Dispatcher::try_new().unwrap(), root.into());
    state.server.set_case_insensitive_paths(true);
    let sources = Arc::new(salp_workspace::WorkspaceSources::default());
    state
        .files
        .bind_sources(Arc::clone(&sources), "editor".into());
    state
        .set_snapshot(test_snapshot(root, &[(path, "const saved = true;")]))
        .unwrap();
    state.send_batch(vec![serde_json::json!({
        "jsonrpc":"2.0","method":"textDocument/didOpen",
        "params":{"textDocument":{"uri":uri,"languageId":"typescript","version":1,"text":"const edited = true;"}}
    })]).unwrap();
    (state, sources)
}

#[test]
fn folded_root_keeps_unsaved_editor_sources_in_the_session() {
    check_folded_overlay("file:///work/Pack/BP/scripts/main.ts");
}

#[test]
fn folded_root_uses_the_bound_filename() {
    check_folded_overlay("file:///work/Pack/BP/scripts/Main.ts");
}

fn check_folded_overlay(uri: &str) {
    let (_state, sources) = folded_session(uri);
    assert_eq!(
        sources
            .snapshot(Some("editor"))
            .source(camino::Utf8Path::new("BP/scripts/main.ts")),
        Some("const edited = true;")
    );
}

#[test]
fn folded_root_propagates_editor_saves() {
    let uri = "file:///work/Pack/BP/scripts/main.ts";
    let (mut state, sources) = folded_session(uri);
    state
        .send_batch(vec![serde_json::json!({
            "jsonrpc":"2.0","method":"textDocument/didSave","params":{"textDocument":{"uri":uri}}
        })])
        .unwrap();
    assert_eq!(
        sources
            .saved_text(camino::Utf8Path::new("BP/scripts/main.ts"))
            .as_deref(),
        Some("const edited = true;")
    );
}

#[tokio::test]
async fn seed_stamps_pair_captured_text_with_its_read_and_stat_assets() {
    let sources = salp_workspace::WorkspaceSources::default();
    let path = camino::Utf8Path::new("BP/b.json");
    let fs = salp_fs::MemFs::with_files([("BP/b.json", "{}"), ("BP/a.png", "png")]);
    let captured = sources
        .read_shared(&fs, path)
        .await
        .unwrap()
        .shared_text()
        .unwrap();
    let mut snapshot = test_snapshot("file:///salp/test", &[("BP/a.png", ""), ("BP/b.json", "")]);
    snapshot.files[1].source = captured.into();
    // A write racing seed installation must not stamp the old text as fresh.
    salp_fs::ProjectFs::write(&fs, path, b"changed")
        .await
        .unwrap();
    let extension_files = salp_workspace::ExtensionFiles::default();
    let stamps = super::registry::seed_stamps(&sources, &fs, &snapshot.files, &extension_files)
        .await
        .unwrap();
    assert_eq!(stamps[0].path, "BP/a.png");
    assert_eq!(stamps[0].length, 3);
    assert_eq!(stamps[1].path, "BP/b.json");
    assert_eq!(stamps[1].length, 2);
    sources.invalidate(path);
    assert!(
        super::registry::seed_stamps(&sources, &fs, &snapshot.files, &extension_files)
            .await
            .is_none()
    );
    sources.read_shared(&fs, path).await.unwrap();
    assert!(
        super::registry::seed_stamps(&sources, &fs, &snapshot.files, &extension_files)
            .await
            .is_none()
    );
    snapshot.files.truncate(1);
    snapshot.files[0].path = "BP/missing.png".into();
    assert!(
        super::registry::seed_stamps(&sources, &fs, &snapshot.files, &extension_files)
            .await
            .is_none()
    );
}

#[test]
fn disposal_marks_session_closed() {
    let mut state = test_state();
    state.close();
    let error = state.send_batch(Vec::new()).unwrap_err();
    assert_eq!(serde_json::to_value(error).unwrap()["code"], "closed");
}

#[test]
fn rejects_a_malformed_trailing_frame() {
    let batch = [
        serde_json::to_vec(&serde_json::json!({ "jsonrpc": "2.0", "method": "exit" }))
            .unwrap()
            .into(),
        Blob::from(b"{invalid".to_vec()),
    ];
    assert!(super::session::decode_messages(&batch).is_err());
}

#[test]
fn type_acquisition_rejects_stale_edits_and_publishes_current_results_on_poll() {
    let mut state = test_state();
    state
        .set_snapshot(test_snapshot(
            "file:///salp/test",
            &[("BP/scripts/main.ts", "export {};")],
        ))
        .unwrap();
    assert!(state.types.reserve());
    let (captured, _) = state.types.capture(&mut state.server).unwrap();
    assert!(state.poll(false).unwrap().pending);
    state
        .apply_file_change(salp_protocol::WorkspaceFileChange {
            path: "BP/scripts/main.ts".into(),
            source: Some("import 'example'; export const changed = true;".into()),
            revision: None,
        })
        .unwrap();
    assert!(!state.types.reserve(), "the same worker re-plans");
    let (current, _) = state.types.capture(&mut state.server).unwrap();
    assert_eq!(current, state.types.generation);
    assert_ne!(current, captured);
    let declaration = "node_modules/example/index.d.ts";
    state.install_types(
        captured,
        vec![(declaration.into(), Some("export const stale: true;".into()))],
        vec![],
    );
    assert!(!state
        .server
        .typescript_sources()
        .unwrap()
        .files
        .contains_key(declaration));
    state.install_types(
        current,
        vec![(
            declaration.into(),
            Some("export const current: true;".into()),
        )],
        vec![salp_typescript::AcquisitionDiagnostic {
            path: None,
            message: "A requested package is unavailable offline.".into(),
            warning: false,
        }],
    );
    assert_eq!(
        state.server.typescript_sources().unwrap().files[declaration].as_ref(),
        "export const current: true;"
    );

    let batch = state.poll(false).unwrap();
    assert!(batch
        .messages
        .iter()
        .any(|message| String::from_utf8_lossy(message).contains("unavailable offline")));
    state.close();
    state.install_types(
        state.types.generation,
        vec![(
            "node_modules/closed/index.d.ts".into(),
            Some("export {};".into()),
        )],
        vec![],
    );
    assert!(!state
        .server
        .typescript_sources()
        .unwrap()
        .files
        .contains_key("node_modules/closed/index.d.ts"));
}

fn captured_alias_project() -> LspSessionState {
    let mut state = test_state();
    state
        .set_snapshot(test_snapshot(
            "file:///salp/test",
            &[
                ("tsconfig.json", r#"{"extends":"./config/base.json"}"#),
                (
                    "config/base.json",
                    r#"{"compilerOptions":{"types":["a"],"paths":{"lib":["../src/lib.ts"]}}}"#,
                ),
                ("main.ts", "import 'lib';"),
                ("src/lib.ts", "export const n = 1;"),
            ],
        ))
        .unwrap();
    initialize(&mut state, serde_json::json!({}));
    let (_, sources) = state.types.capture_for_test(&mut state.server).unwrap();
    assert!(sources.files.contains_key("config/base.json"));
    assert!(sources.files.contains_key("src/lib.ts"));
    state
}

#[test]
fn acquisition_plan_invalidates_fallback_on_restore() {
    for (path, text) in [
        (
            "config/base.json",
            r#"{"compilerOptions":{"types":["a"],"paths":{"lib":["../src/lib.ts"]}}}"#,
        ),
        ("src/lib.ts", "export const n = 1;"),
    ] {
        let mut state = captured_alias_project();
        let change = |source| WorkspaceFileChangeDto {
            path: path.into(),
            source,
            revision: None,
        };
        state.apply_file_change(change(None)).unwrap();
        let (generation, sources) = state.types.capture_for_test(&mut state.server).unwrap();
        assert!(!sources.files.contains_key(path));
        state.apply_file_change(change(Some(text.into()))).unwrap();
        assert_ne!(generation, state.types.generation, "{path}");
        let (_, restored) = state.types.capture_for_test(&mut state.server).unwrap();
        assert!(restored.files.contains_key(path));
    }
}

#[test]
fn acquisition_plan_review_ignores_content_edits_to_imported_json() {
    let mut state = test_state();
    state
        .set_snapshot(test_snapshot(
            "file:///salp/test",
            &[
                ("main.ts", "import data from './data.json';"),
                ("data.json", "{}"),
            ],
        ))
        .unwrap();
    initialize(&mut state, serde_json::json!({}));
    let (_, sources) = state.types.capture_for_test(&mut state.server).unwrap();
    assert!(sources.files.contains_key("data.json"));
    state
        .apply_file_change(WorkspaceFileChangeDto {
            path: "data.json".into(),
            source: Some(r#"{"n":1}"#.into()),
            revision: None,
        })
        .unwrap();
    assert!(!state.types.reserve());
}

#[test]
fn acquisition_plan_tracks_an_extended_config_with_an_ordinary_name() {
    let mut state = captured_alias_project();
    state
        .apply_file_change(WorkspaceFileChangeDto {
            path: "config/base.json".into(),
            source: Some(
                r#"{"compilerOptions":{"types":["b"],"paths":{"lib":["../src/lib.ts"]}}}"#.into(),
            ),
            revision: None,
        })
        .unwrap();
    assert!(state.types.reserve());
}

#[test]
fn acquisition_plan_tracks_removal_of_alias_targets_without_imports() {
    let mut state = captured_alias_project();
    for source in [Some("export const n = 2;"), None] {
        state
            .apply_file_change(WorkspaceFileChangeDto {
                path: "src/lib.ts".into(),
                source: source.map(Into::into),
                revision: None,
            })
            .unwrap();
        assert_eq!(state.types.reserve(), source.is_none());
    }
}

#[test]
fn only_plan_changes_invalidate_type_acquisition() {
    const MAIN: &str = "BP/scripts/main.ts";
    const URI: &str = "file:///salp/test/BP/scripts/main.ts";
    let mut state = test_state();
    state
        .set_snapshot(test_snapshot(
            "file:///salp/test",
            &[
                (MAIN, "import { world } from '@minecraft/server';"),
                ("BP/entities/pig.json", "{}"),
                ("package.json", r#"{"dependencies":{}}"#),
            ],
        ))
        .unwrap();
    initialize(&mut state, serde_json::json!({}));
    let message = |method: &str, params: Value| serde_json::json!({"jsonrpc": "2.0", "method": method, "params": params});
    let change = |version: i32, text: &str| {
        message(
            "textDocument/didChange",
            serde_json::json!({"textDocument": {"uri": URI, "version": version}, "contentChanges": [{"text": text}]}),
        )
    };
    let file = |path: &str, source: &str| WorkspaceFileChangeDto {
        path: path.into(),
        source: Some(source.into()),
        revision: None,
    };
    assert!(
        state.types.capture_for_test(&mut state.server).is_some(),
        "a new snapshot is planned"
    );
    assert!(
        state.types.capture_for_test(&mut state.server).is_none(),
        "nothing changed since"
    );
    let generation = state.types.generation;
    state
        .send_batch(vec![message(
            "textDocument/didOpen",
            serde_json::json!({"textDocument": {"uri": URI, "languageId": "typescript", "version": 0, "text": "import { world } from '@minecraft/server';"}}),
        )])
        .unwrap();
    for (version, text) in [
        (1, "import { world } from '@minecraft/server';\nworld."),
        (
            2,
            "import { world } from '@minecraft/server';\nworld.sendMessage('hi');",
        ),
        (
            3,
            "import { world } from '@minecraft/server';\nconst incomplete = {",
        ),
    ] {
        state.send_batch(vec![change(version, text)]).unwrap();
    }
    state
        .send_batch(vec![message(
            "textDocument/didSave",
            serde_json::json!({"textDocument": {"uri": URI}}),
        )])
        .unwrap();
    state
        .apply_file_change(file("BP/entities/pig.json", r#"{"changed":true}"#))
        .unwrap();
    state
        .apply_file_change(file("BP/scripts/plain.ts", "export const a = 1;"))
        .unwrap();
    assert_eq!(state.types.generation, generation, "body and JSON edits");
    assert!(state.types.capture_for_test(&mut state.server).is_none());

    state
        .send_batch(vec![change(
            4,
            "import { world } from '@minecraft/server';\nimport 'lodash';",
        )])
        .unwrap();
    assert_eq!(
        state.types.generation, generation,
        "editing only queues the script"
    );
    assert!(state.types.check_script_imports(&mut state.server));
    assert_ne!(state.types.generation, generation, "a new import");
    assert!(state.types.capture_for_test(&mut state.server).is_some());

    let config = r#"{"name":"t","targetVersion":"1.21.90","packs":{"behaviorPack":"BP"}}"#;
    state
        .apply_file_change(file("config.json", config))
        .unwrap();
    let (_, sources) = state
        .types
        .capture_for_test(&mut state.server)
        .expect("a new target version");
    assert_eq!(sources.files["config.json"].as_ref(), config);

    for change in [
        file("package.json", r#"{"dependencies":{"lodash":"^4.0.0"}}"#),
        file("tsconfig.json", r#"{"compilerOptions":{"types":["node"]}}"#),
        file("node_modules/lodash/package.json", "{}"),
        file("types/shim.d.ts", "declare module 'lodash';"),
    ] {
        let generation = state.types.generation;
        state.apply_file_change(change).unwrap();
        assert_ne!(state.types.generation, generation);
        assert!(state.types.capture_for_test(&mut state.server).is_some());
    }
    // Closing restores the saved text, which differs from the open buffer's imports.
    state
        .send_batch(vec![message(
            "textDocument/didClose",
            serde_json::json!({"textDocument": {"uri": URI}}),
        )])
        .unwrap();
    assert!(state.types.capture_for_test(&mut state.server).is_some());
}

#[tokio::test]
async fn a_type_worker_that_cannot_start_keeps_the_batch_replies() {
    use crate::host::{Host, HostConfig, HostFs, ProjectAdmit, WorkerTask};

    struct NoWorkerHost(MemHost);

    impl ProjectAdmit for NoWorkerHost {
        fn admit_project(&self, root: &str) -> Result<crate::host::AdmittedProject, HostError> {
            self.0.admit_project(root)
        }
    }

    impl HostFs for NoWorkerHost {}

    impl Host for NoWorkerHost {
        fn now_millis(&self) -> u64 {
            self.0.now_millis()
        }

        fn spawn_worker(&self, _: &str, _: WorkerTask) -> Result<(), HostError> {
            Err(crate::error::internal("worker pool exhausted"))
        }

        fn config(&self) -> &HostConfig {
            self.0.config()
        }
        fn emit(&self, event: salp_protocol::Event) {
            self.0.emit(event);
        }
    }

    let actor_host = MemHost::new(&[]);
    let (actor, _) = Actor::<LspSessionState>::spawn(&actor_host, "no-worker-lsp", || {
        Box::pin(async move {
            let mut state = test_state();
            state.set_snapshot(test_snapshot(
                "file:///salp/test",
                &[("BP/scripts/main.ts", "export {};")],
            ))?;
            initialize(&mut state, serde_json::json!({}));
            Ok((state, ()))
        })
    })
    .await
    .unwrap();
    let sessions = LanguageSessions::default();
    let session_id = format!("no-worker-{}", Uuid::new_v4());
    sessions
        .insert_test_session(session_id.clone(), actor.clone())
        .unwrap();
    let open = serde_json::json!({
        "jsonrpc": "2.0", "method": "textDocument/didOpen",
        "params": {"textDocument": {
            "uri": "file:///salp/test/BP/scripts/main.ts", "languageId": "typescript", "version": 1,
            "text": "import { world } from '@minecraft/server';"
        }}
    });
    let request = serde_json::json!({"jsonrpc": "2.0", "id": 41, "method": "shutdown"});
    let batch = sessions
        .send_batch_with_types(
            &NoWorkerHost(MemHost::new(&[])),
            session_id.clone(),
            vec![
                open.to_string().into_bytes().into(),
                request.to_string().into_bytes().into(),
            ],
        )
        .await
        .expect("applied edits keep their batch");
    let messages = batch
        .messages
        .iter()
        .map(|blob| serde_json::from_slice::<serde_json::Value>(blob).unwrap())
        .collect::<Vec<_>>();
    assert!(messages.iter().any(|message| message["id"] == 41));
    assert!(messages.iter().any(|message| {
        message["method"] == "window/logMessage"
            && message["params"]["message"]
                .as_str()
                .is_some_and(|text| text.contains("worker pool exhausted"))
    }));
    let running = actor
        .call(|state| Box::pin(async move { state.types.running() }))
        .await
        .unwrap();
    assert!(!running, "a failed start releases its reservation");
    sessions.dispose_session(session_id).await.unwrap();
}

pub(super) struct PausedTypeHost {
    pub(super) inner: MemHost,
    pub(super) tasks: Mutex<Vec<WorkerTask>>,
}

impl ProjectAdmit for PausedTypeHost {
    fn admit_project(&self, root: &str) -> Result<crate::host::AdmittedProject, HostError> {
        self.inner.admit_project(root)
    }
}

impl HostFs for PausedTypeHost {}

impl Host for PausedTypeHost {
    fn now_millis(&self) -> u64 {
        self.inner.now_millis()
    }

    fn spawn_worker(&self, name: &str, task: WorkerTask) -> Result<(), HostError> {
        assert!(matches!(
            name,
            "salp-type-acquisition" | "salp-lsp-languages"
        ));
        self.tasks.lock().unwrap().push(task);
        Ok(())
    }

    fn config(&self) -> &HostConfig {
        self.inner.config()
    }
    fn emit(&self, event: salp_protocol::Event) {
        self.inner.emit(event);
    }
}

#[tokio::test]
async fn dropped_workers_release_the_session_and_allow_a_retry() {
    let host = PausedTypeHost {
        inner: MemHost::new(&[]),
        tasks: Mutex::default(),
    };
    let (actor, _) = Actor::<LspSessionState>::spawn(&host.inner, "dropped-workers", || {
        Box::pin(async move {
            let mut state = test_state();
            state.set_snapshot(test_snapshot(
                "file:///salp/test",
                &[("BP/scripts/main.ts", "export {};")],
            ))?;
            initialize(&mut state, serde_json::json!({}));
            Ok((state, ()))
        })
    })
    .await
    .unwrap();
    let sessions = LanguageSessions::default();
    let id = String::from("dropped-workers");
    sessions
        .insert_test_session(id.clone(), actor.clone())
        .unwrap();

    for started in [false, true] {
        let mut batch = sessions
            .messages(&host, id.clone(), MessagePoll::Once { force: false })
            .await
            .unwrap();
        sessions
            .schedule_types(&host, &id, &mut batch)
            .await
            .unwrap();
        let installed = sessions
            .reload_languages(&host, &id, &mut batch, false)
            .await
            .unwrap();
        assert_eq!(host.tasks.lock().unwrap().len(), 2);
        if started {
            // A worker can unwind after taking its inputs.
            actor
                .call(|state| {
                    Box::pin(async move {
                        assert!(state.types.capture(&mut state.server).is_some());
                    })
                })
                .await
                .unwrap();
        }
        for task in host.tasks.lock().unwrap().drain(..) {
            if started {
                drop(task());
            }
        }
        assert!(installed.await.is_err());
        let reservations = actor
            .call(|state| Box::pin(async move { (state.reloading(), state.types.running()) }))
            .await
            .unwrap();
        assert_eq!(reservations, (false, false));
    }
    let mut batch = sessions
        .messages(&host, id.clone(), MessagePoll::Once { force: false })
        .await
        .unwrap();
    sessions
        .schedule_types(&host, &id, &mut batch)
        .await
        .unwrap();
    assert_eq!(host.tasks.lock().unwrap().len(), 1);
    host.tasks.lock().unwrap().clear();
    sessions.dispose_session(id).await.unwrap();
}

#[tokio::test]
async fn paused_type_acquisition_coalesces_edits_without_blocking_document_sync() {
    const MAIN: &str = "BP/scripts/main.ts";
    const DECLARATION: &str = "node_modules/installed-probe/index.d.ts";
    const TYPES: &str = "export declare const installed: true;";
    const INITIAL: &str = "import { installed } from 'installed-probe'; import './helper'; export const revision = 0;";
    const LATEST: &str = "import { installed } from 'installed-probe'; import './helper'; export const revision = 2;";
    let actor_host = MemHost::new(&[]);
    let (actor, _) = Actor::<LspSessionState>::spawn(&actor_host, "coalesced-lsp", || {
        Box::pin(async move {
            let mut state = test_state();
            state.set_snapshot(test_snapshot("file:///salp/test", &[
                (MAIN, INITIAL),
                ("BP/scripts/helper.ts", "export {};"),
                ("node_modules/installed-probe/package.json", r#"{"name":"installed-probe","version":"1.0.0","types":"index.d.ts"}"#),
                (DECLARATION, TYPES),
            ]))?;
            initialize(&mut state, serde_json::json!({}));
            state.send_batch(vec![serde_json::json!({
                "jsonrpc": "2.0", "method": "textDocument/didOpen",
                "params": {"textDocument": {
                    "uri": "file:///salp/test/BP/scripts/main.ts", "languageId": "typescript", "version": 0, "text": INITIAL
                }}
            })])?;
            Ok((state, ()))
        })
    }).await.unwrap();
    let sessions = LanguageSessions::default();
    let session_id = format!("coalesced-{}", Uuid::new_v4());
    sessions
        .insert_test_session(session_id.clone(), actor.clone())
        .unwrap();
    let host = PausedTypeHost {
        inner: MemHost::new(&[]),
        tasks: Mutex::new(Vec::new()),
    };
    for (version, source) in [
        (
            1,
            "import { installed } from 'installed-probe'; import './helper'; export const revision = 1;",
        ),
        (2, LATEST),
    ] {
        let message = serde_json::json!({
            "jsonrpc": "2.0", "method": "textDocument/didChange",
            "params": {"textDocument": {"uri": "file:///salp/test/BP/scripts/main.ts", "version": version}, "contentChanges": [{"text": source}]}
        }).to_string();
        let batch = tokio::time::timeout(
            Duration::from_secs(5),
            sessions.send_batch_with_types(&host, session_id.clone(), vec![message.into_bytes().into()]),
        )
        .await
        .expect("document sync must return before the paused acquisition runs")
        .unwrap();
        assert!(batch.pending);
        assert_eq!(
            host.tasks.lock().unwrap().len(),
            1,
            "new edits must share one acquisition worker"
        );
    }
    let before = actor
        .call(|state| {
            Box::pin(async move {
                (
                    state.server.typescript_sources().unwrap(),
                    state.types.running(),
                )
            })
        })
        .await
        .unwrap();
    assert_eq!(
        before.0.files[MAIN].as_ref(),
        LATEST,
        "the second edit must reach the actor while acquisition is paused"
    );
    assert!(before.1);

    let task = host.tasks.lock().unwrap().pop().unwrap();
    tokio::time::timeout(Duration::from_secs(5), task())
        .await
        .expect("fixture acquisition must finish without network IO");
    let after = actor
        .call(|state| {
            Box::pin(async move {
                (
                    state.server.typescript_sources().unwrap(),
                    state.types.running(),
                )
            })
        })
        .await
        .unwrap();
    assert_eq!(after.0.files[MAIN].as_ref(), LATEST);
    assert_eq!(
        after.0.files[DECLARATION].as_ref(),
        TYPES,
        "project-installed declarations retain ownership after the stale generation is replanned"
    );
    assert!(!after.1);
    assert!(host.tasks.lock().unwrap().is_empty());

    // Typing in the body no longer re-plans; changing an import does.
    for (version, source, scheduled) in [
        (
            3,
            "import { installed } from 'installed-probe'; import './helper'; installed.",
            0,
        ),
        (
            4,
            "import { installed } from 'installed-probe'; import './helper'; export const x = 1;",
            0,
        ),
        (
            5,
            "import { installed } from 'installed-probe'; import 'lodash'; export const x = 1;",
            1,
        ),
    ] {
        let message = serde_json::json!({
            "jsonrpc": "2.0", "method": "textDocument/didChange",
            "params": {"textDocument": {"uri": "file:///salp/test/BP/scripts/main.ts", "version": version}, "contentChanges": [{"text": source}]}
        }).to_string();
        let batch = sessions
            .send_batch_with_types(&host, session_id.clone(), vec![message.into_bytes().into()])
            .await
            .unwrap();
        assert!(
            host.tasks.lock().unwrap().is_empty(),
            "the edit only queues the script"
        );
        sessions
            .messages(
                &host,
                session_id.clone(),
                MessagePoll::Once { force: false },
            )
            .await
            .unwrap();
        assert_eq!(host.tasks.lock().unwrap().len(), scheduled, "{source}");
        // Deferred diagnostics may also keep the batch pending.
        assert!(scheduled == 0 || batch.pending);
    }
    sessions.dispose_session(session_id).await.unwrap();
}

#[test]
fn json_edits_without_scripts_keep_the_empty_type_capture() {
    let mut state = test_state();
    state
        .set_snapshot(test_snapshot(
            "file:///salp/test",
            &[("BP/entities/a.json", "{}")],
        ))
        .unwrap();
    initialize(&mut state, serde_json::json!({}));
    let uri = "file:///salp/test/BP/entities/a.json";
    state
        .send_batch(vec![serde_json::json!({
            "jsonrpc": "2.0", "method": "textDocument/didOpen",
            "params": {"textDocument": {"uri": uri, "languageId": "json", "version": 1, "text": "{}"}}
        })])
        .unwrap();
    assert!(state.types.capture_for_test(&mut state.server).is_none());
    let generation = state.types.generation;
    for version in 2..6 {
        state
            .send_batch(vec![serde_json::json!({
                "jsonrpc": "2.0", "method": "textDocument/didChange",
                "params": {"textDocument": {"uri": uri, "version": version},
                    "contentChanges": [{"text": format!("{{\"v\": {version}}}")}]}
            })])
            .unwrap();
        assert!(
            state.types.current(),
            "a JSON keystroke must not re-capture script sources"
        );
    }
    assert_eq!(state.types.generation, generation);

    // The first script re-plans acquisition.
    state
        .send_batch(vec![serde_json::json!({
            "jsonrpc": "2.0", "method": "textDocument/didOpen",
            "params": {"textDocument": {
                "uri": "file:///salp/test/BP/scripts/main.ts", "languageId": "typescript", "version": 1, "text": "export {};"
            }}
        })])
        .unwrap();
    assert_ne!(state.types.generation, generation);
    assert!(state.types.capture_for_test(&mut state.server).is_some());
}

#[test]
fn an_empty_recapture_releases_the_worker_after_the_last_script_disappears() {
    let mut state = test_state();
    state
        .set_snapshot(test_snapshot(
            "file:///salp/test",
            &[("BP/scripts/main.ts", "export {};")],
        ))
        .unwrap();
    assert!(state.types.reserve());
    assert!(state.types.capture(&mut state.server).is_some());
    state
        .set_snapshot(test_snapshot("file:///salp/test", &[]))
        .unwrap();
    assert!(!state.types.reserve());
    assert!(state.types.capture(&mut state.server).is_none());
    assert!(!state.types.running());
    assert!(state.types.current());
    assert!(!state.types.reserve());
}

#[test]
fn package_installs_without_scripts_keep_the_empty_type_capture() {
    let mut state = test_state();
    state
        .set_snapshot(test_snapshot(
            "file:///salp/test",
            &[("BP/entities/a.json", "{}")],
        ))
        .unwrap();
    initialize(&mut state, serde_json::json!({}));
    assert!(state.types.capture_for_test(&mut state.server).is_none());
    state
        .apply_file_change(salp_protocol::WorkspaceFileChange {
            path: "node_modules/probe/index.d.ts".into(),
            source: Some("export declare const probe: true;".into()),
            revision: None,
        })
        .unwrap();
    assert!(
        !state.types.reserve(),
        "a package install in a project without scripts reserves no run"
    );
}

#[test]
fn explicit_snapshot_supersedes_late_initial_seed() {
    let mut state = test_state();
    let replacement = test_snapshot("file:///salp/reloaded", &[]);
    state.set_snapshot(replacement).unwrap();

    let stale = test_snapshot("file:///salp/test", &[]);
    state
        .install_seed(stale, salp_lsp::Languages::default(), Default::default(), 1)
        .unwrap();
    assert_eq!(state.files.root_uri, "file:///salp/reloaded");
    assert_eq!(
        state.server.workspace_root_uri().as_deref(),
        Some("file:///salp/reloaded")
    );
}

#[test]
fn deleting_a_directory_removes_its_children_from_the_shared_snapshot() {
    let mut state = test_state();
    let sources = Arc::new(salp_workspace::WorkspaceSources::default());
    state.files.bind_sources(sources.clone(), "editor".into());
    let child = "BP/scripts/main.ts";
    let sibling = "BP/scripts-old/keep.ts";
    state
        .set_snapshot(test_snapshot(
            "file:///salp/test",
            &[(child, "old"), (sibling, "keep")],
        ))
        .unwrap();
    let saved = |path: &str| sources.saved_text(camino::Utf8Path::new(path));
    assert_eq!(saved(child).as_deref(), Some("old"));
    state
        .apply_file_change(WorkspaceFileChangeDto {
            path: "BP/scripts".into(),
            revision: None,
            source: None,
        })
        .unwrap();
    assert!(saved(child).is_none());
    assert_eq!(saved(sibling).as_deref(), Some("keep"));
    // A project root marker must not erase the entire saved snapshot.
    state
        .apply_file_change(WorkspaceFileChangeDto {
            path: "./".into(),
            revision: None,
            source: None,
        })
        .unwrap();
    assert_eq!(saved(sibling).as_deref(), Some("keep"));
}

#[test]
fn replacing_a_folder_with_a_file_during_seed_removes_old_children() {
    let mut state = test_state();
    let path = "BP/scripts/helpers.ts";
    let child = "BP/scripts/helpers.ts/old.ts";
    for source in [None, Some("export const value = 1;".into())] {
        state
            .apply_file_change(WorkspaceFileChangeDto {
                path: path.into(),
                source,
                revision: None,
            })
            .unwrap();
    }
    let stale = test_snapshot("file:///salp/test", &[(child, "export const old = 1;")]);
    state
        .install_seed(stale, salp_lsp::Languages::bundled(), Default::default(), 1)
        .unwrap();
    let analysis = state.server.analysis();
    assert!(analysis.saved_project_source(child).is_none());
    assert_eq!(
        analysis.saved_project_source(path).as_deref(),
        Some("export const value = 1;")
    );
}

#[test]
fn deleting_a_folder_during_a_scan_supersedes_child_writes_and_saves() {
    let root = "file:///salp/test";
    for reload in [false, true] {
        let mut state = test_state();
        state.server.set_case_insensitive_paths(reload);
        let scan = reload.then(|| {
            state.set_snapshot(test_snapshot(root, &[])).unwrap();
            state.begin_recapture().unwrap()
        });
        let saved = "BP/functions/saved.mcfunction";
        let uri = join_workspace_uri(root, saved);
        state.send_batch(vec![
            serde_json::json!({"jsonrpc":"2.0","method":"textDocument/didOpen",
                "params":{"textDocument":{"uri":uri,"languageId":"mcfunction","version":1,"text":"say saved"}}}),
            serde_json::json!({"jsonrpc":"2.0","method":"textDocument/didSave","params":{"textDocument":{"uri":uri}}}),
            serde_json::json!({"jsonrpc":"2.0","method":"textDocument/didClose","params":{"textDocument":{"uri":uri}}}),
        ]).unwrap();
        let child = "BP/functions/nested/written.mcfunction";
        let sibling = "BP/functions-old/keep.mcfunction";
        for (path, text) in [
            (child, Some("say written")),
            (sibling, Some("say keep")),
            ("BP/functions", None),
        ] {
            state
                .apply_file_change(WorkspaceFileChangeDto {
                    path: path.into(),
                    source: text.map(Into::into),
                    revision: None,
                })
                .unwrap();
        }
        let stale = test_snapshot(root, &[(saved, "say old"), (child, "say old")]);
        let languages = salp_lsp::Languages::default();
        if let Some(scan) = scan {
            state.install_reload(scan, languages, Default::default(), Ok(Some(stale)));
        } else {
            state
                .install_seed(stale, languages, Default::default(), 1)
                .unwrap();
        }
        let analysis = state.server.analysis();
        assert!(analysis.saved_project_source(saved).is_none());
        assert!(analysis.saved_project_source(child).is_none());
        assert_eq!(
            analysis.saved_project_source(sibling).as_deref(),
            Some("say keep")
        );
    }
}

#[test]
fn initial_seed_preserves_file_changes_received_during_scan() {
    let mut state = test_state();
    let stale = test_snapshot(
        "file:///salp/test",
        &[("BP/functions/old.mcfunction", "say old")],
    );
    state
        .apply_file_change(salp_protocol::WorkspaceFileChange {
            revision: None,
            path: "BP/functions/new.mcfunction".into(),
            source: Some("say new".into()),
        })
        .unwrap();
    state
        .apply_file_change(salp_protocol::WorkspaceFileChange {
            revision: None,
            path: "BP/functions/old.mcfunction".into(),
            source: None,
        })
        .unwrap();
    state
        .install_seed(stale, salp_lsp::Languages::default(), Default::default(), 1)
        .unwrap();

    let uri = "file:///salp/test/BP/functions/main.mcfunction";
    state.server.handle_deferred(serde_json::json!({
        "jsonrpc": "2.0", "method": "textDocument/didOpen",
        "params": { "textDocument": { "uri": uri, "languageId": "mcfunction", "version": 1, "text": "function new\nfunction old" } }
    }));
    let deadline = Instant::now() + Duration::from_secs(5);
    while state.server.has_deferred_work() && Instant::now() < deadline {
        state.server.poll_diagnostics(true);
        thread::sleep(Duration::from_millis(2));
    }
    assert!(
        !state.server.has_deferred_work(),
        "deferred analysis did not settle"
    );
    for (line, expected) in [
        (0, Some("file:///salp/test/BP/functions/new.mcfunction")),
        (1, None),
    ] {
        let response = state.server.handle_deferred(serde_json::json!({
            "jsonrpc": "2.0", "id": line + 1, "method": "textDocument/definition",
            "params": { "textDocument": { "uri": uri }, "position": { "line": line, "character": 10 } }
        }));
        match expected {
            Some(target) => assert_eq!(response[0]["result"]["uri"], target, "{response:?}"),
            None => assert!(response[0]["result"].is_null(), "{response:?}"),
        }
    }
}

#[test]
fn explicit_snapshot_reports_rescheduled_diagnostics_as_pending() {
    let mut state = test_state();
    let initial = test_snapshot("file:///salp/test", &[]);
    state
        .install_seed(
            initial,
            salp_lsp::Languages::default(),
            Default::default(),
            1,
        )
        .unwrap();
    state
        .send_batch(vec![serde_json::json!({
            "jsonrpc": "2.0", "method": "textDocument/didOpen",
            "params": { "textDocument": {
                "uri": "file:///salp/test/BP/example.json",
                "languageId": "json",
                "version": 1,
                "text": "{}"
            }}
        })])
        .unwrap();
    let deadline = Instant::now() + Duration::from_secs(5);
    while state.server.has_deferred_work() && Instant::now() < deadline {
        state.poll(true).unwrap();
        thread::sleep(Duration::from_millis(2));
    }
    assert!(!state.server.has_deferred_work());

    let replacement = test_snapshot("file:///salp/test", &[]);
    let batch = state.set_snapshot(replacement).unwrap();

    assert!(batch.pending);
}

fn progress_values(messages: &[Blob]) -> Vec<Value> {
    messages
        .iter()
        .map(|message| serde_json::from_slice::<Value>(message).unwrap())
        .filter(|message| message["method"] == "$/progress")
        .map(|message| message["params"]["value"].clone())
        .collect()
}

fn initialize(state: &mut LspSessionState, capabilities: Value) -> Vec<Blob> {
    state
        .send_batch(vec![serde_json::json!({
            "jsonrpc": "2.0", "id": 1, "method": "initialize",
            "params": { "capabilities": capabilities }
        })])
        .unwrap()
        .messages
}

#[test]
fn seed_scan_reports_work_done_progress_after_initialize() {
    let mut state = test_state();
    let progress = state.track_seed();

    let messages = initialize(
        &mut state,
        serde_json::json!({ "window": { "workDoneProgress": true } }),
    );
    let first: Value = serde_json::from_slice(&messages[0]).unwrap();
    assert_eq!(first["id"], 1, "the initialize reply comes first");
    let values = progress_values(&messages);
    assert_eq!(values.len(), 1);
    assert_eq!(values[0]["kind"], "begin");

    // Discovery is unknown yet; a running seed keeps the client listening.
    let batch = state.poll(false).unwrap();
    assert!(progress_values(&batch.messages).is_empty());
    assert!(batch.pending);

    progress.record(0, 200);
    progress.record(100, 200);
    let values = progress_values(&state.poll(false).unwrap().messages);
    assert_eq!(values.len(), 1);
    assert_eq!(values[0]["kind"], "report");
    assert_eq!(values[0]["percentage"], 50);
    // Less than one step since the last report: nothing new.
    progress.record(101, 200);
    assert!(progress_values(&state.poll(false).unwrap().messages).is_empty());
    progress.record(200, 200);
    assert_eq!(
        progress_values(&state.poll(false).unwrap().messages)[0]["percentage"],
        100
    );

    state
        .install_seed(
            test_snapshot(
                "file:///salp/test",
                &[("BP/functions/a.mcfunction", "say a")],
            ),
            salp_lsp::Languages::default(),
            Default::default(),
            1,
        )
        .unwrap();
    let values = progress_values(&state.poll(false).unwrap().messages);
    assert_eq!(values.len(), 1);
    assert_eq!(values[0]["kind"], "end");
    assert_eq!(values[0]["message"], "Indexed 1 files");
    assert!(progress_values(&state.poll(false).unwrap().messages).is_empty());
}

#[test]
fn replacing_a_running_seed_ends_its_progress_once() {
    let mut state = test_state();
    let progress = state.track_seed();
    initialize(
        &mut state,
        serde_json::json!({ "window": { "workDoneProgress": true } }),
    );
    let batch = state
        .set_snapshot(test_snapshot("file:///salp/replaced", &[]))
        .unwrap();
    let values = progress_values(&batch.messages);
    assert_eq!(values.len(), 1);
    assert_eq!(values[0]["kind"], "end");
    progress.record(1, 1);
    state.abandon_seed();
    assert!(progress_values(&state.poll(false).unwrap().messages).is_empty());
    assert_eq!(state.files.root_uri, "file:///salp/replaced");
}

#[test]
fn seed_progress_is_silent_without_client_support_and_ends_when_abandoned() {
    let mut state = test_state();
    let progress = state.track_seed();
    assert!(progress_values(&initialize(&mut state, serde_json::json!({}))).is_empty());
    progress.record(5, 10);
    assert!(progress_values(&state.poll(false).unwrap().messages).is_empty());
    state.abandon_seed();
    assert!(!state.poll(false).unwrap().pending);

    let mut state = test_state();
    state.track_seed();
    initialize(
        &mut state,
        serde_json::json!({ "window": { "workDoneProgress": true } }),
    );
    state.abandon_seed();
    let values = progress_values(&state.poll(false).unwrap().messages);
    assert_eq!(values[0]["kind"], "end");
    assert!(values[0]["message"].is_null());
}

#[tokio::test]
async fn stalled_session_is_evicted_without_blocking_another_worker() {
    let sessions = LanguageSessions::default();
    use std::sync::atomic::{AtomicBool, Ordering};

    let host = MemHost::new(&[]);
    let stalled_id = format!("stalled-{}", Uuid::new_v4());
    let healthy_id = format!("healthy-{}", Uuid::new_v4());

    let (stalled_actor, _) = Actor::<LspSessionState>::spawn(&host, "stalled-lsp", || {
        Box::pin(async move { Ok((test_state(), ())) })
    })
    .await
    .unwrap();
    sessions
        .insert_test_session(stalled_id.clone(), stalled_actor.clone())
        .unwrap();

    let (healthy_actor, _) = Actor::<LspSessionState>::spawn(&host, "healthy-lsp", || {
        Box::pin(async move { Ok((test_state(), ())) })
    })
    .await
    .unwrap();
    sessions
        .insert_test_session(healthy_id.clone(), healthy_actor)
        .unwrap();

    let gate = Arc::new(AtomicBool::new(true));
    let block_gate = Arc::clone(&gate);
    let blocker = stalled_actor.clone();
    let blocking = tokio::spawn(async move {
        let _ = blocker
            .call(move |_| {
                Box::pin(async move {
                    while block_gate.load(Ordering::SeqCst) {
                        std::thread::sleep(Duration::from_millis(1));
                    }
                })
            })
            .await;
    });
    tokio::time::sleep(Duration::from_millis(10)).await;

    let stalled = sessions
        .send_batch_with_timeout(
            stalled_id.clone(),
            vec!["blocked".into()],
            Duration::from_millis(40),
        )
        .await;
    assert!(stalled
        .expect_err("stalled session should time out")
        .to_string()
        .contains("timed out"));
    assert!(!sessions.session_registered(&stalled_id));

    gate.store(false, Ordering::SeqCst);
    let _ = blocking.await;

    let healthy = sessions
        .send_batch_with_timeout(
            healthy_id.clone(),
            vec![serde_json::json!({
                "jsonrpc": "2.0",
                "id": 1,
                "method": "initialize",
                "params": { "capabilities": {} }
            })],
            Duration::from_secs(1),
        )
        .await
        .expect("independent session remains responsive");
    // The initialize response and the extension language list.
    assert_eq!(healthy.messages.len(), 2);
    sessions.evict_session(&healthy_id);
}

#[tokio::test]
async fn opens_and_answers_initialize() {
    let sessions = LanguageSessions::default();
    let dir = tempfile::tempdir().expect("tempdir");
    let root = dir.path();
    fs::create_dir_all(root.join("BP")).unwrap();
    fs::create_dir_all(root.join("RP")).unwrap();
    fs::write(
        root.join("config.json"),
        r#"{"name":"Demo","namespace":"demo","targetVersion":"1.21.0","packs":{"behavior":"BP","resource":"RP"}}"#,
    )
    .unwrap();
    fs::write(root.join("BP/hello.molang"), "math.sin(1)").unwrap();

    let host = NativeTempHost {
        root: root.to_path_buf(),
        inner: MemHost::new(&[]),
    };
    let (session_id, root_uri) = sessions
        .open_session(&host, root.to_string_lossy().into_owned(), None)
        .await
        .expect("open lsp");
    assert!(root_uri.starts_with("file://"));

    let batch = sessions
        .send_batch(
            session_id.clone(),
            vec![serde_json::json!({
                "jsonrpc": "2.0",
                "id": 1,
                "method": "initialize",
                "params": { "capabilities": {} }
            })],
        )
        .await
        .expect("initialize");
    // The initialize response, then the extension languages the server reads.
    assert_eq!(batch.messages.len(), 2);
    let parsed: Value = serde_json::from_slice(&batch.messages[0]).unwrap();
    assert_eq!(parsed["result"]["capabilities"]["textDocumentSync"], 2);

    sessions
        .await_seed(session_id.clone())
        .await
        .expect("background seed");

    sessions.dispose_session(session_id).await.unwrap();
}

#[tokio::test]
async fn repeated_dialogue_edits_autosaves_and_highlighting_stay_responsive() {
    let sessions = LanguageSessions::default();
    let dir = tempfile::tempdir().expect("tempdir");
    let root = dir.path();
    fs::create_dir_all(root.join("BP/dialogue")).unwrap();
    fs::write(
        root.join("config.json"),
        r#"{"name":"Stress","namespace":"demo","targetVersion":"1.21.0","packs":{"behavior":"BP"}}"#,
    )
    .unwrap();
    let source_for = |version: i32| {
        format!(
            r#"{{"format_version":"1.20.0","minecraft:npc_dialogue":{{"scenes":[{{"scene_tag":"demo:scene","on_open_commands":["/say edit {version}","/execute as @e run say hello"]}}]}}}}"#
        )
    };
    let first_source = source_for(1);
    fs::write(root.join("BP/dialogue/stress.json"), &first_source).unwrap();

    let host = NativeTempHost {
        root: root.to_path_buf(),
        inner: MemHost::new(&[]),
    };
    let (session_id, root_uri) = sessions
        .open_session(&host, root.to_string_lossy().into_owned(), None)
        .await
        .expect("open lsp");
    sessions
        .await_seed(session_id.clone())
        .await
        .expect("background seed");
    let uri = join_workspace_uri(&root_uri, "BP/dialogue/stress.json");
    sessions
        .send_batch_with_timeout(
            session_id.clone(),
            vec![serde_json::json!({
                "jsonrpc": "2.0",
                "method": "textDocument/didOpen",
                "params": { "textDocument": {
                    "uri": uri,
                    "languageId": "json",
                    "version": 1,
                    "text": first_source
                }}
            })],
            Duration::from_secs(1),
        )
        .await
        .expect("open document");

    let mut terminal_ids = BTreeSet::new();
    let record = |batch: &LspMessageBatch, ids: &mut BTreeSet<i64>| {
        for message in &batch.messages {
            let value: Value = serde_json::from_slice(message).unwrap();
            if let Some(id) = value.get("id").and_then(Value::as_i64) {
                ids.insert(id);
            }
        }
    };
    let started = Instant::now();
    for version in 2..=16 {
        let source = source_for(version);
        let request_id = 10_000 + i64::from(version);
        let batch = sessions
            .send_batch_with_timeout(
                session_id.clone(),
                vec![
                    serde_json::json!({
                        "jsonrpc": "2.0",
                        "method": "textDocument/didChange",
                        "params": {
                            "textDocument": { "uri": uri, "version": version },
                            "contentChanges": [{ "text": source }]
                        }
                    }),
                    serde_json::json!({
                        "jsonrpc": "2.0",
                        "id": request_id,
                        "method": "textDocument/semanticTokens/full",
                        "params": { "textDocument": { "uri": uri } }
                    }),
                ],
                Duration::from_secs(1),
            )
            .await
            .expect("edit and semantic request");
        record(&batch, &mut terminal_ids);

        let batch = sessions
            .messages(&host, session_id.clone(), MessagePoll::Once { force: true })
            .await
            .expect("schedule diagnostics");
        record(&batch, &mut terminal_ids);
        sessions
            .apply_file_changes(
                &host,
                session_id.clone(),
                vec![WorkspaceFileChangeDto {
                    revision: None,
                    path: "BP/dialogue/stress.json".into(),
                    source: Some(source),
                }],
            )
            .await
            .expect("autosave update");
    }

    let final_id = 10_016;
    for _ in 0..200 {
        let batch = sessions
            .messages(&host, session_id.clone(), MessagePoll::Once { force: true })
            .await
            .expect("drain deferred work");
        record(&batch, &mut terminal_ids);
        if terminal_ids.contains(&final_id) {
            break;
        }
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
    assert!(terminal_ids.contains(&final_id));
    assert!(
        started.elapsed() < Duration::from_secs(5),
        "repeated edits stalled the LSP actor"
    );
    sessions.dispose_session(session_id).await.unwrap();
}

#[cfg(all(feature = "lint", not(target_arch = "wasm32")))]
#[tokio::test]
async fn an_abandoned_seed_does_not_supply_lint_sources() {
    let host = MemHost::new(&[]);
    let sessions = LanguageSessions::default();
    let (actor, _) = Actor::<LspSessionState>::spawn(&host, "failed-seed", || {
        Box::pin(async move {
            let mut state = test_state();
            state.abandon_seed();
            Ok((state, ()))
        })
    })
    .await
    .unwrap();
    sessions
        .insert_test_session("failed".into(), actor)
        .unwrap();
    let sources = sessions
        .lint_sources("failed", "file:///salp/test")
        .await
        .unwrap();
    sessions.dispose_session("failed".into()).await.unwrap();
    assert!(sources.is_none());
}

#[cfg(not(target_arch = "wasm32"))]
#[tokio::test]
async fn binary_change_batches_deliver_queued_language_notifications() {
    let host = MemHost::new(&[]);
    let sessions = LanguageSessions::default();
    let (actor, _) = Actor::<LspSessionState>::spawn(&host, "binary-notifications", || {
        Box::pin(async move {
            let mut state = test_state();
            initialize(&mut state, serde_json::json!({}));
            let reload = state.begin_reload()?;
            state.install_reload(
                reload,
                salp_lsp::Languages::default(),
                Default::default(),
                Ok(Some(test_snapshot("file:///salp/test", &[]))),
            );
            Ok((state, ()))
        })
    })
    .await
    .unwrap();
    let id = String::from("binary-notifications");
    sessions.insert_test_session(id.clone(), actor).unwrap();
    let change = WorkspaceFileChangeDto {
        path: "BP/structures/demo/root.mcstructure".into(),
        source: None,
        revision: None,
    };
    let batch = sessions
        .apply_file_changes(&host, id.clone(), vec![change])
        .await
        .unwrap();
    sessions.dispose_session(id).await.unwrap();
    assert_eq!(
        batch
            .messages
            .iter()
            .filter(
                |message| serde_json::from_slice::<Value>(message).unwrap()["method"]
                    == "salp/languages"
            )
            .count(),
        1
    );
}

#[cfg(not(target_arch = "wasm32"))]
#[tokio::test]
async fn binary_changes_count_towards_the_limit_before_any_are_applied() {
    let host = MemHost::new(&[]);
    let sessions = LanguageSessions::default();
    let (actor, _) = Actor::<LspSessionState>::spawn(&host, "binary-changes", || {
        Box::pin(async move { Ok((test_state(), ())) })
    })
    .await
    .unwrap();
    let id = String::from("changes");
    sessions
        .insert_test_session(id.clone(), actor.clone())
        .unwrap();
    let path = "BP/structures/demo/root.mcstructure";
    assert!(
        salp_analysis::WorkspaceInput::builtin(path.into()) == salp_analysis::WorkspaceInput::Bytes
    );
    let binary = WorkspaceFileChangeDto {
        path: path.into(),
        source: None,
        revision: None,
    };
    let oversized = sessions
        .apply_file_changes(&host, id.clone(), vec![binary.clone(); 257])
        .await;
    let mut mixed = vec![
        WorkspaceFileChangeDto {
            path: "BP/a.ts".into(),
            source: None,
            revision: None
        };
        257
    ];
    mixed.push(binary);
    assert!(sessions
        .apply_file_changes(&host, id.clone(), mixed)
        .await
        .is_err());
    let (phase, empty) = actor
        .call(|state| {
            Box::pin(async move {
                (
                    state.seed.clone(),
                    state.files.journal.as_ref().unwrap().is_empty(),
                )
            })
        })
        .await
        .unwrap();
    sessions.dispose_session(id).await.unwrap();
    assert!(phase.is_collecting() && empty, "{phase:?}");
    assert!(oversized.is_err());
}

#[tokio::test]
async fn set_snapshot_through_registry_keeps_journal() {
    let sessions = LanguageSessions::default();
    let host = MemHost::new(&[(
        "config.json",
        r#"{"name":"Demo","namespace":"demo","targetVersion":"1.21.0","packs":{"behavior":"BP"}}"#,
    )]);
    let (session_id, _) = sessions
        .open_session(&host, "/project".into(), Some("file:///salp/test".into()))
        .await
        .expect("open");
    sessions.await_seed(session_id.clone()).await.expect("seed");
    let replacement = test_snapshot("file:///salp/reloaded", &[]);
    sessions
        .set_snapshot(session_id.clone(), replacement)
        .await
        .expect("set snapshot");
    #[cfg(feature = "lint")]
    {
        assert_eq!(
            sessions.lint_session("/project", "file:///salp/test").await,
            None
        );
        assert_eq!(
            sessions
                .lint_session("/project", "file:///salp/reloaded")
                .await,
            Some(session_id.clone())
        );
    }
    sessions.dispose_session(session_id).await.unwrap();
}

struct NativeTempHost {
    root: std::path::PathBuf,
    inner: MemHost,
}

impl crate::host::ProjectAdmit for NativeTempHost {
    fn admit_project(
        &self,
        root_path: &str,
    ) -> Result<crate::host::AdmittedProject, salp_protocol::HostError> {
        let path = std::path::PathBuf::from(root_path);
        let path = path.canonicalize().unwrap_or(path);
        if path
            != self
                .root
                .canonicalize()
                .unwrap_or_else(|_| self.root.clone())
        {
            return Err(salp_protocol::HostError::new(
                salp_protocol::ErrorCode::NotFound,
                "unknown root",
            ));
        }
        Ok(crate::host::AdmittedProject::retained(
            root_path,
            std::sync::Arc::new(salp_fs::NativeFs::new(path))
                as std::sync::Arc<dyn salp_fs::ProjectFs>,
            root_path,
        ))
    }
}

impl crate::host::HostFs for NativeTempHost {}

impl crate::host::Host for NativeTempHost {
    fn now_millis(&self) -> u64 {
        self.inner.now_millis()
    }

    fn config(&self) -> &crate::host::HostConfig {
        self.inner.config()
    }

    fn emit(&self, event: salp_protocol::Event) {
        self.inner.emit(event);
    }

    fn lsp_root_uri(&self, root_path: &str) -> String {
        let path = std::path::PathBuf::from(root_path);
        let path = path.canonicalize().unwrap_or(path);
        salp_lsp::file_uri(&path)
    }
}

#[tokio::test]
async fn unreadable_external_script_input_does_not_abort_workspace_startup() {
    let sessions = LanguageSessions::default();
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    fs::create_dir_all(root.join("BP/scripts")).unwrap();
    fs::create_dir(root.join("fixtures")).unwrap();
    fs::write(
        root.join("config.json"),
        r#"{"name":"Demo","packs":{"behaviorPack":"BP"}}"#,
    )
    .unwrap();
    fs::write(
        root.join("BP/scripts/main.ts"),
        "import data from '../../fixtures/bad.json';",
    )
    .unwrap();
    fs::write(root.join("fixtures/bad.json"), [0xff]).unwrap();
    let host = NativeTempHost {
        root: root.to_path_buf(),
        inner: MemHost::new(&[]),
    };
    let (id, _) = sessions
        .open_session(&host, root.to_string_lossy().into_owned(), None)
        .await
        .unwrap();
    let seed = sessions.await_seed(id.clone()).await;
    let has_script = sessions
        .with_analysis(&id, |analysis| {
            analysis
                .saved_project_source("BP/scripts/main.ts")
                .is_some()
        })
        .await
        .unwrap();
    sessions.dispose_session(id).await.unwrap();
    seed.unwrap();
    assert!(has_script);
}

#[tokio::test]
async fn awaited_messages_deliver_background_diagnostics_without_polling() {
    let sessions = LanguageSessions::default();
    let dir = tempfile::tempdir().expect("tempdir");
    let root = dir.path();
    fs::create_dir_all(root.join("BP/entities")).unwrap();
    fs::write(
        root.join("config.json"),
        r#"{"name":"Await","namespace":"demo","targetVersion":"1.21.0","packs":{"behavior":"BP"}}"#,
    )
    .unwrap();
    let host = NativeTempHost {
        root: root.to_path_buf(),
        inner: MemHost::new(&[]),
    };
    let (session_id, root_uri) = sessions
        .open_session(&host, root.to_string_lossy().into_owned(), None)
        .await
        .expect("open lsp");
    sessions.await_seed(session_id.clone()).await.expect("seed");
    let uri = join_workspace_uri(&root_uri, "BP/entities/broken.json");
    let opened = sessions
        .send_batch(
            session_id.clone(),
            vec![serde_json::json!({
                "jsonrpc": "2.0",
                "method": "textDocument/didOpen",
                "params": { "textDocument": {
                    "uri": uri, "languageId": "json", "version": 1, "text": "{ \"format_version\": "
                }}
            })],
        )
        .await
        .expect("open document");
    assert!(opened.pending, "diagnostics run in the background");

    let mut published = false;
    for _ in 0..10 {
        let batch = sessions
            .messages(&host, session_id.clone(), MessagePoll::Wait)
            .await
            .expect("await messages");
        published |= batch.messages.iter().any(|message| {
            let message: Value = serde_json::from_slice(message).unwrap();
            message["method"] == "textDocument/publishDiagnostics"
                && message["params"]["uri"] == uri
        });
        if published || !batch.pending {
            break;
        }
    }
    assert!(published, "awaiting messages must deliver the diagnostics");
    sessions.dispose_session(session_id).await.unwrap();
}

#[cfg(feature = "lint")]
#[tokio::test]
async fn lint_does_not_borrow_a_different_project_with_the_same_root_uri() {
    use salp_protocol::{LintCategory, LintRunRequest};

    let service = crate::Service::new(crate::BrowserHost::new(|| 0));
    for (root, json) in [("first", "{}"), ("second", "{")] {
        service.host().register_root(root, Arc::new(salp_fs::MemFs::with_files([
            ("config.json", r#"{"name":"Lint","namespace":"demo","targetVersion":"1.21.0","packs":{"behavior":"BP"}}"#),
            ("BP/entities/a.json", json),
        ])));
    }
    let sessions = &service.state.languages;
    let (id, _) = sessions
        .open_session(service.host(), "first".into(), None)
        .await
        .unwrap();
    sessions.await_seed(id.clone()).await.unwrap();
    let mut request = LintRunRequest::new("second");
    request.categories = vec![LintCategory::Language];
    request.no_cache = true;
    let report = crate::lint::run(&service, request, true).await.unwrap();
    sessions.dispose_session(id).await.unwrap();
    assert!(report.diagnostics.iter().any(|d| d.rule == "std/json/syntax"
        && d.path.as_deref() == Some("BP/entities/a.json")), "{:#?}", report.diagnostics);
}

#[cfg(feature = "lint")]
#[tokio::test]
async fn lint_runs_on_the_open_session_including_unsaved_buffers() {
    use salp_protocol::{LintCategory, LintRequest, LintRunRequest, Request, Response};

    let dir = tempfile::tempdir().expect("tempdir");
    let root = dir.path();
    fs::create_dir_all(root.join("BP/entities")).unwrap();
    fs::write(
        root.join("config.json"),
        r#"{"name":"Lint","namespace":"demo","targetVersion":"1.21.0","packs":{"behavior":"BP"}}"#,
    )
    .unwrap();
    fs::write(root.join("BP/entities/a.json"), "{}").unwrap();
    let service = crate::Service::new(NativeTempHost {
        root: root.to_path_buf(),
        inner: MemHost::new(&[]),
    });
    let root_path = root.to_string_lossy().into_owned();
    async fn lint(
        service: &crate::Service<NativeTempHost>,
        root_path: &str,
    ) -> salp_protocol::LintReport {
        let mut request = LintRunRequest::new(root_path);
        request.categories = vec![LintCategory::Language];
        request.no_cache = true;
        match service
            .handle(Request::Lint(LintRequest::Run(request)))
            .await
            .expect("lint")
        {
            Response::Lint(salp_protocol::LintResponse::Report(report)) => report,
            other => panic!("unexpected response: {other:?}"),
        }
    }
    assert!(!lint(&service, &root_path)
        .await
        .diagnostics
        .iter()
        .any(|diagnostic| diagnostic.rule == "std/json/syntax"));

    let sessions = &service.state.languages;
    let (session_id, root_uri) = sessions
        .open_session(service.host(), root_path.clone(), None)
        .await
        .expect("open lsp");
    sessions.await_seed(session_id.clone()).await.expect("seed");
    let uri = join_workspace_uri(&root_uri, "BP/entities/a.json");
    sessions
        .send_batch(
            session_id.clone(),
            vec![serde_json::json!({
                "jsonrpc": "2.0",
                "method": "textDocument/didOpen",
                "params": { "textDocument": {
                    "uri": uri, "languageId": "json", "version": 1, "text": "{ \"broken\": "
                }}
            })],
        )
        .await
        .expect("open document");

    // The file on disk is still valid; only the session's buffer is broken.
    let report = lint(&service, &root_path).await;
    assert!(
        report
            .diagnostics
            .iter()
            .any(|diagnostic| diagnostic.rule == "std/json/syntax"
                && diagnostic.path.as_deref() == Some("BP/entities/a.json")),
        "{:#?}",
        report.diagnostics
    );
    sessions.dispose_session(session_id).await.unwrap();
}

#[tokio::test]
async fn typed_queries_answer_from_the_session_project() {
    let sessions = LanguageSessions::default();
    let dir = tempfile::tempdir().expect("tempdir");
    let root = dir.path();
    fs::create_dir_all(root.join("RP/texts")).unwrap();
    fs::write(
        root.join("config.json"),
        r#"{"name":"Query","namespace":"demo","targetVersion":"1.21.0","packs":{"resource":"RP"}}"#,
    )
    .unwrap();
    fs::write(root.join("RP/texts/en_US.lang"), "tile.demo.name=Demo\n").unwrap();
    let host = NativeTempHost {
        root: root.to_path_buf(),
        inner: MemHost::new(&[]),
    };
    let (session_id, _) = sessions
        .open_session(&host, root.to_string_lossy().into_owned(), None)
        .await
        .expect("open lsp");
    sessions.await_seed(session_id.clone()).await.expect("seed");
    let result = sessions
        .query(
            &host,
            session_id.clone(),
            salp_protocol::LanguageQuery::TranslationLookup {
                key: "tile.demo.name".into(),
            },
        )
        .await
        .expect("translation lookup");
    match result {
        salp_protocol::LanguageQueryResult::TranslationLookup { entries, .. } => {
            assert_eq!(entries.len(), 1);
            assert_eq!(entries[0].value, "Demo");
        }
        other => panic!("unexpected query result: {other:?}"),
    }
    let invalid = sessions
        .query(
            &host,
            session_id.clone(),
            salp_protocol::LanguageQuery::FeatureGroup {
                path: String::new(),
                vanilla: None,
            },
        )
        .await
        .unwrap_err();
    assert_eq!(
        serde_json::to_value(invalid).unwrap()["code"],
        "invalid-input"
    );
    sessions.dispose_session(session_id).await.unwrap();
}

/// Previews layer an unsaved buffer over the saved project file over vanilla:
/// a client entity whose texture changes only in its open buffer shows that
/// texture, though the saved file and vanilla both name another.
#[tokio::test]
async fn layered_visuals_follow_unsaved_buffers_over_project_and_vanilla() {
    use salp_bedrock::{BedrockProjectFile, ProjectIndexSession, VanillaLayer};
    let sessions = LanguageSessions::default();
    let dir = tempfile::tempdir().expect("tempdir");
    let root = dir.path();
    fs::create_dir_all(root.join("RP/entity")).unwrap();
    fs::create_dir_all(root.join("RP/textures/entity/cow")).unwrap();
    fs::write(
        root.join("config.json"),
        r#"{"name":"Layers","namespace":"demo","targetVersion":"1.21.0","packs":{"resourcePack":"./RP"}}"#,
    )
    .unwrap();
    let entity = |texture: &str| {
        format!(
            r#"{{"minecraft:client_entity":{{"description":{{"identifier":"minecraft:cow","geometry":{{"default":"geometry.cow"}},"textures":{{"default":"{texture}"}}}}}}}}"#
        )
    };
    fs::write(
        root.join("RP/entity/cow.entity.json"),
        entity("textures/entity/cow/saved"),
    )
    .unwrap();
    fs::write(root.join("RP/textures/entity/cow/saved.png"), "").unwrap();
    fs::write(root.join("RP/textures/entity/cow/unsaved.png"), "").unwrap();
    fs::write(root.join("RP/textures/entity/cow/cow.png"), "").unwrap();
    fs::write(
        root.join("RP/blocks.json"),
        r#"{"demo:lamp":{"textures":"saved"}}"#,
    )
    .unwrap();
    let file = |path: &str, source: &str| BedrockProjectFile {
        path: path.into(),
        source: source.into(),
    };
    let version = salp_protocol::VanillaVersion {
        edition: salp_protocol::MinecraftEdition::Stable,
        version: "1.21.0".into(),
        revision: "0123456789abcdef0123456789abcdef01234567".into(),
    };
    let vanilla = Arc::new(VanillaLayer::new(
        version.clone(),
        ProjectIndexSession::from_files(
            Default::default(),
            vec![
                file(
                    "resource_pack/entity/cow.entity.json",
                    &entity("textures/entity/cow/cow"),
                ),
                file(
                    "resource_pack/models/entity/cow.geo.json",
                    r#"{"format_version":"1.12.0","minecraft:geometry":[{"description":{"identifier":"geometry.cow"}}]}"#,
                ),
                file("resource_pack/textures/entity/cow/cow.png", ""),
                file(
                    "resource_pack/blocks.json",
                    r#"{"minecraft:vanilla_block":{"textures":"stone"},"demo:lamp":{"textures":"vanilla"}}"#,
                ),
            ],
            salp_bedrock_catalog::PackRoots {
                behavior_pack: Some("behavior_pack".into()),
                resource_pack: Some("resource_pack".into()),
                ..Default::default()
            },
        ),
    ));
    let host = NativeTempHost {
        root: root.to_path_buf(),
        inner: MemHost::new(&[]),
    };
    let (id, root_uri) = sessions
        .open_session(&host, root.to_string_lossy().into_owned(), None)
        .await
        .expect("open lsp");
    sessions.await_seed(id.clone()).await.expect("seed");
    let uri = join_workspace_uri(&root_uri, "RP/entity/cow.entity.json");
    sessions
        .send_batch(
            id.clone(),
            vec![serde_json::json!({"jsonrpc":"2.0","method":"textDocument/didOpen","params":{"textDocument":{"uri":uri,"languageId":"json","version":1,"text":entity("textures/entity/cow/unsaved")}}})],
        )
        .await
        .unwrap();
    let visual_of = |path: String| {
        let sessions = &sessions;
        let host = &host;
        let id = id.clone();
        let vanilla = Arc::clone(&vanilla);
        let version = version.clone();
        async move {
            let visual = sessions
                .query_layered(
                    host,
                    id,
                    salp_protocol::LanguageQuery::FeatureVisual {
                        path,
                        vanilla: Some(version),
                    },
                    Some(vanilla),
                )
                .await
                .expect("layered visual");
            let salp_protocol::LanguageQueryResult::FeatureVisual {
                visual: salp_protocol::FeatureVisual::Model { owner },
            } = visual
            else {
                panic!("a model: {visual:?}");
            };
            *owner
        }
    };
    let vanilla_root = format!("__vanilla__/stable/1.21.0/{}/", version.revision);
    // The project file's buffer wins over its saved text.
    let owner = visual_of("RP/entity/cow.entity.json".into()).await;
    assert_eq!(owner.path, "RP/entity/cow.entity.json");
    assert_eq!(
        owner.texture_paths,
        vec!["RP/textures/entity/cow/unsaved.png"]
    );
    // Vanilla still supplies the geometry the project does not.
    assert_eq!(
        owner.geometries[0].path.as_deref(),
        Some(format!("{vanilla_root}resource_pack/models/entity/cow.geo.json").as_str())
    );
    // A `__vanilla__/` path is the release's own file, though the project
    // overrides its pack path; what it references still resolves layered.
    let owner = visual_of(format!(
        "{vanilla_root}resource_pack/entity/cow.entity.json"
    ))
    .await;
    assert_eq!(
        owner.path,
        format!("{vanilla_root}resource_pack/entity/cow.entity.json")
    );
    assert_eq!(owner.texture_paths, vec!["RP/textures/entity/cow/cow.png"]);
    // Texture references resolve by the same layers: the project's image of
    // a stem, else vanilla's.
    let textures = sessions
        .query_layered(
            &host,
            id.clone(),
            salp_protocol::LanguageQuery::TextureFiles {
                references: vec![
                    "textures/entity/cow/saved".into(),
                    "textures/entity/cow/missing".into(),
                ],
                vanilla: Some(version.clone()),
            },
            Some(Arc::clone(&vanilla)),
        )
        .await
        .expect("texture files");
    let salp_protocol::LanguageQueryResult::TextureFiles { paths } = textures else {
        panic!("texture files: {textures:?}");
    };
    assert_eq!(
        paths,
        vec![Some("RP/textures/entity/cow/saved.png".to_owned()), None]
    );
    // Without a session the release answers alone, at the same `__vanilla__/`
    // paths a session gives a vanilla seed's members.
    let seed = format!("{vanilla_root}resource_pack/entity/cow.entity.json");
    let salp_protocol::LanguageQueryResult::FeatureGroup { group } = super::answer_without_session(
        salp_protocol::LanguageQuery::FeatureGroup {
            path: seed,
            vanilla: Some(version.clone()),
        },
        Some(&vanilla),
    )
    .expect("sessionless group") else {
        panic!("a feature group");
    };
    let geometry = format!("{vanilla_root}resource_pack/models/entity/cow.geo.json");
    assert!(
        group.members.iter().any(|member| member.path == geometry),
        "{group:?}"
    );
    assert!(group
        .members
        .iter()
        .all(|member| member.path.starts_with(&vanilla_root)));
    assert!(super::answer_without_session(
        salp_protocol::LanguageQuery::FeatureGroups,
        Some(&vanilla)
    )
    .is_err());
    // The world block library layers the same way: the buffer of the
    // project's blocks.json over its saved text over vanilla's.
    let blocks_uri = join_workspace_uri(&root_uri, "RP/blocks.json");
    sessions
        .send_batch(
            id.clone(),
            vec![serde_json::json!({"jsonrpc":"2.0","method":"textDocument/didOpen","params":{"textDocument":{"uri":blocks_uri,"languageId":"json","version":1,"text":r#"{"demo:lamp":{"textures":"unsaved"}}"#}}})],
        )
        .await
        .unwrap();
    let blocks = sessions
        .query_layered(
            &host,
            id.clone(),
            salp_protocol::LanguageQuery::WorldBlocks {
                vanilla: Some(version.clone()),
            },
            Some(Arc::clone(&vanilla)),
        )
        .await
        .expect("world blocks");
    let salp_protocol::LanguageQueryResult::WorldBlocks { blocks } = blocks else {
        panic!("world blocks: {blocks:?}");
    };
    let library = &blocks.library;
    let texture = |identifier: &str| {
        let index = library
            .identifiers
            .iter()
            .position(|known| known == identifier)
            .unwrap_or_else(|| panic!("missing block {identifier}"));
        library.texture[index].as_deref()
    };
    assert_eq!(texture("demo:lamp"), Some("unsaved"));
    assert_eq!(texture("minecraft:vanilla_block"), Some("stone"));
    assert_eq!(
        blocks.files.blocks["demo:lamp"],
        vec!["RP/blocks.json".to_owned()]
    );
    assert!(!blocks.files.blocks.contains_key("minecraft:vanilla_block"));
    assert!(library.inventory_shapes.is_some());
    // A vanilla feature group keeps its seed; members resolve layered.
    let seed = format!("{vanilla_root}resource_pack/entity/cow.entity.json");
    let group = sessions
        .query_layered(
            &host,
            id.clone(),
            salp_protocol::LanguageQuery::FeatureGroup {
                path: seed.clone(),
                vanilla: Some(version.clone()),
            },
            Some(Arc::clone(&vanilla)),
        )
        .await
        .expect("feature group");
    let salp_protocol::LanguageQueryResult::FeatureGroup { group } = group else {
        panic!("feature group: {group:?}");
    };
    let members: Vec<&str> = group.members.iter().map(|m| m.path.as_str()).collect();
    assert!(members.contains(&seed.as_str()), "{members:?}");
    assert!(
        members.contains(&"RP/textures/entity/cow/cow.png"),
        "{members:?}"
    );
    // A project seed's group includes the vanilla geometry it references.
    let group = sessions
        .query_layered(
            &host,
            id.clone(),
            salp_protocol::LanguageQuery::FeatureGroup {
                path: "RP/entity/cow.entity.json".into(),
                vanilla: Some(version.clone()),
            },
            Some(Arc::clone(&vanilla)),
        )
        .await
        .expect("project feature group");
    let salp_protocol::LanguageQueryResult::FeatureGroup { group } = group else {
        panic!("feature group: {group:?}");
    };
    let members: Vec<&str> = group.members.iter().map(|m| m.path.as_str()).collect();
    assert_eq!(
        group.seed_path.as_deref(),
        Some("RP/entity/cow.entity.json")
    );
    assert!(
        members
            .contains(&format!("{vanilla_root}resource_pack/models/entity/cow.geo.json").as_str()),
        "{members:?}"
    );
    sessions.dispose_session(id).await.unwrap();
}

/// Biome tints answer in the session over the project layered on vanilla:
/// a project block tinting a vanilla atlas key reports the release's
/// texture, and its unsaved buffer wins over the saved file.
#[tokio::test]
async fn layered_biome_tints_follow_buffers_over_project_and_vanilla() {
    use salp_bedrock::{BedrockProjectFile, ProjectIndexSession, VanillaLayer};
    use salp_protocol::{BiomeTintMethod, LanguageQuery, LanguageQueryResult};
    let sessions = LanguageSessions::default();
    let dir = tempfile::tempdir().expect("tempdir");
    let root = dir.path();
    fs::create_dir_all(root.join("BP/blocks")).unwrap();
    fs::create_dir_all(root.join("RP")).unwrap();
    fs::write(
        root.join("config.json"),
        r#"{"name":"Tints","namespace":"demo","targetVersion":"1.21.0","packs":{"behaviorPack":"./BP","resourcePack":"./RP"}}"#,
    )
    .unwrap();
    let block = |method: &str| {
        format!(
            r#"{{"format_version":"1.21.0","minecraft:block":{{"description":{{"identifier":"demo:turf"}},"components":{{"minecraft:material_instances":{{"*":{{"texture":"grass","tint_method":"{method}"}}}}}}}}}}"#
        )
    };
    fs::write(root.join("BP/blocks/turf.json"), block("grass")).unwrap();
    let version = salp_protocol::VanillaVersion {
        edition: salp_protocol::MinecraftEdition::Stable,
        version: "1.21.0".into(),
        revision: "0123456789abcdef0123456789abcdef01234567".into(),
    };
    let vanilla = Arc::new(VanillaLayer::new(
        version.clone(),
        ProjectIndexSession::from_files(
            Default::default(),
            vec![
                BedrockProjectFile {
                    path: "resource_pack/textures/terrain_texture.json".into(),
                    source: r#"{"texture_data":{"grass":{"textures":"textures/blocks/grass"}}}"#
                        .into(),
                },
                BedrockProjectFile {
                    path: "resource_pack/textures/blocks/grass.png".into(),
                    source: "".into(),
                },
            ],
            salp_bedrock_catalog::PackRoots {
                behavior_pack: Some("behavior_pack".into()),
                resource_pack: Some("resource_pack".into()),
                ..Default::default()
            },
        ),
    ));
    let host = NativeTempHost {
        root: root.to_path_buf(),
        inner: MemHost::new(&[]),
    };
    let (id, root_uri) = sessions
        .open_session(&host, root.to_string_lossy().into_owned(), None)
        .await
        .expect("open lsp");
    sessions.await_seed(id.clone()).await.expect("seed");
    let grass = format!(
        "__vanilla__/stable/1.21.0/{}/resource_pack/textures/blocks/grass.png",
        version.revision
    );
    let query = LanguageQuery::BiomeTints {
        path: grass.clone(),
        vanilla: Some(version.clone()),
    };
    let tints = |result: LanguageQueryResult| {
        let LanguageQueryResult::BiomeTints { tints } = result else {
            panic!("biome tints: {result:?}");
        };
        tints
    };
    let saved = tints(
        sessions
            .query_layered(&host, id.clone(), query.clone(), Some(Arc::clone(&vanilla)))
            .await
            .expect("biome tints"),
    );
    assert_eq!(saved.atlas_keys[0].key, "grass");
    assert_eq!(saved.atlas_keys[0].texture, grass);
    assert_eq!(saved.usages.len(), 1);
    assert_eq!(saved.usages[0].block_identifier, "demo:turf");
    assert_eq!(saved.usages[0].block_path, "BP/blocks/turf.json");
    assert_eq!(saved.usages[0].tint_method, BiomeTintMethod::Grass);

    let uri = join_workspace_uri(&root_uri, "BP/blocks/turf.json");
    sessions
        .send_batch(
            id.clone(),
            vec![serde_json::json!({"jsonrpc":"2.0","method":"textDocument/didOpen","params":{"textDocument":{"uri":uri,"languageId":"json","version":1,"text":block("water")}}})],
        )
        .await
        .unwrap();
    let unsaved = tints(
        sessions
            .query_layered(&host, id.clone(), query.clone(), Some(Arc::clone(&vanilla)))
            .await
            .expect("biome tints"),
    );
    assert_eq!(unsaved.usages[0].tint_method, BiomeTintMethod::Water);

    // Without a session the release answers alone: its key, no blocks.
    let alone = tints(super::answer_without_session(query, Some(&vanilla)).expect("sessionless"));
    assert_eq!(alone.atlas_keys, saved.atlas_keys);
    assert!(alone.usages.is_empty());
    sessions.dispose_session(id).await.unwrap();
}

/// Go-to-definition answers in the session over the project layered on
/// vanilla: project declarations win, an identifier only vanilla declares
/// lands in the release's file, unsaved buffers count, and a vanilla tab's
/// references resolve the same way. Ranges come from each file's text.
#[tokio::test]
async fn layered_definitions_follow_buffers_over_project_and_vanilla() {
    use salp_bedrock::{BedrockProjectFile, ProjectIndexSession, VanillaLayer};
    use salp_protocol::{LanguageQuery, LanguageQueryResult, TextPosition, TextRange};
    let sessions = LanguageSessions::default();
    let dir = tempfile::tempdir().expect("tempdir");
    let root = dir.path();
    fs::create_dir_all(root.join("RP/entity")).unwrap();
    fs::create_dir_all(root.join("RP/models/entity")).unwrap();
    fs::write(
        root.join("config.json"),
        r#"{"name":"Layers","namespace":"demo","targetVersion":"1.21.0","packs":{"resourcePack":"./RP"}}"#,
    )
    .unwrap();
    let entity = |identifier: &str, geometry: &str| {
        format!(
            r#"{{"format_version":"1.10.0","minecraft:client_entity":{{"description":{{"identifier":"{identifier}","geometry":{{"default":"{geometry}"}}}}}}}}"#
        )
    };
    // Pretty-printed, so a range has a line and column to check.
    let geometry = |identifier: &str| {
        format!(
            "{{\n  \"format_version\": \"1.12.0\",\n  \"minecraft:geometry\": [\n    {{\n      \"description\": {{\n        \"identifier\": \"{identifier}\"\n      }}\n    }}\n  ]\n}}\n"
        )
    };
    let saved = entity("demo:custom", "geometry.own");
    fs::write(root.join("RP/entity/custom.entity.json"), &saved).unwrap();
    fs::write(
        root.join("RP/models/entity/own.geo.json"),
        geometry("geometry.own"),
    )
    .unwrap();
    let file = |path: &str, source: String| BedrockProjectFile {
        path: path.into(),
        source: source.into(),
    };
    let version = salp_protocol::VanillaVersion {
        edition: salp_protocol::MinecraftEdition::Stable,
        version: "1.21.0".into(),
        revision: "0123456789abcdef0123456789abcdef01234567".into(),
    };
    let files = vec![
        file(
            "resource_pack/entity/bee.entity.json",
            entity("minecraft:bee", "geometry.bee"),
        ),
        file(
            "resource_pack/models/entity/bee.geo.json",
            geometry("geometry.bee"),
        ),
        // Vanilla declares the project's geometry too; the project's wins.
        file(
            "resource_pack/models/entity/own.geo.json",
            geometry("geometry.own"),
        ),
    ];
    let vanilla = Arc::new(VanillaLayer::new(
        version.clone(),
        ProjectIndexSession::from_files(
            Default::default(),
            files,
            salp_bedrock_catalog::PackRoots {
                behavior_pack: Some("behavior_pack".into()),
                resource_pack: Some("resource_pack".into()),
                ..Default::default()
            },
        ),
    ));
    let host = NativeTempHost {
        root: root.to_path_buf(),
        inner: MemHost::new(&[]),
    };
    let (id, root_uri) = sessions
        .open_session(&host, root.to_string_lossy().into_owned(), None)
        .await
        .expect("open lsp");
    sessions.await_seed(id.clone()).await.expect("seed");
    let at = |source: &str, needle: &str| TextPosition {
        line: 0,
        character: (source.find(needle).unwrap() + 2) as u32,
    };
    let definitions = |path: String, position: TextPosition| {
        let sessions = &sessions;
        let host = &host;
        let id = id.clone();
        let vanilla = Arc::clone(&vanilla);
        let version = version.clone();
        async move {
            let result = sessions
                .query_layered(
                    host,
                    id,
                    LanguageQuery::Definitions {
                        path,
                        position,
                        vanilla: version,
                    },
                    Some(vanilla),
                )
                .await
                .expect("layered definitions");
            let LanguageQueryResult::Definitions { locations } = result else {
                panic!("definitions: {result:?}");
            };
            locations
                .into_iter()
                .map(|location| (location.path, location.range))
                .collect::<Vec<_>>()
        }
    };
    // The declaration's `"identifier"` key, as the session highlights it.
    let identifier = TextRange {
        start: TextPosition {
            line: 5,
            character: 8,
        },
        end: TextPosition {
            line: 5,
            character: 20,
        },
    };
    let vanilla_root = format!("__vanilla__/stable/1.21.0/{}/", version.revision);
    let custom = "RP/entity/custom.entity.json".to_owned();
    // A project declaration hides vanilla's of the same identifier.
    assert_eq!(
        definitions(custom.clone(), at(&saved, "geometry.own")).await,
        vec![("RP/models/entity/own.geo.json".to_owned(), identifier)]
    );
    // The unsaved buffer names a geometry only vanilla declares.
    let buffer = entity("demo:custom", "geometry.bee");
    let uri = join_workspace_uri(&root_uri, &custom);
    sessions
        .send_batch(
            id.clone(),
            vec![serde_json::json!({"jsonrpc":"2.0","method":"textDocument/didOpen","params":{"textDocument":{"uri":uri,"languageId":"json","version":1,"text":buffer}}})],
        )
        .await
        .unwrap();
    assert_eq!(
        definitions(custom, at(&buffer, "geometry.bee")).await,
        vec![(
            format!("{vanilla_root}resource_pack/models/entity/bee.geo.json"),
            identifier
        )]
    );
    // A vanilla tab resolves its references layered too.
    let bee = entity("minecraft:bee", "geometry.bee");
    assert_eq!(
        definitions(
            format!("{vanilla_root}resource_pack/entity/bee.entity.json"),
            at(&bee, "geometry.bee")
        )
        .await,
        vec![(
            format!("{vanilla_root}resource_pack/models/entity/bee.geo.json"),
            identifier
        )]
    );
    // Without an installed release the session's own answer stands.
    let result = sessions
        .query_layered(
            &host,
            id.clone(),
            LanguageQuery::Definitions {
                path: "RP/entity/custom.entity.json".into(),
                position: at(&buffer, "geometry.bee"),
                vanilla: version.clone(),
            },
            None,
        )
        .await
        .unwrap();
    assert!(matches!(
        result,
        LanguageQueryResult::Definitions { locations } if locations.is_empty()
    ));
    sessions.dispose_session(id).await.unwrap();
}

/// Gate a real seed file read so cancellation must release the pending I/O and
/// both workers without waiting for a filesystem response.
mod seed_cancellation {
    use super::*;
    use crate::host::{Host, HostConfig, HostFs, ProjectAdmit, WorkerTask};
    use camino::Utf8Path;
    use salp_fs::{FsFuture, ProjectFs};
    use salp_protocol::{Event, HostError};
    use std::sync::atomic::{AtomicUsize, Ordering};
    use tokio::sync::Notify;

    struct PausedSeedFs {
        inner: Arc<dyn ProjectFs>,
        started: Notify,
        dropped: Notify,
    }

    struct ReadGuard<'a>(&'a Notify);

    impl Drop for ReadGuard<'_> {
        fn drop(&mut self) {
            self.0.notify_one();
        }
    }

    impl ProjectFs for PausedSeedFs {
        salp_fs::delegate_project_fs!(inner; write, remove_file, create_dir_all, remove_dir_all, exists, is_dir, read_dir);

        fn read<'a>(&'a self, path: &'a Utf8Path) -> FsFuture<'a, Vec<u8>> {
            if path == Utf8Path::new("BP/functions/a.mcfunction") {
                return Box::pin(async move {
                    let _guard = ReadGuard(&self.dropped);
                    self.started.notify_one();
                    std::future::pending().await
                });
            }
            self.inner.read(path)
        }
    }

    #[derive(Default)]
    struct Workers {
        active: AtomicUsize,
        stopped: Notify,
    }

    impl Workers {
        async fn wait_for_exit(&self) {
            loop {
                let stopped = self.stopped.notified();
                if self.active.load(Ordering::SeqCst) == 0 {
                    return;
                }
                stopped.await;
            }
        }
    }

    struct WorkerGuard(Arc<Workers>);

    impl Drop for WorkerGuard {
        fn drop(&mut self) {
            self.0.active.fetch_sub(1, Ordering::SeqCst);
            self.0.stopped.notify_one();
        }
    }

    struct SeedHost {
        inner: MemHost,
        fs: Arc<PausedSeedFs>,
        workers: Arc<Workers>,
        fail_seed_spawn: bool,
        stop_seed_worker: bool,
    }

    impl SeedHost {
        fn new() -> Self {
            let inner = MemHost::new(&[
                (
                    "config.json",
                    r#"{"name":"Cancel","namespace":"demo","targetVersion":"1.21.0","packs":{"behavior":"BP"}}"#,
                ),
                ("BP/functions/a.mcfunction", "say hello"),
            ]);
            Self {
                fs: Arc::new(PausedSeedFs {
                    inner: inner.admit_project("").unwrap().source_fs,
                    started: Notify::new(),
                    dropped: Notify::new(),
                }),
                inner,
                workers: Arc::default(),
                fail_seed_spawn: false,
                stop_seed_worker: false,
            }
        }

        async fn open_paused(&self, sessions: &LanguageSessions) -> String {
            let (id, _) = sessions
                .open_session(self, String::new(), None)
                .await
                .unwrap();
            tokio::time::timeout(Duration::from_secs(5), self.fs.started.notified())
                .await
                .expect("seed must reach the gated file read");
            id
        }

        async fn assert_cancelled(&self) {
            tokio::time::timeout(Duration::from_secs(5), self.fs.dropped.notified())
                .await
                .expect("cancelled seed must drop its pending file read");
            tokio::time::timeout(Duration::from_secs(5), self.workers.wait_for_exit())
                .await
                .expect("cancelled seed and session workers must exit");
        }
    }

    impl ProjectAdmit for SeedHost {
        fn admit_project(
            &self,
            root_path: &str,
        ) -> Result<crate::host::AdmittedProject, HostError> {
            Ok(crate::host::AdmittedProject::retained(
                root_path,
                self.fs.clone(),
                root_path,
            ))
        }
    }

    impl HostFs for SeedHost {}

    impl Host for SeedHost {
        fn now_millis(&self) -> u64 {
            self.inner.now_millis()
        }

        fn spawn_worker(&self, name: &str, task: WorkerTask) -> Result<(), HostError> {
            if self.fail_seed_spawn && name == "salp-lsp-seed" {
                return Err(crate::error::internal("injected seed spawn failure"));
            }
            self.workers.active.fetch_add(1, Ordering::SeqCst);
            let guard = WorkerGuard(self.workers.clone());
            let stop_before_start = self.stop_seed_worker && name == "salp-lsp-seed";
            self.inner.spawn_worker(
                name,
                Box::new(move || {
                    Box::pin(async move {
                        let _guard = guard;
                        if !stop_before_start {
                            task().await;
                        }
                    })
                }),
            )
        }

        fn config(&self) -> &HostConfig {
            self.inner.config()
        }
        fn emit(&self, _: Event) {}
    }

    #[tokio::test]
    async fn disposal_cancels_pending_seed_io_and_releases_workers() {
        let sessions = LanguageSessions::default();
        let host = SeedHost::new();
        let id = host.open_paused(&sessions).await;
        let seed = sessions.await_seed(id.clone());
        futures_util::pin_mut!(seed);
        assert!(
            std::future::poll_fn(|cx| {
                std::task::Poll::Ready(std::future::Future::poll(seed.as_mut(), cx).is_pending())
            })
            .await
        );
        let second = sessions.await_seed(id.clone());
        futures_util::pin_mut!(second);
        assert!(
            std::future::poll_fn(|cx| std::task::Poll::Ready(
                std::future::Future::poll(second.as_mut(), cx).is_pending()
            ))
            .await,
            "another waiter was told indexing had finished"
        );
        sessions.dispose_session(id).await.unwrap();
        tokio::time::timeout(Duration::from_secs(5), second)
            .await
            .unwrap()
            .unwrap();
        tokio::time::timeout(Duration::from_secs(5), seed)
            .await
            .expect("closing must release an outstanding seed waiter")
            .expect("intentional cancellation must not report an indexing failure");
        host.assert_cancelled().await;
    }

    #[tokio::test]
    async fn eviction_cancels_pending_seed_io_and_releases_workers() {
        let sessions = LanguageSessions::default();
        let host = SeedHost::new();
        let id = host.open_paused(&sessions).await;
        sessions.evict_session(&id);
        host.assert_cancelled().await;
    }

    #[tokio::test]
    async fn dropping_owner_cancels_pending_seed_io_and_releases_workers() {
        let sessions = LanguageSessions::default();
        let host = SeedHost::new();
        host.open_paused(&sessions).await;
        drop(sessions);
        host.assert_cancelled().await;
    }

    #[tokio::test]
    async fn unexpected_seed_worker_exit_still_reports_indexing_failure() {
        let sessions = LanguageSessions::default();
        let host = SeedHost {
            stop_seed_worker: true,
            ..SeedHost::new()
        };
        let (id, _) = sessions
            .open_session(&host, String::new(), None)
            .await
            .unwrap();
        let error = tokio::time::timeout(Duration::from_secs(5), sessions.await_seed(id.clone()))
            .await
            .expect("a stopped seed worker must release its waiter")
            .unwrap_err();
        assert_eq!(error.code, salp_protocol::ErrorCode::Internal);
        assert_eq!(error.message, "LSP workspace seed channel closed");
        assert_eq!(sessions.await_seed(id.clone()).await.unwrap_err(), error);
        sessions.dispose_session(id).await.unwrap();
        tokio::time::timeout(Duration::from_secs(5), host.workers.wait_for_exit())
            .await
            .expect("disposing after a failed seed must release the actor");
    }

    #[tokio::test]
    async fn seed_spawn_failure_does_not_retain_session_worker() {
        let sessions = LanguageSessions::default();
        let host = SeedHost {
            fail_seed_spawn: true,
            ..SeedHost::new()
        };
        let error = sessions
            .open_session(&host, String::new(), None)
            .await
            .unwrap_err();
        assert!(error.message.contains("injected seed spawn failure"));
        tokio::time::timeout(Duration::from_secs(5), host.workers.wait_for_exit())
            .await
            .expect("failed session open must release its actor worker");
    }
}

#[test]
fn queries_borrow_the_session_analysis_after_edits_and_reject_closed_sessions() {
    use salp_protocol::{LanguageQuery, LanguageQueryResult};
    let mut state = test_state();
    let uri = "file:///salp/test/BP/test.json";
    state.send_batch(vec![serde_json::json!({
        "jsonrpc":"2.0", "method":"textDocument/didOpen",
        "params":{"textDocument":{"uri":uri,"languageId":"json","version":1,"text":"/* @omit */\n{}"}}
    })]).unwrap();
    let directive = |state: &mut LspSessionState| {
        let LanguageQueryResult::JsonTransformers {
            comment: Some(comment),
            ..
        } = state
            .query(LanguageQuery::JsonTransformers { uri: uri.into() })
            .unwrap()
        else {
            panic!("expected source comment");
        };
        comment.statements[0].name.clone()
    };
    assert_eq!(directive(&mut state), "omit");
    state.send_batch(vec![serde_json::json!({
        "jsonrpc":"2.0", "method":"textDocument/didChange",
        "params":{"textDocument":{"uri":uri,"version":2},"contentChanges":[{"text":"/* @extend(./base.json) */\n{}"}]}
    })]).unwrap();
    assert_eq!(directive(&mut state), "extend");
    state.close();
    let error = state
        .query(LanguageQuery::JsonTransformers { uri: uri.into() })
        .unwrap_err();
    assert_eq!(serde_json::to_value(error).unwrap()["code"], "closed");
    let mut replacement = test_state();
    replacement.send_batch(vec![serde_json::json!({
        "jsonrpc":"2.0", "method":"textDocument/didOpen",
        "params":{"textDocument":{"uri":uri,"languageId":"json","version":1,"text":"/* @import(./other.json) */\n{}"}}
    })]).unwrap();
    assert_eq!(directive(&mut replacement), "import");
}

#[tokio::test]
async fn all_feature_groups_query_observes_native_seed_and_incremental_session_changes() {
    let sessions = LanguageSessions::default();
    let dir = tempfile::tempdir().unwrap();
    fs::create_dir_all(dir.path().join("BP/entities")).unwrap();
    fs::write(
        dir.path().join("config.json"),
        r#"{"name":"Native Features","packs":{"behaviorPack":"BP"}}"#,
    )
    .unwrap();
    let source = r#"{"format_version":"1.21.0","minecraft:entity":{"description":{"identifier":"demo:native"}}}"#;
    fs::write(dir.path().join("BP/entities/demo.json"), source).unwrap();
    let host = NativeTempHost {
        root: dir.path().to_owned(),
        inner: MemHost::new(&[]),
    };
    let (session_id, _) = sessions
        .open_session(&host, dir.path().to_string_lossy().into_owned(), None)
        .await
        .unwrap();
    sessions.await_seed(session_id.clone()).await.unwrap();
    let result = sessions
        .query(
            &host,
            session_id.clone(),
            salp_protocol::LanguageQuery::FeatureGroups,
        )
        .await
        .unwrap();
    let salp_protocol::LanguageQueryResult::FeatureGroups { groups } = result else {
        panic!("expected groups");
    };
    assert!(groups
        .iter()
        .any(|group| group.seed_identifier.as_deref() == Some("demo:native")));
    sessions
        .apply_file_changes(
            &host,
            session_id.clone(),
            vec![WorkspaceFileChangeDto {
                path: "BP/entities/demo.json".into(),
                source: Some(source.replace("demo:native", "demo:updated")),
                revision: Some(1),
            }],
        )
        .await
        .unwrap();
    let result = sessions
        .query(
            &host,
            session_id.clone(),
            salp_protocol::LanguageQuery::FeatureGroups,
        )
        .await
        .unwrap();
    let salp_protocol::LanguageQueryResult::FeatureGroups { groups } = result else {
        panic!("expected groups");
    };
    assert!(groups
        .iter()
        .any(|group| group.seed_identifier.as_deref() == Some("demo:updated")));
    assert!(!groups
        .iter()
        .any(|group| group.seed_identifier.as_deref() == Some("demo:native")));
    sessions.dispose_session(session_id.clone()).await.unwrap();
    assert!(sessions
        .query(
            &host,
            session_id,
            salp_protocol::LanguageQuery::FeatureGroups
        )
        .await
        .is_err());
}

#[test]
fn symbol_references_commit_accepted_native_overlay_before_querying_the_graph() {
    let source = r#"{"format_version":"1.21.0","minecraft:entity":{"description":{"identifier":"demo:old"}}}"#;
    let client = r#"{"format_version":"1.10.0","minecraft:client_entity":{"description":{"identifier":"demo:new"}}}"#;
    let mut state = test_state();
    state
        .set_snapshot(test_snapshot(
            "file:///salp/test",
            &[
                ("BP/entities/cow.json", source),
                ("RP/entity/cow.json", client),
            ],
        ))
        .unwrap();
    let uri = "file:///salp/test/BP/entities/cow.json";
    state.send_batch(vec![serde_json::json!({"jsonrpc":"2.0","method":"textDocument/didOpen","params":{"textDocument":{"uri":uri,"languageId":"json","version":1,"text":source}}})]).unwrap();
    let changed = source.replace("demo:old", "demo:new");
    state.send_batch(vec![serde_json::json!({"jsonrpc":"2.0","method":"textDocument/didChange","params":{"textDocument":{"uri":uri,"version":2},"contentChanges":[{"text":changed}]}})]).unwrap();
    let salp_protocol::LanguageQueryResult::SymbolReferences { page } = state
        .query(salp_protocol::LanguageQuery::SymbolReferences {
            path: "BP/entities/cow.json".into(),
            position: salp_protocol::TextPosition {
                line: 0,
                character: changed.find("demo:new").unwrap() as u32 + 2,
            },
            allow_text_fallback: false,
            offset: 0,
            limit: 100,
            expected_revision: None,
        })
        .unwrap()
    else {
        panic!("expected references")
    };
    assert_eq!(page.symbol.as_deref(), Some("demo:new"));
    assert_eq!(page.total, 2);
    assert!(page.hits.iter().any(|hit| hit.path == "RP/entity/cow.json"));
    let salp_protocol::LanguageQueryResult::ProjectRevision { revision } = state
        .query(salp_protocol::LanguageQuery::ProjectRevision)
        .unwrap()
    else {
        panic!("expected revision")
    };
    assert_eq!(page.revision, revision);
}

#[test]
fn schema_values_offer_vanilla_project_and_unsaved_materials() {
    let saved = r#"{"materials":{"version":"1.0.0","ghost:entity_alphatest":{}}}"#;
    let mut state = test_state();
    state
        .set_snapshot(test_snapshot(
            "file:///salp/test",
            &[("RP/materials/ghost.material", saved)],
        ))
        .unwrap();
    let unsaved = r#"{"materials":{"version":"1.0.0","glow:ghost":{}}}"#;
    state.send_batch(vec![serde_json::json!({"jsonrpc":"2.0","method":"textDocument/didOpen","params":{"textDocument":{"uri":"file:///salp/test/RP/materials/glow.material","languageId":"json","version":1,"text":unsaved}}})]).unwrap();
    let salp_protocol::LanguageQueryResult::SchemaValues { values } = state
        .query(salp_protocol::LanguageQuery::SchemaValues {
            reference: "bedrock/schema/general/reference/material.json".into(),
        })
        .unwrap()
    else {
        panic!("expected values")
    };
    for expected in ["entity_alphatest", "ghost", "glow"] {
        assert!(values.iter().any(|value| value == expected), "{expected}");
    }
    assert!(!values
        .iter()
        .any(|value| value == "version" || value.contains(':')));
    let mut sorted = values.clone();
    sorted.sort();
    sorted.dedup();
    assert_eq!(values, sorted);
    assert!(state
        .query(salp_protocol::LanguageQuery::SchemaValues {
            reference: String::new()
        })
        .is_err());
}

#[test]
fn materials_resolve_over_vanilla_with_unsaved_edits() {
    let saved = r#"{"materials":{"version":"1.0.0","ghost:entity_alphablend":{}}}"#;
    let mut state = test_state();
    state
        .set_snapshot(test_snapshot(
            "file:///salp/test",
            &[("RP/materials/ghost.material", saved)],
        ))
        .unwrap();
    let unsaved =
        r#"{"materials":{"version":"1.0.0","ghost:entity_alphablend":{"blendDst":"One"}}}"#;
    state.send_batch(vec![serde_json::json!({"jsonrpc":"2.0","method":"textDocument/didOpen","params":{"textDocument":{"uri":"file:///salp/test/RP/materials/ghost.material","languageId":"json","version":1,"text":unsaved}}})]).unwrap();
    let salp_protocol::LanguageQueryResult::Materials { materials } = state
        .query(salp_protocol::LanguageQuery::Materials)
        .unwrap()
    else {
        panic!("expected materials")
    };
    let find = |name: &str| {
        materials
            .iter()
            .find(|material| material.name == name)
            .unwrap()
    };
    let ghost = find("ghost");
    assert!(ghost.project);
    let additive = [
        salp_protocol::MaterialLook::Blended,
        salp_protocol::MaterialLook::Additive,
    ];
    assert!(ghost.looks.is_superset(&additive.into()));
    assert!(!find("entity_alphablend").project);
}

#[test]
fn feature_catalog_and_groups_follow_unsaved_buffers() {
    let source = r#"{"format_version":"1.21.0","minecraft:entity":{"description":{"identifier":"demo:old"}}}"#;
    let mut state = test_state();
    state
        .set_snapshot(test_snapshot(
            "file:///salp/test",
            &[("BP/entities/cow.json", source)],
        ))
        .unwrap();
    let uri = "file:///salp/test/BP/entities/cow.json";
    state.send_batch(vec![serde_json::json!({"jsonrpc":"2.0","method":"textDocument/didOpen","params":{"textDocument":{"uri":uri,"languageId":"json","version":1,"text":source}}})]).unwrap();
    let changed = source.replace("demo:old", "demo:new");
    state.send_batch(vec![serde_json::json!({"jsonrpc":"2.0","method":"textDocument/didChange","params":{"textDocument":{"uri":uri,"version":2},"contentChanges":[{"text":changed}]}})]).unwrap();
    // A buffer for a file not yet on disk joins the project too.
    let unsaved = source.replace("demo:old", "demo:unsaved");
    state.send_batch(vec![serde_json::json!({"jsonrpc":"2.0","method":"textDocument/didOpen","params":{"textDocument":{"uri":"file:///salp/test/BP/entities/pig.json","languageId":"json","version":1,"text":unsaved}}})]).unwrap();
    let salp_protocol::LanguageQueryResult::FeatureCatalog { entries } = state
        .query(salp_protocol::LanguageQuery::FeatureCatalog {
            kind: "entity".into(),
        })
        .unwrap()
    else {
        panic!("expected a catalog")
    };
    let identifiers: Vec<_> = entries
        .iter()
        .map(|entry| entry.identifier.as_str())
        .collect();
    assert_eq!(identifiers, vec!["demo:new", "demo:unsaved"]);
    let salp_protocol::LanguageQueryResult::FeatureGroups { groups } = state
        .query(salp_protocol::LanguageQuery::FeatureGroups)
        .unwrap()
    else {
        panic!("expected groups")
    };
    assert!(groups
        .iter()
        .any(|group| group.seed_identifier.as_deref() == Some("demo:new")));
    assert!(groups
        .iter()
        .any(|group| group.seed_identifier.as_deref() == Some("demo:unsaved")));
    assert!(!groups
        .iter()
        .any(|group| group.seed_identifier.as_deref() == Some("demo:old")));
}

#[tokio::test]
async fn feature_groups_exclude_dash_builds_and_gitignored_outputs() {
    let sessions = LanguageSessions::default();
    let dir = tempfile::tempdir().unwrap();
    let entity = |id: &str| {
        format!(
            r#"{{"format_version":"1.21.0","minecraft:entity":{{"description":{{"identifier":"{id}"}}}}}}"#
        )
    };
    for (path, id) in [
        ("BP/entities/source.json", "demo:source"),
        (
            "builds/dist/demo BP/entities/source.json",
            "demo:dash_build",
        ),
        ("out/BP/entities/source.json", "demo:gitignored"),
    ] {
        let path = dir.path().join(path);
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(path, entity(id)).unwrap();
    }
    fs::write(
        dir.path().join("config.json"),
        r#"{"name":"Dash","packs":{"behaviorPack":"./BP"},"compiler":{"plugins":[]}}"#,
    )
    .unwrap();
    fs::write(dir.path().join(".gitignore"), "out\n").unwrap();
    let host = NativeTempHost {
        root: dir.path().to_owned(),
        inner: MemHost::new(&[]),
    };
    let (session_id, _) = sessions
        .open_session(&host, dir.path().to_string_lossy().into_owned(), None)
        .await
        .unwrap();
    sessions.await_seed(session_id.clone()).await.unwrap();
    let salp_protocol::LanguageQueryResult::FeatureGroups { groups } = sessions
        .query(
            &host,
            session_id.clone(),
            salp_protocol::LanguageQuery::FeatureGroups,
        )
        .await
        .unwrap()
    else {
        panic!("expected groups");
    };
    let identifiers = groups
        .iter()
        .filter_map(|group| group.seed_identifier.as_deref())
        .collect::<Vec<_>>();
    assert_eq!(identifiers, ["demo:source"]);
    sessions.dispose_session(session_id).await.unwrap();
}

#[cfg(not(target_arch = "wasm32"))]
#[tokio::test]
async fn mixed_batches_apply_folder_deletions_and_structure_writes_in_order() {
    let root = "file:///salp/test";
    let path = "BP/structures/demo/root.mcstructure";
    let config = test_snapshot(root, &[]).config_source;
    let host = MemHost::new(&[("config.json", &config), (path, "bytes")]);
    let sessions = LanguageSessions::default();
    let (id, _) = sessions
        .open_session(&host, "/project".into(), Some(root.into()))
        .await
        .unwrap();
    sessions.await_seed(id.clone()).await.unwrap();
    let mut results = Vec::new();
    for reverse in [false, true] {
        let mut changes = vec![
            WorkspaceFileChangeDto {
                path: "BP/structures/demo".into(),
                source: None,
                revision: None,
            },
            WorkspaceFileChangeDto {
                path: path.into(),
                source: Some(String::new()),
                revision: None,
            },
        ];
        if reverse {
            changes.reverse();
        }
        sessions
            .apply_file_changes(&host, id.clone(), changes)
            .await
            .unwrap();
        results.push(
            sessions
                .with_analysis(&id, move |analysis| {
                    analysis.contains_project_file(&join_workspace_uri(root, path))
                })
                .await
                .unwrap(),
        );
    }
    sessions.dispose_session(id).await.unwrap();
    assert_eq!(results, [true, false]);
}

#[test]
fn editor_writes_follow_workspace_discovery() {
    let mut state = test_state();
    let ignored = [
        "target/a.json",
        "BP/.git/a.json",
        "BP/node_modules/a.json",
        "salp/.local/state.json",
    ];
    let kept = "BP/loot_tables/salp/target/a.json";
    state
        .apply_file_changes(
            ignored
                .into_iter()
                .chain([kept])
                .map(|path| WorkspaceFileChangeDto {
                    path: path.into(),
                    source: Some("{}".into()),
                    revision: None,
                })
                .collect(),
        )
        .unwrap();
    let binary = "BP/.git/a.mcstructure";
    state
        .apply_workspace_changes(vec![super::session::WorkspaceChange::Binary {
            path: binary.into(),
            bytes: Some(Arc::from([1u8])),
            revision: None,
        }])
        .unwrap();
    let analysis = state.server.analysis();
    assert!(analysis.saved_project_source(kept).is_some());
    for path in ignored.into_iter().chain([binary]) {
        assert!(
            !analysis.contains_project_file(&format!("file:///salp/test/{path}")),
            "{path}"
        );
    }
}

#[test]
fn workspace_change_batches_preserve_seed_journal_and_reject_retired_sessions() {
    let mut state = test_state();
    let changes = (0..32)
        .map(|index| WorkspaceFileChangeDto {
            path: format!("BP/scripts/{index}.ts"),
            source: Some(format!("export const value = {index};")),
            revision: None,
        })
        .collect();
    state.apply_file_changes(changes).unwrap();
    state
        .install_seed(
            test_snapshot("file:///salp/test", &[]),
            salp_lsp::Languages::default(),
            Default::default(),
            1,
        )
        .unwrap();
    let sources = state.server.typescript_sources().unwrap();
    assert_eq!(
        sources.files["BP/scripts/31.ts"].as_ref(),
        "export const value = 31;"
    );
    assert!(state
        .apply_file_changes(
            (0..257)
                .map(|_| WorkspaceFileChangeDto {
                    path: "too-many.ts".into(),
                    source: Some("export {};".into()),
                    revision: None,
                })
                .collect()
        )
        .is_err());
    state.close();
    assert!(state.apply_file_changes(Vec::new()).is_err());
}

/// A project-local `@loop` transformer that renames an entity whose
/// description holds `$loop`.
#[cfg(feature = "build")]
fn write_loop_extension(root: &std::path::Path) {
    let folder = root.join("salp/extensions/loop");
    fs::create_dir_all(&folder).unwrap();
    fs::write(
        folder.join("manifest.json"),
        r#"{"id":"loop","name":"Loop","version":"1.0.0","contributes":{"transformers":[{"name":"loop","path":"loop.js","formats":["json"],"contains":["\"$loop\""]}]}}"#,
    )
    .unwrap();
    fs::write(
        folder.join("loop.js"),
        r#"export function apply(path, content) {
            content["minecraft:entity"].description = { identifier: "demo:generated" };
            return content;
        }"#,
    )
    .unwrap();
}

/// Speculative evaluation: an unsaved edit that uses `$loop` reaches the
/// project index as the build would produce it, before anything is saved or
/// built, and nothing is written to the project.
#[cfg(feature = "build")]
#[tokio::test]
async fn unsaved_loop_output_reaches_the_index_before_save() {
    let sessions = LanguageSessions::default();
    let dir = tempfile::tempdir().expect("tempdir");
    let root = dir.path();
    fs::create_dir_all(root.join("BP/entities")).unwrap();
    fs::write(
        root.join("config.json"),
        r#"{"name":"Spec","namespace":"demo","targetVersion":"1.21.0","packs":{"behavior":"BP"},"salp":{"build":{"loaders":[{"name":"json","include":["**/*.json"],"options":{"transformers":["@loop"]}}]}}}"#,
    )
    .unwrap();
    write_loop_extension(root);
    let saved = r#"{"format_version":"1.21.0","minecraft:entity":{"description":{"identifier":"demo:saved"},"components":{}}}"#;
    fs::write(root.join("BP/entities/looped.json"), saved).unwrap();
    let host = NativeTempHost {
        root: root.to_path_buf(),
        inner: MemHost::new(&[]),
    };
    let (session_id, root_uri) = sessions
        .open_session(&host, root.to_string_lossy().into_owned(), None)
        .await
        .expect("open lsp");
    sessions.await_seed(session_id.clone()).await.expect("seed");
    let uri = join_workspace_uri(&root_uri, "BP/entities/looped.json");
    let unsaved = r#"{"format_version":"1.21.0","minecraft:entity":{"description":{"$loop":{"in":["generated"],"template":{"identifier":"demo:{{i}}"}}},"components":{}}}"#;
    let message = serde_json::json!({
        "jsonrpc": "2.0",
        "method": "textDocument/didOpen",
        "params": { "textDocument": {
            "uri": uri, "languageId": "json", "version": 1, "text": unsaved
        }}
    });
    let mut pending = sessions
        .send_batch_with_types(
            &host,
            session_id.clone(),
            vec![salp_protocol::Blob::from(
                serde_json::to_vec(&message).unwrap(),
            )],
        )
        .await
        .expect("open document")
        .pending;
    let identifiers = |analysis: &mut salp_analysis::Analysis| {
        let mut identifiers = std::collections::BTreeSet::new();
        analysis
            .project_index()
            .unwrap()
            .for_each_declared_identifier(|_, _, identifier| {
                identifiers.insert(identifier.to_owned());
            });
        identifiers
    };
    // Waiting for messages is enough to take the outputs in.
    while pending {
        let batch = sessions
            .messages(&host, session_id.clone(), MessagePoll::Wait)
            .await;
        pending = batch.expect("await messages").pending;
    }
    let found = sessions
        .with_analysis(&session_id, identifiers)
        .await
        .unwrap();
    assert!(found.contains("demo:generated"), "{found:?}");
    assert!(
        !found.contains("demo:saved"),
        "the fresh output supersedes it"
    );
    // Speculation writes nothing to the project.
    assert_eq!(
        fs::read_to_string(root.join("BP/entities/looped.json")).unwrap(),
        saved
    );
    assert!(!root.join("salp/.local/cache/speculative").exists());
    sessions.dispose_session(session_id).await.unwrap();
}

/// While typing, a missing name is reported once a build of the text in the
/// editor shows that nothing generates it, as `salp check` does.
#[cfg(feature = "build")]
#[tokio::test]
async fn unsaved_text_is_checked_against_what_its_build_generates() {
    let sessions = LanguageSessions::default();
    let dir = tempfile::tempdir().expect("tempdir");
    let root = dir.path();
    let write = |path: &str, text: &str| {
        let path = root.join(path);
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(path, text).unwrap();
    };
    write(
        "config.json",
        r#"{"name":"Spec","namespace":"demo","targetVersion":"1.21.0","packs":{"behaviorPack":"BP"},"salp":{"build":{"loaders":[{"name":"generator","include":["**/*.gen.js"]},{"name":"json","include":["**/*.json"]}]}}}"#,
    );
    let generator = |name: &str| {
        format!(
            r#"import {{ Collection }} from "@salp/generator-scripts";
const files = new Collection();
files.add("./{name}.json", {{ pools: [] }});
export default files;"#
        )
    };
    let entity = |table: &str| {
        format!(
            r#"{{"format_version":"1.21.0","minecraft:entity":{{"description":{{"identifier":"demo:goblin"}},"components":{{"minecraft:loot":{{"table":"loot_tables/{table}.json"}}}}}}}}"#
        )
    };
    write("BP/loot_tables/loot.gen.js", &generator("gems"));
    write("BP/entities/goblin.json", &entity("gems"));
    write("BP/entities/orc.json", "{}");
    let host = NativeTempHost {
        root: root.to_path_buf(),
        inner: MemHost::new(&[]),
    };
    let (session_id, root_uri) = sessions
        .open_session(&host, root.to_string_lossy().into_owned(), None)
        .await
        .expect("open lsp");
    sessions.await_seed(session_id.clone()).await.expect("seed");
    let uri = |path: &str| join_workspace_uri(&root_uri, path);
    let edit = async |path: &str, version: i32, text: String| {
        let (method, params) = if version == 1 {
            let document = serde_json::json!({
                "uri": uri(path), "languageId": path.rsplit('.').next(), "version": 1, "text": text
            });
            ("didOpen", serde_json::json!({ "textDocument": document }))
        } else {
            let params = serde_json::json!({
                "textDocument": { "uri": uri(path), "version": version },
                "contentChanges": [{ "text": text }]
            });
            ("didChange", params)
        };
        let message = serde_json::json!({
            "jsonrpc": "2.0", "method": format!("textDocument/{method}"), "params": params
        });
        let message = salp_protocol::Blob::from(serde_json::to_vec(&message).unwrap());
        sessions
            .send_batch_with_types(&host, session_id.clone(), vec![message])
            .await
            .expect("edit");
    };
    let settles = async |missing: &[&str]| {
        let mut found = Vec::new();
        for _ in 0..200 {
            let uri = uri("BP/entities/goblin.json");
            found = sessions
                .with_analysis(&session_id, move |analysis| {
                    analysis.commit_project_now();
                    let job = analysis.prepare_project_diagnostics(&uri);
                    let findings = salp_analysis::run_diagnostics(job.unwrap()).findings;
                    let quoted = |finding: &salp_analysis::Finding| {
                        // `Expected …; found "name"…` or `"name" is not defined…`.
                        let message = finding.message.rsplit("found ").next().unwrap();
                        message.split('"').nth(1).unwrap().to_owned()
                    };
                    let findings = findings.unwrap();
                    let unknown = findings
                        .iter()
                        .filter(|finding| finding.rule == "std/schema/unknown-reference");
                    unknown.map(quoted).collect::<Vec<_>>()
                })
                .await
                .unwrap();
            if found == missing {
                return;
            }
            tokio::time::sleep(std::time::Duration::from_millis(25)).await;
        }
        panic!("expected {missing:?}, found {found:?}");
    };
    let entity_path = "BP/entities/goblin.json";
    edit(entity_path, 1, entity("gmes")).await;
    settles(&["loot_tables/gmes.json"]).await;
    edit(entity_path, 2, entity("gems")).await;
    settles(&[]).await;
    // Another file that is broken for now, with and without a saved one.
    edit("BP/entities/orc.json", 1, "{".into()).await;
    edit("BP/entities/new.json", 1, "{".into()).await;
    edit(entity_path, 3, entity("gmes")).await;
    settles(&["loot_tables/gmes.json"]).await;
    edit(entity_path, 4, entity("gems")).await;
    settles(&[]).await;
    // The generator's unsaved text decides, not the saved one.
    edit("BP/loot_tables/loot.gen.js", 1, generator("coins")).await;
    settles(&["loot_tables/gems.json"]).await;
    // One that doesn't run may generate anything.
    edit(
        "BP/loot_tables/loot.gen.js",
        2,
        "export default () => {".into(),
    )
    .await;
    settles(&[]).await;
    sessions.dispose_session(session_id).await.unwrap();
}

/// A saved config change retires the speculative outputs of the old config,
/// even when the new one cannot build.
#[cfg(feature = "build")]
#[tokio::test]
async fn a_config_change_retires_speculative_outputs() {
    let sessions = LanguageSessions::default();
    let dir = tempfile::tempdir().expect("tempdir");
    let root = dir.path();
    fs::create_dir_all(root.join("BP/entities")).unwrap();
    fs::write(
        root.join("config.json"),
        r#"{"name":"Spec","namespace":"demo","targetVersion":"1.21.0","packs":{"behavior":"BP"},"salp":{"build":{"loaders":[{"name":"json","include":["**/*.json"],"options":{"transformers":["@loop"]}}]}}}"#,
    )
    .unwrap();
    write_loop_extension(root);
    let saved = r#"{"format_version":"1.21.0","minecraft:entity":{"description":{"identifier":"demo:saved"},"components":{}}}"#;
    fs::write(root.join("BP/entities/looped.json"), saved).unwrap();
    let host = NativeTempHost {
        root: root.to_path_buf(),
        inner: MemHost::new(&[]),
    };
    let (session_id, root_uri) = sessions
        .open_session(&host, root.to_string_lossy().into_owned(), None)
        .await
        .expect("open lsp");
    sessions.await_seed(session_id.clone()).await.expect("seed");
    let uri = join_workspace_uri(&root_uri, "BP/entities/looped.json");
    let unsaved = r#"{"format_version":"1.21.0","minecraft:entity":{"description":{"$loop":{"in":["generated"],"template":{"identifier":"demo:{{i}}"}}},"components":{}}}"#;
    let message = serde_json::json!({
        "jsonrpc": "2.0",
        "method": "textDocument/didOpen",
        "params": { "textDocument": {
            "uri": uri, "languageId": "json", "version": 1, "text": unsaved
        }}
    });
    sessions
        .send_batch_with_types(
            &host,
            session_id.clone(),
            vec![salp_protocol::Blob::from(
                serde_json::to_vec(&message).unwrap(),
            )],
        )
        .await
        .expect("open document");
    let identifiers = |analysis: &mut salp_analysis::Analysis| {
        analysis.commit_project_now();
        let mut identifiers = std::collections::BTreeSet::new();
        analysis
            .project_index()
            .unwrap()
            .for_each_declared_identifier(|_, _, identifier| {
                identifiers.insert(identifier.to_owned());
            });
        identifiers
    };
    let mut found = Default::default();
    for _ in 0..200 {
        found = sessions
            .with_analysis(&session_id, identifiers)
            .await
            .unwrap();
        if found.contains("demo:generated") {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(25)).await;
    }
    assert!(found.contains("demo:generated"), "{found:?}");
    // A config the speculative host cannot build with retires the outputs
    // the old config produced; the unchanged edit alone would keep them fresh.
    fs::write(
        root.join("config.json"),
        r#"{"name":"Spec","namespace":"demo","targetVersion":"1.21.0","packs":{"behavior":"BP"},"salp":{"build":{"loaders":[{"name":"missing","include":["**/*.json"]}]}}}"#,
    )
    .unwrap();
    let change = serde_json::json!({
        "jsonrpc": "2.0",
        "method": "textDocument/didChange",
        "params": {
            "textDocument": { "uri": uri, "version": 2 },
            "contentChanges": [{ "text": unsaved }]
        }
    });
    sessions
        .send_batch_with_types(
            &host,
            session_id.clone(),
            vec![salp_protocol::Blob::from(
                serde_json::to_vec(&change).unwrap(),
            )],
        )
        .await
        .expect("change document");
    for _ in 0..200 {
        found = sessions
            .with_analysis(&session_id, identifiers)
            .await
            .unwrap();
        if !found.contains("demo:generated") {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(25)).await;
    }
    assert!(!found.contains("demo:generated"), "{found:?}");
    sessions.dispose_session(session_id).await.unwrap();
}

/// Unused files change without an edit when a build finishes, so the client
/// must hear of it.
#[test]
fn a_finished_build_is_reported_once() {
    const CONFIG: &str = r#"{"name":"test","packs":{"behaviorPack":"BP"}}"#;
    let store = salp_source::ArtifactStore::new();
    let mut server = Dispatcher::try_new().unwrap();
    server.share_artifacts(Arc::clone(&store), "editor".into());
    let mut state = LspSessionState::new(server, "file:///workspace".into());
    state
        .send_batch(vec![serde_json::json!({
            "jsonrpc": "2.0", "id": 1, "method": "initialize",
            "params": {"rootUri": "file:///workspace", "capabilities": {}}
        })])
        .unwrap();
    let generator = salp_analysis::WorkspaceFileEntry {
        bytes: None,
        path: "BP/mobs.gen.ts".into(),
        source: "mobs()".into(),
    };
    state
        .server
        .set_workspace_snapshot(salp_analysis::WorkspaceSnapshot {
            root_uri: "file:///workspace".into(),
            config_source: CONFIG.into(),
            files: vec![generator],
            revision: 0,
        })
        .unwrap();
    let reported = |state: &mut LspSessionState| {
        state.server.commit_project_query_inputs();
        let batch = state.poll(false).unwrap();
        batch
            .messages
            .iter()
            .filter_map(|message| serde_json::from_slice::<serde_json::Value>(message).ok())
            .filter(|message| message["method"] == salp_lsp::BUILT_NOTIFICATION)
            .count()
    };
    assert_eq!(reported(&mut state), 0);
    let publish = |inputs: &str| {
        store.publish_outputs(
            store.begin_outputs(),
            salp_source::OutputProvenance::Development {
                config: CONFIG.into(),
                editor: None,
            },
            vec![salp_source::EffectiveOutput {
                path: "BP/loot_tables/a.json".into(),
                text: r#"{"pools":[]}"#.into(),
                authored: None,
                inputs: vec![("BP/mobs.gen.ts".into(), inputs.into())],
                global: false,
            }],
        );
    };
    publish("mobs()");
    assert_eq!(reported(&mut state), 1);
    assert_eq!(reported(&mut state), 0);
    // A build of older text settles nothing.
    publish("old()");
    assert_eq!(reported(&mut state), 0);
}

#[test]
fn superseded_seeds_still_install_languages_unless_a_newer_load_did() {
    let languages_sent = |state: &mut LspSessionState| {
        state
            .poll(false)
            .unwrap()
            .messages
            .iter()
            .map(|message| serde_json::from_slice::<Value>(message).unwrap())
            .filter(|message| message["method"] == "salp/languages")
            .count()
    };
    let mut state = test_state();
    initialize(&mut state, serde_json::json!({}));
    state
        .set_snapshot(test_snapshot("file:///salp/reloaded", &[]))
        .unwrap();
    languages_sent(&mut state);
    state
        .install_seed(
            test_snapshot("file:///salp/test", &[]),
            salp_lsp::Languages::default(),
            Default::default(),
            1,
        )
        .unwrap();
    assert_eq!(languages_sent(&mut state), 1);
    let reload = state.begin_reload().unwrap();
    state.install_reload(
        reload,
        salp_lsp::Languages::default(),
        Default::default(),
        Ok(Some(test_snapshot("file:///salp/reloaded", &[]))),
    );
    assert_eq!(languages_sent(&mut state), 1);
    state
        .install_seed(
            test_snapshot("file:///salp/test", &[]),
            salp_lsp::Languages::default(),
            Default::default(),
            1,
        )
        .unwrap();
    assert_eq!(languages_sent(&mut state), 0);
}

fn language_manifest(id: &str) -> String {
    serde_json::json!({
        "id": id, "name": id, "version": "1.0.0",
        "contributes": {
            "languages": [{ "id": id, "extensions": [format!(".{id}")], "path": "missing.wasm" }]
        }
    })
    .to_string()
}

async fn reload_fixture(id: &str) -> (salp_lsp::Languages, salp_workspace::ExtensionFiles) {
    let path = format!("salp/extensions/{id}/manifest.json");
    let manifest = language_manifest(id);
    let fs = salp_fs::MemFs::with_files([(path, manifest.as_bytes())]);
    let manifests = salp_workspace::ExtensionManifests::load(&fs).await;
    let languages = salp_lsp::Languages::load_captured(&fs, &manifests, &mut |_| {}).await;
    (languages, manifests.files)
}

#[test]
fn listing_another_extension_reloads_the_project() {
    let mut state = test_state();
    let config = |extensions: &str| {
        format!(r#"{{"name":"t","packs":{{}},"salp":{{"extensions":{extensions}}}}}"#)
    };
    let mut snapshot = test_snapshot("file:///salp/test", &[]);
    snapshot.config_source = config(r#"{"yaml":"1.0.0"}"#);
    state.set_snapshot(snapshot).unwrap();
    let mut reloads = |path: &str, source: String| {
        state.needs_reload(&salp_protocol::WorkspaceFileChange {
            path: path.into(),
            source: Some(source),
            revision: None,
        })
    };
    assert!(!reloads("config.json", config(r#"{ "yaml": "1.0.0" }"#)));
    assert!(reloads("config.json", config(r#"{"yaml":"2.0.0"}"#)));
    assert!(reloads("config.json", config("{}")));
}

#[test]
fn changed_manifests_capture_the_project_again() {
    let mut state = test_state();
    let own = "salp/extensions/own/manifest.json";
    state
        .set_snapshot(test_snapshot("file:///salp/test", &[(own, "{}")]))
        .unwrap();
    let mut captures = |path: &str, source: Option<&str>| {
        state.extension_files = Some(Default::default());
        let reload = state.needs_reload(&salp_protocol::WorkspaceFileChange {
            path: path.into(),
            source: source.map(str::to_owned),
            revision: None,
        });
        reload && state.extension_files.is_none()
    };
    // The app reports installs like this.
    assert!(captures("salp/.local/extensions/a/manifest.json", None));
    // A copy in the project replaces an installed one, and the reverse.
    assert!(captures("salp/extensions/new/manifest.json", Some("{}")));
    assert!(captures(own, None));
    assert!(!captures(own, Some("{ }")));
}

#[test]
fn installs_count_as_changes_of_extensions() {
    use crate::lsp_sessions::is_extension_path;
    for path in [
        "salp/extensions/a/manifest.json",
        "/salp/.local/extensions/a/manifest.json",
    ] {
        assert!(is_extension_path(path), "{path}");
    }
    assert!(!is_extension_path("salp/.local/cache/a"));
}

#[tokio::test]
async fn extension_reload_keeps_newer_languages_and_membership() {
    let mut state = test_state();
    initialize(
        &mut state,
        serde_json::json!({"window": {"workDoneProgress": true}}),
    );
    let old = state.begin_reload().unwrap();
    let new = state.begin_reload().unwrap();
    let (new_languages, new_files) = reload_fixture("new").await;
    *new.compiling.lock().unwrap() = Some("new".into());
    state.install_reload(
        new,
        new_languages,
        new_files.clone(),
        Ok(Some(test_snapshot(
            "file:///salp/test",
            &[("BP/file.new", "new")],
        ))),
    );
    let (old_languages, old_suffixes) = reload_fixture("old").await;
    state.install_reload(
        old,
        old_languages,
        old_suffixes,
        Ok(Some(test_snapshot(
            "file:///salp/test",
            &[("BP/file.old", "old")],
        ))),
    );
    let batch = state.poll(false).unwrap();
    let progress = progress_values(&batch.messages);
    assert!(progress.iter().any(|item| item["kind"] == "end"));
    assert!(!state.reloading());
    let analysis = state.server.analysis();
    let errors = analysis.languages().errors();
    assert_eq!(errors.len(), 1);
    assert!(errors[0].contains("salp/extensions/new/"), "{errors:?}");
    assert!(analysis.saved_project_source("BP/file.new").is_some());
    assert!(analysis.saved_project_source("BP/file.old").is_none());
    assert_eq!(state.begin_reload().unwrap().files, Some(new_files));
}

#[tokio::test]
async fn extension_reload_replays_live_edits_and_supersedes_the_seed() {
    use camino::Utf8Path;

    let mut state = test_state();
    let sources = Arc::new(salp_workspace::WorkspaceSources::default());
    state
        .files
        .bind_sources(Arc::clone(&sources), "editor".to_owned());
    let change = |state: &mut LspSessionState, path: &str, text: &str| {
        state
            .apply_file_change(salp_protocol::WorkspaceFileChange {
                path: path.into(),
                source: Some(text.into()),
                revision: None,
            })
            .unwrap();
    };
    change(&mut state, "BP/seed.mcfunction", "say before reload");
    let reload = state.begin_reload().unwrap();
    change(&mut state, "BP/live.mcfunction", "say during reload");
    let (languages, extension_files) = reload_fixture("new").await;
    state.install_reload(
        reload,
        languages,
        extension_files,
        Ok(Some(test_snapshot(
            "file:///salp/test",
            &[("BP/live.mcfunction", "say stale")],
        ))),
    );
    state
        .install_seed(
            test_snapshot("file:///salp/test", &[]),
            salp_lsp::Languages::default(),
            Default::default(),
            1,
        )
        .unwrap();
    assert!(!state.seed.is_collecting());
    let analysis = state.server.analysis();
    let saved = sources.snapshot(None);
    for (path, expected) in [
        ("BP/seed.mcfunction", "say before reload"),
        ("BP/live.mcfunction", "say during reload"),
    ] {
        assert_eq!(
            analysis.saved_project_source(path).as_deref(),
            Some(expected)
        );
        assert_eq!(saved.source(Utf8Path::new(path)), Some(expected));
    }
}

#[test]
fn extension_reload_completion_after_close_only_settles_the_job() {
    let mut state = test_state();
    let reload = state.begin_reload().unwrap();
    state.close();
    state.install_reload(
        reload,
        salp_lsp::Languages::default(),
        Default::default(),
        Ok(Some(test_snapshot("file:///closed", &[]))),
    );
    assert!(!state.reloading());
    assert_eq!(state.files.root_uri, "file:///salp/test");
}

#[tokio::test]
async fn extension_reload_keeps_host_snapshot_and_installs_languages() {
    let mut state = test_state();
    let reload = state.begin_reload().unwrap();
    state
        .set_snapshot(test_snapshot(
            "file:///salp/test",
            &[("BP/functions/host.mcfunction", "say host")],
        ))
        .unwrap();
    let (languages, extension_files) = reload_fixture("new").await;
    state.install_reload(
        reload,
        languages,
        extension_files,
        Ok(Some(test_snapshot(
            "file:///salp/test",
            &[("BP/functions/old.mcfunction", "say old")],
        ))),
    );
    let analysis = state.server.analysis();
    assert_eq!(analysis.languages().errors().len(), 1);
    assert!(analysis
        .saved_project_source("BP/functions/host.mcfunction")
        .is_some());
    assert!(analysis
        .saved_project_source("BP/functions/old.mcfunction")
        .is_none());
    assert!(!state.reloading());
    assert!(state.begin_reload().unwrap().files.is_none());
}

#[test]
fn retry_waits_for_older_reloads_and_survives_a_failed_worker_start() {
    let mut state = test_state();
    let older = state.begin_reload().unwrap();
    let latest = state.begin_reload().unwrap();
    state.install_reload(
        latest,
        salp_lsp::Languages::default(),
        Default::default(),
        Err(salp_lsp::WorkspaceError::File {
            path: "BP/broken.json".into(),
            message: "invalid text".into(),
        }),
    );
    assert!(!state.should_retry_reload("BP/broken.json"));
    state.install_reload(
        older,
        salp_lsp::Languages::default(),
        Default::default(),
        Ok(Some(test_snapshot("file:///stale", &[]))),
    );
    assert_eq!(state.files.root_uri, "file:///salp/test");
    assert!(state.should_retry_reload("BP/broken.json"));
    let _failed = state.begin_reload().unwrap();
    state.finish_reload();
    assert!(state.should_retry_reload("BP/broken.json"));
}

#[test]
fn extension_reload_retries_a_file_failure_when_its_inputs_change() {
    let mut state = test_state();
    let reload = state.begin_reload().unwrap();
    state.install_reload(
        reload,
        salp_lsp::Languages::default(),
        Default::default(),
        Err(salp_lsp::WorkspaceError::File {
            path: "BP/invalid.json".into(),
            message: "source is not valid UTF-8".into(),
        }),
    );
    assert!(!state.should_retry_reload("BP/other.json"));
    assert!(state.should_retry_reload(r"/BP\invalid.json"));
    assert!(state.should_retry_reload("config.json"));

    let reload = state.begin_reload().unwrap();
    assert!(!state.should_retry_reload("BP/invalid.json"));
    state.install_reload(
        reload,
        salp_lsp::Languages::default(),
        Default::default(),
        Ok(Some(test_snapshot("file:///salp/test", &[]))),
    );
    assert!(!state.should_retry_reload("BP/invalid.json"));
}

#[tokio::test]
async fn a_new_loader_brings_in_the_files_it_reads() {
    let config = r#"{"name":"test","packs":{"behaviorPack":"BP"}}"#;
    let host = MemHost::new(&[("config.json", config), ("BP/items/ruby.gem", "ruby")]);
    let sessions = LanguageSessions::default();
    let (id, _) = sessions
        .open_session(&host, "/project".into(), None)
        .await
        .unwrap();
    sessions.await_seed(id.clone()).await.unwrap();
    let config = r#"{"name":"test","packs":{"behaviorPack":"BP"},"salp":{"build":{"loaders":[{"name":"gem","include":["BP/**/*.gem"]}]}}}"#;
    let fs = crate::host::ProjectAdmit::admit_project(&host, "/project")
        .unwrap()
        .source_fs;
    fs.write(camino::Utf8Path::new("config.json"), config.as_bytes())
        .await
        .unwrap();
    sessions
        .apply_file_changes(
            &host,
            id.clone(),
            vec![WorkspaceFileChangeDto {
                path: "config.json".into(),
                source: Some(config.into()),
                revision: None,
            }],
        )
        .await
        .unwrap();
    tokio::time::timeout(Duration::from_secs(5), async {
        while !sessions
            .with_analysis(&id, |analysis| {
                analysis.saved_project_source("BP/items/ruby.gem").is_some()
            })
            .await
            .unwrap()
        {
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
    })
    .await
    .unwrap();
}

#[tokio::test]
async fn extension_reload_reports_failed_recapture_and_retries_after_config_repair() {
    use crate::host::ProjectAdmit;
    use camino::Utf8Path;

    let root = "/project";
    let config = r#"{"name":"test","packs":{"behavior":"BP"}}"#;
    let host = MemHost::new(&[
        ("config.json", config),
        ("BP/ideas.notes", "read after reload"),
    ]);
    let sessions = LanguageSessions::default();
    let (id, _) = sessions
        .open_session(&host, root.into(), None)
        .await
        .unwrap();
    sessions.await_seed(id.clone()).await.unwrap();
    assert!(!sessions
        .with_analysis(&id, |analysis| {
            analysis.saved_project_source("BP/ideas.notes").is_some()
        })
        .await
        .unwrap());

    let path = "salp/extensions/notes/manifest.json";
    let manifest = language_manifest("notes");
    let fs = host.admit_project(root).unwrap().source_fs;
    let config_path = Utf8Path::new("config.json");
    fs.write(config_path, b"{").await.unwrap();
    fs.create_dir_all(Utf8Path::new("salp/extensions/notes"))
        .await
        .unwrap();
    fs.write(Utf8Path::new(path), manifest.as_bytes())
        .await
        .unwrap();
    sessions
        .apply_file_changes(
            &host,
            id.clone(),
            vec![WorkspaceFileChangeDto {
                path: path.into(),
                source: Some(manifest),
                revision: None,
            }],
        )
        .await
        .unwrap();

    tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            let batch = sessions
                .messages(&host, id.clone(), MessagePoll::Once { force: false })
                .await
                .unwrap();
            if batch.messages.iter().any(|message| {
                let message: Value = serde_json::from_slice(message).unwrap();
                message["method"] == "window/logMessage"
                    && message["params"]["message"]
                        .as_str()
                        .is_some_and(|message| {
                            message.contains("Extension language reload could not refresh")
                        })
            }) {
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("failed recapture was not reported");
    assert!(sessions
        .with_analysis(&id, |analysis| {
            analysis.languages().errors().is_empty()
                && analysis.saved_project_source("BP/ideas.notes").is_none()
        })
        .await
        .unwrap());
    let unrelated = WorkspaceFileChangeDto {
        path: "BP/unrelated.mcfunction".into(),
        source: Some("say unrelated".into()),
        revision: None,
    };
    let batch = sessions
        .apply_file_changes(&host, id.clone(), vec![unrelated.clone()])
        .await
        .unwrap();
    assert!(!batch.pending, "unrelated file change restarted the reload");
    let batch = sessions
        .apply_file_changes(&host, id.clone(), vec![unrelated])
        .await
        .unwrap();
    assert!(!batch.pending, "unrelated file batch restarted the reload");

    fs.write(config_path, config.as_bytes()).await.unwrap();
    let batch = sessions
        .apply_file_changes(
            &host,
            id.clone(),
            vec![WorkspaceFileChangeDto {
                path: config_path.to_string(),
                source: Some(config.to_owned()),
                revision: None,
            }],
        )
        .await
        .unwrap();
    assert!(
        batch.pending,
        "repairing the config did not restart the reload"
    );

    tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            if sessions
                .with_analysis(&id, |analysis| {
                    analysis.saved_project_source("BP/ideas.notes").as_deref()
                        == Some("read after reload")
                        && analysis.languages().errors().len() == 1
                })
                .await
                .unwrap()
            {
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("extension reload did not install the newly captured file");
    sessions.dispose_session(id).await.unwrap();
}

#[tokio::test]
async fn jigsaw_previews_assemble_from_the_session_index_and_follow_structure_changes() {
    use salp_bedrock_formats::{McStructureBlock, McStructureDocument, McStructureSize};
    let template = |width: u32| {
        let mut document = McStructureDocument::create(
            McStructureSize {
                x: width,
                y: 1,
                z: 1,
            },
            McStructureBlock::air(),
        )
        .unwrap();
        let stone = McStructureBlock {
            name: "minecraft:stone".into(),
            states: Default::default(),
            version: 18168865,
        };
        document.set_block(0, 0, 0, stone).unwrap();
        document.to_bytes().unwrap()
    };
    let sessions = LanguageSessions::default();
    let dir = tempfile::tempdir().unwrap();
    for folder in [
        "BP/worldgen/structures",
        "BP/worldgen/template_pools",
        "BP/structures/demo",
    ] {
        fs::create_dir_all(dir.path().join(folder)).unwrap();
    }
    fs::write(
        dir.path().join("config.json"),
        r#"{"name":"Jigsaw","packs":{"behaviorPack":"BP"}}"#,
    )
    .unwrap();
    fs::write(
        dir.path().join("BP/worldgen/structures/root.json"),
        r#"{"format_version":"1.21.20","minecraft:jigsaw":{"description":{"identifier":"demo:root"},"start_pool":"demo:start","max_depth":1}}"#,
    )
    .unwrap();
    fs::write(
        dir.path().join("BP/worldgen/template_pools/start.json"),
        r#"{"format_version":"1.21.20","minecraft:template_pool":{"description":{"identifier":"demo:start"},"elements":[{"element":{"element_type":"minecraft:single_pool_element","location":"demo/root"},"weight":1}]}}"#,
    )
    .unwrap();
    let structure = dir.path().join("BP/structures/demo/root.mcstructure");
    fs::write(&structure, template(1)).unwrap();
    let host = NativeTempHost {
        root: dir.path().to_owned(),
        inner: MemHost::new(&[]),
    };
    let (session_id, _) = sessions
        .open_session(&host, dir.path().to_string_lossy().into_owned(), None)
        .await
        .unwrap();
    sessions.await_seed(session_id.clone()).await.unwrap();
    let preview = |session_id: String| {
        let sessions = &sessions;
        async move {
            let sources = sessions
                .jigsaw_preview_sources(&session_id, "BP/worldgen/structures/root.json")
                .await
                .unwrap();
            assert_eq!(
                sources.related_paths,
                [
                    "BP/structures/demo/root.mcstructure",
                    "BP/worldgen/structures/root.json",
                    "BP/worldgen/template_pools/start.json",
                ]
            );
            sources
                .assemble("BP/worldgen/structures/root.json", 0, None)
                .unwrap()
        }
    };
    let result = preview(session_id.clone()).await;
    assert_eq!(result.error, None);
    assert_eq!(result.piece_count, 1);
    assert_eq!(result.preview.size, McStructureSize { x: 1, y: 1, z: 1 });

    // The IDE reports a saved structure without its bytes; the session
    // reads them, and the next preview assembles the new template.
    fs::write(&structure, template(3)).unwrap();
    sessions
        .apply_file_changes(
            &host,
            session_id.clone(),
            vec![WorkspaceFileChangeDto {
                path: "BP/structures/demo/root.mcstructure".into(),
                source: Some(String::new()),
                revision: Some(1),
            }],
        )
        .await
        .unwrap();
    let result = preview(session_id.clone()).await;
    assert_eq!(result.preview.size, McStructureSize { x: 3, y: 1, z: 1 });
    sessions.dispose_session(session_id).await.unwrap();
}

/// A session can hold text of its own that equals what the root holds: when
/// another editor overtakes its read of a file, and for files that are read as
/// copies. The next start uses its findings all the same.
mod startup_snapshots {
    use super::*;
    use crate::host::{AdmittedProject, Host, HostConfig, HostFs, ProjectAdmit, WorkerTask};
    use camino::Utf8Path;
    use salp_fs::{FsFuture, ProjectFs};
    use std::sync::Mutex;
    use tokio::sync::Notify;

    const CONFIG: &str =
        r#"{"name":"Two","namespace":"demo","targetVersion":"1.21.0","packs":{"behavior":"BP"}}"#;
    /// The capture reads 32 files at a time and in order, so it only starts on
    /// `LAST` once it has the text of `FIRST`.
    const FILES: usize = 33;
    const FIRST: &str = "BP/functions/f00.mcfunction";
    const LAST: &str = "BP/functions/f32.mcfunction";

    /// Holds one read of a file until the test lets it go.
    struct Gate {
        path: &'static str,
        nth: usize,
        reached: Notify,
        open: Notify,
    }

    impl Gate {
        fn new(path: &'static str, nth: usize) -> Self {
            Self {
                path,
                nth,
                reached: Notify::new(),
                open: Notify::new(),
            }
        }

        async fn reached(&self) {
            tokio::time::timeout(Duration::from_secs(10), self.reached.notified())
                .await
                .unwrap_or_else(|_| panic!("read {} of {}", self.nth, self.path));
        }
    }

    struct GatedFs {
        inner: salp_fs::NativeFs,
        gates: Vec<Gate>,
        reads: Mutex<Vec<String>>,
    }

    impl ProjectFs for GatedFs {
        salp_fs::delegate_project_fs!(inner; write, metadata, remove_file, create_dir_all, remove_dir_all, exists, is_dir, read_dir);

        /// So that a snapshot appears once it is complete.
        fn rename<'a>(&'a self, from: &'a Utf8Path, to: &'a Utf8Path) -> FsFuture<'a, ()> {
            self.inner.rename(from, to)
        }

        fn read<'a>(&'a self, path: &'a Utf8Path) -> FsFuture<'a, Vec<u8>> {
            Box::pin(async move {
                let nth = {
                    let mut reads = self.reads.lock().unwrap();
                    reads.push(path.to_string());
                    reads.iter().filter(|read| *read == path.as_str()).count()
                };
                let mut gates = self.gates.iter();
                if let Some(gate) = gates.find(|gate| gate.path == path && gate.nth == nth) {
                    gate.reached.notify_one();
                    gate.open.notified().await;
                }
                self.inner.read(path).await
            })
        }
    }

    struct GatedHost {
        inner: MemHost,
        fs: Arc<GatedFs>,
    }

    impl GatedHost {
        /// How often findings were saved for the next start.
        fn saves(&self) -> usize {
            self.inner.workers_started("salp-lsp-snapshot-save")
        }
    }

    impl ProjectAdmit for GatedHost {
        fn admit_project(&self, root: &str) -> Result<AdmittedProject, HostError> {
            Ok(AdmittedProject::retained(root, self.fs.clone(), root))
        }
    }

    impl HostFs for GatedHost {}

    impl Host for GatedHost {
        fn now_millis(&self) -> u64 {
            self.inner.now_millis()
        }

        fn spawn_worker(&self, name: &str, task: WorkerTask) -> Result<(), HostError> {
            self.inner.spawn_worker(name, task)
        }

        fn config(&self) -> &HostConfig {
            self.inner.config()
        }

        fn emit(&self, _: salp_protocol::Event) {}
    }

    /// A project of `files` functions, with `gates` on its reads.
    fn project(files: usize, gates: Vec<Gate>) -> (tempfile::TempDir, GatedHost) {
        let dir = tempfile::tempdir().unwrap();
        fs::create_dir_all(dir.path().join("BP/functions")).unwrap();
        fs::write(dir.path().join("config.json"), CONFIG).unwrap();
        for index in 0..files {
            let path = format!("BP/functions/f{index:02}.mcfunction");
            fs::write(dir.path().join(path), format!("say {index}")).unwrap();
        }
        let host = GatedHost {
            inner: MemHost::new(&[]),
            fs: Arc::new(GatedFs {
                inner: salp_fs::NativeFs::new(dir.path()),
                gates,
                reads: Mutex::default(),
            }),
        };
        (dir, host)
    }

    #[tokio::test]
    async fn the_next_start_uses_the_findings_of_an_overtaken_session() {
        let gates = vec![Gate::new(FIRST, 1), Gate::new(FIRST, 2), Gate::new(LAST, 1)];
        let (dir, host) = project(FILES, gates);
        let [slow_first, fast_first, slow_last] = &host.fs.gates[..] else {
            unreachable!()
        };
        let sessions = LanguageSessions::default();
        let open = || sessions.open_session(&host, String::new(), None);

        let (slow, _) = open().await.unwrap();
        slow_first.reached().await;
        let (fast, _) = open().await.unwrap();
        fast_first.reached().await;
        assert!(
            !host
                .fs
                .reads
                .lock()
                .unwrap()
                .iter()
                .any(|path| path == LAST),
            "the capture reads more files at a time: raise FILES and LAST"
        );
        // The slow session gets the text of a read the other one replaced.
        slow_first.open.notify_one();
        slow_last.reached().await;
        // Only then does the root hold that text, from the fast session.
        fast_first.open.notify_one();
        sessions.await_seed(fast.clone()).await.unwrap();
        slow_last.open.notify_one();
        sessions.await_seed(slow.clone()).await.unwrap();

        // Nobody asks the fast session for messages, so it saves nothing.
        check_project(&sessions, &host, &slow).await;
        sessions.dispose_session(slow).await.unwrap();
        sessions.dispose_session(fast).await.unwrap();
        assert_next_start_checks_nothing(&host, dir.path()).await;
    }

    /// Scripts and configuration outside the packs are read as copies, not as
    /// the text the root holds.
    #[tokio::test]
    async fn the_next_start_uses_the_findings_of_a_project_with_files_outside_its_packs() {
        let (dir, host) = project(1, Vec::new());
        fs::write(dir.path().join("package.json"), "{}").unwrap();
        start(&host).await;
        assert_next_start_checks_nothing(&host, dir.path()).await;
    }

    #[tokio::test]
    async fn the_next_start_rechecks_a_saved_edit_with_unchanged_stamps() {
        let (dir, host) = project(1, Vec::new());
        start(&host).await;
        assert_next_start_checks_nothing(&host, dir.path()).await;

        let path = dir.path().join(FIRST);
        let before = path.metadata().unwrap();
        fs::write(&path, "bogus").unwrap();
        fs::File::options()
            .write(true)
            .open(&path)
            .unwrap()
            .set_modified(before.modified().unwrap())
            .unwrap();
        let after = path.metadata().unwrap();
        assert_eq!(before.len(), after.len());
        assert_eq!(before.modified().unwrap(), after.modified().unwrap());
        start(&host).await;
        assert_eq!(host.saves(), 2, "the changed file needs fresh diagnostics");
    }

    /// The smallest guest that loads. Those of other `builds` do the same.
    fn language_guest(build: u8) -> Vec<u8> {
        let mut guest = b"\0asm\x01\0\0\0".to_vec();
        let mut section = |id: u8, content: &[u8]| {
            guest.extend([id, content.len() as u8]);
            guest.extend(content);
        };
        // `() -> i32`, `(i32) -> i32` and `(i32, i32, i32) -> i32`.
        section(
            1,
            b"\x03\x60\0\x01\x7f\x60\x01\x7f\x01\x7f\x60\x03\x7f\x7f\x7f\x01\x7f",
        );
        section(3, b"\x03\0\x01\x02");
        section(5, b"\x01\0\x01");
        section(
            7,
            b"\x04\x06memory\x02\0\x10salp_abi_version\0\0\x0asalp_alloc\0\x01\x09salp_call\0\x02",
        );
        // Each returns a number: the first the ABI version.
        section(
            10,
            b"\x03\x04\0\x41\x06\x0b\x04\0\x41\0\x0b\x04\0\x41\0\x0b",
        );
        // A custom section, which nothing reads.
        section(0, &[1, b'n', build]);
        guest
    }

    /// A manifest names its guest, but does not change when that is rebuilt.
    #[tokio::test]
    async fn the_next_start_checks_the_project_again_after_a_language_guest_changed() {
        let (dir, host) = project(1, Vec::new());
        let extension = dir.path().join("salp/extensions/demo");
        fs::create_dir_all(&extension).unwrap();
        fs::write(extension.join("manifest.json"), language_manifest("demo")).unwrap();
        // `language_manifest` calls its guest this.
        let guest = extension.join("missing.wasm");
        fs::write(&guest, language_guest(b'a')).unwrap();
        start(&host).await;
        assert_next_start_checks_nothing(&host, dir.path()).await;
        // Of the same size and time, so that only its bytes tell them apart.
        let built = guest.metadata().unwrap().modified().unwrap();
        fs::write(&guest, language_guest(b'b')).unwrap();
        let file = fs::File::options().write(true).open(&guest).unwrap();
        file.set_modified(built).unwrap();
        start(&host).await;
        assert_eq!(host.saves(), 2, "the project is checked again");
    }

    /// Open the project, check all of it and close it again.
    async fn start(host: &GatedHost) {
        let sessions = LanguageSessions::default();
        let (id, _) = sessions
            .open_session(host, String::new(), None)
            .await
            .unwrap();
        sessions.await_seed(id.clone()).await.unwrap();
        check_project(&sessions, host, &id).await;
        sessions.dispose_session(id).await.unwrap();
    }

    /// Turn on the checks of the whole project in `id` and wait for them.
    async fn check_project(sessions: &LanguageSessions, host: &GatedHost, id: &str) {
        let initialize = serde_json::json!({
            "jsonrpc": "2.0", "id": 1, "method": "initialize",
            "params": {
                "capabilities": {},
                "initializationOptions": { "workspaceDiagnostics": true }
            }
        });
        sessions
            .send_batch(id.to_owned(), vec![initialize])
            .await
            .unwrap();
        tokio::time::timeout(Duration::from_secs(30), async {
            while sessions
                .messages(host, id.to_owned(), MessagePoll::Wait)
                .await
                .unwrap()
                .pending
            {}
        })
        .await
        .expect("the checks finish");
    }

    /// The findings were saved once, and a new session starts from them: one
    /// that checks the project itself would save its own.
    async fn assert_next_start_checks_nothing(host: &GatedHost, root: &std::path::Path) {
        assert_eq!(host.saves(), 1, "the findings are saved");
        let snapshot = root.join("salp/.local/cache/db/lsp_snapshot.bin");
        tokio::time::timeout(Duration::from_secs(10), async {
            while !snapshot.exists() {
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
        })
        .await
        .expect("the snapshot is written");
        start(host).await;
        assert_eq!(host.saves(), 1, "the next start uses them");
    }
}

#[test]
fn folded_root_session_prefers_the_active_buffer() {
    check_active_buffer(false);
}

#[test]
fn folded_root_reinstall_keeps_the_active_buffer() {
    check_active_buffer(true);
}

fn check_active_buffer(reinstall: bool) {
    let (mut state, sources) = folded_session("file:///work/Pack/BP/scripts/main.ts");
    let uri = "file:///Work/Pack/BP/scripts/main.ts";
    state.send_batch(vec![serde_json::json!({
        "jsonrpc":"2.0","method":"textDocument/didOpen",
        "params":{"textDocument":{"uri":uri,"languageId":"typescript","version":1,"text":"const latest = true;"}}
    })]).unwrap();
    if reinstall {
        state
            .set_snapshot(test_snapshot(
                "file:///Work/Pack",
                &[("BP/scripts/main.ts", "export {};")],
            ))
            .unwrap();
    }
    assert_eq!(
        sources
            .snapshot(Some("editor"))
            .source(camino::Utf8Path::new("BP/scripts/main.ts")),
        Some("const latest = true;")
    );
}

#[test]
fn folded_root_closing_an_alias_invalidates_imports() {
    let uri = "file:///Work/Pack/BP/scripts/Main.ts";
    let (mut state, _) = folded_session(uri);
    state.send_batch(vec![serde_json::json!({
        "jsonrpc":"2.0","method":"textDocument/didChange",
        "params":{"textDocument":{"uri":uri,"version":2},"contentChanges":[{"text":"import 'lodash';"}]}
    })]).unwrap();
    let (generation, sources) = state.types.capture_for_test(&mut state.server).unwrap();
    assert!(sources.files["BP/scripts/main.ts"].contains("lodash"));
    state
        .send_batch(vec![serde_json::json!({
            "jsonrpc":"2.0","method":"textDocument/didClose","params":{"textDocument":{"uri":uri}}
        })])
        .unwrap();
    assert!(state.types.check_script_imports(&mut state.server));
    assert_ne!(generation, state.types.generation);
}

#[test]
fn folded_root_save_cannot_replay_over_a_newer_watcher_event() {
    check_folded_save(Some("const newest = true;"));
}

#[test]
fn folded_root_seed_uses_the_saved_text_once() {
    check_folded_save(None);
}

fn check_folded_save(watcher: Option<&str>) {
    let root = "file:///Work/Pack";
    let path = "BP/scripts/main.ts";
    let mut state = LspSessionState::new(Dispatcher::try_new().unwrap(), root.into());
    state.server.set_case_insensitive_paths(true);
    let shared = Arc::new(salp_workspace::WorkspaceSources::default());
    state
        .files
        .bind_sources(Arc::clone(&shared), "editor".into());
    let uri = "file:///work/Pack/BP/scripts/Main.ts";
    state.send_batch(vec![
        serde_json::json!({"jsonrpc":"2.0","method":"textDocument/didOpen",
            "params":{"textDocument":{"uri":uri,"languageId":"typescript","version":1,"text":"const draft = true;"}}}),
        serde_json::json!({"jsonrpc":"2.0","method":"textDocument/didSave","params":{"textDocument":{"uri":uri},"text":"const saved = true;"}}),
        serde_json::json!({"jsonrpc":"2.0","method":"textDocument/didClose","params":{"textDocument":{"uri":uri}}})
    ]).unwrap();
    if let Some(text) = watcher {
        state
            .apply_file_change(salp_protocol::WorkspaceFileChange {
                path: path.into(),
                source: Some(text.into()),
                revision: None,
            })
            .unwrap();
    }
    state
        .install_seed(
            test_snapshot(root, &[(path, "export {};")]),
            salp_lsp::Languages::default(),
            Default::default(),
            1,
        )
        .unwrap();
    let sources = state.server.typescript_sources().unwrap();
    assert_eq!(
        sources.files[path].as_ref(),
        watcher.unwrap_or("const saved = true;")
    );
    assert!(!sources.files.contains_key("BP/scripts/Main.ts"));
    assert_eq!(
        shared.saved_text(camino::Utf8Path::new(path)).as_deref(),
        sources.files.get(path).map(|text| &**text)
    );
    assert!(shared
        .saved_text(camino::Utf8Path::new("BP/scripts/Main.ts"))
        .is_none());
}

#[test]
fn folded_root_deleting_the_old_spelling_keeps_a_new_save() {
    let root = "file:///Work/Pack";
    let old = "BP/scripts/main.ts";
    let new = "BP/scripts/Main.ts";
    let mut state = LspSessionState::new(Dispatcher::try_new().unwrap(), root.into());
    state.server.set_case_insensitive_paths(true);
    let uri = "file:///work/Pack/BP/scripts/Main.ts";
    state
        .apply_file_change(salp_protocol::WorkspaceFileChange {
            path: new.into(),
            source: Some("export {};".into()),
            revision: None,
        })
        .unwrap();
    state.send_batch(vec![
        serde_json::json!({"jsonrpc":"2.0","method":"textDocument/didOpen",
            "params":{"textDocument":{"uri":uri,"languageId":"typescript","version":1,"text":"const saved = true;"}}}),
        serde_json::json!({"jsonrpc":"2.0","method":"textDocument/didSave","params":{"textDocument":{"uri":uri}}}),
        serde_json::json!({"jsonrpc":"2.0","method":"textDocument/didClose","params":{"textDocument":{"uri":uri}}})
    ]).unwrap();
    state
        .apply_file_change(salp_protocol::WorkspaceFileChange {
            path: old.into(),
            source: None,
            revision: None,
        })
        .unwrap();
    state
        .install_seed(
            test_snapshot(root, &[(old, "export {};")]),
            salp_lsp::Languages::default(),
            Default::default(),
            1,
        )
        .unwrap();
    let sources = state.server.typescript_sources().unwrap();
    assert_eq!(sources.files[new].as_ref(), "const saved = true;");
    assert!(!sources.files.contains_key(old));
}

#[test]
fn rejected_notifications_leave_the_batch_without_edits() {
    use serde_json::json;
    let mut state = test_state();
    let uri = "file:///salp/test/BP/main.ts";
    state.send_batch(vec![json!({"method":"textDocument/didOpen","params":{"textDocument":{"uri":uri,"languageId":"typescript","version":2,"text":"original"}}})]).unwrap();
    let (_,edited) = state.send_editor_batch(vec![
        json!({"method":"textDocument/didChange","params":{"textDocument":{"uri":uri,"version":1},"contentChanges":[{"text":"stale"}]}}),
        json!({"method":"textDocument/didSave","params":{"textDocument":{"uri":uri},"text":3}}),
        json!({"method":"textDocument/didClose","params":{"textDocument":{"uri":"file:///other"}}}),
    ].into_iter().map(salp_lsp::EditorMessage::Rpc).collect()).unwrap();
    assert!(!edited);
    assert_eq!(
        state
            .server
            .analysis()
            .document_revision(uri)
            .unwrap()
            .as_ref(),
        "original"
    );
}

#[test]
fn rejected_save_does_not_replace_the_seed_or_the_saved_source() {
    use serde_json::json;
    let root = "file:///salp/test";
    let path = "BP/scripts/main.ts";
    let uri = format!("{root}/{path}");
    let mut state = LspSessionState::new(Dispatcher::try_new().unwrap(), root.into());
    let sources = Arc::new(salp_workspace::WorkspaceSources::default());
    state
        .files
        .bind_sources(Arc::clone(&sources), "editor".into());
    state.send_batch(vec![
        json!({"method":"textDocument/didOpen","params":{"textDocument":{"uri":uri,"languageId":"typescript","version":1,"text":"export {};"}}}),
        json!({"method":"textDocument/didChange","params":{"textDocument":{"uri":uri,"version":2},"contentChanges":[{"text":"draft"}]}}),
        json!({"method":"textDocument/didSave","params":{"textDocument":{"uri":uri},"text":3}}),
        json!({"method":"textDocument/didClose","params":{"textDocument":{"uri":uri}}}),
    ]).unwrap();
    state
        .install_seed(
            test_snapshot(root, &[(path, "export {};")]),
            salp_lsp::Languages::default(),
            Default::default(),
            1,
        )
        .unwrap();
    assert_eq!(
        state.server.typescript_sources().unwrap().files[path].as_ref(),
        "export {};"
    );
    assert!(sources.saved_text(path.into()).is_none());
}

#[test]
fn raw_unicode_document_uris_propagate_saves_to_the_session() {
    let path = "BP/entities/bär.json";
    let uri = "file:///salp/test/BP/entities/bär.json";
    let mut state = test_state();
    let sources = Arc::new(salp_workspace::WorkspaceSources::default());
    state
        .files
        .bind_sources(Arc::clone(&sources), "editor".into());
    state
        .send_batch(vec![
            serde_json::json!({"jsonrpc":"2.0","method":"textDocument/didOpen",
            "params":{"textDocument":{"uri":uri,"languageId":"json","version":1,"text":"{}"}}}),
            serde_json::json!({"jsonrpc":"2.0","method":"textDocument/didSave",
            "params":{"textDocument":{"uri":uri}}}),
        ])
        .unwrap();
    assert_eq!(
        sources.saved_text(camino::Utf8Path::new(path)).as_deref(),
        Some("{}")
    );
}

fn editor_frame(tag: u8, value: u32, start: u32, end: u32, text: &str) -> Blob {
    let uri = "file:///salp/test/BP/0.json";
    let mut bytes = vec![255, tag];
    for field in [value, 0, start, 0, end, uri.len() as u32] {
        bytes.extend(field.to_le_bytes());
    }
    bytes.extend(uri.as_bytes());
    bytes.extend(text.as_bytes());
    Blob::from(bytes)
}

#[test]
fn editor_frames_are_atomic_and_match_json_even_with_cancelled_waiters() {
    use super::session::decode_messages;
    use serde_json::json;
    let uri = "file:///salp/test/BP/0.json";
    let mut state = test_state();
    let open = json!({"method":"textDocument/didOpen",
        "params":{"textDocument":{"uri":uri,"languageId":"json","version":1,"text":"{\"a\":\"😀\"}\r\n"}}});
    let rpc = |v| Blob::from(serde_json::to_vec(&v).unwrap());
    let edit = || editor_frame(1, 2, 8, 8, "雪");
    let colors = |id| editor_frame(2, id, 0, 11, "");
    for malformed in [Blob::from(vec![255]), editor_frame(2, 0, 0, 0, "tail"), {
        let mut bytes = edit().to_vec();
        bytes.pop();
        Blob::from(bytes)
    }] {
        assert!(decode_messages(&[rpc(open.clone()), edit(), malformed]).is_err());
    }
    let batch = decode_messages(&[
        rpc(open), edit(), editor_frame(1, 2, 6, 8, "stale"), colors(7), colors(8),
        rpc(json!({"method":"$/cancelRequest","params":{"id":7}})),
        rpc(json!({"id":9,"method":"textDocument/semanticTokens/range",
            "params":{"textDocument":{"uri":uri},"range":{"start":{"line":0,"character":0},"end":{"line":0,"character":11}}}})),
    ]).unwrap();
    let mut replies = state.send_editor_batch(batch).unwrap().0.messages;
    assert_eq!(
        state
            .server
            .analysis()
            .document_info(uri)
            .unwrap()
            .text
            .as_ref(),
        "{\"a\":\"😀雪\"}\r\n"
    );
    let until = Instant::now() + Duration::from_secs(5);
    while state.server.has_deferred_work() {
        replies.extend(state.poll(true).unwrap().messages);
        assert!(Instant::now() < until);
        thread::yield_now();
    }
    let packed = replies.iter().find(|r| r.first() == Some(&255)).unwrap();
    assert_eq!(&packed[..6], &[255, 1, 8, 0, 0, 0]);
    assert!(packed.len() > 6);
    let json: Vec<Value> = replies
        .iter()
        .filter_map(|r| serde_json::from_slice(r).ok())
        .collect();
    assert!(json
        .iter()
        .any(|r| r["id"] == 7 && r["error"]["code"] == -32800));
    let full = json.iter().find(|r| r["id"] == 9).unwrap();
    assert_eq!(full["result"]["data"], json!(&packed[6..]));
}

/// Exercise the service with real shared workspace overlays, including decoding.
#[test]
#[ignore = "release timing probe"]
fn shared_overlay_cost() {
    use std::time::Instant;
    for typed in [false, true] {
        for tabs in [1, 128, 1024] {
            let mut state = test_state();
            let sources = Arc::new(salp_workspace::WorkspaceSources::default());
            state.files.bind_sources(sources.clone(), "editor".into());
            let open = (0..tabs).map(|i| serde_json::json!({
            "method":"textDocument/didOpen",
            "params":{"textDocument":{"uri":format!("file:///salp/test/BP/{i}.json"),"languageId":"json","version":1,"text":"{\"a\":\"😀\"}\r\n"}}
        })).collect();
            state.send_batch(open).unwrap();
            assert_eq!(sources.overlays_of("editor").len(), tabs);
            let mut samples = Vec::new();
            for i in 0..101 {
                let frame = if typed {
                    editor_frame(1, i + 2, 6, 6 + i % 2, if i % 2 == 0 { "x" } else { "" })
                } else {
                    salp_protocol::Blob::from(serde_json::to_vec(&serde_json::json!({
                "method":"textDocument/didChange",
                "params":{"textDocument":{"uri":"file:///salp/test/BP/0.json","version":i+2},
                "contentChanges":[{"range":{"start":{"line":0,"character":6},"end":{"line":0,"character":6+i%2}},"text":if i%2==0 {"x"} else {""}}]}
            })).unwrap())
                };
                let start = Instant::now();
                let batch = super::session::decode_messages(&[frame]).unwrap();
                let decoded = start.elapsed();
                state.send_editor_batch(batch).unwrap();
                samples.push((decoded.as_nanos(), start.elapsed().as_nanos()));
            }
            let overlays = sources.overlays_of("editor");
            assert_eq!(overlays.len(), tabs);
            assert!(overlays
                .values()
                .any(|text| text.shared_text().as_deref() == Some("{\"a\":\"x😀\"}\r\n")));
            for (decode, total) in samples {
                let kind = if typed { "typed" } else { "overlay" };
                println!("{kind} {tabs} {decode} {total}");
            }
        }
    }
}

#[test]
fn resolving_a_completion_leaves_shared_documents_alone() {
    let mut state = test_state();
    let sources = Arc::new(salp_workspace::WorkspaceSources::default());
    state.files.bind_sources(sources.clone(), "editor".into());
    sources.set_overlays(
        "editor",
        std::collections::BTreeMap::from([(
            "BP/manifest.json".into(),
            salp_workspace::SourceContent::Text("{}".into()),
        )]),
    );
    state
        .send_batch(vec![serde_json::json!({
            "jsonrpc": "2.0", "id": 1, "method": "completionItem/resolve",
            "params": {"label": "format_version"}
        })])
        .unwrap();
    assert!(sources.has_overlays("editor"));
}

/// A change only updates the unsaved text of the files it affects. After every
/// step, the result has to equal one that is built from all open documents.
#[test]
fn single_changes_make_the_unsaved_text_that_all_open_documents_make() {
    use salp_workspace::SourceContent;
    use serde_json::json;
    use std::collections::BTreeMap;
    const ROOT: &str = "file:///Work/Pack";
    // Some of these name the same file, partly only if case is ignored. Others
    // are outside the packs or the project.
    const ADDRESSES: [&str; 11] = [
        "file:///Work/Pack/BP/a.json",
        "file:///Work/Pack/BP/A.json",
        "file:///Work/Pack/BP/%61.json",
        "file:///work/Pack/BP/b.json",
        "file:///Work/Pack/BP/b.json",
        "file:///Work/Pack/BP/sub/c.json",
        "file:///Work/Pack/BP/Sub/c.json",
        "file:///Work/Pack/BP-old/a.json",
        "file:///Work/Pack/shared/value.json",
        "file:///Work/Pack",
        "file:///Work/Other/a.json",
    ];
    const FILES: [&str; 6] = [
        "BP/a.json",
        "BP/A.json",
        "BP/b.json",
        "BP/sub/c.json",
        "BP-old/a.json",
        "shared/value.json",
    ];
    let rebuilt = |state: &LspSessionState| {
        let analysis = state.server.analysis();
        let mut texts = BTreeMap::<salp_fs::PathKey, SourceContent>::new();
        for (uri, _) in analysis.open_documents() {
            let input = analysis.project_document_revision(uri);
            let path = match input {
                Some((path, _)) => Some(path.to_owned()),
                None => analysis.workspace_relative_path(ROOT, uri),
            };
            let Some(path) = path else { continue };
            let own = analysis.document_revision(uri).unwrap();
            let typed_last = input.map_or(own, |(_, text)| text);
            texts
                .entry(path.into())
                .and_modify(|text| *text = SourceContent::Text(typed_last.clone()))
                .or_insert_with(|| SourceContent::Text(own.clone()));
        }
        texts
    };
    let mut seed = 0x2545_f491_u32;
    let mut random = move |bound: usize| {
        seed ^= seed << 13;
        seed ^= seed >> 17;
        seed ^= seed << 5;
        seed as usize % bound
    };
    for folded in [false, true] {
        let mut state = LspSessionState::new(Dispatcher::try_new().unwrap(), ROOT.into());
        state.server.set_case_insensitive_paths(folded);
        let sources = Arc::new(salp_workspace::WorkspaceSources::default());
        state
            .files
            .bind_sources(Arc::clone(&sources), "editor".into());
        state.set_snapshot(test_snapshot(ROOT, &[])).unwrap();
        let mut open = BTreeSet::new();
        for round in 0..1500 {
            let text = format!("{{\"round\":{round}}}");
            let show = |uri: &str| json!({"method":"textDocument/didOpen","params":{"textDocument":{"uri":uri,"languageId":"json","version":round,"text":text}}});
            let close = |uri: &str| json!({"method":"textDocument/didClose","params":{"textDocument":{"uri":uri}}});
            let save = |path: &str, text: Option<&str>| WorkspaceFileChangeDto {
                path: path.into(),
                source: text.map(Into::into),
                revision: None,
            };
            let step = random(10);
            match step {
                0..=5 => {
                    let mut batch = Vec::new();
                    for _ in 0..1 + random(4) {
                        let uri = ADDRESSES[random(ADDRESSES.len())];
                        batch.push(if open.insert(uri) {
                            show(uri)
                        } else {
                            match random(4) {
                                0 => {
                                    open.remove(uri);
                                    close(uri)
                                }
                                1 => json!({"method":"textDocument/didSave","params":{"textDocument":{"uri":uri}}}),
                                _ => json!({"method":"textDocument/didChange","params":{"textDocument":{"uri":uri,"version":round},"contentChanges":[{"text":text}]}}),
                            }
                        });
                    }
                    state.send_batch(batch).unwrap();
                }
                6 => {
                    let path = FILES[random(FILES.len())];
                    let text = (random(2) == 0).then_some(text.as_str());
                    state.apply_file_change(save(path, text)).unwrap();
                }
                7 => {
                    state.apply_file_change(save("BP/sub", None)).unwrap();
                }
                8 => {
                    // Rename a file. Half of the time, only its case changes.
                    let (from, to) = [(0, 1), (1, 0), (0, 4), (4, 0)][random(4)];
                    let (from, to) = (ADDRESSES[from], ADDRESSES[to]);
                    if open.remove(from) {
                        if open.insert(to) {
                            state.send_batch(vec![show(to)]).unwrap();
                        }
                        state.send_batch(vec![close(from)]).unwrap();
                    }
                    let path = |uri: &str| uri[ROOT.len() + 1..].to_owned();
                    let moved = [save(&path(from), None), save(&path(to), Some(&text))];
                    state.apply_file_changes(moved.into()).unwrap();
                }
                _ => {
                    let mut files = FILES.to_vec();
                    files.retain(|_| random(2) == 0);
                    let files = files.iter().map(|path| (*path, text.as_str()));
                    let files = files.collect::<Vec<_>>();
                    state.set_snapshot(test_snapshot(ROOT, &files)).unwrap();
                }
            }
            assert_eq!(
                sources.overlays_of("editor"),
                rebuilt(&state),
                "{folded} {round} {step} {open:?}"
            );
        }
    }
}

#[test]
fn shared_overlay_keeps_the_surviving_alias_after_a_single_path_edit() {
    use serde_json::json;
    let first = "file:///Work/Pack/BP/scripts/main.ts";
    let second = "file:///Work/Pack/BP/scripts/Main.ts";
    for closing in [first, second] {
        let (mut state, sources) = folded_session(first);
        let check = |expected| {
            let overlay = sources.overlays_of("editor");
            assert_eq!(overlay.len(), 1);
            assert_eq!(
                sources
                    .snapshot(Some("editor"))
                    .source(camino::Utf8Path::new("BP/scripts/main.ts")),
                Some(expected)
            );
        };
        state.send_batch(vec![json!({
            "method":"textDocument/didOpen",
            "params":{"textDocument":{"uri":second,"languageId":"typescript","version":1,"text":"second"}}
        })]).unwrap();
        check("second");
        state.send_batch(vec![json!({
            "method":"textDocument/didChange",
            "params":{"textDocument":{"uri":first,"version":2},"contentChanges":[{"text":"latest"}]}
        })]).unwrap();
        check("latest");
        let close = |uri: &str| json!({"method":"textDocument/didClose","params":{"textDocument":{"uri":uri}}});
        state.send_batch(vec![close(closing)]).unwrap();
        check(if closing == first { "second" } else { "latest" });
        state
            .send_batch(vec![close(if closing == first { second } else { first })])
            .unwrap();
        assert!(sources.overlays_of("editor").is_empty());
    }
}

#[test]
fn build_snapshot_keeps_its_revision_as_two_sessions_edit_the_same_path() {
    use serde_json::json;
    let sources = Arc::new(salp_workspace::WorkspaceSources::default());
    let path = camino::Utf8Path::new("BP/0.json");
    let uri = "file:///salp/test/BP/0.json";
    let original = format!("{{\"a\":\"{}\"}}", "x".repeat(8192));
    let mut clients = ["first", "second"].map(|owner| {
        let mut state = test_state();
        state.files.bind_sources(sources.clone(), owner.into());
        state.send_batch(vec![json!({"method":"textDocument/didOpen",
            "params":{"textDocument":{"uri":uri,"languageId":"json","version":1,"text":original}}})]).unwrap();
        state
    });
    let edit = |state: &mut LspSessionState, version, insert| {
        let batch =
            super::session::decode_messages(&[editor_frame(1, version, 6, 6, insert)]).unwrap();
        state.send_editor_batch(batch).unwrap();
    };
    edit(&mut clients[0], 2, "a");
    let building = sources.snapshot(Some("first"));
    edit(&mut clients[1], 2, "b");
    edit(&mut clients[0], 3, "c");
    for (view, prefix) in [
        (building, "a"),
        (sources.snapshot(Some("first")), "ca"),
        (sources.snapshot(Some("second")), "b"),
    ] {
        let mut expected = original.clone();
        expected.insert_str(6, prefix);
        assert_eq!(view.source(path), Some(expected.as_str()));
    }
}

#[test]
fn seed_wakes_are_coalesced_and_never_schedule_an_idle_tick() {
    let mut state = test_state();
    let progress = state.track_seed();
    let mut wake = state.server.background_wake().subscribe();
    let waker = std::task::Waker::noop();
    assert!(state.poll(false).unwrap().pending);
    assert_eq!(state.until_next_wake(Duration::from_secs(1)), None);
    assert!(wake.poll(waker).is_pending());
    let mut events = 0;
    for read in 0..=3000 {
        progress.record(read, 3000);
        if wake.poll(waker).is_ready() {
            events += 1;
        }
    }
    assert_eq!(events, 51);
    assert!(wake.poll(waker).is_pending());
    state.abandon_seed();
    assert!(wake.poll(waker).is_ready());
    assert!(!state.poll(false).unwrap().pending);
    assert_eq!(state.until_next_wake(Duration::ZERO), None);
}

#[cfg(not(target_arch = "wasm32"))]
#[tokio::test]
async fn an_edit_and_close_wake_a_sleeping_seed_waiter() {
    use crate::host::{Host, HostFs, ProjectAdmit};
    struct WaitingHost {
        inner: MemHost,
        waits: tokio::sync::mpsc::UnboundedSender<Duration>,
    }
    impl ProjectAdmit for WaitingHost {
        fn admit_project(&self, path: &str) -> Result<crate::host::AdmittedProject, HostError> {
            self.inner.admit_project(path)
        }
    }
    impl HostFs for WaitingHost {}
    impl Host for WaitingHost {
        fn now_millis(&self) -> u64 {
            0
        }
        fn config(&self) -> &crate::host::HostConfig {
            self.inner.config()
        }
        fn emit(&self, _: salp_protocol::Event) {}
        fn sleep(&self, duration: Duration) -> crate::host::BoxFuture<'static, ()> {
            self.waits.send(duration).unwrap();
            Box::pin(std::future::pending())
        }
    }
    let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
    let host = Arc::new(WaitingHost {
        inner: MemHost::new(&[]),
        waits: tx,
    });
    let sessions = Arc::new(LanguageSessions::default());
    let (actor, ()) = Actor::spawn(host.as_ref(), "held-seed", || {
        Box::pin(async {
            let mut state = test_state();
            state.track_seed();
            Ok((state, ()))
        })
    })
    .await
    .unwrap();
    let id = String::from("editor");
    sessions.insert_test_session(id.clone(), actor).unwrap();
    let waiting = {
        let (sessions, host, id) = (sessions.clone(), host.clone(), id.clone());
        tokio::spawn(async move {
            sessions
                .messages(host.as_ref(), id, MessagePoll::Wait)
                .await
        })
    };
    let timeout = Duration::from_secs(5);
    assert!(
        tokio::time::timeout(timeout, rx.recv())
            .await
            .unwrap()
            .unwrap()
            > Duration::from_secs(1)
    );
    sessions.send_batch(id.clone(),vec![serde_json::json!({
        "method":"textDocument/didOpen","params":{"textDocument":{"uri":"file:///salp/test/BP/entities/t.json","version":1,"languageId":"json","text":"{"}}
    })]).await.unwrap();
    assert!(
        tokio::time::timeout(timeout, rx.recv())
            .await
            .unwrap()
            .unwrap()
            < Duration::from_secs(1)
    );
    sessions.dispose_session(id).await.unwrap();
    let error = tokio::time::timeout(timeout, waiting)
        .await
        .unwrap()
        .unwrap()
        .unwrap_err();
    assert_eq!(error.code, ErrorCode::Closed);
}

#[test]
fn saving_one_alias_preserves_the_other_edit_and_its_own_disk_text() {
    use serde_json::json;
    let first = "file:///Work/Pack/BP/scripts/Main.ts";
    let second = "file:///Work/Pack/BP/scripts/main.ts";
    let path = camino::Utf8Path::new("BP/scripts/main.ts");
    let (mut state, sources) = folded_session(first);
    state
        .send_batch(vec![
            json!({"method":"textDocument/didOpen","params":{"textDocument":{
            "uri":second,"languageId":"typescript","version":1,"text":"other"}}}),
            json!({"method":"textDocument/didSave","params":{"textDocument":{"uri":first}}}),
        ])
        .unwrap();
    assert_eq!(
        sources.saved_text(path).as_deref(),
        Some("const edited = true;")
    );
    assert_eq!(sources.snapshot(Some("editor")).source(path), Some("other"));
    state
        .send_batch(vec![
            json!({"method":"textDocument/didClose","params":{"textDocument":{"uri":second}}}),
            json!({"method":"textDocument/didClose","params":{"textDocument":{"uri":first}}}),
        ])
        .unwrap();
    assert!(!sources.has_overlays("editor"));
    assert_eq!(
        sources.snapshot(Some("editor")).source(path),
        Some("const edited = true;")
    );
}

#[test]
fn a_transient_import_in_one_batch_never_restarts_acquisition() {
    use serde_json::json;
    let mut state = test_state();
    let uri = "file:///salp/test/BP/scripts/main.ts";
    state
        .set_snapshot(test_snapshot(
            "file:///salp/test",
            &[("BP/scripts/main.ts", "import 'a';")],
        ))
        .unwrap();
    let (generation, _) = state.types.capture_for_test(&mut state.server).unwrap();
    state.send_batch(vec![
        json!({"method":"textDocument/didOpen","params":{"textDocument":{
            "uri":uri,"languageId":"typescript","version":1,"text":"import 'b';"}}}),
        json!({"method":"textDocument/didChange","params":{"textDocument":{"uri":uri,"version":2},
            "contentChanges":[{"text":"import 'a'; function f() {}"}]}}),
    ]).unwrap();
    assert_eq!(state.types.generation, generation);
    assert!(state.types.capture_for_test(&mut state.server).is_none());
}

#[test]
fn alias_order_survives_equal_edits_and_reload() {
    use serde_json::json;
    let a = "file:///Work/Pack/BP/scripts/MAIN.ts";
    let b = "file:///Work/Pack/BP/scripts/Main.ts";
    let c = "file:///Work/Pack/BP/scripts/main.ts";
    let (mut state, sources) = folded_session(a);
    let open = |uri, text| {
        json!({"method":"textDocument/didOpen","params":{"textDocument":{
        "uri":uri,"languageId":"typescript","version":1,"text":text}}})
    };
    let edit = |uri, version, text| {
        json!({"method":"textDocument/didChange","params":{
        "textDocument":{"uri":uri,"version":version},"contentChanges":[{"text":text}]}})
    };
    let close =
        |uri| json!({"method":"textDocument/didClose","params":{"textDocument":{"uri":uri}}});
    state
        .send_batch(vec![
            open(b, "b"),
            open(c, "c"),
            edit(b, 2, "same"),
            edit(a, 2, "same"),
            close(b),
        ])
        .unwrap();
    let path = "BP/scripts/main.ts";
    let check = |text| {
        assert_eq!(
            sources
                .snapshot(Some("editor"))
                .source(camino::Utf8Path::new(path)),
            Some(text)
        )
    };
    check("same");
    state
        .send_batch(vec![open(b, "newer"), edit(a, 3, "last")])
        .unwrap();
    state
        .set_snapshot(test_snapshot("file:///Work/Pack", &[(path, "disk")]))
        .unwrap();
    check("last");
    state.send_batch(vec![close(a)]).unwrap();
    check("newer");
    state.send_batch(vec![close(b)]).unwrap();
    check("c");
}

#[test]
fn alias_order_save_keeps_the_pending_import() {
    use serde_json::json;
    let first = "file:///Work/Pack/BP/scripts/Main.ts";
    let second = "file:///Work/Pack/BP/scripts/main.ts";
    let (mut state, _) = folded_session(first);
    state
        .send_batch(vec![
            json!({"method":"textDocument/didOpen","params":{"textDocument":{
        "uri":second,"languageId":"typescript","version":1,"text":"const edited = true;"}}}),
        ])
        .unwrap();
    state.types.capture_for_test(&mut state.server).unwrap();
    state
        .send_batch(vec![
            json!({"method":"textDocument/didChange","params":{
        "textDocument":{"uri":second,"version":2},"contentChanges":[{"text":"import 'lodash';"}]}}),
            json!({"method":"textDocument/didSave","params":{"textDocument":{"uri":first}}}),
        ])
        .unwrap();
    assert!(state.types.check_script_imports(&mut state.server));
    assert!(state
        .types
        .capture_for_test(&mut state.server)
        .unwrap()
        .1
        .files["BP/scripts/main.ts"]
        .contains("lodash"));
}

#[test]
fn acquisition_follows_the_open_script_until_it_closes() {
    use serde_json::json;
    let mut state = test_state();
    let uri = "file:///salp/test/BP/scripts/main.ts";
    state
        .send_batch(vec![
            json!({"method":"textDocument/didOpen","params":{"textDocument":{
        "uri":uri,"languageId":"typescript","version":1,"text":"import 'open';"}}}),
        ])
        .unwrap();
    let (generation, _) = state.types.capture_for_test(&mut state.server).unwrap();
    state
        .apply_file_change(WorkspaceFileChangeDto {
            path: "BP/scripts/main.ts".into(),
            source: Some("import 'disk';".into()),
            revision: None,
        })
        .unwrap();
    assert!(state.types.capture_for_test(&mut state.server).is_none());
    assert_eq!(generation, state.types.generation);
    state
        .send_batch(vec![json!({"method":"textDocument/didClose","params":{
        "textDocument":{"uri":uri}}})])
        .unwrap();
    let (_, sources) = state.types.capture_for_test(&mut state.server).unwrap();
    assert_eq!(
        sources.files["BP/scripts/main.ts"].as_ref(),
        "import 'disk';"
    );
}

#[test]
fn acquisition_drops_imports_of_deleted_folders() {
    let mut state = test_state();
    state
        .set_snapshot(test_snapshot(
            "file:///salp/test",
            &[
                ("BP/scripts/sub/main.ts", "import 'gone';"),
                ("BP/scripts/keep.ts", "import 'keep';"),
            ],
        ))
        .unwrap();
    state.types.capture_for_test(&mut state.server).unwrap();
    state
        .apply_file_change(WorkspaceFileChangeDto {
            path: "BP/scripts/sub".into(),
            source: None,
            revision: None,
        })
        .unwrap();
    let (_, sources) = state
        .types
        .capture_for_test(&mut state.server)
        .expect("deleted import");
    assert!(!sources.files.contains_key("BP/scripts/sub/main.ts"));
    assert!(sources.files.contains_key("BP/scripts/keep.ts"));
}

#[test]
fn a_new_reload_after_a_host_snapshot_ignores_earlier_writes() {
    let root = "file:///salp/test";
    let path = "BP/scripts/main.ts";
    let mut state = test_state();
    let older = state.begin_recapture().unwrap();
    state
        .apply_file_change(WorkspaceFileChangeDto {
            path: path.into(),
            source: Some("old".into()),
            revision: None,
        })
        .unwrap();
    state
        .set_snapshot(test_snapshot(root, &[(path, "host")]))
        .unwrap();
    let newer = state.begin_recapture().unwrap();
    for ticket in [newer, older] {
        state.install_reload(
            ticket,
            salp_lsp::Languages::bundled(),
            Default::default(),
            Ok(Some(test_snapshot(root, &[(path, "host")]))),
        );
    }
    assert_eq!(
        state
            .server
            .analysis()
            .saved_project_source(path)
            .as_deref(),
        Some("host")
    );
}

#[test]
fn aliases_before_the_first_snapshot_publish_the_latest_edit() {
    use serde_json::json;
    let root = "file:///salp/test";
    let path = camino::Utf8Path::new("BP/scripts/main.ts");
    let mut state = LspSessionState::new(Dispatcher::try_new().unwrap(), root.into());
    let sources = Arc::new(salp_workspace::WorkspaceSources::default());
    state
        .files
        .bind_sources(Arc::clone(&sources), "editor".into());
    let original = "file:///salp/test/BP/scripts/main.ts";
    let escaped = "file:///salp/test/BP/scripts/%6Dain.ts";
    let open = |uri, text| {
        json!({"method":"textDocument/didOpen","params":{"textDocument":{
            "uri":uri,"languageId":"typescript","version":1,"text":text}}})
    };
    state
        .send_batch(vec![open(original, "first"), open(escaped, "second")])
        .unwrap();
    let check = |text| assert_eq!(sources.snapshot(Some("editor")).source(path), Some(text));
    check("second");
    state
        .set_snapshot(test_snapshot(root, &[(path.as_str(), "disk")]))
        .unwrap();
    check("second");
    state
        .send_batch(vec![json!({"method":"textDocument/didClose","params":{
        "textDocument":{"uri":escaped}}})])
        .unwrap();
    check("first");
}

#[tokio::test]
async fn seed_completion_during_reload_retires_only_earlier_writes() {
    let root = "file:///salp/test";
    let before = "BP/scripts/before.ts";
    let during = "BP/scripts/during.ts";
    let mut state = test_state();
    let write = |state: &mut LspSessionState, path: &str| {
        state
            .apply_file_change(WorkspaceFileChangeDto {
                path: path.into(),
                source: Some("edit".into()),
                revision: None,
            })
            .unwrap();
    };
    write(&mut state, before);
    let reload = state.begin_recapture().unwrap();
    write(&mut state, during);
    state
        .install_seed(
            test_snapshot(root, &[]),
            salp_lsp::Languages::bundled(),
            Default::default(),
            1,
        )
        .unwrap();
    for path in [before, during] {
        assert_eq!(
            state
                .server
                .analysis()
                .saved_project_source(path)
                .as_deref(),
            Some("edit")
        );
    }
    let (languages, files) = reload_fixture("new").await;
    state.install_reload(
        reload,
        languages,
        files,
        Ok(Some(test_snapshot(
            root,
            &[(before, "new"), (during, "stale")],
        ))),
    );
    assert_eq!(
        state
            .server
            .analysis()
            .saved_project_source(before)
            .as_deref(),
        Some("new")
    );
    assert_eq!(
        state
            .server
            .analysis()
            .saved_project_source(during)
            .as_deref(),
        Some("edit")
    );
}

#[test]
fn save_then_edit_and_close_in_one_batch_keeps_the_saved_revision() {
    use serde_json::json;
    let uri = "file:///Work/Pack/BP/scripts/Main.ts";
    let (mut state, sources) = folded_session(uri);
    let path = camino::Utf8Path::new("BP/scripts/main.ts");
    let before = sources.snapshot(Some("editor"));
    state.send_batch(vec![
        json!({"method":"textDocument/didSave","params":{"textDocument":{"uri":uri},"text":"saved"}}),
        json!({"method":"textDocument/didChange","params":{"textDocument":{"uri":uri,"version":2},"contentChanges":[{"text":"later"}]}}),
        json!({"method":"textDocument/didClose","params":{"textDocument":{"uri":uri}}}),
    ]).unwrap();
    assert_eq!(before.source(path), Some("const edited = true;"));
    assert!(!sources.has_overlays("editor"));
    assert_eq!(sources.saved_text(path).as_deref(), Some("saved"));
    assert_eq!(
        state
            .server
            .analysis()
            .saved_project_source(path.as_str())
            .as_deref(),
        Some("saved")
    );
}

mod save_then_edit_and_close_after_case_rename {
    use super::*;

    #[test]
    fn seed_replay_moves_the_open_draft_to_the_new_spelling() {
        let root = "file:///Work/Pack";
        let old = "BP/scripts/main.ts";
        let new = "BP/scripts/Main.ts";
        let mut state = LspSessionState::new(Dispatcher::try_new().unwrap(), root.into());
        state.server.set_case_insensitive_paths(true);
        let sources = Arc::new(salp_workspace::WorkspaceSources::default());
        state.files.bind_sources(sources.clone(), "editor".into());
        let uri = format!("{root}/{new}");
        state.send_batch(vec![serde_json::json!({"method":"textDocument/didOpen",
        "params":{"textDocument":{"uri":uri,"languageId":"typescript","version":1,"text":"draft"}}})]).unwrap();
        for (path, source) in [(old, None), (new, Some("disk"))] {
            state
                .apply_file_change(WorkspaceFileChangeDto {
                    path: path.into(),
                    source: source.map(Into::into),
                    revision: None,
                })
                .unwrap();
        }
        state
            .install_seed(
                test_snapshot(root, &[(old, "original")]),
                salp_lsp::Languages::bundled(),
                Default::default(),
                1,
            )
            .unwrap();
        let snapshot = sources.snapshot(Some("editor"));
        assert_eq!(snapshot.source(camino::Utf8Path::new(old)), None);
        assert_eq!(snapshot.source(camino::Utf8Path::new(new)), Some("draft"));
        assert_eq!(
            state.server.analysis().document_path(root, &uri).as_deref(),
            Some(new)
        );
        save_edit_close(&mut state, &sources, &uri);
    }

    fn save_edit_close(
        state: &mut LspSessionState,
        sources: &salp_workspace::WorkspaceSources,
        uri: &str,
    ) {
        use serde_json::json;
        state.send_batch(vec![
        json!({"method":"textDocument/didSave","params":{"textDocument":{"uri":uri},"text":"saved"}}),
        json!({"method":"textDocument/didChange","params":{"textDocument":{"uri":uri,"version":2},"contentChanges":[{"text":"later"}]}}),
        json!({"method":"textDocument/didClose","params":{"textDocument":{"uri":uri}}}),
    ]).unwrap();
        let new = "BP/scripts/Main.ts";
        assert!(!sources.has_overlays("editor"));
        assert_eq!(
            sources.saved_text(camino::Utf8Path::new(new)).as_deref(),
            Some("saved")
        );
        assert_eq!(
            state.server.analysis().saved_project_source(new).as_deref(),
            Some("saved")
        );
    }

    #[test]
    fn the_project_input_keeps_the_open_draft() {
        let uri = "file:///Work/Pack/BP/scripts/Main.ts";
        let (mut state, sources) = folded_session(uri);
        let new = "BP/scripts/Main.ts";
        for (path, source) in [("BP/scripts/main.ts", None), (new, Some("disk"))] {
            state
                .apply_file_change(WorkspaceFileChangeDto {
                    path: path.into(),
                    source: source.map(Into::into),
                    revision: None,
                })
                .unwrap();
        }
        let (path, text) = state
            .server
            .analysis()
            .project_document_revision(uri)
            .unwrap();
        assert_eq!(path, new);
        assert_eq!(text.as_ref(), "const edited = true;");
        assert_eq!(
            sources
                .snapshot(Some("editor"))
                .source(camino::Utf8Path::new(new)),
            Some(text.as_ref())
        );
        save_edit_close(&mut state, &sources, uri);
    }
}

fn save_before_seed(state: &mut LspSessionState, path: &str, text: &str) {
    use serde_json::json;
    let uri = format!("file:///Work/Pack/{path}");
    state
        .send_batch(vec![
            json!({"method":"textDocument/didOpen","params":{"textDocument":{
            "uri":uri,"languageId":"typescript","version":1,"text":text}}}),
            json!({"method":"textDocument/didSave","params":{"textDocument":{"uri":uri}}}),
            json!({"method":"textDocument/didClose","params":{"textDocument":{"uri":uri}}}),
        ])
        .unwrap();
}

#[test]
fn deleting_the_old_directory_spelling_preserves_a_pending_save() {
    let root = "file:///Work/Pack";
    let old = "BP/scripts/main.ts";
    let new = "BP/Scripts/main.ts";
    let mut state = LspSessionState::new(Dispatcher::try_new().unwrap(), root.into());
    state.server.set_case_insensitive_paths(true);
    save_before_seed(&mut state, new, "saved");
    state
        .apply_file_change(WorkspaceFileChangeDto {
            path: "BP/scripts".into(),
            source: None,
            revision: None,
        })
        .unwrap();
    state
        .install_seed(
            test_snapshot(root, &[(old, "original")]),
            salp_lsp::Languages::bundled(),
            Default::default(),
            1,
        )
        .unwrap();
    let analysis = state.server.analysis();
    assert!(analysis.saved_project_source(old).is_none());
    assert_eq!(analysis.saved_project_source(new).as_deref(), Some("saved"));
}

#[test]
fn latest_folded_save_retires_the_first_published_path_before_replay() {
    let root = "file:///Work/Pack";
    let old = "BP/scripts/Main.ts";
    let new = "BP/scripts/main.ts";
    let mut state = LspSessionState::new(Dispatcher::try_new().unwrap(), root.into());
    state.server.set_case_insensitive_paths(true);
    let sources = Arc::new(salp_workspace::WorkspaceSources::default());
    state.files.bind_sources(sources.clone(), "editor".into());
    save_before_seed(&mut state, old, "A");
    let before = sources.snapshot(Some("editor"));
    save_before_seed(&mut state, new, "B");
    let check = || {
        let view = sources.snapshot(Some("editor"));
        assert_eq!(view.source(camino::Utf8Path::new(old)), None);
        assert_eq!(view.source(camino::Utf8Path::new(new)), Some("B"));
    };
    check();
    state
        .install_seed(
            test_snapshot(root, &[(new, "original")]),
            salp_lsp::Languages::bundled(),
            Default::default(),
            1,
        )
        .unwrap();
    check();
    assert_eq!(before.source(camino::Utf8Path::new(old)), Some("A"));
    assert_eq!(
        state.server.analysis().saved_project_source(new).as_deref(),
        Some("B")
    );
}

#[test]
fn revision_ownership_across_a_directory_case_rename() {
    let uri = "file:///Work/Pack/BP/Scripts/main.ts";
    let (mut state, sources) = folded_session(uri);
    let new = "BP/Scripts/main.ts";
    state
        .apply_file_changes(vec![
            WorkspaceFileChangeDto {
                path: "BP/scripts".into(),
                source: None,
                revision: None,
            },
            WorkspaceFileChangeDto {
                path: new.into(),
                source: Some("disk".into()),
                revision: None,
            },
        ])
        .unwrap();
    let view = sources.snapshot(Some("editor"));
    assert_eq!(view.source(new.into()), Some("const edited = true;"));
    assert_eq!(view.source("BP/scripts/main.ts".into()), None);
    assert_eq!(
        state
            .server
            .analysis()
            .project_document_revision(uri)
            .unwrap()
            .0,
        new
    );
}

#[test]
fn revision_ownership_across_sessions_seeding_out_of_order() {
    let old = "BP/scripts/Main.ts";
    let new = "BP/scripts/main.ts";
    for (first_path, second_path) in [(old, old), (old, new)] {
        check_pending_saves(first_path, second_path, true);
    }
}

#[test]
fn revision_ownership_across_sessions_newer_alias() {
    check_pending_saves("BP/scripts/main.ts", "BP/scripts/Main.ts", true);
}

#[test]
fn revision_ownership_across_sessions_unchanged_spelling() {
    check_pending_saves("BP/scripts/main.ts", "BP/scripts/main.ts", true);
}

#[test]
fn revision_ownership_across_sessions_case_sensitive() {
    check_pending_saves("BP/scripts/main.ts", "BP/scripts/main.ts", false);
}

fn pending_sessions(
    folded: bool,
) -> (
    LspSessionState,
    LspSessionState,
    Arc<salp_workspace::WorkspaceSources>,
) {
    let sources = Arc::new(salp_workspace::WorkspaceSources::default());
    let session = |owner: &str| {
        let mut state =
            LspSessionState::new(Dispatcher::try_new().unwrap(), "file:///Work/Pack".into());
        state.server.set_case_insensitive_paths(folded);
        state.files.bind_sources(sources.clone(), owner.into());
        state
    };
    (session("first"), session("second"), sources)
}

fn check_pending_saves(first_path: &str, second_path: &str, folded: bool) {
    let root = "file:///Work/Pack";
    let old = "BP/scripts/Main.ts";
    let new = "BP/scripts/main.ts";
    for newest_first in [true, false] {
        let (mut first, mut second, sources) = pending_sessions(folded);
        save_before_seed(&mut first, first_path, "A");
        save_before_seed(&mut second, second_path, "B");
        let order = if newest_first {
            [&mut second, &mut first]
        } else {
            [&mut first, &mut second]
        };
        for state in order {
            state
                .install_seed(
                    test_snapshot(root, &[(new, "original")]),
                    salp_lsp::Languages::bundled(),
                    Default::default(),
                    1,
                )
                .unwrap();
            assert_eq!(
                state.server.analysis().saved_project_source(new).as_deref(),
                Some("B")
            );
        }
        assert_eq!(sources.saved_text(new.into()).as_deref(), Some("B"));
        assert!(sources.saved_text(old.into()).is_none());
    }
}

#[test]
fn revision_ownership_across_sessions_deleting_the_earlier_spelling() {
    let (mut first, mut second, sources) = pending_sessions(true);
    let old = "BP/scripts/main.ts";
    let new = "BP/scripts/Main.ts";
    save_before_seed(&mut first, old, "A");
    save_before_seed(&mut second, new, "B");
    first
        .apply_file_change(WorkspaceFileChangeDto {
            path: old.into(),
            source: None,
            revision: None,
        })
        .unwrap();
    assert_eq!(sources.saved_text(new.into()).as_deref(), Some("B"));
}

#[test]
fn revision_ownership_across_sessions_deleting_the_latest_save() {
    let root = "file:///Work/Pack";
    let path = "BP/scripts/main.ts";
    for (folded, latest) in [(false, path), (true, path), (true, "BP/scripts/Main.ts")] {
        let (mut first, mut second, sources) = pending_sessions(folded);
        save_before_seed(&mut first, path, "A");
        save_before_seed(&mut second, latest, "B");
        second
            .apply_file_change(WorkspaceFileChangeDto {
                path: latest.into(),
                source: None,
                revision: None,
            })
            .unwrap();
        for state in [&mut first, &mut second] {
            state
                .install_seed(
                    test_snapshot(root, &[(path, "original")]),
                    salp_lsp::Languages::bundled(),
                    Default::default(),
                    1,
                )
                .unwrap();
            assert!(
                state.server.analysis().saved_project_source(path).is_none(),
                "{folded} {latest}"
            );
        }
        assert!(sources.saved_text(path.into()).is_none());
        assert!(sources.saved_text(latest.into()).is_none());
    }
}

#[test]
fn revision_ownership_across_sessions_after_watcher_update() {
    let path = "BP/scripts/main.ts";
    for folded in [true, false] {
        let (mut first, mut second, sources) = pending_sessions(folded);
        save_before_seed(&mut first, path, "A");
        first
            .apply_file_change(WorkspaceFileChangeDto {
                path: path.into(),
                source: Some("watcher".into()),
                revision: None,
            })
            .unwrap();
        save_before_seed(&mut second, path, "B");
        first
            .install_seed(
                test_snapshot("file:///Work/Pack", &[(path, "original")]),
                salp_lsp::Languages::bundled(),
                Default::default(),
                1,
            )
            .unwrap();
        assert_eq!(sources.saved_text(path.into()).as_deref(), Some("B"));
        assert_eq!(
            first
                .server
                .analysis()
                .saved_project_source(path)
                .as_deref(),
            Some("B")
        );
    }
}
