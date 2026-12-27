//! Portable Bedrock NBT and structure formats, retained edits and voxel meshing.
//!
//! This crate has no world storage, project indexing, filesystem or host effects.
//! Callers own input bytes and publication of serialized/preview results.

pub mod binary;
mod block_shape;
pub mod block_state;
mod edit_input;
pub mod nbt;
pub mod nbt_state_json;
pub mod structure;
mod structure_wire;
pub mod texture_tiles;
pub mod voxel_data;
mod voxel_mesh;

pub use block_shape::{block_shape, inventory_shape, BlockShape, BoxShape, ShapeBox};
pub use nbt::{
    read_nbt, read_nbt_sequence, write_nbt, NbtCompound, NbtDocument, NbtError, NbtList,
    NbtMembers, NbtNode, NbtNumbers, NbtSequence, NbtTag, NbtTagType,
};
pub use nbt_state_json::NbtStateJsonError;
pub use structure::{
    create_mcstructure, inflate_structure_payload, read_mcstructure, write_mcstructure,
    AdaptiveVoxelBuffer, FaceDirection, McStructureBlock, McStructureDocument, McStructureJigsaw,
    McStructureSession, McStructureSize, McStructureSizeExt, PaletteDecodeMode, StructureBlockRead,
    StructureConnectorEdit, StructureEdit, StructureEntityPreview, StructureError, StructureLayer,
    StructurePickBlock, StructurePreviewWire, StructureQuad, StructureRegionKey,
    StructureRegionScene, StructureScenePatch, StructureSceneSnapshot, StructureVoxelChange,
    CURRENT_STRUCTURE_FORMAT_VERSION, MAX_STRUCTURE_AXIS, MAX_STRUCTURE_BLOCKS,
    STRUCTURE_RENDER_REGION_AXIS,
};
pub use structure_wire::{
    encode_structure_scene_patch, encode_structure_scene_snapshot, StructureWireError,
};
pub use voxel_data::{VoxelCellData, VoxelDataTransform};
pub use voxel_mesh::{
    expand_voxel_mesh, fallback_color, interior_rows, mesh_dense_cells, mesh_dense_cells_unpicked,
    mesh_dense_region, pack_vertex_face, voxel_mesh_vertices, CellClass, ColumnMasks,
    DenseVoxelVolume, ExpandedVoxelMesh, PreparedVoxelPalette, QuadRect, QuadStorage, VoxelLookup,
    VoxelMesh, VoxelMeshError, VoxelMeshGroup, VoxelMesher, VoxelModelInstance, MESH_UNIT,
};
