//! Files that a transformer declares in `reads` are read before its users,
//! recorded as their inputs, and can be left out of the output.
use super::common::*;

const CONFIG: &str = r#"{
    "name": "t",
    "packs": { "behaviorPack": "BP" },
    "salp": { "build": { "loaders": [{ "name": "json", "include": ["**/*.json"], "options": { "transformers": ["@parts"] } }] } }
}"#;

const PARTS: [(&str, &str); 2] = [
    (
        "salp/extensions/parts/manifest.json",
        r#"{"id":"parts","name":"Parts","version":"1.0.0","contributes":{"transformers":[{
            "name": "parts", "path": "parts.js", "formats": ["json"],
            "contains": ["\"$part\"", "\"$define\""], "reads": ["**/parts/*.json"]
        }]}}"#,
    ),
    (
        "salp/extensions/parts/parts.js",
        r#"import { dependency, omitFile } from "@salp/build";
        export function apply(path, content, files) {
            if (content.$define) { omitFile(); return content; }
            const part = files.map(dependency).find(file => file?.$define === content.$part);
            if (!part) throw new Error(`unknown part ${content.$part}`);
            return part.value;
        }"#,
    ),
];
const PART: &str = r#"{"$define": "glow", "value": {"level": 10}}"#;
const LAMP: &str = r#"{"$part": "glow"}"#;

fn project(files: &[(&str, &str)]) -> MemFs {
    MemFs::with_files(PARTS.iter().chain(files).copied())
}

async fn lamp_session() -> (Arc<MemFs>, Arc<MemFs>, BuiltinPipeline, ProjectSession) {
    let source = Arc::new(project(&[
        ("BP/parts/glow.json", PART),
        ("BP/entities/lamp.json", LAMP),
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

async fn level(output: &MemFs) -> serde_json::Value {
    json_of(output, "out/BP/entities/lamp.json").await["level"].clone()
}

#[tokio::test]
async fn parts_reach_their_users_and_are_not_written() {
    let (_, output, _, _) = lamp_session().await;
    assert_eq!(level(&output).await, 10);
    assert!(!output
        .exists(Utf8Path::new("out/BP/parts/glow.json"))
        .await
        .unwrap());
}

#[tokio::test]
async fn a_missing_part_fails_the_build() {
    let files = project(&[("BP/entities/lamp.json", LAMP)]);
    let error = build_files(files, CONFIG, BuildMode::Production)
        .await
        .unwrap_err();
    assert!(error.contains("unknown part"), "{error}");
}

/// Editing only the part rebuilds the file that uses it in a retained session.
#[tokio::test]
async fn editing_a_part_rebuilds_its_users() {
    let (source, output, pipeline, mut session) = lamp_session().await;
    let path = Utf8Path::new("BP/parts/glow.json");
    source
        .write(path, PART.replace("10", "3").as_bytes())
        .await
        .unwrap();
    session
        .rebuild(&[path.to_owned()], &pipeline)
        .await
        .unwrap();
    assert_eq!(level(&output).await, 3);
}

/// A user took the paths as arguments when it loaded, so renaming a part
/// reloads it instead of reading the old path.
#[tokio::test]
async fn renaming_a_part_keeps_its_users_building() {
    let (source, output, pipeline, mut session) = lamp_session().await;
    let [old, new] = ["BP/parts/glow.json", "BP/parts/light.json"].map(Utf8Path::new);
    source.remove_file(old).await.unwrap();
    source.write(new, PART.as_bytes()).await.unwrap();
    session
        .rebuild(&[old.to_owned(), new.to_owned()], &pipeline)
        .await
        .unwrap();
    assert_eq!(level(&output).await, 10);
}

/// The transformer binds to the text of an editor, not to the saved bytes.
#[tokio::test]
async fn a_text_overlay_over_binary_saved_bytes_is_transformed() {
    let source = project(&[("BP/parts/glow.json", PART)]);
    source
        .write(Utf8Path::new("BP/a.json"), &[255])
        .await
        .unwrap();
    let source = Arc::new(source);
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
            source: LAMP.into(),
        }])
        .await
        .unwrap();
    session.build(&pipeline).await.unwrap();
    assert_eq!(
        json_of(&output, "out/BP/a.json").await,
        serde_json::json!({"level": 10})
    );
}
