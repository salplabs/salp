//! The bundled `$loop` plugin runs through the public plugin API: bound to
//! the built-in `json` format and only on files containing `"$loop"`.
use super::common::*;

const CONFIG: &str = r#"{
    "name": "t",
    "packs": { "behaviorPack": "BP" },
    "salp": { "build": { "loaders": [{ "name": "json", "include": ["**/*.json"], "options": { "transformers": ["@loop"] } }] } }
}"#;

async fn build(files: &[(&str, &str)], mode: BuildMode) -> Result<Arc<MemFs>, String> {
    build_plugin(files, CONFIG, mode).await
}

#[tokio::test]
async fn loop_expands_templates_into_the_containing_object() {
    let entity = r#"{
        "format_version": "1.21.0",
        "minecraft:entity": {
            "description": { "identifier": "demo:painter" },
            "events": {
                "$loop": {
                    "as": "color",
                    "in": ["red", "blue"],
                    "template": {
                        "demo:paint_{{color}}": { "add": { "component_groups": ["demo:{{color}}"] } }
                    }
                },
                "demo:paint_blue": { "remove": {} }
            },
            "components": {
                "$loop": { "in": 2, "template": { "demo:slot_{{i}}": { "index": "{{i}}" } } }
            }
        }
    }"#;
    for mode in [BuildMode::Production, BuildMode::Debug] {
        let output = build(&[("BP/entities/painter.json", entity)], mode)
            .await
            .unwrap();
        let built = json_of(&output, "out/BP/entities/painter.json").await;
        let events = &built["minecraft:entity"]["events"];
        assert_eq!(
            events["demo:paint_red"],
            serde_json::json!({"add": {"component_groups": ["demo:red"]}})
        );
        // A member written next to `$loop` wins over its expansion.
        assert_eq!(events["demo:paint_blue"], serde_json::json!({"remove": {}}));
        assert!(events.get("$loop").is_none());
        let components = &built["minecraft:entity"]["components"];
        // An exact `{{i}}` keeps the item's type.
        assert_eq!(components["demo:slot_1"], serde_json::json!({"index": 1}));
    }
}

#[tokio::test]
async fn loops_nest_and_files_without_loop_are_left_alone() {
    let nested = r#"{"grid": {"$loop": {"as": "x", "in": {"from": 1, "to": 2}, "template": {
        "row_{{x}}": {"$loop": {"as": "y", "in": ["a"], "template": {"cell_{{x}}_{{y}}": "{{x}}{{y}}"}}}
    }}}}"#;
    // Text is kept byte for byte: the plugin never runs on this file.
    let plain = "{ \"untouched\" :  true }";
    let output = build(
        &[("BP/nested.json", nested), ("BP/plain.json", plain)],
        BuildMode::Debug,
    )
    .await
    .unwrap();
    assert_eq!(
        json_of(&output, "out/BP/nested.json").await,
        serde_json::json!({"grid": {"row_1": {"cell_1_a": "1a"}, "row_2": {"cell_2_a": "2a"}}})
    );
    assert_eq!(
        output
            .read_to_string(Utf8Path::new("out/BP/plain.json"))
            .await
            .unwrap(),
        plain
    );
}

#[tokio::test]
async fn an_invalid_loop_fails_the_build_instead_of_emitting_the_file() {
    let error = build(
        &[(
            "BP/bad.json",
            r#"{"$loop": {"in": "nope", "template": {}}}"#,
        )],
        BuildMode::Production,
    )
    .await
    .unwrap_err();
    assert!(error.contains("$loop"), "{error}");
}

#[tokio::test]
async fn a_text_overlay_over_binary_saved_bytes_keeps_the_loop_binding() {
    let source = Arc::new(MemFs::with_files([("BP/a.json", vec![255])]));
    let output = Arc::new(MemFs::new());
    let pipeline = plugin_pipeline(&source).await;
    let config = salp_project_config::parse_project_config(CONFIG).unwrap();
    let mut session = ProjectSession::open(
        source,
        output.clone(),
        &config,
        BuildOptions {
            no_cache: true,
            ..folder_options(BuildMode::Production)
        },
    )
    .await
    .unwrap();
    session
        .apply_changes(&[ProjectChange::EditorOverlay {
            path: "BP/a.json".into(),
            source: r#"{"$loop":{"in":2,"template":{"slot_{{i}}":"{{i}}"}}}"#.into(),
        }])
        .await
        .unwrap();
    session.build(&pipeline).await.unwrap();
    assert_eq!(
        json_of(&output, "out/BP/a.json").await,
        serde_json::json!({"slot_0": 0, "slot_1": 1})
    );
}
