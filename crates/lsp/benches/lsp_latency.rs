use std::hint::black_box;
use std::thread;
use std::time::Duration;

use criterion::{criterion_group, criterion_main, Criterion, Throughput};
use salp_lsp::{Dispatcher, DocumentSnapshot, WorkspaceFileEntry, WorkspaceSnapshot};
use serde_json::{json, Value};

fn large_document() -> String {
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

fn texture_atlas_document(entries: usize, incomplete: bool) -> String {
    let mut source = String::from("{\n  \"texture_data\": {\n");
    for index in 0..entries {
        source.push_str(&format!(
            "    \"texture_{index}\": {{ \"textures\": \"textures/texture_{index}\" }}{}\n",
            if index + 1 == entries && !incomplete {
                ""
            } else {
                ","
            }
        ));
    }
    if incomplete {
        source.push_str("    \"texture_tail");
    } else {
        source.push_str("  }\n}\n");
    }
    source
}

fn item_texture_atlas_document(entries: usize, incomplete: bool) -> String {
    let mut source = String::from(
        "{\n  \"resource_pack_name\": \"vanilla\",\n  \"texture_name\": \"atlas.items\",\n  \"texture_data\": {\n",
    );
    for index in 0..entries {
        source.push_str(&format!(
            "    \"item_{index}\": {{ \"textures\": \"textures/items/item_{index}\" }}{}\n",
            if index + 1 == entries && !incomplete {
                ""
            } else {
                ","
            }
        ));
    }
    if incomplete {
        source.push_str("    \"item_tail");
    } else {
        source.push_str("  }\n}\n");
    }
    source
}

fn block_texture_atlas_document(entries: usize) -> String {
    let mut source = String::from(
        "{\n  \"minecraft:block\": {\n    \"description\": {\"identifier\": \"demo:atlas\"},\n    \"components\": {\n      \"minecraft:material_instances\": {\"*\": {\"texture\": \"texture_0\", \"tint_method\": \"none\"}}\n    },\n    \"permutations\": [\n",
    );
    for index in 0..entries {
        source.push_str(
            "      {\"components\": {\"minecraft:material_instances\": {\"*\": {\"texture\": \"",
        );
        source.push_str(&format!("texture_{index}"));
        source.push_str("\", \"tint_method\": \"none\"}}}}");
        if index + 1 != entries {
            source.push(',');
        }
        source.push('\n');
    }
    source.push_str("    ]\n  }\n}\n");
    source
}

fn texture_atlas_server(entries: usize, incomplete: bool) -> (Dispatcher, String, String) {
    let root = "file:///salp/workspace/texture-atlas";
    let uri = format!("{root}/RP/textures/terrain_texture.json");
    let source = texture_atlas_document(entries, incomplete);
    let snapshot = WorkspaceSnapshot {
        root_uri: root.into(),
        config_source: r#"{
          "name": "Texture atlas benchmark",
          "targetVersion": "1.21.0",
          "packs": { "resource": "RP" }
        }"#
        .into(),
        files: vec![WorkspaceFileEntry {
            bytes: None,
            path: "RP/textures/terrain_texture.json".into(),
            source: source.clone().into(),
        }],
        revision: 0,
    };
    let mut server = Dispatcher::with_workspace(snapshot).unwrap();
    server.handle_deferred_encoded(json!({
        "jsonrpc": "2.0",
        "method": "textDocument/didOpen",
        "params": {"textDocument": {
            "uri": uri.clone(),
            "languageId": "json",
            "version": 1,
            "text": source.clone()
        }}
    }));
    (server, uri, source)
}

fn block_texture_server(entries: usize) -> (Dispatcher, String, String) {
    let root = "file:///salp/workspace/block-atlas";
    let uri = format!("{root}/BP/blocks/atlas.json");
    let source = block_texture_atlas_document(entries);
    let snapshot = WorkspaceSnapshot {
        root_uri: root.into(),
        config_source: r#"{
          "name": "Block texture atlas benchmark",
          "targetVersion": "1.21.0",
          "packs": { "behavior": "BP" }
        }"#
        .into(),
        files: vec![WorkspaceFileEntry {
            bytes: None,
            path: "BP/blocks/atlas.json".into(),
            source: source.clone().into(),
        }],
        revision: 0,
    };
    let server = Dispatcher::with_workspace(snapshot).unwrap();
    (server, uri, source)
}

fn end_position(source: &str) -> serde_json::Value {
    let line = source.lines().count().saturating_sub(1);
    let character = source.lines().last().map_or(0, str::len);
    json!({ "line": line, "character": character })
}

fn position_at(source: &str, offset: usize) -> serde_json::Value {
    let offset = offset.min(source.len());
    let line = source[..offset]
        .bytes()
        .filter(|byte| *byte == b'\n')
        .count();
    let character = offset - source[..offset].rfind('\n').map_or(0, |index| index + 1);
    json!({ "line": line, "character": character })
}

fn benchmark_texture_atlases(c: &mut Criterion) {
    let mut group = c.benchmark_group("texture-atlas");
    for entries in [1_000usize, 10_000, 100_000] {
        group.throughput(Throughput::Elements(entries as u64));
        group.bench_function(format!("item/{entries}/seed-build"), |b| {
            b.iter(|| {
                let snapshot = WorkspaceSnapshot {
                    root_uri: "file:///salp/workspace/texture-atlas".into(),
                    config_source: r#"{
                      "name": "Item texture atlas benchmark",
                      "targetVersion": "1.21.0",
                      "packs": { "resource": "RP" }
                    }"#
                    .into(),
                    files: vec![WorkspaceFileEntry {
                        bytes: None,
                        path: "RP/textures/item_texture.json".into(),
                        source: item_texture_atlas_document(entries, false).into(),
                    }],
                    revision: 0,
                };
                let server = Dispatcher::with_workspace(snapshot).unwrap();
                server.warm_project_index();
                black_box(server);
            });
        });
        group.bench_function(format!("{entries}/seed-build"), |b| {
            b.iter(|| {
                let source = texture_atlas_document(entries, false);
                let snapshot = WorkspaceSnapshot {
                    root_uri: "file:///salp/workspace/texture-atlas".into(),
                    config_source: r#"{
                      "name": "Texture atlas benchmark",
                      "targetVersion": "1.21.0",
                      "packs": { "resource": "RP" }
                    }"#
                    .into(),
                    files: vec![WorkspaceFileEntry {
                        bytes: None,
                        path: "RP/textures/terrain_texture.json".into(),
                        source: source.into(),
                    }],
                    revision: 0,
                };
                let server = Dispatcher::with_workspace(snapshot).unwrap();
                server.warm_project_index();
                black_box(server);
            });
        });
        group.bench_function(format!("{entries}/edit"), |b| {
            let (mut server, uri, source) = texture_atlas_server(entries, false);
            let mut version = 1;
            b.iter(|| {
                version += 1;
                black_box(server.handle_deferred_encoded(json!({
                    "jsonrpc": "2.0",
                    "method": "textDocument/didChange",
                    "params": {
                        "textDocument": { "uri": uri.clone(), "version": version },
                        "contentChanges": [{ "text": source.clone() }]
                    }
                })));
            });
        });
        group.bench_function(format!("{entries}/deferred-hydration"), |b| {
            b.iter_batched(
                || block_texture_server(entries),
                |(mut server, _, _)| black_box(server.poll_diagnostics(false)),
                criterion::BatchSize::SmallInput,
            );
        });
        group.bench_function(format!("{entries}/diagnostics-end-to-end"), |b| {
            let (mut server, uri, source) = texture_atlas_server(entries, false);
            let mut version = 1;
            b.iter(|| {
                version += 1;
                server.handle_deferred_encoded(json!({
                    "jsonrpc": "2.0",
                    "method": "textDocument/didChange",
                    "params": {
                        "textDocument": { "uri": uri.clone(), "version": version },
                        "contentChanges": [{ "text": source.clone() }]
                    }
                }));
                black_box(wait_for_deferred_publish(&mut server));
            });
        });
        group.bench_function(format!("{entries}/completion-at-end"), |b| {
            let (mut server, uri, source) = texture_atlas_server(entries, true);
            let position = end_position(&source);
            b.iter(|| {
                black_box(server.handle(json!({
                    "jsonrpc": "2.0",
                    "id": 10,
                    "method": "textDocument/completion",
                    "params": {
                        "textDocument": { "uri": uri.clone() },
                        "position": position
                    }
                })));
            });
        });
        group.bench_function(format!("{entries}/completion-texture-value"), |b| {
            let (mut server, uri, source) = texture_atlas_server(entries, false);
            let value_start = source.find("\"textures\": \"textures/").unwrap();
            let position = position_at(&source, value_start + "\"textures\": \"textures/".len());
            b.iter(|| {
                black_box(server.handle(json!({
                    "jsonrpc": "2.0",
                    "id": 18,
                    "method": "textDocument/completion",
                    "params": {
                        "textDocument": { "uri": uri.clone() },
                        "position": position.clone()
                    }
                })))
            });
        });
        let after_edit = || {
            let (mut server, uri, source) = texture_atlas_server(entries, true);
            let position = end_position(&source);
            server.handle_deferred_encoded(json!({
                "jsonrpc": "2.0",
                "method": "textDocument/didChange",
                "params": {
                    "textDocument": { "uri": uri.clone(), "version": 2 },
                    "contentChanges": [{ "text": source.clone() }]
                }
            }));
            (server, uri, position)
        };
        group.bench_function(
            format!("{entries}/completion-first-request-after-edit"),
            |b| {
                b.iter_batched(
                    after_edit,
                    |(mut server, uri, position)| {
                        black_box(server.handle(json!({
                            "jsonrpc": "2.0",
                            "id": 15,
                            "method": "textDocument/completion",
                            "params": {
                                "textDocument": { "uri": uri },
                                "position": position
                            }
                        })))
                    },
                    criterion::BatchSize::SmallInput,
                );
            },
        );
        group.bench_function(
            format!("{entries}/completion-first-request-after-ranged-edit"),
            |b| {
                b.iter_batched(
                    || {
                        let (mut server, uri, source) = texture_atlas_server(entries, false);
                        let insert = source.find("textures/texture_0").unwrap() + "textures/".len();
                        let position = position_at(&source, insert);
                        let completion_position = position_at(&source, insert + 1);
                        // Warm schema metadata as an editor would when the
                        // completion list first opens, then measure the first
                        // response for the next ranged keystroke.
                        black_box(server.handle(json!({
                            "jsonrpc": "2.0",
                            "id": 18,
                            "method": "textDocument/completion",
                            "params": {
                                "textDocument": { "uri": uri.clone() },
                                "position": position.clone()
                            }
                        })));
                        server.handle_deferred_encoded(json!({
                            "jsonrpc": "2.0",
                            "method": "textDocument/didChange",
                            "params": {
                                "textDocument": { "uri": uri.clone(), "version": 2 },
                                "contentChanges": [{
                                    "range": { "start": position.clone(), "end": position.clone() },
                                    "text": "x"
                                }]
                            }
                        }));
                        (server, uri, completion_position)
                    },
                    |(mut server, uri, position)| {
                        black_box(server.handle(json!({
                            "jsonrpc": "2.0",
                            "id": 19,
                            "method": "textDocument/completion",
                            "params": {
                                "textDocument": { "uri": uri },
                                "position": position
                            }
                        })))
                    },
                    criterion::BatchSize::SmallInput,
                );
            },
        );
        // Steady typing: each iteration types or deletes one character in a
        // texture value, then asks for value completions at the cursor.
        group.bench_function(format!("{entries}/keystroke-texture-completion"), |b| {
            let (mut server, uri, source) = texture_atlas_server(entries, false);
            let insert = source.find("textures/texture_0").unwrap() + "textures/".len();
            let before = position_at(&source, insert);
            let after = position_at(&source, insert + 1);
            let mut version = 1;
            let mut typed = false;
            b.iter(|| {
                version += 1;
                let (end, text) = if typed {
                    (after.clone(), "")
                } else {
                    (before.clone(), "x")
                };
                typed = !typed;
                server.handle_deferred_encoded(json!({
                    "jsonrpc": "2.0",
                    "method": "textDocument/didChange",
                    "params": {
                        "textDocument": { "uri": uri.clone(), "version": version },
                        "contentChanges": [{
                            "range": { "start": before.clone(), "end": end },
                            "text": text
                        }]
                    }
                }));
                black_box(server.handle(json!({
                    "jsonrpc": "2.0",
                    "id": 19,
                    "method": "textDocument/completion",
                    "params": {
                        "textDocument": { "uri": uri.clone() },
                        "position": if typed { after.clone() } else { before.clone() }
                    }
                })))
            });
        });
        // Resolve rides the warm per-position completion cache; this measures
        // the full IDE round-trip the docs panel pays on first selection.
        group.bench_function(format!("{entries}/completion-resolve-after-edit"), |b| {
            b.iter_batched(
                || {
                    let (mut server, uri, position) = after_edit();
                    let completion = server.handle(json!({
                        "jsonrpc": "2.0",
                        "id": 16,
                        "method": "textDocument/completion",
                        "params": {
                            "textDocument": { "uri": uri },
                            "position": position.clone()
                        }
                    }));
                    let item = completion[0]["result"]
                        .as_array()
                        .and_then(|items| items.first())
                        .cloned()
                        .unwrap_or(Value::Null);
                    (server, uri, item)
                },
                |(mut server, _uri, item)| {
                    black_box(server.handle(json!({
                        "jsonrpc": "2.0",
                        "id": 17,
                        "method": "completionItem/resolve",
                        "params": item
                    })))
                },
                criterion::BatchSize::SmallInput,
            );
        });
        group.bench_function(format!("{entries}/hover"), |b| {
            let (mut server, uri, _) = texture_atlas_server(entries, false);
            b.iter(|| {
                black_box(server.handle(json!({
                    "jsonrpc": "2.0",
                    "id": 11,
                    "method": "textDocument/hover",
                    "params": {
                        "textDocument": { "uri": uri.clone() },
                        "position": { "line": 2, "character": 8 }
                    }
                })));
            });
        });
        group.bench_function(format!("{entries}/semantic-range"), |b| {
            let (mut server, uri, _) = texture_atlas_server(entries, false);
            b.iter(|| {
                black_box(server.handle(json!({
                    "jsonrpc": "2.0",
                    "id": 12,
                    "method": "textDocument/semanticTokens/range",
                    "params": {
                        "textDocument": { "uri": uri.clone() },
                        "range": {
                            "start": { "line": 0, "character": 0 },
                            "end": { "line": 20, "character": 120 }
                        }
                    }
                })));
            });
        });
        group.bench_function(format!("{entries}/document-links"), |b| {
            let (mut server, uri, _) = texture_atlas_server(entries, false);
            b.iter(|| {
                black_box(server.handle(json!({
                    "jsonrpc": "2.0",
                    "id": 13,
                    "method": "textDocument/documentLink",
                    "params": { "textDocument": { "uri": uri.clone() } }
                })));
            });
        });
        group.bench_function(format!("{entries}/json-editor-model"), |b| {
            let (server, uri, _) = texture_atlas_server(entries, false);
            b.iter(|| {
                let models = server.analysis().json_editor_models(
                    &uri,
                    &[String::new()],
                    false,
                    false,
                    None,
                );
                black_box(serde_json::to_value(&models.models[0]).unwrap())
            });
        });
    }
    group.finish();
}

fn wait_for_deferred(server: &mut Dispatcher) {
    for _ in 0..1_000 {
        let responses = server.poll_diagnostics(true);
        if responses
            .iter()
            .any(|message| message["method"] == "textDocument/publishDiagnostics")
        {
            return;
        }
        thread::sleep(Duration::from_millis(10));
    }
}

fn wait_for_deferred_publish(server: &mut Dispatcher) -> Vec<serde_json::Value> {
    for _ in 0..1_000 {
        let responses = server.poll_diagnostics(false);
        if responses
            .iter()
            .any(|message| message["method"] == "textDocument/publishDiagnostics")
        {
            return responses;
        }
        thread::sleep(Duration::from_millis(1));
    }
    panic!("deferred diagnostics did not publish");
}

fn open_deferred(server: &mut Dispatcher, uri: &str, source: &str, version: i32) {
    server.handle_deferred_encoded(json!({
        "jsonrpc": "2.0",
        "method": "textDocument/didOpen",
        "params": {
            "textDocument": {
                "uri": uri,
                "languageId": "json",
                "version": version,
                "text": source
            }
        }
    }));
    wait_for_deferred(server);
}

mod support;

fn seeded_server(file_count: usize) -> (Dispatcher, String, String) {
    let (mut server, uri, source) =
        support::entity_workspace(file_count, "file:///salp/workspace/bench");
    let source = source.to_owned();
    server.handle(json!({
        "jsonrpc": "2.0",
        "method": "textDocument/didOpen",
        "params": {"textDocument": {
            "uri": uri.clone(),
            "languageId": "json",
            "version": 1,
            "text": source.clone()
        }}
    }));
    (server, uri, source)
}

fn seeded_mcfunction_server(file_count: usize) -> (Dispatcher, String, String) {
    let root = "file:///salp/workspace/mcfunction-bench";
    let uri = format!("{root}/BP/functions/main.mcfunction");
    let source = "function demo/target_0\n".to_owned();
    let mut files = Vec::with_capacity(file_count + 1);
    files.push(WorkspaceFileEntry {
        bytes: None,
        path: "BP/functions/main.mcfunction".into(),
        source: source.clone().into(),
    });
    for index in 0..file_count {
        files.push(WorkspaceFileEntry {
            bytes: None,
            path: format!("BP/functions/demo/target_{index}.mcfunction"),
            source: "say hello\n".into(),
        });
    }
    let snapshot = WorkspaceSnapshot {
        root_uri: root.into(),
        config_source: r#"{
          "name": "Mcfunction benchmark",
          "targetVersion": "1.21.0",
          "packs": { "behavior": "BP" }
        }"#
        .into(),
        files,
        revision: 0,
    };
    let mut server = Dispatcher::with_workspace(snapshot).unwrap();
    server.handle(json!({
        "jsonrpc": "2.0",
        "method": "textDocument/didOpen",
        "params": {"textDocument": {
            "uri": uri.clone(),
            "languageId": "mcfunction",
            "version": 1,
            "text": source.clone()
        }}
    }));
    (server, uri, source)
}

fn mcfunction_navigation_request(
    server: &mut Dispatcher,
    method: &str,
    uri: &str,
    source: &str,
    id: u64,
) {
    let response = server.handle(json!({
        "jsonrpc": "2.0",
        "id": id,
        "method": method,
        "params": {
            "textDocument": { "uri": uri },
            "position": { "line": 0, "character": 12 },
            "context": { "includeDeclaration": true },
            "newName": "demo/renamed"
        }
    }));
    black_box((source, response));
}

fn benchmark_mcfunction_navigation(c: &mut Criterion) {
    let mut group = c.benchmark_group("mcfunction-navigation");
    for file_count in [1_000usize, 5_000] {
        group.throughput(Throughput::Elements(file_count as u64));

        group.bench_function(format!("{file_count}/references-cold-index"), |b| {
            let (mut server, uri, source) = seeded_mcfunction_server(file_count);
            let mut version = 1;
            b.iter(|| {
                version += 1;
                server.handle(json!({
                    "jsonrpc": "2.0",
                    "method": "textDocument/didChange",
                    "params": {
                        "textDocument": { "uri": uri.clone(), "version": version },
                        "contentChanges": [{ "text": source.clone() }]
                    }
                }));
                mcfunction_navigation_request(
                    &mut server,
                    "textDocument/references",
                    &uri,
                    &source,
                    20,
                );
            });
        });

        group.bench_function(format!("{file_count}/references-warm"), |b| {
            let (mut server, uri, source) = seeded_mcfunction_server(file_count);
            mcfunction_navigation_request(
                &mut server,
                "textDocument/references",
                &uri,
                &source,
                21,
            );
            b.iter(|| {
                mcfunction_navigation_request(
                    &mut server,
                    "textDocument/references",
                    &uri,
                    &source,
                    22,
                );
            });
        });

        group.bench_function(format!("{file_count}/links-warm"), |b| {
            let (mut server, uri, source) = seeded_mcfunction_server(file_count);
            mcfunction_navigation_request(
                &mut server,
                "textDocument/documentLink",
                &uri,
                &source,
                23,
            );
            b.iter(|| {
                mcfunction_navigation_request(
                    &mut server,
                    "textDocument/documentLink",
                    &uri,
                    &source,
                    24,
                );
            });
        });

        group.bench_function(format!("{file_count}/rename-warm"), |b| {
            let (mut server, uri, source) = seeded_mcfunction_server(file_count);
            mcfunction_navigation_request(&mut server, "textDocument/rename", &uri, &source, 25);
            b.iter(|| {
                mcfunction_navigation_request(
                    &mut server,
                    "textDocument/rename",
                    &uri,
                    &source,
                    26,
                );
            });
        });
    }
    group.finish();
}

fn benchmark_seeded_project(c: &mut Criterion) {
    let mut group = c.benchmark_group("seeded-project");
    for file_count in [100usize, 500] {
        group.bench_function(format!("{file_count}/did-change"), |b| {
            let (mut server, uri, source) = seeded_server(file_count);
            let mut version = 1;
            b.iter(|| {
                version += 1;
                let response = server.handle(json!({
                    "jsonrpc": "2.0", "method": "textDocument/didChange",
                    "params": {"textDocument": {"uri": uri.clone(), "version": version},
                    "contentChanges": [{"text": source.clone()}]}
                }));
                black_box(response);
            });
        });
        group.bench_function(format!("{file_count}/completion"), |b| {
            let (mut server, uri, _) = seeded_server(file_count);
            b.iter(|| {
                let response = server.handle(json!({
                    "jsonrpc": "2.0", "id": 10,
                    "method": "textDocument/completion",
                    "params": {"textDocument": {"uri": uri.clone()}, "position": {"line": 3, "character": 18}}
                }));
                black_box(response);
            });
        });
        group.bench_function(format!("{file_count}/hover"), |b| {
            let (mut server, uri, _) = seeded_server(file_count);
            b.iter(|| {
                let response = server.handle(json!({
                    "jsonrpc": "2.0", "id": 11,
                    "method": "textDocument/hover",
                    "params": {"textDocument": {"uri": uri.clone()}, "position": {"line": 3, "character": 32}}
                }));
                black_box(response);
            });
        });
        group.bench_function(format!("{file_count}/diagnostics"), |b| {
            let (mut server, uri, source) = seeded_server(file_count);
            let mut version = 1;
            b.iter(|| {
                version += 1;
                let response = server.handle(json!({
                    "jsonrpc": "2.0", "method": "textDocument/didChange",
                    "params": {"textDocument": {"uri": uri.clone(), "version": version},
                    "contentChanges": [{"text": source.clone()}]}
                }));
                black_box(response);
            });
        });
    }
    group.finish();
}

fn benchmark_lsp_latency(c: &mut Criterion) {
    let uri = "file:///workspace/BP/entities/bench.json";
    let source = large_document();

    let mut sync_server = Dispatcher::try_new().expect("language server init");
    sync_server.handle(json!({
        "jsonrpc": "2.0",
        "method": "textDocument/didOpen",
        "params": {"textDocument": {"uri": uri, "languageId": "json", "version": 1, "text": source}}
    }));

    let mut version = 1;
    c.bench_function("diagnostics/large-json", |b| {
        b.iter(|| {
            version += 1;
            let response = sync_server.handle(json!({
                "jsonrpc": "2.0", "method": "textDocument/didChange",
                "params": {"textDocument": {"uri": uri, "version": version},
                "contentChanges": [{"text": source.clone()}]}
            }));
            black_box(response);
        });
    });
    c.bench_function("semantic-tokens/large-json", |b| {
        b.iter(|| {
            let response = sync_server.handle(json!({
                "jsonrpc": "2.0", "id": 1,
                "method": "textDocument/semanticTokens/full",
                "params": {"textDocument": {"uri": uri}}
            }));
            black_box(response);
        });
    });
    c.bench_function("semantic-tokens/range/large-json", |b| {
        b.iter(|| {
            let response = sync_server.handle(json!({
                "jsonrpc": "2.0", "id": 4,
                "method": "textDocument/semanticTokens/range",
                "params": {
                    "textDocument": {"uri": uri},
                    "range": {
                        "start": {"line": 100, "character": 0},
                        "end": {"line": 120, "character": 80}
                    }
                }
            }));
            black_box(response);
        });
    });

    let mut deferred = Dispatcher::try_new().expect("language server init");
    open_deferred(&mut deferred, uri, &source, 1);
    c.bench_function("deferred/repeated-document-symbol", |b| {
        b.iter(|| {
            let response = deferred.handle(json!({
                "jsonrpc": "2.0",
                "id": 2,
                "method": "textDocument/documentSymbol",
                "params": {"textDocument": {"uri": uri}}
            }));
            black_box(response);
        });
    });
    c.bench_function("deferred/repeated-formatting", |b| {
        b.iter(|| {
            let response = deferred.handle(json!({
                "jsonrpc": "2.0",
                "id": 3,
                "method": "textDocument/formatting",
                "params": {
                    "textDocument": {"uri": uri},
                    "options": {"tabSize": 2, "insertSpaces": true}
                }
            }));
            black_box(response);
        });
    });
}

fn large_lang_document() -> String {
    let mut source = String::with_capacity(256_000);
    for index in 0..4_000 {
        source.push_str(&format!(
            "# 😀 comment {index}\r\ntile.demo_{index}.name=Demo = Block {index}\r\n"
        ));
    }
    source
}

fn large_molang_document() -> String {
    let mut source = String::with_capacity(256_000);
    for index in 0..4_000 {
        source.push_str(&format!(
            "query.is_baby ? math.sin({index}) : variable.value; // 😀 {index}\n"
        ));
    }
    source
}

fn large_mcfunction_document() -> String {
    let mut source = String::with_capacity(256_000);
    for index in 0..4_000 {
        source.push_str(&format!(
            "execute as @a[scores={{mana={index}..}}] run function demo/step_{index} # 😀 {index}\r\n"
        ));
    }
    source
}

fn remaining_language_server(
    language_id: &str,
    extension: &str,
    source: &str,
) -> (Dispatcher, String, String) {
    let uri = format!("file:///workspace/bench/large{extension}");
    let mut server = Dispatcher::try_new().expect("language server init");
    server.handle_deferred_encoded(json!({
        "jsonrpc": "2.0",
        "method": "textDocument/didOpen",
        "params": {"textDocument": {
            "uri": uri.clone(),
            "languageId": language_id,
            "version": 1,
            "text": source
        }}
    }));
    (server, uri, source.to_owned())
}

fn benchmark_remaining_language_services(c: &mut Criterion) {
    let mut group = c.benchmark_group("remaining-language-services");
    let cases = [
        ("lang", "lang", ".lang", large_lang_document()),
        ("molang", "molang", ".molang", large_molang_document()),
        (
            "mcfunction",
            "mcfunction",
            ".mcfunction",
            large_mcfunction_document(),
        ),
    ];
    for (name, language_id, extension, source) in cases {
        let request = |server: &mut Dispatcher, uri: &str, feature: &str| {
            let params = match feature {
                "completion" => json!({
                    "textDocument": {"uri": uri},
                    "position": {"line": 1, "character": 12}
                }),
                "hover" => json!({
                    "textDocument": {"uri": uri},
                    "position": {"line": 1, "character": 8}
                }),
                "semantic" => json!({"textDocument": {"uri": uri}}),
                "symbols" => json!({"textDocument": {"uri": uri}}),
                "formatting" => json!({
                    "textDocument": {"uri": uri},
                    "options": {"tabSize": 4, "insertSpaces": true}
                }),
                _ => json!({}),
            };
            let method = match feature {
                "completion" => "textDocument/completion",
                "hover" => "textDocument/hover",
                "semantic" => "textDocument/semanticTokens/full",
                "symbols" => "textDocument/documentSymbol",
                "formatting" => "textDocument/formatting",
                _ => "textDocument/hover",
            };
            black_box(server.handle(json!({
                "jsonrpc": "2.0",
                "id": 1,
                "method": method,
                "params": params
            })));
        };
        let mut features = vec!["diagnostics", "hover", "semantic"];
        if name != "molang" {
            features.push("symbols");
        }
        if name == "molang" || name == "mcfunction" {
            features.push("completion");
        }
        if name == "mcfunction" {
            features.push("formatting");
        }
        for feature in features {
            group.bench_function(format!("{name}/cold/{feature}"), |b| {
                b.iter_batched(
                    || remaining_language_server(language_id, extension, &source),
                    |(mut server, uri, source)| {
                        if feature == "diagnostics" {
                            // The deferred open keeps parsing and diagnostics
                            // inside the timed operation for the cold case.
                            wait_for_deferred(&mut server);
                        } else {
                            request(&mut server, &uri, feature);
                        }
                        black_box(source);
                    },
                    criterion::BatchSize::SmallInput,
                );
            });
            let (mut server, uri, _source) =
                remaining_language_server(language_id, extension, &source);
            if feature == "diagnostics" {
                wait_for_deferred(&mut server);
            } else {
                request(&mut server, &uri, feature);
            }
            group.bench_function(format!("{name}/warm/{feature}"), |b| {
                b.iter(|| {
                    if feature == "diagnostics" {
                        // LSP diagnostics are push-only. After the initial
                        // publish there is no same-version diagnostic request;
                        // this measures the warm scheduler poll path.
                        black_box(server.poll_diagnostics(true));
                    } else {
                        request(&mut server, &uri, feature);
                    }
                });
            });
        }
    }
    group.finish();
}

/// Isolate the position/snapshot layer from parsing and schema validation.
/// This catches regressions where cloning an immutable snapshot or typing at
/// the top of a large file starts copying every character in the document.
fn benchmark_document_snapshots(c: &mut Criterion) {
    let mut group = c.benchmark_group("document-snapshot");
    for lines in [10_000usize, 100_000] {
        let source = "    texture_10000: { textures: textures/texture_10000 },\n".repeat(lines);
        group.throughput(Throughput::Bytes(source.len() as u64));
        group.bench_function(format!("{lines}/create"), |b| {
            b.iter(|| {
                black_box(DocumentSnapshot::lightweight(
                    1,
                    "plaintext",
                    "file:///bench.txt",
                    black_box(&source),
                ))
            });
        });
        let snapshot = DocumentSnapshot::lightweight(1, "plaintext", "file:///bench.txt", &source);
        group.bench_function(format!("{lines}/clone"), |b| {
            b.iter(|| black_box(black_box(&snapshot).clone()));
        });
        group.bench_function(format!("{lines}/first-line-edit"), |b| {
            let uri = "file:///workspace/bench.txt";
            let mut server = Dispatcher::try_new().expect("language server init");
            server.handle_deferred_encoded(json!({
                "jsonrpc": "2.0", "method": "textDocument/didOpen",
                "params": {"textDocument": {"uri": uri, "languageId": "plaintext", "version": 1, "text": source}}
            }));
            let mut version = 1;
            b.iter(|| {
                version += 1;
                black_box(server.handle_deferred_encoded(json!({
                    "jsonrpc": "2.0", "method": "textDocument/didChange",
                    "params": {"textDocument": {"uri": uri, "version": version}, "contentChanges": [{
                        "range": {"start": {"line": 0, "character": 4}, "end": {"line": 0, "character": 5}},
                        "text": if version % 2 == 0 { "x" } else { "t" }
                    }]}
                })));
            });
        });
    }
    group.finish();
}

criterion_group!(
    benches,
    benchmark_document_snapshots,
    benchmark_lsp_latency,
    benchmark_seeded_project,
    benchmark_mcfunction_navigation,
    benchmark_texture_atlases,
    benchmark_remaining_language_services
);
criterion_main!(benches);
