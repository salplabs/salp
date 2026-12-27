use std::collections::BTreeMap;

use criterion::{criterion_group, criterion_main, BenchmarkId, Criterion};
use salp_fs::PathKey;
use salp_project::queries::SourceCapture;
use salp_workspace::{ProjectChange, SourceContent};

fn source_capture(c: &mut Criterion) {
    let mut group = c.benchmark_group("source-capture");
    for size in [250, 1_000, 10_000] {
        let mut sources: BTreeMap<_, _> = (0..size)
            .map(|i| {
                (
                    PathKey::new(format!("BP/{i}.json")),
                    SourceContent::from("x".repeat(1024)),
                )
            })
            .collect();
        let first = PathKey::new("BP/0.json");
        let mut full = SourceCapture::new();
        full.set_disk_sources(sources.clone());
        group.bench_with_input(BenchmarkId::new("full-sync", size), &size, |b, _| {
            let mut version = 0;
            b.iter(|| {
                version += 1;
                sources.insert(first.clone(), version.to_string().into());
                full.set_disk_sources(sources.clone());
            });
        });
        let mut delta = SourceCapture::new();
        delta.set_disk_sources(sources.clone());
        group.bench_with_input(BenchmarkId::new("delta", size), &size, |b, _| {
            let mut version = 0;
            b.iter(|| {
                version += 1;
                delta.apply_source_changes([ProjectChange::Upsert {
                    path: "BP/0.json".into(),
                    source: version.to_string().into(),
                }]);
            });
        });
    }
    group.finish();
}

criterion_group!(benches, source_capture);
criterion_main!(benches);
