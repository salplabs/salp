use super::common::*;

#[test]
fn initialize_advertises_completion_resolve_provider() {
    let mut server = Dispatcher::try_new().expect("language server init");
    let responses = server.handle(request(1, "initialize", json!({ "capabilities": {} })));
    let resolve_provider =
        &responses[0]["result"]["capabilities"]["completionProvider"]["resolveProvider"];
    assert_eq!(*resolve_provider, json!(true));
}

#[test]
fn codemirror_completion_items_are_documentation_free_and_resolvable() {
    let mut server = Dispatcher::try_new().expect("language server init");
    server.handle(request(
        1,
        "initialize",
        json!({ "capabilities": { "experimental": { "salp": { "adapter": "codemirror" } } } }),
    ));
    server.handle(notification(
        "textDocument/didOpen",
        json!({
            "textDocument": {
                "uri": MANIFEST_JSON_URI,
                "languageId": "jsonc",
                "version": 1,
                "text": "{\n  \n}"
            }
        }),
    ));
    let completion = server.handle(request(
        2,
        "textDocument/completion",
        json!({
            "textDocument": { "uri": MANIFEST_JSON_URI },
            "position": { "line": 1, "character": 2 }
        }),
    ));
    let item = completion_items(&completion[0])
        .iter()
        .find(|item| item["label"] == "format_version")
        .expect("format_version completion")
        .clone();
    assert!(item.get("documentation").is_none() || item["documentation"].is_null());
    let resolve_handle = item["data"]["$salp"]
        .as_array()
        .expect("compact completion resolve handle");
    assert_eq!(resolve_handle.len(), 2);
    assert!(resolve_handle[0].is_u64());
    assert!(resolve_handle[1].is_u64());
    assert!(serde_json::to_string(&item["data"]).unwrap().len() < 32);

    let resolved = server.handle(request(3, "completionItem/resolve", item.clone()));
    assert_eq!(resolved[0]["result"]["label"], "format_version");
    assert_eq!(resolved[0]["result"]["data"], item["data"]);
    assert_eq!(resolved[0]["result"]["documentation"]["kind"], "markdown");
    assert!(resolved[0]["result"]["documentation"]["value"]
        .as_str()
        .is_some_and(|value| !value.trim().is_empty()));
}

#[test]
fn stale_completion_resolve_returns_the_original_item() {
    let mut server = Dispatcher::try_new().expect("language server init");
    server.handle(notification(
        "textDocument/didOpen",
        json!({
            "textDocument": {
                "uri": MANIFEST_JSON_URI,
                "languageId": "jsonc",
                "version": 1,
                "text": "{\n  \n}"
            }
        }),
    ));
    let item = server.handle(request(
        20,
        "textDocument/completion",
        json!({
            "textDocument": { "uri": MANIFEST_JSON_URI },
            "position": { "line": 1, "character": 2 }
        }),
    ))[0]["result"]
        .as_array()
        .unwrap()
        .iter()
        .find(|item| item["label"] == "format_version")
        .expect("format_version completion")
        .clone();

    server.handle(notification(
        "textDocument/didChange",
        json!({
            "textDocument": { "uri": MANIFEST_JSON_URI, "version": 2 },
            "contentChanges": [{ "text": "{\n  \"format_version\": \"1.21.0\"\n}" }]
        }),
    ));
    let resolved = server.handle(request(21, "completionItem/resolve", item.clone()));
    assert_eq!(resolved[0]["result"]["label"], item["label"]);
    assert_eq!(resolved[0]["result"]["data"], item["data"]);
    assert!(
        resolved[0]["result"].get("documentation").is_none()
            || resolved[0]["result"]["documentation"].is_null()
    );
}

#[test]
fn encoded_replies_match_value_replies() {
    let open = notification(
        "textDocument/didOpen",
        json!({
            "textDocument": {
                "uri": MANIFEST_JSON_URI,
                "languageId": "jsonc",
                "version": 1,
                "text": "{\n  \n}"
            }
        }),
    );
    let completion = request(
        2,
        "textDocument/completion",
        json!({
            "textDocument": { "uri": MANIFEST_JSON_URI },
            "position": { "line": 1, "character": 2 }
        }),
    );
    let mut values = Dispatcher::try_new().expect("language server init");
    let mut encoded = Dispatcher::try_new().expect("language server init");
    values.handle_deferred(open.clone());
    encoded.handle_deferred_encoded(open);
    let expected = values.handle_deferred(completion.clone());
    let actual = encoded
        .handle_deferred_encoded(completion)
        .into_iter()
        .map(|message| serde_json::from_str::<Value>(&message.into_json()).unwrap())
        .collect::<Vec<_>>();
    assert!(!completion_items(&expected[0]).is_empty());
    assert_eq!(actual, expected);
}

/// Every edit schedules a project commit shortly after it, usually while the
/// menu it opened is still showing. The document itself does not change then.
#[test]
fn completion_items_stay_resolvable_after_the_project_commit() {
    let text = "{\n  \"\"\n}";
    let mut server = Dispatcher::with_workspace(WorkspaceSnapshot {
        root_uri: "file:///workspace".into(),
        config_source: r#"{"name":"test","packs":{"behaviorPack":"BP"}}"#.into(),
        files: vec![WorkspaceFileEntry {
            path: "BP/manifest.json".into(),
            source: "{\n  \n}".into(),
            bytes: None,
        }],
        revision: 0,
    })
    .expect("workspace");
    server.handle_deferred(notification(
        "textDocument/didOpen",
        json!({
            "textDocument": {
                "uri": MANIFEST_JSON_URI,
                "languageId": "jsonc",
                "version": 1,
                "text": "{\n  \n}"
            }
        }),
    ));
    wait_for_deferred(&mut server);
    server.handle_deferred(notification(
        "textDocument/didChange",
        json!({
            "textDocument": { "uri": MANIFEST_JSON_URI, "version": 2 },
            "contentChanges": [{ "text": text }]
        }),
    ));
    let completion = server.handle_deferred(request(
        2,
        "textDocument/completion",
        json!({
            "textDocument": { "uri": MANIFEST_JSON_URI },
            "position": { "line": 1, "character": 3 }
        }),
    ));
    let items = completion_items(&completion[0]).clone();
    let documentation = |server: &mut Dispatcher, label: &str| {
        let item = items.iter().find(|item| item["label"] == label).unwrap();
        let resolved = server.handle_deferred(request(3, "completionItem/resolve", item.clone()));
        resolved[0]["result"]["documentation"]["value"]
            .as_str()
            .unwrap_or_default()
            .to_owned()
    };
    assert!(documentation(&mut server, "capabilities").contains("capabilities"));
    wait_for_deferred(&mut server);
    assert!(documentation(&mut server, "format_version").contains("format_version"));

    // Another file's change reaches the project too.
    server.apply_workspace_file_change("BP/entities/new.json", Some("{}"), None);
    assert!(documentation(&mut server, "header").contains("header"));
}

#[test]
fn script_items_carry_a_handle_and_stay_resolvable_while_typing() {
    let uri = "file:///workspace/BP/scripts/main.ts";
    let mut server = Dispatcher::with_workspace(WorkspaceSnapshot {
        root_uri: "file:///workspace".into(),
        config_source: r#"{"name":"test","packs":{"behaviorPack":"BP"}}"#.into(),
        files: Vec::new(),
        revision: 0,
    })
    .expect("workspace");
    let text = "/** Says it. */\nfunction shout(): void {}\nsh";
    server.handle_deferred(notification(
        "textDocument/didOpen",
        json!({
            "textDocument": { "uri": uri, "languageId": "typescript", "version": 1, "text": text }
        }),
    ));
    let completion = server.handle_deferred(request(
        2,
        "textDocument/completion",
        json!({ "textDocument": { "uri": uri }, "position": { "line": 2, "character": 2 } }),
    ));
    let item = completion[0]["result"]["items"]
        .as_array()
        .unwrap()
        .iter()
        .find(|item| item["label"] == "shout")
        .unwrap()
        .clone();
    // Nothing that every item would repeat.
    assert_eq!(item["data"]["original"], json!({ "name": "shout" }));

    server.handle_deferred(notification(
        "textDocument/didChange",
        json!({
            "textDocument": { "uri": uri, "version": 2 },
            "contentChanges": [{ "text": format!("{text}o") }]
        }),
    ));
    let resolved = server.handle_deferred(request(3, "completionItem/resolve", item.clone()));
    assert!(
        resolved[0]["result"]["documentation"]
            .to_string()
            .contains("Says it."),
        "{resolved:?}"
    );

    server.handle_deferred(notification(
        "textDocument/didClose",
        json!({ "textDocument": { "uri": uri } }),
    ));
    let forgotten = server.handle_deferred(request(4, "completionItem/resolve", item.clone()));
    assert_eq!(forgotten[0]["result"], item);
}
