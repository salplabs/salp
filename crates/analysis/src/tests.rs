//! Tests for analysis computations independent of server scheduling.
use crate::completion::{completion_prefix, schema_property_replace_range};
use crate::diagnostics::append_embedded_molang_findings;
use crate::documents::uri_path_string;
use crate::queries::pointer_path;
use crate::semantic_tokens::filter_semantic_tokens;
use crate::LineIndex;
use lsp_types::{Position, Range};
use salp_bedrock_catalog::BedrockCatalog;
use salp_json::{JsonPathSegment, JsonSource, JsonSourceTokenKind};
use salp_molang::MolangLanguageService;
use salp_molang::{parse as parse_molang, ParsedEmbeddedMolang};
use serde_json::json;

pub(super) fn test_files(files: &[(&str, &str)]) -> Vec<crate::WorkspaceFileEntry> {
    files
        .iter()
        .map(|(path, source)| crate::WorkspaceFileEntry {
            bytes: None,
            path: (*path).into(),
            source: (*source).into(),
        })
        .collect()
}

pub(super) fn test_snapshot(root_uri: &str, files: &[(&str, &str)]) -> crate::WorkspaceSnapshot {
    crate::WorkspaceSnapshot {
        root_uri: root_uri.into(),
        config_source: r#"{"name":"test","packs":{"behaviorPack":"BP","resourcePack":"RP"}}"#
            .into(),
        files: test_files(files),
        revision: 0,
    }
}

#[test]
fn line_index_counts_utf16_units_and_clamps_invalid_positions() {
    let source = "a😀b\nnext";
    let index = LineIndex::new(source);
    assert_eq!(index.position(source, 0), Position::new(0, 0));
    assert_eq!(index.position(source, 1), Position::new(0, 1));
    assert_eq!(index.position(source, 5), Position::new(0, 3));
    assert_eq!(index.position(source, 6), Position::new(0, 4));
    assert_eq!(index.position(source, 7), Position::new(1, 0));
    assert_eq!(index.offset(source.len(), Position::new(0, 3)), 5);
    assert_eq!(index.offset(source.len(), Position::new(0, 4)), 6);
    assert_eq!(index.offset(source.len(), Position::new(0, 99)), 6);
    assert_eq!(
        index.offset(source.len(), Position::new(9, 0)),
        source.len()
    );
}

#[test]
fn line_index_treats_crlf_as_one_line_break() {
    let source = "one\r\ntwo\r\n";
    let index = LineIndex::new(source);
    assert_eq!(index.position(source, 3), Position::new(0, 3));
    assert_eq!(index.position(source, 4), Position::new(0, 3));
    assert_eq!(index.position(source, 5), Position::new(1, 0));
    assert_eq!(index.offset(source.len(), Position::new(0, 3)), 3);
    assert_eq!(index.offset(source.len(), Position::new(1, 3)), 8);
    assert_eq!(
        index.offset(source.len(), Position::new(2, 0)),
        source.len()
    );
}

#[test]
fn json_incompleteness_ignores_trailing_whitespace_and_comments() {
    for (source, expected) in [
        ("", false),
        (" \t\r\n", false),
        ("{ \n", true),
        ("[\t", true),
        (r#"{"key": "#, true),
        ("[1,\r\n", true),
        ("{}\r\n", false),
        ("[1, // ]", true),
        ("{} /* [ */", false),
        (r#"{"path":"a/b"}"#, false),
        (r#"{"url":"https://a.b"}"#, false),
        ("[1, /* a */ // b\r\n", true),
    ] {
        assert_eq!(
            crate::diagnostics::json_is_incomplete(
                source,
                salp_json::JsonDocument::parse(source).trivia()
            ),
            expected,
            "{source:?}"
        );
    }
}

#[test]
fn json_pointer_numeric_segments_follow_the_current_json_container() {
    let object = json!({"timeline": {"0": {"value": true}}});
    assert_eq!(
        pointer_path("/timeline/0", Some(&object)),
        vec![
            JsonPathSegment::Property("timeline".into()),
            JsonPathSegment::Property("0".into()),
        ]
    );

    let array = json!({"timeline": [{"value": true}]});
    assert_eq!(
        pointer_path("/timeline/0", Some(&array)),
        vec![
            JsonPathSegment::Property("timeline".into()),
            JsonPathSegment::ArrayIndex(0),
        ]
    );
}

#[test]
fn filter_semantic_tokens_clips_to_requested_range() {
    let full = [0, 0, 4, 0, 0, 1, 0, 3, 0, 0];
    let range = Range::new(Position::new(1, 0), Position::new(1, 3));
    let filtered = filter_semantic_tokens(&full, &range);
    assert_eq!(filtered, vec![1, 0, 3, 0, 0]);
}

#[test]
fn embedded_molang_diagnostics_are_appended_after_schema_unavailable_warning() {
    let source = r#"{
  "format_version": "1.21.70",
  "minecraft:entity": {
"description": { "identifier": "demo:example" },
"component_groups": {
  "demo:group": { "minecraft:behavior.eat_block": { "success_chance": "1 + @" } }
}
  }
}"#;
    let uri = "file:///workspace/BP/entities/example.json";

    let catalog = BedrockCatalog::bundled().unwrap();
    let definition = catalog
        .classify(&uri_path_string(uri), source)
        .expect("entity definition should classify");

    // Use the exact embedded molang pointer path for this JSON. The
    // production code derives these pointers from the Bedrock schema, but
    // this unit test specifically verifies that embedded diagnostics are
    // appended after a `salp.schema.unavailable` warning.
    let patterns = vec![
        "/minecraft:entity/component_groups/demo:group/minecraft:behavior.eat_block/success_chance"
            .to_owned(),
    ];
    let embedded_snapshot = salp_molang::scan_jsonc_strings(source, &patterns)
        .into_iter()
        .map(|embedded| ParsedEmbeddedMolang {
            context: Default::default(),
            parsed: parse_molang(&embedded.decoded).into(),
            embedded,
        })
        .collect::<Vec<_>>();

    let molang = MolangLanguageService::default();
    let mut diagnostics = vec![crate::Finding {
        range: 0..0,
        severity: crate::Severity::Warning,
        code: Some("salp.schema.unavailable".into()),
        source: Some("salp".into()),
        message: "schema unavailable".into(),
        ..Default::default()
    }];

    append_embedded_molang_findings(
        &mut diagnostics,
        &catalog,
        &molang,
        definition,
        source,
        &salp_json::JsonDocument::parse(source),
        Some(&embedded_snapshot),
    );

    assert!(
        diagnostics.iter().any(|diagnostic| {
            diagnostic
                .code
                .as_deref()
                .is_some_and(|code| code.starts_with("salp::molang::embedded::"))
        }),
        "expected embedded molang diagnostics; got: {diagnostics:?}"
    );
}

#[test]
fn completion_prefix_decodes_complete_json_escapes() {
    let source = r#"{"na\u006de":"a\"b"}"#;
    let tokens = JsonSource::scan(source).tokens;
    let key = tokens
        .iter()
        .find(|token| token.kind == JsonSourceTokenKind::String)
        .unwrap();
    let value = tokens
        .iter()
        .filter(|token| token.kind == JsonSourceTokenKind::String)
        .nth(1)
        .unwrap();
    assert_eq!(completion_prefix(source, &key.range), "name");
    assert_eq!(
        completion_prefix(source, &(value.range.start + 1..value.range.end - 1)),
        "a\"b"
    );
}

#[test]
fn large_texture_completion_uses_snapshot_tokens_at_incomplete_document_end() {
    let mut source = String::from("{\n  \"texture_data\": {\n");
    for index in 0..10_000 {
        source.push_str(&format!(
            "    \"texture_{index}\": {{ \"textures\": \"textures/{index}\" }},\n"
        ));
    }
    source.push_str("    \"texture_");
    let (document, tokens) = salp_json::JsonDocument::parse_with_tokens(source.as_str());
    let index = salp_json::JsonSourceIndex::from_tokens_with_source(&source, tokens);
    let offset = source.len();
    assert_eq!(
        document.object_path_at(offset),
        vec![JsonPathSegment::Property("texture_data".into())]
    );
    let replace = schema_property_replace_range(document.revision(), offset, &index).unwrap();
    assert_eq!(&source[replace.clone()], r#""texture_"#);
    assert_eq!(replace.end, offset);
}

#[test]
fn completion_paths_survive_mismatched_delimiters() {
    for source in ["[}", "{]", r#"{"items":[}"#, r#"{"items":{"value":]}"#] {
        let document = salp_json::JsonDocument::parse(source);
        assert!(document.object_path_at(source.len()).len() <= 1, "{source}");
    }
}

#[test]
fn root_fixes_do_not_discard_the_document_value() {
    let mut analysis = crate::Analysis::try_new().unwrap();
    let uri = "file:///workspace/value.json";
    let source = r#""foo""#;
    analysis.open_document(uri.into(), "json".into(), 1, source.into(), false);
    let (_, file) = analysis.findings_at(uri, None).unwrap();
    let root = file
        .findings
        .iter()
        .find(|f| {
            f.context.syntax_code.as_deref() == Some("salp.json.syntax.root")
                || f.code.as_deref() == Some("salp.json.syntax.root")
        })
        .expect("a root syntax diagnostic");
    for fix in &root.fixes {
        let mut edited = source.to_owned();
        for edit in fix.edits.iter().rev() {
            edited.replace_range(edit.range.clone(), &edit.new_text);
        }
        assert!(edited.contains(source), "{} produced {edited}", fix.title);
    }
}

#[test]
fn json_diagnostics_carry_the_pointer_of_their_value() {
    let source = "{\n  \"a\": { \"b\": [1, \"x\"] },\n  \"c\": 2\n}";
    let line_index = salp_text::LineIndex::new(source);
    let at = |line, character| {
        Range::new(
            Position::new(line, character),
            Position::new(line, character + 1),
        )
    };
    let bytes = |range: lsp_types::Range| {
        line_index.offset(source.len(), range.start)..line_index.offset(source.len(), range.end)
    };
    let mut findings = vec![
        crate::Finding {
            range: bytes(at(1, 20)),
            ..Default::default()
        },
        crate::Finding {
            range: bytes(at(2, 7)),
            ..Default::default()
        },
        crate::Finding {
            context: crate::FindingContext {
                pointer: Some("/a/b/0".into()),
                ..Default::default()
            },
            ..Default::default()
        },
        crate::Finding {
            context: crate::FindingContext {
                transformer: Some("import".into()),
                ..Default::default()
            },
            ..Default::default()
        },
    ];
    crate::diagnostics::attach_json_pointers(
        &mut findings,
        &salp_json::JsonDocument::parse(source),
    );
    let pointers: Vec<_> = findings
        .iter()
        .map(|finding| finding.context.pointer.as_deref())
        .collect();
    assert_eq!(pointers, [Some("/a/b/1"), Some("/c"), Some("/a/b/0"), None]);
}

#[test]
fn semantic_jobs_keep_native_data_and_cancel_before_computation() {
    let mut analysis = crate::Analysis::try_new().unwrap();
    let uri = "file:///workspace/typed.molang";
    analysis.open_document(uri.into(), "molang".into(), 3, "v.x = 1;".into(), true);
    let expected: Box<[u32]> = analysis.semantic_token_data(uri, None);
    assert!(!expected.is_empty());
    let job = analysis.prepare_semantic_tokens(uri, None).unwrap();
    let result = crate::run_semantic_tokens(job);
    assert_eq!(result.version, 3);
    assert_eq!(result.tokens.as_deref(), Some(expected.as_ref()));
    let job = analysis.prepare_semantic_tokens(uri, None).unwrap();
    job.stop().cancel();
    assert!(crate::run_semantic_tokens(job).tokens.is_none());
}

#[test]
fn script_semantic_jobs_preserve_empty_native_token_contract() {
    let mut analysis = crate::Analysis::try_new().unwrap();
    let uri = "file:///workspace/BP/scripts/main.ts";
    analysis.open_document(
        uri.into(),
        "typescript".into(),
        4,
        "const name: string = \"é🦀\";\r\nexport { name };\r\n".into(),
        true,
    );
    for range in [None, Some(((0, 0), (1, 0)))] {
        assert!(analysis.semantic_token_data(uri, range).is_empty());
        let job = analysis.prepare_semantic_tokens(uri, range).unwrap();
        let result = crate::run_semantic_tokens(job);
        assert_eq!(result.version, 4);
        assert_eq!(result.tokens.as_deref(), Some([].as_slice()));
    }
}

#[test]
fn hover_property_paths_follow_the_document() {
    use crate::json_document::json_property_at;
    use salp_json::{JsonDocument, JsonSourceIndex};
    for source in [
        r#"{"root":{"array":[{"escaped\"key":true,"next":{}}]},"tail":0}"#,
        "{\n// before\n\"root\": {\"array\": [{\"key\" /* colon */ : 1}, {\"key\":2}],\"unfinished\":",
        r#"{"format_\u0076ersion":"1.21.0","minecraft:entity":{"description":{"identifier":"demo:test"}}}"#,
    ] {
        let index = JsonSourceIndex::scan(source);
        let document = JsonDocument::parse(source);
        for token in index.tokens().iter() {
            if token.kind != JsonSourceTokenKind::String {
                continue;
            }
            let at = token.range.start + 1;
            let Some((location, _, range)) = json_property_at(source, at, &index, Some(&document))
            else {
                continue;
            };
            // On this input the index and the document read the same paths.
            assert_eq!(
                json_property_at(source, at, &index, None).map(|found| found.0),
                Some(location.clone()),
                "{source} at {range:?}"
            );
            assert_eq!(
                location,
                document.object_path_at(range.start),
                "{source} at {range:?}"
            );
        }
    }
}

#[test]
fn hover_explains_only_the_property_under_the_pointer() {
    use crate::json_document::json_property_at;
    use salp_json::{JsonDocument, JsonSourceIndex};
    let source = r#"{
  "groups": { "a": { "b": 1 } }, // ignore "groups": here
  "list": [{ "id": "x:y" }, "last", [true]],
  "name" : /* no: "one" */ "demo:test",
  "draft": tru,
  bare: 7,
  "typing"
}"#;
    let index = JsonSourceIndex::scan(source);
    let document = JsonDocument::parse(source);
    let at = |needle: &str| {
        let offset = source.find(needle).unwrap() + 1;
        json_property_at(source, offset, &index, Some(&document))
            .map(|(path, name, range)| (path.len(), name, &source[range]))
    };
    for (needle, depth, name, text) in [
        ("\"groups", 0, "groups", "\"groups\""),
        (" 1 }", 2, "b", "1"),
        ("x:y", 2, "id", "\"x:y\""),
        ("last", 0, "list", "\"last\""),
        ("true", 0, "list", "true"),
        ("name", 0, "name", "\"name\""),
        ("o:test", 0, "name", "\"demo:test\""),
        ("tru,", 0, "draft", "tru"),
    ] {
        assert_eq!(at(needle), Some((depth, name.to_owned(), text)), "{needle}");
    }
    for nothing in [
        "// ignore",
        "\"groups\": here",
        "\"one\"",
        " { \"a\"",
        "{ \"id",
        "\" :",
        " : /*",
        "1 }",
        "]],",
        "bare",
        " 7",
        "typing",
        "\n}",
    ] {
        assert_eq!(at(nothing), None, "{nothing}");
    }
}

#[test]
fn hovering_an_edited_number_reads_its_property_without_joining_the_file() {
    use lsp_types::{HoverParams, TextDocumentIdentifier, TextDocumentPositionParams};
    let uri = "file:///perf/BP/entities/health.json";
    let before = r#"{"format_version":"1.21.0","minecraft:entity":{"components":{"minecraft:health":{"value":"#;
    let padding = "    \r\n".repeat(12_000);
    let source = |value: &str| [padding.as_str(), before, value, "}}}}"].concat();
    let at = (12_000, before.len() as u32);
    let params = HoverParams {
        text_document_position_params: TextDocumentPositionParams {
            text_document: TextDocumentIdentifier {
                uri: uri.parse().unwrap(),
            },
            position: Position::new(at.0, at.1 + 1),
        },
        work_done_progress_params: Default::default(),
    };
    let mut analysis = crate::Analysis::try_new().unwrap();
    analysis.open_document(uri.into(), "jsonc".into(), 1, source("20"), false);
    let change = crate::DocumentContentChange {
        range: Some((at, at)),
        text: "1".into(),
    };
    let change = analysis
        .prepare_document_change(uri, 2, vec![change])
        .unwrap();
    assert!(analysis.apply_document_change(change, true));
    let document = analysis.document(uri).unwrap();
    document.share_json_parse(&analysis.db);
    assert!(document.text.contiguous().is_none());
    let hover = analysis.hover(params.clone()).expect("health value");
    assert!(document.text.contiguous().is_none());
    let mut flat = crate::Analysis::try_new().unwrap();
    flat.open_document(uri.into(), "jsonc".into(), 1, source("120"), false);
    assert_eq!(Some(hover), flat.hover(params));
}

#[test]
fn indexed_key_hover_preserves_value_and_comment_hover_dispatch() {
    use lsp_types::{HoverParams, TextDocumentIdentifier, TextDocumentPositionParams};
    let cases = [
        (
            r#"{"format_\u0076ersion":"1.21.0","minecraft:entity":{}}"#,
            "format_",
            true,
        ),
        (
            r#"{"format_version":"1.21.0","minecraft:entity":{"description":{"identifier":"demo:test"}}}"#,
            "identifier",
            true,
        ),
        (
            r#"{"format_version":"1.21.0","minecraft:entity":{"components":{"minecraft:experience_reward":{"on_death":"query.is_alive"}}}}"#,
            "query.is_alive",
            true,
        ),
        ("/* 😀 @import(./base.json) */\n{}", "import", true),
        (
            "{\"format_version\":\"1.21.0\",\"minecraft:entity\":{\"component_groups\":{},\n// ignore std/entity/unreferenced-event\n\"events\":{}}}",
            "ignore",
            false,
        ),
        (
            r#"{"format_version":"1.21.0","minecraft:entity":{"component_groups":{}}}"#,
            "component_groups",
            true,
        ),
        (r#"{"unknown":"value.with.dots"}"#, "value.with.dots", false),
        (
            r#"{"format_version":"1.21.0","minecraft:entity":{"description":{"identifier":"demo:test"}},"unfinished":""#,
            "identifier",
            true,
        ),
    ];
    for (source, needle, expected) in cases {
        let uri = "file:///perf/BP/entities/hover.json";
        let offset = source.find(needle).unwrap() + 1;
        let line_index = LineIndex::new(source);
        let params = HoverParams {
            text_document_position_params: TextDocumentPositionParams {
                text_document: TextDocumentIdentifier {
                    uri: uri.parse().unwrap(),
                },
                position: line_index.position(source, offset),
            },
            work_done_progress_params: Default::default(),
        };
        let mut analysis = crate::Analysis::try_new().unwrap();
        analysis.open_document(uri.into(), "jsonc".into(), 1, source.into(), false);
        let indexed = analysis.hover(params);
        assert_eq!(indexed.is_some(), expected, "{needle}: {indexed:?}");
    }
}

#[test]
fn embedded_molang_requests_follow_current_host_index_after_edits() {
    use crate::Analysis;
    use lsp_types::{HoverParams, SignatureHelpParams};
    use salp_molang::MolangSource;
    let uri = "file:///workspace/RP/animations/offset.animation.json";
    let mut source = "// 😀\r\n{\"format_version\":\"1.8.0\",\"padding\":\"ordinary text\",\"animations\":{\"animation.demo\":{\"start_delay\":\"math.\\u0073in(1)\"}}}".to_owned();
    let mut analysis = Analysis::try_new().unwrap();
    analysis.open_document(uri.into(), "json".into(), 1, source.clone(), false);
    let service = MolangLanguageService::default();
    let patterns = vec!["/animations/*/start_delay".to_owned()];
    for version in 1..=2 {
        let document = MolangSource::Jsonc {
            source: &source,
            pointer_patterns: &patterns,
        };
        let lines = LineIndex::new(&source);
        let offset = source
            .find(if version == 1 {
                "math.\\u0073in"
            } else {
                "math.cos"
            })
            .unwrap();
        let hover_position = lines.position(&source, offset + 4);
        let hover_params: HoverParams =
            serde_json::from_value(json!({"textDocument":{"uri":uri},"position":hover_position}))
                .unwrap();
        let hover = analysis.hover(hover_params);
        assert!(hover.is_some(), "embedded hover should own the request");
        assert_eq!(hover, service.document_hover(document, hover_position));
        let end = offset + source[offset..].find('(').unwrap() + 1;
        let position = lines.position(&source, end);
        let signature_params: SignatureHelpParams =
            serde_json::from_value(json!({"textDocument":{"uri":uri},"position":position}))
                .unwrap();
        let signature = analysis.signature_help(signature_params);
        assert!(signature.is_some());
        assert_eq!(
            signature,
            service.document_signature_help(document, position)
        );
        let position = lines.position(&source, offset + 5);
        for documentation in [false, true] {
            let actual = analysis
                .completion_items_at(uri, position, None, documentation)
                .unwrap();
            let expected = if documentation {
                service.document_completions_with_documentation(document, position)
            } else {
                service.document_completions(document, position)
            };
            assert_eq!(actual, (expected, false));
        }
        let position = lines.position(&source, source.find("ordinary text").unwrap() + 4);
        let signature_params: SignatureHelpParams =
            serde_json::from_value(json!({"textDocument":{"uri":uri},"position":position}))
                .unwrap();
        assert!(analysis.signature_help(signature_params).is_none());
        if version == 1 {
            source = source.replace("math.\\u0073in", "math.cos");
            source.insert_str(0, "// shifted 😀 host\n");
            let change = analysis
                .prepare_document_change(
                    uri,
                    2,
                    vec![crate::DocumentContentChange {
                        range: None,
                        text: source.clone(),
                    }],
                )
                .unwrap();
            assert!(analysis.apply_document_change(change, false));
        }
    }
}

#[test]
fn animation_probe_retains_all64_schema_recognized_molang_entries() {
    let uri = "file:///offset-probe/RP/animations/offset.animation.json";
    let animations = (0..64)
        .map(|index| {
            (
                format!("animation.offset_{index:03}"),
                json!({"loop":true,"start_delay":"math.sin(q.life_time)"}),
            )
        })
        .collect::<serde_json::Map<_, _>>();
    let source = json!({"format_version":"1.8.0","animations":animations}).to_string();
    let mut analysis = crate::Analysis::try_new().unwrap();
    analysis.open_document(uri.into(), "json".into(), 1, source.clone(), false);
    let snapshot = analysis.document(uri).unwrap().effective_snapshot();
    let entries = snapshot.embedded_molang();
    let json = snapshot.json_document().unwrap();
    let pointer = |entry: &salp_molang::EmbeddedMolang| entry.pointer(json).unwrap().into_owned();
    let catalog = BedrockCatalog::bundled().unwrap();
    let definition = catalog.classify(&uri_path_string(uri), &source).unwrap();
    assert_eq!(definition, "clientAnimation");
    let languages = catalog.embedded_languages(definition).unwrap();
    // The text scanner over the same automaton: an independent capture
    // of what the document walk must find.
    let automaton = languages.automaton();
    let mut expected =
        salp_molang::scan_jsonc_strings_with_automaton(&source, &automaton, |rule, text| {
            matches!(
                languages.rule(rule),
                salp_bedrock_catalog::EmbeddedRule::Molang { .. }
            ) && languages.rule(rule).activates(text)
        })
        .into_iter()
        .map(|(_, entry)| entry)
        .collect::<Vec<_>>();
    expected.sort_by_key(|entry| entry.source_span.start);
    assert_eq!(
        entries
            .iter()
            .map(|entry| salp_molang::EmbeddedMolang {
                path: salp_molang::HostPath::text(pointer(&entry.embedded)),
                ..entry.embedded.clone()
            })
            .collect::<Vec<_>>(),
        expected
    );
    assert_eq!(entries.len(), 64);
    assert_eq!(
        entries
            .iter()
            .map(|entry| pointer(&entry.embedded))
            .filter(|pointer| !pointer.ends_with("/start_delay"))
            .collect::<Vec<_>>(),
        Vec::<String>::new()
    );
    assert_eq!(
        entries
            .iter()
            .map(|entry| pointer(&entry.embedded))
            .collect::<std::collections::BTreeSet<_>>()
            .len(),
        64
    );
    let lines = LineIndex::new(&source);
    for entry in entries {
        assert!(entry.parsed.diagnostics().is_empty());
        let offset = entry.embedded.source_span.start + 1;
        let completion = analysis
            .completion_items_at(uri, lines.position(&source, offset + 6), None, false)
            .unwrap();
        assert!(completion.0.iter().any(|item| item.label == "math.sin"));
        let hover = analysis.hover(
            serde_json::from_value(
                json!({"textDocument":{"uri":uri},"position":lines.position(&source,offset+6)}),
            )
            .unwrap(),
        );
        assert!(hover.is_some());
        let signature = analysis.signature_help(
            serde_json::from_value(
                json!({"textDocument":{"uri":uri},"position":lines.position(&source,offset+10)}),
            )
            .unwrap(),
        );
        assert!(signature.is_some());
    }
}

#[test]
fn versioned_molang_editor_requests_reach_wrapped_expression_strings() {
    use lsp_types::{HoverParams, SignatureHelpParams};
    let uri = "file:///workspace/RP/particles/versioned.json";
    let source = json!({
        "format_version": "1.10.0",
        "particle_effect": {
            "components": {"minecraft:particle_appearance_billboard": {
                "size": [{"expression": "math.sin(1)", "version": 12}, {"expression": "1 + @", "version": 12}]
            }}
        }
    }).to_string();
    let mut analysis = crate::Analysis::try_new().unwrap();
    analysis.open_document(uri.into(), "json".into(), 1, source.clone(), false);
    let snapshot = analysis.document(uri).unwrap().effective_snapshot();
    let entries = snapshot.embedded_molang();
    let json = snapshot.json_document().unwrap();
    assert_eq!(entries.len(), 2);
    assert!(entries.iter().all(|entry| entry
        .embedded
        .pointer(json)
        .unwrap()
        .ends_with("/expression")));
    assert!(entries
        .iter()
        .any(|entry| !entry.parsed.diagnostics().is_empty()));
    let lines = LineIndex::new(&source);
    let start = source.find("math.sin").unwrap();
    let position = lines.position(&source, start + 5);
    let hover: HoverParams =
        serde_json::from_value(json!({"textDocument":{"uri":uri},"position":position})).unwrap();
    assert!(analysis.hover(hover).is_some());
    let (items, _) = analysis
        .completion_items_at(uri, position, None, false)
        .unwrap();
    assert!(items.iter().any(|item| item.label.contains("sin")));
    let position = lines.position(&source, start + "math.sin(".len());
    let signature: SignatureHelpParams =
        serde_json::from_value(json!({"textDocument":{"uri":uri},"position":position})).unwrap();
    assert!(analysis.signature_help(signature).is_some());
    let data = analysis.semantic_token_data(uri, None);
    let mut column = 0;
    let mut has_function_token = false;
    for token in data.as_chunks::<5>().0 {
        column = if token[0] == 0 {
            column + token[1]
        } else {
            token[1]
        };
        has_function_token |= column as usize == start + 5 && token[2] == 3;
    }
    assert!(
        has_function_token,
        "wrapped math.sin must receive Molang highlighting"
    );
}

#[test]
fn entity_components_offer_health() {
    let uri = "file:///workspace/BP/entities/components.json";
    let source = r#"{"format_version":"1.21.0","minecraft:entity":{"description":{"identifier":"demo:entity"},"components":{}}}"#;
    let mut analysis = crate::Analysis::try_new().unwrap();
    analysis.open_document(uri.into(), "json".into(), 1, source.into(), false);
    let offset = source.rfind('{').unwrap() + 1;
    let (items, _) = analysis
        .completion_items_at(
            uri,
            LineIndex::new(source).position(source, offset),
            None,
            false,
        )
        .unwrap();
    assert!(
        items.iter().any(|item| item.label == "minecraft:health"),
        "{items:?}"
    );
}

/// A menu of properties has all that fit, so clients filter it while a name
/// gets longer, and show what another request would have found, in its order.
#[test]
fn menus_of_properties_are_whole_and_narrow_like_new_requests() {
    let uri = "file:///workspace/BP/entities/whole.json";
    let mut analysis = crate::Analysis::try_new().unwrap();
    let mut version = 0;
    let mut menu = |typed: &str| {
        let source = format!(
            r#"{{"minecraft:entity":{{"description":{{"identifier":"demo:entity"}},"components":{{"minecraft:health":{{}},"{typed}"}}}}}}"#
        );
        version += 1;
        analysis.open_document(uri.into(), "json".into(), version, source.clone(), false);
        let offset = source.rfind('"').unwrap();
        let position = LineIndex::new(&source).position(&source, offset);
        let (items, is_incomplete) = analysis
            .completion_items_at(uri, position, None, false)
            .unwrap();
        assert!(!is_incomplete, "{typed}");
        let items = items.into_iter().map(|item| (item.sort_text, item.label));
        items.collect::<Vec<_>>()
    };
    let all = menu("");
    // Without a format version, there are the components of all.
    assert!(all.len() > 400, "{}", all.len());
    assert!(all.iter().all(|(_, name)| name != "minecraft:health"));
    for word in [
        "heal",
        "minecraft:beh",
        "beha",
        "phys",
        "nmr",
        "rideable",
        "zzz",
    ] {
        for length in 1..=word.len() {
            let typed = &word[..length];
            let mut kept: Vec<_> = (all.iter())
                .filter_map(|(sort, name)| {
                    let score = salp_json::fuzzy_completion_score(name, typed)?;
                    Some((-score, sort.as_ref().unwrap_or(name), name))
                })
                .collect();
            kept.sort();
            let kept: Vec<_> = kept.into_iter().map(|(.., name)| name.clone()).collect();
            let found: Vec<_> = menu(typed).into_iter().map(|(_, name)| name).collect();
            assert_eq!(kept, found, "{typed}");
        }
    }
}

#[test]
fn animation_format_version_uses_schema_completion_instead_of_molang() {
    for pack in ["BP", "RP"] {
        for version in ["", "1.8."] {
            let uri = format!("file:///workspace/{pack}/animations/example.json");
            let source = format!(
                r#"{{"format_version":"{version}","animations":{{"animation.example":{{"start_delay":"math.sin(1)"}}}}}}"#
            );
            let mut analysis = crate::Analysis::try_new().unwrap();
            analysis.open_document(uri.clone(), "json".into(), 1, source.clone(), false);
            let snapshot = analysis.document(&uri).unwrap().effective_snapshot();
            let json = snapshot.json_document().unwrap();
            let pointers = snapshot
                .embedded_molang()
                .iter()
                .map(|entry| entry.embedded.pointer(json).unwrap())
                .collect::<Vec<_>>();
            assert!(pointers.iter().all(|pointer| pointer != "/format_version"));
            assert!(pointers
                .iter()
                .any(|pointer| pointer == "/animations/animation.example/start_delay"));
            let offset = source.find(":\"").unwrap() + 2 + version.len();
            let (items, _) = analysis
                .completion_items_at(
                    &uri,
                    LineIndex::new(&source).position(&source, offset),
                    None,
                    false,
                )
                .unwrap();
            assert!(
                items.iter().any(|item| item.label.starts_with("1.")),
                "{uri} {version}: {items:?}"
            );
            assert!(
                !items
                    .iter()
                    .any(|item| item.label == "query" || item.label == "math.sin"),
                "{uri}: {items:?}"
            );
        }
    }
}

#[test]
fn closed_project_files_skip_open_vendored_and_unsupported_files_in_path_order() {
    let mut analysis = crate::Analysis::try_new().unwrap();
    let files = [
        "BP/functions/b.mcfunction",
        "BP/functions/a.mcfunction",
        "BP/entities/open.json",
        "BP/scripts/node_modules/dep/index.js",
        "BP/notes.txt",
    ];
    analysis
        .install_project(crate::WorkspaceSnapshot {
            root_uri: "file:///workspace".into(),
            config_source: r#"{"name":"test","packs":{"behaviorPack":"BP"}}"#.into(),
            files: files
                .iter()
                .map(|path| crate::WorkspaceFileEntry {
                    bytes: None,
                    path: (*path).into(),
                    source: "{}".into(),
                })
                .collect(),
            revision: 0,
        })
        .unwrap();
    analysis.open_document(
        "file:///workspace/BP/entities/open.json".into(),
        "json".into(),
        1,
        "{}".into(),
        false,
    );
    assert_eq!(
        analysis.closed_project_files(),
        ["BP/functions/a.mcfunction", "BP/functions/b.mcfunction"]
    );
    assert_eq!(
        analysis.project_relative_path("file:///workspace/BP/entities/open.json"),
        Some("BP/entities/open.json".into())
    );
    let job = analysis
        .prepare_project_file_diagnostics("BP/functions/a.mcfunction")
        .unwrap();
    assert_eq!(job.uri(), "file:///workspace/BP/functions/a.mcfunction");
}

mod json_editor {
    use super::*;
    use crate::Analysis;
    use lsp_types::{CompletionItem, CompletionTextEdit, TextEdit};

    fn edit(items: &[CompletionItem], label: &str) -> TextEdit {
        let item = items.iter().find(|item| item.label == label).unwrap();
        let Some(CompletionTextEdit::Edit(edit)) = &item.text_edit else {
            panic!("{item:?}")
        };
        edit.clone()
    }

    fn complete(source: &str, at: usize) -> Vec<CompletionItem> {
        let mut analysis = Analysis::try_new().unwrap();
        let uri = "file:///test.jsonc";
        analysis.open_document(uri.into(), "jsonc".into(), 1, source.into(), false);
        analysis
            .completion_items_at(uri, Position::new(0, at as u32), None, false)
            .unwrap()
            .0
    }

    #[test]
    fn schema_key_is_literal_snippet_text() {
        let item = edit(&complete("{ }", 1), "$schema");
        assert_eq!(item.new_text, r#""\$schema": ${1}"#);
    }

    #[test]
    fn embedded_schema_key_preserves_snippet_escapes() {
        let uri = "file:///workspace/BP/entities/tellraw.json";
        let source = r#"{"format_version":"1.21.0","minecraft:entity":{"description":{"identifier":"demo:tellraw"},"events":{"demo:scalar":{"queue_command":{"command":"tellraw @s {\"rawtext\":[], }"}}}}}"#;
        let mut analysis = Analysis::try_new().unwrap();
        analysis.open_document(uri.into(), "json".into(), 1, source.into(), false);
        let at = source.find(", }").unwrap() + 2;
        let (items, _) = analysis
            .completion_items_at(uri, Position::new(0, at as u32), None, false)
            .unwrap();
        assert_eq!(edit(&items, "$schema").new_text, r#"\"\$schema\": ${1}"#);
    }

    #[test]
    fn completing_a_value_keeps_the_following_comment() {
        for comment in ["//keep", "/*keep*/"] {
            let source = format!("{{\"ok\": tr {comment}\n}}");
            let at = source.find("tr").unwrap() + 2;
            let edit = edit(&complete(&source, at), "true");
            let mut result = source.clone();
            result.replace_range(
                edit.range.start.character as usize..edit.range.end.character as usize,
                &edit.new_text,
            );
            assert_eq!(result, source.replace("tr", "true"));
        }
    }

    #[test]
    fn a_key_after_a_string_is_not_a_translation_use() {
        let source = r#"{"a":"x","item.demo.name":1}"#;
        let mut analysis = Analysis::try_new().unwrap();
        let uri = "file:///test.json";
        analysis.open_document(uri.into(), "json".into(), 1, source.into(), false);
        let snapshot = analysis.document(uri).unwrap().effective_snapshot();
        assert!(
            crate::documents::translation_key_at(snapshot, source.find("demo").unwrap()).is_none()
        );
    }

    #[test]
    fn default_value_fix_preserves_delimiters() {
        for (source, expected) in [
            (r#"{"foo": }"#, r#"{"foo": null}"#),
            (r#"{"foo": ,"bar":1}"#, r#"{"foo": null,"bar":1}"#),
            ("[,1]", "[null,1]"),
            (r#"{"foo":]}"#, r#"{"foo":null}"#),
            ("[}]", "[null]"),
            ("[1, }, 2]", "[1, null, 2]"),
            (r#"{"foo":],"bar":1}"#, r#"{"foo":null,"bar":1}"#),
            (r#"{"a":[1, }, 2]}"#, r#"{"a":[1, null, 2]}"#),
            (r#"{"foo":,}"#, r#"{"foo":null}"#),
            ("[,]", "[null]"),
            ("[, /* keep */ ]", "[null /* keep */ ]"),
            ("[, /* keep */ 1]", "[null, /* keep */ 1]"),
        ] {
            let uri = "file:///test.json";
            let mut analysis = Analysis::try_new().unwrap();
            analysis.open_document(uri.into(), "json".into(), 1, source.into(), false);
            let (_, file) = analysis.findings_at(uri, None).unwrap();
            let fix = file
                .findings
                .iter()
                .flat_map(|f| &f.fixes)
                .find(|f| f.title == "Insert default value")
                .unwrap();
            let edit = &fix.edits[0];
            let mut result = source.to_owned();
            result.replace_range(edit.range.clone(), &edit.new_text);
            assert_eq!(result, expected);
        }
    }

    #[test]
    fn default_value_fix_never_consumes_the_parent_closer() {
        let uri = "file:///test.json";
        let source = r#"{"a":[1, }"#;
        let mut analysis = Analysis::try_new().unwrap();
        analysis.open_document(uri.into(), "json".into(), 1, source.into(), false);
        let (_, file) = analysis.findings_at(uri, None).unwrap();
        for fix in file.findings.iter().flat_map(|f| &f.fixes) {
            if fix.title == "Insert default value" {
                assert!(fix.edits.iter().all(|edit| edit.range.is_empty()));
            }
        }
    }

    #[test]
    fn resolve_adds_embedded_function_documentation() {
        let uri = "file:///workspace/RP/animations/offset.animation.json";
        let source = r#"{"format_version":"1.8.0","animations":{"animation.demo":{"start_delay":"math.sin(1)"}}}"#;
        let mut analysis = Analysis::try_new().unwrap();
        analysis.open_document(uri.into(), "json".into(), 1, source.into(), false);
        let position = Position::new(0, source.find("sin").unwrap() as u32);
        let crate::CompletionMenu { items, origin, .. } = analysis
            .completion_list_at(uri.into(), position, None)
            .unwrap();
        let (index, item) = items
            .into_vec()
            .into_iter()
            .enumerate()
            .find(|(_, i)| i.label == "math.sin")
            .unwrap();
        assert!(item.documentation.is_none());
        let resolved = analysis.resolve_completion_item(&origin, index, item);
        assert!(resolved.documentation.is_some());
    }

    #[test]
    fn resolving_names_preserves_the_edit_in_the_host_document() {
        let uri = "file:///workspace/BP/entities/tellraw.json";
        let mut analysis = Analysis::try_new().unwrap();
        for (marked, name) in [
            ("/* @im|port(./base.json) */ {}", "@import"),
            (
                r#"{"format_version":"1.21.0","minecraft:entity":{"description":{"identifier":"demo:tellraw"},"events":{"demo:scalar":{"queue_command":{"command":"tellraw @s {\"rawtext\":[{\"t|\"}]}"}}}}}"#,
                "text",
            ),
        ] {
            let at = Position::new(0, marked.find('|').unwrap() as u32);
            analysis.open_document(uri.into(), "json".into(), 1, marked.replace('|', ""), false);
            let menu = analysis.completion_list_at(uri.into(), at, None).unwrap();
            let (index, mut item) = menu
                .items
                .into_vec()
                .into_iter()
                .enumerate()
                .find(|(_, item)| item.label == name)
                .unwrap();
            assert!(item.documentation.is_none());
            item.data = Some(serde_json::json!({"opaque": 1}));
            let resolved = analysis.resolve_completion_item(&menu.origin, index, item.clone());
            assert_eq!(resolved.text_edit, item.text_edit);
            assert_eq!(resolved.insert_text_format, item.insert_text_format);
            assert_eq!(resolved.data, item.data);
            if name == "@import" {
                assert!(resolved.documentation.is_some());
            }
        }
    }

    #[test]
    fn oversized_animation_paths_resolve_without_retaining_the_identifier() {
        let uri = "file:///workspace/RP/animations/long.animation.json";
        let mut analysis = Analysis::try_new().unwrap();
        let mut resolve = |size: usize| {
            let source = format!(
                r#"{{"format_version":"1.8.0","animations":{{"animation.{}":{{  }}}}}}"#,
                "a".repeat(size)
            );
            let position = Position::new(0, source.find("  ").unwrap() as u32 + 1);
            analysis.open_document(uri.into(), "json".into(), 1, source, false);
            let menu = analysis
                .completion_list_at(uri.into(), position, None)
                .unwrap();
            let crate::completion::Resolve::Schema { path, .. } = &menu.origin.resolve else {
                panic!("expected an animation menu")
            };
            assert_eq!(path.is_none(), size > 8192);
            let (index, mut item) = menu
                .items
                .into_vec()
                .into_iter()
                .enumerate()
                .find(|(_, item)| item.label == "loop")
                .unwrap();
            // This catalog entry has a title and no prose. Require resolve
            // to recover the title even when the path had to be reconstructed.
            item.detail = None;
            analysis
                .resolve_completion_item(&menu.origin, index, item)
                .detail
        };
        let normal = resolve(8);
        assert_eq!(normal.as_deref(), Some("Loop"));
        assert_eq!(resolve(64 * 1024), normal);
    }

    fn variant_completions(marked: &str) -> Vec<CompletionItem> {
        let mut analysis = Analysis::try_new().unwrap();
        let manifest = r#"{"id":"demo","name":"Demo","version":"1","contributes":{"transformers":[{
            "name":"variant","path":"variant.js","formats":["json"],
            "optionsSchema":{"type":"object","properties":{
                "mode":{"enum":["merge","replace"]},"active":{"type":"boolean","const":true},
                "disabled":{"type":"boolean","enum":[false]}
            }}
        }]}}"#;
        analysis.transformers = crate::transformer::load_transformers_from_sources([(
            "salp/extensions/demo/manifest.json",
            manifest,
        )])
        .into();
        let source = marked.replace('|', "");
        crate::transformer::completions(
            &source.as_str().into(),
            marked.find('|').unwrap(),
            &analysis,
            &LineIndex::new(&source),
            false,
            None,
        )
        .unwrap()
    }

    #[test]
    fn option_key_edits_keep_existing_assignments() {
        for (marked, name) in [
            ("/* @variant<mo|de=merge>() */", "mode"),
            ("/* @import<ar|ray=concat>(base) */", "array"),
        ] {
            let edit = edit(&variant_completions(marked), name);
            let source = marked.replace('|', "");
            let mut result = source.clone();
            result.replace_range(
                edit.range.start.character as usize..edit.range.end.character as usize,
                &edit.new_text,
            );
            assert_eq!(result, source);
        }
    }

    #[test]
    fn completing_a_directive_keeps_its_authored_arguments() {
        for marked in [
            "/* @import|(./base.json) */",
            "/* @import|<array=concat>(./base.json) */",
            "/* @im|port (./base.json) */",
        ] {
            let edit = edit(&variant_completions(marked), "@import");
            assert_eq!(edit.new_text, "@import");
        }
        let edit = edit(&variant_completions("/* @im| */"), "@import");
        assert!(edit.new_text.contains("./base.json"));
    }

    #[test]
    fn built_in_options_replace_only_the_current_token() {
        for (marked, name) in [
            ("/* @import<array=con|cat>(./base.json) */", "concat"),
            (r#"/* @import<array="con|cat ">(./base.json) */"#, "concat"),
            (r#"/* @import<"arr|ay "=concat>(./base.json) */"#, "array"),
            (r#"/* @import<array="con|>(./base.json) */"#, "concat"),
        ] {
            assert_eq!(
                accept_option(marked, name),
                "/* @import<array=concat>(./base.json) */",
                "{marked}"
            );
        }
    }

    #[test]
    fn unfinished_options_keep_what_follows() {
        for (marked, name, expected) in [
            (
                r#"/* @import<"arr|ay=concat>(./base.json) */"#,
                "array",
                "/* @import<array=concat>(./base.json) */",
            ),
            // The quote of the argument closes the one before the caret.
            (
                r#"/* @import<"arr|ay=concat>("./base.json") */"#,
                "array",
                r#"/* @import<array=concat>("./base.json") */"#,
            ),
            (
                r#"/* @import<array="con|cat>("./base.json") */"#,
                "concat",
                r#"/* @import<array=concat>("./base.json") */"#,
            ),
            (
                r#"/* @import<array="con| */"#,
                "concat",
                "/* @import<array=concat */",
            ),
            (
                "/* @import<arr|(./base.json) */",
                "array",
                "/* @import<array=(./base.json) */",
            ),
            (
                "/* @import<array=|(./base.json) */",
                "concat",
                "/* @import<array=concat(./base.json) */",
            ),
            (
                r#"/* @import<array=con|("./my base.json") */"#,
                "concat",
                r#"/* @import<array=concat("./my base.json") */"#,
            ),
            (
                "/* @import<array=con|@omit */",
                "concat",
                "/* @import<array=concat@omit */",
            ),
            (
                r#"/* @variant<"mo|de=merge>(./base.json) */"#,
                "mode",
                "/* @variant<mode=merge>(./base.json) */",
            ),
        ] {
            assert_eq!(accept_option(marked, name), expected, "{marked}");
        }
    }

    fn accept_option(marked: &str, name: &str) -> String {
        let edit = edit(&variant_completions(marked), name);
        let mut result = marked.replace('|', "");
        result.replace_range(
            edit.range.start.character as usize..edit.range.end.character as usize,
            &edit.new_text,
        );
        result
    }

    #[test]
    fn boolean_choices_respect_const_and_enum() {
        for (name, expected) in [("active", "true"), ("disabled", "false")] {
            let items = variant_completions(&format!("/* @variant<{name}=|>() */"));
            assert_eq!(
                items.iter().map(|i| i.label.as_str()).collect::<Vec<_>>(),
                [expected]
            );
        }
    }
}
