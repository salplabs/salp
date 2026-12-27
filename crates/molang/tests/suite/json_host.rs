use salp_molang::{
    pointer_matches, scan_jsonc_strings, validate_jsonc_molang, MolangLanguageService, MolangSource,
};

#[test]
fn pointer_patterns_match_one_segment() {
    assert!(pointer_matches(
        "/animation/*/expression",
        "/animation/run/expression"
    ));
    assert!(!pointer_matches(
        "/animation/*/expression",
        "/animation/run/extra/expression"
    ));
    assert!(pointer_matches("/items/*", "/items/0"));
    assert!(pointer_matches("/a~1b", "/a~1b"));
}

#[test]
fn language_service_supports_embedded_jsonc_documents() {
    let source = r#"{ "expression": "math." }"#;
    let patterns = vec!["/expression".to_owned()];
    let service = MolangLanguageService::default();
    let diagnostics = service.document_diagnostics(MolangSource::Jsonc {
        source,
        pointer_patterns: &patterns,
    });
    assert!(!diagnostics.is_empty());
    let completions = service.document_completions(
        MolangSource::Jsonc {
            source,
            pointer_patterns: &patterns,
        },
        lsp_types::Position::new(0, 22),
    );
    assert!(!completions.is_empty());
}

#[test]
fn scans_jsonc_strings_and_decodes_escapes() {
    let source = r#"{
      // comment
      "animations": { "run": { "expression": "1 + \n2" } },
      "ignored": "not molang"
    }"#;
    let found = scan_jsonc_strings(source, &["/animations/*/expression".to_owned()]);
    assert_eq!(found.len(), 1);
    assert_eq!(
        found[0].path.as_pointer(),
        Some("/animations/run/expression")
    );
    assert_eq!(found[0].decoded, "1 + \n2");
    assert_eq!(found[0].source_span.start, source.find("\"1 +").unwrap());
}

#[test]
fn embedded_diagnostics_label_the_original_file() {
    let source = r#"{ "animation": { "expression": "1 + @" } }"#;
    let diagnostics = validate_jsonc_molang(
        source,
        "BP/animations.jsonc",
        &["/animation/expression".to_owned()],
    );
    assert!(!diagnostics.is_empty());
    assert_eq!(diagnostics[0].source_code.name(), "BP/animations.jsonc");
    let rendered = format!("{:?}", diagnostics[0].span);
    assert!(!rendered.is_empty());
}

#[test]
fn embedded_lsp_diagnostics_include_builtin_validation() {
    let source = r#"{ "animation": { "expression": "math.sin('angle')" } }"#;
    let patterns = vec!["/animation/expression".to_owned()];
    let diagnostics = MolangLanguageService::default().document_diagnostics(MolangSource::Jsonc {
        source,
        pointer_patterns: &patterns,
    });
    assert!(diagnostics.iter().any(|diagnostic| {
        diagnostic.code.as_ref()
            == Some(&lsp_types::NumberOrString::String(
                "salp::molang::embedded::argument_type".into(),
            ))
    }));
}

#[test]
fn embedded_service_maps_hover_signature_and_semantic_tokens() {
    let source = r#"{
  "expression": "math.sin(1)"
}"#;
    let patterns = vec!["/expression".to_owned()];
    let document = MolangSource::Jsonc {
        source,
        pointer_patterns: &patterns,
    };
    let service = MolangLanguageService::default();
    let expression = source.find("math.sin").unwrap();
    let position = |offset: usize| {
        let before = &source[..offset];
        let line = before.bytes().filter(|byte| *byte == b'\n').count() as u32;
        let start = before.rfind('\n').map_or(0, |index| index + 1);
        lsp_types::Position::new(
            line,
            source[start..offset]
                .chars()
                .map(|character| character.len_utf16() as u32)
                .sum(),
        )
    };
    assert!(service
        .document_hover(document, position(expression + 2))
        .is_some());
    assert!(service
        .document_signature_help(document, position(expression + "math.sin(".len()))
        .is_some());
    assert!(!service.document_semantic_tokens(document).data.is_empty());
}

fn completion_labels(source: &str) -> Vec<(String, Option<String>)> {
    let position = lsp_types::Position {
        line: 0,
        character: source.len() as u32,
    };
    MolangLanguageService::default()
        .completions(source, position)
        .into_iter()
        .map(|item| (item.label, item.insert_text))
        .collect()
}

#[test]
fn short_namespaces_complete_like_long_namespaces() {
    let short = completion_labels("1 + q.");
    let long = completion_labels("1 + query.");
    assert!(short.len() > 100, "q. offers the query catalog");
    assert_eq!(short, long);
    let anim = completion_labels("q.anim_t");
    assert_eq!(
        anim.first(),
        Some(&("query.anim_time".to_owned(), Some("anim_time".to_owned())))
    );
}

#[test]
fn completion_never_echoes_the_partial_path() {
    for source in ["q.", "v.", "math.ra", "variable.fo"] {
        let labels = completion_labels(source);
        let partial = source.to_owned();
        assert!(
            labels.iter().all(|(label, _)| *label != partial),
            "{source} echoed itself: {labels:?}"
        );
    }
    // Paths already written elsewhere in the expression are still offered.
    let labels = completion_labels("v.speed * 2 + v.sp");
    assert!(labels.iter().any(|(label, _)| label == "v.speed"));
}

#[test]
fn comments_after_scalars_do_not_hide_later_expressions() {
    for comment in ["/* , */", "/* } */", "// ] ,\n"] {
        let source = format!(r#"{{"n":1 {comment}, "expr":"v.x"}}"#);
        let entries = scan_jsonc_strings(&source, &["/expr".to_owned()]);
        assert_eq!(entries.len(), 1, "{source}");
        assert_eq!(entries[0].decoded, "v.x");
    }
}

#[test]
fn unfinished_slash_after_scalar_keeps_scanning() {
    let source = r#"{"n":1 /, "expr":"v.x"}"#;
    let entries = scan_jsonc_strings(source, &["/expr".to_owned()]);
    assert_eq!(entries.len(), 1);
    assert_eq!(entries[0].decoded, "v.x");
}
