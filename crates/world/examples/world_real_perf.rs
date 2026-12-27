//! End-to-end preview and edit workload over a real world's `db` directory.
//!
//! `cargo run --profile fast-release -p salp_world --example world_real_perf -- <copy-of-world>/db [regions]`
//!
//! Iterate with `fast-release`; take the numbers you report from `--release`.
//!
//! Opening a database can rotate LevelDB logs, so point this at a copy.
//! `SALP_PERF_MESH_REPEATS=<n>` re-meshes every section n more times without
//! digests, so a sampling profiler sees mostly the mesher.
//! `SALP_PERF_LOD_REPEATS=<n>` builds every coarse level n times and reports
//! the mean, split into region source preparation and LOD meshing.
use salp_bedrock_formats::{expand_voxel_mesh, voxel_mesh_vertices};
use salp_world::{
    apply_edits_to_records, decode_chunk_column, decode_chunk_column_with,
    encode_world_region_outcomes, world_region_chunk_range, world_region_sections_from_columns,
    world_sections_for_cells, ChunkKey, DecodedChunkColumn, Dimension, PaletteTable,
    RawChunkRecord, WorldBlockEdit, WorldDb, WorldRegionSource, WorldRegionWireOutcome,
    WORLD_RENDER_REGION_AXIS,
};
use std::collections::{BTreeMap, HashMap};
use std::hint::black_box;
use std::path::Path;
use std::time::Instant;

type Records = HashMap<Vec<u8>, Vec<u8>>;

fn ms(start: Instant) -> f64 {
    start.elapsed().as_secs_f64() * 1e3
}

/// Decoded columns of a region's window, plus `(load, decode)` milliseconds.
fn decode_window(
    db: &WorldDb,
    staged: &Records,
    region: (i32, i32),
) -> (BTreeMap<(i32, i32), DecodedChunkColumn>, f64, f64) {
    let columns: Vec<_> = world_region_chunk_range(region.0)
        .unwrap()
        .flat_map(|x| {
            world_region_chunk_range(region.1)
                .unwrap()
                .map(move |z| (x, z))
        })
        .collect();
    let mut decoded = BTreeMap::new();
    let start = Instant::now();
    let loaded = db
        .load_sub_chunk_records(&columns, Dimension::Overworld)
        .unwrap();
    let load_ms = ms(start);
    let start = Instant::now();
    // One palette table per batch, as the service decodes a request.
    let mut table = PaletteTable::new();
    for ((x, z), records) in loaded {
        let records: Vec<_> = records
            .into_iter()
            .map(|(key, payload)| RawChunkRecord {
                payload: staged.get(&key).cloned().unwrap_or(payload),
                key: ChunkKey::parse(&key).unwrap(),
            })
            .collect();
        if let Ok(column) =
            decode_chunk_column_with(&mut table, x, z, Dimension::Overworld, &records)
        {
            decoded.insert((x, z), column);
        }
    }
    (decoded, load_ms, ms(start))
}

/// Renderer-visible attributes of one mesh, whatever its storage format.
struct Rendered<'a> {
    positions: &'a [i16],
    normals: &'a [i8],
    uvs: &'a [i32],
    colors: &'a [u8],
    indices: &'a [u32],
    /// `(palette, texture face, first index, index count)`.
    groups: Vec<(u32, u8, usize, usize)>,
}

/// Order-independent digest of the rendered triangles. Winding is kept and
/// whole-block UV offsets, which sample the same texels, are removed.
fn geometry_digest(hash: u64, mesh: Rendered<'_>) -> u64 {
    let mut groups = Vec::new();
    for (palette, texture, start, count) in mesh.groups {
        let mut triangles: Vec<[[i32; 12]; 3]> = mesh.indices[start..start + count]
            .as_chunks::<3>()
            .0
            .iter()
            .map(|triangle| {
                let mut vertices = triangle.map(|index| {
                    let index = index as usize;
                    let mut value = [0i32; 12];
                    for axis in 0..3 {
                        value[axis] = i32::from(mesh.positions[index * 3 + axis]);
                        value[3 + axis] = i32::from(mesh.normals[index * 3 + axis]);
                    }
                    for axis in 0..2 {
                        value[6 + axis] = mesh.uvs[index * 2 + axis];
                    }
                    for channel in 0..4 {
                        value[8 + channel] = i32::from(mesh.colors[index * 4 + channel]);
                    }
                    value
                });
                for axis in 6..8 {
                    let shift = vertices
                        .iter()
                        .map(|v| v[axis])
                        .min()
                        .unwrap()
                        .div_euclid(16)
                        * 16;
                    for vertex in &mut vertices {
                        vertex[axis] -= shift;
                    }
                }
                let first = (0..3).min_by_key(|&index| vertices[index]).unwrap();
                vertices.rotate_left(first);
                vertices
            })
            .collect();
        triangles.sort_unstable();
        groups.push((palette, texture, triangles));
    }
    groups.sort();
    format!("{groups:?}").bytes().fold(hash, fnv)
}

fn fnv(hash: u64, byte: u8) -> u64 {
    (hash ^ u64::from(byte)).wrapping_mul(0x100_0000_01b3)
}

#[derive(Default)]
struct Totals {
    vertices: usize,
    rects: usize,
    crosses: usize,
    positions: usize,
    faces: usize,
    palette_entries: usize,
    wire_bytes: usize,
    sections: usize,
    picks: usize,
    digest: u64,
    geometry: u64,
    vertices_digest: u64,
    model_instances: usize,
}

fn main() {
    let args: Vec<_> = std::env::args().collect();
    let db_path = Path::new(args.get(1).expect("usage: world_real_perf <db> [regions]"));
    let region_limit: usize = args.get(2).and_then(|v| v.parse().ok()).unwrap_or(16);

    let start = Instant::now();
    let db = WorldDb::open(db_path).unwrap();
    let open_ms = ms(start);

    let mut regions: HashMap<(i32, i32), usize> = HashMap::new();
    for ((x, z), _) in db.list_sub_chunk_columns(Some(Dimension::Overworld)) {
        *regions
            .entry((
                x.div_euclid(WORLD_RENDER_REGION_AXIS),
                z.div_euclid(WORLD_RENDER_REGION_AXIS),
            ))
            .or_default() += 1;
    }
    let mut regions: Vec<_> = regions.into_iter().collect();
    regions.sort_by_key(|&(key, count)| (std::cmp::Reverse(count), key));
    regions.truncate(region_limit);

    let staged = Records::new();
    let (mut load_ms, mut decode_ms, mut mesh_ms, mut encode_ms) = (0.0, 0.0, 0.0, 0.0);
    let mut totals = Totals::default();
    let mut windows = Vec::new();
    for &(region, _) in &regions {
        let (decoded, load, decode) = decode_window(&db, &staged, region);
        load_ms += load;
        decode_ms += decode;
        let refs: Vec<_> = decoded.values().collect();
        let start = Instant::now();
        let source = WorldRegionSource::new(region.0, region.1, &refs).unwrap();
        mesh_ms += ms(start);
        for section in world_region_sections_from_columns(region.0, region.1, &refs) {
            let start = Instant::now();
            let mesh = source.mesh_section(section).unwrap();
            mesh_ms += ms(start);
            let start = Instant::now();
            let bytes = black_box(
                encode_world_region_outcomes(&[WorldRegionWireOutcome {
                    region_x: region.0,
                    region_z: region.1,
                    part: salp_world::WorldRegionPart::Section(section),
                    error: None,
                    mesh: Some(&mesh),
                }])
                .unwrap(),
            );
            encode_ms += ms(start);
            totals.sections += 1;
            let (positions, faces) = voxel_mesh_vertices(mesh.buffers()).unwrap();
            totals.vertices += faces.len();
            totals.rects += mesh.rects.len();
            totals.crosses += mesh.crosses.len();
            totals.positions += mesh.positions.len() * 2;
            totals.faces += mesh.faces.len();
            totals.palette_entries += mesh.palette.len();
            totals.picks += mesh
                .pick_columns
                .iter()
                .map(|c| c.picks.len())
                .sum::<usize>();
            totals.model_instances += mesh.model_instances.len();
            totals.wire_bytes += bytes.len();
            totals.digest = bytes.iter().copied().fold(totals.digest, fnv);
            totals.vertices_digest = positions
                .iter()
                .flat_map(|value| value.to_le_bytes())
                .chain(faces.iter().copied())
                .fold(totals.vertices_digest, fnv);
            let expanded = expand_voxel_mesh(&positions, &faces, &mesh.groups);
            totals.geometry = geometry_digest(
                totals.geometry,
                Rendered {
                    positions: &expanded.positions,
                    normals: &expanded.normals,
                    uvs: &expanded.uvs,
                    colors: &expanded.colors,
                    indices: &expanded.indices,
                    groups: mesh
                        .groups
                        .iter()
                        .map(|group| {
                            (
                                group.palette_index,
                                group.direction as u8,
                                group.first_vertex as usize / 4 * 6,
                                group.vertex_count as usize / 4 * 6,
                            )
                        })
                        .collect(),
                },
            );
            totals.geometry = format!("{:?}", mesh.model_instances)
                .bytes()
                .fold(totals.geometry, fnv);
        }
        windows.push((region, decoded));
    }

    // Coarse levels of detail over the same decoded windows: what distant
    // regions cost instead of their full-detail sections. Only the owned
    // columns are needed, but the decoded halo is reused here.
    let mut solid_sections = 0usize;
    let mut full_quads = 0usize;
    for (region, decoded) in &windows {
        let refs: Vec<_> = decoded.values().collect();
        let source = WorldRegionSource::new(region.0, region.1, &refs).unwrap();
        for section in world_region_sections_from_columns(region.0, region.1, &refs) {
            let mesh = source.mesh_section(section).unwrap();
            full_quads += mesh.rects.len() + mesh.crosses.len() * 4;
            solid_sections += usize::from(mesh.visibility == 0);
        }
    }
    eprintln!(
        "sections: {} total, {solid_sections} fully occluding; {full_quads} quads at full detail",
        totals.sections
    );
    let lod_repeats: usize = std::env::var("SALP_PERF_LOD_REPEATS")
        .ok()
        .and_then(|v| v.parse().ok())
        .unwrap_or(1)
        .max(1);
    for level in 1..=salp_world::MAX_WORLD_LOD {
        let mut source_time = std::time::Duration::ZERO;
        let mut mesh_time = std::time::Duration::ZERO;
        let mut quads = 0usize;
        let mut digest = 0xcbf2_9ce4_8422_2325u64;
        for _ in 0..lod_repeats {
            quads = 0;
            digest = 0xcbf2_9ce4_8422_2325u64;
            for (region, decoded) in &windows {
                let refs: Vec<_> = decoded.values().collect();
                let start = Instant::now();
                let source = WorldRegionSource::new(region.0, region.1, &refs).unwrap();
                source_time += start.elapsed();
                let start = Instant::now();
                let mesh = source
                    .mesh_part(salp_world::WorldRegionPart::Lod(level))
                    .unwrap();
                mesh_time += start.elapsed();
                quads += mesh.rects.len();
                // In order: groups then rects, so any change in output shows.
                let text = format!("{:?}{:?}", mesh.groups, mesh.rects);
                digest = text.bytes().fold(digest, fnv);
            }
        }
        let per_run = |time: std::time::Duration| time.as_secs_f64() * 1e3 / lod_repeats as f64;
        eprintln!(
            "level {level}: {:.2} ms (source {:.2} + lod {:.2}), {quads} quads ({:.1}x fewer than full detail), digest {digest:016x}",
            per_run(source_time + mesh_time),
            per_run(source_time),
            per_run(mesh_time),
            full_quads as f64 / quads.max(1) as f64
        );
    }

    let repeats: usize = std::env::var("SALP_PERF_MESH_REPEATS")
        .ok()
        .and_then(|v| v.parse().ok())
        .unwrap_or(0);
    let start = Instant::now();
    for _ in 0..repeats {
        for (region, decoded) in &windows {
            let refs: Vec<_> = decoded.values().collect();
            let source = WorldRegionSource::new(region.0, region.1, &refs).unwrap();
            for section in world_region_sections_from_columns(region.0, region.1, &refs) {
                black_box(source.mesh_section(section).unwrap());
            }
        }
    }
    let repeat_mesh_ms = ms(start) / repeats.max(1) as f64;

    // One 4×4×4 brush stroke in the busiest region, measured through the same
    // stages the service runs: stage edited records, re-decode the touched
    // columns of the retained window, re-mesh the affected sections.
    let (region, decoded) = &windows[0];
    let column = decoded
        .values()
        .find(|column| {
            column.x.div_euclid(WORLD_RENDER_REGION_AXIS) == region.0
                && column.z.div_euclid(WORLD_RENDER_REGION_AXIS) == region.1
                && column
                    .slabs
                    .iter()
                    .flatten()
                    .any(|slab| slab.primary.is_some())
        })
        .unwrap();
    let slab = column
        .slabs
        .iter()
        .position(|slab| slab.as_ref().is_some_and(|slab| slab.primary.is_some()))
        .unwrap();
    let base = [
        column.x * 16 + 6,
        column.y_base + slab as i32 * 16 + 6,
        column.z * 16 + 6,
    ];
    let edits: Vec<_> = (0..64)
        .map(|i| {
            WorldBlockEdit::new(base[0] + i % 4, base[1] + (i / 4) % 4, base[2] + i / 16)
                .with_block("minecraft:gold_block", 1, Default::default())
        })
        .collect();
    let touched: Vec<_> = edits
        .iter()
        .map(|edit| (edit.x.div_euclid(16), edit.z.div_euclid(16)))
        .collect::<std::collections::BTreeSet<_>>()
        .into_iter()
        .collect();
    let mut stages = [Vec::new(), Vec::new(), Vec::new(), Vec::new()];
    for _ in 0..20 {
        let mut staged = Records::new();
        let start = Instant::now();
        let mut prepared = Vec::new();
        apply_edits_to_records(
            &mut |key| Ok(staged.get(key).cloned().or_else(|| db.get(key).unwrap())),
            &mut |records| {
                prepared = records;
                Ok(())
            },
            Dimension::Overworld.raw(),
            &edits,
        )
        .unwrap();
        for (key, value) in prepared {
            if db.get(&key).unwrap().as_deref() != Some(value.as_slice()) {
                staged.insert(key, value);
            }
        }
        let records_ms = ms(start);
        let decode_start = Instant::now();
        let mut window = decoded.clone();
        for ((x, z), records) in db
            .load_sub_chunk_records(&touched, Dimension::Overworld)
            .unwrap()
        {
            let records: Vec<_> = records
                .into_iter()
                .map(|(key, payload)| RawChunkRecord {
                    payload: staged.get(&key).cloned().unwrap_or(payload),
                    key: ChunkKey::parse(&key).unwrap(),
                })
                .collect();
            window.insert(
                (x, z),
                decode_chunk_column(x, z, Dimension::Overworld, &records).unwrap(),
            );
        }
        let decode_ms = ms(decode_start);
        let mesh_start = Instant::now();
        let refs: Vec<_> = window.values().collect();
        let mut sources = BTreeMap::new();
        for (rx, section, rz) in world_sections_for_cells(edits.iter().map(|e| [e.x, e.y, e.z])) {
            let source = sources
                .entry((rx, rz))
                .or_insert_with(|| WorldRegionSource::new(rx, rz, &refs).unwrap());
            black_box(source.mesh_section(section).unwrap());
        }
        let mesh_ms = ms(mesh_start);
        for (stage, value) in stages
            .iter_mut()
            .zip([records_ms, decode_ms, mesh_ms, ms(start)])
        {
            stage.push(value);
        }
    }
    let [edit_records, edit_decode, edit_mesh, edit_total] = stages.map(|mut samples| {
        samples.sort_by(f64::total_cmp);
        samples[samples.len() / 2]
    });

    println!(
        "{}",
        serde_json::json!({
            "regions": regions.len(),
            "sections": totals.sections,
            "open_ms": open_ms,
            "load_ms": load_ms,
            "decode_ms": decode_ms,
            "mesh_ms": mesh_ms,
            "encode_ms": encode_ms,
            "repeat_mesh_ms": repeat_mesh_ms,
            "vertices": totals.vertices,
            "rects": totals.rects,
            "crosses": totals.crosses,
            "bytes": {
                "positions": totals.positions,
                "faces": totals.faces,
                "wire": totals.wire_bytes,
            },
            "palette_entries_sent": totals.palette_entries,
            "picks": totals.picks,
            "model_instances": totals.model_instances,
            "wire_digest": totals.digest.to_string(),
            "geometry_digest": totals.geometry.to_string(),
            "vertices_digest": totals.vertices_digest.to_string(),
            "edit_64_p50_ms": edit_total,
            "edit_64_p50_stages_ms": {
                "records": edit_records,
                "decode": edit_decode,
                "mesh": edit_mesh,
            },
        })
    );
}
