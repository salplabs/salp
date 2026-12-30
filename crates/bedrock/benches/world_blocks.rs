use criterion::{criterion_group, criterion_main, Criterion};
use salp_bedrock::{WorldBlockLibrary, WorldBlockSources};
use std::hint::black_box;
use std::sync::Arc;

const VANILLA_BLOCKS: &str = r#"{
  "format_version": [1, 1, 0],
  "stone": { "textures": "stone" },
  "oak_log": { "textures": { "up": "log_top", "down": "log_top", "side": "log_oak" } }
}"#;

const VANILLA_TERRAIN: &str = r#"{
  "resource_pack_name": "vanilla",
  "texture_data": {
    "stone": { "textures": "textures/blocks/stone" },
    "log_oak": { "textures": "textures/blocks/log_oak" },
    "log_top": { "textures": "textures/blocks/log_oak_top" }
  }
}"#;

const PACK_BLOCKS: &str = r#"{
  "format_version": "1.20.0",
  "minecraft:block": {
    "description": { "identifier": "demo:preview_block" },
    "components": {
      "minecraft:material_instances": { "*": { "texture": "demo_texture" } }
    }
  }
}"#;

const PACK_TERRAIN: &str = r#"{
  "texture_data": {
    "demo_texture": { "textures": "textures/blocks/demo_texture" }
  }
}"#;

fn world_block_benchmarks(c: &mut Criterion) {
    let vanilla = WorldBlockSources {
        client_blocks: vec![(
            "resource_pack/blocks.json".into(),
            Arc::new(salp_json::JsonDocument::parse(VANILLA_BLOCKS)),
        )],
        terrain: vec![(
            "resource_pack/textures/terrain_texture.json".into(),
            Arc::new(salp_json::JsonDocument::parse(VANILLA_TERRAIN)),
        )],
        ..WorldBlockSources::default()
    };
    let pack = WorldBlockSources {
        blocks: vec![(
            "pack/blocks/preview.json".into(),
            Arc::new(salp_json::JsonDocument::parse(PACK_BLOCKS)),
        )],
        terrain: vec![(
            "pack/textures/terrain_texture.json".into(),
            Arc::new(salp_json::JsonDocument::parse(PACK_TERRAIN)),
        )],
        ..WorldBlockSources::default()
    };

    c.bench_function("resolve_world_block_library_vanilla_only", |b| {
        b.iter(|| {
            let base = WorldBlockLibrary::vanilla_base(&vanilla);
            black_box(WorldBlockLibrary::layered(Some(&base), None))
        })
    });
    let base = WorldBlockLibrary::vanilla_base(&vanilla);
    c.bench_function("resolve_world_block_library_with_pack", |b| {
        b.iter(|| black_box(WorldBlockLibrary::layered(Some(&base), Some(&pack))))
    });
}

criterion_group!(benches, world_block_benchmarks);
criterion_main!(benches);
