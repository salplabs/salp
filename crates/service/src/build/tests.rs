use super::*;
use crate::host::ProjectAdmit;
use crate::test_support::MemHost;
use crate::Service;
use salp_fs::ProjectFsExt;
use salp_protocol::{ChangeKind, ErrorCode, Request, Response};

fn assert_code(error: HostError, expected: ErrorCode) {
    assert_eq!(error.code, expected);
}

#[cfg(not(target_arch = "wasm32"))]
#[test]
fn desktop_can_send_the_build_request_future_to_its_runtime() {
    fn assert_send<T: Send>(_: T) {}
    let service = Service::new(crate::test_support::NativeHost::new());
    let request = BuildRequest::BuildSession(BuildSessionId::from("build".to_owned()).into());
    assert_send(service.handle(Request::Build(request)));
}

#[tokio::test]
async fn unknown_session_commands_reject_with_closed() {
    let sessions = BuildSessions::default();
    assert_code(
        sessions
            .run(
                &demo_host(),
                BuildSessionId::from("missing".to_owned()).into(),
            )
            .await
            .unwrap_err(),
        ErrorCode::Closed,
    );
    assert_code(
        sessions
            .apply_changes(&"missing".into(), vec![])
            .await
            .unwrap_err(),
        ErrorCode::Closed,
    );
    assert_code(
        sessions.flush_session(&"missing".into()).await.unwrap_err(),
        ErrorCode::Closed,
    );
}

#[tokio::test]
async fn concurrent_dispose_callers_receive_the_same_stopped_worker_error() {
    use futures_util::FutureExt;
    let sessions = BuildSessions::default();
    let id = BuildSessionId::from("stopped".to_owned());
    sessions
        .sessions
        .reserve(id.clone())
        .unwrap()
        .publish(SessionHandles {
            actor: Actor::stopped_for_test(),
            cancel: Arc::default(),
            admitted: AdmittedProject::retained("test", Arc::new(salp_fs::MemFs::new()), "test"),
            saved_source: Arc::new(SavedSessionSource {
                config_path: "config.json".into(),
                sources: Arc::default(),
            }),
            watch: Mutex::default(),
        })
        .unwrap();
    let operation = sessions.lookup(&id).unwrap();
    let mut leader = Box::pin(sessions.dispose_session(&id));
    assert!(leader.as_mut().now_or_never().is_none());
    let mut follower = Box::pin(sessions.dispose_session(&id));
    assert!(follower.as_mut().now_or_never().is_none());
    drop(operation);
    let first = leader.await.unwrap_err();
    let second = follower.await.unwrap_err();
    assert_eq!(first.code, ErrorCode::Closed);
    assert_eq!(
        serde_json::to_value(first).unwrap(),
        serde_json::to_value(second).unwrap()
    );
}

#[tokio::test]
async fn cancelled_dispose_reply_keeps_owned_cleanup_and_repeated_close_waits() {
    use futures_util::FutureExt;
    let sessions = BuildSessions::default();
    let host = MemHost::new(&[(
        "config.json",
        r#"{"name":"Demo","packs":{"behaviorPack":"BP"}}"#,
    )]);
    let id = sessions
        .open_session(
            &host,
            "/project".into(),
            None,
            BuildOptionsDto {
                saved_only: None,
                mode: None,
                strict: None,
                targets: Some(vec!["out".into()]),
                profile: None,
                timings: None,
                no_cache: None,
                overwrite: None,
                memory_outputs: None,
            },
        )
        .await
        .unwrap();
    let operation = sessions.lookup(&id).unwrap();
    let actor = operation.actor.clone();
    let mut first = Box::pin(sessions.dispose_session(&id));
    assert!(first.as_mut().now_or_never().is_none());
    drop(first);
    assert!(sessions.lookup(&id).is_err());
    let mut repeated = Box::pin(sessions.dispose_session(&id));
    assert!(repeated.as_mut().now_or_never().is_none());
    drop(operation);
    repeated.await.unwrap();
    assert!(actor
        .call(|state| Box::pin(async move { state.closed }))
        .await
        .unwrap());
}

#[tokio::test]
async fn source_changes_during_publication_reject() {
    let sessions = BuildSessions::default();
    let host = MemHost::new(&[
        (
            "config.json",
            r#"{"name":"Demo","namespace":"demo","targetVersion":"1.21.0","packs":{"behavior":"BP"}}"#,
        ),
        ("BP/hello.molang", "math.sin(1)"),
    ]);
    let id = sessions
        .open_session(
            &host,
            "/project".into(),
            None,
            BuildOptionsDto {
                saved_only: None,
                mode: None,
                strict: None,
                targets: Some(vec!["out".into()]),
                profile: None,
                timings: None,
                no_cache: None,
                overwrite: None,
                memory_outputs: None,
            },
        )
        .await
        .expect("open");
    sessions
        .prepare_session(&host, id.clone().into())
        .await
        .unwrap();
    let error = sessions
        .apply_changes(
            &id,
            vec![SessionChange::Entry {
                path: "BP/hello.molang".into(),
                kind: Some(ChangeKind::Overlay),
                source: Some("math.cos(2)".into()),
                bytes: None,
            }],
        )
        .await
        .unwrap_err();
    assert_code(error, ErrorCode::InvalidInput);
    sessions.dispose_session(&id).await.unwrap();
}

#[tokio::test]
async fn service_open_apply_prepare_commit_round_trip() {
    let host = MemHost::new(&[
        (
            "config.json",
            r#"{"name":"Demo","namespace":"demo","targetVersion":"1.21.0","packs":{"behavior":"BP"}}"#,
        ),
        ("BP/hello.molang", "math.sin(1)"),
    ]);
    let service = Service::new(host);
    let opened = service
        .handle(Request::Build(salp_protocol::BuildRequest::OpenSession(
            salp_protocol::BuildSessionOpenRequest {
                path: "/project".into(),
                config_path: None,
                options: BuildOptionsDto {
                    saved_only: None,
                    mode: None,
                    strict: None,
                    targets: Some(vec!["out".into()]),
                    profile: None,
                    timings: None,
                    no_cache: None,
                    overwrite: None,
                    memory_outputs: None,
                },
            },
        )))
        .await
        .expect("open");
    let Response::Build(salp_protocol::BuildResponse::SessionOpened(opened)) = opened else {
        panic!("expected session opened");
    };
    let session_id = opened.session_id;

    let delta = service
        .handle(Request::Build(salp_protocol::BuildRequest::ApplyChanges(
            salp_protocol::BuildSessionChangesRequest {
                session_id: session_id.clone(),
                changes: vec![SessionChange::Entry {
                    path: "BP/hello.molang".into(),
                    kind: Some(ChangeKind::Overlay),
                    source: Some("math.cos(2)".into()),
                    bytes: None,
                }],
            },
        )))
        .await
        .expect("apply");
    let Response::Build(salp_protocol::BuildResponse::SourceDelta(delta)) = delta else {
        panic!("expected source delta");
    };
    assert!(delta.revision >= 1);

    let prepared = service
        .handle(Request::Build(salp_protocol::BuildRequest::PrepareSession(
            session_id.clone().into(),
        )))
        .await
        .expect("prepare");
    let Response::Build(salp_protocol::BuildResponse::Prepared { permit, .. }) = prepared else {
        panic!("expected prepared");
    };

    let committed = service
        .handle(Request::Build(salp_protocol::BuildRequest::CommitSession(
            salp_protocol::BuildPermitRequest {
                session_id: session_id.clone(),
                permit,
            },
        )))
        .await
        .expect("commit");
    assert!(matches!(
        committed,
        Response::Build(salp_protocol::BuildResponse::Stats(_))
    ));

    service
        .handle(Request::Build(salp_protocol::BuildRequest::DisposeSession(
            salp_protocol::BuildSessionRequest { session_id },
        )))
        .await
        .expect("dispose");
}

fn demo_host() -> MemHost {
    MemHost::new(&[
        (
            "config.json",
            r#"{"name":"Demo","namespace":"demo","targetVersion":"1.21.0","packs":{"behavior":"BP"}}"#,
        ),
        ("BP/hello.molang", "math.sin(1)"),
    ])
}

#[tokio::test]
async fn set_mode_keeps_the_session_and_builds_into_the_new_target() {
    let service = Service::new(MemHost::new(&[
        (
            "config.json",
            r#"{"name":"Demo","packs":{"behavior":"BP"}}"#,
        ),
        ("BP/readme.txt", "saved text"),
    ]));
    let id = service
        .open_build(salp_protocol::BuildSessionOpenRequest {
            path: "/project".into(),
            config_path: None,
            options: BuildOptionsDto {
                mode: Some(salp_protocol::BuildMode::Debug),
                ..Default::default()
            },
        })
        .await
        .unwrap();
    let session = || salp_protocol::BuildRunRequest::from(id.clone());
    service.run_build(session()).await.unwrap();
    service
        .apply_build_changes(
            &id,
            vec![SessionChange::Entry {
                path: "BP/readme.txt".into(),
                kind: Some(ChangeKind::Overlay),
                source: Some("unsaved text".into()),
                bytes: None,
            }],
        )
        .await
        .unwrap();
    service
        .handle(Request::Build(BuildRequest::SetMode(
            salp_protocol::BuildSessionModeRequest {
                session_id: id.clone(),
                mode: salp_protocol::BuildMode::Production,
            },
        )))
        .await
        .unwrap();
    service.run_build(session()).await.unwrap();

    let fs = service.host().admit_project("/project").unwrap().source_fs;
    let read = |path: &'static str| {
        let fs = Arc::clone(&fs);
        async move {
            fs.read_to_string(camino::Utf8Path::new(path))
                .await
                .unwrap()
        }
    };
    // The overlay outlives the switch: the session kept its sources.
    assert_eq!(read("target/release/BP/readme.txt").await, "unsaved text");
    assert_eq!(read("target/packs/BP/readme.txt").await, "saved text");
    service.dispose_build(&id).await.unwrap();
}

#[tokio::test]
async fn set_profile_publishes_the_next_build_to_the_new_targets() {
    let service = Service::new(MemHost::new(&[
        (
            "config.json",
            r#"{"name":"Demo","packs":{"behavior":"BP"},"salp":{"profiles":{"both":{"target":["one","two"]}}}}"#,
        ),
        ("BP/readme.txt", "saved text"),
    ]));
    let id = service
        .open_build(salp_protocol::BuildSessionOpenRequest {
            path: "/project".into(),
            config_path: None,
            options: BuildOptionsDto::default(),
        })
        .await
        .unwrap();
    let session = || salp_protocol::BuildRunRequest::from(id.clone());
    let fs = service.host().admit_project("/project").unwrap().source_fs;
    let exists = |path: &'static str| {
        let fs = Arc::clone(&fs);
        async move { fs.exists(camino::Utf8Path::new(path)).await.unwrap() }
    };
    service.run_build(session()).await.unwrap();
    assert!(exists("target/packs/BP/readme.txt").await);
    for (profile, targets, expected) in [
        (
            Some("both"),
            None,
            ["one/BP/readme.txt", "two/BP/readme.txt"],
        ),
        (
            None,
            Some(vec!["three".into(), "four".into()]),
            ["three/BP/readme.txt", "four/BP/readme.txt"],
        ),
    ] {
        service
            .handle(Request::Build(BuildRequest::SetProfile(
                salp_protocol::BuildSessionProfileRequest {
                    session_id: id.clone(),
                    profile: profile.map(Into::into),
                    targets,
                    overwrite: None,
                },
            )))
            .await
            .unwrap();
        service.run_build(session()).await.unwrap();
        for path in expected {
            assert!(exists(path).await, "{path}");
        }
    }
    let error = service
        .handle(Request::Build(BuildRequest::SetProfile(
            salp_protocol::BuildSessionProfileRequest {
                session_id: id.clone(),
                profile: Some("missing".into()),
                targets: None,
                overwrite: None,
            },
        )))
        .await
        .unwrap_err();
    assert!(
        error.message.contains("No profile named `missing`"),
        "{}",
        error.message
    );
}

#[tokio::test]
async fn replacing_a_foreign_pack_names_the_rule_and_covers_one_build() {
    check_replacement(false).await;
    check_replacement(true).await;
}

async fn check_replacement(full: bool) {
    let service = Service::new(MemHost::new(&[
        (
            "config.json",
            r#"{"name":"Demo","packs":{"behavior":"BP"}}"#,
        ),
        ("BP/manifest.json", r#"{"header":{"name":"ours"}}"#),
        ("target/packs/BP/manifest.json", "someone else's"),
    ]));
    let id = service
        .open_build(salp_protocol::BuildSessionOpenRequest {
            path: "/project".into(),
            config_path: None,
            options: BuildOptionsDto::default(),
        })
        .await
        .unwrap();
    let build = || {
        service.run_build(salp_protocol::BuildRunRequest {
            session_id: id.clone(),
            tracked: None,
            full: Some(full),
        })
    };
    let error = build().await.unwrap_err();
    assert_eq!(error.code, salp_protocol::ErrorCode::UnmanagedPack);
    assert_eq!(error.overwrite.as_deref(), Some("behavior@minecraft"));
    service
        .handle(Request::Build(BuildRequest::SetProfile(
            salp_protocol::BuildSessionProfileRequest {
                session_id: id.clone(),
                profile: None,
                targets: None,
                overwrite: error.overwrite.clone().map(|rule| vec![rule]),
            },
        )))
        .await
        .unwrap();
    build().await.unwrap();
    // Another foreign pack in the same place needs its own Replace.
    let fs = service.host().admit_project("/project").unwrap().source_fs;
    fs.write(
        camino::Utf8Path::new("target/packs/BP/manifest.json"),
        b"replaced again",
    )
    .await
    .unwrap();
    service
        .apply_build_changes(&id, vec![SessionChange::Path("BP/manifest.json".into())])
        .await
        .unwrap();
    let error = build().await.unwrap_err();
    assert_eq!(error.code, salp_protocol::ErrorCode::UnmanagedPack);
}

#[tokio::test]
async fn saved_only_sessions_ignore_drafts_and_reread_saved_files_and_config_before_builds() {
    let service = Service::new(MemHost::new(&[
        (
            "config.json",
            r#"{"name":"Demo","packs":{"behavior":"BP"}}"#,
        ),
        ("BP/readme.txt", "saved text"),
        ("BP/texture.png", "saved pixels"),
        ("NewBP/readme.txt", "new pack saved text"),
    ]));
    let id = service
        .open_build(salp_protocol::BuildSessionOpenRequest {
            path: "/project".into(),
            config_path: None,
            options: BuildOptionsDto {
                mode: Some(salp_protocol::BuildMode::Production),
                saved_only: Some(true),
                ..Default::default()
            },
        })
        .await
        .unwrap();
    let sources = service
        .state
        .builds
        .lookup(&id)
        .unwrap()
        .saved_source
        .sources
        .clone();
    sources.set_overlays(
        "language-test",
        std::collections::BTreeMap::from([(
            "BP/readme.txt".into(),
            salp_workspace::SourceContent::from("language draft"),
        )]),
    );
    let delta = service
        .apply_build_changes(
            &id,
            vec![
                SessionChange::Entry {
                    path: "BP/readme.txt".into(),
                    kind: Some(ChangeKind::Overlay),
                    source: Some("unsaved text".into()),
                    bytes: None,
                },
                SessionChange::Entry {
                    path: "BP/texture.png".into(),
                    kind: Some(ChangeKind::BinaryOverlay),
                    source: None,
                    bytes: Some(vec![7, 8].into()),
                },
                SessionChange::Entry {
                    path: "config.json".into(),
                    kind: Some(ChangeKind::Overlay),
                    source: Some("invalid unsaved config".into()),
                    bytes: None,
                },
            ],
        )
        .await
        .unwrap();
    assert!(delta.changed.is_empty());
    assert_eq!(delta.revision, 0);
    let Response::Build(BuildResponse::Prepared { permit, .. }) = service
        .handle(Request::Build(BuildRequest::PrepareSession(
            id.clone().into(),
        )))
        .await
        .unwrap()
    else {
        panic!("expected prepared build")
    };
    let initial_revision = permit.revision;
    // Draft changes while prepared leave the saved-source permit valid.
    service
        .apply_build_changes(
            &id,
            vec![SessionChange::Entry {
                path: "BP/readme.txt".into(),
                kind: Some(ChangeKind::Overlay),
                source: Some("another draft".into()),
                bytes: None,
            }],
        )
        .await
        .unwrap();
    service
        .handle(Request::Build(BuildRequest::CommitSession(
            salp_protocol::BuildPermitRequest {
                session_id: id.clone(),
                permit,
            },
        )))
        .await
        .unwrap();
    let fs = service.host().admit_project("/project").unwrap().source_fs;
    assert_eq!(
        fs.read_to_string(camino::Utf8Path::new("target/release/BP/readme.txt"))
            .await
            .unwrap(),
        "saved text"
    );
    assert_eq!(
        fs.read(camino::Utf8Path::new("target/release/BP/texture.png"))
            .await
            .unwrap(),
        b"saved pixels"
    );
    assert_eq!(
        fs.read_to_string(camino::Utf8Path::new("BP/readme.txt"))
            .await
            .unwrap(),
        "saved text"
    );

    fs.write(camino::Utf8Path::new("config.json"), br#"{"name":"Demo","packs":{"behavior":"NewBP"},"salp":{"profiles":{"release":{"target":"custom"}}}}"#).await.unwrap();
    let reconfigured = service.run_build(id.clone().into()).await.unwrap();
    assert!(reconfigured.input_revision > initial_revision);
    assert_eq!(
        fs.read_to_string(camino::Utf8Path::new("custom/NewBP/readme.txt"))
            .await
            .unwrap(),
        "new pack saved text"
    );

    // No explicit apply/watch event is needed for the next saved build.
    fs.write(camino::Utf8Path::new("NewBP/readme.txt"), b"later save")
        .await
        .unwrap();
    service.run_build(id.clone().into()).await.unwrap();
    assert_eq!(
        fs.read_to_string(camino::Utf8Path::new("custom/NewBP/readme.txt"))
            .await
            .unwrap(),
        "later save"
    );
    service.dispose_build(&id).await.unwrap();
    assert_eq!(
        sources
            .snapshot(Some("language-test"))
            .source(camino::Utf8Path::new("BP/readme.txt")),
        Some("language draft")
    );
}

/// A build hands its JSON outputs to the root's language engine: a
/// transformed file's output (here an `@extend`) with the authored text
/// it was built from, so the index can read effective content.
#[tokio::test]
async fn only_development_builds_publish_editor_outputs() {
    use salp_fs::MemFs;

    let host = crate::BrowserHost::new(|| 0);
    host.register_root(
        "project",
        Arc::new(MemFs::with_files([
            (
                "config.json",
                r#"{"name":"Demo","packs":{"behavior":"BP"},"salp":{"build":{"loaders":[{"name":"json","include":["**/*.json"]}]}}}"#,
            ),
            (
                "BP/entities/base.json",
                r#"{"format_version":"1.21.0","minecraft:entity":{"description":{"identifier":"demo:base"}}}"#,
            ),
            (
                "BP/entities/child.json",
                "/** @extend(./base.json) */\n{\"minecraft:entity\":{\"components\":{\"minecraft:health\":{\"value\":5}}}}",
            ),
        ])),
    );
    let sessions = BuildSessions::default();
    let options = BuildOptionsDto {
        mode: Some(salp_protocol::BuildMode::Debug),
        strict: Some(true),
        ..Default::default()
    };
    let id = sessions
        .open_session(&host, "project".into(), None, options)
        .await
        .unwrap();
    let BuildResponse::Prepared {
        stats: preview,
        permit,
    } = sessions
        .handle(&host, BuildRequest::PrepareSession(id.clone().into()))
        .await
        .unwrap()
    else {
        panic!("expected prepared build");
    };
    assert!(preview.published.is_empty());
    assert!(!sessions.dependency_graph(&id).await.unwrap().current);
    let source_id = host.admit_project("project").unwrap().source_id;
    let artifacts = sessions.artifacts.get(&source_id).unwrap();
    let outputs = artifacts.outputs();
    assert_eq!(outputs.generation, 1);
    let child = outputs
        .outputs
        .iter()
        .find(|output| output.path == "BP/entities/child.json")
        .expect("the transformed file is an effective output");
    assert!(child.text.contains("demo:base"), "{}", child.text.as_ref());
    assert!(child.text.contains("minecraft:health"));
    assert!(child
        .authored
        .as_deref()
        .is_some_and(|text| text.contains("@extend")));
    // The base it extends is an input: editing it makes this output stale.
    let base = child
        .inputs
        .iter()
        .find(|(path, _)| path == "BP/entities/base.json")
        .expect("the extended base is an input");
    assert!(base.1.contains("demo:base"));
    let committed = sessions.commit_session(&id, permit).await.unwrap();
    assert!(!committed.published.is_empty());
    assert!(sessions.dependency_graph(&id).await.unwrap().current);
    assert!(Arc::ptr_eq(&outputs, &artifacts.outputs()));

    sessions
        .set_mode(&host, &id, salp_protocol::BuildMode::Production)
        .await
        .unwrap();
    sessions.run(&host, id.clone().into()).await.unwrap();
    assert!(Arc::ptr_eq(&outputs, &artifacts.outputs()));
    let release = host
        .admit_project("project")
        .unwrap()
        .source_fs
        .read_to_string(camino::Utf8Path::new(
            "target/release/BP/entities/child.json",
        ))
        .await
        .unwrap();
    assert!(release.contains("minecraft:health"));

    sessions
        .set_mode(&host, &id, salp_protocol::BuildMode::Debug)
        .await
        .unwrap();
    sessions.run(&host, id.clone().into()).await.unwrap();
    let next = artifacts.outputs();
    assert_eq!(next.generation, outputs.generation + 1);

    let source = "BP/entities/child.json";
    host.admit_project("project")
        .unwrap()
        .source_fs
        .write(camino::Utf8Path::new(source), b"{")
        .await
        .unwrap();
    sessions
        .apply_changes(&id, vec![SessionChange::Path(source.into())])
        .await
        .unwrap();
    assert!(sessions
        .prepare_session(&host, id.clone().into())
        .await
        .is_err());
    assert!(Arc::ptr_eq(&next, &artifacts.outputs()));
    sessions.dispose_session(&id).await.unwrap();
}

#[tokio::test]
async fn incremental_session_rebinds_observed_config_and_preserves_overlays() {
    use camino::Utf8Path;

    let old_config = r#"{"name":"Before","packs":{"behavior":"BP"},"salp":{"build":{"loaders":[{"name":"json","include":["**/*.json"]}]}}}"#;
    let new_config = r#"{"name":"After","packs":{"behavior":"BP"},"salp":{"build":{"loaders":[{"name":"json","include":["**/*.json"]}]}}}"#;
    let file = "BP/entity.json";
    let host = MemHost::new(&[("config.json", old_config), (file, "{}")]);
    let sessions = BuildSessions::default();
    let id = sessions
        .open_session(
            &host,
            "/project".into(),
            None,
            BuildOptionsDto {
                mode: Some(salp_protocol::BuildMode::Debug),
                ..Default::default()
            },
        )
        .await
        .unwrap();
    let build = || sessions.handle(&host, BuildRequest::BuildSession(id.clone().into()));
    build().await.unwrap();
    let admitted = host.admit_project("/project").unwrap();
    let artifacts = sessions.artifacts.get(&admitted.source_id).unwrap();
    let first = artifacts.outputs();
    assert_eq!(first.generation, 1);
    admitted
        .source_fs
        .write(Utf8Path::new("config.json"), new_config.as_bytes())
        .await
        .unwrap();

    sessions
        .apply_changes(
            &id,
            vec![
                SessionChange::Path("config.json".into()),
                SessionChange::Entry {
                    path: file.into(),
                    kind: Some(ChangeKind::Overlay),
                    source: Some(r#"{"overlay":true}"#.into()),
                    bytes: None,
                },
            ],
        )
        .await
        .unwrap();
    build().await.unwrap();
    let written = admitted
        .source_fs
        .read_to_string(Utf8Path::new("target/packs/BP/entity.json"))
        .await
        .unwrap();
    assert!(written.contains("overlay"));
    assert!(Arc::ptr_eq(&artifacts.outputs(), &first));

    sessions
        .apply_changes(
            &id,
            vec![SessionChange::Entry {
                path: file.into(),
                kind: Some(ChangeKind::OverlayRemove),
                source: None,
                bytes: None,
            }],
        )
        .await
        .unwrap();
    build().await.unwrap();
    let updated = artifacts.outputs();
    assert_eq!(updated.generation, first.generation + 1);
    assert!(matches!(
        &updated.provenance,
        Some(salp_source::OutputProvenance::Development { config, editor: None })
            if config.as_ref() == new_config
    ));
    let source = updated
        .outputs
        .iter()
        .find(|output| output.path == file)
        .unwrap();
    assert_eq!(source.text.as_ref(), "{}");
    sessions.dispose_session(&id).await.unwrap();
}

#[tokio::test]
async fn tracked_builds_read_only_reported_changes_after_the_first_build() {
    let host = MemHost::new(&[
        (
            "config.json",
            r#"{"name":"Demo","packs":{"behavior":"BP"},"salp":{"profiles":{"dev":{"target":"out"}}}}"#,
        ),
        ("BP/a.txt", "a"),
        ("BP/b.txt", "b"),
    ]);
    let sessions = BuildSessions::default();
    let options = BuildOptionsDto {
        saved_only: Some(true),
        ..Default::default()
    };
    let id = sessions
        .open_session(&host, "/project".into(), None, options)
        .await
        .unwrap();
    let build = |tracked| {
        let request = salp_protocol::BuildRunRequest {
            session_id: id.clone(),
            tracked: Some(tracked),
            full: None,
        };
        let built = sessions.handle(&host, BuildRequest::BuildSession(request));
        async move {
            match built.await.unwrap() {
                BuildResponse::Stats(stats) => stats.files_written,
                other => panic!("{other:?}"),
            }
        }
    };
    let fs = host.admit_project("/project").unwrap().source_fs;
    let write = |path: &'static str, text: &'static str| {
        let fs = Arc::clone(&fs);
        async move {
            let path = camino::Utf8Path::new(path);
            fs.write_string(path, text).await.unwrap();
        }
    };
    let output = |path: &'static str| {
        let fs = Arc::clone(&fs);
        async move {
            fs.read_to_string(camino::Utf8Path::new(path))
                .await
                .unwrap()
        }
    };
    let tell = |path: &str| {
        let changes = vec![SessionChange::Path(path.into())];
        let (sessions, id) = (&sessions, &id);
        async move { sessions.apply_changes(id, changes).await.unwrap() }
    };
    build(true).await;
    write("BP/a.txt", "new a").await;
    write("BP/b.txt", "new b").await;
    assert_eq!(build(true).await, 0);
    tell("BP/a.txt").await;
    assert_eq!(build(true).await, 1);
    assert_eq!(output("out/BP/a.txt").await, "new a");
    assert_eq!(output("out/BP/b.txt").await, "b");
    assert_eq!(build(false).await, 1);
    assert_eq!(output("out/BP/b.txt").await, "new b");

    // A changed config opens the project anew.
    write(
        "config.json",
        r#"{"name":"Demo","packs":{"behavior":"BP"},"salp":{"profiles":{"dev":{"target":"other"}}}}"#,
    )
    .await;
    write("BP/a.txt", "newer a").await;
    tell("config.json").await;
    build(true).await;
    assert_eq!(output("other/BP/a.txt").await, "newer a");
}

#[tokio::test]
async fn cancelling_while_a_full_build_refreshes_stops_it() {
    let host = MemHost::new(&[
        (
            "config.json",
            r#"{"name":"Demo","packs":{"behavior":"BP"},"salp":{"profiles":{"dev":{"target":"out"}}}}"#,
        ),
        ("BP/a.txt", "a"),
    ]);
    let sessions = BuildSessions::default();
    let options = BuildOptionsDto {
        saved_only: Some(true),
        ..Default::default()
    };
    let id = sessions
        .open_session(&host, "/project".into(), None, options)
        .await
        .unwrap();
    let mut run = salp_protocol::BuildRunRequest::from(id.clone());
    run.full = Some(true);
    let plan = sessions.refresh_for_run(&host, run).await.unwrap();
    sessions.cancel_session(&id);
    assert_code(plan.build().await.unwrap_err(), ErrorCode::Cancelled);
    let fs = host.admit_project("/project").unwrap().source_fs;
    let output = camino::Utf8Path::new("out/BP/a.txt");
    assert!(fs.read(output).await.is_err());

    let next = BuildRequest::BuildSession(id.into());
    sessions.handle(&host, next).await.unwrap();
    assert_eq!(fs.read(output).await.unwrap(), b"a");
}

/// Both ways to build: at once, and prepared for the browser's permit.
#[tokio::test]
async fn full_builds_start_over_once() {
    for prepared in [false, true] {
        let config = r#"{"name":"Demo","packs":{"behavior":"BP"},"salp":{"profiles":{"dev":{"target":"out"}},"build":{"loaders":[{"name":"stamp","include":["**/*.src"]},{"name":"script","include":["BP/scripts/main.js"],"options":{"entry":true}},"json"]}}}"#;
        let host = MemHost::new(&[
            ("config.json", config),
            (
                "salp/extensions/stamp/manifest.json",
                r#"{"id":"stamp","name":"Stamp","version":"1.0.0","contributes":{"loaders":[{"name":"stamp","path":"./stamp.js"}]}}"#,
            ),
            (
                "salp/extensions/stamp/stamp.js",
                "export function load(path, source) { return `one ${source}` }",
            ),
            (
                "node_modules/dep/package.json",
                r#"{"name":"dep","version":"1.0.0","main":"index.js"}"#,
            ),
            (
                "node_modules/dep/index.js",
                "export const dep = 'first dep'",
            ),
            (
                "BP/scripts/main.js",
                "import { dep } from 'dep'; console.warn(dep)",
            ),
            ("BP/a.src", "a"),
            ("BP/b.json", "{}"),
        ]);
        let sessions = BuildSessions::default();
        let options = BuildOptionsDto {
            saved_only: Some(true),
            ..Default::default()
        };
        let id = sessions
            .open_session(&host, "/project".into(), None, options)
            .await
            .unwrap();
        let build = |full: bool| {
            let run = salp_protocol::BuildRunRequest {
                session_id: id.clone(),
                tracked: Some(true),
                full: Some(full),
            };
            let (sessions, host, id) = (&sessions, &host, id.clone());
            async move {
                if !prepared {
                    let built = sessions.handle(host, BuildRequest::BuildSession(run));
                    let BuildResponse::Stats(stats) = built.await? else {
                        panic!("expected stats");
                    };
                    return Ok(stats.files_written);
                }
                let built = sessions.handle(host, BuildRequest::PrepareSession(run));
                let BuildResponse::Prepared { permit, .. } = built.await? else {
                    panic!("expected a prepared build");
                };
                let stats = sessions.commit_session(&id, permit).await?;
                Ok::<_, HostError>(stats.files_written)
            }
        };
        let fs = host.admit_project("/project").unwrap().source_fs;
        let write = |path: &'static str, text: &'static str| {
            let fs = Arc::clone(&fs);
            async move {
                let path = camino::Utf8Path::new(path);
                fs.write_string(path, text).await.unwrap();
            }
        };
        let output = |path: &'static str| {
            let fs = Arc::clone(&fs);
            async move {
                fs.read_to_string(camino::Utf8Path::new(path))
                    .await
                    .unwrap()
            }
        };

        let plugin = "salp/extensions/stamp/stamp.js";
        let all = build(false).await.unwrap();
        assert_eq!(output("out/BP/a.src").await, "one a");
        assert_eq!(build(true).await.unwrap(), all);

        write(
            plugin,
            "export function load(path, source) { return `two ${source}` }",
        )
        .await;
        write(
            "node_modules/dep/index.js",
            "export const dep = 'second dep'",
        )
        .await;
        write("BP/a.src", "unreported").await;
        assert_eq!(build(true).await.unwrap(), all);
        assert_eq!(output("out/BP/a.src").await, "two unreported");
        assert!(output("out/BP/scripts/main.js")
            .await
            .contains("second dep"));

        // Later builds are incremental again.
        assert_eq!(build(false).await.unwrap(), 0);
        write("BP/a.src", "a").await;
        let changes = vec![SessionChange::Path("BP/a.src".into())];
        sessions.apply_changes(&id, changes).await.unwrap();
        assert_eq!(build(false).await.unwrap(), 1);
        assert_eq!(output("out/BP/a.src").await, "two a");

        // An extension that doesn't load leaves the session as it was,
        // except that the next build reads everything.
        write("BP/a.src", "again").await;
        write("salp/extensions/stamp/manifest.json", "{").await;
        assert!(build(true).await.is_err());
        assert_eq!(build(false).await.unwrap(), 1);
        assert_eq!(output("out/BP/a.src").await, "two again");

        // After a full build that fails later, the next one evaluates the
        // whole project but writes only what changed.
        write(
            "salp/extensions/stamp/manifest.json",
            r#"{"id":"stamp","name":"Stamp","version":"1.0.0","contributes":{"loaders":[{"name":"stamp","path":"./stamp.js"}]}}"#,
        )
        .await;
        write(
            plugin,
            "export function load(path, source) { return `three ${source}` }",
        )
        .await;
        write("BP/b.json", "{invalid").await;
        assert!(build(true).await.is_err());
        assert_eq!(output("out/BP/a.src").await, "two again");
        write("BP/b.json", "{}").await;
        let changes = vec![SessionChange::Path("BP/b.json".into())];
        sessions.apply_changes(&id, changes).await.unwrap();
        assert_eq!(build(false).await.unwrap(), 1);
        assert_eq!(output("out/BP/a.src").await, "three again");
        sessions.dispose_session(&id).await.unwrap();
    }
}

#[tokio::test]
async fn saved_only_refresh_keeps_the_admitted_browser_root_and_source_owner() {
    use camino::Utf8Path;
    use salp_fs::MemFs;

    let config = r#"{"name":"Demo","packs":{"behavior":"BP"}}"#;
    let original = Arc::new(MemFs::with_files([
        ("config.json", config),
        ("BP/readme.txt", "original saved source"),
        ("NewBP/readme.txt", "original reconfigured source"),
    ]));
    let replacement = Arc::new(MemFs::with_files([
        ("config.json", config),
        ("BP/readme.txt", "replacement saved source"),
    ]));
    let host = crate::BrowserHost::new(|| 0);
    host.register_root("project", original.clone());
    let sessions = BuildSessions::default();
    let options = || BuildOptionsDto {
        saved_only: Some(true),
        mode: Some(salp_protocol::BuildMode::Production),
        ..Default::default()
    };
    let first = sessions
        .open_session(&host, "project".into(), None, options())
        .await
        .unwrap();
    let first_sources = sessions
        .lookup(&first)
        .unwrap()
        .saved_source
        .sources
        .clone();
    host.unregister_root("project");
    // Temporary worker registrations can be released immediately after open.
    sessions
        .handle(&host, BuildRequest::BuildSession(first.clone().into()))
        .await
        .unwrap();
    assert_eq!(
        original
            .read_to_string(Utf8Path::new("target/release/BP/readme.txt"))
            .await
            .unwrap(),
        "original saved source"
    );

    host.register_root("project", replacement.clone());
    let second = sessions
        .open_session(&host, "project".into(), None, options())
        .await
        .unwrap();
    let second_sources = sessions
        .lookup(&second)
        .unwrap()
        .saved_source
        .sources
        .clone();
    assert!(!Arc::ptr_eq(&first_sources, &second_sources));
    for session_id in [&first, &second] {
        sessions
            .handle(&host, BuildRequest::BuildSession(session_id.clone().into()))
            .await
            .unwrap();
    }
    assert_eq!(
        original
            .read_to_string(Utf8Path::new("target/release/BP/readme.txt"))
            .await
            .unwrap(),
        "original saved source"
    );
    assert_eq!(
        replacement
            .read_to_string(Utf8Path::new("target/release/BP/readme.txt"))
            .await
            .unwrap(),
        "replacement saved source"
    );

    // Config reopen must use both the original saved view and its output FS.
    original.write(Utf8Path::new("config.json"), br#"{"name":"Demo","packs":{"behavior":"NewBP"},"salp":{"profiles":{"release":{"target":"custom"}}}}"#).await.unwrap();
    sessions
        .handle(&host, BuildRequest::BuildSession(first.clone().into()))
        .await
        .unwrap();
    assert_eq!(
        original
            .read_to_string(Utf8Path::new("custom/NewBP/readme.txt"))
            .await
            .unwrap(),
        "original reconfigured source"
    );
    assert!(!replacement
        .exists(Utf8Path::new("custom/NewBP/readme.txt"))
        .await
        .unwrap());
    assert_eq!(first_sources.config().unwrap().packs["behavior"], "NewBP");
    assert_eq!(second_sources.config().unwrap().packs["behavior"], "BP");
    for session_id in [&first, &second] {
        sessions.dispose_session(session_id).await.unwrap();
    }
}

#[tokio::test]
async fn saved_only_refresh_observes_same_length_saves_with_unchanged_timestamps() {
    use camino::Utf8Path;

    let fs = Arc::new(RefreshGateFs {
        inner: salp_fs::MemFs::with_files([
            (
                "config.json",
                r#"{"name":"Demo","packs":{"behavior":"BP"}}"#,
            ),
            ("BP/readme.txt", "first saved"),
        ]),
        read_gate: Mutex::new(None),
    });
    let host = crate::BrowserHost::new(|| 0);
    host.register_root("project", fs.clone());
    let sessions = BuildSessions::default();
    let id = sessions
        .open_session(
            &host,
            "project".into(),
            None,
            BuildOptionsDto {
                mode: Some(salp_protocol::BuildMode::Production),
                saved_only: Some(true),
                ..Default::default()
            },
        )
        .await
        .unwrap();
    let actor = sessions.lookup(&id).unwrap().actor.clone();
    let BuildResponse::Stats(first) = sessions
        .handle(&host, BuildRequest::BuildSession(id.clone().into()))
        .await
        .unwrap()
    else {
        panic!("expected build statistics");
    };
    assert_eq!(
        fs.inner
            .read_to_string(Utf8Path::new("target/release/BP/readme.txt"))
            .await
            .unwrap(),
        "first saved"
    );

    // No watcher event; both versions have equal lengths and fixed stamps.
    fs.inner
        .write(Utf8Path::new("BP/readme.txt"), b"later saved")
        .await
        .unwrap();
    let BuildResponse::Stats(second) = sessions
        .handle(&host, BuildRequest::BuildSession(id.clone().into()))
        .await
        .unwrap()
    else {
        panic!("expected build statistics");
    };
    assert!(second.input_revision > first.input_revision);
    assert_eq!(
        fs.inner
            .read_to_string(Utf8Path::new("target/release/BP/readme.txt"))
            .await
            .unwrap(),
        "later saved"
    );

    // Rereading byte-identical saved sources keeps the retained source state.
    sessions.run(&host, id.clone().into()).await.unwrap();
    let revision = actor
        .call(|entry| Box::pin(async move { entry.session.revision() }))
        .await
        .unwrap();
    assert_eq!(revision, second.input_revision);
    sessions.dispose_session(&id).await.unwrap();
}

type RefreshReadGate = (
    tokio::sync::oneshot::Sender<()>,
    tokio::sync::oneshot::Receiver<()>,
);

struct RefreshGateFs {
    inner: salp_fs::MemFs,
    read_gate: Mutex<Option<RefreshReadGate>>,
}

impl ProjectFs for RefreshGateFs {
    fn read<'a>(&'a self, path: &'a camino::Utf8Path) -> salp_fs::FsFuture<'a, Vec<u8>> {
        Box::pin(async move {
            let gate = if path.as_str() == "BP/readme.txt" {
                self.read_gate.lock().unwrap().take()
            } else {
                None
            };
            if let Some((started, release)) = gate {
                let _ = started.send(());
                let _ = release.await;
            }
            self.inner.read(path).await
        })
    }
    fn metadata<'a>(
        &'a self,
        path: &'a camino::Utf8Path,
    ) -> salp_fs::FsFuture<'a, salp_fs::FsMetadata> {
        Box::pin(async move {
            let mut metadata = self.inner.metadata(path).await?;
            // Browser FSA lastModified has only millisecond precision.
            metadata.modified_ns = Some(123);
            Ok(metadata)
        })
    }
    fn write<'a>(
        &'a self,
        path: &'a camino::Utf8Path,
        bytes: &'a [u8],
    ) -> salp_fs::FsFuture<'a, ()> {
        self.inner.write(path, bytes)
    }
    fn remove_file<'a>(&'a self, path: &'a camino::Utf8Path) -> salp_fs::FsFuture<'a, ()> {
        self.inner.remove_file(path)
    }
    fn create_dir_all<'a>(&'a self, path: &'a camino::Utf8Path) -> salp_fs::FsFuture<'a, ()> {
        self.inner.create_dir_all(path)
    }
    fn remove_dir_all<'a>(&'a self, path: &'a camino::Utf8Path) -> salp_fs::FsFuture<'a, ()> {
        self.inner.remove_dir_all(path)
    }
    fn exists<'a>(&'a self, path: &'a camino::Utf8Path) -> salp_fs::FsFuture<'a, bool> {
        self.inner.exists(path)
    }
    fn is_dir<'a>(&'a self, path: &'a camino::Utf8Path) -> salp_fs::FsFuture<'a, bool> {
        self.inner.is_dir(path)
    }
    fn canonicalize<'a>(
        &'a self,
        path: &'a camino::Utf8Path,
    ) -> salp_fs::FsFuture<'a, camino::Utf8PathBuf> {
        self.inner.canonicalize(path)
    }
    fn read_dir<'a>(
        &'a self,
        path: &'a camino::Utf8Path,
    ) -> salp_fs::FsFuture<'a, Vec<salp_fs::DirEntry>> {
        self.inner.read_dir(path)
    }
}

#[tokio::test]
async fn dispose_interrupts_preparation_but_drains_an_admitted_commit() {
    use futures_util::FutureExt;
    for committing in [false, true] {
        let fs = Arc::new(RefreshGateFs {
            inner: salp_fs::MemFs::with_files([
                (
                    "config.json",
                    r#"{"name":"Demo","packs":{"behavior":"BP"}}"#,
                ),
                ("BP/readme.txt", "saved source"),
            ]),
            read_gate: Mutex::new(None),
        });
        let host = crate::BrowserHost::new(|| 0);
        host.register_root("project", fs.clone());
        let sessions = BuildSessions::default();
        let id = sessions
            .open_session(&host, "project".into(), None, demo_options())
            .await
            .unwrap();
        let permit = if committing {
            Some(
                sessions
                    .prepare_session(&host, id.clone().into())
                    .await
                    .unwrap()
                    .1,
            )
        } else {
            None
        };
        let (started, entered) = tokio::sync::oneshot::channel();
        let (release, held) = tokio::sync::oneshot::channel();
        *fs.read_gate.lock().unwrap() = Some((started, held));
        let actor = sessions.lookup(&id).unwrap().actor.clone();
        let disk = fs.clone();
        let mut blocked = std::pin::pin!(actor.call(move |_| {
            Box::pin(async move {
                disk.read("BP/readme.txt".into()).await.unwrap();
            })
        }));
        if committing {
            assert!(blocked.as_mut().now_or_never().is_none());
        }
        let mut run = Box::pin(async {
            match permit {
                Some(permit) => sessions.commit_session(&id, permit).await,
                None => sessions.run(&host, id.clone().into()).await,
            }
        });
        assert!(run.as_mut().now_or_never().is_none());
        tokio::select! {
            result = &mut run => panic!("build finished before the read gate: {result:?}"),
            started = entered => started.unwrap(),
        }
        let mut close = Box::pin(sessions.dispose_session(&id));
        assert!(close.as_mut().now_or_never().is_none());
        release.send(()).unwrap();
        let result = run.await;
        close.await.unwrap();
        if committing {
            result.unwrap();
            assert_eq!(
                fs.read("out/BP/readme.txt".into()).await.unwrap(),
                b"saved source"
            );
        } else {
            assert_code(result.unwrap_err(), ErrorCode::Cancelled);
            assert!(!fs.exists("out/BP/readme.txt".into()).await.unwrap());
        }
    }
}

#[tokio::test]
async fn cancelled_saved_refresh_reply_keeps_its_actor_lease_until_close_drains() {
    use camino::Utf8Path;
    use futures_util::FutureExt;
    use std::time::Duration;

    let fs = Arc::new(RefreshGateFs {
        inner: salp_fs::MemFs::with_files([
            (
                "config.json",
                r#"{"name":"Demo","packs":{"behavior":"BP"}}"#,
            ),
            ("BP/readme.txt", "saved source"),
        ]),
        read_gate: Mutex::new(None),
    });
    let host = Arc::new(crate::BrowserHost::new(|| 0));
    host.register_root("project", fs.clone());
    let sessions = Arc::new(BuildSessions::default());
    let id = sessions
        .open_session(
            host.as_ref(),
            "project".into(),
            None,
            BuildOptionsDto {
                saved_only: Some(true),
                ..Default::default()
            },
        )
        .await
        .unwrap();
    let actor = sessions.lookup(&id).unwrap().actor.clone();
    let (started, entered) = tokio::sync::oneshot::channel();
    let (release, held) = tokio::sync::oneshot::channel();
    *fs.read_gate.lock().unwrap() = Some((started, held));
    let refresh = {
        let host = host.clone();
        let sessions = sessions.clone();
        let id = id.clone();
        tokio::spawn(async move { sessions.run(host.as_ref(), id.into()).await })
    };
    tokio::time::timeout(Duration::from_secs(10), entered)
        .await
        .unwrap()
        .unwrap();
    refresh.abort();
    assert!(refresh.await.unwrap_err().is_cancelled());
    let mut closing = Box::pin(sessions.dispose_session(&id));
    assert!(closing.as_mut().now_or_never().is_none());
    assert!(sessions.lookup(&id).is_err());
    release.send(()).unwrap();
    tokio::time::timeout(Duration::from_secs(10), closing)
        .await
        .unwrap()
        .unwrap();
    assert!(actor
        .call(|state| Box::pin(async move { state.closed }))
        .await
        .unwrap());
    assert!(!fs
        .inner
        .exists(Utf8Path::new("target/packs/BP/readme.txt"))
        .await
        .unwrap());
}

fn demo_options() -> BuildOptionsDto {
    BuildOptionsDto {
        saved_only: None,
        mode: None,
        strict: None,
        targets: Some(vec!["out".into()]),
        profile: None,
        timings: None,
        no_cache: None,
        overwrite: None,
        memory_outputs: None,
    }
}

#[tokio::test]
async fn abandoning_a_prepare_accepts_edits_again_and_keeps_unpublished_output() {
    let host = demo_host();
    let sessions = BuildSessions::default();
    let id = sessions
        .open_session(&host, "/project".into(), None, demo_options())
        .await
        .unwrap();
    let edit = |source: &str| {
        vec![SessionChange::Entry {
            path: "BP/hello.molang".into(),
            kind: Some(ChangeKind::Overlay),
            source: Some(source.into()),
            bytes: None,
        }]
    };

    let (_, abandoned) = sessions
        .prepare_session(&host, id.clone().into())
        .await
        .unwrap();
    let refused = sessions.apply_changes(&id, edit("math.cos(1)")).await;
    assert_code(refused.unwrap_err(), ErrorCode::InvalidInput);

    for _ in 0..2 {
        sessions
            .abandon_prepared(&id, abandoned.clone())
            .await
            .unwrap();
    }
    assert!(!sessions
        .lookup(&id)
        .unwrap()
        .actor
        .call(|entry| { Box::pin(async move { entry.session.awaits_commit() }) })
        .await
        .unwrap());
    let rejected = sessions
        .commit_session(&id, abandoned.clone())
        .await
        .unwrap_err();
    assert_code(rejected, ErrorCode::InvalidInput);
    sessions
        .apply_changes(&id, edit("math.cos(2)"))
        .await
        .unwrap();
    let (_, permit) = sessions
        .prepare_session(&host, id.clone().into())
        .await
        .unwrap();
    // An old permit leaves the current one valid.
    sessions
        .abandon_prepared(&id, abandoned.clone())
        .await
        .unwrap();
    let stale = sessions.commit_session(&id, abandoned).await.unwrap_err();
    assert_code(stale, ErrorCode::StaleRevision);
    let stats = sessions.commit_session(&id, permit).await.unwrap();
    assert!(stats.files_written >= 1);
    sessions.dispose_session(&id).await.unwrap();
}

/// Replays the exact requests the browser build worker sends when an edit
/// supersedes a prepared build (`packages/ide-runtime` asserts the worker
/// side of the same fixture).
#[tokio::test]
async fn browser_refused_publication_sequence_is_accepted() {
    let fixture: serde_json::Value = serde_json::from_str(include_str!(
        "../../../../fixtures/service/refused-publication.json"
    ))
    .unwrap();
    let service = Service::new(demo_host());
    let Response::Build(salp_protocol::BuildResponse::SessionOpened(opened)) = service
        .handle(Request::Build(salp_protocol::BuildRequest::OpenSession(
            salp_protocol::BuildSessionOpenRequest {
                path: "/project".into(),
                config_path: None,
                options: demo_options(),
            },
        )))
        .await
        .unwrap()
    else {
        panic!("expected an opened session");
    };
    let mut permit = serde_json::Value::Null;
    for step in fixture["requests"].as_array().unwrap() {
        let text = step
            .to_string()
            .replace(
                "\"$SESSION\"",
                &serde_json::to_string(&opened.session_id).unwrap(),
            )
            .replace("\"$PERMIT\"", &permit.to_string());
        let request: Request = serde_json::from_str(&text).unwrap();
        let response = service
            .handle(request)
            .await
            .unwrap_or_else(|error| panic!("{step} was rejected: {error}"));
        if let Response::Build(BuildResponse::Prepared { permit: next, .. }) = response {
            permit = serde_json::to_value(next).unwrap();
        }
    }
}

#[cfg(test)]
mod dependency_graph_tests {
    use super::*;
    use crate::host::ProjectAdmit;
    use crate::test_support::MemHost;
    use salp_protocol::ChangeKind;

    #[tokio::test]
    async fn dependency_graph_is_cold_until_commit_and_never_exposes_stale_or_failed_build_imports()
    {
        let host = MemHost::new(&[
            (
                "config.json",
                r#"{"name":"Graph","packs":{"behaviorPack":"BP"},"salp":{"build":{"loaders":[{"name":"json","include":["**/*.json"]}]}}}"#,
            ),
            (
                "BP/entities/demo.json",
                "/** @import(../shared/base.json) */\n{}",
            ),
            ("BP/shared/base.json", "{\"saved\":true}"),
        ]);
        let sessions = BuildSessions::default();
        let id = sessions
            .open_session(
                &host,
                "/project".into(),
                None,
                BuildOptionsDto {
                    saved_only: Some(true),
                    targets: Some(vec!["out".into()]),
                    no_cache: Some(true),
                    ..Default::default()
                },
            )
            .await
            .unwrap();
        let cold = sessions.dependency_graph(&id).await.unwrap();
        assert!(!cold.built && !cold.current && cold.nodes.is_empty());
        let (_, permit) = sessions
            .prepare_session(&host, id.clone().into())
            .await
            .unwrap();
        assert!(!sessions.dependency_graph(&id).await.unwrap().current);
        sessions.commit_session(&id, permit).await.unwrap();
        let graph = sessions.dependency_graph(&id).await.unwrap();
        assert!(graph.built && graph.current);
        assert_eq!(
            graph
                .nodes
                .iter()
                .find(|node| node.path == "BP/entities/demo.json")
                .unwrap()
                .imports,
            ["BP/shared/base.json"]
        );
        sessions
            .apply_changes(
                &id,
                vec![SessionChange::Entry {
                    path: "BP/entities/demo.json".into(),
                    kind: Some(ChangeKind::Overlay),
                    source: Some("invalid draft".into()),
                    bytes: None,
                }],
            )
            .await
            .unwrap();
        assert!(sessions.dependency_graph(&id).await.unwrap().current);
        let source = host.admit_project("/project").unwrap().source_fs;
        source
            .write(
                camino::Utf8Path::new("BP/entities/demo.json"),
                b"{invalid saved",
            )
            .await
            .unwrap();
        sessions
            .apply_changes(
                &id,
                vec![SessionChange::Path("BP/entities/demo.json".into())],
            )
            .await
            .unwrap();
        let stale = sessions.dependency_graph(&id).await.unwrap();
        assert!(stale.built && !stale.current && stale.nodes.is_empty());
        assert!(sessions.run(&host, id.clone().into()).await.is_err());
        assert!(!sessions.dependency_graph(&id).await.unwrap().current);
        source
            .write(camino::Utf8Path::new("BP/entities/demo.json"), b"{}")
            .await
            .unwrap();
        sessions
            .apply_changes(
                &id,
                vec![SessionChange::Path("BP/entities/demo.json".into())],
            )
            .await
            .unwrap();
        sessions.run(&host, id.clone().into()).await.unwrap();
        let graph = sessions.dependency_graph(&id).await.unwrap();
        assert!(graph.current);
        assert!(graph
            .nodes
            .iter()
            .find(|node| node.path == "BP/entities/demo.json")
            .unwrap()
            .imports
            .is_empty());
        sessions.dispose_session(&id).await.unwrap();
        assert!(sessions.dependency_graph(&id).await.is_err());
    }
}

#[tokio::test]
async fn superseded_refresh_cannot_publish_or_replace_the_newer_permit() {
    let host = demo_host();
    let sessions = BuildSessions::default();
    let id = sessions
        .open_session(&host, "/project".into(), None, demo_options())
        .await
        .unwrap();
    let request = BuildRunRequest::from(id.clone());
    let earlier = sessions
        .refresh_for_run(&host, request.clone())
        .await
        .unwrap();
    let BuildResponse::Prepared { permit, .. } = sessions
        .handle(&host, BuildRequest::PrepareSession(request))
        .await
        .unwrap()
    else {
        panic!()
    };
    assert_code(earlier.build().await.unwrap_err(), ErrorCode::StaleRevision);
    sessions.commit_session(&id, permit).await.unwrap();
    sessions.dispose_session(&id).await.unwrap();
}

#[tokio::test]
async fn superseded_refresh_cannot_publish_after_a_profile_switch() {
    let host = demo_host();
    let sessions = BuildSessions::default();
    let id = sessions
        .open_session(&host, "/project".into(), None, demo_options())
        .await
        .unwrap();
    let mut request = BuildRunRequest::from(id.clone());
    request.full = Some(true);
    let earlier = sessions.refresh_for_run(&host, request).await.unwrap();
    sessions
        .set_mode(&host, &id, salp_protocol::BuildMode::Production)
        .await
        .unwrap();
    assert_code(earlier.build().await.unwrap_err(), ErrorCode::StaleRevision);
    let mode = sessions
        .lookup(&id)
        .unwrap()
        .actor
        .call(|entry| Box::pin(async move { entry.session.mode() }))
        .await
        .unwrap();
    assert_eq!(mode, salp_project_config::BuildMode::Production);
    sessions.dispose_session(&id).await.unwrap();
}

#[tokio::test]
async fn only_a_saved_config_change_invalidates_the_captured_config() {
    let host = demo_host();
    let sessions = BuildSessions::default();
    let id = sessions
        .open_session(&host, "/project".into(), None, demo_options())
        .await
        .unwrap();
    let mut request = BuildRunRequest::from(id.clone());
    request.full = Some(true);
    let fs = host.admit_project("/project").unwrap().source_fs;
    let save =
        |path: &'static str| sessions.apply_changes(&id, vec![SessionChange::Path(path.into())]);

    let plan = sessions
        .refresh_for_run(&host, request.clone())
        .await
        .unwrap();
    fs.write(camino::Utf8Path::new("BP/a.txt"), b"new")
        .await
        .unwrap();
    save("BP/a.txt").await.unwrap();
    plan.build().await.unwrap();

    let plan = sessions.refresh_for_run(&host, request).await.unwrap();
    let updated =
        r#"{"name":"Demo","namespace":"demo","targetVersion":"1.21.1","packs":{"behavior":"BP"}}"#;
    fs.write(camino::Utf8Path::new("config.json"), updated.as_bytes())
        .await
        .unwrap();
    save("config.json").await.unwrap();
    assert_code(plan.build().await.unwrap_err(), ErrorCode::StaleRevision);
    sessions.run(&host, id.clone().into()).await.unwrap();
    let installed = sessions
        .lookup(&id)
        .unwrap()
        .actor
        .call(|entry| Box::pin(async move { entry.config_source.clone() }))
        .await
        .unwrap();
    assert_eq!(installed.as_ref(), updated);
    sessions.dispose_session(&id).await.unwrap();
}

#[tokio::test]
async fn configuration_saved_by_another_session_supersedes_a_captured_plan() {
    let host = demo_host();
    let sessions = BuildSessions::default();
    let id = sessions
        .open_session(&host, "/project".into(), None, demo_options())
        .await
        .unwrap();
    let mut request = BuildRunRequest::from(id.clone());
    request.full = Some(true);
    let plan = sessions.refresh_for_run(&host, request).await.unwrap();
    let updated = r#"{"name":"Changed","namespace":"demo","targetVersion":"1.21.1","packs":{"behavior":"BP"}}"#;
    let handles = sessions.lookup(&id).unwrap();
    handles
        .admitted
        .source_fs
        .write(camino::Utf8Path::new("config.json"), updated.as_bytes())
        .await
        .unwrap();
    // Exactly the LSP save publication, without a build session change.
    handles.saved_source.sources.publish_documents(
        "editor",
        std::iter::once(("config.json".into(), Some(updated.into()))),
        std::iter::empty(),
    );
    drop(handles);
    assert_code(plan.build().await.unwrap_err(), ErrorCode::StaleRevision);
    sessions.run(&host, id.clone().into()).await.unwrap();
    sessions.dispose_session(&id).await.unwrap();
}

#[tokio::test]
async fn run_guard_rejects_a_config_save_while_the_browser_decides() {
    let host = demo_host();
    let sessions = BuildSessions::default();
    let id = sessions
        .open_session(&host, "/project".into(), None, demo_options())
        .await
        .unwrap();
    let (_, permit) = sessions
        .prepare_session(&host, id.clone().into())
        .await
        .unwrap();
    let handles = sessions.lookup(&id).unwrap();
    let updated = r#"{"name":"Changed","packs":{"behavior":"BP"}}"#;
    handles
        .admitted
        .source_fs
        .write("config.json".into(), updated.as_bytes())
        .await
        .unwrap();
    handles.saved_source.sources.publish_documents(
        "editor",
        std::iter::once(("config.json".into(), Some(updated.into()))),
        std::iter::empty(),
    );
    assert_code(
        sessions.commit_session(&id, permit).await.unwrap_err(),
        ErrorCode::StaleRevision,
    );
    assert!(!handles
        .admitted
        .source_fs
        .exists("out/BP/hello.molang".into())
        .await
        .unwrap());
    drop(handles);
    sessions
        .apply_changes(&id, vec![SessionChange::Path("config.json".into())])
        .await
        .unwrap();
    sessions.run(&host, id.clone().into()).await.unwrap();
    sessions.dispose_session(&id).await.unwrap();
}

#[tokio::test]
async fn run_guard_keeps_cancellation_while_waiting_for_the_actor() {
    use futures_util::FutureExt;
    let host = demo_host();
    let sessions = BuildSessions::default();
    let id = sessions
        .open_session(&host, "/project".into(), None, demo_options())
        .await
        .unwrap();
    let actor = sessions.lookup(&id).unwrap().actor.clone();
    let (release, held) = tokio::sync::oneshot::channel();
    let mut blocked =
        std::pin::pin!(actor.call(move |_| Box::pin(async move { held.await.unwrap() })));
    assert!(blocked.as_mut().now_or_never().is_none());
    let mut run = Box::pin(sessions.run(&host, id.clone().into()));
    assert!(run.as_mut().now_or_never().is_none());
    sessions.cancel_session(&id);
    release.send(()).unwrap();
    blocked.await.unwrap();
    assert_code(run.await.unwrap_err(), ErrorCode::Cancelled);
    sessions.run(&host, id.clone().into()).await.unwrap();
    sessions.dispose_session(&id).await.unwrap();
}
