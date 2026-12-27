//! Map `salp_project_config::ProjectConfig` onto Bedrock index settings.

use salp_fs::normalize_pack_path;
use salp_project_config::ProjectConfig;

use crate::{BedrockProjectSettings, PackRoots};

/// Convert project configuration into the shared project-index settings used
/// by lint, LSP, and retained project sessions.
pub fn bedrock_project_settings(config: &ProjectConfig) -> BedrockProjectSettings {
    BedrockProjectSettings {
        namespace: config.namespace.clone(),
        target_version: config.target_version.clone(),
        experimental_gameplay: config.experimental_gameplay.clone().unwrap_or_default(),
        bds_project: config.bds_project,
        declared: config
            .salp
            .check
            .defined_elsewhere
            .iter()
            .flatten()
            .map(|(list, names)| (list.clone(), names.iter().cloned().collect()))
            .collect(),
    }
}

/// Map project pack folder paths onto bridge pack-type ids for lightning scripts.
pub fn bedrock_pack_roots(config: &ProjectConfig) -> PackRoots {
    let mut roots = PackRoots::default();
    for (pack_id, path) in &config.packs {
        let normalized = normalize_pack_path(path);
        let normalized = normalized.trim_end_matches('/').to_owned();
        match pack_id.as_str() {
            "behaviorPack" => roots.behavior_pack = Some(normalized),
            "resourcePack" => roots.resource_pack = Some(normalized),
            "skinPack" => roots.skin_pack = Some(normalized),
            "worldTemplate" => roots.world_template = Some(normalized),
            _ => {}
        }
    }
    roots
}
