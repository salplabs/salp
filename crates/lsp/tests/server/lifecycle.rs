use super::common::*;

#[test]
fn zero_poll_budget_leaves_new_analysis_pending() {
    let mut server = Dispatcher::try_new().expect("language server init");
    server.handle_deferred(notification("textDocument/didOpen", json!({
        "textDocument": { "uri": URI, "languageId": "molang", "version": 1, "text": "query.is_baby" }
    })));
    server.handle_deferred(request(
        900,
        "textDocument/semanticTokens/full",
        json!({
            "textDocument": { "uri": URI }
        }),
    ));
    assert!(server
        .poll_diagnostics_with_budget(true, Some(Duration::ZERO))
        .is_empty());
    assert!(server.has_deferred_work());
    let mut responses = Vec::new();
    for _ in 0..500 {
        responses.extend(server.poll_diagnostics(true));
        if !server.has_deferred_work() {
            break;
        }
        std::thread::sleep(Duration::from_millis(2));
    }
    assert!(responses
        .iter()
        .any(|response| response["id"] == 900 && response.get("result").is_some()));
    assert!(responses
        .iter()
        .any(|response| response["method"] == "textDocument/publishDiagnostics"));
    assert!(!server.has_deferred_work());
}

#[test]
fn closing_document_cancels_analysis_without_another_poll() {
    let mut server = Dispatcher::try_new().expect("language server init");
    server.handle_deferred(notification("textDocument/didOpen", json!({
        "textDocument": { "uri": URI, "languageId": "molang", "version": 1, "text": "query.is_baby" }
    })));
    server.handle_deferred(request(
        901,
        "textDocument/semanticTokens/full",
        json!({
            "textDocument": { "uri": URI }
        }),
    ));
    let responses = server.handle_deferred(notification(
        "textDocument/didClose",
        json!({
            "textDocument": { "uri": URI }
        }),
    ));
    assert!(responses
        .iter()
        .any(|response| response["id"] == 901 && response["error"]["code"] == -32800));
    assert!(!server.has_deferred_work());
}

#[test]
fn replacing_workspace_reschedules_open_document_diagnostics() {
    let mut server = Dispatcher::try_new().expect("language server init");
    server.handle(notification("textDocument/didOpen", json!({
        "textDocument": { "uri": URI, "languageId": "molang", "version": 1, "text": "query.is_baby" }
    })));
    assert!(!server.has_deferred_work());
    server
        .set_workspace_snapshot(WorkspaceSnapshot {
            root_uri: "file:///workspace".into(),
            config_source: r#"{"name":"Workspace","packs":{"behavior":"BP"}}"#.into(),
            files: Vec::new(),
            revision: 0,
        })
        .unwrap();
    assert!(server.has_deferred_work());
    let responses = wait_for_deferred(&mut server);
    assert!(responses.iter().any(|response| response["method"]
        == "textDocument/publishDiagnostics"
        && response["params"]["version"] == 1));
}

#[test]
fn incremental_changes_use_the_current_text_and_utf16_positions() {
    let mut server = Dispatcher::try_new().expect("language server init");
    let uri = "file:///workspace/incremental.json";
    server.handle(notification(
        "textDocument/didOpen",
        json!({
            "textDocument": {
                "uri": uri,
                "languageId": "json",
                "version": 1,
                "text": "{\"emoji\":\"😀\",\"a\":1,\"b\":2}"
            }
        }),
    ));
    server.handle(notification(
        "textDocument/didChange",
        json!({
            "textDocument": { "uri": uri, "version": 2 },
            "contentChanges": [
                { "range": { "start": { "line": 0, "character": 18 }, "end": { "line": 0, "character": 19 } }, "text": "100" },
                { "range": { "start": { "line": 0, "character": 26 }, "end": { "line": 0, "character": 27 } }, "text": "4" }
            ]
        }),
    ));

    let formatting = server.handle(request(
        2,
        "textDocument/formatting",
        json!({ "textDocument": { "uri": uri }, "options": { "tabSize": 2, "insertSpaces": true } }),
    ));
    let formatted = formatting[0]["result"][0]["newText"].as_str().unwrap();
    assert!(formatted.contains("\"a\": 100"));
    assert!(formatted.contains("\"b\": 4"));
}

#[test]
fn batched_deferred_messages_stay_ordered() {
    let mut server = Dispatcher::try_new().expect("language server init");
    let uri = "file:///workspace/BP/manifest.json";
    // didOpen + didChange + completion in one batch: the request must observe
    // the changed text, mirroring the IDE transport's batched sends.
    let mut responses = Vec::new();
    responses.extend(server.handle(notification(
        "textDocument/didOpen",
        json!({ "textDocument": { "uri": uri, "languageId": "jsonc", "version": 1, "text": "{}" } }),
    )));
    responses.extend(server.handle(notification(
        "textDocument/didChange",
        json!({
            "textDocument": { "uri": uri, "version": 2 },
            "contentChanges": [{ "text": "{\n  \"format_vers" }]
        }),
    )));
    responses.extend(server.handle(request(
        10,
        "textDocument/completion",
        json!({ "textDocument": { "uri": uri }, "position": { "line": 1, "character": 13 } }),
    )));
    let completion = responses
        .iter()
        .find(|response| response.get("id").is_some_and(|id| *id == json!(10)))
        .expect("completion response in batch");
    let items = completion["result"].as_array().unwrap();
    assert!(
        items.iter().any(|item| item["label"] == "format_version"),
        "batched completion must see the didChange text: {items:?}"
    );
}
