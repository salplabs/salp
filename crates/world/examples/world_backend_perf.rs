//! Isolated PR-287 performance workload. Setup and correctness digests are untimed.
use salp_bedrock_formats::{NbtCompound, NbtTag};
use salp_world::{
    apply_edits_to_records, build_world_region_section_from_columns, decode_chunk_column,
    encode_world_region_outcomes, BlockLayer, ChunkKey, ChunkKeyTag, Dimension, RawChunkRecord,
    SubChunk, WorldBlockEdit, WorldRegionWireOutcome,
};
use std::{collections::HashMap, hint::black_box, time::Instant};
fn block(i: usize) -> NbtCompound {
    NbtCompound::from_iter([
        ("name".into(), NbtTag::String("minecraft:stone".into())),
        (
            "states".into(),
            NbtTag::Compound(NbtCompound::from_iter([(
                "variant".into(),
                NbtTag::Int(i as i32),
            )])),
        ),
        ("version".into(), NbtTag::Int(1)),
    ])
}
fn record(x: i32, z: i32, y: i8, terrain: &str) -> RawChunkRecord {
    let mut indices = vec![0; 4096];
    for lx in 0..16 {
        for lz in 0..16 {
            for ly in 0..16 {
                indices[lx * 256 + lz * 16 + ly] = match terrain {
                    "surface" => u16::from(ly == 0),
                    "noisy" => u16::from((lx + ly + lz) % 2 == 0),
                    _ => 1,
                };
            }
        }
    }
    let mut air = block(0);
    air.insert("name".into(), NbtTag::String("minecraft:air".into()));
    let sub = SubChunk {
        version: 9,
        signed_y: Some(y),
        layers: vec![BlockLayer {
            indices,
            palette: vec![air, block(1)],
        }],
    };
    let bytes = ChunkKey::build(
        x,
        z,
        Dimension::Overworld,
        ChunkKeyTag::SubChunkPrefix,
        Some(y),
    )
    .unwrap();
    RawChunkRecord {
        key: ChunkKey::parse(&bytes).unwrap(),
        payload: sub.encode().unwrap(),
    }
}
fn digest(bytes: &[u8]) -> u64 {
    bytes.iter().fold(14695981039346656037u64, |h, b| {
        (h ^ u64::from(*b)).wrapping_mul(1099511628211)
    })
}
fn main() {
    let args: Vec<_> = std::env::args().collect();
    let case = args.get(1).map(String::as_str).unwrap_or("edit");
    let repeats: usize = args.get(2).and_then(|v| v.parse().ok()).unwrap_or(20);
    let mut ns = Vec::new();
    let mut result_digest = 0;
    let mut output_bytes = 0;
    if case == "edit" {
        let palette: Vec<_> = (0..128).map(block).collect();
        let baseline = SubChunk {
            version: 9,
            signed_y: Some(0),
            layers: vec![BlockLayer {
                indices: vec![0; 4096],
                palette,
            }],
        }
        .encode()
        .unwrap();
        let key = ChunkKey::build(
            0,
            0,
            Dimension::Overworld,
            ChunkKeyTag::SubChunkPrefix,
            Some(0),
        )
        .unwrap();
        let edits: Vec<_> = (0..4096)
            .map(|i| {
                WorldBlockEdit::new(i / 256, i % 16, (i / 16) % 16).with_block(
                    "minecraft:stone",
                    1,
                    NbtCompound::from_iter([("variant".into(), NbtTag::Int(127))]),
                )
            })
            .collect();
        for _ in 0..repeats {
            let records = std::cell::RefCell::new(HashMap::from([(key.clone(), baseline.clone())]));
            let start = Instant::now();
            black_box(
                apply_edits_to_records(
                    &mut |k| Ok(records.borrow().get(k).cloned()),
                    &mut |batch| {
                        records.borrow_mut().extend(batch);
                        Ok(())
                    },
                    0,
                    &edits,
                )
                .unwrap(),
            );
            ns.push(start.elapsed().as_nanos() as u64);
            let records = records.into_inner();
            let bytes = &records[&key];
            result_digest = digest(bytes);
            output_bytes = bytes.len();
        }
    } else {
        let terrain = case;
        let columns: Vec<_> = (-1..=4)
            .flat_map(|z| {
                (-1..=4).map(move |x| {
                    let records: Vec<_> = (-1..=2).map(|y| record(x, z, y, terrain)).collect();
                    decode_chunk_column(x, z, Dimension::Overworld, &records).unwrap()
                })
            })
            .collect();
        let refs: Vec<_> = columns.iter().collect();
        for _ in 0..repeats {
            let start = Instant::now();
            let mesh = black_box(build_world_region_section_from_columns(0, 0, 0, &refs).unwrap());
            ns.push(start.elapsed().as_nanos() as u64);
            let bytes = encode_world_region_outcomes(&[WorldRegionWireOutcome {
                region_x: 0,
                region_z: 0,
                part: salp_world::WorldRegionPart::Section(0),
                error: None,
                mesh: Some(&mesh),
            }])
            .unwrap();
            result_digest = digest(&bytes);
            output_bytes = bytes.len();
        }
    }
    println!(
        "{}",
        serde_json::json!({"case":case,"samples_ns":ns,"output_bytes":output_bytes,"digest":result_digest.to_string()})
    );
}
