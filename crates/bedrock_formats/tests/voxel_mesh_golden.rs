//! Pins mesher output for varied scenes. Geometry digests were captured from
//! the former indexed vertex format and must survive storage changes; storage
//! digests pin the exact bytes.

use indexmap::IndexMap;
use salp_bedrock_formats::{
    expand_voxel_mesh, mesh_dense_region, FaceDirection, McStructureBlock, McStructureDocument,
    McStructureSession, McStructureSize, StructureEdit, StructureLayer, VoxelMesh, VoxelMesher,
};

fn block(name: &str) -> McStructureBlock {
    McStructureBlock {
        name: name.into(),
        states: IndexMap::new(),
        version: 18_168_865,
    }
}

/// FNV-1a over the debug rendering: every buffer, group, pick and instance.
fn digest(value: &impl std::fmt::Debug) -> u64 {
    let mut hash = 0xcbf2_9ce4_8422_2325u64;
    for byte in format!("{value:?}").bytes() {
        hash = (hash ^ u64::from(byte)).wrapping_mul(0x0100_0000_01b3);
    }
    hash
}

/// Compare the rendered geometry against digests captured from the former
/// indexed format, then the exact storage, summarizing meshes on mismatch.
fn assert_digest(
    case: &str,
    value: &impl std::fmt::Debug,
    meshes: &[&VoxelMesh],
    (geometry, expected): (u64, u64),
) {
    assert_eq!(
        geometry_digest(meshes),
        geometry,
        "{case}: rendered geometry changed"
    );
    let actual = digest(value);
    if actual == expected {
        return;
    }
    let mut summary = String::new();
    for (index, mesh) in meshes.iter().enumerate() {
        summary.push_str(&format!(
            "\n  mesh {index}: {} vertices, {} indices, {} quads, {} groups, {} model instances",
            mesh.index_count() / 6 * 4,
            mesh.index_count(),
            mesh.index_count() / 6,
            mesh.groups.len(),
            mesh.model_instances.len(),
        ));
    }
    panic!("{case}: mesh digest {actual} != expected {expected}{summary}");
}

fn assert_snapshot(case: &str, document: &McStructureDocument, expected: (u64, u64)) {
    let mut session = McStructureSession::open(&document.to_bytes().unwrap()).unwrap();
    let regions = session.scene_snapshot().regions;
    let meshes: Vec<_> = regions
        .iter()
        .flat_map(|region| [&region.mesh, &region.secondary_mesh])
        .collect();
    assert_digest(case, &regions, &meshes, expected);
}

fn edit(x: u32, y: u32, z: u32, layer: StructureLayer, name: &str) -> StructureEdit {
    StructureEdit {
        x,
        y,
        z,
        palette_index: -1,
        layer,
        block: Some(block(name)),
        voxel_data: None,
    }
}

fn create(x: u32, y: u32, z: u32, fill: McStructureBlock) -> McStructureDocument {
    McStructureDocument::create(McStructureSize { x, y, z }, fill).unwrap()
}

/// Deterministic xorshift so the mixed scene needs no fixture file.
struct Rng(u64);

impl Rng {
    fn next(&mut self) -> u64 {
        self.0 ^= self.0 << 13;
        self.0 ^= self.0 >> 7;
        self.0 ^= self.0 << 17;
        self.0
    }
}

#[test]
fn checkerboard_region_mesh_is_stable() {
    let mut document = create(32, 32, 32, McStructureBlock::air());
    let edits: Vec<_> = (0..32)
        .flat_map(|x| (0..32).flat_map(move |y| (0..32).map(move |z| (x, y, z))))
        .filter(|(x, y, z)| (x + y + z) % 2 == 0)
        .map(|(x, y, z)| edit(x, y, z, StructureLayer::Primary, "minecraft:stone"))
        .collect();
    document.apply_edits(&edits).unwrap();
    assert_snapshot("checkerboard", &document, CHECKERBOARD);
}

#[test]
fn solid_multi_region_mesh_is_stable() {
    let mut document = create(40, 33, 37, block("minecraft:stone"));
    // A carved pocket and tunnel give interior faces with varied occlusion.
    let mut edits = Vec::new();
    for x in 5..12 {
        for y in 30..33 {
            for z in 3..20 {
                edits.push(StructureEdit {
                    palette_index: -1,
                    block: None,
                    ..edit(x, y, z, StructureLayer::Primary, "")
                });
            }
        }
    }
    for z in 0..37 {
        edits.push(StructureEdit {
            palette_index: -1,
            block: None,
            ..edit(20, 16, z, StructureLayer::Primary, "")
        });
    }
    document.apply_edits(&edits).unwrap();
    assert_snapshot("solid multi-region", &document, SOLID);
}

#[test]
fn mixed_shapes_and_waterlogged_mesh_is_stable() {
    let names = [
        "minecraft:stone",
        "minecraft:grass_block",
        "minecraft:glass",
        "minecraft:oak_slab",
        "minecraft:poppy",
        "minecraft:oak_fence",
        "minecraft:oak_stairs",
        "minecraft:ice",
        "minecraft:oak_leaves",
        "minecraft:water",
    ];
    let mut document = create(48, 20, 36, McStructureBlock::air());
    let mut rng = Rng(0x9e37_79b9_7f4a_7c15);
    let mut edits = Vec::new();
    for x in 0..48 {
        for y in 0..20 {
            for z in 0..36 {
                let roll = rng.next() % 16;
                // Dense ground below y = 8 keeps large merged planes.
                let primary = if y < 8 && roll < 12 {
                    Some(if roll < 9 { 0 } else { 1 })
                } else if roll < names.len() as u64 - 1 {
                    Some(roll as usize)
                } else {
                    None
                };
                if let Some(index) = primary {
                    edits.push(edit(x, y, z, StructureLayer::Primary, names[index]));
                }
                let waterlogged =
                    matches!(primary, Some(3 | 5 | 6)) && rng.next().is_multiple_of(2);
                if waterlogged || (primary.is_none() && rng.next().is_multiple_of(5)) {
                    edits.push(edit(x, y, z, StructureLayer::Secondary, "minecraft:water"));
                }
            }
        }
    }
    document.apply_edits(&edits).unwrap();
    assert_snapshot("mixed shapes and waterlogged", &document, MIXED);
}

#[test]
fn generic_lookup_and_unbounded_faces_are_stable() {
    let palette = [
        block("minecraft:stone"),
        block("minecraft:glass"),
        block("minecraft:oak_fence"),
        block("minecraft:poppy"),
    ];
    let lookup = |x: i32, y: i32, z: i32| -> Option<u32> {
        let hash =
            (x.wrapping_mul(73_856_093) ^ y.wrapping_mul(19_349_663) ^ z.wrapping_mul(83_492_791))
                .rem_euclid(7);
        (hash < 4).then_some(hash as u32)
    };
    let dense = mesh_dense_region(&lookup, &palette, [-9, -3, 4], [7, 9, 21], |_, _| {}).unwrap();

    // World previews feed faces in arbitrary order without region bounds.
    let mut mesher = VoxelMesher::new(&palette, [-64, 0, -64]);
    for (cell, direction) in [
        ([-50, 90, -10], FaceDirection::Up),
        ([-70, -20, -100], FaceDirection::West),
        ([-49, 90, -10], FaceDirection::Up),
        ([-50, 90, -9], FaceDirection::Up),
        ([-49, 90, -9], FaceDirection::Up),
        ([-60, -40, -64], FaceDirection::South),
        ([-60, 300, -64], FaceDirection::North),
        ([-50, 5, -10], FaceDirection::Down),
        ([-50, -5, -10], FaceDirection::Down),
    ] {
        mesher.add_cube_face(&lookup, cell, 0, direction);
    }
    mesher.add_block(&lookup, [-55, 4, -20], 2);
    mesher.add_block(&lookup, [-55, 5, -20], 3);
    mesher.add_cube(&lookup, [-30, 2, 10], 1);
    let unbounded = mesher.finish().unwrap();
    assert_digest(
        "generic lookup and unbounded faces",
        &(&dense, &unbounded),
        &[&dense, &unbounded],
        GENERIC,
    );
}

/// `(rendered geometry, storage)` digests.
const CHECKERBOARD: (u64, u64) = (5_049_033_981_668_457_922, 17_767_540_172_010_954_683);
const SOLID: (u64, u64) = (4_176_247_351_065_571_918, 10_768_199_496_992_376_702);
const MIXED: (u64, u64) = (18_220_008_394_624_385_995, 1_690_751_997_848_401_380);
const GENERIC: (u64, u64) = (13_422_398_573_868_291_136, 8_975_861_419_557_367_511);

/// Per-vertex attributes as the renderer sees them, independent of how the
/// mesh stores them.
struct Classic {
    positions: Vec<i16>,
    normals: Vec<i8>,
    uvs: Vec<u16>,
    colors: Vec<u8>,
    indices: Vec<u32>,
    /// `(palette, texture face, material class, first index, index count)`.
    groups: Vec<(u32, u8, u8, usize, usize)>,
}

fn classic(mesh: &VoxelMesh) -> Classic {
    let (positions, faces) = mesh.vertices().unwrap();
    let expanded = expand_voxel_mesh(&positions, &faces, &mesh.groups);
    Classic {
        positions: expanded.positions,
        normals: expanded.normals,
        // Whole-block offsets are removed by the digest; keep values positive.
        uvs: expanded
            .uvs
            .iter()
            .map(|&uv| (uv + 0x4000) as u16)
            .collect(),
        colors: expanded.colors,
        indices: expanded.indices,
        groups: mesh
            .groups
            .iter()
            .map(|group| {
                (
                    group.palette_index,
                    group.direction as u8,
                    group.material_class,
                    group.first_vertex as usize / 4 * 6,
                    group.vertex_count as usize / 4 * 6,
                )
            })
            .collect(),
    }
}

/// Digest of the rendered triangles: winding-preserving, independent of
/// vertex order, triangulation order and whole-block UV offsets.
fn geometry_digest(meshes: &[&VoxelMesh]) -> u64 {
    let mut canonical = Vec::new();
    for mesh in meshes {
        let view = classic(mesh);
        let mut groups = Vec::new();
        for &(palette, texture, class, start, count) in &view.groups {
            let mut triangles: Vec<[[i32; 12]; 3]> = view.indices[start..start + count]
                .chunks(3)
                .map(|triangle| {
                    let vertex = |index: u32| {
                        let index = index as usize;
                        let mut value = [0i32; 12];
                        for axis in 0..3 {
                            value[axis] = i32::from(view.positions[index * 3 + axis]);
                            value[3 + axis] = i32::from(view.normals[index * 3 + axis]);
                        }
                        for axis in 0..2 {
                            value[6 + axis] = i32::from(view.uvs[index * 2 + axis]);
                        }
                        for channel in 0..4 {
                            value[8 + channel] = i32::from(view.colors[index * 4 + channel]);
                        }
                        value
                    };
                    let mut vertices = [
                        vertex(triangle[0]),
                        vertex(triangle[1]),
                        vertex(triangle[2]),
                    ];
                    // Whole-block UV offsets do not change the sampled texture.
                    for axis in 6..8 {
                        let shift = vertices
                            .iter()
                            .map(|v| v[axis])
                            .min()
                            .unwrap()
                            .div_euclid(16)
                            * 16;
                        for v in &mut vertices {
                            v[axis] -= shift;
                        }
                    }
                    let first = (0..3).min_by_key(|&index| vertices[index]).unwrap();
                    vertices.rotate_left(first);
                    vertices
                })
                .collect();
            triangles.sort_unstable();
            groups.push((palette, texture, class, triangles));
        }
        groups.sort();
        canonical.push((groups, mesh.model_instances.clone()));
    }
    digest(&canonical)
}

fn snapshot_meshes(document: &McStructureDocument) -> Vec<VoxelMesh> {
    let mut session = McStructureSession::open(&document.to_bytes().unwrap()).unwrap();
    session
        .scene_snapshot()
        .regions
        .into_iter()
        .flat_map(|region| [region.mesh, region.secondary_mesh])
        .collect()
}

#[test]
fn rendered_geometry_is_stable() {
    let mut checkerboard = create(32, 32, 32, McStructureBlock::air());
    let edits: Vec<_> = (0..32)
        .flat_map(|x| (0..32).flat_map(move |y| (0..32).map(move |z| (x, y, z))))
        .filter(|(x, y, z)| (x + y + z) % 2 == 0)
        .map(|(x, y, z)| edit(x, y, z, StructureLayer::Primary, "minecraft:stone"))
        .collect();
    checkerboard.apply_edits(&edits).unwrap();
    let names = [
        "minecraft:stone",
        "minecraft:glass",
        "minecraft:oak_slab",
        "minecraft:poppy",
        "minecraft:oak_fence",
        "minecraft:oak_stairs",
        "minecraft:water",
    ];
    let mut mixed = create(24, 12, 20, McStructureBlock::air());
    let mut rng = Rng(0x2545_f491_4f6c_dd1d);
    let mut edits = Vec::new();
    for x in 0..24 {
        for y in 0..12 {
            for z in 0..20 {
                let roll = (rng.next() % 10) as usize;
                if roll < names.len() {
                    edits.push(edit(x, y, z, StructureLayer::Primary, names[roll]));
                }
                if roll == 4 && rng.next().is_multiple_of(2) {
                    edits.push(edit(x, y, z, StructureLayer::Secondary, "minecraft:water"));
                }
            }
        }
    }
    mixed.apply_edits(&edits).unwrap();
    // Exercise reuse of the checkerboard's meshing buffers for a smaller scene.
    drop(snapshot_meshes(&checkerboard));
    let meshes = snapshot_meshes(&mixed);
    let refs: Vec<_> = meshes.iter().collect();
    assert_eq!(geometry_digest(&refs), MIXED_GEOMETRY, "mixed");
}

const MIXED_GEOMETRY: u64 = 3_128_698_359_534_933_334;
