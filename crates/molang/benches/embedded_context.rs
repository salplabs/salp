//! Retained embedded-Molang requests: setup and parsing stay outside timings.
//! Save a comparison with `-- --save-baseline before`, then use `-- --baseline before`
//! on `cargo bench --locked -p salp_molang --bench embedded_context`.
use std::{hint::black_box, sync::Arc, time::Duration};

use criterion::{criterion_group, criterion_main, BenchmarkId, Criterion};
use salp_molang::{
    parse, scan_jsonc_strings, MolangContext, MolangLanguageService, MolangSource,
    ParsedEmbeddedMolang,
};

fn embedded(
    expression: &str,
    padding: usize,
    context: Arc<MolangContext>,
) -> (String, ParsedEmbeddedMolang) {
    let source = format!(
        "{}{{\"expression\":{}}}",
        "// unrelated host content\n".repeat(padding),
        serde_json::to_string(expression).unwrap()
    );
    let embedded = scan_jsonc_strings(&source, &["/expression".into()]).remove(0);
    let parsed = parse(&embedded.decoded);
    (
        source,
        ParsedEmbeddedMolang {
            embedded,
            parsed: parsed.into(),
            context,
        },
    )
}

fn multiline(count: usize, joined: bool) -> (String, ParsedEmbeddedMolang) {
    let mut fragments = vec!["v.x = q.life_time;"; count];
    fragments.push("q.any_tag('demo:tag')");
    let (source, embedded) = if joined {
        let source = serde_json::json!({"scripts": fragments}).to_string();
        let embedded = salp_molang::EmbeddedMolang::join_arrays(scan_jsonc_strings(
            &source,
            &["/scripts/*".into()],
        ))
        .remove(0);
        (source, embedded)
    } else {
        let source = serde_json::json!({"expression": fragments.join("\n")}).to_string();
        let embedded = scan_jsonc_strings(&source, &["/expression".into()]).remove(0);
        (source, embedded)
    };
    let parsed = parse(&embedded.decoded);
    assert!(!parsed.has_errors());
    (
        source,
        ParsedEmbeddedMolang {
            embedded,
            parsed: parsed.into(),
            context: Arc::default(),
        },
    )
}

fn benchmarks(c: &mut Criterion) {
    let service = MolangLanguageService::default();
    let restricted = Arc::new(
        serde_json::from_value::<MolangContext>(serde_json::json!({
            "queries": {"allow": ["query.any_tag", "query.all_tags"]},
            "capabilities": ["tag-predicate"]
        }))
        .unwrap(),
    );
    let actor = Arc::new(
        serde_json::from_value::<MolangContext>(serde_json::json!({
            "capabilities": ["actor", "client", "server"]
        }))
        .unwrap(),
    );
    let mut group = c.benchmark_group("embedded_context");
    for (label, context) in [
        ("unknown", Arc::default()),
        ("tag_predicate", restricted),
        ("actor", actor),
    ] {
        for (prefix, expression) in [("empty", ""), ("query", "q.")] {
            let (_, entry) = embedded(expression, 0, Arc::clone(&context));
            let offset = entry.embedded.source_span.end;
            for documentation in [false, true] {
                group.bench_function(
                    format!("symbols/{label}/{prefix}/docs_{documentation}"),
                    |b| {
                        b.iter(|| {
                            service.embedded_completions_parsed_at_offset(
                                black_box(&entry),
                                offset,
                                documentation,
                            )
                        })
                    },
                );
            }
        }
        let (source, entry) = embedded(
            "q.life_time + math.sin(q.life_time * 2) + variable.x",
            0,
            context,
        );
        let entries = (0..128).map(|_| entry.clone()).collect::<Vec<_>>();
        group.bench_function(format!("diagnostics_128/{label}"), |b| {
            b.iter(|| {
                service.document_findings(MolangSource::JsoncParsed {
                    source: black_box(&source),
                    entries: black_box(&entries),
                })
            })
        });
    }
    for count in [0, 128, 1024] {
        let expression = format!("{}q.any_tag('", "v.x = math.sin(1); ".repeat(count));
        let (_, entry) = embedded(&expression, 0, Arc::default());
        let offset = entry.embedded.source_span.end;
        assert!(service
            .embedded_argument_at_offset(&entry, offset)
            .is_some());
        group.bench_with_input(
            BenchmarkId::new("argument_discovery", count),
            &entry,
            |b, entry| b.iter(|| service.embedded_argument_at_offset(black_box(entry), offset)),
        );
    }
    for padding in [0, 1000, 10000] {
        let (source, entry) = embedded("q.any_tag('", padding, Arc::default());
        let argument = service
            .embedded_argument_at_offset(&entry, entry.embedded.source_span.end)
            .unwrap();
        let lines = salp_text::LineIndex::new(&source);
        let values = (0..128)
            .map(|i| format!("demo:tag_{i}"))
            .collect::<Vec<_>>();
        group.bench_function(format!("argument_edits/host_lines_{padding}"), |b| {
            b.iter(|| {
                argument.embedded_items(
                    values.clone(),
                    black_box(&entry),
                    black_box(&source),
                    black_box(&lines),
                )
            })
        });
    }
    group.finish();
    let mut group = c.benchmark_group("multiline_context");
    for count in [16, 256, 2048] {
        for (label, joined) in [("string", false), ("array", true)] {
            let (source, entry) = multiline(count, joined);
            let offset = source.find("demo:tag").unwrap() + 4;
            assert!(service
                .embedded_argument_at_offset(&entry, offset)
                .is_some());
            let entries = [entry];
            let lines = salp_text::LineIndex::new(&source);
            assert!(!service
                .document_semantic_tokens_for_entries(&source, &lines, &entries, None)
                .data
                .is_empty());
            group.bench_function(format!("semantic_tokens/{label}/{count}"), |b| {
                b.iter(|| {
                    service.document_semantic_tokens_for_entries(
                        black_box(&source),
                        &lines,
                        black_box(&entries),
                        None,
                    )
                })
            });
            group.bench_function(format!("argument_discovery/{label}/{count}"), |b| {
                b.iter(|| service.embedded_argument_at_offset(black_box(&entries[0]), offset))
            });
        }
    }
    group.finish();
}

criterion_group! {
    name = benches;
    config = Criterion::default().sample_size(20).warm_up_time(Duration::from_millis(300)).measurement_time(Duration::from_millis(500));
    targets = benchmarks
}
criterion_main!(benches);
