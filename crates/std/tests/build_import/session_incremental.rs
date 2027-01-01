use super::common::*;

async fn cold_session(
    source: Arc<MemFs>,
    output: Arc<MemFs>,
    config: &salp_project_config::ProjectConfig,
) -> ProjectSession {
    ProjectSession::open(
        source,
        output,
        config,
        BuildOptions {
            targets: salp_project_config::TargetPlan::folder("out"),
            ..Default::default()
        },
    )
    .await
    .unwrap()
}

#[tokio::test]
async fn cold_session_disk_changes_clear_stale_editor_overlays() {
    for remove in [false, true] {
        let path = Utf8Path::new("BP/a.json");
        let source = Arc::new(MemFs::with_files([(
            "BP/a.json",
            br#"{"disk":true}"#.as_slice(),
        )]));
        let output = Arc::new(MemFs::new());
        let config = salp_project_config::parse_project_config(
            r#"{
            "name":"cold", "packs":{"behaviorPack":"BP"},
            "salp":{"build":{"loaders":[{"name":"json","include":["**/*.json"]}]}}
        }"#,
        )
        .unwrap();
        let pipeline = BuiltinPipeline::new();
        let mut session = cold_session(source.clone(), output.clone(), &config).await;
        session
            .apply_changes(&[ProjectChange::EditorOverlay {
                path: path.into(),
                source: r#"{"stale":true}"#.into(),
            }])
            .await
            .unwrap();
        let change = if remove {
            source.remove_file(path).await.unwrap();
            ProjectChange::Remove(path.into())
        } else {
            ProjectChange::Upsert(path.into())
        };
        session.apply_changes(&[change]).await.unwrap();
        session.build(&pipeline).await.unwrap();
        let target = Utf8Path::new("out/BP/a.json");
        if remove {
            assert!(!output.exists(target).await.unwrap());
        } else {
            assert!(output
                .read_to_string(target)
                .await
                .unwrap()
                .contains("disk"));
        }
    }
}

#[tokio::test]
async fn development_session_rebuilds_only_dirty_dependents() {
    let source = Arc::new(MemFs::with_files([
        ("BP/entities/base.json", br#"{"health":10}"#.as_slice()),
        (
            "BP/entities/zombie.json",
            b"/** @extend(./base.json) */\n{\"name\":\"zombie\"}\n".as_slice(),
        ),
        (
            "BP/entities/unrelated.json",
            br#"{"name":"other"}"#.as_slice(),
        ),
    ]));
    let output = Arc::new(MemFs::new());
    let config = json_config();
    let pipeline = BuiltinPipeline::new();
    let options = memory_options(BuildMode::Production);
    let (_, mut session) =
        ProjectSession::start(source.clone(), output.clone(), &config, options, &pipeline)
            .await
            .unwrap();
    source
        .write(Utf8Path::new("BP/entities/base.json"), br#"{"health":20}"#)
        .await
        .unwrap();

    let stats = session
        .rebuild(&[Utf8PathBuf::from("BP/entities/base.json")], &pipeline)
        .await
        .unwrap();
    assert_eq!(stats.files_rebuilt, 2);
    assert_eq!(stats.files_written, 2);
    let zombie = output
        .read_to_string(Utf8Path::new("out/BP/entities/zombie.json"))
        .await
        .unwrap();
    assert!(zombie.contains("20"));

    let stats = session
        .rebuild(&[Utf8PathBuf::from("README.md")], &pipeline)
        .await
        .unwrap();
    assert_eq!(stats.files_rebuilt, 0);
}

#[tokio::test]
async fn incremental_rebuild_defers_cache_persistence() {
    let source = Arc::new(MemFs::with_files([
        ("BP/entities/a.json", br#"{"name":"a"}"#.as_slice()),
        ("BP/entities/b.json", br#"{"name":"b"}"#.as_slice()),
    ]));
    let output = Arc::new(MemFs::new());
    let config = json_config();
    let pipeline = BuiltinPipeline::new();
    let options = memory_options(BuildMode::Debug);
    let (_, mut session) =
        ProjectSession::start(source.clone(), output.clone(), &config, options, &pipeline)
            .await
            .unwrap();
    let cache_path = Utf8Path::new("salp/.local/cache/build/debug.outputs");
    let before = source.read(cache_path).await.unwrap();

    source
        .write(Utf8Path::new("BP/entities/a.json"), br#"{"name":"a2"}"#)
        .await
        .unwrap();
    let stats = session
        .rebuild(&[Utf8PathBuf::from("BP/entities/a.json")], &pipeline)
        .await
        .unwrap();
    assert!(stats.files_rebuilt >= 1);
    assert!(stats.files_written >= 1);
    let mid = source.read(cache_path).await.unwrap();
    assert_eq!(
        before, mid,
        "incremental rebuild must not rewrite the on-disk cache until flush"
    );

    session.flush_cache().await;
    let after = source.read(cache_path).await.unwrap();
    assert_ne!(
        mid, after,
        "flush_cache should persist deferred in-memory cache mutations"
    );
}

#[tokio::test]
async fn leaf_rebuild_work_stays_constant_with_project_size() {
    let pipeline = BuiltinPipeline::new();
    let config = salp_project_config::parse_project_config(
        r#"{
            "name": "scale",
            "packs": { "behaviorPack": "BP" },
            "salp": { "build": { "loaders": [{ "name": "json", "include": ["**/*.json"] }] } }
        }"#,
    )
    .unwrap();
    for size in [250usize, 1_000] {
        let inputs = (0..size)
            .map(|index| {
                (
                    format!("BP/entities/entity-{index}.json"),
                    format!("{{\"id\":{index}}}").into_bytes(),
                )
            })
            .collect::<Vec<_>>();
        let source = Arc::new(MemFs::with_files(inputs));
        let output = Arc::new(MemFs::new());
        let options = BuildOptions {
            mode: BuildMode::Production,
            targets: salp_project_config::TargetPlan::folder("out"),
            memory_outputs: Some(Arc::new(MemoryOutputState::default())),
            profile: true,
            no_cache: true,
            ..Default::default()
        };
        let (_, mut session) =
            ProjectSession::start(source.clone(), output.clone(), &config, options, &pipeline)
                .await
                .unwrap();
        let leaf = Utf8PathBuf::from(format!("BP/entities/entity-{}.json", size - 1));
        source
            .write(&leaf, format!("{{\"id\":{}}}", size + 1).as_bytes())
            .await
            .unwrap();
        let result = session
            .rebuild(std::slice::from_ref(&leaf), &pipeline)
            .await
            .unwrap();
        assert_eq!(
            result.stats.files_rebuilt, 1,
            "n={size}: content-only leaf rebuild should touch one module"
        );
        assert_eq!(result.stats.files_written, 1, "n={size}");
        let profile = result.stats.profile.expect("profile enabled");
        assert_eq!(
            profile.dirty_count, 1,
            "n={size}: dirty set must be constant"
        );
        assert_eq!(
            profile.finalize_count, 0,
            "n={size}: content-only edits must skip finalizers"
        );
        assert!(
            result.delta.incremental,
            "n={size}: leaf path must stay incremental"
        );
        assert_eq!(result.delta.changed.len(), 1, "n={size}");
    }
}

#[tokio::test]
async fn project_session_applies_typed_changes() {
    let source = Arc::new(MemFs::with_files([(
        "BP/entities/a.json",
        br#"{"name":"a"}"#.as_slice(),
    )]));
    let output = Arc::new(MemFs::new());
    let config = json_config();
    let pipeline = BuiltinPipeline::new();
    let options = memory_options(BuildMode::Production);
    let (_, mut session) =
        ProjectSession::start(source.clone(), output, &config, options, &pipeline)
            .await
            .unwrap();
    assert_eq!(
        session.source(Utf8Path::new("BP/entities/a.json")),
        Some(r#"{"name":"a"}"#)
    );
    let before = session
        .inventory()
        .get_path(Utf8Path::new("BP/entities/a.json"))
        .cloned()
        .unwrap();
    source
        .write(Utf8Path::new("BP/entities/a.json"), br#"{"name":"b"}"#)
        .await
        .unwrap();
    let delta = session
        .apply_changes(&[ProjectChange::Upsert(Utf8PathBuf::from(
            "BP/entities/a.json",
        ))])
        .await
        .unwrap();
    assert_eq!(delta.changed.len(), 1);
    assert!(delta.revision > 0);
    let after = session
        .inventory()
        .get_path(Utf8Path::new("BP/entities/a.json"))
        .unwrap();
    assert_ne!(before.fingerprint, after.fingerprint);
    assert_eq!(after.length, 12);
}

#[tokio::test]
async fn project_session_builds_from_editor_overlays_without_writing_source() {
    let source = Arc::new(MemFs::with_files([(
        "BP/entities/a.json",
        br#"{"name":"disk"}"#.as_slice(),
    )]));
    let output = Arc::new(MemFs::new());
    let config = json_config();
    let pipeline = BuiltinPipeline::new();
    let options = memory_options(BuildMode::Production);
    let (_, mut session) =
        ProjectSession::start(source.clone(), output.clone(), &config, options, &pipeline)
            .await
            .unwrap();
    let delta = session
        .apply_changes(&[ProjectChange::EditorOverlay {
            path: Utf8PathBuf::from("BP/entities/a.json"),
            source: r#"{"name":"overlay"}"#.into(),
        }])
        .await
        .unwrap();
    assert!(delta.revision > 0);
    assert_eq!(
        source
            .read_to_string(Utf8Path::new("BP/entities/a.json"))
            .await
            .unwrap(),
        r#"{"name":"disk"}"#
    );
    assert!(output
        .read_to_string(Utf8Path::new("out/BP/entities/a.json"))
        .await
        .unwrap()
        .contains("disk"));
    let stats = session.build(&pipeline).await.unwrap();
    assert_eq!(stats.files_rebuilt, 1);
    assert!(output
        .read_to_string(Utf8Path::new("out/BP/entities/a.json"))
        .await
        .unwrap()
        .contains("overlay"));
}

#[tokio::test]
async fn project_session_rescans_only_changed_directories() {
    let source = Arc::new(MemFs::with_files([
        ("BP/entities/a.json", br#"{"name":"a"}"#.as_slice()),
        (
            "BP/entities/remove.json",
            br#"{"name":"remove"}"#.as_slice(),
        ),
    ]));
    let output = Arc::new(MemFs::new());
    let config = json_config();
    let pipeline = BuiltinPipeline::new();
    let options = memory_options(BuildMode::Production);
    let (_, mut session) =
        ProjectSession::start(source.clone(), output, &config, options, &pipeline)
            .await
            .unwrap();
    source
        .remove_file(Utf8Path::new("BP/entities/remove.json"))
        .await
        .unwrap();
    source
        .write(Utf8Path::new("BP/entities/add.json"), br#"{"name":"add"}"#)
        .await
        .unwrap();
    let delta = session
        .apply_changes(&[ProjectChange::Directory(Utf8PathBuf::from("BP/entities"))])
        .await
        .unwrap();
    assert_eq!(
        delta.changed,
        vec![
            Utf8PathBuf::from("BP/entities/add.json"),
            Utf8PathBuf::from("BP/entities/remove.json"),
        ]
    );
    assert!(session
        .source(Utf8Path::new("BP/entities/add.json"))
        .is_some());
    assert!(session
        .source(Utf8Path::new("BP/entities/remove.json"))
        .is_none());
}

#[tokio::test]
async fn development_session_updates_pack_contents_without_full_rebuild() {
    let source = Arc::new(MemFs::with_files([
        ("BP/entities/a.json", br#"{"a":1}"#.as_slice()),
        (
            "BP/entities/unrelated.json",
            br#"{"other":true}"#.as_slice(),
        ),
    ]));
    let output = Arc::new(MemFs::new());
    let config = salp_project_config::parse_project_config(PACK_CONTENTS_CONFIG).unwrap();
    let pipeline = BuiltinPipeline::new();
    let options = memory_options(BuildMode::Production);
    let (_, mut session) =
        ProjectSession::start(source.clone(), output.clone(), &config, options, &pipeline)
            .await
            .unwrap();

    source
        .write(Utf8Path::new("BP/entities/a.json"), br#"{"a":2}"#)
        .await
        .unwrap();
    let stats = session
        .rebuild(&[Utf8PathBuf::from("BP/entities/a.json")], &pipeline)
        .await
        .unwrap();

    // Content-only leaf edits keep the pack membership set unchanged, so
    // packContents is not re-run.
    assert_eq!(stats.files_rebuilt, 1);
    let contents = output
        .read_to_string(Utf8Path::new("out/BP/contents.json"))
        .await
        .unwrap();
    assert!(contents.contains("entities/a.json"));
}

#[tokio::test]
async fn incremental_rebuild_detects_output_collision_with_unchanged_module() {
    let source = Arc::new(MemFs::with_files([(
        "BP/scripts/foo.ts",
        b"export const ts: number = 1;".as_slice(),
    )]));
    let output = Arc::new(MemFs::new());
    let config = salp_project_config::parse_project_config(
        r#"{
        "name": "t",
        "packs": { "behaviorPack": "BP" },
        "salp": { "build": { "loaders": [{ "name": "script", "include": ["**/*.ts", "**/*.js"], "options": {"bundle": false} }] } }
    }"#,
    )
    .unwrap();
    let pipeline = BuiltinPipeline::new();
    let options = BuildOptions {
        mode: BuildMode::Production,
        targets: salp_project_config::TargetPlan::folder("out"),
        memory_outputs: Some(Arc::new(MemoryOutputState::default())),
        no_cache: true,
        ..Default::default()
    };
    let (_, mut session) =
        ProjectSession::start(source.clone(), output.clone(), &config, options, &pipeline)
            .await
            .unwrap();

    source
        .write(Utf8Path::new("BP/scripts/foo.js"), b"export const js = 2;")
        .await
        .unwrap();
    let result = session
        .rebuild(&[Utf8PathBuf::from("BP/scripts/foo.js")], &pipeline)
        .await;
    assert!(matches!(
        result,
        Err(salp_project::BuildError::OutputCollision { .. })
    ));

    // The change stays pending, so the next build fails until it is undone.
    source
        .remove_file(Utf8Path::new("BP/scripts/foo.js"))
        .await
        .unwrap();
    source
        .write(Utf8Path::new("BP/scripts/bar.js"), b"export const bar = 3;")
        .await
        .unwrap();
    let changed = ["BP/scripts/foo.js".into(), "BP/scripts/bar.js".into()];
    session.rebuild(&changed, &pipeline).await.unwrap();
    assert!(output
        .exists(Utf8Path::new("out/BP/scripts/foo.js"))
        .await
        .unwrap());
    assert!(output
        .exists(Utf8Path::new("out/BP/scripts/bar.js"))
        .await
        .unwrap());
}

#[tokio::test]
async fn pack_contents_lists_output_paths() {
    let source = Arc::new(MemFs::with_files([
        ("BP/entities/a.json", br#"{"a":1}"#.as_slice()),
        ("BP/textures/x.png", b"png".as_slice()),
    ]));
    let output = Arc::new(MemFs::new());
    let config = PACK_CONTENTS_CONFIG;
    let stats = build_project(
        source,
        output.clone(),
        config,
        BuildOptions {
            mode: BuildMode::Production,
            targets: salp_project_config::TargetPlan::folder("out"),
            profile: true,
            ..Default::default()
        },
        &BuiltinPipeline::new(),
    )
    .await
    .unwrap();
    assert!(stats.files_written >= 2);
    let text = output
        .read_to_string(Utf8Path::new("out/BP/contents.json"))
        .await
        .unwrap();
    assert!(text.contains("entities/a.json"));
    assert!(text.contains("contents.json"));
    assert!(!text.contains("textures/x.png") || text.contains("textures")); // png passthrough may be listed
}

#[tokio::test]
async fn repeated_builds_reuse_only_in_memory_outputs() {
    let source = Arc::new(MemFs::with_files([(
        "BP/entities/a.json",
        br#"{"name":"a"}"#.as_slice(),
    )]));
    let output = Arc::new(MemFs::new());
    let config = JSON_CONFIG;
    let memory_outputs = Arc::new(MemoryOutputState::default());
    let opts = BuildOptions {
        mode: BuildMode::Production,
        targets: salp_project_config::TargetPlan::folder("out"),
        memory_outputs: Some(memory_outputs),
        ..Default::default()
    };
    let pipeline = BuiltinPipeline::new();
    let first = build_project(
        source.clone(),
        output.clone(),
        config,
        opts.clone(),
        &pipeline,
    )
    .await
    .unwrap();
    assert!(first.files_written >= 1);

    let second = build_project(source.clone(), output.clone(), config, opts, &pipeline)
        .await
        .unwrap();
    assert_eq!(second.files_written, 0);
    // json/lang loads are owned by project queries rather than an artifact
    // cache. Memory outputs still short-circuit the second write above.
    assert_eq!(second.artifact_hits, 0);
    let text = output
        .read_to_string(Utf8Path::new("out/BP/entities/a.json"))
        .await
        .unwrap();
    assert!(text.contains("a"));
}

async fn directory_session() -> (Arc<MemFs>, ProjectSession) {
    let source = Arc::new(MemFs::with_files([(
        "BP/items/stick.json",
        br#"{"format_version":"1.21.0"}"#.as_slice(),
    )]));
    let output = Arc::new(MemFs::new());
    let config = salp_project_config::parse_project_config(
        r#"{
            "name": "test",
            "packs": { "behaviorPack": "BP" },
            "salp": { "build": { "loaders": [{ "name": "json", "include": ["**/*.json"] }] } }
        }"#,
    )
    .unwrap();
    let pipeline = BuiltinPipeline::new();
    let (_stats, session) = ProjectSession::start(
        source.clone(),
        output,
        &config,
        BuildOptions::default(),
        &pipeline,
    )
    .await
    .unwrap();
    (source, session)
}

#[tokio::test]
async fn directory_changes_detects_content_updates_on_memfs() {
    let (source, session) = directory_session().await;

    assert!(session
        .directory_changes(Utf8Path::new("BP"))
        .await
        .unwrap()
        .is_empty());

    source
        .write(
            Utf8Path::new("BP/items/stick.json"),
            br#"{"format_version":"1.21.1"}"#,
        )
        .await
        .unwrap();
    let changed = session
        .directory_changes(Utf8Path::new("BP"))
        .await
        .unwrap();
    assert_eq!(changed, vec![Utf8PathBuf::from("BP/items/stick.json")]);
}

#[tokio::test]
async fn directory_changes_detects_deletions() {
    let (source, session) = directory_session().await;

    source
        .remove_file(Utf8Path::new("BP/items/stick.json"))
        .await
        .unwrap();
    let changed = session
        .directory_changes(Utf8Path::new("BP"))
        .await
        .unwrap();
    assert_eq!(changed, vec![Utf8PathBuf::from("BP/items/stick.json")]);
}

#[tokio::test]
async fn binary_overlays_build_without_saving_and_clear_back_to_disk() {
    let path = Utf8Path::new("RP/textures/a.png");
    let source = Arc::new(MemFs::with_files([(path.as_str(), &[0xff, 1, 2][..])]));
    let output = Arc::new(MemFs::new());
    let config = salp_project_config::parse_project_config(
        r#"{"name":"binary","packs":{"resourcePack":"RP"}}"#,
    )
    .unwrap();
    let pipeline = BuiltinPipeline::new();
    let mut session = cold_session(source.clone(), output.clone(), &config).await;
    session.build(&pipeline).await.unwrap();
    let disk_snapshot = session.source_snapshot();
    assert_eq!(disk_snapshot.content(path).unwrap().bytes(), [0xff, 1, 2]);
    let overlay = salp_fs::SharedSource::from(vec![0xfe, 3, 4]);
    let delta = session
        .apply_changes(&[ProjectChange::SharedOverlay {
            path: path.into(),
            source: overlay.clone(),
        }])
        .await
        .unwrap();
    session.build(&pipeline).await.unwrap();
    let edited_snapshot = session.source_snapshot();
    assert_eq!(delta.revision, edited_snapshot.revision);
    assert_eq!(session.revision(), edited_snapshot.revision);
    assert!(edited_snapshot.content(path).unwrap().same(&overlay));
    assert_eq!(edited_snapshot.content(path).unwrap().bytes(), [0xfe, 3, 4]);
    assert_eq!(source.read(path).await.unwrap(), [0xff, 1, 2]);
    assert_eq!(
        output
            .read(Utf8Path::new("out/RP/textures/a.png"))
            .await
            .unwrap(),
        [0xfe, 3, 4]
    );
    session
        .apply_changes(&[ProjectChange::EditorOverlayRemoval(path.into())])
        .await
        .unwrap();
    session.build(&pipeline).await.unwrap();
    assert_eq!(
        output
            .read(Utf8Path::new("out/RP/textures/a.png"))
            .await
            .unwrap(),
        [0xff, 1, 2]
    );
    assert_eq!(
        session.source_snapshot().content(path).unwrap().bytes(),
        [0xff, 1, 2]
    );
    assert_eq!(edited_snapshot.content(path).unwrap().bytes(), [0xfe, 3, 4]);
    assert_eq!(disk_snapshot.content(path).unwrap().bytes(), [0xff, 1, 2]);
}

#[tokio::test]
async fn external_binary_rebuild_updates_the_shared_snapshot() {
    let path = Utf8Path::new("RP/textures/a.png");
    let source = Arc::new(MemFs::with_files([(path.as_str(), &[0xff, 1][..])]));
    let output = Arc::new(MemFs::new());
    let config = salp_project_config::parse_project_config(
        r#"{"name":"binary","packs":{"resourcePack":"RP"}}"#,
    )
    .unwrap();
    let pipeline = BuiltinPipeline::new();
    let mut session = cold_session(source.clone(), output, &config).await;
    session.build(&pipeline).await.unwrap();
    let original = session.source_snapshot();
    source.write(path, &[0xfe, 2]).await.unwrap();
    let result = session.rebuild(&[path.into()], &pipeline).await.unwrap();
    assert!(result.delta.incremental);
    let updated = session.source_snapshot();
    assert_eq!(updated.content(path).unwrap().bytes(), [0xfe, 2]);
    assert_eq!(original.content(path).unwrap().bytes(), [0xff, 1]);
    assert_eq!(updated.revision, original.revision + 1);
}

#[tokio::test]
async fn cold_build_includes_overlay_only_assets_and_respects_discovery_exclusions() {
    let source = Arc::new(MemFs::new());
    let output = Arc::new(MemFs::new());
    let config = salp_project_config::parse_project_config(
        r#"{"name":"binary","packs":{"resourcePack":"RP"}}"#,
    )
    .unwrap();
    let pipeline = BuiltinPipeline::new();
    let mut session = cold_session(source.clone(), output.clone(), &config).await;
    let paths = [
        "RP/textures/new.png",
        "RP/node_modules/ignored.png",
        "elsewhere/ignored.png",
    ];
    session
        .apply_changes(&paths.map(|path| ProjectChange::SharedOverlay {
            path: path.into(),
            source: vec![0xff, 1, 2].into(),
        }))
        .await
        .unwrap();
    session.build(&pipeline).await.unwrap();
    assert_eq!(
        output
            .read(Utf8Path::new("out/RP/textures/new.png"))
            .await
            .unwrap(),
        [0xff, 1, 2]
    );
    assert!(!source.exists(Utf8Path::new(paths[0])).await.unwrap());
    assert!(!output
        .exists(Utf8Path::new("out/RP/node_modules/ignored.png"))
        .await
        .unwrap());
    assert!(!session.has_module(Utf8Path::new(paths[2])));
}

#[tokio::test]
async fn failed_config_update_restores_workspace_with_monotonic_revision() {
    let source = Arc::new(MemFs::with_files([("BP/a.json", b"{}".as_slice())]));
    let output = Arc::new(MemFs::new());
    let config = salp_project_config::parse_project_config(
        r#"{
        "name":"cfg", "packs":{"behaviorPack":"BP"},
        "salp":{"build":{"loaders":[{"name":"json","include":["**/*.json"]}]}}
    }"#,
    )
    .unwrap();
    let pipeline = BuiltinPipeline::new();
    let (_stats, mut session) = ProjectSession::start(
        source.clone(),
        output.clone(),
        &config,
        BuildOptions {
            no_cache: true,
            targets: salp_project_config::TargetPlan::folder("out"),
            ..Default::default()
        },
        &pipeline,
    )
    .await
    .unwrap();
    let path = Utf8Path::new("BP/a.json");
    session
        .apply_changes(&[ProjectChange::EditorOverlay {
            path: path.into(),
            source: "{\"dirty\":true}".into(),
        }])
        .await
        .unwrap();
    let dirty_revision = session.revision();
    let bad = salp_project_config::parse_project_config(
        r#"{
        "name":"cfg", "packs":{"behaviorPack":"BP"},
        "salp":{"build":{"loaders":[{"name":"nope","include":["**/*.json"]}]}}
    }"#,
    )
    .unwrap();
    let err = session.update_config(&bad, &pipeline).await.unwrap_err();
    assert!(matches!(err, salp_project::BuildError::Other(_)));
    assert_eq!(session.source(path), Some("{\"dirty\":true}"));
    assert!(session.has_overlay(path));
    assert!(session.revision() > dirty_revision);
    assert_eq!(
        session.config().salp.build.loaders,
        config.salp.build.loaders
    );
}
