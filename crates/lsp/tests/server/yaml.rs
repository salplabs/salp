use super::common::*;

async fn yaml_server() -> Dispatcher {
    let files = salp_extension_host::testing::yaml_extension().expect("the wasm32 target");
    let languages = salp_lsp::Languages::load(&salp_fs::MemFs::with_files(files)).await;
    assert!(languages.errors().is_empty(), "{:?}", languages.errors());
    let mut server = Dispatcher::try_new().unwrap();
    server.set_languages(languages);
    server
}

fn open_yaml(server: &mut Dispatcher, uri: &str, source: &str) -> Value {
    server.handle(notification(
        "textDocument/didOpen",
        json!({"textDocument": {"uri": uri, "languageId": "yaml", "version": 1, "text": source}}),
    )).into_iter().find(|message| message["method"] == "textDocument/publishDiagnostics").unwrap()
}

fn completion_by_label<'a>(items: &'a [Value], label: &str) -> &'a Value {
    completion_items(&items[0])
        .iter()
        .find(|item| item["label"] == label)
        .unwrap_or_else(|| panic!("{items:?}"))
}

#[tokio::test]
async fn yaml_quick_fixes_are_based_on_current_diagnostics() {
    let mut server = yaml_server().await;
    let uri = "file:///pack/BP/entities/fixes.yaml";
    let source = "format_version: 1.21.70\nminecraft:entity:\n  description: {identifier: 0x1F}\n";
    let published = open_yaml(&mut server, uri, source);
    let diagnostic = published["params"]["diagnostics"]
        .as_array()
        .unwrap()
        .iter()
        .find(|diagnostic| diagnostic["data"]["subcode"] == "type")
        .unwrap();
    let action = |server: &mut Dispatcher, diagnostic: &Value| {
        let result = server.handle(request(
            1,
            "textDocument/codeAction",
            json!({
                "textDocument": {"uri": uri},
                "range": diagnostic["range"],
                "context": {"diagnostics": [diagnostic], "only": ["quickfix"]}
            }),
        ));
        result[0]["result"].clone()
    };
    let edits = action(&mut server, diagnostic);
    assert_eq!(edits[0]["title"], "Quote as string", "{edits}");
    assert_eq!(
        edits[0]["edit"]["documentChanges"][0],
        json!({"textDocument": {"uri": uri, "version": 1},
               "edits": [{"range": diagnostic["range"], "newText": "'0x1F'"}]})
    );
    let restricted = server.handle(request(
        2,
        "textDocument/codeAction",
        json!({
            "textDocument": {"uri": uri},
            "range": diagnostic["range"],
            "context": {"diagnostics": [diagnostic], "only": ["source.fixAll"]}
        }),
    ));
    assert_eq!(restricted[0]["result"], json!([]));
    let mut forged = diagnostic.clone();
    forged["message"] = json!("fabricated");
    assert_eq!(action(&mut server, &forged), json!([]));
    server.handle(notification(
        "textDocument/didChange",
        json!({
            "textDocument": {"uri": uri, "version": 2},
            "contentChanges": [{"text": source.replace("0x1F", "'0x1F'")}]
        }),
    ));
    assert_eq!(action(&mut server, diagnostic), json!([]));
}

#[tokio::test]
async fn yaml_code_action_repairs_indentation_but_leaves_literal_tabs() {
    let mut server = yaml_server().await;
    let uri = "file:///pack/BP/entities/indent.yaml";
    let source = "parent:\n\tchild: TRUE\ntext: |\n  \t- literal\nother:\n\titem: 2\n";
    let published = open_yaml(&mut server, uri, source);
    let diagnostics = published["params"]["diagnostics"].as_array().unwrap();
    let tabs = diagnostics
        .iter()
        .filter(|diagnostic| diagnostic["message"] == "tabs cannot indent YAML")
        .collect::<Vec<_>>();
    assert_eq!(tabs.len(), 2, "{diagnostics:?}");
    for (diagnostic, line) in tabs.into_iter().zip([1, 5]) {
        assert_eq!(diagnostic["range"]["start"]["line"], line);
        let result = server.handle(request(
            1,
            "textDocument/codeAction",
            json!({
                "textDocument": {"uri": uri},
                "range": diagnostic["range"],
                "context": {"diagnostics": [diagnostic]}
            }),
        ));
        let action = &result[0]["result"][0];
        assert_eq!(
            action["title"], "Replace indentation tabs with spaces",
            "{result:?}"
        );
        let edit = &action["edit"]["documentChanges"][0]["edits"][0];
        assert_eq!(edit["range"]["start"]["line"], line);
        assert_eq!(edit["newText"], "  ");
    }
}

#[tokio::test]
async fn yaml_dogfood_uses_authored_ranges_and_the_current_unsaved_revision() {
    let mut server = yaml_server().await;
    let uri = "file:///pack/BP/entities/dogfood.yaml";
    let source = "format_version: 1.21.70\nminecraft:entity:\n  description:\n    identifier: demo:dogfood\n    is_spawnable: 'é😀'\n  components:\n    minecraft:health: [1,\n    minecraft:movement: {value: 0.2}\n";
    let published = open_yaml(&mut server, uri, source);
    let diagnostics = published["params"]["diagnostics"].as_array().unwrap();
    assert!(
        diagnostics
            .iter()
            .any(|d| d["code"] == "yaml/syntax" && d["range"]["start"]["line"] == 6),
        "{published}"
    );
    assert!(
        diagnostics.iter().any(|d| d["code"]
            .as_str()
            .is_some_and(|code| code.starts_with("std/schema/"))
            && d["range"]
                == json!({
                    "start": {"line": 4, "character": 18}, "end": {"line": 4, "character": 23}
                })),
        "{published}"
    );

    let hover = server.handle(request(
        1,
        "textDocument/hover",
        json!({
            "textDocument": {"uri": uri}, "position": {"line": 4, "character": 8}
        }),
    ));
    assert!(
        hover[0]["result"]["contents"]["value"]
            .as_str()
            .unwrap()
            .contains("is_spawnable"),
        "{hover:?}"
    );
    let symbols = server.handle(request(
        2,
        "textDocument/documentSymbol",
        json!({"textDocument": {"uri": uri}}),
    ));
    assert_eq!(symbols[0]["result"][1]["name"], "minecraft:entity");
    assert!(symbols[0].to_string().contains("minecraft:movement"));
    let folding = server.handle(request(
        3,
        "textDocument/foldingRange",
        json!({"textDocument": {"uri": uri}}),
    ));
    assert!(!folding[0]["result"].as_array().unwrap().is_empty());
    let tokens = server.handle(request(
        4,
        "textDocument/semanticTokens/full",
        json!({"textDocument": {"uri": uri}}),
    ));
    assert!(!tokens[0]["result"]["data"].as_array().unwrap().is_empty());

    let edited = "format_version: 1.21.70\nminecraft:entity:\n  description:\n    identifier: demo:dogfood\n    is_spawnable:\n    is_summ\n";
    server.handle(notification(
        "textDocument/didChange",
        json!({
            "textDocument": {"uri": uri, "version": 2}, "contentChanges": [{"text": edited}]
        }),
    ));
    for (line, character, label, insertion) in [
        (4, 17, "true", " true"),
        (5, 11, "is_summonable", "is_summonable: false"),
    ] {
        let completed = server.handle(request(
            5,
            "textDocument/completion",
            json!({
                "textDocument": {"uri": uri}, "position": {"line": line, "character": character}
            }),
        ));
        let item = completion_by_label(&completed, label);
        assert_eq!(item["textEdit"]["newText"], insertion);
    }
}

#[tokio::test]
async fn yaml_alias_copies_are_checked_where_the_alias_is_written() {
    let mut server = yaml_server().await;
    let uri = "file:///pack/BP/entities/aliased.yaml";
    let source = "format_version: 1.21.70\nminecraft:entity:\n  description:\n    identifier: demo:aliased\n    is_spawnable: &flag 'yes'\n    is_summonable: *flag\n    is_experimental: *nowhere\n";
    let published = open_yaml(&mut server, uri, source);
    let diagnostics = published["params"]["diagnostics"].as_array().unwrap();
    let schema_at = |line: u32, start: u32, end: u32| {
        diagnostics.iter().any(|d| {
            d["code"]
                .as_str()
                .is_some_and(|code| code.starts_with("std/schema/"))
                && d["range"]
                    == json!({
                        "start": {"line": line, "character": start},
                        "end": {"line": line, "character": end}
                    })
        })
    };
    assert!(schema_at(4, 24, 29), "the anchored value: {published}");
    assert!(schema_at(5, 19, 24), "the alias: {published}");
    assert!(
        diagnostics.iter().any(|d| d["code"] == "yaml/syntax"
            && d["message"].as_str().unwrap().contains("undefined alias")
            && d["range"]["start"] == json!({"line": 6, "character": 21})),
        "{published}"
    );

    let edited = "base: &base {value: 1}\ncopy: *base\n";
    server.handle(notification(
        "textDocument/didChange",
        json!({
            "textDocument": {"uri": uri, "version": 2}, "contentChanges": [{"text": edited}]
        }),
    ));
    let tokens = server.handle(request(
        1,
        "textDocument/semanticTokens/full",
        json!({"textDocument": {"uri": uri}}),
    ));
    let data = tokens[0]["result"]["data"].as_array().unwrap();
    // `*base` stands for a key and a value but is one token.
    assert!(
        data.chunks(5)
            .skip(1)
            .all(|token| token[0] != 0 || token[1] != 0),
        "{tokens:?}"
    );
    assert_eq!(data.len(), 5 * 5, "{tokens:?}");
}

#[tokio::test]
async fn yaml_completion_inserts_block_structure_and_completes_existing_flow() {
    let mut server = yaml_server().await;
    let uri = "file:///pack/BP/entities/completion.YML";
    let source = "format_version: 1.21.70\nminecraft:entity:\n  description:\n    identifier: demo:completion\n  com";
    server.handle(notification(
        "textDocument/didOpen",
        json!({ "textDocument": {"uri": uri, "languageId": "plaintext", "version": 1, "text": source} }),
    ));
    let complete = |server: &mut Dispatcher, line: u32, character: u32| {
        server.handle(request(
            1,
            "textDocument/completion",
            json!({
                "textDocument": {"uri": uri}, "position": {"line": line, "character": character}
            }),
        ))
    };
    let items = complete(&mut server, 4, 5);
    let components = completion_by_label(&items, "components");
    assert_eq!(components["textEdit"]["newText"], "components:\n    ");
    assert_eq!(components["insertTextMode"], 1);

    let edited = "format_version: 1.21.70\nminecraft:entity:\n  description: {identifier: demo:completion, is_spa}\n";
    server.handle(notification(
        "textDocument/didChange",
        json!({ "textDocument": {"uri": uri, "version": 2}, "contentChanges": [{"text": edited}] }),
    ));
    let character = edited.lines().nth(2).unwrap().find('}').unwrap() as u32;
    let items = complete(&mut server, 2, character);
    let spawnable = completion_by_label(&items, "is_spawnable");
    assert_eq!(spawnable["textEdit"]["newText"], "is_spawnable: false");

    let edited = "format_version: 1.21.70\nminecraft:entity:\n  components:\n    minecraft:type_family:\n      fa";
    server.handle(notification(
        "textDocument/didChange",
        json!({ "textDocument": {"uri": uri, "version": 3}, "contentChanges": [{"text": edited}] }),
    ));
    let items = complete(&mut server, 4, 8);
    let family = completion_by_label(&items, "family");
    assert_eq!(family["textEdit"]["newText"], "family:\n        - ");
}

#[tokio::test]
async fn yaml_transformer_headers_offer_editor_features_at_the_authored_location() {
    let mut server = yaml_server().await;
    let uri = "file:///pack/BP/entities/headers.yml";
    let source = "# Contact test@example.test\n# @import(\n#   ./base.json\n# )\n# @unknown_transformer\n# @im\nformat_version: 1.21.70\n";
    let published = open_yaml(&mut server, uri, source);
    let diagnostics = published["params"]["diagnostics"].as_array().unwrap();
    assert!(
        diagnostics
            .iter()
            .any(|d| d["code"] == "std/transformer/unknown" && d["range"]["start"]["line"] == 4),
        "{diagnostics:?}"
    );
    assert!(!diagnostics.iter().any(|d| d["range"]["start"]["line"] == 0));
    let hover = server.handle(request(
        1,
        "textDocument/hover",
        json!({
            "textDocument": {"uri": uri}, "position": {"line": 1, "character": 4}
        }),
    ));
    assert!(
        hover[0]["result"]["contents"]["value"]
            .as_str()
            .is_some_and(|value| value.contains("@import")),
        "{hover:?}"
    );
    let items = server.handle(request(
        2,
        "textDocument/completion",
        json!({
            "textDocument": {"uri": uri}, "position": {"line": 5, "character": 5}
        }),
    ));
    assert!(
        completion_items(&items[0])
            .iter()
            .any(|item| item["label"] == "@import"),
        "{items:?}"
    );
}

#[tokio::test]
async fn yaml_problems_are_ignored_by_a_comment() {
    let mut server = yaml_server().await;
    let uri = "file:///pack/BP/entities/ignore.yaml";
    let source =
        "format_version: 1.21.70\nminecraft:entity:\n  description:\n    identifier: 0x1F\n";
    let mut open = |version: i32, text: &str| {
        let opened = server.handle(notification(
            "textDocument/didOpen",
            json!({"textDocument": {"uri": uri, "languageId": "yaml", "version": version, "text": text}}),
        ));
        let diagnostics = opened
            .iter()
            .find_map(|message| message.pointer("/params/diagnostics"))
            .unwrap()
            .as_array()
            .unwrap()
            .clone();
        let end = json!({"line": 99, "character": 0});
        let actions = server.handle(request(
            1,
            "textDocument/codeAction",
            json!({
                "textDocument": {"uri": uri},
                "range": {"start": {"line": 0, "character": 0}, "end": end},
                "context": {"diagnostics": diagnostics}
            }),
        ))[0]["result"]
            .clone();
        (diagnostics, actions)
    };
    let (_, actions) = open(1, source);
    let action = actions
        .as_array()
        .unwrap()
        .iter()
        .find(|action| action["title"] == "Ignore `std/schema/invalid-value` here")
        .unwrap_or_else(|| panic!("{actions:#}"));
    assert_eq!(
        action["edit"]["changes"][uri],
        json!([{
            "range": {"start": {"line": 3, "character": 0}, "end": {"line": 3, "character": 0}},
            "newText": "    # salp-ignore std/schema/invalid-value\n"
        }])
    );
    let ignored = source.replace(
        "    identifier",
        "    # salp-ignore std/schema/invalid-value\n    identifier",
    );
    assert_eq!(open(2, &ignored).0, Vec::<Value>::new());

    // A comment line inside a scalar would become part of its value.
    for scalar in ["\"a:b\n    c\"", "a:b\n    c"] {
        let source = format!(
            "format_version: 1.21.70\nminecraft:entity:\n  description: {{identifier: {scalar}, nope: 1}}\n"
        );
        let (diagnostics, actions) = open(3, &source);
        assert_eq!(
            diagnostics[0]["data"]["rule"],
            "std/schema/unknown-property"
        );
        assert_eq!(actions, json!([]));
    }
}
