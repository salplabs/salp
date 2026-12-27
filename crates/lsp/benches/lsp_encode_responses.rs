//! Response encoding: semantic tokens through a `Value` tree versus straight
//! to JSON, and stdio writes with and without the `lsp_server::Message`
//! round trip.

use std::hint::black_box;

use criterion::{criterion_group, criterion_main, BenchmarkId, Criterion, Throughput};
use lsp_types::{SemanticToken, SemanticTokens};
use serde::Serialize;
use serde_json::{json, Value};

fn tokens(count: usize) -> SemanticTokens {
    SemanticTokens {
        result_id: Some("7".into()),
        data: (0..count as u32)
            .map(|index| SemanticToken {
                delta_line: index % 3,
                delta_start: index % 40,
                length: 3 + index % 9,
                token_type: index % 12,
                token_modifiers_bitset: index % 2,
            })
            .collect(),
    }
}

#[derive(Serialize)]
struct Response<'a> {
    jsonrpc: &'static str,
    id: Value,
    result: &'a SemanticTokens,
}

/// The old write: clone, convert to `Message`, then serialize.
fn round_trip(writer: &mut Vec<u8>, value: &Value) {
    let message: lsp_server::Message = serde_json::from_value(value.clone()).unwrap();
    message.write(writer).unwrap();
}

fn benchmark_encode_responses(c: &mut Criterion) {
    let mut group = c.benchmark_group("lsp-semantic-tokens-response");
    for count in [1_000usize, 20_000] {
        let result = tokens(count);
        group.throughput(Throughput::Elements(count as u64));
        group.bench_with_input(BenchmarkId::new("value", count), &result, |b, result| {
            b.iter(|| {
                let value = json!({
                    "jsonrpc": "2.0", "id": 1, "result": serde_json::to_value(result).unwrap()
                });
                black_box(value.to_string())
            })
        });
        group.bench_with_input(BenchmarkId::new("direct", count), &result, |b, result| {
            b.iter(|| {
                black_box(
                    serde_json::to_string(&Response {
                        jsonrpc: "2.0",
                        id: json!(1),
                        result,
                    })
                    .unwrap(),
                )
            })
        });
    }
    group.finish();

    let mut group = c.benchmark_group("lsp-write-message");
    let messages = [
        (
            "semantic-tokens-20000",
            json!({"jsonrpc": "2.0", "id": 1, "result": serde_json::to_value(tokens(20_000)).unwrap()}),
        ),
        (
            "hover",
            json!({"jsonrpc": "2.0", "id": 1, "result": {"contents": {
                "kind": "markdown", "value": "`minecraft:health`\n\nSets the amount of health."
            }}}),
        ),
    ];
    for (name, message) in &messages {
        group.bench_with_input(
            BenchmarkId::new("round-trip", name),
            message,
            |b, message| {
                let mut out = Vec::new();
                b.iter(|| {
                    out.clear();
                    round_trip(&mut out, message);
                    black_box(out.len())
                })
            },
        );
        group.bench_with_input(BenchmarkId::new("direct", name), message, |b, message| {
            let mut out = Vec::new();
            b.iter(|| {
                out.clear();
                salp_lsp::write_message(&mut out, message).unwrap();
                black_box(out.len())
            })
        });
    }
    group.finish();
}

criterion_group!(benches, benchmark_encode_responses);
criterion_main!(benches);
