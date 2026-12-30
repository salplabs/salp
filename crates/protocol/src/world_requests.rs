//! World requests transport contracts.

use super::*;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct WorldProjectRequest {
    pub project_path: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct WorldPathRequest {
    pub world_path: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct WorldProjectPathRequest {
    pub project_path: String,
    pub world_path: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct WorldLevelDatRequest {
    pub level_name: String,
    pub generator: WorldGenerator,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct WorldSyncPlanRequest {
    pub project_path: String,
    pub direction: SyncDirection,
    #[serde(default)]
    #[cfg_attr(feature = "typescript", ts(optional = nullable))]
    pub world_name: Option<String>,
    /// Exact installed source selected in the desktop app for a pull.
    #[serde(default)]
    #[cfg_attr(feature = "typescript", ts(optional))]
    pub installed_path: Option<String>,
    pub backup: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct WorldSyncExecuteRequest {
    pub project_path: String,
    /// What the user approved. It fails if it would now use other folders.
    pub plan: SyncPlan,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct SessionDimensionRequest {
    pub session_id: String,
    #[serde(default)]
    #[cfg_attr(feature = "typescript", ts(optional = nullable))]
    pub dimension: Option<i32>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct SessionGenerationRequest {
    pub session_id: String,
    #[cfg_attr(feature = "typescript", ts(type = "number"))]
    pub generation: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct StructureSessionEditsRequest {
    pub session_id: String,
    pub edits: Vec<StructureEditInput>,
}

/// Bounded geometry hydration after opening a retained structure header.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct StructureSessionRegionsRequest {
    pub session_id: String,
    #[cfg_attr(feature = "typescript", ts(type = "number"))]
    pub generation: u64,
    pub regions: Vec<StructureRegionKey>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct StructureSessionResizeRequest {
    pub session_id: String,
    pub size: [u32; 3],
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct StructureSessionReadRequest {
    pub session_id: String,
    pub min: [u32; 3],
    pub max: [u32; 3],
    #[serde(default)]
    #[cfg_attr(feature = "typescript", ts(optional = nullable))]
    pub layer: StructureLayer,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct WorldSessionEditsRequest {
    pub session_id: String,
    #[serde(default)]
    #[cfg_attr(feature = "typescript", ts(optional = nullable))]
    pub dimension: Option<i32>,
    pub edits: Vec<WorldBlockEditInput>,
}

/// Read every block of an inclusive box from a world session, including
/// blocks hidden inside terrain that render previews omit.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct WorldBlockReadRequest {
    pub session_id: String,
    #[serde(default)]
    #[cfg_attr(feature = "typescript", ts(optional = nullable))]
    pub dimension: Option<i32>,
    pub min: [i32; 3],
    pub max: [i32; 3],
}

/// Complete session-bound request envelope, independent of a host command API.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct SessionRequest<T> {
    pub session_id: String,
    pub request: T,
}
