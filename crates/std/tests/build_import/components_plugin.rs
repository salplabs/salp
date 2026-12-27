//! Custom components are a bundled plugin: definitions are read through the
//! declared `reads`, ordered before their users, recorded as inputs, and not
//! written to the pack.
use super::common::*;

const CONFIG: &str = r#"{
    "name": "t",
    "packs": { "behaviorPack": "BP" },
    "salp": { "build": { "loaders": [{ "name": "json", "include": ["**/*.json"], "options": { "transformers": ["@components"] } }] } }
}"#;

const GLOWING: &str = r#"{"$component_definition": {
    "name": "demo:glowing",
    "parameters": { "level": 15, "color": "white" },
    "template": { "minecraft:entity": {
        "components": { "minecraft:light": { "level": "{{level}}", "tint": "{{color}}_light" } },
        "events": { "demo:glow_{{color}}": {} }
    } }
}}"#;

const LAMP: &str = r#"{
    "format_version": "1.21.0",
    "minecraft:entity": {
        "description": { "identifier": "demo:lamp" },
        "components": {
            "$component:demo:glowing": { "level": 10 },
            "minecraft:health": { "value": 5 }
        }
    }
}"#;

async fn build(files: &[(&str, &str)]) -> Result<Arc<MemFs>, String> {
    build_plugin(files, CONFIG, BuildMode::Production).await
}

async fn lamp_session() -> (Arc<MemFs>, Arc<MemFs>, BuiltinPipeline, ProjectSession) {
    let source = Arc::new(MemFs::with_files([
        ("BP/components/glowing.json", GLOWING.as_bytes()),
        ("BP/entities/lamp.json", LAMP.as_bytes()),
    ]));
    let output = Arc::new(MemFs::new());
    let config = salp_project_config::parse_project_config(CONFIG).unwrap();
    let pipeline = plugin_pipeline(&source).await;
    let options = BuildOptions {
        mode: BuildMode::Production,
        targets: salp_project_config::TargetPlan::folder("out"),
        no_cache: true,
        ..Default::default()
    };
    let (_, session) =
        ProjectSession::start(source.clone(), output.clone(), &config, options, &pipeline)
            .await
            .unwrap();
    (source, output, pipeline, session)
}

#[tokio::test]
async fn components_expand_into_their_users_and_definitions_are_not_written() {
    let output = build(&[
        ("BP/components/glowing.json", GLOWING),
        ("BP/entities/lamp.json", LAMP),
    ])
    .await
    .unwrap();
    let lamp: serde_json::Value = json_of(&output, "out/BP/entities/lamp.json").await;
    let entity = &lamp["minecraft:entity"];
    assert_eq!(
        entity["components"]["minecraft:light"],
        serde_json::json!({"level": 10, "tint": "white_light"})
    );
    assert_eq!(
        entity["components"]["minecraft:health"],
        serde_json::json!({"value": 5})
    );
    assert!(entity["components"]
        .get("$component:demo:glowing")
        .is_none());
    assert_eq!(entity["events"], serde_json::json!({"demo:glow_white": {}}));
    assert!(!output
        .exists(Utf8Path::new("out/BP/components/glowing.json"))
        .await
        .unwrap());
}

#[tokio::test]
async fn an_unknown_component_fails_the_build() {
    let error = build(&[("BP/entities/lamp.json", LAMP)]).await.unwrap_err();
    assert!(error.contains("unknown component"), "{error}");
}

/// A definition is a recorded input of its users: editing only the
/// definition rebuilds the file that uses it in a retained session.
#[tokio::test]
async fn editing_a_definition_rebuilds_its_users() {
    let (source, output, pipeline, mut session) = lamp_session().await;
    source
        .write(
            Utf8Path::new("BP/components/glowing.json"),
            GLOWING
                .replace("\"level\": 15", "\"level\": 3")
                .replace("\"{{level}}\"", "\"{{level}}\", \"edited\": true")
                .as_bytes(),
        )
        .await
        .unwrap();
    session
        .rebuild(
            &[Utf8PathBuf::from("BP/components/glowing.json")],
            &pipeline,
        )
        .await
        .unwrap();
    let lamp: serde_json::Value = json_of(&output, "out/BP/entities/lamp.json").await;
    assert_eq!(
        lamp["minecraft:entity"]["components"]["minecraft:light"]["edited"],
        serde_json::json!(true)
    );
}

/// A user took the definition paths as arguments when it loaded, so renaming
/// a definition reloads it instead of reading the old path.
#[tokio::test]
async fn renaming_a_definition_keeps_its_users_building() {
    let (source, output, pipeline, mut session) = lamp_session().await;
    source
        .remove_file(Utf8Path::new("BP/components/glowing.json"))
        .await
        .unwrap();
    source
        .write(
            Utf8Path::new("BP/components/light.json"),
            GLOWING.as_bytes(),
        )
        .await
        .unwrap();
    session
        .rebuild(
            &[
                Utf8PathBuf::from("BP/components/glowing.json"),
                Utf8PathBuf::from("BP/components/light.json"),
            ],
            &pipeline,
        )
        .await
        .unwrap();
    let lamp: serde_json::Value = json_of(&output, "out/BP/entities/lamp.json").await;
    assert_eq!(
        lamp["minecraft:entity"]["components"]["minecraft:light"]["level"],
        serde_json::json!(10)
    );
}
