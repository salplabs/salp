use super::{tests::valid as assert_valid, BedrockCatalog};
use serde_json::{json, Value};

fn assert_invalid(catalog: &BedrockCatalog, definition: &str, document: &Value) {
    assert!(
        !catalog
            .validate_value(definition, document)
            .unwrap()
            .is_empty(),
        "{definition} accepted {document}"
    );
}

#[test]
fn vanilla_navigation_and_numeric_string_inventory_slots_remain_typed() {
    let catalog = BedrockCatalog::bundled().unwrap();
    for version in [
        "1.20.80", "1.21.0", "1.21.80", "1.21.90", "1.21.110", "1.26.50",
    ] {
        let document = |slot: Value, door: Value| {
            json!({
                "format_version": version, "minecraft:entity": {
                    "description": {"identifier": "example:horse"}, "components": {
                        "minecraft:interact": {"interactions": [{"equip_item_slot": slot}]},
                        "minecraft:navigation.walk": {"using_door_annotation": door}
                    }
                }
            })
        };
        for slot in [
            json!("0"),
            json!("1"),
            json!("12"),
            json!(0),
            json!("slot.armor.head"),
        ] {
            assert_valid(&catalog, "entity", &document(slot, json!(true)));
        }
        for slot in [json!("-1"), json!("1.5"), json!("typo"), json!(false)] {
            assert_invalid(&catalog, "entity", &document(slot, json!(true)));
        }
        assert_invalid(&catalog, "entity", &document(json!("0"), json!("true")));
    }
}

#[test]
fn vanilla_content_mistakes_still_produce_diagnostics() {
    let catalog = BedrockCatalog::bundled().unwrap();
    assert_invalid(
        &catalog,
        "clientBlock",
        &json!({"coral_block": {"sounds": "stone"}}),
    );
    assert_invalid(
        &catalog,
        "entity",
        &json!({
            "format_version": "1.26.0", "minecraft:entity": {
                "description": {"identifier": "minecraft:donkey"},
                "components": {"minecraft:breedable": {"breeds_with": {"minecraft:horse": {}}}}
            }
        }),
    );
}
