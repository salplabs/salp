//! `salp-ignore` comments: what they cost a file without any, and matching a
//! file's findings against many of them.

use criterion::{criterion_group, criterion_main, BatchSize, Criterion, Throughput};
use salp_language_analysis::ignores;
use salp_syntax::{IgnorePass, Trivia};
use std::hint::black_box;

fn json(entries: usize, comment: &str) -> String {
    let entry = |index| {
        format!("  // {comment}\n  \"minecraft:entry_{index}\": {{ \"path\": \"a/b\", \"value\": {index} }},\n")
    };
    format!(
        "{{\n{}  \"end\": 0\n}}\n",
        (0..entries).map(entry).collect::<String>()
    )
}

fn benchmarks(c: &mut Criterion) {
    let plain = json(2_000, "sets the speed");
    let ignored = json(2_000, "salp-ignore a/b, a/*: set elsewhere");
    let mut group = c.benchmark_group("ignores");
    group.throughput(Throughput::Bytes(plain.len() as u64));

    group.bench_function("slash_comments/2000", |b| {
        b.iter(|| Trivia::slash_comments(black_box(&plain), b'"'))
    });
    group.bench_function("none/text", |b| {
        b.iter(|| ignores("a.json", black_box(&plain), None).is_none())
    });
    let trivia = Trivia::slash_comments(&plain, b'"');
    group.bench_function("none/trivia", |b| {
        b.iter(|| ignores("a.json", black_box(&plain), Some(&trivia)).is_none())
    });

    let trivia = Trivia::slash_comments(&ignored, b'"');
    group.throughput(Throughput::Bytes(ignored.len() as u64));
    group.bench_function("parse/2000", |b| {
        b.iter(|| ignores("a.json", black_box(&ignored), Some(&trivia)))
    });
    let starts: Vec<_> = ignored
        .match_indices("\"value\"")
        .map(|(at, _)| at)
        .collect();
    group.throughput(Throughput::Elements(starts.len() as u64));
    group.bench_function("silence/2000", |b| {
        b.iter_batched(
            || ignores("a.json", &ignored, Some(&trivia)).unwrap(),
            |mut found| {
                for start in &starts {
                    assert!(found.silence("a/b", Some(*start)));
                }
                assert!(found.unused(IgnorePass::Plugin, None).is_empty());
                found
            },
            BatchSize::SmallInput,
        )
    });
    group.finish();
}

criterion_group!(benches, benchmarks);
criterion_main!(benches);
