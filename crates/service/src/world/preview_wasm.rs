//! Browser world preview sessions over File System Access snapshots.
//!
//! `WebWorldSnapshot` is not `Send`; the single-threaded WASM build keeps
//! preview sessions in a `RefCell` inside the service's [`WorldStores`].

use std::{
    cell::RefCell,
    collections::{HashMap, HashSet},
    rc::Rc,
    sync::atomic::{AtomicU64, Ordering},
    sync::Arc,
};

use camino::Utf8PathBuf;
use salp_fs::ProjectFs;
use salp_protocol::{
    Blob, HostError, SessionDimensionRequest, SessionGenerationRequest, SessionIdRequest,
    SessionRequest, WorldChunkRequest, WorldChunkSummary, WorldDimensionDescriptor,
    WorldProjectPathRequest, WorldRegionOccupancy, WorldRegionOccupancyRequest, WorldRegionRequest,
    WorldSessionEditsRequest, WorldSessionOpen, MAX_WORLD_CHUNKS_PER_REQUEST,
    MAX_WORLD_EDITS_PER_REQUEST,
};
use salp_world::{build_chunk_preview, ChunkKey, Dimension, WorldFileHashes};

use super::preview_core::{
    build_section_mesh, describe_dimension, plan_occupancy, region_outcomes, targets_by_region,
    validate_occupancy_radius, RegionPlan, WorldDimensionSpatial,
};
use super::{closed_session, WorldStores, MAX_WORLD_SESSIONS};
use crate::error;
use crate::host::Host;
use crate::session_registry::{Lease, RegistryError, SessionRegistry};

const WASM_REGION_MESH_CACHE_BUDGET: usize = 48 * 1024 * 1024;

/// Open browser preview sessions. Lives in [`WorldStores`]; the WASM build is
/// single-threaded, so a `RefCell` is enough.
pub(crate) struct WasmWorldPreviewStore {
    next_id: AtomicU64,
    sessions: SessionRegistry<String, RefCell<WasmWorldPreviewSession>>,
}
impl Default for WasmWorldPreviewStore {
    fn default() -> Self {
        Self {
            next_id: AtomicU64::new(0),
            sessions: SessionRegistry::new(MAX_WORLD_SESSIONS),
        }
    }
}
impl WasmWorldPreviewStore {
    fn session(
        &self,
        id: &str,
    ) -> Result<Lease<String, RefCell<WasmWorldPreviewSession>>, HostError> {
        self.sessions
            .lease(id)?
            .ok_or_else(|| closed_session("world", id))
    }
}

struct WasmWorldPreviewSession {
    generation: Arc<AtomicU64>,
    fs: Arc<dyn ProjectFs>,
    db_dir: Utf8PathBuf,
    snapshot: salp_world::WebWorldSnapshot,
    originals: WorldFileHashes,
    spatial: HashMap<i32, WorldDimensionSpatial>,
    region_meshes: salp_world::RegionMeshCache<Rc<salp_world::WorldRegionMesh>>,
}

struct ChunkOutcome {
    x: i32,
    z: i32,
    error: Option<String>,
    preview: Option<Rc<salp_world::ChunkPreview>>,
}

impl WasmWorldPreviewSession {
    fn spatial_for(&mut self, dimension_raw: i32) -> Result<&WorldDimensionSpatial, HostError> {
        use std::collections::hash_map::Entry;
        Ok(match self.spatial.entry(dimension_raw) {
            Entry::Occupied(entry) => entry.into_mut(),
            Entry::Vacant(entry) => {
                let columns = self
                    .snapshot
                    .list_sub_chunk_columns(Some(dimension_raw))
                    .map_err(error::world)?;
                let mut spatial = WorldDimensionSpatial::default();
                for ((x, z), _) in &columns {
                    spatial.insert(*x, *z);
                }
                entry.insert(spatial)
            }
        })
    }
}

fn normalize_world_path(world_path: &str) -> Result<Utf8PathBuf, HostError> {
    let normalized = salp_fs::normalize_slashes(world_path);
    if normalized.starts_with('/') {
        return Err(error::invalid(
            "world paths must be relative and may not escape the project.",
        ));
    }
    let trimmed = normalized.trim_start_matches("./").trim_end_matches('/');
    if trimmed.is_empty()
        || trimmed.starts_with('/')
        || trimmed
            .split('/')
            .any(|part| part.is_empty() || part == "." || part == "..")
    {
        return Err(error::invalid(
            "world paths must be relative and may not escape the project.",
        ));
    }
    Ok(Utf8PathBuf::from(trimmed))
}

async fn configured_world_roots(fs: &dyn ProjectFs) -> Result<Vec<Utf8PathBuf>, HostError> {
    let mut roots = Vec::new();
    for candidate in ["config.json", "salp.config.json"] {
        let candidate = Utf8PathBuf::from(candidate);
        if !fs.exists(&candidate).await.map_err(error::fs)? {
            continue;
        }
        let bytes = fs.read(&candidate).await.map_err(error::fs)?;
        let source = String::from_utf8_lossy(&bytes);
        let Ok(config) = salp_project_config::parse_project_config(&source) else {
            continue;
        };
        if let Some(worlds) = config.worlds.filter(|entries| !entries.is_empty()) {
            for entry in worlds {
                let stripped = entry
                    .trim()
                    .trim_end_matches("/*")
                    .trim_end_matches('*')
                    .trim_end_matches('/');
                let Ok(root) = normalize_world_path(stripped) else {
                    continue;
                };
                if !roots.contains(&root) {
                    roots.push(root);
                }
            }
        }
        break;
    }
    if roots.is_empty() {
        roots.push(Utf8PathBuf::from("worlds"));
    }
    Ok(roots)
}

fn ensure_load_current(current: &AtomicU64, requested: u64) -> Result<(), HostError> {
    if current.load(Ordering::Relaxed) > requested {
        return Err(error::host(salp_protocol::HostError::new(
            salp_protocol::ErrorCode::Cancelled,
            "world preview load was superseded",
        )));
    }
    Ok(())
}

fn take_generation(
    store: &WasmWorldPreviewStore,
    session_id: &str,
    requested: u64,
) -> Result<(Arc<AtomicU64>, u64), HostError> {
    let lease = store.session(session_id)?;
    let session = lease.borrow();
    let current = &session.generation;
    let request_generation = if requested == 0 {
        current.load(Ordering::Relaxed)
    } else {
        requested
    };
    current.fetch_max(request_generation, Ordering::Relaxed);
    Ok((Arc::clone(current), request_generation))
}

pub(crate) async fn open_world_session<H: Host + ?Sized>(
    state: &WorldStores,
    host: &H,
    request: WorldProjectPathRequest,
) -> Result<WorldSessionOpen, HostError> {
    let session_id = format!(
        "world-{}",
        state.previews.next_id.fetch_add(1, Ordering::Relaxed)
    );
    let reservation = state
        .previews
        .sessions
        .reserve(session_id.clone())
        .map_err(|error| match error {
            RegistryError::Capacity => {
                error::invalid("too many open world preview sessions; close one first")
            }
            error => error.into(),
        })?;
    let WorldProjectPathRequest {
        project_path,
        world_path,
    } = request;
    let fs = host.admit_project(&project_path)?.source_fs;
    let normalized = normalize_world_path(&world_path)?;
    let roots = configured_world_roots(fs.as_ref()).await?;
    let parent = normalized.parent();
    if !parent.is_some_and(|parent| roots.iter().any(|root| root == parent)) {
        return Err(error::invalid(
            "world path must be an immediate child of a configured world root.",
        ));
    }
    let level_name_file = fs
        .read(&normalized.join("levelname.txt"))
        .await
        .ok()
        .and_then(|bytes| String::from_utf8(bytes).ok());
    let level_dat = fs.read(&normalized.join("level.dat")).await.ok();
    let metadata =
        salp_world::world_metadata_from_files(level_name_file.as_deref(), level_dat.as_deref());
    let db_dir = normalized.join("db");
    let (snapshot, originals) = salp_world::open_world_db_snapshot(fs.as_ref(), &db_dir)
        .await
        .map_err(error::world)?;
    let damage = snapshot.damage().map(str::to_owned);
    reservation.publish(RefCell::new(WasmWorldPreviewSession {
        generation: Arc::new(AtomicU64::new(0)),
        fs: Arc::clone(&fs),
        db_dir,
        snapshot,
        originals,
        spatial: HashMap::new(),
        region_meshes: salp_world::RegionMeshCache::new(WASM_REGION_MESH_CACHE_BUDGET),
    }))?;
    Ok(WorldSessionOpen {
        session_id,
        name: normalized
            .file_name()
            .unwrap_or(normalized.as_str())
            .to_owned(),
        metadata,
        damage,
    })
}

pub(crate) async fn close_world_session(
    state: &WorldStores,
    request: SessionIdRequest,
) -> Result<(), HostError> {
    if let Some(close) = state.previews.sessions.begin_close(&request.session_id)? {
        if let Some(session) = close.value() {
            session
                .borrow()
                .generation
                .store(u64::MAX, Ordering::Relaxed);
        }
        if close.is_leader() {
            close.finish(Ok(())).await?;
        } else {
            close.wait().await?;
        }
    }
    Ok(())
}

pub(crate) async fn describe_world_dimension(
    state: &WorldStores,
    request: SessionDimensionRequest,
) -> Result<WorldDimensionDescriptor, HostError> {
    let store = &state.previews;
    let lease = store.session(&request.session_id)?;
    let mut session = lease.borrow_mut();
    Ok(describe_dimension(Some(
        session.spatial_for(request.dimension.unwrap_or(0))?,
    )))
}

pub(crate) async fn list_world_region_occupancy(
    state: &WorldStores,
    request: SessionRequest<WorldRegionOccupancyRequest>,
) -> Result<Vec<WorldRegionOccupancy>, HostError> {
    let SessionRequest {
        session_id,
        request,
    } = request;
    validate_occupancy_radius(request.radius)?;
    let store = &state.previews;
    let lease = store.session(&session_id)?;
    let mut session = lease.borrow_mut();
    Ok(plan_occupancy(
        Some(session.spatial_for(request.dimension.unwrap_or(0))?),
        [request.center_x, request.center_z],
        request.radius,
    ))
}

pub(crate) async fn list_world_chunks(
    state: &WorldStores,
    request: SessionDimensionRequest,
) -> Result<Vec<WorldChunkSummary>, HostError> {
    let store = &state.previews;
    let lease = store.session(&request.session_id)?;
    let session = lease.borrow();
    let mut summaries: Vec<WorldChunkSummary> = session
        .snapshot
        .list_sub_chunk_columns(request.dimension)
        .map_err(error::world)?
        .into_iter()
        .map(|((x, z), sub_chunks)| WorldChunkSummary { x, z, sub_chunks })
        .collect();
    summaries.sort_by(|a, b| a.x.cmp(&b.x).then(a.z.cmp(&b.z)));
    Ok(summaries)
}

pub(crate) async fn cancel_world_chunk_loads(
    state: &WorldStores,
    request: SessionGenerationRequest,
) -> Result<(), HostError> {
    let store = &state.previews;
    let lease = store.session(&request.session_id)?;
    let session = lease.borrow();
    let current = &session.generation;
    current.fetch_max(request.generation, Ordering::Relaxed);
    Ok(())
}

pub(crate) async fn load_world_chunks(
    state: &WorldStores,
    request: SessionRequest<WorldChunkRequest>,
) -> Result<Blob, HostError> {
    let SessionRequest {
        session_id,
        request,
    } = request;
    if request.chunks.len() > MAX_WORLD_CHUNKS_PER_REQUEST {
        return Err(error::host(salp_protocol::HostError::new(
            salp_protocol::ErrorCode::InvalidInput,
            format!(
                "requesting {} chunks exceeds the {MAX_WORLD_CHUNKS_PER_REQUEST} per-call limit",
                request.chunks.len()
            ),
        )));
    }
    let dimension_raw = request.dimension.unwrap_or(0);
    let parsed_dimension = Dimension::from_raw(dimension_raw);
    let store = &state.previews;
    let (generation, request_generation) =
        take_generation(&store, &session_id, request.generation)?;
    ensure_load_current(&generation, request_generation)?;
    let lease = store.session(&session_id)?;
    let session = lease.borrow();
    // Hold each hit until the batch is encoded. An earlier miss may evict
    // it from the snapshot before we reach its place in the response.
    let mut cached = HashMap::new();
    let mut missing = Vec::new();
    let mut queued = HashSet::new();
    for &[x, z] in &request.chunks {
        if let Some(preview) = session.snapshot.cached_preview(parsed_dimension, x, z) {
            cached.insert((x, z), preview);
        } else if queued.insert((x, z)) {
            missing.push((x, z));
        }
    }
    let found = session
        .snapshot
        .load_sub_chunk_records(&missing, parsed_dimension)
        .map_err(error::world)?;
    ensure_load_current(&generation, request_generation)?;
    let mut outcomes = Vec::with_capacity(request.chunks.len());
    for coords in &request.chunks {
        let (x, z) = (coords[0], coords[1]);
        if let Some(preview) = cached.get(&(x, z)).cloned() {
            outcomes.push(ChunkOutcome {
                x,
                z,
                error: None,
                preview: Some(preview),
            });
            continue;
        }
        let Some(entries) = found.get(&(x, z)).filter(|entries| !entries.is_empty()) else {
            outcomes.push(ChunkOutcome {
                x,
                z,
                error: Some("no stored sub-chunks".into()),
                preview: None,
            });
            continue;
        };
        let raw_records: Vec<salp_world::RawChunkRecord> = entries
            .iter()
            .filter_map(|(key, value)| {
                ChunkKey::parse(key).ok().and_then(|parsed| {
                    (parsed.dimension == parsed_dimension).then(|| salp_world::RawChunkRecord {
                        key: parsed,
                        payload: value.clone(),
                    })
                })
            })
            .collect();
        match build_chunk_preview(x, z, parsed_dimension, &raw_records) {
            Ok(preview) => {
                let preview = Rc::new(preview);
                cached.insert((x, z), Rc::clone(&preview));
                session
                    .snapshot
                    .cache_preview(parsed_dimension, x, z, Rc::clone(&preview));
                outcomes.push(ChunkOutcome {
                    x,
                    z,
                    error: None,
                    preview: Some(preview),
                });
            }
            Err(err) => outcomes.push(ChunkOutcome {
                x,
                z,
                error: Some(err.to_string()),
                preview: None,
            }),
        }
    }
    ensure_load_current(&generation, request_generation)?;
    let wire: Vec<_> = outcomes
        .iter()
        .map(|outcome| salp_world::WorldChunkWireOutcome {
            x: outcome.x,
            z: outcome.z,
            error: outcome.error.as_deref(),
            preview: outcome.preview.as_deref(),
        })
        .collect();
    let bytes = salp_world::encode_world_chunk_outcomes(&wire).map_err(error::internal)?;
    Ok(bytes.into())
}

pub(crate) async fn load_world_regions(
    state: &WorldStores,
    request: SessionRequest<WorldRegionRequest>,
) -> Result<Blob, HostError> {
    let SessionRequest {
        session_id,
        request,
    } = request;
    let plan = RegionPlan::new(&request)?;
    let dimension_raw = request.dimension.unwrap_or(0);
    let parsed_dimension = Dimension::from_raw(dimension_raw);
    let store = &state.previews;
    let (generation, request_generation) =
        take_generation(&store, &session_id, request.generation)?;
    ensure_load_current(&generation, request_generation)?;
    let lease = store.session(&session_id)?;
    let mut session = lease.borrow_mut();

    let known_targets = plan.known_targets();
    let mut cached_meshes: HashMap<_, _> = known_targets
        .as_ref()
        .map(|targets| {
            targets
                .iter()
                .filter_map(|&(x, y, z)| {
                    session
                        .region_meshes
                        .get(parsed_dimension, x, z, y)
                        .map(|mesh| ((x, y, z), mesh))
                })
                .collect()
        })
        .unwrap_or_default();
    if let Some(targets) = &known_targets {
        if cached_meshes.len() == targets.len() {
            let empty = HashMap::new();
            let outcomes = region_outcomes(targets, &cached_meshes, &empty);
            let bytes =
                salp_world::encode_world_region_outcomes(&outcomes).map_err(error::internal)?;
            return Ok(bytes.into());
        }
    }

    let wanted = if let Some(targets) = &known_targets {
        let uncached: Vec<_> = targets
            .iter()
            .copied()
            .filter(|key| !cached_meshes.contains_key(key))
            .collect();
        plan.columns_for_targets(&uncached, |_, _| true)?
    } else {
        plan.columns(|_, _| true)?
    };
    let mut previews = HashMap::new();
    let mut missing = Vec::new();
    for &(x, z) in &wanted {
        if let Some(preview) = session
            .snapshot
            .cached_decoded_column(parsed_dimension, x, z)
        {
            previews.insert((x, z), preview);
        } else {
            missing.push((x, z));
        }
    }
    let mut found = if missing.is_empty() {
        HashMap::new()
    } else {
        session
            .snapshot
            .load_sub_chunk_records(&missing, parsed_dimension)
            .map_err(error::world)?
    };
    let cache_columns = plan.caches_decoded_columns();
    // Columns repeat the same block states; parse each one once per batch.
    let mut table = salp_world::PaletteTable::new();
    for key in missing {
        let Some(entries) = found.remove(&key) else {
            continue;
        };
        let records = entries
            .into_iter()
            .filter_map(|(raw, payload)| {
                ChunkKey::parse(&raw)
                    .ok()
                    .map(|key| salp_world::RawChunkRecord { key, payload })
            })
            .collect::<Vec<_>>();
        if records.is_empty() {
            continue;
        }
        if let Ok(preview) = salp_world::decode_chunk_column_with(
            &mut table,
            key.0,
            key.1,
            parsed_dimension,
            &records,
        ) {
            let preview = Rc::new(preview);
            if cache_columns {
                session.snapshot.cache_decoded_column(
                    parsed_dimension,
                    key.0,
                    key.1,
                    Rc::clone(&preview),
                );
            }
            previews.insert(key, preview);
        }
    }
    let columns: Vec<_> = previews.values().map(AsRef::as_ref).collect();
    let targets = match known_targets {
        Some(targets) => targets,
        None => {
            let targets = plan.targets(&columns);
            cached_meshes = targets
                .iter()
                .filter_map(|&(x, y, z)| {
                    session
                        .region_meshes
                        .get(parsed_dimension, x, z, y)
                        .map(|mesh| ((x, y, z), mesh))
                })
                .collect();
            targets
        }
    };
    let mut meshes = HashMap::new();
    let regions = targets_by_region(
        targets
            .iter()
            .filter(|key| !cached_meshes.contains_key(key)),
    );
    for ((region_x, region_z), sections) in regions {
        let source = salp_world::WorldRegionSource::new(region_x, region_z, &columns);
        for part in sections {
            let key = (region_x, part, region_z);
            if generation.load(Ordering::Relaxed) > request_generation {
                meshes.insert(key, Err("world preview load was superseded".to_string()));
                continue;
            }
            let result = build_section_mesh(&source, part)
                .map(Rc::new)
                .map_err(|error| error.to_string());
            meshes.insert(key, result);
        }
    }
    ensure_load_current(&generation, request_generation)?;
    for (&(x, y, z), result) in &meshes {
        if let Ok(mesh) = result {
            session
                .region_meshes
                .insert(parsed_dimension, x, z, y, Rc::clone(mesh));
        }
    }
    let outcomes = region_outcomes(&targets, &cached_meshes, &meshes);
    let bytes = salp_world::encode_world_region_outcomes(&outcomes).map_err(error::internal)?;
    Ok(bytes.into())
}

pub(crate) async fn read_world_blocks(
    state: &WorldStores,
    request: salp_protocol::WorldBlockReadRequest,
) -> Result<salp_world::WorldBlockRead, HostError> {
    let store = &state.previews;
    let lease = store.session(&request.session_id)?;
    let session = lease.borrow();
    salp_world::read_blocks(
        &mut |key| Ok(session.snapshot.get_record(key)?),
        request.dimension.unwrap_or(0),
        request.min,
        request.max,
    )
    .map_err(error::host)
}

pub(crate) async fn apply_world_edits(
    state: &WorldStores,
    request: WorldSessionEditsRequest,
) -> Result<salp_world::WorldEditSummary, HostError> {
    if request.edits.is_empty() {
        return Err(error::invalid("edit batch is empty"));
    }
    if request.edits.len() > MAX_WORLD_EDITS_PER_REQUEST {
        return Err(error::invalid(format!(
            "requesting {} edits exceeds the {MAX_WORLD_EDITS_PER_REQUEST} per-call limit",
            request.edits.len()
        )));
    }
    let dimension_raw = request.dimension.unwrap_or(0);
    let parsed_dimension = Dimension::from_raw(dimension_raw);
    let touched_columns: HashSet<(i32, i32)> = request
        .edits
        .iter()
        .map(|edit| (edit.x.div_euclid(16), edit.z.div_euclid(16)))
        .collect();
    let converted: Vec<salp_world::WorldBlockEdit> = request
        .edits
        .iter()
        .map(salp_world::WorldBlockEdit::try_from)
        .collect::<Result<_, _>>()
        .map_err(|error| {
            error::host(salp_protocol::HostError::new(
                salp_protocol::ErrorCode::InvalidInput,
                error.to_string(),
            ))
        })?;
    let store = &state.previews;
    let lease = store.session(&request.session_id)?;
    let mut session = lease.borrow_mut();
    let snapshot = &session.snapshot;
    snapshot.require_writable().map_err(error::world)?;
    let summary = salp_world::apply_edits_to_records(
        &mut |key| Ok(snapshot.get_record(key)?),
        &mut |records| Ok(snapshot.put_records(&records)?),
        dimension_raw,
        &converted,
    )
    .map_err(error::host)?;
    session
        .snapshot
        .invalidate_preview_columns(parsed_dimension, &touched_columns);
    session.region_meshes.invalidate_sections(
        parsed_dimension,
        request.edits.iter().map(|edit| [edit.x, edit.y, edit.z]),
    );
    session.spatial.remove(&dimension_raw);
    Ok(summary)
}

pub(crate) async fn save_world_session(
    state: &WorldStores,
    request: SessionIdRequest,
) -> Result<u32, HostError> {
    let lease = state.previews.session(&request.session_id)?;
    crate::runtime::owned(async move {
        let (fs, db_dir, originals, changed) = {
            let session = lease.borrow();
            let changed = session
                .snapshot
                .changed_files(&session.originals)
                .map_err(error::world)?;
            (
                Arc::clone(&session.fs),
                session.db_dir.clone(),
                session.originals.clone(),
                changed,
            )
        };
        let count = salp_world::commit_world_files(fs.as_ref(), &db_dir, &originals, &changed)
            .await
            .map_err(error::host)?;
        lease.borrow_mut().originals.extend(
            changed
                .iter()
                .map(|(relative, bytes)| (relative.clone(), salp_world::hash_file(bytes))),
        );
        Ok(count)
    })
    .await?
}

pub(crate) async fn revert_world_session(
    state: &WorldStores,
    request: SessionIdRequest,
) -> Result<u32, HostError> {
    let lease = state.previews.session(&request.session_id)?;
    let (fs, db_dir) = {
        let session = lease.borrow();
        (Arc::clone(&session.fs), session.db_dir.clone())
    };
    let (snapshot, originals) = salp_world::open_world_db_snapshot(fs.as_ref(), &db_dir)
        .await
        .map_err(error::world)?;
    let mut session = lease.borrow_mut();
    session.snapshot = snapshot;
    session.originals = originals;
    session.spatial.clear();
    session.region_meshes.clear();
    Ok(1)
}
