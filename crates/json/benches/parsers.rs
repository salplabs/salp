#[path = "../tests/support/corpus.rs"]
mod corpus;
use corpus::corpus;
use std::hint::black_box;

use criterion::{criterion_group, criterion_main, Criterion, Throughput};
use salp_json::{
    json_pointer_range, json_pointer_range_with_tokens, transformer, JsonDocument, JsonSource,
    JsonSourceIndex, PointerAutomaton, PointerNfa,
};
use serde_json::Value;

fn sample_jsonc() -> String {
    include_str!("samples/lantern_moth.jsonc").to_owned()
}

fn strict_json_sample() -> &'static str {
    r#"{"format_version":2,"header":{"name":"Bench","description":"Bench pack","uuid":"5f3f90fb-4e9c-4fca-9bf8-df00ef6e0ef0","version":[1,0,0],"min_engine_version":[1,20,0]},"modules":[{"type":"data","uuid":"91b7da0d-8114-47d5-a293-8dc0d6f9ebdc","version":[1,0,0]}]}"#
}

/// Statements above a file as projects write them: bare, with arguments, with
/// options, and below a line of prose.
fn statement_benches(c: &mut Criterion) {
    let mut source = String::from("/**\n * The moths of every biome.\n");
    for biome in ["swamp", "taiga", "desert", "jungle"] {
        source.push_str(&format!(
            " * @import('./{biome}/base.json', \"./{biome}/night.json\")\n * @loop<count=4, as={biome}, glow=true>(1, 2.5)\n * @components\n"
        ));
    }
    source.push_str(" */\n{}\n");
    let mut group = c.benchmark_group("transformer_statements");
    group.throughput(Throughput::Bytes(source.len() as u64));
    group.bench_function("parse", |b| {
        b.iter(|| transformer::parse_top_level_comment(black_box(&source)).unwrap())
    });
    group.finish();
}

fn large_entity_jsonc() -> String {
    let mut source = String::from("{\n  \"format_version\": \"1.20.0\",\n");
    source.push_str("  // synthetic nested entity\n");
    source.push_str("  \"minecraft:entity\": {\n    \"description\": {\n      \"identifier\": \"demo:bench\",\n      \"is_spawnable\": true\n    },\n    \"component_groups\": {\n");
    for index in 0..250 {
        let comma = if index == 249 { "" } else { "," };
        source.push_str(&format!(
            "      \"group_{index}\": {{\n        \"minecraft:scale\": {{ \"value\": {index}.0 }}\n      }}{comma}\n"
        ));
    }
    source.push_str(
        "    },\n    \"components\": {\n      \"minecraft:movement\": { \"value\": 0.25 }\n    }\n  }\n}\n",
    );
    source
}

fn incomplete_large_entity_jsonc() -> String {
    let mut source = large_entity_jsonc();
    source.truncate(source.len().saturating_sub(80));
    source
}

fn jsonsource_benches(c: &mut Criterion) {
    let source = large_entity_jsonc();
    let invalid = incomplete_large_entity_jsonc();
    let mut group = c.benchmark_group("JsonSource");
    group.throughput(Throughput::Bytes(source.len() as u64));
    group.bench_function("new/large-entity", |b| {
        b.iter(|| {
            let doc = JsonSource::new(black_box(&source));
            black_box(doc);
        })
    });
    group.throughput(Throughput::Bytes(invalid.len() as u64));
    group.bench_function("new/large-entity-incomplete", |b| {
        b.iter(|| {
            let doc = JsonSource::new(black_box(&invalid));
            black_box(doc);
        })
    });
    group.finish();
}

fn source_analysis_benches(c: &mut Criterion) {
    let source = large_entity_jsonc();
    let doc = JsonSource::new(&source);
    let index = JsonSourceIndex::scan(&source);
    let offset = source.rfind("\"minecraft:movement\"").unwrap();
    let value_offset = source.rfind("0.25").unwrap();
    let pointer = "/minecraft:entity/components/minecraft:movement";
    let document = JsonDocument::parse(source.as_str());
    let mut group = c.benchmark_group("source_analysis");
    group.throughput(Throughput::Bytes(source.len() as u64));
    group.bench_function("path_at/large-entity", |b| {
        b.iter(|| {
            let path = doc.path_at(black_box(offset));
            black_box(path);
        })
    });
    group.bench_function("json_pointer_range/large-entity", |b| {
        b.iter(|| {
            let range = json_pointer_range(black_box(&source), black_box(pointer)).unwrap();
            black_box(range);
        })
    });
    group.bench_function("json_pointer_range_with_tokens/large-entity", |b| {
        b.iter(|| {
            let range =
                json_pointer_range_with_tokens(black_box(&source), black_box(&doc.tokens), pointer)
                    .unwrap();
            black_box(range);
        })
    });
    group.bench_function("JsonDocument/pointer_range/large-entity", |b| {
        b.iter(|| {
            let range = document.pointer_range(black_box(pointer)).unwrap();
            black_box(range);
        })
    });
    group.bench_function("JsonSourceIndex/scan/large-entity", |b| {
        b.iter(|| {
            let index = JsonSourceIndex::scan(black_box(&source));
            black_box(index);
        })
    });
    group.bench_function("JsonSourceIndex/path_at_offset/large-entity", |b| {
        b.iter(|| {
            let path = index.path_at_offset(black_box(&source), black_box(offset));
            black_box(path);
        })
    });
    group.bench_function("JsonSourceIndex/object_keys_at_offset/large-entity", |b| {
        b.iter(|| {
            let keys = index.object_keys_at_offset(black_box(&source), black_box(offset));
            black_box(keys);
        })
    });
    group.bench_function("JsonSourceIndex/reused-value-range/large-entity", |b| {
        b.iter(|| {
            let range =
                index.string_value_range_at_offset(black_box(&source), black_box(value_offset));
            black_box(range);
        })
    });
    // Typing in a comment, a string and a number.
    for (name, text) in [
        ("comment", "synthetic"),
        ("string", "demo:bench"),
        ("number", "0.25"),
    ] {
        let at = source.find(text).unwrap() + text.len();
        let mut typed = source.clone();
        typed.insert(at, '1');
        group.bench_function(format!("JsonSourceIndex/try_apply_replace/{name}"), |b| {
            b.iter(|| {
                let index = index.try_apply_replace(black_box(&typed), at..at, 1);
                black_box(index.unwrap());
            })
        });
    }
    group.bench_function("format_jsonc/sample", |b| {
        let sample = sample_jsonc();
        b.iter(|| {
            let formatted = salp_json::format_jsonc(black_box(&sample), 2, true);
            black_box(formatted);
        })
    });
    group.finish();
}

fn to_serde_comparison(c: &mut Criterion) {
    let source = sample_jsonc();
    let strict = strict_json_sample();

    let mut group = c.benchmark_group("parse_api");
    group.throughput(Throughput::Bytes(source.len() as u64));

    group.throughput(Throughput::Bytes(strict.len() as u64));
    group.bench_function("serde_json/strict-sample", |b| {
        b.iter(|| {
            let value: Value = serde_json::from_str(black_box(strict)).unwrap();
            black_box(value);
        })
    });
    group.finish();
}

criterion_group!(
    parser_benches,
    statement_benches,
    jsonsource_benches,
    source_analysis_benches
);

/// Parse and drop: the full lifetime cost of one retained document.
fn document_benches(c: &mut Criterion) {
    let sample = sample_jsonc();
    let large = large_entity_jsonc();
    let incomplete = incomplete_large_entity_jsonc();
    let numbers = format!(
        "[{}]",
        (0..4096)
            .map(|value| value.to_string())
            .collect::<Vec<_>>()
            .join(",")
    );
    let literals = format!("[{}]", ["true,false,null"; 1024].join(","));
    let corpus = corpus();
    let corpus_bytes: usize = corpus.iter().map(String::len).sum();
    let mut group = c.benchmark_group("document");
    for (name, source) in [
        ("sample", &sample),
        ("integers", &numbers),
        ("literals", &literals),
        ("large-entity", &large),
        ("large-entity-incomplete", &incomplete),
    ] {
        let shared: std::sync::Arc<str> = source.as_str().into();
        group.throughput(Throughput::Bytes(source.len() as u64));
        group.bench_function(format!("JsonDocument/{name}"), |b| {
            b.iter(|| {
                black_box(JsonDocument::parse(std::sync::Arc::clone(black_box(
                    &shared,
                ))))
            })
        });
        group.bench_function(format!("JsonDocument+tokens/{name}"), |b| {
            b.iter(|| {
                black_box(JsonDocument::parse_with_tokens(std::sync::Arc::clone(
                    black_box(&shared),
                )))
            })
        });
        group.bench_function(format!("JsonDocument+to_value/{name}"), |b| {
            b.iter(|| {
                black_box(
                    JsonDocument::parse(std::sync::Arc::clone(black_box(&shared))).root_value(),
                )
            })
        });
    }
    for size in [256, 1024, 4096] {
        let entries = (0..size)
            .map(|index| {
                let id = (index * 1543) % size;
                format!(r#""minecraft:variant_{id:04}_enabled":true"#)
            })
            .collect::<Vec<_>>()
            .join(",");
        let registry: std::sync::Arc<str> = format!("{{{entries}}}").into();
        group.throughput(Throughput::Bytes(registry.len() as u64));
        group.bench_function(format!("JsonDocument/registry-{size}"), |bench| {
            bench.iter(|| {
                black_box(JsonDocument::parse(std::sync::Arc::clone(black_box(
                    &registry,
                ))))
            })
        });
    }
    let shared: Vec<std::sync::Arc<str>> =
        corpus.iter().map(|source| source.as_str().into()).collect();
    group.throughput(Throughput::Bytes(corpus_bytes as u64));
    group.sample_size(20);
    group.bench_function("JsonDocument/corpus", |b| {
        b.iter(|| {
            for source in &shared {
                black_box(JsonDocument::parse(std::sync::Arc::clone(source)));
            }
        })
    });
    group.bench_function("JsonDocument+tokens/corpus", |b| {
        b.iter(|| {
            for source in &shared {
                black_box(JsonDocument::parse_with_tokens(std::sync::Arc::clone(
                    source,
                )));
            }
        })
    });
    // Number reads alone, on documents parsed beforehand.
    let parsed: Vec<JsonDocument> = shared
        .iter()
        .map(|source| JsonDocument::parse(std::sync::Arc::clone(source)))
        .collect();
    group.bench_function("read_numbers/corpus", |b| {
        b.iter(|| {
            for document in &parsed {
                if let Some(root) = document.root() {
                    black_box(sum_numbers(root));
                }
            }
        })
    });
    group.bench_function("JsonDocument+to_value/corpus", |b| {
        b.iter(|| {
            for source in &shared {
                black_box(JsonDocument::parse(std::sync::Arc::clone(source)).root_value());
            }
        })
    });
    // The Rust half of `parseJsonc`: a `serde_json` value tree serialized
    // into the response envelope (reference), against the arena buffer.
    group.bench_function("transfer/serde_json Value+to_string/corpus", |b| {
        b.iter(|| {
            for source in &corpus {
                if let Ok(value) = serde_json::from_str::<Value>(source) {
                    black_box(serde_json::to_string(&value).unwrap());
                }
            }
        })
    });
    group.bench_function("transfer/JsonDocument+to_buffer/corpus", |b| {
        b.iter(|| {
            for source in &shared {
                let document = JsonDocument::parse(std::sync::Arc::clone(source));
                if document.is_strict() {
                    black_box(document.to_buffer(false));
                }
            }
        })
    });
    group.bench_function("serde_json/corpus-strict-only", |b| {
        b.iter(|| {
            for source in &corpus {
                black_box(serde_json::from_str::<Value>(source).ok());
            }
        })
    });
    group.finish();
}

/// Every number under `node`, read as `to_value` reads it.
fn sum_numbers(node: salp_json::JsonNode<'_>) -> f64 {
    match node.kind() {
        salp_json::JsonKind::Number => node
            .as_u64()
            .map(|value| value as f64)
            .or_else(|| node.as_i64().map(|value| value as f64))
            .or_else(|| node.as_f64())
            .unwrap_or(0.0),
        salp_json::JsonKind::Object => node.as_object().unwrap().values().map(sum_numbers).sum(),
        salp_json::JsonKind::Array => node.as_array().unwrap().iter().map(sum_numbers).sum(),
        _ => 0.0,
    }
}

/// Edits applied to the previous parse vs a full parse with tokens, at two
/// document sizes. The open name is one still being typed.
fn reparse_benches(c: &mut Criterion) {
    use salp_json::{JsonDocument, JsonSourceIndex};
    use salp_revision::Revision;
    let mut group = c.benchmark_group("reparse");
    for (name, members) in [("10KB", 100), ("1MB", 10_000)] {
        let source = format!(
            r#"{{"format_version": "1.21.0", "minecraft:entity": {{"components": {{{}}}}}}}"#,
            (0..members)
                .map(|index| format!(r#""c{index}": {{"value": {index}, "list": [1, 2, 3], "name": "value {index}"}}"#))
                .collect::<Vec<_>>()
                .join(",")
        );
        let middle = members / 2;
        let at = source
            .find(&format!(r#""name": "value {middle}""#))
            .unwrap()
            + r#""name": "val"#.len();
        let mut next = source.clone();
        next.insert(at, 'x');
        let next = Revision::from(next);
        let (document, tokens) = JsonDocument::parse_with_tokens(source.as_str());
        let index = JsonSourceIndex::from_tokens(tokens);
        group.bench_function(format!("full+tokens/{name}"), |b| {
            b.iter(|| black_box(JsonDocument::parse_with_tokens(next.clone()).1.len()))
        });
        let key_at = source.find(&format!(r#""c{middle}""#)).unwrap() + 2;
        let mut key_next = source.clone();
        key_next.insert(key_at, 'x');
        let mut number_next = source.clone();
        let number_at = source.find(&format!(r#""value": {middle},"#)).unwrap() + 9;
        number_next.insert(number_at, '1');
        let open = source.replacen(
            &format!(r#""c{middle}": "#),
            &format!("\"c\n\"c{middle}\": "),
            1,
        );
        let open_at = open.find("\"c\n").unwrap() + 2;
        let mut open_next = open.clone();
        open_next.insert(open_at, 'x');
        let (open_document, open_tokens) = JsonDocument::parse_with_tokens(open);
        let open_index = JsonSourceIndex::from_tokens(open_tokens);
        for (edit, document, index, next) in [
            ("string", &document, &index, next),
            ("key", &document, &index, key_next.into()),
            ("number", &document, &index, number_next.into()),
            ("open_key", &open_document, &open_index, open_next.into()),
        ] {
            group.bench_function(format!("{edit}+tokens/{name}"), |b| {
                b.iter(|| {
                    black_box(
                        document
                            .reparse_revision(next.clone(), Some(index))
                            .unwrap(),
                    )
                })
            });
        }
        let offset = source.len() - 4;
        group.bench_function(format!("locate_object/{name}"), |b| {
            b.iter(|| black_box(document.locate_object(black_box(offset)).is_some()))
        });
    }
    group.finish();
}

/// Rules on many components in two places that share them, as compiled from
/// schemas, and an entity with a component in each of its groups.
fn pointer_automaton_benches(c: &mut Criterion) {
    let mut nfa = PointerNfa::new();
    let start = nfa.state();
    let shared = nfa.state();
    let entity = nfa.state();
    nfa.literal(start, "minecraft:entity", entity);
    nfa.literal(entity, "components", shared);
    let groups = nfa.state();
    nfa.literal(entity, "component_groups", groups);
    let group = nfa.state();
    nfa.wildcard(groups, group);
    nfa.empty(group, shared);
    for component in 0..400 {
        let name = format!("/minecraft:behavior.kind_{component}/{}", component % 7);
        nfa.pointer(shared, &name, component % 5);
        nfa.pointer(shared, &format!("{name}/*/filters"), component % 3);
    }
    let compile = || nfa.compile(start, |rules| Ok(rules.to_vec())).unwrap();
    let bytes = compile();
    let automaton = PointerAutomaton::new(&bytes).unwrap();
    let mut source = String::from(r#"{"minecraft:entity":{"component_groups":{"#);
    for group in 0..1_000 {
        let comma = if group == 0 { "" } else { "," };
        let kind = group * 7 % 500;
        source.push_str(&format!(
            r#"{comma}"g_{group}":{{"minecraft:scale":{{}},"minecraft:behavior.kind_{kind}":{{"{}":"x"}}}}"#,
            kind % 7
        ));
    }
    source.push_str("}}}");
    let document = JsonDocument::parse(source);

    let mut group = c.benchmark_group("pointer_automaton");
    group.bench_function("compile/components", |b| b.iter(|| black_box(compile())));
    group.bench_function("check/components", |b| {
        b.iter(|| black_box(automaton.check()).unwrap())
    });
    group.bench_function("walk/components", |b| {
        b.iter(|| {
            automaton.walk(&document, |hit| {
                black_box(hit.rule);
            })
        })
    });
    group.bench_function("walk+pointer/components", |b| {
        b.iter(|| {
            automaton.walk(&document, |hit| {
                black_box(hit.pointer());
            })
        })
    });
    group.finish();
}

criterion_group!(
    parse_api_benches,
    to_serde_comparison,
    document_benches,
    reparse_benches,
    pointer_automaton_benches
);
criterion_main!(parser_benches, parse_api_benches);
