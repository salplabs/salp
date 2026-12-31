//! Rust-side cost of service transport, before and after binary frames.
//!
//! Before: Tauri parsed command arguments into a `serde_json::Value` and then
//! into `Request`; bytes were base64 in JSON; LSP messages were JSON strings
//! inside the JSON envelope and were parsed twice. After: one frame decode or
//! encode, raw blobs, and one parse per LSP message.
//!
//! `cargo run --release -p salp_protocol --example frame_transport_probe`

use std::hint::black_box;
use std::time::Instant;

use base64::Engine;
use salp_protocol::{
    frame, Blob, FsResponse, LanguageRequest, LanguageResponse, LspMessageBatch, LspSendRequest,
    LspSnapshotRequest, LspWorkspaceFile, LspWorkspaceSnapshot, Request, Response,
};
use serde_json::{json, Value};

fn median_ms(rounds: usize, mut body: impl FnMut()) -> f64 {
    for _ in 0..rounds / 5 {
        body();
    }
    let mut samples: Vec<f64> = (0..rounds)
        .map(|_| {
            let started = Instant::now();
            body();
            started.elapsed().as_secs_f64() * 1e3
        })
        .collect();
    samples.sort_by(f64::total_cmp);
    samples[samples.len() / 2]
}

fn report(name: &str, old: f64, new: f64) {
    println!(
        "{name:<48} old {old:>8.3} ms   new {new:>8.3} ms   {:>6.1}x",
        old / new
    );
}

fn main() {
    // Desktop request: a 2,000-file workspace snapshot. Tauri used to build a
    // `Value` tree from the JSON arguments before deserializing `Request`.
    let files = (0..2000)
        .map(|index| LspWorkspaceFile {
            path: format!("BP/entities/mob_{index:04}.json"),
            source: format!(
                "{{\"format_version\":\"1.21.0\",\"minecraft:entity\":{{\"description\":{{\"identifier\":\"demo:mob_{index}\"}},\"components\":{{\"minecraft:health\":{{\"value\":{index}}}}}}}}}\n"
            )
            .repeat(20),
        })
        .collect();
    let snapshot = Request::Language(LanguageRequest::SetWorkspaceSnapshot(LspSnapshotRequest {
        session_id: "s".into(),
        snapshot: LspWorkspaceSnapshot {
            root_uri: "file:///project".into(),
            config_source: "{}".into(),
            files,
            revision: 1,
        },
    }));
    let json = serde_json::to_string(&json!({ "request": snapshot })).unwrap();
    let request_frame = frame::encode(&snapshot).unwrap();
    report(
        &format!("decode {} MB snapshot request", json.len() / 1_000_000),
        median_ms(20, || {
            let args: Value = serde_json::from_str(&json).unwrap();
            let request: Request = serde_json::from_value(args["request"].clone()).unwrap();
            black_box(request);
        }),
        median_ms(20, || {
            black_box(frame::decode::<Request>(&request_frame).unwrap());
        }),
    );

    // Desktop and browser response: a 1 MiB binary read.
    let texture: Vec<u8> = (0..1 << 20).map(|index| (index * 131 + 17) as u8).collect();
    report(
        "encode 1 MiB readBytes response",
        median_ms(50, || {
            let encoded = base64::engine::general_purpose::STANDARD.encode(&texture);
            black_box(
                serde_json::to_vec(&json!({ "domain": "fs", "response": { "type": "bytes", "contentsBase64": encoded } }))
                    .unwrap(),
            );
        }),
        median_ms(50, || {
            let response = Response::Fs(FsResponse::Bytes {
                contents: Blob::from(texture.clone()),
            });
            black_box(frame::encode(&response).unwrap());
        }),
    );

    // LSP send: two messages per keystroke batch, the second a didChange.
    let did_change = json!({ "jsonrpc": "2.0", "method": "textDocument/didChange", "params": {
        "textDocument": { "uri": "file:///project/BP/entities/zombie.json", "version": 42 },
        "contentChanges": [{ "text": "{\"minecraft:entity\":{}}\n".repeat(400) }]
    } });
    let messages = vec![
        did_change.to_string(),
        json!({ "jsonrpc": "2.0", "id": 7, "method": "textDocument/completion", "params": {} })
            .to_string(),
    ];
    let old_send = serde_json::to_string(&json!({ "domain": "language", "request": { "type": "sendMessages", "sessionId": "s", "messages": messages } })).unwrap();
    let new_send = frame::encode(&Request::Language(LanguageRequest::SendMessages(
        LspSendRequest {
            session_id: "s".into(),
            messages: messages
                .iter()
                .map(|message| Blob::from(message.clone().into_bytes()))
                .collect(),
        },
    )))
    .unwrap();
    report(
        "decode LSP sendMessages (16 KB didChange)",
        median_ms(200, || {
            let envelope: Value = serde_json::from_str(&old_send).unwrap();
            let strings: Vec<String> =
                serde_json::from_value(envelope["request"]["messages"].clone()).unwrap();
            // The type-acquisition check and the session each parsed every message.
            for _ in 0..2 {
                for message in &strings {
                    black_box(serde_json::from_str::<Value>(message).unwrap());
                }
            }
        }),
        median_ms(200, || {
            let Request::Language(LanguageRequest::SendMessages(request)) =
                frame::decode::<Request>(&new_send).unwrap()
            else {
                unreachable!()
            };
            for message in &request.messages {
                black_box(serde_json::from_slice::<Value>(message).unwrap());
            }
        }),
    );

    // LSP response: a 2,000-diagnostic publish.
    let diagnostics = json!({ "jsonrpc": "2.0", "method": "textDocument/publishDiagnostics", "params": {
        "uri": "file:///project/BP/entities/zombie.json",
        "diagnostics": (0..2000).map(|index| json!({
            "range": { "start": { "line": index, "character": 4 }, "end": { "line": index, "character": 20 } },
            "severity": 2, "source": "salp", "code": "std/schema/invalid-value",
            "message": format!("Property \"minecraft:thing_{index}\" is not allowed here"),
        })).collect::<Vec<_>>()
    } });
    report(
        "encode LSP batch (2,000 diagnostics)",
        median_ms(100, || {
            let messages = vec![serde_json::to_string(&diagnostics).unwrap()];
            black_box(
                serde_json::to_vec(&json!({ "domain": "language", "response": { "type": "messages", "messages": messages, "pending": false } }))
                    .unwrap(),
            );
        }),
        median_ms(100, || {
            let response = Response::Language(LanguageResponse::Messages(LspMessageBatch {
                messages: vec![Blob::from(serde_json::to_vec(&diagnostics).unwrap())],
                pending: false,
            }));
            black_box(frame::encode(&response).unwrap());
        }),
    );
}
