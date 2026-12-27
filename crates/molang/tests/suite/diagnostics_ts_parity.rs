use salp_molang::{
    create_diagnostic, format_diagnostic, format_diagnostics, has_errors, has_warnings,
    line_column, parse_help, Severity,
};

#[test]
fn line_column_matches_typescript_utils() {
    assert_eq!(line_column("test expression", 0), (1, 1));
}

#[test]
fn create_diagnostic_includes_all_fields() {
    let diagnostic = create_diagnostic(
        "Test error",
        0..4,
        "test",
        Severity::Warning,
        Some("Help text".into()),
    );
    assert_eq!(diagnostic.severity, Severity::Warning);
    assert_eq!(diagnostic.message, "Test error");
    assert_eq!(diagnostic.help.as_deref(), Some("Help text"));
    assert_eq!(diagnostic.line, 1);
    assert_eq!(diagnostic.column, 1);
}

#[test]
fn detects_errors_and_warnings_in_mixed_diagnostics() {
    let diagnostics = vec![
        create_diagnostic("Error 1", 0..1, "x", Severity::Error, None),
        create_diagnostic("Warning 1", 1..2, "x", Severity::Warning, None),
        create_diagnostic("Error 2", 2..3, "x", Severity::Error, None),
    ];
    assert!(has_errors(&diagnostics));
    assert!(has_warnings(&diagnostics));
}

#[test]
fn format_helpers_include_messages_and_sort() {
    let source = "line1\ntest1 test2";
    let diagnostics = vec![
        create_diagnostic("Error 2", 11..16, source, Severity::Error, None),
        create_diagnostic("Error 1", 6..11, source, Severity::Error, None),
    ];
    let one = format_diagnostic(source, &diagnostics[0]);
    assert!(one.contains("[ERROR]"));
    assert!(one.contains("Error 2"));

    let all = format_diagnostics(source, &diagnostics);
    assert!(all.find("Error 1").unwrap() < all.find("Error 2").unwrap());
    assert!(format_diagnostics(source, &[]).is_empty());
}

#[test]
fn parse_help_covers_common_failures() {
    assert_eq!(
        parse_help("unterminated string literal"),
        Some("close the string with a matching `'`")
    );
    assert_eq!(
        parse_help("expected `)`"),
        Some("add the closing parenthesis")
    );
}
