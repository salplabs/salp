use criterion::{criterion_group, criterion_main, BenchmarkId, Criterion};
use indexmap::IndexMap;
use salp_bedrock_formats::{
    encode_structure_scene_patch, encode_structure_scene_snapshot, write_nbt, McStructureBlock,
    McStructureDocument, McStructureSession, McStructureSize, NbtCompound, NbtTag, StructureEdit,
    StructureLayer, StructureRegionKey, VoxelCellData,
};
use std::hint::black_box;

fn stone() -> McStructureBlock {
    McStructureBlock {
        name: "minecraft:stone".into(),
        states: IndexMap::new(),
        version: 18168865,
    }
}

fn structure(size: u32) -> McStructureDocument {
    McStructureDocument::create(
        McStructureSize {
            x: size,
            y: size,
            z: size,
        },
        stone(),
    )
    .expect("benchmark dimensions are valid")
}

fn structure_benchmarks(c: &mut Criterion) {
    let mut group = c.benchmark_group("mcstructure");
    for size in [16, 32, 64] {
        let document = structure(size);
        let bytes = document.to_bytes().expect("benchmark document serializes");
        let compact_preview = document.compact_preview();
        group.bench_with_input(BenchmarkId::new("parse", size), &bytes, |b, bytes| {
            b.iter(|| black_box(McStructureDocument::from_bytes(black_box(bytes)).unwrap()))
        });
        group.bench_with_input(
            BenchmarkId::new("compact_preview_mesh", size),
            &document,
            |b, document| b.iter(|| black_box(document.compact_preview())),
        );
        group.bench_with_input(
            BenchmarkId::new("serialize_compact_preview", size),
            &compact_preview,
            |b, preview| b.iter(|| black_box(serde_json::to_vec(preview).unwrap())),
        );
        group.bench_with_input(BenchmarkId::new("write", size), &document, |b, document| {
            b.iter(|| black_box(document.to_bytes().unwrap()))
        });
    }

    let mut checkerboard = McStructureDocument::create(
        McStructureSize {
            x: 32,
            y: 32,
            z: 32,
        },
        McStructureBlock::air(),
    )
    .expect("checkerboard dimensions");
    let checker_edits: Vec<_> = (0..32)
        .flat_map(|x| (0..32).flat_map(move |y| (0..32).map(move |z| (x, y, z))))
        .filter(|(x, y, z)| (x + y + z) % 2 == 0)
        .map(|(x, y, z)| StructureEdit {
            voxel_data: None,
            x,
            y,
            z,
            palette_index: -1,
            layer: StructureLayer::Primary,
            block: Some(stone()),
        })
        .collect();
    checkerboard
        .apply_edits(&checker_edits)
        .expect("checkerboard edits");
    group.bench_function("checkerboard_32/region_snapshot", |b| {
        let bytes = checkerboard.to_bytes().unwrap();
        b.iter_batched(
            || McStructureSession::open(&bytes).unwrap(),
            |mut session| black_box(session.scene_snapshot()),
            criterion::BatchSize::SmallInput,
        )
    });
    let session = McStructureSession::open(&checkerboard.to_bytes().unwrap()).unwrap();
    group.bench_function("checkerboard_32/scene_header", |b| {
        b.iter(|| black_box(session.scene_header()))
    });

    let bytes = structure(64).to_bytes().unwrap();
    group.bench_function("solid_64/single_edit_patch", |b| {
        b.iter_batched(
            || McStructureSession::open(&bytes).unwrap(),
            |mut session| {
                black_box(
                    session
                        .apply_edits_patch(&[StructureEdit {
                            voxel_data: None,
                            x: 8,
                            y: 8,
                            z: 8,
                            palette_index: -1,
                            layer: StructureLayer::Primary,
                            block: None,
                        }])
                        .unwrap(),
                )
            },
            criterion::BatchSize::SmallInput,
        )
    });
    group.bench_function("solid_64/boundary_edit_patch", |b| {
        b.iter_batched(
            || McStructureSession::open(&bytes).unwrap(),
            |mut session| {
                let patch = session
                    .apply_edits_patch(&[StructureEdit {
                        voxel_data: None,
                        x: 31,
                        y: 31,
                        z: 31,
                        palette_index: -1,
                        layer: StructureLayer::Primary,
                        block: None,
                    }])
                    .unwrap();
                black_box(encode_structure_scene_patch(&patch).unwrap())
            },
            criterion::BatchSize::SmallInput,
        )
    });
    let mut session = McStructureSession::open(&bytes).unwrap();
    group.bench_function("solid_64/region_snapshot", |b| {
        b.iter(|| black_box(session.scene_snapshot()))
    });
    group.bench_function("solid_64/scene_header", |b| {
        b.iter(|| black_box(session.scene_header()))
    });
    group.bench_function("solid_64/header_first_batch", |b| {
        b.iter(|| {
            let header = black_box(session.scene_header());
            let keys = [
                StructureRegionKey { x: 0, y: 0, z: 0 },
                StructureRegionKey { x: 0, y: 0, z: 1 },
                StructureRegionKey { x: 0, y: 1, z: 0 },
                StructureRegionKey { x: 0, y: 1, z: 1 },
            ];
            black_box(
                session
                    .scene_region_patch(header.generation, &keys)
                    .unwrap(),
            )
        })
    });
    let snapshot = session.scene_snapshot();
    group.bench_function("solid_64/serialize_region_snapshot", |b| {
        b.iter(|| black_box(encode_structure_scene_snapshot(&snapshot).unwrap()))
    });

    // Chests in every eighth row of a checkerboard.
    let chest = write_nbt(&NbtCompound::from_iter([(
        "block_entity_data".into(),
        NbtTag::Compound(NbtCompound::from_iter([(
            "id".into(),
            NbtTag::String("Chest".into()),
        )])),
    )]))
    .unwrap();
    let chests: Vec<_> = (0..32)
        .flat_map(|x| (0..4).map(move |y| (x, y * 8)))
        .map(|(x, y)| StructureEdit {
            voxel_data: Some(VoxelCellData {
                position_data: Some(chest.clone()),
                ..Default::default()
            }),
            x,
            y,
            z: 9,
            palette_index: -1,
            layer: StructureLayer::Primary,
            block: Some(stone()),
        })
        .collect();
    checkerboard.apply_edits(&chests).expect("chest edits");
    for (name, max) in [("all", 31), ("one", 0)] {
        group.bench_function(format!("checkerboard_32/read_blocks/{name}"), |b| {
            b.iter(|| {
                checkerboard
                    .read_blocks([0; 3], [max; 3], StructureLayer::Primary)
                    .unwrap()
            })
        });
    }
    group.finish();
}

criterion_group!(benches, structure_benchmarks);
criterion_main!(benches);
