//! Host-neutral source formatting shared by editors and command-line tools.

pub(crate) mod embedded;
mod order;

#[derive(Debug, thiserror::Error, miette::Diagnostic)]
pub enum FormatError {
    #[error(transparent)]
    #[diagnostic(transparent)]
    Json(#[from] salp_json::JsonParseError),
    #[error(transparent)]
    #[diagnostic(transparent)]
    Script(Box<salp_typescript::ScriptFormatError>),
}

pub(crate) fn format_script(
    path: &str,
    source: &str,
    tab_size: usize,
    insert_spaces: bool,
) -> Result<String, FormatError> {
    // Let Oxfmt wrap calls based on the final lengths of their string arguments.
    let text = embedded::script(path, source);
    salp_typescript::format_script(path, &text, tab_size, insert_spaces).map_err(|error| {
        // Embedded edits can change byte offsets and collapse line continuations.
        // Report errors against the original buffer, never the temporary text.
        if matches!(text, std::borrow::Cow::Owned(_)) {
            if let Err(original) =
                salp_typescript::format_script(path, source, tab_size, insert_spaces)
            {
                return FormatError::Script(original);
            }
        }
        FormatError::Script(error)
    })
}

/// Format a supported source without creating a project or language server.
/// JSON comments and command semantics are preserved by the
/// same formatters used for document formatting in [`crate::Analysis`].
/// Unsupported file extensions return `Ok(None)`. Invalid scripts and JSONC return
/// parse errors. JSONC accepts comments and trailing commas.
pub fn format_source(
    path: &str,
    source: &str,
    indent: salp_json::Indent,
) -> Result<Option<String>, FormatError> {
    let (tab_size, insert_spaces) = (indent.tab_size(), indent.insert_spaces());
    let formatted = match camino::Utf8Path::new(path).extension() {
        Some("json" | "jsonc" | "material") => {
            let (document, tokens) = salp_json::JsonDocument::parse_with_tokens(source);
            if !document.is_tolerant() {
                return Err(salp_json::JsonParseError::from_document(&document, None)
                    .expect("a non-tolerant document has an error")
                    .into());
            }
            Some(format_json(
                &document,
                tokens.into(),
                salp_bedrock_catalog::BedrockCatalog::formatting_languages(
                    path,
                    document.root(),
                    None,
                ),
                tab_size,
                insert_spaces,
            ))
        }
        Some("mcfunction") => Some(salp_mcfunction::format_document(source)),
        _ if salp_typescript::is_script(path) => {
            Some(format_script(path, source, tab_size, insert_spaces)?)
        }
        _ => None,
    };
    Ok(formatted)
}

pub(crate) fn format_json(
    document: &salp_json::JsonDocument,
    tokens: std::borrow::Cow<'_, [salp_json::JsonSourceToken]>,
    rules: Option<salp_bedrock_catalog::EmbeddedLanguages>,
    tab_size: usize,
    insert_spaces: bool,
) -> String {
    let tokens = order::ordered(document, tokens);
    if let Some(rules) = rules {
        let strings = embedded::Strings::collect(document, &rules, 0..usize::MAX);
        if !strings.is_empty() {
            return salp_json::format_jsonc_with_strings(
                document,
                &tokens,
                tab_size,
                insert_spaces,
                |offset| strings.get(offset),
            );
        }
    }
    salp_json::format_jsonc_with_strings(document, &tokens, tab_size, insert_spaces, |_| None)
}

#[cfg(test)]
mod tests {
    use super::format_source;
    use salp_json::Indent;

    fn value(source: &str) -> serde_json::Value {
        salp_json::JsonDocument::parse_tolerant(source, None)
            .unwrap()
            .root_value()
            .unwrap()
    }

    #[test]
    fn preserves_comments_and_is_idempotent_without_bedrock_data() {
        for (path, source) in [
            ("entity.jsonc", "{\n// Keep me\n\"value\":{\"nested\":1}}"),
            ("main.mcfunction", "  say hello   \r\n\n"),
        ] {
            let formatted = format_source(path, source, Indent::Tab).unwrap().unwrap();
            assert_eq!(
                format_source(path, &formatted, Indent::Tab)
                    .unwrap()
                    .unwrap(),
                formatted
            );
            if path.ends_with("jsonc") {
                assert!(formatted.contains("// Keep me"));
                assert_eq!(value(&formatted), value(source));
            }
        }
        assert!(format_source("image.png", "", Indent::Tab)
            .unwrap()
            .is_none());
        assert!(format_source("json", "", Indent::Tab).unwrap().is_none());
    }
    #[test]
    fn formatting_from_the_validating_parse_matches_a_fresh_scan() {
        for source in [
            "{\"a\":[1,2,{\"b\":null}],\"c\":\"x\\u0041\\\"y\"}",
            "\u{feff}{ /* lead */ \"k\" : true // tail\n}",
            "[\n\n1 ,\n// between\n2]",
            "{\"trailing\": 1,}",
            "{\"deep\":{\"er\":{\"est\":[[],{}]}}}",
        ] {
            assert_eq!(
                format_source("a.json", source, Indent::Spaces(2))
                    .unwrap()
                    .unwrap(),
                salp_json::format_jsonc(source, 2, true),
                "{source:?}"
            );
        }
    }

    #[test]
    fn invalid_unicode_is_an_error_and_legacy_jsonc_is_supported() {
        assert!(format_source("source.jsonc", "{😀:1}", Indent::Tab).is_err());
        let source = "// Keep me\n{\"value\":1,}";
        let formatted = format_source("source.jsonc", source, Indent::Tab)
            .unwrap()
            .unwrap();
        assert!(formatted.contains("// Keep me"));
        assert_eq!(value(&formatted), value(source));
    }

    #[test]
    fn scripts_use_their_extension_and_configured_indentation() {
        for (path, source) in [
            ("demo.mjs", "export function f(){return 1}"),
            ("demo.cjs", "function f(){return 1}"),
            ("demo.jsx", "function f(){return <div/>}"),
            ("demo.tsx", "function f(): JSX.Element{return <div/>}"),
            ("demo.mts", "export function f():number{return 1}"),
            ("demo.cts", "function f():number{return 1}"),
        ] {
            let pretty = format_source(path, source, Indent::Spaces(3))
                .unwrap()
                .unwrap();
            assert!(pretty.contains("\n   return "), "{path}: {pretty}");
            assert_eq!(
                format_source(path, &pretty, Indent::Spaces(3))
                    .unwrap()
                    .unwrap(),
                pretty
            );
        }
    }

    #[test]
    fn documents_follow_the_project_indentation_over_the_editors() {
        let mut analysis = crate::Analysis::try_new().unwrap();
        let config = |salp: &str| format!(r#"{{"name":"a","packs":{{}},"salp":{salp}}}"#);
        analysis
            .install_project(crate::WorkspaceSnapshot {
                root_uri: "file:///p".into(),
                config_source: config("{}"),
                files: Vec::new(),
                revision: 0,
            })
            .unwrap();
        let source = r#"{"a":{"b":{}}}"#;
        for uri in ["file:///p/a.json", "file:///other/a.json"] {
            analysis.open_document(uri.into(), "json".into(), 1, source.into(), false);
        }
        let format = |analysis: &crate::Analysis, uri: &str| {
            let params = serde_json::from_value(serde_json::json!({
                "textDocument": { "uri": uri },
                "options": { "tabSize": 3, "insertSpaces": true }
            }));
            analysis.format_document(params.unwrap())[0]
                .new_text
                .clone()
        };
        let expected = |indent| format_source("a.json", source, indent).unwrap().unwrap();
        assert_eq!(format(&analysis, "file:///p/a.json"), expected(Indent::Tab));
        assert_eq!(
            format(&analysis, "file:///other/a.json"),
            expected(Indent::Spaces(3))
        );
        analysis.apply_workspace_file_change(
            "config.json",
            Some(&config(r#"{"format":{"indent":2}}"#)),
            None,
        );
        assert_eq!(
            format(&analysis, "file:///p/a.json"),
            expected(Indent::Spaces(2))
        );
    }

    fn apply_range(source: &str, start: (u32, u32), end: (u32, u32), json: bool) -> String {
        use lsp_types::{Position, Range};
        let index = crate::LineIndex::new(source);
        let tokens = json.then(|| salp_json::JsonSource::scan(source).tokens);
        let formatted = if json {
            salp_json::format_jsonc(source, 4, false)
        } else {
            salp_mcfunction::format_document(source)
        };
        let range = Range::new(Position::new(start.0, start.1), Position::new(end.0, end.1));
        let mut result = source.to_owned();
        if let Some(edits) = crate::json_document::range_format_edit_with_index(
            source,
            &formatted,
            range,
            &index,
            tokens.as_deref(),
            None,
        ) {
            for edit in edits {
                result.replace_range(
                    index.offset(source.len(), edit.range.start)
                        ..index.offset(source.len(), edit.range.end),
                    &edit.new_text,
                );
            }
        }
        result
    }

    #[test]
    fn editor_ranges_preserve_joined_and_split_lines() {
        let nested = "{ \"a\": 1, \"b\": { \"c\": 1,\n\"d\": 2 } }\n";
        for (source, start, end) in [
            ("{\n\"a\": 1,\n\"b\": 2\n}\n", (1, 0), (2, 0)),
            (nested, (1, 0), (1, 8)),
            (nested, (0, 0), (0, 5)),
            (
                "{ \"a\": [ { \"x\": 1 }, { \"y\": 2 } ],\n\"b\": 2\n}\n",
                (0, 0),
                (1, 0),
            ),
        ] {
            let result = apply_range(source, start, end, true);
            assert_ne!(result, source);
            assert_eq!(value(&result), value(source));
            assert!(!result.contains("],\"b\""));
        }
    }

    #[test]
    fn editor_ranges_keep_command_boundaries() {
        assert_eq!(
            apply_range("say 🐈  \r\nsay next  \r\n", (0, 0), (1, 0), false),
            "say 🐈\r\nsay next  \r\n"
        );
    }

    #[test]
    fn editor_skips_unclosed_tokens() {
        let mut analysis = crate::Analysis::try_new().unwrap();
        let uri = "file:///a.json";
        let request = serde_json::json!({"textDocument":{"uri": uri},"options":{"tabSize":4,"insertSpaces":false}});
        for (source, skip) in [
            ("{\n\"a\": \"x,\n\"b\": 1\n}\n", true),
            ("{\"a\":\"eof", true),
            ("{\"a\":1,", false),
        ] {
            analysis.open_document(uri.into(), "json".into(), 1, source.into(), false);
            assert_eq!(
                analysis
                    .format_document(serde_json::from_value(request.clone()).unwrap())
                    .is_empty(),
                skip
            );
        }
        for bad in ["\"x,", "/* open", "/*/", "\"escaped\\\""] {
            let source = format!("{{\n\"a\":1,\n\"b\": {bad}\n\"c\":2\n}}\n");
            analysis.open_document(uri.into(), "json".into(), 1, source, false);
            let mut params = request.clone();
            assert!(analysis
                .format_document(serde_json::from_value(params.clone()).unwrap())
                .is_empty());
            for (start, end) in [(1, 2), (1, 3), (2, 3), (3, 4)] {
                params["range"] = serde_json::json!({"start":{"line":start,"character":0},"end":{"line":end,"character":0}});
                let edits = analysis.format_range(serde_json::from_value(params.clone()).unwrap());
                assert_eq!(edits.is_empty(), end > 2, "{bad} {start}..{end}");
                if end == 2 {
                    assert_eq!(edits[0].new_text, "\t\"a\": 1,");
                }
            }
        }
    }
    #[test]
    fn editor_ranges_preserve_values_and_comments_at_every_boundary() {
        fn comments(source: &str) -> Vec<&str> {
            salp_json::JsonSource::scan(source)
                .tokens
                .into_iter()
                .filter(|t| t.kind == salp_json::JsonSourceTokenKind::Comment)
                .map(|t| &source[t.range])
                .collect()
        }
        for newline in ["\n", "\r\n"] {
            for gap in [" ", newline] {
                for comment in ["", "// α\n", "/* a\n🐈 */"] {
                    for item in ["1", "[true,null]", "{\"x\":\"é\"}"] {
                        let comment = comment.replace('\n', newline);
                        let source = format!(
                            "{{{gap}\"a\":{item},{gap}{comment}\"b\":2{newline}}}{newline}"
                        );
                        let index = crate::LineIndex::new(&source);
                        let positions: Vec<_> = (0..=source.len())
                            .filter(|&offset| {
                                source.is_char_boundary(offset) && !source[..offset].ends_with('\r')
                            })
                            .map(|offset| {
                                let p = index.position(&source, offset);
                                (p.line, p.character)
                            })
                            .collect();
                        let expected = value(&source);
                        let original_comments = comments(&source);
                        for (i, &start) in positions.iter().enumerate() {
                            for &end in &positions[i..] {
                                let result = apply_range(&source, start, end, true);
                                assert_eq!(
                                    value(&result),
                                    expected,
                                    "{source:?} {start:?}..{end:?}"
                                );
                                assert_eq!(comments(&result), original_comments);
                            }
                        }
                    }
                }
            }
        }
    }
}
