//! Builds that read files with a language extension.
use super::common::*;

const CONFIG: &str = r#"{
    "name": "t",
    "packs": { "behaviorPack": "BP" },
    "salp": { "build": { "loaders": [
        { "name": "json", "include": ["**/*.json"] },
        { "name": "yaml", "include": ["**/*.yaml", "**/*.yml"] }
    ] } }
}"#;

async fn build(files: &[(&str, &str)]) -> Result<Arc<MemFs>, String> {
    build_files(yaml_project(files), CONFIG, BuildMode::Production).await
}

fn yaml_project(files: &[(&str, &str)]) -> MemFs {
    let yaml = salp_extension_host::testing::yaml_extension().expect("the wasm32 target");
    let own = files.iter().map(|(path, text)| (*path, text.as_bytes()));
    MemFs::with_files(own.chain(yaml))
}

#[tokio::test]
async fn yaml_writes_exact_numbers() {
    let path = "BP/number.yml";
    let output = build(&[(path, "large: 9007199254740993\ndecimal: 1.0\n")])
        .await
        .unwrap();
    let built = output
        .read_to_string(Utf8Path::new("out/BP/number.yml.json"))
        .await
        .unwrap();
    let built: serde_json::Value = serde_json::from_str(&built).unwrap();
    assert_eq!(built["large"].as_u64(), Some(9007199254740993));
    assert!(built["decimal"].is_f64());
}

#[tokio::test]
async fn yaml_directives_apply_transformers() {
    let output = build(&[
        ("BP/base.json", r#"{"base": true}"#),
        (
            "BP/item.yaml",
            "# Contact tests@example.test\n# @import(\n#   ./base.json\n# )\nname: apple\n",
        ),
    ])
    .await
    .unwrap();
    let built: serde_json::Value = json_of(&output, "out/BP/item.yaml.json").await;
    assert_eq!(built, serde_json::json!({"base": true, "name": "apple"}));
}

#[tokio::test]
async fn a_language_error_names_the_line() {
    let error = build(&[("BP/bad.yaml", "a: 1\na: 2\n")]).await.unwrap_err();
    assert!(error.contains("line 2"), "{error}");
}

/// A YAML output is indexed at its JSON output path, where no authored JSON
/// exists: it reads its YAML source instead of claiming authored text.
#[tokio::test]
async fn yaml_outputs_read_their_source_and_claim_no_authored_json() {
    let yaml = "minecraft:entity:\n  description:\n    identifier: demo:yaml\n";
    let source = Arc::new(yaml_project(&[("BP/entities/a.yaml", yaml)]));
    let pipeline = plugin_pipeline(&source).await;
    let config = salp_project_config::parse_project_config(CONFIG).unwrap();
    let (_, mut session) = ProjectSession::start(
        source,
        Arc::new(MemFs::new()),
        &config,
        BuildOptions {
            no_cache: true,
            ..folder_options(BuildMode::Production)
        },
        &pipeline,
    )
    .await
    .unwrap();
    let outputs = session.effective_outputs(false);
    let output = outputs
        .iter()
        .find(|output| output.path == "BP/entities/a.yaml.json")
        .unwrap();
    assert!(output.authored.is_none());
    assert_eq!(
        output
            .inputs
            .iter()
            .map(|(path, text)| (path.as_str(), &**text))
            .collect::<Vec<_>>(),
        [("BP/entities/a.yaml", yaml)]
    );
}

/// A YAML document is JSON content, so JSON-only transformers read it.
#[tokio::test]
async fn yaml_headers_run_json_transformers() {
    let output = build(&[
        (
            "salp/extensions/stamp/manifest.json",
            r#"{"id":"stamp","name":"stamp","version":"1","contributes":{
              "transformers":[{"name":"stamp","path":"stamp.js","formats":["json"]}]}}"#,
        ),
        (
            "salp/extensions/stamp/stamp.js",
            "export function apply(path, content) { return { ...content, stamped: true }; }",
        ),
        ("BP/item.yaml", "# @stamp\nname: apple\n"),
    ])
    .await
    .unwrap();
    let built: serde_json::Value = json_of(&output, "out/BP/item.yaml.json").await;
    assert_eq!(built, serde_json::json!({"name": "apple", "stamped": true}));
}
