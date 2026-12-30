//! An index over a project's files tells the build after it which of them are
//! clean, so that build parses none of them again.
//! One that writes production files parses each of them once.
#![cfg(all(feature = "build", feature = "language"))]

use salp_fs::{MemFs, ProjectFs};
use salp_project::{BuildOptions, ProjectBuildHost};
use salp_project_config::{BuildMode, TargetPlan};
use std::sync::Arc;

const CONFIG: &str =
    r#"{"name":"test","packs":{"behaviorPack":"BP"},"salp":{"build":{"loaders":["json"]}}}"#;

/// The only test of this binary: the parser counts every parse of the process.
#[tokio::test]
async fn builds_parse_an_untransformed_file_only_to_reformat_it() {
    let native: Arc<dyn ProjectFs> = Arc::new(MemFs::new());
    let paths = (0..100)
        .map(|index| camino::Utf8PathBuf::from(format!("BP/entities/e{index}.json")))
        .collect::<Vec<_>>();
    for (index, path) in paths.iter().enumerate() {
        let text = format!(
            r#"{{ "format_version": "1.21.0", "minecraft:entity": {{ "description": {{ "identifier": "demo:e{index}" }} }} }}"#
        );
        native.write(path, text.as_bytes()).await.unwrap();
    }
    let sources = Arc::new(salp_workspace::WorkspaceSources::default());
    let saved = sources
        .read_shared_batch(native.as_ref(), &paths)
        .await
        .unwrap();
    let mut analysis = salp_analysis::Analysis::try_new().unwrap();
    analysis
        .install_project(salp_analysis::WorkspaceSnapshot {
            root_uri: "file:///workspace".into(),
            config_source: CONFIG.into(),
            files: paths
                .iter()
                .zip(saved)
                .map(|(path, saved)| salp_analysis::WorkspaceFileEntry {
                    bytes: None,
                    path: path.to_string(),
                    source: saved.unwrap().0.revision().unwrap().clone(),
                })
                .collect(),
            revision: 0,
        })
        .unwrap();
    analysis.project_index().unwrap();
    let indexed = salp_json::JsonDocument::parses();
    assert!(indexed >= paths.len(), "the index parsed {indexed} files");

    let config = salp_project_config::parse_project_config(CONFIG).unwrap();
    let options = BuildOptions {
        mode: BuildMode::Debug,
        targets: TargetPlan::folder("out"),
        ..Default::default()
    };
    let mut build = ProjectBuildHost::open(
        sources.filesystem(Arc::clone(&native)),
        Arc::clone(&native),
        &config,
        options,
    )
    .await
    .unwrap();
    let parses = salp_json::JsonDocument::parses();
    let stats = build
        .build(&salp_std::BuiltinPipeline::new())
        .await
        .unwrap();
    assert_eq!(stats.files_written, paths.len());
    assert_eq!(salp_json::JsonDocument::parses() - parses, 0);
    for path in &paths {
        let output = camino::Utf8Path::new("out").join(path);
        assert_eq!(
            native.read(&output).await.unwrap(),
            native.read(path).await.unwrap()
        );
    }

    // Production writes from the parse, so it needs one of each file, and one
    // is enough whether or not the text was seen before.
    for texts in [sources, Default::default()] {
        let parses = salp_json::JsonDocument::parses();
        let options = BuildOptions {
            mode: BuildMode::Production,
            targets: TargetPlan::folder("release"),
            no_cache: true,
            ..Default::default()
        };
        let stats = salp_project::build_with_config(
            texts.filesystem(Arc::clone(&native)),
            Arc::clone(&native),
            &config,
            options,
            &salp_std::BuiltinPipeline::new(),
        )
        .await
        .unwrap();
        assert_eq!(stats.files_discovered, paths.len());
        assert_eq!(salp_json::JsonDocument::parses() - parses, paths.len());
    }
}
