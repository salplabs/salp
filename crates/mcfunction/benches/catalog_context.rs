//! Default catalog construction used to filter and deep-copy the bundled catalog.
use std::hint::black_box;

use criterion::{criterion_group, criterion_main, Criterion};
use salp_mcfunction::{CommandCatalog, McfunctionLanguageService};
use salp_project_config::RequiresContext;

fn ensure_bedrock_data() {
    salp_bedrock_data::bedrock_data().expect("Bedrock data; run `cargo bedrock-data`");
}

fn benchmarks(c: &mut Criterion) {
    ensure_bedrock_data();
    let bundled = CommandCatalog::bundled().expect("catalog");
    let modern = RequiresContext::modern_default();
    let legacy = RequiresContext::with_target_version("1.19.0");
    let mut group = c.benchmark_group("catalog_context");
    group.bench_function("bundled_arc", |b| {
        b.iter(|| black_box(CommandCatalog::bundled().expect("catalog")));
    });
    group.bench_function("for_context_modern", |b| {
        b.iter(|| black_box(CommandCatalog::for_context(black_box(&modern)).expect("catalog")));
    });
    group.bench_function("for_context_1_19", |b| {
        b.iter(|| black_box(CommandCatalog::for_context(black_box(&legacy)).expect("catalog")));
    });
    group.bench_function("deep_clone", |b| {
        b.iter(|| black_box(black_box(bundled.as_ref()).clone()));
    });
    group.bench_function("service_default", |b| {
        b.iter(|| black_box(McfunctionLanguageService::default()));
    });
    group.finish();
}

criterion_group!(benches, benchmarks);
criterion_main!(benches);
