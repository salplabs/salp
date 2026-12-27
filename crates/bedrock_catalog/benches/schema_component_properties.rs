//! Isolate Bedrock entity component property-listing cost.
//!
//! Completing under `minecraft:entity` / `components` materializes hundreds of
//! fat `BedrockSchemaProperty` records (AoS). Warm repeats find them as `Arc`s
//! in their reference node's chunk; `properties_shared` returns those Arcs while
//! `properties` still unwrap-clones for the owned API.
use std::hint::black_box;
use std::time::{Duration, Instant};

use criterion::{criterion_group, criterion_main, Criterion};
use salp_bedrock_catalog::BedrockCatalog;
use salp_json::JsonPathSegment;
use serde_json::{json, Value};

fn property_path(names: &[&str]) -> Vec<JsonPathSegment> {
    names
        .iter()
        .map(|name| JsonPathSegment::Property((*name).into()))
        .collect()
}

fn entity_instance() -> Value {
    json!({
        "format_version": "1.21.0",
        "minecraft:entity": {
            "description": { "identifier": "demo:entity" },
            "components": {
                "minecraft:behavior.nearest_attackable_target": {
                    "entity_types": [{
                        "filters": {
                            "test": "is_family",
                            "subject": "other",
                            "value": "player"
                        },
                        "max_dist": 16
                    }]
                },
                "minecraft:health": { "value": 20, "max": 20 }
            }
        }
    })
}

fn init_catalog() -> BedrockCatalog {
    salp_bedrock_data::bedrock_data().expect("Bedrock data; run `cargo bedrock-data`");
    BedrockCatalog::bundled().expect("bundled catalog")
}

fn measure_first_properties(
    catalog: &BedrockCatalog,
    path: &[JsonPathSegment],
    instance: &Value,
    label: &str,
) -> (Duration, usize, Option<usize>) {
    let schema = catalog
        .resolve_schema("entity", None)
        .expect("resolve entity schema");
    let started = Instant::now();
    let properties = schema
        .properties(path, Some(instance), false)
        .expect("list properties");
    let elapsed = started.elapsed();
    let count = properties.len();
    let bytes = serde_json::to_vec(&properties)
        .ok()
        .map(|encoded| encoded.len());
    match bytes {
        Some(len) => {
            eprintln!("instant {label}: {elapsed:?} count={count} serde_json_bytes={len}")
        }
        None => eprintln!("instant {label}: {elapsed:?} count={count}"),
    }
    (elapsed, count, bytes)
}

fn schema_component_properties(c: &mut Criterion) {
    let catalog = init_catalog();
    let instance = entity_instance();
    let components_path = property_path(&["minecraft:entity", "components"]);
    let nested_path = property_path(&[
        "minecraft:entity",
        "components",
        "minecraft:behavior.nearest_attackable_target",
    ]);

    // One-shot Instant before Criterion warms the shallow property records.
    let _ = measure_first_properties(&catalog, &components_path, &instance, "components");
    let _ = measure_first_properties(
        &catalog,
        &nested_path,
        &instance,
        "minecraft:behavior.nearest_attackable_target",
    );

    let mut group = c.benchmark_group("schema_component_properties");
    group.sample_size(20);
    group.warm_up_time(Duration::from_millis(300));
    group.measurement_time(Duration::from_secs(2));

    group.bench_function("properties/components", |b| {
        let schema = catalog
            .resolve_schema("entity", None)
            .expect("resolve entity schema");
        b.iter(|| {
            let properties = schema
                .properties(
                    black_box(&components_path),
                    Some(black_box(&instance)),
                    false,
                )
                .expect("list component properties");
            black_box(properties.len())
        })
    });

    group.bench_function("properties_shared/components", |b| {
        let schema = catalog
            .resolve_schema("entity", None)
            .expect("resolve entity schema");
        b.iter(|| {
            let properties = schema
                .properties_shared(
                    black_box(&components_path),
                    Some(black_box(&instance)),
                    false,
                )
                .expect("list shared component properties");
            black_box(properties.len())
        })
    });

    group.bench_function(
        "properties/minecraft:behavior.nearest_attackable_target",
        |b| {
            let schema = catalog
                .resolve_schema("entity", None)
                .expect("resolve entity schema");
            b.iter(|| {
                let properties = schema
                    .properties(black_box(&nested_path), Some(black_box(&instance)), false)
                    .expect("list nested component properties");
                black_box(properties.len())
            })
        },
    );

    group.bench_function(
        "properties_shared/minecraft:behavior.nearest_attackable_target",
        |b| {
            let schema = catalog
                .resolve_schema("entity", None)
                .expect("resolve entity schema");
            b.iter(|| {
                let properties = schema
                    .properties_shared(black_box(&nested_path), Some(black_box(&instance)), false)
                    .expect("list shared nested component properties");
                black_box(properties.len())
            })
        },
    );

    group.bench_function("root_properties/entity", |b| {
        b.iter(|| {
            let properties = catalog
                .root_properties(black_box("entity"))
                .expect("root entity properties");
            black_box(properties.len())
        })
    });

    group.finish();
}

criterion_group!(benches, schema_component_properties);
criterion_main!(benches);
