//! Cold PackSpider feature groups: per-hop type scan versus one CSR compile.
use std::collections::{BTreeMap, BTreeSet};
use std::hint::black_box;

use criterion::{criterion_group, criterion_main, Criterion, Throughput};
use salp_bedrock::{feature_group_for_path, feature_groups, LightningFileEntry, LightningStore};

fn entry(file_type: &str, data: BTreeMap<&str, Vec<&str>>) -> LightningFileEntry {
    LightningFileEntry::from_data(file_type.to_owned(), data)
}

fn ensure_bedrock_data() {
    salp_bedrock_data::bedrock_data().expect("Bedrock data; run `cargo bedrock-data`");
}

fn entity_pack(count: usize) -> (LightningStore, Vec<String>) {
    let mut store = LightningStore::default();
    for index in 0..count {
        let id = format!("demo:entity_{index}");
        let geom = format!("geometry.demo.entity_{index}");
        let texture = format!("RP/textures/entity/entity_{index}.png");
        store.insert(
            format!("BP/entities/entity_{index}.json"),
            entry(
                "entity",
                BTreeMap::from([("identifier", vec![id.as_str()])]),
            ),
        );
        store.insert(
            format!("RP/entity/entity_{index}.json"),
            entry(
                "clientEntity",
                BTreeMap::from([
                    ("identifier", vec![id.as_str()]),
                    ("geometryIdentifier", vec![geom.as_str()]),
                    ("texturePath", vec![texture.as_str()]),
                ]),
            ),
        );
        store.insert(
            format!("RP/models/entity/entity_{index}.json"),
            entry(
                "geometry",
                BTreeMap::from([("identifier", vec![geom.as_str()])]),
            ),
        );
    }
    (store, vec!["entity".into()])
}

fn block_recipe_pack(blocks: usize, recipes_per_block: usize) -> (LightningStore, Vec<String>) {
    let mut store = LightningStore::default();
    for index in 0..blocks {
        let id = format!("demo:block_{index}");
        store.insert(
            format!("BP/blocks/block_{index}.json"),
            entry("block", BTreeMap::from([("identifier", vec![id.as_str()])])),
        );
        for recipe in 0..recipes_per_block {
            let recipe_id = format!("demo:block_{index}_recipe_{recipe}");
            store.insert(
                format!("BP/recipes/block_{index}_{recipe}.json"),
                entry(
                    "recipe",
                    BTreeMap::from([
                        ("identifier", vec![recipe_id.as_str()]),
                        ("itemIdentifier", vec![id.as_str()]),
                    ]),
                ),
            );
        }
    }
    (store, vec!["block".into()])
}

fn feature_groups_scan(
    store: &LightningStore,
    seed_types: &[String],
) -> Vec<salp_bedrock::FeatureGroup> {
    let mut groups = Vec::new();
    let mut claimed = BTreeSet::new();
    for seed_type in seed_types {
        for (path, _) in store.entries_of_type(seed_type) {
            if claimed.contains(path) {
                continue;
            }
            let group = feature_group_for_path(store, path);
            for member in &group.members {
                claimed.insert(member.path.clone());
            }
            groups.push(group);
        }
    }
    groups.sort_by(|left, right| {
        left.seed_identifier
            .cmp(&right.seed_identifier)
            .then(left.seed_path.cmp(&right.seed_path))
    });
    groups
}

/// Strip fields populated only by single-group queries (`feature_group_for_path`)
/// so the bulk CSR `feature_groups` comparison checks shared membership and metadata.
fn strip_single_group_fields(
    mut groups: Vec<salp_bedrock::FeatureGroup>,
) -> Vec<salp_bedrock::FeatureGroup> {
    for group in &mut groups {
        group.connections = None;
        for member in &mut group.members {
            member.owned = None;
            member.records = None;
            member.references = None;
        }
    }
    groups
}

fn pack_spider_feature_groups(c: &mut Criterion) {
    ensure_bedrock_data();

    let (store_entities, seeds_entity) = entity_pack(200);
    let scanned = feature_groups_scan(&store_entities, &seeds_entity);
    let compiled = feature_groups(&store_entities, &seeds_entity);
    assert_eq!(
        strip_single_group_fields(scanned),
        compiled,
        "CSR groups must match the per-seed scan"
    );
    assert_eq!(compiled.len(), 200);
    assert!(
        compiled[0].members.len() >= 3,
        "entity groups should reach clientEntity + geometry"
    );

    let mut group = c.benchmark_group("pack_spider_feature_groups");
    group.sample_size(10);
    group.warm_up_time(std::time::Duration::from_millis(200));
    group.measurement_time(std::time::Duration::from_secs(1));
    group.throughput(Throughput::Elements(200));
    group.bench_function("scan/200-entities", |b| {
        b.iter(|| {
            black_box(feature_groups_scan(
                black_box(&store_entities),
                black_box(&seeds_entity),
            ))
        })
    });
    group.bench_function("csr/200-entities", |b| {
        b.iter(|| {
            black_box(feature_groups(
                black_box(&store_entities),
                black_box(&seeds_entity),
            ))
        })
    });

    let (store_blocks, seeds_block) = block_recipe_pack(80, 10);
    let scanned_blocks = feature_groups_scan(&store_blocks, &seeds_block);
    let compiled_blocks = feature_groups(&store_blocks, &seeds_block);
    assert_eq!(strip_single_group_fields(scanned_blocks), compiled_blocks);
    assert!(
        compiled_blocks.iter().any(|group| {
            group
                .members
                .iter()
                .any(|member| member.kind == "recipe" || member.path.contains("/recipes/"))
        }),
        "block groups should discover recipes"
    );
    group.throughput(Throughput::Elements(80));
    group.bench_function("scan/80-blocks+800-recipes", |b| {
        b.iter(|| {
            black_box(feature_groups_scan(
                black_box(&store_blocks),
                black_box(&seeds_block),
            ))
        })
    });
    group.bench_function("csr/80-blocks+800-recipes", |b| {
        b.iter(|| {
            black_box(feature_groups(
                black_box(&store_blocks),
                black_box(&seeds_block),
            ))
        })
    });
    group.finish();
}

criterion_group!(benches, pack_spider_feature_groups);
criterion_main!(benches);
