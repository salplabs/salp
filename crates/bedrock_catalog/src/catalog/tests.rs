use super::{
    collect_enum_values, dedup_json_values, specialize_format_version_schema, BedrockCatalog,
    BedrockCompletionTarget, BedrockDynamicProperty, CompletionValueMetadataBuilder,
    EmbeddedLanguageActivation, EmbeddedMcfunctionLeadingSlash, SchemaMetadata, TestValidator,
    MAX_SCHEMA_PROPERTY_TRAVERSAL_NODES,
};
use salp_json::{JsonPathSegment, Severity};

use salp_bedrock_data::BedrockDataHandle;
use serde_json::{json, Value};
use std::collections::{BTreeMap, BTreeSet, HashSet};
use std::sync::Arc;

use crate::schema_ir::SchemaArc;

/// `value` compiled as a standalone schema, for calls that read the IR.
fn ir(value: &Value) -> SchemaArc {
    SchemaArc::from_value(value)
}

fn catalog() -> BedrockCatalog {
    BedrockCatalog::bundled().unwrap()
}

/// A source's value, for assertions over projected schemas.
fn parse_jsonc(source: &str) -> Result<Value, salp_json::JsonParseError> {
    salp_json::JsonDocument::parse_strict(source, None)
        .map(|document| document.root_value().unwrap())
}

fn entity_properties(
    catalog: &BedrockCatalog,
    path: &[JsonPathSegment],
    format_version: &str,
) -> Vec<super::BedrockSchemaProperty> {
    catalog
        .resolve_schema("entity", None)
        .and_then(|schema| {
            schema.properties(
                path,
                Some(&json!({ "format_version": format_version })),
                false,
            )
        })
        .unwrap()
}

fn validation_codes(
    catalog: &BedrockCatalog,
    definition: &str,
    document: &Value,
) -> Vec<(String, String)> {
    catalog
        .validate_value(definition, document)
        .unwrap()
        .into_iter()
        .map(|finding| (finding.instance_path, finding.code))
        .collect()
}

fn entity_components() -> (Value, [JsonPathSegment; 2]) {
    let instance = json!({
        "format_version": "1.21.0",
        "minecraft:entity": {
            "description": { "identifier": "demo:entity" },
            "components": {}
        }
    });
    let path = [
        JsonPathSegment::Property("minecraft:entity".into()),
        JsonPathSegment::Property("components".into()),
    ];
    (instance, path)
}

pub(super) fn valid(catalog: &BedrockCatalog, definition: &str, document: &Value) {
    let findings = catalog.validate_value(definition, document).unwrap();
    assert!(
        findings.is_empty(),
        "{definition}: {document}: {findings:?}"
    );
}

pub(super) fn invalid(catalog: &BedrockCatalog, definition: &str, document: &Value) {
    assert!(
        !catalog
            .validate_value(definition, document)
            .unwrap()
            .is_empty(),
        "{definition}: {document}"
    );
}

#[test]
fn validation_can_retain_an_inline_integer_fragment() {
    let catalog = catalog();
    let schema = catalog
        .resolve_schema(
            "bedrock/schema/block/components/vector.json#/minItems",
            None,
        )
        .unwrap();
    assert_eq!(
        schema.root_schema_arc(true).unwrap().get().as_u64(),
        Some(3)
    );
}

#[test]
fn manifest_translation_schema_matches_literal_text() {
    let catalog = catalog();
    let schema = catalog
        .schemas
        .projected("bedrock/schema/general/reference/translationKey.json", true)
        .unwrap();
    assert_eq!(
        catalog.schema_matches_instance(
            schema,
            "bedrock/schema/general/reference/translationKey.json",
            &json!("Hello there"),
            &mut HashSet::new(),
        ),
        Some(true)
    );
    assert_eq!(
        catalog.schema_matches_instance(
            schema,
            "bedrock/schema/general/reference/translationKey.json",
            &json!("pack.name"),
            &mut HashSet::new(),
        ),
        Some(true)
    );
}

#[test]
fn client_block_headers_and_dynamic_entries_validate_and_offer_properties() {
    let catalog = catalog();
    let schema = catalog.resolve_schema("clientBlock", None).unwrap();
    let document = json!({
        "format_version": "1.21.40",
        "example:crystal": { "sound": "stone", "textures": "crystal" }
    });
    let findings = schema.validate_value(&document).unwrap();
    assert!(
        findings.is_empty(),
        "unexpected client block findings: {findings:?}"
    );

    let properties = schema
        .properties(
            &[JsonPathSegment::Property("example:crystal".into())],
            Some(&document),
            false,
        )
        .unwrap();
    assert!(properties.iter().any(|property| property.name == "sound"));
    assert!(properties
        .iter()
        .any(|property| property.name == "textures"));
    let header_properties = schema
        .properties(
            &[JsonPathSegment::Property("format_version".into())],
            Some(&document),
            false,
        )
        .unwrap();
    assert!(!header_properties
        .iter()
        .any(|property| property.name == "sound"));

    for invalid in [
        json!({ "format_version": {} }),
        json!({ "format_version": "1.21.40", "example:crystal": "stone" }),
        json!({ "format_version": "1.21.40", "example:crystal": { "sound": true } }),
        json!({ "format_version": "1.21.40", "example:crystal": { "unexpected": true } }),
    ] {
        assert!(
            !schema.validate_value(&invalid).unwrap().is_empty(),
            "accepted {invalid}"
        );
    }
}

#[test]
fn client_biome_schemas_check_water_opacity() {
    let catalog = catalog();
    let document = |version: &str, opacity: f64| {
        json!({
            "format_version": version,
            "minecraft:client_biome": {
                "description": { "identifier": "example:meadow" },
                "components": {
                    "minecraft:water_appearance": { "surface_color": "#3f76e4", "surface_opacity": opacity }
                }
            }
        })
    };
    // Vanilla's warm ocean uses the opacity in a 1.21.40 file.
    for version in ["1.21.40", "1.21.60", "1.21.90", "1.21.130"] {
        for opacity in [0.0, 0.65, 1.0] {
            let findings = catalog
                .validate_value("clientBiome", &document(version, opacity))
                .unwrap();
            assert!(
                findings.is_empty(),
                "unexpected {version} findings: {findings:?}"
            );
        }
        for opacity in [-0.1, 1.1] {
            assert!(!catalog
                .validate_value("clientBiome", &document(version, opacity))
                .unwrap()
                .is_empty());
        }
    }
}

#[test]
fn tellraw_schema_accepts_documented_raw_message_forms() {
    let catalog = catalog();
    let reference = "/data/bedrock/schema/general/tellraw.json";
    let valid = json!({
        "rawtext": [
            { "text": "Hello" },
            { "translate": "chat.type.text", "with": ["Alice", "Hello"] },
            { "translate": "chat.type.text", "with": {
                "rawtext": [{ "selector": "@s" }]
            } },
            { "score": { "name": "@s", "objective": "points" } }
        ]
    });
    let findings = catalog
        .resolve_schema(reference, None)
        .and_then(|schema| schema.validate_value(&valid))
        .unwrap();
    assert!(findings.is_empty(), "unexpected findings: {findings:?}");
    let node_properties = catalog
        .resolve_schema(reference, None)
        .and_then(|schema| {
            schema.properties(
                &[
                    JsonPathSegment::Property("rawtext".into()),
                    JsonPathSegment::ArrayIndex(0),
                ],
                None::<&serde_json::Value>,
                false,
            )
        })
        .unwrap();
    let text_property = node_properties
        .iter()
        .find(|property| property.name == "text")
        .expect("text node property");
    assert_eq!(
        text_property.description.as_deref(),
        Some("Text displayed literally in the message.")
    );
    let nested_properties = catalog
        .resolve_schema(reference, None)
        .and_then(|schema| {
            schema.properties(
                &[
                    JsonPathSegment::Property("rawtext".into()),
                    JsonPathSegment::ArrayIndex(0),
                    JsonPathSegment::Property("with".into()),
                ],
                None::<&serde_json::Value>,
                false,
            )
        })
        .unwrap();
    assert!(nested_properties
        .iter()
        .any(|property| property.name == "rawtext"));
    let empty_object = json!({});
    let recovered_nested_properties = catalog
        .resolve_schema(reference, None)
        .and_then(|schema| {
            schema.properties(
                &[
                    JsonPathSegment::Property("rawtext".into()),
                    JsonPathSegment::ArrayIndex(0),
                    JsonPathSegment::Property("with".into()),
                ],
                Some(&empty_object),
                false,
            )
        })
        .unwrap();
    assert!(recovered_nested_properties
        .iter()
        .any(|property| property.name == "rawtext"));

    let invalid = json!({
        "rawtext": [
            { "text": "Hello", "unexpected": true },
            { "text": "Hello", "with": ["not allowed"] }
        ]
    });
    assert!(!catalog
        .resolve_schema(reference, None)
        .and_then(|schema| schema.validate_value(&invalid))
        .unwrap()
        .is_empty());
}

#[test]
fn classifies_and_validates_a_manifest() {
    let catalog = catalog();
    assert_eq!(catalog.classify("manifest.json", "{}"), Some("manifest"));
    let findings = catalog.validate_value("manifest", &json!({})).unwrap();
    assert!(findings
        .iter()
        .any(|finding| finding.message.contains("Missing required property")));
}

#[test]
fn newer_bedrock_formats_validate_native_components() {
    let catalog = catalog();
    let block = json!({
        "format_version": "1.26.50",
        "minecraft:block": {
            "description": {
                "identifier": "demo:horizontal_block",
                "traits": {
                    "minecraft:multi_block": {
                        "enabled_states": ["minecraft:multi_block_part"],
                        "parts": 2,
                        "direction": "east"
                    }
                }
            },
            "components": {
                "minecraft:instrument_sound": { "up": "note.harp" },
                "minecraft:block_entity": { "dynamic_properties": true },
                "minecraft:movable": { "movement_type": "immovable" }
            }
        }
    });
    let findings = catalog.validate_value("block", &block).unwrap();
    assert!(
        findings.is_empty(),
        "unexpected block findings: {findings:?}"
    );

    let preview_block = json!({
        "format_version": "1.26.70",
        "minecraft:block": {
            "description": { "identifier": "demo:preview_collision" },
            "components": {
                "minecraft:collision_box": [
                    { "min": [0, 0, 0], "max": [16, 24, 16] }
                ],
                "minecraft:block_entity": {
                    "dynamic_properties": true,
                    "entity_storage": true
                }
            }
        }
    });
    let findings = catalog.validate_value("block", &preview_block).unwrap();
    assert!(
        findings.is_empty(),
        "unexpected preview findings: {findings:?}"
    );
    let mut previous_format = preview_block.clone();
    previous_format["format_version"] = json!("1.26.60");
    assert!(!catalog
        .validate_value("block", &previous_format)
        .unwrap()
        .is_empty());

    let legacy_collision = json!({
        "format_version": "1.26.60",
        "minecraft:block": {
            "description": { "identifier": "demo:legacy_collision" },
            "components": {
                "minecraft:collision_box": { "origin": [0, 0, 0], "size": [16, 16, 16] }
            }
        }
    });
    assert!(!catalog
        .validate_value("block", &legacy_collision)
        .unwrap()
        .is_empty());

    let feature = json!({
        "format_version": "1.26.40",
        "minecraft:multi_block_feature": {
            "description": { "identifier": "demo:horizontal_feature" },
            "places_block": "demo:horizontal_block",
            "randomize_rotation": true,
            "enforce_placement_rules": true,
            "may_replace": ["minecraft:air"]
        }
    });
    let findings = catalog.validate_value("feature", &feature).unwrap();
    assert!(
        findings.is_empty(),
        "unexpected feature findings: {findings:?}"
    );

    let entity = json!({
        "format_version": "1.26.30",
        "minecraft:entity": {
            "description": { "identifier": "demo:bouncy" },
            "components": {
                "minecraft:bounciness": { "value": 0.98 },
                "minecraft:air_drag_modifier": { "value": 0.6 },
                "minecraft:uses_uniform_air_drag": {},
                "minecraft:area_attack": { "use_self_as_damage_source": false },
                "minecraft:pushable_by_entity": {
                    "presets": [{ "push_mode": "none" }]
                },
                "minecraft:projectile": { "should_bounce": true }
            }
        }
    });
    let findings = catalog.validate_value("entity", &entity).unwrap();
    assert!(
        findings.is_empty(),
        "unexpected entity findings: {findings:?}"
    );

    let migrated_projectile = json!({
        "format_version": "1.26.40",
        "minecraft:entity": {
            "description": { "identifier": "demo:migrated_projectile" },
            "components": {
                "minecraft:projectile": {
                    "should_bounce": "if_no_damage_dealt",
                    "on_hit": {
                        "impact_damage": {
                            "ceil_pre_critical_damage": true,
                            "difficulty_randomization": "additive",
                            "power_multiplier": 0
                        }
                    }
                },
                "minecraft:behavior.ranged_attack": {
                    "attack_interval": { "min": 1.5, "max": 3 }
                }
            }
        }
    });
    let findings = catalog
        .validate_value("entity", &migrated_projectile)
        .unwrap();
    assert!(
        findings.is_empty(),
        "unexpected migration findings: {findings:?}"
    );

    let legacy_timer = json!({
        "format_version": "1.26.40",
        "minecraft:entity": {
            "description": { "identifier": "demo:legacy_timer" },
            "components": {
                "minecraft:timer": { "time": 2.5 },
                "minecraft:movement.jump": { "jump_delay": [1, 3] },
                "minecraft:economy_trade_table": { "cured_discount": [-5, -20] }
            }
        }
    });
    assert!(catalog
        .validate_value("entity", &legacy_timer)
        .unwrap()
        .is_empty());

    let migrated_timer = json!({
        "format_version": "1.26.50",
        "minecraft:entity": {
            "description": { "identifier": "demo:migrated_timer" },
            "components": {
                "minecraft:timer": { "time": { "min": 1, "max": 3 } },
                "minecraft:projectile": {
                    "should_bounce": "no",
                    "anchor": "origin",
                    "on_hit": { "impact_damage": { "damage": { "min": 1, "max": 3 } } }
                },
                "minecraft:interact": { "interactions": [] }
            }
        }
    });
    assert!(catalog
        .validate_value("entity", &migrated_timer)
        .unwrap()
        .is_empty());

    let legacy_timer_after_migration = json!({
        "format_version": "1.26.50",
        "minecraft:entity": {
            "description": { "identifier": "demo:old_migrated_timer" },
            "components": { "minecraft:timer": { "time": 2.5 } }
        }
    });
    assert!(!catalog
        .validate_value("entity", &legacy_timer_after_migration)
        .unwrap()
        .is_empty());

    let preview_timer = json!({
        "format_version": "1.26.60",
        "minecraft:entity": {
            "description": { "identifier": "demo:preview_timer" },
            "components": {
                "minecraft:timer": { "time": { "min": 1, "max": 3 } },
                "minecraft:movement.jump": { "jump_delay": { "min": 1, "max": 3 } },
                "minecraft:economy_trade_table": {
                    "cured_discount": { "min": -5, "max": -20 }
                }
            }
        }
    });
    assert!(catalog
        .validate_value("entity", &preview_timer)
        .unwrap()
        .is_empty());

    let old_timer_in_preview = json!({
        "format_version": "1.26.60",
        "minecraft:entity": {
            "description": { "identifier": "demo:old_timer" },
            "components": { "minecraft:timer": { "time": 2.5 } }
        }
    });
    assert!(!catalog
        .validate_value("entity", &old_timer_in_preview)
        .unwrap()
        .is_empty());

    let height_filter = json!({
        "format_version": "1.26.30",
        "minecraft:height_difference_filter_feature": {
            "description": { "identifier": "demo:near_cliff" },
            "places_feature": "demo:flowers",
            "min_required_downward_height_diff": 5,
            "search_radius": 5
        }
    });
    assert!(catalog
        .validate_value("feature", &height_filter)
        .unwrap()
        .is_empty());

    let empty_item = json!({
        "format_version": "1.26.30",
        "minecraft:item": {
            "description": { "identifier": "demo:empty" },
            "components": {}
        }
    });
    assert!(!catalog
        .validate_value("item", &empty_item)
        .unwrap()
        .is_empty());
}

#[test]
fn current_preview_schemas_preserve_format_and_experiment_boundaries() {
    let catalog = catalog();
    let preview = |experiments: &[&str]| {
        catalog.validation_context(std::sync::Arc::new(crate::BedrockSchemaContext::new(
            crate::BedrockProjectSettings {
                target_version: Some("1.27.0".into()),
                experimental_gameplay: experiments
                    .iter()
                    .map(|&name| (name.into(), true))
                    .collect(),
                ..Default::default()
            },
            Default::default(),
            Default::default(),
            None,
            Default::default(),
        )))
    };
    let block = |version, components| {
        json!({
            "format_version": version,
            "minecraft:block": {
                "description": { "identifier": "demo:custom_block" },
                "components": components
            }
        })
    };
    let entity = |version, components| {
        json!({
            "format_version": version,
            "minecraft:entity": {
                "description": { "identifier": "demo:custom_entity" },
                "components": components
            }
        })
    };
    let validate = |kind, context, document: Value, valid| {
        let findings = catalog
            .resolve_schema(kind, context)
            .unwrap()
            .validate_value(&document)
            .unwrap();
        assert_eq!(findings.is_empty(), valid, "{document}: {findings:?}");
    };
    let no_experiment = preview(&[]);
    let voxel_experiment = preview(&["experimentalVoxelShapeFeatures"]);
    for (version, collision, valid) in [
        ("1.26.60", json!(false), true),
        (
            "1.26.60",
            json!([{"origin": [-8, 0, -8], "size": [16, 16, 16]}]),
            true,
        ),
        (
            "1.26.70",
            json!([{"min": [0, 0, 0], "max": [16, 24, 16]}]),
            true,
        ),
        ("1.26.70", json!([]), false),
        ("1.26.70", json!([{}]), false),
    ] {
        validate(
            "block",
            Some(&no_experiment),
            block(version, json!({"minecraft:collision_box": collision})),
            valid,
        );
    }
    let voxel_block = block(
        "1.26.70",
        json!({"minecraft:collision_box": "minecraft:unit_cube"}),
    );
    validate("block", Some(&no_experiment), voxel_block.clone(), false);
    validate("block", Some(&voxel_experiment), voxel_block, true);
    validate(
        "block",
        Some(&no_experiment),
        block(
            "1.26.20",
            json!({
                "minecraft:block_entity": { "container": {"slot_count": 9, "show_ui_on_interaction": false } }
            }),
        ),
        true,
    );
    let trail = json!({
        "minecraft:trail": {
            "shape": "circle", "extent": 3,
            "placement_conditions": [{"block_types": ["minecraft:air"]}]
        }
    });
    validate(
        "entity",
        Some(&no_experiment),
        entity("1.26.70", trail.clone()),
        true,
    );
    validate(
        "entity",
        Some(&no_experiment),
        entity("1.26.60", trail),
        false,
    );
    let projectile = |version, options| entity(version, json!({"minecraft:projectile": options}));
    let expires = json!({
        "lifetime": {"min": 1, "max": 2},
        "on_expire": {"spawn_chance": {"first_spawn_count": 1}},
        "on_hit": {"impact_damage": {"scale_damage_with_difficulty": false}}
    });
    validate(
        "entity",
        Some(&no_experiment),
        projectile("1.26.70", expires.clone()),
        true,
    );
    validate(
        "entity",
        Some(&no_experiment),
        projectile("1.26.60", expires),
        false,
    );
    let impact = json!({
        "on_hit": {"impact_damage": {
            "scale_damage_with_difficulty": false,
            "death_message_override": "death.attack.demo.bolt"
        }}
    });
    for (version, valid) in [("1.26.50", false), ("1.26.60", false), ("1.26.70", true)] {
        validate(
            "entity",
            Some(&no_experiment),
            projectile(version, impact.clone()),
            valid,
        );
    }
    validate(
        "entity",
        Some(&no_experiment),
        projectile(
            "1.26.70",
            json!({
                "on_expire": {"spawn_chance": {"first_spawn_count": 1}}
            }),
        ),
        false,
    );
    let mut beta_entity = entity(
        "beta",
        json!({
            "minecraft:spherical_look_control": {"pitch_limits": {"min": -45, "max": 80}},
            "minecraft:on_collision": {"triggers": [{"event":"demo:hit","collides_with":"entity"}]}
        }),
    );
    beta_entity["minecraft:entity"]["description"]["clear_behaviors_on_component_changes"] =
        json!(true);
    validate("entity", Some(&no_experiment), beta_entity.clone(), true);
    beta_entity["format_version"] = json!("1.27.0");
    validate("entity", Some(&no_experiment), beta_entity.clone(), false);
    beta_entity["format_version"] = json!("beta");
    beta_entity["minecraft:entity"]["components"]["minecraft:spherical_look_control"]
        ["reference_distance"] = json!(0);
    validate("entity", Some(&no_experiment), beta_entity, false);

    let loot_experiment = preview(&["upcomingCreatorFeatures"]);
    let climbable = json!({"minecraft:climbable": {"can_climb": true}});
    let beta_block = block("beta", climbable.clone());
    validate("block", Some(&loot_experiment), beta_block.clone(), true);
    validate("block", Some(&no_experiment), beta_block, false);
    validate(
        "block",
        Some(&loot_experiment),
        block("1.27.0", climbable),
        false,
    );

    let loot = json!({
        "format_version": "1.27.0",
        "pools": [{"rolls":1,"entries":[{
            "type":"minecraft:alternatives","children":[
                {"type":"alternatives","children":[{"type":"item","name":"minecraft:calcite_stairs"}]},
                {"type":"minecraft:empty"}
            ]
        }]}]
    });
    validate("lootTable", Some(&no_experiment), loot.clone(), false);
    validate("lootTable", Some(&loot_experiment), loot.clone(), true);
    let mut unversioned_loot = loot;
    unversioned_loot
        .as_object_mut()
        .unwrap()
        .remove("format_version");
    validate("lootTable", Some(&loot_experiment), unversioned_loot, false);

    let curves = |curves| json!({"format_version":"1.27.0", "particle_effect":{"curves":curves}});
    validate(
        "particle",
        Some(&no_experiment),
        curves(json!({
            "v.linear": {"type":"linear","nodes":["q.life_time"]},
            "v.chain": {"type":"bezier_chain","nodes":[{"time":"0.5","node":{"value":1,"left_slope":0,"right_slope":1}}]}
        })),
        true,
    );
    validate(
        "particle",
        Some(&no_experiment),
        curves(json!({
            "v.bezier":{"type":"bezier","nodes":[1,2,3]}
        })),
        false,
    );
}

#[test]
fn preview_summoning_checks_steps_and_weights_in_component_groups() {
    let catalog = catalog();
    let schema = catalog.resolve_schema("entity", None).unwrap();
    let goal = json!({
        "control_flags": ["look"],
        "require_target_to_start": true,
        "require_target_to_continue": true,
        "look_at_target": false,
        "summon_choices": [{
            "weight": 4,
            "sequence": [{
                "shape": "sphere",
                "shape_y_offset": 1,
                "random_offset": [0.25, 0.5],
                "randomize_rotation": true,
                "snap_to_ground_reach": 3,
                "on_step_start": {"event":"demo:cast","target":"self"},
                "spawn_particle": "flame",
                "facing": "toward_target"
            }]
        }]
    });
    let document = |version, goal: &Value| {
        json!({
            "format_version": version,
            "minecraft:entity": {
                "description": {"identifier": "demo:summoner"},
                "component_groups": {
                    "demo:cast": {"minecraft:behavior.summon_entity": goal}
                },
                "events": {"demo:cast":{}}
            }
        })
    };
    let validate = |version, goal: &Value, valid| {
        let subject = document(version, goal);
        let findings = schema.validate_value(&subject).unwrap();
        assert_eq!(findings.is_empty(), valid, "{subject}: {findings:?}");
    };
    validate("1.27.0", &goal, true);
    validate("1.26.70", &goal, false);

    let mut invalid_step = goal.clone();
    invalid_step["summon_choices"][0]["sequence"][0]
        .as_object_mut()
        .unwrap()
        .remove("snap_to_ground_reach");
    validate("1.27.0", &invalid_step, false);
    invalid_step["summon_choices"][0]["sequence"][0]["shape"] = json!("line");
    validate("1.27.0", &invalid_step, false);

    let mut untargeted = goal.clone();
    untargeted["require_target_to_continue"] = json!(false);
    validate("1.27.0", &untargeted, false);
    untargeted["summon_choices"][0]["sequence"][0]["facing"] = json!("up");
    validate("1.27.0", &untargeted, true);
    untargeted["summon_choices"][0]["sequence"][0]["random_offset"] = json!([1, 2, 3]);
    validate("1.27.0", &untargeted, false);

    for (weight, valid) in [
        (json!(0), false),
        (json!(1.5), false),
        (json!(10_000_001), false),
    ] {
        let mut candidate = goal.clone();
        candidate["summon_choices"][0]["weight"] = weight;
        validate("1.27.0", &candidate, valid);
    }
    let old = json!({"summon_choices": [{"weight": 1.5, "sequence": [{"shape": "circle"}]}]});
    validate("1.26.70", &old, true);

    let path = [
        JsonPathSegment::Property("minecraft:entity".into()),
        JsonPathSegment::Property("component_groups".into()),
        JsonPathSegment::Property("demo:cast".into()),
        JsonPathSegment::Property("minecraft:behavior.summon_entity".into()),
        JsonPathSegment::Property("summon_choices".into()),
        JsonPathSegment::ArrayIndex(0),
    ];
    for (version, expected) in [
        ("1.26.70", json!(0.0)),
        ("1.27.0", json!(1)),
        ("beta", json!(1)),
    ] {
        let subject = document(version, &goal);
        let properties = schema.properties(&path, Some(&subject), false).unwrap();
        let weight = properties
            .iter()
            .find(|field| field.name == "weight")
            .unwrap();
        assert_eq!(weight.default, Some(expected), "{version}");
    }
}

#[test]
fn preview_projectile_item_authors_see_the_versioned_critical_power_default() {
    let catalog = catalog();
    let schema = catalog.resolve_schema("item", None).unwrap();
    let path = ["minecraft:item", "components", "minecraft:projectile"]
        .map(|name| JsonPathSegment::Property(name.into()));
    for (version, expected) in [("1.26.60", 0), ("1.26.70", -1), ("1.27.0", -1)] {
        let subject = json!({
            "format_version": version,
            "minecraft:item": {
                "description": {"identifier": "demo:bolt"},
                "components": {"minecraft:projectile":{"projectile_entity":"demo:bolt"}}
            }
        });
        let properties = schema.properties(&path, Some(&subject), false).unwrap();
        let power = properties
            .iter()
            .find(|field| field.name == "minimum_critical_power")
            .unwrap();
        assert_eq!(power.default, Some(json!(expected)), "{version}");
    }
}

#[test]
fn bedrock_component_properties_appear_at_their_introducing_format_version() {
    let catalog = catalog();
    let component_path = [
        JsonPathSegment::Property("minecraft:entity".into()),
        JsonPathSegment::Property("components".into()),
        JsonPathSegment::Property("minecraft:area_attack".into()),
    ];
    let properties_at = |version| entity_properties(&catalog, &component_path, version);

    let before = properties_at("1.26.20");
    assert!(!before
        .iter()
        .any(|property| property.name == "use_self_as_damage_source" && !property.do_not_suggest));

    let introduced = properties_at("1.26.30");
    assert!(introduced
        .iter()
        .any(|property| property.name == "use_self_as_damage_source" && !property.do_not_suggest));
}

#[test]
fn bedrock_filter_tests_are_scoped_to_their_introducing_format_version() {
    let catalog = catalog();
    let document = |format_version| {
        json!({
            "format_version": format_version,
            "minecraft:entity": {
                "description": { "identifier": "demo:filtered" },
                "components": {
                    "minecraft:area_attack": {
                        "entity_filter": { "test": "redstone_strength_at_position" }
                    }
                }
            }
        })
    };

    let findings = catalog
        .validate_value("entity", &document("1.26.20"))
        .unwrap();
    assert_eq!(
        findings
            .iter()
            .map(|finding| (finding.code.as_str(), finding.message.as_str()))
            .collect::<Vec<_>>(),
        [(
            "format-version",
            "This requires `format_version` >= 1.26.30 or \"beta\"; this file uses 1.26.20."
        )],
    );
    assert!(catalog
        .validate_value("entity", &document("1.26.30"))
        .unwrap()
        .is_empty());

    let tamed = |format_version| {
        json!({
            "format_version": format_version,
            "minecraft:entity": {
                "description": { "identifier": "demo:filtered" },
                "components": {
                    "minecraft:area_attack": { "entity_filter": { "test": "is_tamed" } }
                }
            }
        })
    };
    assert_eq!(
        catalog
            .validate_value("entity", &tamed("1.26.0"))
            .unwrap()
            .iter()
            .map(|finding| finding.code.as_str())
            .collect::<Vec<_>>(),
        ["format-version"]
    );
    for format_version in ["1.26.10", "beta"] {
        assert_eq!(
            catalog
                .validate_value("entity", &tamed(format_version))
                .unwrap()
                .iter()
                .filter(|finding| finding.instance_path.ends_with("/test"))
                .count(),
            0,
            "{format_version}"
        );
    }

    let sensor = |format_version| {
        json!({
            "format_version": format_version,
            "minecraft:entity": {
                "description": { "identifier": "demo:filtered" },
                "components": {
                    "minecraft:environment_sensor": {
                        "triggers": [{
                            "filters": {
                                "test": "redstone_strength_at_position",
                                "operator": ">",
                                "value": 0
                            },
                            "event": "demo:powered"
                        }]
                    }
                },
                "events": { "demo:powered": {} }
            }
        })
    };
    assert!(!catalog
        .validate_value("entity", &sensor("1.26.20"))
        .unwrap()
        .is_empty());
    assert_eq!(
        catalog
            .validate_value("entity", &sensor("1.26.70"))
            .unwrap(),
        vec![]
    );
}

#[test]
fn completion_offers_filter_tests_the_active_document_format_version_admits() {
    let catalog = catalog();
    let path = [
        "minecraft:entity",
        "components",
        "minecraft:area_attack",
        "entity_filter",
        "test",
    ]
    .map(|name| JsonPathSegment::Property(name.into()));
    let offers_for = |format_version: &str, written: &str| {
        let instance = json!({
            "format_version": format_version,
            "minecraft:entity": {
                "components": { "minecraft:area_attack": { "entity_filter": { "test": written } } }
            }
        });
        let context = crate::BedrockSchemaContext::default().with_active_parts(
            "BP/entities/demo.json".into(),
            Some(format_version),
            None,
        );
        let context = catalog.validation_context(std::sync::Arc::new(context));
        catalog
            .resolve_schema("entity", Some(&context))
            .unwrap()
            .value_completions(&path, Some(&instance), "redstone", 8)
            .unwrap()
            .options
            .into_iter()
            .map(|option| option.value)
            .collect::<Vec<_>>()
    };
    // The unfinished test being written does not rule out the filter object
    // whose tests complete it.
    for written in ["", "redst", "is_daytime"] {
        assert_eq!(
            offers_for("1.26.30", written),
            [json!("redstone_strength_at_position")],
            "{written:?}"
        );
    }
    // Until the test is finished, its object still offers its other members.
    let filter = json!({
        "format_version": "1.26.30",
        "minecraft:entity": {
            "components": { "minecraft:area_attack": { "entity_filter": { "test": "" } } }
        }
    });
    let members = catalog
        .resolve_schema("entity", None)
        .unwrap()
        .properties(&path[..4], Some(&filter), false)
        .unwrap();
    assert!(
        members.iter().any(|member| member.name == "subject"),
        "{:?}",
        members
            .iter()
            .map(|member| &member.name)
            .collect::<Vec<_>>()
    );
    let offers = |format_version: &str| offers_for(format_version, "");
    // Shared caches recorded the version they compared, so neither answer
    // leaks into the other document.
    assert_eq!(offers("1.26.20"), Vec::<Value>::new());
    assert_eq!(offers("1.26.30"), [json!("redstone_strength_at_position")]);
    assert_eq!(offers("1.26.20"), Vec::<Value>::new());
}

#[test]
fn format_version_requirements_hide_properties_the_document_predates() {
    let mut catalog = catalog();
    catalog.schemas = catalog.schemas.with_overrides(BTreeMap::from([(
        "demo/main.json".into(),
        json!({
            "type": "object",
            "properties": {
                "format_version": { "type": "string" },
                "kept": { "type": "string" },
                "added": {
                    "type": "string",
                    "x-salp-requires": { "formatVersion": {"minimum": "1.26.30"} }
                },
                // Absent between its versions, as merged per-version lists
                // write it.
                "chained": {
                    "if": { "x-salp-requires": { "formatVersion": {"minimum": "1.26.30"} } },
                    "then": { "type": "string" },
                    "else": {
                        "if": { "x-salp-requires": { "formatVersion": {"exclusiveMaximum": "1.26.0"} } },
                        "then": { "type": "number" }
                    }
                }
            }
        }),
    )]));
    let schemas = catalog.schemas.clone();
    let hidden = |format_version: &str| {
        let mut catalog = catalog.clone();
        let mut schemas = schemas.clone();
        schemas.context =
            std::sync::Arc::new(crate::BedrockSchemaContext::default().with_active_parts(
                "BP/demo.json".into(),
                Some(format_version),
                None,
            ));
        catalog.schemas = schemas;
        catalog
            .resolve_schema("demo/main.json", None)
            .unwrap()
            .properties(&[], None::<&Value>, false)
            .unwrap()
            .into_iter()
            .filter(|property| property.do_not_suggest)
            .map(|property| property.name)
            .collect::<Vec<_>>()
    };
    assert_eq!(hidden("1.26.20"), ["added", "chained"]);
    assert!(hidden("1.26.30").is_empty());
    assert_eq!(hidden("1.21.0"), ["added"]);
    assert_eq!(hidden("beta"), ["added", "chained"]);
}

#[test]
fn version_dispatch_reports_errors_from_the_active_schema() {
    let mut catalog = catalog();
    catalog.schemas = catalog.schemas.with_overrides(BTreeMap::from([(
        "bedrock/schema/item/main.json".into(),
        json!({
            "anyOf": [
                { "x-salp-requires": { "formatVersion": { "exclusiveMaximum": "1.26.30" } } },
                {
                    "x-salp-requires": { "formatVersion": { "minimum": "1.26.30" } },
                    "properties": { "count": { "type": "integer" } }
                }
            ]
        }),
    )]));
    let findings = catalog
        .validate_value(
            "item",
            &json!({"format_version": "1.26.30", "count": "invalid"}),
        )
        .unwrap();
    assert_eq!(findings.len(), 1, "{findings:?}");
    assert_eq!(findings[0].code, "type");
    assert_eq!(findings[0].instance_path, "/count");
}

#[test]
fn collapsed_item_components_are_offered_in_their_format_versions() {
    let catalog = catalog();
    let path = ["minecraft:item", "components"].map(|name| JsonPathSegment::Property(name.into()));
    let component = |format_version: &str| {
        let instance = json!({
            "format_version": format_version,
            "minecraft:item": { "description": { "identifier": "demo:spear" }, "components": {} }
        });
        let context = crate::BedrockSchemaContext::default().with_active_parts(
            "BP/items/spear.json".into(),
            Some(format_version),
            None,
        );
        let context = catalog.validation_context(std::sync::Arc::new(context));
        catalog
            .resolve_schema("item", Some(&context))
            .unwrap()
            .properties(&path, Some(&instance), false)
            .unwrap()
            .into_iter()
            .find(|property| property.name == "minecraft:kinetic_weapon")
            .unwrap()
    };
    // Documented in its versions, and not offered before them.
    let current = component("1.21.130");
    assert!(!current.do_not_suggest);
    assert!(current.description.is_some(), "{current:#?}");
    assert!(component("1.21.120").do_not_suggest);
}

#[test]
fn custom_dimension_components_start_at_their_introducing_format_version() {
    let catalog = catalog();
    let document = |format_version| {
        json!({
            "format_version": format_version,
            "minecraft:dimension": {
                "description": { "identifier": "demo:void_world" },
                "components": {
                    "minecraft:generation": { "generator_type": "void" },
                    "minecraft:dimension_height": { "min_y": -64, "height_range": 384 },
                    "minecraft:default_biome": { "biome": "minecraft:plains" }
                }
            }
        })
    };

    assert!(!catalog
        .validate_value("dimension", &document("1.26.40"))
        .unwrap()
        .is_empty());
    assert!(catalog
        .validate_value("dimension", &document("1.26.50"))
        .unwrap()
        .is_empty());
}

#[test]
fn powder_snow_and_slowdown_components_start_in_12650() {
    let catalog = catalog();
    let component_path = [
        JsonPathSegment::Property("minecraft:entity".into()),
        JsonPathSegment::Property("components".into()),
    ];
    let properties_at = |version| entity_properties(&catalog, &component_path, version);

    let before = properties_at("1.26.40");
    assert!(!before.iter().any(|property| {
        property.name == "minecraft:can_stand_on_powder_snow" && !property.do_not_suggest
    }));

    let introduced = properties_at("1.26.50");
    for component in [
        "minecraft:can_stand_on_powder_snow",
        "minecraft:block_movement_slowdown_immunity",
        "minecraft:freezing_immune",
        "minecraft:freezing_vulnerable",
    ] {
        assert!(introduced
            .iter()
            .any(|property| property.name == component && !property.do_not_suggest));
    }
    // Members are cached by node; the version each entry read keeps the
    // earlier document's answer from leaking into the next.
    assert!(!properties_at("1.26.40").iter().any(|property| {
        property.name == "minecraft:can_stand_on_powder_snow" && !property.do_not_suggest
    }));

    let teleport_update = json!({
        "format_version": "1.26.50",
        "minecraft:entity": {
            "description": { "identifier": "demo:teleporter" },
            "components": {
                "minecraft:teleport": {
                    "teleports_on_projectile_hit": true,
                    "projectile_filter": {
                        "test": "is_family",
                        "subject": "other",
                        "value": "projectile"
                    }
                }
            }
        }
    });
    let findings = catalog.validate_value("entity", &teleport_update).unwrap();
    assert!(findings.is_empty(), "{findings:#?}");
}

#[test]
fn feature_changes_26_50_are_versioned_and_validate() {
    let catalog = catalog();
    let multipart_column = json!({
        "format_version": "1.26.50",
        "minecraft:multipart_block_column_feature": {
            "description": { "identifier": "demo:column" },
            "tip_block": "minecraft:red_wool",
            "frustum_block": "minecraft:yellow_wool",
            "height_range": { "range_min": 2, "range_max": 8 },
            "direction": "UP"
        }
    });
    assert!(catalog
        .validate_value("feature", &multipart_column)
        .unwrap()
        .is_empty());

    let conditional_list = json!({
        "format_version": "1.26.50",
        "minecraft:conditional_list": {
            "description": { "identifier": "demo:conditional" },
            "conditional_features": [{ "places_feature": "demo:column" }],
            "early_out_scheme": "none"
        }
    });
    let findings = catalog
        .validate_value("feature", &conditional_list)
        .unwrap();
    assert!(findings.is_empty(), "{findings:#?}");

    let feature_path = [JsonPathSegment::Property(
        "minecraft:snap_to_surface_feature".into(),
    )];
    let suggestions_at = |format_version| {
        let context = crate::BedrockSchemaContext::default().with_active_parts(
            "BP/worldgen/features/snap.json".into(),
            Some(format_version),
            None,
        );
        let context = catalog.validation_context(std::sync::Arc::new(context));
        catalog
            .resolve_schema("feature", Some(&context))
            .unwrap()
            .properties(
                &feature_path,
                Some(&json!({ "format_version": format_version })),
                false,
            )
            .unwrap()
            .into_iter()
            .filter(|property| !property.do_not_suggest)
            .map(|property| property.name)
            .collect::<BTreeSet<_>>()
    };
    let before = suggestions_at("1.26.40");
    assert!(before.contains("vertical_search_range"));
    assert!(!before.contains("search_range"));
    assert!(!before.contains("allow_non_air_placement"));

    let after = suggestions_at("1.26.50");
    assert!(!after.contains("vertical_search_range"));
    assert!(after.contains("search_range"));
    assert!(after.contains("allow_non_air_placement"));
}

#[test]
fn ranged_attack_updates_are_scoped_to_format_version_12650() {
    let catalog = catalog();
    let component_path = [
        JsonPathSegment::Property("minecraft:entity".into()),
        JsonPathSegment::Property("components".into()),
        JsonPathSegment::Property("minecraft:behavior.ranged_attack".into()),
    ];
    let properties_at = |version| entity_properties(&catalog, &component_path, version);

    assert!(!properties_at("1.26.40")
        .iter()
        .any(|property| property.name == "in_range_movement_mode" && !property.do_not_suggest));
    let introduced = properties_at("1.26.50");
    assert!(introduced
        .iter()
        .any(|property| property.name == "in_range_movement_mode" && !property.do_not_suggest));
    assert!(introduced
        .iter()
        .any(|property| property.name == "attack_range"));

    let document = json!({
        "format_version": "1.26.50",
        "minecraft:entity": {
            "description": { "identifier": "demo:archer" },
            "components": {
                "minecraft:behavior.ranged_attack": {
                    "attack_range": { "min": 0, "max": 15 },
                    "in_range_movement_mode": "hold_position"
                }
            }
        }
    });
    let findings = catalog.validate_value("entity", &document).unwrap();
    assert!(findings.is_empty(), "{findings:#?}");
}

#[test]
fn pushable_collision_overlap_default_starts_in_format_version_12640() {
    let catalog = catalog();
    let path = [
        JsonPathSegment::Property("minecraft:entity".into()),
        JsonPathSegment::Property("components".into()),
        JsonPathSegment::Property("minecraft:pushable_by_entity".into()),
        JsonPathSegment::Property("presets".into()),
        JsonPathSegment::ArrayIndex(0),
    ];
    let properties_at = |version| entity_properties(&catalog, &path, version);

    let offered = |format_version| {
        properties_at(format_version).iter().any(|property| {
            property.name == "require_collision_overlap" && !property.do_not_suggest
        })
    };
    assert!(!offered("1.26.30"));
    assert!(offered("1.26.40"));
}

#[test]
fn legacy_friction_and_block_sound_components_are_available_at_introduction() {
    let catalog = catalog();

    let friction_path = [
        JsonPathSegment::Property("minecraft:entity".into()),
        JsonPathSegment::Property("components".into()),
    ];
    let friction = entity_properties(&catalog, &friction_path, "1.26.20");
    assert!(friction
        .iter()
        .any(|property| property.name == "minecraft:uses_legacy_friction"));

    let sound_path = [
        JsonPathSegment::Property("minecraft:block".into()),
        JsonPathSegment::Property("components".into()),
        JsonPathSegment::Property("minecraft:sound".into()),
    ];
    let sound = catalog
        .resolve_schema("block", None)
        .and_then(|schema| {
            schema.properties(
                &sound_path,
                Some(&json!({ "format_version": "1.26.20" })),
                false,
            )
        })
        .unwrap();
    assert!(sound.iter().any(|property| property.name == "sound"));

    let block = json!({
        "format_version": "1.26.20",
        "minecraft:block": {
            "description": { "identifier": "demo:wooden_block" },
            "components": { "minecraft:sound": { "sound": "wood" } }
        }
    });
    let findings = catalog.validate_value("block", &block).unwrap();
    assert!(findings.is_empty(), "{findings:#?}");
}

#[test]
fn project_loot_and_trade_table_paths_validate() {
    let catalog = catalog();
    let block = json!({
        "format_version": "1.26.50",
        "minecraft:block": {
            "description": { "identifier": "demo:my_block" },
            "components": { "minecraft:loot": "loot_tables/blocks/my_block.json" }
        }
    });
    let findings = catalog.validate_value("block", &block).unwrap();
    assert!(findings.is_empty(), "{findings:#?}");

    let entity = json!({
        "format_version": "1.26.50",
        "minecraft:entity": {
            "description": { "identifier": "demo:trader" },
            "components": {
                "minecraft:loot": { "table": "loot_tables/entities/my_mob.json" },
                "minecraft:trade_table": { "table": "trading/economy_trades/my_trader.json" }
            }
        }
    });
    let findings = catalog.validate_value("entity", &entity).unwrap();
    assert!(findings.is_empty(), "{findings:#?}");
}

#[test]
fn malformed_root_documents_use_fast_required_field_diagnostics() {
    let catalog = catalog();
    let findings = catalog.validate_value("entity", &json!({})).unwrap();
    assert_eq!(
        findings
            .iter()
            .map(|finding| finding.message.as_str())
            .collect::<Vec<_>>(),
        vec![
            "Missing required property `format_version`.",
            "Missing required property `minecraft:entity`."
        ]
    );
}

#[test]
fn every_pack_spider_seed_can_be_duplicated() {
    let catalog = catalog();
    for seed in catalog.pack_spider_seed_types() {
        let rule = catalog
            .duplication(&seed)
            .unwrap_or_else(|| panic!("{seed} has no duplicate rule"));
        assert!(
            rule.owns.iter().any(|owned| owned.kind() == seed),
            "{seed}'s duplicate rule does not own its seed"
        );
    }
    // Only features the game names in a language file have a name key.
    assert_eq!(
        catalog
            .duplication("biome")
            .map(|rule| rule.name_key.as_deref()),
        Some(None)
    );
}

#[test]
fn pack_spider_seed_types_come_from_file_definitions() {
    let catalog = catalog();
    let seeds = catalog.pack_spider_seed_types();
    assert_eq!(
        seeds,
        [
            "entity",
            "item",
            "block",
            "particle",
            "attachable",
            "biome",
            "featureRule",
            "jigsawStructure"
        ]
    );
    // Supporting definitions remain indexed and traversable, without becoming
    // standalone feature roots (including files without a gameplay owner).
    for kind in [
        "clientEntity",
        "functionTick",
        "geometry",
        "spawnRule",
        "textureSet",
    ] {
        assert!(catalog.lightning_cache_file(kind).is_some());
    }
    assert_eq!(
        catalog.lightning_cache_file("function"),
        Some("function.json")
    );
    assert!(catalog
        .feature_membership("clientEntity")
        .is_some_and(|feature| feature.same_as == ["entity"]));
}

#[test]
fn bundled_catalogs_share_raw_schemas_and_isolate_context_caches() {
    let first = catalog();
    let second = catalog();
    let schema = first
        .schemas
        .raw("bedrock/schema/manifest/main.json")
        .unwrap();
    assert_eq!(
        schema.id(),
        second
            .schemas
            .raw("bedrock/schema/manifest/main.json")
            .unwrap()
            .id()
    );
    assert!(!std::sync::Arc::ptr_eq(
        &first.schemas.projected,
        &second.schemas.projected,
    ));
    assert!(!std::sync::Arc::ptr_eq(
        &first.schemas.completion_values,
        &second.schemas.completion_values,
    ));
    assert!(!std::sync::Arc::ptr_eq(
        &first.validators,
        &second.validators,
    ));

    first
        .resolve_schema("/data/bedrock/schema/manifest/main.json", None)
        .and_then(|schema| schema.validate_value(&json!({})))
        .unwrap();
    // Bundled validators are shared by every catalog; each checks the
    // context answers it relied on.
    assert!(first
        .schemas
        .shared_validators
        .read()
        .unwrap()
        .by_selection
        .contains_key("bedrock/schema/manifest/main.json"));
    assert!(first.validators.lock().unwrap().values.is_empty());
    assert!(second.validators.lock().unwrap().values.is_empty());
    assert!(second.schemas.projected.read().unwrap().is_empty());
}

#[test]
fn catalog_overrides_do_not_mutate_shared_raw_schemas() {
    let mut overridden = catalog();
    let bundled = catalog();
    let original = bundled
        .schemas
        .raw("bedrock/schema/manifest/main.json")
        .unwrap();
    overridden.schemas = overridden.schemas.with_overrides(BTreeMap::from([(
        "bedrock/schema/manifest/main.json".into(),
        json!({"type": "integer"}),
    )]));

    assert!(overridden
        .validate_value("manifest", &json!(5))
        .unwrap()
        .is_empty());
    assert!(!bundled
        .validate_value("manifest", &json!(5))
        .unwrap()
        .is_empty());
    assert_eq!(
        original.id(),
        bundled
            .schemas
            .raw("bedrock/schema/manifest/main.json")
            .unwrap()
            .id()
    );
}

#[test]
fn defers_parsing_bundled_schemas_until_validation() {
    let mut catalog = catalog();
    catalog.schemas = catalog.schemas.with_isolated_parse_cache();
    assert_eq!(catalog.schemas.parsed_len(), 0);

    let findings = catalog.validate_value("manifest", &json!({})).unwrap();
    assert!(!findings.is_empty());
    assert!(catalog.schemas.parsed_len() > 0);
    assert!(catalog.schemas.parsed_len() < catalog.schemas.keys().len());
}

#[test]
fn mcfunction_command_data_is_available() {
    let source = BedrockCatalog::mcfunction_command_data().expect("command data");
    assert!(source.contains("\"vanilla\""));
    assert!(source.contains("\"commandName\""));
}

#[test]
fn specializes_versioned_root_schema_to_the_document_version() {
    let schema = SchemaArc::from_value(&json!({
        "allOf": [
            { "properties": { "format_version": { "type": "string" } } },
            { "if": { "properties": { "format_version": { "enum": ["1.20.0"] } } }, "then": { "$ref": "old.json" } },
            { "if": { "properties": { "format_version": { "const": "1.21.0" } } }, "then": { "$ref": "new.json" } }
        ]
    }));

    let schema = specialize_format_version_schema(
        &schema,
        salp_json::JsonDocument::parse(json!({ "format_version": "1.21.0" }).to_string())
            .root()
            .unwrap(),
    )
    .to_value();

    let branches = schema["allOf"].as_array().unwrap();
    assert_eq!(branches.len(), 2);
    assert_eq!(branches[1]["then"]["$ref"], "new.json");
}

#[test]
fn schema_messages_are_readable_without_repeating_source_locations() {
    let catalog = catalog();
    let findings = catalog
        .validate_value(
            "manifest",
            &json!({
                "format_version": "wrong",
                "header": { "name": 1 },
                "modules": []
            }),
        )
        .unwrap();
    assert!(findings
        .iter()
        .any(|finding| finding.message.contains("Expected integer")));
    assert!(findings
        .iter()
        .any(|finding| finding.message == "Expected string, found a number."));
}

#[test]
fn bundled_pattern_messages_explain_the_expected_form() {
    let catalog = catalog();
    let binding = "Text here must be a binding such as `#name`, a variable such as `$name`, or an expression in parentheses.";
    let seconds = "Use a time in seconds, such as `0.5`.";
    let day = "Use a time of day from `0.0` to `1.0`, such as `0.25`.";
    for (kind, value, pointer, expected) in [
        (
            "ui",
            json!({"namespace": "demo", "panel": {"type": "panel", "visible": "glow"}}),
            "/panel/visible",
            format!(r#""glow" is not valid here. {binding}"#),
        ),
        (
            "ui",
            json!({"namespace": "demo", "panel": {"type": "panel", "bindings": [{"binding_name": "glow"}]}}),
            "/panel/bindings/0/binding_name",
            format!(r#""glow" is not valid here. {binding}"#),
        ),
        (
            "animation",
            json!({"format_version": "1.10.0", "animations": {"walk": {}}}),
            "/animations",
            "`walk` is not a valid name. Start the name with `animation.`, such as `animation.player.walk`.".into(),
        ),
        (
            "animation",
            json!({"format_version": "1.10.0", "animations": {"animation.walk": {"timeline": {"start": "/say hi"}}}}),
            "/animations/animation.walk/timeline",
            format!("`start` is not a valid name. {seconds}"),
        ),
        (
            "clientAnimation",
            json!({"format_version": "1.8.0", "animations": {"animation.walk": {"sound_effects": {"start": {"effect": "step"}}}}}),
            "/animations/animation.walk/sound_effects",
            format!("`start` is not a valid name. {seconds}"),
        ),
        (
            "animationController",
            json!({"format_version": "1.10.0", "animation_controllers": {"walk": {"states": {"default": {}}}}}),
            "/animation_controllers",
            "`walk` is not a valid name. Start the name with `controller.animation.`, such as `controller.animation.player.move`.".into(),
        ),
        (
            "atmosphereSettings",
            json!({"format_version": "1.21.40", "minecraft:atmosphere_settings": {
                "description": {"identifier": "demo:sky"}, "sun_mie_strength": {"noon": 1}
            }}),
            "/minecraft:atmosphere_settings/sun_mie_strength",
            format!("`noon` is not a valid name. {day}"),
        ),
        (
            "lightingSettings",
            json!({"format_version": "1.21.70", "minecraft:lighting_settings": {
                "description": {"identifier": "demo:light"},
                "directional_lights": {"orbital_offset_degrees": {"noon": 1},
                    "orbit": {"orbital_offset_degrees": {"noon": 1}}}
            }}),
            "/minecraft:lighting_settings/directional_lights/orbit/orbital_offset_degrees",
            format!("`noon` is not a valid name. {day}"),
        ),
        (
            "block",
            json!({"format_version": "1.26.30", "minecraft:block": {
                "description": {"identifier": "demo:lamp"},
                "components": {"minecraft:tags": ["demo:lit", "glow"]}
            }}),
            "/minecraft:block/components/minecraft:tags/1",
            r#""glow" is not valid here. Use `namespace:name` without spaces, such as `example:my_tag`."#.into(),
        ),
        (
            "manifest",
            json!({"format_version": 3, "header": {
                "name": "Demo", "description": "Demo", "version": "1.0.0", "min_engine_version": "1.26.30",
                "uuid": "5f0e5a3e-1c1a-4c9e-8d3b-0a4b7c2d1e01"
            }, "modules": [
                {"type": "data", "version": "1.0.0", "uuid": "5f0e5a3e-1c1a-4c9e-8d3b-0a4b7c2d1e02"}
            ], "settings": [{"type": "toggle", "name": "glow", "text": "Glow", "default": true}]}),
            "/settings/0/name",
            r#""glow" is not valid here. Use `namespace:name` without spaces and with your own namespace, such as `example:my_setting`; `minecraft` is reserved."#.into(),
        ),
        (
            "manifest",
            json!({"format_version": 3, "header": {
                "name": "Demo", "description": "Demo", "version": "1.0.0", "min_engine_version": "1.26.30",
                "uuid": "5f0e5a3e-1c1a-4c9e-8d3b-0a4b7c2d1e01"
            }, "modules": [
                {"type": "data", "version": "1.0.0", "uuid": "5f0e5a3e-1c1a-4c9e-8d3b-0a4b7c2d1e02"}
            ], "settings": [{"type": "toggle", "name": "minecraft:glow", "text": "Glow", "default": true}]}),
            "/settings/0/name",
            r#""minecraft:glow" is not valid here. Use `namespace:name` without spaces and with your own namespace, such as `example:my_setting`; `minecraft` is reserved."#.into(),
        ),
        (
            "ui",
            json!({"namespace": "demo", "panel": {"type": "panel", "ignored": "glow"}}),
            "/panel/ignored",
            format!(r#""glow" is not valid here. {binding}"#),
        ),
        (
            "material",
            json!({"materials": {"version": "1.0.0", "pre:window_glass:entity": {}}}),
            "/materials",
            "`pre:window_glass:entity` is not a valid name. Use `name` or `name:parent`; a material has no namespace.".into(),
        ),
    ] {
        let findings = catalog.validate_value(kind, &value).unwrap();
        assert!(
            findings
                .iter()
                .any(|finding| finding.instance_path == pointer && finding.message == expected),
            "{kind} {pointer}: {findings:#?}"
        );
    }
}

#[test]
fn ui_binding_names_keep_their_examples_beside_the_shared_definition() {
    let catalog = catalog();
    let path = [
        JsonPathSegment::Property("panel".into()),
        JsonPathSegment::Property("grid_dimension_binding".into()),
    ];
    let options = catalog
        .resolve_schema("ui", None)
        .unwrap()
        .value_completions::<&Value>(&path, None, "#achievement_grid", 8)
        .unwrap()
        .options;
    assert!(options
        .iter()
        .any(|option| option.value == json!("#achievement_grid_dimension")));
}

#[test]
fn block_schema_resolves_bundled_dynamic_references() {
    let catalog = catalog();
    let instance = json!({
        "format_version": "1.21.0",
        "minecraft:block": {
            "description": { "identifier": "demo:test" }
        }
    });
    assert!(catalog.validate_value("block", &instance).is_ok());
}

#[test]
fn validator_cache_keeps_format_version_specializations_separate() {
    let catalog = catalog();
    for version in ["1.20.0", "1.26.0", "1.20.0", "1.26.0"] {
        let instance = json!({
            "format_version": version,
            "minecraft:block": {
                "description": { "identifier": "demo:test" }
            }
        });
        catalog.validate_value("block", &instance).unwrap();
    }
    let shared = catalog.schemas.shared_validators.read().unwrap();
    let versions: std::collections::BTreeSet<_> = shared
        .by_selection
        .iter()
        .filter(|(selection, _)| selection.starts_with("bedrock/schema/block/"))
        .flat_map(|(_, validators)| validators.iter().map(|entry| entry.version.clone()))
        .collect();
    assert!(versions.contains(&Some("1.20.0".into())));
    assert!(versions.contains(&Some("1.26.0".into())));
}

#[test]
fn derives_embedded_molang_pointer_patterns_through_schema_refs() {
    let catalog = catalog();
    let languages = catalog.embedded_languages("entity").unwrap();
    assert!(!languages.is_empty());
    // Events nest events: a recursive schema is a cycle, so its fields match
    // at any depth, not only to a written-out one.
    let mut pointer = "/minecraft:entity/events/*".to_owned();
    for _ in 0..40 {
        assert!(
            languages
                .molang_at(&format!("{pointer}/set_property/*"))
                .is_some(),
            "{pointer}"
        );
        pointer.push_str("/sequence/*");
    }
    // Component groups hold the same components.
    for pointer in [
        "/minecraft:entity/components/minecraft:experience_reward/on_bred",
        "/minecraft:entity/component_groups/*/minecraft:experience_reward/on_bred",
    ] {
        assert!(languages.molang_at(pointer).is_some(), "{pointer}");
    }
    assert!(languages
        .molang_at("/minecraft:entity/description/identifier")
        .is_none());
}

#[test]
fn embedded_languages_are_schema_annotations_without_placeholder_enums() {
    let catalog = catalog();
    let command = catalog
        .schemas
        .get("bedrock/schema/general/command.json")
        .unwrap();
    assert_eq!(
        command
            .get("contentMediaType")
            .map(|node| node.to_value())
            .as_ref(),
        Some(&json!("text/x-mcfunction"))
    );
    assert_eq!(
        command
            .pointer("/x-salp-embedded-language/leadingSlash")
            .map(|node| node.to_value())
            .as_ref(),
        Some(&json!("required"))
    );
    assert!(command.get("enum").is_none());
    assert!(command.get("anyOf").is_none());

    let animation_event = catalog
        .schemas
        .get("bedrock/schema/general/reference/animationEvent.json")
        .unwrap();
    assert_eq!(
        animation_event
            .pointer("/anyOf/1/x-salp-embedded-language/activation/startsWith/0")
            .map(|node| node.to_value())
            .as_ref(),
        Some(&json!("/"))
    );
    assert_eq!(
        animation_event
            .pointer("/anyOf/2/x-salp-embedded-language/activation/notStartsWith")
            .map(|node| node.to_value())
            .as_ref(),
        Some(&json!(["/", "@"]))
    );

    let molang = catalog
        .schemas
        .get("bedrock/schema/molang/embedded.json")
        .unwrap();
    assert_eq!(
        molang
            .pointer("/anyOf/0/contentMediaType")
            .map(|node| node.to_value())
            .as_ref(),
        Some(&json!("text/x-molang"))
    );
    assert!(
        collect_enum_values(&catalog, "bedrock/schema/molang/embedded.json", molang, 0).is_empty()
    );

    let definitions = BedrockDataHandle::current()
        .unwrap()
        .files("fileDefinition/")
        .unwrap();
    for file in &definitions {
        let source = std::str::from_utf8(file.contents()).unwrap();
        let value = parse_jsonc(source).unwrap();
        // JSON files declare embedded languages in their schemas; only
        // scripts, which have none, declare them in their file definition.
        assert!(
            value.get("embeddedLanguages").is_none() || value["id"] == "script",
            "{} declares embeddedLanguages instead of schema annotations",
            file.path().display()
        );
    }
}

#[test]
fn json_editor_properties_expose_embedded_language_rules() {
    let catalog = catalog();
    let command = catalog
        .schemas
        .get("bedrock/schema/general/command.json")
        .unwrap();
    let property =
        catalog.schema_property("command", command, "bedrock/schema/general/command.json");
    assert_eq!(property.embedded_languages.len(), 1);
    assert_eq!(property.embedded_languages[0].language, "mcfunction");
    assert_eq!(
        property.embedded_languages[0].leading_slash,
        EmbeddedMcfunctionLeadingSlash::Required
    );

    let animation_event = catalog
        .schemas
        .get("bedrock/schema/general/reference/animationEvent.json")
        .unwrap();
    let property = catalog.schema_property(
        "event",
        animation_event,
        "bedrock/schema/general/reference/animationEvent.json",
    );
    assert_eq!(
        property
            .embedded_languages
            .iter()
            .map(|rule| rule.language.as_str())
            .collect::<Vec<_>>(),
        vec!["mcfunction", "molang"]
    );
}

#[test]
fn derives_all_molang_locations_from_schema_annotations() {
    let catalog = catalog();
    let animation = catalog.embedded_languages("animation").unwrap();
    assert!(animation.molang_at("/animations/*/start_delay").is_some());
    assert!(animation.molang_at("/animations/*/loop_delay").is_some());

    let controller = catalog.embedded_languages("animationController").unwrap();
    let (_, activation) = controller
        .molang_at("/animation_controllers/*/states/*/on_entry/*")
        .unwrap();
    assert_eq!(activation.not_starts_with, ["/", "@"]);
}

#[test]
fn scatter_iterations_are_molang_in_features_and_feature_rules() {
    let catalog = BedrockCatalog::bundled().unwrap();
    // A scatter feature's own `iterations`, and the distribution's that
    // newer scatter features and feature rules share.
    let feature = catalog.embedded_languages("feature").unwrap();
    for pointer in [
        "/minecraft:scatter_feature/iterations",
        "/minecraft:scatter_feature/distribution/iterations",
    ] {
        assert!(feature.molang_at(pointer).is_some(), "{pointer}");
    }
    let rule = catalog.embedded_languages("featureRule").unwrap();
    assert!(rule
        .molang_at("/minecraft:feature_rules/distribution/iterations")
        .is_some());
}

#[test]
fn molang_contexts_name_whose_variables_their_strings_access() {
    use salp_editor_types::MolangVariableOwner;
    let catalog = BedrockCatalog::bundled().unwrap();
    let context = |definition: &str, pointer: Option<&str>| {
        let languages = catalog.embedded_languages(definition).unwrap();
        let path: Vec<_> = pointer
            .into_iter()
            .flat_map(|pointer| pointer.split('/').skip(1))
            .collect();
        let context = match pointer {
            Some(_) => languages.molang_context_at(&path),
            None => languages.default_molang().cloned(),
        };
        context.expect(definition)
    };
    let variables =
        |definition: &str, pointer: Option<&str>| context(definition, pointer).variables;
    // A file's own fields, and the keys no rule reads, such as a curve's.
    assert_eq!(
        variables("particle", None),
        Some(MolangVariableOwner::Particle)
    );
    assert_eq!(
        variables("particle", Some("/particle_effect/curves/variable.wobble")),
        Some(MolangVariableOwner::Particle)
    );
    assert_eq!(
        variables("feature", None),
        Some(MolangVariableOwner::Worldgen)
    );
    assert_eq!(variables("clientEntity", None), None);
    // The script that starts an effect sets up its emitter, and keeps its
    // host's queries.
    for (definition, pointer, capability) in [
        (
            "clientAnimation",
            "/animations/animation.demo.walk/particle_effects/0.0/pre_effect_script",
            "animation",
        ),
        (
            "clientAnimationController",
            "/animation_controllers/controller.animation.demo/states/default/particle_effects/0/pre_effect_script",
            "animation-controller",
        ),
    ] {
        let context = context(definition, Some(pointer));
        assert_eq!(
            context.variables,
            Some(MolangVariableOwner::ParticleSetup),
            "{definition}"
        );
        assert!(
            context
                .capabilities
                .as_ref()
                .is_some_and(|capabilities| capabilities.contains(capability)),
            "{definition}"
        );
    }
    assert_eq!(
        variables(
            "clientAnimation",
            Some("/animations/animation.demo.walk/anim_time_update")
        ),
        None
    );
}

#[test]
fn versioned_molang_validates_and_exposes_expression_paths() {
    let catalog = catalog();
    let wrapped = json!({"expression": "v.particle_random_1 > 0.5 ? 0.1 : 0.15", "version": 12});
    let mut document = json!({
        "format_version": "1.10.0",
        "particle_effect": {
            "description": {
                "identifier": "test:versioned",
                "basic_render_parameters": {"material": "particles_alpha", "texture": "textures/particle/particles"}
            },
            "components": {"minecraft:particle_appearance_billboard": {"size": [wrapped.clone(), wrapped.clone()]}}
            ,"curves": {"v.size": {"type": "linear", "input": wrapped.clone(), "nodes": [wrapped.clone(), 1]}},
            "events": {"spawn": {"expression": wrapped.clone()}}
        }
    });
    let findings = catalog.validate_value("particle", &document).unwrap();
    assert!(findings.is_empty(), "{findings:?}");
    for invalid in [
        json!({"expression": 1, "version": 12}),
        json!({"expression": "1", "version": "12"}),
        json!({"expression": "1", "version": -1}),
        json!({"expression": "1", "version": 1.5}),
        json!({"expression": "1", "version": 12, "extra": true}),
    ] {
        document["particle_effect"]["components"]["minecraft:particle_appearance_billboard"]
            ["size"][0] = invalid;
        assert!(!catalog
            .validate_value("particle", &document)
            .unwrap()
            .is_empty());
    }
    let particle = catalog.embedded_languages("particle").unwrap();
    for pointer in [
        "/particle_effect/components/minecraft:particle_appearance_billboard/size/*",
        "/particle_effect/components/minecraft:particle_appearance_billboard/size/*/expression",
        "/particle_effect/curves/*/input/expression",
        "/particle_effect/curves/*/nodes/*/expression",
        "/particle_effect/events/*/expression/expression",
    ] {
        assert!(particle.molang_at(pointer).is_some(), "missing {pointer}");
    }
    for definition in ["animation", "clientAnimation"] {
        let languages = catalog.embedded_languages(definition).unwrap();
        assert!(languages
            .molang_at("/animations/*/start_delay/expression")
            .is_some());
        // A timeline time holds one expression or a list of them.
        for pointer in ["/animations/*/timeline/*", "/animations/*/timeline/*/*"] {
            assert!(
                languages.molang_at(pointer).is_some(),
                "{definition} {pointer}"
            );
        }
    }
    // A behavior-pack time holds commands (`/`), entity events (`@s`) and
    // Molang: one string or a list, each told apart by its prefix. Only a
    // versioned expression object's `expression` reads every string.
    let animation = catalog.embedded_languages("animation").unwrap();
    let time = "/animations/animation.demo/timeline/0.0";
    for pointer in [time.to_owned(), format!("{time}/0")] {
        let (_, molang) = animation.molang_at(&pointer).unwrap();
        assert!(molang.starts_with.is_empty(), "{pointer}");
        assert_eq!(molang.not_starts_with, ["/", "@"], "{pointer}");
        let (_, command) = animation.mcfunction_at(&pointer).unwrap();
        assert_eq!(command.starts_with, ["/"], "{pointer}");
        assert!(command.not_starts_with.is_empty(), "{pointer}");
    }
    let (_, expression) = animation.molang_at(&format!("{time}/expression")).unwrap();
    assert_eq!(expression, EmbeddedLanguageActivation::default());
    // A resource-pack time holds only Molang, one string or a list.
    let client = catalog.embedded_languages("clientAnimation").unwrap();
    for pointer in [time.to_owned(), format!("{time}/0")] {
        assert!(client.molang_at(&pointer).is_some(), "{pointer}");
        assert!(client.mcfunction_at(&pointer).is_none(), "{pointer}");
    }
    let controller = catalog.embedded_languages("animationController").unwrap();
    assert!(controller
        .molang_at("/animation_controllers/*/states/*/on_entry/*/expression")
        .is_some());
}

#[test]
fn derives_mcfunction_locations_and_options_from_schema_annotations() {
    let catalog = BedrockCatalog::bundled().unwrap();
    let controller = catalog.embedded_languages("animationController").unwrap();
    for pointer in [
        "/animation_controllers/*/states/*/on_entry/*",
        "/animation_controllers/*/states/*/on_exit/*",
    ] {
        let (slash, activation) = controller.mcfunction_at(pointer).unwrap();
        assert_eq!(slash, EmbeddedMcfunctionLeadingSlash::Optional, "{pointer}");
        assert_eq!(activation.starts_with, ["/"], "{pointer}");
    }

    let dialogue = catalog.embedded_languages("dialogue").unwrap();
    assert_eq!(
        dialogue.mcfunction_at("/minecraft:npc_dialogue/scenes/*/buttons/*/commands/*"),
        Some((
            EmbeddedMcfunctionLeadingSlash::Required,
            EmbeddedLanguageActivation::default()
        ))
    );

    let entity = catalog.embedded_languages("entity").unwrap();
    for pointer in [
        "/minecraft:entity/events/*/queue_command/command",
        "/minecraft:entity/events/*/queue_command/command/*",
    ] {
        assert_eq!(
            entity.mcfunction_at(pointer),
            Some((
                EmbeddedMcfunctionLeadingSlash::Forbidden,
                EmbeddedLanguageActivation::default()
            )),
            "{pointer}"
        );
    }
}

#[test]
fn embedded_languages_follow_markers_through_the_schema_graph_and_keep_errors() {
    let compile = |root: Value| {
        let mut catalog = BedrockCatalog::load_bundled().unwrap();
        catalog.schemas = catalog.schemas.with_overrides(BTreeMap::from([
            ("walk/root.json".into(), root),
            (
                "walk/molang.json".into(),
                json!({"contentMediaType": "text/x-molang"}),
            ),
            (
                "walk/plain.json".into(),
                json!({"properties": {"a": {"type": "string"}}}),
            ),
        ]));
        catalog.schema_languages("walk/root.json")
    };
    let (languages, _) = compile(json!({"properties": {
        "dead": {"properties": {"x": {"$ref": "plain.json"}}},
        "*star": {"$ref": "molang.json"},
        "list": {"items": {"anyOf": [{"$ref": "molang.json"}]}},
        "self": {"$ref": "#"},
    }}))
    .unwrap();
    // `*star` is a key of its own, not a wildcard.
    assert!(languages.molang_at("/*star").is_some());
    assert!(languages.molang_at("/star").is_none());
    assert!(languages.molang_at("/*").is_none());
    assert!(languages.molang_at("/list/*").is_some());
    assert!(languages.molang_at("/dead/x/a").is_none());
    assert!(languages.mcfunction_at("/list/*").is_none());
    // A root self-reference is a cycle.
    assert!(languages.molang_at("/self/self/self/list/*").is_some());

    // Nesting has no depth limit.
    let nested = (0..40).fold(
        json!({"$ref": "molang.json"}),
        |schema, _| json!({"properties": {"x": schema}}),
    );
    let (languages, _) = compile(nested).unwrap();
    assert!(languages.molang_at(&"/x".repeat(40)).is_some());
    assert!(languages.molang_at(&"/x".repeat(39)).is_none());

    // Missing references must still fail compilation, even in an unmarked
    // branch.
    let missing = json!({"properties": {"x": {"$ref": "missing.json"}}});
    assert!(compile(missing).is_err());

    // A malformed annotation is reported even when it marks another language.
    let malformed = json!({"properties": {"x": {
        "contentMediaType": "text/x-mcfunction",
        "x-salp-embedded-language": 1,
    }}});
    assert!(compile(malformed).is_err());
}

#[test]
fn path_matchers_classify_pack_files() {
    let catalog = catalog();
    assert_eq!(
        catalog.classify("entities/cow.json", "{\"minecraft:entity\": {}}"),
        Some("entity")
    );
    assert_eq!(
        catalog.classify(
            "/workspace/addons/My BP/entities/cow.json",
            "{\"minecraft:entity\": {}}"
        ),
        Some("entity")
    );
    // Path alone is enough — Bridge uses fileContent only for pathless guessing.
    assert_eq!(catalog.classify("entities/cow.json", "{}"), Some("entity"));
    assert_eq!(
        catalog.classify(
            "entities/cow.jsonc",
            r#"{"format_version":"1.20.0","minecraft:entity":{}}"#
        ),
        Some("entity")
    );
    assert_eq!(
        catalog.classify(
            "/tmp/project/BP/entities/cow.json",
            r#"{"minecraft:entity":{}}"#
        ),
        Some("entity")
    );
    assert_eq!(
        catalog.classify(
            "/tmp/project/BP/entities/example.json",
            r#"{
  "format_version": "1.21.70",
  "minecraft:entity": {
    "description": { "identifier": "demo:example" },
    "component_groups": {
      "demo:group": { "minecraft:behavior.eat_block": { "success_chance": "1 + @" } }
    }
  }
}"#,
        ),
        Some("entity")
    );
    assert_eq!(
        catalog.classify(
            "models/entity/legacy.json",
            r#"{"format_version":"1.10.0","geometry.legacy_table":{"bones":[]}}"#
        ),
        Some("geometry")
    );
    assert_eq!(
        catalog.classify(
            "RP/models/entity/legacy.json",
            r#"{"format_version":"1.10.0","geometry.legacy_table":{"bones":[]}}"#
        ),
        Some("geometry")
    );
    assert_eq!(
        catalog.classify(
            "models/entity/modern.json",
            r#"{"minecraft:geometry":[{"description":{"identifier":"geometry.modern"}}]}"#
        ),
        Some("geometry")
    );
    assert_eq!(
        catalog.classify("entity/cow.json", r#"{"minecraft:client_entity":{}}"#),
        Some("clientEntity")
    );
    assert_eq!(
        catalog.classify("BP/animations/walk.json", "{}"),
        Some("animation")
    );
    assert_eq!(
        catalog.classify("RP/particles/spark.json", "{}"),
        Some("particle")
    );
    assert_eq!(
        catalog.classify("RP/animations/walk.json", "{}"),
        Some("clientAnimation")
    );
    assert_eq!(
        catalog.classify("RP/textures/entity/cow.png", ""),
        Some("texture")
    );
    assert_eq!(catalog.classify("RP/sounds/mob/cow.ogg", ""), Some("sound"));
    assert_eq!(catalog.classify("RP/sounds/mob/cow.wav", ""), Some("sound"));
}

#[test]
fn classification_guesses_external_json_from_file_definition_content() {
    let catalog = catalog();
    let mut keys = (0..256)
        .map(|i| format!(r#""item{i}":0"#))
        .collect::<Vec<_>>();
    assert_eq!(
        catalog.classify("settings.json", &format!("{{{}}}", keys.join(","))),
        None
    );
    keys.push(r#""animat\u0069ons":{"animation.walk":{"timeline":{}}}"#.into());
    assert_eq!(
        catalog.classify("walk.json", &format!("{{{}}}", keys.join(","))),
        Some("animation")
    );
    for (path, source, expected) in [
        ("cow.json", r#"{"minecraft:entity":{}}"#, "entity"),
        (
            "/Downloads/cow.jsonc",
            "// An external Bedrock file\n{\"minecraft:client_entity\":{}}",
            "clientEntity",
        ),
        (
            "walk.json",
            r#"{"animations":{"animation.demo.walk":{"timeline":{}}}}"#,
            "animation",
        ),
        (
            "walk.json",
            r#"{"animations":{"animation.demo.walk":{"bones":{}}}}"#,
            "clientAnimation",
        ),
        (
            "custom.json",
            r#"{"minecraft:recipe_shapeless":{}}"#,
            "recipe",
        ),
        ("custom.json", r#"{"minecraft:block":null}"#, "block"),
    ] {
        assert_eq!(catalog.classify(path, source), Some(expected), "{path}");
    }
}

#[test]
fn classification_content_fallback_preserves_path_and_pack_constraints() {
    let catalog = catalog();
    assert_eq!(
        catalog.classify("BP/entities/cow.json", r#"{"minecraft:block":{}}"#),
        Some("entity")
    );
    assert_eq!(
        catalog.classify("RP/cow.json", r#"{"minecraft:entity":{}}"#),
        None
    );
    for (path, source) in [
        ("cow.txt", r#"{"minecraft:entity":{}}"#),
        ("cow.json", r#"{"minecraft:entity":"#),
        ("cow.json", r#"{"description":"minecraft:entity"}"#),
        ("walk.json", r#"{"animations":{"timeline":{}}}"#),
        ("cow.json", "{}"),
    ] {
        assert_eq!(catalog.classify(path, source), None, "{path}: {source}");
    }
}

#[test]
fn classification_preserves_path_aliases_and_match_precedence() {
    let catalog = catalog();
    for (path, expected) in [
        ("./BP/animations/walk.json", Some("animation")),
        (
            "/workspace/My Addon/RP/animations/walk.json",
            Some("clientAnimation"),
        ),
        (
            r"C:\Users\example\My Addon\BP\animations\walk.json",
            Some("animation"),
        ),
        (
            r"C:\Users\example\My Addon\RP\animations\walk.json",
            Some("clientAnimation"),
        ),
        // The longer models/entity suffix wins over the entity directory.
        (
            "/workspace/My Addon/RP/models/entity/cow.jsonc",
            Some("geometry"),
        ),
        (
            r"C:\Users\example\My Addon\RP\models\entity\cow.jsonc",
            Some("geometry"),
        ),
        (
            "/workspace/My Addon/RP/entity/cow.jsonc",
            Some("clientEntity"),
        ),
        ("/workspace/My Addon/BP/entities/cow.jsonc", Some("entity")),
        // Filename matchers still work outside their directory-glob alternatives.
        (
            "RP/textures/armor/chainmail.texture_set.json",
            Some("textureSet"),
        ),
        ("/workspace/My Addon/BP/manifest.json", Some("manifest")),
        ("/workspace/My Addon/RP/manifest.json", Some("manifest")),
        ("/workspace/My Addon/SP/manifest.json", Some("manifest")),
        ("/workspace/My Addon/WT/manifest.json", Some("manifest")),
        // Without an explicit pack root, the ordinary manifest wins ties.
        ("/workspace/My Addon/manifest.json", Some("manifest")),
        ("RP/poi/blocks/wrong-pack.json", None),
        ("entities/cow.txt", None),
        ("entities/no-extension", None),
    ] {
        assert_eq!(catalog.classify(path, ""), expected, "{path}");
    }
}

#[test]
fn entity_component_properties_shared_match_owned_and_reuse_arcs() {
    use std::sync::Arc;

    let catalog = catalog();
    let (instance, path) = entity_components();
    let schema = catalog.resolve_schema("entity", None).unwrap();
    let owned = schema.properties(&path, Some(&instance), false).unwrap();
    let shared = schema
        .properties_shared(&path, Some(&instance), false)
        .unwrap();
    assert_eq!(owned.len(), shared.len());
    assert!(owned
        .iter()
        .zip(shared.iter())
        .all(|(left, right)| left == right.as_ref()));

    let again = schema
        .properties_shared(&path, Some(&instance), false)
        .unwrap();
    assert_eq!(shared.len(), again.len());
    let reused = shared
        .iter()
        .zip(again.iter())
        .filter(|(left, right)| Arc::ptr_eq(left, right))
        .count();
    // Warm shallow hits must share the cached Arc; dynamic/combinator
    // branches that never enter the shallow cache may still allocate.
    assert!(
        reused * 2 > shared.len(),
        "expected most component properties to reuse shallow Arcs, reused={reused}/{}",
        shared.len()
    );
}

#[test]
fn entity_completion_properties_match_full_completion_fields_and_upgrade_cleanly() {
    let catalog = BedrockCatalog::bundled().unwrap();
    let (instance, path) = entity_components();
    let schema = catalog.resolve_schema("entity", None).unwrap();
    let completion = schema
        .completion_properties(&path, Some(&instance), |_| true)
        .unwrap();
    let filtered = schema
        .completion_properties(&path, Some(&instance), |name| name.contains("minecraft:ph"))
        .unwrap();
    let full = schema
        .properties_shared(&path, Some(&instance), false)
        .unwrap();

    assert_eq!(completion.len(), full.len());
    assert!(
        !filtered.is_empty() && filtered.len() < completion.len(),
        "filtered={}",
        filtered.len()
    );
    for (left, right) in completion.iter().zip(full.iter()) {
        assert_eq!(left.name, right.name);
        assert_eq!(left.title, right.title, "{}", left.name);
        assert_eq!(left.description, right.description, "{}", left.name);
        assert_eq!(
            left.markdown_description, right.markdown_description,
            "{}",
            left.name
        );
        assert_eq!(left.types, right.types, "{}", left.name);
        assert_eq!(left.default, right.default, "{}", left.name);
        assert_eq!(
            left.default_snippets.first(),
            right.default_snippets.first(),
            "{}",
            left.name
        );
        if left.default.is_none() {
            assert_eq!(
                left.value_options.first(),
                right.value_options.first(),
                "{}",
                left.name
            );
        }
        assert_eq!(left.deprecated, right.deprecated, "{}", left.name);
        assert_eq!(left.do_not_suggest, right.do_not_suggest, "{}", left.name);
        assert_eq!(left.sort_text, right.sort_text, "{}", left.name);
    }
    // Calling `properties_shared` after `completion_properties` must still
    // materialize full editor-model metadata identical to an isolated catalog
    // (upgrading any completion-only shallow slots in place).
    let mut isolated = catalog.clone();
    isolated.schemas = catalog.schemas.with_isolated_parse_cache();
    let expected_full = isolated
        .resolve_schema("entity", None)
        .unwrap()
        .properties_shared(&path, Some(&instance), false)
        .unwrap();
    assert_eq!(full.len(), expected_full.len());
    for (actual, expected) in full.iter().zip(expected_full.iter()) {
        assert_eq!(actual.as_ref(), expected.as_ref(), "{}", actual.name);
    }
}

#[test]
fn nested_array_items_and_fragment_references_provide_properties() {
    let catalog = catalog();
    let instance = json!({
        "format_version": "1.26.0",
        "minecraft:block": {
            "permutations": [{
                "components": {
                    "minecraft:material_instances": {
                        "custom_face": {}
                    }
                }
            }]
        }
    });
    let permutation_components = vec![
        JsonPathSegment::Property("minecraft:block".into()),
        JsonPathSegment::Property("permutations".into()),
        JsonPathSegment::ArrayIndex(0),
        JsonPathSegment::Property("components".into()),
    ];
    let components = catalog
        .resolve_schema("block", None)
        .and_then(|schema| schema.properties(&permutation_components, Some(&instance), false))
        .unwrap();
    assert!(components
        .iter()
        .any(|property| property.name == "minecraft:geometry"));

    let material_instance = vec![
        JsonPathSegment::Property("minecraft:block".into()),
        JsonPathSegment::Property("permutations".into()),
        JsonPathSegment::ArrayIndex(0),
        JsonPathSegment::Property("components".into()),
        JsonPathSegment::Property("minecraft:material_instances".into()),
        JsonPathSegment::Property("custom_face".into()),
    ];
    let properties = catalog
        .resolve_schema("block", None)
        .and_then(|schema| schema.properties(&material_instance, Some(&instance), false))
        .unwrap();
    assert!(properties.iter().any(|property| property.name == "texture"));
    assert!(properties
        .iter()
        .any(|property| property.name == "render_method"));
}

/// Forms suggest the project's names wherever a schema asks for an owner's.
#[test]
fn owned_names_are_suggested_for_values_and_keys() {
    let catalog = catalog();
    let path = |names: &[&str]| {
        names
            .iter()
            .map(|name| JsonPathSegment::Property((*name).into()))
            .collect::<Vec<_>>()
    };
    let instance = json!({"animation_controllers": {"controller.animation.demo": {
        "states": {"default": {"animations": [{}], "particle_effects": [{}]}}}}});
    let state = path(&[
        "animation_controllers",
        "controller.animation.demo",
        "states",
        "default",
    ]);
    let schema = catalog
        .resolve_schema("clientAnimationController", None)
        .unwrap();
    let at = |state: &[JsonPathSegment], key: &str| {
        let mut path = state.to_vec();
        path.push(JsonPathSegment::Property(key.into()));
        path.push(JsonPathSegment::ArrayIndex(0));
        path
    };
    let effect = schema
        .properties(&at(&state, "particle_effects"), Some(&instance), false)
        .unwrap()
        .into_iter()
        .find(|property| property.name == "effect")
        .unwrap();
    assert_eq!(
        effect.reference.map(|reference| reference.key).as_deref(),
        Some("particleReference")
    );
    assert!(!effect.value_options.is_empty());
    let names = schema
        .dynamic_properties(&at(&state, "animations"), Some(&instance))
        .unwrap()
        .unwrap();
    assert!(!names.property_name_values.is_empty());
}

#[test]
fn dynamic_metadata_is_schema_driven_across_file_formats() {
    let catalog = catalog();
    let entity_path = vec![
        JsonPathSegment::Property("minecraft:entity".into()),
        JsonPathSegment::Property("component_groups".into()),
    ];
    let entity = catalog
        .resolve_schema("entity", None)
        .and_then(|schema| schema.dynamic_properties(&entity_path, Some(&json!({}))))
        .unwrap()
        .expect("entity component groups should be dynamic");
    assert!(entity.value_types.contains(&"object".to_owned()));
    let description_path = vec![
        JsonPathSegment::Property("minecraft:entity".into()),
        JsonPathSegment::Property("description".into()),
    ];
    assert!(catalog
        .resolve_schema("entity", None)
        .and_then(|schema| schema.dynamic_properties(&description_path, Some(&json!({}))))
        .unwrap()
        .is_none());

    let animation_path = vec![JsonPathSegment::Property("animations".into())];
    let animation = catalog
        .resolve_schema("animation", None)
        .and_then(|schema| schema.dynamic_properties(&animation_path, Some(&json!({}))))
        .unwrap()
        .expect("animation names should be dynamic");
    assert!(animation
        .property_name_patterns
        .iter()
        .any(|name| name.pattern.contains("animation")
            && name
                .message
                .as_deref()
                .is_some_and(|message| message.starts_with("Start the name with `animation.`"))));
    assert!(animation
        .key_patterns
        .iter()
        .any(|pattern| pattern.contains("animation")));

    let properties = catalog
        .resolve_schema("animation", None)
        .and_then(|schema| schema.properties(&[], Some(&json!({})), false))
        .unwrap();
    assert!(properties
        .iter()
        .find(|property| property.name == "animations")
        .and_then(|property| property.dynamic.as_ref())
        .is_some());
}

#[test]
fn dynamic_metadata_preserves_literals_and_selects_matching_schema_branches() {
    let catalog = catalog();
    let mut metadata = SchemaMetadata::default();
    catalog.collect_schema_metadata(
        ir(&json!({ "enum": [true, 1, "ready"], "const": false })).get(),
        "bedrock/schema/animation/main.json",
        &mut HashSet::new(),
        &mut metadata,
    );
    let mut literals = metadata
        .value_options
        .into_iter()
        .map(|option| option.value)
        .collect::<Vec<_>>();
    dedup_json_values(&mut literals);
    assert_eq!(
        literals,
        vec![json!(true), json!(1), json!("ready"), json!(false)]
    );

    let branches = json!([
        {"type": "string", "enum": ["text"]},
        {"type": "object", "properties": {"value": {"type": "boolean"}}}
    ]);
    let branches = ir(&branches);
    let selected = catalog.select_union_branches(
        branches.get().as_array().unwrap(),
        "bedrock/schema/animation/main.json",
        Some(&json!({})),
    );
    assert_eq!(selected.len(), 1);
    assert_eq!(selected[0].get("type").unwrap().as_str(), Some("object"));

    let schema = json!({
        "allOf": [
            {"patternProperties": {"^demo:": {"type": "object"}}},
            {"additionalProperties": false}
        ]
    });
    let schema = ir(&schema);
    let mut metadata = BedrockDynamicProperty::default();
    let mut found = super::traversal::DynamicKeys::default();
    catalog.collect_schema_dynamic_properties(
        schema.get(),
        "bedrock/schema/animation/main.json",
        Some(&json!({})),
        &mut HashSet::new(),
        &mut metadata,
        &mut found,
    );
    assert!(found.any);
    assert!(metadata.key_pattern_required);
}

#[test]
fn dynamic_metadata_keeps_only_name_patterns_every_name_must_match() {
    let catalog = catalog();
    let patterns = |schema: Value| {
        catalog
            .schema_property(
                "map",
                ir(&schema).get(),
                "bedrock/schema/animation/main.json",
            )
            .dynamic
            .expect("dynamic property metadata")
            .property_name_patterns
            .into_iter()
            .map(|name| name.pattern)
            .collect::<Vec<_>>()
    };
    assert_eq!(
        patterns(json!({"propertyNames": {"allOf": [{"pattern": "^a"}, {"pattern": "b$"}]}})),
        ["^a", "b$"]
    );
    // Another branch may accept the name.
    assert!(patterns(json!({
        "propertyNames": {"anyOf": [{"pattern": "^a"}, {"enum": ["b"]}]}
    }))
    .is_empty());
    assert!(patterns(json!({"anyOf": [
        {"type": "object", "propertyNames": {"pattern": "^a"}},
        {"type": "object", "additionalProperties": true}
    ]}))
    .is_empty());
}

#[test]
fn value_metadata_preserves_mixed_literals_and_array_items() {
    let catalog = catalog();
    let loop_path = [
        JsonPathSegment::Property("animations".into()),
        JsonPathSegment::Property("animation.demo.walk".into()),
        JsonPathSegment::Property("loop".into()),
    ];
    let loop_properties = catalog
        .resolve_schema("animation", None)
        .and_then(|schema| {
            schema.value_metadata(
                &loop_path,
                Some(&json!({
                    "animations": { "animation.demo.walk": { "loop": true } }
                })),
            )
        })
        .unwrap();
    let loop_values = loop_properties
        .iter()
        .flat_map(|property| property.value_options.iter())
        .map(|option| option.value.clone())
        .collect::<Vec<_>>();
    assert_eq!(
        loop_values,
        vec![json!(true), json!(false), json!("hold_on_last_frame")]
    );

    let manifest_path = [
        JsonPathSegment::Property("modules".into()),
        JsonPathSegment::ArrayIndex(0),
        JsonPathSegment::Property("type".into()),
    ];
    let item_properties = catalog
        .resolve_schema("manifest", None)
        .and_then(|schema| {
            schema.value_metadata(
                &manifest_path,
                Some(&json!({ "modules": [{ "type": "resources" }] })),
            )
        })
        .unwrap();
    assert!(item_properties
        .iter()
        .flat_map(|property| property.value_options.iter())
        .any(|option| option.value == "resources"));
}

#[test]
fn texture_value_completion_filters_and_limits_before_item_construction() {
    let catalog = catalog();
    let path = [
        JsonPathSegment::Property("texture_data".into()),
        JsonPathSegment::Property("demo:item".into()),
        JsonPathSegment::Property("textures".into()),
    ];
    for definition in ["itemTexture", "terrainTexture"] {
        let completion = catalog
            .resolve_schema(definition, None)
            .and_then(|schema| {
                schema.value_completions(
                    &path,
                    Some(&json!({
                        "texture_data": { "demo:item": { "textures": "textures/" } }
                    })),
                    "textures/",
                    2,
                )
            })
            .unwrap();
        assert!(
            completion.known_schema,
            "{definition} should resolve a schema"
        );
        assert_eq!(completion.options.len(), 2, "{definition} limit");
        assert!(
            completion.has_more,
            "{definition} should report more values"
        );
        assert!(completion.options.iter().all(|option| {
            option
                .value
                .as_str()
                .is_some_and(|value| value.starts_with("textures/"))
        }));
        assert_eq!(
            completion
                .options
                .iter()
                .map(|option| option.value.to_string())
                .collect::<HashSet<_>>()
                .len(),
            completion.options.len(),
            "{definition} should not return duplicate values"
        );
    }
}

#[test]
fn targeted_completion_documentation_collects_only_requested_fields() {
    let catalog = catalog();
    let property_path = [];
    let value_path = [JsonPathSegment::Property("format_version".into())];
    let instance = json!({ "format_version": 1 });

    let property = catalog
        .resolve_schema("manifest", None)
        .and_then(|schema| {
            schema.completion_documentation(
                &property_path,
                Some(&instance),
                &BedrockCompletionTarget::Property {
                    name: "format_version".into(),
                    include_values: false,
                },
            )
        })
        .unwrap()
        .unwrap();
    assert_eq!(property.detail.as_deref(), Some("Format Version"));
    assert!(property
        .documentation
        .as_deref()
        .is_some_and(|value| value.contains("current version")));
    assert!(property.allowed_values.is_empty());

    let hover = catalog
        .resolve_schema("manifest", None)
        .and_then(|schema| {
            schema.completion_documentation(
                &property_path,
                Some(&instance),
                &BedrockCompletionTarget::Property {
                    name: "format_version".into(),
                    include_values: true,
                },
            )
        })
        .unwrap()
        .unwrap();
    assert!(hover.allowed_values.is_empty());

    let value = catalog
        .resolve_schema("manifest", None)
        .and_then(|schema| {
            schema.completion_documentation(
                &value_path,
                Some(&instance),
                &BedrockCompletionTarget::Value("1".into()),
            )
        })
        .unwrap()
        .unwrap();
    assert!(value
        .documentation
        .as_deref()
        .is_some_and(|value| value.contains("current version")));
}

#[test]
fn do_not_suggest_is_not_reported_as_deprecation() {
    let catalog = catalog();
    let description = catalog
        .resolve_schema("block", None)
        .and_then(|schema| {
            schema.properties(
                &[
                    JsonPathSegment::Property("minecraft:block".into()),
                    JsonPathSegment::Property("description".into()),
                ],
                Some(&json!({
                    "format_version": "1.21.120",
                    "minecraft:block": { "description": {} }
                })),
                false,
            )
        })
        .unwrap();
    let hidden = description
        .iter()
        .find(|property| property.name == "properties")
        .expect("hidden legacy block properties");
    assert!(hidden.do_not_suggest);
    assert!(!hidden.deprecated);

    let components = catalog
        .resolve_schema("block", None)
        .and_then(|schema| {
            schema.properties(
                &[
                    JsonPathSegment::Property("minecraft:block".into()),
                    JsonPathSegment::Property("components".into()),
                ],
                Some(&json!({
                    "format_version": "1.21.120",
                    "minecraft:block": { "components": {} }
                })),
                false,
            )
        })
        .unwrap();
    let deprecated = components
        .iter()
        .find(|property| property.name == "minecraft:destroy_time")
        .expect("deprecated block component");
    assert!(deprecated.deprecated);
    assert!(deprecated.do_not_suggest);
}

#[test]
fn repeated_properties_keep_first_metadata_and_merge_required_in_both_sinks() {
    fn collect<'s, S: super::RootPropertySink<'s>>(
        catalog: &'s BedrockCatalog,
        schema: crate::schema_ir::Schema<'s>,
        recursive: bool,
        mut properties: S,
    ) -> S {
        let mut budget = MAX_SCHEMA_PROPERTY_TRAVERSAL_NODES;
        catalog.collect_properties_at_location(
            schema,
            "bedrock/schema/animation/main.json",
            &[],
            None::<&serde_json::Value>,
            &mut HashSet::new(),
            &mut properties,
            &mut budget,
            recursive,
            0,
        );
        properties
    }
    let catalog = catalog();
    let schema = json!({"allOf":[
        {"properties":{"shared":{"type":"string","title":"First","default":"first"}}},
        {"required":["shared"],"properties":{
            "shared":{"type":"number","title":"Later","default":5},
            "second":{"type":"boolean"}
        }}
    ]});
    let schema = ir(&schema);
    for recursive in [false, true] {
        let owned: BTreeMap<String, super::BedrockSchemaProperty> =
            collect(&catalog, schema.get(), recursive, BTreeMap::new());
        let shared = collect(
            &catalog,
            schema.get(),
            recursive,
            super::SharedProperties::new(recursive),
        )
        .into_sorted(&catalog);
        assert_eq!(owned.len(), 2);
        assert_eq!(shared.len(), 2);
        for (property, shared) in owned.values().zip(&shared) {
            assert_eq!(property, shared.as_ref());
        }
        let property = &owned["shared"];
        assert!(property.required);
        assert_eq!(property.title.as_deref(), Some("First"));
        assert_eq!(property.types, ["string"]);
        assert_eq!(property.default, Some(json!("first")));
        assert!(!owned["second"].required);
    }
}

#[test]
fn properties_at_location_only_advertise_the_matching_union_branch() {
    let catalog = catalog();
    let schema = json!({
        "anyOf": [
            {
                "type": "object",
                "required": ["kind"],
                "properties": {"object_only": {"type": "string"}}
            },
            {
                "type": "object",
                "required": ["other"],
                "properties": {"other_only": {"type": "string"}}
            }
        ]
    });
    let mut properties = BTreeMap::<String, super::BedrockSchemaProperty>::new();
    let mut budget = MAX_SCHEMA_PROPERTY_TRAVERSAL_NODES;
    catalog.collect_properties_at_location(
        ir(&schema).get(),
        "bedrock/schema/animation/main.json",
        &[],
        Some(&json!({"kind": "demo"})),
        &mut HashSet::new(),
        &mut properties,
        &mut budget,
        false,
        0,
    );
    assert!(properties.contains_key("object_only"));
    assert!(!properties.contains_key("other_only"));
}

#[test]
fn schema_property_exposes_required_nested_object_and_array_metadata() {
    let catalog = catalog();
    let property = catalog.schema_property_with_shape(
        "config",
        ir(&json!({
            "type": "object",
            "properties": {
                "enabled": { "type": "boolean", "default": true },
                "steps": {
                    "type": "array",
                    "items": {
                        "type": "object",
                        "required": ["command"],
                        "properties": {
                            "command": { "type": "string" }
                        }
                    }
                }
            },
            "required": ["enabled"]
        }))
        .get(),
        "bedrock/schema/animation/main.json",
        true,
    );
    let enabled = property
        .properties
        .iter()
        .find(|child| child.name == "enabled")
        .unwrap();
    assert!(enabled.required);
    assert_eq!(enabled.default, Some(json!(true)));
    let steps = property
        .properties
        .iter()
        .find(|child| child.name == "steps")
        .unwrap();
    let item = steps.items.as_ref().unwrap();
    assert!(
        item.properties
            .iter()
            .find(|child| child.name == "command")
            .unwrap()
            .required
    );
}

#[test]
fn recursive_schema_shape_shares_one_budget_across_properties_and_items() {
    fn count_nodes(property: &super::BedrockSchemaProperty) -> usize {
        1 + property.properties.iter().map(count_nodes).sum::<usize>()
            + property.items.as_deref().map(count_nodes).unwrap_or(0)
    }

    let catalog = catalog();
    let schema = json!({
        "type": "object",
        "properties": {
            "a": {
                "type": "array",
                "items": {
                    "type": "object",
                    "properties": {
                        "first": { "type": "boolean" },
                        "second": { "type": "string" }
                    }
                }
            },
            "b": { "type": "array", "items": { "type": "number" } }
        }
    });
    for (depth, available_nodes) in [(0, 7), (super::MAX_RECURSIVE_SCHEMA_SHAPE_DEPTH - 1, 3)] {
        for initial_budget in 1..=8 {
            let mut budget = initial_budget;
            let property = catalog.schema_property_depth(
                "root",
                ir(&schema).get(),
                "bedrock/schema/animation/main.json",
                depth,
                &mut budget,
            );
            let expected_nodes = initial_budget.min(available_nodes);
            assert_eq!(
                count_nodes(&property),
                expected_nodes,
                "budget {initial_budget} at depth {depth}"
            );
            assert_eq!(budget, initial_budget - expected_nodes);
        }
    }
}

#[test]
fn recursive_schema_metadata_reexpands_referenced_array_items() {
    let catalog = catalog();
    let schema = catalog
        .schemas
        .get("bedrock/schema/entity/general/entityTypeLegacy.json")
        .unwrap();
    let property = catalog.schema_property_with_shape(
        "entity_types",
        schema,
        "bedrock/schema/entity/general/entityTypeLegacy.json",
        true,
    );
    let item = property.items.as_ref().expect("entity type array item");
    let filters = item
        .properties
        .iter()
        .find(|child| child.name == "filters")
        .expect("entity type filters property");
    let filter = filters.items.as_ref().expect("filter array item");
    assert!(
        filter.properties.iter().any(|child| child.name == "test"),
        "referenced filter item should expose schema fields"
    );
}

#[test]
fn completion_collects_all_bundled_schema_keyword_shapes() {
    let catalog = catalog();
    let schema = json!({
        "type": "object",
        "properties": {
            "direct": {"type":"string"},
            "list": {"type":"array", "items":{"type":"object", "properties":{"item_only":{"type":"string"}}}},
            "named": {"type":"object", "patternProperties":{"^demo:":{"type":"object", "properties":{"pattern_only":{"type":"string"}}}}},
            "open": {"type":"object", "additionalProperties":{"type":"object", "properties":{"additional_only":{"type":"string"}}}}
        },
        "allOf": [{"properties":{"all_of":{"type":"string"}}}],
        "anyOf": [
            {"required":["kind"], "properties":{"any_of":{"type":"string"}}},
            {"required":["missing"], "properties":{"wrong_any_of":{"type":"string"}}}
        ],
        "oneOf": [
            {"properties":{"flag":{"const":true}, "one_of":{"type":"string"}}},
            {"properties":{"flag":{"const":false}, "wrong_one_of":{"type":"string"}}}
        ],
        "dependencies": {
            "trigger": {"properties":{"dependency":{"type":"string"}}}
        },
        "if": {"properties":{"enabled":{"const":true}}},
        "then": {"properties":{"then_only":{"type":"string"}}},
        "else": {"properties":{"else_only":{"type":"string"}}},
        "not": {"properties":{"never_suggest":{"type":"string"}}}
    });
    let instance = json!({"kind":"demo", "flag":true, "trigger":true, "enabled":true});
    let mut properties = BTreeMap::<String, super::BedrockSchemaProperty>::new();
    let mut budget = MAX_SCHEMA_PROPERTY_TRAVERSAL_NODES;
    catalog.collect_properties_at_location(
        ir(&schema).get(),
        "bedrock/schema/animation/main.json",
        &[],
        Some(&instance),
        &mut HashSet::new(),
        &mut properties,
        &mut budget,
        false,
        0,
    );
    for expected in [
        "direct",
        "all_of",
        "any_of",
        "one_of",
        "dependency",
        "then_only",
    ] {
        assert!(properties.contains_key(expected), "missing {expected}");
    }
    for excluded in ["wrong_any_of", "wrong_one_of", "else_only", "never_suggest"] {
        assert!(!properties.contains_key(excluded), "included {excluded}");
    }

    for (path, expected) in [
        (
            vec![
                JsonPathSegment::Property("list".into()),
                JsonPathSegment::ArrayIndex(0),
            ],
            "item_only",
        ),
        (
            vec![
                JsonPathSegment::Property("named".into()),
                JsonPathSegment::Property("demo:value".into()),
            ],
            "pattern_only",
        ),
        (
            vec![
                JsonPathSegment::Property("open".into()),
                JsonPathSegment::Property("anything".into()),
            ],
            "additional_only",
        ),
    ] {
        let mut nested = BTreeMap::<String, super::BedrockSchemaProperty>::new();
        let mut budget = MAX_SCHEMA_PROPERTY_TRAVERSAL_NODES;
        catalog.collect_properties_at_location(
            ir(&schema).get(),
            "bedrock/schema/animation/main.json",
            &path,
            Some(&instance),
            &mut HashSet::new(),
            &mut nested,
            &mut budget,
            false,
            0,
        );
        assert!(nested.contains_key(expected), "missing {expected}");
    }

    let mut referenced = BTreeMap::<String, super::BedrockSchemaProperty>::new();
    let mut budget = MAX_SCHEMA_PROPERTY_TRAVERSAL_NODES;
    catalog.collect_properties_at_location(
        ir(&json!({"$ref":"main.json"})).get(),
        "bedrock/schema/manifest/main.json",
        &[],
        Some(&json!({})),
        &mut HashSet::new(),
        &mut referenced,
        &mut budget,
        false,
        0,
    );
    assert!(referenced.contains_key("format_version"));

    let metadata = catalog.schema_property(
        "metadata",
        ir(&json!({
            "title":"Title",
            "description":"Description",
            "markdownDescription":"**Markdown**",
            "type":["string","null"],
            "enum":["a", 2],
            "markdownEnumDescriptions":["First", "Second"],
            "const":"constant",
            "default":"a",
            "defaultSnippets":[{"body":true}],
            "deprecated":true,
            "doNotSuggest":true,
            "readOnly":true,
            "suggestSortText":"001"
        }))
        .get(),
        "bedrock/schema/animation/main.json",
    );
    assert_eq!(metadata.title.as_deref(), Some("Title"));
    assert_eq!(
        metadata.markdown_description.as_deref(),
        Some("**Markdown**")
    );
    assert!(metadata.types.contains(&"string".into()));
    assert!(metadata
        .value_options
        .iter()
        .any(|value| value.value == 2 && value.description.as_deref() == Some("Second")));
    assert!(metadata
        .value_options
        .iter()
        .any(|value| value.value == "a" && value.description.as_deref() == Some("First")));
    assert!(metadata
        .value_options
        .iter()
        .any(|value| value.value == "constant"));
    assert_eq!(metadata.default, Some(json!("a")));
    assert_eq!(metadata.default_snippets, [json!(true)]);
    assert!(metadata.deprecated && metadata.do_not_suggest && metadata.read_only);
    assert_eq!(metadata.sort_text.as_deref(), Some("001"));

    let mut completion_values = CompletionValueMetadataBuilder::new(&catalog.schemas);
    catalog.collect_schema_metadata(
        ir(&json!({
            "type":"string",
            "default":"default",
            "defaultSnippets":[{"body":"snippet"}],
            "examples":["example"],
            "enum":["enum"]
        }))
        .get(),
        "bedrock/schema/animation/main.json",
        &mut HashSet::new(),
        &mut completion_values,
    );
    let completion_values = completion_values.finish();
    for expected in ["default", "enum", "example", "snippet"] {
        assert!(
            completion_values
                .options
                .items
                .iter()
                .any(|option| completion_values.options.display(option) == expected),
            "missing value completion {expected}"
        );
    }

    let dynamic = catalog.schema_property(
        "dynamic",
        ir(&json!({
            "type":"object",
            "propertyNames":{"enum":["known"], "pattern":"^[a-z]+$"},
            "additionalProperties":{"enum":["value"]}
        }))
        .get(),
        "bedrock/schema/animation/main.json",
    );
    let dynamic = dynamic.dynamic.expect("dynamic property metadata");
    assert!(dynamic.property_name_values.contains(&"known".into()));
    assert_eq!(
        dynamic.property_name_patterns,
        [crate::BedrockPropertyNamePattern {
            pattern: "^[a-z]+$".into(),
            message: None,
        }]
    );
    assert!(dynamic.values.contains(&"value".into()));
}

#[test]
fn union_failures_report_the_concrete_nested_reason() {
    let schema = json!({
        "anyOf": [
            { "type": "array", "items": { "type": "object", "required": ["spawn_entity"] } },
            { "type": "object" }
        ]
    });
    let finding = TestValidator::new(&schema).findings(&json!([{}])).remove(0);
    assert_eq!(finding.code, "required");
    assert!(!finding.message.contains("any allowed schema form"));
    assert!(finding
        .message
        .contains("Missing required property `spawn_entity`"));
    assert!(finding.help.contains("Add the required property"));
}

#[derive(Debug)]
struct Identifiers(Vec<String>);

impl crate::SchemaReferenceSource for Identifiers {
    fn reference_values(&self, _: &str, _: Option<&str>, _: &str) -> Vec<String> {
        self.0.clone()
    }

    fn block_state_domains(&self, _: &str) -> Option<BTreeMap<String, Vec<Value>>> {
        None
    }
}

#[test]
fn shared_sets_report_exactly_like_inline_enums() {
    let reference = json!({"x-salp-reference":{
        "kind":"entity", "key":"identifier", "check":"exists"
    }});
    let sounds = (0..70)
        .map(|index| format!("sound.{index}"))
        .collect::<Vec<_>>();
    let authored = json!({
        "type": "object",
        "properties": {
            "id": reference,
            "spawn": {"anyOf": [{"type": "object"}, reference]},
            "sound": {"type": "string", "enum": sounds}
        }
    });
    for names in [
        vec!["demo:cow", "demo:pig"],
        vec!["demo:a", "demo:b", "demo:cow", "demo:pig", "demo:z"],
    ] {
        let values = names
            .iter()
            .map(|name| name.to_string())
            .collect::<Vec<_>>();
        let context = std::sync::Arc::new(crate::BedrockSchemaContext::new(
            Default::default(),
            Default::default(),
            Default::default(),
            Some(std::sync::Arc::new(Identifiers(values.clone()))),
            Default::default(),
        ));
        let mut inline = authored.clone();
        crate::schema_keywords::project_schema(&mut inline, &context, true).unwrap();
        // Large string enums are searched by the chunk's sorted index.
        let mut shared = authored.clone();
        crate::schema_keywords::project_schema(&mut shared, &context, true).unwrap();
        assert!(ir(&shared)
            .get()
            .pointer("/properties/sound/enum")
            .unwrap()
            .as_array()
            .unwrap()
            .is_sorted_strings());
        for pointer in ["/properties/id", "/properties/spawn/anyOf/1"] {
            let node = inline
                .pointer_mut(pointer)
                .unwrap()
                .as_object_mut()
                .unwrap();
            assert!(node
                .remove(crate::schema_keywords::REFERENCE_SET_KEYWORD)
                .is_some());
            node.insert("enum".into(), json!(values));
        }
        let shared = TestValidator::with_context(&shared, std::sync::Arc::clone(&context));
        let inline = TestValidator::new(&inline);
        for instance in [
            json!({"id": "demo:co"}),
            json!({"id": 3}),
            json!({"spawn": "demo:pg"}),
            json!({"id": "demo:cow", "spawn": "demo:pig"}),
            json!({"sound": "sound.7x"}),
            json!({"sound": 7, "id": "x"}),
            json!({"sound": "sound.69"}),
        ] {
            let expected = inline.findings(&instance);
            let mut found = shared.findings(&instance);
            // Only the kind of finding says that the names are the project's.
            for finding in &mut found {
                if finding.code == "reference" {
                    finding.code = "enum".into();
                    finding.help =
                        "Replace the highlighted value with one of the allowed values.".into();
                }
            }
            assert_eq!(found, expected, "{instance}");
            assert_eq!(shared.is_valid(&instance), expected.is_empty());
        }
    }
}

#[test]
fn nested_unions_prefer_the_array_item_failure() {
    let schema = json!({
        "anyOf": [
            {
                "type": "array",
                "items": {
                    "type": "object",
                    "properties": {
                        "spawn_item": {
                            "anyOf": [
                                { "type": "string", "enum": ["minecraft:egg"] },
                                { "type": "string", "enum": ["minecraft:sniffer_egg"] }
                            ]
                        }
                    }
                }
            },
            { "type": "object" }
        ]
    });
    let instance = json!([{"spawn_item": "astroexp:pearl"}]);
    let finding = TestValidator::new(&schema).findings(&instance).remove(0);

    assert_eq!(finding.instance_path, "/0/spawn_item");
    assert_eq!(finding.code, "enum");
    assert!(!finding.message.contains("Expected object"));
}

#[test]
fn entity_migrations_apply_equally_to_components_and_component_groups() {
    let catalog = catalog();
    let document = |version: &str, component: &str, value: Value, grouped: bool| {
        let mut body = json!({"description": {"identifier": "demo:audit"}});
        if grouped {
            body["component_groups"] = json!({"demo:test": {component: value}});
        } else {
            body["components"] = json!({component: value});
        }
        json!({"format_version": version, "minecraft:entity": body})
    };
    for grouped in [false, true] {
        for (version, component, value) in [
            (
                "1.26.30",
                "minecraft:air_drag_modifier",
                json!({"value": 0.5}),
            ),
            (
                "1.26.40",
                "minecraft:pushable_by_entity",
                json!({"presets": [{"push_mode": "ball", "require_collision_overlap": true}]}),
            ),
            (
                "1.26.50",
                "minecraft:behavior.ranged_attack",
                json!({"attack_range": {"min": 0, "max": 15}, "attack_interval": {"min": 1, "max": 3}}),
            ),
            (
                "1.26.60",
                "minecraft:trail",
                json!({"radius": 2, "replaceable_blocks": [{"name": "minecraft:air"}], "force_replace_matched_blocks": true}),
            ),
            (
                "1.26.60",
                "minecraft:transformation",
                json!({"delay": {"value": 2}, "begin_transform_sound": ["mob.zombie.unfect"]}),
            ),
        ] {
            let findings = catalog
                .validate_value("entity", &document(version, component, value, grouped))
                .unwrap();
            assert!(
                findings.is_empty(),
                "{version} {component} grouped={grouped}: {findings:?}"
            );
        }
        for (version, component, value) in [
            (
                "1.26.30",
                "minecraft:pushable_by_entity",
                json!({"presets": [{"require_collision_overlap": true}]}),
            ),
            (
                "1.26.50",
                "minecraft:behavior.ranged_attack",
                json!({"attack_range": 15}),
            ),
            ("1.26.60", "minecraft:trail", json!({"radius": 17})),
            (
                "1.26.60",
                "minecraft:transformation",
                json!({"delay": {"value": -1}}),
            ),
            ("1.26.60", "minecraft:attack", json!({"damage": [1, 3]})),
        ] {
            let findings = catalog
                .validate_value("entity", &document(version, component, value, grouped))
                .unwrap();
            assert!(
                !findings.is_empty(),
                "accepted invalid {version} {component} grouped={grouped}"
            );
        }
        assert!(catalog
            .validate_value(
                "entity",
                &document(
                    "1.26.40",
                    "minecraft:timer",
                    json!({"time": [1,3]}),
                    grouped
                )
            )
            .unwrap()
            .is_empty());
        assert!(!catalog
            .validate_value(
                "entity",
                &document(
                    "1.26.50",
                    "minecraft:timer",
                    json!({"time": [1,3]}),
                    grouped
                )
            )
            .unwrap()
            .is_empty());
    }
}

#[test]
fn manifest_v3_supports_all_setting_types_and_preserves_v2() {
    let catalog = catalog();
    let mut document = json!({
        "format_version": 3,
        "header": {"name": "Audit", "uuid": "12345678-1234-1234-1234-123456789012", "version": "1.0.0", "min_engine_version": "1.26.50"},
        "modules": [{"type": "data", "uuid": "12345678-1234-1234-1234-123456789013", "version": "1.0.0"}],
        "metadata": {"authors": ["Audit"]},
        "settings": [
            {"type":"label", "text":"Settings"},
            {"type":"toggle", "name":"demo:toggle", "text":"Toggle", "default": true},
            {"type":"slider", "name":"demo:slider", "text":"Slider", "min":0, "max":10, "step":1, "default":2},
            {"type":"dropdown", "name":"demo:dropdown", "text":"Dropdown", "options":[{"name":"a","text":"A"},{"name":"b","text":"B"}], "default":"a"},
            {"type":"multiselect", "name":"demo:multi", "text":"Multi", "options":[{"name":"a","text":"A"},{"name":"b","text":"B"}], "defaults":["a"], "selection_text":"Choose"}
        ]
    });
    let findings = catalog.validate_value("manifest", &document).unwrap();
    assert!(findings.is_empty(), "{findings:?}");
    document["settings"][2]["step"] = json!(0);
    assert!(!catalog
        .validate_value("manifest", &document)
        .unwrap()
        .is_empty());
    let legacy = json!({"format_version":2, "header":{"name":"Audit","description":"Legacy","uuid":"12345678-1234-1234-1234-123456789012","version":[1,0,0],"pack_scope":"world"},"modules":[{"type":"data","uuid":"12345678-1234-1234-1234-123456789013","version":[1,0,0]}]});
    assert!(catalog
        .validate_value("manifest", &legacy)
        .unwrap()
        .is_empty());
}

#[test]
fn format_versions_before_a_file_type_are_reported_not_skipped() {
    let catalog = catalog();
    let codes =
        |definition: &str, document: &Value| validation_codes(&catalog, definition, document);
    let preset = |format_version: &str| {
        json!({
            "format_version": format_version,
            "minecraft:aim_assist_preset": { "identifier": "demo:preset" }
        })
    };
    assert_eq!(
        codes("aimAssistPreset", &preset("1.21.40")),
        [(String::new(), "format-version".to_owned())]
    );
    assert_eq!(codes("aimAssistPreset", &preset("1.21.50")), []);

    // Geometry formats newer than the last copied folder are checked too.
    let geometry = json!({ "format_version": "1.26.10", "minecraft:geometry": "nope" });
    assert_eq!(
        codes("geometry", &geometry),
        [("/minecraft:geometry".to_owned(), "type".to_owned())]
    );
}

#[test]
fn merged_version_lists_keep_each_versions_members() {
    let catalog = catalog();
    let codes =
        |definition: &str, document: &Value| validation_codes(&catalog, definition, document);
    // Deprecated in favor of `control_scheme` from 1.21.90.
    let align = |format_version: &str| {
        let instance = json!({
            "format_version": format_version,
            "minecraft:camera_preset": { "identifier": "demo:follow" }
        });
        let context = crate::BedrockSchemaContext::default().with_active_parts(
            "BP/cameras/presets/follow.json".into(),
            Some(format_version),
            None,
        );
        let context = catalog.validation_context(std::sync::Arc::new(context));
        let property = catalog
            .resolve_schema("cameraPreset", Some(&context))
            .unwrap()
            .properties(
                &[JsonPathSegment::Property("minecraft:camera_preset".into())],
                Some(&instance),
                false,
            )
            .unwrap()
            .into_iter()
            .find(|property| property.name == "align_target_and_camera_forward")
            .unwrap();
        (property.deprecated, property.do_not_suggest)
    };
    assert_eq!(align("1.21.40"), (false, false));
    assert_eq!(align("1.21.90"), (true, true));
    // Absent between its versions.
    assert_eq!(align("1.21.30"), (false, true));

    // `preset` alone from 1.21.0; targeting options from 1.21.70.
    let aim_assist = |format_version: &str, aim_assist: Value| {
        codes(
            "cameraPreset",
            &json!({
                "format_version": format_version,
                "minecraft:camera_preset": {
                    "identifier": "demo:follow",
                    "aim_assist": aim_assist
                }
            }),
        )
    };
    for version in ["1.21.0", "1.21.30", "1.21.60", "1.21.70"] {
        assert_eq!(
            aim_assist(version, json!({"preset": "minecraft:aim_assist_default"})),
            []
        );
    }
    assert_ne!(aim_assist("1.21.60", json!({"distance": 8})), []);
    assert_eq!(aim_assist("1.21.70", json!({"distance": 8})), []);

    let client_biome = |format_version: &str| {
        json!({
            "format_version": format_version,
            "minecraft:client_biome": {
                "description": { "identifier": "demo:biome" },
                "components": { "minecraft:precipitation": {} }
            }
        })
    };
    let precipitation = "/minecraft:client_biome/components/minecraft:precipitation";
    assert_eq!(
        codes("clientBiome", &client_biome("1.21.100")),
        [(precipitation.to_owned(), "format-version".to_owned())]
    );
    assert!(!codes("clientBiome", &client_biome("1.21.110"))
        .iter()
        .any(|(path, _)| path == precipitation));
}

#[test]
fn smithing_results_keep_their_item_objects_and_gate_identifiers() {
    let catalog = catalog();
    let recipe = |format_version: &str, tags: Value, result: Value| {
        json!({
            "format_version": format_version,
            "minecraft:recipe_smithing_transform": {
                "description": { "identifier": "demo:upgrade" },
                "tags": tags,
                "base": "minecraft:diamond_sword",
                "addition": "minecraft:netherite_ingot",
                "result": result
            }
        })
    };
    let codes = |recipe: &Value| validation_codes(&catalog, "recipe", recipe);
    let item = json!({ "item": "minecraft:netherite_sword", "count": 1 });
    for format_version in ["1.19.60", "1.20.10"] {
        let listed = recipe(format_version, json!(["crafting_table"]), json!([item]));
        assert_eq!(codes(&listed), [], "{format_version}");
    }
    let current = recipe(
        "1.20.10",
        json!(["smithing_table"]),
        json!("minecraft:netherite_sword"),
    );
    assert_eq!(codes(&current), []);
    let early = recipe(
        "1.19.60",
        json!(["crafting_table"]),
        json!("minecraft:netherite_sword"),
    );
    assert_eq!(
        codes(&early),
        [(
            "/minecraft:recipe_smithing_transform/result".to_owned(),
            "format-version".to_owned()
        )]
    );
}

#[test]
fn upstream_pr103_fix_regressions() {
    let catalog = catalog();
    assert_eq!(
        catalog.classify("RP/cubemaps/demo.json", "{}"),
        Some("cubemapSettings")
    );
    assert_eq!(
        catalog.classify("RP/font/ascii.json", "{}"),
        Some("fontLayout")
    );
    for version in ["1.16.0", "1.18.10"] {
        let recipe = json!({"format_version":version,"minecraft:recipe_brewing_mix":{"description":{"identifier":"demo:mix"},"tags":["brewing_stand"],"input":"minecraft:potion","reagent":"minecraft:nether_wart","output":"minecraft:potion"}});
        let findings = catalog.validate_value("recipe", &recipe).unwrap();
        assert!(findings.is_empty(), "{version}: {findings:?}");
    }
    let atlas = json!({"resource_pack_name":"demo","texture_name":"atlas.items","texture_data":{"demo":{"textures":{"path":"textures/items/apple","tint_color":"#ffffff"}}}});
    assert!(catalog
        .validate_value("itemTexture", &atlas)
        .unwrap()
        .is_empty());
    let texture = json!({"format_version":"1.21.30","minecraft:texture_set":{"color":[255,255,255,255],"metalness_emissive_roughness_subsurface":[0,0,128,255]}});
    let findings = catalog.validate_value("textureSet", &texture).unwrap();
    assert!(findings.is_empty(), "{findings:?}");
    let mut legacy = texture.clone();
    legacy["format_version"] = json!("1.16.100");
    assert!(!catalog
        .validate_value("textureSet", &legacy)
        .unwrap()
        .is_empty());
}

#[test]
fn dimension_cloud_height_uses_documented_format_and_full_band() {
    let catalog = catalog();
    let document = |height| json!({"format_version":"1.26.50","minecraft:dimension":{"description":{"identifier":"demo:sky"},"components":{"minecraft:generation":{"generator_type":"void"},"minecraft:clouds":{"height":height}}}});
    for height in [-512, 512] {
        let findings = catalog
            .validate_value("dimension", &document(height))
            .unwrap();
        assert!(findings.is_empty(), "{height}: {findings:?}");
    }
    for height in [-513, 513] {
        assert!(!catalog
            .validate_value("dimension", &document(height))
            .unwrap()
            .is_empty());
    }
}

#[test]
fn server_and_streamed_sound_definitions_follow_version_boundaries() {
    let catalog = catalog();
    assert_eq!(
        catalog.classify("BP/sounds/sound_definitions.json", "{}"),
        Some("serverSoundDefinition")
    );
    assert_eq!(
        catalog.classify("RP/sounds/sound_definitions.json", "{}"),
        Some("soundDefinition")
    );
    let mut server = json!({"format_version":"1.26.50","minecraft:server_sound_definitions":[{"sound_event_name":"demo:sound","broadcast_range":48,"duration_info":{"mode":"game_time","seconds":4},"music_info":{"artist":"Demo"},"tags":{"demo:mood":["calm","quiet"]}}]});
    let findings = catalog
        .validate_value("serverSoundDefinition", &server)
        .unwrap();
    assert!(findings.is_empty(), "{findings:?}");
    server["format_version"] = json!("1.26.40");
    assert!(!catalog
        .validate_value("serverSoundDefinition", &server)
        .unwrap()
        .is_empty());
    let stream = json!({"format_version":"1.26.50","sound_definitions":{"demo:stream":{"category":"ambient","sounds":[{"name":"sounds/demo","stream":true,"allow_concurrent_streaming":true}]}}});
    assert!(catalog
        .validate_value("soundDefinition", &stream)
        .unwrap()
        .is_empty());
    for (reference, value) in [
        (
            "/data/bedrock/schema/poi/block.json",
            json!({"description":{"identifier":"demo:home"},"blocks":["demo:block"],"tickets":2}),
        ),
        (
            "/data/bedrock/schema/poi/tag.json",
            json!({"description":{"identifier":"demo:tag"},"parents":["minecraft:village"]}),
        ),
    ] {
        assert!(catalog
            .resolve_schema(reference, None)
            .and_then(|schema| schema.validate_value(&value))
            .unwrap()
            .is_empty());
    }
}

#[test]
fn upstream_event_and_category_corrections_preserve_legacy_forms() {
    let catalog = catalog();
    for grouped in [false, true] {
        let document = |version: &str, event: Value| {
            let mut body = json!({"description":{"identifier":"demo:home"}});
            let component = json!({"minecraft:behavior.go_home":{"on_home": event}});
            if grouped {
                body["component_groups"] = json!({"demo:home": component});
            } else {
                body["components"] = component;
            }
            json!({"format_version":version,"minecraft:entity":body})
        };
        let event = json!({"event":"demo:arrived","target":"self"});
        assert!(catalog
            .validate_value("entity", &document("1.26.10", event.clone()))
            .unwrap()
            .is_empty());
        assert!(!catalog
            .validate_value("entity", &document("1.26.20", event.clone()))
            .unwrap()
            .is_empty());
        assert!(catalog
            .validate_value("entity", &document("1.26.20", json!([event])))
            .unwrap()
            .is_empty());
    }
    assert!(catalog
        .resolve_schema("/data/bedrock/schema/general/creativeCategory.json", None)
        .and_then(|schema| schema.validate_value(&json!("commands")))
        .unwrap()
        .is_empty());
    assert!(!catalog
        .resolve_schema("/data/bedrock/schema/general/menuCategory.json", None)
        .and_then(|schema| schema.validate_value(&json!("commands")))
        .unwrap()
        .is_empty());
}

#[test]
fn texture_and_sound_roots_validate_formats_and_payloads_without_compilation_errors() {
    let catalog = catalog();
    for (kind, payload, body) in [
        (
            "textureSet",
            "minecraft:texture_set",
            json!({"color":"textures/demo"}),
        ),
        ("soundDefinition", "sound_definitions", json!({})),
    ] {
        let reference = format!("/data/bedrock/schema/{kind}/main.json");
        for version in [json!(123), json!(null), json!("1.99.0"), json!("1.9.1")] {
            let document = json!({"format_version":version, payload:body});
            assert!(
                !catalog.validate_value(kind, &document).unwrap().is_empty(),
                "{kind}: {document}"
            );
            assert!(!catalog
                .resolve_schema(&reference, None)
                .and_then(|schema| schema.validate_value(&document))
                .unwrap()
                .is_empty());
        }
        for version in [
            "1.9.0", "1.16.100", "1.21.20", "1.21.30", "1.26.40", "1.26.50",
        ] {
            let document = json!({"format_version":version, payload:body});
            assert!(
                catalog.validate_value(kind, &document).unwrap().is_empty(),
                "{kind}: {version}"
            );
            assert!(catalog
                .resolve_schema(&reference, None)
                .and_then(|schema| schema.validate_value(&document))
                .unwrap()
                .is_empty());
            assert!(!catalog
                .validate_value(kind, &json!({"format_version":version}))
                .unwrap()
                .is_empty());
        }
        let document = json!({"format_version":"1.9.0", payload:123});
        assert!(!catalog.validate_value(kind, &document).unwrap().is_empty());
    }
}

#[test]
fn specialization_removes_empty_all_of_for_unmatched_versions() {
    let schema = ir(&json!({"type":"object", "allOf":[{
        "if":{"properties":{"format_version":{"const":"1.0.0"}}},
        "then":{"required":["payload"]}
    }]}));
    let schema = specialize_format_version_schema(
        &schema,
        salp_json::JsonDocument::parse(json!({"format_version":"2.0.0"}).to_string())
            .root()
            .unwrap(),
    );
    assert_eq!(schema.to_value(), json!({"type": "object"}));
}

#[test]
fn editor_metadata_exposes_validation_keywords_and_examples() {
    let catalog = catalog();
    let mut metadata = SchemaMetadata::default();
    catalog.collect_schema_metadata(
        ir(&json!({
            "allOf": [
                { "type": "number", "minimum": 0, "exclusiveMaximum": 10, "multipleOf": 0.5 },
                { "minimum": 5, "examples": [2.5, 7] }
            ],
            "anyOf": [{ "type": "string", "pattern": "^[a-z]+$", "maxLength": 12 }]
        }))
        .get(),
        "bedrock/schema/animation/main.json",
        &mut HashSet::new(),
        &mut metadata,
    );
    let property = metadata.into_property("speed");
    let constraints = &property.constraints;
    // The first value wins, as for other schema metadata.
    assert_eq!(constraints.minimum, Some(0.into()));
    assert_eq!(constraints.exclusive_maximum, Some(10.into()));
    assert_eq!(constraints.multiple_of, serde_json::Number::from_f64(0.5));
    assert_eq!(constraints.pattern.as_deref(), Some("^[a-z]+$"));
    assert_eq!(constraints.max_length, Some(12));
    assert_eq!(property.examples, vec![json!(2.5), json!(7)]);
    let serialized = serde_json::to_value(&property).unwrap();
    assert_eq!(serialized["constraints"]["exclusive_maximum"], json!(10));
    assert!(serialized["constraints"].get("min_items").is_none());

    // Draft-04 boolean exclusive bounds move the paired bound.
    let mut legacy = SchemaMetadata::default();
    catalog.collect_schema_metadata(
        ir(&json!({ "type": "integer", "maximum": 4, "exclusiveMaximum": true })).get(),
        "bedrock/schema/animation/main.json",
        &mut HashSet::new(),
        &mut legacy,
    );
    let legacy = legacy.into_property("count").constraints;
    assert_eq!(
        (legacy.maximum, legacy.exclusive_maximum),
        (None, Some(4.into()))
    );

    let plain = SchemaMetadata::default().into_property("plain");
    let serialized = serde_json::to_value(&plain).unwrap();
    assert!(serialized.get("constraints").is_none());
    assert!(serialized.get("examples").is_none());
}

#[test]
fn shallow_properties_describe_array_items_through_combinators() {
    let catalog = catalog();
    let property = catalog.schema_property(
        "command",
        ir(&json!({
            "anyOf": [
                { "type": "string" },
                { "type": "array", "items": { "type": "string", "minLength": 1, "examples": ["say hi"] } }
            ]
        })).get(),
        "bedrock/schema/animation/main.json",
    );
    let items = property.items.expect("shallow item schema");
    assert_eq!(items.types, vec!["string".to_owned()]);
    assert_eq!(items.constraints.min_length, Some(1));
    assert_eq!(items.examples, vec![json!("say hi")]);
    assert!(items.items.is_none());
}

#[test]
fn schema_findings_offer_structured_fixes() {
    let catalog = catalog();
    let fix_values = |findings: &[crate::BedrockSchemaDiagnostic], code: &str| {
        findings
            .iter()
            .filter(|finding| finding.code == code)
            .flat_map(|finding| {
                finding
                    .fixes
                    .iter()
                    .map(|fix| (fix.pointer.clone(), fix.value.clone()))
            })
            .collect::<Vec<_>>()
    };

    // Missing root properties get an "Add" fix.
    let findings = catalog
        .validate_value("entity", &json!({ "minecraft:entity": {} }))
        .unwrap();
    let added = fix_values(&findings, "required");
    assert!(
        added
            .iter()
            .any(|(pointer, _)| pointer == "/format_version"),
        "{added:?}"
    );

    // Wrong types convert the written value.
    let entity = json!({
        "format_version": "1.21.0",
        "minecraft:entity": {
            "description": { "identifier": "demo:fix", "is_spawnable": "yes" }
        }
    });
    let findings = catalog.validate_value("entity", &entity).unwrap();
    assert!(
        fix_values(&findings, "type").contains(&(
            "/minecraft:entity/description/is_spawnable".into(),
            Some(json!(true))
        )),
        "{findings:?}"
    );
}

#[cfg(not(target_arch = "wasm32"))]
#[test]
fn prefetch_bundled_catalog_is_idempotent_and_usable() {
    BedrockCatalog::prefetch_bundled().expect("prefetch");
    BedrockCatalog::prefetch_bundled().expect("second prefetch");
    let catalog = BedrockCatalog::bundled().expect("bundled after prefetch");
    assert_eq!(
        catalog.classify("RP/models/entity/boat.json", ""),
        Some("geometry")
    );
}

#[test]
fn stable_schema_fragments_are_reused_without_crossing_contexts() {
    use std::sync::Arc;
    let catalog = catalog();
    let key = "bedrock/schema/general/vanilla/paths.json";
    let pointer = "/definitions/texture_paths";
    let first = catalog
        .schemas
        .fragment(key, pointer, false)
        .unwrap()
        .unwrap();
    let second = catalog
        .schemas
        .fragment(key, pointer, false)
        .unwrap()
        .unwrap();
    assert_eq!(first.id(), second.id());
    let resolved = catalog
        .resolve_schema(&format!("/data/{key}#{pointer}"), None)
        .unwrap();
    let standalone = resolved.root_schema(false).unwrap();
    assert_eq!(first.id(), standalone.id());
    let validated = catalog
        .schemas
        .fragment(key, pointer, true)
        .unwrap()
        .unwrap();
    // Nothing in the vanilla list reads the context, so both modes read the
    // bundled node itself.
    assert_eq!(first.id(), validated.id());

    let context = |name: &str| {
        Arc::new(crate::BedrockSchemaContext::new(
            Default::default(),
            std::sync::Arc::new([format!("RP/textures/{name}.png")].into()),
            crate::PackRoots {
                resource_pack: Some("RP".into()),
                ..Default::default()
            },
            None,
            std::sync::Arc::new(BTreeMap::new()),
        ))
    };
    let first = catalog.schemas.with_context(context("first"));
    let second = catalog.schemas.with_context(context("second"));
    let first = first
        .fragment(
            "bedrock/schema/general/reference/paths.json",
            pointer,
            false,
        )
        .unwrap()
        .unwrap();
    let second = second
        .fragment(
            "bedrock/schema/general/reference/paths.json",
            pointer,
            false,
        )
        .unwrap()
        .unwrap();
    // Path-backed references project a shared marker, so one fragment serves
    // every context and each context supplies its own files.
    assert_eq!(first.id(), second.id());
    let values = |schemas: &super::EmbeddedSchemas, node: crate::schema_ir::Schema<'_>| {
        crate::schema_keywords::editor_values(&schemas.context, &node.to_value()["anyOf"][0])
    };
    let first_schemas = catalog.schemas.with_context(context("first"));
    let second_schemas = catalog.schemas.with_context(context("second"));
    assert_eq!(values(&first_schemas, first), json!(["textures/first"]));
    assert_eq!(values(&second_schemas, second), json!(["textures/second"]));
}

#[test]
fn uuid_completions_stay_fresh_while_their_projection_is_cached() {
    let catalog = catalog();
    let schemas = catalog.schemas.with_overrides(BTreeMap::from([(
        "bedrock/schema/manifest/main.json".into(),
        json!({"definitions":{"id":{"type":"string","x-salp-completion":{"source":"uuid"}}}}),
    )]));
    let fragment = || {
        schemas
            .fragment(
                "bedrock/schema/manifest/main.json",
                "/definitions/id",
                false,
            )
            .unwrap()
            .unwrap()
    };
    let first = fragment();
    // The projection names the source instead of generating a value, so
    // it is cached and repeated reads keep no new chunks alive.
    let kept = schemas.kept.0.lock().unwrap().0.len();
    for _ in 0..100 {
        assert_eq!(fragment().id(), first.id());
    }
    assert_eq!(schemas.kept.0.lock().unwrap().0.len(), kept);
    assert!(first.get("enum").is_none());
    let marker = first
        .get(crate::schema_keywords::COMPLETION_SET_KEYWORD)
        .unwrap();
    // Each read of the set generates a fresh value and records a read no
    // later context answers alike, so nothing derived from it is reused.
    let (values, reads) = crate::schema_keywords::recording_reads(|| {
        [0, 1].map(|_| schemas.context.completion_set_for(marker).unwrap())
    });
    assert_ne!(values[0], values[1]);
    assert!(uuid::Uuid::parse_str(&values[0][0]).is_ok());
    assert!(!schemas.context.answers_match(&reads.into()));
}

#[test]
fn schema_fragments_read_in_place_and_cycles_still_terminate() {
    let catalog = catalog();
    let definitions = (0..200)
        .map(|index| (index.to_string(), json!({"const":index})))
        .collect::<serde_json::Map<_, _>>();
    let schemas = catalog.schemas.with_overrides(BTreeMap::from([(
        "bedrock/schema/manifest/main.json".into(),
        json!({"definitions":definitions}),
    )]));
    for index in 0..200 {
        let value = schemas
            .fragment(
                "bedrock/schema/manifest/main.json",
                &format!("/definitions/{index}"),
                false,
            )
            .unwrap()
            .unwrap();
        assert_eq!(
            value.get("const").and_then(|node| node.as_u64()),
            Some(index)
        );
    }
    // Static documents project to themselves: no fragment is copied or kept.
    assert!(schemas.projected.read().unwrap().is_empty());

    let mut catalog = catalog;
    catalog.schemas = catalog.schemas.with_overrides(BTreeMap::from([(
        "bedrock/schema/manifest/main.json".into(),
        json!({"definitions":{"loop":{"anyOf":[{"$ref":"#/definitions/loop"},{"type":"string","enum":["alpha","beta"]}]}}}),
    )]));
    let completion = catalog
        .resolve_schema(
            "/data/bedrock/schema/manifest/main.json#/definitions/loop",
            None,
        )
        .and_then(|schema| schema.value_completions(&[], None::<&serde_json::Value>, "", 10))
        .unwrap();
    assert_eq!(
        completion
            .options
            .iter()
            .map(|option| option.value.clone())
            .collect::<Vec<_>>(),
        json!(["alpha", "beta"]).as_array().unwrap().clone()
    );
    assert!(!completion.has_more);
}

#[test]
fn resolved_schema_reuses_definition_or_reference_selection_across_operations() {
    let mut catalog = catalog();
    catalog.schemas = catalog.schemas.with_overrides(BTreeMap::from([(
        "bedrock/schema/manifest/main.json".into(),
        json!({
            "type":"object", "required":["mode"], "additionalProperties":false,
            "properties":{"mode":{"$ref":"#/definitions/choice"}},
            "definitions":{"choice":{"type":"string", "description":"Mode choice", "enum":["a", "b"]}}
        }),
    )]));
    // Keep this test's synthetic documents in the scoped fixture as well.
    let context = super::BedrockValidationContext {
        schemas: super::ValidationSchemas::new(catalog.schemas.clone()),
    };
    let path = [JsonPathSegment::Property("mode".into())];
    let instance = json!({"mode":"a"});
    for context in [None, Some(&context)] {
        let schema = catalog.resolve_schema("manifest", context).unwrap();
        assert_eq!(
            schema.properties(&[], Some(&instance), false).unwrap()[0].name,
            "mode"
        );
        let values = schema
            .value_completions(&path, Some(&instance), "", 1)
            .unwrap();
        assert!(values.known_schema && values.has_more);
        assert_eq!(values.options[0].value, json!("a"));
        assert_eq!(
            schema.value_metadata(&path, Some(&instance)).unwrap()[0].values,
            ["a", "b"]
        );
        assert!(schema
            .completion_documentation(
                &[],
                Some(&instance),
                &BedrockCompletionTarget::Property {
                    name: "mode".into(),
                    include_values: true
                }
            )
            .unwrap()
            .unwrap()
            .documentation
            .unwrap()
            .contains("Mode choice"));
        assert!(schema
            .dynamic_properties(&[], Some(&instance))
            .unwrap()
            .is_none());
        assert!(schema.validate_value(&instance).unwrap().is_empty());
        assert!(!schema
            .validate_value(&json!({"mode":"invalid"}))
            .unwrap()
            .is_empty());
        assert!(
            !schema
                .value_completions(
                    &[JsonPathSegment::Property("missing".into())],
                    None::<&serde_json::Value>,
                    "",
                    10
                )
                .unwrap()
                .known_schema
        );
        let reference = catalog
            .resolve_schema(
                "bedrock/schema/manifest/main.json#/definitions/choice",
                context,
            )
            .unwrap();
        assert_eq!(
            reference
                .value_completions(&[], None::<&serde_json::Value>, "", 1)
                .unwrap(),
            values
        );
        assert!(reference.validate_value(&json!("a")).unwrap().is_empty());
        assert!(!reference
            .validate_value(&json!("invalid"))
            .unwrap()
            .is_empty());
    }
    assert!(catalog.resolve_schema("", None).is_err());
    assert!(catalog
        .resolve_schema("missing.json", None)
        .unwrap()
        .properties(&[], None::<&serde_json::Value>, false)
        .is_err());
    assert!(catalog
        .resolve_schema("bedrock/schema/manifest/main.json#/missing", None)
        .unwrap()
        .validate_value(&json!({}))
        .is_err());
}

#[test]
fn aim_assist_exclusions_accept_blocks_and_entities_in_both_documented_formats() {
    let catalog = catalog();
    for version in ["1.21.50", "1.21.60"] {
        let mut document = json!({ "format_version": version, "minecraft:aim_assist_preset": {
            "identifier": "demo:preset", "exclusion_list": ["minecraft:stone", "minecraft:allay"],
            "liquid_targeting_list": ["minecraft:bucket"]
        }});
        let findings = catalog
            .validate_value("aimAssistPreset", &document)
            .unwrap();
        assert!(findings.is_empty(), "{version}: {findings:?}");
        document["minecraft:aim_assist_preset"]["exclusion_list"] = json!([7]);
        assert!(!catalog
            .validate_value("aimAssistPreset", &document)
            .unwrap()
            .is_empty());
    }
}

#[test]
fn selective_refresh_mining_boolean_forms_preserve_object_validation() {
    let catalog = catalog();
    for version in ["1.21.30", "1.21.50", "1.26.50"] {
        for value in [json!(true), json!(false), json!({"seconds_to_destroy": 2})] {
            let document = json!({
                "format_version": version,
                "minecraft:block": {
                    "description": {"identifier": "demo:mineable"},
                    "components": {"minecraft:destructible_by_mining": value}
                }
            });
            let findings = catalog.validate_value("block", &document).unwrap();
            assert!(findings.is_empty(), "{version}: {findings:?}");
        }
        let invalid = json!({
            "format_version": version,
            "minecraft:block": {
                "description": {"identifier": "demo:mineable"},
                "components": {"minecraft:destructible_by_mining": {"seconds_to_destroy": "slow"}}
            }
        });
        assert!(!catalog
            .validate_value("block", &invalid)
            .unwrap()
            .is_empty());
    }
}

#[test]
fn selective_refresh_template_pool_discriminators_validate_and_complete() {
    let catalog = catalog();
    for (version, expected) in [
        ("1.21.20", vec!["minecraft:single_pool_element"]),
        (
            "1.21.100",
            vec![
                "minecraft:single_pool_element",
                "minecraft:empty_pool_element",
            ],
        ),
        (
            "1.26.20",
            vec![
                "minecraft:single_pool_element",
                "minecraft:empty_pool_element",
                "minecraft:feature_pool_element",
            ],
        ),
    ] {
        let reference = "/data/bedrock/schema/templatePool/elements/_main.json#/allOf/0/properties/element_type";
        let context = crate::BedrockSchemaContext::default().with_active_parts(
            "BP/worldgen/template_pools/pool.json".into(),
            Some(version),
            None,
        );
        let values = catalog.values_for_schema_reference(reference, &context);
        assert_eq!(
            values.into_iter().collect::<HashSet<_>>(),
            expected.iter().map(|s| s.to_string()).collect()
        );
        let document = |element: Value| {
            json!({
                "format_version": version,
                "minecraft:template_pool": {
                    "description": {"identifier": "demo:pool"},
                    "elements": [{"element": element, "weight": 1}]
                }
            })
        };
        for kind in &expected {
            let element = match *kind {
                "minecraft:single_pool_element" => {
                    json!({"element_type": kind, "projection": "rigid"})
                }
                "minecraft:feature_pool_element" => {
                    json!({"element_type": kind, "feature": "minecraft:ore_diamond_feature"})
                }
                _ => json!({"element_type": kind}),
            };
            let findings = catalog
                .validate_value("templatePool", &document(element))
                .unwrap();
            assert!(findings.is_empty(), "{version} {kind}: {findings:?}");
        }
        for invalid in [
            json!({"element_type": "minecraft:unknown_pool_element"}),
            json!({"element_type": "minecraft:single_pool_element", "processors": 5}),
            json!({}),
        ] {
            assert!(
                !catalog
                    .validate_value("templatePool", &document(invalid.clone()))
                    .unwrap()
                    .is_empty(),
                "{version} accepted {invalid}"
            );
        }
        if version == "1.21.100" {
            assert!(!catalog
                .validate_value(
                    "templatePool",
                    &document(json!({"element_type": "minecraft:feature_pool_element"}))
                )
                .unwrap()
                .is_empty());
        }
    }
}

#[test]
fn selective_refresh_hide_held_items_is_a_script_expression() {
    let catalog = catalog();
    let document = |version: &str, scripts: Value| {
        json!({
            "format_version": version,
            "minecraft:client_entity": {"description": {
                "identifier": "demo:held_item", "textures": {}, "geometry": {},
                "render_controllers": [], "materials": {}, "scripts": scripts
            }}
        })
    };
    // Vanilla's sulfur cube uses it in a 1.26.0 file.
    let valid = document("1.26.0", json!({"hide_held_items": "query.is_baby"}));
    let schema = catalog.resolve_schema("clientEntity", None).unwrap();
    let findings = schema.validate_value(&valid).unwrap();
    assert!(findings.is_empty(), "{findings:?}");
    let properties = schema
        .properties(
            &[
                JsonPathSegment::Property("minecraft:client_entity".into()),
                JsonPathSegment::Property("description".into()),
                JsonPathSegment::Property("scripts".into()),
            ],
            Some(&valid),
            false,
        )
        .unwrap();
    let property = properties
        .iter()
        .find(|p| p.name == "hide_held_items")
        .unwrap();
    assert!(property
        .embedded_languages
        .iter()
        .any(|language| language.language == "molang"));
    let invalid = document("1.26.30", json!({"hide_held_items": {}}));
    assert!(!schema.validate_value(&invalid).unwrap().is_empty());
    let mut wrong_location = document("1.26.30", json!({}));
    wrong_location["minecraft:client_entity"]["description"]["hide_held_items"] =
        json!("query.is_baby");
    assert!(!schema.validate_value(&wrong_location).unwrap().is_empty());
}

#[test]
fn selective_refresh_projectile_launch_immunity_preserves_version_boundaries() {
    let catalog = catalog();
    for (version, supported) in [
        ("1.26.20", false),
        ("1.26.30", true),
        ("1.26.40", true),
        ("1.26.50", false),
    ] {
        let document = |value: Value| {
            json!({
                "format_version": version,
                "minecraft:entity": {
                    "description": {"identifier": "demo:projectile"},
                    "components": {"minecraft:projectile": {"owner_launch_immunity_ticks": value}}
                }
            })
        };
        let findings = catalog
            .validate_value("entity", &document(json!(5)))
            .unwrap();
        assert_eq!(findings.is_empty(), supported, "{version}: {findings:?}");
        assert!(!catalog
            .validate_value("entity", &document(json!(1.5)))
            .unwrap()
            .is_empty());
    }
}

#[test]
fn selective_refresh_sdk_entries_retain_beta_gates_and_newer_versions() {
    let document = parse_jsonc(
        &BedrockDataHandle::current()
            .unwrap()
            .text("bedrock/fileDefinition/script.json")
            .unwrap(),
    )
    .unwrap();
    let entries = document["types"].as_array().unwrap();
    for (module, version, url) in [
        (
            "@minecraft/server",
            "2.10.0-beta",
            "https://cdn.jsdelivr.net/npm/@minecraft/server@2.10.0-beta.1.26.40-stable/index.d.ts",
        ),
        (
            "@minecraft/server-ui",
            "2.2.0-beta",
            "https://cdn.jsdelivr.net/npm/@minecraft/server-ui@2.2.0-beta.1.26.40-stable/index.d.ts",
        ),
    ] {
        let entry = entries
            .iter()
            .find(|e| {
                e["moduleName"] == module && e["requires"]["dependencies"][0]["version"] == version
            })
            .unwrap();
        assert_eq!(entry["definition"], url);
        assert_eq!(
            entry["requires"]["experimentalGameplay"],
            json!(["enableGameTestFramework"])
        );
    }
    assert!(entries.iter().any(|e| {
        e["definition"]
            .as_str()
            .is_some_and(|s| s.contains("@minecraft/server@2.12.0-beta.1.26.60-preview.30/"))
    }));
    // Preserve the hand-maintained catalogs that the upstream scrape emptied.
    // `prefixedItemGroup` derives its names from `itemGroup` when loaded.
    let catalog = BedrockCatalog::bundled().unwrap();
    for (name, expected) in [
        ("itemGroup", "itemGroup.name.sword"),
        ("prefixedItemGroup", "minecraft:itemGroup.name.sword"),
    ] {
        let values = catalog.values_for_schema_reference(
            &format!("bedrock/schema/general/vanilla/{name}.json"),
            &Default::default(),
        );
        assert!(values.iter().any(|value| value == expected), "{name}");
    }
}

#[test]
fn vanilla_scrape_additions_reach_shared_reference_completions() {
    let catalog = catalog();
    for (reference, expected) in [
        (
            "bedrock/schema/general/reference/identifiers.json#/definitions/block_identifiers",
            vec![
                "minecraft:disc_press",
                "disc_press",
                "minecraft:stone",
                "stone",
            ],
        ),
        (
            "bedrock/schema/general/reference/identifiers.json#/definitions/item_identifiers",
            vec![
                "minecraft:frostbite_spawn_egg",
                "frostbite_spawn_egg",
                "minecraft:wooden_sword",
                "wooden_sword",
            ],
        ),
        (
            "bedrock/schema/general/reference/identifiers.json#/definitions/entity_identifiers",
            vec![
                "minecraft:frostbite",
                "frostbite",
                "minecraft:zombie",
                "zombie",
            ],
        ),
        (
            "bedrock/schema/general/reference/identifiers.json#/definitions/jigsaw_structure_identifiers",
            vec!["minecraft:abandoned_camp_meadow", "minecraft:trail_ruins"],
        ),
        (
            "bedrock/schema/general/reference/identifiers.json#/definitions/template_pool_identifiers",
            vec![
                "minecraft:abandoned_camp/camp/meadow",
                "minecraft:trail_ruins/buildings",
            ],
        ),
        (
            "bedrock/schema/general/reference/identifiers.json#/definitions/structure_set_identifiers",
            vec!["minecraft:abandoned_camp", "minecraft:trail_ruins"],
        ),
        (
            "bedrock/schema/general/reference/identifiers.json#/definitions/prefixed_biome_identifiers",
            vec!["minecraft:ice_caves"],
        ),
        (
            "bedrock/schema/general/reference/identifiers.json#/definitions/fog_identifiers",
            vec!["minecraft:fog_ice_caves"],
        ),
        (
            "bedrock/schema/general/reference/identifiers.json#/definitions/atmosphere_settings_identifiers",
            vec!["minecraft:ice_caves_atmospherics"],
        ),
        (
            "bedrock/schema/general/reference/identifiers.json#/definitions/color_grading_settings_identifiers",
            vec!["minecraft:ice_caves_color_grading"],
        ),
        (
            "bedrock/schema/general/reference/identifiers.json#/definitions/lighting_settings_identifiers",
            vec!["minecraft:ice_caves_lighting"],
        ),
        (
            "bedrock/schema/general/reference/paths.json#/definitions/texture_paths",
            vec!["textures/blocks/brittle_ice_0"],
        ),
        (
            "bedrock/schema/general/reference/paths.json#/definitions/sound_paths",
            vec!["sounds/block/blue_ice/break1"],
        ),
        (
            "bedrock/schema/general/reference/paths.json#/definitions/loot_table_paths",
            vec!["loot_tables/entities/frostbite.json"],
        ),
        (
            "bedrock/schema/general/vanilla/actionText.json",
            vec!["action.interact.give_sulfur_cube"],
        ),
        ("bedrock/schema/general/vanilla/biomeTagEnum.json", vec!["ice_caves"]),
        ("bedrock/schema/general/vanilla/blockSound.json", vec!["brittle_ice"]),
        (
            "bedrock/schema/general/vanilla/clientAnimation.json",
            vec!["animation.frostbite.arms_idle"],
        ),
        (
            "bedrock/schema/general/vanilla/clientAnimationController.json",
            vec!["controller.animation.frostbite.attack"],
        ),
        ("bedrock/schema/general/vanilla/family.json", vec!["frostbite"]),
        (
            "bedrock/schema/general/vanilla/geometry.json",
            vec!["geometry.frostbite", "geometry.humanoid.custom"],
        ),
        (
            "bedrock/schema/general/vanilla/individualEventSound.json",
            vec!["convert_to_frostbite"],
        ),
        (
            "bedrock/schema/general/vanilla/itemTexture.json",
            vec!["spawn_egg_frostbite"],
        ),
        ("bedrock/schema/general/vanilla/material.json", vec!["frostbite"]),
        ("bedrock/schema/general/vanilla/musicDefinition.json", vec!["sulfur_caves"]),
        (
            "bedrock/schema/general/vanilla/renderController.json",
            vec!["controller.render.frostbite"],
        ),
        (
            "bedrock/schema/general/vanilla/soundDefinition.json",
            vec!["block.blue_ice.break"],
        ),
        ("bedrock/schema/general/vanilla/terrainTexture.json", vec!["brittle_ice"]),
    ] {
        let values = catalog.values_for_schema_reference(
            &format!("/data/{reference}"),
            &Default::default(),
        );
        for value in expected {
            assert!(
                values.iter().any(|v| v == value),
                "missing {value} in {reference}"
            );
        }
    }
}

#[test]
fn vanilla_scrape_biome_tags_reach_property_completion() {
    let catalog = catalog();
    let schema = catalog
        .resolve_schema(
            "/data/bedrock/schema/general/vanilla/biomeTagProperty.json",
            None,
        )
        .unwrap();
    let properties = schema
        .properties(&[], None::<&serde_json::Value>, false)
        .unwrap();
    for name in [
        "animal",
        "ice_caves",
        "hosted_ores",
        "has_structure_abandoned_camp",
    ] {
        assert!(
            properties.iter().any(|p| p.name == name),
            "missing tag {name}"
        );
    }
}

#[test]
fn shared_validators_serve_new_contexts_and_check_their_own_references() {
    let mut catalog = catalog();
    catalog.schemas.shared_validators = Default::default();
    let validate = |events: &[&str], spawn_event: &str| {
        let event_map = events
            .iter()
            .map(|event| (event.to_string(), json!({})))
            .collect::<serde_json::Map<_, _>>();
        let instance = json!({"format_version":"1.21.130","minecraft:entity":{
            "description":{"identifier":"demo:shared"},
            "components":{"minecraft:timer":{"time":1,"time_down_event":{"event":spawn_event}}},
            "events":event_map
        }});
        let context = crate::BedrockSchemaContext::new(
            Default::default(),
            Default::default(),
            Default::default(),
            Some(std::sync::Arc::new(Identifiers(Vec::new()))),
            std::sync::Arc::new(BTreeMap::new()),
        )
        .with_active_parts(
            "BP/entities/demo.json".into(),
            None,
            Some(crate::SchemaDocumentReferences {
                kind: "entity".into(),
                values: BTreeMap::from([(
                    "event".into(),
                    events.iter().map(|event| event.to_string()).collect(),
                )]),
                schemas: BTreeMap::new(),
            }),
        );
        let context = catalog.validation_context(std::sync::Arc::new(context));
        catalog
            .resolve_schema("entity", Some(&context))
            .unwrap()
            .validate_value(&instance)
            .unwrap()
    };
    let compiled = || {
        catalog
            .schemas
            .shared_validators
            .read()
            .unwrap()
            .by_selection
            .values()
            .map(Vec::len)
            .sum::<usize>()
    };
    assert!(validate(&["demo:a"], "demo:a").is_empty());
    assert_eq!(compiled(), 1);
    // The event reference reads the validated document's events, which no
    // resolved reference depends on, so one validator serves every context.
    let findings = validate(&["demo:b", "demo:c"], "demo:a");
    assert_eq!(compiled(), 1);
    assert!(
        findings.iter().any(|finding| finding.code == "reference"
            && finding.message.contains("demo:b")
            && finding.message.contains("demo:c")),
        "{findings:#?}"
    );
    assert!(validate(&["demo:b"], "demo:b").is_empty());
    assert_eq!(compiled(), 1);
}

#[test]
fn feature_rule_validation_preserves_referenced_axis_schemas() {
    let catalog = catalog();
    let mut instance = json!({
        "format_version": "1.21.0",
        "minecraft:feature_rules": {
            "description": {"identifier": "demo:test", "places_feature": "demo:test"},
            // Both axes reference scatter_feature's x schema, although this
            // instance has no x key to keep that property during pruning.
            "distribution": {"iterations": 1, "y": 0, "z": 0}
        }
    });
    assert!(catalog
        .validate_value("featureRule", &instance)
        .unwrap()
        .is_empty());
    instance["minecraft:feature_rules"]["distribution"]["y"] = json!([]);
    assert!(!catalog
        .validate_value("featureRule", &instance)
        .unwrap()
        .is_empty());
}

#[test]
fn validation_resolves_local_and_external_property_targets() {
    for reference in ["#/properties/x", "target.json#/properties/x"] {
        let mut catalog = catalog();
        catalog.schemas = catalog.schemas.with_overrides(BTreeMap::from([
            (
                "bedrock/schema/manifest/main.json".into(),
                json!({
                    "type": "object",
                    "properties": {
                        "x": {"type": "integer"},
                        "y": {"$ref": reference}
                    }
                }),
            ),
            (
                "bedrock/schema/manifest/target.json".into(),
                json!({"properties": {"x": {"type": "integer"}}}),
            ),
        ]));
        assert!(catalog
            .validate_value("manifest", &json!({"y": 1}))
            .unwrap()
            .is_empty());
        assert!(!catalog
            .validate_value("manifest", &json!({"y": "invalid"}))
            .unwrap()
            .is_empty());
    }
}

#[test]
fn entity_validation_compiles_only_components_the_document_uses() {
    let mut catalog = catalog();
    catalog.schemas = catalog.schemas.with_isolated_parse_cache();
    let findings = catalog
        .validate_value(
            "entity",
            &json!({"format_version":"1.21.0","minecraft:entity":{
                "description":{"identifier":"demo:pruned"},
                "components":{"minecraft:health":{"value":"lots"}}
            }}),
        )
        .unwrap();
    // Errors inside a used component still come from its compiled schema.
    assert!(
        findings.iter().any(|finding| finding.code == "type"),
        "{findings:#?}"
    );
    // The full entity catalog spans several hundred documents.
    assert!(
        catalog.schemas.parsed_len() < 100,
        "{}",
        catalog.schemas.parsed_len()
    );
}

#[test]
fn pack_spider_seed_types_accept_catalog_roots_without_rust_registration() {
    let mut catalog = catalog();
    std::sync::Arc::make_mut(&mut catalog.file_type_meta).insert(
        "customRoot".into(),
        super::FileTypeMeta {
            pack_spider_seed: true,
            pack_spider_seed_priority: Some(0),
            lightning_cache: Some("customRoot.json".into()),
            ..Default::default()
        },
    );
    assert_eq!(
        catalog.pack_spider_seed_types().first().map(String::as_str),
        Some("customRoot")
    );
    std::sync::Arc::make_mut(&mut catalog.file_type_meta)
        .get_mut("customRoot")
        .unwrap()
        .pack_spider_seed = false;
    assert!(!catalog
        .pack_spider_seed_types()
        .iter()
        .any(|kind| kind == "customRoot"));
}

#[test]
fn embedded_animation_patterns_follow_only_referenced_local_definitions() {
    let catalog = catalog();
    let languages = catalog.embedded_languages("clientAnimation").unwrap();
    assert!(languages.molang_at("/format_version").is_none());
    assert!(languages.molang_at("/*").is_none());
    for pointer in [
        "/animations/*/bones/*/rotation/*",
        "/animations/*/bones/*/rotation/*/*",
        "/animations/*/particle_effects/*/pre_effect_script",
        "/animations/*/particle_effects/*/*/pre_effect_script",
    ] {
        assert!(languages.molang_at(pointer).is_some(), "missing {pointer}");
    }
}

#[test]
fn completion_keeps_distinct_values_with_the_same_display() {
    let mut catalog = catalog();
    catalog.schemas = catalog.schemas.with_overrides(BTreeMap::from([(
        "bedrock/schema/manifest/main.json".into(),
        json!({"anyOf":[{"enum":[true]},{"enum":["true"]}]}),
    )]));
    let completion = catalog
        .resolve_schema("/data/bedrock/schema/manifest/main.json", None)
        .and_then(|schema| schema.value_completions(&[], None::<&serde_json::Value>, "true", 10))
        .unwrap();
    let values = completion
        .options
        .into_iter()
        .map(|option| option.value)
        .collect::<Vec<_>>();
    assert!(values.contains(&json!(true)));
    assert!(values.contains(&json!("true")));
}

#[test]
fn classifies_behavior_pack_scripts_as_script() {
    let catalog = BedrockCatalog::bundled().unwrap();
    assert!(catalog.has_definition("script"));
    assert_eq!(catalog.lightning_cache_file("script"), Some("script.json"));
    assert_eq!(
        catalog.classify(
            "BP/scripts/components.js",
            "blockComponentRegistry.registerCustomComponent('demo:activate', {});"
        ),
        Some("script")
    );
    assert_eq!(
        catalog.classify("scripts/main.ts", "export {};"),
        Some("script")
    );
    assert_eq!(
        catalog.classify("behavior_packs/Pack/scripts/main.ts", "export {};"),
        Some("script")
    );
    assert_eq!(
        catalog.classify("BP/scripts/main.mjs", "export {};"),
        Some("script")
    );
    assert_eq!(
        catalog.classify("behavior_packs/Pack/scripts/molang/main.ts", ""),
        Some("molangAstScript")
    );
    assert_eq!(
        catalog.classify("behavior_packs/Pack/tools/gen.ts", ""),
        Some("generatorScript")
    );
    assert_eq!(
        catalog.classify("packs/BP/commands/foo.ts", ""),
        Some("customCommand")
    );
}

#[test]
fn embedded_discovery_matches_projected_bundled_schemas() {
    let authored = BedrockCatalog::load_bundled().unwrap();
    for settings in [
        crate::BedrockProjectSettings::default(),
        crate::BedrockProjectSettings {
            target_version: Some("1.21.0".into()),
            namespace: Some("demo".into()),
            experimental_gameplay: BTreeMap::from([("experimental_creator_features".into(), true)]),
            bds_project: Some(true),
            ..Default::default()
        },
    ] {
        let mut projected = BedrockCatalog::load_bundled().unwrap();
        projected.schemas =
            projected
                .schemas
                .with_context(std::sync::Arc::new(crate::BedrockSchemaContext::new(
                    settings,
                    std::sync::Arc::new(["RP/textures/demo.png".to_owned()].into()),
                    crate::PackRoots {
                        resource_pack: Some("RP".into()),
                        ..Default::default()
                    },
                    None,
                    Default::default(),
                )));
        // Materialize the completion view used by the old discovery path.
        // Give the comparison its own registry and reachability cache.
        let overrides = projected
            .schemas
            .keys()
            .into_iter()
            .map(|key| {
                let value = projected.schemas.get(&key).unwrap().to_value();
                (key, value)
            })
            .collect();
        projected.schemas = projected.schemas.with_overrides(overrides);
        for definition in authored
            .definitions
            .iter()
            .filter(|definition| !definition.schema.is_empty())
        {
            let compile = |catalog: &BedrockCatalog| {
                let (languages, rules) = catalog.schema_languages(&definition.schema).unwrap();
                (languages.bytes().to_vec(), rules)
            };
            assert_eq!(compile(&authored), compile(&projected), "{}", definition.id);
        }
    }
    assert!(authored.schemas.projected.read().unwrap().is_empty());
}

#[test]
fn schema_reference_values_are_memoized_per_context() {
    let catalog = catalog();
    let reference =
        "/data/bedrock/schema/templatePool/elements/_main.json#/allOf/0/properties/element_type";
    let context = crate::BedrockSchemaContext::default();
    let first = catalog.schema_reference_values(reference, &context);
    assert!(first.contains("minecraft:feature_pool_element"));
    assert!(std::sync::Arc::ptr_eq(
        &first.lists,
        &catalog.schema_reference_values(reference, &context).lists
    ));
    // An active-document context answers for its own document.
    let active = context.with_active_parts("BP/a.json".into(), None, None);
    assert!(!std::sync::Arc::ptr_eq(
        &first.lists,
        &catalog.schema_reference_values(reference, &active).lists
    ));
}

#[test]
fn one_property_at_a_path_matches_the_full_listing() {
    let catalog = catalog();
    for (definition, path) in [
        ("entity", vec!["minecraft:entity"]),
        ("entity", vec!["minecraft:entity", "description"]),
        ("entity", vec!["minecraft:entity", "components"]),
        ("item", vec!["minecraft:item", "components"]),
        (
            "clientEntity",
            vec!["minecraft:client_entity", "description"],
        ),
    ] {
        let path: Vec<String> = path.into_iter().map(str::to_owned).collect();
        let all = catalog.properties_at_path(definition, &path).unwrap();
        assert!(!all.is_empty(), "{definition} {path:?}");
        for expected in &all {
            let one = catalog
                .property_at_path(definition, &path, &expected.name)
                .unwrap();
            assert_eq!(one.as_ref(), Some(expected), "{definition} {path:?}");
        }
        assert_eq!(
            catalog
                .property_at_path(definition, &path, "not a property")
                .unwrap(),
            None
        );
    }
}

#[test]
fn embedded_molang_rejects_malformed_contexts_and_conflicting_profiles() {
    use super::embedded_language_annotation;
    for options in [
        json!({"molang":{"queries":{"allow":"query.any_tag"}}}),
        json!({"molang":{"queries":{"alow":[]}}}),
        json!({"molang":{"capabilities":12}}),
        json!({"molang":{"arguments":{"tag":12}}}),
        json!({"molang":{"unknown":true}}),
        json!({"unknown":true}),
    ] {
        assert!(
            embedded_language_annotation(
                ir(
                    &json!({"contentMediaType":"text/x-molang", "x-salp-embedded-language":options})
                )
                .get()
            )
            .is_err(),
            "{options}"
        );
    }
    let mut catalog = catalog();
    catalog.schemas = catalog.schemas.with_overrides(BTreeMap::from([("context-fixture.json".into(), json!({"properties":{"expression":{"anyOf":[
        {"type":"string","contentMediaType":"text/x-molang","x-salp-embedded-language":{"molang":{"queries":{"allow":["query.any_tag"]}}}},
        {"type":"string","contentMediaType":"text/x-molang","x-salp-embedded-language":{"molang":{"queries":{"allow":["query.all_tags"]}}}}
    ]}}}))]));
    assert!(catalog.schema_languages("context-fixture.json").is_err());
}

#[test]
fn embedded_molang_precise_profile_overrides_plain_marker_in_either_order() {
    let marker = json!({"type":"string","contentMediaType":"text/x-molang"});
    let precise = json!({"type":"string","contentMediaType":"text/x-molang","x-salp-embedded-language":{"molang":{"queries":{"allow":["query.had_component_group"]}}}});
    for branches in [
        vec![marker.clone(), precise.clone()],
        vec![precise.clone(), marker.clone()],
    ] {
        let mut catalog = catalog();
        catalog.schemas = catalog.schemas.with_overrides(BTreeMap::from([(
            "context-fixture.json".into(),
            json!({"properties":{"expression":{"allOf":branches}}}),
        )]));
        let (languages, rules) = catalog.schema_languages("context-fixture.json").unwrap();
        assert_eq!(rules.len(), 1);
        let (context, _) = languages.molang_at("/expression").unwrap();
        assert!(context.queries.allows("query.had_component_group"));
        assert!(!context.queries.allows("query.is_alive"));
    }
}

#[test]
fn embedded_activations_merge_when_one_branch_reads_every_string() {
    let plain = json!({"type":"string","contentMediaType":"text/x-molang"});
    let activated = |prefix: &str| {
        json!({"type":"string","contentMediaType":"text/x-molang",
            "x-salp-embedded-language":{"activation":{"notStartsWith":[prefix]}}})
    };
    // Either `anyOf` branch may apply: with one reading every string as
    // Molang, the place does, in either order.
    for branches in [
        vec![plain.clone(), activated("/")],
        vec![activated("/"), plain.clone()],
    ] {
        let mut catalog = catalog();
        catalog.schemas = catalog.schemas.with_overrides(BTreeMap::from([(
            "activation-fixture.json".into(),
            json!({"properties":{"expression":{"anyOf":branches}}}),
        )]));
        let (languages, rules) = catalog.schema_languages("activation-fixture.json").unwrap();
        assert_eq!(rules.len(), 1);
        let (_, activation) = languages.molang_at("/expression").unwrap();
        assert_eq!(activation, EmbeddedLanguageActivation::default());
    }
    // Two different conditions have no one condition for their union.
    let mut catalog = catalog();
    catalog.schemas = catalog.schemas.with_overrides(BTreeMap::from([(
        "activation-fixture.json".into(),
        json!({"properties":{"expression":{"anyOf":[activated("/"), activated("@")]}}}),
    )]));
    assert!(catalog.schema_languages("activation-fixture.json").is_err());
}

#[test]
fn lightning_paths_name_the_kinds_their_schema_references() {
    let mut catalog = catalog();
    let reference = |kind: &str, key: &str| json!({"x-salp-reference": {"kind": kind, "key": key}});
    catalog.schemas = catalog.schemas.with_overrides(BTreeMap::from([
        (
            "bedrock/schema/manifest/main.json".into(),
            json!({"properties": {
                "textures": {"anyOf": [
                    reference("terrainTexture", "texture"),
                    reference("flipbookTexture", "texture"),
                ]},
                "blocks": {"propertyNames": reference("block", "identifier")},
                "deep": {"$ref": "parts.json#/definitions/nested"},
                "loot": {"items": {"$ref": "parts.json#/definitions/loot"}},
                "other": reference("item", "identifier"),
            }}),
        ),
        (
            "bedrock/schema/manifest/parts.json".into(),
            json!({"definitions": {
                "nested": {"additionalProperties": {"properties": {"event": reference("lootTable", "identifier")}}},
                "loot": reference("lootTable", "identifier"),
            }}),
        ),
    ]));
    let kinds = ["terrainTexture", "flipbookTexture", "block", "lootTable"];
    let named = catalog.named_kinds_at_lightning_paths(
        "manifest",
        &[
            "textures",
            "blocks",
            "deep/**/event",
            "loot",
            "*",
            "other",
            "missing",
        ],
        &kinds,
    );
    let pairs = |pairs: &[(&str, &str)]| {
        pairs
            .iter()
            .map(|(kind, key)| ((*kind).to_owned(), (*key).to_owned()))
            .collect::<Vec<_>>()
    };
    // Alternatives keep their schema order.
    assert_eq!(
        named[0],
        pairs(&[
            ("terrainTexture", "texture"),
            ("flipbookTexture", "texture")
        ])
    );
    // An object's cached values are its keys; an array's, its items.
    assert_eq!(named[1], pairs(&[("block", "identifier")]));
    assert_eq!(named[2], pairs(&[("lootTable", "identifier")]));
    assert_eq!(named[3], pairs(&[("lootTable", "identifier")]));
    // `*` caches every member, by name; kinds that were not asked for are
    // left out.
    assert_eq!(
        named[4],
        pairs(&[
            ("block", "identifier"),
            ("lootTable", "identifier"),
            ("terrainTexture", "texture"),
            ("flipbookTexture", "texture"),
        ])
    );
    assert!(named[5].is_empty() && named[6].is_empty());
    assert!(catalog
        .named_kinds_at_lightning_paths("manifest", &["textures"], &[])
        .iter()
        .all(Vec::is_empty));
}

#[test]
fn definitions_sharing_an_id_declare_the_same_relationships() {
    let files = BedrockDataHandle::current()
        .unwrap()
        .files("fileDefinition/")
        .unwrap();
    let mut seen: BTreeMap<String, (String, Value)> = BTreeMap::new();
    for file in &files {
        let value: Value = salp_json::from_str(file.contents_utf8().unwrap()).unwrap();
        let id = value["id"].as_str().unwrap().to_owned();
        let relationships = json!({
            "lightningCache": value.get("lightningCache"),
            "feature": value.get("feature"),
            "shared": value.get("shared"),
            "duplicate": value.get("duplicate"),
        });
        let path = file.path().display().to_string();
        if let Some((other, known)) = seen.get(&id) {
            // The catalog keeps one definition's metadata per id.
            assert_eq!(known, &relationships, "{other} and {path} disagree on {id}");
        } else {
            seen.insert(id, (path, relationships));
        }
    }
}

#[test]
fn overrides_replace_documents_that_shared_validator_nodes_reach() {
    // Validating first compiles the bundled item tree into shared nodes and
    // resolves the context-free component references once for the process.
    let item = json!({
        "format_version": "1.21.10",
        "minecraft:item": {
            "description": {"identifier": "demo:coal"},
            "components": {"minecraft:fuel": {"duration": 3}}
        }
    });
    let bundled = catalog();
    let findings = bundled.validate_value("item", &item).unwrap();
    // A test catalog replacing the component's document must not reuse
    // those resolutions or the flattenings that inlined them.
    let mut overridden = catalog();
    overridden.schemas = overridden.schemas.with_overrides(BTreeMap::from([(
        "bedrock/schema/item/components/fuel.json".into(),
        json!({"required": ["only_in_override"]}),
    )]));
    let overridden_findings = overridden.validate_value("item", &item).unwrap();
    assert!(
        overridden_findings
            .iter()
            .any(|finding| finding.message.contains("only_in_override")),
        "{overridden_findings:#?}"
    );
    // And the bundled catalog still validates against the bundled document.
    assert_eq!(bundled.validate_value("item", &item).unwrap(), findings);
}

#[test]
fn validation_forms_project_as_their_authored_documents_in_every_context() {
    // The bundle projects some objects for validation when it is compiled;
    // projecting what remains must give what projecting the authored
    // document gives, whatever the context.
    #[derive(Debug)]
    struct Everything;
    impl crate::SchemaReferenceSource for Everything {
        fn reference_values(&self, kind: &str, _: Option<&str>, key: &str) -> Vec<String> {
            vec![format!("demo:{kind}_{key}")]
        }
        fn block_state_domains(&self, _: &str) -> Option<BTreeMap<String, Vec<Value>>> {
            None
        }
    }
    let contexts = [
        crate::BedrockSchemaContext::default(),
        crate::BedrockSchemaContext::new(
            crate::BedrockProjectSettings {
                target_version: Some("1.20.0".into()),
                experimental_gameplay: BTreeMap::from([("beta_apis".into(), true)]),
                bds_project: Some(true),
                ..Default::default()
            },
            std::sync::Arc::new(["RP/textures/demo.png".to_owned()].into()),
            crate::PackRoots {
                resource_pack: Some("RP".into()),
                ..Default::default()
            },
            Some(std::sync::Arc::new(Everything)),
            Default::default(),
        ),
    ];
    let catalog = catalog();
    let mut compared = 0;
    for context in contexts {
        let schemas = catalog
            .schemas
            .with_context(std::sync::Arc::new(context.clone()));
        for (key, source) in crate::compiled::json_sources() {
            let mut expected = super::sources::parse(key, source).unwrap();
            super::sources::absolute_references(key, &mut expected);
            crate::schema_keywords::project_schema(&mut expected, &context, true).unwrap();
            let projected = schemas.projected(key, true).unwrap().to_value();
            assert_eq!(projected.to_string(), expected.to_string(), "{key}");
            compared += 1;
        }
    }
    assert!(compared > 2000, "{compared}");
}

#[test]
fn compiled_references_name_their_target_absolutely() {
    // Equal nodes share one word across documents, so a reference must not
    // depend on the document that holds it.
    let mut value = json!({
        "properties": {
            "relative": {"$ref": "../general/x.json#/definitions/y"},
            "local": {"$ref": "#/definitions/z"},
            "snippet": {"default": {"$ref": "#/kept"}}
        },
        "anyOf": [{"$ref": "./components/a.json"}],
        "definitions": {"z": {"items": {"$ref": "#/definitions/y"}}}
    });
    super::sources::absolute_references("bedrock/schema/entity/main.json", &mut value);
    let url = super::BUNDLED_SCHEMA_URL;
    let properties = &value["properties"];
    assert_eq!(
        properties["relative"]["$ref"],
        format!("{url}bedrock/schema/general/x.json#/definitions/y")
    );
    assert_eq!(
        properties["local"]["$ref"],
        format!("{url}bedrock/schema/entity/main.json#/definitions/z")
    );
    assert_eq!(
        value["anyOf"][0]["$ref"],
        format!("{url}bedrock/schema/entity/components/a.json#")
    );
    assert_eq!(
        value["definitions"]["z"]["items"]["$ref"],
        format!("{url}bedrock/schema/entity/main.json#/definitions/y")
    );
    // Data is not a schema: a default keeps the `$ref` key it holds.
    assert_eq!(properties["snippet"]["default"]["$ref"], "#/kept");
}

#[test]
fn scoped_definitions_skip_compiling_unused_matcher_glob_sets() {
    let catalog = catalog();
    let scoped_count = catalog
        .definitions
        .iter()
        .filter(|definition| !definition.scope_prefixes.is_empty())
        .count();
    assert!(
        scoped_count > 50,
        "expected scoped definitions, got {scoped_count}"
    );
    for definition in catalog.definitions.iter() {
        assert_eq!(
            definition.matchers.is_some(),
            definition.scope_prefixes.is_empty(),
            "definition `{}` should compile matchers iff it has no scope_prefixes",
            definition.id
        );
    }
    // Unscoped matcher-only definitions and negated matchers remain active.
    assert_eq!(
        catalog.classify("RP/textures/blocks/stone.texture_set.json", "{}"),
        Some("textureSet")
    );
    assert_eq!(
        catalog.classify("BP/entities/cow.json", "{}"),
        Some("entity")
    );
}

/// Versions at which Bedrock Dedicated Server 1.26.70.22 rejects a member, read
/// from its content log.
#[test]
fn removed_members_are_errors_from_the_version_minecraft_rejects_them() {
    let catalog = catalog();
    let codes = |kind: &str, version: &str, component: &str, value: &Value| {
        let mut body = json!({"description": {"identifier": "demo:test"}});
        body["components"] = json!({ component: value });
        let root = format!("minecraft:{kind}");
        catalog
            .validate_value(kind, &json!({"format_version": version, root: body}))
            .unwrap()
            .into_iter()
            .map(|finding| (finding.code, finding.severity))
            .collect::<Vec<_>>()
    };
    let removed = || vec![("removed".to_owned(), Severity::Error)];
    let deprecated = || vec![("deprecated".to_owned(), Severity::Warning)];
    let goal = json!({"priority": 1});
    for (kind, component, value, accepted, rejected) in [
        (
            "entity",
            "minecraft:pushable",
            json!({"is_pushable": true}),
            "1.26.0",
            "1.26.10",
        ),
        (
            "entity",
            "minecraft:scaffolding_climber",
            json!({}),
            "1.17.0",
            "1.17.10",
        ),
        (
            "entity",
            "minecraft:dash",
            json!({"cooldown_time": 1}),
            "1.21.100",
            "1.21.110",
        ),
        (
            "entity",
            "minecraft:input_air_controlled",
            json!({}),
            "1.21.100",
            "1.21.110",
        ),
        (
            "entity",
            "minecraft:body_rotation_axis_aligned",
            json!({}),
            "1.21.90",
            "1.21.100",
        ),
        (
            "entity",
            "minecraft:lookat",
            json!({"search_radius": 10}),
            "1.21.30",
            "1.21.40",
        ),
        (
            "entity",
            "minecraft:foot_size",
            json!({"value": 1}),
            "1.13.0",
            "1.16.100",
        ),
        (
            "entity",
            "minecraft:behavior.enderman_leave_block",
            goal.clone(),
            "1.21.90",
            "1.21.100",
        ),
        (
            "entity",
            "minecraft:behavior.enderman_take_block",
            goal.clone(),
            "1.21.90",
            "1.21.100",
        ),
        (
            "entity",
            "minecraft:behavior.follow_target_captain",
            goal.clone(),
            "1.26.10",
            "1.26.20",
        ),
        (
            "block",
            "minecraft:block_light_filter",
            json!(3),
            "1.19.30",
            "1.19.40",
        ),
        (
            "block",
            "minecraft:block_light_absorption",
            json!(3),
            "1.17.40",
            "1.18.0",
        ),
        (
            "block",
            "minecraft:destroy_time",
            json!(1),
            "1.19.10",
            "1.19.20",
        ),
        (
            "block",
            "minecraft:explosion_resistance",
            json!(1),
            "1.19.10",
            "1.19.20",
        ),
        (
            "block",
            "minecraft:flammable",
            json!({"burn_odds": 1}),
            "1.19.0",
            "1.26.20",
        ),
        (
            "block",
            "minecraft:custom_components",
            json!([]),
            "1.21.80",
            "1.21.90",
        ),
        (
            "item",
            "minecraft:custom_components",
            json!([]),
            "1.21.80",
            "1.21.90",
        ),
        ("item", "minecraft:foil", json!(true), "1.20.10", "1.26.30"),
        (
            "item",
            "minecraft:use_duration",
            json!(1),
            "1.20.40",
            "1.20.60",
        ),
        (
            "item",
            "minecraft:food",
            json!({"effects": []}),
            "1.20.20",
            "1.20.60",
        ),
    ] {
        assert_eq!(
            codes(kind, accepted, component, &value),
            [],
            "{component} {accepted}"
        );
        for version in [rejected, "1.26.70"] {
            assert_eq!(
                codes(kind, version, component, &value),
                removed(),
                "{component} {version}"
            );
        }
    }
    // The timer flags replaced these.
    for name in ["feeling_happy", "rising", "scenting"] {
        let component = format!("minecraft:behavior.{name}");
        assert_eq!(
            codes("entity", "1.20.40", &component, &goal),
            removed(),
            "{name}"
        );
    }
    // Deprecated, but Minecraft still loads the file.
    let roar = json!({"knockback_strength": 2});
    for (kind, component, value, version) in [
        ("entity", "minecraft:foot_size", json!({}), "1.16.0"),
        (
            "entity",
            "minecraft:behavior.knockback_roar",
            roar.clone(),
            "1.18.10",
        ),
        (
            "block",
            "minecraft:flammable",
            json!({"burn_odds": 1}),
            "1.19.10",
        ),
        ("item", "minecraft:foil", json!(true), "1.26.20"),
        ("item", "minecraft:max_damage", json!(10), "1.26.20"),
        ("item", "minecraft:use_duration", json!(1), "1.20.50"),
    ] {
        assert_eq!(
            codes(kind, version, component, &value),
            deprecated(),
            "{component} {version}"
        );
    }
    assert_eq!(
        codes(
            "entity",
            "1.18.20",
            "minecraft:behavior.knockback_roar",
            &roar
        ),
        removed()
    );
    assert_eq!(
        codes("item", "1.26.30", "minecraft:max_damage", &json!(10)),
        removed()
    );
}

#[test]
fn unknown_minecraft_components_warn_at_their_key() {
    let catalog = catalog();
    let components = json!({"minecraft:bogus": 1, "my_addon:foo": {}, "$comment": ""});
    let typo = |name: &str| {
        let mut components = components.clone();
        components[name] = json!({});
        components
    };
    let (item, block, entity) = (
        typo("minecraft:max_stack_sise"),
        typo("minecraft:geometri"),
        typo("minecraft:behavior.flot"),
    );
    let item = json!({"components": item});
    let block =
        json!({"components": block, "permutations": [{"condition": "1", "components": block}]});
    let entity = json!({"components": entity, "component_groups": {"my_addon:group": entity}});
    for (kind, body, versions, places, suggestion) in [
        (
            "item",
            item,
            ["1.16.100", "1.20.0", "1.26.60"],
            1,
            "minecraft:max_stack_size",
        ),
        (
            "block",
            block,
            ["1.19.50", "1.26.50", "1.26.60"],
            2,
            "minecraft:geometry",
        ),
        // 1.20.30 has component lists of its own.
        (
            "entity",
            entity,
            ["1.20.30", "1.26.50", "beta"],
            2,
            "minecraft:behavior.float",
        ),
    ] {
        for version in versions {
            let mut body = body.clone();
            body["description"] = json!({"identifier": "my_addon:test"});
            let source =
                json!({"format_version": version, format!("minecraft:{kind}"): body}).to_string();
            let document = salp_json::JsonDocument::parse(source.as_str());
            let findings = catalog.validate(kind, document.root().unwrap()).unwrap();
            assert_eq!(
                findings.len(),
                2 * places,
                "{kind} {version}: {findings:#?}"
            );
            for finding in &findings {
                assert_eq!(finding.severity, Severity::Warning);
                assert_eq!(finding.code, "unknown-property");
                let span = finding.pointer_span.unwrap();
                let key = &source[span.start as usize..span.end as usize];
                let name = key.trim_matches('"');
                let suggested = if name == "minecraft:bogus" {
                    String::new()
                } else {
                    format!(" Did you mean `{suggestion}`?")
                };
                assert_eq!(
                    finding.message,
                    format!("Unknown property `{name}`.{suggested}")
                );
                // Deleting a component Salp does not know yet is no fix.
                let renames = finding.fixes.iter().map(|fix| fix.rename.as_deref());
                let expected = (!suggested.is_empty()).then_some(Some(suggestion));
                assert_eq!(renames.collect::<Vec<_>>(), Vec::from_iter(expected));
            }
        }
    }
}

/// Mojang's packs use these, though no schema describes them.
#[test]
fn undocumented_vanilla_components_are_known() {
    let catalog = catalog();
    for (kind, version, component, value) in [
        ("item", "1.10", "minecraft:seed", json!({})),
        ("item", "1.10", "minecraft:camera", json!({})),
        ("item", "1.10", "minecraft:block", json!("minecraft:camera")),
        (
            "entity",
            "1.26.0",
            "minecraft:entity_armor_equipment_slot_mapping",
            json!({}),
        ),
    ] {
        let mut body = json!({"description": {"identifier": "minecraft:test"}});
        body["components"] = json!({ component: value });
        let document = json!({"format_version": version, format!("minecraft:{kind}"): body});
        assert_eq!(
            catalog.validate_value(kind, &document).unwrap(),
            [],
            "{component}"
        );
    }
}

#[test]
fn unknown_components_stay_silent_where_the_catalog_cannot_tell() {
    let catalog = catalog();
    let codes = |version: Option<&str>, target: Option<&str>| {
        let context = catalog.validation_context(std::sync::Arc::new(
            crate::BedrockSchemaContext::default().with_settings(crate::BedrockProjectSettings {
                target_version: target.map(Into::into),
                ..Default::default()
            }),
        ));
        let mut item = json!({"minecraft:item": {
            "description": {"identifier": "my_addon:test"},
            "components": {"minecraft:bogus": 1}
        }});
        if let Some(version) = version {
            item["format_version"] = json!(version);
        }
        catalog
            .resolve_schema("item", Some(&context))
            .unwrap()
            .validate_value(&item)
            .unwrap()
            .into_iter()
            .map(|finding| finding.code)
            .collect::<Vec<_>>()
    };
    assert_eq!(
        codes(Some("1.26.60"), Some("1.26.60")),
        ["unknown-property"]
    );
    assert_eq!(codes(Some("1.26.60"), None), ["unknown-property"]);
    // A newer Minecraft may have the component.
    assert_eq!(codes(Some("1.26.60"), Some("99.0.0")), [""; 0]);
    assert!(!codes(Some("99.0.0"), None).contains(&"unknown-property".into()));
    assert!(!codes(Some("soon"), None).contains(&"unknown-property".into()));
}

/// What `kind` warns about in `document`, as `(object, message)`.
fn unknown_members(kind: &str, document: Value) -> Vec<(String, String)> {
    catalog()
        .validate_value(kind, &document)
        .unwrap()
        .into_iter()
        .filter(|finding| finding.code == "unknown-property")
        .map(|finding| {
            assert_eq!(finding.severity, Severity::Warning, "{finding:#?}");
            assert!(
                finding.fixes.iter().all(|fix| fix.rename.is_some()),
                "{finding:#?}"
            );
            (finding.instance_path, finding.message)
        })
        .collect()
}

#[test]
fn unknown_members_warn_at_every_depth() {
    let unknown = |name: &str| format!("Unknown property `{name}`.");
    let meant =
        |name: &str, known: &str| format!("Unknown property `{name}`. Did you mean `{known}`?");
    for (kind, document, expected) in [
        (
            "item",
            json!({"format_version": "1.26.60", "minecraft:item": {
                "description": {"identifier": "a:b", "categori": 1},
                "components": {"minecraft:swing_duration": {"valeu": 1}}
            }}),
            vec![
                ("/minecraft:item/description", unknown("categori")),
                (
                    "/minecraft:item/components/minecraft:swing_duration",
                    meant("valeu", "value"),
                ),
            ],
        ),
        (
            "entity",
            json!({"format_version": "1.26.50", "minecraft:entity": {
                "description": {"identifier": "a:b"},
                "components": {
                    "healt": {},
                    "minecraft:behavior.play": {"friend_types": [{"filtrs": []}]}
                }
            }}),
            vec![
                ("/minecraft:entity/components", unknown("healt")),
                (
                    "/minecraft:entity/components/minecraft:behavior.play/friend_types/0",
                    meant("filtrs", "filters"),
                ),
            ],
        ),
        // These documents have no format version.
        (
            "lootTable",
            json!({"pools": [{"rolls": 1, "entries": [
                {"type": "item", "name": "minecraft:stick", "weihgt": 1}
            ]}]}),
            vec![("/pools/0/entries/0", meant("weihgt", "weight"))],
        ),
        (
            "spawnRule",
            json!({"format_version": "1.8.0", "minecraft:spawn_rules": {
                "description": {"identifier": "a:b", "population_control": "animal"},
                "conditions": [{"minecraft:wieght": {"default": 1}, "a:own": {}}]
            }}),
            vec![(
                "/minecraft:spawn_rules/conditions/0",
                meant("minecraft:wieght", "minecraft:weight"),
            )],
        ),
        (
            "volume",
            json!({"format_version": "1.21.0", "minecraft:volume": {
                "description": {"identifier": "a:b"},
                "components": {"minecraft:fogg": {}}
            }}),
            vec![(
                "/minecraft:volume/components",
                meant("minecraft:fogg", "minecraft:fog"),
            )],
        ),
    ] {
        let expected: Vec<_> = expected
            .into_iter()
            .map(|(path, message)| (path.to_owned(), message))
            .collect();
        assert_eq!(unknown_members(kind, document), expected, "{kind}");
    }
}

/// Names the author chooses, and schemas that describe only a part.
#[test]
fn open_objects_take_any_member() {
    for (kind, document) in [
        (
            "material",
            json!({"materials": {"version": "1.0.0", "a": {"defines": []}}}),
        ),
        (
            "soundDefinition",
            json!({"format_version": "1.20.20", "sound_definitions": {"anything": {"sounds": []}}}),
        ),
        (
            "ui",
            json!({"namespace": "a", "panel": {"type": "panel", "$size": 1}}),
        ),
    ] {
        assert_eq!(unknown_members(kind, document), [], "{kind}");
    }
}

/// `additionalProperties: false` changes nothing about how an unknown member
/// is reported.
#[test]
fn closed_objects_report_unknown_members_like_open_ones() {
    let item = |version: &str| {
        json!({"format_version": version, "minecraft:item": {
            "description": {"identifier": "a:b"},
            "componentz": {}, "a:own": {}, "//": "note",
            "components": {"minecraft:digger": {"use_eficiency": true}}
        }})
    };
    assert_eq!(
        unknown_members("item", item("1.26.60")),
        [
            (
                "/minecraft:item".to_owned(),
                "Unknown property `componentz`. Did you mean `components`?".to_owned()
            ),
            (
                "/minecraft:item/components/minecraft:digger".to_owned(),
                "Unknown property `use_eficiency`. Did you mean `use_efficiency`?".to_owned()
            ),
        ]
    );
    // A newer Minecraft may have them.
    assert_eq!(unknown_members("item", item("99.0.0")), []);
}

/// A closed object may reject what another format version of it has.
#[test]
fn members_of_another_version_are_not_called_unknown() {
    let message = |version: &str, sensor: Value| {
        let mut found = unknown_members(
            "entity",
            json!({"format_version": version, "minecraft:entity": {
                "description": {"identifier": "a:b"},
                "components": {"minecraft:entity_sensor": sensor}
            }}),
        );
        assert_eq!(found.len(), 1, "{found:?}");
        found.remove(0).1
    };
    assert_eq!(
        message("1.26.60", json!({"sensor_range": 3})),
        "Property `sensor_range` is not available here."
    );
    assert_eq!(
        message("1.20.0", json!({"subsensors": []})),
        "Property `subsensors` is not available here."
    );
    assert_eq!(
        message("1.26.60", json!({"subsensors": [{"rangee": 1}]})),
        "Unknown property `rangee`. Did you mean `range`?"
    );
    // Below an array.
    assert_eq!(
        unknown_members(
            "entity",
            json!({"format_version": "1.20.0", "minecraft:entity": {
                "description": {"identifier": "a:b"},
                "components": {"minecraft:damage_sensor": {"triggers": [{"rangee": 1}]}}
            }})
        )[0]
        .1,
        "Unknown property `rangee`."
    );
}

/// A closed root whose extra member is not reported is still validated.
#[test]
fn unreported_root_members_do_not_hide_other_findings() {
    let codes = |version: &str, extra: &str| {
        let mut document = json!({
            "format_version": version,
            "minecraft:attachable": {"description": {"identifier": 1}}
        });
        document[extra] = json!("");
        catalog()
            .validate_value("attachable", &document)
            .unwrap()
            .into_iter()
            .map(|finding| finding.code.to_string())
            .collect::<Vec<_>>()
    };
    for (version, extra) in [
        ("1.10.0", "$schema"),
        ("1.10.0", "a:own"),
        ("99.0.0", "new"),
    ] {
        let found = codes(version, extra);
        assert!(found.contains(&"type".into()), "{extra}: {found:?}");
        assert!(!found.contains(&"unknown-property".into()), "{found:?}");
    }
    let found = codes("1.10.0", "new");
    assert!(found.contains(&"type".into()), "{found:?}");
    assert!(found.contains(&"unknown-property".into()), "{found:?}");
}

/// Other members of `breeds_with` may be events, but comments are no events.
#[test]
fn breeds_with_checks_only_objects_as_events() {
    let codes = |name: &str, value: Value| {
        catalog()
            .validate_value(
                "entity",
                &json!({"format_version": "1.21.50", "minecraft:entity": {
                    "description": {"identifier": "a:b"},
                    "components": {"minecraft:breedable": {"breeds_with": {name: value}}}
                }}),
            )
            .unwrap()
            .into_iter()
            .map(|finding| finding.code.to_string())
            .collect::<Vec<_>>()
    };
    assert_eq!(codes("//", json!("note")), [""; 0]);
    assert_eq!(codes("a:event", json!({"event": 3})), ["type"]);
}

/// The packs have used `control_flags` since format version 1.16.0, long before
/// Mojang published schemas for the goals.
#[test]
fn control_flags_need_no_format_version() {
    let findings = |version: &str, flags: Value| {
        let goals = json!({
            "minecraft:behavior.timer_flag_1": {"control_flags": flags},
            "minecraft:behavior.beg": {"control_flags": flags},
            "minecraft:behavior.croak": {"control_flags": flags}
        });
        catalog()
            .validate_value(
                "entity",
                &json!({"format_version": version, "minecraft:entity": {
                    "description": {"identifier": "a:b"}, "components": goals
                }}),
            )
            .unwrap()
    };
    for version in ["1.16.0", "1.21.90", "1.26.60"] {
        assert_eq!(findings(version, json!(["move", "look"])), [], "{version}");
    }
    assert_eq!(findings("1.26.60", json!(["swim"])).len(), 3);
}

/// Each of these comes from a vanilla file with that format version.
#[test]
fn members_vanilla_uses_at_a_format_version_have_no_limit_there() {
    let entity = |version: &str, components: Value| {
        catalog()
            .validate_value(
                "entity",
                &json!({"format_version": version, "minecraft:entity": {
                    "description": {"identifier": "a:b"}, "components": components
                }}),
            )
            .unwrap()
    };
    for (version, components) in [
        (
            "1.16.0",
            json!({
                "minecraft:behavior.lay_egg": {"lay_seconds": 2, "egg_type": "minecraft:frog_spawn"},
                "minecraft:behavior.pickup_items": {"search_height": 1},
                "minecraft:interact": {"interactions": [{
                    "equip_item_slot": 0,
                    "take_item": true,
                    "on_interact": {"filters": {"test": "is_sneak_held", "value": false}, "event": "e"}
                }]}
            }),
        ),
        (
            "1.19.0",
            json!({"minecraft:interact": {"interactions": [{"equip_item_slot": 1}]}}),
        ),
        (
            "1.21.40",
            json!({
                "minecraft:behavior.tempt": {"sound_interval": [0, 100]},
                "minecraft:looked_at": {"looked_at_cooldown": 5.0}
            }),
        ),
        (
            "1.21.70",
            json!({
                "minecraft:interact": {"interactions": [{
                    "drop_item_slot": "slot.armor.body",
                    "repair_entity_item": {"slot": "slot.armor.body", "amount": 16}
                }]},
                "minecraft:projectile": {"on_hit": {
                    "arrow_effect": {"apply_effect_to_blocking_targets": false},
                    "spawn_chance": {"on_spawn": [{"event": "e"}]}
                }}
            }),
        ),
    ] {
        let findings = entity(version, components);
        let findings: Vec<_> = findings
            .iter()
            .filter(|finding| finding.code != "unresolved-reference")
            .collect();
        assert!(findings.is_empty(), "{version}: {findings:#?}");
    }

    // Vanilla moved to the object form right after these versions.
    let timer = |version| entity(version, json!({"minecraft:timer": {"time": 30}}));
    assert_eq!(timer("1.26.40"), []);
    assert_eq!(timer("1.26.50").len(), 1);

    let mesa = |material: &str| {
        catalog()
            .validate_value(
                "biome",
                &json!({"format_version": "1.20.60", "minecraft:biome": {
                    "description": {"identifier": "a:b"},
                    "components": {"minecraft:mesa_surface": {
                        "bryce_pillars": false, "has_forest": true, material: "minecraft:stone"
                    }}
                }}),
            )
            .unwrap()
    };
    assert_eq!(mesa("clay_material"), []);
    assert_eq!(mesa("sea_material"), []);
    assert_eq!(mesa("made_up_material").len(), 1);
}

/// The changelogs name the release that added each of these. Vanilla files of
/// that release use them at older format versions.
#[test]
fn members_added_in_a_release_need_that_target_version() {
    let catalog = catalog();
    let findings = |target: Option<&str>, definition: &str, document: &Value| {
        let context = catalog.validation_context(std::sync::Arc::new(
            crate::BedrockSchemaContext::default().with_settings(crate::BedrockProjectSettings {
                target_version: target.map(Into::into),
                ..Default::default()
            }),
        ));
        catalog
            .resolve_schema(definition, Some(&context))
            .unwrap()
            .validate_value(document)
            .unwrap()
    };
    let entity = |version: &str, components: Value| {
        json!({"format_version": version, "minecraft:entity": {
            "description": {"identifier": "a:b"}, "components": components
        }})
    };
    let script = json!({"format_version": "1.10.0", "minecraft:client_entity": {"description": {
        "identifier": "a:b", "scripts": {"hide_held_items": "1.0"}
    }}});
    let growth = |name: &str| {
        entity(
            "1.21.0",
            json!({"minecraft:ageable": {name: ["minecraft:apple"]}}),
        )
    };
    for (before, release, definition, document) in [
        ("1.26.20", "1.26.30", "clientEntity", script),
        (
            "1.21.120",
            "1.21.130",
            "entity",
            entity(
                "1.21.0",
                json!({"minecraft:exhaustion_values": {"lunge": 4}}),
            ),
        ),
        ("1.26.0", "1.26.10", "entity", growth("pause_growth_items")),
        ("1.26.0", "1.26.10", "entity", growth("reset_growth_items")),
        (
            "1.21.50",
            "1.21.60",
            "entity",
            entity(
                "1.21.0",
                json!({"minecraft:breedable": {"combine_parent_colors": true}}),
            ),
        ),
        (
            "1.19.50",
            "1.19.60",
            "entity",
            entity(
                "1.16.0",
                json!({"minecraft:interact": {"interactions": [{"equip_item_slot": 0}]}}),
            ),
        ),
    ] {
        let old = findings(Some(before), definition, &document);
        assert_eq!(old.len(), 1, "{document}: {old:#?}");
        assert_eq!(findings(Some(release), definition, &document), []);
        assert_eq!(findings(None, definition, &document), []);
    }
}

#[test]
fn y_rotation_filter_compares_a_number() {
    let findings = |value: Value| {
        catalog()
            .validate_value(
                "entity",
                &json!({"format_version": "1.21.100", "minecraft:entity": {
                    "description": {"identifier": "a:b"},
                    "components": {"minecraft:looked_at": {"filters": {
                        "test": "y_rotation", "operator": ">=", "value": value
                    }}}
                }}),
            )
            .unwrap()
    };
    assert_eq!(findings(json!(-135)), []);
    assert_eq!(findings(json!(22.5)), []);
    assert_eq!(findings(json!("north")).len(), 1);
}

#[test]
fn recipes_take_the_short_format_versions_vanilla_uses() {
    let findings = |version: &str| {
        catalog()
            .validate_value(
                "recipe",
                &json!({"format_version": version, "minecraft:recipe_furnace": {
                    "description": {"identifier": "a:b"},
                    "tags": ["furnace"],
                    "input": "minecraft:stone",
                    "output": "minecraft:dirt"
                }}),
            )
            .unwrap()
    };
    for version in ["1.12", "1.14", "1.16", "1.19"] {
        assert_eq!(findings(version), [], "{version}");
    }
    assert_eq!(findings("1.15").len(), 1);
}

#[test]
fn block_descriptors_of_diggers_take_states() {
    let findings = |states: Value| {
        catalog()
            .validate_value(
                "item",
                &json!({"format_version": "1.26.60", "minecraft:item": {
                    "description": {"identifier": "a:b"},
                    "components": {"minecraft:digger": {"destroy_speeds": [{
                        "speed": 2,
                        "block": {"name": "minecraft:dirt", "states": states}
                    }]}}
                }}),
            )
            .unwrap()
    };
    assert_eq!(findings(json!({"dirt_type": "coarse", "a:own": 1})), []);
    let wrong = findings(json!({"dirt_type": "corse"}));
    assert_eq!(wrong.len(), 1, "{wrong:#?}");
    assert_eq!(wrong[0].severity, Severity::Error);
}

#[test]
fn n_way_rotation_names_states_outside_permutations() {
    let codes = |version: &str, components: Value, permuted: Value| {
        catalog()
            .validate_value(
                "block",
                &json!({"format_version": version, "minecraft:block": {
                    "description": {"identifier": "a:b", "states": {"a:turn": [0, 1, 2]}},
                    "components": components,
                    "permutations": [{"condition": "q.block_state('a:turn') == 1", "components": permuted}]
                }}),
            )
            .unwrap()
            .into_iter()
            .map(|finding| finding.code)
            .collect::<Vec<_>>()
    };
    let geometry = |rotation: Value| {
        json!({"minecraft:geometry": {
            "identifier": "minecraft:geometry.full_block", "n_way_visual_rotation": rotation
        }})
    };
    let turned = geometry(json!({"y": "a:turn"}));
    for version in ["1.26.20", "1.26.40", "1.26.60"] {
        assert_eq!(
            codes(version, turned.clone(), json!({})),
            [""; 0],
            "{version}"
        );
        assert_eq!(
            codes(version, json!({}), turned.clone()),
            ["forbidden-property"],
            "{version}"
        );
        // At least one axis, by the name of a state.
        assert_eq!(codes(version, geometry(json!({})), json!({})).len(), 1);
        assert_eq!(
            codes(version, geometry(json!({"y": 90})), json!({})).len(),
            1
        );
    }
}

/// A branch that a target version gates explains a value only if it would
/// accept it, and an empty project still has unknown references.
#[test]
fn gated_branches_and_missing_references_are_told_apart_from_mistakes() {
    let catalog = catalog();
    let context =
        catalog.validation_context(std::sync::Arc::new(crate::BedrockSchemaContext::new(
            crate::BedrockProjectSettings {
                target_version: Some("1.21.0".into()),
                ..Default::default()
            },
            Default::default(),
            Default::default(),
            Some(std::sync::Arc::new(Identifiers(Vec::new()))),
            Default::default(),
        )));
    let codes = |kind: &str, document: Value, pointer: &str| {
        catalog
            .resolve_schema(kind, Some(&context))
            .unwrap()
            .validate_value(&document)
            .unwrap()
            .into_iter()
            .filter(|finding| finding.instance_path == pointer)
            .map(|finding| finding.code)
            .collect::<Vec<_>>()
    };
    let entity = |version: Value, components: Value| {
        json!({"format_version": version, "minecraft:entity": {
            "description": {"identifier": "demo:cow"}, "components": components
        }})
    };
    let version = |version: Value| codes("entity", entity(version, json!({})), "/format_version");
    assert_eq!(version(json!("beta")), ["unavailable"]);
    assert_eq!(version(json!("1.26.0")), ["newer-version"]);
    let array = version(json!([1, 21, 0]));
    assert!(
        !array.is_empty() && !array.contains(&"unavailable".into()),
        "{array:?}"
    );

    let domain = |domain: &str| {
        let sensor = json!({"minecraft:environment_sensor": {"triggers": [{
            "event": "a:b",
            "filters": {"test": "has_equipment", "domain": domain, "value": "minecraft:stick"}
        }]}});
        codes(
            "entity",
            entity(json!("1.21.0"), sensor),
            "/minecraft:entity/components/minecraft:environment_sensor/triggers/0/filters/domain",
        )
    };
    assert_eq!(domain("interaction_hand"), ["unavailable"]);
    assert_eq!(domain("interaction_hnd"), ["enum"]);

    let client = json!({"format_version": "1.10.0", "minecraft:client_entity": {"description": {
        "identifier": "demo:cow", "materials": {"default": "my_addon_material"}
    }}});
    assert_eq!(
        codes(
            "clientEntity",
            client,
            "/minecraft:client_entity/description/materials/default"
        ),
        ["reference"]
    );
}

/// Members a schema names to reject are no unknown ones.
#[test]
fn forbidden_members_are_errors() {
    let findings = catalog()
        .validate_value(
            "entity",
            &json!({"format_version": "1.21.0", "minecraft:entity": {
                "description": {"identifier": "a:b"},
                "components": {"minecraft:projectile": {"lifetime": 1}}
            }}),
        )
        .unwrap();
    // The version lacks it, so every finding about it but its type says so.
    let codes = findings
        .iter()
        .map(|finding| finding.code.as_str())
        .collect::<BTreeSet<_>>();
    assert_eq!(codes, ["format-version", "removed", "type"].into());
    let removed = findings
        .iter()
        .find(|finding| finding.code == "removed")
        .unwrap();
    assert_eq!(
        removed.message,
        "`lifetime` is not supported in `format_version` 1.21.0."
    );
    assert_eq!(removed.fixes[0].title, "Remove `lifetime`");

    let findings = catalog()
        .validate_value(
            "lootTable",
            &json!({"pools": [{"rolls": 1, "entries": [
                {"type": "item", "name": "minecraft:stone", "weight": 1, "children": []}
            ]}]}),
        )
        .unwrap();
    let [finding] = &findings[..] else {
        panic!("{findings:#?}");
    };
    assert_eq!(finding.code, "forbidden-property");
    assert_eq!(finding.severity, Severity::Error);
    assert_eq!(finding.message, "Property `children` is not allowed here.");
}

#[test]
fn removed_components_name_their_replacement_and_offer_removal() {
    let pushable =
        json!({"minecraft:pushable": {"is_pushable": true, "is_pushable_by_piston": true}});
    let entity = |version: &str| {
        json!({
            "format_version": version,
            "minecraft:entity": {
                "description": {"identifier": "demo:hollowed"},
                "component_groups": {"demo:group": pushable},
                "components": pushable
            }
        })
    };
    let catalog = catalog();
    assert_eq!(
        catalog.validate_value("entity", &entity("1.21.0")).unwrap(),
        []
    );
    for version in ["1.26.70", "beta"] {
        let findings = catalog.validate_value("entity", &entity(version)).unwrap();
        assert_eq!(findings.len(), 2, "{findings:#?}");
        for finding in findings {
            assert_eq!(finding.severity, Severity::Error);
            assert_eq!(
                finding.message,
                format!(
                    "`minecraft:pushable` is not supported in `format_version` {version}. \
                     Deprecated in favor of minecraft:pushable_by_block and \
                     minecraft:pushable_by_entity (format_version: v1.26.10)"
                )
            );
            let [fix] = &finding.fixes[..] else {
                panic!("{finding:#?}");
            };
            assert_eq!(fix.title, "Remove `minecraft:pushable`");
            assert_eq!((&fix.pointer, &fix.value), (&finding.instance_path, &None));
        }
    }
}

/// Minecraft logs "exceeds largest currently supported version: 1.21.40" for
/// later versions and reads the file as 1.1.0.
#[test]
fn client_blocks_stop_at_the_newest_format_version_minecraft_reads() {
    let catalog = catalog();
    let findings = |version: Value| {
        catalog
            .validate_value("clientBlock", &json!({ "format_version": version }))
            .unwrap()
    };
    for version in [
        json!("1.21.40"),
        json!([1, 1, 0]),
        json!([1, 20, 80]),
        json!([1, 21, 40]),
    ] {
        assert_eq!(findings(version.clone()), [], "{version}");
    }
    for version in [
        json!("1.21.50"),
        json!("1.26.0"),
        json!([1, 21, 50]),
        json!([1, 26, 0]),
    ] {
        let found = findings(version.clone());
        assert_eq!(found.len(), 1, "{version}: {found:#?}");
        assert!(found[0].instance_path.starts_with("/format_version"));
    }
    let found = findings(json!("1.26.0")).remove(0);
    assert_eq!(
        found.message,
        "Expected a version up to `1.21.40`; found \"1.26.0\"."
    );
    assert_eq!(found.code, "newer-version");
    assert_eq!(found.fixes[0].value, Some(json!("1.21.40")));
    // Entities also accept `beta`, which is not a version to compare with.
    let entity = json!({
        "format_version": "9.0.0",
        "minecraft:entity": {"description": {"identifier": "demo:test"}, "components": {}}
    });
    let found = catalog.validate_value("entity", &entity).unwrap();
    assert!(
        found[0].message.starts_with("Expected a version up to"),
        "{found:#?}"
    );
}

/// Names of one kind, each with the file that defines it.
#[derive(Debug)]
struct Names(&'static str, Vec<(&'static str, &'static str)>);

impl crate::SchemaReferenceSource for Names {
    fn reference_values(&self, kind: &str, _: Option<&str>, _: &str) -> Vec<String> {
        let names = self.1.iter().filter(|_| kind == self.0);
        names.map(|(name, _)| (*name).to_owned()).collect()
    }
    fn project_value_paths(&self, kind: &str, _: &str) -> Arc<BTreeMap<String, Vec<String>>> {
        let names = self.1.iter().filter(|_| kind == self.0);
        let paths = names.map(|(name, path)| ((*name).to_owned(), vec![(*path).to_owned()]));
        Arc::new(paths.collect())
    }
    fn block_state_domains(&self, _: &str) -> Option<BTreeMap<String, Vec<Value>>> {
        None
    }
}

/// What a kept property says of the project decides who else may use it.
#[test]
fn kept_properties_live_as_long_as_what_they_show_of_the_project() {
    let mut catalog = catalog();
    // Records of its own, which no other test replaces.
    catalog.schemas = catalog.schemas.with_overrides(BTreeMap::new());
    let instance = json!({"format_version": "1.21.50"});
    let path = [JsonPathSegment::Property(
        "minecraft:aim_assist_preset".into(),
    )];
    // Each context stands for the project after one more edit.
    let property = |files: &[&str], names: &[(&'static str, &'static str)], full: bool| {
        let context = crate::BedrockSchemaContext::new(
            Default::default(),
            Arc::new(files.iter().map(|path| (*path).to_owned()).collect()),
            Default::default(),
            Some(Arc::new(Names("aimAssistCategories", names.to_vec()))),
            Default::default(),
        );
        let context = catalog.validation_context(Arc::new(context));
        let schema = catalog
            .resolve_schema("aimAssistPreset", Some(&context))
            .unwrap();
        let mut properties = if full {
            schema.properties_shared(&path, Some(&instance), false)
        } else {
            schema.completion_properties(&path, Some(&instance), |_| true)
        }
        .unwrap()
        .into_iter();
        properties
            .find(|property| property.name == "categories")
            .unwrap()
    };
    let one = [("demo:one", "BP/a.json")];
    for full in [false, true] {
        let first = property(&[], &one, full);
        assert_eq!(first.value_options[0].value, json!("demo:one"));
        // Other files are nothing to it.
        assert!(Arc::ptr_eq(
            &first,
            &property(&["BP/entities/other.json"], &one, full)
        ));
        // Where a name is from only matters to what shows it.
        let moved = property(&[], &[("demo:one", "BP/b.json")], full);
        assert_eq!(Arc::ptr_eq(&first, &moved), !full);
        let renamed = property(&[], &[("demo:two", "BP/b.json")], full);
        assert_eq!(renamed.value_options[0].value, json!("demo:two"));
    }
    // What an editor form had shown does not keep keys from being kept again.
    let two = [("demo:two", "BP/a.json")];
    for names in [[("demo:one", "BP/b.json")], two] {
        property(&[], &one, true);
        let keys = property(&[], &names, false);
        assert!(Arc::ptr_eq(&keys, &property(&[], &names, false)));
    }
}

#[test]
fn unscoped_extension_files_ignore_leading_dot_segments() {
    let catalog = BedrockCatalog::bundled().unwrap();
    for prefix in ["", "./", "././", ".\\"] {
        let path = format!("{prefix}salp/extensions/demo");
        assert_eq!(
            catalog.classify(&format!("{path}/entities/cow.json"), "{}"),
            None
        );
        assert_eq!(
            catalog.classify(&format!("{path}/manifest.json"), "{}"),
            Some("salpExtensionManifest")
        );
    }
}

/// An extension can have any folders and files. They belong to no pack.
#[test]
fn files_of_extensions_are_no_pack_files() {
    let catalog = |pack: &str| {
        let roots = crate::PackRoots {
            behavior_pack: Some(pack.into()),
            ..Default::default()
        };
        BedrockCatalog::bundled()
            .unwrap()
            .with_pack_roots("/workspace".into(), roots)
    };
    let (separate, whole) = (catalog("BP"), catalog("."));
    let entity = r#"{"minecraft:entity":{}}"#;
    for (path, expected) in [
        ("manifest.json", Some("salpExtensionManifest")),
        ("presets/a/manifest.json", None),
        ("entities/a.json", None),
        ("BP/entities/a.json", None),
        ("blocks.json", None),
        ("any.json", None),
        ("loaders/a.ts", None),
    ] {
        for root in ["", "./", "/workspace/"] {
            let path = format!("{root}salp/extensions/demo/{path}");
            for catalog in [&separate, &whole] {
                assert_eq!(catalog.classify(&path, entity), expected, "{path}");
            }
        }
    }
    assert_eq!(
        separate.classify("BP/manifest.json", "{}"),
        Some("manifest")
    );
    assert_eq!(whole.classify("manifest.json", "{}"), Some("manifest"));
}

#[test]
fn extension_manifests_have_their_own_schema() {
    let catalog = BedrockCatalog::bundled().unwrap();
    let findings = |source: &str| {
        let document = salp_json::JsonDocument::parse(source);
        let root = document.root().unwrap();
        catalog.validate("salpExtensionManifest", root).unwrap()
    };
    let repository = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../..");
    let mut manifests = vec![repository.join("packages/example-ui-extension/manifest.json")];
    for entry in std::fs::read_dir(repository.join("extensions")).unwrap() {
        manifests.push(entry.unwrap().path().join("manifest.json"));
    }
    manifests.retain(|path| path.is_file());
    assert!(manifests.len() > 3);
    for path in manifests {
        let source = std::fs::read_to_string(&path).unwrap();
        let found = findings(&source);
        assert!(found.is_empty(), "{}: {found:?}", path.display());
    }
    for (wrong, part) in [
        (r#"{"id":"demo","name":"Demo"}"#, "`version`"),
        (
            r#"{"id":"demo","name":"Demo","version":"1","contributes":{"loader":[]}}"#,
            "`loader`",
        ),
        (
            r#"{"id":"demo","name":"Demo","version":"1","contributes":{"rules":[{"path":"a.ts"}]}}"#,
            "`name`",
        ),
    ] {
        let found = findings(wrong);
        assert_eq!(found.len(), 1, "{found:?}");
        assert!(found[0].message.contains(part), "{found:?}");
    }
    let contributing = |kind: &str, entry: &str| {
        findings(&format!(
            r#"{{"id":"demo","name":"Demo","version":"1","contributes":{{"{kind}":[{entry}]}}}}"#
        ))
        .is_empty()
    };
    for (path, valid) in [
        ("a.ts", true),
        ("./rules/..a/.b c.ts", true),
        ("../a.ts", false),
        ("rules/../a.ts", false),
        ("rules/./a.ts", false),
        ("rules//a.ts", false),
        ("/a.ts", false),
        ("C:/a.ts", false),
    ] {
        let rule = format!(r#"{{"name":"a","path":"{path}"}}"#);
        assert_eq!(contributing("rules", &rule), valid, "{path}");
        let accepted = salp_project_config::extension::valid_contribution_path(path);
        assert_eq!(accepted, valid, "{path}");
    }
    for (path, valid) in [
        ("themes/My Theme.json", true),
        ("themes/dark/a.json", true),
        ("themes/../a.json", false),
        ("a.json", false),
        ("themes/a.txt", false),
    ] {
        let theme = format!(r#"{{"id":"a","label":"A","path":"{path}"}}"#);
        assert_eq!(contributing("themes", &theme), valid, "{path}");
    }
}

#[test]
fn validation_regression_pattern_match_excludes_additional_properties() {
    let catalog = catalog();
    let schema = catalog.resolve_schema("ui", None).unwrap();
    let found = schema
        .dynamic_properties(
            &[JsonPathSegment::Property("$demo".into())],
            Some(&json!({"$demo":{}})),
        )
        .unwrap();
    assert!(found.is_none(), "{found:?}");
}

#[test]
fn validation_regression_path_can_end_at_tuple_items() {
    let path = [
        "minecraft:multipart_block_column_feature".into(),
        "weighted_heights".into(),
    ];
    let properties = catalog().properties_at_path("feature", &path).unwrap();
    for name in ["range_min", "range_max"] {
        assert!(
            properties.iter().any(|property| property.name == name),
            "{name}"
        );
    }
}

#[test]
fn validation_regression_unavailable_property_can_be_escaped() {
    let doc = salp_json::JsonDocument::parse(
        r#"{"format_version":"1.26.60","minecraft:entity":{"description":{"identifier":"a:b"},"components":{"minecraft:entity_sensor":{"\u0073ensor_range":3}}}}"#,
    );
    let diagnostics = catalog()
        .resolve_schema("entity", None)
        .unwrap()
        .validate(doc.root().unwrap())
        .unwrap();
    assert!(
        diagnostics
            .iter()
            .any(|d| d.message == "Property `sensor_range` is not available here."),
        "{diagnostics:?}"
    );
}

#[test]
fn validation_regression_definition_and_file_have_independent_warnings() {
    let instance = json!({"materials":{"version":"1.0.0","a":{"stencilRef":1}}});
    for order in [
        ["bedrock/schema/material/main.json", "material"],
        ["material", "bedrock/schema/material/main.json"],
    ] {
        let mut catalog = catalog();
        catalog.schemas = catalog.schemas.with_isolated_parse_cache();
        for key in order {
            let findings = catalog
                .resolve_schema(key, None)
                .unwrap()
                .validate_value(&instance)
                .unwrap();
            assert_eq!(
                findings.iter().any(|d| d.code == "deprecated"),
                key == "material",
                "{key}: {findings:?}"
            );
        }
    }
}

#[test]
fn validation_regression_unreadable_reference_is_an_error() {
    let mut catalog = catalog();
    catalog.schemas = catalog.schemas.with_overrides(BTreeMap::from([(
        "bedrock/schema/manifest/main.json".into(),
        json!({"properties":{"header":{"$ref":"missing-part.json"}}}),
    )]));
    let schema = catalog.resolve_schema("manifest", None).unwrap();
    schema.validate_value(&json!({})).unwrap();
    for _ in 0..2 {
        let error = schema.validate_value(&json!({"header":42})).unwrap_err();
        assert!(error.to_string().contains("missing-part.json"), "{error}");
    }
}

#[test]
fn ui_texture_sidecars_need_the_resource_path_and_metadata() {
    let catalog = catalog();
    let roots = crate::PackRoots {
        resource_pack: Some("content/art".into()),
        behavior_pack: Some("content/logic".into()),
        ..Default::default()
    };
    let classify = |path: &str, text: &str| catalog.classify_with_pack_roots(path, text, &roots);
    let source = r#"{ /* custom */ "nineslice_size": 3, "vendor": true }"#;
    // The IDE can ask for a file type without supplying project roots.
    for path in ["art/textures/ui/panel.json", "textures/ui/panel.jsonc"] {
        assert_eq!(catalog.classify(path, source), Some("uiTexture"));
        assert_eq!(catalog.classify(path, r#"{"frames":[]}"#), None);
        assert_eq!(
            catalog.classify(path, r#"{"minecraft:geometry":[], "base_size":[2,3]}"#),
            Some("geometry")
        );
    }
    let path = "content/art/textures/ui/dialogs/panel.jsonc";
    assert_eq!(classify(path, source), Some("uiTexture"));
    assert_eq!(classify(path, "{}"), Some("uiTexture"));
    assert_eq!(classify(path, r#"{"frames":[]}"#), None);
    assert_eq!(classify(path, r#"{"metadata":{"base_size":[6,7]}}"#), None);
    for other in [
        "content/logic/textures/ui/panel.json",
        "other/textures/ui/panel.json",
        "RP/textures/ui/panel.json",
        "content/art/textures/ui_extra/panel.json",
        "content/art/other/textures/ui/panel.json",
        "content/art/notes.json",
        "loose.json",
    ] {
        assert_ne!(classify(other, source), Some("uiTexture"), "{other}");
    }
    for extension in ["json", "jsonc", "JSON", "JsOnC"] {
        let path = format!("content/art/textures/ui/panel.texture_set.{extension}");
        assert_eq!(classify(&path, source), Some("textureSet"));
        assert_eq!(catalog.classify(&path, "{}"), Some("textureSet"));
    }
    assert_eq!(classify("content/art/ui/panel.json", source), Some("ui"));
    assert_eq!(
        classify("content/art/textures/ui/panel.png", ""),
        Some("texture")
    );
}

#[test]
fn ui_texture_sidecar_shapes() {
    let catalog = catalog();
    for document in [
        json!({"base_size":[12,8],"nineslice_size":2}),
        json!({"nineslice_size":[1,0,2,3],"base_size":[13,21]}),
        json!({"base_size":[10,14]}),
    ] {
        valid(&catalog, "uiTexture", &document);
    }
    for document in [
        json!({"nineslice_size":"4"}),
        json!({"nineslice_size":-1}),
        json!({"nineslice_size":[1,2]}),
        json!({"nineslice_size":[1,2,3,4,5]}),
        json!({"nineslice_size":[1,2,true,4]}),
        json!({"base_size":1}),
        json!({"base_size":[4]}),
        json!({"base_size":[4,8,2]}),
        json!({"base_size":[4,"8"]}),
    ] {
        assert_eq!(
            catalog.classify("RP/textures/ui/panel.json", &document.to_string()),
            Some("uiTexture")
        );
        invalid(&catalog, "uiTexture", &document);
    }
}

// Use an external checkout per docs/catalog-policy.md. These three fixtures
// cover scalar, four-edge and base-only metadata in Mojang v1.26.70.3.
#[test]
#[ignore = "set SALP_BEDROCK_SAMPLES to a Mojang bedrock-samples checkout"]
fn ui_texture_mojang_sidecars() {
    let root = std::path::PathBuf::from(std::env::var_os("SALP_BEDROCK_SAMPLES").unwrap());
    let catalog = catalog();
    for stem in ["background_panel", "book_binding", "world_upgrade"] {
        let path = format!("textures/ui/{stem}.json");
        let text = std::fs::read_to_string(root.join("resource_pack").join(&path)).unwrap();
        let kind = catalog.classify(&format!("RP/{path}"), &text).unwrap();
        assert_eq!(kind, "uiTexture");
        valid(&catalog, kind, &parse_jsonc(&text).unwrap());
    }
}
