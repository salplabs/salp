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
fn completion_items_are_documentation_free_and_resolvable() {
    let mut server = Dispatcher::try_new().expect("language server init");
    server.handle(request(1, "initialize", json!({ "capabilities": {} })));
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

    for (version, text) in [
        (2, "{\n  \"unrelated\": 42\n}"),
        (3, "{\n  \"format_version\": \"1.21.0\"\n}"),
        (4, "{\n  \"header\"\n}"),
        (5, "{\n  \n}"),
    ] {
        server.handle(notification(
            "textDocument/didChange",
            json!({
                "textDocument": { "uri": MANIFEST_JSON_URI, "version": version },
                "contentChanges": [{ "text": text }]
            }),
        ));
        let resolved = server.handle(request(21, "completionItem/resolve", item.clone()));
        assert_eq!(resolved[0]["result"], item, "{text}");
    }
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

/// Clients filter a list of properties while its name gets longer, and still
/// show what each does.
#[test]
fn properties_stay_resolvable_while_their_name_is_typed() {
    let (mut server, list) = property_menu(json!([]), "{\n  \n}", true);
    let items = list.as_array().unwrap();
    let item = items.iter().find(|it| it["label"] == "format_version");
    let item = item.unwrap().clone();
    server.handle_deferred(notification(
        "textDocument/didChange",
        json!({
            "textDocument":{"uri":MANIFEST_JSON_URI,"version":2},
            "contentChanges":[{"text":"{\n  \"form\"\n}"}]
        }),
    ));
    let resolved = server.handle_deferred(request(3, "completionItem/resolve", item));
    let documentation = &resolved[0]["result"]["documentation"]["value"];
    let text = documentation
        .as_str()
        .unwrap_or_else(|| panic!("{resolved:?}"));
    assert!(text.contains("format_version"));
}

#[test]
fn the_closing_quote_does_not_count_as_typing_on() {
    let (mut server, list) = property_menu(json!([]), "{\n\"f\"\n}", true);
    let item = list
        .as_array()
        .unwrap()
        .iter()
        .find(|it| it["label"] == "format_version")
        .unwrap();
    server.handle_deferred(notification(
        "textDocument/didChange",
        json!({
            "textDocument":{"uri":MANIFEST_JSON_URI,"version":2},
            "contentChanges":[{"text":"{\n\"f\"\n\n}"}]
        }),
    ));
    let resolved = server.handle_deferred(request(3, "completionItem/resolve", item.clone()));
    assert_eq!(&resolved[0]["result"], item);
}

fn property_menu(defaults: Value, source: &str, encoded: bool) -> (Dispatcher, Value) {
    let mut server = Dispatcher::try_new().unwrap();
    server.handle(request(1, "initialize", json!({
        "capabilities":{"textDocument":{"completion":{"completionList":{"itemDefaults":defaults}}}}
    })));
    server.handle_deferred(notification(
        "textDocument/didOpen",
        json!({
            "textDocument":{"uri":MANIFEST_JSON_URI,"languageId":"jsonc","version":1,"text":source}
        }),
    ));
    let request = request(
        2,
        "textDocument/completion",
        json!({
            "textDocument":{"uri":MANIFEST_JSON_URI},"position":{"line":1,"character":2}
        }),
    );
    let response = if encoded {
        server
            .handle_deferred_encoded(request)
            .remove(0)
            .into_value()
    } else {
        server.handle_deferred(request).remove(0)
    };
    (server, response["result"].clone())
}

#[test]
fn completion_defaults_preserve_every_edit_and_command() {
    for (source, format) in [("{\n  \n}", 2), ("{\n  \"\": 1\n}", 1)] {
        let (_, legacy) = property_menu(json!(["commitCharacters"]), source, false);
        let expected = legacy.as_array().unwrap();
        assert!(!expected.is_empty());
        for (range, insert) in [(true, false), (false, true), (true, true)] {
            let mut fields = Vec::new();
            if range {
                fields.push("editRange");
            }
            if insert {
                fields.push("insertTextFormat");
            }
            let (_, result) = property_menu(json!(fields), source, true);
            assert_eq!(result, property_menu(json!(fields), source, false).1);
            let defaults = &result["itemDefaults"];
            assert_eq!(result["isIncomplete"], false);
            assert_eq!(defaults.get("editRange").is_some(), range);
            assert_eq!(defaults.get("insertTextFormat").is_some(), insert);
            let mut items = result["items"].as_array().unwrap().clone();
            for item in &mut items {
                assert_eq!(item.get("insertTextFormat").is_none(), insert);
                assert_eq!(item.get("textEdit").is_none(), range);
                assert_eq!(item.get("textEditText").is_some(), range);
                if range {
                    let text = item
                        .as_object_mut()
                        .unwrap()
                        .remove("textEditText")
                        .unwrap();
                    item["textEdit"] = json!({"range":defaults["editRange"],"newText":text});
                }
                if insert {
                    item["insertTextFormat"] = defaults["insertTextFormat"].clone();
                }
                assert_eq!(item["insertTextFormat"], format);
            }
            assert_eq!(&items, expected);
        }
    }
}

#[test]
fn unexpanded_completion_resolves_and_survives_stale_requests() {
    let (mut server, list) =
        property_menu(json!(["editRange", "insertTextFormat"]), "{\n  \n}", true);
    let item = list["items"]
        .as_array()
        .unwrap()
        .iter()
        .find(|i| i["label"] == "format_version")
        .unwrap();
    assert_eq!(item["command"]["command"], "editor.action.triggerSuggest");
    let resolve = request(3, "completionItem/resolve", item.clone());
    let resolved = server
        .handle_deferred_encoded(resolve.clone())
        .remove(0)
        .into_value();
    let result = &resolved["result"];
    assert_eq!(
        result["textEdit"]["range"],
        list["itemDefaults"]["editRange"]
    );
    assert_eq!(result["textEdit"]["newText"], item["textEditText"]);
    assert_eq!(result["insertTextFormat"], 2);
    assert_eq!(result["command"], item["command"]);
    assert_eq!(result["documentation"]["kind"], "markdown");
    server.handle_deferred(notification(
        "textDocument/didChange",
        json!({
            "textDocument":{"uri":MANIFEST_JSON_URI,"version":2},"contentChanges":[{"text":"{}"}]
        }),
    ));
    assert_eq!(&server.handle_deferred(resolve.clone())[0]["result"], item);
    server.handle_deferred(notification(
        "textDocument/didClose",
        json!({"textDocument":{"uri":MANIFEST_JSON_URI}}),
    ));
    assert_eq!(
        &server
            .handle_deferred_encoded(resolve)
            .remove(0)
            .into_value()["result"],
        item
    );
}

/// Resolving needs only the item and its request, not the newest list.
#[test]
fn compact_items_of_an_earlier_menu_resolve_with_their_own_edit() {
    for (source, format) in [("{\n  \n}", 2), ("{\n  \"\": 1\n}", 1)] {
        let (mut server, list) =
            property_menu(json!(["editRange", "insertTextFormat"]), source, true);
        let later = server.handle_deferred(request(
            4,
            "textDocument/completion",
            json!({
                "textDocument":{"uri":MANIFEST_JSON_URI},"position":{"line":0,"character":1}
            }),
        ));
        assert_ne!(
            later[0]["result"]["itemDefaults"]["editRange"],
            list["itemDefaults"]["editRange"]
        );
        for item in list["items"].as_array().unwrap() {
            assert_ne!(item.get("deprecated"), Some(&json!(false)));
            let resolved =
                server.handle_deferred(request(5, "completionItem/resolve", item.clone()));
            let mut result = resolved[0]["result"].clone();
            let result = result.as_object_mut().unwrap();
            assert_eq!(
                result.remove("textEdit").unwrap(),
                json!({"range":list["itemDefaults"]["editRange"],"newText":item["textEditText"]})
            );
            assert_eq!(result.remove("insertTextFormat"), Some(json!(format)));
            for (field, value) in item.as_object().unwrap() {
                if field != "textEditText" {
                    assert_eq!(result.get(field), Some(value), "{field}");
                }
            }
            assert!(result.get("textEditText").is_none());
        }
    }
}
