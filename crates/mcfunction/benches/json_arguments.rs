//! Embedded JSON discovery used to restart argument resolution at every token.
use std::hint::black_box;
use std::ops::Range;

use criterion::{criterion_group, criterion_main, Criterion};
use salp_mcfunction::{
    next_completion_arguments, ArgumentType, CommandCatalog, CommandDocument, EmptySchemaProvider,
    McfunctionLanguageService,
};

fn ensure_bedrock_data() {
    salp_bedrock_data::bedrock_data().expect("Bedrock data; run `cargo bedrock-data`");
}

fn repeated(line: &str, lines: usize) -> String {
    let mut source = String::new();
    for _ in 0..lines {
        source.push_str(line);
        source.push('\n');
    }
    source
}

fn prefix_json_ranges(index: &CommandDocument, catalog: &CommandCatalog) -> Vec<Range<usize>> {
    let mut ranges = Vec::new();
    for line in index.lines() {
        let base = line.byte_range.start + line.trimmed_start;
        let mut path = Vec::new();
        let tokens = index.tokens(line);
        for token in &tokens {
            path.push("");
            let arguments = next_completion_arguments(&path, catalog, &EmptySchemaProvider);
            if arguments
                .iter()
                .any(|argument| argument.argument_type() == ArgumentType::JsonData)
            {
                ranges.push(base + token.start..base + token.end);
            }
            path.pop();
            path.push(token.word);
        }
    }
    ranges
}

fn benchmarks(c: &mut Criterion) {
    ensure_bedrock_data();
    let tellraw = repeated(
        r#"execute as @s at @s run execute as @s at @s run execute as @s at @s run tellraw @s {"rawtext":[{"text":"hello"}]}"#,
        1_000,
    );
    let plain = repeated(
        "execute as @s at @s run execute as @s at @s run execute as @s at @s run say hello",
        1_000,
    );
    let service = McfunctionLanguageService::default();
    let catalog = CommandCatalog::bundled().expect("catalog");
    let tellraw_index = CommandDocument::new(&tellraw);
    let plain_index = CommandDocument::new(&plain);
    let traced = service.embedded_json_arguments(&tellraw, &tellraw_index);
    let replayed = prefix_json_ranges(&tellraw_index, &catalog);
    assert_eq!(traced.len(), replayed.len());
    for (traced, replayed) in traced.iter().zip(&replayed) {
        assert_eq!(traced.range, *replayed);
    }
    assert!(service
        .embedded_json_arguments(&plain, &plain_index)
        .is_empty());

    let mut group = c.benchmark_group("json_arguments");
    group.bench_function("prefix_replay_tellraw_1000", |b| {
        b.iter(|| {
            black_box(prefix_json_ranges(
                black_box(&tellraw_index),
                black_box(&catalog),
            ))
        });
    });
    group.bench_function("traced_tellraw_1000", |b| {
        b.iter(|| {
            black_box(
                service.embedded_json_arguments(black_box(&tellraw), black_box(&tellraw_index)),
            )
        });
    });
    group.bench_function("prefix_replay_plain_1000", |b| {
        b.iter(|| {
            black_box(prefix_json_ranges(
                black_box(&plain_index),
                black_box(&catalog),
            ))
        });
    });
    group.bench_function("traced_plain_1000", |b| {
        b.iter(|| {
            black_box(service.embedded_json_arguments(black_box(&plain), black_box(&plain_index)))
        });
    });
    group.finish();
}

criterion_group!(benches, benchmarks);
criterion_main!(benches);
