//! Full-document vs range-windowed embedded JSON semantic-token merge.
//!
//! Range requests should parse only JSON arguments under the viewport rather
//! than every tellraw/titleraw argument in a large mcfunction.

use std::hint::black_box;
use std::sync::atomic::AtomicBool;
use std::sync::Arc;
use std::time::Duration;

use criterion::{criterion_group, criterion_main, BatchSize, Criterion, Throughput};
use salp_analysis::{run_semantic_tokens, Analysis};

fn many_tellraw_mcfunction(lines: usize) -> String {
    let mut source = String::with_capacity(lines * 64);
    for index in 0..lines {
        source.push_str(&format!(
            "tellraw @a {{\"rawtext\":[{{\"text\":\"line-{index}\"}}]}}\n"
        ));
    }
    source.push_str("say done\n");
    source
}

fn ensure_bedrock_data() {
    salp_bedrock_data::bedrock_data().expect("Bedrock data; run `cargo bedrock-data`");
}

fn embedded_json_semantic_range(c: &mut Criterion) {
    ensure_bedrock_data();

    const LINES: usize = 2_000;
    let source = many_tellraw_mcfunction(LINES);
    let uri = "file:///bench/many_tellraw.mcfunction";
    let mut analysis = Analysis::try_new().expect("analysis");
    analysis.open_document(uri.into(), "mcfunction".into(), 1, source.clone(), true);

    // Warm host analysis so both benches measure request work, not first open.
    let _ = analysis.semantic_token_data(uri, None);

    let viewport = ((1_000, 0), (1_020, 0));
    let full = analysis.semantic_token_data(uri, None);
    let ranged = analysis.semantic_token_data(uri, Some(viewport));
    assert!(!full.is_empty());
    assert!(!ranged.is_empty());
    assert!(ranged.len() < full.len());

    let mut group = c.benchmark_group("embedded_json_semantic_range");
    group.throughput(Throughput::Elements(LINES as u64));
    group.warm_up_time(Duration::from_secs(1));
    group.measurement_time(Duration::from_secs(5));

    group.bench_function("full_document_scan", |b| {
        b.iter_batched(
            || {
                analysis
                    .prepare_semantic_tokens(
                        uri,
                        "full".into(),
                        None,
                        Arc::new(AtomicBool::new(false)),
                    )
                    .expect("job")
            },
            |job| black_box(run_semantic_tokens(job)),
            BatchSize::SmallInput,
        )
    });

    group.bench_function("viewport_20_line_range", |b| {
        b.iter_batched(
            || {
                analysis
                    .prepare_semantic_tokens(
                        uri,
                        "range".into(),
                        Some(viewport),
                        Arc::new(AtomicBool::new(false)),
                    )
                    .expect("job")
            },
            |job| black_box(run_semantic_tokens(job)),
            BatchSize::SmallInput,
        )
    });

    group.finish();
}

/// A large entity file: keys, strings, numbers and Molang strings.
fn large_entity_json(components: usize) -> String {
    let mut source = String::from(
        "{\n  \"format_version\": \"1.20.0\",\n  \"minecraft:entity\": {\n    \"description\": {\n      \"identifier\": \"demo:bench\"\n    },\n    \"components\": {\n",
    );
    for index in 0..components {
        source.push_str(&format!(
            "      \"minecraft:component_{index}\": {{\"value\": {index}, \"name\": \"value_{index}\", \"enabled\": true}},\n"
        ));
    }
    source.push_str(
        "      \"minecraft:movement\": {\"value\": \"1 + query.is_on_ground\"}\n    }\n  }\n}\n",
    );
    source
}

/// Full-document tokens for a large JSON file, as an editor requests them.
fn json_semantic_full(c: &mut Criterion) {
    ensure_bedrock_data();
    const COMPONENTS: usize = 2_000;
    let uri = "file:///bench/BP/entities/large.json";
    let mut analysis = Analysis::try_new().expect("analysis");
    analysis.open_document(
        uri.into(),
        "json".into(),
        1,
        large_entity_json(COMPONENTS),
        true,
    );
    assert!(!analysis.semantic_token_data(uri, None).is_empty());

    let mut group = c.benchmark_group("json_semantic_tokens");
    group.throughput(Throughput::Elements(COMPONENTS as u64));
    group.warm_up_time(Duration::from_secs(1));
    group.measurement_time(Duration::from_secs(5));
    group.bench_function("full_document/2000-components", |b| {
        b.iter_batched(
            || {
                analysis
                    .prepare_semantic_tokens(
                        uri,
                        "full".into(),
                        None,
                        Arc::new(AtomicBool::new(false)),
                    )
                    .expect("job")
            },
            |job| black_box(run_semantic_tokens(job)),
            BatchSize::SmallInput,
        )
    });
    group.finish();
}

criterion_group!(benches, embedded_json_semantic_range, json_semantic_full);
criterion_main!(benches);
