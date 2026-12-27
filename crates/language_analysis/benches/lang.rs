use criterion::{criterion_group, BatchSize, Criterion, Throughput};
use std::hint::black_box;
fn benchmarks(c: &mut Criterion) {
    let source = (0..4096)
        .map(|i| format!("tile.demo_{i}.name=Translation {i}=😀\t# translator\r\n"))
        .collect::<String>();
    let mut group = c.benchmark_group("lang");
    group.throughput(Throughput::Bytes(source.len() as u64));
    group.bench_function("parse_drop/4096", |b| {
        b.iter(|| black_box(salp_language_analysis::parse_lang(black_box(&source))))
    });
    group.bench_function("drop/4096", |b| {
        b.iter_batched(
            || salp_language_analysis::parse_lang(&source),
            drop,
            BatchSize::SmallInput,
        )
    });
    group.finish();

    // M3b: a value edit spliced into the previous parse vs a full parse.
    let mut group = c.benchmark_group("lang/edit");
    for lines in [100usize, 20_000] {
        let source: std::sync::Arc<str> = (0..lines)
            .map(|i| format!("tile.demo_{i}.name=Translation {i}\r\n"))
            .collect::<String>()
            .into();
        let document = salp_language_analysis::LangDocument::parse(std::sync::Arc::clone(&source));
        let at = source.find(&format!("Translation {}", lines / 2)).unwrap() + 3;
        let mut text = source.to_string();
        text.insert(at, 'x');
        let text: std::sync::Arc<str> = text.into();
        let change = salp_syntax::TextChange::between(&source, &text).unwrap();
        group.bench_function(format!("full/{lines}"), |b| {
            b.iter(|| {
                black_box(salp_language_analysis::LangDocument::parse(
                    std::sync::Arc::clone(&text),
                ))
            })
        });
        group.bench_function(format!("splice/{lines}"), |b| {
            b.iter(|| {
                black_box(
                    document
                        .reparse(std::sync::Arc::clone(&text), change)
                        .unwrap(),
                )
            })
        });
    }
    group.finish();
}
criterion_group!(benches, benchmarks);
#[path = "../../molang/benches/support/alloc.rs"]
mod alloc;
fn main() {
    if std::env::var_os("SALP_ALLOCATIONS").is_some() {
        let source = (0..4096)
            .map(|i| format!("tile.demo_{i}.name=Translation {i}=😀\t# translator\r\n"))
            .collect::<String>();
        alloc::measure("lang/4096", || {
            black_box(salp_language_analysis::parse_lang(&source));
        });
    } else {
        benches();
    }
}
