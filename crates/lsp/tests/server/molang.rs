use super::common::*;

#[test]
fn deferred_molang_requests_answer_against_the_current_version() {
    let mut server = Dispatcher::try_new().expect("language server init");
    server.handle_deferred(notification("textDocument/didOpen", json!({
        "textDocument": { "uri": URI, "languageId": "molang", "version": 1, "text": "math.cos(1)" }
    })));
    server.handle_deferred(notification(
        "textDocument/didChange",
        json!({
            "textDocument": { "uri": URI, "version": 2 },
            "contentChanges": [{ "text": "math.sin(2)" }]
        }),
    ));
    // Molang analysis completes with the edit, so neither request waits for
    // a background poll.
    let completion = server.handle_deferred(request(
        77,
        "textDocument/completion",
        json!({ "textDocument": { "uri": URI }, "position": { "line": 0, "character": 5 } }),
    ));
    assert!(completion[0]["result"]
        .as_array()
        .unwrap()
        .iter()
        .any(|item| item["label"] == "math.sin"));
    let signature = server.handle_deferred(request(
        78,
        "textDocument/signatureHelp",
        json!({ "textDocument": { "uri": URI }, "position": { "line": 0, "character": 9 } }),
    ));
    assert!(signature[0]["result"]["signatures"]
        .as_array()
        .unwrap()
        .iter()
        .any(|item| item["label"].as_str().unwrap().starts_with("math.sin(")));
    // Cancelling an answered request is a no-op.
    assert!(server
        .handle_deferred(notification("$/cancelRequest", json!({ "id": 77 })))
        .is_empty());
}

#[test]
fn initializes_and_advertises_molang_capabilities() {
    let mut server = Dispatcher::try_new().expect("language server init");
    let responses = server.handle(request(1, "initialize", json!({ "capabilities": {} })));
    let capabilities = &responses[0]["result"]["capabilities"];
    assert_eq!(capabilities["textDocumentSync"], 2);
    assert_eq!(capabilities["hoverProvider"], true);
    for character in ["\"", " ", ",", "[", "{", "=", "!"] {
        assert!(capabilities["completionProvider"]["triggerCharacters"]
            .as_array()
            .unwrap()
            .iter()
            .any(|value| value == character));
    }
    assert!(capabilities["signatureHelpProvider"].is_object());
    assert_eq!(capabilities["semanticTokensProvider"]["range"], true);
    assert_eq!(
        capabilities["semanticTokensProvider"]["full"]["delta"],
        true
    );
    assert_eq!(capabilities["documentSymbolProvider"], true);
    assert_eq!(capabilities["foldingRangeProvider"], true);
    assert_eq!(capabilities["documentFormattingProvider"], true);
    assert_eq!(capabilities["documentRangeFormattingProvider"], true);
    assert!(capabilities["documentLinkProvider"].is_object());
    assert_eq!(capabilities["codeActionProvider"], true);
    assert_eq!(capabilities["renameProvider"]["prepareProvider"], true);
}

#[test]
fn serves_completion_hover_and_semantic_tokens() {
    let mut server = Dispatcher::try_new().expect("language server init");
    server.handle(notification(
        "textDocument/didOpen",
        json!({ "textDocument": { "uri": URI, "languageId": "molang", "version": 1, "text": "math.sin(1)" } }),
    ));

    let completion = server.handle(request(
        2,
        "textDocument/completion",
        json!({ "textDocument": { "uri": URI }, "position": { "line": 0, "character": 5 } }),
    ));
    assert!(completion[0]["result"].as_array().unwrap().len() > 1);
    let math_sin = completion[0]["result"]
        .as_array()
        .unwrap()
        .iter()
        .find(|item| item["label"] == "math.sin")
        .expect("math.sin completion");
    assert!(math_sin.get("documentation").is_none() || math_sin["documentation"].is_null());
    assert!(
        math_sin.get("data").is_some(),
        "completion must carry resolve data"
    );

    let resolved = server.handle(request(3, "completionItem/resolve", math_sin.clone()));
    assert_eq!(resolved[0]["result"]["documentation"]["kind"], "markdown");
    assert!(resolved[0]["result"]["documentation"]["value"]
        .as_str()
        .is_some_and(|value| value.contains("Sine of value in degrees")));

    let hover = server.handle(request(
        4,
        "textDocument/hover",
        json!({ "textDocument": { "uri": URI }, "position": { "line": 0, "character": 8 } }),
    ));
    assert_eq!(hover[0]["result"]["contents"]["kind"], "markdown");
    assert!(hover[0]["result"]["contents"]["value"]
        .as_str()
        .is_some_and(|value| value.contains("### `math.sin(degrees: number) → number`")));

    let tokens = server.handle(request(
        5,
        "textDocument/semanticTokens/full",
        json!({ "textDocument": { "uri": URI } }),
    ));
    assert!(!tokens[0]["result"]["data"].as_array().unwrap().is_empty());

    let signature_help = server.handle(request(
        5,
        "textDocument/signatureHelp",
        json!({ "textDocument": { "uri": URI }, "position": { "line": 0, "character": 10 } }),
    ));
    assert_eq!(signature_help[0]["result"]["activeParameter"], 0);
}

#[test]
fn recursive_entity_filters_remain_responsive_for_repeated_completion() {
    let mut server = Dispatcher::try_new().expect("language server init");
    let uri = "file:///workspace/BP/entities/filter.json";
    let mut nested_filter = String::from("{}");
    for _ in 0..64 {
        nested_filter =
            format!(r#"{{"all_of":[{nested_filter}],"any_of":[{{}}],"none_of":[{{}}]}}"#);
    }
    let source = format!(
        r#"{{
  "format_version": "1.16.0",
  "minecraft:entity": {{
    "description": {{ "identifier": "demo:filter" }},
    "components": {{
      "minecraft:behavior.nap": {{
        "can_nap_filters": {nested_filter}
      }}
    }}
  }}
}}"#
    );
    let opened = server.handle(notification(
        "textDocument/didOpen",
        json!({ "textDocument": { "uri": uri, "languageId": "json", "version": 1, "text": source.clone() } }),
    ));
    assert!(opened.iter().all(|message| message.get("error").is_none()));
    let cursor = source
        .find(r#""all_of":[{}]"#)
        .expect("deep nested filter object")
        + r#""all_of":["#.len()
        + 1;
    let started = Instant::now();
    for id in 2..=7 {
        let completion = server.handle(request(
            id,
            "textDocument/completion",
            json!({ "textDocument": { "uri": uri }, "position": position_at(&source, cursor) }),
        ));
        let items = completion[0]["result"].as_array().unwrap();
        assert!(
            items.len() <= 128,
            "recursive filter completion should stay bounded"
        );
    }
    for id in 8..=10 {
        let hover = server.handle(request(
            id,
            "textDocument/hover",
            json!({ "textDocument": { "uri": uri }, "position": position_at(&source, cursor) }),
        ));
        assert!(hover[0].get("error").is_none());
    }
    let changed = server.handle(notification(
        "textDocument/didChange",
        json!({
            "textDocument": { "uri": uri, "version": 2 },
            "contentChanges": [{ "text": source }]
        }),
    ));
    assert!(changed.iter().all(|message| message.get("error").is_none()));
    assert!(started.elapsed() < Duration::from_secs(10));
}

#[test]
fn molang_uses_the_nearest_project_target_version() {
    let root = std::env::temp_dir().join(format!("salp-lsp-target-{}", std::process::id()));
    std::fs::create_dir_all(root.join("scripts")).unwrap();
    std::fs::write(
        root.join("config.json"),
        r#"{"name":"test","targetVersion":"1.17.30","packs":{},"salp":{}}"#,
    )
    .unwrap();
    let document = root.join("scripts/example.molang");
    let uri = format!("file://{}", document.display());
    let mut server = native_server(&root);
    let opened = server.handle(notification(
        "textDocument/didOpen",
        json!({ "textDocument": { "uri": uri, "languageId": "molang", "version": 1, "text": "query.anger_level" } }),
    ));
    assert!(opened[0]["params"]["diagnostics"]
        .as_array()
        .unwrap()
        .iter()
        .any(|diagnostic| diagnostic["code"] == "std/molang/query-unavailable"));
    std::fs::remove_dir_all(root).unwrap();
}
