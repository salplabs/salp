//! NBT read and write throughput on the shapes Salp parses: world sub-chunk
//! palettes (many small compounds), Bedrock `.mcstructure` files (lists of
//! ints plus block-entity compounds), int-array structures and `level.dat`.
//!
//! `cargo bench -p salp_bedrock_formats --bench nbt`
//!
//! The inputs are synthetic but shaped like real ones: overworld block
//! palettes, Bedrock-written structures with per-block entity data, and
//! Salp-written int-array structures.
use criterion::{criterion_group, criterion_main, BenchmarkId, Criterion, Throughput};
use indexmap::IndexMap;
use salp_bedrock_formats::{
    read_nbt, read_nbt_sequence, write_nbt, McStructureDocument, NbtCompound, NbtDocument, NbtList,
    NbtTag, NbtTagType,
};
use std::hint::black_box;

fn block(name: &str, states: &[(&str, NbtTag)]) -> NbtCompound {
    IndexMap::from([
        ("name".into(), NbtTag::String(name.into())),
        (
            "states".into(),
            NbtTag::Compound(
                states
                    .iter()
                    .map(|(key, value)| ((*key).to_owned(), value.clone()))
                    .collect(),
            ),
        ),
        ("version".into(), NbtTag::Int(18_168_865)),
    ])
}

/// Sub-chunk palettes like an overworld: a few blocks with zero to three
/// states each, varied per palette.
fn palettes() -> Vec<(usize, Vec<u8>)> {
    let kinds = [
        block("minecraft:air", &[]),
        block("minecraft:stone", &[]),
        block("minecraft:dirt", &[]),
        block("minecraft:grass_block", &[("snowy_bit", NbtTag::Byte(0))]),
        block("minecraft:water", &[("liquid_depth", NbtTag::Int(0))]),
        block(
            "minecraft:oak_log",
            &[
                ("pillar_axis", NbtTag::String("y".into())),
                ("old_log_type", NbtTag::String("oak".into())),
            ],
        ),
        block(
            "minecraft:oak_leaves",
            &[
                ("persistent_bit", NbtTag::Byte(0)),
                ("update_bit", NbtTag::Byte(1)),
                ("old_leaf_type", NbtTag::String("oak".into())),
            ],
        ),
        block(
            "minecraft:deepslate",
            &[("pillar_axis", NbtTag::String("y".into()))],
        ),
    ];
    (0..1500)
        .map(|palette| {
            let count = 2 + palette % 6;
            let mut bytes = Vec::new();
            for entry in 0..count {
                bytes.extend(write_nbt(&kinds[(palette + entry * 3) % kinds.len()]).unwrap());
            }
            (count, bytes)
        })
        .collect()
}

/// A Bedrock-written structure: `block_indices` as two lists of ints, a
/// palette and per-block entity data.
fn list_structure(side: i32) -> Vec<u8> {
    let voxels = (side * side * side) as usize;
    let layer = |offset: i32| {
        NbtTag::List(NbtList {
            element_type: NbtTagType::Int,
            values: (0..voxels as i32)
                .map(|index| NbtTag::Int((index * 7 + offset) % 9 - 1))
                .collect(),
        })
    };
    let mut position_data = NbtCompound::new();
    for index in (0..voxels).step_by(97) {
        position_data.insert(
            index.to_string(),
            NbtTag::Compound(IndexMap::from([(
                "block_entity_data".into(),
                NbtTag::Compound(IndexMap::from([
                    ("id".into(), NbtTag::String("Chest".into())),
                    ("x".into(), NbtTag::Int(index as i32)),
                    ("y".into(), NbtTag::Int(0)),
                    ("z".into(), NbtTag::Int(0)),
                    ("isMovable".into(), NbtTag::Byte(1)),
                ])),
            )])),
        );
    }
    let palette: Vec<_> = (0..8)
        .map(|index| NbtTag::Compound(block(&format!("minecraft:block_{index}"), &[])))
        .collect();
    let root = IndexMap::from([
        ("format_version".into(), NbtTag::Int(1)),
        (
            "size".into(),
            NbtTag::List(NbtList {
                element_type: NbtTagType::Int,
                values: vec![NbtTag::Int(side); 3],
            }),
        ),
        (
            "structure".into(),
            NbtTag::Compound(IndexMap::from([
                (
                    "block_indices".into(),
                    NbtTag::List(NbtList {
                        element_type: NbtTagType::List,
                        values: vec![layer(0), layer(3)],
                    }),
                ),
                (
                    "entities".into(),
                    NbtTag::List(NbtList {
                        element_type: NbtTagType::End,
                        values: Vec::new(),
                    }),
                ),
                (
                    "palette".into(),
                    NbtTag::Compound(IndexMap::from([(
                        "default".into(),
                        NbtTag::Compound(IndexMap::from([
                            (
                                "block_palette".into(),
                                NbtTag::List(NbtList {
                                    element_type: NbtTagType::Compound,
                                    values: palette,
                                }),
                            ),
                            (
                                "block_position_data".into(),
                                NbtTag::Compound(position_data),
                            ),
                        ])),
                    )])),
                ),
            ])),
        ),
        (
            "structure_world_origin".into(),
            NbtTag::List(NbtList {
                element_type: NbtTagType::Int,
                values: vec![NbtTag::Int(0); 3],
            }),
        ),
    ]);
    write_nbt(&root).unwrap()
}

/// The same structure with `IntArray` layers, as Salp writes version 2.
fn array_structure(side: i32) -> Vec<u8> {
    let voxels = side * side * side;
    let root = IndexMap::from([(
        "block_indices".into(),
        NbtTag::List(NbtList {
            element_type: NbtTagType::IntArray,
            values: vec![
                NbtTag::IntArray((0..voxels).map(|index| index % 9 - 1).collect()),
                NbtTag::IntArray(Vec::new()),
            ],
        }),
    )]);
    write_nbt(&root).unwrap()
}

fn level_dat() -> Vec<u8> {
    let mut root = NbtCompound::new();
    for index in 0..60 {
        root.insert(format!("Setting{index}"), NbtTag::Byte((index % 2) as i8));
    }
    root.insert("LevelName".into(), NbtTag::String("Bench World".into()));
    root.insert(
        "lastOpenedWithVersion".into(),
        NbtTag::List(NbtList {
            element_type: NbtTagType::Int,
            values: vec![
                NbtTag::Int(1),
                NbtTag::Int(21),
                NbtTag::Int(50),
                NbtTag::Int(0),
                NbtTag::Int(0),
            ],
        }),
    );
    root.insert(
        "abilities".into(),
        NbtTag::Compound(IndexMap::from([
            ("flySpeed".into(), NbtTag::Float(0.05)),
            ("walkSpeed".into(), NbtTag::Float(0.1)),
            ("mayfly".into(), NbtTag::Byte(0)),
        ])),
    );
    write_nbt(&root).unwrap()
}

fn bench_palettes(c: &mut Criterion, name: &str, palettes: &[(usize, Vec<u8>)]) {
    let bytes: usize = palettes.iter().map(|(_, bytes)| bytes.len()).sum();
    let parsed: Vec<Vec<NbtCompound>> = palettes
        .iter()
        .map(|(count, bytes)| read_nbt_sequence(bytes, *count).unwrap().0)
        .collect();
    let mut group = c.benchmark_group("nbt_palettes");
    group.throughput(Throughput::Bytes(bytes as u64));
    group.bench_function(BenchmarkId::new("read", name), |b| {
        b.iter(|| {
            for (count, bytes) in palettes {
                black_box(read_nbt_sequence(bytes, *count).unwrap());
            }
        })
    });
    group.bench_function(BenchmarkId::new("parse", name), |b| {
        b.iter(|| {
            for (count, bytes) in palettes {
                black_box(NbtDocument::parse_sequence(bytes, *count).unwrap());
            }
        })
    });
    group.bench_function(BenchmarkId::new("write", name), |b| {
        b.iter(|| {
            for entry in parsed.iter().flatten() {
                black_box(write_nbt(entry).unwrap());
            }
        })
    });
    group.finish();
}

fn bench_documents(c: &mut Criterion, group: &str, name: &str, files: &[Vec<u8>]) {
    let bytes: usize = files.iter().map(Vec::len).sum();
    let roots: Vec<_> = files.iter().map(|file| read_nbt(file).unwrap()).collect();
    let mut group = c.benchmark_group(group);
    group.throughput(Throughput::Bytes(bytes as u64));
    group.bench_function(BenchmarkId::new("read", name), |b| {
        b.iter(|| {
            for file in files {
                black_box(read_nbt(file).unwrap());
            }
        })
    });
    group.bench_function(BenchmarkId::new("parse", name), |b| {
        b.iter(|| {
            for file in files {
                black_box(NbtDocument::parse(file).unwrap());
            }
        })
    });
    group.bench_function(BenchmarkId::new("write", name), |b| {
        b.iter(|| {
            for root in &roots {
                black_box(write_nbt(root).unwrap());
            }
        })
    });
    group.finish();
}

fn nbt_benchmarks(c: &mut Criterion) {
    bench_palettes(c, "synthetic", &palettes());
    bench_documents(c, "nbt_structure", "list_ints_48", &[list_structure(48)]);
    bench_documents(c, "nbt_structure", "int_array_96", &[array_structure(96)]);
    bench_documents(c, "nbt_level_dat", "synthetic", &[level_dat()]);
    bench_structure_open(c);
}

/// Opening a structure: the document parse plus everything around it.
fn bench_structure_open(c: &mut Criterion) {
    let file = list_structure(24);
    let mut group = c.benchmark_group("mcstructure_open");
    group.throughput(Throughput::Bytes(file.len() as u64));
    group.bench_function("list_ints_24", |b| {
        b.iter(|| black_box(McStructureDocument::from_bytes(&file).unwrap()))
    });
    group.finish();
}

criterion_group!(benches, nbt_benchmarks);
criterion_main!(benches);
