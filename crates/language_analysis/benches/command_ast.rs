//! Construction and retained projections of real structured command syntax.
use std::hint::black_box;
use std::sync::Arc;

use criterion::{criterion_group, criterion_main, BenchmarkId, Criterion, Throughput};
use salp_language_analysis::CommandDocument;

fn fixture(lines: usize) -> Arc<str> {
    (0..lines).map(|index| format!(
        "execute as @e[tag=\"😀\",scores={{mana=12..}}] at @s run tellraw @s {{\"rawtext\":[{{\"text\":\"hello {index}\"}}]}}\r\n"
    )).collect::<String>().into()
}

fn benchmarks(c: &mut Criterion) {
    let mut group = c.benchmark_group("command_ast");
    for lines in [1, 100, 1_000] {
        let source = fixture(lines);
        group.throughput(Throughput::Bytes(source.len() as u64));
        group.bench_with_input(
            BenchmarkId::new("parse-drop", lines),
            &source,
            |b, source| {
                b.iter(|| black_box(CommandDocument::parse(Arc::clone(black_box(source)))));
            },
        );
        group.bench_with_input(
            BenchmarkId::new("parse-project-drop", lines),
            &source,
            |b, source| {
                b.iter(|| {
                    let document = CommandDocument::parse(Arc::clone(black_box(source)));
                    black_box(document.arguments());
                    black_box(document.symbol_spans());
                    black_box(document.comment_blocks());
                    black_box(document.formatted());
                });
            },
        );
    }
    group.finish();

    // M3b: one edited line spliced into the previous syntax vs a full parse.
    let mut group = c.benchmark_group("command_ast/edit");
    for lines in [100, 10_000] {
        let source = fixture(lines);
        let document = CommandDocument::parse(Arc::clone(&source));
        let at = source.find(&format!("hello {}", lines / 2)).unwrap() + 2;
        let mut text = source.to_string();
        text.insert(at, 'x');
        let text: Arc<str> = text.into();
        let change = salp_syntax::TextChange::between(&source, &text).unwrap();
        group.bench_function(BenchmarkId::new("full", lines), |b| {
            b.iter(|| black_box(CommandDocument::parse(Arc::clone(&text))))
        });
        group.bench_function(BenchmarkId::new("splice", lines), |b| {
            b.iter(|| black_box(document.reparse(Arc::clone(&text), change).unwrap()))
        });
    }
    group.finish();
}

criterion_group!(benches, benchmarks);
criterion_main!(benches);
