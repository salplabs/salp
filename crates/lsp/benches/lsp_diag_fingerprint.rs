//! Benchmark the closed-file publish-dedup check: a structural fingerprint of
//! the wire diagnostics versus hashing their JSON, both starting from findings.

use std::hash::{Hash, Hasher};
use std::hint::black_box;

use criterion::{criterion_group, criterion_main, BenchmarkId, Criterion, Throughput};
use salp_analysis::{findings_to_lsp, Finding, FindingContext, PublishDiagnostics};

fn sample_findings(source: &str, count: usize) -> Vec<Finding> {
    let step = source.len() / count;
    (0..count)
        .map(|index| Finding {
            rule: "demo".into(),
            message: format!("finding number {index} with a moderately long message"),
            range: index * step..index * step + 8,
            code: Some(format!("E{index}")),
            source: Some("salp".into()),
            context: FindingContext {
                pointer: Some("/components/x".into()),
                path: Some("BP/entities/demo.json".into()),
                ..Default::default()
            },
            ..Default::default()
        })
        .collect()
}

/// The JSON-stringify fingerprint the structural one replaced.
fn json_fingerprint(source: &str, findings: &[Finding]) -> u64 {
    let mut hasher = std::collections::hash_map::DefaultHasher::new();
    serde_json::to_string(&findings_to_lsp(source, findings))
        .unwrap_or_default()
        .hash(&mut hasher);
    hasher.finish()
}

fn benchmark_diag_fingerprint(c: &mut Criterion) {
    let mut group = c.benchmark_group("lsp-diag-fingerprint");
    let source = (0..1_000)
        .map(|line| format!("  \"key_{line}\": {line},\n"))
        .collect::<String>();
    for count in [10usize, 100, 1_000] {
        let findings = sample_findings(&source, count);
        group.throughput(Throughput::Elements(count as u64));
        group.bench_with_input(
            BenchmarkId::new("json-stringify", count),
            &findings,
            |b, findings| b.iter(|| black_box(json_fingerprint(&source, findings))),
        );
        group.bench_with_input(
            BenchmarkId::new("structural", count),
            &findings,
            |b, findings| {
                b.iter(|| black_box(PublishDiagnostics::new(&source, findings).fingerprint()))
            },
        );
    }
    group.finish();
}

criterion_group!(benches, benchmark_diag_fingerprint);
criterion_main!(benches);
