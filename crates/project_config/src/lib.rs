//! Discovery and lightweight parsing of the Bedrock project-config standard.
//!
//! This crate intentionally stays below the build engine so language tooling
//! can locate project context without depending on `salp_project`.

pub mod builtins;
pub mod config;
pub mod extension;
pub mod keep;
mod naming;
pub mod output;
pub mod pack_paths;
pub mod profile;
pub mod reload;
pub mod rules;
pub mod target;
pub use config::*;
pub use naming::{archive_name, ArchiveName, ArchivePack, PackNaming};
pub use profile::{
    Profile, ProfileError, CI_PROFILE, DEVICE_PROFILE, DEV_PROFILE, RELEASE_PROFILE, SERVER_PROFILE,
};
pub use rules::RuleSet;
pub use target::{
    strip_pack_root, OutputTargets, OverwriteRule, PackKind, TargetEntry, TargetName, TargetPlan,
    TargetResolver,
};

mod requires;
mod versions;

use std::collections::BTreeMap;
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};

use serde::Deserialize;

/// Author shape accepted by the project-config standard.
pub use salp_protocol::ProjectAuthor as StandardProjectAuthor;

/// The Salp settings [`StandardProjectConfig`] reads. Others are ignored, so
/// these still apply while the rest of the config is wrong.
#[derive(Debug, Clone, Default, PartialEq, Deserialize)]
pub struct StandardSalpConfig {
    #[serde(default)]
    pub check: StandardCheckConfig,
    #[serde(default)]
    pub format: StandardFormatConfig,
}

#[derive(Debug, Clone, Default, PartialEq, Deserialize)]
pub struct StandardCheckConfig {
    #[serde(default)]
    pub rules: Option<BTreeMap<String, RuleConfig>>,
}

#[derive(Debug, Clone, Default, PartialEq, Deserialize)]
pub struct StandardFormatConfig {
    #[serde(default)]
    pub indent: Option<IndentSetting>,
}

pub use requires::{
    compare_versions, evaluate_requires, parse_version_parts, RequiresCacheKey, RequiresContext,
    RequiresEvaluation, RequiresFailure,
};
pub use versions::MinecraftVersions;

/// Fields shared by editor and language tooling.
#[derive(Debug, Clone, Default, PartialEq, Deserialize)]
pub struct StandardProjectConfig {
    #[serde(default, deserialize_with = "config::deserialize_authors")]
    pub authors: Option<Vec<StandardProjectAuthor>>,
    #[serde(
        default,
        rename = "targetVersion",
        deserialize_with = "versions::target_version"
    )]
    pub target_version: Option<String>,
    pub namespace: Option<String>,
    #[serde(default, rename = "experimentalGameplay")]
    pub experimental_gameplay: Option<BTreeMap<String, bool>>,
    #[serde(default, rename = "bdsProject")]
    pub bds_project: Option<bool>,
    #[serde(default)]
    pub salp: Option<StandardSalpConfig>,
}

static PROJECT_CONFIG_CACHE: OnceLock<Mutex<HashMap<PathBuf, Option<PathBuf>>>> = OnceLock::new();

/// Find the closest project-standard `config.json` at or above `path`.
///
/// `path` may name either a file in the project or a directory.
pub fn find_project_config(path: &Path) -> Option<PathBuf> {
    let lookup = if path.is_dir() {
        path.to_path_buf()
    } else {
        path.parent()?.to_path_buf()
    };
    if let Some(cached) = PROJECT_CONFIG_CACHE
        .get_or_init(|| Mutex::new(HashMap::new()))
        .lock()
        .expect("project config cache lock")
        .get(&lookup)
        .cloned()
    {
        return cached;
    }
    let result = find_project_config_uncached(&lookup);
    PROJECT_CONFIG_CACHE
        .get_or_init(|| Mutex::new(HashMap::new()))
        .lock()
        .expect("project config cache lock")
        .insert(lookup, result.clone());
    result
}

fn find_project_config_uncached(path: &Path) -> Option<PathBuf> {
    let mut directory = if path.is_dir() {
        path.to_path_buf()
    } else {
        path.parent()?.to_path_buf()
    };
    loop {
        let candidate = directory.join("config.json");
        if candidate.is_file() {
            return Some(candidate);
        }
        directory = directory.parent()?.to_path_buf();
    }
}

/// Drop cached discovery results after a config file is created, removed, or
/// renamed. Callers that watch the project can invalidate this once per batch.
pub fn clear_project_config_cache() {
    if let Some(cache) = PROJECT_CONFIG_CACHE.get() {
        cache.lock().expect("project config cache lock").clear();
    }
}

/// Read the standard language-tooling fields from the closest `config.json`.
/// JSONC comments are accepted, matching Salp's main project config parser.
pub fn load_standard_config(path: &Path) -> Option<StandardProjectConfig> {
    let config_path = find_project_config(path)?;
    let source = std::fs::read_to_string(config_path).ok()?;
    salp_json::from_str(&source).ok()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_standard_fields_from_jsonc() {
        let config: StandardProjectConfig = salp_json::from_str(
            "{ // config\n \"authors\": [\"Salp\"], \"targetVersion\": \"1.21.0\", \"namespace\": \"demo\", \"experimentalGameplay\": { \"upcomingCreatorFeatures\": true }, \"bdsProject\": true, \"salp\": { \"check\": { \"rules\": {} } } }",
        )
        .unwrap();
        assert_eq!(
            config.authors,
            Some(vec![StandardProjectAuthor::Name("Salp".into())])
        );
        assert_eq!(config.target_version.as_deref(), Some("1.21.0"));
        for config in [r#"{"targetVersion": " "}"#, "{}"] {
            let config: StandardProjectConfig = salp_json::from_str(config).unwrap();
            assert_eq!(config.target_version, None);
        }
        assert_eq!(config.namespace.as_deref(), Some("demo"));
        assert!(config.experimental_gameplay.as_ref().unwrap()["upcomingCreatorFeatures"]);
        assert_eq!(config.bds_project, Some(true));
        assert_eq!(config.salp.unwrap().check.rules, Some(BTreeMap::new()));
    }
}
