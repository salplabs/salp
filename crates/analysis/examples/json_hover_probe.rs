//! Compare warmed production JSON hover at several offsets in large JSONC files.
use lsp_types::{HoverParams, Position, TextDocumentIdentifier, TextDocumentPositionParams};
use salp_analysis::Analysis;
use serde_json::json;
use std::{hint::black_box, time::Instant};

fn digest(value: &serde_json::Value) -> String {
    let mut hash = 0xcbf29ce484222325_u64;
    for byte in serde_json::to_vec(value).unwrap() {
        hash = (hash ^ u64::from(byte)).wrapping_mul(0x100000001b3);
    }
    format!("fnv1a64:{hash:016x}")
}

fn main() {
    let iterations: usize = std::env::args()
        .nth(1)
        .unwrap_or("100".into())
        .parse()
        .unwrap();
    salp_bedrock_data::bedrock_data().expect("Bedrock data; run `cargo bedrock-data`");
    let mut workloads = Vec::new();
    for bytes in [100_000, 1_000_000, 5_000_000] {
        for (location, before) in [("top", 0), ("middle", bytes / 2), ("bottom", bytes)] {
            for malformed in [false, true] {
                let mut source = String::from("{\n\"padding_before\": [\n");
                let row = "\"0123456789abcdef0123456789abcdef\",\n";
                for _ in 0..before / row.len() {
                    source.push_str(row);
                }
                source.push_str(
                    "null],\n\"format_\\u0076ersion\": \"1.21.0\",\n\"padding_after\": [\n",
                );
                let key = source.find("\"format_").unwrap();
                let position = Position::new(
                    source[..key].bytes().filter(|b| *b == b'\n').count() as u32,
                    2,
                );
                for _ in 0..(bytes - before) / row.len() {
                    source.push_str(row);
                }
                source.push_str(if malformed { "null" } else { "null]}" });
                let mut analysis = Analysis::try_new().unwrap();
                let uri = "file:///perf/BP/entities/hover.json";
                analysis.open_document(uri.into(), "jsonc".into(), 1, source.clone(), false);
                let params = HoverParams {
                    text_document_position_params: TextDocumentPositionParams {
                        text_document: TextDocumentIdentifier {
                            uri: uri.parse().unwrap(),
                        },
                        position,
                    },
                    work_done_progress_params: Default::default(),
                };
                for _ in 0..3 {
                    black_box(analysis.hover(params.clone()));
                }
                let output = serde_json::to_value(
                    analysis.hover(params.clone()).expect("known schema hover"),
                )
                .unwrap();
                let started = Instant::now();
                for _ in 0..iterations {
                    black_box(analysis.hover(black_box(params.clone())));
                }
                workloads.push(json!({"bytes": source.len(), "size":bytes, "location":location, "malformed":malformed, "iterations":iterations, "elapsed_ns":started.elapsed().as_nanos(), "output_digest":digest(&output), "output":output}));
            }
        }
    }
    println!(
        "{}",
        json!({"profile":if cfg!(debug_assertions) {"debug"} else {"release"}, "workloads":workloads})
    );
}
