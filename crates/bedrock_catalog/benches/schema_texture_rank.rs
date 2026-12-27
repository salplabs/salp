//! Criterion harness for warm terrainTexture value-completion ranking.
//!
//! Times the production `value_completions` path and microbenches the old
//! HashMap + `json_value_key` ranking against a unique-by-display Vec path.

use std::collections::{HashMap, HashSet};
use std::hint::black_box;

use criterion::{criterion_group, criterion_main, BenchmarkId, Criterion, Throughput};
use salp_bedrock_catalog::BedrockCatalog;
use salp_json::{fuzzy_completion_score, JsonPathSegment};
use serde_json::{json, Value};

fn texture_path() -> Vec<JsonPathSegment> {
    ["texture_data", "demo:texture", "textures"]
        .into_iter()
        .map(|name| JsonPathSegment::Property(name.into()))
        .collect()
}

fn texture_instance() -> Value {
    json!({"texture_data":{"demo:texture":{"textures":"textures/"}}})
}

fn warm_catalog() -> BedrockCatalog {
    salp_bedrock_data::bedrock_data().expect("Bedrock data; run `cargo bedrock-data`");
    BedrockCatalog::bundled().expect("bundled catalog")
}

fn value_completions(
    catalog: &BedrockCatalog,
    prefix: &str,
    limit: usize,
) -> salp_bedrock_catalog::BedrockValueCompletion {
    let path = texture_path();
    let instance = texture_instance();
    catalog
        .resolve_schema("terrainTexture", None)
        .expect("terrainTexture schema")
        .value_completions(&path, Some(&instance), prefix, limit)
        .expect("value completions")
}

fn option_displays(catalog: &BedrockCatalog) -> Vec<String> {
    value_completions(catalog, "", usize::MAX)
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

/// Copy of the pre-fix ranking: HashMap keyed by freshly allocated
/// `json_value_key`-shaped strings (bench-local; not product code).
fn rank_by_owned_json_key(displays: &[String], prefix: &str, limit: usize) -> Vec<(i32, usize)> {
    let mut ranked: HashMap<String, (i32, usize)> = HashMap::new();
    for (index, display) in displays.iter().enumerate() {
        let Some(score) = fuzzy_completion_score(display, prefix) else {
            continue;
        };
        let value_key = format!("string:{}", serde_json::to_string(display).unwrap());
        if let Some(stored) = ranked.get_mut(&value_key) {
            stored.0 = stored.0.max(score);
            continue;
        }
        ranked.insert(value_key, (score, index));
    }
    let mut ranked: Vec<(i32, usize)> = ranked.into_values().collect();
    let compare = |left: &(i32, usize), right: &(i32, usize)| {
        right
            .0
            .cmp(&left.0)
            .then_with(|| displays[left.1].cmp(&displays[right.1]))
            .then_with(|| left.1.cmp(&right.1))
    };
    if ranked.len() > limit {
        ranked.select_nth_unstable_by(limit, compare);
        ranked.truncate(limit);
    }
    ranked.sort_unstable_by(compare);
    ranked
}

/// Unique-by-display ranking for an empty prefix.
fn rank_unique_vec(displays: &[String], limit: usize) -> Vec<(i32, usize)> {
    let mut seen: HashSet<&str> = HashSet::with_capacity(displays.len());
    let mut unique: Vec<(usize, &str)> = Vec::with_capacity(displays.len());
    for (index, display) in displays.iter().enumerate() {
        if !seen.insert(display.as_str()) {
            continue;
        }
        unique.push((index, display.as_str()));
    }

    unique.sort_unstable_by(|left, right| left.1.cmp(right.1));
    unique.truncate(limit);
    unique.into_iter().map(|(index, _)| (-100, index)).collect()
}

fn schema_texture_rank(c: &mut Criterion) {
    let catalog = warm_catalog();
    let path = texture_path();
    let instance = texture_instance();

    // Warm production APIs once before Criterion iters (metadata cache + path tables).
    for (prefix, limit) in [
        ("", 512usize),
        ("textures/", 512),
        ("textures/blocks/stone", 512),
        ("", usize::MAX),
    ] {
        black_box(value_completions(&catalog, prefix, limit));
    }

    let displays = option_displays(&catalog);
    let option_count = displays.len() as u64;
    assert!(
        option_count > 1_000,
        "expected thousands of texture paths, got {option_count}"
    );
    black_box(rank_by_owned_json_key(&displays, "", 512));
    black_box(rank_unique_vec(&displays, 512));

    let mut api_group = c.benchmark_group("schema_texture_rank");
    api_group.throughput(Throughput::Elements(option_count));

    for (name, prefix, limit) in [
        ("empty_512", "", 512usize),
        ("textures_512", "textures/", 512),
        ("stone_512", "textures/blocks/stone", 512),
        ("empty_unlimited", "", usize::MAX),
    ] {
        api_group.bench_function(BenchmarkId::new("value_completions", name), |b| {
            b.iter(|| {
                let result = catalog
                    .resolve_schema("terrainTexture", None)
                    .expect("terrainTexture schema")
                    .value_completions(
                        black_box(&path),
                        Some(black_box(&instance)),
                        black_box(prefix),
                        black_box(limit),
                    )
                    .expect("value completions");
                black_box(result);
            })
        });
    }
    api_group.finish();

    let mut strategy_group = c.benchmark_group("schema_texture_rank_strategy");
    strategy_group.throughput(Throughput::Elements(option_count));
    strategy_group.bench_function("hashmap_json_value_key", |b| {
        b.iter(|| black_box(rank_by_owned_json_key(black_box(&displays), "", 512)))
    });
    strategy_group.bench_function("unique_vec", |b| {
        b.iter(|| black_box(rank_unique_vec(black_box(&displays), 512)))
    });
    strategy_group.finish();
}

criterion_group!(benches, schema_texture_rank);
criterion_main!(benches);
