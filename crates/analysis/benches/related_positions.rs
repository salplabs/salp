//! Measure publication of related findings that share a source snapshot.
use criterion::{criterion_group, criterion_main, Criterion};
use salp_analysis::{Finding, FindingRelated};
use salp_text::LineIndex;
use std::{hint::black_box, sync::Arc};

fn bench_related(c: &mut Criterion) {
    let source: Arc<str> = Arc::from("export const value = computed(input)\n".repeat(13_000));
    let lines = LineIndex::new("x");
    let small_sources = [
        Arc::<str>::from("small source"),
        Arc::<str>::from("another source"),
    ];
    let small = Finding {
        related: small_sources
            .iter()
            .map(|source| FindingRelated {
                uri: "file:///project/small.ts".into(),
                source: Arc::clone(source).into(),
                range: 0..5,
                message: "related".into(),
            })
            .collect(),
        ..Default::default()
    };
    c.bench_function("publish_related/small_distinct_two", |b| {
        b.iter(|| black_box(small.to_lsp("x", black_box(&lines))))
    });
    for count in [1, 40] {
        let finding = Finding {
            related: (0..count)
                .map(|i| FindingRelated {
                    uri: "file:///project/related.ts".into(),
                    source: Arc::clone(&source).into(),
                    range: i * 10..i * 10 + 5,
                    message: "related".into(),
                })
                .collect(),
            ..Default::default()
        };
        c.bench_function(&format!("publish_related/{count}"), |b| {
            b.iter(|| black_box(finding.to_lsp("x", black_box(&lines))))
        });
    }
}
criterion_group!(benches, bench_related);
criterion_main!(benches);
