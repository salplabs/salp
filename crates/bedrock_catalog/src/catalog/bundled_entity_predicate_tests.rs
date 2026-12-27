use super::*;
use crate::BedrockProjectSettings;

#[test]
fn ordinary_entity_validates_with_experimental_features_disabled() {
    let catalog = BedrockCatalog::bundled().unwrap();
    let context = crate::BedrockSchemaContext::new(
        BedrockProjectSettings {
            namespace: Some("demo".into()),
            target_version: Some("1.21.90".into()),
            ..Default::default()
        },
        Default::default(),
        Default::default(),
        None,
        Default::default(),
    );
    let context = catalog.validation_context(std::sync::Arc::new(context));
    let entity = serde_json::json!({
        "format_version": "1.21.0",
        "minecraft:entity": {
            "description": { "identifier": "demo:foo", "is_spawnable": true, "is_summonable": true },
            "components": {}
        }
    });
    let findings = catalog
        .resolve_schema("entity", Some(&context))
        .and_then(|schema| schema.validate_value(&entity))
        .unwrap();
    assert!(findings.is_empty(), "{findings:?}");
}
