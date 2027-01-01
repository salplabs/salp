use salp_molang::{
    diagnostic_from_parse, has_errors, has_warnings, line_column, parse, MolangLanguageService,
    Severity,
};
use serde_json::Value;

#[test]
fn diagnostics_matches_fixture() {
    let fixture: Value = serde_json::from_str(include_str!("fixtures/diagnostics.json"))
        .expect("diagnostics.json valid JSON");

    for case in fixture["line_column_cases"]
        .as_array()
        .expect("line_column_cases array")
    {
        let source = case["source"].as_str().expect("case.source");
        let offset = case["offset"].as_u64().expect("case.offset") as usize;
        let expected = case["expected"].as_array().expect("expected tuple");
        let expected_line = expected[0].as_u64().expect("expected_line") as usize;
        let expected_col = expected[1].as_u64().expect("expected_col") as usize;
        assert_eq!(
            line_column(source, offset),
            (expected_line, expected_col),
            "{source}"
        );
    }

    for case in fixture["recoverable_diagnostics_cases"]
        .as_array()
        .expect("recoverable_diagnostics_cases array")
    {
        let source = case["source"].as_str().expect("case.source");
        let parsed = parse(source);
        let diagnostics: Vec<_> = parsed
            .diagnostics()
            .iter()
            .map(|diagnostic| diagnostic_from_parse(source, diagnostic))
            .collect();

        let assertions = &case["assertions"];
        if let Some(v) = assertions.get("has_errors").and_then(Value::as_bool) {
            assert_eq!(has_errors(&diagnostics), v, "{source}");
        }
        if let Some(v) = assertions.get("has_warnings").and_then(Value::as_bool) {
            assert_eq!(has_warnings(&diagnostics), v, "{source}");
        }
        if assertions
            .get("all_severity_error")
            .and_then(Value::as_bool)
            == Some(true)
        {
            assert!(
                diagnostics
                    .iter()
                    .all(|diagnostic| diagnostic.severity == Severity::Error),
                "{source}"
            );
        }
        if assertions.get("all_severity_error").is_some() {
            assert!(
                diagnostics
                    .iter()
                    .all(|diagnostic| diagnostic.line >= 1 && diagnostic.column >= 1),
                "{source}"
            );
        }
    }
}

#[test]
fn bedrock_static_validations_and_pitfall_diagnostics() {
    let service = MolangLanguageService::default();
    let codes = |source: &str| -> Vec<String> {
        service
            .findings(source)
            .into_iter()
            .filter_map(|d| d.code.map(|c| c.into_owned()))
            .collect()
    };

    // Complex expressions missing trailing semicolon, or leading semicolon.
    assert!(codes("v.x = 1").contains(&"salp::molang::missing_semicolon".to_owned()));
    assert!(codes("v.x = 1; return v.x").contains(&"salp::molang::missing_semicolon".to_owned()));
    assert!(codes("v.x = 1;").is_empty());
    assert!(codes("v.x = 1; return v.x;").is_empty());
    assert!(codes("1 + 2").is_empty());
    assert!(codes("; v.x = 1;").contains(&"salp::molang::parse".to_owned()));
    assert!(!codes(";v.x;").is_empty());
    assert!(!codes(";").is_empty());

    // `??` LHS must be a direct variable (v.*, t.*, c.*), not a struct member path.
    assert!(codes("1 ?? 0").contains(&"salp::molang::invalid_coalesce".to_owned()));
    assert!(codes("q.health ?? 0").contains(&"salp::molang::invalid_coalesce".to_owned()));
    assert!(codes("(v.a + 1) ?? 0").contains(&"salp::molang::invalid_coalesce".to_owned()));
    assert!(codes("v.x.y ?? 3").contains(&"salp::molang::invalid_coalesce".to_owned()));
    assert!(codes("v.a ?? 0").is_empty());
    assert!(codes("t.a ?? 0").is_empty());
    assert!(codes("c.a ?? 0").is_empty());

    // Pointer `->` rules.
    assert!(codes("c.a->c.b->v.x").contains(&"salp::molang::invalid_redirect".to_owned()));
    assert!(codes("(c.a->c.b)->v.x").contains(&"salp::molang::invalid_redirect".to_owned()));
    assert!(codes("c.a->t.x").contains(&"salp::molang::invalid_redirect".to_owned()));
    assert!(codes("c.a->1").contains(&"salp::molang::invalid_redirect".to_owned()));
    assert!(codes("c.a->v.x = 1;").contains(&"salp::molang::invalid_redirect".to_owned()));
    assert!(codes("c.owner->v.x").is_empty());
    assert!(codes("c.owner->q.is_alive").is_empty());
    assert!(codes("c.owner->q.property('demo:mode')").is_empty());

    // Temp struct member assignment.
    assert!(codes("t.x.y = 1;").contains(&"salp::molang::invalid_assignment".to_owned()));
    assert!(codes("temp.x.y = 1;").contains(&"salp::molang::invalid_assignment".to_owned()));
    assert!(codes("t.x = 1;").is_empty());
    assert!(codes("v.x.y = 1;").is_empty());

    // Math/arithmetic on resource array access.
    assert!(
        codes("array.skins[0] * 2").contains(&"salp::molang::resource_array_arithmetic".to_owned())
    );
    assert!(
        codes("-array.skins[0]").contains(&"salp::molang::resource_array_arithmetic".to_owned())
    );
    assert!(codes("math.sin(array.skins[0])")
        .contains(&"salp::molang::resource_array_arithmetic".to_owned()));
    assert!(codes("array.skins[q.variant]").is_empty());

    // `break`/`continue` outside loops and unreachable statements.
    assert!(codes("break;").contains(&"salp::molang::invalid_loop_control".to_owned()));
    assert!(codes("continue;").contains(&"salp::molang::invalid_loop_control".to_owned()));
    assert!(codes("loop(3, { v.x == 1 ? break; v.x = v.x + 1; });").is_empty());
    assert!(codes("loop(3, { break; v.x = 1; });")
        .contains(&"salp::molang::unreachable_statement".to_owned()));
    assert!(codes("return 1; v.x = 2;").contains(&"salp::molang::unreachable_statement".to_owned()));

    // `math.lerp_rotate` flagged suggesting `math.lerprotate`, and `math.min`/`math.max` arity.
    let lerp_rotate = service.findings("math.lerp_rotate(0, 90, 0.5)");
    assert!(
        lerp_rotate
            .iter()
            .any(|d| d.code.as_deref() == Some("salp::molang::unknown_math")
                && d.message.contains("math.lerprotate")),
        "{lerp_rotate:?}"
    );
    assert!(codes("math.lerprotate(0, 90, 0.5)").is_empty());
    assert!(codes("math.min(1)").contains(&"salp::molang::missing_argument".to_owned()));
    assert!(codes("math.min(1, 2, 3)").contains(&"salp::molang::unexpected_argument".to_owned()));
    assert!(codes("math.max(1, 2, 3)").contains(&"salp::molang::unexpected_argument".to_owned()));
    assert!(codes("math.min(1, 2)").is_empty());

    // `math.sign(x) + offset` / `math.sign(x) * scale + offset` warning lint.
    let sign_offset = service.findings("math.sign(v.x) + 1");
    assert!(
        sign_offset
            .iter()
            .any(|d| d.code.as_deref() == Some("salp::molang::sign_post_op")
                && d.severity == salp_text::Severity::Warning),
        "{sign_offset:?}"
    );
    assert!(codes("math.sign(v.x) * 2 + 1").contains(&"salp::molang::sign_post_op".to_owned()));
    assert!(codes("t.s = math.sign(v.x); return t.s + 1;").is_empty());
}
