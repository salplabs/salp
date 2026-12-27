use super::common::*;

#[test]
fn lang_lsp_and_translation_index_cover_cross_file_navigation() {
    let mut snapshot = seeded_demo_workspace();
    snapshot.files.extend([
        WorkspaceFileEntry {
            bytes: None,
            path: "RP/texts/en_US.lang".into(),
            source: "tile.demo.name=Demo\n".into(),
        },
        WorkspaceFileEntry {
            bytes: None,
            path: "RP/texts/de_DE.lang".into(),
            source: "tile.demo.name=Beispiel\r\n".into(),
        },
        WorkspaceFileEntry {
            bytes: None,
            path: "RP/texts/empty.lang".into(),
            source: "# intentionally empty\n".into(),
        },
        WorkspaceFileEntry {
            bytes: None,
            path: "RP/ui/demo.json".into(),
            source: r#"{ "title": "tile.demo.name" }"#.into(),
        },
    ]);
    let root = snapshot.root_uri.clone();
    let en_uri = join_workspace_uri(&root, "RP/texts/en_US.lang");
    let json_uri = join_workspace_uri(&root, "RP/ui/demo.json");
    let mut server = Dispatcher::with_workspace(snapshot).unwrap();
    let opened = open_lang(&mut server, &en_uri, "tile.demo.name=Demo\nbroken line\n");

    assert!(opened
        .iter()
        .any(|response| response.to_string().contains("missing-separator")));

    let symbols = server.handle(request(
        301,
        "textDocument/documentSymbol",
        json!({ "textDocument": { "uri": en_uri } }),
    ));
    assert_eq!(symbols[0]["result"][0]["name"], "tile.demo.name");

    let hover = server.handle(request(
        302,
        "textDocument/hover",
        json!({
            "textDocument": { "uri": en_uri },
            "position": { "line": 0, "character": 5 }
        }),
    ));
    let hover_text = hover[0]["result"]["contents"]["value"].as_str().unwrap();
    assert!(hover_text.contains("Demo"));
    assert!(hover_text.contains("Beispiel"));

    let tokens = server.handle(request(
        303,
        "textDocument/semanticTokens/full",
        json!({ "textDocument": { "uri": en_uri } }),
    ));
    assert!(!tokens[0]["result"]["data"].as_array().unwrap().is_empty());

    assert_eq!(server.analysis().translation_files().len(), 3);
    assert_eq!(
        server
            .analysis()
            .lookup_translations("tile.demo.name")
            .len(),
        2
    );

    server.handle(notification(
        "textDocument/didOpen",
        json!({
            "textDocument": {
                "uri": json_uri,
                "languageId": "json",
                "version": 1,
                "text": r#"{ "title": "tile.demo.name" }"#
            }
        }),
    ));
    let definition = server.handle(request(
        306,
        "textDocument/definition",
        json!({
            "textDocument": { "uri": json_uri },
            "position": { "line": 0, "character": 23 }
        }),
    ));
    assert!(definition[0]["result"]
        .as_array()
        .unwrap()
        .iter()
        .any(|location| location["uri"].as_str().unwrap().ends_with("en_US.lang")));

    let references = server.handle(request(
        307,
        "textDocument/references",
        json!({
            "textDocument": { "uri": json_uri },
            "position": { "line": 0, "character": 23 },
            "context": { "includeDeclaration": true }
        }),
    ));
    assert!(references[0]["result"].as_array().unwrap().len() >= 3);

    let prepare = server.handle(request(
        3071,
        "textDocument/prepareRename",
        json!({
            "textDocument": { "uri": json_uri },
            "position": { "line": 0, "character": 23 }
        }),
    ));
    assert_eq!(
        prepare[0]["result"],
        json!({
            "start": { "line": 0, "character": 12 },
            "end": { "line": 0, "character": 26 }
        })
    );

    let rename = server.handle(request(
        308,
        "textDocument/rename",
        json!({
            "textDocument": { "uri": json_uri },
            "position": { "line": 0, "character": 23 },
            "newName": "tile.demo.renamed"
        }),
    ));
    assert!(rename[0]["result"]["changes"].as_object().unwrap().len() >= 3);
}

#[test]
fn lang_folding_ranges_are_returned_by_lsp() {
    let mut server = Dispatcher::try_new().expect("language server init");
    let uri = "file:///workspace/folding.lang";
    open_lang(&mut server, uri, "# first\n# second\nitem.demo.name=Demo\n");

    let folding = server.handle(request(
        309,
        "textDocument/foldingRange",
        json!({ "textDocument": { "uri": uri } }),
    ));
    assert_eq!(
        folding[0]["result"][0],
        json!({
            "startLine": 0,
            "endLine": 1,
            "kind": "comment"
        })
    );
}

fn translation_server() -> (Dispatcher, String) {
    let mut snapshot = seeded_demo_workspace();
    snapshot.files.extend([
        WorkspaceFileEntry {
            bytes: None,
            path: "RP/texts/en_US.lang".into(),
            source: "demo.greeting=Hello %s\t### Player name\ndemo.other=Other\n".into(),
        },
        WorkspaceFileEntry {
            bytes: None,
            path: "RP/texts/de_DE.lang".into(),
            source: String::new().into(),
        },
        WorkspaceFileEntry {
            bytes: None,
            path: "RP/texts/languages.json".into(),
            source: "[\"en_US\", \"de_DE\"]".into(),
        },
        WorkspaceFileEntry {
            bytes: None,
            path: "BP/texts/en_US.lang".into(),
            source: "demo.unrelated=Different pack\n".into(),
        },
    ]);
    let uri = join_workspace_uri(&snapshot.root_uri, "RP/texts/de_DE.lang");
    (Dispatcher::with_workspace(snapshot).unwrap(), uri)
}

fn open_lang(server: &mut Dispatcher, uri: &str, source: &str) -> Vec<Value> {
    server.handle(notification(
        "textDocument/didOpen",
        json!({ "textDocument": {
            "uri": uri, "languageId": "lang", "version": 1, "text": source,
        }}),
    ))
}

#[test]
fn lang_completion_uses_sibling_base_locale_and_preserves_existing_values() {
    for (source, character, expected) in [
        ("demo.gr", 7, "demo.greeting="),
        ("demo.gr=Hallo", 7, "demo.greeting=Hallo"),
        (
            "demo.other=Schon vorhanden\ndemo.gr",
            7,
            "demo.other=Schon vorhanden\ndemo.greeting=",
        ),
    ] {
        let (mut server, uri) = translation_server();
        open_lang(&mut server, &uri, source);
        let line = source.lines().count() - 1;
        let messages = server.handle(request(401, "textDocument/completion", json!({
            "textDocument": { "uri": uri }, "position": { "line": line, "character": character },
        })));
        let items = messages[0]["result"].as_array().unwrap();
        assert_eq!(items.len(), 1, "{messages:?}");
        assert_eq!(apply_completion_text_edit(source, &items[0]), expected);
        let resolved = server.handle(request(402, "completionItem/resolve", items[0].clone()));
        let documentation = resolved[0]["result"]["documentation"]["value"]
            .as_str()
            .unwrap();
        assert!(
            documentation.starts_with("### Translation"),
            "{documentation}"
        );
        assert!(documentation.ends_with("Hello %s"), "{documentation}");
    }
}

#[test]
fn lang_completion_is_not_offered_in_values_comments_or_for_existing_keys() {
    for (source, character) in [
        ("demo.other=demo.gr", 18),
        ("# demo.gr", 9),
        ("demo.greeting=Hallo\ndemo.other=Andere\n", 0),
    ] {
        let (mut server, uri) = translation_server();
        open_lang(&mut server, &uri, source);
        let messages = server.handle(request(
            403,
            "textDocument/completion",
            json!({
                "textDocument": { "uri": uri },
                "position": { "line": source.matches('\n').count(), "character": character },
            }),
        ));
        assert_eq!(messages[0]["result"], json!([]), "{messages:?}");
    }
}

#[test]
fn lang_values_separators_and_comments_are_not_rename_targets() {
    let (mut server, uri) = translation_server();
    let source = "demo.greeting=Hallo %s\t### Player name\n";
    open_lang(&mut server, &uri, source);
    for character in [13, 14, 26, 38] {
        for method in [
            "textDocument/prepareRename",
            "textDocument/rename",
            "textDocument/definition",
        ] {
            let messages = server.handle(request(404, method, json!({
                "textDocument": { "uri": uri }, "position": { "line": 0, "character": character }, "newName": "demo.renamed",
            })));
            assert!(messages[0]["result"].is_null(), "{method}: {messages:?}");
        }
    }
    for new_name in ["", "bad key", "bad=value", "#comment", "bad\nkey"] {
        let messages = server.handle(request(405, "textDocument/rename", json!({
            "textDocument": { "uri": uri }, "position": { "line": 0, "character": 4 }, "newName": new_name,
        })));
        assert!(messages[0]["result"].is_null(), "{messages:?}");
    }
}

#[test]
fn lang_inline_comments_have_utf16_semantic_ranges_and_do_not_leak_into_hover() {
    let (mut server, uri) = translation_server();
    open_lang(
        &mut server,
        &uri,
        "demo.greeting=😀 Hallo %s\t### Übersetzer\r\n",
    );
    let messages = server.handle(request(
        406,
        "textDocument/semanticTokens/full",
        json!({ "textDocument": { "uri": uri } }),
    ));
    let tokens = semantic_token_entries(&messages[0]["result"]);
    assert!(tokens.contains(&(0, 14, 11, 6)), "{tokens:?}");
    assert!(tokens.contains(&(0, 26, 14, 8)), "{tokens:?}");
    let messages = server.handle(request(
        407,
        "textDocument/hover",
        json!({
            "textDocument": { "uri": uri }, "position": { "line": 0, "character": 4 },
        }),
    ));
    let hover = messages[0]["result"]["contents"]["value"].as_str().unwrap();
    assert!(!hover.contains("Übersetzer"), "{hover}");
    assert!(!hover.contains("Player name"), "{hover}");
}

#[test]
fn lang_header_reuses_transformer_completion_hover_and_diagnostics() {
    let (mut server, uri) = translation_server();
    open_lang(
        &mut server,
        &uri,
        "## @om\n## @import(./base.lang)\ndemo.greeting=Hallo %s\n",
    );
    let messages = server.handle(request(
        408,
        "textDocument/completion",
        json!({
            "textDocument": { "uri": uri }, "position": { "line": 0, "character": 6 },
        }),
    ));
    assert!(
        messages[0]["result"]
            .as_array()
            .unwrap()
            .iter()
            .any(|item| item["label"] == "@omit"),
        "{messages:?}"
    );
    let messages = server.handle(request(
        409,
        "textDocument/hover",
        json!({
            "textDocument": { "uri": uri }, "position": { "line": 1, "character": 5 },
        }),
    ));
    assert!(messages[0]["result"]["contents"]["value"]
        .as_str()
        .unwrap()
        .contains("@import"));
    let (mut server, uri) = translation_server();
    let messages = open_lang(&mut server, &uri, "## @import(\ndemo.greeting=Hallo %s\n");
    assert!(
        messages
            .iter()
            .any(|message| message.to_string().contains("std/transformer/syntax")),
        "{messages:?}"
    );
}

#[test]
fn lang_checks_placeholders_and_catalog_membership_without_missing_key_warnings() {
    let (mut server, uri) = translation_server();
    let form = r#"{ "text": "demo.greeting" }"#;
    server.apply_workspace_file_change("RP/ui/form.json", Some(form), None);
    let messages = open_lang(&mut server, &uri, "demo.greeting=Hallo\n");
    assert!(
        messages.iter().any(|message| message
            .to_string()
            .contains("std/lang/placeholder-mismatch")),
        "{messages:?}"
    );
    assert!(!messages
        .iter()
        .any(|message| message.to_string().contains("missing-translation")));
    server.apply_workspace_file_change("RP/texts/en_US.lang", Some("demo.greeting=Hello\n"), None);
    let messages = wait_for_deferred(&mut server);
    let publication = messages
        .iter()
        .rev()
        .find(|message| message["params"]["uri"] == uri)
        .unwrap();
    assert_eq!(
        publication["params"]["diagnostics"],
        json!([]),
        "{messages:?}"
    );
    server.apply_workspace_file_change("RP/texts/languages.json", Some("[\"en_US\"]"), None);
    let messages = wait_for_deferred(&mut server);
    assert!(
        messages
            .iter()
            .any(|message| message.to_string().contains("std/lang/unlisted-locale")),
        "{messages:?}"
    );
}

#[test]
fn lang_actions_preserve_crlf_and_keep_last_duplicate_values() {
    let (mut server, uri) = translation_server();
    let source = "# Keep this comment\r\ndemo.other=First\r\ndemo.other=Last\r\n";
    let messages = open_lang(&mut server, &uri, source);
    let diagnostics = messages
        .iter()
        .find(|message| message["method"] == "textDocument/publishDiagnostics")
        .unwrap()["params"]["diagnostics"]
        .clone();
    let messages = server.handle(request(410, "textDocument/codeAction", json!({
        "textDocument": { "uri": uri }, "range": { "start": { "line": 1, "character": 0 }, "end": { "line": 1, "character": 5 } },
        "context": { "diagnostics": diagnostics },
    })));
    let actions = messages[0]["result"].as_array().unwrap();
    let duplicates = actions
        .iter()
        .find(|action| {
            action["title"]
                .as_str()
                .unwrap()
                .starts_with("Remove shadowed")
        })
        .unwrap();
    let edit = &duplicates["edit"]["documentChanges"][0];
    assert_eq!(edit["textDocument"]["version"], 1);
    assert_eq!(edit["edits"][0]["range"]["start"]["line"], 1);
    assert_eq!(edit["edits"][0]["range"]["end"]["line"], 2);
    let missing = actions
        .iter()
        .find(|action| action["title"] == "Add missing keys using en_US values")
        .unwrap();
    assert_eq!(
        missing["edit"]["documentChanges"][0]["edits"][0]["newText"],
        "demo.greeting=Hello %s\r\n"
    );
}

#[test]
fn lang_import_argument_completion_preserves_quotes_and_following_arguments() {
    for (source, character, expected) in [
        ("## @import(./en)\n", 15, "## @import(./en_US.lang)\n"),
        (
            "## @import(\"./en\", ./other.lang)\n",
            16,
            "## @import(\"./en_US.lang\", ./other.lang)\n",
        ),
    ] {
        let (mut server, uri) = translation_server();
        open_lang(&mut server, &uri, source);
        let messages = server.handle(request(
            411,
            "textDocument/completion",
            json!({
                "textDocument": { "uri": uri }, "position": { "line": 0, "character": character },
            }),
        ));
        let items = messages[0]["result"].as_array().unwrap();
        assert_eq!(items.len(), 1, "{messages:?}");
        assert_eq!(apply_completion_text_edit(source, &items[0]), expected);
    }
}

#[test]
fn lang_locale_registration_preserves_catalog_comments_and_unsaved_version() {
    let (mut server, uri) = translation_server();
    let catalog_uri = uri.replace("de_DE.lang", "languages.json");
    let source = "[\"en_US\" // Keep this note\n]\n";
    server.handle(notification(
        "textDocument/didOpen",
        json!({ "textDocument": {
            "uri": catalog_uri, "languageId": "json", "version": 7, "text": source,
        }}),
    ));
    let messages = open_lang(&mut server, &uri, "demo.greeting=Hallo %s\n");
    let diagnostics = messages
        .iter()
        .find(|message| message["method"] == "textDocument/publishDiagnostics")
        .unwrap()["params"]["diagnostics"]
        .clone();
    assert!(
        diagnostics.to_string().contains("unlisted-locale"),
        "{messages:?}"
    );
    let messages = server.handle(request(412, "textDocument/codeAction", json!({
        "textDocument": { "uri": uri }, "range": { "start": { "line": 0, "character": 0 }, "end": { "line": 0, "character": 0 } },
        "context": { "diagnostics": diagnostics },
    })));
    let register = messages[0]["result"]
        .as_array()
        .unwrap()
        .iter()
        .find(|action| action["title"] == "Register de_DE in languages.json")
        .unwrap();
    let change = &register["edit"]["documentChanges"][0];
    assert_eq!(change["textDocument"]["version"], 7);
    let mut edited = source.to_owned();
    for edit in change["edits"].as_array().unwrap().iter().rev() {
        edited = apply_completion_text_edit(&edited, &json!({"textEdit": edit}));
    }
    assert!(edited.contains("// Keep this note"));
    assert_eq!(
        salp_json::JsonDocument::parse_strict(edited.as_str(), None)
            .unwrap()
            .root_value()
            .unwrap(),
        json!(["en_US", "de_DE"])
    );
}

#[test]
fn lang_catalog_checks_missing_english_and_missing_files() {
    let (mut server, uri) = translation_server();
    let uri = uri.replace("de_DE.lang", "languages.json");
    let messages = server.handle(notification(
        "textDocument/didOpen",
        json!({"textDocument": {
            "uri": uri, "languageId": "json", "version": 1, "text": "[\"fr_FR\"]",
        }}),
    ));
    assert!(
        messages
            .iter()
            .any(|message| message.to_string().contains("std/lang/missing-english")),
        "{messages:?}"
    );
    assert!(
        messages
            .iter()
            .any(|message| message.to_string().contains("std/lang/missing-locale-file")),
        "{messages:?}"
    );
}

#[test]
fn lang_header_globs_do_not_hide_later_directives_or_leak_hover_into_values() {
    let (mut server, uri) = translation_server();
    open_lang(
        &mut server,
        &uri,
        "## @import(./**/*.lang)\n## @omit\ndemo.greeting=Hallo %s\n",
    );
    let messages = server.handle(request(
        413,
        "textDocument/hover",
        json!({
            "textDocument": { "uri": uri }, "position": { "line": 1, "character": 5 },
        }),
    ));
    assert!(messages[0]["result"]["contents"]["value"]
        .as_str()
        .unwrap()
        .contains("@omit"));
    let messages = server.handle(request(
        414,
        "textDocument/hover",
        json!({
            "textDocument": { "uri": uri }, "position": { "line": 2, "character": 18 },
        }),
    ));
    assert!(messages[0]["result"].is_null(), "{messages:?}");
}

#[test]
fn lang_navigation_keeps_pack_metadata_keys_separate_and_links_gameplay_to_resources() {
    let mut snapshot = seeded_demo_workspace();
    snapshot.config_source = json!({
        "name": "Demo", "namespace": "demo", "targetVersion": "1.21.0",
        "packs": { "behaviorPack": "BP", "resourcePack": "RP" }, "salp": {},
    })
    .to_string();
    snapshot.files.extend([
        WorkspaceFileEntry {
            bytes: None,
            path: "RP/texts/en_US.lang".into(),
            source: "pack.name=Resources\n".into(),
        },
        WorkspaceFileEntry {
            bytes: None,
            path: "BP/texts/en_US.lang".into(),
            source: "pack.name=Behavior\n".into(),
        },
        WorkspaceFileEntry {
            bytes: None,
            path: "RP/manifest.json".into(),
            source: r#"{"header":{"name":"pack.name"}}"#.into(),
        },
        WorkspaceFileEntry {
            bytes: None,
            path: "BP/manifest.json".into(),
            source: r#"{"header":{"name":"pack.name"}}"#.into(),
        },
        WorkspaceFileEntry {
            bytes: None,
            path: "BP/dialogue/demo.json".into(),
            source: r#"{"translate":"pack.name"}"#.into(),
        },
    ]);
    let root = snapshot.root_uri.clone();
    let uri = join_workspace_uri(&root, "RP/texts/en_US.lang");
    let mut server = Dispatcher::with_workspace(snapshot).unwrap();
    open_lang(&mut server, &uri, "pack.name=Resources\n");
    let messages = server.handle(request(415, "textDocument/rename", json!({
        "textDocument": { "uri": uri }, "position": { "line": 0, "character": 2 }, "newName": "demo.pack.name",
    })));
    let changes = messages[0]["result"]["changes"].as_object().unwrap();
    assert_eq!(changes.len(), 3, "{messages:?}");
    assert!(changes.contains_key(&join_workspace_uri(&root, "RP/texts/en_US.lang")));
    assert!(changes.contains_key(&join_workspace_uri(&root, "RP/manifest.json")));
    assert!(changes.contains_key(&join_workspace_uri(&root, "BP/dialogue/demo.json")));
    assert!(!changes.contains_key(&join_workspace_uri(&root, "BP/manifest.json")));
    let manifest_uri = join_workspace_uri(&root, "BP/manifest.json");
    server.handle(notification("textDocument/didOpen", json!({"textDocument": {
        "uri": manifest_uri, "languageId": "json", "version": 1, "text": r#"{"header":{"name":"pack.name"}}"#,
    }})));
    let messages = server.handle(request(
        416,
        "textDocument/definition",
        json!({
            "textDocument": { "uri": manifest_uri }, "position": { "line": 0, "character": 21 },
        }),
    ));
    assert_eq!(
        messages[0]["result"][0]["uri"],
        join_workspace_uri(&root, "BP/texts/en_US.lang"),
        "{messages:?}"
    );
}

#[test]
fn lang_key_completion_starts_immediately_after_the_header() {
    let (mut server, uri) = translation_server();
    open_lang(&mut server, &uri, "## @omit\n");
    let messages = server.handle(request(
        417,
        "textDocument/completion",
        json!({
            "textDocument": { "uri": uri }, "position": { "line": 1, "character": 0 },
        }),
    ));
    let labels = messages[0]["result"]
        .as_array()
        .unwrap()
        .iter()
        .map(|item| item["label"].as_str().unwrap())
        .collect::<Vec<_>>();
    assert_eq!(labels, ["demo.greeting", "demo.other"]);
}

#[test]
fn lang_import_completion_treats_quoted_punctuation_as_path_data() {
    for (source, prefix, expected) in [
        (
            "## @import(\"./special,dir/it\")\n",
            "./special,dir/it",
            "## @import(\"./special,dir/it's (base).lang\")\n",
        ),
        (
            "## @import(\"./special,dir/a).lang\", ./en)\n",
            "./en",
            "## @import(\"./special,dir/a).lang\", ./en_US.lang)\n",
        ),
    ] {
        let (mut server, uri) = translation_server();
        server.apply_workspace_file_change(
            "RP/texts/special,dir/it's (base).lang",
            Some("demo.key=Value\n"),
            None,
        );
        open_lang(&mut server, &uri, source);
        let character = source.rfind(prefix).unwrap() + prefix.len();
        let messages = server.handle(request(
            418,
            "textDocument/completion",
            json!({
                "textDocument": { "uri": uri }, "position": { "line": 0, "character": character },
            }),
        ));
        let items = messages[0]["result"].as_array().unwrap();
        assert_eq!(items.len(), 1, "{messages:?}");
        assert_eq!(apply_completion_text_edit(source, &items[0]), expected);
    }
}

#[test]
fn lang_reference_requests_can_exclude_declarations_and_rename_rejects_collisions() {
    let (mut server, uri) = translation_server();
    open_lang(
        &mut server,
        &uri,
        "demo.greeting=Hallo %s\ndemo.other=Andere\n",
    );
    let messages = server.handle(request(419, "textDocument/references", json!({
        "textDocument": { "uri": uri }, "position": { "line": 0, "character": 4 }, "context": { "includeDeclaration": false },
    })));
    assert_eq!(messages[0]["result"], json!([]));
    let messages = server.handle(request(420, "textDocument/rename", json!({
        "textDocument": { "uri": uri }, "position": { "line": 0, "character": 4 }, "newName": "demo.other",
    })));
    assert!(messages[0]["result"].is_null(), "{messages:?}");
}

#[test]
fn lang_ambiguous_pack_scope_does_not_fall_back_to_global_navigation() {
    // The shared demo fixture has no recognized pack roots. Two translation
    // directories must not turn an unresolved JSON key into a global rename.
    let mut snapshot = seeded_demo_workspace();
    snapshot.files.extend([
        WorkspaceFileEntry {
            bytes: None,
            path: "RP/texts/en_US.lang".into(),
            source: "pack.name=Resource\n".into(),
        },
        WorkspaceFileEntry {
            bytes: None,
            path: "BP/texts/en_US.lang".into(),
            source: "pack.name=Behavior\n".into(),
        },
        WorkspaceFileEntry {
            bytes: None,
            path: "BP/dialogue/demo.json".into(),
            source: r#"{"translate":"pack.name"}"#.into(),
        },
    ]);
    let uri = join_workspace_uri(&snapshot.root_uri, "BP/dialogue/demo.json");
    let mut server = Dispatcher::with_workspace(snapshot).unwrap();
    server.handle(notification(
        "textDocument/didOpen",
        json!({"textDocument": {
            "uri": uri, "languageId": "json", "version": 1, "text": r#"{"translate":"pack.name"}"#,
        }}),
    ));
    for method in [
        "textDocument/definition",
        "textDocument/references",
        "textDocument/rename",
    ] {
        let messages = server.handle(request(
            421,
            method,
            json!({
                "textDocument": { "uri": uri }, "position": { "line": 0, "character": 17 },
                "newName": "demo.name", "context": { "includeDeclaration": true },
            }),
        ));
        let result = &messages[0]["result"];
        assert!(
            result.is_null() || result == &json!([]) || result["changes"] == json!({}),
            "{method}: {messages:?}"
        );
    }
}

#[test]
fn lang_gameplay_navigation_does_not_use_behavior_pack_texts() {
    // BP .lang files only cover that pack's manifest. Gameplay translate keys
    // must not resolve into BP/texts when no resource pack is configured.
    let mut snapshot = seeded_demo_workspace();
    snapshot.config_source = json!({
        "name": "Demo", "namespace": "demo", "targetVersion": "1.21.0",
        "packs": { "behaviorPack": "BP" }, "salp": {},
    })
    .to_string();
    snapshot.files.extend([
        WorkspaceFileEntry {
            bytes: None,
            path: "BP/texts/en_US.lang".into(),
            source: "tile.demo.name=Demo\npack.name=Behavior\n".into(),
        },
        WorkspaceFileEntry {
            bytes: None,
            path: "BP/dialogue/demo.json".into(),
            source: r#"{"translate":"tile.demo.name"}"#.into(),
        },
    ]);
    let uri = join_workspace_uri(&snapshot.root_uri, "BP/dialogue/demo.json");
    let mut server = Dispatcher::with_workspace(snapshot).unwrap();
    server.handle(notification(
        "textDocument/didOpen",
        json!({"textDocument": {
            "uri": uri, "languageId": "json", "version": 1,
            "text": r#"{"translate":"tile.demo.name"}"#,
        }}),
    ));
    for method in [
        "textDocument/definition",
        "textDocument/hover",
        "textDocument/references",
        "textDocument/rename",
    ] {
        let messages = server.handle(request(
            423,
            method,
            json!({
                "textDocument": { "uri": uri }, "position": { "line": 0, "character": 17 },
                "newName": "tile.renamed", "context": { "includeDeclaration": true },
            }),
        ));
        let result = &messages[0]["result"];
        assert!(
            result.is_null() || result == &json!([]) || result["changes"] == json!({}),
            "{method}: {messages:?}"
        );
    }
}

#[test]
fn lang_import_completion_does_not_insert_before_an_existing_argument() {
    let (mut server, uri) = translation_server();
    open_lang(&mut server, &uri, "## @import( \"./en_US.lang\")\n");
    let messages = server.handle(request(
        422,
        "textDocument/completion",
        json!({
            "textDocument": { "uri": uri }, "position": { "line": 0, "character": 11 },
        }),
    ));
    assert_eq!(messages[0]["result"], json!([]));
}

#[test]
fn unreferenced_keys_are_removed_by_a_quick_fix() {
    let mut snapshot = seeded_demo_workspace();
    let source = "item.demo:gone.name=Gone\r\nitem.apple.name=Apple\r\n";
    snapshot.files.push(WorkspaceFileEntry {
        bytes: None,
        path: "RP/texts/en_US.lang".into(),
        source: source.into(),
    });
    let uri = join_workspace_uri(&snapshot.root_uri, "RP/texts/en_US.lang");
    let mut server = Dispatcher::with_workspace(snapshot).unwrap();
    open_lang(&mut server, &uri, source);
    let range = json!({
        "start": { "line": 0, "character": 0 },
        "end": { "line": 0, "character": 19 }
    });
    let response = server.handle(request(
        1,
        "textDocument/codeAction",
        json!({
            "textDocument": { "uri": uri },
            "range": range,
            "context": { "diagnostics": [{
                "range": range, "code": "std/lang/unreferenced-key", "message": ""
            }] }
        }),
    ));
    let action = response[0]["result"]
        .as_array()
        .unwrap()
        .iter()
        .find(|action| action["title"] == "Remove unused key")
        .unwrap_or_else(|| panic!("{response:?}"));
    assert_eq!(
        action["edit"]["documentChanges"][0]["edits"],
        json!([{ "range": {
            "start": { "line": 0, "character": 0 },
            "end": { "line": 1, "character": 0 }
        }, "newText": "" }])
    );
}
