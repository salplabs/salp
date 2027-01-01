//! World transport contracts.

use super::*;

pub const WORLD_CHUNK_AXIS: usize = 16;
/// Chunk columns along one axis of a GPU render region (excluding halo).
pub const WORLD_RENDER_REGION_AXIS: i32 = 4;
/// Vertical span of one world render section in blocks.
pub const WORLD_RENDER_SECTION_HEIGHT: i32 = 32;
/// Maximum number of world voxel edits accepted in one host call.
pub const MAX_WORLD_EDITS_PER_REQUEST: usize = 65_536;

/// Plain JSON block payload. Conversion into lossless NBT belongs to world services.
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BlockDefinition {
    pub name: String,
    #[serde(default)]
    #[cfg_attr(feature = "typescript", ts(type = "Record<string, unknown>", optional = nullable))]
    pub states: serde_json::Map<String, serde_json::Value>,
    #[serde(default)]
    #[cfg_attr(feature = "typescript", ts(optional = nullable))]
    pub version: i32,
    /// Original Bedrock entry when the JSON fields cannot reproduce its NBT.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typescript", ts(optional))]
    pub palette_nbt: Option<Vec<u8>>,
}

/// One world-space voxel edit. Numeric bounds are enforced by deserialization.
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorldBlockEditInput {
    pub x: i32,
    pub y: i32,
    pub z: i32,
    #[serde(default)]
    #[cfg_attr(feature = "typescript", ts(optional = nullable))]
    pub erase: bool,
    #[serde(default)]
    #[cfg_attr(feature = "typescript", ts(optional = nullable))]
    pub palette_index: Option<u16>,
    #[serde(default)]
    #[cfg_attr(feature = "typescript", ts(optional = nullable))]
    pub block: Option<BlockDefinition>,
    /// Replaces block-position data and entities anchored in this cell.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typescript", ts(optional))]
    pub voxel_data: Option<VoxelCellData>,
}

/// Lossless voxel attachment payload. NBT bytes preserve tag types, unknown
/// fields and 64-bit integers across native and browser transports.
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VoxelCellData {
    /// World clipboard edits replace both layers. An absent second block means air.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typescript", ts(optional))]
    pub secondary_block: Option<Box<BlockDefinition>>,
    /// The complete mcstructure block_position_data entry, including its
    /// block_entity_data compound and any future per-position tags.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typescript", ts(optional))]
    pub position_data: Option<Vec<u8>>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    #[cfg_attr(feature = "typescript", ts(as = "Option<Vec<Vec<u8>>>", optional))]
    pub entities: Vec<Vec<u8>>,
    /// Integer affine mapping from the original block coordinates to the
    /// placement. Continuous entity coordinates rotate about block centers.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typescript", ts(optional))]
    pub transform: Option<VoxelDataTransform>,
}

#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct VoxelDataTransform {
    pub xx: i32,
    pub xz: i32,
    pub zx: i32,
    pub zz: i32,
    pub x: i32,
    pub y: i32,
    pub z: i32,
}

#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorldMetadata {
    pub level_name_file: Option<String>,
    pub level_dat_name: Option<String>,
    pub generator: Option<i32>,
    pub storage_version: Option<i32>,
    /// Stringified to keep the native JSON and browser WASM representations
    /// lossless for seeds outside JavaScript's safe integer range.
    pub random_seed: Option<String>,
    pub has_level_dat: bool,
}

/// Blocks of a box in X-major order (`((x * sizeY) + y) * sizeZ + z`).
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorldBlockReadResult {
    pub palette: Vec<BlockDefinition>,
    pub indices: Vec<u32>,
    /// Same palette and order as indices. Omitted for single-layer boxes.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    #[cfg_attr(feature = "typescript", ts(as = "Option<Vec<u32>>", optional))]
    pub secondary_indices: Vec<u32>,
    /// Sparse attachments keyed by the corresponding index in `indices`.
    #[serde(
        default,
        skip_serializing_if = "std::collections::BTreeMap::is_empty",
        deserialize_with = "index_keys"
    )]
    #[cfg_attr(
        feature = "typescript",
        ts(
            as = "Option<std::collections::BTreeMap<u32, VoxelCellData>>",
            optional
        )
    )]
    pub voxel_data: std::collections::BTreeMap<u32, VoxelCellData>,
}

/// Keys as JSON writes them. serde reads a tagged message into memory first,
/// and then no longer takes the names of an object for numbers.
fn index_keys<'de, D, V>(deserializer: D) -> Result<std::collections::BTreeMap<u32, V>, D::Error>
where
    D: serde::Deserializer<'de>,
    V: Deserialize<'de>,
{
    std::collections::BTreeMap::<String, V>::deserialize(deserializer)?
        .into_iter()
        .map(|(key, value)| Ok((key.parse().map_err(serde::de::Error::custom)?, value)))
        .collect()
}

#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorldEditSummary {
    /// Distinct sub-chunk records rewritten.
    pub sub_chunks_touched: usize,
    /// Number of voxel positions changed (deduped per position).
    pub voxels_changed: usize,
}

#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorldEntry {
    /// Its folder, by which commands and Minecraft's links name it.
    pub name: String,
    pub path: std::path::PathBuf,
    /// What Minecraft calls it. Only for installed worlds.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typescript", ts(optional))]
    pub display_name: Option<String>,
    /// Set for installed worlds when a project is open.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typescript", ts(optional))]
    pub belongs_to_project: Option<bool>,
    /// The Minecraft it is installed in.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typescript", ts(optional))]
    pub edition: Option<MinecraftEdition>,
}

#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorldsList {
    /// Worlds under the first configured project world root. Empty (not an
    /// error) when `config.json` is missing or has no `worlds` entry.
    pub project_worlds: Vec<WorldEntry>,
    /// Every detected Minecraft `minecraftWorlds` directory.
    pub minecraft_roots: Vec<std::path::PathBuf>,
    /// Worlds found across all detected Minecraft roots.
    pub minecraft_worlds: Vec<WorldEntry>,
}

#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncPlan {
    pub direction: SyncDirection,
    pub world_name: String,
    pub source: std::path::PathBuf,
    pub destination: std::path::PathBuf,
    pub destination_exists: bool,
    pub backup: bool,
}

wire_enum! {
    /// Which Minecraft something belongs to: an installed game, a Dedicated
    /// Server build or a vanilla packs release.
    #[derive(Debug, Clone, Copy, Default, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
    #[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
    #[serde(rename_all = "lowercase")]
    pub enum MinecraftEdition {
        #[default]
        Stable,
        Preview,
    }
}

impl MinecraftEdition {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Stable => "stable",
            Self::Preview => "preview",
        }
    }
}

/// How a detected Minecraft was installed, which decides where its `com.mojang` lives.
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum MinecraftLauncher {
    /// Windows since 1.21.120: `%APPDATA%/Minecraft Bedrock[ Preview]/Users/Shared`.
    Gdk,
    /// Windows before 1.21.120, from the Microsoft Store package.
    Uwp,
    /// macOS and Linux through mcpelauncher.
    Mcpelauncher,
    /// macOS through Blockintosh, which runs the Windows version.
    Blockintosh,
    /// `SALP_COM_MOJANG_PATH`.
    Environment,
}

/// A `com.mojang` folder whose `development_*_packs` the game reads.
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MinecraftInstall {
    pub edition: MinecraftEdition,
    pub launcher: MinecraftLauncher,
    /// The name of the launcher's profile, where each has a Minecraft of its own.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typescript", ts(optional))]
    pub profile: Option<String>,
    pub com_mojang: std::path::PathBuf,
}

/// Where one edition's named target goes on this computer.
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum MachineTarget {
    /// The first install Salp detects.
    #[default]
    Auto,
    /// A chosen `com.mojang` folder, detected or custom.
    Folder { path: std::path::PathBuf },
    /// Never publish there from this computer.
    Off,
}

/// Per-computer choices shared by the CLI and the desktop app.
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MachineSettings {
    #[serde(default)]
    pub minecraft: MachineTarget,
    #[serde(default)]
    pub minecraft_preview: MachineTarget,
    /// Where `salp dev` tests when Minecraft isn't on this computer; it asks
    /// while unset.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typescript", ts(optional))]
    pub without_minecraft: Option<WithoutMinecraft>,
}

/// Where `salp dev` builds go on a computer without Minecraft.
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum WithoutMinecraft {
    /// Into a Dedicated Server that other devices join.
    Server,
    /// Onto a page phones and tablets download each build from.
    Device,
    /// Only into the project's `target/packs`.
    Folder,
}

#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorldSessionOpen {
    pub session_id: String,
    pub name: String,
    pub metadata: WorldMetadata,
    /// What is damaged in the database. Such a world can only be looked at.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typescript", ts(optional))]
    pub damage: Option<String>,
}

#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorldChunkSummary {
    pub x: i32,
    pub z: i32,
    pub sub_chunks: u32,
}

#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorldDimensionDescriptor {
    pub column_count: u32,
    pub min_x: Option<i32>,
    pub max_x: Option<i32>,
    pub min_z: Option<i32>,
    pub max_z: Option<i32>,
    pub anchor_x: Option<i32>,
    pub anchor_z: Option<i32>,
}

#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorldRegionOccupancy {
    pub region_x: i32,
    pub region_z: i32,
    pub column_mask: u16,
}

#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorldIconDto {
    /// Icon bytes, bounded by `salp_world::MAX_WORLD_ICON_BYTES`.
    #[cfg_attr(feature = "typescript", ts(type = "Uint8Array"))]
    pub bytes: Blob,
    pub mime: String,
}

#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum SyncDirection {
    /// Copy a project world into the installed Minecraft worlds folder.
    Push,
    /// Copy an installed Minecraft world into the project.
    Pull,
}

impl SyncDirection {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Push => "push",
            Self::Pull => "pull",
        }
    }
}

#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct McStructureSize {
    pub x: u32,
    pub y: u32,
    pub z: u32,
}

#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StructureFace {
    pub x: u32,
    pub y: u32,
    pub z: u32,
    pub palette_index: u32,
    pub direction: FaceDirection,
}

#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StructurePickBlock {
    pub x: u32,
    pub y: u32,
    pub z: u32,
    pub palette_index: u32,
}

#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StructureQuad {
    pub x: u32,
    pub y: u32,
    pub z: u32,
    pub width: u32,
    pub height: u32,
    pub palette_index: u32,
    pub direction: FaceDirection,
}

#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StructureEntityPreview {
    pub identifier: String,
    pub position: [f32; 3],
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typescript", ts(optional))]
    pub rotation: Option<[f32; 2]>,
}

#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StructureRegionKey {
    pub x: u32,
    pub y: u32,
    pub z: u32,
}

#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[derive(Debug, Clone, Copy, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StructureVoxelChange {
    pub index: u32,
    pub primary: i32,
    pub secondary: i32,
}

#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, Default)]
#[serde(rename_all = "lowercase")]
pub enum StructureLayer {
    #[default]
    Primary,
    Secondary,
}

#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[repr(u8)]
#[serde(rename_all = "lowercase")]
pub enum FaceDirection {
    West = 0,
    East = 1,
    Down = 2,
    Up = 3,
    North = 4,
    South = 5,
}

#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StructureEditInput {
    pub x: u32,
    pub y: u32,
    pub z: u32,
    pub palette_index: i32,
    #[serde(default)]
    #[cfg_attr(feature = "typescript", ts(optional = nullable))]
    pub layer: StructureLayer,
    #[serde(default)]
    #[cfg_attr(feature = "typescript", ts(optional = nullable))]
    pub block: Option<BlockDefinition>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typescript", ts(optional))]
    pub voxel_data: Option<VoxelCellData>,
    /// Jigsaw connector fields merged into the block entity at this position.
    /// Without `block` the existing block is kept and `palette_index` is
    /// ignored. Only stateless structure edits accept it; retained sessions
    /// reject it.
    #[serde(default)]
    #[cfg_attr(feature = "typescript", ts(optional = nullable))]
    pub jigsaw: Option<JigsawConnectorPatch>,
}

/// Omitted fields preserve their current NBT values, including for rapid edits
/// made before an editor's assembly graph has refreshed.
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct JigsawConnectorPatch {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typescript", ts(optional = nullable))]
    pub name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typescript", ts(optional = nullable))]
    pub target: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typescript", ts(optional = nullable))]
    pub target_pool: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typescript", ts(optional = nullable))]
    pub final_state: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typescript", ts(optional = nullable))]
    pub joint: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typescript", ts(optional = nullable))]
    pub selection_priority: Option<i32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typescript", ts(optional = nullable))]
    pub placement_priority: Option<i32>,
    /// Direction the connector points out of its piece (`facing_direction`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typescript", ts(optional = nullable))]
    pub facing: Option<FaceDirection>,
    /// Quarter turns of an up/down connector around its axis (`rotation`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typescript", ts(optional = nullable))]
    pub rotation: Option<u8>,
}

/// Authored fields of a Bedrock jigsaw block (`JigsawBlock` block entity).
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct JigsawConnectorData {
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub target: String,
    #[serde(default)]
    pub target_pool: String,
    /// Block state the connector turns into once the piece is placed.
    #[serde(default)]
    pub final_state: String,
    /// `rollable` or `aligned`; only meaningful for vertical connectors.
    #[serde(default)]
    pub joint: String,
    #[serde(default)]
    pub selection_priority: i32,
    #[serde(default)]
    pub placement_priority: i32,
}

#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StructureCreateRequest {
    pub size: [u32; 3],
    #[serde(default)]
    #[cfg_attr(feature = "typescript", ts(optional = nullable))]
    pub initial_block: Option<BlockDefinition>,
}

/// Assemble a jigsaw preview from a language session's index: its jigsaw
/// sources, unsaved buffers included, and the structure bytes it holds.
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct JigsawPreviewRequest {
    pub session_id: String,
    pub source_path: String,
    #[serde(default)]
    #[cfg_attr(feature = "typescript", ts(optional = nullable))]
    pub seed: u32,
    /// Preview-only override of the definition's `max_depth`.
    #[serde(default)]
    #[cfg_attr(feature = "typescript", ts(optional = nullable))]
    pub max_depth: Option<u32>,
    /// Unsaved structure templates (open in a structure editor), read in
    /// place of the bytes the index holds for this preview only.
    #[serde(default)]
    pub overlays: Vec<JigsawStructureOverlay>,
}

#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct JigsawStructureOverlay {
    pub path: String,
    #[cfg_attr(feature = "typescript", ts(type = "Uint8Array"))]
    pub bytes: Blob,
}

#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum JigsawDiagnosticSeverity {
    Warning,
    Error,
}

#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct JigsawPackDiagnostic {
    pub severity: JigsawDiagnosticSeverity,
    pub path: String,
    pub message: String,
}

/// Preview representation is explicit: compact JSON and decoded renderer views
/// share result metadata without making renderer buffers part of the protocol.
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct JigsawPreviewResult<P> {
    pub preview: P,
    pub diagnostics: Vec<JigsawPackDiagnostic>,
    pub piece_count: usize,
    #[cfg_attr(feature = "typescript", ts(type = "number"))]
    pub seed: u64,
    /// Definition selected for this seed, including previews opened from a set.
    #[cfg_attr(feature = "typescript", ts(optional = nullable))]
    pub structure_path: Option<String>,
    /// Encoded `.mcstructure` of the assembly, for retained render sessions.
    #[cfg_attr(feature = "typescript", ts(type = "Uint8Array"))]
    pub structure: Blob,
    /// Placed pieces in assembly order, in preview coordinates.
    pub pieces: Vec<JigsawPlacedPiece>,
    /// Every connector of every placed piece, in preview coordinates.
    pub connectors: Vec<JigsawPlacedConnector>,
    /// The jigsaw files of the previewed feature (its feature group's
    /// structures, sets, pools, processor lists and templates), for editors
    /// that present them together with the preview.
    pub related_paths: Vec<String>,
    /// Pack-wide jigsaw resources, available even when assembly fails.
    #[cfg_attr(feature = "typescript", ts(optional = nullable))]
    pub graph: Option<Box<JigsawGraph>>,
    /// Why the assembly failed. The preview is then an empty placeholder.
    #[cfg_attr(feature = "typescript", ts(optional = nullable))]
    pub error: Option<String>,
}

#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct JigsawPlacedPiece {
    /// Template path inside the behavior pack.
    pub path: String,
    /// Template pool the piece was drawn from; empty for feature starts.
    pub pool: String,
    /// Authored element index inside `pool`, when known.
    #[cfg_attr(feature = "typescript", ts(optional = nullable))]
    pub element: Option<u32>,
    pub depth: u32,
    /// Clockwise quarter turns around Y.
    pub rotation: u8,
    /// Inclusive bounds in preview coordinates.
    pub min: [i32; 3],
    pub max: [i32; 3],
    #[cfg_attr(feature = "typescript", ts(optional = nullable))]
    pub parent: Option<u32>,
}

#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum JigsawConnectorState {
    /// Joined to another placed piece.
    Connected,
    /// Has a target pool but nothing could be attached.
    Open,
    /// Only receives connections (no target pool) and was not used.
    Unused,
}

#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct JigsawPlacedConnector {
    pub piece: u32,
    pub position: [i32; 3],
    pub facing: FaceDirection,
    /// Connector position inside the unrotated template.
    pub local: [u32; 3],
    pub name: String,
    pub target: String,
    pub target_pool: String,
    pub state: JigsawConnectorState,
}

/// Pack-level view of jigsaw resources for editors.
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct JigsawGraph {
    pub behavior_pack_root: String,
    pub structures: Vec<JigsawGraphStructure>,
    pub structure_sets: Vec<JigsawGraphStructureSet>,
    pub pools: Vec<JigsawGraphPool>,
    pub processors: Vec<JigsawGraphResource>,
    pub templates: Vec<JigsawGraphTemplate>,
}

#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct JigsawGraphResource {
    pub identifier: String,
    pub path: String,
}

#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct JigsawGraphStructure {
    pub identifier: String,
    pub path: String,
    pub start_pool: String,
    #[cfg_attr(feature = "typescript", ts(optional = nullable))]
    pub start_jigsaw_name: Option<String>,
    pub max_depth: u32,
    /// Pools reachable from `start_pool`, including fallbacks.
    pub pools: Vec<String>,
    /// Possible targets of authored aliases, scoped to this structure.
    pub pool_aliases: std::collections::BTreeMap<String, Vec<String>>,
}

#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct JigsawGraphStructureSet {
    pub identifier: String,
    pub path: String,
    pub structures: Vec<JigsawGraphWeighted>,
}

#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct JigsawGraphWeighted {
    pub identifier: String,
    pub weight: i32,
}

#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct JigsawGraphPool {
    pub identifier: String,
    pub path: String,
    #[cfg_attr(feature = "typescript", ts(optional = nullable))]
    pub fallback: Option<String>,
    pub elements: Vec<JigsawGraphElement>,
}

#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum JigsawGraphElementKind {
    Single,
    Feature,
    Empty,
    Unsupported,
}

#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct JigsawGraphElement {
    /// Index in the authored `elements` array.
    pub index: u32,
    pub weight: u32,
    pub kind: JigsawGraphElementKind,
    /// Resolved template path for single elements and template features.
    #[cfg_attr(feature = "typescript", ts(optional = nullable))]
    pub structure_path: Option<String>,
    #[cfg_attr(feature = "typescript", ts(optional = nullable))]
    pub processors: Option<String>,
    #[cfg_attr(feature = "typescript", ts(optional = nullable))]
    pub feature: Option<String>,
    pub terrain_matching: bool,
}

#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct JigsawGraphTemplate {
    pub path: String,
    pub size: [u32; 3],
    pub connectors: Vec<JigsawGraphConnector>,
    #[cfg_attr(feature = "typescript", ts(optional = nullable))]
    pub error: Option<String>,
}

#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct JigsawGraphConnector {
    pub position: [u32; 3],
    pub facing: FaceDirection,
    /// Quarter turns around the facing axis; matters for up/down connectors.
    pub rotation: u8,
    pub data: JigsawConnectorData,
}

/// JSON projection of a Bedrock world dimension. Binary key behavior stays in world.
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum WorldDimensionWire {
    Overworld,
    Nether,
    TheEnd,
    Custom(i32),
}

/// Stable host labels for supported world generators.
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum WorldGenerator {
    Void,
    Superflat,
}

#[cfg(feature = "typescript")]
impl WorldGenerator {
    pub const VARIANTS: &'static [Self] = &[Self::Void, Self::Superflat];
}

/// Renderer-facing block catalog data, preserving authored insertion order.
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum WorldBlockSource {
    Vanilla,
    Pack,
}

#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct WorldBlockDefinition {
    pub identifier: String,
    pub texture: Option<String>,
    #[serde(rename = "faceTextures")]
    #[cfg_attr(feature = "typescript", ts(type = "Record<string, string>"))]
    pub face_textures: indexmap::IndexMap<String, String>,
    pub source: WorldBlockSource,
    pub supported: bool,
}

#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct WorldBlockDiagnostic {
    pub source: String,
    pub message: String,
}

/// Authored Bedrock block components retained for geometry/material resolution.
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct WorldBlockModel {
    #[cfg_attr(feature = "typescript", ts(type = "Record<string, unknown>"))]
    pub components: indexmap::IndexMap<String, serde_json::Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(
        feature = "typescript",
        ts(
            optional,
            type = "Array<{ condition?: string, components: Record<string, unknown> }>"
        )
    )]
    pub permutations: Option<Vec<serde_json::Value>>,
}

#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct WorldBlockLibrary {
    #[cfg_attr(
        feature = "typescript",
        ts(type = "Record<string, WorldBlockDefinition>")
    )]
    pub blocks: indexmap::IndexMap<String, WorldBlockDefinition>,
    #[cfg_attr(feature = "typescript", ts(type = "Record<string, string>"))]
    pub textures: indexmap::IndexMap<String, String>,
    pub diagnostics: Vec<WorldBlockDiagnostic>,
    #[serde(
        default,
        rename = "blockModels",
        skip_serializing_if = "Option::is_none"
    )]
    #[cfg_attr(
        feature = "typescript",
        ts(optional, type = "Record<string, WorldBlockModel>")
    )]
    pub block_models: Option<indexmap::IndexMap<String, WorldBlockModel>>,
    /// Complete Bedrock geometry documents keyed by geometry identifier.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typescript", ts(optional, type = "Record<string, unknown>"))]
    pub geometries: Option<indexmap::IndexMap<String, serde_json::Value>>,
    /// Every texture of terrain aliases that list several (`stone_slab_top`),
    /// where `textures` keeps the first. A legacy variant state selects one.
    #[serde(
        default,
        rename = "textureVariants",
        skip_serializing_if = "Option::is_none"
    )]
    #[cfg_attr(
        feature = "typescript",
        ts(optional, type = "Record<string, Array<string>>")
    )]
    pub texture_variants: Option<indexmap::IndexMap<String, Vec<String>>>,
    /// Legacy variant states (`stone_slab_type`, `wall_block_type`) with
    /// their values in variant order: the index of a block's value picks
    /// its texture from `textureVariants`.
    #[serde(
        default,
        rename = "variantStates",
        skip_serializing_if = "Option::is_none"
    )]
    #[cfg_attr(
        feature = "typescript",
        ts(optional, type = "Record<string, Array<string>>")
    )]
    pub variant_states: Option<indexmap::IndexMap<String, Vec<String>>>,
    /// Inventory item boxes of box-shaped vanilla blocks (slabs, stairs,
    /// walls, fences, panes, carpets), by identifier, in block sixteenths
    /// `[min_x, min_y, min_z, max_x, max_y, max_z]`. Derived from the same
    /// shapes the native mesher draws for placed blocks.
    #[serde(
        default,
        rename = "inventoryShapes",
        skip_serializing_if = "Option::is_none"
    )]
    #[cfg_attr(
        feature = "typescript",
        ts(
            optional,
            type = "Record<string, Array<[number, number, number, number, number, number]>>"
        )
    )]
    pub inventory_shapes: Option<indexmap::IndexMap<String, Vec<[u8; 6]>>>,
}

/// Columnar wire form for [`WorldBlockLibrary`]: identifier/texture tables with
/// indexed face ranges instead of nested string-keyed maps per block.
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorldBlockLibraryColumns {
    pub identifiers: Vec<String>,
    pub texture: Vec<Option<String>>,
    /// Shared face-name table (`up`, `down`, `north`, …).
    pub face_keys: Vec<String>,
    #[cfg_attr(feature = "typescript", ts(type = "Array<number>"))]
    pub face_start: Vec<u32>,
    #[cfg_attr(feature = "typescript", ts(type = "Array<number>"))]
    pub face_count: Vec<u32>,
    #[cfg_attr(feature = "typescript", ts(type = "Array<number>"))]
    pub face_key_index: Vec<u32>,
    pub face_texture: Vec<String>,
    /// `0` = vanilla, `1` = pack.
    #[cfg_attr(feature = "typescript", ts(type = "Array<number>"))]
    pub source: Vec<u8>,
    pub supported: Vec<bool>,
    pub texture_aliases: Vec<String>,
    pub texture_paths: Vec<String>,
    pub diagnostics: Vec<WorldBlockDiagnostic>,
    #[serde(
        default,
        rename = "blockModels",
        skip_serializing_if = "Option::is_none"
    )]
    #[cfg_attr(
        feature = "typescript",
        ts(optional, type = "Record<string, WorldBlockModel>")
    )]
    pub block_models: Option<indexmap::IndexMap<String, WorldBlockModel>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "typescript", ts(optional, type = "Record<string, unknown>"))]
    pub geometries: Option<indexmap::IndexMap<String, serde_json::Value>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(
        feature = "typescript",
        ts(optional, type = "Record<string, Array<string>>")
    )]
    pub texture_variants: Option<indexmap::IndexMap<String, Vec<String>>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(
        feature = "typescript",
        ts(optional, type = "Record<string, Array<string>>")
    )]
    pub variant_states: Option<indexmap::IndexMap<String, Vec<String>>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(
        feature = "typescript",
        ts(
            optional,
            type = "Record<string, Array<[number, number, number, number, number, number]>>"
        )
    )]
    pub inventory_shapes: Option<indexmap::IndexMap<String, Vec<[u8; 6]>>>,
}

impl WorldBlockLibraryColumns {
    pub fn from_library(library: WorldBlockLibrary) -> Self {
        // Face names are a handful of shared strings (`up`, `down`, `north`, ...),
        // so a short linear scan beats hashing each one.
        let mut face_keys: Vec<String> = Vec::new();
        let mut face_key_index = Vec::new();
        let mut face_texture = Vec::new();
        let mut face_start = Vec::with_capacity(library.blocks.len());
        let mut face_count = Vec::with_capacity(library.blocks.len());
        let mut identifiers = Vec::with_capacity(library.blocks.len());
        let mut texture = Vec::with_capacity(library.blocks.len());
        let mut source = Vec::with_capacity(library.blocks.len());
        let mut supported = Vec::with_capacity(library.blocks.len());
        for (identifier, definition) in library.blocks {
            identifiers.push(identifier);
            texture.push(definition.texture);
            source.push(match definition.source {
                WorldBlockSource::Vanilla => 0,
                WorldBlockSource::Pack => 1,
            });
            supported.push(definition.supported);
            let start = face_key_index.len() as u32;
            face_start.push(start);
            let mut count = 0u32;
            for (face, alias) in definition.face_textures {
                let key = match face_keys.iter().position(|known| *known == face) {
                    Some(index) => index as u32,
                    None => {
                        face_keys.push(face);
                        (face_keys.len() - 1) as u32
                    }
                };
                face_key_index.push(key);
                face_texture.push(alias);
                count += 1;
            }
            face_count.push(count);
        }
        let (texture_aliases, texture_paths): (Vec<_>, Vec<_>) =
            library.textures.into_iter().unzip();
        Self {
            identifiers,
            texture,
            face_keys,
            face_start,
            face_count,
            face_key_index,
            face_texture,
            source,
            supported,
            texture_aliases,
            texture_paths,
            diagnostics: library.diagnostics,
            block_models: library.block_models,
            geometries: library.geometries,
            texture_variants: library.texture_variants,
            variant_states: library.variant_states,
            inventory_shapes: library.inventory_shapes,
        }
    }
}

/// The project files each world block library entry came from, so a view
/// drawn from one block depends only on that block's own files. Project
/// paths only; vanilla files never change under a project.
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct WorldBlockFiles {
    /// Block identifier → the `blocks.json` and block definition files declaring it.
    pub blocks: std::collections::BTreeMap<String, Vec<String>>,
    /// Terrain atlas key → the `terrain_texture.json` files declaring it.
    pub terrain: std::collections::BTreeMap<String, Vec<String>>,
    /// Geometry identifier → the geometry files declaring it.
    pub geometries: std::collections::BTreeMap<String, Vec<String>>,
}

/// The world block library of a project layered over a vanilla release
/// (`salp_bedrock::Layers::world_blocks`): unsaved buffer, project file,
/// then the release, resolved once.
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct LayeredWorldBlocks {
    pub library: WorldBlockLibraryColumns,
    pub files: WorldBlockFiles,
}

/// Compact structure JSON, parameterized by the palette's explicit wire view.
/// Opaque NBT documents and decoded renderer buffers remain outside this DTO.
#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StructurePreviewWire<B> {
    pub size: McStructureSize,
    pub palette: Vec<B>,
    pub pick_blocks: Vec<StructurePickBlock>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub secondary_pick_blocks: Vec<StructurePickBlock>,
    pub quads: Vec<StructureQuad>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub secondary_quads: Vec<StructureQuad>,
    pub primary_block_indices: Vec<i32>,
    #[serde(default, skip_serializing_if = "structure_layer_is_void")]
    pub secondary_block_indices: Vec<i32>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub entities: Vec<StructureEntityPreview>,
}

fn structure_layer_is_void(values: &[i32]) -> bool {
    values.iter().all(|&index| index < 0)
}

/// Bounded preview work accepted by each host; guards stay at every boundary.
pub const MAX_WORLD_CHUNKS_PER_REQUEST: usize = 64;
pub const MAX_WORLD_REGIONS_PER_REQUEST: usize = 16;
pub const MAX_WORLD_OCCUPANCY_RADIUS: u32 = 32;
pub type WorldColumnCoordinate = [i32; 2];

#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct WorldChunkRequest {
    pub chunks: Vec<WorldColumnCoordinate>,
    #[cfg_attr(feature = "typescript", ts(optional = nullable))]
    pub dimension: Option<i32>,
    #[serde(default)]
    #[cfg_attr(feature = "typescript", ts(type = "number", optional = nullable))]
    pub generation: u64,
}

#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct WorldRegionRequest {
    pub regions: Vec<WorldColumnCoordinate>,
    /// Return independently replaceable 64 × 32 × 64 mesh sections.
    #[serde(default)]
    pub partitioned: bool,
    /// Exact sections to refresh, ordered as region X, section Y, region Z.
    #[serde(default)]
    pub sections: Vec<[i32; 3]>,
    /// Coarse level of detail (`1..=4`) for every entry of `regions`: one
    /// whole-height mesh per region of `2ⁿ`-block cells. Zero keeps full detail.
    #[serde(default)]
    #[cfg_attr(feature = "typescript", ts(optional = nullable))]
    pub lod: u8,
    #[cfg_attr(feature = "typescript", ts(optional = nullable))]
    pub dimension: Option<i32>,
    #[serde(default)]
    #[cfg_attr(feature = "typescript", ts(type = "number", optional = nullable))]
    pub generation: u64,
}

#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorldRegionOccupancyRequest {
    pub center_x: i32,
    pub center_z: i32,
    pub radius: u32,
    #[cfg_attr(feature = "typescript", ts(optional = nullable))]
    pub dimension: Option<i32>,
}

#[cfg_attr(feature = "typescript", derive(ts_rs::TS))]
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct McStructureSessionOpen {
    pub session_id: String,
    /// The encoded scene snapshot.
    #[cfg_attr(feature = "typescript", ts(type = "Uint8Array"))]
    pub scene: Blob,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn read_blocks_come_back_with_their_attachments() {
        let result = WorldBlockReadResult {
            palette: Vec::new(),
            indices: vec![0; 200],
            secondary_indices: Vec::new(),
            voxel_data: [
                (136, VoxelCellData::default()),
                (7, VoxelCellData::default()),
            ]
            .into(),
        };
        let json = serde_json::to_string(&WorldResponse::BlockRead(result.clone())).unwrap();
        let WorldResponse::BlockRead(read) = serde_json::from_str(&json).unwrap() else {
            panic!("{json}");
        };
        assert_eq!(read, result);
        assert!(serde_json::from_str::<WorldResponse>(&json.replace("136", "x")).is_err());
    }
}
