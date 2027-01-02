use salp_molang::{execute, expression_is_static, parse, MapHost, MolangEngine};

#[test]
fn cached_engine_folds_static_expressions() {
    let mut engine = MolangEngine::with_cache(true);
    let mut host = MapHost::default();
    let first = engine.execute("1 + 2 * 3", &mut host);
    assert_eq!(first.number(), 7.0);
    let parsed = parse("1 + 2 * 3").expression;
    assert!(expression_is_static(&parsed));
    for _ in 0..2 {
        assert_eq!(engine.parse("1 + 2 * 3").records(), parsed.records());
    }
    let second = engine.execute("1 + 2 * 3", &mut host);
    assert_eq!(second.number(), 7.0);
}

#[test]
fn cached_engine_reuses_dynamic_ast() {
    let mut engine = MolangEngine::with_cache(true);
    let mut host = MapHost::default();
    host.insert("query.life_time", 2.0);
    let first = engine.execute("query.life_time * 2", &mut host);
    assert_eq!(first.number(), 4.0);
    host.insert("query.life_time", 3.0);
    let second = engine.execute("query.life_time * 2", &mut host);
    assert_eq!(second.number(), 6.0);
}

#[test]
fn engine_parse_caches_without_eval_when_requested() {
    let mut engine = MolangEngine::with_cache(true);
    let expression = engine.parse("query.life_time");
    assert!(matches!(
        expression.root().kind(),
        salp_molang::MolangKind::Path(_)
    ));
    let cached = engine.parse("query.life_time");
    assert_eq!(cached.to_string(), expression.to_string());
}

#[test]
fn engine_diagnostics_for_invalid_source() {
    let mut engine = MolangEngine::new();
    let diagnostics = engine.diagnostics_for("v.x=@;");
    assert!(diagnostics
        .iter()
        .any(|diagnostic| diagnostic.message.contains("tokenize")));
}

#[test]
fn engine_positions_match_individual_diagnostics_in_emission_order() {
    let mut engine = MolangEngine::new();
    for source in ["v.x = ;\r\n'🐟é' @ #\nπ", "@; @; @;", "math.sin((", "v.x"] {
        let document = salp_molang::parse_expression(source);
        let expected: Vec<_> = document
            .issues()
            .iter()
            .map(|issue| salp_molang::diagnostic_from_parse(source, issue))
            .collect();
        assert_eq!(engine.diagnostics_for(source), expected, "{source:?}");
        assert_eq!(engine.diagnostics(), expected);
    }
}

#[test]
fn math_call_is_bound_at_parse_time() {
    let parsed = parse("math.sin(90)").expression;
    assert!(matches!(
        parsed.root().kind(),
        salp_molang::MolangKind::MathCall { .. }
    ));
    let value = execute(&parsed, &mut MapHost::default());
    assert!((value.number() - 1.0).abs() < f64::EPSILON);
}

#[test]
fn cache_keeps_the_type_of_static_results() {
    let mut engine = MolangEngine::with_cache(true);
    let mut host = MapHost::default();
    for source in ["'red'", "[1,2]"] {
        let expected = execute(&parse(source).expression, &mut host);
        for _ in 0..2 {
            assert_eq!(engine.execute(source, &mut host), expected, "{source}");
        }
    }
}

#[test]
fn cache_hits_report_only_current_diagnostics() {
    let mut engine = MolangEngine::with_cache(true);
    let mut host = MapHost::default();
    let bad = "v.x=@;";
    let expected = MolangEngine::new().diagnostics_for(bad);
    assert!(!expected.is_empty());
    engine.parse("v.x");
    engine.execute("42", &mut host);
    for _ in 0..2 {
        engine.parse(bad);
        assert_eq!(engine.diagnostics(), expected);
        engine.parse("v.x");
        assert!(engine.diagnostics().is_empty());
        engine.execute(bad, &mut host);
        assert_eq!(engine.diagnostics(), expected);
        engine.execute("42", &mut host);
        assert!(engine.diagnostics().is_empty());
    }
}

#[test]
fn math_binding_requires_an_exact_member_path() {
    let source = "math.sin.typo(90)";
    let parsed = parse(source).expression;
    assert_eq!(execute(&parsed, &mut MapHost::default()).number(), 0.0);
    assert_eq!(parsed.to_string(), source);
    assert!(salp_molang::MathBuiltin::from_path(&["math", "sin", "typo"]).is_none());
    assert!(salp_molang::MolangLanguageService::default()
        .diagnostics(source)
        .iter()
        .any(|d| d.message.contains("math.sin.typo")));
}
