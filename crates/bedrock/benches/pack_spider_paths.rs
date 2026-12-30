//! PackSpider texture path unique-merge benches.
use std::collections::HashSet;
use std::hint::black_box;

use criterion::{criterion_group, criterion_main, Criterion, Throughput};

/// Many blocks against a shared terrain_texture catalog with distinct keys/paths.
/// Stresses PackSpider path unique-merge while resolving feature_group textures.
fn texture_path_resolve(c: &mut Criterion) {
    use salp_bedrock::index_queries::{
        cache_data, pack_feature_groups, IndexDatabase, IndexWorkspace, SourceFile,
    };
    use salsa::Setter;
    use serde_json::{json, Value};

    salp_bedrock_data::bedrock_data().expect("Bedrock data; run `cargo bedrock-data`");
    let mut db = IndexDatabase::default();
    let block_count = 500usize;
    let key_count = 100usize;
    let paths_per_key = 8usize;

    let mut texture_data = serde_json::Map::new();
    for key in 0..key_count {
        let textures: Vec<Value> = (0..paths_per_key)
            .map(|path_i| Value::String(format!("textures/bench_{key}_{path_i}")))
            .collect();
        texture_data.insert(format!("bench_{key}"), json!({ "textures": textures }));
    }
    let terrain = Value::Object(serde_json::Map::from_iter([(
        "texture_data".into(),
        Value::Object(texture_data),
    )]))
    .to_string();

    let mut files: Vec<_> = (0..block_count)
        .map(|i| {
            let key = i % key_count;
            let source = json!({
                "minecraft:block": {
                    "description": { "identifier": format!("demo:block_{i}") },
                    "components": {
                        "minecraft:material_instances": {
                            "*": { "texture": format!("bench_{key}") }
                        },
                        "minecraft:destroy_time": 1
                    }
                }
            })
            .to_string();
            SourceFile::new(
                &db,
                format!("BP/blocks/block_{i}.json"),
                source.into(),
                false,
            )
        })
        .collect();
    let edited = files[block_count - 1];
    files.push(SourceFile::new(
        &db,
        "RP/textures/terrain_texture.json".into(),
        terrain.into(),
        false,
    ));
    for key in 0..key_count {
        for path_i in 0..paths_per_key {
            files.push(SourceFile::new(
                &db,
                format!("RP/textures/bench_{key}_{path_i}.png"),
                String::new().into(),
                false,
            ));
        }
    }
    let workspace = IndexWorkspace::new(
        &db,
        String::new(),
        None,
        None,
        Vec::new(),
        None,
        Default::default(),
        Some("BP".into()),
        Some("RP".into()),
        None,
        None,
        files,
    );
    let source = edited.content(&db).clone();
    let sources = [
        source.clone(),
        source
            .replace(
                "\"minecraft:destroy_time\":1",
                "\"minecraft:destroy_time\":2",
            )
            .into(),
    ];
    assert_ne!(sources[0], sources[1]);
    let textures = &cache_data(&db, workspace, "block".into(), None, None).values["texturePath"];
    assert!(
        textures.len() >= key_count * paths_per_key,
        "expected many resolved texture paths, got {}",
        textures.len()
    );
    black_box(pack_feature_groups(&db, workspace));

    let mut group = c.benchmark_group("pack_spider_texture_resolve");
    group.throughput(Throughput::Elements(block_count as u64));
    let mut edit = 0;
    group.bench_function("cache_data_body_edit/500-blocks-shared-terrain", |b| {
        b.iter(|| {
            edit ^= 1;
            edited
                .set_revision(&mut db)
                .to(sources[edit].clone().into());
            black_box(cache_data(&db, workspace, "block".into(), None, None));
        })
    });
    group.bench_function("feature_groups_body_edit/500-blocks-shared-terrain", |b| {
        b.iter(|| {
            edit ^= 1;
            edited
                .set_revision(&mut db)
                .to(sources[edit].clone().into());
            black_box(pack_feature_groups(&db, workspace));
        })
    });
    group.finish();
}

/// Mirrors PackSpider path unique-append while building ordered lists.
fn unique_path_merge(c: &mut Criterion) {
    let batches: Vec<Vec<String>> = (0..10)
        .map(|batch| {
            (0..1000)
                .map(|i| format!("textures/path_{batch}_{i}"))
                .collect()
        })
        .collect();

    let mut group = c.benchmark_group("pack_spider_unique_path_merge");
    group.throughput(Throughput::Elements(10_000));
    group.bench_function("vec_contains/1000x10", |b| {
        b.iter(|| {
            let mut paths = Vec::new();
            for batch in &batches {
                for value in batch {
                    if !paths.contains(value) {
                        paths.push(value.clone());
                    }
                }
            }
            black_box(paths)
        })
    });
    group.bench_function("hashset_alongside/1000x10", |b| {
        b.iter(|| {
            let mut paths = Vec::new();
            let mut seen = HashSet::new();
            for batch in &batches {
                for value in batch {
                    if seen.insert(value.clone()) {
                        paths.push(value.clone());
                    }
                }
            }
            black_box(paths)
        })
    });
    group.finish();
}

criterion_group!(benches, texture_path_resolve, unique_path_merge);
criterion_main!(benches);
