//! YAML is a bundled extension language: its build output equals what a full
//! YAML reader produces for the YAML pack authoring uses, its leading
//! directives apply transformers, aliases and merge keys copy anchored
//! values, and unsupported YAML is an error, not a guess.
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
    build_plugin(files, CONFIG, BuildMode::Production).await
}

fn numeric(value: serde_json::Value) -> serde_json::Value {
    use serde_json::Value;
    match value {
        Value::Number(number) => serde_json::json!(number.as_f64()),
        Value::Array(items) => Value::Array(items.into_iter().map(numeric).collect()),
        Value::Object(members) => Value::Object(
            members
                .into_iter()
                .map(|(key, value)| (key, numeric(value)))
                .collect(),
        ),
        other => other,
    }
}

/// Documents and what a full YAML reader (serde_yml) read from them.
const DOCUMENTS: &[(&str, &str)] = &[
    (
        "format_version: 1.21.0\nminecraft:entity:\n  description:\n    identifier: demo:yaml\n    is_spawnable: true\n  components:\n    minecraft:health: { value: 20, max: 20 }\n    minecraft:type_family:\n      family: [mob, \"demo\", 'it''s']\n",
        r#"{"format_version":"1.21.0","minecraft:entity":{"description":{"identifier":"demo:yaml","is_spawnable":true},"components":{"minecraft:health":{"value":20,"max":20},"minecraft:type_family":{"family":["mob","demo","it's"]}}}}"#,
    ),
    (
        "---\n# leading comment\nlist:\n- a\n- 2\n- 3.5\n- null\n- ~\n- true\n- key: value\n  other: [1, {x: y}]\n-\n  - nested\nempty:\nquoted: \"tab\\tnew\\nline \\u00e9\"\nhash: value # comment\nurl: http://x.y/z#frag\n",
        r#"{"list":["a",2,3.5,null,null,true,{"key":"value","other":[1,{"x":"y"}]},["nested"]],"empty":null,"quoted":"tab\tnew\nline é","hash":"value","url":"http://x.y/z#frag"}"#,
    ),
    (
        "text: |\n  line one\n    indented\n\n  line three\nfolded: >-\n  a\n  b\n\n  c\nkeep: |+\n  kept\n\nafter: 1\n",
        r#"{"text":"line one\n  indented\n\nline three\n","folded":"a b\nc","keep":"kept\n\n","after":1}"#,
    ),
    (
        "seq_at_key_indent:\n- 1\n- 2\nnegative: -3\nexp: 1e3\nversion: 1.2.3\ncolon_in_value: a:b\n\"quoted key\": 1\n",
        r#"{"seq_at_key_indent":[1,2],"negative":-3,"exp":1000.0,"version":"1.2.3","colon_in_value":"a:b","quoted key":1}"#,
    ),
    (
        "base: &base\n  value: 20\n  max: 20\nhealth: *base\nboosted:\n  <<: *base\n  max: 40\nlist: [&one 1, *one]\n",
        r#"{"base":{"value":20,"max":20},"health":{"value":20,"max":20},"boosted":{"value":20,"max":40},"list":[1,1]}"#,
    ),
];

#[tokio::test]
async fn yaml_outputs_equal_a_full_yaml_reader() {
    for (index, (document, expected)) in DOCUMENTS.iter().enumerate() {
        let path = format!("BP/doc{index}.yaml");
        let output = build(&[(path.as_str(), document)]).await.unwrap();
        let built: serde_json::Value = json_of(&output, &format!("out/{path}.json")).await;
        let expected: serde_json::Value = serde_json::from_str(expected).unwrap();
        // Compare decimal and exponent spellings by their numeric value.
        assert_eq!(numeric(built), numeric(expected), "{document}");
    }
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
async fn unsupported_yaml_is_an_error() {
    for document in [
        "a: *undefined\n",
        "a: !tag 1\n",
        "a: 1\n---\nb: 2\n",
        "a: 1\na: 2\n",
    ] {
        let error = build(&[("BP/bad.yaml", document)]).await.unwrap_err();
        assert!(error.contains("line"), "{document}: {error}");
    }
}

/// A YAML output is indexed at its JSON output path, where no authored JSON
/// exists: it reads its YAML source instead of claiming authored text.
#[tokio::test]
async fn yaml_outputs_read_their_source_and_claim_no_authored_json() {
    let yaml = "minecraft:entity:\n  description:\n    identifier: demo:yaml\n";
    let source = Arc::new(MemFs::with_files([("BP/entities/a.yaml", yaml.as_bytes())]));
    let pipeline = plugin_pipeline(&source).await;
    let config = salp_project_config::parse_project_config(CONFIG).unwrap();
    let (_, session) = ProjectSession::start(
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
    let (outputs, _) = session.effective_outputs(false);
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
