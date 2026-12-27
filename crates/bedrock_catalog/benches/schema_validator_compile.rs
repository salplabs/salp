//! Isolate Bedrock schema validator compile cost vs warm cache hits.
//!
//! Instant one-shots at startup: first `entity` validate (property-reference
//! scan + compile) and first validate of a distinct key-set document (compile
//! miss after the shared scan). Criterion then measures warm `validate` hits.
use std::hint::black_box;
use std::sync::Arc;
use std::time::Instant;

use criterion::{criterion_group, criterion_main, Criterion};
use salp_bedrock_catalog::{BedrockCatalog, BedrockSchemaContext};
use salp_json::JsonDocument;
use serde_json::{json, Value};

fn small_entity() -> Value {
    json!({
        "format_version": "1.20.0",
        "minecraft:entity": {
            "description": {
                "identifier": "demo:small",
                "is_spawnable": true
            },
            "components": {
                "minecraft:movement": { "value": 0.25 }
            }
        }
    })
}

fn large_entity() -> Value {
    let mut groups = serde_json::Map::new();
    for index in 0..250 {
        groups.insert(
            format!("group_{index}"),
            json!({ "minecraft:scale": { "value": index as f64 } }),
        );
    }
    json!({
        "format_version": "1.20.0",
        "minecraft:entity": {
            "description": {
                "identifier": "demo:bench",
                "is_spawnable": true
            },
            "component_groups": groups,
            "components": {
                "minecraft:movement": { "value": 0.25 }
            }
        }
    })
}

fn init_catalog() -> BedrockCatalog {
    salp_bedrock_data::bedrock_data().expect("Bedrock data; run `cargo bedrock-data`");
    BedrockCatalog::bundled().expect("bundled catalog")
}

fn names(
    count: usize,
    valid: bool,
    union: bool,
) -> (salp_bedrock_catalog::InlineSchema, JsonDocument) {
    let ids = (0..1000)
        .map(|i| format!("minecraft:entity_{i:04}"))
        .collect::<Vec<_>>();
    let items = if union {
        json!({"anyOf":[{"enum":ids[..600]}, {"enum":ids[500..]}]})
    } else {
        json!({"enum":ids})
    };
    let schema = salp_bedrock_catalog::InlineSchema::new(json!({"items":items}));
    let written = (0..count)
        .map(|i| {
            if valid {
                ids[i].clone()
            } else {
                format!("minecraft:entty_{i:04}")
            }
        })
        .collect::<Vec<_>>();
    let doc = JsonDocument::parse(json!(written).to_string());
    assert_eq!(
        schema.validate(doc.root().unwrap()).len(),
        if valid { 0 } else { count }
    );
    (schema, doc)
}

fn schema_validator_compile(c: &mut Criterion) {
    let catalog = init_catalog();
    // Validation reads parsed documents; parsing stays outside the timings.
    let small = JsonDocument::parse(small_entity().to_string());
    let large = JsonDocument::parse(large_entity().to_string());
    let (small, large) = (small.root().unwrap(), large.root().unwrap());

    // One-shot Instant: first process validate includes the one-time
    // property-reference scan; a second document with a different key set is a
    // compile miss after that shared scan.
    let start = Instant::now();
    let small_findings = catalog
        .validate("entity", small)
        .expect("first small validate");
    let first_ms = start.elapsed().as_secs_f64() * 1_000.0;
    eprintln!(
        "instant/first-entity-validate: {first_ms:.3} ms ({} findings)",
        small_findings.len()
    );

    let start = Instant::now();
    let large_findings = catalog
        .validate("entity", large)
        .expect("first large validate");
    let miss_ms = start.elapsed().as_secs_f64() * 1_000.0;
    eprintln!(
        "instant/compile-miss-large-entity: {miss_ms:.3} ms ({} findings)",
        large_findings.len()
    );

    // Warm Criterion hits on the same catalog (validators already compiled).
    let mut group = c.benchmark_group("schema_validator");
    group.bench_function("validate/small-hit", |b| {
        b.iter(|| {
            black_box(
                catalog
                    .validate("entity", black_box(small))
                    .expect("small hit"),
            )
        })
    });
    group.bench_function("validate/large-hit", |b| {
        b.iter(|| {
            black_box(
                catalog
                    .validate("entity", black_box(large))
                    .expect("large hit"),
            )
        })
    });

    // Resolve-path warm: validation_context + resolve_schema, then validate.
    let context = catalog.validation_context(Arc::new(BedrockSchemaContext::default()));
    let resolved = catalog
        .resolve_schema("entity", Some(&context))
        .expect("resolve entity with default context");
    black_box(resolved.validate(small).expect("context small warm"));
    black_box(resolved.validate(large).expect("context large warm"));
    group.bench_function("validate/context-resolve/small-hit", |b| {
        b.iter(|| {
            let resolved = catalog
                .resolve_schema("entity", Some(&context))
                .expect("resolve");
            black_box(
                resolved
                    .validate(black_box(small))
                    .expect("context small hit"),
            )
        })
    });
    group.bench_function("validate/context-resolve/large-hit", |b| {
        b.iter(|| {
            let resolved = catalog
                .resolve_schema("entity", Some(&context))
                .expect("resolve");
            black_box(
                resolved
                    .validate(black_box(large))
                    .expect("context large hit"),
            )
        })
    });
    // Typing in one component group: each version differs from the last in
    // one value. A retained document lets the next skip what it passed.
    let edited = |scale: f64| {
        let mut entity = large_entity();
        entity["minecraft:entity"]["component_groups"]["group_7"]["minecraft:scale"]["value"] =
            json!(scale);
        entity.to_string()
    };
    let versions = [edited(1.5), edited(2.5)];
    let schema = catalog.resolve_schema("entity", None).expect("entity");
    let mut turn = 0;
    group.bench_function("validate/edit/large-retained", |b| {
        b.iter_batched(
            || {
                turn += 1;
                Arc::new(JsonDocument::parse(versions[turn % 2].as_str()))
            },
            |document| black_box(schema.validate_shared(&document).expect("edit")),
            criterion::BatchSize::SmallInput,
        )
    });
    group.bench_function("validate/edit/large-fresh", |b| {
        b.iter_batched(
            || {
                turn += 1;
                Arc::new(JsonDocument::parse(versions[turn % 2].as_str()))
            },
            |document| black_box(schema.validate(document.root().unwrap()).expect("edit")),
            criterion::BatchSize::SmallInput,
        )
    });
    // Every edit starts a new context; validators and resolved references
    // built for the previous one may not answer for it.
    group.bench_function("validate/new-context/large", |b| {
        b.iter(|| {
            let context = catalog.validation_context(Arc::new(BedrockSchemaContext::default()));
            let resolved = catalog
                .resolve_schema("entity", Some(&context))
                .expect("resolve");
            black_box(resolved.validate(black_box(large)).expect("new context"))
        })
    });
    for (case, count, valid, union) in [
        ("union", 40, false, true),
        ("single", 1, false, false),
        ("valid", 40, true, true),
    ] {
        let (schema, doc) = names(count, valid, union);
        group.bench_function(format!("validate/names/{case}"), |b| {
            b.iter(|| black_box(schema.validate(doc.root().unwrap())))
        });
    }
    group.finish();
}

criterion_group!(benches, schema_validator_compile);
criterion_main!(benches);
