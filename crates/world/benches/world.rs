use criterion::{criterion_group, criterion_main, BenchmarkId, Criterion};
use rayon::prelude::*;
use salp_bedrock_formats::{NbtCompound, NbtTag};
use salp_world::{
    apply_edits_to_records, build_chunk_preview, build_world_region_mesh,
    build_world_region_mesh_from_columns, build_world_region_section_from_columns,
    decode_chunk_column, encode_world_chunk_outcomes, encode_world_region_outcomes, BlockLayer,
    ChunkKey, ChunkKeyTag, Dimension, RawChunkRecord, SubChunk, WorldBlockEdit,
    WorldChunkWireOutcome, WorldRegionWireOutcome,
};
use std::hint::black_box;

fn block(name: &str) -> NbtCompound {
    let mut value = NbtCompound::new();
    value.insert("name".into(), NbtTag::String(name.into()));
    value.insert("states".into(), NbtTag::Compound(NbtCompound::new()));
    value.insert("version".into(), NbtTag::Int(18_168_865));
    value
}

fn record(x: i32, z: i32, solid: bool) -> RawChunkRecord {
    record_at_y(x, z, 0, solid, false)
}

fn record_at_y(x: i32, z: i32, y: i8, solid: bool, noisy: bool) -> RawChunkRecord {
    let mut indices = vec![0u16; 16 * 16 * 16];
    if solid {
        indices.fill(1);
    } else if noisy {
        for local_x in 0..16 {
            for local_y in 0..16 {
                for local_z in 0..16 {
                    if (local_x + local_y + local_z) % 2 == 0 {
                        indices[local_x * 256 + local_z * 16 + local_y] = 1;
                    }
                }
            }
        }
    } else {
        for local_x in 0..16 {
            for local_z in 0..16 {
                indices[local_x * 256 + local_z * 16] = 1;
            }
        }
    }
    let sub_chunk = SubChunk {
        version: 1,
        signed_y: Some(y),
        layers: vec![BlockLayer {
            indices,
            palette: vec![block("minecraft:air"), block("minecraft:grass_block")],
        }],
    };
    let key = ChunkKey::build(
        x,
        z,
        Dimension::Overworld,
        ChunkKeyTag::SubChunkPrefix,
        Some(y),
    )
    .expect("valid chunk key");
    RawChunkRecord {
        key: ChunkKey::parse(&key).expect("round-trips"),
        payload: sub_chunk.encode().expect("valid sub-chunk"),
    }
}

fn noisy_fixture(columns: usize) -> Vec<Vec<RawChunkRecord>> {
    let side = (columns as f64).sqrt().ceil() as i32;
    (0..columns as i32)
        .map(|index| vec![record_at_y(index % side, index / side, 0, false, true)])
        .collect()
}

fn multi_layer_fixture(columns: usize) -> Vec<Vec<RawChunkRecord>> {
    let side = (columns as f64).sqrt().ceil() as i32;
    (0..columns as i32)
        .map(|index| {
            let x = index % side;
            let z = index / side;
            vec![
                record_at_y(x, z, -1, true, false),
                record_at_y(x, z, 0, false, false),
                record_at_y(x, z, 1, false, true),
            ]
        })
        .collect()
}

fn fixture(columns: usize, solid: bool) -> Vec<Vec<RawChunkRecord>> {
    let side = (columns as f64).sqrt().ceil() as i32;
    (0..columns as i32)
        .map(|index| record(index % side, index / side, solid))
        .map(|record| vec![record])
        .collect()
}

fn world_benchmarks(c: &mut Criterion) {
    let mut group = c.benchmark_group("world_preview");
    let pool = rayon::ThreadPoolBuilder::new()
        .num_threads(std::thread::available_parallelism().map_or(1, |count| count.get().min(8)))
        .build()
        .expect("world benchmark rayon pool");
    for (terrain, solid) in [("surface", false), ("solid", true)] {
        for columns in [100usize, 225, 325] {
            let records = fixture(columns, solid);
            group.bench_with_input(
                BenchmarkId::new(format!("{terrain}/build_columns"), columns),
                &records,
                |b, records| {
                    b.iter(|| {
                        for (index, column) in records.iter().enumerate() {
                            let side = (records.len() as f64).sqrt().ceil() as i32;
                            black_box(
                                build_chunk_preview(
                                    (index as i32) % side,
                                    (index as i32) / side,
                                    Dimension::Overworld,
                                    column,
                                )
                                .expect("fixture preview"),
                            );
                        }
                    })
                },
            );
            group.bench_with_input(
                BenchmarkId::new(format!("{terrain}/build_columns_parallel"), columns),
                &records,
                |b, records| {
                    b.iter(|| {
                        pool.install(|| {
                            records
                                .par_iter()
                                .enumerate()
                                .map(|(index, column)| {
                                    let side = (records.len() as f64).sqrt().ceil() as i32;
                                    black_box(
                                        build_chunk_preview(
                                            (index as i32) % side,
                                            (index as i32) / side,
                                            Dimension::Overworld,
                                            column,
                                        )
                                        .expect("fixture preview"),
                                    )
                                })
                                .collect::<Vec<_>>()
                        });
                    })
                },
            );
            let previews: Vec<_> = records
                .iter()
                .enumerate()
                .map(|(index, column)| {
                    let side = (records.len() as f64).sqrt().ceil() as i32;
                    build_chunk_preview(
                        index as i32 % side,
                        index as i32 / side,
                        Dimension::Overworld,
                        column,
                    )
                    .expect("fixture preview")
                })
                .collect();
            group.bench_with_input(
                BenchmarkId::new(format!("{terrain}/serialize_json"), columns),
                &previews,
                |b, previews| {
                    b.iter(|| black_box(serde_json::to_vec(previews).expect("serialize previews")))
                },
            );
            let wire_outcomes: Vec<_> = previews
                .iter()
                .map(|preview| WorldChunkWireOutcome {
                    x: preview.x,
                    z: preview.z,
                    error: None,
                    preview: Some(preview),
                })
                .collect();
            group.bench_with_input(
                BenchmarkId::new(format!("{terrain}/serialize_binary"), columns),
                &wire_outcomes,
                |b, outcomes| {
                    b.iter(|| {
                        black_box(
                            encode_world_chunk_outcomes(outcomes)
                                .expect("serialize binary previews"),
                        )
                    })
                },
            );
        }
    }

    for (terrain, records) in [
        ("noisy", noisy_fixture(225)),
        ("multi_layer", multi_layer_fixture(225)),
    ] {
        group.bench_function(format!("{terrain}/build_columns_parallel/225"), |b| {
            b.iter(|| {
                pool.install(|| {
                    records
                        .par_iter()
                        .map(|column| {
                            let key = &column[0].key;
                            black_box(
                                build_chunk_preview(key.x, key.z, Dimension::Overworld, column)
                                    .expect("fixture preview"),
                            )
                        })
                        .collect::<Vec<_>>()
                })
            })
        });
    }

    let baseline_record = record(0, 0, false);
    let baseline = std::collections::HashMap::from([(
        ChunkKey::build(
            0,
            0,
            Dimension::Overworld,
            ChunkKeyTag::SubChunkPrefix,
            Some(0),
        )
        .unwrap(),
        baseline_record.payload,
    )]);
    group.bench_function("surface/single_edit_patch", |b| {
        b.iter_batched(
            || std::cell::RefCell::new(baseline.clone()),
            |records| {
                black_box(
                    apply_edits_to_records(
                        &mut |key| Ok(records.borrow().get(key).cloned()),
                        &mut |batch| {
                            records.borrow_mut().extend(batch);
                            Ok(())
                        },
                        0,
                        &[WorldBlockEdit::new(8, 1, 8).with_block(
                            "minecraft:glass",
                            18_168_865,
                            NbtCompound::new(),
                        )],
                    )
                    .expect("edit patch"),
                )
            },
            criterion::BatchSize::SmallInput,
        )
    });
    for (name, edits) in [
        (
            "existing_edit_patch",
            vec![WorldBlockEdit::new(8, 1, 8).with_index(1)],
        ),
        (
            "alternating_edit",
            (0..4096)
                .map(|i| {
                    WorldBlockEdit::new(i / 256, i % 16, i / 16 % 16).with_block(
                        if i % 2 == 0 {
                            "minecraft:glass"
                        } else {
                            "minecraft:stone"
                        },
                        18_168_865,
                        NbtCompound::new(),
                    )
                })
                .collect(),
        ),
    ] {
        group.bench_function(format!("surface/{name}"), |b| {
            b.iter(|| {
                black_box(
                    apply_edits_to_records(
                        &mut |key| Ok(baseline.get(key).cloned()),
                        &mut |batch| {
                            black_box(batch);
                            Ok(())
                        },
                        0,
                        &edits,
                    )
                    .unwrap(),
                )
            })
        });
    }

    // A three-by-three viewport with a one-column halo. Moving by one
    // region reuses two rows and builds the newly visible third row.
    let columns = (-1..13)
        .flat_map(|x| {
            (-1..13).map(move |z| {
                decode_chunk_column(x, z, Dimension::Overworld, &[record(x, z, false)]).unwrap()
            })
        })
        .collect::<Vec<_>>();
    let refs = columns.iter().collect::<Vec<_>>();
    let build = |index: i32| {
        let mesh = build_world_region_mesh_from_columns(index % 3, index / 3, &refs).unwrap();
        std::sync::Arc::new(salp_world::EncodedRegionMesh::new(&mesh).unwrap())
    };
    for (case, missing) in [("cached", 0), ("one-miss", 1), ("move", 3), ("cold", 9)] {
        let cached = (missing..9).map(build).collect::<Vec<_>>();
        group.bench_function(format!("surface/viewport/{case}"), |b| {
            b.iter(|| {
                let built =
                    pool.install(|| (0..missing).into_par_iter().map(build).collect::<Vec<_>>());
                let outcomes = built
                    .iter()
                    .chain(&cached)
                    .enumerate()
                    .map(|(i, mesh)| WorldRegionWireOutcome {
                        region_x: i as i32 % 3,
                        region_z: i as i32 / 3,
                        part: salp_world::WorldRegionPart::Whole,
                        mesh: Some(mesh.as_ref()),
                        error: None,
                    })
                    .collect::<Vec<_>>();
                black_box(salp_world::encode_cached_region_outcomes(&outcomes).unwrap())
            })
        });
    }

    let region_records: Vec<_> = (-1..=4)
        .flat_map(|z| (-1..=4).map(move |x| vec![record(x, z, false)]))
        .collect();
    let region_previews: Vec<_> = region_records
        .iter()
        .map(|records| {
            let key = &records[0].key;
            build_chunk_preview(key.x, key.z, Dimension::Overworld, records)
                .expect("region fixture preview")
        })
        .collect();
    let region_columns: Vec<_> = region_previews.iter().collect();
    group.bench_function("surface/build_4x4_region_with_halo", |b| {
        b.iter(|| {
            black_box(build_world_region_mesh(0, 0, &region_columns).expect("region fixture mesh"))
        })
    });
    let region_mesh = build_world_region_mesh(0, 0, &region_columns).unwrap();
    group.bench_function("surface/serialize_gpu_region", |b| {
        b.iter(|| {
            black_box(
                encode_world_region_outcomes(&[WorldRegionWireOutcome {
                    region_x: 0,
                    region_z: 0,
                    part: salp_world::WorldRegionPart::Whole,
                    error: None,
                    mesh: Some(&region_mesh),
                }])
                .expect("serialize region"),
            )
        })
    });
    for terrain in ["surface", "solid", "noisy", "multi_layer"] {
        let raw: Vec<_> = (-1..=4)
            .flat_map(|z| {
                (-1..=4).map(move |x| match terrain {
                    "surface" => vec![record(x, z, false)],
                    "solid" => vec![record(x, z, true)],
                    "noisy" => vec![record_at_y(x, z, 0, false, true)],
                    _ => vec![
                        record_at_y(x, z, -1, true, false),
                        record_at_y(x, z, 0, false, false),
                        record_at_y(x, z, 1, false, true),
                    ],
                })
            })
            .collect();
        let legacy: Vec<_> = raw
            .iter()
            .map(|r| build_chunk_preview(r[0].key.x, r[0].key.z, Dimension::Overworld, r).unwrap())
            .collect();
        let decoded: Vec<_> = raw
            .iter()
            .map(|r| decode_chunk_column(r[0].key.x, r[0].key.z, Dimension::Overworld, r).unwrap())
            .collect();
        let legacy_refs: Vec<_> = legacy.iter().collect();
        let decoded_refs: Vec<_> = decoded.iter().collect();
        eprintln!(
            "world retained columns {terrain}: legacy={} bytes, decoded={} bytes",
            legacy.iter().map(|c| c.estimated_bytes()).sum::<usize>(),
            decoded.iter().map(|c| c.estimated_bytes()).sum::<usize>()
        );
        group.bench_function(format!("{terrain}/legacy_region_warm"), |b| {
            b.iter(|| black_box(build_world_region_mesh(0, 0, &legacy_refs).unwrap()))
        });
        group.bench_function(format!("{terrain}/direct_region_warm"), |b| {
            b.iter(|| black_box(build_world_region_mesh_from_columns(0, 0, &decoded_refs).unwrap()))
        });
        group.bench_function(format!("{terrain}/legacy_region_cold"), |b| {
            b.iter(|| {
                let columns: Vec<_> = raw
                    .iter()
                    .map(|r| {
                        build_chunk_preview(r[0].key.x, r[0].key.z, Dimension::Overworld, r)
                            .unwrap()
                    })
                    .collect();
                black_box(
                    build_world_region_mesh(0, 0, &columns.iter().collect::<Vec<_>>()).unwrap(),
                )
            })
        });
        group.bench_function(format!("{terrain}/direct_region_cold"), |b| {
            b.iter(|| {
                let columns: Vec<_> = raw
                    .iter()
                    .map(|r| {
                        decode_chunk_column(r[0].key.x, r[0].key.z, Dimension::Overworld, r)
                            .unwrap()
                    })
                    .collect();
                black_box(
                    build_world_region_mesh_from_columns(0, 0, &columns.iter().collect::<Vec<_>>())
                        .unwrap(),
                )
            })
        });
    }
    let tall: Vec<_> = (-1..=4)
        .flat_map(|z| {
            (-1..=4).map(move |x| {
                let records: Vec<_> = (-4..=11)
                    .map(|y| record_at_y(x, z, y, true, false))
                    .collect();
                decode_chunk_column(x, z, Dimension::Overworld, &records).unwrap()
            })
        })
        .collect();
    let tall_refs: Vec<_> = tall.iter().collect();
    group.bench_function("tall/direct_region_warm", |b| {
        b.iter(|| black_box(build_world_region_mesh_from_columns(0, 0, &tall_refs).unwrap()))
    });
    group.bench_function("tall/direct_edit_section", |b| {
        b.iter(|| black_box(build_world_region_section_from_columns(0, 0, 0, &tall_refs).unwrap()))
    });
    group.finish();
}

criterion_group!(benches, world_benchmarks);
criterion_main!(benches);
