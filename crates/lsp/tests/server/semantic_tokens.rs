use super::common::*;

fn wait_for_tokens(server: &mut Dispatcher, id: i32) -> Option<Value> {
    for _ in 0..200 {
        if let Some(response) = server
            .poll_diagnostics(true)
            .into_iter()
            .find(|response| response.get("id") == Some(&json!(id)))
        {
            return Some(response);
        }
        std::thread::sleep(std::time::Duration::from_millis(5));
    }
    None
}

fn molang_server() -> (Dispatcher, &'static str) {
    let mut server = Dispatcher::try_new().expect("language server init");
    let uri = URI;
    server.handle(notification(
        "textDocument/didOpen",
        json!({ "textDocument": { "uri": uri, "languageId": "molang", "version": 1, "text": "return 1" } }),
    ));
    (server, uri)
}

const EXAMPLE_JSONC: &str = "file:///workspace/example.jsonc";

fn example_tokens(id: i32) -> (Dispatcher, usize) {
    let mut server = Dispatcher::try_new().expect("language server init");
    server.handle(notification(
        "textDocument/didOpen",
        json!({ "textDocument": { "uri": EXAMPLE_JSONC, "languageId": "jsonc", "version": 1, "text": "{\n // hi\n \"enabled\": true,\n \"count\": 2\n}" } }),
    ));
    let response = server.handle(request(
        id,
        "textDocument/semanticTokens/full",
        json!({ "textDocument": { "uri": EXAMPLE_JSONC } }),
    ));
    (
        server,
        response[0]["result"]["data"].as_array().unwrap().len(),
    )
}

#[test]
fn json_semantic_tokens_include_strings_numbers_keywords_and_comments() {
    let (_, full_len) = example_tokens(7);
    assert!(full_len >= 15);
}

#[test]
fn json_comment_semantic_tokens_are_complete_without_nested_json_tokens() {
    let mut server = Dispatcher::try_new().expect("language server init");
    let uri = "file:///workspace/comment.jsonc";
    let source = "{\n // fake { \"ignored\": true, 42 }\n \"real\": true\n}";
    server.handle(notification(
        "textDocument/didOpen",
        json!({ "textDocument": { "uri": uri, "languageId": "jsonc", "version": 1, "text": source } }),
    ));
    let response = server.handle(request(
        73,
        "textDocument/semanticTokens/full",
        json!({ "textDocument": { "uri": uri } }),
    ));
    let data = semantic_token_flat_data(&response[0]["result"]);
    let tokens: Vec<&[u32; 5]> = data.as_chunks::<5>().0.iter().collect();

    assert_eq!(
        tokens.len(),
        3,
        "comment contents must not produce nested tokens"
    );
    assert_eq!(tokens[0][3], 8, "the whole comment is one comment token");
    assert_eq!(
        tokens[0][2] as usize,
        source.lines().nth(1).unwrap().len() - 1
    );
    assert_eq!(tokens[1][3], 2, "the real property is a property token");
    assert_eq!(tokens[2][3], 0, "the real keyword remains a keyword token");
}

#[test]
fn json_multiline_comments_span_lines_and_strings_end_at_line_breaks() {
    let mut server = Dispatcher::try_new().expect("language server init");
    let uri = "file:///workspace/multiline.jsonc";
    let source = concat!(
        "{\n",
        "/* { \"ignored\": true, 42 }\n",
        "   still fake [false]\n",
        "*/\n",
        "\"message\": \"first\n",
        "{ true 42 }\n",
        "last\",\n",
        "\"real\": false\n",
        "}"
    );
    server.handle(notification(
        "textDocument/didOpen",
        json!({ "textDocument": { "uri": uri, "languageId": "jsonc", "version": 1, "text": source } }),
    ));
    let response = server.handle(request(
        74,
        "textDocument/semanticTokens/full",
        json!({ "textDocument": { "uri": uri } }),
    ));
    let tokens = semantic_token_entries(&response[0]["result"]);

    assert_eq!(tokens_on_line(&tokens, 1), vec![(8, 26)]);
    assert_eq!(tokens_on_line(&tokens, 2), vec![(8, 21)]);
    assert_eq!(tokens_on_line(&tokens, 3), vec![(8, 2)]);
    // Strings cannot span lines: as the parser reads it, the unterminated
    // string ends at its line break and the next line is JSON again. The
    // bare word `last` is not JSON and is not highlighted.
    assert_eq!(tokens_on_line(&tokens, 4), vec![(2, 9), (6, 6)]);
    assert_eq!(tokens_on_line(&tokens, 5), vec![(0, 4), (5, 2)]);
    assert_eq!(tokens_on_line(&tokens, 6), vec![(6, 2)]);
    assert_eq!(tokens_on_line(&tokens, 7), vec![(2, 6), (0, 5)]);

    let ranged = server.handle(request(
        75,
        "textDocument/semanticTokens/range",
        json!({
            "textDocument": { "uri": uri },
            "range": {
                "start": { "line": 5, "character": 0 },
                "end": { "line": 6, "character": 0 }
            }
        }),
    ));
    let ranged_tokens = semantic_token_entries(&ranged[0]["result"]);
    assert_eq!(tokens_on_line(&ranged_tokens, 5), vec![(0, 4), (5, 2)]);
    assert!(ranged_tokens.iter().all(|token| token.0 == 5));
}

#[test]
fn json_semantic_tokens_range_returns_subset() {
    let (mut server, full_len) = example_tokens(71);
    let ranged = server.handle(request(
        72,
        "textDocument/semanticTokens/range",
        json!({
            "textDocument": { "uri": EXAMPLE_JSONC },
            "range": {
                "start": { "line": 1, "character": 0 },
                "end": { "line": 2, "character": 20 }
            }
        }),
    ));
    let range_len = ranged[0]["result"]["data"].as_array().unwrap().len();
    assert!(range_len > 0);
    assert!(range_len < full_len);
}

#[test]
fn semantic_tokens_delta_returns_edits_for_known_result_id() {
    let (mut server, uri) = molang_server();
    let first = server.handle(request(
        81,
        "textDocument/semanticTokens/full",
        json!({ "textDocument": { "uri": uri } }),
    ));
    let result_id = first[0]["result"]["resultId"].as_str().unwrap().to_owned();
    let first_data = semantic_token_flat_data(&first[0]["result"]);
    server.handle(notification(
        "textDocument/didChange",
        json!({
            "textDocument": { "uri": uri, "version": 2 },
            "contentChanges": [{ "text": "return math.sin(1)" }]
        }),
    ));
    let fresh = server.handle(request(
        82,
        "textDocument/semanticTokens/full",
        json!({ "textDocument": { "uri": uri } }),
    ));
    let fresh_data = semantic_token_flat_data(&fresh[0]["result"]);
    let delta = server.handle(request(
        83,
        "textDocument/semanticTokens/full/delta",
        json!({
            "textDocument": { "uri": uri },
            "previousResultId": result_id
        }),
    ));
    let delta_result = &delta[0]["result"];
    assert!(delta_result.get("edits").is_some());
    let edited = apply_semantic_token_edits_json(&first_data, delta_result);
    assert_eq!(edited, fresh_data);
}

#[test]
fn semantic_tokens_delta_unknown_id_returns_full_tokens() {
    let (mut server, uri) = molang_server();
    let delta = server.handle(request(
        84,
        "textDocument/semanticTokens/full/delta",
        json!({
            "textDocument": { "uri": uri },
            "previousResultId": "unknown"
        }),
    ));
    assert!(delta[0]["result"]["data"].is_array());
    assert!(delta[0]["result"]["resultId"].is_string());
}

#[test]
fn deferred_semantic_tokens_delta_resolves_via_poll() {
    let (mut server, uri) = molang_server();
    let full = server.handle_deferred(request(
        85,
        "textDocument/semanticTokens/full",
        json!({ "textDocument": { "uri": uri } }),
    ));
    assert!(full.is_empty());
    let full_response =
        wait_for_tokens(&mut server, 85).expect("expected deferred full semantic tokens");
    let result_id = full_response["result"]["resultId"]
        .as_str()
        .unwrap()
        .to_owned();
    server.handle_deferred(notification(
        "textDocument/didChange",
        json!({
            "textDocument": { "uri": uri, "version": 2 },
            "contentChanges": [{ "text": "return math.sin(1)" }]
        }),
    ));
    let responses = server.handle_deferred(request(
        86,
        "textDocument/semanticTokens/full/delta",
        json!({
            "textDocument": { "uri": uri },
            "previousResultId": result_id
        }),
    ));
    assert!(responses.is_empty());
    wait_for_tokens(&mut server, 86).expect("expected deferred semantic token delta response");
}

#[test]
fn large_json_semantic_token_range_matches_line_subset() {
    let mut server = Dispatcher::try_new().expect("language server init");
    let uri = "file:///workspace/BP/entities/large.json";
    let mut source = String::from("{\n  \"format_version\": \"1.20.0\",\n");
    for index in 0..500 {
        source.push_str(&format!(
            "  \"minecraft:component_{index}\": {{\"value\": {index}}},\n"
        ));
    }
    source.push_str("  \"minecraft:movement\": {\"value\": 1}\n}\n");
    server.handle(notification(
        "textDocument/didOpen",
        json!({ "textDocument": { "uri": uri, "languageId": "json", "version": 1, "text": source } }),
    ));
    let full = server.handle(request(
        87,
        "textDocument/semanticTokens/full",
        json!({ "textDocument": { "uri": uri } }),
    ));
    let ranged = server.handle(request(
        88,
        "textDocument/semanticTokens/range",
        json!({
            "textDocument": { "uri": uri },
            "range": {
                "start": { "line": 10, "character": 0 },
                "end": { "line": 12, "character": 80 }
            }
        }),
    ));
    let full_len = semantic_token_flat_data(&full[0]["result"]).len();
    let range_len = semantic_token_flat_data(&ranged[0]["result"]).len();
    assert!(range_len > 0);
    assert!(range_len < full_len);
}

#[test]
fn deferred_semantic_tokens_range_resolves_via_poll() {
    let mut server = Dispatcher::try_new().expect("language server init");
    let uri = "file:///workspace/example.molang";
    server.handle(notification(
        "textDocument/didOpen",
        json!({ "textDocument": { "uri": uri, "languageId": "molang", "version": 1, "text": "return math.sin(1)" } }),
    ));
    let responses = server.handle_deferred(request(
        73,
        "textDocument/semanticTokens/range",
        json!({
            "textDocument": { "uri": uri },
            "range": {
                "start": { "line": 0, "character": 0 },
                "end": { "line": 0, "character": 20 }
            }
        }),
    ));
    assert!(
        responses.is_empty(),
        "deferred semantic token range should be answered by the worker"
    );
    wait_for_tokens(&mut server, 73).expect("expected deferred semantic token range response");
}

#[cfg(not(target_arch = "wasm32"))]
#[test]
fn deferred_embedded_semantic_tokens_include_commands_and_molang() {
    let mut server = Dispatcher::try_new().expect("language server init");
    let uri = "file:///workspace/BP/animations/deferred.json";
    let source = r#"{
  "format_version": "1.8.0",
  "animations": {
    "animation.demo": {
      "timeline": { "0.0": ["/say hello", "1 + @"] }
    }
  }
}"#;
    server.handle_deferred(notification(
        "textDocument/didOpen",
        json!({ "textDocument": { "uri": uri, "languageId": "jsonc", "version": 1, "text": source } }),
    ));
    assert!(server
        .handle_deferred(request(
            932,
            "textDocument/semanticTokens/full",
            json!({ "textDocument": { "uri": uri } }),
        ))
        .is_empty());

    let semantic = wait_for_tokens(&mut server, 932)
        .expect("deferred embedded semantic tokens never resolved");
    let entries = semantic_token_entries(&semantic["result"]);
    let command = position_at(source, source.find("say hello").unwrap());
    let molang = position_at(source, source.find("1 + @").unwrap());
    assert!(entries.iter().any(|&(line, start, length, token_type)| {
        line == command["line"].as_u64().unwrap() as u32
            && start == command["character"].as_u64().unwrap() as u32
            && length == 3
            && token_type == 0
    }));
    assert!(entries.iter().any(|&(line, start, length, token_type)| {
        line == molang["line"].as_u64().unwrap() as u32
            && start == molang["character"].as_u64().unwrap() as u32
            && length == 1
            && token_type == 5
    }));
}

#[test]
fn json_semantic_tokens_return_an_empty_result_for_json_documents() {
    let mut server = Dispatcher::try_new().expect("language server init");
    let uri = "file:///workspace/example.json";
    server.handle(notification(
        "textDocument/didOpen",
        json!({ "textDocument": { "uri": uri, "languageId": "json", "version": 1, "text": "{}" } }),
    ));
    let response = server.handle(request(
        14,
        "textDocument/semanticTokens/full",
        json!({ "textDocument": { "uri": uri } }),
    ));
    assert_eq!(response[0]["result"]["data"], json!([]));
}

#[test]
fn deferred_diagnostics_and_semantic_tokens_share_one_version_analysis() {
    let mut server = Dispatcher::try_new().expect("language server init");
    let uri = "file:///workspace/deferred/shared.json";
    let source = "{\n  \"format_version\": \"1.20.0\",\n  \"name\": true\n}";

    server.handle_deferred(notification(
        "textDocument/didOpen",
        json!({ "textDocument": { "uri": uri, "languageId": "json", "version": 1, "text": source } }),
    ));
    let semantic = server.handle_deferred(request(
        110,
        "textDocument/semanticTokens/full",
        json!({ "textDocument": { "uri": uri } }),
    ));
    assert!(
        semantic.is_empty(),
        "deferred semantic tokens should be answered by the worker"
    );

    let mut diagnostics = false;
    let mut tokens = false;
    for _ in 0..1_000 {
        for message in server.poll_diagnostics(true) {
            if message["method"] == "textDocument/publishDiagnostics" {
                diagnostics = true;
            }
            if message.get("id") == Some(&json!(110)) {
                tokens = true;
                assert!(message["result"]["data"].as_array().is_some());
            }
        }
        if diagnostics && tokens {
            break;
        }
        std::thread::sleep(std::time::Duration::from_millis(10));
    }
    assert!(diagnostics, "expected deferred diagnostics");
    assert!(tokens, "expected deferred semantic tokens");

    let symbols = server.handle(request(
        111,
        "textDocument/documentSymbol",
        json!({ "textDocument": { "uri": uri } }),
    ));
    assert!(symbols[0]["result"]
        .as_array()
        .unwrap()
        .iter()
        .any(|item| item["name"] == "format_version"));
}

#[test]
fn mcfunction_semantic_tokens_classify_commands_and_comments() {
    let mut server = Dispatcher::try_new().expect("language server init");
    let uri = "file:///workspace/functions/highlight.mcfunction";
    server.handle(notification(
        "textDocument/didOpen",
        json!({
            "textDocument": {
                "uri": uri,
                "languageId": "mcfunction",
                "version": 1,
                "text": "say hello # greeting\nexecute at @s run function demo/start"
            }
        }),
    ));
    let response = server.handle(request(
        80,
        "textDocument/semanticTokens/full",
        json!({ "textDocument": { "uri": uri } }),
    ));
    let data = response[0]["result"]["data"].as_array().unwrap();
    let types: Vec<u64> = data
        .chunks(5)
        .filter_map(|chunk| chunk.get(3).and_then(Value::as_u64))
        .collect();
    assert!(types.contains(&0), "expected keyword tokens");
    assert!(types.contains(&3), "expected function reference tokens");
    assert!(types.contains(&8), "expected comment tokens");
}

#[test]
fn chained_semantic_token_deltas_stay_incremental() {
    let (mut server, uri) = molang_server();
    let change = |server: &mut Dispatcher, version: i32, text: &str| {
        server.handle(notification(
            "textDocument/didChange",
            json!({
                "textDocument": { "uri": uri, "version": version },
                "contentChanges": [{ "text": text }]
            }),
        ));
    };
    let full = server.handle(request(
        90,
        "textDocument/semanticTokens/full",
        json!({ "textDocument": { "uri": uri } }),
    ));
    let mut result_id = full[0]["result"]["resultId"].as_str().unwrap().to_owned();
    for (version, text) in [(2, "return math.sin(1)"), (3, "return math.cos(2) + 1")] {
        change(&mut server, version, text);
        let delta = server.handle(request(
            90 + version,
            "textDocument/semanticTokens/full/delta",
            json!({ "textDocument": { "uri": uri }, "previousResultId": result_id }),
        ));
        let result = &delta[0]["result"];
        assert!(
            result.get("edits").is_some(),
            "version {version}: {result:?}"
        );
        result_id = result["resultId"].as_str().unwrap().to_owned();
    }
}

#[test]
fn embedded_token_wire_full_range_and_delta_preserve_unicode_and_crlf() {
    fn position(source: &str, byte: usize) -> (u32, u32) {
        let prefix = &source[..byte];
        let line = prefix.bytes().filter(|byte| *byte == b'\n').count() as u32;
        let start = prefix.rfind('\n').map_or(0, |offset| offset + 1);
        (line, source[start..byte].encode_utf16().count() as u32)
    }
    let uri = "file:///workspace/BP/animations/unicode.json";
    let source = concat!("{\r\n", "  \"format_version\": \"1.8.0\",\r\n", "  \"animations\": {\r\n",
        "    \"animation.é🦀\": { \"timeline\": { \"0.0\": [\"/tellraw @s {\\\"rawtext\\\":[{\\\"text\\\":\\\"é🦀\\\"}]}\", \"v.x + 1\"] } }\r\n",
        "  }\r\n}");
    let mut server = Dispatcher::try_new().unwrap();
    server.handle(notification(
        "textDocument/didOpen",
        json!({"textDocument":{
            "uri":uri,"languageId":"json","version":1,"text":source
        }}),
    ));
    let full = server.handle(request(
        980,
        "textDocument/semanticTokens/full",
        json!({"textDocument":{"uri":uri}}),
    ));
    let first = &full[0]["result"];
    let native: Box<[u32]> = server.analysis().semantic_token_data(uri, None);
    assert_eq!(semantic_token_flat_data(first).as_slice(), native.as_ref());
    assert_eq!(first["resultId"], format!("{uri}\0{}", 1));
    let entries = semantic_token_entries(first);
    let command = position(source, source.find("tellraw").unwrap());
    assert!(entries
        .iter()
        .any(|&(line, start, length, kind)| (line, start, length, kind)
            == (command.0, command.1, 7, 0)));
    let number = position(source, source.find("v.x + 1").unwrap() + "v.x + ".len());
    assert!(entries
        .iter()
        .any(|&(line, start, length, kind)| (line, start, length, kind)
            == (number.0, number.1, 1, 5)));
    let inner = position(source, source.rfind("é🦀").unwrap());
    assert!(entries
        .iter()
        .any(|&(line, start, length, kind)| line == inner.0
            && start <= inner.1
            && start + length >= inner.1 + 3
            && length < 20
            && kind == 6));
    let ranged = server.handle(request(
        981,
        "textDocument/semanticTokens/range",
        json!({
            "textDocument":{"uri":uri}, "range":{"start":{"line":number.0,"character":0},
                "end":{"line":number.0+1,"character":0}}
        }),
    ));
    assert!(ranged[0]["result"].get("resultId").is_none());
    assert_eq!(
        semantic_token_entries(&ranged[0]["result"]),
        entries
            .into_iter()
            .filter(|token| token.0 == number.0)
            .collect::<Vec<_>>()
    );
    let next = source.replace("v.x + 1", "v.x + 22");
    server.handle(notification(
        "textDocument/didChange",
        json!({"textDocument":{"uri":uri,"version":2},"contentChanges":[{"text":next}]}),
    ));
    let delta = server.handle(request(
        982,
        "textDocument/semanticTokens/full/delta",
        json!({"textDocument":{"uri":uri},"previousResultId":first["resultId"]}),
    ));
    let replayed =
        apply_semantic_token_edits_json(&semantic_token_flat_data(first), &delta[0]["result"]);
    let current = server.analysis().semantic_token_data(uri, None);
    assert_eq!(replayed.as_slice(), current.as_ref());
    assert_eq!(delta[0]["result"]["resultId"], format!("{uri}\0{}", 2));
}

#[test]
fn same_version_saves_preserve_each_views_token_baseline() {
    let (mut server, uri) = molang_server();
    let full = |server: &mut Dispatcher| {
        server.handle(request(
            1,
            "textDocument/semanticTokens/full",
            json!({"textDocument":{"uri":uri}}),
        ))[0]["result"]
            .clone()
    };
    let first = full(&mut server);
    server.handle(notification(
        "textDocument/didSave",
        json!({"textDocument":{"uri":uri},"text":"return math.sin(42)"}),
    ));
    let second = full(&mut server);
    assert_ne!(first["data"], second["data"]);
    for baseline in [&first, &second] {
        let reply = server.handle(request(
            1,
            "textDocument/semanticTokens/full/delta",
            json!({"textDocument":{"uri":uri},"previousResultId":baseline["resultId"]}),
        ));
        let delta = &reply[0]["result"];
        assert!(delta["edits"].is_array());
        assert_eq!(
            apply_semantic_token_edits_json(&semantic_token_flat_data(baseline), delta),
            semantic_token_flat_data(&second)
        );
    }
    assert_ne!(first["resultId"], second["resultId"]);
    server.handle(notification(
        "textDocument/didClose",
        json!({"textDocument":{"uri":uri}}),
    ));
    server.handle(notification(
        "textDocument/didOpen",
        json!({"textDocument":{"uri":uri,"languageId":"molang","version":1,"text":"return 100"}}),
    ));
    let reopened = full(&mut server);
    assert_ne!(first["resultId"], reopened["resultId"]);
    assert_ne!(second["resultId"], reopened["resultId"]);
}
