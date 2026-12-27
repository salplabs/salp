use std::hint::black_box;

use criterion::{criterion_group, criterion_main, BenchmarkId, Criterion, Throughput};
use salp_json::PointerAutomaton;
use salp_molang::{
    execute, minify, parse, scan_document_strings_with_automaton, scan_jsonc_strings,
    scan_jsonc_strings_with_automaton, Lexer, MapHost, MinificationContext, MolangEngine,
    MolangHost, MolangLanguageService, MolangSource, MolangValue, ParsedEmbeddedMolang, TokenKind,
};

const EXPR_SMALL: &str = "query.life_time * 2 + variable.hand_bob";
const EXPR_MEDIUM: &str = "variable.hand_bob = query.life_time < 0.01 ? 0.0 : variable.hand_bob + ((query.is_on_ground && query.is_alive ? math.clamp(math.sqrt(math.pow(query.position_delta(0), 2.0) + math.pow(query.position_delta(2), 2.0)), 0.0, 0.1) : 0.0) - variable.hand_bob) * 0.02;";
const EXPR_LARGE: &str = "variable.t = 0; loop(8, { variable.t = variable.t + math.sqrt(math.pow(query.position_delta(0), 2) + math.pow(query.position_delta(2), 2)); }); variable.hand_bob = query.life_time < 0.01 ? 0 : math.clamp(variable.hand_bob + (variable.t - variable.hand_bob) * 0.02, 0, 1); return variable.hand_bob;";

fn tokenize(source: &str) {
    let mut lexer = Lexer::default();
    lexer.init(black_box(source));
    loop {
        let kind = lexer.next_token(true);
        lexer.consume();
        if kind == TokenKind::Eof {
            break;
        }
    }
}

fn bench_host() -> MapHost {
    let mut host = MapHost::default();
    host.insert("variable.hand_bob", 0.0);
    host.insert("variable.t", 0.0);
    host.insert("query.life_time", 0.1);
    host.insert("query.is_on_ground", 1.0);
    host.insert("query.is_alive", 1.0);
    host.insert("query.position_delta", 2.0);
    host
}

#[derive(Default)]
struct ScalarHost;
impl MolangHost for ScalarHost {
    fn get(&mut self, _: &[&str]) -> MolangValue {
        1.0.into()
    }
    fn set(&mut self, _: &[&str], _: MolangValue) {}
    fn call(&mut self, _: &[&str], args: &[MolangValue]) -> MolangValue {
        args.iter().map(MolangValue::number).sum::<f64>().into()
    }
}

fn benchmarks(c: &mut Criterion) {
    let corpus = [
        ("small", EXPR_SMALL),
        ("medium", EXPR_MEDIUM),
        ("large", EXPR_LARGE),
    ];

    let mut lexer_group = c.benchmark_group("Lexer");
    for (name, source) in corpus {
        lexer_group.bench_with_input(BenchmarkId::new("molang", name), source, |bench, source| {
            bench.iter(|| tokenize(black_box(source)));
        });
    }
    for (name, source) in [
        ("lowercase", EXPR_MEDIUM.to_owned()),
        ("uppercase", EXPR_MEDIUM.to_ascii_uppercase()),
    ] {
        lexer_group.bench_function(format!("with_text/{name}"), |b| {
            b.iter(|| {
                let mut lexer = Lexer::default();
                lexer.init(black_box(source.as_str()));
                loop {
                    let kind = lexer.next_token(true);
                    black_box(lexer.token_text());
                    black_box(lexer.token_number());
                    lexer.consume();
                    if kind == TokenKind::Eof {
                        break;
                    }
                }
            })
        });
    }
    lexer_group.finish();

    let mut ast_group = c.benchmark_group("Create AST");
    for (name, source) in corpus {
        ast_group.bench_with_input(BenchmarkId::new("molang", name), source, |bench, source| {
            bench.iter(|| black_box(parse(black_box(source))));
        });
    }
    for (name, source) in corpus {
        ast_group.bench_function(format!("strict/{name}"), |b| {
            b.iter(|| salp_molang::parse_strict(black_box(source), "bench"))
        });
    }
    ast_group.finish();

    let mut preview = c.benchmark_group("Compile Preview");
    for (name, source) in corpus {
        preview.bench_function(name, |bench| {
            bench.iter(|| salp_molang::program::compile_preview(black_box(source)).unwrap());
        });
    }
    for count in [16, 32, 60] {
        let source = vec!["v.x"; count].join("+");
        preview.bench_function(BenchmarkId::new("sum", count), |bench| {
            bench.iter(|| salp_molang::program::compile_preview(black_box(&source)).unwrap());
        });
    }
    preview.finish();

    let mut execution_group = c.benchmark_group("Full Execution");
    for (name, source) in corpus {
        execution_group.bench_with_input(
            BenchmarkId::new("molang", name),
            source,
            |bench, source| {
                bench.iter(|| {
                    let parsed = parse(black_box(source));
                    black_box(execute(&parsed.expression, &mut bench_host()))
                });
            },
        );
    }
    execution_group.finish();

    let parsed_medium = parse(EXPR_MEDIUM).expression;
    let mut cached_group = c.benchmark_group("Cached Execution");
    cached_group.bench_function("molang/medium", |bench| {
        bench.iter(|| black_box(execute(black_box(&parsed_medium), &mut bench_host())))
    });
    cached_group.finish();

    let mut engine = MolangEngine::with_cache(true);
    engine.execute(EXPR_MEDIUM, &mut bench_host());
    let mut engine_group = c.benchmark_group("Engine Cached Execution");
    engine_group.bench_function("molang/medium", |bench| {
        bench.iter(|| black_box(engine.execute(black_box(EXPR_MEDIUM), &mut bench_host())))
    });
    engine_group.finish();

    let mut minify_group = c.benchmark_group("Minification");
    minify_group.bench_function("molang/medium", |bench| {
        bench.iter(|| {
            black_box(minify(
                black_box(&parsed_medium),
                &mut MinificationContext::default(),
            ))
        })
    });
    minify_group.finish();
    let mut evaluation = c.benchmark_group("Interpreter");
    for (name, source) in corpus {
        let ast = parse(source).expression;
        let mut host = bench_host();
        evaluation.bench_function(name, |b| b.iter(|| execute(black_box(&ast), &mut host)));
    }
    let nested = parse("variable.nested.value").expression;
    let mut host = MapHost::default();
    host.set(&["variable", "nested", "value"], 3.0.into());
    // Siblings make cloning the whole root observably expensive.
    host.set(
        &["variable", "siblings"],
        MolangValue::Array(vec![1.0.into(); 128]),
    );
    evaluation.bench_function("nested_read", |b| {
        b.iter(|| execute(black_box(&nested), &mut host))
    });
    for count in [1, 4, 8, 16] {
        let ast = parse(&format!("query.sum({})", vec!["1"; count].join(","))).expression;
        let mut host = ScalarHost;
        evaluation.bench_function(format!("arguments/{count}"), |b| {
            b.iter(|| execute(black_box(&ast), &mut host))
        });
    }
    let path = ["variable".to_owned(), "x".repeat(256)];
    let ast = parse(&path.join(".")).expression;
    let mut host = MapHost::default();
    host.insert(path.join("."), 1.0);
    evaluation.bench_function("long_path", |b| {
        b.iter(|| execute(black_box(&ast), &mut host))
    });
    evaluation.finish();

    let mut scaling = c.benchmark_group("Minifier scaling");
    for n in [16, 32, 64, 128] {
        let source = vec!["variable.x"; n].join("+");
        let ast = parse(&source).expression;
        scaling.bench_function(n.to_string(), |b| {
            b.iter(|| minify(black_box(&ast), &mut MinificationContext::default()))
        });
    }
    scaling.finish();
    let mut printing = c.benchmark_group("Print");
    for (name, source) in corpus {
        let ast = parse(source).expression;
        printing.bench_function(name, |b| b.iter(|| black_box(&ast).to_string()));
    }
    printing.finish();

    let mut diagnostics = c.benchmark_group("Engine diagnostics");
    for lines in [1, 128, 1024, 4096] {
        let source = "v.x = @;\n".repeat(lines);
        let mut engine = MolangEngine::new();
        diagnostics.bench_function(BenchmarkId::new("mixed_errors", lines), |bench| {
            bench.iter(|| engine.diagnostics_for(black_box(&source)));
        });
    }
    diagnostics.finish();

    let service = MolangLanguageService::default();
    let configured = service.clone().with_target_version(Some("1.26.0".into()));
    let mut language = c.benchmark_group("Language service");
    for prefix in ["", "query.li", "math."] {
        let parsed = parse(prefix);
        language.bench_function(format!("completion/{prefix}"), |b| {
            b.iter(|| {
                service.completions_parsed(
                    black_box(prefix),
                    lsp_types::Position::new(0, prefix.len() as u32),
                    &parsed,
                )
            })
        });
    }
    language.bench_function("target_version", |b| {
        b.iter(|| {
            configured
                .clone()
                .with_target_version(Some("1.26.0".into()))
        })
    });
    let parsed = parse(EXPR_MEDIUM);
    language.bench_function("diagnostics", |b| {
        b.iter(|| service.diagnostics_parsed(black_box(EXPR_MEDIUM), &parsed))
    });
    language.bench_function("signature", |b| {
        b.iter(|| {
            service.signature_help_parsed(
                black_box(EXPR_MEDIUM),
                lsp_types::Position::new(0, 140),
                &parsed,
            )
        })
    });
    language.bench_function("semantic_tokens", |b| {
        b.iter(|| service.semantic_tokens_parsed(black_box(EXPR_MEDIUM), &parsed))
    });
    let source = format!(
        "{{\"expressions\":[{}]}}",
        vec!["\"query.unknown+math.unknown(1)\""; 128].join(",")
    );
    let entries = scan_jsonc_strings(&source, &["/expressions/*".into()])
        .into_iter()
        .map(|embedded| {
            let parsed = parse(&embedded.decoded);
            ParsedEmbeddedMolang {
                embedded,
                parsed: parsed.into(),
                context: Default::default(),
            }
        })
        .collect::<Vec<_>>();
    assert_eq!(entries.len(), 128);
    language.bench_function("embedded_diagnostics", |b| {
        b.iter(|| {
            service.document_diagnostics(MolangSource::JsoncParsed {
                source: black_box(&source),
                entries: &entries,
            })
        })
    });
    language.finish();
}

/// Entity-shaped documents with many non-matching string values and a few
/// embedded Molang command pointers — mirrors analysis startup scan work.
fn entity_like_document(events: usize, commands_per_event: usize) -> (String, Vec<String>) {
    let mut source = String::from(
        r#"{"format_version":"1.21.0","minecraft:entity":{"description":{"identifier":"demo:bench","is_spawnable":true},"components":{"minecraft:health":{"value":20,"max":20},"minecraft:type_family":{"family":["mob","bench"]}},"events":{"#,
    );
    for event in 0..events {
        if event > 0 {
            source.push(',');
        }
        source.push_str(&format!(
            r#""event_{event}":{{"add":{{"component_groups":["g_{event}"]}},"run_command":{{"command":["#
        ));
        for command in 0..commands_per_event {
            if command > 0 {
                source.push(',');
            }
            source.push_str(&format!(r#""/say event_{event}_cmd_{command}""#));
        }
        source.push_str("]}}");
    }
    source.push_str("}}}");
    let patterns = vec![
        "/minecraft:entity/events/*/run_command/command/*".into(),
        "/minecraft:entity/events/*/sequence/*/run_command/command".into(),
    ];
    (source, patterns)
}

fn scan_jsonc_bench(c: &mut Criterion) {
    let mut group = c.benchmark_group("scan_jsonc_strings");
    for &(events, commands) in &[(8, 4), (64, 8), (256, 8)] {
        let (source, patterns) = entity_like_document(events, commands);
        let bytes = salp_json::pointer_automaton::compile_pointers(&patterns);
        let compiled = PointerAutomaton::new(&bytes).unwrap();
        let document = salp_json::JsonDocument::parse(source.as_str());
        let expected = events * commands;
        assert_eq!(
            scan_jsonc_strings_with_automaton(&source, &compiled, |_, _| true).len(),
            expected
        );
        assert_eq!(
            scan_document_strings_with_automaton(&document, &compiled, |_, _| true).len(),
            expected
        );
        group.bench_with_input(
            BenchmarkId::new("entity_like_document", format!("{events}x{commands}")),
            &document,
            |b, document| {
                b.iter(|| {
                    black_box(scan_document_strings_with_automaton(
                        black_box(document),
                        black_box(&compiled),
                        |_, _| true,
                    ))
                })
            },
        );
        group.throughput(Throughput::Bytes(source.len() as u64));
        group.bench_with_input(
            BenchmarkId::new("entity_like", format!("{events}x{commands}")),
            &source,
            |b, source| {
                b.iter(|| {
                    black_box(scan_jsonc_strings_with_automaton(
                        black_box(source),
                        black_box(&compiled),
                        |_, _| true,
                    ))
                })
            },
        );
    }
    group.finish();
}

fn comment_semantic_bench(c: &mut Criterion) {
    let mut group = c.benchmark_group("semantic_comment_scan");
    for (label, count, comments) in [
        ("no-comments", 32, false),
        ("few-comments", 8, true),
        ("many-comments", 128, true),
    ] {
        let source = (0..count)
            .map(|i| {
                if comments {
                    format!("variable.x = {i}; // comment {i}\n")
                } else {
                    format!("variable.x = {i};\n")
                }
            })
            .collect::<String>();
        group.bench_function(label, |b| b.iter(|| black_box(parse(black_box(&source)))));
    }
    group.finish();
}

criterion_group!(
    benches,
    benchmarks,
    scan_jsonc_bench,
    comment_semantic_bench
);
criterion_main!(benches);
