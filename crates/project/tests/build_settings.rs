//! What the build settings of the Visual Editor write means the same to a build.
//! `buildSettings.test.ts` in the IDE checks that each choice writes these comments.

mod support;
use std::sync::Arc;

use camino::Utf8Path;
use salp_fs::{MemFs, ProjectFs};
use salp_project::ProjectBuildHost;
use salp_project_config::parse_project_config;
use salp_std::BuiltinPipeline;
use serde_json::Value;

const FILES: [(&str, &str); 3] = [
    ("a.json", r#"{"from":["a"],"stats":{"health":1,"speed":1}}"#),
    ("b.json", r#"{"from":["b"],"stats":0}"#),
    ("c.json", r#"{"from":["c"]}"#),
];
const BEE: &str = r#"{"from":["bee"],"stats":{"health":3},"own":true}"#;

#[tokio::test]
async fn a_build_does_what_the_settings_say() {
    let config = parse_project_config(
        r#"{"name":"test","packs":{"behaviorPack":"BP"},"salp":{"build":{"loaders":[{"name":"json","include":["**/*.json"]}]}}}"#,
    )
    .unwrap();
    let cases: Vec<Value> = serde_json::from_str(include_str!("build_settings.json")).unwrap();
    for case in cases {
        let name = &case["name"];
        let bee = format!("/* {} */\n{BEE}", case["expected"].as_str().unwrap());
        let files = FILES.into_iter().chain([("bee.json", bee.as_str())]);
        let files: Vec<_> = files
            .map(|(name, text)| (format!("BP/entities/{name}"), text))
            .collect();
        let output = Arc::new(MemFs::new());
        ProjectBuildHost::open(
            Arc::new(MemFs::with_files(files)),
            output.clone(),
            &config,
            support::options(),
        )
        .await
        .unwrap()
        .build(&BuiltinPipeline::new())
        .await
        .unwrap();

        let built = output
            .read(Utf8Path::new("out/BP/entities/bee.json"))
            .await
            .unwrap();
        let built: Value = serde_json::from_slice(&built).unwrap();
        assert_eq!(built, case["compiled"], "{name}");
        let mut published = Vec::new();
        for file in ["a.json", "b.json", "bee.json", "c.json"] {
            let path = format!("out/BP/entities/{file}");
            if output.exists(Utf8Path::new(&path)).await.unwrap() {
                published.push(file);
            }
        }
        assert_eq!(Value::from(published), case["published"], "{name}");
    }
}
