use super::preview_core::{
    build_section_mesh, describe_dimension, plan_occupancy, region_outcomes, targets_by_region,
    validate_occupancy_radius, RegionPlan,
};
use super::*;
use std::ops::Bound;

fn parse_dimension(raw: i32) -> Dimension {
    Dimension::from_raw(raw)
}

/// Resolve `world_path` to a direct child of one of the project's configured
/// world roots. Installed `com.mojang` worlds are intentionally not part of
/// the editor's world surface — sync owns those.
fn confine_configured_world(project_path: &str, world_path: &str) -> Result<PathBuf, HostError> {
    let config =
        salp_world::read_project_config(Path::new(project_path)).map_err(crate::error::world)?;
    let roots = match &config {
        Some(config) => match salp_world::project_world_roots(config, Path::new(project_path)) {
            Ok(roots) => roots,
            Err(salp_world::WorldError::ProjectWorldsMissing) => {
                vec![Path::new(project_path).join("worlds")]
            }
            Err(error) => return Err(crate::error::world(error)),
        },
        None => vec![Path::new(project_path).join("worlds")],
    };
    if roots.is_empty() {
        return Err(crate::error::invalid(
            "no project worlds are configured; add a `worlds` entry to config.json",
        ));
    }
    let candidate = Path::new(world_path);
    let candidate = if candidate.is_absolute() {
        candidate.to_owned()
    } else {
        Path::new(project_path).join(candidate)
    };
    salp_world::confine_world_path(&candidate, &roots).map_err(crate::error::world)
}

/// Open a LevelDB session for a configured world directory.
pub(crate) async fn open_world_session<H: Host + ?Sized>(
    state: &WorldStores,
    host: &H,
    request: salp_protocol::WorldProjectPathRequest,
) -> Result<WorldSessionOpen, HostError> {
    let session_id = format!(
        "world-{}",
        state.world_previews.next_id.fetch_add(1, Ordering::Relaxed)
    );
    let reservation = state
        .world_previews
        .sessions
        .reserve(session_id.clone())
        .map_err(|error| match error {
            RegistryError::Capacity => {
                crate::error::invalid("too many open world preview sessions; close one first")
            }
            error => error.into(),
        })?;
    let cache_dir = host.world_cache_dir();
    let snapshot_cache = Arc::clone(&state.world_previews.snapshot_cache);
    let (session, opened) = host
        .spawn_blocking(move || {
            initialize_world_session(request, cache_dir, snapshot_cache, session_id)
        })
        .await?;
    // Initialization may outlive its caller, but only this live reservation can
    // publish it. A canceled open releases capacity and drops the late result.
    reservation.publish(session)?;
    Ok(opened)
}

fn initialize_world_session(
    request: salp_protocol::WorldProjectPathRequest,
    cache_dir: Option<PathBuf>,
    snapshot_cache: Arc<salp_world::WorldSnapshotCache>,
    session_id: String,
) -> Result<(WorldPreviewEntry, WorldSessionOpen), HostError> {
    let salp_protocol::WorldProjectPathRequest {
        project_path,
        world_path,
    } = request;
    let confined = confine_configured_world(&project_path, &world_path)?;
    let level_name_file = std::fs::read_to_string(confined.join("levelname.txt")).ok();
    let level_dat = std::fs::read(confined.join("level.dat")).ok();
    let metadata =
        salp_world::world_metadata_from_files(level_name_file.as_deref(), level_dat.as_deref());
    let source_db_path = confined.join("db");
    let db = if let Some(cache_root) = cache_dir {
        salp_world::WorldDbSnapshot::open_cached(&source_db_path, &snapshot_cache, &cache_root)
            .map_err(crate::error::world)?
    } else {
        salp_world::WorldDbSnapshot::open(&source_db_path, &snapshot_cache)
            .map_err(crate::error::world)?
    };
    let spatial = build_world_spatial_index(&db);
    let damage = db.damage().map(str::to_owned);
    let session = WorldPreviewEntry {
        session: Arc::new(BlockingSession::new(WorldPreviewSession {
            db,
            source_db_path,
            staged_records: BTreeMap::new(),
            save_state: salp_world::WorldSaveState::default(),
            spatial,
            content_revision: 0,
            region_meshes: salp_world::RegionMeshCache::new(WORLD_REGION_MESH_CACHE_BUDGET),
        })),
        generation: Arc::new(AtomicU64::new(0)),
    };
    Ok((
        session,
        WorldSessionOpen {
            session_id,
            name: confined
                .file_name()
                .map(|name| name.to_string_lossy().into_owned())
                .unwrap_or_default(),
            metadata,
            damage,
        },
    ))
}

pub(crate) async fn close_world_session(
    state: &Arc<WorldStores>,
    request: salp_protocol::SessionIdRequest,
) -> Result<(), HostError> {
    if let Some(close) = state
        .world_previews
        .sessions
        .begin_close(&request.session_id)?
    {
        if let Some(session) = close.value() {
            session.retire_loads();
        }
        if close.is_leader() {
            close.finish(Ok(())).await?;
        } else {
            close.wait().await?;
        }
    }
    Ok(())
}

fn describe_world_dimension_blocking(
    session_id: String,
    dimension: Option<i32>,
    state: &WorldStores,
) -> Result<WorldDimensionDescriptor, HostError> {
    let session = world_preview_session(state, &session_id)?;
    let session = session.lock().map_err(crate::error::internal)?;
    Ok(describe_dimension(
        session
            .spatial
            .get(&parse_dimension(dimension.unwrap_or(0))),
    ))
}

pub(crate) async fn describe_world_dimension(
    state: &Arc<WorldStores>,
    request: salp_protocol::SessionDimensionRequest,
) -> Result<WorldDimensionDescriptor, HostError> {
    let salp_protocol::SessionDimensionRequest {
        session_id,
        dimension,
    } = request;
    let state = Arc::clone(state);
    tokio::task::spawn_blocking(move || {
        let state = &*state;
        describe_world_dimension_blocking(session_id, dimension, state)
    })
    .await
    .map_err(|error| crate::error::internal(format!("world descriptor task failed: {error}")))?
}

fn list_world_region_occupancy_blocking(
    session_id: String,
    dimension: Option<i32>,
    center_x: i32,
    center_z: i32,
    radius: u32,
    state: &WorldStores,
) -> Result<Vec<WorldRegionOccupancy>, HostError> {
    validate_occupancy_radius(radius)?;
    let session = world_preview_session(state, &session_id)?;
    let session = session.lock().map_err(crate::error::internal)?;
    Ok(plan_occupancy(
        session
            .spatial
            .get(&parse_dimension(dimension.unwrap_or(0))),
        [center_x, center_z],
        radius,
    ))
}

pub(crate) async fn list_world_region_occupancy(
    state: &Arc<WorldStores>,
    request: salp_protocol::SessionRequest<WorldRegionOccupancyRequest>,
) -> Result<Vec<WorldRegionOccupancy>, HostError> {
    let salp_protocol::SessionRequest {
        session_id,
        request,
    } = request;
    let state = Arc::clone(state);
    tokio::task::spawn_blocking(move || {
        let state = &*state;
        list_world_region_occupancy_blocking(
            session_id,
            request.dimension,
            request.center_x,
            request.center_z,
            request.radius,
            state,
        )
    })
    .await
    .map_err(|error| crate::error::internal(format!("world occupancy task failed: {error}")))?
}

/// Enumerate populated chunk columns with at least one decoded sub-chunk.
///
/// This uses the session's sub-chunk index and returns only the summary
/// records the streaming renderer needs for its load rings.
fn list_world_chunks_blocking(
    session_id: String,
    dimension: Option<i32>,
    state: &WorldStores,
) -> Result<Vec<WorldChunkSummary>, HostError> {
    let session = world_preview_session(state, &session_id)?;
    let session = session.lock().map_err(crate::error::internal)?;
    let wanted = dimension.map(parse_dimension);
    let mut columns: HashMap<_, _> = session
        .db
        .indexed_sub_chunk_columns()
        .filter(|(dimension, _, _, _)| wanted.is_none_or(|d| d == *dimension))
        .map(|(dimension, x, z, count)| ((dimension, x, z), count))
        .collect();
    for key in session.staged_records.keys() {
        let Ok(parsed) = ChunkKey::parse(key) else {
            continue;
        };
        if parsed.tag != ChunkKeyTag::SubChunkPrefix
            || wanted.is_some_and(|dimension| dimension != parsed.dimension)
        {
            continue;
        }
        let count = columns
            .entry((parsed.dimension, parsed.x, parsed.z))
            .or_default();
        if session.db.get(key).map_err(crate::error::world)?.is_none() {
            *count += 1;
        }
    }
    let mut columns: Vec<_> = columns.into_iter().collect();
    columns.sort_unstable_by_key(|&((dimension, x, z), _)| (x, z, dimension.raw()));
    Ok(columns
        .into_iter()
        .map(|((_, x, z), sub_chunks)| WorldChunkSummary { x, z, sub_chunks })
        .collect())
}

pub(crate) async fn list_world_chunks(
    state: &Arc<WorldStores>,
    request: salp_protocol::SessionDimensionRequest,
) -> Result<Vec<WorldChunkSummary>, HostError> {
    let salp_protocol::SessionDimensionRequest {
        session_id,
        dimension,
    } = request;
    let state = Arc::clone(state);
    tokio::task::spawn_blocking(move || {
        let state = &*state;
        list_world_chunks_blocking(session_id, dimension, state)
    })
    .await
    .map_err(|error| crate::error::internal(format!("world index task failed: {error}")))?
}

pub(crate) async fn cancel_world_chunk_loads(
    state: &Arc<WorldStores>,
    request: salp_protocol::SessionGenerationRequest,
) -> Result<(), HostError> {
    let salp_protocol::SessionGenerationRequest {
        session_id,
        generation,
    } = request;
    let lease = state
        .world_previews
        .sessions
        .lease(&session_id)?
        .ok_or_else(|| closed_session("world", &session_id))?;
    let current = &lease.generation;
    current.fetch_max(generation, Ordering::Relaxed);
    Ok(())
}

pub(crate) fn ensure_world_load_current(
    current: &AtomicU64,
    requested: u64,
) -> Result<(), HostError> {
    if current.load(Ordering::Relaxed) > requested {
        return Err(crate::error::host(salp_protocol::HostError::new(
            salp_protocol::ErrorCode::Cancelled,
            "world preview load was superseded",
        )));
    }
    Ok(())
}

fn parse_staged_sub_chunk(raw: &[u8], dimension: Dimension) -> Option<ChunkKey> {
    ChunkKey::parse(raw)
        .ok()
        .filter(|key| key.tag == ChunkKeyTag::SubChunkPrefix && key.dimension == dimension)
}

fn staged_sub_chunks(
    staged: &BTreeMap<Vec<u8>, Vec<u8>>,
    dimension: Dimension,
    x: i32,
    z: i32,
) -> impl Iterator<Item = (&Vec<u8>, &Vec<u8>)> {
    // Keys in a column share a contiguous little-endian X/Z prefix. A lower
    // bound plus a prefix check also works when all eight bytes are 0xff.
    let mut prefix = [0; 8];
    prefix[..4].copy_from_slice(&x.to_le_bytes());
    prefix[4..].copy_from_slice(&z.to_le_bytes());
    staged
        .range::<[u8], _>((Bound::Included(prefix.as_slice()), Bound::Unbounded))
        .take_while(move |(raw, _)| raw.starts_with(&prefix))
        .filter(move |(raw, _)| parse_staged_sub_chunk(raw, dimension).is_some())
}

type SubChunkRecords = Vec<(Vec<u8>, Vec<u8>)>;

fn merge_staged_sub_chunks(
    found: &mut HashMap<(i32, i32), SubChunkRecords>,
    staged: &BTreeMap<Vec<u8>, Vec<u8>>,
    dimension: Dimension,
    missing: &[(i32, i32)],
) {
    if staged.is_empty() {
        return;
    }
    let mut merge = |column, raw_key: &Vec<u8>, value: &Vec<u8>| {
        let records = found.entry(column).or_default();
        if let Some((_, existing)) = records.iter_mut().find(|(key, _)| key == raw_key) {
            *existing = value.clone();
        } else {
            records.push((raw_key.clone(), value.clone()));
        }
    };

    // A handful of staged records is cheaper to scan once than to seek
    // through the tree for every column in a wide preview request.
    if staged.len() <= 8 && staged.len() < missing.len() {
        for (raw_key, value) in staged {
            if let Some(key) = parse_staged_sub_chunk(raw_key, dimension)
                .filter(|key| missing.contains(&(key.x, key.z)))
            {
                merge((key.x, key.z), raw_key, value);
            }
        }
    } else {
        for &(x, z) in missing {
            for (raw_key, value) in staged_sub_chunks(staged, dimension, x, z) {
                merge((x, z), raw_key, value);
            }
        }
    }
}

/// Fetch renderable previews for the requested chunk columns.
///
/// Each requested column resolves independently: one corrupt region returns
/// a per-column error entry instead of failing the whole batch, so the
/// streamed preview degrades gracefully.
fn load_world_chunks_blocking(
    session_id: String,
    request: WorldChunkRequest,
    state: &WorldStores,
) -> Result<Blob, HostError> {
    if request.chunks.len() > MAX_CHUNKS_PER_REQUEST {
        return Err(crate::error::host(salp_protocol::HostError::new(
            salp_protocol::ErrorCode::InvalidInput,
            format!(
                "requesting {} chunks exceeds the {MAX_CHUNKS_PER_REQUEST} per-call limit",
                request.chunks.len()
            ),
        )));
    }
    let dimension = parse_dimension(request.dimension.unwrap_or(0));
    let (generation, request_generation) = {
        let lease = state
            .world_previews
            .sessions
            .lease(&session_id)?
            .ok_or_else(|| closed_session("world", &session_id))?;
        let current = &lease.generation;
        let request_generation = if request.generation == 0 {
            current.load(Ordering::Relaxed)
        } else {
            request.generation
        };
        current.fetch_max(request_generation, Ordering::Relaxed);
        (Arc::clone(current), request_generation)
    };
    let ensure_current = || ensure_world_load_current(&generation, request_generation);
    ensure_current()?;
    let session_handle = world_preview_session(state, &session_id)?;
    let (cached, pending, content_revision) = {
        // LevelDB and the staged overlay are retained session state. Snapshot
        // the requested inputs under the session lock, then release it before
        // CPU-heavy decode/meshing so cancellation and other sessions can run.
        let mut session = session_handle.lock().map_err(crate::error::internal)?;
        // A repeated read would append the saved sub-chunk again after its
        // staged replacement. Decode each column once, then fan out on output.
        let mut cached = HashMap::new();
        let mut missing = Vec::new();
        let mut queued = HashSet::new();
        for &[x, z] in &request.chunks {
            if !queued.insert((x, z)) {
                continue;
            }
            if let Some(preview) = session.db.cached_preview(dimension, x, z) {
                cached.insert((x, z), preview);
            } else {
                missing.push((x, z));
            }
        }
        let mut found = session
            .db
            .load_sub_chunk_records(&missing, dimension)
            .map_err(crate::error::world)?;
        ensure_current()?;
        merge_staged_sub_chunks(&mut found, &session.staged_records, dimension, &missing);
        let mut pending = Vec::new();
        for key in missing {
            let entries = found.remove(&key).unwrap_or_default();
            if entries.is_empty() {
                continue;
            }
            let raw_records: Vec<salp_world::RawChunkRecord> = entries
                .into_iter()
                .filter_map(|(key, value)| {
                    ChunkKey::parse(&key)
                        .ok()
                        .map(|parsed| salp_world::RawChunkRecord {
                            key: parsed,
                            payload: value,
                        })
                })
                .collect();
            pending.push((key, raw_records));
        }
        (cached, pending, session.content_revision)
    };

    let built: HashMap<_, _> = world_preview_pool().install(|| {
        use rayon::prelude::*;

        pending
            .par_iter()
            .map(|(key, records)| {
                if generation.load(Ordering::Relaxed) > request_generation {
                    return (*key, Err("world preview load was superseded".to_string()));
                }
                (
                    *key,
                    build_chunk_preview(key.0, key.1, dimension, records)
                        .map(Arc::new)
                        .map_err(|error| error.to_string()),
                )
            })
            .collect()
    });
    ensure_current()?;

    let mut outcomes = Vec::with_capacity(request.chunks.len());
    for coords in &request.chunks {
        let key = (coords[0], coords[1]);
        if let Some(preview) = cached.get(&key) {
            outcomes.push(salp_world::WorldChunkWireOutcome {
                x: key.0,
                z: key.1,
                error: None,
                preview: Some(preview.as_ref()),
            });
            continue;
        }
        match built.get(&key) {
            Some(Ok(preview)) => {
                outcomes.push(salp_world::WorldChunkWireOutcome {
                    x: key.0,
                    z: key.1,
                    error: None,
                    preview: Some(preview.as_ref()),
                });
            }
            Some(Err(error)) => outcomes.push(salp_world::WorldChunkWireOutcome {
                x: key.0,
                z: key.1,
                error: Some(error),
                preview: None,
            }),
            None => outcomes.push(salp_world::WorldChunkWireOutcome {
                x: key.0,
                z: key.1,
                error: Some("no stored sub-chunks"),
                preview: None,
            }),
        }
    }
    let bytes =
        salp_world::encode_world_chunk_outcomes(&outcomes).map_err(crate::error::internal)?;
    ensure_current()?;
    {
        let mut session = session_handle.lock().map_err(crate::error::internal)?;
        session.with_content_revision(content_revision, |session| {
            for (key, result) in &built {
                if let Ok(preview) = result {
                    session
                        .db
                        .cache_preview(dimension, key.0, key.1, Arc::clone(preview));
                }
            }
        })?;
    }
    Ok(bytes.into())
}

pub(crate) async fn load_world_chunks(
    state: &Arc<WorldStores>,
    request: salp_protocol::SessionRequest<WorldChunkRequest>,
) -> Result<Blob, HostError> {
    let salp_protocol::SessionRequest {
        session_id,
        request,
    } = request;
    let state = Arc::clone(state);
    tokio::task::spawn_blocking(move || {
        let state = &*state;
        load_world_chunks_blocking(session_id, request, state)
    })
    .await
    .map_err(|error| crate::error::internal(format!("world chunk task failed: {error}")))?
}

fn load_world_regions_blocking(
    session_id: String,
    request: WorldRegionRequest,
    state: &WorldStores,
) -> Result<Blob, HostError> {
    let plan = RegionPlan::new(&request)?;
    let dimension = parse_dimension(request.dimension.unwrap_or(0));
    let (generation, request_generation) = {
        let lease = state
            .world_previews
            .sessions
            .lease(&session_id)?
            .ok_or_else(|| closed_session("world", &session_id))?;
        let current = &lease.generation;
        let request_generation = if request.generation == 0 {
            current.load(Ordering::Relaxed)
        } else {
            request.generation
        };
        current.fetch_max(request_generation, Ordering::Relaxed);
        (Arc::clone(current), request_generation)
    };
    let ensure_current = || ensure_world_load_current(&generation, request_generation);
    ensure_current()?;
    let session_handle = world_preview_session(state, &session_id)?;
    let known_targets = plan.known_targets();
    let (mut cached_meshes, mut previews, missing, reader, content_revision, all_cached) = {
        let mut session = session_handle.lock().map_err(crate::error::internal)?;
        let content_revision = session.content_revision;
        let cached_meshes: HashMap<_, _> = known_targets
            .as_ref()
            .map(|targets| {
                targets
                    .iter()
                    .filter_map(|&(x, y, z)| {
                        session
                            .region_meshes
                            .get(dimension, x, z, y)
                            .map(|mesh| ((x, y, z), mesh))
                    })
                    .collect()
            })
            .unwrap_or_default();
        if let Some(targets) = &known_targets {
            if cached_meshes.len() == targets.len() {
                (
                    cached_meshes,
                    HashMap::new(),
                    Vec::new(),
                    None,
                    content_revision,
                    true,
                )
            } else {
                let uncached: Vec<_> = targets
                    .iter()
                    .copied()
                    .filter(|key| !cached_meshes.contains_key(key))
                    .collect();
                let populated = session.spatial.get(&dimension);
                let wanted = plan.columns_for_targets(&uncached, |x, z| {
                    populated.is_some_and(|spatial| spatial.contains(x, z))
                })?;
                let mut previews = HashMap::new();
                let mut missing = Vec::new();
                for &(x, z) in &wanted {
                    if let Some(preview) = session.db.cached_decoded_column(dimension, x, z) {
                        previews.insert((x, z), preview);
                    } else {
                        missing.push((x, z));
                    }
                }
                let reader = (!missing.is_empty()).then(|| session.db.sub_chunk_reader());
                (
                    cached_meshes,
                    previews,
                    missing,
                    reader,
                    content_revision,
                    false,
                )
            }
        } else {
            let populated = session.spatial.get(&dimension);
            let wanted =
                plan.columns(|x, z| populated.is_some_and(|spatial| spatial.contains(x, z)))?;
            let mut previews = HashMap::new();
            let mut missing = Vec::new();
            for &(x, z) in &wanted {
                if let Some(preview) = session.db.cached_decoded_column(dimension, x, z) {
                    previews.insert((x, z), preview);
                } else {
                    missing.push((x, z));
                }
            }
            let reader = (!missing.is_empty()).then(|| session.db.sub_chunk_reader());
            (
                cached_meshes,
                previews,
                missing,
                reader,
                content_revision,
                false,
            )
        }
    };
    if all_cached {
        let targets = known_targets.unwrap_or_default();
        let empty = HashMap::new();
        let outcomes = region_outcomes(&targets, &cached_meshes, &empty);
        let bytes =
            salp_world::encode_cached_region_outcomes(&outcomes).map_err(crate::error::internal)?;
        ensure_current()?;
        session_handle
            .lock()
            .map_err(crate::error::internal)?
            .ensure_content_revision(content_revision)?;
        return Ok(bytes.into());
    }
    let mut found = match reader {
        Some(reader) => reader
            .load_sub_chunk_records(&missing, dimension)
            .map_err(crate::error::world)?,
        None => HashMap::new(),
    };
    ensure_current()?;
    if !missing.is_empty() {
        let session = session_handle.lock().map_err(crate::error::internal)?;
        session.ensure_content_revision(content_revision)?;
        merge_staged_sub_chunks(&mut found, &session.staged_records, dimension, &missing);
    }
    let pending: Vec<_> = missing
        .into_iter()
        .filter_map(|key| {
            let entries = found.remove(&key)?;
            let records = entries
                .into_iter()
                .filter_map(|(raw, payload)| {
                    ChunkKey::parse(&raw)
                        .ok()
                        .map(|key| salp_world::RawChunkRecord { key, payload })
                })
                .collect::<Vec<_>>();
            (!records.is_empty()).then_some((key, records))
        })
        .collect();
    let built: HashMap<_, _> = world_preview_pool().install(|| {
        use rayon::prelude::*;
        // Columns repeat the same block states, so each run of columns shares
        // one palette table; two runs per thread keep the work balanced.
        let run = pending
            .len()
            .div_ceil(rayon::current_num_threads() * 2)
            .max(1);
        pending
            .par_chunks(run)
            .flat_map_iter(|columns| {
                let mut table = salp_world::PaletteTable::new();
                columns.iter().map(move |(key, records)| {
                    (
                        *key,
                        salp_world::decode_chunk_column_with(
                            &mut table, key.0, key.1, dimension, records,
                        )
                        .map(Arc::new)
                        .map_err(|error| error.to_string()),
                    )
                })
            })
            .collect()
    });
    ensure_current()?;
    for (key, result) in &built {
        if let Ok(preview) = result {
            previews.insert(*key, Arc::clone(preview));
        }
    }
    if plan.caches_decoded_columns() && !built.is_empty() {
        let mut session = session_handle.lock().map_err(crate::error::internal)?;
        session.with_content_revision(content_revision, |session| {
            for (key, result) in &built {
                if let Ok(preview) = result {
                    session
                        .db
                        .cache_decoded_column(dimension, key.0, key.1, Arc::clone(preview));
                }
            }
        })?;
    }
    let columns: Vec<_> = previews.values().map(AsRef::as_ref).collect();
    let targets = match known_targets {
        Some(targets) => targets,
        None => {
            let targets = plan.targets(&columns);
            let mut session = session_handle.lock().map_err(crate::error::internal)?;
            session.ensure_content_revision(content_revision)?;
            cached_meshes = targets
                .iter()
                .filter_map(|&(x, y, z)| {
                    session
                        .region_meshes
                        .get(dimension, x, z, y)
                        .map(|mesh| ((x, y, z), mesh))
                })
                .collect();
            targets
        }
    };
    let regions = targets_by_region(
        targets
            .iter()
            .filter(|key| !cached_meshes.contains_key(key)),
    );
    let meshes: Result<HashMap<_, _>, salp_world::WorldWireError> =
        world_preview_pool().install(|| {
            use rayon::prelude::*;
            regions
                .into_par_iter()
                .flat_map(|((region_x, region_z), sections)| {
                    let source = salp_world::WorldRegionSource::new(region_x, region_z, &columns);
                    sections
                        .into_par_iter()
                        .map(|part| {
                            let key = (region_x, part, region_z);
                            if generation.load(Ordering::Relaxed) > request_generation {
                                return Ok((
                                    key,
                                    Err("world preview load was superseded".to_string()),
                                ));
                            }
                            // Mesh errors belong to the individual outcome. Wire
                            // errors, as in the direct encoder, fail the response.
                            let result = match build_section_mesh(&source, part) {
                                Ok(mesh) => {
                                    Ok(Arc::new(salp_world::EncodedRegionMesh::new(&mesh)?))
                                }
                                Err(error) => Err(error.to_string()),
                            };
                            Ok((key, result))
                        })
                        .collect::<Vec<_>>()
                })
                .collect()
        });
    ensure_current()?;
    let meshes = meshes.map_err(crate::error::internal)?;
    {
        let mut session = session_handle.lock().map_err(crate::error::internal)?;
        session.with_content_revision(content_revision, |session| {
            for (&(x, y, z), result) in &meshes {
                if let Ok(mesh) = result {
                    session
                        .region_meshes
                        .insert(dimension, x, z, y, Arc::clone(mesh));
                }
            }
        })?;
    }
    let outcomes = region_outcomes(&targets, &cached_meshes, &meshes);
    let bytes =
        salp_world::encode_cached_region_outcomes(&outcomes).map_err(crate::error::internal)?;
    ensure_current()?;
    session_handle
        .lock()
        .map_err(crate::error::internal)?
        .ensure_content_revision(content_revision)?;
    Ok(bytes.into())
}

pub(crate) async fn load_world_regions(
    state: &Arc<WorldStores>,
    request: salp_protocol::SessionRequest<WorldRegionRequest>,
) -> Result<Blob, HostError> {
    let salp_protocol::SessionRequest {
        session_id,
        request,
    } = request;
    let state = Arc::clone(state);
    tokio::task::spawn_blocking(move || {
        let state = &*state;
        load_world_regions_blocking(session_id, request, state)
    })
    .await
    .map_err(|error| crate::error::internal(format!("world region task failed: {error}")))?
}

/// Apply a batch of voxel edits to the session's retained overlay.
///
/// The preview reads through this overlay immediately, but LevelDB is not
/// touched until `save_world_session` is invoked explicitly.
pub(crate) async fn apply_world_edits(
    state: &Arc<WorldStores>,
    request: salp_protocol::WorldSessionEditsRequest,
) -> Result<salp_world::WorldEditSummary, HostError> {
    let session = world_preview_session(state, &request.session_id)?;
    session
        .run(move |session| apply_world_edits_blocking(request, session))
        .await
        .map_err(|error| crate::error::internal(format!("world operation task failed: {error}")))?
}

pub(crate) async fn read_world_blocks(
    state: &Arc<WorldStores>,
    request: salp_protocol::WorldBlockReadRequest,
) -> Result<salp_world::WorldBlockRead, HostError> {
    let session = world_preview_session(state, &request.session_id)?;
    session
        .run(move |session| {
            let session = session.lock().map_err(crate::error::internal)?;
            let dimension = parse_dimension(request.dimension.unwrap_or(0));
            salp_world::read_blocks(
                &mut |key| {
                    session
                        .staged_records
                        .get(key)
                        .cloned()
                        .map(|value| Ok(Some(value)))
                        .unwrap_or_else(|| {
                            session
                                .db
                                .get_for_edit(key)
                                .map_err(salp_world::WorldEditRecordError::from)
                        })
                },
                dimension.raw(),
                request.min,
                request.max,
            )
            .map_err(crate::error::host)
        })
        .await
        .map_err(|error| crate::error::internal(format!("world operation task failed: {error}")))?
}

fn apply_world_edits_blocking(
    request: salp_protocol::WorldSessionEditsRequest,
    session: &Mutex<WorldPreviewSession>,
) -> Result<salp_world::WorldEditSummary, HostError> {
    let salp_protocol::WorldSessionEditsRequest {
        session_id: _,
        dimension,
        edits,
    } = request;
    if edits.is_empty() {
        return Err(crate::error::invalid("edit batch is empty"));
    }
    if edits.len() > MAX_EDITS_PER_REQUEST as usize {
        return Err(crate::error::invalid(format!(
            "requesting {} edits exceeds the {MAX_EDITS_PER_REQUEST} per-call limit",
            edits.len()
        )));
    }
    let mut session = session.lock().map_err(crate::error::internal)?;
    session.db.require_writable().map_err(crate::error::world)?;
    session.repair_saved_baseline()?;
    let converted: Vec<salp_world::WorldBlockEdit> = edits
        .iter()
        .map(salp_world::WorldBlockEdit::try_from)
        .collect::<Result<_, _>>()
        .map_err(|error| {
            crate::error::host(salp_protocol::HostError::new(
                salp_protocol::ErrorCode::InvalidInput,
                error.to_string(),
            ))
        })?;
    let parsed_dimension = parse_dimension(dimension.unwrap_or(0));
    let touched_columns: HashSet<(i32, i32)> = edits
        .iter()
        .map(|edit| (edit.x.div_euclid(16), edit.z.div_euclid(16)))
        .collect();
    let mut prepared = Vec::new();
    let summary = salp_world::apply_edits_to_records(
        &mut |key| {
            session
                .staged_records
                .get(key)
                .cloned()
                .map(|value| Ok(Some(value)))
                .unwrap_or_else(|| {
                    session
                        .db
                        .get_for_edit(key)
                        .map_err(salp_world::WorldEditRecordError::from)
                })
        },
        &mut |records| {
            prepared = records;
            Ok(())
        },
        parsed_dimension.raw(),
        &converted,
    )
    .map_err(crate::error::host)?;
    session.content_revision = session.content_revision.wrapping_add(1);
    for (key, value) in prepared {
        if session
            .db
            .get(&key)
            .map_err(crate::error::world)?
            .as_deref()
            == Some(value.as_slice())
        {
            session.staged_records.remove(&key);
        } else {
            session.staged_records.insert(key, value);
        }
    }
    session
        .db
        .invalidate_preview_columns(parsed_dimension, &touched_columns);
    session.region_meshes.invalidate_sections(
        parsed_dimension,
        edits.iter().map(|edit| [edit.x, edit.y, edit.z]),
    );
    let occupancy: Vec<_> = touched_columns
        .iter()
        .map(|&(x, z)| {
            let populated = session.db.has_sub_chunk_column(parsed_dimension, x, z)
                || staged_sub_chunks(&session.staged_records, parsed_dimension, x, z)
                    .next()
                    .is_some();
            (x, z, populated)
        })
        .collect();
    let spatial = session.spatial.entry(parsed_dimension).or_default();
    for (x, z, populated) in occupancy {
        if populated {
            spatial.insert(x, z);
        } else {
            spatial.remove(x, z);
        }
    }
    Ok(summary)
}

/// Persist every staged record, or none of them.
pub(crate) async fn save_world_session(
    state: &Arc<WorldStores>,
    request: salp_protocol::SessionIdRequest,
) -> Result<u32, HostError> {
    let session = world_preview_session(state, &request.session_id)?;
    session
        .run(move |session| save_world_session_blocking(request, session))
        .await
        .map_err(|error| crate::error::internal(format!("world operation task failed: {error}")))?
}

fn save_world_session_blocking(
    _request: salp_protocol::SessionIdRequest,
    session: &Mutex<WorldPreviewSession>,
) -> Result<u32, HostError> {
    let mut session = session.lock().map_err(crate::error::internal)?;
    session.save_records()
}

/// Discard the retained overlay without touching LevelDB.
pub(crate) async fn revert_world_session(
    state: &Arc<WorldStores>,
    request: salp_protocol::SessionIdRequest,
) -> Result<u32, HostError> {
    let session = world_preview_session(state, &request.session_id)?;
    session
        .run(move |session| revert_world_session_blocking(request, session))
        .await
        .map_err(|error| crate::error::internal(format!("world operation task failed: {error}")))?
}

fn revert_world_session_blocking(
    _request: salp_protocol::SessionIdRequest,
    session: &Mutex<WorldPreviewSession>,
) -> Result<u32, HostError> {
    let mut session = session.lock().map_err(crate::error::internal)?;
    session.repair_saved_baseline()?;
    let discarded = session.staged_records.len() as u32;
    let mut changed_columns: HashMap<Dimension, HashSet<(i32, i32)>> = HashMap::new();
    for raw_key in session.staged_records.keys() {
        let Ok(parsed) = ChunkKey::parse(raw_key) else {
            continue;
        };
        if parsed.tag == ChunkKeyTag::SubChunkPrefix {
            changed_columns
                .entry(parsed.dimension)
                .or_default()
                .insert((parsed.x, parsed.z));
        }
    }
    session.staged_records.clear();
    if discarded > 0 {
        session.content_revision = session.content_revision.wrapping_add(1);
    }
    for (dimension, columns) in changed_columns {
        session.db.invalidate_preview_columns(dimension, &columns);
        session
            .region_meshes
            .invalidate_columns(dimension, &columns);
        let occupancy: Vec<_> = columns
            .iter()
            .map(|&(x, z)| (x, z, session.db.has_sub_chunk_column(dimension, x, z)))
            .collect();
        if let Some(spatial) = session.spatial.get_mut(&dimension) {
            for &(x, z, populated) in &occupancy {
                if populated {
                    spatial.insert(x, z);
                }
            }
            spatial.remove_columns(
                occupancy
                    .into_iter()
                    .filter_map(|(x, z, populated)| (!populated).then_some((x, z))),
            );
        }
    }
    Ok(discarded)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn staged_column_range_merges_only_requested_sub_chunks() {
        let key = |x, z, dimension, tag, y| ChunkKey::build(x, z, dimension, tag, y).unwrap();
        let overworld = Dimension::Overworld;
        let target = key(-1, -1, overworld, ChunkKeyTag::SubChunkPrefix, Some(0));
        let appended = key(-1, -1, overworld, ChunkKeyTag::SubChunkPrefix, Some(-1));
        // The parser also accepts an explicit zero dimension word.
        let mut explicit_overworld = target.clone();
        explicit_overworld.splice(8..8, 0i32.to_le_bytes());
        let mut invalid = target.clone();
        invalid.push(0xff);
        let staged = BTreeMap::from([
            (target.clone(), vec![1]),
            (appended.clone(), vec![2]),
            (explicit_overworld.clone(), vec![3]),
            (invalid, vec![4]),
            (
                key(
                    -1,
                    -1,
                    Dimension::Nether,
                    ChunkKeyTag::SubChunkPrefix,
                    Some(0),
                ),
                vec![5],
            ),
            (key(-1, -1, overworld, ChunkKeyTag::Entity, None), vec![6]),
            (
                key(-1, -2, overworld, ChunkKeyTag::SubChunkPrefix, Some(0)),
                vec![7],
            ),
        ]);
        let mut requested = vec![(-1, -1), (-1, -1), (0, 0)];
        for length in [3, 9] {
            requested.resize(length, (0, 0));
            let mut found = HashMap::from([((-1, -1), vec![(target.clone(), vec![0])])]);
            merge_staged_sub_chunks(&mut found, &staged, overworld, &requested);
            assert_eq!(
                found,
                HashMap::from([(
                    (-1, -1),
                    vec![
                        (target.clone(), vec![1]),
                        (explicit_overworld.clone(), vec![3]),
                        (appended.clone(), vec![2]),
                    ],
                )]),
            );
        }
        assert!(staged_sub_chunks(&staged, Dimension::TheEnd, -1, -1)
            .next()
            .is_none());
        assert!(staged_sub_chunks(&staged, overworld, -1, -2)
            .next()
            .is_some());
    }
}
