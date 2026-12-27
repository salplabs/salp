//! Scaffold transport contracts.

use super::*;

// Keep runtime validators and TypeScript unions derived from the same variants.

/// Bedrock pack types supported by project creation.
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ScaffoldPackType {
    BehaviorPack,
    ResourcePack,
    SkinPack,
    WorldTemplate,
}

impl ScaffoldPackType {
    pub fn parse(value: &str) -> Option<Self> {
        match value {
            "behaviorPack" => Some(Self::BehaviorPack),
            "resourcePack" => Some(Self::ResourcePack),
            "skinPack" => Some(Self::SkinPack),
            "worldTemplate" => Some(Self::WorldTemplate),
            _ => None,
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Self::BehaviorPack => "behaviorPack",
            Self::ResourcePack => "resourcePack",
            Self::SkinPack => "skinPack",
            Self::WorldTemplate => "worldTemplate",
        }
    }
    /// The pack a manifest's module types (`modules[].type`) make it.
    /// `data`, `script` and the legacy `javascript` make a behavior pack, and
    /// win over `resources` in a mixed manifest, as scripts and data load
    /// from behavior packs; then resource, skin and world template packs.
    /// None when no module names a pack type.
    pub fn from_module_types<'a>(types: impl IntoIterator<Item = &'a str>) -> Option<Self> {
        types
            .into_iter()
            .filter_map(|kind| match kind {
                "data" | "script" | "javascript" => Some(Self::BehaviorPack),
                "resources" => Some(Self::ResourcePack),
                "skin_pack" => Some(Self::SkinPack),
                "world_template" => Some(Self::WorldTemplate),
                _ => None,
            })
            .min()
    }
}
/// A single optional file seed selected during project creation.
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ScaffoldFileSelection {
    pub id: String,
    #[serde(default)]
    pub values: BTreeMap<String, String>,
}

/// A catalog entry displayed by the IDE and CLI individual-file selectors.
///
/// These entries are intentionally limited to singleton project files. Feature
/// templates such as entities, blocks, and biomes belong in the dedicated
/// feature/file creation flows instead of project bootstrapping.
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScaffoldPresetInfo {
    pub id: String,
    pub label: String,
    pub pack_type: ScaffoldPackType,
    pub path: String,
    pub description: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typescript", ts(optional))]
    pub target_version: Option<String>,
    #[serde(default)]
    pub experimental_gameplay: Vec<String>,
    /// Configurable values accepted by the preset writer.
    #[serde(default)]
    pub values: Vec<String>,
}

/// Host-neutral project creation catalog.
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScaffoldCatalog {
    /// What a new project can be, in the order to offer them; the first is the default.
    pub project_types: Vec<ScaffoldProjectType>,
    pub pack_types: Vec<ScaffoldPackInfo>,
    pub target_versions: Vec<String>,
    /// The latest stable version the data covers, which a new project starts
    /// with. `target_versions` also lists newer ones.
    pub current_stable: String,
    pub experimental_gameplay: Vec<ScaffoldExperimentalInfo>,
    pub individual_files: Vec<ScaffoldPresetInfo>,
    /// Namespaces a project must not use, such as `minecraft`.
    pub reserved_namespaces: Vec<String>,
}

/// One kind of project the New Project window offers, such as an add-on.
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScaffoldProjectType {
    pub id: String,
    pub label: String,
    pub description: String,
    pub icon: String,
    pub pack_types: Vec<ScaffoldPackType>,
}

#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScaffoldPackInfo {
    pub id: ScaffoldPackType,
    pub path: String,
    pub module_type: String,
    pub manifest_format: u8,
    pub icon: String,
    pub color: String,
}

#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScaffoldExperimentalInfo {
    pub id: String,
    pub label: String,
    pub description: String,
    pub icon: String,
}

/// Return the shared project-creation catalog used by all hosts.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct ScaffoldRequest {
    pub name: String,
    #[serde(default)]
    #[cfg_attr(feature = "typescript", ts(optional))]
    pub pack_types: Option<Vec<ScaffoldPackType>>,
    #[serde(default)]
    pub behavior_pack_depends_on_resource_pack: bool,
    #[serde(default)]
    pub resource_pack_depends_on_behavior_pack: bool,
    #[serde(default)]
    #[cfg_attr(feature = "typescript", ts(optional))]
    pub description: Option<String>,
    #[serde(default)]
    #[cfg_attr(feature = "typescript", ts(optional))]
    pub author: Option<String>,
    #[serde(default)]
    #[cfg_attr(feature = "typescript", ts(optional))]
    pub namespace: Option<String>,
    #[serde(default)]
    #[cfg_attr(feature = "typescript", ts(optional))]
    pub target_version: Option<String>,
    #[serde(default)]
    #[cfg_attr(feature = "typescript", ts(optional))]
    pub experimental_gameplay: Option<std::collections::BTreeMap<String, bool>>,
    #[serde(default)]
    pub individual_files: Vec<ScaffoldFileSelection>,
    #[serde(default)]
    #[cfg_attr(feature = "typescript", ts(optional))]
    pub icon: Option<String>,
    #[serde(default)]
    pub add_manifest_metadata: bool,
    #[serde(default)]
    pub bds_project: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct ScaffoldResult {
    pub namespace: String,
    pub pack_types: Vec<ScaffoldPackType>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
pub struct ScaffoldLibraryResult {
    #[serde(flatten)]
    pub result: ScaffoldResult,
    pub path: String,
}

#[cfg(test)]
mod pack_type_tests {
    use super::ScaffoldPackType;

    #[test]
    fn module_types_name_one_pack_with_behavior_first() {
        let kind = |types: &[&str]| ScaffoldPackType::from_module_types(types.iter().copied());
        assert_eq!(kind(&["resources"]), Some(ScaffoldPackType::ResourcePack));
        assert_eq!(kind(&["javascript"]), Some(ScaffoldPackType::BehaviorPack));
        assert_eq!(
            kind(&["resources", "script"]),
            Some(ScaffoldPackType::BehaviorPack)
        );
        assert_eq!(kind(&["skin_pack"]), Some(ScaffoldPackType::SkinPack));
        assert_eq!(
            kind(&["world_template"]),
            Some(ScaffoldPackType::WorldTemplate)
        );
        assert_eq!(kind(&["client_data", ""]), None);
    }
}
