use salp_molang::MolangLanguageService;
use salp_text::Severity;

#[test]
fn spell_color_members_are_typed_catalog_values_not_unknown_queries() {
    let service = MolangLanguageService::default();
    for field in ["r", "g", "b", "a"] {
        let expression = format!("query.spellcolor.{field}");
        assert!(service.findings(&expression).is_empty(), "{expression}");
    }
    assert!(service
        .findings("query.spellcolor.typo")
        .iter()
        .any(|finding| finding.message.contains("unknown Molang query")));
}

#[test]
fn equipped_item_query_accepts_documented_numeric_string_and_default_slots() {
    let service = MolangLanguageService::default();
    for expression in [
        "query.is_item_equipped(0)",
        "query.is_item_equipped(1)",
        "query.is_item_equipped('main_hand')",
        "query.is_item_equipped('off_hand')",
        "query.is_item_equipped()",
    ] {
        let findings = service.findings(expression);
        assert!(
            findings
                .iter()
                .all(|finding| finding.severity != Severity::Error),
            "{expression}: {findings:?}"
        );
    }
    for expression in [
        "query.is_item_equipped([0, 1])",
        "query.is_item_equipped(0, 1)",
        "query.block_state(0)",
    ] {
        assert!(
            service
                .findings(expression)
                .iter()
                .any(|finding| finding.severity == Severity::Error),
            "{expression}"
        );
    }
}
