//! Full-detail sections against coarse levels of detail for one render region
//! of hilly terrain: meshing time and the quads each one sends to the GPU.
//!
//! `cargo bench -p salp_world --bench lod`
use criterion::{criterion_group, criterion_main, Criterion};
use salp_bedrock_formats::{NbtCompound, NbtTag};
use salp_world::{
    decode_chunk_column, world_region_sections_from_columns, BlockLayer, ChunkKey, ChunkKeyTag,
    DecodedChunkColumn, Dimension, RawChunkRecord, SubChunk, WorldRegionPart, WorldRegionSource,
    MAX_WORLD_LOD,
};
use std::hint::black_box;

fn block(name: &str) -> NbtCompound {
    NbtCompound::from_iter([
        ("name".into(), NbtTag::String(name.into())),
        ("states".into(), NbtTag::Compound(NbtCompound::new())),
        ("version".into(), NbtTag::Int(18_168_865)),
    ])
}

/// Overworld-like hills: stone to a rolling height, three dirt layers and
/// grass on top, a few caves, and tall grass on some surface cells.
fn hills_column(chunk_x: i32, chunk_z: i32) -> DecodedChunkColumn {
    let palette = || {
        [
            "minecraft:air",
            "minecraft:stone",
            "minecraft:dirt",
            "minecraft:grass_block",
            "minecraft:short_grass",
        ]
        .map(block)
        .to_vec()
    };
    let height = |x: i32, z: i32| {
        let (x, z) = (x as f64, z as f64);
        (64.0 + 10.0 * (x / 11.0).sin() + 7.0 * (z / 9.0).cos() + 3.0 * ((x + z) / 5.0).sin())
            as i32
    };
    let records = (-4i8..=6)
        .map(|sub_y| {
            let mut indices = vec![0u16; 4096];
            for x in 0..16 {
                for z in 0..16 {
                    let wx = chunk_x * 16 + x;
                    let wz = chunk_z * 16 + z;
                    let top = height(wx, wz);
                    for y in 0..16 {
                        let wy = i32::from(sub_y) * 16 + y;
                        let cave = ((wx as f64 / 7.0).sin()
                            + (wy as f64 / 5.0).cos()
                            + (wz as f64 / 6.0).sin())
                            > 2.2;
                        let value = if wy > top + 1 {
                            0
                        } else if wy == top + 1 {
                            if (wx * 7 + wz * 13) % 5 == 0 {
                                4
                            } else {
                                0
                            }
                        } else if wy == top {
                            3
                        } else if wy >= top - 3 {
                            2
                        } else if cave {
                            0
                        } else {
                            1
                        };
                        indices[(x * 256 + z * 16 + y) as usize] = value;
                    }
                }
            }
            let key = ChunkKey::build(
                chunk_x,
                chunk_z,
                Dimension::Overworld,
                ChunkKeyTag::SubChunkPrefix,
                Some(sub_y),
            )
            .unwrap();
            RawChunkRecord {
                key: ChunkKey::parse(&key).unwrap(),
                payload: SubChunk {
                    version: 9,
                    signed_y: Some(sub_y),
                    layers: vec![BlockLayer {
                        indices,
                        palette: palette(),
                    }],
                }
                .encode()
                .unwrap(),
            }
        })
        .collect::<Vec<_>>();
    decode_chunk_column(chunk_x, chunk_z, Dimension::Overworld, &records).unwrap()
}

fn lod_benchmarks(c: &mut Criterion) {
    let columns: Vec<_> = (-1..=4)
        .flat_map(|z| (-1..=4).map(move |x| hills_column(x, z)))
        .collect();
    let refs: Vec<_> = columns.iter().collect();
    let source = WorldRegionSource::new(0, 0, &refs).unwrap();
    let sections = world_region_sections_from_columns(0, 0, &refs);
    let quads = |part| {
        let mesh = source.mesh_part(part).unwrap();
        mesh.rects.len() + mesh.crosses.len() * 4
    };
    let full: usize = sections
        .iter()
        .map(|&y| quads(WorldRegionPart::Section(y)))
        .sum();
    let solid = sections
        .iter()
        .filter(|&&y| source.mesh_section(y).unwrap().visibility == 0)
        .count();
    eprintln!(
        "hills region: {} sections ({solid} fully occluding), {full} quads at full detail",
        sections.len()
    );
    for level in 1..=MAX_WORLD_LOD {
        let coarse = quads(WorldRegionPart::Lod(level));
        eprintln!(
            "hills region level {level}: {coarse} quads ({:.1}x fewer)",
            full as f64 / coarse.max(1) as f64
        );
    }
    let mut group = c.benchmark_group("world_lod");
    group.sample_size(20);
    group.bench_function("hills/all_sections", |b| {
        b.iter(|| {
            for &y in &sections {
                black_box(source.mesh_section(y).unwrap());
            }
        })
    });
    for level in 1..=MAX_WORLD_LOD {
        group.bench_function(format!("hills/lod_{level}"), |b| {
            b.iter(|| black_box(source.mesh_part(WorldRegionPart::Lod(level)).unwrap()))
        });
    }
    group.bench_function("hills/prepare_region_source", |b| {
        b.iter(|| black_box(WorldRegionSource::new(0, 0, &refs).unwrap()))
    });
    group.finish();
}

criterion_group!(benches, lod_benchmarks);
criterion_main!(benches);
