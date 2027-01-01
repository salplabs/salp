pub use std::io::Cursor;
pub use std::time::{Duration, Instant};

pub use salp_lsp::{
    join_workspace_uri, read_message, write_message, Dispatcher, WorkspaceFileEntry,
    WorkspaceSnapshot,
};
pub use serde_json::{json, Value};

pub const URI: &str = "file:///workspace/example.molang";
pub const JSON_URI: &str = "file:///workspace/entities/example.json";
pub const MANIFEST_JSON_URI: &str = "file:///workspace/BP/manifest.json";
pub const MCFUNCTION_URI: &str = "file:///workspace/functions/example.mcfunction";

pub fn request(id: i32, method: &str, params: Value) -> Value {
    json!({ "jsonrpc": "2.0", "id": id, "method": method, "params": params })
}

pub fn notification(method: &str, params: Value) -> Value {
    json!({ "jsonrpc": "2.0", "method": method, "params": params })
}

pub fn position_at(source: &str, offset: usize) -> Value {
    let offset = offset.min(source.len());
    let line = source[..offset]
        .bytes()
        .filter(|byte| *byte == b'\n')
        .count();
    let character = offset - source[..offset].rfind('\n').map_or(0, |index| index + 1);
    json!({ "line": line, "character": character })
}

pub fn apply_completion_text_edit(source: &str, item: &Value) -> String {
    fn offset_at(source: &str, position: &Value) -> usize {
        let line = position["line"].as_u64().unwrap() as usize;
        let character = position["character"].as_u64().unwrap() as usize;
        let line_start = if line == 0 {
            0
        } else {
            source
                .match_indices('\n')
                .nth(line - 1)
                .map_or(source.len(), |(offset, _)| offset + 1)
        };
        line_start + character
    }

    let edit = &item["textEdit"];
    let start = offset_at(source, &edit["range"]["start"]);
    let end = offset_at(source, &edit["range"]["end"]);
    format!(
        "{}{}{}",
        &source[..start],
        edit["newText"].as_str().unwrap(),
        &source[end..]
    )
}

pub fn semantic_token_flat_data(result: &serde_json::Value) -> Vec<u32> {
    result["data"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|value| value.as_u64().map(|number| number as u32))
        .collect()
}

pub fn semantic_token_entries(result: &serde_json::Value) -> Vec<(u32, u32, u32, u32)> {
    let data = semantic_token_flat_data(result);
    let mut previous_line = 0;
    let mut previous_start = 0;
    data.as_chunks::<5>()
        .0
        .iter()
        .map(|chunk| {
            let line = previous_line + chunk[0];
            let start = if chunk[0] == 0 {
                previous_start + chunk[1]
            } else {
                chunk[1]
            };
            previous_line = line;
            previous_start = start;
            (line, start, chunk[2], chunk[3])
        })
        .collect()
}

pub fn tokens_on_line(tokens: &[(u32, u32, u32, u32)], line: u32) -> Vec<(u32, u32)> {
    tokens
        .iter()
        .filter(|token| token.0 == line)
        .map(|token| (token.3, token.2))
        .collect()
}

pub fn apply_semantic_token_edits_json(data: &[u32], delta_result: &serde_json::Value) -> Vec<u32> {
    let mut current = data.to_vec();
    let Some(edits) = delta_result["edits"].as_array() else {
        return current;
    };
    for edit in edits {
        let start = edit["start"].as_u64().unwrap() as usize;
        let delete = edit["deleteCount"].as_u64().unwrap() as usize;
        let end = (start + delete).min(current.len());
        current.drain(start..end);
        if let Some(insert) = edit["data"].as_array() {
            for (offset, value) in insert.iter().enumerate() {
                current.insert(start + offset, value.as_u64().unwrap() as u32);
            }
        }
    }
    current
}

pub fn wait_for_deferred(server: &mut Dispatcher) -> Vec<Value> {
    let mut responses = Vec::new();
    for _ in 0..1_000 {
        responses.extend(server.poll_diagnostics(true));
        if responses
            .iter()
            .any(|message| message["method"] == "textDocument/publishDiagnostics")
        {
            break;
        }
        std::thread::sleep(std::time::Duration::from_millis(10));
    }
    responses
}

pub fn seeded_demo_workspace() -> WorkspaceSnapshot {
    WorkspaceSnapshot {
        root_uri: "file:///salp/workspace/demo".into(),
        config_source: r#"{
          "name": "Demo",
          "namespace": "demo",
          "targetVersion": "1.21.0",
          "packs": { "behavior": "BP", "resource": "RP" }
        }"#
        .into(),
        files: vec![
            WorkspaceFileEntry {
                bytes: None,
                path: "BP/scripts/main.molang".into(),
                source: "variable.shared = 1;".into(),
            },
            WorkspaceFileEntry {
                bytes: None,
                path: "BP/scripts/other.molang".into(),
                source: "variable.shared + 2".into(),
            },
            WorkspaceFileEntry {
                bytes: None,
                path: "BP/entities/cow.json".into(),
                source: r#"{
  "format_version": "1.21.0",
  "minecraft:entity": {
    "description": { "identifier": "demo:cow" },
    "components": {}
  }
}"#
                .into(),
            },
            WorkspaceFileEntry {
                bytes: None,
                path: "BP/spawn_rules/cow.json".into(),
                source: r#"{
  "format_version": "1.21.0",
  "minecraft:spawn_rules": {
    "description": { "identifier": "demo:cow" }
  }
}"#
                .into(),
            },
            WorkspaceFileEntry {
                bytes: None,
                path: "RP/entity/cow.json".into(),
                source: r#"{
  "format_version": "1.21.0",
  "minecraft:client_entity": {
    "description": {
      "identifier": "demo:cow",
      "geometry": { "default": "demo:cow_geo" }
    }
  }
}"#
                .into(),
            },
            WorkspaceFileEntry {
                bytes: None,
                path: "RP/models/entity/cow.geo.json".into(),
                source: r#"{
  "format_version": "1.12.0",
  "minecraft:geometry": [{
    "description": { "identifier": "demo:cow_geo" }
  }]
}"#
                .into(),
            },
        ],
        revision: 0,
    }
}

/// The JSON editor model at `pointer`, through the typed query API.
pub fn json_editor_model(server: &Dispatcher, uri: &str, pointer: &str, recursive: bool) -> Value {
    let answer =
        server
            .analysis()
            .json_editor_models(uri, &[pointer.into()], recursive, false, None);
    serde_json::to_value(&answer.models[0]).unwrap()
}

/// Completion items from either response shape (array or `CompletionList`).
pub fn completion_items(response: &Value) -> &Vec<Value> {
    let result = &response["result"];
    result
        .as_array()
        .or_else(|| result["items"].as_array())
        .expect("completion result")
}

/// Native test hosts capture disk explicitly; Dispatcher itself performs no I/O.
pub fn native_server(root: &std::path::Path) -> Dispatcher {
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .unwrap();
    let sources = salp_workspace::WorkspaceSources::default();
    let snapshot = runtime
        .block_on(salp_analysis::capture(
            &sources,
            &salp_fs::NativeFs::new(root),
            &salp_analysis::file_uri(root),
            salp_analysis::CapturePolicy::packs(camino::Utf8Path::new("config.json"), true),
            &|_, _| {},
        ))
        .unwrap();
    Dispatcher::with_workspace(snapshot).unwrap()
}
