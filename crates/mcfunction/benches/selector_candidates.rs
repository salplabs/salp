//! Selector-base checks used to clone every completion value.
use std::hint::black_box;

use criterion::{criterion_group, criterion_main, Criterion};
use salp_mcfunction::{CommandCatalog, EmptySchemaProvider, McfunctionLanguageService};

fn execute_lines(lines: usize) -> String {
    let mut source = String::new();
    for _ in 0..lines {
        source.push_str(
            "execute as @s at @s run execute as @s at @s run execute as @s at @s run say hello\n",
        );
    }
    source
}

fn cloned_base_known(catalog: &CommandCatalog, base: &str) -> bool {
    catalog.selector_completions.iter().any(|completion| {
        completion
            .candidate_values()
            .iter()
            .any(|value| value == base)
    })
}

fn ensure_bedrock_data() {
    salp_bedrock_data::bedrock_data().expect("Bedrock data; run `cargo bedrock-data`");
}

fn benchmarks(c: &mut Criterion) {
    ensure_bedrock_data();
    let catalog = CommandCatalog::bundled().expect("catalog");
    let mut group = c.benchmark_group("selector_base");
    group.bench_function("clone_values", |b| {
        b.iter(|| black_box(cloned_base_known(black_box(&catalog), black_box("@s"))));
    });
    group.bench_function("borrowed_contains", |b| {
        b.iter(|| {
            black_box(
                catalog
                    .selector_completions
                    .iter()
                    .any(|completion| completion.contains_candidate(black_box("@s"))),
            )
        });
    });
    group.finish();

    let source = execute_lines(1_000);
    let service = McfunctionLanguageService::default();
    let index = salp_mcfunction::CommandDocument::new(&source);
    c.bench_function("validate_execute_1000", |b| {
        b.iter(|| {
            black_box(service.findings_with_index(black_box(&index), &EmptySchemaProvider));
        });
    });
}

criterion_group!(benches, benchmarks);
criterion_main!(benches);
