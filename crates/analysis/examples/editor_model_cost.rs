//! Manual editor-model cost probe; reports observations, never timing assertions.
use salp_analysis::{Analysis, WorkspaceFileEntry, WorkspaceSnapshot};
use std::time::Instant;

fn main() {
    let uri = "file:///salp/workspace/BP/entities/demo.json";
    let source = r#"{"format_version":"1.21.0","minecraft:entity":{"description":{"identifier":"demo:entity"},"components":{"minecraft:health":{"value":20}}}}"#;
    let mut analysis = Analysis::try_new().unwrap();
    analysis
        .install_project(WorkspaceSnapshot {
            root_uri: "file:///salp/workspace".into(),
            config_source:
                r#"{"name":"Probe","targetVersion":"1.21.0","packs":{"behaviorPack":"BP"}}"#.into(),
            files: vec![WorkspaceFileEntry {
                bytes: None,
                path: "BP/entities/demo.json".into(),
                source: salp_revision::Revision::from(source),
            }],
            revision: 0,
        })
        .unwrap();
    analysis.open_document(uri.into(), "json".into(), 1, source.into(), true);
    for (name, pointer, recursive, runs) in [
        ("root-shallow", "", false, 3),
        (
            "components-recursive",
            "/minecraft:entity/components",
            true,
            3,
        ),
        ("root-recursive", "", true, 1),
    ] {
        for run in 0..runs {
            let start = Instant::now();
            let models =
                analysis.json_editor_models(uri, &[pointer.into()], recursive, false, None);
            let model = models.models[0].as_deref().unwrap();
            let encoded = serde_json::to_vec(model).unwrap();
            let micros = start.elapsed().as_micros();
            println!(
                "{}",
                serde_json::json!({"case": name,"run":run,"elapsedMicros":micros,
                "bytes":encoded.len(),"properties":model.properties.len(),
                "truncated":model.truncated})
            );
        }
    }
}
