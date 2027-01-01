//! A build session keeps every output's latest bytes as its built packs.

mod support;
use std::sync::Arc;

use camino::Utf8PathBuf;
use salp_fs::{MemFs, ProjectFs};
use salp_project::{BuildChange, BuildOptions, ProjectBuildHost};
use salp_project_config::parse_project_config;
use salp_std::BuiltinPipeline;

#[tokio::test]
async fn built_packs_follow_full_and_incremental_builds() {
    let source = Arc::new(MemFs::with_files([
        ("BP/manifest.json", br#"{"format_version":2}"#.as_slice()),
        ("BP/entities/a.json", br#"{"id":"a"}"#.as_slice()),
        ("BP/entities/b.json", br#"{"id":"b"}"#.as_slice()),
    ]));
    let config = parse_project_config(
        r#"{"name":"t","packs":{"behaviorPack":"BP"},"salp":{"build":{"loaders":[{"name":"json","include":["**/*.json"]}]}}}"#,
    )
    .unwrap();
    let mut session = ProjectBuildHost::open(
        source.clone(),
        Arc::new(MemFs::new()),
        &config,
        support::options(),
    )
    .await
    .unwrap();
    assert!(session.built_files().is_none());
    let pipeline = BuiltinPipeline::new();
    session.build(&pipeline).await.unwrap();
    let built = session.built_files().unwrap();
    assert_eq!(
        built.keys().cloned().collect::<Vec<_>>(),
        [
            "BP/entities/a.json",
            "BP/entities/b.json",
            "BP/manifest.json"
        ]
    );

    source
        .write(
            camino::Utf8Path::new("BP/entities/a.json"),
            br#"{"id":"edited"}"#,
        )
        .await
        .unwrap();
    source
        .remove_file(camino::Utf8Path::new("BP/entities/b.json"))
        .await
        .unwrap();
    session
        .apply_changes(&[
            BuildChange::Upsert(Utf8PathBuf::from("BP/entities/a.json")),
            BuildChange::Remove(Utf8PathBuf::from("BP/entities/b.json")),
        ])
        .await
        .unwrap();
    // Until the edits are built, the built packs would miss them.
    assert!(session.built_files().is_none());
    session.build(&pipeline).await.unwrap();
    let built = session.built_files().unwrap();
    assert_eq!(
        built.keys().cloned().collect::<Vec<_>>(),
        ["BP/entities/a.json", "BP/manifest.json"]
    );
    let a: serde_json::Value = serde_json::from_slice(&built["BP/entities/a.json"]).unwrap();
    assert_eq!(a["id"], "edited");
}

#[tokio::test]
async fn a_script_may_import_one_that_sorts_after_it() {
    let fs = Arc::new(MemFs::with_files([
        (
            "BP/manifest.json",
            br#"{"modules":[{"type":"script","entry":"scripts/main.js"}]}"#.as_slice(),
        ),
        (
            "BP/scripts/main.ts",
            b"import { x } from './x'; console.log(x);",
        ),
        ("BP/scripts/x.ts", b"export const x: number = 1;"),
    ]));
    let config = parse_project_config(r#"{"name":"demo","packs":{"behaviorPack":"BP"},"salp":{"build":{"loaders":["json","script"]}}}"#).unwrap();
    let mut session =
        ProjectBuildHost::open(fs.clone(), fs.clone(), &config, BuildOptions::default())
            .await
            .unwrap();
    session.build(&BuiltinPipeline::new()).await.unwrap();
    let built = session.built_files().unwrap();
    assert_eq!(
        built.keys().collect::<Vec<_>>(),
        ["BP/manifest.json", "BP/scripts/main.js"]
    );

    // A partial build can discover another dependency outside the pack.
    let entry = Utf8PathBuf::from("BP/scripts/main.ts");
    fs.write(
        camino::Utf8Path::new("shared.ts"),
        b"console.log('outside');",
    )
    .await
    .unwrap();
    fs.write(&entry, b"import './x'; import '../../shared.ts';")
        .await
        .unwrap();
    session
        .apply_changes(&[BuildChange::Upsert(entry)])
        .await
        .unwrap();
    let stats = session.build(&BuiltinPipeline::new()).await.unwrap();
    let built = session.built_files().unwrap();
    assert_eq!(stats.input_revision, session.revision());
    assert!(std::str::from_utf8(&built["BP/scripts/main.js"])
        .unwrap()
        .contains("outside"));
}
