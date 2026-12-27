//! Isolate particle texture hover / completion-documentation cost for large enums.
//!
//! Property documentation with `include_values: true` walks refs that re-emit the
//! same ~8,861 texture paths many times. Collection previously used `BTreeSet`,
//! so every duplicate paid tree rebalancing. The production path now uses
//! `HashSet` during collection and sorts once in `finish`.
//!
//! This bench measures that API against an `include_values: false` control, plus
//! a microbench of duplicated `BTreeSet` inserts vs `HashSet` unique-then-sort
//! on a 5× repeat of warmed terrainTexture displays.

use std::collections::{BTreeSet, HashSet};
use std::hint::black_box;

use criterion::{criterion_group, criterion_main, Criterion};
use salp_bedrock_catalog::{BedrockCatalog, BedrockCompletionTarget, BedrockResolvedSchema};
use salp_json::JsonPathSegment;
use serde_json::{json, Value};

fn path(properties: &[&str]) -> Vec<JsonPathSegment> {
    properties
        .iter()
        .map(|name| JsonPathSegment::Property((*name).into()))
        .collect()
}

fn particle_texture_instance() -> Value {
    // Same fixture as `schema_interactivity_probe` particle-texture-hover.
    json!({
        "format_version": "1.10.0",
        "particle_effect": {
            "description": {
                "identifier": "demo:particle",
                "basic_render_parameters": {
                    "texture": "textures/particle/particles",
                    "material": "particles_alpha"
                }
            },
            "components": {}
        }
    })
}

fn particle_texture_path() -> Vec<JsonPathSegment> {
    path(&["particle_effect", "description", "basic_render_parameters"])
}

fn init_catalog() -> BedrockCatalog {
    salp_bedrock_data::bedrock_data().expect("Bedrock data; run `cargo bedrock-data`");
    BedrockCatalog::bundled().expect("bundled catalog")
}

fn terrain_texture_displays(catalog: &BedrockCatalog) -> Vec<String> {
    let schema = catalog
        .resolve_schema("terrainTexture", None)
        .expect("terrainTexture schema");
    let path = path(&["texture_data", "demo:texture", "textures"]);
    let instance = json!({"texture_data":{"demo:texture":{"textures":"textures/"}}});
    let completion = schema
        .value_completions(&path, Some(&instance), "", usize::MAX)
        .expect("unlimited terrainTexture value completion");
    completion
        .options
        .into_iter()
        .map(|option| match option.value {
            Value::String(text) => text,
            other => other
                .as_str()
                .map(str::to_owned)
                .unwrap_or_else(|| serde_json::to_string(&other).unwrap_or_default()),
        })
        .collect()
}

fn completion_documentation(
    schema: &BedrockResolvedSchema<'_>,
    path: &[JsonPathSegment],
    instance: &Value,
    include_values: bool,
) {
    black_box(
        schema
            .completion_documentation(
                path,
                Some(instance),
                &BedrockCompletionTarget::Property {
                    name: "texture".into(),
                    include_values,
                },
            )
            .expect("completion documentation"),
    );
}

fn bench_schema_texture_hover(c: &mut Criterion) {
    let catalog = init_catalog();
    let path = particle_texture_path();
    let instance = particle_texture_instance();
    let schema = catalog
        .resolve_schema("particle", None)
        .expect("particle schema");

    // Warm the production API once before Criterion iterations.
    completion_documentation(&schema, &path, &instance, true);
    completion_documentation(&schema, &path, &instance, false);

    let mut group = c.benchmark_group("schema-texture-hover");
    group.bench_function("completion_documentation/include_values_true", |b| {
        b.iter(|| completion_documentation(&schema, &path, &instance, true));
    });
    group.bench_function("completion_documentation/include_values_false", |b| {
        b.iter(|| completion_documentation(&schema, &path, &instance, false));
    });
    group.finish();

    let displays = terrain_texture_displays(&catalog);
    assert!(
        !displays.is_empty(),
        "expected warmed unlimited terrainTexture displays"
    );
    // Document the large-enum scale this microbench isolates (~8,861 paths).
    eprintln!(
        "schema_texture_hover: warmed terrainTexture displays = {}",
        displays.len()
    );

    // Synthesize duplicate emission from refs that re-walk the same enum
    // (~5×8861 inserts for ~8861 uniques), matching the hover hot path.
    let duplicated: Vec<&str> = displays
        .iter()
        .map(String::as_str)
        .cycle()
        .take(displays.len() * 5)
        .collect();
    eprintln!(
        "schema_texture_hover: duplicated inserts = {} ({}×{})",
        duplicated.len(),
        5,
        displays.len()
    );

    let mut micro = c.benchmark_group("schema-texture-hover-valueset");
    micro.bench_function("btreeset_insert_duplicated", |b| {
        b.iter(|| {
            let mut set = BTreeSet::new();
            for display in &duplicated {
                set.insert((*display).to_owned());
            }
            black_box(set)
        });
    });
    micro.bench_function("hashset_unique_then_sort", |b| {
        b.iter(|| {
            let mut set = HashSet::new();
            for display in &duplicated {
                // Match CompletionDocumentationBuilder: allocate once per unique.
                if !set.contains(*display) {
                    set.insert((*display).to_owned());
                }
            }
            let mut values: Vec<_> = set.into_iter().collect();
            values.sort();
            black_box(values)
        });
    });
    micro.finish();
}

criterion_group!(benches, bench_schema_texture_hover);
criterion_main!(benches);
