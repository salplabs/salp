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

fn loot(functions: Value, conditions: Value) -> Value {
    json!({"pools": [{"conditions": conditions, "entries": [{
        "type": "item", "name": "minecraft:stone", "functions": functions
    }]}]})
}

#[test]
fn vanilla_loot_functions_keep_constraints_for_both_namespaces() {
    let catalog = BedrockCatalog::bundled().unwrap();
    for prefix in ["", "minecraft:"] {
        let functions = json!([
            {"function": format!("{prefix}set_count"), "count": {"min": 1, "max": 3}},
            {"function": format!("{prefix}set_damage"), "damage": 0.5},
            {"function": format!("{prefix}set_data"), "data": 1},
            {"function": format!("{prefix}set_data_from_color_index")},
            {"function": format!("{prefix}enchant_randomly"), "treasure": true},
            {"function": format!("{prefix}explosion_decay")},
            {"function": format!("{prefix}random_aux_value"), "values": {"min": 0, "max": 6}},
            {"function": format!("{prefix}random_aux_val"), "values": {"min": 0, "max": 6}},
            {"function": format!("{prefix}set_banner_details"), "type": 1},
            {"function": format!("{prefix}set_potion"), "id": "water_breathing"},
            {"function": format!("{prefix}set_stew_effect"), "effects": [{"id": 0}]},
            {"function": format!("{prefix}set_ominous_bottle_amplifier"), "amplifier": {"min": 0, "max": 1}},
            {"function": format!("{prefix}set_ominous_bottle_amplifier"), "amplifier": 2},
            {"function": format!("{prefix}set_armor_trim"), "material": "copper", "pattern": "bolt"}
        ]);
        assert_valid(&catalog, "lootTable", &loot(functions, json!([])));
        for (name, property, value) in [
            ("set_count", "count", json!({"min": false})),
            ("enchant_randomly", "treasure", json!(1)),
            ("set_banner_details", "type", json!(2)),
            ("random_aux_value", "values", json!({"min": "zero"})),
            ("set_potion", "id", json!(42)),
            ("set_stew_effect", "effects", json!([{"id": "zero"}])),
            (
                "set_ominous_bottle_amplifier",
                "amplifier",
                json!({"min": false}),
            ),
            ("set_ominous_bottle_amplifier", "amplifier", json!(5)),
            (
                "set_ominous_bottle_amplifier",
                "amplifier",
                json!({"min": 0, "max": 5}),
            ),
            ("set_potion", "id", json!("not_a_potion")),
            ("set_armor_trim", "material", json!(0)),
        ] {
            let mut function = json!({"function": format!("{prefix}{name}")});
            function[property] = value;
            assert_invalid(&catalog, "lootTable", &loot(json!([function]), json!([])));
        }
    }
    assert_invalid(
        &catalog,
        "lootTable",
        &loot(json!([{"function": "unknown"}]), json!([])),
    );
}

#[test]
fn vanilla_loot_conditions_keep_typed_payloads() {
    let catalog = BedrockCatalog::bundled().unwrap();
    for prefix in ["", "minecraft:"] {
        let conditions = json!([
            {"condition": format!("{prefix}killed_by_entity"), "entity_type": "minecraft:skeleton"},
            {"condition": format!("{prefix}damaged_by_entity"), "entity_type": "minecraft:player"},
            {"condition": format!("{prefix}entity_killed"), "entity_type": "minecraft:slime"},
            {"condition": format!("{prefix}passenger_of_entity"), "entity_type": "minecraft:chicken"},
            {"condition": format!("{prefix}has_variant"), "value": 0},
            {"condition": format!("{prefix}is_baby")},
            {"condition": format!("{prefix}bool_property"), "domain": "minecraft:has_flower", "value": true}
        ]);
        assert_valid(&catalog, "lootTable", &loot(json!([]), conditions));
        for condition in [
            json!({"condition": format!("{prefix}has_variant"), "value": "zero"}),
            json!({"condition": format!("{prefix}bool_property"), "value": 1}),
            json!({"condition": format!("{prefix}entity_killed"), "entity_type": false}),
            json!({"condition": format!("{prefix}random_chance"), "chance": false}),
        ] {
            assert_invalid(&catalog, "lootTable", &loot(json!([]), json!([condition])));
        }
    }
    assert_invalid(
        &catalog,
        "lootTable",
        &loot(json!([]), json!([{"condition": "unknown"}])),
    );
}

#[test]
fn vanilla_empty_loot_and_bonus_rolls_are_supported_without_accepting_java_metadata() {
    let catalog = BedrockCatalog::bundled().unwrap();
    assert_valid(&catalog, "lootTable", &json!({}));
    for rolls in [json!(0), json!({"min": 0, "max": 1})] {
        assert_valid(
            &catalog,
            "lootTable",
            &json!({"pools": [{"bonus_rolls": rolls}]}),
        );
    }
    for document in [
        json!({"pools": [{"bonus_rolls": false}]}),
        json!({"pools": false}),
        json!({"typo": []}),
        json!({"type": "minecraft:chest", "pools": []}),
    ] {
        assert_invalid(&catalog, "lootTable", &document);
    }
}

#[test]
fn vanilla_exploration_map_destinations_are_supported() {
    let catalog = BedrockCatalog::bundled().unwrap();
    for destination in [
        "abandoned_camp_dappled_forest",
        "abandoned_camp_bamboo_jungle",
        "abandoned_camp_cherry_grove",
        "abandoned_camp_birch_forest",
        "abandoned_camp_flower_forest",
        "abandoned_camp_pale_garden",
        "abandoned_camp_swampland",
        "abandoned_camp_extreme_hills_plus_trees",
        "trial_chambers",
        "jungle_temple",
        "buried_mineshaft",
        "buried_ancient_city",
        "desert_pyramid",
        "warm_ocean_ruins",
    ] {
        assert_valid(
            &catalog,
            "lootTable",
            &loot(
                json!([{
                    "function": "exploration_map", "destination": destination
                }]),
                json!([]),
            ),
        );
    }
    assert_invalid(
        &catalog,
        "lootTable",
        &loot(
            json!([{
                "function": "minecraft:exploration_map", "destination": "not_a_structure"
            }]),
            json!([]),
        ),
    );
}

#[test]
fn vanilla_herds_accept_objects_and_arrays_but_validate_each_entry() {
    let catalog = BedrockCatalog::bundled().unwrap();
    let document = |herd: Value| {
        json!({
            "format_version": "1.17.0", "minecraft:spawn_rules": {
                "description": {"identifier": "minecraft:tropicalfish", "population_control": "water_animal"},
                "conditions": [{"minecraft:herd": herd}]
            }
        })
    };
    let herd = json!({"min_size": 3, "max_size": 5, "event": "minecraft:become_clownfish"});
    assert_valid(&catalog, "spawnRule", &document(herd.clone()));
    assert_valid(&catalog, "spawnRule", &document(json!([herd])));
    for herd in [
        json!([{"min_size": "three"}]),
        json!([{"typo": 1}]),
        json!([false]),
    ] {
        assert_invalid(&catalog, "spawnRule", &document(herd));
    }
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
fn vanilla_v2_manifest_optimization_version_is_semantic_version_text() {
    let catalog = BedrockCatalog::bundled().unwrap();
    let document = |version: Value| {
        json!({
            "format_version": 2,
            "header": {"name": "Vanilla", "description": "Vanilla", "uuid": "example",
                "version": [0, 0, 1], "min_engine_version": [1, 13, 0], "pack_optimization_version": version},
            "modules": [{"type": "data", "uuid": "module", "version": [0, 0, 1]}]
        })
    };
    assert_valid(&catalog, "manifest", &document(json!("0.1.0")));
    assert_invalid(&catalog, "manifest", &document(json!([0, 1, 0])));
    assert_invalid(&catalog, "manifest", &document(json!("not-a-version")));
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
