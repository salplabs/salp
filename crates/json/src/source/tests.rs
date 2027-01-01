use super::*;

#[test]
fn retains_comments_and_ranges() {
    let source = "{\n // hi\n \"name\": \"x\"\n}";
    let doc = JsonSource::new(source);
    assert!(doc
        .tokens
        .iter()
        .any(|t| t.kind == JsonSourceTokenKind::Comment));
    assert_eq!(&source[doc.tokens[0].range.clone()], "{");
}

#[test]
fn formats_incomplete_source_without_panicking() {
    let formatted = format_jsonc("{\"name\": \"x\",", 2, true);
    assert!(formatted.contains("\"name\": \"x\""));
    assert!(formatted.contains(','));
    assert!(formatted.lines().count() > 1);
}

#[test]
fn formats_multiline_objects_inside_arrays_at_array_depth() {
    let source = r#"{"items":[{"nested":{"value":1}},{"nested":{"value":2}}]}"#;
    assert_eq!(
        format_jsonc(source, 2, true),
        concat!(
            "{\n",
            "  \"items\": [\n",
            "    {\n",
            "      \"nested\": { \"value\": 1 }\n",
            "    },\n",
            "    {\n",
            "      \"nested\": { \"value\": 2 }\n",
            "    }\n",
            "  ]\n",
            "}\n"
        )
    );
}

#[test]
fn compacts_leaf_objects_and_arrays_that_fit() {
    assert_eq!(format_jsonc(r#"[1,2,3]"#, 2, true), "[1, 2, 3]\n");
    assert_eq!(
        format_jsonc(r#"{"items":[{"id":1},{"id":2}]}"#, 2, true),
        concat!(
            "{\n",
            "  \"items\": [\n",
            "    { \"id\": 1 },\n",
            "    { \"id\": 2 }\n",
            "  ]\n",
            "}\n"
        )
    );
    assert_eq!(
        format_jsonc(r#"{"outer":{"inner":{"value":1}}}"#, 2, true),
        concat!(
            "{\n",
            "  \"outer\": {\n",
            "    \"inner\": { \"value\": 1 }\n",
            "  }\n",
            "}\n"
        )
    );
    assert_eq!(
        format_jsonc(r#"{"empty":{},"items":[]}"#, 2, true),
        concat!("{\n", "  \"empty\": {},\n", "  \"items\": []\n", "}\n")
    );
}

#[test]
fn wraps_leaf_containers_after_the_80_column_breakpoint() {
    let exact_key = "k".repeat(69);
    let exact_source = format!(r#"{{"{exact_key}":"v"}}"#);
    let exact = format_jsonc(&exact_source, 2, true);
    assert_eq!(exact.lines().count(), 1);
    assert_eq!(exact.lines().next().unwrap().chars().count(), 80);

    let long_key = "k".repeat(70);
    let long_source = format!(r#"{{"{long_key}":"v"}}"#);
    let long = format_jsonc(&long_source, 2, true);
    assert_eq!(long.lines().count(), 3);
    assert!(long.starts_with("{\n  \""));
}

#[test]
fn line_width_counts_the_comma_after_a_container() {
    // `  ["…"]` is 80 columns wide, so only the item without a comma fits.
    let item = format!(r#"["{}"]"#, "v".repeat(74));
    let formatted = format_jsonc(&format!("[{item},{item}]"), 2, true);
    assert_eq!(formatted.lines().count(), 6);
    assert!(formatted.ends_with(&format!("\n  {item}\n]\n")));
    assert_eq!(format_jsonc(&formatted, 2, true), formatted);
}

#[test]
fn empty_containers_stay_on_one_line_past_the_breakpoint() {
    let key = "k".repeat(80);
    let formatted = format_jsonc(&format!(r#"{{"{key}":{{}},"b{key}":[]}}"#), 2, true);
    assert_eq!(
        formatted,
        format!("{{\n  \"{key}\": {{}},\n  \"b{key}\": []\n}}\n")
    );
}

#[test]
fn line_width_counts_tabs_at_the_tab_size() {
    // One tab plus 76 characters: 80 columns at size 4, 84 at size 8.
    let item = format!(r#"["{}"]"#, "v".repeat(72));
    let source = format!("[{item}]");
    assert_eq!(format_jsonc(&source, 4, false), format!("[\n\t{item}\n]\n"));
    assert_eq!(format_jsonc(&source, 8, false).lines().count(), 5);
}

#[test]
fn comments_force_multiline_and_trailing_commas_stay_compact() {
    assert_eq!(
        format_jsonc("{\"a\":1,// keep\n\"b\":2}", 2, true),
        concat!("{\n", "  \"a\": 1,\n", "  // keep\n", "  \"b\": 2\n", "}\n")
    );
    assert_eq!(format_jsonc(r#"{"a":1,}"#, 2, true), "{ \"a\": 1,}\n");
}

#[test]
fn honors_requested_spacing_and_is_idempotent() {
    let source = r#"[[{"outer":{"value":1}}]]"#;
    let formatted = format_jsonc(source, 2, true);
    assert_eq!(
        formatted,
        concat!(
            "[\n",
            "  [\n",
            "    {\n",
            "      \"outer\": { \"value\": 1 }\n",
            "    }\n",
            "  ]\n",
            "]\n"
        )
    );
    assert_eq!(format_jsonc(&formatted, 2, true), formatted);
    let tabbed = format_jsonc(&formatted, 4, false);
    assert!(tabbed.lines().any(|line| line.starts_with('\t')));
    assert_eq!(format_jsonc(&tabbed, 4, false), tabbed);
}

#[test]
fn locates_nested_array_objects_with_decoded_keys() {
    let source = r#"{"outer":[{"na\u006de":{"value":1}},{"name":{}}]}"#;
    let offset = source.rfind("{}").unwrap() + 1;
    assert_eq!(
        JsonSource::new(source).path_at(offset),
        vec![
            JsonPathSegment::Property("outer".into()),
            JsonPathSegment::ArrayIndex(1),
            JsonPathSegment::Property("name".into()),
        ]
    );
}

#[test]
fn scan_tokens_match_parser_tokens_for_valid_jsonc() {
    let source = include_str!("../../benches/samples/lantern_moth.jsonc");
    let (_, parser_tokens) = crate::JsonDocument::parse_with_tokens(source);
    assert_eq!(scan_tokens(source), parser_tokens);
}

#[test]
fn streamed_tokens_match_parser_tokens_for_malformed_jsonc() {
    for source in [
        include_str!("../../benches/samples/lantern_moth.jsonc"),
        "\u{feff}{\"a\": 1}",
        "{\"a\" /* c */ : // line\n [1, 0.5f, -, @@@, true, nul]}",
        "{\"a\": \"unterminated\n, \"b\": \"\\u0024ref\"}",
        "@@ @@ /* unterminated",
        "// only a comment",
        "",
    ] {
        let (_, parser_tokens) = crate::JsonDocument::parse_with_tokens(source);
        let mut streamed = Vec::new();
        let _ = crate::for_each_token(source, |token| {
            streamed.push(token);
            std::ops::ControlFlow::Continue(())
        });
        assert_eq!(streamed, parser_tokens, "{source:?}");
    }
}

#[test]
fn tokens_before_a_limit_stop_lexing_there() {
    // Invalid content is not joined across the limit, and comments the lexer
    // passed beyond it are not yielded.
    let tokens = |source: &str, limit: usize| {
        scan_tokens_before(source, limit)
            .into_iter()
            .map(|token| (token.kind, token.range))
            .collect::<Vec<_>>()
    };
    assert_eq!(tokens("@@@", 1), [(JsonSourceTokenKind::Invalid, 0..1)]);
    assert_eq!(tokens("@@@", 3), [(JsonSourceTokenKind::Invalid, 0..3)]);
    assert_eq!(
        tokens("/*a*/ /*b*/ 1", 1),
        [(JsonSourceTokenKind::Comment, 0..5)]
    );
    // A visitor that breaks stops the scan.
    let mut seen = 0;
    let stopped = crate::for_each_token("[1, 2]", |_| {
        seen += 1;
        if seen == 2 {
            std::ops::ControlFlow::Break(())
        } else {
            std::ops::ControlFlow::Continue(())
        }
    });
    assert_eq!((stopped, seen), (std::ops::ControlFlow::Break(()), 2));
}

#[test]
fn can_reuse_precomputed_tokens() {
    let source = "{\"value\": [1, 2, 3]}";
    let tokens = scan_tokens(source);
    let doc = JsonSource::from_tokens(source, tokens.clone());
    assert_eq!(doc.tokens, tokens);
}

#[test]
fn owned_index_shares_tokens_and_classifies_string_values() {
    let source = r#"{"key":"value","items":["nested"]}"#;
    let index = JsonSourceIndex::scan(source);
    assert!(!index.object_keys_initialized());
    let value_tokens = index.string_value_tokens();
    assert_eq!(value_tokens.len(), 2);
    assert!(value_tokens
        .iter()
        .all(|token_index| index.is_string_value(*token_index)));
    let value_start = source.find("value").unwrap();
    assert_eq!(
        index.string_value_range_at_offset(source, value_start + 2),
        Some(value_start..value_start + 5)
    );
}

#[test]
fn indexed_paths_and_object_keys_match_source_scans() {
    let source = r#"{
  "outer": [{"first": 1, "second": {"nested": true}}, {"third": 2}],
  "tail": 3
}"#;
    let index = JsonSourceIndex::scan(source);
    for offset in (0..=source.len()).step_by(3) {
        assert_eq!(
            index.path_at_offset(source, offset),
            JsonSource::new(source).path_at(offset),
            "path mismatch at byte offset {offset}"
        );
    }
    let nested = source.find("\"nested\"").unwrap() + 3;
    assert_eq!(
        index.object_keys_at_offset(source, nested),
        ["nested".to_owned()].into_iter().collect()
    );
    assert_eq!(
        index.object_keys_at_offset_str(source, nested),
        ["nested"].into_iter().collect()
    );
    assert!(index.object_keys_initialized());
    let partial_key = source.find("\"tail\"").unwrap() + 3;
    assert_eq!(
        index.property_range_at_offset(source.len(), partial_key),
        Some(source.find("\"tail\"").unwrap()..partial_key)
    );
    let key_start = source.find("\"tail\"").unwrap();
    assert_eq!(
        index.property_at_offset(source, partial_key),
        Some(("tail".to_owned(), key_start..key_start + "\"tail\"".len()))
    );
}

#[test]
fn token_aware_paths_match_tolerant_paths_for_large_incomplete_jsonc() {
    let mut source = String::from("{\n  \"items\": [\n");
    for index in 0..10_000 {
        source.push_str(&format!("    {{ \"name\": \"item_{index}\" }},\n"));
    }
    source.push_str("    { \"na");
    let tokens = scan_tokens(&source);
    let offset = source.len();
    assert_eq!(
        JsonSource::path_at_offset(&source, offset),
        JsonSource::new(&source).path_at(offset)
    );
    assert_eq!(
        JsonSource::value_path_at_offset_with_tokens(&source, &tokens, offset),
        JsonSource::value_path_at_offset(&source, offset)
    );
}

#[test]
fn path_at_offset_matches_path_at_without_tokenizing() {
    let source = r#"{"outer":[{"na\u006de":{"value":1}},{"name":{}}]}"#;
    let offset = source.rfind("{}").unwrap() + 1;
    let expected = JsonSource::scan(source).path_at(offset);
    assert_eq!(JsonSource::path_at_offset(source, offset), expected);
}

#[test]
fn tokenless_paths_advance_past_mismatched_delimiters() {
    for source in ["[}", "{]", r#"{"items":[}"#, r#"{"items":{"value":]}"#] {
        let _ = JsonSource::path_at_offset(source, source.len());
    }
}

#[test]
fn tokenless_paths_terminate_for_every_dialogue_edit_prefix() {
    let source = r#"{
  "format_version": "1.17.0",
  "minecraft:npc_dialogue": {
    "scenes": [{
      "scene_tag": "demo:giant_crab",
      "on_open_commands": ["/say ready", "/execute as @e run say hello"]
    }]
  }
}"#;

    for end in source
        .char_indices()
        .map(|(index, _)| index)
        .chain(std::iter::once(source.len()))
    {
        let _ = JsonSource::path_at_offset(&source[..end], end);
    }
}

#[test]
fn format_with_tokens_matches_format_jsonc() {
    let valid = "{\n // hi\n \"name\": \"x\"\n}";
    let incomplete = "{\"name\": \"x\",";
    for source in [valid, incomplete] {
        let tokens = scan_tokens(source);
        assert_eq!(
            format_jsonc_with_tokens(source, &tokens, 2, true),
            format_jsonc(source, 2, true)
        );
    }
}

#[test]
fn json_pointer_at_finds_string_values_and_array_items() {
    let source = r#"{"outer":{"name":"demo","items":[{"id":"one"}]}}"#;
    let name = source.find("demo").unwrap() + 2;
    let item = source.find("one").unwrap() + 1;
    assert_eq!(json_pointer_at(source, name), Some("/outer/name".into()));
    assert_eq!(
        json_pointer_at(source, item),
        Some("/outer/items/0/id".into())
    );
    assert_eq!(
        json_pointer_at(source, source.find("name").unwrap() + 1),
        None
    );
}

#[test]
fn value_path_at_finds_escaped_strings_and_array_scalars() {
    let source = r#"{"na\"me":"demo","items":["first", 2, false]}"#;
    let string_offset = source.find("demo").unwrap() + 1;
    let scalar_offset = source.find("false").unwrap() + 2;
    assert_eq!(
        JsonSource::value_path_at_offset(source, string_offset),
        Some(vec![JsonPathSegment::Property("na\"me".into())])
    );
    assert_eq!(
        JsonSource::value_path_at_offset(source, scalar_offset),
        Some(vec![
            JsonPathSegment::Property("items".into()),
            JsonPathSegment::ArrayIndex(2)
        ])
    );
}

#[test]
fn value_path_at_accepts_cursor_after_a_completed_scalar() {
    let source = r#"{"name":"demo","items":[1, false]}"#;
    let string_end = source.find("\"demo\"").unwrap() + "\"demo\"".len();
    let boolean_end = source.find("false").unwrap() + "false".len();
    assert_eq!(
        JsonSource::value_path_at_offset(source, string_end),
        Some(vec![JsonPathSegment::Property("name".into())])
    );
    assert_eq!(
        JsonSource::value_path_at_offset(source, boolean_end),
        Some(vec![
            JsonPathSegment::Property("items".into()),
            JsonPathSegment::ArrayIndex(1)
        ])
    );
}

#[test]
fn value_path_at_resolves_an_array_insertion_point() {
    for source in [r#"{"items":[]}"#, r#"{"items":[{"name":"stone"}, ]}"#] {
        let offset = source.find(']').unwrap();
        assert_eq!(
            JsonSource::value_path_at_offset(source, offset),
            Some(vec![
                JsonPathSegment::Property("items".into()),
                JsonPathSegment::ArrayIndex(if source.contains("stone") { 1 } else { 0 }),
            ])
        );
    }
}

#[test]
fn incrementally_updates_a_scalar_token_and_preserves_paths() {
    let old = r#"{"items":[{"name":"stone"},{"name":"dirt"}]}"#;
    let index = JsonSourceIndex::scan(old);
    let _ = index.object_keys_at_offset(old, old.len());
    let start = old.find("stone").unwrap() + "stone".len();
    let mut new = old.to_owned();
    new.insert_str(start, "_brick");
    let updated = index
        .try_apply_replace(&new, start..start, "_brick".len())
        .expect("scalar edit should stay incremental");
    let cursor = new.find("stone_brick").unwrap() + 3;
    assert_eq!(
        updated.value_path_at_offset(&new, cursor),
        Some(vec![
            JsonPathSegment::Property("items".into()),
            JsonPathSegment::ArrayIndex(0),
            JsonPathSegment::Property("name".into()),
        ])
    );
    assert_eq!(updated.tokens(), JsonSourceIndex::scan(&new).tokens());
    let rescanned = JsonSourceIndex::scan(&new);
    for offset in 0..=new.len() {
        assert_eq!(
            updated.object_keys_at_offset(&new, offset),
            rescanned.object_keys_at_offset(&new, offset),
            "object keys differ at byte {offset}"
        );
    }
}

#[test]
fn structural_and_property_name_edits_require_a_full_scan() {
    let old = r#"{"name":"stone"}"#;
    let index = JsonSourceIndex::scan(old);
    let key = old.find("name").unwrap() + 1;
    let mut renamed = old.to_owned();
    renamed.insert(key, 'x');
    assert!(index.try_apply_replace(&renamed, key..key, 1).is_none());

    let value = old.find("stone").unwrap() + 2;
    let mut split = old.to_owned();
    split.insert(value, '"');
    assert!(index.try_apply_replace(&split, value..value, 1).is_none());
}

#[test]
fn edits_that_reach_past_their_token_require_a_full_scan() {
    for (old, new) in [
        // The string or comment goes on behind the token.
        (r#"["a", 1, "b"]"#, r#"["a\", 1, "b"]"#),
        ("[/* a */ 1, /* b */ 2]", "[/* a *x/ 1, /* b */ 2]"),
        // The token joins or splits those that touch it.
        ("[0.1.2]", "[1.2]"),
        ("[1e-@5]", "[1e-5]"),
        ("[@/*a*/ 1]", "[//*a*/ 1]"),
    ] {
        let start = old.bytes().zip(new.bytes()).take_while(|(a, b)| a == b);
        let start = start.count();
        let same = |(a, b): &(u8, u8)| a == b;
        let rest = old[start..].bytes().rev().zip(new[start..].bytes().rev());
        let rest = rest.take_while(same).count();
        let (end, inserted) = (old.len() - rest, new.len() - rest - start);
        assert!(
            JsonSourceIndex::scan(old)
                .try_apply_replace(new, start..end, inserted)
                .is_none(),
            "{old} -> {new}"
        );
    }
}

/// Every small edit gives the tokens of a full scan, or asks for one.
#[test]
fn incremental_tokens_equal_a_full_scan() {
    let inserted = [
        "", "\"", "\\", "/", "*", "*/", "//", "/*", "\n", " ", "1", "-", ".", "e", "f", "x", "@",
        ",", "\u{feff}", "\u{e4}",
    ];
    let mut kept = 0;
    for old in [
        r#"["a", "b\"", "c\\"]"#,
        "[\"a\n, \"b\", \"c\\\n\"]",
        r#"{"a":"b"/*c*/,"d"/*e*/:1}"#,
        "[/* a */ 1, /* b */ // c\n 2 // d",
        "[0.1.2, 1e-@5, 1e@+3, 1.@5f, -@1]",
        "[true, truex, nul, 1/ 2, @/*a*/, /@* b */]",
        "\u{feff}@ 1 \"\u{e4}\" /* x",
    ] {
        let index = JsonSourceIndex::scan(old);
        let boundaries = || (0..=old.len()).filter(|&at| old.is_char_boundary(at));
        for start in boundaries() {
            for end in boundaries().filter(|&end| start <= end && end <= start + 2) {
                for text in inserted {
                    let mut new = old.to_owned();
                    new.replace_range(start..end, text);
                    if let Some(updated) = index.try_apply_replace(&new, start..end, text.len()) {
                        kept += 1;
                        assert_eq!(updated.tokens(), scan_tokens(&new), "{old:?} -> {new:?}");
                    }
                }
            }
        }
    }
    assert!(kept > 200, "only {kept} edits stayed incremental");
}

#[test]
fn path_checkpoints_keep_linear_space_for_unclosed_arrays() {
    let source = "[".repeat(8192);
    let tokens = scan_tokens(&source);
    let (_, _, checkpoints) = path::build_source_metadata(tokens.as_slice());
    let frames: usize = checkpoints.iter().map(|state| state.containers.len()).sum();
    assert!(
        frames <= 2 * tokens.len(),
        "{frames} frames for {} tokens",
        tokens.len()
    );
    let offset = source.len() - 1;
    assert_eq!(
        path::value_path_at_tokens(&source, tokens.as_slice(), offset, &checkpoints).unwrap(),
        vec![JsonPathSegment::ArrayIndex(0); offset],
    );
}

#[test]
fn shared_traversal_preserves_value_paths_at_checkpoints_and_incomplete_input() {
    let mut source = String::from(r#"{"items":["#);
    for index in 0..200 {
        source.push_str(&format!(r#"{{"0":"value_{index}"}},"#));
    }
    source.push_str(r#"{"a~/b":"unfinished"#);
    let index = JsonSourceIndex::scan(&source);
    for offset in 0..=source.len() {
        assert_eq!(
            index.value_path_at_offset(&source, offset),
            JsonSource::value_path_at_offset_with_tokens(
                &source,
                &index.tokens().absolute(),
                offset
            ),
            "value mismatch at {offset}"
        );
    }
    assert_eq!(
        index.value_path_at_offset(&source, source.len()),
        Some(vec![
            JsonPathSegment::Property("items".into()),
            JsonPathSegment::ArrayIndex(200),
            JsonPathSegment::Property("a~/b".into()),
        ])
    );
    assert_eq!(
        json_pointer_at(&source, source.len() - 1),
        Some("/items/200/a~0~1b".into())
    );
}

#[test]
fn shared_traversal_distinguishes_array_values_and_insertion_points() {
    let source = r#"{"items":["first", 42, false, ]}"#;
    let index = JsonSourceIndex::scan(source);
    for (needle, expected) in [("first", 0), ("42", 1), ("false", 2), ("]", 3)] {
        let offset = source.find(needle).unwrap();
        let path = Some(vec![
            JsonPathSegment::Property("items".into()),
            JsonPathSegment::ArrayIndex(expected),
        ]);
        assert_eq!(index.value_path_at_offset(source, offset), path);
        assert_eq!(JsonSource::value_path_at_offset(source, offset), path);
    }
    assert_eq!(json_pointer_at(r#""root""#, 0), Some(String::new()));
}

#[test]
fn shared_traversal_decodes_only_keys_of_the_current_object() {
    let source = r#"{"outer":[{"old":1}, {"0":1, "a\"b" /* key */ : {"child":2}, "unfinished"#;
    let index = JsonSourceIndex::scan(source);
    let expected = ["0".to_owned(), "a\"b".to_owned()].into_iter().collect();
    assert_eq!(index.object_keys_at_offset(source, source.len()), expected);
    assert_eq!(
        path::object_keys_at_tokens(source, index.tokens(), source.len()),
        expected
    );
    assert_eq!(
        index.container_stack_at_offset(source, source.len()),
        vec![b'{', b'[', b'{']
    );
    for end in 0..=source.len() {
        let prefix = &source[..end];
        let partial = JsonSourceIndex::scan(prefix);
        assert_eq!(
            partial.path_at_offset(prefix, end),
            JsonSource::path_at_offset(prefix, end)
        );
        assert_eq!(
            partial.object_keys_at_offset(prefix, end),
            path::object_keys_at_tokens(prefix, partial.tokens(), end)
        );
    }
}

#[test]
fn indexed_object_keys_preserve_duplicate_property_paths() {
    let source = r#"{"duplicate":{"first":1},"duplicate":{"second":2,"third":3}}"#;
    let index = JsonSourceIndex::scan(source);
    let offset = source.find(r#""third""#).unwrap();
    let expected: std::collections::HashSet<_> = ["first".to_owned(), "second".to_owned()]
        .into_iter()
        .collect();
    assert_eq!(index.object_keys_at_offset(source, offset), expected);
    assert_eq!(
        path::object_keys_at_tokens(source, scan_tokens(source).as_slice(), offset),
        expected
    );
}

#[test]
fn token_only_consumers_skip_path_metadata_and_clones_share_it_on_demand() {
    let source = r#"{"a":"one","b":{"c":2}}"#;
    let index = JsonSourceIndex::scan(source);
    let clone = index.clone();
    assert!(!index.path_metadata_initialized());
    assert!(!clone.path_metadata_initialized());
    assert!(!index.tokens().is_empty());
    assert!(index.token_at_offset(source, 0).is_some());
    assert!(!index.in_comment_at_offset(source.len(), 0));
    assert!(!index.path_metadata_initialized());
    let offset = source.find('2').unwrap();
    assert_eq!(
        clone.path_at_offset(source, offset),
        vec![JsonPathSegment::Property("b".into())]
    );
    assert!(clone.path_metadata_initialized());
    assert!(index.path_metadata_initialized());
    assert!(!index.object_keys_initialized());
    assert_eq!(
        index.path_at_offset(source, offset),
        clone.path_at_offset(source, offset)
    );
}

#[test]
fn minify_drops_comments_and_whitespace_but_keeps_values() {
    let source = "\u{feff}{\n\t// note\n\t\"a b\": [1.50, -2e3 , \"x\\\"y\"],\n\t/* block */ \"c\": true,\n}\n";
    let minified = crate::minify_json(source);
    assert_eq!(minified, r#"{"a b":[1.50,-2e3,"x\"y"],"c":true,}"#);
    assert_eq!(
        crate::JsonDocument::parse(minified).root_value(),
        crate::JsonDocument::parse(source).root_value()
    );
}

#[test]
fn same_width_scalar_edits_share_the_token_stream() {
    let source = r#"{"k":"old","n":1}"#;
    let index = JsonSourceIndex::scan(source);
    let next = index
        .try_apply_replace(&source.replace("old", "new"), 6..9, 3)
        .unwrap();
    assert!(std::ptr::eq(index.tokens(), next.tokens()));
}

#[test]
fn shifted_plain_and_escaped_keys_follow_the_new_revision() {
    let old = r#"{"first":"a","plain":2,"k\u0065y":3}"#;
    let index = JsonSourceIndex::scan(old);
    let at = old.rfind('3').unwrap();
    let expected = ["first", "plain", "key"].into_iter().collect();
    assert_eq!(index.object_keys_at_offset_str(old, at), expected);
    let start = old.find("\"a\"").unwrap() + 2;
    let mut next = old.to_owned();
    next.insert(start, '😀');
    let updated = index.try_apply_replace(&next, start..start, 4).unwrap();
    assert_eq!(updated.object_keys_at_offset_str(&next, at + 4), expected);
}

#[test]
fn edits_at_many_pivots_and_undo_keep_positions_keys_and_exports() {
    let source = format!("[{}0]", "{\"a\":\"😀\",\"b\":42},\r\n".repeat(300));
    let mut revision = salp_revision::Revision::from(source.as_str());
    let mut index = JsonSourceIndex::scan(&source);
    let mut expected = source.clone();
    let _ = index.object_keys_at_offset_str(&expected, expected.find("42").unwrap());
    for i in (0..100).chain((0..100).rev()) {
        let pivot = (i * 73) % 300;
        let start = expected.match_indices("😀").nth(pivot).unwrap().0;
        let (range, insert) = if expected[..start].ends_with('雪') {
            (start - 3..start, "")
        } else {
            (start..start, "雪")
        };
        let next = revision.replace(range.clone(), insert).unwrap();
        index = index
            .edit_revision(&revision, &next, range.clone(), insert)
            .unwrap();
        expected.replace_range(range, insert);
        revision = next;
        assert!(revision.equals(&expected));
        assert_eq!(index.tokens().absolute().as_ref(), scan_tokens(&expected));
        let at = expected.rfind("42").unwrap();
        assert_eq!(
            index.object_keys_at_offset_str(&expected, at),
            ["a", "b"].into_iter().collect()
        );
    }
    assert_eq!(expected, source);
    assert!(matches!(
        index.tokens().absolute(),
        std::borrow::Cow::Borrowed(_)
    ));
}

#[test]
fn enclosing_container_matches_recovery_without_scanning_cold_paths() {
    let source = r#"{"a":[1,{"b":2},3],"c":"x"}"#;
    let index = JsonSourceIndex::scan(source);
    assert_eq!(
        index.container_at_offset(source.len(), source.find('3').unwrap()),
        Some(b'[')
    );
    assert!(!index.has_path_index());
    for text in [
        source.to_owned(),
        "{[}]}[[]{}]//\n[[{},[},\"p\"".to_owned(),
        format!("{{{}{}", "[".repeat(80), "]".repeat(80)),
        format!("[{}]", "0,".repeat(200)),
    ] {
        let index = JsonSourceIndex::scan(&text);
        for at in 0..=text.len() {
            assert_eq!(
                index.container_at_offset(text.len(), at),
                index.container_stack_at_offset(&text, at).last().copied(),
                "{text} at {at}"
            );
        }
    }
}

#[test]
fn split_lexer_matches_every_boundary_and_token_limit() {
    for input in [
        "\u{feff} { \"key雪\": [-1.23e+45,0.3F,7.2dema,2L,3e-4,9.,true,null,false] }",
        "/* test\r\n * / */ [//hi😀\r\n\"foo\\\"雪\\\\bar\",\"\\\r\nunterminated\n]",
        "\"closed\\\\\"\n\"escaped\\\"\n\"",
        "0.1.2 -1.-2 /*/ \u{feff}3@word \n\tinvalid_1 //tail",
        r#"[true-11.,1e+3,1e-2,1.3e+.,1d2,1e-9F,foo2"tail\\"#,
        "true\u{feff}null\n/* last 😀",
    ] {
        let text = format!("{input}{}", " ".repeat(6000));
        let flat = salp_revision::Revision::from(text.as_str());
        let expected = scan_tokens(&text);
        for (at, ch) in input.char_indices() {
            let next = flat
                .replace(at..at + ch.len_utf8(), &ch.to_string())
                .unwrap();
            assert!(next.contiguous().is_none());
            assert_eq!(
                JsonSourceIndex::lazy(next.clone()).tokens(),
                expected,
                "split at {at} in {input:?}"
            );
            for token in &expected {
                if token.kind == JsonSourceTokenKind::String {
                    assert_eq!(
                        token.is_closed_string(&next),
                        token.string_contents(&text).1
                    );
                }
            }
            for limit in [at, at + 1, input.len()] {
                assert_eq!(
                    crate::document::lex_revision(&next, 0, limit).unwrap(),
                    scan_tokens_before(&text, limit),
                    "at {at}, limit {limit}, input {input:?}"
                );
            }
            assert!(next.contiguous().is_none());
        }
    }
}

#[test]
fn warm_edits_do_not_join_a_retained_string() {
    let source = format!(r#"{{"key":"{}","end":42}}"#, "x".repeat(90_000));
    let original = salp_revision::Revision::editable(source.clone());
    let mut revision = original.clone();
    let mut index = JsonSourceIndex::scan(&source);
    let mut expected = source.clone();
    for inserted in ["雪", "😀", "\\\\", "a", "\\n", "b"] {
        let at = 45_000;
        let next = revision.replace(at..at, inserted).unwrap();
        index = index
            .edit_revision(&revision, &next, at..at, inserted)
            .unwrap();
        expected.insert_str(at, inserted);
        assert_eq!(index.tokens().absolute().as_ref(), scan_tokens(&expected));
        assert!(next.contiguous().is_none());
        revision = next;
    }
    assert!(original.equals(&source));
}
