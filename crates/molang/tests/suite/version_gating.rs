use salp_json::PointerAutomaton;
use salp_molang::{
    definitions, execute, minify, parse_expression_with_version, parse_strict_with_version,
    parse_with_version, scan_document_strings_with_automaton, scan_jsonc_strings_with_automaton,
    MapHost, MinificationContext, MolangLanguageService, MolangValue, MolangVersion,
};

fn eval_with_version(source: &str, version: MolangVersion, host: &mut MapHost) -> f64 {
    let doc = parse_expression_with_version(source, version);
    assert!(
        doc.issues().is_empty(),
        "{source} at {version:?}: {:?}",
        doc.issues()
    );
    // First execution runs the arena evaluator; second runs the prepared plan.
    let mut first_host = host.clone();
    let first = execute(&doc, &mut first_host).number();
    let second = execute(&doc, host).number();
    assert_eq!(
        first, second,
        "arena vs prepared mismatch for {source} at {version:?}"
    );
    second
}

#[test]
fn v3_gates_string_in_arithmetic_diagnostics() {
    let service = MolangLanguageService::default();
    let codes = |source: &str, version: MolangVersion| -> Vec<String> {
        let parsed = parse_with_version(source, version);
        service
            .findings_parsed(&parsed)
            .into_iter()
            .filter_map(|d| d.code.map(|c| c.into_owned()))
            .collect()
    };

    for expr in ["'text' + 1", "1 + 'text'", "('text') * 2", "-'text'"] {
        assert!(
            !codes(expr, MolangVersion::Invalid)
                .contains(&"salp::molang::string_arithmetic".to_owned()),
            "{expr} at Invalid"
        );
        assert!(
            !codes(expr, MolangVersion::V2).contains(&"salp::molang::string_arithmetic".to_owned()),
            "{expr} at V2"
        );
        assert!(
            codes(expr, MolangVersion::V3).contains(&"salp::molang::string_arithmetic".to_owned()),
            "{expr} at V3"
        );
        assert!(
            codes(expr, MolangVersion::LATEST)
                .contains(&"salp::molang::string_arithmetic".to_owned()),
            "{expr} at LATEST"
        );
    }

    // String comparisons remain valid at all versions.
    for expr in ["'a' == 'b'", "'a' != 'b'"] {
        assert!(codes(expr, MolangVersion::LATEST).is_empty(), "{expr}");
    }
}

#[test]
fn v4_gates_empty_expression_and_unexpected_operator_errors() {
    for expr in ["", "   ", "+", "*"] {
        assert!(
            !parse_with_version(expr, MolangVersion::V3).has_errors(),
            "{expr:?} should not error at V3"
        );
        assert!(
            !parse_with_version(expr, MolangVersion::Invalid).has_errors(),
            "{expr:?} should not error at Invalid"
        );
        assert!(
            parse_with_version(expr, MolangVersion::V4).has_errors(),
            "{expr:?} should error at V4"
        );
        assert!(
            parse_with_version(expr, MolangVersion::LATEST).has_errors(),
            "{expr:?} should error at LATEST"
        );
    }

    assert!(parse_strict_with_version("", "empty", MolangVersion::V3).is_ok());
    assert!(parse_strict_with_version("", "empty", MolangVersion::V4).is_err());
}

#[test]
fn v5_switches_ternary_from_left_to_right_associative() {
    let mut host = MapHost::default();
    assert_eq!(
        eval_with_version("1 ? 2 : 3 ? 4 : 5", MolangVersion::V4, &mut host),
        4.0
    );
    assert_eq!(
        eval_with_version("1 ? 2 : 3 ? 4 : 5", MolangVersion::V5, &mut host),
        2.0
    );
    assert_eq!(
        eval_with_version("1 ? 0 : 1 ? 10 : 20", MolangVersion::V4, &mut host),
        20.0
    );
    assert_eq!(
        eval_with_version("1 ? 0 : 1 ? 10 : 20", MolangVersion::V5, &mut host),
        0.0
    );

    // Printing preserves the grouping when reparsed at the same version.
    let v4 = parse_expression_with_version("1 ? 2 : 3 ? 4 : 5", MolangVersion::V4);
    assert_eq!(v4.to_string(), "(1?2:3)?4:5");
    let v5 = parse_expression_with_version("1 ? 2 : 3 ? 4 : 5", MolangVersion::V5);
    assert_eq!(v5.to_string(), "1?2:3?4:5");
}

#[test]
fn v6_switches_logic_and_comparison_precedence_to_c_like() {
    let mut host = MapHost::default();
    let cases = [
        // `||` tighter than `&&` below V6; `&&` tighter than `||` at V6+.
        ("0 && 1 || 1", 0.0, 1.0),
        ("1 || 0 && 0", 0.0, 1.0),
        // Six pre-V6 comparison levels: `<` < `==` < `>=` < `>` < `<=` < `!=`.
        ("1 < 2 == 1", 0.0, 1.0),
        ("0 == 1 >= 2", 1.0, 1.0),
        ("1 >= 2 > 0", 1.0, 0.0),
        ("0 > 2 <= 1", 0.0, 1.0),
        ("2 <= 2 != 2", 0.0, 1.0),
        ("2 == 2 != 2", 0.0, 1.0),
    ];
    for (expr, expected_v5, expected_v6) in cases {
        assert_eq!(
            eval_with_version(expr, MolangVersion::V5, &mut host),
            expected_v5,
            "{expr} at V5"
        );
        assert_eq!(
            eval_with_version(expr, MolangVersion::V6, &mut host),
            expected_v6,
            "{expr} at V6"
        );
        // Printed output round-trips with identical semantics at each version.
        for (version, expected) in [
            (MolangVersion::V5, expected_v5),
            (MolangVersion::V6, expected_v6),
        ] {
            let printed = parse_expression_with_version(expr, version).to_string();
            assert_eq!(
                eval_with_version(&printed, version, &mut host),
                expected,
                "{expr} printed as {printed} at {version:?}"
            );
        }
    }
}

#[test]
fn v7_fixes_negative_division_in_evaluator_prepared_execution_and_minifier() {
    let mut host = MapHost::default();
    assert_eq!(
        eval_with_version("5 / -1", MolangVersion::V6, &mut host),
        5.0
    );
    assert_eq!(
        eval_with_version("5 / -1", MolangVersion::V7, &mut host),
        -5.0
    );
    assert_eq!(
        eval_with_version("-5 / -1", MolangVersion::V6, &mut host),
        -5.0
    );
    assert_eq!(
        eval_with_version("-5 / -1", MolangVersion::V7, &mut host),
        5.0
    );
    assert_eq!(
        eval_with_version("5 / 0", MolangVersion::V6, &mut host),
        0.0
    );
    assert_eq!(
        eval_with_version("5 / -0.00000001", MolangVersion::V6, &mut host),
        0.0
    );
    assert_eq!(
        eval_with_version("5 / -0.00000001", MolangVersion::V7, &mut host),
        0.0
    );

    // Dynamic operands through both arena and prepared execution.
    host.insert("v.x", 10.0);
    host.insert("v.y", -2.0);
    assert_eq!(
        eval_with_version("v.x / v.y", MolangVersion::V6, &mut host),
        5.0
    );
    assert_eq!(
        eval_with_version("v.x / v.y", MolangVersion::V7, &mut host),
        -5.0
    );
    assert_eq!(
        eval_with_version("v.x / -2", MolangVersion::V6, &mut host),
        5.0
    );
    assert_eq!(
        eval_with_version("v.x / -2", MolangVersion::V7, &mut host),
        -5.0
    );

    // Static folding in minifier honors V6 vs V7 division.
    let v6_const = parse_expression_with_version("5 / -1", MolangVersion::V6);
    assert_eq!(
        minify(&v6_const, &mut MinificationContext::default()).to_string(),
        "5"
    );
    let v7_const = parse_expression_with_version("5 / -1", MolangVersion::V7);
    assert_eq!(
        minify(&v7_const, &mut MinificationContext::default()).to_string(),
        "-5"
    );

    let v6_scaled = parse_expression_with_version("v.x * 2 / -4", MolangVersion::V6);
    let v6_minified = minify(&v6_scaled, &mut MinificationContext::default());
    assert_eq!(execute(&v6_minified, &mut host), MolangValue::Number(5.0));

    let v7_scaled = parse_expression_with_version("v.x * 2 / -4", MolangVersion::V7);
    let v7_minified = minify(&v7_scaled, &mut MinificationContext::default());
    assert_eq!(execute(&v7_minified, &mut host), MolangValue::Number(-5.0));
}

#[test]
fn catalog_and_language_service_respect_molang_version_boundaries() {
    // query.block_state / query.has_block_state since 1.20.10 (V9)
    for name in ["query.block_state", "query.has_block_state"] {
        assert!(definitions::query_signature_for_version(name, MolangVersion::V8).is_none());
        assert!(definitions::query_signature_for_version(name, MolangVersion::V9).is_some());
        assert!(definitions::query_signature_for_version(name, MolangVersion::V10).is_some());
    }

    // query.block_property / query.has_block_property removed in 1.20.40 (V10)
    for name in ["query.block_property", "query.has_block_property"] {
        assert!(definitions::query_signature_for_version(name, MolangVersion::V9).is_some());
        assert!(definitions::query_signature_for_version(name, MolangVersion::V10).is_none());
    }

    // query.is_scenting / is_rising / is_feeling_happy / dash_cooldown_progress removed in 1.20.50 (V11)
    for name in [
        "query.is_scenting",
        "query.is_rising",
        "query.is_feeling_happy",
        "query.dash_cooldown_progress",
    ] {
        assert!(definitions::query_signature_for_version(name, MolangVersion::V10).is_some());
        assert!(definitions::query_signature_for_version(name, MolangVersion::V11).is_none());
        assert!(definitions::query_signature(name, Some("1.20.40")).is_some());
        assert!(definitions::query_signature(name, Some("1.20.50")).is_none());
    }

    // MolangVersion::Invalid resolves no standard queries under strict checks.
    assert!(
        definitions::query_signature_for_version("query.is_baby", MolangVersion::Invalid).is_none()
    );
    let service = MolangLanguageService::default();
    let invalid_findings =
        service.findings_parsed(&parse_with_version("query.is_baby", MolangVersion::Invalid));
    assert!(
        invalid_findings
            .iter()
            .any(|f| f.code.as_deref() == Some("salp::molang::query_unavailable")),
        "{invalid_findings:?}"
    );

    // math.sign updated documentation.
    let sign_doc = definitions::documentation("math.sign").expect("math.sign doc");
    assert!(
        sign_doc.contains("Return -1 if value is negative, and 1 otherwise"),
        "{sign_doc}"
    );

    // Version-gated math functions respect target version and stay available without one.
    assert!(service.findings("math.min_angle(45)").is_empty());
    assert!(service.findings("math.inverse_lerp(0, 10, 5)").is_empty());
    assert!(service.findings("math.ease_in_quad(0, 1, 0.5)").is_empty());

    let v17_0 = MolangLanguageService::default().with_target_version(Some("1.17.0".into()));
    assert!(v17_0
        .findings("math.min_angle(45)")
        .iter()
        .any(|f| f.code.as_deref() == Some("salp::molang::math_unavailable")));
    let v17_10 = MolangLanguageService::default().with_target_version(Some("1.17.10".into()));
    assert!(v17_10.findings("math.min_angle(45)").is_empty());

    let v21_100 = MolangLanguageService::default().with_target_version(Some("1.21.100".into()));
    assert!(v21_100
        .findings("math.ease_in_quad(0, 1, 0.5)")
        .iter()
        .any(|f| f.code.as_deref() == Some("salp::molang::math_unavailable")));
    assert!(v21_100
        .findings("math.inverse_lerp(0, 10, 5)")
        .iter()
        .any(|f| f.code.as_deref() == Some("salp::molang::math_unavailable")));

    let v21_120 = MolangLanguageService::default().with_target_version(Some("1.21.120".into()));
    assert!(v21_120.findings("math.ease_in_quad(0, 1, 0.5)").is_empty());
    assert!(v21_120.findings("math.inverse_lerp(0, 10, 5)").is_empty());

    // Mid-bucket engine releases stay available inside their MolangVersion bucket.
    assert!(service
        .findings_parsed(&parse_with_version("math.min_angle(45)", MolangVersion::V0))
        .iter()
        .any(|f| f.code.as_deref() == Some("salp::molang::math_unavailable")));
    assert!(service
        .findings_parsed(&parse_with_version("math.min_angle(45)", MolangVersion::V1))
        .is_empty());
    assert!(
        definitions::query_signature_for_version("query.property", MolangVersion::V5).is_none()
    );
    assert!(
        definitions::query_signature_for_version("query.property", MolangVersion::V6).is_some()
    );
    assert!(
        definitions::query_signature_for_version("query.state_time", MolangVersion::V11).is_none()
    );
    assert!(
        definitions::query_signature_for_version("query.state_time", MolangVersion::V12).is_some()
    );
    assert!(definitions::query_signature_for_version(
        "query.leashed_entity_count",
        MolangVersion::V12
    )
    .is_some());
    assert!(service
        .findings_parsed(&parse_with_version(
            "math.ease_in_quad(0, 1, 0.5)",
            MolangVersion::V12
        ))
        .iter()
        .any(|f| f.code.as_deref() == Some("salp::molang::math_unavailable")));
    assert!(service
        .findings_parsed(&parse_with_version(
            "math.ease_in_quad(0, 1, 0.5)",
            MolangVersion::V13
        ))
        .is_empty());
}

#[test]
fn json_host_captures_versioned_expression_objects_in_walk_and_text_scan() {
    let source = r#"{
        "a": {"expression": "1 ? 2 : 3 ? 4 : 5", "version": 4},
        "b": {"version": 12, "expression": "v.x + 1"},
        "c": {"expression": "q.is_baby", "version": -1},
        "d": {"expression": "q.is_baby", "version": 1.5},
        "e": {"expression": "q.is_baby", "version": "4"},
        "f": {"expression": "q.is_baby"}
    }"#;
    let bytes = salp_json::pointer_automaton::compile_pointers(&["/*/expression"]);
    let automaton = PointerAutomaton::new(&bytes).unwrap();

    let document = salp_json::JsonDocument::parse(source);
    let walked: Vec<_> = scan_document_strings_with_automaton(&document, &automaton, |_, _| true)
        .into_iter()
        .map(|(_, e)| (e.pointer(&document).unwrap().into_owned(), e.version))
        .collect();
    let scanned: Vec<_> = scan_jsonc_strings_with_automaton(source, &automaton, |_, _| true)
        .into_iter()
        .map(|(_, e)| (e.path.as_pointer().unwrap().to_owned(), e.version))
        .collect();

    let expected = vec![
        ("/a/expression".to_owned(), Some(4)),
        ("/b/expression".to_owned(), Some(12)),
        ("/c/expression".to_owned(), Some(-1)),
        ("/d/expression".to_owned(), None),
        ("/e/expression".to_owned(), None),
        ("/f/expression".to_owned(), None),
    ];
    assert_eq!(walked, expected);
    assert_eq!(scanned, expected);
}
