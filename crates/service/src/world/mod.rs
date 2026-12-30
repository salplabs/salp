//! World discovery, sync, preview, and structure sessions owned by `salp_service`.
//!
//! Thin wrappers around `salp_world` plus the [`WorldStores`] each
//! [`crate::Service`] owns. Preview meshes travel inline as frame blobs.
//!
//! Browser artifacts use File System Access snapshots (`WebWorldSnapshot`) for
//! preview sessions; native discovery/sync and LevelDB preview remain
//! desktop/CLI-only.

#[cfg(not(target_arch = "wasm32"))]
use salp_protocol::Blob;
use salp_protocol::{HostError, McStructureSessionOpen, WorldRequest, WorldResponse};
use std::{
    sync::atomic::{AtomicU64, Ordering},
    sync::{Arc, Mutex},
};

use salp_bedrock_formats::{McStructureDocument, StructureConnectorEdit, StructureEdit};

#[cfg(not(target_arch = "wasm32"))]
use crate::error;
use crate::host::Host;
use crate::session_registry::{Lease, RegistryError, SessionRegistry};
use crate::structure_wire::structure_preview_wire;

#[cfg(not(target_arch = "wasm32"))]
use crate::blocking_session::{BlockingOperation, BlockingSession};
#[cfg(not(target_arch = "wasm32"))]
use salp_protocol::{
    WorldChunkRequest, WorldChunkSummary, WorldDimensionDescriptor, WorldIconDto,
    WorldRegionOccupancy, WorldRegionOccupancyRequest, WorldRegionRequest, WorldSessionOpen,
};
#[cfg(not(target_arch = "wasm32"))]
use salp_world::{
    build_chunk_preview, ChunkKey, ChunkKeyTag, Dimension, SyncPlan, WorldIcon, WorldsList,
};

#[cfg(not(target_arch = "wasm32"))]
use std::{
    collections::{BTreeMap, HashMap, HashSet},
    path::{Path, PathBuf},
};

#[cfg(not(target_arch = "wasm32"))]
fn world_preview_pool() -> &'static rayon::ThreadPool {
    static POOL: std::sync::OnceLock<rayon::ThreadPool> = std::sync::OnceLock::new();
    POOL.get_or_init(|| {
        let threads = std::thread::available_parallelism()
            .map(|count| count.get().min(8))
            .unwrap_or(1);
        rayon::ThreadPoolBuilder::new()
            .num_threads(threads)
            .build()
            .expect("world preview rayon pool must build")
    })
}

const MAX_STRUCTURE_SESSIONS: usize = 64;
/// Upper bound on concurrently open world preview sessions.
const MAX_WORLD_SESSIONS: usize = 8;
/// Chunks fetched per `load_world_chunks` call; the IDE streams around the
/// camera by requesting successive rings through repeated calls.
#[cfg(not(target_arch = "wasm32"))]
pub(crate) use salp_protocol::MAX_WORLD_CHUNKS_PER_REQUEST as MAX_CHUNKS_PER_REQUEST;
/// Voxel edits accepted per `apply_world_edits` call; paint batches stay far
/// below this in practice.
#[cfg(not(target_arch = "wasm32"))]
pub(crate) const MAX_EDITS_PER_REQUEST: u32 = salp_protocol::MAX_WORLD_EDITS_PER_REQUEST as u32;

/// Native counterpart to the WASM-retained structure document.
pub(crate) struct McStructureSessionStore {
    next_id: AtomicU64,
    sessions: SessionRegistry<String, Mutex<salp_bedrock_formats::McStructureSession>>,
}

impl Default for McStructureSessionStore {
    fn default() -> Self {
        Self {
            next_id: AtomicU64::new(1),
            sessions: SessionRegistry::new(MAX_STRUCTURE_SESSIONS),
        }
    }
}

/// Retained LevelDB handles for open world previews and edits.
#[cfg(not(target_arch = "wasm32"))]
struct WorldPreviewSession {
    db: salp_world::WorldDbSnapshot,
    /// Original database opened only by the explicit Save command.
    source_db_path: PathBuf,
    /// Complete replacement records staged by the editor. Nothing in this
    /// map reaches LevelDB until the user explicitly saves the tab.
    staged_records: BTreeMap<Vec<u8>, Vec<u8>>,
    save_state: salp_world::WorldSaveState,
    spatial: HashMap<Dimension, WorldDimensionSpatial>,
    /// Advances when visible block data changes, independently of camera loads.
    content_revision: u64,
    region_meshes: salp_world::RegionMeshCache<Arc<salp_world::EncodedRegionMesh>>,
}

#[cfg(not(target_arch = "wasm32"))]
const WORLD_REGION_MESH_CACHE_BUDGET: usize = 128 * 1024 * 1024;

#[cfg(not(target_arch = "wasm32"))]
impl WorldPreviewSession {
    fn ensure_content_revision(&self, revision: u64) -> Result<(), HostError> {
        if self.content_revision != revision {
            return Err(error::host(salp_protocol::HostError::new(
                salp_protocol::ErrorCode::Cancelled,
                "world preview content changed during mesh preparation",
            )));
        }
        Ok(())
    }

    /// Check and publish under the same session lock. Edits cannot interleave
    /// between revision validation and insertion of derived cache entries.
    fn with_content_revision<T>(
        &mut self,
        revision: u64,
        update: impl FnOnce(&mut Self) -> T,
    ) -> Result<T, HostError> {
        self.ensure_content_revision(revision)?;
        Ok(update(self))
    }

    fn repair_saved_baseline(&mut self) -> Result<(), HostError> {
        if self
            .save_state
            .repair(&mut self.db, &mut self.staged_records, &self.source_db_path)
            .map_err(error::world_save)?
            > 0
        {
            self.spatial = build_world_spatial_index(&self.db);
            self.content_revision = self.content_revision.wrapping_add(1);
        }
        Ok(())
    }

    fn save_records(&mut self) -> Result<u32, HostError> {
        let count = self
            .save_state
            .save(&mut self.db, &mut self.staged_records, &self.source_db_path)
            .map_err(error::world_save)?;
        if count > 0 {
            self.spatial = build_world_spatial_index(&self.db);
        }
        Ok(count)
    }
}

#[cfg(not(target_arch = "wasm32"))]
fn build_world_spatial_index(
    db: &salp_world::WorldDbSnapshot,
) -> HashMap<Dimension, WorldDimensionSpatial> {
    let mut spatial: HashMap<Dimension, WorldDimensionSpatial> = HashMap::new();
    for (dimension, x, z, _) in db.indexed_sub_chunk_columns() {
        spatial.entry(dimension).or_default().insert(x, z);
    }
    spatial
}

#[cfg(not(target_arch = "wasm32"))]
pub(crate) struct WorldPreviewStore {
    next_id: AtomicU64,
    sessions: SessionRegistry<String, WorldPreviewEntry>,
    /// Prepared LevelDB copies shared across opens for this service.
    snapshot_cache: std::sync::Arc<salp_world::WorldSnapshotCache>,
}

pub(crate) fn closed_session(kind: &str, session_id: &str) -> HostError {
    HostError::new(
        salp_protocol::ErrorCode::Closed,
        format!("unknown {kind} session `{session_id}`"),
    )
}

#[cfg(not(target_arch = "wasm32"))]
struct WorldPreviewEntry {
    session: Arc<BlockingSession<WorldPreviewSession>>,
    /// Load supersession gate (mirrors `createGenerationGate`): bump/retire
    /// cancels in-flight region loads. Open/close ownership lives in
    /// [`SessionRegistry`].
    generation: Arc<AtomicU64>,
}

#[cfg(not(target_arch = "wasm32"))]
impl WorldPreviewEntry {
    /// Retire every in-flight load when the preview session begins closing.
    fn retire_loads(&self) {
        self.generation
            .store(u64::MAX, std::sync::atomic::Ordering::Relaxed);
    }
}

#[cfg(not(target_arch = "wasm32"))]
type WorldOperation = BlockingOperation<WorldPreviewSession, Lease<String, WorldPreviewEntry>>;

#[cfg(not(target_arch = "wasm32"))]
fn world_preview_session(
    state: &WorldStores,
    session_id: &str,
) -> Result<WorldOperation, HostError> {
    let lease = state
        .world_previews
        .sessions
        .lease(session_id)?
        .ok_or_else(|| closed_session("world", session_id))?;
    Ok(BlockingOperation::new(Arc::clone(&lease.session), lease))
}

#[cfg(not(target_arch = "wasm32"))]
impl Default for WorldPreviewStore {
    fn default() -> Self {
        Self {
            next_id: AtomicU64::new(1),
            sessions: SessionRegistry::new(MAX_WORLD_SESSIONS),
            snapshot_cache: std::sync::Arc::new(salp_world::WorldSnapshotCache::default()),
        }
    }
}

/// World and structure session state owned by one [`crate::Service`].
#[derive(Default)]
pub(crate) struct WorldStores {
    pub(crate) structure_sessions: McStructureSessionStore,
    #[cfg(not(target_arch = "wasm32"))]
    pub(crate) world_previews: WorldPreviewStore,
    #[cfg(target_arch = "wasm32")]
    previews: preview_wasm::WasmWorldPreviewStore,
}

#[cfg(not(target_arch = "wasm32"))]
impl WorldStores {
    pub(crate) fn open_worlds(&self) -> Vec<String> {
        self.world_previews.sessions.ids()
    }

    pub(crate) fn open_structures(&self) -> Vec<String> {
        self.structure_sessions.sessions.ids()
    }
}

/// Convert a world block read into the protocol's JSON block representation.
pub(crate) fn block_read_wire(
    read: salp_world::WorldBlockRead,
) -> Result<salp_protocol::WorldBlockReadResult, HostError> {
    block_read_parts_wire(read.palette, read.indices, read.voxel_data)
}

fn structure_block_read_wire(
    read: salp_bedrock_formats::StructureBlockRead,
) -> Result<salp_protocol::WorldBlockReadResult, HostError> {
    block_read_parts_wire(read.palette, read.indices, read.voxel_data)
}

fn block_read_parts_wire(
    palette: Vec<salp_bedrock_formats::McStructureBlock>,
    indices: Vec<u32>,
    voxel_data: std::collections::BTreeMap<u32, salp_bedrock_formats::VoxelCellData>,
) -> Result<salp_protocol::WorldBlockReadResult, HostError> {
    let palette = palette
        .into_iter()
        .map(|block| {
            serde_json::to_value(block)
                .and_then(serde_json::from_value)
                .map_err(crate::error::json)
        })
        .collect::<Result<_, _>>()?;
    Ok(salp_protocol::WorldBlockReadResult {
        palette,
        indices,
        voxel_data,
    })
}

pub(crate) async fn handle<H: Host>(
    host: &H,
    state: &Arc<WorldStores>,
    request: WorldRequest,
) -> Result<WorldResponse, HostError> {
    Ok(match request {
        #[cfg(target_arch = "wasm32")]
        WorldRequest::List(_)
        | WorldRequest::ListConfigured(_)
        | WorldRequest::ListInstalled
        | WorldRequest::DeleteConfigured(_)
        | WorldRequest::DeleteInstalled(_)
        | WorldRequest::PlanSync(_)
        | WorldRequest::ExecuteSync(_)
        | WorldRequest::ListMinecraftInstalls
        | WorldRequest::ReadMachineSettings
        | WorldRequest::WriteMachineSettings(_)
        | WorldRequest::LoadIcon(_) => {
            return Err(HostError::unsupported(
                "installed-world discovery and sync need a native host",
            ))
        }
        #[cfg(not(target_arch = "wasm32"))]
        WorldRequest::List(req) => {
            WorldResponse::Worlds(host.spawn_blocking(move || sync::list_worlds(req)).await?)
        }
        #[cfg(not(target_arch = "wasm32"))]
        WorldRequest::ListConfigured(req) => WorldResponse::Entries {
            entries: host
                .spawn_blocking(move || sync::list_configured_worlds(req))
                .await?,
        },
        #[cfg(not(target_arch = "wasm32"))]
        WorldRequest::ListInstalled => WorldResponse::Worlds(
            host.spawn_blocking(|| Ok(salp_world::list_installed_worlds()))
                .await?,
        ),
        #[cfg(not(target_arch = "wasm32"))]
        WorldRequest::DeleteConfigured(req) => {
            let project = req.project_path.clone();
            let deleted = host.spawn_blocking(move || sync::delete_configured_world(req));
            let deleted = deleted.await;
            host.project_changed(&project);
            deleted?;
            WorldResponse::Empty
        }
        #[cfg(not(target_arch = "wasm32"))]
        WorldRequest::DeleteInstalled(req) => {
            host.spawn_blocking(move || sync::delete_installed_world(req))
                .await?;
            WorldResponse::Empty
        }
        #[cfg(not(target_arch = "wasm32"))]
        WorldRequest::PlanSync(req) => WorldResponse::SyncPlan(
            host.spawn_blocking(move || sync::plan_world_sync(req))
                .await?,
        ),
        #[cfg(not(target_arch = "wasm32"))]
        WorldRequest::ExecuteSync(req) => {
            let project = req.project_path.clone();
            let synced = host.spawn_blocking(move || sync::execute_world_sync(req));
            let synced = synced.await;
            host.project_changed(&project);
            WorldResponse::SyncPlan(synced?)
        }
        #[cfg(not(target_arch = "wasm32"))]
        WorldRequest::ListMinecraftInstalls => WorldResponse::MinecraftInstalls {
            installs: host
                .spawn_blocking(|| Ok(salp_world::detect_minecraft_installs()))
                .await?,
        },
        #[cfg(not(target_arch = "wasm32"))]
        WorldRequest::ReadMachineSettings => WorldResponse::MachineSettings(
            host.spawn_blocking(|| Ok(salp_world::read_machine_settings()))
                .await?,
        ),
        #[cfg(not(target_arch = "wasm32"))]
        WorldRequest::WriteMachineSettings(settings) => WorldResponse::MachineSettings(
            host.spawn_blocking(move || {
                salp_world::write_machine_settings(&settings).map_err(crate::error::internal)?;
                Ok(settings)
            })
            .await?,
        ),
        #[cfg(not(target_arch = "wasm32"))]
        WorldRequest::LoadIcon(req) => WorldResponse::Icon {
            icon: host
                .spawn_blocking(move || sync::load_world_icon(req))
                .await?,
        },
        WorldRequest::CreateLevelDat(req) => {
            let bytes = host
                .spawn_blocking(move || sync::create_world_level_dat(req))
                .await?;
            WorldResponse::LevelDatCreated {
                contents: bytes.into(),
            }
        }
        WorldRequest::OpenSession(req) => {
            WorldResponse::SessionOpened(preview::open_world_session(state, host, req).await?)
        }
        WorldRequest::DescribeDimension(req) => {
            WorldResponse::Dimension(preview::describe_world_dimension(state, req).await?)
        }
        WorldRequest::ListRegionOccupancy(req) => WorldResponse::Occupancy {
            occupancy: preview::list_world_region_occupancy(state, req).await?,
        },
        WorldRequest::ListChunks(req) => WorldResponse::ChunkSummaries {
            summaries: preview::list_world_chunks(state, req).await?,
        },
        WorldRequest::LoadChunks(req) => WorldResponse::PreviewMeshes {
            meshes: preview::load_world_chunks(state, req).await?,
        },
        WorldRequest::LoadRegions(req) => WorldResponse::PreviewMeshes {
            meshes: preview::load_world_regions(state, req).await?,
        },
        WorldRequest::CancelChunkLoads(req) => {
            preview::cancel_world_chunk_loads(state, req).await?;
            WorldResponse::Empty
        }
        WorldRequest::ApplyEdits(req) => {
            WorldResponse::EditSummary(preview::apply_world_edits(state, req).await?.into())
        }
        WorldRequest::ReadBlocks(req) => WorldResponse::BlockRead(block_read_wire(
            preview::read_world_blocks(state, req).await?,
        )?),
        WorldRequest::SaveSession(req) => WorldResponse::Saved {
            revision: preview::save_world_session(state, req).await?,
        },
        WorldRequest::RevertSession(req) => WorldResponse::Saved {
            revision: preview::revert_world_session(state, req).await?,
        },
        WorldRequest::CloseSession(req) => {
            preview::close_world_session(state, req).await?;
            WorldResponse::Empty
        }
        WorldRequest::OpenStructureSession { contents } => {
            WorldResponse::StructureSession(structures::open_mcstructure_session(state, &contents)?)
        }
        WorldRequest::SaveStructureSession(req) => WorldResponse::StructureBytes {
            contents: structures::save_mcstructure_session(state, req)?.into(),
        },
        WorldRequest::ParseStructure { contents: bytes } => WorldResponse::Structure(
            host.spawn_blocking(move || {
                structures::parse_mcstructure(&bytes).and_then(structure_preview_wire)
            })
            .await?,
        ),
        WorldRequest::CreateStructure(req) => {
            let bytes = host
                .spawn_blocking(move || structures::create_mcstructure(req))
                .await?;
            WorldResponse::StructureBytes {
                contents: bytes.into(),
            }
        }
        WorldRequest::ApplyStructureEdits {
            contents: bytes,
            edits,
        } => {
            let bytes = host
                .spawn_blocking(move || structures::apply_mcstructure_edits(&bytes, &edits))
                .await?;
            WorldResponse::StructureBytes {
                contents: bytes.into(),
            }
        }
        WorldRequest::ApplyStructureSessionEdits(req) => WorldResponse::StructureScene {
            scene: structures::apply_mcstructure_session_edits(state, req)?,
        },
        WorldRequest::ReadStructureSessionBlocks(req) => WorldResponse::BlockRead(
            structure_block_read_wire(structures::read_mcstructure_session_blocks(state, req)?)?,
        ),
        WorldRequest::LoadStructureSessionRegions(req) => {
            match structures::load_mcstructure_session_regions(state, req)? {
                Some(scene) => WorldResponse::StructureScene { scene },
                None => WorldResponse::Empty,
            }
        }
        WorldRequest::UndoStructureSession(req) => {
            match structures::undo_mcstructure_session(state, req)? {
                Some(scene) => WorldResponse::StructureScene { scene },
                None => WorldResponse::Empty,
            }
        }
        WorldRequest::RedoStructureSession(req) => {
            match structures::redo_mcstructure_session(state, req)? {
                Some(scene) => WorldResponse::StructureScene { scene },
                None => WorldResponse::Empty,
            }
        }
        WorldRequest::ResizeStructureSession(req) => WorldResponse::StructureScene {
            scene: structures::resize_mcstructure_session(state, req)?,
        },
        WorldRequest::CloseStructureSession(req) => {
            structures::close_mcstructure_session(state, req).await?;
            WorldResponse::Empty
        }
    })
}

#[cfg(not(target_arch = "wasm32"))]
mod preview;
mod preview_core;
#[cfg(not(target_arch = "wasm32"))]
use preview_core::WorldDimensionSpatial;
#[cfg(target_arch = "wasm32")]
mod preview_wasm;
#[cfg(target_arch = "wasm32")]
use preview_wasm as preview;
mod structures;
mod sync;
#[cfg(not(target_arch = "wasm32"))]
pub use sync::list_project_worlds;

#[cfg(all(test, not(target_arch = "wasm32")))]
mod tests;
