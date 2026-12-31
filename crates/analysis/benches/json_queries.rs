//! The database's shared JSON parse against a direct `salp_json` parse: cold,
//! asked again, and after an edit.
//!
//! Only the parse and its diagnostics are compared, without the diagnostic
//! scheduler's debounce, worker queue and schema validation.

use std::hint::black_box;

use criterion::{criterion_group, criterion_main, BatchSize, Criterion, Throughput};
use salp_analysis::queries::{json_diagnostics, json_index, json_parse, SalpDatabase, SourceFile};
use salp_json::JsonSourceIndex;

fn large_entity_json() -> String {
    let mut source = String::from("{\n  \"format_version\": \"1.20.0\",\n");
    source.push_str("  \"minecraft:entity\": {\n    \"description\": {\n      \"identifier\": \"demo:bench\"\n    },\n    \"components\": {\n");
    for index in 0..2_000 {
        source.push_str(&format!(
            "      \"minecraft:component_{index}\": {{\"value\": {index}}},\n"
        ));
    }
    source.push_str(
        "      \"minecraft:movement\": {\"value\": \"1 + query.is_on_ground\"}\n    }\n  }\n}\n",
    );
    source
}

fn direct_syntax_diagnostics(path: &str, content: &str) -> usize {
    let _ = path;
    let (document, tokens) = salp_json::JsonDocument::parse_with_tokens(content);
    let _index = JsonSourceIndex::from_tokens_with_source(content, tokens);
    usize::from(!document.is_strict())
}

fn json_query_latency(c: &mut Criterion) {
    let source = large_entity_json();
    let bytes = source.len() as u64;
    let path = "BP/entities/demo.json";

    let mut group = c.benchmark_group("salp_analysis_json_diagnostics");
    group.throughput(Throughput::Bytes(bytes));

    group.bench_function("direct_parse_index", |b| {
        b.iter(|| black_box(direct_syntax_diagnostics(path, black_box(source.as_str()))));
    });

    group.bench_function("cold", |b| {
        b.iter_batched(
            || {
                let mut db = SalpDatabase::default();
                let file = SourceFile::new(db.write(), path.into(), source.clone().into(), false);
                (db, file)
            },
            |(db, file)| {
                let parse = json_parse(&db, file);
                let index = json_index(&db, file);
                let diags = json_diagnostics(&db, file);
                black_box((parse.syntax_ok, index.token_count, diags.len()))
            },
            BatchSize::SmallInput,
        );
    });

    group.bench_function("warm", |b| {
        let mut db = SalpDatabase::default();
        let file = SourceFile::new(db.write(), path.into(), source.clone().into(), false);
        let _ = json_diagnostics(&db, file);
        b.iter(|| {
            let parse = json_parse(&db, file);
            let index = json_index(&db, file);
            let diags = json_diagnostics(&db, file);
            black_box((parse.syntax_ok, index.token_count, diags.len()))
        });
    });

    group.bench_function("after_edit", |b| {
        b.iter_batched(
            || {
                let mut db = SalpDatabase::default();
                let file = SourceFile::new(db.write(), path.into(), source.clone().into(), false);
                let _ = json_diagnostics(&db, file);
                // Flip one digit.
                let mut edited = source.clone();
                if let Some(ch) = edited.find('0') {
                    edited.replace_range(ch..ch + 1, "1");
                }
                file.set_revision(db.write(), edited.into());
                (db, file)
            },
            |(db, file)| {
                let diags = json_diagnostics(&db, file);
                black_box(diags.len())
            },
            BatchSize::SmallInput,
        );
    });

    group.finish();
}

criterion_group!(benches, json_query_latency);
criterion_main!(benches);
