//! LSP seed-from-source-snapshot micro-benchmark.

use criterion::{criterion_group, criterion_main, Criterion};
use salp_fs::PathKey;
use salp_lsp::WorkspaceSnapshot;
use salp_workspace::{SourceContent, SourceSnapshot};

fn bench_lsp_seed(c: &mut Criterion) {
    let sources = (0..1_000)
        .map(|index| {
            (
                PathKey::new(format!("BP/entities/e-{index}.json")),
                SourceContent::from(format!(
                    r#"{{"minecraft:entity":{{"description":{{"identifier":"demo:e{index}"}}}}}}"#
                )),
            )
        })
        .collect::<std::collections::BTreeMap<_, _>>();
    let snapshot = SourceSnapshot::from_sorted(1, sources.into_iter());
    c.bench_function("lsp_workspace_from_source_snapshot_1k", |b| {
        b.iter(|| {
            let seeded = WorkspaceSnapshot::from_source_snapshot(
                "file:///workspace",
                r#"{"name":"bench","packs":{"behaviorPack":"BP"}}"#,
                &snapshot,
            );
            std::hint::black_box(seeded.files.len());
            std::hint::black_box(seeded.revision);
        });
    });
}

criterion_group!(benches, bench_lsp_seed);
criterion_main!(benches);
