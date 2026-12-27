use super::TestValidator;

#[test]
fn disabled_predicates_do_not_reject_the_containing_object() {
    for enabled in [false, true] {
        let schema = serde_json::json!({
            "definitions": { "feature": enabled },
            "if": { "$ref": "#/definitions/feature" },
            "then": { "required": ["experimental"] }
        });
        let validator = TestValidator::new(&schema);
        assert_eq!(validator.is_valid(&serde_json::json!({})), !enabled);
        assert!(validator.is_valid(&serde_json::json!({ "experimental": true })));
    }
}
