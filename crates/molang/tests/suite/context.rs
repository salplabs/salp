use lsp_types::CompletionTextEdit;
use salp_molang::{
    definitions, parse, scan_jsonc_strings, MolangContext, MolangLanguageService,
    ParsedEmbeddedMolang,
};

fn embedded(expression: &str) -> (String, ParsedEmbeddedMolang) {
    let source = serde_json::json!({"expression": expression}).to_string();
    let embedded = scan_jsonc_strings(&source, &["/expression".into()]).remove(0);
    let parsed = parse(&embedded.decoded);
    (
        source,
        ParsedEmbeddedMolang {
            embedded,
            parsed: parsed.into(),
            context: Default::default(),
        },
    )
}

fn apply_completion(
    entry: &ParsedEmbeddedMolang,
    argument: salp_molang::MolangArgumentCompletion,
    source: &mut String,
    candidate: &str,
) -> salp_molang::EmbeddedMolang {
    let lines = salp_text::LineIndex::new(source);
    let items = argument.embedded_items([candidate.into()], entry, source, &lines);
    let CompletionTextEdit::Edit(edit) = items[0].text_edit.as_ref().unwrap() else {
        panic!()
    };
    let start = lines.offset(source.len(), edit.range.start);
    let end = lines.offset(source.len(), edit.range.end);
    source.replace_range(start..end, &edit.new_text);
    scan_jsonc_strings(source, &["/expression".into()]).remove(0)
}

#[test]
fn query_policy_filters_aliases_document_paths_and_reports_disallowed_calls() {
    let (_, mut entry) = embedded("q.is_alive + query.any_tag('a'); q.");
    std::sync::Arc::make_mut(&mut entry.context).queries.allow =
        Some(["query.any_tag".into(), "query.all_tags".into()].into());
    let service = MolangLanguageService::default();
    let offset = entry.embedded.decoded_byte_spans.last().unwrap().end;
    let items = service.embedded_completions_parsed_at_offset(&entry, offset, false);
    assert!(
        items
            .iter()
            .any(|item| item.label == "any_tag" || item.label == "query.any_tag"),
        "{items:?}"
    );
    assert!(
        !items.iter().any(|item| item.label.contains("is_alive")),
        "{items:?}"
    );
    let diagnostics = service.embedded_findings_parsed(&entry);
    assert!(
        diagnostics.iter().any(|finding| finding.code.as_deref()
            == Some("salp::molang::embedded::query_context")
            && finding.message.contains("is_alive")),
        "{diagnostics:?}"
    );
    std::sync::Arc::make_mut(&mut entry.context).queries.allow = Some(["*".into()].into());
    std::sync::Arc::make_mut(&mut entry.context)
        .queries
        .deny
        .insert("query.is_alive".into());
    assert!(!definitions::query_allowed(
        "query.is_alive",
        &entry.context
    ));
    std::sync::Arc::make_mut(&mut entry.context)
        .queries
        .deny
        .insert("*".into());
    assert!(!definitions::query_allowed("query.any_tag", &entry.context));
}

#[test]
fn query_environment_requirements_preserve_unknown_context() {
    let mut context = MolangContext::default();
    assert!(definitions::query_allowed("query.state_time", &context));
    context.capabilities = Some(["actor".into(), "server".into()].into());
    assert!(!definitions::query_allowed("query.state_time", &context));
    assert!(!definitions::query_allowed(
        "query.client_memory_tier",
        &context
    ));
    context
        .capabilities
        .as_mut()
        .unwrap()
        .insert("animation-controller".into());
    assert!(definitions::query_allowed("query.state_time", &context));
}

#[test]
fn semantic_arguments_cover_incomplete_variadic_and_nested_calls() {
    let service = MolangLanguageService::default();
    for (expression, role) in [
        ("q.any_tag('", "tag"),
        ("Q.ANY_TAG('first, tag', '", "tag"),
        ("q.any_tag('first', 'second', ", "tag"),
        ("q.block_has_any_tag(math.sin(1), 2, 3, '", "blockTag"),
        (
            "q.equipped_item_any_tag('slot.weapon.mainhand', '",
            "itemTag",
        ),
        ("q.block_state('", "blockState"),
        ("q.property('", "entityProperty"),
        ("q.bone_orientation_trs('", "bone"),
        ("q.is_item_name_any('slot.hotbar', 0, '", "itemIdentifier"),
    ] {
        let (_, entry) = embedded(expression);
        let offset = entry.embedded.decoded_byte_spans.last().unwrap().end;
        let argument = service
            .embedded_argument_at_offset(&entry, offset)
            .unwrap_or_else(|| panic!("{expression}"));
        assert_eq!(argument.source, role, "{expression}");
    }
    for expression in [
        "q.any_tag(1 + ",
        "q.any_tag(math.sin(",
        "q.block_has_any_tag(1, ",
        "q.any_tag('done'); ",
    ] {
        let (_, entry) = embedded(expression);
        let offset = entry.embedded.decoded_byte_spans.last().unwrap().end;
        assert!(
            service
                .embedded_argument_at_offset(&entry, offset)
                .is_none(),
            "{expression}"
        );
    }
}

#[test]
fn argument_edits_preserve_unicode_host_escapes_and_existing_quotes() {
    let service = MolangLanguageService::default();
    for expression in ["q.any_tag('')", "q.any_tag()"] {
        let (mut source, _) = embedded(expression);
        source = format!("// 😀\r\n{}", source.replace("any_tag", "any_\\u0074ag"));
        let host = scan_jsonc_strings(&source, &["/expression".into()]).remove(0);
        let entry = ParsedEmbeddedMolang {
            parsed: parse(&host.decoded).into(),
            embedded: host,
            context: Default::default(),
        };
        let decoded = if expression.contains("''") {
            expression.find("''").unwrap() + 1
        } else {
            expression.find(')').unwrap()
        };
        let offset = entry
            .embedded
            .decoded_byte_spans
            .get(decoded)
            .unwrap()
            .start;
        let argument = service.embedded_argument_at_offset(&entry, offset).unwrap();
        let updated = apply_completion(&entry, argument, &mut source, "demo:quote'and\\slash😀");
        assert_eq!(updated.decoded, "q.any_tag('demo:quote\\'and\\\\slash😀')");
        assert!(!parse(&updated.decoded).has_errors());
    }
}

#[test]
fn contextual_signature_roles_and_requirements_are_valid() {
    let signatures = definitions::signatures();
    assert!(signatures.len() > 350);
    for signature in signatures {
        for parameter in &signature.parameters {
            if parameter.kind == definitions::ValueKind::String {
                assert!(
                    parameter.source.is_some(),
                    "{}: {}",
                    signature.name,
                    parameter.name
                );
            }
        }
        for capability in &signature.requires {
            assert!(
                [
                    "actor",
                    "block",
                    "client",
                    "server",
                    "tag-predicate",
                    "animation-controller",
                    "worldgen",
                    "particle",
                    "property-default"
                ]
                .contains(&capability.as_str()),
                "{}: {capability}",
                signature.name
            );
        }
    }
}

#[test]
fn unfinished_argument_completion_closes_the_string_without_adding_a_second_opening_quote() {
    let (mut source, entry) = embedded("q.any_tag('");
    let service = MolangLanguageService::default();
    let offset = entry.embedded.decoded_byte_spans.last().unwrap().end;
    let argument = service.embedded_argument_at_offset(&entry, offset).unwrap();
    let updated = apply_completion(&entry, argument, &mut source, "demo:tag");
    assert_eq!(updated.decoded, "q.any_tag('demo:tag'");
}

#[test]
fn argument_discovery_stays_inside_the_current_call_and_argument() {
    let service = MolangLanguageService::default();
    for expression in [
        "q.block_has_any_tag(math.clamp(1, 2, 3), array.a[math.min(0, 1)], {v.x = 0; return 1;}, '",
        "q.any_tag(q.any_tag('inner'), '",
        "q.any_tag('commas, (and) [brackets]', \n '",
        "q.any_tag(1, \n ",
        "q.any_tag('first', 'second', '",
    ] {
        let expression = format!("{}{}", "v.x = math.sin(1); ".repeat(1024), expression);
        let (_, entry) = embedded(&expression);
        let argument = service.embedded_argument_at_offset(&entry, entry.embedded.source_span.end);
        assert!(
            argument.is_some(),
            "{}: {argument:?}",
            &expression[expression.len().saturating_sub(100)..]
        );
    }
    for expression in [
        "q.any_tag('closed'",
        "q.any_tag('closed', 1 + '",
        "q.any_tag(array.a['",
        "q.any_tag(( '",
        "q.any_tag('closed'); '",
        "q.any_tag(math.sin('",
        "q.any_tag(1], '",
    ] {
        let (_, entry) = embedded(expression);
        assert!(
            service
                .embedded_argument_at_offset(&entry, entry.embedded.source_span.end)
                .is_none(),
            "{expression}"
        );
    }
    let expression = "q.any_tag('prefix_suffix')";
    let (_, entry) = embedded(expression);
    let decoded = expression.find("_suffix").unwrap();
    let offset = entry
        .embedded
        .decoded_byte_spans
        .get(decoded)
        .unwrap()
        .start;
    let argument = service.embedded_argument_at_offset(&entry, offset).unwrap();
    assert_eq!(argument.prefix, "prefix");
    assert_eq!(&expression[argument.range], "prefix_suffix");
}

#[test]
fn context_findings_report_each_bare_or_called_query_once_at_its_path() {
    let expression = "q.is_alive + Q.IS_ALIVE() + q.any_tag('allowed') + q.not_a_query()";
    let (_, mut entry) = embedded(expression);
    std::sync::Arc::make_mut(&mut entry.context).queries.allow =
        Some(["query.any_tag".into()].into());
    let service = MolangLanguageService::default();
    let findings = service.embedded_findings_parsed(&entry);
    let context = findings
        .iter()
        .filter(|finding| finding.code.as_deref() == Some("salp::molang::embedded::query_context"))
        .collect::<Vec<_>>();
    assert_eq!(context.len(), 2, "{findings:?}");
    let expected = ["q.is_alive", "Q.IS_ALIVE"].map(|path| {
        let start = expression.find(path).unwrap();
        entry.embedded.source_span_for(start..start + path.len())
    });
    assert_eq!(
        context
            .iter()
            .map(|finding| finding.range.clone())
            .collect::<Vec<_>>(),
        expected
    );
    assert!(findings
        .iter()
        .any(|finding| finding.code.as_deref() == Some("salp::molang::embedded::unknown_query")));
}

#[test]
fn logical_arrays_preserve_script_structure_and_host_boundaries() {
    let source = r#"{"scripts":["v.ready ? {", "v.x = q.property('demo:mode');", "};"],"other":["q.is_alive"]}"#;
    let entries = salp_molang::EmbeddedMolang::join_arrays(scan_jsonc_strings(
        source,
        &["/scripts/*".into(), "/other/*".into()],
    ));
    assert_eq!(entries.len(), 2);
    let script = &entries[0];
    assert_eq!(script.source_parts.len(), 3);
    let entry = ParsedEmbeddedMolang {
        parsed: parse(&script.decoded).into(),
        embedded: script.clone(),
        context: Default::default(),
    };
    assert!(
        !entry.parsed.has_errors(),
        "{:?}",
        entry.parsed.expression.issues()
    );
    let gap = source.find(", ").unwrap();
    assert!(!script.contains_host_offset(gap));
    assert!(script.edit_span_for(0..script.decoded.len()).is_none());
    for range in script.source_ranges_for(0..script.decoded.len()) {
        assert!(!source[range].contains('"'));
    }
    let service = MolangLanguageService::default();
    let offset = source.find("demo:mode").unwrap() + 4;
    let argument = service.embedded_argument_at_offset(&entry, offset).unwrap();
    assert_eq!(argument.source, "entityProperty");
    let hover =
        service.embedded_hover_parsed_at_offset(&entry, source.find("q.property").unwrap() + 4);
    assert!(hover.is_some());
}

#[test]
fn dependent_arguments_comparisons_and_redirected_subjects_are_retained() {
    let service = MolangLanguageService::default();
    for (expression, role, arguments, redirected, comparison) in [
        (
            "q.is_pack_setting_selected('quality', '",
            "packSettingOption",
            vec![Some("quality".to_owned())],
            false,
            false,
        ),
        (
            "q.is_pack_setting_selected(q.property('demo:mode'), '",
            "packSettingOption",
            vec![None],
            false,
            false,
        ),
        (
            "q.property('demo:mode') == '",
            "entityProperty",
            vec![Some("demo:mode".to_owned())],
            false,
            true,
        ),
        (
            "q.owner -> q.property('",
            "entityProperty",
            vec![],
            true,
            false,
        ),
    ] {
        let (_, entry) = embedded(expression);
        let offset = entry.embedded.decoded_byte_spans.last().unwrap().end;
        let argument = service.embedded_argument_at_offset(&entry, offset).unwrap();
        assert_eq!(argument.source, role);
        assert_eq!(argument.arguments, arguments);
        assert_eq!(argument.redirected, redirected);
        assert_eq!(argument.comparison, comparison);
    }
}

#[test]
fn removed_queries_follow_the_first_unavailable_engine_version() {
    for name in ["query.block_property", "query.has_block_property"] {
        assert!(definitions::query_signature(name, Some("1.20.30")).is_some());
        assert!(definitions::query_signature(name, Some("1.20.40")).is_none());
        assert!(definitions::query_signature(name, Some("1.26.50")).is_none());
    }
    assert!(definitions::query_signature("query.block_state", Some("1.20.40")).is_some());
}

#[test]
fn arrow_keeps_a_distinct_subject_and_never_executes_on_the_host_actor() {
    let expression = "q.owner -> q.property('demo:mode')";
    let parsed = parse(expression);
    assert!(!parsed.has_errors());
    assert!(matches!(
        parsed.expression.root().kind(),
        salp_molang::MolangKind::Redirect { .. }
    ));
    assert!(parsed.expression.to_string().contains("->"));
    // Previews emit a redirect instruction whose right side runs on the subject.
    let preview = |source| -> serde_json::Value {
        serde_json::from_str(&salp_molang::program::compile_preview(source).unwrap()).unwrap()
    };
    assert_eq!(preview(expression)["node"][0], 20);
    // A bare redirected path is not one path on the host either.
    let bare = "q.owner -> q.variant";
    assert!(matches!(
        parse(bare).expression.root().kind(),
        salp_molang::MolangKind::Redirect { .. }
    ));
    assert_eq!(
        preview(bare)["node"],
        serde_json::json!([20, [3, ["q", "owner"]], [3, ["q", "variant"]]])
    );
}

#[test]
fn joined_empty_fragments_keep_completion_insertions_in_the_original_string() {
    let source = r#"{"scripts":["q.property(","",")"]}"#;
    let embedded = salp_molang::EmbeddedMolang::join_arrays(scan_jsonc_strings(
        source,
        &["/scripts/*".into()],
    ))
    .remove(0);
    let entry = ParsedEmbeddedMolang {
        parsed: parse(&embedded.decoded).into(),
        embedded,
        context: Default::default(),
    };
    let offset = source.find("\"\"").unwrap() + 1;
    let argument = MolangLanguageService::default()
        .embedded_argument_at_offset(&entry, offset)
        .unwrap();
    let items = argument.embedded_items(
        ["demo:mode".into()],
        &entry,
        source,
        &salp_text::LineIndex::new(source),
    );
    let Some(CompletionTextEdit::Edit(edit)) = &items[0].text_edit else {
        panic!();
    };
    assert_eq!(edit.range.start.character as usize, offset);
    assert_eq!(edit.range.start, edit.range.end);
    assert_eq!(edit.new_text, "'demo:mode'");
}

#[test]
fn scalar_comparison_completion_replaces_the_whole_number() {
    for expression in [
        "q.block_state('demo:count') == 1",
        "q.block_state('demo:count') != -1",
    ] {
        let (source, entry) = embedded(expression);
        let offset = entry.embedded.source_span.end - 1;
        let argument = MolangLanguageService::default()
            .embedded_argument_at_offset(&entry, offset)
            .unwrap();
        assert!(argument.comparison);
        let items = argument.embedded_items_with_kind(
            ["-1".into(), "1".into()],
            false,
            &entry,
            &source,
            &salp_text::LineIndex::new(&source),
        );
        let Some(CompletionTextEdit::Edit(edit)) = &items[0].text_edit else {
            panic!();
        };
        assert!(!edit.new_text.contains('\''));
        assert_eq!(
            &expression[argument.range],
            if expression.ends_with("-1") {
                "-1"
            } else {
                "1"
            }
        );
    }
}

#[test]
fn scalar_comparison_edits_replace_accidental_quotes() {
    for expression in [
        "q.block_state('demo:count') == '",
        "q.block_state('demo:count') == '1'",
    ] {
        let (source, entry) = embedded(expression);
        let offset = if expression.ends_with("'1'") {
            entry.embedded.source_span.end - 2
        } else {
            entry.embedded.source_span.end - 1
        };
        let argument = MolangLanguageService::default()
            .embedded_argument_at_offset(&entry, offset)
            .unwrap();
        let items = argument.embedded_items_with_kind(
            ["1".into()],
            false,
            &entry,
            &source,
            &salp_text::LineIndex::new(&source),
        );
        let Some(CompletionTextEdit::Edit(edit)) = &items[0].text_edit else {
            panic!();
        };
        assert_eq!(edit.new_text, "1");
        assert_eq!(
            &source[edit.range.start.character as usize..edit.range.end.character as usize],
            if expression.ends_with("'1'") {
                "'1'"
            } else {
                "'"
            }
        );
    }
}

#[test]
fn project_target_alone_controls_removed_query_diagnostics_and_completion() {
    for (target, available) in [("1.20.30", true), ("1.20.40", false)] {
        let service = MolangLanguageService::new(salp_molang::MolangSchema {
            target_version: Some(target.into()),
            ..Default::default()
        });
        let findings = service.findings("q.block_property('demo:state')");
        assert_eq!(
            findings
                .iter()
                .any(|finding| finding.message.contains("not available for target version")),
            !available,
            "{target}: {findings:?}"
        );
        let items = service.completions("q.block_", lsp_types::Position::new(0, 8));
        assert_eq!(
            items
                .iter()
                .any(|item| item.label.ends_with("block_property")),
            available,
            "{target}: {items:?}"
        );
    }
}

#[test]
fn document_context_diagnostic_templates_keep_contexts_and_ranges_isolated() {
    let source =
        r#"{"a":"q.is_alive","b":"v.x = 0; q.is_alive;","c":"q.is_alive","d":"q.is_alive"}"#;
    let mut entries = scan_jsonc_strings(source, &["/*".into()])
        .into_iter()
        .map(|embedded| ParsedEmbeddedMolang {
            parsed: parse(&embedded.decoded).into(),
            embedded,
            context: Default::default(),
        })
        .collect::<Vec<_>>();
    std::sync::Arc::make_mut(&mut entries[0].context)
        .queries
        .allow = Some(["query.any_tag".into()].into());
    std::sync::Arc::make_mut(&mut entries[1].context).capabilities = Some(Default::default());
    entries[2].context = entries[0].context.clone();
    let findings = MolangLanguageService::default().document_findings(
        salp_molang::MolangSource::JsoncParsed {
            source,
            entries: &entries,
        },
    );
    assert_eq!(findings.len(), 3, "{findings:?}");
    assert!(findings[0].message.contains("query.any_tag"));
    assert!(findings[1].message.contains("capabilities: actor"));
    assert_eq!(findings[0].message, findings[2].message);
    for (finding, entry) in findings.iter().zip(&entries) {
        let start = entry.embedded.decoded.find("q.is_alive").unwrap();
        assert_eq!(
            finding.range,
            entry
                .embedded
                .source_span_for(start..start + "q.is_alive".len())
        );
    }
}

#[test]
fn joined_fragment_lookup_preserves_empty_strings_boundaries_and_split_tokens() {
    let source = r#"{"scripts":["q.","","is_alive"]}"#;
    let script = salp_molang::EmbeddedMolang::join_arrays(scan_jsonc_strings(
        source,
        &["/scripts/*".into()],
    ))
    .remove(0);
    for part in &script.source_parts {
        assert!(!script.contains_host_offset(part.start));
        assert!(script.contains_host_offset(part.start + 1));
        assert!(script.contains_host_offset(part.end - 1));
        assert!(!script.contains_host_offset(part.end));
    }
    let ranges = script
        .source_ranges_for(0..script.decoded.len())
        .collect::<Vec<_>>();
    assert_eq!(
        ranges
            .iter()
            .map(|range| &source[range.clone()])
            .collect::<Vec<_>>(),
        ["q.", "", "is_alive"]
    );
    let start = script.decoded.find("is_alive").unwrap();
    let last = script.source_parts.last().unwrap();
    assert_eq!(
        script
            .source_ranges_for(start..script.decoded.len())
            .collect::<Vec<_>>(),
        std::iter::once(last.start + 1..last.end - 1).collect::<Vec<_>>()
    );
    assert_eq!(
        script.source_ranges_for(start..start).collect::<Vec<_>>(),
        std::iter::once(last.start + 1..last.start + 1).collect::<Vec<_>>()
    );
    assert_eq!(
        script.edit_span_for(start..script.decoded.len()),
        Some(last.start + 1..last.end - 1)
    );
    assert!(script.edit_span_for(0..script.decoded.len()).is_none());
}

#[test]
fn joined_semantic_tokens_split_literals_without_tokens_in_empty_fragments() {
    let source = r#"{"scripts":["q.any_tag('ab","","cd')"]}"#;
    let embedded = salp_molang::EmbeddedMolang::join_arrays(scan_jsonc_strings(
        source,
        &["/scripts/*".into()],
    ))
    .remove(0);
    let entry = ParsedEmbeddedMolang {
        parsed: parse(&embedded.decoded).into(),
        embedded,
        context: Default::default(),
    };
    assert!(!entry.parsed.has_errors());
    let tokens = MolangLanguageService::default().document_semantic_tokens_for_entries(
        source,
        &salp_text::LineIndex::new(source),
        &[entry],
        None,
    );
    let string_type = MolangLanguageService::semantic_tokens_legend()
        .token_types
        .iter()
        .position(|kind| *kind == lsp_types::SemanticTokenType::STRING)
        .unwrap() as u32;
    let mut offset = 0;
    let mut strings = Vec::new();
    for token in tokens.data {
        assert_eq!(token.delta_line, 0);
        assert!(token.length > 0);
        offset += token.delta_start as usize;
        let span = offset..offset + token.length as usize;
        assert!(!source[span.clone()].contains('"'));
        if token.token_type == string_type {
            strings.push(&source[span]);
        }
    }
    assert_eq!(strings, ["'ab", "cd'"]);
}

#[test]
fn review_arrow_errors_survive_enclosing_expressions() {
    for source in [
        "return (1->q.is_alive);",
        "v.x = 1->q.is_alive; v.y = 1;",
        "1 + (1->q.is_alive)",
        "math.abs(1->q.is_alive)",
        "(1->q.owner)->q.is_alive",
    ] {
        let parsed = salp_molang::parse_expression(source);
        let mut host = salp_molang::MapHost::default();
        assert!(
            salp_molang::try_execute(&parsed, &mut host).is_err(),
            "{source}"
        );
        assert!(!host.values().contains_key("variable.y"));
    }
}

#[test]
fn review_arguments_are_only_direct_queries_and_do_not_insert_before_existing_values() {
    let service = MolangLanguageService::default();
    for expression in ["v.fake.q.property('", "context.query.any_tag('"] {
        let (_, entry) = embedded(expression);
        assert!(
            service
                .embedded_argument_at_offset(&entry, entry.embedded.source_span.end - 1)
                .is_none(),
            "{expression}"
        );
    }
    for expression in [
        "q.any_tag('existing')",
        "q.any_tag(  'existing')",
        "q.any_tag(v.name)",
    ] {
        let (_, entry) = embedded(expression);
        let decoded = expression.find('(').unwrap() + 1;
        let offset = entry.embedded.source_span_for(decoded..decoded).start;
        assert!(
            service
                .embedded_argument_at_offset(&entry, offset)
                .is_none(),
            "{expression}"
        );
    }
}

#[test]
fn review_joining_does_not_cross_array_gaps_or_join_object_members() {
    let source = r#"{"scripts":["v.a=1;",0,"v.c=3;"],"names":{"a":"v.x=1;","b":"v.y=2;"}}"#;
    let entries = salp_molang::EmbeddedMolang::join_arrays(scan_jsonc_strings(
        source,
        &["/scripts/*".into(), "/names/*".into()],
    ));
    assert_eq!(entries.len(), 4);
    assert!(entries.iter().all(|entry| entry.source_parts.is_empty()));
}

#[test]
fn engine_variables_are_documented_and_completed_only_where_the_game_sets_them() {
    let (_, mut entry) = embedded("v.particle_age + v.size; v.");
    let service = MolangLanguageService::default();
    let hover_at = entry.embedded.source_span.start + 1 + "v.part".len();
    let end = entry.embedded.decoded_byte_spans.last().unwrap().end;
    let offers = |entry: &ParsedEmbeddedMolang, label: &str| {
        service
            .embedded_completions_parsed_at_offset(entry, end, false)
            .iter()
            .any(|item| item.label == label)
    };
    let completes = |entry: &ParsedEmbeddedMolang| offers(entry, "variable.particle_age");
    // An unknown environment sets none. The document's own `v.particle_age`
    // is then the author's variable, still offered.
    assert!(service
        .embedded_hover_parsed_at_offset(&entry, hover_at)
        .is_none());
    assert!(!completes(&entry));
    assert!(offers(&entry, "v.particle_age"));
    std::sync::Arc::make_mut(&mut entry.context).capabilities =
        Some(["actor".into(), "client".into()].into());
    assert!(service
        .embedded_hover_parsed_at_offset(&entry, hover_at)
        .is_none());
    assert!(!completes(&entry));
    assert!(offers(&entry, "v.particle_age"));
    std::sync::Arc::make_mut(&mut entry.context)
        .capabilities
        .as_mut()
        .unwrap()
        .insert("particle".into());
    let hover = service
        .embedded_hover_parsed_at_offset(&entry, hover_at)
        .expect("a particle's engine variable");
    let lsp_types::HoverContents::Markup(markup) = hover.contents else {
        panic!("{hover:?}");
    };
    assert!(
        markup.value.contains("variable.particle_age"),
        "{}",
        markup.value
    );
    assert!(completes(&entry));
    let context = &entry.context;
    assert!(definitions::engine_variable("Particle_Age", context).is_some());
    assert!(definitions::engine_variable("size", context).is_none());
    assert!(definitions::engine_variable("worldx", context).is_none());
}

#[test]
fn comparison_follows_the_subject_of_the_property_query() {
    let service = MolangLanguageService::default();
    let (_, entry) = embedded("q.owner->q.property('demo:mode') == '");
    let offset = entry.embedded.decoded_byte_spans.last().unwrap().end;
    let argument = service.embedded_argument_at_offset(&entry, offset).unwrap();
    assert!(argument.comparison);
    assert_eq!(argument.arguments, [Some("demo:mode".to_owned())]);
    assert!(argument.redirected);
}

#[test]
fn argument_kind_preserves_string_branches() {
    for expression in ["v.x ? 'a' : 'b'", "'a' ?? 'b'"] {
        assert!(
            !reports_argument_error(&format!("q.block_state({expression})")),
            "{expression}"
        );
        assert!(
            reports_argument_error(&format!("math.sin({expression})")),
            "{expression}"
        );
    }
    assert!(reports_argument_error("q.block_state(v.x ? 1 : 2)"));
}

#[test]
fn branch_types_follow_groups_and_numeric_unary_operators() {
    let service = MolangLanguageService::default();
    let errors = |source: &str| {
        service
            .diagnostics(source)
            .iter()
            .filter(|d| {
                d.code
                    == Some(lsp_types::NumberOrString::String(
                        "salp::molang::argument_type".into(),
                    ))
            })
            .count()
    };
    assert_eq!(
        [
            errors("q.block_state(v.x ? (1) : 2)"),
            errors("math.sin(v.x ? !'a' : !'b')")
        ],
        [1, 0]
    );
}

#[test]
fn mixed_branches_are_invalid_only_if_every_outcome_is_invalid() {
    for (source, expected) in [
        ("q.block_state(v.x ? 1 : [1])", true),
        ("q.block_state(v.x ? 1 : 'x')", false),
        ("q.block_state(v.x ? [1] : v.unknown)", false),
        ("math.sin(v.x ? 'x' : [1])", true),
    ] {
        assert_eq!(reports_argument_error(source), expected, "{source}");
    }
}

fn reports_argument_error(source: &str) -> bool {
    MolangLanguageService::default()
        .diagnostics(source)
        .iter()
        .any(|d| {
            d.code
                == Some(lsp_types::NumberOrString::String(
                    "salp::molang::argument_type".into(),
                ))
        })
}

#[test]
fn implicit_false_branch_has_numeric_type() {
    assert!(reports_argument_error("q.block_state(v.x ? 1)"));
    assert!(!reports_argument_error("q.block_state(v.x ? 'x')"));
}

#[test]
fn coalescing_known_values_keeps_the_left_type() {
    assert!(reports_argument_error("q.block_state(1 ?? 'x')"));
    assert!(reports_argument_error("math.sin('x' ?? 1)"));
    assert!(!reports_argument_error("q.block_state(v.x ?? 'x')"));
}
