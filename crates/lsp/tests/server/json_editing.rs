use super::common::*;

#[test]
fn json_document_features_cover_outline_folding_formatting_links_and_fixes() {
    let mut server = Dispatcher::try_new().expect("language server init");
    let uri = "file:///workspace/example.jsonc";
    let source =
        "{\n  \"name\":{\"value\":\"./other.json\"},\n  // comment\n  \"items\":[1,2,],\n}";
    let opened = server.handle(notification(
        "textDocument/didOpen",
        json!({ "textDocument": { "uri": uri, "languageId": "jsonc", "version": 1, "text": source } }),
    ));

    let symbols = server.handle(request(
        2,
        "textDocument/documentSymbol",
        json!({ "textDocument": { "uri": uri } }),
    ));
    assert!(symbols[0]["result"]
        .as_array()
        .unwrap()
        .iter()
        .any(|item| item["name"] == "name"));

    let folding = server.handle(request(
        3,
        "textDocument/foldingRange",
        json!({ "textDocument": { "uri": uri } }),
    ));
    assert!(!folding[0]["result"].as_array().unwrap().is_empty());

    let formatting = server.handle(request(
        4,
        "textDocument/formatting",
        json!({
            "textDocument": { "uri": uri }, "options": { "tabSize": 2, "insertSpaces": true }
        }),
    ));
    assert_eq!(formatting[0]["result"].as_array().unwrap().len(), 1);
    assert!(formatting[0]["result"][0]["newText"]
        .as_str()
        .unwrap()
        .contains("// comment"));

    let range_formatting = server.handle(request(
        41,
        "textDocument/rangeFormatting",
        json!({
            "textDocument": { "uri": uri },
            "range": { "start": { "line": 0, "character": 0 }, "end": { "line": 4, "character": 1 } },
            "options": { "tabSize": 2, "insertSpaces": true }
        }),
    ));
    let range_edit = range_formatting[0]["result"]
        .as_array()
        .and_then(|edits| edits.first())
        .expect("range formatter should return an edit");
    assert!(range_edit["range"]["end"]["line"]
        .as_u64()
        .is_some_and(|line| line <= 4));

    let links = server.handle(request(
        5,
        "textDocument/documentLink",
        json!({ "textDocument": { "uri": uri } }),
    ));
    assert_eq!(links[0]["result"].as_array().unwrap().len(), 1);
    assert!(links[0]["result"][0]["target"]
        .as_str()
        .unwrap()
        .contains("other.json"));

    let actions = server.handle(request(6, "textDocument/codeAction", json!({
        "textDocument": { "uri": uri }, "range": { "start": { "line": 0, "character": 0 }, "end": { "line": 5, "character": 1 } }, "context": { "diagnostics": opened[0]["params"]["diagnostics"] }
    })));
    assert!(actions[0]["result"]
        .as_array()
        .unwrap()
        .iter()
        .any(|item| item["title"] == "Remove trailing comma"));
}

#[test]
fn json_range_formatting_formats_selected_lines_without_formatting_the_document() {
    let mut server = Dispatcher::try_new().expect("language server init");
    let uri = "file:///workspace/range.json";
    let source = "{\n\"a\":{\"b\":1},\n\"c\":2\n}";
    server.handle(notification(
        "textDocument/didOpen",
        json!({ "textDocument": { "uri": uri, "languageId": "json", "version": 1, "text": source } }),
    ));

    let responses = server.handle(request(
        1,
        "textDocument/rangeFormatting",
        json!({
            "textDocument": { "uri": uri },
            "range": { "start": { "line": 1, "character": 0 }, "end": { "line": 1, "character": 12 } },
            "options": { "tabSize": 2, "insertSpaces": true }
        }),
    ));
    let edits = responses[0]["result"].as_array().expect("range edits");
    assert_eq!(edits.len(), 1);
    assert_eq!(edits[0]["range"]["start"]["line"], 1);
    assert_eq!(edits[0]["range"]["end"]["line"], 1);
    assert_eq!(edits[0]["newText"], "  \"a\": { \"b\": 1 },");
}

#[test]
fn json_formatting_indents_objects_inside_arrays() {
    let mut server = Dispatcher::try_new().expect("language server init");
    let uri = "file:///workspace/array-objects.json";
    let source = r#"{"items":[{"nested":{"value":1}}]}"#;
    server.handle(notification(
        "textDocument/didOpen",
        json!({ "textDocument": { "uri": uri, "languageId": "json", "version": 1, "text": source } }),
    ));

    let formatting = server.handle(request(
        42,
        "textDocument/formatting",
        json!({
            "textDocument": { "uri": uri },
            "options": { "tabSize": 2, "insertSpaces": true }
        }),
    ));
    assert_eq!(
        formatting[0]["result"][0]["newText"],
        concat!(
            "{\n",
            "  \"items\": [\n",
            "    {\n",
            "      \"nested\": { \"value\": 1 }\n",
            "    }\n",
            "  ]\n",
            "}\n"
        )
    );

    let tab_formatting = server.handle(request(
        43,
        "textDocument/formatting",
        json!({
            "textDocument": { "uri": uri },
            "options": { "tabSize": 4, "insertSpaces": false }
        }),
    ));
    assert!(tab_formatting[0]["result"][0]["newText"]
        .as_str()
        .unwrap()
        .contains("\t\"items\""));
}

#[test]
fn empty_object_and_array_values_place_the_cursor_inside() {
    let mut server = Dispatcher::try_new().expect("language server init");
    let uri = "file:///workspace/BP/entities/values.json";
    let cases = [
        (
            r#"{"format_version": "1.20.0", "minecraft:entity": {"components": |}}"#,
            "{}",
            "{${1}}",
        ),
        (
            r#"{"format_version": "1.20.0", "minecraft:entity": {"description": {"identifier": "a:b"}, "components": {"minecraft:type_family": {"family": |}}}}"#,
            "[]",
            "[${1}]",
        ),
    ];
    for (version, (case, label, expected)) in cases.into_iter().enumerate() {
        let offset = case.find('|').unwrap();
        let source = case.replace('|', "");
        server.handle(notification(
            "textDocument/didOpen",
            json!({ "textDocument": { "uri": uri, "languageId": "json", "version": version + 1, "text": source } }),
        ));
        let completion = server.handle(request(
            200 + version as i32,
            "textDocument/completion",
            json!({ "textDocument": { "uri": uri }, "position": position_at(&source, offset) }),
        ));
        let item = completion[0]["result"]
            .as_array()
            .unwrap()
            .iter()
            .find(|item| item["label"] == label)
            .unwrap_or_else(|| panic!("{label} value completion: {completion:?}"));
        assert_eq!(item["textEdit"]["newText"], expected);
        assert_eq!(item["insertTextFormat"], 2);
    }
}

#[test]
fn embedded_formatting_reaches_scripts_and_selected_literals() {
    let mut server = Dispatcher::try_new().unwrap();
    for (uri, language, source, expected) in [
        (
            "file:///workspace/BP/scripts/main.ts",
            "typescript",
            "function tick(){player.runCommand('tag  @s add test')}",
            "tag @s add test",
        ),
        (
            "file:///workspace/BP/animations/a.json",
            "json",
            r#"{"animations":{"animation.a":{"timeline":{"0":"v.x=1;"}}}}"#,
            "v.x = 1;",
        ),
    ] {
        server.handle(notification(
            "textDocument/didOpen",
            json!({"textDocument":{"uri":uri,"languageId":language,"version":1,"text":source}}),
        ));
        for method in ["textDocument/formatting", "textDocument/rangeFormatting"] {
            let result=server.handle(request(2,method,json!({"textDocument":{"uri":uri},"options":{"tabSize":2,"insertSpaces":true},"range":{"start":{"line":0,"character":0},"end":{"line":0,"character":source.len()}}})));
            if language == "typescript" {
                let text = &result[0]["result"][0]["newText"];
                if method == "textDocument/formatting" {
                    assert_eq!(
                        text,
                        "function tick() {\n  player.runCommand(\"tag @s add test\");\n}\n"
                    );
                } else {
                    assert_eq!(text, expected);
                }
            }
            assert!(
                result[0]["result"].to_string().contains(expected),
                "{method} {result:?}"
            );
        }
    }
}

#[test]
fn embedded_range_keeps_adjacent_expressions_on_the_same_line() {
    let mut server = Dispatcher::try_new().unwrap();
    let uri = "file:///workspace/BP/animations/a.json";
    let source = r#"{"animations":{"animation.a":{"timeline":{"0":["v.x=1;","v.y=2;"]}}}}"#;
    server.handle(notification(
        "textDocument/didOpen",
        json!({"textDocument":{"uri":uri,"languageId":"json","version":1,"text":source}}),
    ));
    let start = source.find("\"v.x").unwrap();
    let result=server.handle(request(2,"textDocument/rangeFormatting",json!({"textDocument":{"uri":uri},"options":{"tabSize":2,"insertSpaces":true},"range":{"start":{"line":0,"character":start},"end":{"line":0,"character":start+8}}})));
    let text = result[0]["result"][0]["newText"].as_str().unwrap();
    assert!(
        text.contains("v.x = 1;") && text.contains("v.y=2;"),
        "{text}"
    );
}

#[test]
fn script_formatting_uses_untitled_language_and_skips_invalid_buffers() {
    let mut server = Dispatcher::try_new().unwrap();
    for (language, source) in [
        ("javascript", "function f(){return <div/>}"),
        ("javascriptreact", "function f(){return <div/>}"),
        ("typescriptreact", "function f(n:number){return <div/>}"),
        (
            "typescript",
            "player.runCommand('tag  @s add demo'); const n: = 1",
        ),
    ] {
        let uri = format!("untitled:{language}");
        server.handle(notification(
            "textDocument/didOpen",
            json!({"textDocument":{"uri":uri,"languageId":language,"version":1,"text":source}}),
        ));
        let result = server.handle(request(
            2,
            "textDocument/formatting",
            json!({"textDocument":{"uri":uri},"options":{"tabSize":2,"insertSpaces":true}}),
        ));
        let edits = &result[0]["result"];
        if language == "typescript" {
            assert_eq!(edits, &json!([]));
        } else {
            assert!(
                edits[0]["newText"]
                    .as_str()
                    .is_some_and(|s| s.contains("  return <div />;")),
                "{language}: {result:?}"
            );
        }
    }
}
