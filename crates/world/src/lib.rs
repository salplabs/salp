//! Minecraft Bedrock world discovery and push/pull synchronization.
//!
//! This crate is the shared core behind `salp world` (CLI) and the Salp IDE
//! desktop World Sync panel. Portable structure, NBT, editing, and preview
//! services also support WASM; native discovery and installed-world synchronization
//! are gated separately. NBT and structure codecs/editing live in `salp_bedrock_formats`.

mod block_registry;
#[cfg(not(target_arch = "wasm32"))]
mod blockintosh;
mod chunk_preview;
mod compressors;
#[cfg(not(target_arch = "wasm32"))]
mod confine;
#[cfg(not(target_arch = "wasm32"))]
mod copy_directory;
mod db_env;
mod db_files;
mod db_reads;
mod decoded_column;
#[cfg(not(target_arch = "wasm32"))]
mod discover;
mod edit_input;
mod error;
#[cfg(windows)]
mod front;
#[cfg(not(target_arch = "wasm32"))]
mod icon;
#[cfg(not(target_arch = "wasm32"))]
mod installs;
mod keys;
mod level_dat;
#[cfg(not(target_arch = "wasm32"))]
mod list;
#[cfg(not(target_arch = "wasm32"))]
mod machine;
#[cfg(not(target_arch = "wasm32"))]
mod membership;
#[cfg(not(target_arch = "wasm32"))]
mod open;
#[cfg(not(target_arch = "wasm32"))]
mod options;
mod preview_cache;
mod section_visibility;
#[cfg(any(target_arch = "wasm32", test))]
mod snapshot_files;
mod subchunk;
#[cfg(not(target_arch = "wasm32"))]
mod sync;
mod web_session;
mod world_clipboard;
#[cfg(not(target_arch = "wasm32"))]
mod world_db;
mod world_edit;
mod world_file_commit;
mod world_lod;
mod world_region;
#[cfg(not(target_arch = "wasm32"))]
mod world_save;
mod world_wire;

#[cfg(not(target_arch = "wasm32"))]
pub use options::{minecraft_setup, set_up_minecraft};

pub use chunk_preview::{
    build_chunk_preview, ChunkPreview, ChunkPreviewError, RawChunkRecord, MAX_QUADS_PER_PREVIEW,
    MAX_SUB_CHUNKS_PER_COLUMN,
};
#[cfg(not(target_arch = "wasm32"))]
pub use confine::{allowed_world_roots, confine_world_path, confine_world_path_in_project};
#[cfg(not(target_arch = "wasm32"))]
pub use copy_directory::{copy_directory, CopyError, SymbolicLinks};
pub use decoded_column::{
    decode_chunk_column, decode_chunk_column_with, DecodedBlockLayer, DecodedChunkColumn,
    DecodedChunkSlab, PaletteTable,
};
#[cfg(not(target_arch = "wasm32"))]
pub use discover::{
    detect_com_mojang_paths, project_world_roots, read_project_config, select_minecraft_root,
};
pub use error::{Result, WorldError};
#[cfg(not(target_arch = "wasm32"))]
pub use icon::{load_world_icon, WorldIcon, MAX_WORLD_ICON_BYTES};
#[cfg(not(target_arch = "wasm32"))]
pub use installs::{
    detect_log_folders, detect_minecraft_installs, detect_minecraft_installs_in,
    InstallEnvironment, MinecraftTargets,
};
pub use keys::{ChunkKey, ChunkKeyError, ChunkKeyTag, Dimension};
pub use level_dat::{
    create_world_level_dat, read_world_level_dat, world_metadata_from_files, WorldGenerator,
    WorldMetadata, LEVEL_DAT_STORAGE_VERSION,
};
#[cfg(not(target_arch = "wasm32"))]
pub use list::{
    delete_configured_world, delete_installed_world, list_configured_worlds, list_installed_worlds,
    list_worlds, list_worlds_with_config, WorldEntry, WorldsList,
};
#[cfg(not(target_arch = "wasm32"))]
pub use machine::{
    machine_settings_path, read_machine_settings, read_machine_settings_at, write_machine_settings,
    write_machine_settings_at,
};
#[cfg(not(target_arch = "wasm32"))]
pub use membership::mark_project_worlds;
#[cfg(not(target_arch = "wasm32"))]
pub use open::{open_world, open_worlds_with_packs, OpenWorld};
pub use preview_cache::{
    PreviewCacheEntry, PreviewColumnCache, PreviewColumnKey, RegionMeshCache, RegionMeshKey,
};
pub use section_visibility::{face_pair_bit, section_visibility, ALL_FACES_CONNECTED};
pub use subchunk::{BlockLayer, SubChunk, SubChunkError, SUBCHUNK_AXIS, SUBCHUNK_VOLUME};
#[cfg(not(target_arch = "wasm32"))]
pub use sync::{
    copy_planned_world, execute_sync, plan_selected_sync, plan_sync, replace_world_directory,
    SyncDirection, SyncPlan,
};
#[cfg(target_arch = "wasm32")]
pub use web_session::{open_world_db_snapshot, WebWorldSnapshot};
#[cfg(not(target_arch = "wasm32"))]
pub use world_db::{SubChunkReader, WorldDb, WorldDbSnapshot, WorldSnapshotCache};
pub use world_edit::WorldEditRecordError;
pub use world_edit::{
    apply_edits_to_records, read_blocks, WorldBlockEdit, WorldBlockRead, WorldEditError,
    WorldEditSummary, MAX_BLOCK_READ_VOLUME,
};
pub use world_lod::MAX_WORLD_LOD;
pub use world_region::{
    build_world_region_mesh, build_world_region_mesh_from_columns,
    build_world_region_mesh_from_columns_in_y, build_world_region_section_from_columns,
    world_region_chunk_range, world_region_in_radius, world_region_sections_from_columns,
    world_regions_for_columns, world_sections_for_cells, WorldRegionError, WorldRegionGroup,
    WorldRegionMesh, WorldRegionPart, WorldRegionPickColumn, WorldRegionSource,
    WORLD_RENDER_REGION_AXIS, WORLD_RENDER_SECTION_HEIGHT,
};
pub use world_wire::{
    encode_cached_region_outcomes, encode_world_chunk_outcomes, encode_world_region_outcomes,
    EncodedRegionMesh, WorldChunkWireOutcome, WorldRegionWireOutcome, WorldWireError,
};

#[cfg(not(target_arch = "wasm32"))]
pub use world_save::{WorldSaveError, WorldSaveState};

pub use world_file_commit::{commit_world_files, hash_file, WorldFileHashes};
