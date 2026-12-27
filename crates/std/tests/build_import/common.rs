//! End-to-end build tests with MemFs.

pub use std::sync::Arc;

pub use camino::{Utf8Path, Utf8PathBuf};
pub use salp_fs::{MemFs, PathMapExt, PathSetExt, ProjectFs, ProjectFsExt};
pub use salp_project::{build_project, BuildOptions, MemoryOutputState};
pub use salp_project::{BuildChange as ProjectChange, ProjectBuildHost as ProjectSession};
pub use salp_project_config::BuildMode;
pub use salp_std::{BuiltinPipeline, PluginRegistry};

pub(super) fn folder_options(mode: BuildMode) -> BuildOptions {
    BuildOptions {
        mode,
        targets: salp_project_config::TargetPlan::folder("out"),
        ..Default::default()
    }
}

pub(super) fn memory_options(mode: BuildMode) -> BuildOptions {
    BuildOptions {
        memory_outputs: Some(Arc::new(MemoryOutputState::default())),
        ..folder_options(mode)
    }
}

pub(super) const JSON_CONFIG: &str = r#"{
    "name": "t",
    "packs": { "behaviorPack": "BP" },
    "salp": { "build": { "loaders": [{ "name": "json", "include": ["**/*.json"] }] } }
}"#;

pub(super) const PACK_CONTENTS_CONFIG: &str = r#"{
    "name": "t",
    "packs": { "behaviorPack": "BP" },
    "salp": { "build": { "finalizers": [{"name":"packContents"}], "loaders": [{ "name": "json", "include": ["**/*.json"] }] } }
}"#;

pub(super) fn json_config() -> salp_project_config::ProjectConfig {
    salp_project_config::parse_project_config(JSON_CONFIG).unwrap()
}

pub(super) async fn plugin_pipeline(source: &MemFs) -> BuiltinPipeline {
    BuiltinPipeline::with_plugins(PluginRegistry::load(source).await.unwrap())
}

pub(super) async fn json_of(output: &MemFs, path: &str) -> serde_json::Value {
    let text = output.read_to_string(Utf8Path::new(path)).await.unwrap();
    serde_json::from_str(&text).unwrap()
}

pub(super) async fn build_plugin(
    files: &[(&str, &str)],
    config: &str,
    mode: BuildMode,
) -> Result<Arc<MemFs>, String> {
    let source = Arc::new(MemFs::with_files(files.iter().copied()));
    let output = Arc::new(MemFs::new());
    let pipeline = plugin_pipeline(&source).await;
    build_project(
        source,
        output.clone(),
        config,
        folder_options(mode),
        &pipeline,
    )
    .await
    .map_err(|error| error.to_string())?;
    Ok(output)
}
