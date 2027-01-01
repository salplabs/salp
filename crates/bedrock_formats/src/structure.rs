//! Bedrock `.mcstructure` parsing, editing, and compact preview data.
//! Reads legacy uncompressed files and version-2 zlib structure byte arrays;
//! writes version 2 with only the structure compound compressed.

mod clipboard;
mod codec;
mod meshing;
mod session;

use crate::voxel_mesh::VoxelMesh;
pub use codec::inflate_structure_payload;
#[cfg(test)]
use codec::{compound, decompress_structure, int_list, int_list_from_slice};
pub use meshing::compact_quads_with_picks;
use meshing::{
    all_structure_region_keys, compact_quads, face_is_exposed_with, first_layer, palette_shapes,
};
pub use session::McStructureSession;

use indexmap::IndexMap;
use serde::{Deserialize, Serialize};
use std::collections::{BTreeSet, HashSet};
use thiserror::Error;

#[cfg(test)]
use crate::nbt::read_nbt;
use crate::nbt::{
    write_nbt, NbtCompound, NbtDocument, NbtError, NbtList, NbtNode, NbtTag, NbtTagType,
    MAX_NBT_BYTES,
};

/// The Rust NBT DOM deliberately keeps numeric tag kinds distinct. The
/// renderer-facing JSON contract, however, needs ordinary JavaScript objects
/// and values so palette state lookup remains cheap and ergonomic. This
/// adapter is used only for `McStructureBlock.states`; the document's opaque
/// root/palette/entity data never passes through it and therefore remains
/// lossless on write.
use crate::nbt_state_json;

pub const MAX_STRUCTURE_BLOCKS: usize = 16 * 1024 * 1024;
pub const MAX_STRUCTURE_AXIS: u32 = 4096;
pub const CURRENT_STRUCTURE_FORMAT_VERSION: i32 = 2;
/// Structure render regions are independently meshed and replaced after edits.
pub const STRUCTURE_RENDER_REGION_AXIS: u32 = 32;

#[derive(Debug, Error)]
pub enum StructureError {
    #[error("invalid NBT: {0}")]
    Nbt(#[from] NbtError),
    #[error("mcstructure root is missing `{0}`")]
    MissingTag(&'static str),
    #[error("unsupported mcstructure format version {0}")]
    InvalidFormatVersion(i32),
    #[error("unsupported mcstructure compression {0}")]
    UnsupportedCompression(i32),
    #[error("mcstructure compression requires format version 2, found {0}")]
    CompressionFormatVersion(i32),
    #[error("invalid mcstructure zlib stream: {0}")]
    InvalidCompression(String),
    #[error("decompressed mcstructure exceeds the NBT byte limit of {MAX_NBT_BYTES}")]
    DecompressedTooLarge,
    #[error("failed to compress mcstructure: {0}")]
    CompressionIo(#[source] std::io::Error),
    #[error("mcstructure tag `{tag}` has the wrong NBT type")]
    WrongType { tag: &'static str },
    #[error("mcstructure dimensions must be positive")]
    InvalidDimensions,
    #[error("mcstructure dimensions exceed the supported axis limit of {MAX_STRUCTURE_AXIS}")]
    DimensionsTooLarge,
    #[error("mcstructure dimensions contain too many blocks")]
    BlockCountTooLarge,
    #[error(
        "mcstructure `block_indices` must contain a primary layer and at most one secondary layer"
    )]
    InvalidLayerCount,
    #[error("mcstructure block-index layers must contain the same number of entries")]
    LayerLengthMismatch,
    #[error(
        "mcstructure block-index layers must contain exactly {expected} entries, found {actual}"
    )]
    BlockCountMismatch { expected: usize, actual: usize },
    #[error("mcstructure block index {index} is outside the palette")]
    InvalidPaletteIndex { index: i32 },
    #[error("mcstructure block index value {value} does not fit in a 32-bit index")]
    BlockIndexOutOfRange { value: i64 },
    #[error("mcstructure palette is missing the default block palette")]
    MissingDefaultPalette,
    #[error("mcstructure palette entry at index {index} is not a compound")]
    InvalidPaletteEntry { index: usize },
    #[error("mcstructure palette entry {index} is missing `name`")]
    MissingPaletteName { index: usize },
    #[error("mcstructure palette entry {index} has an invalid `states` tag")]
    InvalidPaletteStates { index: usize },
    #[error("block coordinate ({x}, {y}, {z}) is outside the structure")]
    CoordinateOutOfBounds { x: u32, y: u32, z: u32 },
}

pub use salp_protocol::McStructureSize;

pub trait McStructureSizeExt {
    fn block_count(self) -> Result<usize, StructureError>;
    fn index(self, x: u32, y: u32, z: u32) -> Result<usize, StructureError>;
}

impl McStructureSizeExt for McStructureSize {
    fn block_count(self) -> Result<usize, StructureError> {
        if self.x == 0 || self.y == 0 || self.z == 0 {
            return Err(StructureError::InvalidDimensions);
        }
        if self.x > MAX_STRUCTURE_AXIS || self.y > MAX_STRUCTURE_AXIS || self.z > MAX_STRUCTURE_AXIS
        {
            return Err(StructureError::DimensionsTooLarge);
        }
        let count = (self.x as usize)
            .checked_mul(self.y as usize)
            .and_then(|v| v.checked_mul(self.z as usize))
            .ok_or(StructureError::BlockCountTooLarge)?;
        if count > MAX_STRUCTURE_BLOCKS {
            return Err(StructureError::BlockCountTooLarge);
        }
        Ok(count)
    }

    fn index(self, x: u32, y: u32, z: u32) -> Result<usize, StructureError> {
        if x >= self.x || y >= self.y || z >= self.z {
            return Err(StructureError::CoordinateOutOfBounds { x, y, z });
        }
        // Bedrock uses ZYX order: X is the outer loop and Z the inner loop.
        Ok(((x * self.y + y) * self.z + z) as usize)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PaletteDecodeMode {
    Strict,
    Lenient,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct McStructureBlock {
    pub name: String,
    #[serde(default, with = "nbt_state_json")]
    pub states: NbtCompound,
    #[serde(default)]
    pub version: i32,
}

/// Semantic view of one jigsaw block stored in a structure palette's
/// `block_position_data`. The raw NBT stays owned by [`McStructureDocument`]
/// and continues to round-trip losslessly.
#[derive(Debug, Clone, PartialEq)]
pub struct McStructureJigsaw {
    pub x: u32,
    pub y: u32,
    pub z: u32,
    pub facing: FaceDirection,
    /// Quarter turns around the facing axis (`rotation` block state).
    pub rotation: u8,
    pub name: String,
    pub target: String,
    pub target_pool: String,
    pub turns_into: McStructureBlock,
    pub joint: String,
    pub selection_priority: i32,
    pub placement_priority: i32,
}

impl McStructureBlock {
    pub fn air() -> Self {
        Self {
            name: "minecraft:air".into(),
            states: IndexMap::new(),
            version: 18168865,
        }
    }

    fn from_nbt(index: usize, value: &NbtTag) -> Result<Self, StructureError> {
        let compound = value
            .as_compound()
            .ok_or(StructureError::InvalidPaletteEntry { index })?;
        Self::from_palette_compound(compound, PaletteDecodeMode::Strict).map_err(
            |error| match error {
                StructureError::MissingPaletteName { .. } => {
                    StructureError::MissingPaletteName { index }
                }
                StructureError::InvalidPaletteStates { .. } => {
                    StructureError::InvalidPaletteStates { index }
                }
                StructureError::InvalidPaletteEntry { .. } => {
                    StructureError::InvalidPaletteEntry { index }
                }
                other => other,
            },
        )
    }

    /// [`Self::from_palette_compound`] read straight from a parsed document:
    /// only the block's own name and states are copied out.
    pub fn from_palette_node(
        node: NbtNode<'_, '_>,
        mode: PaletteDecodeMode,
    ) -> Result<Self, StructureError> {
        let states = |states: Option<NbtNode<'_, '_>>| states.and_then(NbtNode::to_compound);
        match mode {
            PaletteDecodeMode::Strict => {
                let name = match node.get("name") {
                    None => return Err(StructureError::MissingPaletteName { index: 0 }),
                    Some(name) => name
                        .as_str()
                        .ok_or(StructureError::WrongType { tag: "name" })?
                        .to_owned(),
                };
                let states = match node.get("states") {
                    None => IndexMap::new(),
                    Some(value) => states(Some(value))
                        .ok_or(StructureError::InvalidPaletteStates { index: 0 })?,
                };
                let version = match node.get("version") {
                    None => 0,
                    Some(value) => value
                        .as_i32_coerced()
                        .ok_or(StructureError::WrongType { tag: "version" })?,
                };
                Ok(Self {
                    name,
                    states,
                    version,
                })
            }
            PaletteDecodeMode::Lenient => Ok(Self {
                name: node
                    .get("name")
                    .and_then(NbtNode::as_str)
                    .unwrap_or("minecraft:info_update")
                    .to_owned(),
                states: states(node.get("states")).unwrap_or_default(),
                version: node
                    .get("version")
                    .and_then(NbtNode::as_i32_coerced)
                    .unwrap_or(0),
            }),
        }
    }

    pub fn from_palette_compound(
        compound: &NbtCompound,
        mode: PaletteDecodeMode,
    ) -> Result<Self, StructureError> {
        match mode {
            PaletteDecodeMode::Strict => {
                let name = match compound.get("name") {
                    Some(NbtTag::String(value)) => value.clone(),
                    None => {
                        return Err(StructureError::MissingPaletteName { index: 0 });
                    }
                    _ => return Err(StructureError::WrongType { tag: "name" }),
                };
                let states = match compound.get("states") {
                    None => IndexMap::new(),
                    Some(NbtTag::Compound(value)) => value.clone(),
                    Some(_) => {
                        return Err(StructureError::InvalidPaletteStates { index: 0 });
                    }
                };
                let version = match compound.get("version") {
                    None => 0,
                    Some(value) => value
                        .as_i32_coerced()
                        .ok_or(StructureError::WrongType { tag: "version" })?,
                };
                Ok(Self {
                    name,
                    states,
                    version,
                })
            }
            PaletteDecodeMode::Lenient => Ok(Self {
                name: compound
                    .get("name")
                    .and_then(NbtTag::as_string_coerced)
                    .unwrap_or("minecraft:info_update")
                    .to_owned(),
                states: compound
                    .get("states")
                    .and_then(NbtTag::as_compound)
                    .cloned()
                    .unwrap_or_default(),
                version: compound
                    .get("version")
                    .and_then(NbtTag::as_i32_coerced)
                    .unwrap_or(0),
            }),
        }
    }

    fn to_nbt(&self, mut raw: NbtCompound) -> NbtTag {
        raw.insert("name".into(), NbtTag::String(self.name.clone()));
        raw.insert("states".into(), NbtTag::Compound(self.states.clone()));
        raw.insert("version".into(), NbtTag::Int(self.version));
        NbtTag::Compound(raw)
    }

    pub fn is_air(&self) -> bool {
        self.name == "minecraft:air"
            || self.name == "minecraft:structure_void"
            || self.name.ends_with(":air")
    }

    pub fn is_jigsaw(&self) -> bool {
        self.name.ends_with(":jigsaw")
    }

    pub fn is_translucent(&self) -> bool {
        self.name.contains("glass")
            || self.name.contains("water")
            || self.name.contains("ice")
            || self.name.contains("portal")
            || self.name.contains("slime")
            || self.name.contains("honey")
            || self.name.contains("bubble_column")
            || self.name == "minecraft:structure_void"
    }
}

pub use salp_protocol::StructureLayer;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StructureEdit {
    pub x: u32,
    pub y: u32,
    pub z: u32,
    /// Palette index, or `-1` to clear the layer. Clearing is the portable
    /// erase operation; it does not require injecting an air palette entry.
    pub palette_index: i32,
    #[serde(default)]
    pub layer: StructureLayer,
    /// A new block permutation to add to the shared palette before applying
    /// the edit. This keeps the wire operation compact while allowing the
    /// editor's resolved block library to paint blocks not already present in
    /// the source structure.
    #[serde(default)]
    pub block: Option<McStructureBlock>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub voxel_data: Option<crate::VoxelCellData>,
}

/// New connector fields for the jigsaw block at a position, which stays there.
#[derive(Debug, Clone)]
pub struct StructureConnectorEdit {
    pub x: u32,
    pub y: u32,
    pub z: u32,
    pub patch: salp_protocol::JigsawConnectorPatch,
}

/// Blocks and lossless attachments in an inclusive structure box.
#[derive(Debug, Clone, PartialEq)]
pub struct StructureBlockRead {
    pub palette: Vec<McStructureBlock>,
    pub indices: Vec<u32>,
    pub voxel_data: std::collections::BTreeMap<u32, crate::VoxelCellData>,
}

/// Bound the temporary memory used by a structure clipboard read.
const MAX_STRUCTURE_READ_VOLUME: usize = 2_000_000;

pub use salp_protocol::FaceDirection;

/// One pickable voxel, emitted once even when several of its faces are
/// visible.
pub use salp_protocol::StructurePickBlock;

/// A compact rectangle of coplanar full-cube faces.
///
/// `width` and `height` follow the two varying world axes for the direction:
/// west/east = Y×Z, down/up = X×Z, and north/south = X×Y. Keeping the
/// rectangle in the portable preview contract lets both the structure editor
/// and the future chunk mesher avoid expanding every voxel face in JavaScript.
pub use salp_protocol::StructureQuad;

/// Minimal entity instance data needed by structure/world scene renderers.
/// The complete entity compound remains opaque in `McStructureDocument` so
/// unknown Bedrock fields continue to round-trip losslessly.
pub use salp_protocol::StructureEntityPreview;

/// Compact preview payload used at the WASM/Tauri boundary.
pub type StructurePreviewWire = salp_protocol::StructurePreviewWire<McStructureBlock>;

/// Palette indices encoded with the narrowest representation that can hold
/// every value. Values are offset by one so `0` represents the Bedrock
/// layer-void sentinel `-1`.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "kind", content = "data", rename_all = "lowercase")]
pub enum AdaptiveVoxelBuffer {
    U8(Vec<u8>),
    U16(Vec<u16>),
    U32(Vec<u32>),
}

impl AdaptiveVoxelBuffer {
    pub fn from_indices(indices: &[i32]) -> Self {
        let max = indices
            .iter()
            .copied()
            .max()
            .unwrap_or(-1)
            .saturating_add(1) as u32;
        if u8::try_from(max).is_ok() {
            Self::U8(
                indices
                    .iter()
                    .map(|value| value.saturating_add(1) as u8)
                    .collect(),
            )
        } else if u16::try_from(max).is_ok() {
            Self::U16(
                indices
                    .iter()
                    .map(|value| value.saturating_add(1) as u16)
                    .collect(),
            )
        } else {
            Self::U32(
                indices
                    .iter()
                    .map(|value| value.saturating_add(1) as u32)
                    .collect(),
            )
        }
    }

    pub fn len(&self) -> usize {
        match self {
            Self::U8(values) => values.len(),
            Self::U16(values) => values.len(),
            Self::U32(values) => values.len(),
        }
    }

    pub fn is_empty(&self) -> bool {
        self.len() == 0
    }
}

pub use salp_protocol::StructureRegionKey;

/// Complete replacement mesh for one 32³ structure render region. The
/// effective (primary over secondary) layer and the raw secondary layer are
/// meshed separately so editors can inspect co-located blocks.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StructureRegionScene {
    pub key: StructureRegionKey,
    pub mesh: VoxelMesh,
    pub secondary_mesh: VoxelMesh,
    pub pick_blocks: Vec<StructurePickBlock>,
    pub secondary_pick_blocks: Vec<StructurePickBlock>,
}

/// Initial retained-session state. Large voxel arrays cross the boundary once;
/// subsequent edits carry only changed indices and replacement regions.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StructureSceneSnapshot {
    pub generation: u64,
    pub size: McStructureSize,
    pub palette: Vec<McStructureBlock>,
    pub primary: AdaptiveVoxelBuffer,
    pub secondary: AdaptiveVoxelBuffer,
    pub regions: Vec<StructureRegionScene>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub entities: Vec<StructureEntityPreview>,
}

pub use salp_protocol::StructureVoxelChange;

/// Incremental response for paint, erase, undo, and redo.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StructureScenePatch {
    pub generation: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reset: Option<Box<StructureSceneSnapshot>>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub palette_append: Vec<McStructureBlock>,
    /// Undo may remove palette entries introduced by an attachment edit.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub palette_truncate: Option<u32>,
    /// Replace only the entity projection; voxel metadata stays in the session.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub entities: Option<Vec<StructureEntityPreview>>,
    pub voxels: Vec<StructureVoxelChange>,
    pub regions: Vec<StructureRegionScene>,
    pub removed_regions: Vec<StructureRegionKey>,
}

#[derive(Debug, Clone)]
pub struct McStructureDocument {
    pub format_version: i32,
    pub size: McStructureSize,
    pub palette: Vec<McStructureBlock>,
    pub primary: Vec<i32>,
    pub secondary: Vec<i32>,
    pub entities: NbtList,
    pub structure_world_origin: [i32; 3],
    /// Decoded root data. Known fields are replaced on write, leaving all
    /// unknown tags and future Bedrock extensions intact.
    root: NbtCompound,
    palette_raw: Vec<NbtCompound>,
    /// Where `block_indices` sat in the source `structure` compound; the
    /// layers are held only in `primary`/`secondary` and written back there.
    block_indices_position: Option<usize>,
}

impl McStructureDocument {
    pub fn create(
        size: McStructureSize,
        initial_block: McStructureBlock,
    ) -> Result<Self, StructureError> {
        let count = size.block_count()?;
        Ok(Self {
            format_version: CURRENT_STRUCTURE_FORMAT_VERSION,
            size,
            palette: vec![initial_block],
            primary: vec![0; count],
            secondary: vec![-1; count],
            entities: NbtList {
                element_type: NbtTagType::Compound,
                values: Vec::new(),
            },
            structure_world_origin: [0, 0, 0],
            root: IndexMap::new(),
            palette_raw: vec![IndexMap::new()],
            block_indices_position: None,
        })
    }

    pub fn block(
        &self,
        x: u32,
        y: u32,
        z: u32,
    ) -> Result<Option<&McStructureBlock>, StructureError> {
        let index = self.size.index(x, y, z)?;
        Ok(first_layer(self.primary[index], self.secondary[index])
            .and_then(|value| self.palette.get(value as usize)))
    }

    /// Extract connector data for every jigsaw voxel, including newly placed
    /// blocks without entity data. Unknown NBT fields stay untouched in `root`.
    pub fn jigsaws(&self) -> Vec<McStructureJigsaw> {
        let position_data = self.position_data();
        let jigsaw_palette = self
            .palette
            .iter()
            .map(McStructureBlock::is_jigsaw)
            .collect::<Vec<_>>();
        if !jigsaw_palette.contains(&true) {
            return Vec::new();
        }
        let empty = NbtCompound::new();
        let yz = self.size.y as usize * self.size.z as usize;
        self.primary
            .iter()
            .enumerate()
            .filter_map(|(index, &primary)| {
                let palette_index = first_layer(primary, self.secondary[index])? as usize;
                if !jigsaw_palette[palette_index] {
                    return None;
                }
                let block = &self.palette[palette_index];
                let x = (index / yz) as u32;
                let y = (index % yz / self.size.z as usize) as u32;
                let z = (index % self.size.z as usize) as u32;
                let entry = position_data
                    .and_then(|positions| positions.get(&index.to_string()))
                    .and_then(NbtTag::as_compound)
                    .unwrap_or(&empty);
                let entity = entry
                    .get("block_entity_data")
                    .or_else(|| entry.get("blockEntityData"))
                    .and_then(NbtTag::as_compound)
                    .unwrap_or(entry);
                Some(McStructureJigsaw {
                    x,
                    y,
                    z,
                    facing: jigsaw_facing(&block.states),
                    rotation: jigsaw_rotation(&block.states),
                    name: jigsaw_name(entity, &["name"]),
                    target: jigsaw_name(entity, &["target", "target_name"]),
                    target_pool: jigsaw_name(entity, &["target_pool", "pool"]),
                    turns_into: nbt_string(entity, &["final_state", "turns_into"])
                        .as_deref()
                        .map(parse_block_state_spec)
                        .unwrap_or_else(McStructureBlock::air),
                    joint: nbt_string(entity, &["joint", "joint_type"])
                        .unwrap_or_else(|| "rollable".into()),
                    selection_priority: nbt_i32(entity, &["selection_priority"]).unwrap_or(0),
                    placement_priority: nbt_i32(entity, &["placement_priority"]).unwrap_or(0),
                })
            })
            .collect()
    }

    /// Write the authored connector fields of the jigsaw block at a position.
    /// Unknown block-entity fields stay untouched; a missing entry is created
    /// with the `JigsawBlock` id Minecraft expects.
    pub fn set_jigsaw(
        &mut self,
        x: u32,
        y: u32,
        z: u32,
        data: &salp_protocol::JigsawConnectorData,
    ) -> Result<(), StructureError> {
        self.patch_jigsaw(
            x,
            y,
            z,
            &salp_protocol::JigsawConnectorPatch {
                name: Some(data.name.clone()),
                target: Some(data.target.clone()),
                target_pool: Some(data.target_pool.clone()),
                final_state: Some(data.final_state.clone()),
                joint: Some(data.joint.clone()),
                selection_priority: Some(data.selection_priority),
                placement_priority: Some(data.placement_priority),
                facing: None,
                rotation: None,
            },
        )
    }

    /// Merge a connector patch into the current NBT, preserving omitted fields.
    pub fn patch_jigsaw(
        &mut self,
        x: u32,
        y: u32,
        z: u32,
        data: &salp_protocol::JigsawConnectorPatch,
    ) -> Result<(), StructureError> {
        let index = self.size.index(x, y, z)?;
        if data.facing.is_some() || data.rotation.is_some() {
            self.orient_jigsaw(x, y, z, data.facing, data.rotation)?;
        }
        let structure = child_compound(&mut self.root, "structure");
        let palette = child_compound(structure, "palette");
        let default_palette = child_compound(palette, "default");
        let positions = child_compound(default_palette, "block_position_data");
        let entry = child_compound(positions, &index.to_string());
        // Match the legacy shapes accepted by `jigsaws` when merging a patch.
        let entity = if entry.contains_key("block_entity_data") {
            child_compound(entry, "block_entity_data")
        } else if entry.contains_key("blockEntityData") {
            child_compound(entry, "blockEntityData")
        } else if [
            "id",
            "name",
            "target",
            "target_name",
            "target_pool",
            "pool",
            "final_state",
            "turns_into",
            "joint",
            "joint_type",
            "selection_priority",
            "placement_priority",
        ]
        .iter()
        .any(|key| entry.contains_key(*key))
        {
            entry
        } else {
            child_compound(entry, "block_entity_data")
        };
        entity
            .entry("id".into())
            .or_insert_with(|| NbtTag::String("JigsawBlock".into()));
        entity.entry("isMovable".into()).or_insert(NbtTag::Byte(1));
        for (key, value) in [("x", x), ("y", y), ("z", z)] {
            entity
                .entry(key.into())
                .or_insert(NbtTag::Int(value as i32));
        }
        for (key, value, alias, default) in [
            ("name", data.name.as_deref(), "name", ""),
            ("target", data.target.as_deref(), "target_name", ""),
            ("target_pool", data.target_pool.as_deref(), "pool", ""),
            (
                "final_state",
                data.final_state.as_deref(),
                "turns_into",
                "minecraft:air",
            ),
            ("joint", data.joint.as_deref(), "joint_type", "rollable"),
        ] {
            let value = value
                .map(|value| if value.is_empty() { default } else { value }.to_owned())
                .or_else(|| nbt_string(entity, &[key, alias]))
                .unwrap_or_else(|| default.to_owned());
            entity.insert(key.into(), NbtTag::String(value));
        }
        for (key, value) in [
            ("selection_priority", data.selection_priority),
            ("placement_priority", data.placement_priority),
        ] {
            let value = value.or_else(|| nbt_i32(entity, &[key])).unwrap_or(0);
            entity.insert(key.into(), NbtTag::Int(value));
        }
        Ok(())
    }

    /// Fails before changing anything when a position is outside the volume.
    pub fn apply_connectors(
        &mut self,
        connectors: &[StructureConnectorEdit],
    ) -> Result<(), StructureError> {
        for edit in connectors {
            self.size.index(edit.x, edit.y, edit.z)?;
        }
        for edit in connectors {
            self.patch_jigsaw(edit.x, edit.y, edit.z, &edit.patch)?;
        }
        Ok(())
    }

    /// Point the jigsaw block at a position in a new direction, keeping its
    /// other block states. Non-jigsaw blocks are left alone.
    fn orient_jigsaw(
        &mut self,
        x: u32,
        y: u32,
        z: u32,
        facing: Option<FaceDirection>,
        rotation: Option<u8>,
    ) -> Result<(), StructureError> {
        let index = self.size.index(x, y, z)?;
        let layer = if self.primary[index] >= 0 {
            StructureLayer::Primary
        } else {
            StructureLayer::Secondary
        };
        let source = self.block_index(x, y, z, layer)? as usize;
        let Some(mut block) = self.palette.get(source).cloned() else {
            return Ok(());
        };
        if !block.is_jigsaw() {
            return Ok(());
        }
        if let Some(facing) = facing {
            block.states.insert(
                "facing_direction".into(),
                NbtTag::Int(crate::block_state::facing_code(facing)),
            );
        }
        if let Some(rotation) = rotation {
            block
                .states
                .insert("rotation".into(), NbtTag::Int(i32::from(rotation % 4)));
        }
        let oriented = Self::palette_index_with_source(
            &mut self.palette,
            &mut self.palette_raw,
            &block,
            Some(source),
        );
        self.set_palette_index(x, y, z, oriented, layer)
    }

    pub fn block_index(
        &self,
        x: u32,
        y: u32,
        z: u32,
        layer: StructureLayer,
    ) -> Result<i32, StructureError> {
        let index = self.size.index(x, y, z)?;
        Ok(match layer {
            StructureLayer::Primary => self.primary[index],
            StructureLayer::Secondary => self.secondary[index],
        })
    }

    pub fn set_block(
        &mut self,
        x: u32,
        y: u32,
        z: u32,
        block: McStructureBlock,
    ) -> Result<u32, StructureError> {
        self.set_block_in_layer(x, y, z, block, StructureLayer::Primary)
    }

    pub fn set_block_in_layer(
        &mut self,
        x: u32,
        y: u32,
        z: u32,
        block: McStructureBlock,
        layer: StructureLayer,
    ) -> Result<u32, StructureError> {
        self.size.index(x, y, z)?;
        let palette_index = self.palette_index(&block);
        self.set_palette_index(x, y, z, palette_index, layer)?;
        Ok(palette_index)
    }

    /// Place a block by its [`Self::palette_index`].
    pub fn set_palette_index(
        &mut self,
        x: u32,
        y: u32,
        z: u32,
        palette_index: u32,
        layer: StructureLayer,
    ) -> Result<(), StructureError> {
        let index = self.size.index(x, y, z)?;
        match layer {
            StructureLayer::Primary => self.primary[index] = palette_index as i32,
            StructureLayer::Secondary => self.secondary[index] = palette_index as i32,
        }
        Ok(())
    }

    pub fn apply_edits(&mut self, edits: &[StructureEdit]) -> Result<(), StructureError> {
        // Validate the complete batch before mutating the document. A bad
        // coordinate or palette index must never partially apply a paint
        // burst, which also makes retries from the web worker deterministic.
        for edit in edits {
            self.size.index(edit.x, edit.y, edit.z)?;
            if edit.block.is_none()
                && (edit.palette_index < -1
                    || (edit.palette_index >= 0
                        && edit.palette_index as usize >= self.palette.len()))
            {
                return Err(StructureError::InvalidPaletteIndex {
                    index: edit.palette_index,
                });
            }
        }
        let mut attachments = edits
            .iter()
            .map(|edit| {
                edit.voxel_data
                    .as_ref()
                    .map(|data| {
                        crate::voxel_data::decode(
                            data,
                            [edit.x as i32, edit.y as i32, edit.z as i32],
                        )
                    })
                    .transpose()
            })
            .collect::<Result<Vec<_>, _>>()?;
        // The last explicit paste at each cell replaces earlier actors. Keep
        // their original insertion order when the edits are applied below.
        if !self.entities.values.is_empty()
            || attachments
                .iter()
                .flatten()
                .any(|data| !data.entities.is_empty())
        {
            let mut replaced = HashSet::new();
            for (edit, data) in edits.iter().zip(&mut attachments).rev() {
                if edit.layer == StructureLayer::Primary {
                    if let Some(data) = data {
                        if !replaced.insert([edit.x as i32, edit.y as i32, edit.z as i32]) {
                            data.entities.clear();
                        }
                    }
                }
            }
            if !replaced.is_empty() {
                self.entities.values.retain(|entity| {
                    entity
                        .as_compound()
                        .and_then(crate::voxel_data::entity_cell)
                        .is_none_or(|cell| !replaced.contains(&cell))
                });
            }
        }
        let mut positions = (self.position_data().is_some_and(|data| !data.is_empty())
            || edits
                .iter()
                .any(|edit| edit.layer == StructureLayer::Primary && edit.voxel_data.is_some()))
        .then(|| {
            let structure = child_compound(&mut self.root, "structure");
            let palette = child_compound(structure, "palette");
            let default = child_compound(palette, "default");
            child_compound(default, "block_position_data")
        });
        // Each replacement must see the previous edit at the same cell.
        for (edit, data) in edits.iter().zip(attachments) {
            let palette_index = edit
                .block
                .as_ref()
                .map(|block| {
                    Self::palette_index_with_source(
                        &mut self.palette,
                        &mut self.palette_raw,
                        block,
                        None,
                    ) as i32
                })
                .unwrap_or(edit.palette_index);
            let index = self.size.index(edit.x, edit.y, edit.z)?;
            match edit.layer {
                StructureLayer::Primary => {
                    if let Some(positions) = positions.as_deref_mut() {
                        if data.is_some() || edit.changes_block(&self.palette, self.primary[index])
                        {
                            edit.apply_clipboard_data(positions, &mut self.entities, index, data);
                        }
                    }
                    self.primary[index] = palette_index;
                }
                StructureLayer::Secondary => self.secondary[index] = palette_index,
            }
        }
        Ok(())
    }

    /// Resize the volume and preserve its existing voxel coordinates.
    pub fn resize(&mut self, size: McStructureSize) -> Result<(), StructureError> {
        let new_count = size.block_count()?;
        let old_size = self.size;
        let air_index = self.palette_index(&McStructureBlock::air()) as i32;
        let mut primary = vec![air_index; new_count];
        let mut secondary = vec![-1; new_count];
        for x in 0..old_size.x.min(size.x) {
            for y in 0..old_size.y.min(size.y) {
                for z in 0..old_size.z.min(size.z) {
                    let old_index = old_size.index(x, y, z)?;
                    let new_index = size.index(x, y, z)?;
                    primary[new_index] = self.primary[old_index];
                    secondary[new_index] = self.secondary[old_index];
                }
            }
        }
        self.remap_position_data(old_size, size);
        self.size = size;
        self.primary = primary;
        self.secondary = secondary;
        Ok(())
    }

    fn remap_position_data(&mut self, old_size: McStructureSize, new_size: McStructureSize) {
        let Some(structure) = self
            .root
            .get_mut("structure")
            .and_then(NbtTag::as_compound_mut)
        else {
            return;
        };
        let Some(palette) = structure
            .get_mut("palette")
            .and_then(NbtTag::as_compound_mut)
        else {
            return;
        };
        let Some(default_palette) = palette.get_mut("default").and_then(NbtTag::as_compound_mut)
        else {
            return;
        };
        let Some(position_data) = default_palette
            .get_mut("block_position_data")
            .and_then(NbtTag::as_compound_mut)
        else {
            return;
        };
        let entries = std::mem::take(position_data);
        let mut remapped = NbtCompound::new();
        for (raw_index, value) in entries {
            let Some([x, y, z]) = clipboard::position_cell(&raw_index, old_size) else {
                continue;
            };
            let Ok(new_index) = new_size.index(x, y, z) else {
                continue;
            };
            remapped.insert(new_index.to_string(), value);
        }
        *position_data = remapped;
    }

    /// Build the reduced preview sent across the runtime boundary.
    pub fn compact_preview(&self) -> StructurePreviewWire {
        let primary_block_indices = self.primary.clone();
        let secondary_block_indices = self.secondary.clone();
        let block_indices = self.effective_block_indices();
        let pick_blocks = self.visible_pick_blocks(&block_indices);
        let secondary_pick_blocks = self.secondary_pick_blocks();
        let secondary_quads = if self
            .secondary
            .iter()
            .any(|&index| index >= 0 && !self.palette[index as usize].is_air())
        {
            compact_quads(&self.secondary, self.size, &self.palette)
        } else {
            Vec::new()
        };
        StructurePreviewWire {
            size: self.size,
            palette: self.palette.clone(),
            pick_blocks,
            secondary_pick_blocks,
            quads: compact_quads(&block_indices, self.size, &self.palette),
            secondary_quads,
            primary_block_indices,
            secondary_block_indices,
            entities: self.entity_previews(),
        }
    }

    fn entity_previews(&self) -> Vec<StructureEntityPreview> {
        self.entities
            .values
            .iter()
            .filter_map(|value| {
                let entity = value.as_compound()?;
                let identifier = nbt_string(entity, &["identifier", "Identifier", "id", "Id"])?;
                let position = nbt_float_list(entity, &["Pos", "pos", "Position"])?;
                let rotation = nbt_float_list_2(entity, &["Rotation", "rotation"]);
                Some(StructureEntityPreview {
                    identifier,
                    position,
                    rotation,
                })
            })
            .collect()
    }

    fn effective_block_indices(&self) -> Vec<i32> {
        self.primary
            .iter()
            .zip(&self.secondary)
            .map(|(&primary, &secondary)| first_layer(primary, secondary).unwrap_or(-1))
            .collect()
    }

    fn visible_pick_blocks(&self, block_indices: &[i32]) -> Vec<StructurePickBlock> {
        let shapes = palette_shapes(&self.palette);
        let model_candidates = crate::block_shape::palette_model_candidates(&self.palette, &shapes);
        let air = self
            .palette
            .iter()
            .zip(&shapes)
            .map(|(block, shape)| block.is_air() || *shape == crate::block_shape::BlockShape::Air)
            .collect::<Vec<_>>();
        let mut pick_blocks = Vec::with_capacity(block_indices.len().min(1_000_000));
        for x in 0..self.size.x {
            for y in 0..self.size.y {
                for z in 0..self.size.z {
                    let index = ((x * self.size.y + y) * self.size.z + z) as usize;
                    let palette_index = block_indices[index];
                    if palette_index < 0 || air[palette_index as usize] {
                        continue;
                    }
                    let exposed = model_candidates[palette_index as usize]
                        || [
                            FaceDirection::West,
                            FaceDirection::East,
                            FaceDirection::Down,
                            FaceDirection::Up,
                            FaceDirection::North,
                            FaceDirection::South,
                        ]
                        .into_iter()
                        .any(|direction| {
                            face_is_exposed_with(
                                block_indices,
                                self.size,
                                &self.palette,
                                &shapes,
                                (x, y, z),
                                direction,
                            )
                        });
                    if exposed {
                        pick_blocks.push(StructurePickBlock {
                            x,
                            y,
                            z,
                            palette_index: palette_index as u32,
                        });
                    }
                }
            }
        }
        pick_blocks
    }

    fn secondary_pick_blocks(&self) -> Vec<StructurePickBlock> {
        if self
            .secondary
            .iter()
            .all(|&index| index < 0 || self.palette[index as usize].is_air())
        {
            return Vec::new();
        }
        self.visible_pick_blocks(&self.secondary)
    }

    /// The palette entry equal to `block`, added when there is none.
    pub fn palette_index(&mut self, block: &McStructureBlock) -> u32 {
        Self::palette_index_with_source(&mut self.palette, &mut self.palette_raw, block, None)
    }

    /// A derived permutation must keep the opaque fields of its source entry.
    fn palette_index_with_source(
        palette: &mut Vec<McStructureBlock>,
        palette_raw: &mut Vec<NbtCompound>,
        block: &McStructureBlock,
        source: Option<usize>,
    ) -> u32 {
        // Compare opaque fields by their NBT bytes, including NaNs and signed zero.
        fn extras(raw: Option<&NbtCompound>) -> Option<Vec<u8>> {
            let fields: NbtCompound = raw
                .into_iter()
                .flatten()
                .filter(|(key, _)| !matches!(key.as_str(), "name" | "states" | "version"))
                .map(|(key, value)| (key.clone(), value.clone()))
                .collect();
            if fields.is_empty() {
                Some(Vec::new())
            } else {
                write_nbt(&fields).ok()
            }
        }

        let raw = source.and_then(|index| palette_raw.get(index));
        let target = source.and_then(|_| extras(raw));
        if let Some(index) = palette.iter().enumerate().position(|(index, entry)| {
            entry == block
                && (source.is_none()
                    || target.is_some() && target == extras(palette_raw.get(index)))
        }) {
            return index as u32;
        }
        palette.push(block.clone());
        palette_raw.push(raw.cloned().unwrap_or_default());
        (palette.len() - 1) as u32
    }
}

fn nbt_string(compound: &NbtCompound, keys: &[&str]) -> Option<String> {
    keys.iter()
        .find_map(|key| compound.get(*key).and_then(NbtTag::as_str))
        .map(str::to_owned)
}

/// A connector's name, target or pool. Minecraft writes `minecraft:empty` for one that is not set.
fn jigsaw_name(entity: &NbtCompound, keys: &[&str]) -> String {
    nbt_string(entity, keys)
        .filter(|value| value != "minecraft:empty")
        .unwrap_or_default()
}

fn nbt_i32(compound: &NbtCompound, keys: &[&str]) -> Option<i32> {
    keys.iter()
        .find_map(|key| compound.get(*key).and_then(NbtTag::as_i32_coerced))
}

fn nbt_float(value: &NbtTag) -> Option<f32> {
    value.as_f32_coerced()
}

fn nbt_float_list(compound: &NbtCompound, keys: &[&str]) -> Option<[f32; 3]> {
    let NbtTag::List(list) = keys.iter().find_map(|key| compound.get(*key))? else {
        return None;
    };
    if list.values.len() < 3 {
        return None;
    }
    Some([
        nbt_float(&list.values[0])?,
        nbt_float(&list.values[1])?,
        nbt_float(&list.values[2])?,
    ])
}

fn nbt_float_list_2(compound: &NbtCompound, keys: &[&str]) -> Option<[f32; 2]> {
    let NbtTag::List(list) = keys.iter().find_map(|key| compound.get(*key))? else {
        return None;
    };
    if list.values.len() < 2 {
        return None;
    }
    Some([nbt_float(&list.values[0])?, nbt_float(&list.values[1])?])
}

fn jigsaw_rotation(states: &NbtCompound) -> u8 {
    match states
        .get("rotation")
        .or_else(|| states.get("minecraft:rotation"))
    {
        Some(NbtTag::Int(value)) => value.rem_euclid(4) as u8,
        Some(NbtTag::Byte(value)) => (*value as i32).rem_euclid(4) as u8,
        _ => 0,
    }
}

fn child_compound<'a>(parent: &'a mut NbtCompound, key: &str) -> &'a mut NbtCompound {
    let entry = parent
        .entry(key.to_owned())
        .or_insert_with(|| NbtTag::Compound(NbtCompound::new()));
    if entry.as_compound().is_none() {
        *entry = NbtTag::Compound(NbtCompound::new());
    }
    entry.as_compound_mut().expect("compound entry")
}

fn jigsaw_facing(states: &NbtCompound) -> FaceDirection {
    let value = states
        .get("facing_direction")
        .or_else(|| states.get("minecraft:facing_direction"));
    match value {
        Some(NbtTag::Int(code)) => crate::block_state::facing_from_code(*code),
        Some(NbtTag::String(name)) => crate::block_state::direction_from_name(name),
        _ => None,
    }
    .unwrap_or(FaceDirection::North)
}

fn parse_block_state_spec(value: &str) -> McStructureBlock {
    let value = value.trim();
    let (name, states_source) = value
        .split_once('[')
        .map(|(name, states)| (name.trim(), states.strip_suffix(']').unwrap_or(states)))
        .unwrap_or((value, ""));
    let mut states = NbtCompound::new();
    for assignment in states_source
        .split(',')
        .map(str::trim)
        .filter(|value| !value.is_empty())
    {
        let Some((key, value)) = assignment.split_once('=') else {
            continue;
        };
        let key = key.trim().trim_matches(['"', '\'']).to_owned();
        let raw = value.trim();
        let tag = match raw.as_bytes() {
            [b'"', .., b'"'] | [b'\'', .., b'\''] => {
                NbtTag::String(raw[1..raw.len() - 1].to_owned())
            }
            b"true" => NbtTag::Byte(1),
            b"false" => NbtTag::Byte(0),
            _ => raw
                .parse::<i32>()
                .map(NbtTag::Int)
                .unwrap_or_else(|_| NbtTag::String(raw.to_owned())),
        };
        states.insert(key, tag);
    }
    McStructureBlock {
        name: if name.is_empty() {
            "minecraft:air"
        } else {
            name
        }
        .to_owned(),
        states,
        version: 18168865,
    }
}

/// Read one uncompressed little-endian Bedrock structure document.
pub fn read_mcstructure(bytes: &[u8]) -> Result<McStructureDocument, StructureError> {
    McStructureDocument::from_bytes(bytes)
}

/// Write a structure document using the current compact Bedrock format.
pub fn write_mcstructure(document: &McStructureDocument) -> Result<Vec<u8>, StructureError> {
    document.to_bytes()
}

/// Create a new structure document filled with one block permutation.
pub fn create_mcstructure(
    size: McStructureSize,
    initial_block: McStructureBlock,
) -> Result<McStructureDocument, StructureError> {
    McStructureDocument::create(size, initial_block)
}

#[cfg(test)]
mod tests;
