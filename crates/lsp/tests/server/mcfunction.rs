use super::common::*;

#[test]
fn mcfunction_uses_legacy_execute_for_the_nearest_project_target() {
    let root = std::env::temp_dir().join(format!("salp-lsp-legacy-execute-{}", std::process::id()));
    std::fs::create_dir_all(root.join("BP/functions")).unwrap();
    std::fs::write(
        root.join("config.json"),
        r#"{"name":"test","targetVersion":"1.19.0","packs":{},"salp":{}}"#,
    )
    .unwrap();
    let document = root.join("BP/functions/example.mcfunction");
    let uri = format!("file://{}", document.display());
    let mut server = native_server(&root);
    let source = "execute @s ~ ~ ~ say hello";
    let opened = server.handle(notification(
        "textDocument/didOpen",
        json!({ "textDocument": { "uri": uri, "languageId": "mcfunction", "version": 1, "text": source } }),
    ));
    assert!(
        opened[0]["params"]["diagnostics"]
            .as_array()
            .unwrap()
            .is_empty(),
        "legacy execute should validate for a 1.19.0 target: {opened:?}"
    );
    let completion = server.handle(request(
        88,
        "textDocument/completion",
        json!({ "textDocument": { "uri": uri }, "position": { "line": 0, "character": 8 } }),
    ));
    assert!(completion[0]["result"]
        .as_array()
        .unwrap()
        .iter()
        .any(|item| item["label"] == "@s"));
    std::fs::remove_dir_all(root).unwrap();
}

/// A project without a `targetVersion` counts as the latest stable version, as files
/// outside of any project do.
#[test]
fn commands_are_known_without_a_target_version() {
    let root = std::env::temp_dir().join(format!("salp-lsp-no-target-{}", std::process::id()));
    std::fs::create_dir_all(root.join("BP/functions")).unwrap();
    std::fs::create_dir_all(root.join("BP/scripts")).unwrap();
    std::fs::write(
        root.join("config.json"),
        r#"{"name":"test","packs":{"behaviorPack":"BP"},"salp":{}}"#,
    )
    .unwrap();
    let mut server = native_server(&root);
    let mut findings = |file: &str, language: &str, text: &str| {
        let uri = format!("file://{}", root.join(file).display());
        let opened = server.handle(notification(
            "textDocument/didOpen",
            json!({ "textDocument": { "uri": uri, "languageId": language, "version": 1, "text": text } }),
        ));
        opened[0]["params"]["diagnostics"].to_string()
    };
    let command = "execute as @a run camera @s clear";
    assert_eq!(
        findings("BP/functions/a.mcfunction", "mcfunction", command),
        "[]"
    );
    let unknown = findings("BP/functions/b.mcfunction", "mcfunction", "exeggute");
    assert!(unknown.contains("Unknown command"), "{unknown}");
    let script =
        |command: &str| format!("world.getDimension('overworld').runCommand('{command}');");
    let known = findings("BP/scripts/a.js", "javascript", &script(command));
    assert!(!known.contains("Unknown command"), "{known}");
    let unknown = findings("BP/scripts/b.js", "javascript", &script("exeggute"));
    assert!(unknown.contains("Unknown command"), "{unknown}");
    std::fs::remove_dir_all(root).unwrap();
}

#[test]
fn mcfunction_valid_command_has_no_diagnostics() {
    let mut server = Dispatcher::try_new().expect("language server init");
    let opened = server.handle(notification(
        "textDocument/didOpen",
        json!({ "textDocument": { "uri": MCFUNCTION_URI, "languageId": "mcfunction", "version": 1, "text": "say hello" } }),
    ));
    assert!(opened[0]["params"]["diagnostics"]
        .as_array()
        .unwrap()
        .is_empty());
}

#[test]
fn mcfunction_change_invalidates_the_version_bound_index() {
    let mut server = Dispatcher::try_new().expect("language server init");
    server.handle(notification(
        "textDocument/didOpen",
        json!({
            "textDocument": {
                "uri": MCFUNCTION_URI,
                "languageId": "mcfunction",
                "version": 1,
                "text": "not_a_real_command foo\n"
            }
        }),
    ));
    let initial_symbols = server.handle(request(
        401,
        "textDocument/documentSymbol",
        json!({ "textDocument": { "uri": MCFUNCTION_URI } }),
    ));
    assert_eq!(
        initial_symbols[0]["result"][0]["name"],
        "not_a_real_command"
    );

    let changed = server.handle(notification(
        "textDocument/didChange",
        json!({
            "textDocument": { "uri": MCFUNCTION_URI, "version": 2 },
            "contentChanges": [{ "text": "say 😀  \r\n# comment\r\n" }]
        }),
    ));
    assert!(changed[0]["params"]["diagnostics"]
        .as_array()
        .unwrap()
        .is_empty());

    let symbols = server.handle(request(
        402,
        "textDocument/documentSymbol",
        json!({ "textDocument": { "uri": MCFUNCTION_URI } }),
    ));
    assert_eq!(symbols[0]["result"][0]["name"], "say");
    assert_eq!(symbols[0]["result"][0]["range"]["end"]["character"], 8);

    let tokens = server.handle(request(
        403,
        "textDocument/semanticTokens/full",
        json!({ "textDocument": { "uri": MCFUNCTION_URI } }),
    ));
    assert!(!tokens[0]["result"]["data"].as_array().unwrap().is_empty());
}

#[test]
fn mcfunction_execute_subcommand_chain_has_no_diagnostics() {
    let mut server = Dispatcher::try_new().expect("language server init");
    let opened = server.handle(notification(
        "textDocument/didOpen",
        json!({
            "textDocument": {
                "uri": MCFUNCTION_URI,
                "languageId": "mcfunction",
                "version": 1,
                "text": "execute at @s if block ~ ~-1 ~ air run tag @s add in_air"
            }
        }),
    ));
    let diagnostics = opened[0]["params"]["diagnostics"].as_array().unwrap();
    assert!(
        diagnostics.is_empty(),
        "unexpected diagnostics: {diagnostics:?}"
    );
}

#[test]
fn mcfunction_title_scores_selector_has_no_diagnostics() {
    let mut server = Dispatcher::try_new().expect("language server init");
    let opened = server.handle(notification(
        "textDocument/didOpen",
        json!({
            "textDocument": {
                "uri": MCFUNCTION_URI,
                "languageId": "mcfunction",
                "version": 1,
                "text": "title @a[scores={mana=12..}] actionbar textures/astroexp/ui/mana_0.png"
            }
        }),
    ));
    let diagnostics = opened[0]["params"]["diagnostics"].as_array().unwrap();
    assert!(
        diagnostics.is_empty(),
        "unexpected diagnostics: {diagnostics:?}"
    );
}

#[test]
fn mcfunction_unknown_command_reports_diagnostic() {
    let mut server = Dispatcher::try_new().expect("language server init");
    let opened = server.handle(notification(
        "textDocument/didOpen",
        json!({ "textDocument": { "uri": MCFUNCTION_URI, "languageId": "mcfunction", "version": 1, "text": "not_a_real_command foo" } }),
    ));
    let diagnostics = opened[0]["params"]["diagnostics"].as_array().unwrap();
    assert!(!diagnostics.is_empty());
    assert_eq!(diagnostics[0]["source"], "salp-mcfunction");
}

#[test]
fn mcfunction_completion_and_hover() {
    let mut server = Dispatcher::try_new().expect("language server init");
    server.handle(notification(
        "textDocument/didOpen",
        json!({ "textDocument": { "uri": MCFUNCTION_URI, "languageId": "mcfunction", "version": 1, "text": "say hello" } }),
    ));

    let completion = server.handle(request(
        50,
        "textDocument/completion",
        json!({ "textDocument": { "uri": MCFUNCTION_URI }, "position": { "line": 0, "character": 2 } }),
    ));
    assert!(completion_items(&completion[0])
        .iter()
        .any(|item| item["label"] == "say"));

    server.handle(notification(
        "textDocument/didChange",
        json!({
            "textDocument": { "uri": MCFUNCTION_URI, "version": 2 },
            "contentChanges": [{ "text": "tp " }]
        }),
    ));
    let tp_completion = server.handle(request(
        51,
        "textDocument/completion",
        json!({ "textDocument": { "uri": MCFUNCTION_URI }, "position": { "line": 0, "character": 3 } }),
    ));
    assert!(tp_completion[0]["result"]
        .as_array()
        .unwrap()
        .iter()
        .any(|item| item["label"] == "~" || item["label"] == "^"));

    server.handle(notification(
        "textDocument/didChange",
        json!({
            "textDocument": { "uri": MCFUNCTION_URI, "version": 4 },
            "contentChanges": [{ "text": "execute " }]
        }),
    ));
    let execute_completion = server.handle(request(
        53,
        "textDocument/completion",
        json!({ "textDocument": { "uri": MCFUNCTION_URI }, "position": { "line": 0, "character": 8 } }),
    ));
    let execute_items = execute_completion[0]["result"].as_array().unwrap();
    let at = execute_items
        .iter()
        .find(|item| item["label"] == "at")
        .expect("execute at completion");
    assert!(at.get("documentation").is_none() || at["documentation"].is_null());
    assert!(
        at.get("data").is_some(),
        "completion must carry resolve data"
    );
    let resolved_at = server.handle(request(54, "completionItem/resolve", at.clone()));
    let at_doc = resolved_at[0]["result"]["documentation"]
        .as_str()
        .or_else(|| resolved_at[0]["result"]["documentation"]["value"].as_str())
        .or_else(|| resolved_at[0]["result"]["detail"].as_str())
        .unwrap_or_default();
    assert!(
        at_doc.contains("execution position"),
        "unexpected at documentation: {at_doc:?}"
    );

    server.handle(notification(
        "textDocument/didChange",
        json!({
            "textDocument": { "uri": MCFUNCTION_URI, "version": 3 },
            "contentChanges": [{ "text": "say hello" }]
        }),
    ));
    let hover = server.handle(request(
        52,
        "textDocument/hover",
        json!({ "textDocument": { "uri": MCFUNCTION_URI }, "position": { "line": 0, "character": 1 } }),
    ));
    assert!(hover[0]["result"].is_object());
}

#[test]
fn mcfunction_completion_uses_catalog_snippets_and_selector_metadata() {
    let mut server = Dispatcher::try_new().expect("language server init");
    server.handle(notification(
        "textDocument/didOpen",
        json!({
            "textDocument": {
                "uri": MCFUNCTION_URI,
                "languageId": "mcfunction",
                "version": 1,
                "text": "tellraw @s "
            }
        }),
    ));
    let completion = server.handle(request(
        81,
        "textDocument/completion",
        json!({ "textDocument": { "uri": MCFUNCTION_URI }, "position": { "line": 0, "character": 11 } }),
    ));
    let items = completion[0]["result"].as_array().unwrap();
    let json_data = items
        .iter()
        .find(|item| item["label"] == "{}")
        .expect("json data snippet");
    assert_eq!(json_data["insertText"], "{${1:json data}}");
    assert_eq!(json_data["insertTextFormat"], 2);

    server.handle(notification(
        "textDocument/didChange",
        json!({
            "textDocument": { "uri": MCFUNCTION_URI, "version": 2 },
            "contentChanges": [{ "text": "execute at @" }]
        }),
    ));
    let selector_completion = server.handle(request(
        82,
        "textDocument/completion",
        json!({ "textDocument": { "uri": MCFUNCTION_URI }, "position": { "line": 0, "character": 12 } }),
    ));
    assert!(selector_completion[0]["result"]
        .as_array()
        .unwrap()
        .iter()
        .any(|item| item["label"] == "@a"));
}

#[test]
fn standalone_tellraw_json_uses_schema_completion_and_ownership() {
    let mut server = Dispatcher::try_new().expect("language server init");
    let uri = "file:///workspace/functions/tellraw.mcfunction";
    let source = r#"tellraw @a {"rawtext":[{"t"}]}"#;
    server.handle(notification(
        "textDocument/didOpen",
        json!({
            "textDocument": {
                "uri": uri,
                "languageId": "mcfunction",
                "version": 1,
                "text": source
            }
        }),
    ));

    let cursor = source.find("\"t\"").unwrap() + 2;
    let completion = server.handle(request(
        83,
        "textDocument/completion",
        json!({ "textDocument": { "uri": uri }, "position": position_at(source, cursor) }),
    ));
    let items = completion_items(&completion[0]);
    assert!(items.iter().any(|item| item["label"] == "text"));
    assert!(!items.iter().any(|item| item["label"] == "execute"));

    let malformed = r#"tellraw @a {"rawtext":[{"text":"unterminated}]}"#;
    let changed = server.handle(notification(
        "textDocument/didChange",
        json!({
            "textDocument": { "uri": uri, "version": 2 },
            "contentChanges": [{ "text": malformed }]
        }),
    ));
    assert!(changed[0]["params"]["diagnostics"]
        .as_array()
        .unwrap()
        .iter()
        .any(|diagnostic| diagnostic["code"] == "std/json/syntax"));
}

#[test]
fn tellraw_translate_with_supports_recursive_raw_message_completion() {
    let mut server = Dispatcher::try_new().expect("language server init");
    let uri = "file:///workspace/functions/tellraw-with.mcfunction";
    let valid_nested = r#"tellraw @s {"rawtext":[{"translate":"test.name","with":{"#;
    server.handle(notification(
        "textDocument/didOpen",
        json!({
            "textDocument": {
                "uri": uri,
                "languageId": "mcfunction",
                "version": 1,
                "text": valid_nested
            }
        }),
    ));
    let valid_completion = server.handle(request(
        84,
        "textDocument/completion",
        json!({ "textDocument": { "uri": uri }, "position": position_at(valid_nested, valid_nested.len()) }),
    ));
    let valid_items = valid_completion[0]["result"].as_array().unwrap();
    assert!(
        valid_items.iter().any(|item| item["label"] == "rawtext"),
        "unexpected recursive raw-message completions: {valid_items:?}"
    );

    let invalid_array_item = r#"tellraw @s {"rawtext":[{"translate":"test.name","with":[{"#;
    server.handle(notification(
        "textDocument/didChange",
        json!({
            "textDocument": { "uri": uri, "version": 2 },
            "contentChanges": [{ "text": invalid_array_item }]
        }),
    ));
    let invalid_completion = server.handle(request(
        85,
        "textDocument/completion",
        json!({ "textDocument": { "uri": uri }, "position": position_at(invalid_array_item, invalid_array_item.len()) }),
    ));
    assert!(!invalid_completion[0]["result"]
        .as_array()
        .unwrap()
        .iter()
        .any(|item| item["label"] == "rawtext"));
}

#[test]
fn embedded_tellraw_completion_works_inside_outer_json_strings() {
    let mut server = Dispatcher::try_new().expect("language server init");
    let uri = "file:///workspace/BP/entities/tellraw-quoted.json";
    let source = r#"{
  "format_version": "1.21.0",
  "minecraft:entity": {
    "description": { "identifier": "demo:tellraw_quoted" },
    "events": {
      "demo:event": {
        "queue_command": {
          "command": "tellraw @s {\"rawtext\":[{\"translate\":\"test.name\",\"w\":\"\"}]}"
        }
      }
    }
  }
}"#;
    server.handle(notification(
        "textDocument/didOpen",
        json!({
            "textDocument": { "uri": uri, "languageId": "json", "version": 1, "text": source }
        }),
    ));

    let key = source.find("\\\"w\\\"").unwrap() + 3;
    let completion = server.handle(request(
        88,
        "textDocument/completion",
        json!({ "textDocument": { "uri": uri }, "position": position_at(source, key) }),
    ));
    let items = completion_items(&completion[0]);
    assert!(
        items.iter().any(|item| item["label"] == "with"),
        "quoted embedded completion items: {items:?}"
    );
}

#[test]
fn tellraw_with_completion_prefers_object_and_array_items_stay_strings() {
    let mut server = Dispatcher::try_new().expect("language server init");
    let uri = "file:///workspace/functions/tellraw-with-values.mcfunction";
    let property_source = r#"tellraw @s {"rawtext":[{"translate":"test.name","w"}]}"#;
    server.handle(notification(
        "textDocument/didOpen",
        json!({
            "textDocument": { "uri": uri, "languageId": "mcfunction", "version": 1, "text": property_source }
        }),
    ));
    let property_completion = server.handle(request(
        89,
        "textDocument/completion",
        json!({ "textDocument": { "uri": uri }, "position": position_at(property_source, property_source.find("\"w\"").unwrap() + 2) }),
    ));
    let with_item = completion_items(&property_completion[0])
        .iter()
        .find(|item| item["label"] == "with")
        .expect("with property completion");
    assert_eq!(with_item["textEdit"]["newText"], "\"with\": ${1}${0}");

    let array_source = r#"tellraw @s {"rawtext":[{"translate":"test.name","with":["#;
    server.handle(notification(
        "textDocument/didChange",
        json!({
            "textDocument": { "uri": uri, "version": 2 },
            "contentChanges": [{ "text": array_source }]
        }),
    ));
    let array_completion = server.handle(request(
        90,
        "textDocument/completion",
        json!({ "textDocument": { "uri": uri }, "position": position_at(array_source, array_source.len()) }),
    ));
    let array_items = array_completion[0]["result"].as_array().unwrap();
    assert!(!array_items.iter().any(|item| item["label"] == "{}"));
    assert!(array_items.iter().any(|item| item["label"] == ""));
}

#[test]
fn entity_queue_command_tellraw_json_maps_scalar_and_array_embeddings() {
    let mut server = Dispatcher::try_new().expect("language server init");
    let uri = "file:///workspace/BP/entities/tellraw.json";
    let source = r#"{
  "format_version": "1.21.0",
  "minecraft:entity": {
    "description": { "identifier": "demo:tellraw" },
    "events": {
      "demo:scalar": {
        "queue_command": {
          "command": "tellraw @a {\"rawtext\":[{\"text\":\"Hello \\\"world\\\" 😀\"}]}"
        }
      },
      "demo:array": {
        "queue_command": {
          "command": ["execute as @s run tellraw @a {\"rawtext\":[{\"selector\":\"@s\"}]}\"]
        }
      }
    }
  }
}"#;
    let opened = server.handle(notification(
        "textDocument/didOpen",
        json!({
            "textDocument": { "uri": uri, "languageId": "json", "version": 1, "text": source }
        }),
    ));
    assert!(opened[0]["params"]["diagnostics"]
        .as_array()
        .unwrap()
        .iter()
        .all(|diagnostic| !diagnostic["code"]
            .as_str()
            .is_some_and(|code| code.starts_with("std/schema/"))));

    let completion_source = source.replace("\\\"text\\\"", "\\\"te\\\"");
    server.handle(notification(
        "textDocument/didChange",
        json!({
            "textDocument": { "uri": uri, "version": 2 },
            "contentChanges": [{ "text": completion_source }]
        }),
    ));
    let cursor = completion_source.find("\\\"te\\\"").unwrap() + 3;
    let completion = server.handle(request(
        85,
        "textDocument/completion",
        json!({ "textDocument": { "uri": uri }, "position": position_at(&completion_source, cursor) }),
    ));
    let items = completion_items(&completion[0]);
    assert!(
        items.iter().any(|item| item["label"] == "text"),
        "unexpected embedded completion items: {items:?}"
    );
    assert!(!items.iter().any(|item| item["label"] == "teleport"));

    let tokens = server.handle(request(
        86,
        "textDocument/semanticTokens/full",
        json!({ "textDocument": { "uri": uri } }),
    ));
    assert!(!tokens[0]["result"]["data"].as_array().unwrap().is_empty());
}

#[test]
fn embedded_tellraw_array_completion_uses_child_schema_and_preserves_bracket() {
    let mut server = Dispatcher::try_new().expect("language server init");
    let uri = "file:///workspace/BP/entities/tellraw-array.json";
    let source = r#"{
  "format_version": "1.21.0",
  "minecraft:entity": {
    "description": { "identifier": "demo:tellraw_array" },
    "events": {
      "demo:event": {
        "queue_command": {
          "command": "tellraw @a {\"rawtext\":[]}"
        }
      }
    }
  }
}"#;
    server.handle(notification(
        "textDocument/didOpen",
        json!({
            "textDocument": { "uri": uri, "languageId": "json", "version": 1, "text": source }
        }),
    ));

    let cursor = source.find("\\\"rawtext\\\":[]").unwrap() + "\\\"rawtext\\\":".len() + 1;
    let cursor_position = position_at(source, cursor);
    let completion = server.handle(request(
        87,
        "textDocument/completion",
        json!({ "textDocument": { "uri": uri }, "position": cursor_position }),
    ));
    let items = completion[0]["result"].as_array().unwrap();
    let object = items
        .iter()
        .find(|item| item["label"] == "{}")
        .expect("rawtext array should complete its child object");
    assert_eq!(
        object["textEdit"]["range"]["start"],
        position_at(source, cursor)
    );
    assert_eq!(
        object["textEdit"]["range"]["end"],
        position_at(source, cursor)
    );
}

#[test]
fn mcfunction_setblock_completion_uses_project_block_schema_values() {
    let root = "file:///salp/block-completion";
    let uri = join_workspace_uri(root, "BP/functions/main.mcfunction");
    let source = "setblock ~ ~ ~ stone";
    let snapshot = WorkspaceSnapshot {
        root_uri: root.into(),
        config_source: r#"{
          "name":"Blocks",
          "namespace":"demo",
          "targetVersion":"1.21.0",
          "packs":{"behavior":"BP"}
        }"#
        .into(),
        files: vec![
            WorkspaceFileEntry {
                bytes: None,
                path: "BP/functions/main.mcfunction".into(),
                source: source.into(),
            },
            WorkspaceFileEntry {
                bytes: None,
                path: "BP/blocks/ore.json".into(),
                source: r#"{"minecraft:block":{"description":{"identifier":"demo:ore"}}}"#.into(),
            },
        ],
        revision: 0,
    };
    let mut server = Dispatcher::with_workspace(snapshot).unwrap();
    server.handle(notification(
        "textDocument/didOpen",
        json!({
            "textDocument": {
                "uri": uri,
                "languageId": "mcfunction",
                "version": 1,
                "text": source
            }
        }),
    ));
    // Cut to a page: the project's names go before vanilla's.
    let untyped = source.find("stone").unwrap();
    for (character, name) in [(untyped, "demo:ore"), (source.len(), "minecraft:stone")] {
        let completion = server.handle(request(
            83,
            "textDocument/completion",
            json!({ "textDocument": { "uri": uri }, "position": { "line": 0, "character": character } }),
        ));
        let list = &completion[0]["result"];
        let items = list["items"].as_array().or(list.as_array()).unwrap();
        assert!(items.iter().any(|item| item["label"] == name), "{name}");
        assert_eq!(list["isIncomplete"] == true, character == untyped);
    }
}

#[test]
fn mcfunction_lsp_features_are_project_aware() {
    let root = "file:///salp/workspace/functions";
    let main_uri = join_workspace_uri(root, "BP/functions/main.mcfunction");
    let target_uri = join_workspace_uri(root, "BP/functions/demo/start.mcfunction");
    let source = "# header\nfunction demo/start  \nexecute as @a run function demo/start\n";
    let snapshot = WorkspaceSnapshot {
        root_uri: root.into(),
        config_source: r#"{
          "name":"Functions",
          "namespace":"demo",
          "targetVersion":"1.21.0",
          "packs":{"behavior":"BP","resource":"RP"}
        }"#
        .into(),
        files: vec![
            WorkspaceFileEntry {
                bytes: None,
                path: "BP/functions/main.mcfunction".into(),
                source: source.into(),
            },
            WorkspaceFileEntry {
                bytes: None,
                path: "BP/functions/demo/start.mcfunction".into(),
                source: "say started\n".into(),
            },
        ],
        revision: 0,
    };
    let mut server = Dispatcher::with_workspace(snapshot).unwrap();
    server.handle(notification(
        "textDocument/didOpen",
        json!({ "textDocument": { "uri": target_uri, "languageId": "mcfunction", "version": 1, "text": "say started\n" } }),
    ));
    server.handle(notification(
        "textDocument/didOpen",
        json!({ "textDocument": { "uri": main_uri, "languageId": "mcfunction", "version": 1, "text": source } }),
    ));

    let signature = server.handle(request(
        301,
        "textDocument/signatureHelp",
        json!({ "textDocument": { "uri": main_uri }, "position": position_at(source, source.find("demo/start").unwrap()) }),
    ));
    assert!(signature[0]["result"]["signatures"].as_array().is_some());

    let symbols = server.handle(request(
        302,
        "textDocument/documentSymbol",
        json!({ "textDocument": { "uri": main_uri } }),
    ));
    assert!(symbols[0]["result"]
        .as_array()
        .unwrap()
        .iter()
        .any(|item| item["name"] == "function"));

    let folding = server.handle(request(
        303,
        "textDocument/foldingRange",
        json!({ "textDocument": { "uri": main_uri } }),
    ));
    assert_eq!(
        folding[0]["result"].as_array().unwrap().len(),
        0,
        "single comment does not fold"
    );

    let formatting = server.handle(request(
        304,
        "textDocument/formatting",
        json!({ "textDocument": { "uri": main_uri }, "options": { "tabSize": 4, "insertSpaces": true } }),
    ));
    assert!(formatting[0]["result"][0]["newText"]
        .as_str()
        .unwrap()
        .contains("function demo/start\n"));
    assert!(!formatting[0]["result"][0]["newText"]
        .as_str()
        .unwrap()
        .contains("start  \n"));

    let target_offset = source.find("demo/start").unwrap();
    let definition = server.handle(request(
        305,
        "textDocument/definition",
        json!({ "textDocument": { "uri": main_uri }, "position": position_at(source, target_offset + 2) }),
    ));
    assert_eq!(definition[0]["result"]["uri"], target_uri);

    let definition_from_file = server.handle(request(
        3051,
        "textDocument/definition",
        json!({ "textDocument": { "uri": target_uri }, "position": { "line": 0, "character": 0 } }),
    ));
    assert_eq!(definition_from_file[0]["result"]["uri"], target_uri);

    let references_from_definition = server.handle(request(
        3052,
        "textDocument/references",
        json!({ "textDocument": { "uri": target_uri }, "position": { "line": 0, "character": 0 }, "context": { "includeDeclaration": true } }),
    ));
    assert_eq!(
        references_from_definition[0]["result"]
            .as_array()
            .unwrap()
            .len(),
        3
    );

    let references = server.handle(request(
        306,
        "textDocument/references",
        json!({ "textDocument": { "uri": main_uri }, "position": position_at(source, target_offset + 2), "context": { "includeDeclaration": true } }),
    ));
    assert_eq!(references[0]["result"].as_array().unwrap().len(), 3);
    assert!(references[0]["result"]
        .as_array()
        .unwrap()
        .iter()
        .any(|location| location["uri"] == target_uri));

    let links = server.handle(request(
        307,
        "textDocument/documentLink",
        json!({ "textDocument": { "uri": main_uri } }),
    ));
    assert_eq!(links[0]["result"].as_array().unwrap().len(), 2);

    let function_hover = server.handle(request(
        309,
        "textDocument/hover",
        json!({ "textDocument": { "uri": main_uri }, "position": position_at(source, target_offset + 2) }),
    ));
    assert!(function_hover[0]["result"]["contents"]["value"]
        .as_str()
        .unwrap()
        .contains("demo/start"));

    let code_actions = server.handle(request(
        310,
        "textDocument/codeAction",
        json!({
            "textDocument": { "uri": main_uri },
            "range": { "start": { "line": 1, "character": 0 }, "end": { "line": 1, "character": 20 } },
            "context": { "diagnostics": [] }
        }),
    ));
    assert_eq!(code_actions[0]["result"][0]["title"], "Format mcfunction");

    let renamed = server.handle(request(
        308,
        "textDocument/rename",
        json!({ "textDocument": { "uri": main_uri }, "position": position_at(source, target_offset + 2), "newName": "demo/renamed" }),
    ));
    let document_changes = renamed[0]["result"]["documentChanges"].as_array().unwrap();
    assert_eq!(document_changes.len(), 2);
    assert_eq!(document_changes[0]["textDocument"]["uri"], main_uri);
    assert_eq!(document_changes[0]["edits"].as_array().unwrap().len(), 2);
    assert_eq!(document_changes[1]["kind"], "rename");
    assert_eq!(document_changes[1]["oldUri"], target_uri);
    assert_eq!(
        document_changes[1]["newUri"],
        join_workspace_uri(root, "BP/functions/demo/renamed.mcfunction")
    );

    let renamed_from_definition = server.handle(request(
        3081,
        "textDocument/rename",
        json!({ "textDocument": { "uri": target_uri }, "position": { "line": 0, "character": 0 }, "newName": "demo/renamed-from-definition" }),
    ));
    assert!(renamed_from_definition[0]["result"]["documentChanges"].is_array());

    // Warm the project-wide function index, then change one open file. The
    // next navigation request must observe the new reference without
    // retaining the old generation's entries.
    let changed_source = "# header\nfunction demo/other\n";
    server.handle(notification(
        "textDocument/didChange",
        json!({
            "textDocument": { "uri": main_uri, "version": 2 },
            "contentChanges": [{ "text": changed_source }]
        }),
    ));
    let changed_references = server.handle(request(
        311,
        "textDocument/references",
        json!({ "textDocument": { "uri": main_uri }, "position": position_at(changed_source, changed_source.find("demo/other").unwrap()), "context": { "includeDeclaration": true } }),
    ));
    assert_eq!(changed_references[0]["result"].as_array().unwrap().len(), 1);

    // An open document outlives its file; closing it drops the function.
    server.apply_workspace_file_change("BP/functions/demo/start.mcfunction", None, None);
    let definition_at_target = |server: &mut Dispatcher, id| {
        server.handle(request(
            id,
            "textDocument/definition",
            json!({ "textDocument": { "uri": target_uri }, "position": { "line": 0, "character": 0 } }),
        ))
    };
    assert_eq!(
        definition_at_target(&mut server, 312)[0]["result"],
        definition_from_file[0]["result"]
    );
    server.handle(notification(
        "textDocument/didClose",
        json!({ "textDocument": { "uri": target_uri } }),
    ));
    let removed_definition = definition_at_target(&mut server, 313);
    assert!(removed_definition[0]["result"].is_null());
}

#[test]
fn completion_resolve_works_for_molang_and_mcfunction() {
    let mut server = Dispatcher::try_new().expect("language server init");
    server.handle(notification(
        "textDocument/didOpen",
        json!({
            "textDocument": {
                "uri": URI,
                "languageId": "molang",
                "version": 1,
                "text": "math.sin(1)"
            }
        }),
    ));
    let molang_item = server.handle(request(
        10,
        "textDocument/completion",
        json!({
            "textDocument": { "uri": URI },
            "position": { "line": 0, "character": 5 }
        }),
    ))[0]["result"]
        .as_array()
        .unwrap()
        .iter()
        .find(|item| item["label"] == "math.sin")
        .expect("math.sin completion")
        .clone();
    assert!(molang_item.get("documentation").is_none() || molang_item["documentation"].is_null());
    let molang_resolved = server.handle(request(11, "completionItem/resolve", molang_item));
    assert!(molang_resolved[0]["result"]["documentation"]["value"]
        .as_str()
        .is_some_and(|value| value.contains("Sine of value in degrees")));

    server.handle(notification(
        "textDocument/didOpen",
        json!({
            "textDocument": {
                "uri": MCFUNCTION_URI,
                "languageId": "mcfunction",
                "version": 1,
                "text": "execute "
            }
        }),
    ));
    let mcfunction_item = server.handle(request(
        12,
        "textDocument/completion",
        json!({
            "textDocument": { "uri": MCFUNCTION_URI },
            "position": { "line": 0, "character": 8 }
        }),
    ))[0]["result"]
        .as_array()
        .unwrap()
        .iter()
        .find(|item| item["label"] == "at")
        .expect("execute at completion")
        .clone();
    assert!(
        mcfunction_item.get("documentation").is_none()
            || mcfunction_item["documentation"].is_null()
    );
    let mcfunction_resolved = server.handle(request(13, "completionItem/resolve", mcfunction_item));
    assert!(mcfunction_resolved[0]["result"]["documentation"]
        .as_str()
        .or_else(|| mcfunction_resolved[0]["result"]["documentation"]["value"].as_str())
        .is_some_and(|value| value.contains("execution position")));
}

#[test]
fn host_file_changes_reach_a_seeded_native_project() {
    let root = std::env::temp_dir().join(format!("salp-lsp-watched-{}", std::process::id()));
    let functions = root.join("BP/functions");
    std::fs::create_dir_all(&functions).unwrap();
    std::fs::write(
        root.join("config.json"),
        r#"{"name":"test","targetVersion":"1.21.0","packs":{"behaviorPack":"./BP"}}"#,
    )
    .unwrap();
    let main = functions.join("main.mcfunction");
    std::fs::write(&main, "function added").unwrap();
    let uri = format!("file://{}", main.display());
    let mut server = native_server(&root);
    server.handle(notification(
        "textDocument/didOpen",
        json!({ "textDocument": { "uri": uri, "languageId": "mcfunction", "version": 1, "text": "function added" } }),
    ));
    let definition = |server: &mut Dispatcher| {
        server.handle(request(
            1,
            "textDocument/definition",
            json!({ "textDocument": { "uri": uri }, "position": { "line": 0, "character": 10 } }),
        ))[0]["result"]
            .clone()
    };
    assert!(definition(&mut server).is_null());

    let added = functions.join("added.mcfunction");
    std::fs::write(&added, "say added").unwrap();
    server.apply_workspace_file_change("BP/functions/added.mcfunction", Some("say added"), None);
    assert_eq!(
        definition(&mut server)["uri"],
        format!("file://{}", added.display())
    );
    std::fs::remove_dir_all(root).unwrap();
}

#[test]
fn titleraw_json_completion_hover_and_diagnostics_use_the_raw_message_schema() {
    let mut server = Dispatcher::try_new().unwrap();
    let source = r#"execute as @s run titleraw @a actionbar {"rawtext":[{"t"}]}"#;
    server.handle(notification(
        "textDocument/didOpen",
        json!({"textDocument":{
            "uri":MCFUNCTION_URI, "languageId":"mcfunction", "version":1, "text":source
        }}),
    ));
    let result = server.handle(request(901, "textDocument/completion", json!({
        "textDocument":{"uri":MCFUNCTION_URI}, "position":position_at(source,source.find("\"t\"").unwrap()+2)
    })));
    let item = completion_items(&result[0])
        .iter()
        .find(|item| item["label"] == "text")
        .unwrap();
    assert!(apply_completion_text_edit(source, item)
        .starts_with("execute as @s run titleraw @a actionbar "));
    let invalid = r#"titleraw @a title {"rawtext":[{"text":42}]}"#;
    let changed = server.handle(notification(
        "textDocument/didChange",
        json!({
            "textDocument":{"uri":MCFUNCTION_URI,"version":2},"contentChanges":[{"text":invalid}]
        }),
    ));
    assert!(
        changed[0]["params"]["diagnostics"]
            .as_array()
            .unwrap()
            .iter()
            .any(|item| item["code"] == "std/schema/invalid-value"),
        "{changed:?}"
    );
    let hover = server.handle(request(902,"textDocument/hover",json!({
        "textDocument":{"uri":MCFUNCTION_URI},"position":position_at(invalid,invalid.find("\"rawtext\"").unwrap()+3)
    })));
    assert!(
        hover[0]["result"]["contents"]
            .to_string()
            .contains("Ordered list"),
        "{hover:?}"
    );
}

#[test]
fn untyped_json_arguments_receive_json_syntax_diagnostics() {
    let mut server = Dispatcher::try_new().unwrap();
    let source = r#"give @s stone 1 0 {"minecraft:keep_on_death":}"#;
    let result = server.handle(notification(
        "textDocument/didOpen",
        json!({"textDocument":{
            "uri":MCFUNCTION_URI,"languageId":"mcfunction","version":1,"text":source
        }}),
    ));
    assert!(
        result[0]["params"]["diagnostics"]
            .as_array()
            .unwrap()
            .iter()
            .any(|item| item["code"] == "std/json/syntax"),
        "{result:?}"
    );
}

#[test]
fn embedded_json_completion_edits_preserve_outer_json_encoding() {
    for command in ["tellraw @s", "titleraw @s title"] {
        let mut server = Dispatcher::try_new().unwrap();
        let uri = "file:///workspace/BP/entities/embedded-json.json";
        let source = json!({"format_version":"1.21.0","minecraft:entity":{
            "description":{"identifier":"demo:test"},"events":{"demo:go":{"queue_command":{
                "command":format!(r#"{command} {{"rawtext":[{{"t":""}}]}}"#)
            }}}
        }})
        .to_string();
        server.handle(notification(
            "textDocument/didOpen",
            json!({"textDocument":{
                "uri":uri,"languageId":"json","version":1,"text":source
            }}),
        ));
        let result = server.handle(request(903,"textDocument/completion",json!({
            "textDocument":{"uri":uri},"position":position_at(&source,source.find("\\\"t\\\"").unwrap()+3)
        })));
        let item = completion_items(&result[0])
            .iter()
            .find(|item| item["label"] == "text")
            .unwrap();
        assert!(
            item["filterText"].as_str().unwrap().starts_with("\\\"text"),
            "{item:?}"
        );
        let edited: Value =
            serde_json::from_str(&apply_completion_text_edit(&source, item)).unwrap();
        let decoded = edited["minecraft:entity"]["events"]["demo:go"]["queue_command"]["command"]
            .as_str()
            .unwrap();
        assert!(decoded.contains(r#""text""#), "{decoded}");
        assert!(!decoded.contains(r#"\"text\""#), "{decoded}");
    }
}

#[test]
fn execute_if_block_accepts_unqualified_vanilla_identifiers() {
    let snapshot = WorkspaceSnapshot {
        root_uri: "file:///workspace".into(),
        config_source: r#"{"name":"test","namespace":"demo","targetVersion":"1.21.90","packs":{"behavior":"BP"}}"#.into(),
        files: vec![],
        revision: 1,
    };
    let mut server = Dispatcher::with_workspace(snapshot).unwrap();
    let source = "execute as @s[type=player] if block ~ ~ ~ acacia_button run say Hey";
    let opened = server.handle(notification(
        "textDocument/didOpen",
        json!({"textDocument": {
            "uri": MCFUNCTION_URI, "languageId": "mcfunction", "version": 1, "text": source
        }}),
    ));
    let diagnostics = opened[0]["params"]["diagnostics"].as_array().unwrap();
    assert!(diagnostics.is_empty(), "{diagnostics:?}");
}

#[test]
fn execute_hover_and_signature_help_see_edits_before_background_analysis() {
    let mut server = Dispatcher::try_new().unwrap();
    server.handle_deferred(notification(
        "textDocument/didOpen",
        json!({"textDocument": {
            "uri": MCFUNCTION_URI, "languageId": "mcfunction", "version": 1,
            "text": "execute as @s run say hello"
        }}),
    ));
    let source = "execute as @s run setblock ~ ~ ~ stone";
    server.handle_deferred(notification(
        "textDocument/didChange",
        json!({
            "textDocument": {"uri": MCFUNCTION_URI, "version": 2},
            "contentChanges": [{"text": source}]
        }),
    ));
    let signature = server.handle_deferred(request(
        911,
        "textDocument/signatureHelp",
        json!({
            "textDocument": {"uri": MCFUNCTION_URI},
            "position": position_at(source, source.find("stone").unwrap())
        }),
    ));
    assert!(
        signature[0]["result"]["signatures"][0]["label"]
            .as_str()
            .is_some_and(|label| label.starts_with("setblock ")),
        "{signature:?}"
    );
    assert_eq!(signature[0]["result"]["activeParameter"], 3);
    let command_start = source.find("setblock").unwrap();
    let hover = server.handle_deferred(request(
        912,
        "textDocument/hover",
        json!({
            "textDocument": {"uri": MCFUNCTION_URI},
            "position": position_at(source, command_start + 1)
        }),
    ));
    assert!(!hover[0]["result"]["contents"].is_null(), "{hover:?}");
    assert_eq!(
        hover[0]["result"]["range"],
        json!({
            "start": position_at(source, command_start),
            "end": position_at(source, command_start + "setblock".len())
        })
    );
}

#[test]
fn scores_map_completes_local_and_project_objectives_before_background_analysis() {
    for same_file in [true, false] {
        let root = "file:///salp/scores-completion";
        let uri = join_workspace_uri(root, "BP/functions/main.mcfunction");
        let source = if same_file {
            "scoreboard objectives add test dummy\neffect @s[scores={}] wither 30 1"
        } else {
            "effect @s[scores={}] wither 30 1"
        };
        let snapshot = WorkspaceSnapshot {
        root_uri: root.into(),
        config_source: r#"{"name":"test","namespace":"demo","targetVersion":"1.21.80","packs":{"behavior":"BP"}}"#.into(),
        files: vec![
            WorkspaceFileEntry { bytes: None,
                path: "BP/functions/main.mcfunction".into(),
                source: "".into(),
            },
            WorkspaceFileEntry { bytes: None,
                path: "BP/functions/setup.mcfunction".into(),
                source: if same_file {
                    "scoreboard objectives add other dummy"
                } else {
                    "scoreboard objectives add test dummy\nscoreboard objectives add other dummy"
                }.into(),
            },
        ],
        revision: 1,
    };
        let mut server = Dispatcher::with_workspace(snapshot).unwrap();
        server.handle_deferred(notification(
            "textDocument/didOpen",
            json!({"textDocument": {
                "uri": uri, "languageId": "mcfunction", "version": 1, "text": ""
            }}),
        ));
        server.handle_deferred(notification(
            "textDocument/didChange",
            json!({
                "textDocument": {"uri": uri, "version": 2},
                "contentChanges": [{"text": source}]
            }),
        ));
        let result = server.handle_deferred(request(
            907,
            "textDocument/completion",
            json!({
                "textDocument": {"uri": uri},
                "position": position_at(source, source.find('}').unwrap())
            }),
        ));
        let items = completion_items(&result[0]);
        assert!(
            !items.iter().any(|item| item["label"] == "{}"),
            "{result:?}"
        );
        assert!(
            items.iter().any(|item| item["label"] == "other"),
            "{result:?}"
        );
        let item = items
            .iter()
            .find(|item| item["label"] == "test")
            .unwrap_or_else(|| panic!("missing objective: {result:?}"));
        assert_eq!(
            apply_completion_text_edit(source, item),
            source.replace("scores={}", "scores={test=}")
        );
    }
}

#[test]
fn scores_map_completes_in_standalone_buffers_before_background_analysis() {
    let mut server = Dispatcher::try_new().unwrap();
    let source = "scoreboard objectives add test dummy\neffect @s[scores={te}] wither 30 1";
    server.handle_deferred(notification(
        "textDocument/didOpen",
        json!({"textDocument": {
            "uri": MCFUNCTION_URI, "languageId": "mcfunction", "version": 1, "text": source
        }}),
    ));
    let result = server.handle_deferred(request(
        908,
        "textDocument/completion",
        json!({
            "textDocument": {"uri": MCFUNCTION_URI},
            "position": position_at(source, source.find('}').unwrap())
        }),
    ));
    let items = completion_items(&result[0]);
    assert!(
        !items.iter().any(|item| item["label"] == "{}"),
        "{result:?}"
    );
    let item = items
        .iter()
        .find(|item| item["label"] == "test")
        .unwrap_or_else(|| panic!("missing objective: {result:?}"));
    assert_eq!(
        apply_completion_text_edit(source, item),
        "scoreboard objectives add test dummy\neffect @s[scores={test=}] wither 30 1"
    );
}

#[test]
fn accepting_scores_braces_opens_an_empty_objective_slot() {
    let mut server = Dispatcher::try_new().unwrap();
    let source = "scoreboard objectives add test dummy\neffect @s[scores=] wither 30 1";
    server.handle_deferred(notification(
        "textDocument/didOpen",
        json!({"textDocument": {
            "uri": MCFUNCTION_URI, "languageId": "mcfunction", "version": 1, "text": source
        }}),
    ));
    let result = server.handle_deferred(request(
        909,
        "textDocument/completion",
        json!({
            "textDocument": {"uri": MCFUNCTION_URI},
            "position": position_at(source, source.find(']').unwrap())
        }),
    ));
    let items = completion_items(&result[0]);
    let constructor = items.iter().find(|item| item["label"] == "{}").unwrap();
    assert_eq!(constructor["insertTextFormat"], 2);
    assert_eq!(
        constructor["command"]["command"],
        "editor.action.triggerSuggest"
    );
    let resolved =
        server.handle_deferred(request(910, "completionItem/resolve", constructor.clone()));
    assert_eq!(resolved[0]["result"]["command"], constructor["command"]);
    let mut edit = constructor.clone();
    let snippet = edit["textEdit"]["newText"].as_str().unwrap();
    assert_eq!(
        snippet, "{${1}}",
        "the objective slot must be empty, without placeholder text filtering the list"
    );
    edit["textEdit"]["newText"] = json!(snippet.replace("${1}", ""));
    let accepted = apply_completion_text_edit(source, &edit);
    server.handle_deferred(notification(
        "textDocument/didChange",
        json!({
            "textDocument": {"uri": MCFUNCTION_URI, "version": 2},
            "contentChanges": [{"text": accepted}]
        }),
    ));
    let result = server.handle_deferred(request(
        910,
        "textDocument/completion",
        json!({
            "textDocument": {"uri": MCFUNCTION_URI},
            "position": position_at(&accepted, accepted.find('}').unwrap())
        }),
    ));
    let items = completion_items(&result[0]);
    assert!(
        items.iter().any(|item| item["label"] == "test"),
        "{result:?}"
    );
    assert!(
        !items.iter().any(|item| item["label"] == "{}"),
        "{result:?}"
    );
}

#[test]
fn attached_block_states_complete_project_state_names_and_integer_values() {
    let snapshot = WorkspaceSnapshot {
        root_uri: "file:///salp/attached-block-state-tests".into(),
        config_source: r#"{"name":"test","namespace":"salp_tests","targetVersion":"1.21.80","packs":{"behavior":"BP","resource":"RP"}}"#.into(),
        files: vec![WorkspaceFileEntry { bytes: None,
            path: "BP/blocks/test.json".into(),
            source: json!({
                "format_version": "1.21.80",
                "minecraft:block": {
                    "description": {
                        "identifier": "salp_tests:test",
                        "menu_category": {"category": "construction"},
                        "states": {"salp_tests:my_state": [0, 1, 2]}
                    },
                    "components": {}
                }
            }).to_string().into(),
        }],
        revision: 1,
    };
    let uri = join_workspace_uri(&snapshot.root_uri, "BP/functions/main.mcfunction");
    let mut server = Dispatcher::with_workspace(snapshot).unwrap();
    for (source, labels) in [
        (
            "setblock 0 0 0 salp_tests:test[]",
            vec!["salp_tests:my_state"],
        ),
        (
            r#"setblock 0 0 0 salp_tests:test["salp_tests:my_state"=]"#,
            vec!["0", "1", "2"],
        ),
    ] {
        server.handle(notification(
            "textDocument/didOpen",
            json!({"textDocument": {
                "uri": uri, "languageId": "mcfunction", "version": 1, "text": source
            }}),
        ));
        let result = server.handle(request(
            906,
            "textDocument/completion",
            json!({
                "textDocument": {"uri": uri},
                "position": position_at(source, source.len() - 1)
            }),
        ));
        let items = completion_items(&result[0]);
        for label in labels {
            let item = items
                .iter()
                .find(|item| item["label"] == label)
                .unwrap_or_else(|| panic!("missing {label}: {result:?}"));
            let expected = if label == "salp_tests:my_state" {
                r#"setblock 0 0 0 salp_tests:test["salp_tests:my_state"=]"#.to_owned()
            } else {
                format!(r#"setblock 0 0 0 salp_tests:test["salp_tests:my_state"={label}]"#)
            };
            assert_eq!(apply_completion_text_edit(source, item), expected);
        }
    }
}

#[test]
fn block_state_completions_refresh_when_lightning_domains_change() {
    let block = |value| {
        json!({"minecraft:block":{"description":{
            "identifier":"demo:lamp","states":{"demo:mode":[value]}
        }}})
        .to_string()
    };
    let snapshot = WorkspaceSnapshot {
        root_uri:"file:///salp/mcfunction-state-tests".into(),
        config_source:r#"{"name":"test","namespace":"demo","targetVersion":"1.21.0","packs":{"behavior":"BP","resource":"RP"}}"#.into(),
        files:vec![WorkspaceFileEntry { bytes: None,path:"BP/blocks/lamp.json".into(),source:block("one").into()}],
        revision:1,
    };
    let uri = join_workspace_uri(&snapshot.root_uri, "BP/functions/main.mcfunction");
    let mut server = Dispatcher::with_workspace(snapshot).unwrap();
    let source = r#"setblock ~ ~ ~ demo:lamp ["demo:mode"=""#;
    server.handle(notification(
        "textDocument/didOpen",
        json!({"textDocument":{
            "uri":uri,"languageId":"mcfunction","version":1,"text":source
        }}),
    ));
    for (id, expected) in [(904, "one"), (905, "two")] {
        if id == 905 {
            server.apply_workspace_file_change("BP/blocks/lamp.json", Some(&block("two")), None);
        }
        let result = server.handle(request(
            id,
            "textDocument/completion",
            json!({
                "textDocument":{"uri":uri},"position":position_at(source,source.len())
            }),
        ));
        let items = result[0]["result"].as_array().unwrap();
        assert!(
            items
                .iter()
                .any(|item| item["label"] == format!("\"{expected}\"")),
            "{result:?}"
        );
        assert!(
            !items.iter().any(|item| item["label"]
                == format!("\"{}\"", if expected == "one" { "two" } else { "one" })),
            "{result:?}"
        );
    }
}
