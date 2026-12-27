use salp_molang::{diagnostic_from_parse, has_errors, has_warnings, line_column, parse, Severity};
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
