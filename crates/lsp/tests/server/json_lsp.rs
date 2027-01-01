use super::common::*;

fn empty_key_completion(source: &str, initialize_id: i32, completion_id: i32) -> Vec<Value> {
    let mut server = Dispatcher::try_new().expect("language server init");
    let uri = "file:///workspace/BP/entities/example.json";
    server.handle(request(
        initialize_id,
        "initialize",
        json!({
            "capabilities": {}
        }),
    ));
    server.handle(notification(
        "textDocument/didOpen",
        json!({ "textDocument": { "uri": uri, "languageId": "json", "version": 1, "text": source } }),
    ));
    let offset = source.rfind("\"\"").unwrap() + 1;
    server.handle(request(
        completion_id,
        "textDocument/completion",
        json!({ "textDocument": { "uri": uri }, "position": position_at(source, offset) }),
    ))
}

fn assert_partial_key_completion(source: &str, request_id: i32) {
    let mut server = Dispatcher::try_new().expect("language server init");
    let uri = "file:///workspace/BP/entities/example.json";
    server.handle(notification(
        "textDocument/didOpen",
        json!({ "textDocument": { "uri": uri, "languageId": "json", "version": 1, "text": source } }),
    ));
    let offset = source.rfind("minecraft:").unwrap() + "minecraft:".len();
    let completion = server.handle(request(
        request_id,
        "textDocument/completion",
        json!({ "textDocument": { "uri": uri }, "position": position_at(source, offset) }),
    ));
    let items = completion[0]["result"].as_array().unwrap();
    assert!(
        items
            .iter()
            .any(|item| item["label"] == "minecraft:collision_box"),
        "expected entity component completions: {items:?}"
    );
}

fn jsonc_update(uri: &str, version: i32, text: &str) -> Value {
    if version == 1 {
        notification(
            "textDocument/didOpen",
            json!({
                "textDocument": {"uri": uri, "languageId": "jsonc", "version": version, "text": text}
            }),
        )
    } else {
        notification(
            "textDocument/didChange",
            json!({
                "textDocument": {"uri": uri, "version": version},
                "contentChanges": [{"text": text}]
            }),
        )
    }
}

#[test]
fn two_views_of_a_document_both_receive_their_semantic_tokens() {
    let mut server = Dispatcher::try_new().expect("language server init");
    let uri = "file:///workspace/shown-twice.json";
    server.handle_deferred(notification(
        "textDocument/didOpen",
        json!({ "textDocument": { "uri": uri, "languageId": "json", "version": 1, "text": "{\"value\":1,\n\"other\":2}" } }),
    ));
    for (id, line) in [(730, 0), (731, 1)] {
        assert!(server
            .handle_deferred(request(
                id,
                "textDocument/semanticTokens/range",
                json!({ "textDocument": { "uri": uri }, "range": {
                    "start": { "line": line, "character": 0 },
                    "end": { "line": line, "character": 11 }
                }}),
            ))
            .is_empty());
    }

    let mut answered = Vec::new();
    for _ in 0..200 {
        answered.extend(
            server
                .poll_diagnostics(true)
                .into_iter()
                .filter(|response| response.get("id").is_some()),
        );
        if answered.len() == 2 {
            break;
        }
        std::thread::sleep(Duration::from_millis(5));
    }
    for id in [730, 731] {
        let answer = answered.iter().find(|response| response["id"] == id);
        assert!(
            answer.is_some_and(|response| response["result"]["data"].is_array()),
            "request {id} got no tokens: {answered:?}"
        );
    }
}

#[cfg(not(target_arch = "wasm32"))]
#[test]
fn cancelling_in_flight_semantic_request_receives_terminal_response() {
    let mut server = Dispatcher::try_new().expect("language server init");
    let uri = "file:///workspace/cancelled.json";
    server.handle_deferred(notification(
        "textDocument/didOpen",
        json!({ "textDocument": { "uri": uri, "languageId": "json", "version": 1, "text": "{\"value\":1}" } }),
    ));
    assert!(server
        .handle_deferred(request(
            732,
            "textDocument/semanticTokens/full",
            json!({ "textDocument": { "uri": uri } }),
        ))
        .is_empty());
    let cancelled = server.handle_deferred(notification("$/cancelRequest", json!({ "id": 732 })));
    assert_eq!(cancelled.len(), 1);
    assert_eq!(cancelled[0]["id"], 732);
    assert_eq!(cancelled[0]["error"]["code"], -32800);
}

#[test]
fn open_change_close_publish_molang_diagnostics() {
    let mut server = Dispatcher::try_new().expect("language server init");
    let open = server.handle(notification(
        "textDocument/didOpen",
        json!({ "textDocument": { "uri": URI, "languageId": "molang", "version": 1, "text": "1 + @" } }),
    ));
    assert_eq!(open[0]["method"], "textDocument/publishDiagnostics");
    assert!(!open[0]["params"]["diagnostics"]
        .as_array()
        .unwrap()
        .is_empty());

    let changed = server.handle(notification(
        "textDocument/didChange",
        json!({
            "textDocument": { "uri": URI, "version": 2 },
            "contentChanges": [{
                "range": { "start": { "line": 0, "character": 0 }, "end": { "line": 0, "character": 5 } },
                "text": "math.sin(90)"
            }]
        }),
    ));
    assert!(changed[0]["params"]["diagnostics"]
        .as_array()
        .unwrap()
        .is_empty());

    let closed = server.handle(notification(
        "textDocument/didClose",
        json!({ "textDocument": { "uri": URI } }),
    ));
    assert!(closed[0]["params"]["diagnostics"]
        .as_array()
        .unwrap()
        .is_empty());
}

#[test]
fn unknown_or_completed_cancellations_do_not_cancel_reused_request_ids() {
    let mut server = Dispatcher::try_new().expect("language server init");
    server.handle(notification("$/cancelRequest", json!({ "id": 42 })));
    let response = server.handle(request(
        42,
        "textDocument/semanticTokens/full",
        json!({ "textDocument": { "uri": URI } }),
    ));
    assert_eq!(response[0]["result"]["data"], json!([]));
    assert!(server
        .handle(notification("$/cancelRequest", json!({ "id": 42 })))
        .is_empty());
    let reused = server.handle(request(
        42,
        "textDocument/semanticTokens/full",
        json!({ "textDocument": { "uri": URI } }),
    ));
    assert_eq!(reused[0]["result"]["data"], json!([]));
}

#[test]
fn stale_document_changes_are_discarded() {
    let mut server = Dispatcher::try_new().expect("language server init");
    server.handle(notification(
        "textDocument/didOpen",
        json!({ "textDocument": { "uri": URI, "languageId": "molang", "version": 2, "text": "1" } }),
    ));
    let stale = server.handle(notification(
        "textDocument/didChange",
        json!({
            "textDocument": { "uri": URI, "version": 1 },
            "contentChanges": [{ "text": "query.anger_level" }]
        }),
    ));
    assert!(stale.is_empty());
    let response = server.handle(request(
        7,
        "textDocument/semanticTokens/full",
        json!({ "textDocument": { "uri": URI } }),
    ));
    assert_eq!(response[0]["result"]["data"], json!([0, 0, 1, 5, 0]));
}

#[test]
fn identifier_references_definition_and_rename_are_project_scoped() {
    let mut server = Dispatcher::try_new().expect("language server init");
    let uri = "file:///workspace/refs.molang";
    server.handle(notification(
        "textDocument/didOpen",
        json!({ "textDocument": { "uri": uri, "languageId": "molang", "version": 1, "text": "variable.foo = 1; variable.foo + 2" } }),
    ));
    let references = server.handle(request(
        50,
        "textDocument/references",
        json!({ "textDocument": { "uri": uri }, "position": { "line": 0, "character": 10 }, "context": { "includeDeclaration": true } }),
    ));
    assert_eq!(references[0]["result"].as_array().unwrap().len(), 2);
    let definition = server.handle(request(
        51,
        "textDocument/definition",
        json!({ "textDocument": { "uri": uri }, "position": { "line": 0, "character": 28 } }),
    ));
    assert!(definition[0]["result"]["range"].is_object());
    let renamed = server.handle(request(
        52,
        "textDocument/rename",
        json!({ "textDocument": { "uri": uri }, "position": { "line": 0, "character": 10 }, "newName": "variable.bar" }),
    ));
    assert_eq!(
        renamed[0]["result"]["changes"].as_object().unwrap().len(),
        1
    );
    assert_eq!(
        renamed[0]["result"]["changes"]
            .as_object()
            .unwrap()
            .values()
            .next()
            .unwrap()
            .as_array()
            .unwrap()
            .len(),
        2
    );
}

#[test]
fn embedded_languages_in_animation_json_support_all_editor_features() {
    let mut server = Dispatcher::try_new().expect("language server init");
    let uri = "file:///workspace/BP/animations/example.json";
    let source = r#"{
  "format_version": "1.8.0",
  "animations": {
    "animation.demo": {

      "timeline": {
        "0.0": ["/tprt @s", "/say hello", "/teleport @s ", "@s demo:event", "1 + @", ""]
      }
    }
  }
}"#;
    let opened = server.handle(notification(
        "textDocument/didOpen",
        json!({ "textDocument": { "uri": uri, "languageId": "jsonc", "version": 1, "text": source } }),
    ));
    let diagnostics = opened[0]["params"]["diagnostics"].as_array().unwrap();
    assert!(diagnostics.iter().any(|diagnostic| {
        diagnostic["code"]
            .as_str()
            .is_some_and(|code| code.starts_with("std/mcfunction/"))
    }));
    assert!(!diagnostics.iter().any(|diagnostic| {
        diagnostic["message"]
            .as_str()
            .is_some_and(|message| message.contains("must start with `/`"))
    }));

    let partial = source.find("tprt").unwrap() + 4;
    let completion = server.handle(request(
        89,
        "textDocument/completion",
        json!({ "textDocument": { "uri": uri }, "position": position_at(source, partial) }),
    ));
    assert!(completion[0]["result"]
        .as_array()
        .unwrap()
        .iter()
        .any(|item| item["label"] == "teleport"));

    let empty = source.rfind("\"\"").unwrap() + 1;
    let completion = server.handle(request(
        90,
        "textDocument/completion",
        json!({ "textDocument": { "uri": uri }, "position": position_at(source, empty) }),
    ));
    assert!(!completion[0]["result"]
        .as_array()
        .unwrap()
        .iter()
        .any(|item| item["label"] == "say"));

    let event = source.find("@s demo:event").unwrap() + "@s".len();
    let completion = server.handle(request(
        901,
        "textDocument/completion",
        json!({ "textDocument": { "uri": uri }, "position": position_at(source, event) }),
    ));
    assert!(!completion[0]["result"]
        .as_array()
        .unwrap()
        .iter()
        .any(|item| item["label"] == "teleport"));
    assert!(!completion[0]["result"]
        .as_array()
        .unwrap()
        .iter()
        .any(|item| item["label"] == "query"
            || item["label"]
                .as_str()
                .is_some_and(|label| label.starts_with("math."))));

    let molang = source.find("1 + @").unwrap() + "1 + @".len();
    let completion = server.handle(request(
        903,
        "textDocument/completion",
        json!({ "textDocument": { "uri": uri }, "position": position_at(source, molang) }),
    ));
    assert!(completion[0]["result"]
        .as_array()
        .unwrap()
        .iter()
        .any(|item| item["label"] == "query"
            || item["label"]
                .as_str()
                .is_some_and(|label| label.starts_with("math."))));

    let say_offset = source.find("say hello").unwrap() + 1;
    let hover = server.handle(request(
        91,
        "textDocument/hover",
        json!({ "textDocument": { "uri": uri }, "position": position_at(source, say_offset) }),
    ));
    assert!(hover[0]["result"].is_object());

    let teleport = source.find("teleport @s ").unwrap() + "teleport @s ".len();
    let signature = server.handle(request(
        92,
        "textDocument/signatureHelp",
        json!({ "textDocument": { "uri": uri }, "position": position_at(source, teleport) }),
    ));
    assert!(signature[0]["result"].is_object());

    let tokens = server.handle(request(
        93,
        "textDocument/semanticTokens/full",
        json!({ "textDocument": { "uri": uri } }),
    ));
    let target = position_at(source, source.find("say hello").unwrap());
    let target_line = target["line"].as_u64().unwrap();
    let target_character = target["character"].as_u64().unwrap();
    let mut line = 0;
    let mut character = 0;
    let mut found_command_token = false;
    let molang_target = position_at(source, source.find("1 + @").unwrap());
    let molang_line = molang_target["line"].as_u64().unwrap();
    let molang_character = molang_target["character"].as_u64().unwrap();
    let mut found_molang_token = false;
    for token in tokens[0]["result"]["data"].as_array().unwrap().chunks(5) {
        let delta_line = token[0].as_u64().unwrap();
        line += delta_line;
        character = if delta_line == 0 {
            character + token[1].as_u64().unwrap()
        } else {
            token[1].as_u64().unwrap()
        };
        found_command_token |=
            line == target_line && character == target_character && token[2] == 3 && token[3] == 0;
        found_molang_token |=
            line == molang_line && character == molang_character && token[2] == 1 && token[3] == 5;
    }
    assert!(found_command_token, "missing mapped command semantic token");
    assert!(found_molang_token, "missing mapped Molang semantic token");

    let timeline_line = target_line as u32;
    let ranged_tokens = server.handle(request(
        931,
        "textDocument/semanticTokens/range",
        json!({
            "textDocument": { "uri": uri },
            "range": {
                "start": { "line": timeline_line, "character": 0 },
                "end": { "line": timeline_line, "character": source.lines().nth(timeline_line as usize).unwrap().len() }
            }
        }),
    ));
    let ranged_entries = semantic_token_entries(&ranged_tokens[0]["result"]);
    assert!(
        ranged_entries
            .iter()
            .any(|&(token_line, _, length, token_type)| {
                token_line == timeline_line && token_type == 0 && length == 3
            }),
        "missing ranged command semantic token"
    );
    assert!(
        ranged_entries
            .iter()
            .any(|&(token_line, _, length, token_type)| {
                token_line == molang_line as u32 && token_type == 5 && length == 1
            }),
        "missing ranged Molang semantic token"
    );

    let schema_cursor = source.find("\n\n      \"timeline\"").unwrap() + 1;
    let schema_completion = server.handle(request(
        94,
        "textDocument/completion",
        json!({ "textDocument": { "uri": uri }, "position": position_at(source, schema_cursor) }),
    ));
    assert!(schema_completion[0]["result"]
        .as_array()
        .unwrap()
        .iter()
        .any(|item| item["label"] == "animation_length"));

    let formatting = server.handle(request(
        95,
        "textDocument/formatting",
        json!({ "textDocument": { "uri": uri }, "options": { "tabSize": 2, "insertSpaces": true } }),
    ));
    assert!(formatting[0]["result"][0]["newText"]
        .as_str()
        .is_some_and(|text| text.contains("\"/say hello\"")));
}

fn assert_open_diagnostic(server: &mut Dispatcher, uri: &str, source: &str, expected: &str) {
    let opened = server.handle(notification(
        "textDocument/didOpen",
        json!({ "textDocument": { "uri": uri, "languageId": "json", "version": 1, "text": source } }),
    ));
    assert!(opened[0]["params"]["diagnostics"]
        .as_array()
        .unwrap()
        .iter()
        .any(|diagnostic| diagnostic["message"]
            .as_str()
            .is_some_and(|message| message.contains(expected))));
}

#[cfg(not(target_arch = "wasm32"))]
#[test]
fn schema_discovered_entity_queue_command_supports_slashless_completion() {
    let mut server = Dispatcher::try_new().expect("language server init");
    let uri = "file:///workspace/BP/entities/example.json";
    let source = r#"{
  "format_version": "1.26.0",
  "minecraft:entity": {
    "description": { "identifier": "demo:example" },
    "events": {
      "demo:run": {
        "queue_command": { "command": ["tprt @s", "/say hello"] }
      }
    }
  }
}"#;
    assert_open_diagnostic(&mut server, uri, source, "must not start with `/`");
    let partial = source.find("tprt").unwrap() + "tprt".len();
    let completion = server.handle(request(
        94,
        "textDocument/completion",
        json!({ "textDocument": { "uri": uri }, "position": position_at(source, partial) }),
    ));
    assert!(completion[0]["result"]
        .as_array()
        .unwrap()
        .iter()
        .any(|item| item["label"] == "teleport"));
}

#[test]
fn command_only_dialogue_fields_still_require_a_slash() {
    let mut server = Dispatcher::try_new().expect("language server init");
    let uri = "file:///workspace/BP/dialogue/example.json";
    let source = r#"{
  "format_version": "1.17.0",
  "minecraft:npc_dialogue": {
    "scenes": [{
      "scene_tag": "demo:example",
      "on_open_commands": ["say hello"]
    }]
  }
}"#;
    assert_open_diagnostic(&mut server, uri, source, "must start with `/`");

    let cursor = source.find("say hello").unwrap() + "say".len();
    let completion = server.handle(request(
        902,
        "textDocument/completion",
        json!({ "textDocument": { "uri": uri }, "position": position_at(source, cursor) }),
    ));
    assert!(completion[0]["result"].as_array().unwrap().is_empty());
}

#[test]
fn json_documents_are_supported_without_molang_parsing() {
    let mut server = Dispatcher::try_new().expect("language server init");
    let notifications = server.handle(notification(
        "textDocument/didOpen",
        json!({ "textDocument": { "uri": "file:///workspace/entity.json", "languageId": "json", "version": 1, "text": "1 + @" } }),
    ));
    assert_eq!(
        notifications[0]["method"],
        "textDocument/publishDiagnostics"
    );
    assert!(notifications[0]["params"]["diagnostics"]
        .as_array()
        .unwrap()
        .iter()
        .any(|diagnostic| diagnostic["code"] == "std/json/syntax"));
}

#[test]
fn embedded_molang_uses_schema_pointer_patterns_for_diagnostics_and_completion() {
    let uri = "file:///workspace/BP/entities/example.json";
    let source = r#"{
  "format_version": "1.21.70",
  "minecraft:entity": {
    "description": { "identifier": "demo:example" },
    "component_groups": {
      "demo:group": { "minecraft:behavior.eat_block": { "success_chance": "1 + @" } }
    }
  }
}"#;
    let mut server = Dispatcher::try_new().expect("language server init");
    let opened = server.handle(notification(
        "textDocument/didOpen",
        json!({ "textDocument": { "uri": uri, "languageId": "json", "version": 1, "text": source } }),
    ));
    let diagnostics = opened[0]["params"]["diagnostics"].as_array().unwrap();
    assert!(
        diagnostics.iter().any(|diagnostic| {
            diagnostic["code"]
                .as_str()
                .is_some_and(|code| code.starts_with("std/molang/"))
        }),
        "diagnostics: {diagnostics:?}"
    );
    let completion = server.handle(request(
        91,
        "textDocument/completion",
        json!({ "textDocument": { "uri": uri }, "position": { "line": 5, "character": 79 } }),
    ));
    let items = completion[0]["result"].as_array().unwrap();
    assert!(
        items.iter().any(|item| {
            item["label"] == "query"
                || item["label"]
                    .as_str()
                    .is_some_and(|label| label.starts_with("math."))
        }),
        "completion items: {items:?}"
    );
}

#[test]
fn json_documents_publish_syntax_diagnostics_and_transformer_completions() {
    let mut server = Dispatcher::try_new().expect("language server init");
    let opened = server.handle(notification(
        "textDocument/didOpen",
        json!({ "textDocument": { "uri": JSON_URI, "languageId": "jsonc", "version": 1, "text": "/**\n * @im\n */\n{\n  \"broken\" 1\n}" } }),
    ));
    let diagnostics = opened[0]["params"]["diagnostics"].as_array().unwrap();
    assert!(diagnostics
        .iter()
        .any(|diagnostic| diagnostic["code"] == "std/json/syntax"));

    let completion = server.handle(request(
        5,
        "textDocument/completion",
        json!({ "textDocument": { "uri": JSON_URI }, "position": { "line": 1, "character": 6 } }),
    ));
    let items = completion_items(&completion[0]);
    let import = items
        .iter()
        .find(|item| item["label"] == "@import")
        .expect("@import completion");
    assert_eq!(
        import["textEdit"]["newText"],
        "@import<omit=${1|true,false|}, array=${2|concat,replace|}>(${3:./base.json})"
    );
    assert_eq!(import["textEdit"]["range"]["start"]["character"], 3);
    assert!(items.iter().any(|item| item["insertTextFormat"] == 2));
}

#[test]
fn transformer_snippets_keep_standard_choice_placeholders() {
    let mut server = Dispatcher::try_new().expect("language server init");
    server.handle(request(6, "initialize", json!({ "capabilities": {} })));
    server.handle(notification(
        "textDocument/didOpen",
        json!({ "textDocument": { "uri": JSON_URI, "languageId": "jsonc", "version": 1, "text": "/**\n * @im\n */\n{}" } }),
    ));
    let completion = server.handle(request(
        7,
        "textDocument/completion",
        json!({ "textDocument": { "uri": JSON_URI }, "position": { "line": 1, "character": 6 } }),
    ));
    let import = completion_items(&completion[0])
        .iter()
        .find(|item| item["label"] == "@import")
        .expect("@import completion");
    assert_eq!(
        import["textEdit"]["newText"],
        "@import<omit=${1|true,false|}, array=${2|concat,replace|}>(${3:./base.json})"
    );
}

#[test]
fn json_syntax_diagnostics_are_actionable_and_recoverable_states_warn() {
    let mut server = Dispatcher::try_new().expect("language server init");
    let uri = "file:///workspace/example.json";
    let opened = server.handle(notification(
        "textDocument/didOpen",
        json!({ "textDocument": { "uri": uri, "languageId": "json", "version": 1, "text": "{ \"name\" true }" } }),
    ));
    let diagnostic = &opened[0]["params"]["diagnostics"][0];
    assert_eq!(diagnostic["code"], "std/json/syntax");
    assert_eq!(diagnostic["severity"], 1);
    // Clients show the help below the message, so the message must not repeat it.
    let message = diagnostic["message"].as_str().unwrap();
    assert!(message.contains("`:`"), "{message}");
    assert!(!message.contains("Insert"), "{message}");
    assert_eq!(diagnostic["data"]["code"], "salp.json.syntax.missing_colon");
    assert_eq!(
        diagnostic["data"]["help"],
        "Insert `:` and then provide the property value."
    );

    let actions = server.handle(request(8, "textDocument/codeAction", json!({
        "textDocument": { "uri": uri },
        "range": { "start": { "line": 0, "character": 0 }, "end": { "line": 0, "character": 13 } },
        "context": { "diagnostics": [diagnostic] }
    })));
    assert_eq!(actions[0]["result"][0]["title"], "Insert missing colon");

    let changed = server.handle(notification(
        "textDocument/didChange",
        json!({ "textDocument": { "uri": uri, "version": 2 }, "contentChanges": [{ "text": "{ \"name\": " }] }),
    ));
    assert_eq!(
        changed[0]["params"]["diagnostics"][0]["code"],
        "std/json/syntax"
    );
    assert_eq!(
        changed[0]["params"]["diagnostics"][0]["data"]["code"],
        "salp.json.syntax.incomplete"
    );
    assert_eq!(changed[0]["params"]["diagnostics"][0]["severity"], 2);
}

#[test]
fn json_completion_is_not_offered_outside_the_leading_transformer_comment() {
    let mut server = Dispatcher::try_new().expect("language server init");
    // This test exercises transformer completion gating, not Bedrock schema
    // validation. Keep it on a generic JSON path so an intentionally
    // incomplete value does not trigger the expensive entity validator.
    let uri = "file:///workspace/example.json";
    server.handle(notification(
        "textDocument/didOpen",
        json!({ "textDocument": { "uri": uri, "languageId": "json", "version": 1, "text": "{ \"name\": \"@im\" }" } }),
    ));
    let completion = server.handle(request(
        6,
        "textDocument/completion",
        json!({ "textDocument": { "uri": uri }, "position": { "line": 0, "character": 15 } }),
    ));
    assert!(completion[0]["result"].as_array().unwrap().is_empty());
}

#[test]
fn json_completion_is_not_offered_after_array_commas_or_inside_values() {
    let mut server = Dispatcher::try_new().expect("language server init");
    let uri = "file:///workspace/BP/manifest.json";
    server.handle(notification(
        "textDocument/didOpen",
        json!({ "textDocument": { "uri": uri, "languageId": "json", "version": 1, "text": "{\n  \"modules\": [\n    \n  ],\n  \"name\": \"demo\"\n}" } }),
    ));
    let array_completion = server.handle(request(
        16,
        "textDocument/completion",
        json!({ "textDocument": { "uri": uri }, "position": { "line": 2, "character": 4 } }),
    ));
    let array_items = array_completion[0]["result"].as_array().unwrap();
    assert!(!array_items
        .iter()
        .any(|item| item["label"] == "format_version"));
    assert!(!array_items.iter().any(|item| item["label"] == "true"));

    let value_completion = server.handle(request(
        17,
        "textDocument/completion",
        json!({ "textDocument": { "uri": uri }, "position": { "line": 4, "character": 16 } }),
    ));
    assert!(value_completion[0]["result"].as_array().unwrap().is_empty());
}

#[test]
fn explicit_completion_still_works_after_a_comma() {
    let mut server = Dispatcher::try_new().expect("language server init");
    let uri = "file:///workspace/BP/manifest.json";
    server.handle(notification(
        "textDocument/didOpen",
        json!({ "textDocument": { "uri": uri, "languageId": "jsonc", "version": 1, "text": "{\n  \"format_version\": \"1.0.0\",\n  \n}" } }),
    ));
    let completion = server.handle(request(
        22,
        "textDocument/completion",
        json!({ "textDocument": { "uri": uri }, "position": { "line": 2, "character": 2 } }),
    ));
    assert!(completion[0]["result"]
        .as_array()
        .unwrap()
        .iter()
        .any(|item| item["label"] == "header"));
}

#[test]
fn transformer_completion_requires_an_at_marker() {
    let mut server = Dispatcher::try_new().expect("language server init");
    let uri = "file:///workspace/example.jsonc";
    server.handle(notification(
        "textDocument/didOpen",
        json!({ "textDocument": { "uri": uri, "languageId": "jsonc", "version": 1, "text": "/**\n * \n */\n{}" } }),
    ));
    let completion = server.handle(request(
        18,
        "textDocument/completion",
        json!({ "textDocument": { "uri": uri }, "position": { "line": 1, "character": 3 } }),
    ));
    assert!(completion[0]["result"].as_array().unwrap().is_empty());
}

#[test]
fn generic_json_gets_schema_less_property_and_value_completions() {
    let mut server = Dispatcher::try_new().expect("language server init");
    let uri = "file:///workspace/example.json";
    server.handle(notification(
        "textDocument/didOpen",
        json!({ "textDocument": { "uri": uri, "languageId": "json", "version": 1, "text": "[{\"name\":\"demo\"}, {\n  \n}]" } }),
    ));
    let property_completion = server.handle(request(
        23,
        "textDocument/completion",
        json!({ "textDocument": { "uri": uri }, "position": { "line": 1, "character": 2 } }),
    ));
    assert!(property_completion[0]["result"]
        .as_array()
        .unwrap()
        .iter()
        .any(|item| item["label"] == "name"));

    server.handle(notification(
        "textDocument/didChange",
        json!({ "textDocument": { "uri": uri, "version": 2 }, "contentChanges": [{ "text": "{\n  \"enabled\": \n}" }] }),
    ));
    let value_completion = server.handle(request(
        24,
        "textDocument/completion",
        json!({ "textDocument": { "uri": uri }, "position": { "line": 1, "character": 14 } }),
    ));
    assert!(value_completion[0]["result"]
        .as_array()
        .unwrap()
        .iter()
        .any(|item| item["label"] == "true"));
}

#[test]
fn generic_json_completions_are_suppressed_inside_comments() {
    let mut server = Dispatcher::try_new().expect("language server init");
    let uri = "file:///workspace/example.jsonc";
    server.handle(notification(
        "textDocument/didOpen",
        json!({ "textDocument": { "uri": uri, "languageId": "jsonc", "version": 1, "text": "{\n  // add a property here\n}" } }),
    ));
    let completion = server.handle(request(
        25,
        "textDocument/completion",
        json!({ "textDocument": { "uri": uri }, "position": { "line": 1, "character": 22 } }),
    ));
    assert!(completion[0]["result"].as_array().unwrap().is_empty());
}

#[test]
fn json_property_completions_work_after_comments() {
    let mut server = Dispatcher::try_new().expect("language server init");
    let uri = "file:///workspace/BP/manifest.json";
    let source = "{\n  // add a property here\n  \n}";
    server.handle(notification(
        "textDocument/didOpen",
        json!({ "textDocument": { "uri": uri, "languageId": "jsonc", "version": 1, "text": source } }),
    ));
    let completion = server.handle(request(
        30,
        "textDocument/completion",
        json!({ "textDocument": { "uri": uri }, "position": { "line": 2, "character": 2 } }),
    ));
    assert!(completion[0]["result"]
        .as_array()
        .unwrap()
        .iter()
        .any(|item| item["label"] == "format_version"));
}

#[test]
fn schema_context_does_not_offer_invalid_generic_literals() {
    let mut server = Dispatcher::try_new().expect("language server init");
    let uri = "file:///workspace/BP/manifest.json";
    server.handle(notification(
        "textDocument/didOpen",
        json!({ "textDocument": { "uri": uri, "languageId": "json", "version": 1, "text": "{\n  \"format_version\": \n}" } }),
    ));
    let completion = server.handle(request(
        26,
        "textDocument/completion",
        json!({ "textDocument": { "uri": uri }, "position": { "line": 1, "character": 20 } }),
    ));
    let items = completion[0]["result"].as_array().unwrap();
    assert!(!items.iter().any(|item| {
        matches!(
            item["label"].as_str(),
            Some("true") | Some("false") | Some("null") | Some("{}") | Some("[]")
        )
    }));
}

#[test]
fn completion_edits_add_separators_only_when_another_member_follows() {
    let mut server = Dispatcher::try_new().expect("language server init");
    let uri = "file:///workspace/BP/manifest.json";
    let source = "{\n  \"format_version\": \"1.0.0\",\n  \n  \"header\": {}\n}";
    server.handle(notification(
        "textDocument/didOpen",
        json!({ "textDocument": { "uri": uri, "languageId": "json", "version": 1, "text": source } }),
    ));
    let before_next_member = server.handle(request(
        27,
        "textDocument/completion",
        json!({ "textDocument": { "uri": uri }, "position": { "line": 2, "character": 2 } }),
    ));
    let item = before_next_member[0]["result"]
        .as_array()
        .unwrap()
        .iter()
        .find(|item| item["label"] == "modules")
        .unwrap();
    assert_eq!(item["textEdit"]["newText"], "\"modules\": [${1}],${0}");

    server.handle(notification(
        "textDocument/didChange",
        json!({ "textDocument": { "uri": uri, "version": 2 }, "contentChanges": [{ "text": "{\n  \"format_version\": \"1.0.0\",\n  \n}" }] }),
    ));
    let before_close = server.handle(request(
        28,
        "textDocument/completion",
        json!({ "textDocument": { "uri": uri }, "position": { "line": 2, "character": 2 } }),
    ));
    let item = before_close[0]["result"]
        .as_array()
        .unwrap()
        .iter()
        .find(|item| item["label"] == "header")
        .unwrap();
    assert_eq!(item["textEdit"]["newText"], "\"header\": {${1}}${0}");
}

#[test]
fn schema_literal_completions_use_the_property_type() {
    let mut server = Dispatcher::try_new().expect("language server init");
    let uri = "file:///workspace/BP/blocks/example.json";
    let source = "{\n  \"format_version\": \"1.20.0\",\n  \"minecraft:block\": {\n    \"description\": {\n      \"identifier\": \"demo:block\",\n      \"is_experimental\": \n    }\n  }\n}";
    server.handle(notification(
        "textDocument/didOpen",
        json!({ "textDocument": { "uri": uri, "languageId": "json", "version": 1, "text": source } }),
    ));
    let completion = server.handle(request(
        29,
        "textDocument/completion",
        json!({ "textDocument": { "uri": uri }, "position": { "line": 5, "character": 27 } }),
    ));
    let labels = completion[0]["result"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|item| item["label"].as_str())
        .collect::<Vec<_>>();
    assert!(labels.contains(&"true"));
    assert!(!labels
        .iter()
        .any(|label| ["null", "{}", "[]"].contains(label)));
}

#[test]
fn schema_value_completions_preserve_mixed_literals_and_false() {
    let mut server = Dispatcher::try_new().expect("language server init");
    let uri = "file:///workspace/RP/animations/example.json";
    let source = r#"{
  "format_version": "1.21.0",
  "animations": { "animation.demo.walk": { "loop": "" } }
}"#;
    server.handle(notification(
        "textDocument/didOpen",
        json!({ "textDocument": { "uri": uri, "languageId": "json", "version": 1, "text": source } }),
    ));
    let offset = source.find("\"\"").unwrap() + 1;
    let completion = server.handle(request(
        35,
        "textDocument/completion",
        json!({ "textDocument": { "uri": uri }, "position": position_at(source, offset) }),
    ));
    let items = completion[0]["result"].as_array().unwrap();
    for label in ["false", "hold_on_last_frame"] {
        assert!(
            items.iter().any(|item| item["label"] == label),
            "missing {label}: {items:?}"
        );
    }
    let boolean = items.iter().find(|item| item["label"] == "true").unwrap();
    assert_eq!(boolean["textEdit"]["newText"], "true");
}

#[test]
fn texture_atlas_value_completions_are_prefix_filtered_and_bounded() {
    let mut server = Dispatcher::try_new().expect("language server init");
    server.handle(request(1, "initialize", json!({ "capabilities": {} })));

    for (index, file_name) in ["item_texture.json", "terrain_texture.json"]
        .into_iter()
        .enumerate()
    {
        let uri = format!("file:///workspace/RP/textures/{file_name}");
        let source = r#"{
  "texture_data": {
    "demo:item": { "textures": "textures/" }
  }
}"#;
        server.handle(notification(
            "textDocument/didOpen",
            json!({
                "textDocument": {
                    "uri": uri,
                    "languageId": "json",
                    "version": 1,
                    "text": source
                }
            }),
        ));
        let cursor = source.find("textures/").unwrap() + "textures/".len();
        let completion = server.handle(request(
            10 + index as i32,
            "textDocument/completion",
            json!({
                "textDocument": { "uri": uri },
                "position": position_at(source, cursor)
            }),
        ));
        let result = &completion[0]["result"];
        assert_eq!(result["isIncomplete"], true, "{file_name}");
        let items = result["items"].as_array().unwrap();
        assert_eq!(items.len(), 512, "{file_name}");
        assert!(items.iter().all(|item| {
            item["label"]
                .as_str()
                .is_some_and(|label| label.starts_with("textures/"))
        }));
    }
}

#[test]
fn schema_value_completion_works_after_a_complete_quoted_value() {
    let mut server = Dispatcher::try_new().expect("language server init");
    let uri = "file:///workspace/RP/animations/example.json";
    let source = r#"{
  "format_version": "1.21.0",
  "animations": { "animation.demo.walk": { "loop": "hold" } }
}"#;
    server.handle(notification(
        "textDocument/didOpen",
        json!({ "textDocument": { "uri": uri, "languageId": "json", "version": 1, "text": source } }),
    ));
    let value_start = source.find("\"hold\"").unwrap();
    let offset = value_start + "\"hold\"".len();
    let completion = server.handle(request(
        353,
        "textDocument/completion",
        json!({ "textDocument": { "uri": uri }, "position": position_at(source, offset) }),
    ));
    let items = completion[0]["result"].as_array().unwrap();
    assert_eq!(
        items
            .iter()
            .map(|item| item["label"].clone())
            .collect::<Vec<_>>(),
        vec![json!("hold_on_last_frame")]
    );
    let line_start = source[..value_start]
        .rfind('\n')
        .map_or(0, |index| index + 1);
    let expected_end = value_start - line_start + "\"hold\"".len();
    assert_eq!(
        items[0]["textEdit"]["range"]["end"]["character"],
        json!(expected_end)
    );
}

#[test]
fn json_completions_fuzzy_filter_unquoted_property_and_value_queries() {
    let mut server = Dispatcher::try_new().expect("language server init");
    let manifest_uri = "file:///workspace/BP/manifest.json";
    let manifest_source = "{\n  fvr\n}";
    server.handle(notification(
        "textDocument/didOpen",
        json!({ "textDocument": { "uri": manifest_uri, "languageId": "json", "version": 1, "text": manifest_source } }),
    ));
    let property_offset = manifest_source.find("fvr").unwrap() + "fvr".len();
    let property_completion = server.handle(request(
        351,
        "textDocument/completion",
        json!({ "textDocument": { "uri": manifest_uri }, "position": position_at(manifest_source, property_offset) }),
    ));
    let property_items = property_completion[0]["result"].as_array().unwrap();
    assert_eq!(
        property_items
            .iter()
            .map(|item| item["label"].clone())
            .collect::<Vec<_>>(),
        vec![json!("format_version")]
    );
    assert_eq!(
        property_items[0]["textEdit"]["newText"],
        "\"format_version\": ${1:1}${0}"
    );

    let animation_uri = "file:///workspace/RP/animations/example.json";
    let animation_source = r#"{
  "format_version": "1.21.0",
  "animations": { "animation.demo.walk": { "loop": hlf } }
}"#;
    server.handle(notification(
        "textDocument/didOpen",
        json!({ "textDocument": { "uri": animation_uri, "languageId": "json", "version": 1, "text": animation_source } }),
    ));
    let value_offset = animation_source.find("hlf").unwrap() + "hlf".len();
    let value_completion = server.handle(request(
        352,
        "textDocument/completion",
        json!({ "textDocument": { "uri": animation_uri }, "position": position_at(animation_source, value_offset) }),
    ));
    let value_items = value_completion[0]["result"].as_array().unwrap();
    assert_eq!(
        value_items
            .iter()
            .map(|item| item["label"].clone())
            .collect::<Vec<_>>(),
        vec![json!("hold_on_last_frame")]
    );
    assert_eq!(
        value_items[0]["textEdit"]["newText"],
        "\"hold_on_last_frame\""
    );
}

#[test]
fn generated_schema_refs_supply_project_values_without_heuristic_duplicates() {
    let root =
        std::env::temp_dir().join(format!("salp-lsp-generated-values-{}", std::process::id()));
    std::fs::create_dir_all(root.join("BP/scripts")).unwrap();
    std::fs::create_dir_all(root.join("RP/models/entity")).unwrap();
    std::fs::write(
        root.join("config.json"),
        r#"{"name":"test","targetVersion":"1.21.120","packs":{"bp":"BP","rp":"RP"},"salp":{}}"#,
    )
    .unwrap();
    let script_uri = format!("file://{}", root.join("BP/scripts/components.js").display());
    let block_uri = format!("file://{}", root.join("BP/blocks/example.json").display());
    std::fs::write(
        root.join("RP/models/entity/astro.json"),
        r#"{"minecraft:geometry":[{"description":{"identifier":"geometry.demo.astro"}}]}"#,
    )
    .unwrap();
    let mut server = native_server(&root);
    server.handle(notification(
        "textDocument/didOpen",
        json!({ "textDocument": { "uri": script_uri, "languageId": "javascript", "version": 1, "text": "blockComponentRegistry.registerCustomComponent('demo:activate', {});" } }),
    ));
    let source = r#"{
  "format_version": "1.21.120",
  "minecraft:block": { "components": { "minecraft:geometry": "" } }
}"#;
    server.handle(notification(
        "textDocument/didOpen",
        json!({ "textDocument": { "uri": block_uri, "languageId": "json", "version": 1, "text": source } }),
    ));
    let offset = source.find("\"\"").unwrap() + 1;
    let completion = server.handle(request(
        36,
        "textDocument/completion",
        json!({ "textDocument": { "uri": block_uri }, "position": position_at(source, offset) }),
    ));
    let items = completion[0]["result"].as_array().unwrap();
    assert_eq!(
        items
            .iter()
            .filter(|item| item["label"] == "geometry.demo.astro")
            .count(),
        1
    );

    let property_source = "{\n  \"format_version\": \"1.21.120\",\n  \"minecraft:block\": {\n    \"components\": { \"demo:\" }\n  }\n}";
    server.handle(notification(
        "textDocument/didChange",
        json!({ "textDocument": { "uri": block_uri, "version": 2 }, "contentChanges": [{ "text": property_source }] }),
    ));
    let property_offset = property_source.find("demo:").unwrap() + "demo:".len();
    let property_completion = server.handle(request(
        37,
        "textDocument/completion",
        json!({ "textDocument": { "uri": block_uri }, "position": position_at(property_source, property_offset) }),
    ));
    assert!(property_completion[0]["result"]
        .as_array()
        .unwrap()
        .iter()
        .any(|item| item["label"] == "demo:activate"));
    std::fs::remove_dir_all(root).unwrap();
}

#[test]
fn json_editor_model_exposes_schema_properties_for_visual_clients() {
    let mut server = Dispatcher::try_new().expect("language server init");
    let uri = "file:///workspace/BP/blocks/editor.json";
    let source = r#"{
  "format_version": "1.20.0",
  "minecraft:block": {
    "description": {
      "identifier": "demo:editor"
    }
  }
}"#;
    server.handle(notification(
        "textDocument/didOpen",
        json!({ "textDocument": { "uri": uri, "languageId": "json", "version": 1, "text": source } }),
    ));
    let root = json_editor_model(&server, uri, "", false);
    assert_eq!(root["fileType"], "block");
    assert!(root["valid"].as_bool().unwrap());
    assert!(root["properties"]
        .as_array()
        .unwrap()
        .iter()
        .any(|property| property["name"] == "minecraft:block"));

    let description = json_editor_model(&server, uri, "/minecraft:block/description", false);
    assert!(description["properties"]
        .as_array()
        .unwrap()
        .iter()
        .any(|property| property["name"] == "identifier"));
}

#[test]
fn json_editor_model_marks_entity_component_groups_as_dynamic() {
    let mut server = Dispatcher::try_new().expect("language server init");
    let uri = "file:///workspace/BP/entities/editor.json";
    let source = r#"{
  "format_version": "1.21.70",
  "minecraft:entity": {
    "description": { "identifier": "demo:editor" },
    "component_groups": {}
  }
}"#;
    server.handle(notification(
        "textDocument/didOpen",
        json!({ "textDocument": { "uri": uri, "languageId": "json", "version": 1, "text": source } }),
    ));
    let model = json_editor_model(&server, uri, "/minecraft:entity/component_groups", false);
    assert_eq!(model["fileType"], "entity");
    assert_eq!(model["allowsDynamicProperties"], true);
    assert!(model["dynamicProperties"]["value_types"]
        .as_array()
        .unwrap()
        .iter()
        .any(|value| value == "object"));

    let entity = json_editor_model(&server, uri, "/minecraft:entity", false);
    let component_groups = entity["properties"]
        .as_array()
        .unwrap()
        .iter()
        .find(|property| property["name"] == "component_groups")
        .expect("component_groups should be offered at the entity level");
    assert!(component_groups["types"]
        .as_array()
        .unwrap()
        .iter()
        .any(|value| value == "object"));
    assert!(component_groups["dynamic"].is_object());
}

#[test]
fn string_enum_completion_inside_quotes_does_not_reinsert_quotes() {
    let mut server = Dispatcher::try_new().expect("language server init");
    let uri = "file:///workspace/BP/manifest.json";
    let source = "{\n  \"modules\": [{\n    \"type\": \"\"\n  }]\n}";
    server.handle(notification(
        "textDocument/didOpen",
        json!({ "textDocument": { "uri": uri, "languageId": "json", "version": 1, "text": source } }),
    ));
    let completion = server.handle(request(
        31,
        "textDocument/completion",
        json!({ "textDocument": { "uri": uri }, "position": { "line": 2, "character": 13 } }),
    ));
    let item = completion[0]["result"]
        .as_array()
        .unwrap()
        .iter()
        .find(|item| item["label"] == "resources")
        .unwrap();
    assert_eq!(item["textEdit"]["newText"], "resources\"");
    assert_eq!(item["textEdit"]["range"]["end"]["character"], 14);
}

#[test]
fn nested_properties_do_not_hide_root_properties_from_completion() {
    let mut server = Dispatcher::try_new().expect("language server init");
    let uri = "file:///workspace/BP/manifest.json";
    server.handle(notification(
        "textDocument/didOpen",
        json!({ "textDocument": { "uri": uri, "languageId": "json", "version": 1, "text": "{\n  \"header\": {\n    \"name\": \"demo\"\n  },\n  \n}" } }),
    ));
    let completion = server.handle(request(
        19,
        "textDocument/completion",
        json!({ "textDocument": { "uri": uri }, "position": { "line": 4, "character": 2 } }),
    ));
    let items = completion[0]["result"].as_array().unwrap();
    assert!(items.iter().any(|item| item["label"] == "format_version"));
}

#[test]
fn manifest_documents_receive_bundled_schema_diagnostics() {
    let mut server = Dispatcher::try_new().expect("language server init");
    let opened = server.handle(notification(
        "textDocument/didOpen",
        json!({ "textDocument": { "uri": "file:///workspace/BP/manifest.json", "languageId": "json", "version": 1, "text": "{\"format_version\":2,\"header\":{},\"modules\":[]}" } }),
    ));
    let diagnostics = opened[0]["params"]["diagnostics"].as_array().unwrap();
    assert!(diagnostics
        .iter()
        .any(|diagnostic| diagnostic["code"] == "std/schema/missing-property"));
}

#[test]
fn manifest_documents_receive_schema_property_completions() {
    let mut server = Dispatcher::try_new().expect("language server init");
    let uri = "file:///workspace/BP/manifest.json";
    server.handle(notification(
        "textDocument/didOpen",
        json!({ "textDocument": { "uri": uri, "languageId": "json", "version": 1, "text": "{\n  \n}" } }),
    ));
    let completion = server.handle(request(
        7,
        "textDocument/completion",
        json!({ "textDocument": { "uri": uri }, "position": { "line": 1, "character": 2 } }),
    ));
    let items = completion[0]["result"].as_array().unwrap();
    assert!(items.iter().any(|item| item["label"] == "format_version"));
    assert!(items.iter().any(|item| item["label"] == "header"));
}

#[test]
fn manifest_property_completion_replaces_an_opening_quote() {
    let mut server = Dispatcher::try_new().expect("language server init");
    let uri = "file:///workspace/BP/manifest.json";
    server.handle(notification(
        "textDocument/didOpen",
        json!({ "textDocument": { "uri": uri, "languageId": "jsonc", "version": 1, "text": "{\n  \"\n}" } }),
    ));
    let completion = server.handle(request(
        8,
        "textDocument/completion",
        json!({ "textDocument": { "uri": uri }, "position": { "line": 1, "character": 3 } }),
    ));
    let item = completion[0]["result"]
        .as_array()
        .unwrap()
        .iter()
        .find(|item| item["label"] == "format_version")
        .expect("format_version completion");
    assert_eq!(item["textEdit"]["range"]["start"]["character"], 2);
    assert_eq!(
        item["textEdit"]["newText"],
        "\"format_version\": ${1:1}${0}"
    );
}

#[test]
fn property_completion_replaces_the_full_key_and_preserves_an_existing_value() {
    let mut server = Dispatcher::try_new().expect("language server init");
    let uri = "file:///workspace/BP/manifest.json";
    let cases = [
        (
            "{\n  \"formXXX_version\": 2\n}",
            "form",
            "{\n  \"format_version\": 2\n}",
        ),
        (
            "{\n  formXXX_version: 2\n}",
            "form",
            "{\n  \"format_version\": 2\n}",
        ),
        (
            "{\n  formXXX_version:2\n}",
            "form",
            "{\n  \"format_version\":2\n}",
        ),
        (
            "{\n  \"format_version\": 2\n}",
            "format",
            "{\n  \"format_version\": 2\n}",
        ),
    ];

    for (index, (source, prefix, expected)) in cases.into_iter().enumerate() {
        let version = index as i32 + 1;
        server.handle(jsonc_update(uri, version, source));
        let offset = source.find(prefix).unwrap() + prefix.len();
        let completion = server.handle(request(
            800 + version,
            "textDocument/completion",
            json!({ "textDocument": { "uri": uri }, "position": position_at(source, offset) }),
        ));
        let item = completion[0]["result"]
            .as_array()
            .unwrap()
            .iter()
            .find(|item| item["label"] == "format_version")
            .unwrap_or_else(|| panic!("format_version completion for {source:?}"));
        assert_eq!(
            item["insertTextFormat"], 1,
            "an existing colon keeps the value and does not need a snippet: {source:?}, {item:?}"
        );
        assert_eq!(apply_completion_text_edit(source, item), expected);
    }
}

#[test]
fn namespaced_property_completion_preserves_a_value_without_spacing() {
    let mut server = Dispatcher::try_new().expect("language server init");
    let uri = "file:///workspace/BP/blocks/example.json";
    let source = r#"{
  "format_version": "1.21.120",
  "minecraft:block": {
    "description": { "identifier": "demo:example" },
    "components": { mineXXXcraft:geometry:{} }
  }
}"#;
    server.handle(notification(
        "textDocument/didOpen",
        json!({ "textDocument": { "uri": uri, "languageId": "jsonc", "version": 1, "text": source } }),
    ));
    let offset = source.find("mineXXX").unwrap() + "mine".len();
    let completion = server.handle(request(
        805,
        "textDocument/completion",
        json!({ "textDocument": { "uri": uri }, "position": position_at(source, offset) }),
    ));
    let item = completion[0]["result"]
        .as_array()
        .unwrap()
        .iter()
        .find(|item| item["label"] == "minecraft:geometry")
        .expect("minecraft:geometry completion");
    assert_eq!(item["insertTextFormat"], 1);
    assert_eq!(
        apply_completion_text_edit(source, item),
        source.replace("mineXXXcraft:geometry", "\"minecraft:geometry\"")
    );

    let plain_key = source.replace("mineXXXcraft:geometry", "mineXXX");
    server.handle(notification(
        "textDocument/didChange",
        json!({
            "textDocument": { "uri": uri, "version": 2 },
            "contentChanges": [{ "text": plain_key }]
        }),
    ));
    let offset = plain_key.find("mineXXX").unwrap() + "mine".len();
    let completion = server.handle(request(
        806,
        "textDocument/completion",
        json!({ "textDocument": { "uri": uri }, "position": position_at(&plain_key, offset) }),
    ));
    let item = completion[0]["result"]
        .as_array()
        .unwrap()
        .iter()
        .find(|item| item["label"] == "minecraft:geometry")
        .expect("minecraft:geometry completion over a plain partial key");
    assert_eq!(item["insertTextFormat"], 1);
    assert_eq!(
        apply_completion_text_edit(&plain_key, item),
        source.replace("mineXXXcraft:geometry", "\"minecraft:geometry\"")
    );

    let misspelled_namespace = source.replace("mineXXXcraft:geometry", "mineXXXcraft:geoXXXmetry");
    server.handle(notification(
        "textDocument/didChange",
        json!({
            "textDocument": { "uri": uri, "version": 3 },
            "contentChanges": [{ "text": misspelled_namespace }]
        }),
    ));
    let offset = misspelled_namespace.find("mineXXX").unwrap() + "mine".len();
    let completion = server.handle(request(
        807,
        "textDocument/completion",
        json!({ "textDocument": { "uri": uri }, "position": position_at(&misspelled_namespace, offset) }),
    ));
    let item = completion[0]["result"]
        .as_array()
        .unwrap()
        .iter()
        .find(|item| item["label"] == "minecraft:geometry")
        .expect("minecraft:geometry completion over a misspelled namespaced key");
    assert_eq!(item["insertTextFormat"], 1);
    assert_eq!(
        apply_completion_text_edit(&misspelled_namespace, item),
        source.replace("mineXXXcraft:geometry", "\"minecraft:geometry\"")
    );
}

#[test]
fn string_completion_replaces_quoted_and_unquoted_suffixes() {
    let mut server = Dispatcher::try_new().expect("language server init");
    let uri = "file:///workspace/BP/manifest.json";
    let cases = [
        (
            "{\n  \"modules\": [{ \"type\": \"resouXXX\" }]\n}",
            "resou",
            "{\n  \"modules\": [{ \"type\": \"resources\" }]\n}",
        ),
        (
            "{\n  \"modules\": [{ \"type\": resouXXX }]\n}",
            "resou",
            "{\n  \"modules\": [{ \"type\": \"resources\" }]\n}",
        ),
        (
            "{\n  \"modules\": [{ type: resouXXX }]\n}",
            "resou",
            "{\n  \"modules\": [{ type: \"resources\" }]\n}",
        ),
        (
            "{\n  \"modules\": [{ type: \"resouXXX\" }]\n}",
            "resou",
            "{\n  \"modules\": [{ type: \"resources\" }]\n}",
        ),
    ];

    for (index, (source, prefix, expected)) in cases.into_iter().enumerate() {
        let version = index as i32 + 1;
        server.handle(jsonc_update(uri, version, source));
        let offset = source.find(prefix).unwrap() + prefix.len();
        let completion = server.handle(request(
            810 + version,
            "textDocument/completion",
            json!({ "textDocument": { "uri": uri }, "position": position_at(source, offset) }),
        ));
        let item = completion[0]["result"]
            .as_array()
            .unwrap()
            .iter()
            .find(|item| item["label"] == "resources")
            .unwrap_or_else(|| panic!("resources completion for {source:?}"));
        assert_eq!(apply_completion_text_edit(source, item), expected);
    }
}

#[test]
fn unterminated_quoted_string_completion_does_not_replace_following_lines() {
    let mut server = Dispatcher::try_new().expect("language server init");
    let uri = "file:///workspace/BP/manifest.json";
    let source = "{\n  \"modules\": [{\n    \"type\": \"resou\n  }],\n  \"header\": {}\n}";
    server.handle(notification(
        "textDocument/didOpen",
        json!({ "textDocument": { "uri": uri, "languageId": "jsonc", "version": 1, "text": source } }),
    ));
    let offset = source.find("resou").unwrap() + "resou".len();
    let completion = server.handle(request(
        820,
        "textDocument/completion",
        json!({ "textDocument": { "uri": uri }, "position": position_at(source, offset) }),
    ));
    let item = completion[0]["result"]
        .as_array()
        .unwrap()
        .iter()
        .find(|item| item["label"] == "resources")
        .expect("resources completion for an unterminated string");
    assert_eq!(
        apply_completion_text_edit(source, item),
        "{\n  \"modules\": [{\n    \"type\": \"resources\"\n  }],\n  \"header\": {}\n}"
    );
}

#[test]
fn namespaced_string_completion_keeps_the_namespace_and_replaces_the_suffix() {
    let mut server = Dispatcher::try_new().expect("language server init");
    let uri = "file:///workspace/BP/biomes/example.json";
    let source = r#"{
  "format_version": "1.26.0",
  "minecraft:biome": {
    "description": { "identifier": "demo:example" },
    "components": {
      "minecraft:replace_biomes": {
        "replacements": [{ "dimension": "minecraft:overXXXworld" }]
      }
    }
  }
}"#;
    server.handle(notification(
        "textDocument/didOpen",
        json!({ "textDocument": { "uri": uri, "languageId": "json", "version": 1, "text": source } }),
    ));
    let offset = source.find("minecraft:overXXX").unwrap() + "minecraft:over".len();
    let completion = server.handle(request(
        830,
        "textDocument/completion",
        json!({ "textDocument": { "uri": uri }, "position": position_at(source, offset) }),
    ));
    let item = completion[0]["result"]
        .as_array()
        .unwrap()
        .iter()
        .find(|item| item["label"] == "minecraft:overworld")
        .expect("minecraft:overworld completion");
    assert_eq!(
        apply_completion_text_edit(source, item),
        source.replace("minecraft:overXXXworld", "minecraft:overworld")
    );

    let unquoted = source.replace("\"minecraft:overXXXworld\"", "minecraft:overXXXworld");
    server.handle(notification(
        "textDocument/didChange",
        json!({
            "textDocument": { "uri": uri, "version": 2 },
            "contentChanges": [{ "text": unquoted }]
        }),
    ));
    let offset = unquoted.find("minecraft:overXXX").unwrap() + "minecraft:over".len();
    let completion = server.handle(request(
        831,
        "textDocument/completion",
        json!({ "textDocument": { "uri": uri }, "position": position_at(&unquoted, offset) }),
    ));
    let item = completion[0]["result"]
        .as_array()
        .unwrap()
        .iter()
        .find(|item| item["label"] == "minecraft:overworld")
        .expect("minecraft:overworld completion without quotes");
    assert_eq!(
        apply_completion_text_edit(&unquoted, item),
        source.replace("minecraft:overXXXworld", "minecraft:overworld")
    );

    let unquoted_property = unquoted.replace("\"dimension\"", "dimension");
    server.handle(notification(
        "textDocument/didChange",
        json!({
            "textDocument": { "uri": uri, "version": 3 },
            "contentChanges": [{ "text": unquoted_property }]
        }),
    ));
    let offset = unquoted_property.find("minecraft:overXXX").unwrap() + "minecraft:over".len();
    let completion = server.handle(request(
        832,
        "textDocument/completion",
        json!({ "textDocument": { "uri": uri }, "position": position_at(&unquoted_property, offset) }),
    ));
    let item = completion[0]["result"]
        .as_array()
        .unwrap()
        .iter()
        .find(|item| item["label"] == "minecraft:overworld")
        .expect("minecraft:overworld completion after an unquoted property");
    assert_eq!(
        apply_completion_text_edit(&unquoted_property, item),
        unquoted_property.replace("minecraft:overXXXworld", "\"minecraft:overworld\"")
    );
}

#[test]
fn generic_value_completion_supports_a_namespaced_unquoted_property() {
    let mut server = Dispatcher::try_new().expect("language server init");
    let uri = "file:///workspace/example.json";
    let source = "{ minecraft:enabled: trXXXue }";
    server.handle(notification(
        "textDocument/didOpen",
        json!({ "textDocument": { "uri": uri, "languageId": "json", "version": 1, "text": source } }),
    ));
    let offset = source.find("trXXX").unwrap() + "tr".len();
    let completion = server.handle(request(
        833,
        "textDocument/completion",
        json!({ "textDocument": { "uri": uri }, "position": position_at(source, offset) }),
    ));
    let item = completion_items(&completion[0])
        .iter()
        .find(|item| item["label"] == "true")
        .expect("true completion after a namespaced unquoted property");
    assert_eq!(
        apply_completion_text_edit(source, item),
        "{ minecraft:enabled: true }"
    );
}

#[test]
fn absolute_bedrock_paths_receive_schema_property_completions() {
    let mut server = Dispatcher::try_new().expect("language server init");
    let uri = "file:///workspace/My%20BP/entities/cow.json";
    server.handle(notification(
        "textDocument/didOpen",
        json!({ "textDocument": { "uri": uri, "languageId": "jsonc", "version": 1, "text": "{\n  \"minecraft:entity\": {},\n  \n}" } }),
    ));
    let completion = server.handle(request(
        9,
        "textDocument/completion",
        json!({ "textDocument": { "uri": uri }, "position": { "line": 2, "character": 2 } }),
    ));
    let items = completion[0]["result"].as_array().unwrap();
    assert!(items.iter().any(|item| item["label"] == "format_version"));
    assert!(!items.iter().any(|item| item["label"] == "minecraft:entity"));
}

#[test]
fn entity_root_property_completion_works_inside_empty_quoted_property_name() {
    let source = "{\n\t\"\"\n}";
    let completion = empty_key_completion(source, 303, 304);
    let item = completion_items(&completion[0])
        .iter()
        .find(|item| item["label"] == "format_version")
        .expect("format_version completion inside an empty quoted property");
    assert_eq!(item["textEdit"]["range"]["start"]["character"], 1);
    assert_eq!(item["textEdit"]["range"]["end"]["character"], 3);
}

#[test]
fn jsonc_bedrock_paths_receive_schema_property_completions() {
    let mut server = Dispatcher::try_new().expect("language server init");
    let uri = "file:///workspace/BP/entities/cow.jsonc";
    server.handle(notification(
        "textDocument/didOpen",
        json!({ "textDocument": { "uri": uri, "languageId": "jsonc", "version": 1, "text": "{\n  \"minecraft:entity\": {},\n  \n}" } }),
    ));
    let completion = server.handle(request(
        10,
        "textDocument/completion",
        json!({ "textDocument": { "uri": uri }, "position": { "line": 2, "character": 2 } }),
    ));
    let items = completion[0]["result"].as_array().unwrap();
    assert!(items.iter().any(|item| item["label"] == "format_version"));
}

#[test]
fn nested_json_schema_completions_follow_the_cursor_object() {
    let mut server = Dispatcher::try_new().expect("language server init");
    let uri = "file:///workspace/BP/blocks/example.json";
    server.handle(notification(
        "textDocument/didOpen",
        json!({ "textDocument": { "uri": uri, "languageId": "json", "version": 1, "text": "{\n  \"minecraft:block\": {\n    \"components\": {\n      \"\n    }\n  }\n}" } }),
    ));
    let completion = server.handle(request(
        11,
        "textDocument/completion",
        json!({ "textDocument": { "uri": uri }, "position": { "line": 3, "character": 7 } }),
    ));
    let items = completion[0]["result"].as_array().unwrap();
    assert!(!items.is_empty());
    assert!(!items.iter().any(|item| item["label"] == "format_version"));
}

#[test]
fn block_component_completions_work_inside_partial_quoted_property_names() {
    let mut server = Dispatcher::try_new().expect("language server init");
    let uri = "file:///workspace/BP/blocks/example.json";
    let source =
        "{\n  \"minecraft:block\": {\n    \"components\": {\n      \"minecraft:\"\n    }\n  }\n}";
    server.handle(notification(
        "textDocument/didOpen",
        json!({ "textDocument": { "uri": uri, "languageId": "json", "version": 1, "text": source } }),
    ));
    let completion = server.handle(request(
        30,
        "textDocument/completion",
        json!({ "textDocument": { "uri": uri }, "position": { "line": 3, "character": 17 } }),
    ));
    let items = completion[0]["result"].as_array().unwrap();
    let item = items
        .iter()
        .find(|item| item["label"] == "minecraft:geometry")
        .unwrap();
    assert_eq!(item["textEdit"]["range"]["end"]["character"], 18);
}

#[test]
fn entity_component_completions_work_inside_partial_quoted_property_names() {
    let source = r#"{
  "format_version": "1.21.0",
  "minecraft:entity": {
    "description": { "identifier": "demo:example" },
    "components": {
      "minecraft:"
    }
  }
}"#;
    assert_partial_key_completion(source, 301);
}

#[test]
fn completion_paths_follow_the_recovering_document() {
    // Stray text before a brace: the document still reads the object as
    // `components`, so completion offers components, as for valid input.
    let source = r#"{
  "format_version": "1.21.0",
  "minecraft:entity": {
    "description": { "identifier": "demo:example" },
    "components": x{
      "minecraft:"
    }
  }
}"#;
    assert_partial_key_completion(source, 303);
}

#[test]
fn entity_component_completions_work_inside_empty_quoted_property_names() {
    let mut server = Dispatcher::try_new().expect("language server init");
    let uri = "file:///workspace/BP/entities/example.json";
    let source = r#"{
  "format_version": "1.13.0",
  "minecraft:entity": {
    "description": {
      "identifier": "minecraft:arrow",
      "is_spawnable": false,
      "is_summonable": true,
      ""
    }
  }
}"#;
    server.handle(notification(
        "textDocument/didOpen",
        json!({ "textDocument": { "uri": uri, "languageId": "json", "version": 1, "text": source } }),
    ));
    let offset = source.rfind("\"\"").unwrap() + 1;
    let completion = server.handle(request(
        302,
        "textDocument/completion",
        json!({ "textDocument": { "uri": uri }, "position": position_at(source, offset) }),
    ));
    let items = completion[0]["result"].as_array().unwrap();
    assert!(
        items.iter().any(|item| item["label"] == "animations"),
        "expected entity component completions: {items:?}"
    );
}

#[test]
fn entity_component_completions_without_format_version_stay_nested() {
    let source = r#"{
  "minecraft:entity": {
    ""
  }
}"#;
    let completion = empty_key_completion(source, 305, 306);
    let items = completion_items(&completion[0]);
    assert!(items.iter().any(|item| item["label"] == "components"));
    assert!(!items.iter().any(|item| item["label"] == "minecraft:entity"));
}

#[test]
fn entity_component_group_completions_work_inside_unquoted_partial_property_names() {
    let mut server = Dispatcher::try_new().expect("language server init");
    let uri = "file:///workspace/BP/entities/example.json";
    let source = r#"{
    "format_version": "1.16.0",
    "minecraft:entity": {
        "description": {
            "identifier": "test:entity",
            "is_spawnable": false,
            "is_summonable": true,
            "is_experimental": true
        },
        "component_groups": {
            "chum:fresh": {
                "minecraft:is_stunned": {},
                var
            }
        }
    }
}"#;
    server.handle(notification(
        "textDocument/didOpen",
        json!({ "textDocument": { "uri": uri, "languageId": "json", "version": 1, "text": source } }),
    ));
    let offset = source.find("var").unwrap() + "var".len();
    let completion = server.handle(request(
        354,
        "textDocument/completion",
        json!({ "textDocument": { "uri": uri }, "position": position_at(source, offset) }),
    ));
    let items = completion[0]["result"].as_array().unwrap();
    assert!(items
        .iter()
        .any(|item| item["label"] == "minecraft:variant"));
}

#[test]
fn imported_entity_empty_slot_completes_a_structural_property() {
    let mut server = Dispatcher::try_new().expect("language server init");
    let uri = "file:///workspace/BP/entities/hostile.jsonc";
    let prefix = "/** @import(./hostile.base.json) */\n{\n  \"minecraft:entity\": { \"description\": { \"identifier\": \"demo:mob\" },   ";
    let source = format!("{prefix}}}\n}}");

    server.handle(request(
        355,
        "initialize",
        json!({
            "capabilities": {}
        }),
    ));
    server.handle(notification(
        "textDocument/didOpen",
        json!({
            "textDocument": {
                "uri": uri,
                "languageId": "jsonc",
                "version": 1,
                "text": source
            }
        }),
    ));
    let completion = server.handle(request(
        356,
        "textDocument/completion",
        json!({
            "textDocument": { "uri": uri },
            "position": position_at(&source, prefix.len())
        }),
    ));
    let items = completion_items(&completion[0]);
    let item = items
        .iter()
        .find(|item| item["label"] == "components")
        .unwrap_or_else(|| panic!("components completion at imported entity slot: {items:?}"));
    let expected = serde_json::to_value(position_at(&source, prefix.len())).unwrap();
    assert_eq!(item["textEdit"]["range"]["start"], expected);
    assert_eq!(item["textEdit"]["range"]["end"], expected);
    assert_eq!(item["textEdit"]["newText"], "\"components\": {${1}}${0}");
}

#[test]
fn imported_entity_component_completion_replaces_quoted_and_unquoted_prefixes() {
    let mut server = Dispatcher::try_new().expect("language server init");
    let uri = "file:///workspace/BP/entities/hostile.jsonc";
    let prefix = "/** @import(./hostile.base.json) */\n{\n  \"minecraft:entity\": { \"description\": { \"identifier\": \"demo:mob\" }, \"components\": {   ";
    let suffix = "} }\n}";
    let cases = [("", 0), ("a", 1), ("add", 3), ("adr", 3), ("\"add\"", 4)];

    server.handle(request(
        357,
        "initialize",
        json!({
            "capabilities": {}
        }),
    ));

    for (index, (typed, cursor_in_typed)) in cases.into_iter().enumerate() {
        let source = format!("{prefix}{typed}{suffix}");
        let version = index as i32 + 1;
        server.handle(jsonc_update(uri, version, &source));
        let cursor = prefix.len() + cursor_in_typed;
        let completion = server.handle(request(
            358 + version,
            "textDocument/completion",
            json!({
                "textDocument": { "uri": uri },
                "position": position_at(&source, cursor)
            }),
        ));
        let items = completion_items(&completion[0]);
        let item = items
            .iter()
            .find(|item| item["label"] == "minecraft:addrider")
            .unwrap_or_else(|| panic!("minecraft:addrider completion for {typed:?}: {items:?}"));
        assert_eq!(item["kind"], 10, "property kind for {typed:?}");
        assert_eq!(item["insertTextFormat"], 2, "snippet format for {typed:?}");
        assert_eq!(
            item["textEdit"]["range"]["start"],
            serde_json::to_value(position_at(&source, prefix.len())).unwrap(),
            "replacement start for {typed:?}: {item:?}"
        );
        assert_eq!(
            item["textEdit"]["range"]["end"],
            serde_json::to_value(position_at(&source, prefix.len() + typed.len())).unwrap(),
            "replacement end for {typed:?}: {item:?}"
        );
        assert_eq!(
            item["textEdit"]["newText"],
            "\"minecraft:addrider\": {${1}}${0}"
        );
        assert_eq!(
            apply_completion_text_edit(&source, item),
            format!("{prefix}\"minecraft:addrider\": {{${{1}}}}${{0}}{suffix}"),
            "accepted edit for {typed:?}"
        );
    }
}

#[test]
fn incomplete_embedded_dialogue_command_does_not_block_later_requests() {
    let mut server = Dispatcher::try_new().expect("language server init");
    let uri = "file:///workspace/BP/dialogue/giant_crab.json";
    let source = r#"{
  "format_version": "1.17.0",
  "minecraft:npc_dialogue": {
    "scenes": [{
      "scene_tag": "demo:giant_crab",
      "on_open_commands": ["/say ready", "/execute "#;
    let started = Instant::now();
    server.handle(notification(
        "textDocument/didOpen",
        json!({ "textDocument": { "uri": uri, "languageId": "json", "version": 1, "text": source } }),
    ));
    let folding = server.handle(request(
        931,
        "textDocument/foldingRange",
        json!({ "textDocument": { "uri": uri } }),
    ));
    let links = server.handle(request(
        932,
        "textDocument/documentLink",
        json!({ "textDocument": { "uri": uri } }),
    ));

    assert!(folding[0]["result"].is_array());
    assert!(links[0]["result"].is_array());
    assert!(
        started.elapsed() < Duration::from_secs(1),
        "incomplete embedded command stalled the JSON request pipeline"
    );
}

#[test]
fn entity_interaction_array_items_offer_schema_properties() {
    let mut server = Dispatcher::try_new().expect("language server init");
    let uri = "file:///workspace/BP/entities/example.json";
    let source = r#"{
  "format_version": "1.16.0",
  "minecraft:entity": {
    "description": { "identifier": "foo:baz" },
    "component_groups": {
      "chum:fresh": {
        "minecraft:interact": {
          "interactions": [{
            "add
          }]
        }
      }
    }
  }
}"#;
    server.handle(notification(
        "textDocument/didOpen",
        json!({ "textDocument": { "uri": uri, "languageId": "json", "version": 1, "text": source } }),
    ));
    let offset = source.find("\"add").unwrap() + "\"add".len();
    let completion = server.handle(request(
        355,
        "textDocument/completion",
        json!({ "textDocument": { "uri": uri }, "position": position_at(source, offset) }),
    ));
    let items = completion[0]["result"].as_array().unwrap();
    assert!(
        items.iter().any(|item| item["label"] == "add_items"),
        "expected interaction schema properties: {items:?}"
    );
}

#[test]
fn block_permutation_components_match_global_component_completions() {
    let mut server = Dispatcher::try_new().expect("language server init");
    let uri = "file:///workspace/BP/blocks/example.json";
    let source = r#"{
    "format_version": "1.21.120",
    "minecraft:block": {
    "components": {
      ""
    },
    "permutations": [{
      "condition": "q.any",
      "components": {
        ""
      }
    }]
  }
}"#;
    server.handle(notification(
        "textDocument/didOpen",
        json!({ "textDocument": { "uri": uri, "languageId": "json", "version": 1, "text": source } }),
    ));
    let global = server.handle(request(
        41,
        "textDocument/completion",
        json!({ "textDocument": { "uri": uri }, "position": { "line": 4, "character": 7 } }),
    ));
    let permutation = server.handle(request(
        42,
        "textDocument/completion",
        json!({ "textDocument": { "uri": uri }, "position": { "line": 9, "character": 9 } }),
    ));
    let labels = |response: &Vec<Value>| {
        response[0]["result"]
            .as_array()
            .unwrap()
            .iter()
            .filter_map(|item| item["label"].as_str().map(str::to_owned))
            .collect::<std::collections::BTreeSet<_>>()
    };
    let global = labels(&global);
    let permutation = labels(&permutation);
    assert!(global.contains("minecraft:geometry"));
    assert!(global.contains("minecraft:destructible_by_mining"));
    assert_eq!(permutation, global);
}

#[test]
fn block_permutation_component_completion_handles_partial_names() {
    let mut server = Dispatcher::try_new().expect("language server init");
    let uri = "file:///workspace/BP/blocks/example.json";
    let source = r#"{
  "format_version": "1.21.120",
  "minecraft:block": {
    "permutations": [{ "components": { "minecraft:" }]
  }
}"#;
    server.handle(notification(
        "textDocument/didOpen",
        json!({ "textDocument": { "uri": uri, "languageId": "json", "version": 1, "text": source } }),
    ));
    let completion = server.handle(request(
        43,
        "textDocument/completion",
        json!({ "textDocument": { "uri": uri }, "position": { "line": 3, "character": 49 } }),
    ));
    let items = completion[0]["result"].as_array().unwrap();
    assert!(items
        .iter()
        .any(|item| item["label"] == "minecraft:geometry"));
}

#[test]
fn json_schema_completions_follow_array_object_items() {
    let mut server = Dispatcher::try_new().expect("language server init");
    let uri = "file:///workspace/BP/manifest.json";
    server.handle(notification(
        "textDocument/didOpen",
        json!({ "textDocument": { "uri": uri, "languageId": "json", "version": 1, "text": "{\n  \"modules\": [{\n    \n  }]\n}" } }),
    ));
    let completion = server.handle(request(
        20,
        "textDocument/completion",
        json!({ "textDocument": { "uri": uri }, "position": { "line": 2, "character": 4 } }),
    ));
    let items = completion[0]["result"].as_array().unwrap();
    assert!(items.iter().any(|item| item["label"] == "type"));
    assert!(items.iter().any(|item| item["label"] == "uuid"));
}

#[test]
fn json_schema_completions_follow_later_array_object_items() {
    let mut server = Dispatcher::try_new().expect("language server init");
    let uri = "file:///workspace/BP/manifest.json";
    server.handle(notification(
        "textDocument/didOpen",
        json!({ "textDocument": { "uri": uri, "languageId": "json", "version": 1, "text": "{\n  \"modules\": [{\n    \"type\": \"script\"\n  }, {\n    \n  }]\n}" } }),
    ));
    let completion = server.handle(request(
        21,
        "textDocument/completion",
        json!({ "textDocument": { "uri": uri }, "position": { "line": 4, "character": 4 } }),
    ));
    let items = completion[0]["result"].as_array().unwrap();
    assert!(items.iter().any(|item| item["label"] == "uuid"));
}

#[test]
fn json_completion_filters_properties_already_present_in_the_object() {
    let mut server = Dispatcher::try_new().expect("language server init");
    let uri = "file:///workspace/BP/manifest.json";
    server.handle(notification(
        "textDocument/didOpen",
        json!({ "textDocument": { "uri": uri, "languageId": "json", "version": 1, "text": "{\n  \"format_version\": \"1.0.0\",\n  \n}" } }),
    ));
    let completion = server.handle(request(
        12,
        "textDocument/completion",
        json!({ "textDocument": { "uri": uri }, "position": { "line": 2, "character": 2 } }),
    ));
    let items = completion[0]["result"].as_array().unwrap();
    assert!(!items.iter().any(|item| item["label"] == "format_version"));
}

#[test]
fn json_hover_shows_schema_property_documentation() {
    let mut server = Dispatcher::try_new().expect("language server init");
    let uri = "file:///workspace/BP/manifest.json";
    server.handle(notification(
        "textDocument/didOpen",
        json!({ "textDocument": { "uri": uri, "languageId": "json", "version": 1, "text": "{\n  \"header\": {}\n}" } }),
    ));
    let hover = server.handle(request(
        13,
        "textDocument/hover",
        json!({ "textDocument": { "uri": uri }, "position": { "line": 1, "character": 5 } }),
    ));
    assert!(!hover[0]["result"]["contents"]["value"]
        .as_str()
        .unwrap()
        .is_empty());
}

#[test]
fn json_schema_diagnostics_point_at_the_invalid_value() {
    let mut server = Dispatcher::try_new().expect("language server init");
    let opened = server.handle(notification(
        "textDocument/didOpen",
        json!({ "textDocument": { "uri": "file:///workspace/BP/manifest.json", "languageId": "json", "version": 1, "text": "{\n  \"format_version\": 2\n}" } }),
    ));
    let diagnostic = &opened[0]["params"]["diagnostics"]
        .as_array()
        .unwrap()
        .iter()
        .find(|diagnostic| diagnostic["code"] == "std/schema/missing-property")
        .unwrap();
    assert_eq!(diagnostic["range"]["start"]["line"], 0);
    assert_eq!(diagnostic["range"]["start"]["character"], 0);
    assert_eq!(diagnostic["range"]["end"]["character"], 1);
}

#[test]
fn unknown_schema_properties_are_underlined_at_their_name() {
    let mut server = Dispatcher::try_new().expect("language server init");
    let opened = server.handle(notification(
        "textDocument/didOpen",
        json!({ "textDocument": { "uri": "file:///workspace/BP/manifest.json", "languageId": "json", "version": 1, "text": "{ \"format_version\": 2,\n  \"not_a_manifest_property\": true\n}" } }),
    ));
    let diagnostic = opened[0]["params"]["diagnostics"]
        .as_array()
        .unwrap()
        .iter()
        .find(|diagnostic| {
            diagnostic["message"].as_str().is_some_and(|message| {
                message.starts_with("Unknown property `not_a_manifest_property`")
            })
        })
        .unwrap();
    assert_eq!(diagnostic["range"]["start"]["line"], 1);
    assert_eq!(diagnostic["range"]["start"]["character"], 2);
    assert_eq!(diagnostic["data"]["subcode"], "unknown-property");
}

#[test]
fn percent_encoded_unicode_json_uris_still_classify_bedrock_files() {
    let mut server = Dispatcher::try_new().expect("language server init");
    let uri = "file:///workspace/M%C3%BCnchen%20BP/manifest.json";
    server.handle(notification(
        "textDocument/didOpen",
        json!({ "textDocument": { "uri": uri, "languageId": "json", "version": 1, "text": "{\n  \n}" } }),
    ));
    let completion = server.handle(request(
        15,
        "textDocument/completion",
        json!({ "textDocument": { "uri": uri }, "position": { "line": 1, "character": 2 } }),
    ));
    assert!(completion[0]["result"]
        .as_array()
        .unwrap()
        .iter()
        .any(|item| item["label"] == "header"));
}

#[test]
fn project_geometry_and_terrain_texture_references_validate_through_lsp() {
    let root = std::env::temp_dir().join(format!("salp-lsp-dynamic-{}", std::process::id()));
    std::fs::create_dir_all(root.join("BP/blocks")).unwrap();
    std::fs::create_dir_all(root.join("RP/models/entity")).unwrap();
    std::fs::create_dir_all(root.join("RP/textures")).unwrap();
    std::fs::write(
        root.join("config.json"),
        r#"{"name":"test","targetVersion":"1.20.0","packs":{"bp":"BP","rp":"RP"},"salp":{}}"#,
    )
    .unwrap();
    std::fs::write(
        root.join("RP/models/entity/astro.json"),
        r#"{"minecraft:geometry":[{"description":{"identifier":"geometry.astroexp_infusion_table"}}]}"#,
    )
    .unwrap();
    std::fs::write(
        root.join("RP/textures/terrain_texture.json"),
        r#"{"texture_data":{"astroexp_infusion_table":{"textures":"textures/blocks/astroexp_infusion_table"}}}"#,
    )
    .unwrap();
    let source = r#"{
  "format_version": "1.20.0",
  "minecraft:block": {
    "description": { "identifier": "demo:astro" },
    "components": {
      "minecraft:geometry": "geometry.astroexp_infusion_table",
      "minecraft:material_instances": {
        "*": { "render_method": "opaque", "texture": "astroexp_infusion_table" }
      }
    }
  }
}"#;
    let path = root.join("BP/blocks/astro.json");
    let uri = format!("file://{}", path.display());
    let mut server = native_server(&root);
    let opened = server.handle(notification(
        "textDocument/didOpen",
        json!({ "textDocument": { "uri": uri, "languageId": "json", "version": 1, "text": source } }),
    ));
    let diagnostics = opened[0]["params"]["diagnostics"].as_array().unwrap();
    assert!(diagnostics.is_empty(), "{diagnostics:?}");
    std::fs::remove_dir_all(root).unwrap();
}

#[test]
fn unsaved_custom_components_are_available_in_block_completion() {
    let root = std::env::temp_dir().join(format!("salp-lsp-components-{}", std::process::id()));
    std::fs::create_dir_all(root.join("BP/blocks")).unwrap();
    std::fs::create_dir_all(root.join("BP/scripts")).unwrap();
    std::fs::write(
        root.join("config.json"),
        r#"{"name":"test","targetVersion":"1.21.120","packs":{"bp":"BP"},"salp":{}}"#,
    )
    .unwrap();
    let script_uri = format!("file://{}", root.join("BP/scripts/components.js").display());
    let block_uri = format!("file://{}", root.join("BP/blocks/example.json").display());
    let mut server = native_server(&root);
    server.handle(notification(
        "textDocument/didOpen",
        json!({ "textDocument": { "uri": script_uri, "languageId": "javascript", "version": 1, "text": "blockComponentRegistry.registerCustomComponent('demo:unsaved', {});" } }),
    ));
    server.handle(notification(
        "textDocument/didOpen",
        json!({ "textDocument": { "uri": block_uri, "languageId": "json", "version": 1, "text": "{\n  \"format_version\": \"1.21.120\",\n  \"minecraft:block\": {\n    \"components\": { \"\" }\n  }\n}" } }),
    ));
    let completion = server.handle(request(
        44,
        "textDocument/completion",
        json!({ "textDocument": { "uri": block_uri }, "position": { "line": 3, "character": 20 } }),
    ));
    assert!(completion[0]["result"]
        .as_array()
        .unwrap()
        .iter()
        .any(|item| item["label"] == "demo:unsaved"));
    std::fs::remove_dir_all(root).unwrap();
}

#[test]
fn deferred_open_still_serves_schema_completion_before_poll() {
    let mut server = Dispatcher::try_new().expect("language server init");
    let uri = "file:///workspace/BP/manifest.json";
    let opened = server.handle_deferred(notification(
        "textDocument/didOpen",
        json!({ "textDocument": { "uri": uri, "languageId": "json", "version": 1, "text": "{\n  \n}" } }),
    ));
    assert!(
        opened.is_empty(),
        "deferred open should not publish diagnostics immediately"
    );
    assert!(
        server.has_deferred_work(),
        "deferred open should leave background analysis pending"
    );

    // Completion must not wait for poll_diagnostics — desktop hosts answer the
    // request on the same turn as the preceding didOpen/didChange.
    let completion = server.handle(request(
        90,
        "textDocument/completion",
        json!({ "textDocument": { "uri": uri }, "position": { "line": 1, "character": 2 } }),
    ));
    let items = completion[0]["result"].as_array().unwrap();
    assert!(
        items.iter().any(|item| item["label"] == "format_version"),
        "expected schema completion before deferred poll: {items:?}"
    );
    assert!(
        items.iter().any(|item| item["label"] == "header"),
        "expected schema completion before deferred poll: {items:?}"
    );
}

#[test]
fn deferred_change_completion_uses_latest_document_text() {
    let mut server = Dispatcher::try_new().expect("language server init");
    let uri = "file:///workspace/BP/manifest.json";
    server.handle_deferred(notification(
        "textDocument/didOpen",
        json!({ "textDocument": { "uri": uri, "languageId": "jsonc", "version": 1, "text": "{}" } }),
    ));
    server.handle_deferred(notification(
        "textDocument/didChange",
        json!({
            "textDocument": { "uri": uri, "version": 2 },
            "contentChanges": [{ "text": "{\n  \"\n}" }]
        }),
    ));

    let completion = server.handle(request(
        91,
        "textDocument/completion",
        json!({ "textDocument": { "uri": uri }, "position": { "line": 1, "character": 3 } }),
    ));
    let item = completion[0]["result"]
        .as_array()
        .unwrap()
        .iter()
        .find(|item| item["label"] == "format_version")
        .expect("format_version completion after deferred didChange");
    assert_eq!(item["textEdit"]["range"]["start"]["character"], 2);
    assert_eq!(
        item["textEdit"]["newText"],
        "\"format_version\": ${1:1}${0}"
    );
}

#[test]
fn deferred_analysis_fills_shared_snapshot_for_symbols_and_formatting() {
    let mut server = Dispatcher::try_new().expect("language server init");
    let uri = "file:///workspace/deferred/example.jsonc";
    let source = "{\n  \"name\": \"./other.json\",\n  // keep\n  \"items\": [1]\n}";

    let opened = server.handle_deferred(notification(
        "textDocument/didOpen",
        json!({ "textDocument": { "uri": uri, "languageId": "jsonc", "version": 1, "text": source } }),
    ));
    assert!(
        opened.is_empty(),
        "deferred open should not publish immediately"
    );
    assert!(
        server.has_deferred_work(),
        "deferred open should leave background work for the host to poll"
    );

    let published = wait_for_deferred(&mut server);
    assert!(
        !server.has_deferred_work(),
        "polling until publish should drain deferred work"
    );
    assert!(
        published
            .iter()
            .any(|message| message["method"] == "textDocument/publishDiagnostics"),
        "{published:?}"
    );

    let symbols = server.handle(request(
        100,
        "textDocument/documentSymbol",
        json!({ "textDocument": { "uri": uri } }),
    ));
    assert!(symbols[0]["result"]
        .as_array()
        .unwrap()
        .iter()
        .any(|item| item["name"] == "name"));

    let formatting = server.handle(request(
        101,
        "textDocument/formatting",
        json!({
            "textDocument": { "uri": uri },
            "options": { "tabSize": 2, "insertSpaces": true }
        }),
    ));
    let formatted = formatting[0]["result"][0]["newText"].as_str().unwrap();
    assert!(formatted.contains("// keep"));
    assert!(formatted.contains("\"name\""));
}

#[test]
fn deferred_stale_versions_are_not_published() {
    let mut server = Dispatcher::try_new().expect("language server init");
    let uri = "file:///workspace/deferred/stale.json";
    server.handle_deferred(notification(
        "textDocument/didOpen",
        json!({ "textDocument": { "uri": uri, "languageId": "json", "version": 1, "text": "{}" } }),
    ));
    server.handle_deferred(notification(
        "textDocument/didChange",
        json!({
            "textDocument": { "uri": uri, "version": 2 },
            "contentChanges": [{ "text": "{ \"name\": true }" }]
        }),
    ));

    let mut saw_v1 = false;
    let mut saw_v2 = false;
    for _ in 0..1_000 {
        for message in server.poll_diagnostics(true) {
            if message["method"] != "textDocument/publishDiagnostics" {
                continue;
            }
            match message["params"]["version"].as_i64() {
                Some(1) => saw_v1 = true,
                Some(2) => saw_v2 = true,
                _ => {}
            }
        }
        if saw_v2 {
            break;
        }
        std::thread::sleep(std::time::Duration::from_millis(10));
    }
    assert!(!saw_v1, "stale version 1 diagnostics should be discarded");
    assert!(saw_v2, "current version 2 diagnostics should publish");
}

#[test]
fn transformer_comments_are_checked_and_described_for_editors() {
    let mut server = Dispatcher::try_new().expect("language server init");
    let text = "/* @import<array=merge, color=red> @extend @omit(x) */\n{}";
    let opened = server.handle(notification(
        "textDocument/didOpen",
        json!({ "textDocument": { "uri": JSON_URI, "languageId": "json", "version": 1, "text": text } }),
    ));
    let diagnostics = opened[0]["params"]["diagnostics"].as_array().unwrap();
    let codes: Vec<&str> = diagnostics
        .iter()
        .filter_map(|diagnostic| diagnostic["code"].as_str())
        .collect();
    for code in [
        "std/transformer/invalid-option-value",
        "std/transformer/unknown-option",
        "std/transformer/missing-argument",
        "std/transformer/unexpected-argument",
    ] {
        assert!(codes.contains(&code), "missing {code} in {codes:?}");
    }

    // Built-in options complete in text, not only through the snippet.
    let completion = server.handle(request(
        6,
        "textDocument/completion",
        json!({ "textDocument": { "uri": JSON_URI }, "position": { "line": 0, "character": 11 } }),
    ));
    let labels: Vec<&str> = completion[0]["result"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|item| item["label"].as_str())
        .collect();
    assert!(
        labels.contains(&"omit") && labels.contains(&"array"),
        "{labels:?}"
    );

    let comment = server
        .analysis()
        .json_transformer_comment(JSON_URI)
        .expect("comment");
    let catalog = server.analysis().transformer_catalog();
    assert_eq!(comment.range.start, 0);
    assert_eq!(comment.range.end, text.find("*/").unwrap() + 2);
    let names: Vec<&str> = comment
        .statements
        .iter()
        .map(|statement| statement.name.as_str())
        .collect();
    assert_eq!(names, ["import", "extend", "omit"]);
    let import = &comment.statements[0];
    assert_eq!(
        import.options.get("array").map(String::as_str),
        Some("merge")
    );
    assert_eq!(
        &text[import.range.clone()],
        "@import<array=merge, color=red>"
    );
    let catalog_import = catalog.iter().find(|entry| entry.name == "import").unwrap();
    assert_eq!(catalog_import.arguments.kind.as_str(), "path");
    assert!(catalog_import.arguments.required);
    assert!(catalog_import
        .options
        .iter()
        .any(|(name, option)| name == "omit" && option.values == ["true", "false"]));
}

#[test]
fn batched_editor_models_can_skip_validation_without_changing_schema_metadata() {
    let mut server = Dispatcher::try_new().expect("language server init");
    let uri = "file:///workspace/BP/manifest.json";
    server.handle_deferred(notification("textDocument/didOpen", json!({
        "textDocument": { "uri": uri, "languageId": "json", "version": 1, "text": "{\"format_version\":2}" }
    })));
    let load = |skip_validation: Option<bool>| {
        server
            .analysis()
            .json_editor_models(
                uri,
                &["".into()],
                false,
                skip_validation.unwrap_or(false),
                None,
            )
            .models
            .remove(0)
            .map(|model| serde_json::to_value(model.as_ref()).unwrap())
            .unwrap()
    };
    let fast = load(Some(true));
    assert_eq!(fast["diagnostics"], json!([]));
    assert!(!fast["properties"].as_array().unwrap().is_empty());
    // An omitted/null flag keeps existing callers' validation behavior.
    let mut validated = load(None);
    assert!(!validated["diagnostics"].as_array().unwrap().is_empty());
    validated["diagnostics"] = json!([]);
    assert_eq!(fast, validated);
}

#[test]
fn transformer_hover_uses_the_whole_name_and_utf16_host_range() {
    let mut server = Dispatcher::try_new().unwrap();
    let text = "/* 😀 @import(./base.json) */\n{}";
    server.handle(notification(
        "textDocument/didOpen",
        json!({
            "textDocument": { "uri": JSON_URI, "languageId": "json", "version": 1, "text": text }
        }),
    ));
    let hover = server.handle(request(
        801,
        "textDocument/hover",
        json!({
            "textDocument": { "uri": JSON_URI }, "position": { "line": 0, "character": 10 }
        }),
    ));
    assert!(hover[0]["result"]["contents"]["value"]
        .as_str()
        .unwrap()
        .starts_with("`@import`"));
    assert_eq!(
        hover[0]["result"]["range"],
        json!({
            "start": { "line": 0, "character": 6 }, "end": { "line": 0, "character": 13 }
        })
    );
    // A path containing a directive-looking substring is still an argument.
    let hover = server.handle(request(
        802,
        "textDocument/hover",
        json!({
            "textDocument": { "uri": JSON_URI }, "position": { "line": 0, "character": 20 }
        }),
    ));
    assert!(hover[0]["result"].is_null());
}

#[test]
fn transformer_editor_query_recovers_after_a_broken_directive() {
    let mut server = Dispatcher::try_new().unwrap();
    let text = "/* 😀 @omit\n @import<broken>\n @extend(./base.json) */\n{}";
    let opened = server.handle(notification(
        "textDocument/didOpen",
        json!({
            "textDocument": { "uri": JSON_URI, "languageId": "json", "version": 1, "text": text }
        }),
    ));
    assert!(opened[0]["params"]["diagnostics"]
        .as_array()
        .unwrap()
        .iter()
        .any(|d| d["code"] == "std/transformer/syntax"));
    let comment = server
        .analysis()
        .json_transformer_comment(JSON_URI)
        .expect("comment");
    assert!(comment.error.is_some());
    assert_eq!(
        comment
            .statements
            .iter()
            .map(|s| s.name.as_str())
            .collect::<Vec<_>>(),
        ["omit", "extend"]
    );
    assert_eq!(
        comment.statements[0].range.start,
        text.find("@omit").unwrap()
    );
}

#[test]
fn transformer_semantic_tokens_split_comments_without_overlaps() {
    let mut server = Dispatcher::try_new().unwrap();
    let text = "/* 😀 docs @import<array=concat>(./base.json) tail */\n{\"value\": 1 /* @omit */}";
    server.handle(notification(
        "textDocument/didOpen",
        json!({
            "textDocument": { "uri": JSON_URI, "languageId": "json", "version": 1, "text": text }
        }),
    ));
    let full = server.handle(request(
        803,
        "textDocument/semanticTokens/full",
        json!({ "textDocument": { "uri": JSON_URI } }),
    ));
    let entries = semantic_token_entries(&full[0]["result"]);
    let line: Vec<u16> = text.lines().next().unwrap().encode_utf16().collect();
    for (expected, kind) in [
        ("@import", 3),
        ("array", 2),
        ("concat", 6),
        ("./base.json", 6),
        (" tail */", 8),
    ] {
        assert!(
            entries.iter().any(|&(row, start, len, ty)| row == 0
                && ty == kind
                && String::from_utf16(&line[start as usize..(start + len) as usize]).unwrap()
                    == expected),
            "missing {expected}: {entries:?}"
        );
    }
    for pair in entries.windows(2) {
        assert!(
            pair[0].0 != pair[1].0 || pair[0].1 + pair[0].2 <= pair[1].1,
            "overlapping tokens: {pair:?}"
        );
    }
    assert!(!entries
        .iter()
        .any(|&(row, _, _, kind)| row == 1 && kind == 3));
    let ranged = server.handle(request(804, "textDocument/semanticTokens/range", json!({
        "textDocument": { "uri": JSON_URI }, "range": { "start": { "line": 0, "character": 0 }, "end": { "line": 1, "character": 0 } }
    })));
    assert_eq!(
        semantic_token_entries(&ranged[0]["result"]),
        entries
            .into_iter()
            .filter(|entry| entry.0 == 0)
            .collect::<Vec<_>>()
    );
}

#[test]
fn transformer_completion_replaces_options_and_values_before_trailing_whitespace() {
    for (source, label, expected) in [
        (
            "/* @import<ar \t|>(./base.json) */\n{}",
            "array",
            "/* @import<array=>(./base.json) */\n{}",
        ),
        (
            "/* @import<array=concat \t|>(./base.json) */\n{}",
            "concat",
            "/* @import<array=concat>(./base.json) */\n{}",
        ),
    ] {
        let cursor = source.find('|').unwrap();
        let source = source.replace('|', "");
        let mut server = Dispatcher::try_new().unwrap();
        server.handle(notification("textDocument/didOpen", json!({
            "textDocument": { "uri": JSON_URI, "languageId": "jsonc", "version": 1, "text": source }
        })));
        let completion = server.handle(request(
            805,
            "textDocument/completion",
            json!({
                "textDocument": { "uri": JSON_URI }, "position": position_at(&source, cursor)
            }),
        ));
        let item = completion[0]["result"]
            .as_array()
            .unwrap()
            .iter()
            .find(|item| item["label"] == label)
            .unwrap();
        assert_eq!(apply_completion_text_edit(&source, item), expected);
    }
}

#[test]
fn transformer_multiline_arguments_do_not_offer_directives_inside_quoted_paths() {
    let text = "/* @import<array=concat>\n(\"./@omit.json\") */\n{}";
    let mut server = Dispatcher::try_new().unwrap();
    server.handle(notification(
        "textDocument/didOpen",
        json!({
            "textDocument": { "uri": JSON_URI, "languageId": "jsonc", "version": 1, "text": text }
        }),
    ));
    let position = position_at(text, text.find("./@om").unwrap() + "./@om".len());
    let completion = server.handle(request(
        806,
        "textDocument/completion",
        json!({
            "textDocument": { "uri": JSON_URI }, "position": position
        }),
    ));
    assert_eq!(completion[0]["result"], json!([]));
    let hover = server.handle(request(
        807,
        "textDocument/hover",
        json!({
            "textDocument": { "uri": JSON_URI }, "position": position
        }),
    ));
    assert!(hover[0]["result"].is_null());
    let tokens = server.handle(request(
        808,
        "textDocument/semanticTokens/full",
        json!({
            "textDocument": { "uri": JSON_URI }
        }),
    ));
    let entries = semantic_token_entries(&tokens[0]["result"]);
    assert!(
        entries.contains(&(1, 1, 14, 6)),
        "path should be a string: {entries:?}"
    );
    assert!(!entries
        .iter()
        .any(|&(line, _, _, kind)| line == 1 && kind == 3));
}

fn completion_labels(
    server: &mut Dispatcher,
    uri: &str,
    source: &str,
    needle: &str,
) -> Vec<String> {
    let cursor = source.find(needle).unwrap() + needle.len();
    let completion = server.handle(request(
        910,
        "textDocument/completion",
        json!({
            "textDocument": { "uri": uri },
            "position": position_at(source, cursor)
        }),
    ));
    let items = completion_items(&completion[0]);
    items
        .iter()
        .filter_map(|item| item["label"].as_str().map(str::to_owned))
        .collect()
}

#[test]
fn json_language_key_completion_uses_the_schema_and_translation_directory() {
    let mut snapshot = seeded_demo_workspace();
    snapshot.config_source = r#"{
        "name": "Demo",
        "namespace": "demo",
        "targetVersion": "1.21.0",
        "packs": { "behaviorPack": "BP", "resourcePack": "RP" },
        "salp": {}
    }"#
    .into();
    let block = r#"{
  "format_version": "1.21.0",
  "minecraft:block": {
    "description": { "identifier": "" },
    "components": { "minecraft:display_name": "tile." }
  }
}"#;
    let dialogue = r#"{
  "format_version": "1.21.0",
  "minecraft:npc_dialogue": {
    "scenes": [{ "scene_tag": "intro", "text": { "rawtext": [{ "translate": "item." }] } }]
  }
}"#;
    let manifest = r#"{ "format_version": 2, "header": { "name": "pack." } }"#;
    let literal = r#"{
  "format_version": "1.21.0",
  "minecraft:block": {
    "description": { "identifier": "demo:named" },
    "components": { "minecraft:display_name": "Hello there" }
  }
}"#;
    snapshot.files.extend([
        WorkspaceFileEntry {
            bytes: None,
            path: "RP/texts/en_US.lang".into(),
            source: "tile.demo.name=Demo Block\nitem.demo.sword.name=Sword\n".into(),
        },
        WorkspaceFileEntry {
            bytes: None,
            path: "RP/texts/de_DE.lang".into(),
            source: "tile.extra.de=Zusatz\n".into(),
        },
        WorkspaceFileEntry {
            bytes: None,
            path: "BP/texts/en_US.lang".into(),
            source: "pack.name=Behavior Pack\n".into(),
        },
        WorkspaceFileEntry {
            bytes: None,
            path: "BP/blocks/stone.json".into(),
            source: block.into(),
        },
        WorkspaceFileEntry {
            bytes: None,
            path: "BP/dialogue/intro.json".into(),
            source: dialogue.into(),
        },
        WorkspaceFileEntry {
            bytes: None,
            path: "BP/manifest.json".into(),
            source: manifest.into(),
        },
        WorkspaceFileEntry {
            bytes: None,
            path: "BP/blocks/named.json".into(),
            source: literal.into(),
        },
    ]);
    let root = snapshot.root_uri.clone();
    let mut server = Dispatcher::with_workspace(snapshot).unwrap();
    let open = |server: &mut Dispatcher, path: &str, source: &str| {
        let uri = join_workspace_uri(&root, path);
        server.handle(notification(
            "textDocument/didOpen",
            json!({
                "textDocument": { "uri": uri, "languageId": "json", "version": 1, "text": source }
            }),
        ));
        uri
    };
    let block_uri = open(&mut server, "BP/blocks/stone.json", block);
    let names = completion_labels(&mut server, &block_uri, block, "tile.");
    assert!(names.contains(&"tile.demo.name".to_owned()), "{names:?}");
    assert!(names.contains(&"tile.extra.de".to_owned()), "{names:?}");
    assert!(
        !names
            .iter()
            .any(|label| label == "pack.name" || label == "item.demo.sword.name"),
        "{names:?}"
    );
    let cursor = block.find("tile.").unwrap() + "tile.".len();
    let completion = server.handle(request(
        911,
        "textDocument/completion",
        json!({
            "textDocument": { "uri": block_uri },
            "position": position_at(block, cursor)
        }),
    ));
    let items = completion_items(&completion[0]);
    let item = items
        .iter()
        .find(|item| item["label"] == "tile.demo.name")
        .unwrap();
    assert!(apply_completion_text_edit(block, item).contains("\"tile.demo.name\""));

    let identifiers = completion_labels(&mut server, &block_uri, block, "\"identifier\": \"");
    assert!(
        !identifiers.iter().any(|label| label == "tile.demo.name"),
        "{identifiers:?}"
    );

    let dialogue_uri = open(&mut server, "BP/dialogue/intro.json", dialogue);
    let dialogue_names = completion_labels(&mut server, &dialogue_uri, dialogue, "item.");
    assert!(
        dialogue_names.contains(&"item.demo.sword.name".to_owned()),
        "{dialogue_names:?}"
    );
    assert!(
        !dialogue_names
            .iter()
            .any(|label| label == "pack.name" || label == "tile.demo.name"),
        "{dialogue_names:?}"
    );

    let manifest_uri = open(&mut server, "BP/manifest.json", manifest);
    let manifest_names = completion_labels(&mut server, &manifest_uri, manifest, "pack.");
    assert!(
        manifest_names.contains(&"pack.name".to_owned()),
        "{manifest_names:?}"
    );
    assert!(
        !manifest_names.iter().any(|label| label == "tile.demo.name"),
        "{manifest_names:?}"
    );

    let literal_uri = join_workspace_uri(&root, "BP/blocks/named.json");
    let opened = server.handle(notification(
        "textDocument/didOpen",
        json!({
            "textDocument": { "uri": literal_uri, "languageId": "json", "version": 1, "text": literal }
        }),
    ));
    let diagnostics = opened
        .iter()
        .find_map(|message| message["params"]["diagnostics"].as_array())
        .map(|diagnostics| {
            diagnostics
                .iter()
                .map(|diagnostic| diagnostic["message"].as_str().unwrap_or("").to_owned())
                .collect::<Vec<_>>()
        })
        .expect("published diagnostics");
    assert!(
        diagnostics
            .iter()
            .all(|message| !message.contains("tile.demo.name") && !message.contains("Hello there")),
        "{diagnostics:?}"
    );
}

#[test]
fn transformer_schema_completes_and_validates_slots_in_the_leading_comment() {
    let mut server = Dispatcher::try_new().unwrap();
    let mut snapshot = seeded_demo_workspace();
    let uri = format!("{}/BP/use.json", snapshot.root_uri);
    snapshot.files.extend([
        WorkspaceFileEntry { bytes: None, path: "BP/templates/café.json".into(), source: "{}".into() },
        WorkspaceFileEntry { bytes: None, path: "salp/extensions/demo/manifest.json".into(), source: r#"{
          "id":"demo","name":"Demo","version":"1",
          "contributes":{"transformers":[{
            "name":"variant","path":"variant.js","formats":["json"],
            "argumentsSchema":{"type":"array","minItems":2,"additionalItems":false,"items":[
              {"type":"string","x-salp-reference":{"check":"exists","path":{"base":"document","extensions":[".json"]}}},
              {"type":"integer","minimum":1}
            ]},
            "optionsSchema":{"type":"object","additionalProperties":false,"properties":{
              "mode":{"enum":["merge","replace"]}
            }}
          }]}
        }"#.into() },
    ]);
    server.set_workspace_snapshot(snapshot).unwrap();
    let text = r#"/* 😀 @variant<mode=bad>("./templates/café.json", "three") */
{}"#;
    let position = |offset| json!({"line":0,"character":text[..offset].encode_utf16().count()});
    let changes = server.handle(notification(
        "textDocument/didOpen",
        json!({
            "textDocument": {"uri": uri, "languageId":"jsonc", "version":1, "text":text}
        }),
    ));
    let diagnostics = changes
        .iter()
        .find(|message| message["method"] == "textDocument/publishDiagnostics")
        .expect("published diagnostics")["params"]["diagnostics"]
        .as_array()
        .unwrap();
    let matching = diagnostics
        .iter()
        .filter(|diagnostic| diagnostic["code"] == "std/transformer/schema")
        .collect::<Vec<_>>();
    assert_eq!(matching.len(), 2, "{matching:?}");
    for bad in ["bad", "\"three\""] {
        let start = text.find(bad).unwrap();
        assert!(
            matching.iter().any(|diagnostic| diagnostic["range"]
                == json!({
                    "start": position(start), "end": position(start + bad.len())
                })),
            "{matching:?}"
        );
    }
    let links = server.handle(request(
        91,
        "textDocument/documentLink",
        json!({"textDocument":{"uri":uri}}),
    ));
    assert!(
        links[0]["result"].as_array().unwrap().iter().any(|link| {
            link["target"]
                .as_str()
                .is_some_and(|uri| uri.ends_with("/BP/templates/caf%C3%A9.json"))
        }),
        "{links:?}"
    );
    for (cursor, label, insert) in [
        (
            "./templates/ca",
            "./templates/café.json",
            r#""./templates/café.json""#,
        ),
        ("mode=", "merge", r#""merge""#),
    ] {
        let offset = text.find(cursor).unwrap() + cursor.len();
        let completion = server.handle(request(
            92,
            "textDocument/completion",
            json!({
                "textDocument":{"uri":uri}, "position":position(offset)
            }),
        ));
        let items = completion_items(&completion[0]);
        assert!(
            items
                .iter()
                .any(|item| item["label"] == label && item["textEdit"]["newText"] == insert),
            "{items:?}"
        );
    }
    let missing = text.replace("café.json", "missing.json");
    let updates = server.handle(notification(
        "textDocument/didChange",
        json!({
            "textDocument":{"uri":uri,"version":2}, "contentChanges":[{"text":missing}]
        }),
    ));
    assert!(
        updates.iter().any(|message| {
            message["params"]["diagnostics"]
                .as_array()
                .is_some_and(|diagnostics| {
                    diagnostics
                        .iter()
                        .any(|diagnostic| diagnostic["code"] == "std/transformer/missing-file")
                })
        }),
        "{updates:?}"
    );
}

#[test]
fn builtin_import_arguments_must_name_a_project_file_of_any_extension() {
    let mut server = Dispatcher::try_new().unwrap();
    let mut snapshot = seeded_demo_workspace();
    let uri = format!("{}/BP/use.json", snapshot.root_uri);
    snapshot.files.push(WorkspaceFileEntry {
        bytes: None,
        path: "BP/base.material".into(),
        source: "{}".into(),
    });
    server.set_workspace_snapshot(snapshot).unwrap();
    for (version, target, missing) in [(1, "base.material", false), (2, "bsae.json", true)] {
        let text = format!("/* @import(./{target}) */\n{{}}");
        let changes = server.handle(jsonc_update(&uri, version, &text));
        let diagnostics = changes
            .iter()
            .find(|message| message["method"] == "textDocument/publishDiagnostics")
            .expect("published diagnostics")["params"]["diagnostics"]
            .as_array()
            .unwrap();
        assert_eq!(
            diagnostics
                .iter()
                .any(|diagnostic| diagnostic["code"] == "std/transformer/missing-file"),
            missing,
            "{target}: {diagnostics:?}"
        );
        let links = server.handle(request(
            100 + version,
            "textDocument/documentLink",
            json!({"textDocument":{"uri":uri}}),
        ));
        let linked = links[0]["result"].as_array().unwrap().iter().any(|link| {
            link["target"]
                .as_str()
                .is_some_and(|target| target.ends_with("/BP/base.material"))
        });
        assert_eq!(linked, !missing, "{target}: {links:?}");
    }
}

#[cfg(not(target_arch = "wasm32"))]
#[test]
fn command_string_completes_while_typing() {
    let mut server = Dispatcher::try_new().expect("language server init");
    let uri = "file:///workspace/BP/entities/typing.json";
    let opened = r#"{
  "format_version": "1.26.0",
  "minecraft:entity": {
    "description": { "identifier": "demo:example" },
    "events": {
      "demo:run": {
        "queue_command": { "command": [""] }
      }
    }
  }
}"#;
    server.handle(notification(
        "textDocument/didOpen",
        json!({ "textDocument": { "uri": uri, "languageId": "json", "version": 1, "text": opened } }),
    ));
    // Type into the auto-closed quotes without waiting for analysis: the
    // editor snapshot, which finds commands on first read, answers.
    let at = opened.find(r#"[""]"#).unwrap() + 1;
    let typed = format!("{}\"tprt\"{}", &opened[..at], &opened[at + 2..]);
    let start = position_at(opened, at);
    let end = position_at(opened, at + 2);
    server.handle_deferred(notification(
        "textDocument/didChange",
        json!({
            "textDocument": { "uri": uri, "version": 2 },
            "contentChanges": [{ "range": { "start": start, "end": end }, "text": "\"tprt\"" }]
        }),
    ));
    let cursor = at + "\"tprt".len();
    let completion = server.handle(request(
        95,
        "textDocument/completion",
        json!({ "textDocument": { "uri": uri }, "position": position_at(&typed, cursor) }),
    ));
    let items = completion_items(&completion[0]);
    assert!(
        items.iter().any(|item| item["label"] == "teleport"),
        "{items:?}"
    );
}

#[cfg(not(target_arch = "wasm32"))]
#[test]
fn key_completion_beside_commands_stays_schema_completion() {
    let mut server = Dispatcher::try_new().expect("language server init");
    let uri = "file:///workspace/BP/entities/keys.json";
    let source = r#"{
  "format_version": "1.26.0",
  "minecraft:entity": {
    "description": { "identifier": "demo:example" },
    "components": {
      ""
    },
    "events": {
      "demo:run": { "queue_command": { "command": "say hi" } }
    }
  }
}"#;
    server.handle_deferred(notification(
        "textDocument/didOpen",
        json!({ "textDocument": { "uri": uri, "languageId": "json", "version": 1, "text": source } }),
    ));
    let cursor = source.find("      \"\"").unwrap() + "      \"".len();
    let completion = server.handle(request(
        97,
        "textDocument/completion",
        json!({ "textDocument": { "uri": uri }, "position": position_at(source, cursor) }),
    ));
    let items = completion_items(&completion[0]);
    assert!(
        items.iter().any(|item| item["label"] == "minecraft:health"),
        "{items:?}"
    );
}

#[cfg(not(target_arch = "wasm32"))]
#[test]
fn command_array_item_before_its_comma_still_completes() {
    let mut server = Dispatcher::try_new().expect("language server init");
    let uri = "file:///workspace/BP/entities/comma.json";
    let source = r#"{
  "format_version": "1.26.0",
  "minecraft:entity": {
    "description": { "identifier": "demo:example" },
    "events": {
      "demo:run": {
        "queue_command": { "command": ["say a" "tprt"] }
      }
    }
  }
}"#;
    server.handle_deferred(notification(
        "textDocument/didOpen",
        json!({ "textDocument": { "uri": uri, "languageId": "json", "version": 1, "text": source } }),
    ));
    let cursor = source.find("tprt").unwrap() + "tprt".len();
    let completion = server.handle(request(
        98,
        "textDocument/completion",
        json!({ "textDocument": { "uri": uri }, "position": position_at(source, cursor) }),
    ));
    let items = completion_items(&completion[0]);
    assert!(
        items.iter().any(|item| item["label"] == "teleport"),
        "{items:?}"
    );
}

/// A command being typed before its closing quote: the string runs to the
/// line end, and everything after the cursor is still the old document.
#[cfg(not(target_arch = "wasm32"))]
#[test]
fn unterminated_command_strings_complete() {
    let mut failures: Vec<String> = Vec::new();
    for (line, expected) in [
        (r#"        "queue_command": { "command": ""#, "say"),
        (r#"        "queue_command": { "command": "tprt"#, "teleport"),
        (
            r#"        "queue_command": { "command": ["tprt"#,
            "teleport",
        ),
        (
            r#"        "queue_command": { "command": ["say a", "tprt"#,
            "teleport",
        ),
    ] {
        let source = format!(
            "{{\n  \"format_version\": \"1.26.0\",\n  \"minecraft:entity\": {{\n    \"description\": {{ \"identifier\": \"demo:example\" }},\n    \"events\": {{\n      \"demo:run\": {{\n{line}\n      }}\n    }}\n  }}\n}}"
        );
        // Deferred analysis answers from the editor snapshot; synchronous
        // analysis (as in the browser) from a completed one with a parse error.
        for deferred in [true, false] {
            let mut server = Dispatcher::try_new().expect("language server init");
            let uri = "file:///workspace/BP/entities/unterminated.json";
            let open = notification(
                "textDocument/didOpen",
                json!({ "textDocument": { "uri": uri, "languageId": "json", "version": 1, "text": source } }),
            );
            if deferred {
                server.handle_deferred(open);
            } else {
                server.handle(open);
            }
            let cursor = source.find(line).unwrap() + line.len();
            let completion = server.handle(request(
                99,
                "textDocument/completion",
                json!({ "textDocument": { "uri": uri }, "position": position_at(&source, cursor) }),
            ));
            let items = completion_items(&completion[0]);
            let labels = items
                .iter()
                .filter_map(|item| item["label"].as_str())
                .take(8)
                .collect::<Vec<_>>();
            if !items.iter().any(|item| item["label"] == expected) {
                failures.push(format!("{line} (deferred: {deferred}): {labels:?}"));
            }
        }
    }
    assert!(failures.is_empty(), "{failures:#?}");
}

/// Embedded languages and schema values complete in a string still being
/// typed, and accepting an item closes the string.
#[cfg(not(target_arch = "wasm32"))]
#[test]
fn strings_being_typed_complete_and_close() {
    // `|` is the cursor; the closing quote follows it in the closed form.
    let cases: &[(&str, &str, &str)] = &[
        (
            "file:///workspace/BP/entities/close.json",
            "teleport",
            r#"{"format_version":"1.26.0","minecraft:entity":{"description":{"identifier":"demo:x"},"events":{"demo:run":{"queue_command":{"command":"tprt|"}}}}}"#,
        ),
        (
            "file:///workspace/RP/entity/close.json",
            "query.anim_time",
            r#"{"format_version":"1.10.0","minecraft:client_entity":{"description":{"identifier":"demo:x","scripts":{"pre_animation":["v.a = q.|"]}}}}"#,
        ),
        (
            "file:///workspace/RP/animation_controllers/close.json",
            "query.anim_time",
            r#"{"format_version":"1.10.0","animation_controllers":{"controller.animation.demo":{"states":{"default":{"transitions":[{"walk":"q.|"}]}}}}}"#,
        ),
        (
            "file:///workspace/BP/entities/close.json",
            "mob",
            r#"{"format_version":"1.21.0","minecraft:entity":{"description":{"identifier":"demo:x"},"components":{"minecraft:type_family":{"family":["actor", "|"]}}}}"#,
        ),
        (
            "file:///workspace/BP/entities/close.json",
            "loot_tables/empty.json",
            r#"{"format_version":"1.21.0","minecraft:entity":{"description":{"identifier":"demo:x"},"components":{"minecraft:loot":{"table":"|"}}}}"#,
        ),
    ];
    let mut failures: Vec<String> = Vec::new();
    for (uri, expected, marked) in cases {
        let cursor = marked.find('|').unwrap();
        let closed = marked.replacen('|', "", 1);
        let open = format!("{}\n{}", &closed[..cursor], &closed[cursor + 1..]);
        for (source, unclosed) in [(&closed, false), (&open, true)] {
            for deferred in [true, false] {
                let mut server = Dispatcher::try_new().expect("language server init");
                let message = notification(
                    "textDocument/didOpen",
                    json!({ "textDocument": { "uri": uri, "languageId": "json", "version": 1, "text": source } }),
                );
                if deferred {
                    server.handle_deferred(message);
                } else {
                    server.handle(message);
                }
                let completion = server.handle(request(
                    1,
                    "textDocument/completion",
                    json!({ "textDocument": { "uri": uri }, "position": position_at(source, cursor) }),
                ));
                let items = completion_items(&completion[0]);
                let case = format!("{expected} unclosed={unclosed} deferred={deferred}");
                let Some(item) = items.iter().find(|item| item["label"] == *expected) else {
                    failures.push(format!("{case}: missing among {} items", items.len()));
                    continue;
                };
                // The item's own text closes the string: a schema value ends
                // with the quote, an embedded item with a final stop before it.
                let inserted = item["textEdit"]["newText"]
                    .as_str()
                    .or(item["insertText"].as_str())
                    .or(item["label"].as_str())
                    .unwrap_or_default();
                if item["additionalTextEdits"].is_array() {
                    failures.push(format!("{case}: closes in an additional edit: {item}"));
                }
                if unclosed && !inserted.ends_with('"') {
                    failures.push(format!("{case}: not closed: {item}"));
                }
                if !unclosed && inserted.ends_with("$0\"") {
                    failures.push(format!("{case}: closes a closed string: {item}"));
                }
            }
        }
    }
    assert!(failures.is_empty(), "{failures:#?}");
}

#[test]
fn ui_texture_sidecar_completion_and_visual_model_share_the_schema() {
    let mut server = Dispatcher::try_new().unwrap();
    let uri = "file:///workspace/RP/textures/ui/panel.jsonc";
    let source = "{\n  // keep this\n  \"custom\": true,\n  \"base_size\": [12, 9],\n  \n}";
    server.handle(jsonc_update(uri, 1, source));
    let root = json_editor_model(&server, uri, "", true);
    assert_eq!(root["fileType"], "uiTexture", "{root}");
    let properties = root["properties"].as_array().unwrap();
    for name in ["nineslice_size", "base_size"] {
        let field = properties
            .iter()
            .find(|field| field["name"] == name)
            .unwrap();
        assert!(field["description"].as_str().unwrap().contains("pixels"));
    }
    let completion = server.handle(request(
        71, "textDocument/completion",
        json!({ "textDocument": { "uri": uri }, "position": position_at(source, source.rfind('\n').unwrap()) }),
    ));
    let items = completion_items(&completion[0]);
    let item = items
        .iter()
        .find(|item| item["label"] == "nineslice_size")
        .unwrap_or_else(|| panic!("{items:?}"));
    let edited = apply_completion_text_edit(source, item);
    assert!(edited.starts_with(source.trim_end_matches('}').trim_end()));
    assert!(edited.contains("nineslice_size"));
}

#[test]
fn ui_texture_first_property_completions_insert_usable_values() {
    let mut server = Dispatcher::try_new().unwrap();
    let uri = "file:///workspace/RP/textures/ui/button.json";
    let source = "{  }";
    server.handle(jsonc_update(uri, 1, source));
    let response = server.handle(request(
        72,
        "textDocument/completion",
        json!({"textDocument": {"uri": uri}, "position": position_at(source, 2)}),
    ));
    let items = completion_items(&response[0]);
    for name in ["nineslice_size", "base_size"] {
        let item = items
            .iter()
            .find(|item| item["label"] == name)
            .unwrap_or_else(|| panic!("{items:?}"));
        let edited = apply_completion_text_edit(source, item);
        let text = edited.replace("${0}", "").replace("${1:1}", "1");
        let value: Value =
            serde_json::from_str(&text).unwrap_or_else(|_| panic!("missing value in {edited}"));
        if name == "base_size" {
            assert_eq!(value[name].as_array().unwrap().len(), 2);
        } else {
            assert_eq!(value[name], 1);
        }
    }
}

#[test]
fn ui_texture_value_completions_offer_scalar_and_sized_arrays() {
    let mut server = Dispatcher::try_new().unwrap();
    let uri = "file:///workspace/RP/textures/ui/card.jsonc";
    for (version, name, expected) in [
        (1, "nineslice_size", vec![json!(1), json!([1, 1, 1, 1])]),
        (2, "base_size", vec![json!([16, 16])]),
    ] {
        let source = format!(r#"{{"{name}": }}"#);
        server.handle(jsonc_update(uri, version, &source));
        let response = server.handle(request(
            80 + version, "textDocument/completion",
            json!({"textDocument": {"uri": uri}, "position": position_at(&source, source.len() - 1)}),
        ));
        let values = completion_items(&response[0])
            .iter()
            .map(|item| {
                let edit = apply_completion_text_edit(&source, item);
                let mut document = serde_json::from_str::<Value>(&edit)
                    .unwrap_or_else(|_| panic!("invalid edit: {edit}"));
                document[name].take()
            })
            .collect::<Vec<_>>();
        assert_eq!(values.len(), expected.len(), "{name}: {values:?}");
        assert!(
            expected.iter().all(|value| values.contains(value)),
            "{name}: {values:?}"
        );
    }
}

/// The items of a list are picked one by one: neither a menu nor a new property
/// brings all of them at once.
#[test]
fn completions_never_offer_a_whole_list_of_names() {
    let mut server = Dispatcher::try_new().unwrap();
    let uri = "file:///workspace/BP/entities/panic.json";
    let mut version = 0;
    let mut complete = |panic: &str| {
        version += 1;
        let marked = format!(
            r#"{{"format_version":"1.21.0","minecraft:entity":{{"description":{{"identifier":"demo:mob"}},"components":{{"minecraft:behavior.panic":{{{panic}}}}}}}}}"#
        );
        let offset = marked.find('|').unwrap();
        let source = marked.replace('|', "");
        server.handle(jsonc_update(uri, version, &source));
        let response = server.handle(request(
            500 + version,
            "textDocument/completion",
            json!({"textDocument": {"uri": uri}, "position": position_at(&source, offset)}),
        ));
        completion_items(&response[0])
            .iter()
            .map(|item| {
                let edited = apply_completion_text_edit(&source, item);
                (item["label"].as_str().unwrap().to_owned(), edited)
            })
            .collect::<Vec<_>>()
    };

    for item in [r#""damage_sources":["|"]"#, r#""damage_sources":[|]"#] {
        let items = complete(item);
        let labels: Vec<_> = items.iter().map(|(label, _)| label.as_str()).collect();
        assert_eq!(labels[..3], ["all", "anvil", "any"], "{item}");
        assert!(labels.contains(&"campfire"), "{item}");
        assert!(!labels.iter().any(|label| label.starts_with('[')), "{item}");
    }
    let list = complete(r#""damage_sources":|"#);
    assert_eq!(list.len(), 1, "{list:?}");
    assert_eq!(list[0].0, "[]");
    let keys = complete(r#""damage|""#);
    let (_, edited) = keys
        .iter()
        .find(|(label, _)| label == "damage_sources")
        .expect("the property");
    assert!(!edited.contains("campfire"), "{edited}");
    assert!(edited.contains(r#""damage_sources": [${1}]"#), "{edited}");
}

/// Values belong behind a colon. A new name has no suggestions once all known
/// names are written, or where the author makes them up.
#[test]
fn completions_never_offer_a_value_for_a_name() {
    let mut server = Dispatcher::try_new().unwrap();
    let uri = "file:///workspace/BP/entities/stance.json";
    let mut version = 0;
    let mut complete = |properties: &str| {
        version += 1;
        let marked = format!(
            r#"{{"format_version":"1.21.0","minecraft:entity":{{"description":{{"identifier":"demo:mob","properties":{{{properties}}}}},"components":{{}}}}}}"#
        );
        let offset = marked.find('|').unwrap();
        let source = marked.replace('|', "");
        server.handle(jsonc_update(uri, version, &source));
        let response = server.handle(request(
            500 + version,
            "textDocument/completion",
            json!({"textDocument": {"uri": uri}, "position": position_at(&source, offset)}),
        ));
        completion_items(&response[0])
            .iter()
            .map(|item| item["label"].as_str().unwrap().to_owned())
            .collect::<Vec<_>>()
    };

    let values = r#""type": "enum", "values": ["watch"]"#;
    let rest = r#""default": "watch", "client_sync": true"#;
    for all_written in [
        format!("{values},\n\"|\"\n{rest}"),
        format!("{values},\n\"|\n{rest}"),
        format!("{values},\n|\n{rest}"),
        format!("{values}, {rest},\n\"|\""),
    ] {
        let items = complete(&format!(r#""demo:stance": {{{all_written}}}"#));
        assert_eq!(items, [""; 0], "{all_written}");
    }
    let made_up = format!(r#""demo:stance": {{{values}}},"#);
    for name in ["\"|\"", "\"|", "\"demo:|\""] {
        assert_eq!(complete(&format!("{made_up}\n{name}")), [""; 0], "{name}");
    }
    // The comma before the new name comes later.
    let items = complete(&format!("\"demo:stance\": {{{values}\n\"|\"}}"));
    assert_eq!(items, ["client_sync", "default"]);
    let items = complete(r#""demo:stance": {"type": "|"}"#);
    assert!(items.iter().any(|label| label == "enum"), "{items:?}");
}
