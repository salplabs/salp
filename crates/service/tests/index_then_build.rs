//! How often a file is parsed while it is open, indexed and built.
//!
//! The editor and the index share one parse of an open file. The index then
//! tells the debug build which texts are clean, so it parses none of them. A
//! production build writes from the parse and makes one of each file.
#![cfg(all(feature = "build", feature = "language"))]

use salp_fs::{MemFs, ProjectFs};
use salp_project::{BuildOptions, ProjectBuildHost};
use salp_project_config::{BuildMode, TargetPlan};
use std::sync::Arc;

const CONFIG: &str =
    r#"{"name":"test","packs":{"behaviorPack":"BP"},"salp":{"build":{"loaders":["json"]}}}"#;

/// The only test of this binary: the parser counts every parse of the process.
#[tokio::test]
async fn an_open_indexed_and_built_file_is_parsed_once_and_once_more_for_production() {
    let native: Arc<dyn ProjectFs> = Arc::new(MemFs::new());
    // Few enough that no thread reads ahead, which would parse during the count.
    let paths = (0..20)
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
    let saved = saved
        .into_iter()
        .map(|saved| saved.unwrap().0.revision().unwrap().clone())
        .collect::<Vec<_>>();
    let install = || {
        let mut analysis = salp_analysis::Analysis::try_new().unwrap();
        let files = paths.iter().zip(&saved);
        let files = files.map(|(path, text)| salp_analysis::WorkspaceFileEntry {
            bytes: None,
            path: path.to_string(),
            source: text.clone(),
        });
        analysis
            .install_project(salp_analysis::WorkspaceSnapshot {
                root_uri: "file:///workspace".into(),
                config_source: CONFIG.into(),
                files: files.collect(),
                revision: 0,
            })
            .unwrap();
        analysis
    };
    // The first index of a process also parses rules of the bundled data.
    install().project_index().unwrap();

    let mut analysis = install();
    let parses = salp_json::JsonDocument::parses();
    let uri = format!("file:///workspace/{}", paths[0]);
    analysis.open_document(uri, "json".into(), 1, saved[0].to_string(), false);
    analysis.project_index().unwrap();
    assert_eq!(salp_json::JsonDocument::parses() - parses, paths.len());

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
