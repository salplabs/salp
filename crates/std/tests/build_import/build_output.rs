use super::common::*;

#[tokio::test]
async fn debug_injects_tellraw_into_entity_events() {
    let source = Arc::new(MemFs::with_files([(
        "BP/entities/zombie.json",
        br#"/** @debug */
{
  "minecraft:entity": {
    "description": { "identifier": "demo:zombie" },
    "events": {
      "demo:spawn": { "add": { "component_groups": ["a"] } }
    }
  }
}
"#
        .as_slice(),
    )]));
    let output = Arc::new(MemFs::new());
    let config = JSON_CONFIG;
    build_project(
        source,
        output.clone(),
        config,
        folder_options(BuildMode::Production),
        &BuiltinPipeline::new(),
    )
    .await
    .unwrap();
    let text = output
        .read_to_string(Utf8Path::new("out/BP/entities/zombie.json"))
        .await
        .unwrap();
    assert!(text.contains("tellraw"));
    assert!(text.contains("demo:spawn"));
}

#[tokio::test]
async fn profile_pack_name_rewrites_output() {
    let source = Arc::new(MemFs::with_files([(
        "BP/entities/a.json",
        br#"{"ok":true}"#.as_slice(),
    )]));
    let output = Arc::new(MemFs::new());
    let config = r#"{
        "name": "t",
        "packs": { "behaviorPack": "BP" },
        "salp": {
            "build": {
                "loaders": [{ "name": "json", "include": ["**/*.json"] }]
            },
            "profiles": {
                "release": {
                    "target": "out",
                    "packFolder": "[pack]_built"
                }
            }
        }
    }"#;
    let profile = salp_project_config::parse_project_config(config)
        .unwrap()
        .profile(salp_project_config::RELEASE_PROFILE)
        .unwrap();
    build_project(
        source,
        output.clone(),
        config,
        BuildOptions {
            mode: profile.mode,
            targets: salp_project_config::TargetPlan::for_profile(
                &profile,
                profile.mode,
                Arc::new(salp_project_config::target::NoTargetResolver),
            )
            .unwrap(),
            strict: false,
            memory_outputs: None,
            profile: false,
            trust_output: false,
            no_cache: false,
            overwrite: Vec::new(),
            evaluate_only: false,
        },
        &BuiltinPipeline::new(),
    )
    .await
    .unwrap();
    let text = output
        .read_to_string(Utf8Path::new("out/BP_built/entities/a.json"))
        .await
        .unwrap();
    assert!(text.contains("ok"));
}

#[tokio::test]
async fn build_prunes_only_stale_salp_outputs() {
    let source = Arc::new(MemFs::with_files([(
        "BP/entities/a.json",
        br#"{"ok":true}"#.as_slice(),
    )]));
    let output = Arc::new(MemFs::with_files([("out/notes.txt", b"keep".as_slice())]));
    let config = JSON_CONFIG;
    let options = folder_options(BuildMode::Production);
    let pipeline = BuiltinPipeline::new();

    build_project(
        source.clone(),
        output.clone(),
        config,
        options.clone(),
        &pipeline,
    )
    .await
    .unwrap();
    assert!(output.exists(Utf8Path::new("out/notes.txt")).await.unwrap());
    source
        .remove_file(Utf8Path::new("BP/entities/a.json"))
        .await
        .unwrap();
    let stats = build_project(source, output.clone(), config, options, &pipeline)
        .await
        .unwrap();

    assert_eq!(stats.files_pruned, 1);
    assert!(!output
        .exists(Utf8Path::new("out/BP/entities/a.json"))
        .await
        .unwrap());
    assert!(output.exists(Utf8Path::new("out/notes.txt")).await.unwrap());
}

#[tokio::test]
async fn build_rejects_output_collisions() {
    let source = Arc::new(MemFs::with_files([
        (
            "BP/scripts/foo.ts",
            b"export const ts: number = 1;".as_slice(),
        ),
        ("BP/scripts/foo.js", b"export const js = 2;".as_slice()),
    ]));
    let config = r#"{
        "name": "t",
        "packs": { "behaviorPack": "BP" },
        "salp": { "build": { "loaders": [{ "name": "script", "include": ["**/*.ts", "**/*.js"], "options": {"bundle": false} }] } }
    }"#;
    let result = build_project(
        source,
        Arc::new(MemFs::new()),
        config,
        folder_options(BuildMode::Production),
        &BuiltinPipeline::new(),
    )
    .await;

    assert!(matches!(
        result,
        Err(salp_project::BuildError::OutputCollision { .. })
    ));
}

#[tokio::test]
async fn strict_build_does_not_write_outputs() {
    let source = Arc::new(MemFs::with_files([(
        "BP/entities/a.json",
        br#"{"ok":true}"#.as_slice(),
    )]));
    let output = Arc::new(MemFs::new());
    let config = r#"{
        "name": "t",
        "packs": { "behaviorPack": "BP" },
        "salp": { "build": { "loaders": [
            { "name": "json", "include": ["**/*.json"] },
            { "name": "json", "include": ["BP/**/*.json"] }
        ] } }
    }"#;
    let result = build_project(
        source,
        output.clone(),
        config,
        BuildOptions {
            mode: BuildMode::Production,
            targets: salp_project_config::TargetPlan::folder("out"),
            strict: true,
            ..Default::default()
        },
        &BuiltinPipeline::new(),
    )
    .await;

    assert!(matches!(
        result,
        Err(salp_project::BuildError::Strict { .. })
    ));
    assert!(!output
        .exists(Utf8Path::new("out/BP/entities/a.json"))
        .await
        .unwrap());
}
