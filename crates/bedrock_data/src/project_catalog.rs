//! Vendored project-creation metadata from bridge's editor-packages repo.
//!
//! Source: <https://github.com/bridge-core/editor-packages/tree/main/packages/minecraftBedrock>
//! Keep these files local so CLI, WASM, Tauri, and IDE builds use one stable
//! catalog without a network dependency at runtime.

use std::collections::HashMap;
use std::sync::OnceLock;

use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PackDefinition {
    pub id: String,
    pub default_pack_path: String,
    pub icon: String,
    pub color: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ExperimentalGameplayDefinition {
    pub icon: String,
    pub id: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct FormatVersionCatalog {
    format_versions: Vec<String>,
}

/// The catalog at `path`, parsed once: the process data never changes once
/// installed, and schema projection asks for format versions on every
/// document. Without data a later call tries again; a parse error is kept,
/// since the same bytes would fail again.
fn read<T: serde::de::DeserializeOwned>(
    slot: &'static OnceLock<Result<T, crate::BedrockDataError>>,
    path: &str,
) -> Result<&'static T, crate::BedrockDataError> {
    if let Some(value) = slot.get() {
        return value.as_ref().map_err(Clone::clone);
    }
    let text = crate::BedrockDataHandle::current()?.text(path)?;
    slot.get_or_init(|| {
        serde_json::from_str(&text)
            .map_err(|e| crate::BedrockDataError::Data(format!("{path}: {e}")))
    })
    .as_ref()
    .map_err(Clone::clone)
}

/// The latest Minecraft versions the data covers.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct MinecraftVersions {
    /// What counts where nobody chose a version.
    pub stable: String,
    /// The newest version the data knows anything about.
    pub preview: String,
}

/// `minecraftVersions.json`, the only place that names the latest versions.
pub fn minecraft_versions() -> Result<&'static MinecraftVersions, crate::BedrockDataError> {
    static VERSIONS: OnceLock<Result<MinecraftVersions, crate::BedrockDataError>> = OnceLock::new();
    read(&VERSIONS, "bedrock/minecraftVersions.json")
}

fn pack_catalog() -> Result<&'static Vec<PackDefinition>, crate::BedrockDataError> {
    static PACKS: OnceLock<Result<Vec<PackDefinition>, crate::BedrockDataError>> = OnceLock::new();
    read(&PACKS, "bedrock/packDefinitions.json")
}

fn format_catalog() -> Result<&'static FormatVersionCatalog, crate::BedrockDataError> {
    static FORMATS: OnceLock<Result<FormatVersionCatalog, crate::BedrockDataError>> =
        OnceLock::new();
    read(&FORMATS, "bedrock/formatVersions.json")
}

pub fn pack_definitions() -> Result<Vec<PackDefinition>, crate::BedrockDataError> {
    pack_catalog().cloned()
}

struct PackPathIndex {
    by_id: HashMap<String, String>,
    by_path: HashMap<String, String>,
}

fn pack_path_index() -> Result<&'static PackPathIndex, crate::BedrockDataError> {
    static INDEX: OnceLock<PackPathIndex> = OnceLock::new();
    if let Some(index) = INDEX.get() {
        return Ok(index);
    }
    let packs = pack_catalog()?;
    let mut by_id = HashMap::with_capacity(packs.len());
    let mut by_path = HashMap::with_capacity(packs.len());
    for pack in packs {
        by_id.insert(pack.id.clone(), pack.default_pack_path.clone());
        by_path.insert(pack.default_pack_path.clone(), pack.id.clone());
    }
    Ok(INDEX.get_or_init(|| PackPathIndex { by_id, by_path }))
}

/// Default on-disk folder for a pack type id (`behaviorPack` → `BP`).
pub fn default_pack_path(
    pack_type_id: &str,
) -> Result<Option<&'static str>, crate::BedrockDataError> {
    Ok(pack_path_index()?
        .by_id
        .get(pack_type_id)
        .map(String::as_str))
}

/// Pack folders used when the pack catalog cannot be read, so scaffolding and
/// archiving still agree with each other.
const FALLBACK_PACK_FOLDERS: [(&str, &str); 4] = [
    ("behaviorPack", "BP"),
    ("resourcePack", "RP"),
    ("skinPack", "SP"),
    ("worldTemplate", "WT"),
];

/// [`default_pack_path`] that falls back to the compiled folder when the catalog is unavailable.
pub fn default_pack_folder(pack_type_id: &str) -> Option<&'static str> {
    match default_pack_path(pack_type_id) {
        Ok(Some(folder)) => Some(folder),
        _ => FALLBACK_PACK_FOLDERS
            .iter()
            .find(|(id, _)| *id == pack_type_id)
            .map(|(_, folder)| *folder),
    }
}

/// Every default pack folder, falling back to the compiled list when the catalog is unavailable.
pub fn default_pack_folders() -> Vec<String> {
    pack_catalog().map_or_else(
        |_| {
            FALLBACK_PACK_FOLDERS
                .iter()
                .map(|(_, folder)| (*folder).to_owned())
                .collect()
        },
        |defs| {
            defs.iter()
                .map(|pack| pack.default_pack_path.clone())
                .collect()
        },
    )
}

/// Pack type id for a default pack folder (`BP` → `behaviorPack`).
pub fn pack_type_for_default_path(
    path: &str,
) -> Result<Option<&'static str>, crate::BedrockDataError> {
    Ok(pack_path_index()?.by_path.get(path).map(String::as_str))
}

pub fn experimental_gameplay_definitions(
) -> Result<Vec<ExperimentalGameplayDefinition>, crate::BedrockDataError> {
    static EXPERIMENTS: OnceLock<
        Result<Vec<ExperimentalGameplayDefinition>, crate::BedrockDataError>,
    > = OnceLock::new();
    read(&EXPERIMENTS, "bedrock/experimentalGameplay.json").cloned()
}

/// Every format version the data covers, oldest first.
pub fn format_versions() -> Result<Vec<String>, crate::BedrockDataError> {
    format_version_slice().map(<[String]>::to_vec)
}

/// Borrow the installed versions for read-only schema and lint queries.
pub fn format_version_slice() -> Result<&'static [String], crate::BedrockDataError> {
    Ok(&format_catalog()?.format_versions)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn vendored_experimental_catalog_contains_only_active_toggles() {
        let flags = experimental_gameplay_definitions().unwrap();
        assert!(flags
            .iter()
            .any(|flag| flag.id == "upcomingCreatorFeatures"));
        assert!(flags
            .iter()
            .any(|flag| flag.id == "enableGameTestFramework"));
        assert!(!flags.iter().any(|flag| flag.id == "cavesAndCliffs"));
    }

    #[test]
    fn default_pack_path_helpers_round_trip() {
        assert_eq!(default_pack_path("behaviorPack").unwrap(), Some("BP"));
        assert_eq!(
            pack_type_for_default_path("RP").unwrap(),
            Some("resourcePack")
        );
        assert_eq!(default_pack_path("missing").unwrap(), None);
        assert_eq!(pack_type_for_default_path("missing").unwrap(), None);
    }
}
