use std::hint::black_box;

use criterion::{criterion_group, criterion_main, BatchSize, Criterion};
use salp_analysis::Analysis;

const URI: &str = "file:///bench.molang";

fn open(source: &str) -> Analysis {
    let mut analysis = Analysis::try_new().unwrap();
    analysis.open_document(URI.into(), "molang".into(), 1, source.into(), true);
    analysis
}
fn features(analysis: &Analysis) {
    black_box(analysis.findings_at(URI, None));
    black_box(analysis.semantic_token_data(URI, None));
}
fn benchmarks(c: &mut Criterion) {
    let source = "variable.x=math.sin(query.life_time)+1;".repeat(128);
    let mut group = c.benchmark_group("Molang queries");
    group.bench_function("cold", |b| {
        b.iter_batched(
            || open(&source),
            |analysis| {
                features(&analysis);
                analysis
            },
            BatchSize::SmallInput,
        )
    });
    let mut analysis = open(&source);
    features(&analysis);
    group.bench_function("warm", |b| b.iter(|| features(&analysis)));
    let edited = format!("{source}variable.y=2;");
    let mut alternate = false;
    let mut version = 1;
    group.bench_function("edit", |b| {
        b.iter(|| {
            alternate = !alternate;
            version += 1;
            let text = if alternate { &edited } else { &source };
            analysis.open_document(URI.into(), "molang".into(), version, text.clone(), true);
            features(&analysis)
        })
    });
    group.finish();
}
criterion_group!(benches, benchmarks);
criterion_main!(benches);
