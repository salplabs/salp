use crate::{BedrockProjectFile, BedrockProjectIndex};
use salp_bedrock_catalog::*;
use salp_json::JsonPathSegment;
use serde_json::{json, Value};
use std::collections::BTreeMap;
fn catalog() -> BedrockCatalog {
    BedrockCatalog::bundled().unwrap()
}
#[test]
fn values_for_schema_reference_static_and_indexed() {
    let catalog = catalog();
    let static_values = catalog.values_for_schema_reference(
        "/data/bedrock/schema/general/effectName.json",
        &BedrockSchemaContext::default(),
    );
    assert!(static_values.contains(&"speed".to_owned()));

    let block_values = catalog.values_for_schema_reference(
        "/data/bedrock/schema/general/reference/identifiers.json#/definitions/block_identifiers",
        &BedrockSchemaContext::default(),
    );
    assert!(block_values.contains(&"minecraft:stone".to_owned()));
    assert!(block_values.contains(&"stone".to_owned()));

    let index = BedrockProjectIndex::build(
        BedrockProjectSettings {
            namespace: Some("demo".into()),
            target_version: Some("1.21.0".into()),
            ..Default::default()
        },
        vec![
            BedrockProjectFile {
                path: "BP/functions/a/test.mcfunction".into(),
                source: "".into(),
            },
            BedrockProjectFile {
                path: "BP/blocks/ore.json".into(),
                source: r#"{"minecraft:block":{"description":{"identifier":"demo:ore"}}}"#.into(),
            },
        ],
    );
    let docs = index.schema_context();
    let dynamic_values = catalog.values_for_schema_reference(
        "/data/bedrock/schema/general/commandValues.json#/definitions/functions",
        &docs,
    );
    assert!(dynamic_values.contains(&"a/test".to_owned()));
    let block_values = catalog.values_for_schema_reference(
        "/data/bedrock/schema/general/reference/identifiers.json#/definitions/block_identifiers",
        &docs,
    );
    assert!(block_values.contains(&"demo:ore".to_owned()));
}

#[test]
fn material_references_offer_vanilla_and_project_materials() {
    let catalog = catalog();
    let index = BedrockProjectIndex::build(
        BedrockProjectSettings::default(),
        vec![BedrockProjectFile {
            path: "RP/materials/ghost.material".into(),
            source: r#"{"materials":{"version":"1.0.0","ghost:entity_alphatest":{}}}"#.into(),
        }],
    );
    let reference = "/data/bedrock/schema/general/reference/material.json";
    let values = catalog.values_for_schema_reference(reference, &index.schema_context());
    assert!(values.contains(&"ghost".to_owned()));
    assert!(values.contains(&"entity_alphatest".to_owned()));
    assert!(!values.contains(&"version".to_owned()));
    assert!(!values.iter().any(|value| value.contains(':')));
    // Without the project, only vanilla's.
    let vanilla = catalog.values_for_schema_reference(reference, &BedrockSchemaContext::default());
    assert!(vanilla.contains(&"entity_alphatest".to_owned()));
    assert!(!vanilla.contains(&"ghost".to_owned()));
    // An entity may use vanilla's and the project's materials; a misspelled one is flagged.
    let schema = catalog
        .resolve_schema(
            "clientEntity",
            Some(&catalog.validation_context(index.schema_context())),
        )
        .unwrap();
    let entity = |material: &str| {
        json!({
            "format_version": "1.10.0",
            "minecraft:client_entity": {
                "description": {
                    "identifier": "demo:ghost",
                    "materials": { "default": material }
                }
            }
        })
    };
    for material in ["ghost", "entity_alphatest"] {
        let findings = schema.validate_value(&entity(material)).unwrap();
        assert!(findings.is_empty(), "{material}: {findings:?}");
    }
    let flags = |schema: &BedrockResolvedSchema<'_>, material: &str| {
        let findings = schema.validate_value(&entity(material)).unwrap();
        assert!(
            findings
                .iter()
                .any(|finding| format!("{finding:?}").contains("materials")),
            "{findings:?}"
        );
    };
    flags(&schema, "ghosst");
    // A project without materials of its own has only vanilla's to name.
    let bare = BedrockProjectIndex::build(BedrockProjectSettings::default(), Vec::new());
    let schema = catalog
        .resolve_schema(
            "clientEntity",
            Some(&catalog.validation_context(bare.schema_context())),
        )
        .unwrap();
    assert!(schema
        .validate_value(&entity("entity_alphatest"))
        .unwrap()
        .is_empty());
    flags(&schema, "entity_alphatst");
}

#[test]
fn schema_reference_lists_agree_with_the_materialized_values() {
    let catalog = catalog();
    let index = BedrockProjectIndex::build(
        BedrockProjectSettings {
            namespace: Some("demo".into()),
            target_version: Some("1.21.0".into()),
            ..Default::default()
        },
        vec![
            BedrockProjectFile {
                path: "BP/functions/a/test.mcfunction".into(),
                source: "scoreboard objectives add kills dummy\ntag @s add marked\n".into(),
            },
            BedrockProjectFile {
                path: "BP/blocks/ore.json".into(),
                source: r#"{"minecraft:block":{"description":{"identifier":"demo:ore"}}}"#.into(),
            },
            BedrockProjectFile {
                path: "BP/entities/cow.json".into(),
                source: r#"{"minecraft:entity":{"description":{"identifier":"demo:cow"},"components":{"minecraft:type_family":{"family":["herd"]}}}}"#.into(),
            },
        ],
    );
    // Every schema the bundled command catalog references.
    let references = [
        "bedrock/schema/general/reference/identifiers.json#/definitions/item_identifiers",
        "bedrock/schema/general/reference/identifiers.json#/definitions/camera_preset_identifiers",
        "bedrock/schema/general/reference/identifiers.json#/definitions/block_identifiers",
        "bedrock/schema/general/reference/identifiers.json#/definitions/entity_identifiers",
        "bedrock/schema/general/reference/identifiers.json#/definitions/template_pool_identifiers",
        "bedrock/schema/general/reference/identifiers.json#/definitions/jigsaw_structure_identifiers",
        "bedrock/schema/general/reference/identifiers.json#/definitions/prefixed_biome_identifiers",
        "bedrock/schema/general/reference/identifiers.json#/definitions/particle_identifiers",
        "bedrock/schema/general/reference/identifiers.json#/definitions/fog_identifiers",
        "bedrock/schema/general/reference/identifiers.json#/definitions/feature_rule_identifiers",
        "bedrock/schema/general/reference/identifiers.json#/definitions/feature_identifiers",
        "bedrock/schema/general/reference/identifiers.json#/definitions/biome_identifiers",
        "bedrock/schema/general/reference/identifiers.json#/definitions/aim_assist_preset_identifiers",
        "bedrock/schema/general/commandValues.json#/definitions/loot_table_paths",
        "bedrock/schema/general/commandValues.json#/definitions/functions",
        "bedrock/schema/general/commandValues.json#/definitions/structure_identifiers",
        "bedrock/schema/general/slotType.json",
        "bedrock/schema/general/easeType.json",
        "bedrock/schema/general/structure.json",
        "bedrock/schema/general/effectName.json",
        "bedrock/schema/general/vanilla/damageType.json",
        "bedrock/schema/general/tellraw.json",
        "bedrock/schema/general/reference/soundDefinition.json",
        "bedrock/schema/general/reference/material.json",
        "bedrock/schema/general/reference/clientAnimation.json",
        "bedrock/schema/general/reference/clientAnimationController.json",
        "bedrock/schema/general/reference/scoreboardObjective.json",
        "bedrock/schema/general/reference/entityTag.json",
        "bedrock/schema/general/reference/family.json",
        "bedrock/schema/general/gameDifficulty.json",
        "bedrock/schema/general/enchantName.json",
        "bedrock/schema/molang/embedded.json",
        "bedrock/schema/general/missing.json",
    ];
    let mut nonempty = 0;
    for context in [
        BedrockSchemaContext::default(),
        (*index.schema_context()).clone(),
    ] {
        for reference in references {
            let reference = format!("/data/{reference}");
            let expected = catalog.values_for_schema_reference(&reference, &context);
            let lists = catalog.schema_reference_values(&reference, &context);
            assert_eq!(lists.is_empty(), expected.is_empty(), "{reference}");
            let mut scanned = lists.iter().map(str::to_owned).collect::<Vec<_>>();
            scanned.sort();
            scanned.dedup();
            let mut sorted = expected.clone();
            sorted.sort();
            sorted.dedup();
            assert_eq!(scanned, sorted, "{reference}");
            for value in &expected {
                assert!(lists.contains(value), "{reference} lacks {value}");
            }
            assert!(!lists.contains("demo:never_defined"), "{reference}");
            assert!(!lists.contains(""), "{reference}");
            nonempty += usize::from(!expected.is_empty());
        }
    }
    assert!(nonempty > 30, "only {nonempty} references had values");
}

#[test]
fn block_schema_accepts_project_geometry_and_terrain_texture_identifiers() {
    let catalog = catalog();
    let index = BedrockProjectIndex::build(
            BedrockProjectSettings {
                target_version: Some("1.20.0".into()),
                ..Default::default()
            },
            vec![
                BedrockProjectFile {
                    path: "RP/models/entity/astro.json".into(),
                    source: r#"{"minecraft:geometry":[{"description":{"identifier":"geometry.astroexp_infusion_table"}}]}"#.into(),
                },
                BedrockProjectFile {
                    path: "RP/textures/terrain_texture.json".into(),
                    source: r#"{"texture_data":{"astroexp_infusion_table":{"textures":"textures/blocks/astroexp_infusion_table"}}}"#.into(),
                },
            ],
        );
    let instance = json!({
        "format_version": "1.20.0",
        "minecraft:block": {
            "description": { "identifier": "demo:astro" },
            "components": {
                "minecraft:geometry": "geometry.astroexp_infusion_table",
                "minecraft:material_instances": {
                    "*": {
                        "render_method": "opaque",
                        "texture": "astroexp_infusion_table"
                    }
                }
            }
        }
    });
    let findings = catalog
        .resolve_schema(
            "block",
            Some(&catalog.validation_context(index.schema_context())),
        )
        .and_then(|schema| schema.validate_value(&instance))
        .unwrap();
    assert!(findings.is_empty(), "{findings:?}");
}

#[test]
fn validator_cache_isolated_between_project_indexes() {
    let catalog = catalog();
    let settings = BedrockProjectSettings {
        target_version: Some("1.20.0".into()),
        ..Default::default()
    };
    let index_a = BedrockProjectIndex::build(
        settings.clone(),
        vec![BedrockProjectFile {
            path: "RP/models/entity/astro.json".into(),
            source:
                r#"{"minecraft:geometry":[{"description":{"identifier":"geometry.project_a"}}]}"#
                    .into(),
        }],
    );
    let index_b = BedrockProjectIndex::build(
        settings,
        vec![BedrockProjectFile {
            path: "RP/models/entity/astro.json".into(),
            source:
                r#"{"minecraft:geometry":[{"description":{"identifier":"geometry.project_b"}}]}"#
                    .into(),
        }],
    );
    let instance = json!({
        "format_version": "1.20.0",
        "minecraft:block": {
            "description": { "identifier": "demo:astro" },
            "components": {
                "minecraft:geometry": "geometry.project_a"
            }
        }
    });

    let findings_a = catalog
        .resolve_schema(
            "block",
            Some(&catalog.validation_context(index_a.schema_context())),
        )
        .and_then(|schema| schema.validate_value(&instance))
        .unwrap();
    assert!(findings_a.is_empty(), "{findings_a:?}");
    let findings_b = catalog
        .resolve_schema(
            "block",
            Some(&catalog.validation_context(index_b.schema_context())),
        )
        .and_then(|schema| schema.validate_value(&instance))
        .unwrap();
    assert!(
        !findings_b.is_empty(),
        "cache reused project A: {findings_b:?}"
    );
}

#[test]
fn context_resolves_bridge_generated_refs_for_values_and_properties() {
    let catalog = catalog();
    let index = BedrockProjectIndex::build(
            BedrockProjectSettings {
                namespace: Some("demo".into()),
                target_version: Some("1.21.120".into()),
                ..Default::default()
            },
            vec![
                BedrockProjectFile {
                    path: "BP/scripts/components.js".into(),
                    source: "blockComponentRegistry.registerCustomComponent('demo:activate', {});".into(),
                },
                BedrockProjectFile {
                    path: "RP/models/entity/astro.json".into(),
                    source: r#"{"minecraft:geometry":[{"description":{"identifier":"geometry.demo.astro"}}]}"#.into(),
                },
            ],
        );
    let context = catalog.validation_context(index.schema_context());

    let format_version = catalog
        .resolve_schema("animation", Some(&context))
        .and_then(|schema| {
            schema.value_metadata(
                &[JsonPathSegment::Property("format_version".into())],
                Some(&json!({ "format_version": "1.21.120" })),
            )
        })
        .unwrap();
    assert!(format_version
        .iter()
        .flat_map(|property| property.value_options.iter())
        .any(|option| option.value == "1.21.120"));

    let components = catalog
        .resolve_schema("block", Some(&context))
        .and_then(|schema| {
            schema.properties(
                &[
                    JsonPathSegment::Property("minecraft:block".into()),
                    JsonPathSegment::Property("components".into()),
                ],
                Some(&json!({ "minecraft:block": { "components": {} } })),
                false,
            )
        })
        .unwrap();
    assert!(components
        .iter()
        .any(|property| property.name == "demo:activate"));

    let geometry = catalog
        .resolve_schema("block", Some(&context))
        .and_then(|schema| {
            schema.value_metadata(
                &[
                    JsonPathSegment::Property("minecraft:block".into()),
                    JsonPathSegment::Property("components".into()),
                    JsonPathSegment::Property("minecraft:geometry".into()),
                ],
                Some(&json!({
                    "minecraft:block": { "components": { "minecraft:geometry": "" } }
                })),
            )
        })
        .unwrap();
    assert!(geometry
        .iter()
        .flat_map(|property| property.value_options.iter())
        .any(|option| option.value == "geometry.demo.astro"));
}

#[test]
fn block_components_validate_in_permutations_with_root_only_exceptions() {
    let catalog = catalog();
    let index = BedrockProjectIndex::build(
        BedrockProjectSettings {
            target_version: Some("1.26.60".into()),
            experimental_gameplay: BTreeMap::from([("upcomingCreatorFeatures".into(), true)]),
            ..Default::default()
        },
        Vec::new(),
    );
    let context = catalog.validation_context(index.schema_context());
    let document = |version: &str, components: Value, permuted: bool| {
        let mut body = json!({"description": {"identifier": "demo:audit"}});
        if permuted {
            body["permutations"] = json!([{"condition": "1", "components": components}]);
        } else {
            body["components"] = components;
        }
        json!({"format_version": version, "minecraft:block": body})
    };
    for permuted in [false, true] {
        let stable = document(
            "1.26.50",
            json!({"minecraft:collision_box": [{"origin": [0,0,0], "size": [16,16,16]}], "minecraft:instrument_sound": {"up": "note.harp"}, "minecraft:tags": ["demo:test"]}),
            permuted,
        );
        let findings = catalog.validate_value("block", &stable).unwrap();
        assert!(findings.is_empty(), "permuted={permuted}: {findings:?}");
        let preview = document(
            "1.26.60",
            json!({"minecraft:neighbor_change": {"neighbor_directions": ["north","up"]}, "minecraft:vibration_properties": {"dampen_vibrations": true}, "minecraft:enchantment_power_transmitter": true}),
            permuted,
        );
        let findings = catalog
            .resolve_schema("block", Some(&context))
            .and_then(|schema| schema.validate_value(&preview))
            .unwrap();
        assert!(findings.is_empty(), "permuted={permuted}: {findings:?}");
        assert!(!catalog
            .resolve_schema("block", Some(&context))
            .and_then(|schema| schema.validate_value(&document(
                "1.26.60",
                json!({"minecraft:neighbor_change": {"neighbor_directions": ["all", "north"]}}),
                permuted
            )))
            .unwrap()
            .is_empty());
    }
    let container = json!({"minecraft:block_entity": {"container": {"slot_count": 9}}});
    assert!(catalog
        .validate_value("block", &document("1.26.50", container.clone(), false))
        .unwrap()
        .is_empty());
    assert!(!catalog
        .validate_value("block", &document("1.26.50", container, true))
        .unwrap()
        .is_empty());
}

#[test]
fn unchanged_format_contracts_still_obey_new_engine_feature_boundaries() {
    let catalog = catalog();
    let context = |target: &str| {
        catalog.validation_context(
            BedrockProjectIndex::build(
                BedrockProjectSettings {
                    target_version: Some(target.into()),
                    ..Default::default()
                },
                Vec::new(),
            )
            .schema_context(),
        )
    };
    let dimension = json!({"format_version":"1.26.50","minecraft:dimension":{"description":{"identifier":"demo:sky"},"components":{"minecraft:generation":{"generator_type":"void"},"minecraft:clouds":{"height":128}}}});
    assert!(!catalog
        .resolve_schema("dimension", Some(&context("1.26.50")))
        .and_then(|schema| schema.validate_value(&dimension))
        .unwrap()
        .is_empty());
    let findings = catalog
        .resolve_schema("dimension", Some(&context("1.26.60")))
        .and_then(|schema| schema.validate_value(&dimension))
        .unwrap();
    assert!(findings.is_empty(), "{findings:?}");
    let location = [
        JsonPathSegment::Property("minecraft:dimension".into()),
        JsonPathSegment::Property("components".into()),
    ];
    for (version, hidden) in [("1.26.50", true), ("1.26.60", false)] {
        let properties = catalog
            .resolve_schema("dimension", Some(&context(version)))
            .and_then(|schema| schema.properties(&location, Some(&dimension), false))
            .unwrap();
        let clouds = properties
            .iter()
            .find(|property| property.name == "minecraft:clouds")
            .unwrap();
        assert_eq!(clouds.do_not_suggest, hidden);
        assert!(!clouds.deprecated);
    }
    let mut manifest = json!({"format_version":3,"header":{"name":"Audit","uuid":"12345678-1234-1234-1234-123456789012","version":"1.0.0"},"modules":[{"type":"data","uuid":"12345678-1234-1234-1234-123456789013","version":"1.0.0"}],"settings":[{"type":"multiselect","name":"demo:multi","text":"Multi","options":[{"name":"a","text":"A"},{"name":"b","text":"B"}],"defaults":["a"]}]});
    assert!(!catalog
        .resolve_schema("manifest", Some(&context("1.26.40")))
        .and_then(|schema| schema.validate_value(&manifest))
        .unwrap()
        .is_empty());
    assert!(catalog
        .resolve_schema("manifest", Some(&context("1.26.50")))
        .and_then(|schema| schema.validate_value(&manifest))
        .unwrap()
        .is_empty());
    manifest["settings"][0]["selection_text"] = json!("Choose");
    assert!(!catalog
        .resolve_schema("manifest", Some(&context("1.26.50")))
        .and_then(|schema| schema.validate_value(&manifest))
        .unwrap()
        .is_empty());
    assert!(catalog
        .resolve_schema("manifest", Some(&context("1.26.60")))
        .and_then(|schema| schema.validate_value(&manifest))
        .unwrap()
        .is_empty());
}

#[test]
fn new_file_definitions_classify_their_pack_paths_and_poi_documents() {
    let catalog = catalog();
    for (path, expected) in [
        ("BP/poi/blocks/armorer.json", "poiBlock"),
        ("BP/poi/tags/village.json", "poiTag"),
        ("BP/poi/blocks/custom/nested.jsonc", "poiBlock"),
        ("BP/sounds/sound_definitions.json", "serverSoundDefinition"),
        ("RP/sounds/sound_definitions.json", "soundDefinition"),
        ("RP/font/ascii.json", "fontLayout"),
        ("RP/cubemaps/test.json", "cubemapSettings"),
        ("BP/dimensions/custom.json", "dimension"),
        ("BP/shapes/custom.json", "voxelShape"),
        (
            "BP/item_catalog/crafting_item_catalog.json",
            "craftingItemCatalog",
        ),
    ] {
        assert_eq!(catalog.classify(path, "{}"), Some(expected), "{path}");
    }
    for path in [
        "RP/poi/blocks/test.json",
        "RP/poi/tags/test.json",
        "BP/font/ascii.json",
        "BP/cubemaps/test.json",
    ] {
        assert_eq!(catalog.classify(path, "{}"), None, "wrong pack: {path}");
    }
    let context = |enabled, version: &str| {
        catalog.validation_context(
            BedrockProjectIndex::build(
                BedrockProjectSettings {
                    target_version: Some(version.into()),
                    experimental_gameplay: BTreeMap::from([("pointsOfInterest".into(), enabled)]),
                    ..Default::default()
                },
                Vec::new(),
            )
            .schema_context(),
        )
    };
    // Reconstructed from the typed headers/fields of the official server's shipped POI archives.
    let block = json!({"format_version":"1.26.40","minecraft:poi_block":{"description":{"identifier":"minecraft:armorer"},"tickets":1,"usable_distance":1,"blocks":["minecraft:blast_furnace"],"tags":["minecraft:acquirable_job_site"]}});
    let tag = json!({"format_version":"1.26.40","minecraft:poi_tag":{"description":{"identifier":"minecraft:village"},"children":["minecraft:acquirable_job_site"],"parents":[]}});
    let active = context(true, "1.26.50");
    for (kind, document) in [("poiBlock", block), ("poiTag", tag)] {
        let findings = catalog
            .resolve_schema(kind, Some(&active))
            .and_then(|schema| schema.validate_value(&document))
            .unwrap();
        assert!(findings.is_empty(), "{kind}: {findings:?}");
        assert!(!catalog
            .resolve_schema(kind, Some(&context(false, "1.26.50")))
            .and_then(|schema| schema.validate_value(&document))
            .unwrap()
            .is_empty());
        assert!(!catalog
            .resolve_schema(kind, Some(&context(true, "1.26.40")))
            .and_then(|schema| schema.validate_value(&document))
            .unwrap()
            .is_empty());
    }
}

#[test]
fn poi_file_definitions_feed_lightning_and_schema_queries() {
    let index = BedrockProjectIndex::build(BedrockProjectSettings {
        target_version: Some("1.26.50".into()),
        experimental_gameplay: BTreeMap::from([("pointsOfInterest".into(), true)]),
        ..Default::default()
    }, vec![
        BedrockProjectFile { path:"BP/poi/blocks/custom.json".into(), source:r#"{"format_version":"1.26.40","minecraft:poi_block":{"description":{"identifier":"demo:custom"},"blocks":["minecraft:stone"]}}"#.into() },
        BedrockProjectFile { path:"BP/poi/tags/custom.json".into(), source:r#"{"format_version":"1.26.40","minecraft:poi_tag":{"description":{"identifier":"demo:tag"},"parents":["minecraft:village"]}}"#.into() },
    ]);
    let context = index.schema_context();
    for (kind, identifier) in [("poiBlock", "demo:custom"), ("poiTag", "demo:tag")] {
        let query = IndexQuery {
            kind: kind.into(),
            key: "identifier".into(),
            ..Default::default()
        };
        assert!(context
            .reference_values(&query)
            .contains(&identifier.to_owned()));
        assert!(!index
            .lightning_find(kind, "identifier", &[identifier.into()], false)
            .is_empty());
    }
}

#[test]
fn command_fragment_validators_are_isolated_in_both_call_orders() {
    for functions_first in [false, true] {
        let catalog = catalog();
        let index = BedrockProjectIndex::build(
            Default::default(),
            vec![
                BedrockProjectFile {
                    path: "BP/entities/example.json".into(),
                    source: json!({
                        "format_version":"1.26.50", "minecraft:entity": {
                            "description":{"identifier":"demo:example"}, "events":{"demo:tick":{}}
                        }
                    })
                    .to_string()
                    .into(),
                },
                BedrockProjectFile {
                    path: "BP/functions/test.mcfunction".into(),
                    source: String::new().into(),
                },
            ],
        );
        let context = catalog.validation_context(index.schema_context());
        let root = "/data/bedrock/schema/general/commandValues.json";
        let mut cases = vec![
            ("entity_events", json!("demo:tick")),
            ("functions", json!("test")),
        ];
        if functions_first {
            cases.reverse();
        }
        for (fragment, value) in cases {
            assert!(
                catalog
                    .resolve_schema(&format!("{root}#/definitions/{fragment}"), Some(&context))
                    .and_then(|schema| schema.validate_value(&value))
                    .unwrap()
                    .is_empty(),
                "{fragment}, functions_first={functions_first}"
            );
        }
        assert!(!catalog
            .resolve_schema(
                &format!("{root}#/definitions/entity_events"),
                Some(&context)
            )
            .and_then(|schema| schema.validate_value(&json!("missing")))
            .unwrap()
            .is_empty());
        assert!(catalog
            .resolve_schema(root, Some(&context))
            .and_then(|schema| schema.validate_value(&json!({})))
            .unwrap()
            .is_empty());
    }
}

#[test]
fn block_state_domains_are_cached_scoped_and_typed() {
    let catalog = catalog();
    let index = BedrockProjectIndex::build(Default::default(), vec![
        BedrockProjectFile {
            path: "BP/blocks/lamp.json".into(),
            source: json!({"minecraft:block":{"description":{
                "identifier":"demo:lamp",
                "states":{"demo:on":[true,false], "demo:facing":["north","east"], "demo:level":{"values":{"min":1,"max":3}}}
            }}}).to_string().into(),
        },
        BedrockProjectFile {
            path: "BP/blocks/legacy.json".into(),
            source: json!({"minecraft:block":{"description":{
                "identifier":"demo:legacy", "states":{"demo:both":[true]},
                "properties":{"demo:old":[0,1], "demo:both":[false]}
            }}}).to_string().into(),
        },
        BedrockProjectFile {
            path: "BP/blocks/empty.json".into(),
            source: json!({"minecraft:block":{"description":{"identifier":"demo:empty"}}}).to_string().into(),
        },
    ]);
    let data =
        index.lightning_cache_data_for("block", Some("BP/blocks/lamp.json"), Some("stateDomains"));
    let stored: Value = serde_json::from_str(&data["stateDomains"][0]).unwrap();
    assert_eq!(stored["demo:on"], json!([true, false]));
    let states = catalog.block_state_values("demo:lamp", &index.schema_context());
    assert_eq!(states["demo:level"], vec![json!(1), json!(2), json!(3)]);
    assert_eq!(states["demo:facing"], vec![json!("north"), json!("east")]);
    assert!(!states.contains_key("demo:old"));
    let legacy = catalog.block_state_values("demo:legacy", &index.schema_context());
    assert_eq!(legacy["demo:old"], vec![json!(0), json!(1)]);
    assert_eq!(legacy["demo:both"], vec![json!(true)]);
    assert!(catalog
        .block_state_values("demo:empty", &index.schema_context())
        .is_empty());
    assert!(catalog
        .block_state_values("demo:unknown", &index.schema_context())
        .is_empty());
    let vanilla = catalog.block_state_values("oak_log", &index.schema_context());
    assert_eq!(
        vanilla["pillar_axis"],
        vec![json!("y"), json!("x"), json!("z")]
    );
    assert!(!vanilla.contains_key("open_bit"));
}

#[test]
fn custom_block_domains_override_vanilla_even_for_another_engine_target() {
    let catalog = catalog();
    let index = BedrockProjectIndex::build(
        BedrockProjectSettings {
            target_version: Some("1.21.0".into()),
            ..Default::default()
        },
        vec![BedrockProjectFile {
            path: "BP/blocks/override.json".into(),
            source: json!({"minecraft:block":{"description":{
                "identifier":"minecraft:oak_log", "states":{"demo:on":[true,false]}
            }}})
            .to_string()
            .into(),
        }],
    );
    let domains = catalog
        .block_state_domains("oak_log", &index.schema_context())
        .unwrap();
    assert_eq!(domains.keys().cloned().collect::<Vec<_>>(), vec!["demo:on"]);
    assert_eq!(domains["demo:on"], vec![json!(true), json!(false)]);
}

#[test]
fn unsaved_document_projection_replaces_local_events_without_changing_project_facts() {
    let index = BedrockProjectIndex::build(
        Default::default(),
        vec![
            BedrockProjectFile {
                path: "BP/entities/one.json".into(),
                source: r#"{"minecraft:entity":{"events":{"old":{}}}}"#.into(),
            },
            BedrockProjectFile {
                path: "BP/entities/two.json".into(),
                source: r#"{"minecraft:entity":{"events":{"other":{}}}}"#.into(),
            },
        ],
    );
    let project = index.schema_context();
    let active = BedrockProjectFile {
        path: "BP/entities/one.json".into(),
        source: r#"{"minecraft:entity":{"events":{"unsaved":{}}}}"#.into(),
    };
    let overlay = index.schema_context_for_active(Some(&active), None);
    let local = IndexQuery {
        kind: "entity".into(),
        key: "event".into(),
        scope: QueryScope::Document,
        ..Default::default()
    };
    assert_eq!(overlay.reference_values(&local), vec!["unsaved"]);
    assert!(project.reference_values(&local).is_empty());
    let global = IndexQuery {
        scope: QueryScope::Project,
        ..local
    };
    assert_eq!(overlay.reference_values(&global), vec!["old", "other"]);
    assert_eq!(project.reference_values(&global), vec!["old", "other"]);
    assert_eq!(
        index.lightning_cache_data_for("entity", Some(&active.path), Some("event"))["event"],
        vec!["old"]
    );
}

#[test]
fn retained_catalog_projections_do_not_follow_replaced_index_owners() {
    use crate::ProjectIndexSession;
    use std::sync::Arc;
    fn file(path: &str, source: &str) -> BedrockProjectFile {
        BedrockProjectFile {
            path: path.into(),
            source: source.into(),
        }
    }
    let settings = |namespace: &str| BedrockProjectSettings {
        namespace: Some(namespace.into()),
        target_version: Some("1.20.20".into()),
        ..Default::default()
    };
    let mut owner = ProjectIndexSession::from_files(
        settings("old"),
        vec![
            file(
                "BP/entities/one.json",
                r#"{"minecraft:entity":{"description":{"identifier":"old:one"}}}"#,
            ),
            file(
                "BP/scripts/components.js",
                "blockComponentRegistry.registerCustomComponent('old:component', {});",
            ),
            file("old/resources/textures/old.png", ""),
        ],
        PackRoots {
            resource_pack: Some("old/resources".into()),
            ..Default::default()
        },
    );
    let old = owner.schema_context();
    let catalog = catalog();
    let old_validation = catalog.validation_context(Arc::clone(&old));
    let retained_textures = catalog
        .resolve_schema(
            "/data/bedrock/schema/general/reference/paths.json#/definitions/texture_paths",
            Some(&old_validation),
        )
        .unwrap();
    owner = ProjectIndexSession::from_files(
        settings("new"),
        vec![
            file(
                "BP/entities/one.json",
                r#"{"minecraft:entity":{"description":{"identifier":"new:one"}}}"#,
            ),
            file(
                "BP/scripts/components.js",
                "blockComponentRegistry.registerCustomComponent('new:component', {});",
            ),
            file("new/resources/textures/new.png", ""),
        ],
        PackRoots {
            resource_pack: Some("new/resources".into()),
            ..Default::default()
        },
    );
    let new = owner.schema_context();
    let new_validation = catalog.validation_context(Arc::clone(&new));
    let retained_values = retained_textures
        .value_completions(&[], None::<&serde_json::Value>, "textures/old", 16)
        .unwrap();
    assert!(retained_values
        .options
        .iter()
        .any(|value| value.value == json!("textures/old")));
    assert!(!retained_values
        .options
        .iter()
        .any(|value| value.value == json!("textures/new")));
    let query = IndexQuery {
        kind: "entity".into(),
        key: "identifier".into(),
        ..Default::default()
    };
    assert_eq!(old.reference_values(&query), vec!["old:one"]);
    assert_eq!(new.reference_values(&query), vec!["new:one"]);
    let texture_values = |context: &BedrockValidationContext, prefix: &str| {
        catalog
            .resolve_schema(
                "/data/bedrock/schema/general/reference/paths.json#/definitions/texture_paths",
                Some(context),
            )
            .and_then(|schema| {
                schema.value_completions(&[], None::<&serde_json::Value>, prefix, 16)
            })
            .unwrap()
            .options
            .into_iter()
            .map(|option| option.value)
            .collect::<Vec<_>>()
    };
    assert!(texture_values(&old_validation, "textures/old").contains(&json!("textures/old")));
    assert!(!texture_values(&old_validation, "textures/old").contains(&json!("textures/new")));
    assert!(texture_values(&new_validation, "textures/new").contains(&json!("textures/new")));
    assert!(!texture_values(&new_validation, "textures/new").contains(&json!("textures/old")));
    let block = json!({
        "format_version": "1.20.20",
        "minecraft:block": { "components": {}, "description": { "states": {} } }
    });
    let components = |context: &BedrockValidationContext| {
        catalog
            .resolve_schema("block", Some(context))
            .and_then(|schema| {
                schema.properties(
                    &[
                        JsonPathSegment::Property("minecraft:block".into()),
                        JsonPathSegment::Property("components".into()),
                    ],
                    Some(&block),
                    false,
                )
            })
            .unwrap()
            .into_iter()
            .map(|property| property.name)
            .collect::<Vec<_>>()
    };
    assert!(components(&old_validation).contains(&"old:component".into()));
    assert!(!components(&old_validation).contains(&"new:component".into()));
    assert!(components(&new_validation).contains(&"new:component".into()));
    let states = |context: &BedrockValidationContext| {
        catalog
            .resolve_schema("block", Some(context))
            .and_then(|schema| {
                schema.properties(
                    &[
                        JsonPathSegment::Property("minecraft:block".into()),
                        JsonPathSegment::Property("description".into()),
                        JsonPathSegment::Property("states".into()),
                    ],
                    Some(&block),
                    false,
                )
            })
            .unwrap()
            .into_iter()
            .map(|property| property.name)
            .collect::<Vec<_>>()
    };
    assert!(states(&old_validation).contains(&"old:".into()));
    assert!(states(&new_validation).contains(&"new:".into()));
    // Dropping the producer cannot revoke or retarget a retained projection.
    drop(owner);
    assert_eq!(old.reference_values(&query), vec!["old:one"]);
    assert!(components(&old_validation).contains(&"old:component".into()));
}

#[test]
fn reference_completions_include_feature_label_and_defining_path() {
    let catalog = catalog();
    assert_eq!(catalog.feature_label("item"), "Item");
    assert_eq!(catalog.feature_label("manifest"), "Manifest");
    assert_eq!(
        catalog.reference_source_label("item", "BP/items/new.json"),
        "Item · BP/items/new.json"
    );

    let index = BedrockProjectIndex::build(
        BedrockProjectSettings {
            namespace: Some("demo".into()),
            target_version: Some("1.21.0".into()),
            ..Default::default()
        },
        vec![
            BedrockProjectFile {
                path: "BP/items/new.json".into(),
                source: r#"{"format_version":"1.21.0","minecraft:item":{"description":{"identifier":"demo:sword"}}}"#.into(),
            },
            BedrockProjectFile {
                path: "BP/entities/cow.json".into(),
                source: r#"{"format_version":"1.21.0","minecraft:entity":{"description":{"identifier":"demo:cow"},"components":{}}}"#.into(),
            },
        ],
    );
    let context = catalog.validation_context(index.schema_context());
    let items = catalog
        .resolve_schema(
            "/data/bedrock/schema/general/reference/identifiers.json#/definitions/item_identifiers",
            Some(&context),
        )
        .and_then(|schema| {
            schema.value_completions(&[], None::<&serde_json::Value>, "demo:sword", 16)
        })
        .unwrap();
    let sword = items
        .options
        .iter()
        .find(|option| option.value == json!("demo:sword"))
        .expect("demo:sword completion");
    assert_eq!(
        sword.description.as_deref(),
        Some("Item · BP/items/new.json")
    );

    let docs = catalog
        .resolve_schema(
            "/data/bedrock/schema/general/reference/identifiers.json#/definitions/item_identifiers",
            Some(&context),
        )
        .and_then(|schema| {
            schema.completion_documentation(
                &[],
                None::<&serde_json::Value>,
                &BedrockCompletionTarget::Value("demo:sword".into()),
            )
        })
        .unwrap()
        .expect("value documentation");
    assert_eq!(docs.detail.as_deref(), Some("Item · BP/items/new.json"));
    assert_eq!(
        docs.documentation.as_deref(),
        Some("Item · BP/items/new.json")
    );

    assert_eq!(
        index
            .lightning
            .names("entity", "identifier")
            .paths("demo:cow")
            .collect::<Vec<_>>(),
        ["BP/entities/cow.json"]
    );
    assert_eq!(
        catalog.reference_source_label("entity", "BP/entities/cow.json"),
        "Behavior · BP/entities/cow.json"
    );
}

#[test]
fn family_reference_completions_use_membership_counts() {
    let catalog = catalog();
    let index = BedrockProjectIndex::build(
        BedrockProjectSettings {
            namespace: Some("demo".into()),
            target_version: Some("1.21.0".into()),
            ..Default::default()
        },
        vec![
            BedrockProjectFile {
                path: "BP/entities/cow.json".into(),
                source: r#"{"format_version":"1.21.0","minecraft:entity":{"description":{"identifier":"demo:cow"},"components":{"minecraft:type_family":{"family":["mob","cow"]}}}}"#.into(),
            },
            BedrockProjectFile {
                path: "BP/entities/pig.json".into(),
                source: r#"{"format_version":"1.21.0","minecraft:entity":{"description":{"identifier":"demo:pig"},"components":{"minecraft:type_family":{"family":["mob","pig"]}}}}"#.into(),
            },
        ],
    );
    let context = catalog.validation_context(index.schema_context());
    let families = catalog
        .resolve_schema(
            "/data/bedrock/schema/general/reference/family.json",
            Some(&context),
        )
        .and_then(|schema| schema.value_completions(&[], None::<&serde_json::Value>, "mob", 16))
        .unwrap();
    let mob = families
        .options
        .iter()
        .find(|option| option.value == json!("mob"))
        .expect("mob family completion");
    assert_eq!(mob.description.as_deref(), Some("Family · 2 behaviors"));
    assert_eq!(
        index
            .lightning
            .names("entity", "family")
            .paths("mob")
            .collect::<Vec<_>>(),
        ["BP/entities/cow.json", "BP/entities/pig.json"]
    );
}

fn completion_labels(completion: &BedrockValueCompletion) -> Vec<String> {
    completion
        .options
        .iter()
        .filter_map(|option| option.value.as_str().map(str::to_owned))
        .collect::<Vec<_>>()
}

const STONE: &str = r#"{
  "format_version": "1.21.0",
  "minecraft:block": {
    "description": { "identifier": "demo:stone" },
    "components": { "minecraft:display_name": "tile." }
  }
}"#;

fn display_name_labels(index: &BedrockProjectIndex, prefix: &str) -> Vec<String> {
    let catalog = catalog();
    let active = BedrockProjectFile {
        path: "BP/blocks/stone.json".into(),
        source: STONE.into(),
    };
    let parsed_document = salp_json::JsonDocument::parse_strict(STONE, None).unwrap();
    let parsed = parsed_document.root().unwrap();
    let context = catalog.validation_context(index.schema_context_for_active(Some(&active), None));
    let completion = catalog
        .resolve_schema("block", Some(&context))
        .and_then(|schema| {
            schema.value_completions(
                &[
                    JsonPathSegment::Property("minecraft:block".into()),
                    JsonPathSegment::Property("components".into()),
                    JsonPathSegment::Property("minecraft:display_name".into()),
                ],
                Some(parsed),
                prefix,
                32,
            )
        })
        .unwrap();
    completion_labels(&completion)
}

#[test]
fn display_name_completion_offers_resource_pack_language_keys() {
    let index = BedrockProjectIndex::build_with_roots(
        BedrockProjectSettings {
            namespace: Some("demo".into()),
            target_version: Some("1.21.0".into()),
            ..Default::default()
        },
        vec![
            BedrockProjectFile {
                path: "RP/texts/en_US.lang".into(),
                source: "tile.demo.name=Demo\nitem.demo.sword.name=Sword\n".into(),
            },
            BedrockProjectFile {
                path: "BP/texts/en_US.lang".into(),
                source: "pack.name=Behavior\n".into(),
            },
            BedrockProjectFile {
                path: "BP/blocks/stone.json".into(),
                source: STONE.into(),
            },
        ],
        PackRoots {
            behavior_pack: Some("BP".into()),
            resource_pack: Some("RP".into()),
            ..Default::default()
        },
    );
    let labels = display_name_labels(&index, "tile.");
    assert!(labels.contains(&"tile.demo.name".to_owned()), "{labels:?}");
    assert!(
        !labels.iter().any(|label| label == "pack.name"),
        "{labels:?}"
    );
}

#[test]
fn display_name_completion_does_not_use_behavior_pack_texts() {
    let index = BedrockProjectIndex::build_with_roots(
        BedrockProjectSettings {
            namespace: Some("demo".into()),
            target_version: Some("1.21.0".into()),
            ..Default::default()
        },
        vec![
            BedrockProjectFile {
                path: "BP/texts/en_US.lang".into(),
                source: "tile.demo.name=Demo\npack.name=Behavior\n".into(),
            },
            BedrockProjectFile {
                path: "BP/blocks/stone.json".into(),
                source: STONE.into(),
            },
        ],
        PackRoots {
            behavior_pack: Some("BP".into()),
            ..Default::default()
        },
    );
    let labels = display_name_labels(&index, "");
    // Gameplay loc strings come from the resource pack. BP texts only cover
    // that pack's manifest name/description.
    assert!(
        !labels
            .iter()
            .any(|label| label == "tile.demo.name" || label == "pack.name"),
        "{labels:?}"
    );
}

#[test]
fn interact_text_completion_offers_the_same_language_keys_as_display_names() {
    let catalog = catalog();
    let entity = r#"{
  "format_version": "1.21.80",
  "minecraft:entity": {
    "description": { "identifier": "demo:cow" },
    "components": {
      "minecraft:interact": { "interactions": { "interact_text": "item." } }
    }
  }
}"#;
    let index = BedrockProjectIndex::build_with_roots(
        BedrockProjectSettings {
            namespace: Some("demo".into()),
            target_version: Some("1.21.80".into()),
            ..Default::default()
        },
        vec![
            BedrockProjectFile {
                path: "RP/texts/en_US.lang".into(),
                source:
                    "tile.demo.name=Demo\nitem.demo.sword.name=Sword\naction.interact.feed=Feed\n"
                        .into(),
            },
            BedrockProjectFile {
                path: "BP/entities/cow.json".into(),
                source: entity.into(),
            },
        ],
        PackRoots {
            behavior_pack: Some("BP".into()),
            resource_pack: Some("RP".into()),
            ..Default::default()
        },
    );
    let active = BedrockProjectFile {
        path: "BP/entities/cow.json".into(),
        source: entity.into(),
    };
    let parsed_document = salp_json::JsonDocument::parse_strict(entity, None).unwrap();
    let parsed = parsed_document.root().unwrap();
    let context = catalog.validation_context(index.schema_context_for_active(Some(&active), None));
    let completion = catalog
        .resolve_schema("entity", Some(&context))
        .and_then(|schema| {
            schema.value_completions(
                &[
                    JsonPathSegment::Property("minecraft:entity".into()),
                    JsonPathSegment::Property("components".into()),
                    JsonPathSegment::Property("minecraft:interact".into()),
                    JsonPathSegment::Property("interactions".into()),
                    JsonPathSegment::Property("interact_text".into()),
                ],
                Some(parsed),
                "",
                128,
            )
        })
        .unwrap();
    let labels = completion_labels(&completion);
    assert!(
        labels.contains(&"item.demo.sword.name".to_owned()),
        "{labels:?}"
    );
    assert!(labels.contains(&"tile.demo.name".to_owned()), "{labels:?}");
    assert!(
        labels.contains(&"action.interact.feed".to_owned()),
        "{labels:?}"
    );
    assert!(
        labels.contains(&"action.interact.allay".to_owned()),
        "{labels:?}"
    );
}

#[test]
fn manifest_translation_completion_uses_the_texts_directory_beside_the_manifest() {
    let catalog = catalog();
    let manifest = |name: &str| {
        json!({
            "format_version": 2,
            "header": {
                "name": name,
                "description": "A demo pack",
                "uuid": "12345678-1234-1234-1234-123456789012",
                "version": [1, 0, 0]
            },
            "modules": [{
                "type": "data",
                "uuid": "12345678-1234-1234-1234-123456789013",
                "version": [1, 0, 0]
            }]
        })
    };
    let index = BedrockProjectIndex::build_with_roots(
        BedrockProjectSettings {
            namespace: Some("demo".into()),
            target_version: Some("1.21.0".into()),
            ..Default::default()
        },
        vec![
            BedrockProjectFile {
                path: "RP/texts/en_US.lang".into(),
                source: "tile.demo.name=Demo\n".into(),
            },
            BedrockProjectFile {
                path: "BP/texts/en_US.lang".into(),
                source: "pack.name=Behavior\n".into(),
            },
            BedrockProjectFile {
                path: "SP/texts/en_US.lang".into(),
                source: "skin.name=Skin\n".into(),
            },
            BedrockProjectFile {
                path: "BP/manifest.json".into(),
                source: "{}".into(),
            },
            BedrockProjectFile {
                path: "RP/manifest.json".into(),
                source: "{}".into(),
            },
        ],
        PackRoots {
            behavior_pack: Some("BP".into()),
            resource_pack: Some("RP".into()),
            skin_pack: Some("SP".into()),
            ..Default::default()
        },
    );
    let labels = |active_path: &str| {
        let active = BedrockProjectFile {
            path: active_path.into(),
            source: manifest("").to_string().into(),
        };
        let parsed = manifest("");
        let context =
            catalog.validation_context(index.schema_context_for_active(Some(&active), None));
        let completion = catalog
            .resolve_schema("manifest", Some(&context))
            .and_then(|schema| {
                schema.value_completions(
                    &[
                        JsonPathSegment::Property("header".into()),
                        JsonPathSegment::Property("name".into()),
                    ],
                    Some(&parsed),
                    "",
                    32,
                )
            })
            .unwrap();
        completion_labels(&completion)
    };
    let behavior = labels("/salp/workspace/demo/BP/manifest.json");
    assert!(behavior.contains(&"pack.name".to_owned()), "{behavior:?}");
    assert!(
        !behavior.iter().any(|label| label == "tile.demo.name"),
        "{behavior:?}"
    );
    assert!(
        !behavior.iter().any(|label| label == "skin.name"),
        "{behavior:?}"
    );
    let resource = labels("RP/manifest.json");
    assert!(
        resource.contains(&"tile.demo.name".to_owned()),
        "{resource:?}"
    );
    assert!(
        !resource.iter().any(|label| label == "pack.name"),
        "{resource:?}"
    );
    let literal = manifest("Hello there");
    let context = catalog.validation_context(index.schema_context());
    let findings = catalog
        .resolve_schema("manifest", Some(&context))
        .and_then(|schema| schema.validate_value(&literal))
        .unwrap();
    assert!(findings.is_empty(), "{findings:?}");
}

#[test]
fn removed_components_are_not_suggested() {
    let catalog = catalog();
    let components = |format_version: &str| {
        let entity = json!({
            "format_version": format_version,
            "minecraft:entity": {
                "description": {"identifier": "demo:entity"},
                "components": {},
            },
        });
        let context = BedrockProjectIndex::default().schema_context_for_active(
            Some(&BedrockProjectFile {
                path: "BP/entities/entity.json".into(),
                source: entity.to_string().into(),
            }),
            None,
        );
        catalog
            .resolve_schema("entity", Some(&catalog.validation_context(context)))
            .and_then(|schema| {
                schema.properties(
                    &[
                        JsonPathSegment::Property("minecraft:entity".into()),
                        JsonPathSegment::Property("components".into()),
                    ],
                    Some(&entity),
                    false,
                )
            })
            .unwrap()
    };
    // Its schema has one alternative for the versions that have it, and one
    // that is not to be suggested for those that don't.
    for (version, removed) in [("1.21.100", false), ("1.21.110", true)] {
        let components = components(version);
        let dash = components
            .iter()
            .find(|property| property.name == "minecraft:dash")
            .unwrap();
        assert_eq!(dash.do_not_suggest, removed, "{version}: {dash:?}");
        assert_eq!(dash.deprecated, removed, "{version}: {dash:?}");
    }
}

#[test]
fn manifest_dependencies_accept_every_pack_of_the_project_and_no_other() {
    let catalog = catalog();
    let [behavior, resource, unknown] =
        ["a", "b", "c"].map(|digit| "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa".replace('a', digit));
    let manifest = |format: u32, uuid: &str, module: &str, dependency: &str, described: bool| {
        let version = if format == 2 {
            json!([1, 0, 0])
        } else {
            json!("1.0.0")
        };
        let mut manifest = json!({
            "format_version": format,
            "header": {
                "name": "Pack",
                "description": "Demo",
                "uuid": uuid,
                "version": version,
                "min_engine_version": if format == 2 { json!([1, 21, 0]) } else { json!("1.21.0") },
            },
            "modules": [{
                "type": module,
                "uuid": "dddddddd-dddd-4ddd-8ddd-dddddddddddd",
                "version": version,
            }],
            "dependencies": [{ "uuid": dependency, "version": version }],
        });
        if !described {
            let header = manifest["header"].as_object_mut().unwrap();
            header.remove("description");
        }
        manifest
    };
    let file = |path: &str, manifest: &Value| BedrockProjectFile {
        path: path.into(),
        source: manifest.to_string().into(),
    };
    let index = BedrockProjectIndex::build_with_roots(
        BedrockProjectSettings::default(),
        vec![
            file(
                "BP/manifest.json",
                &manifest(2, &behavior, "data", &resource, true),
            ),
            file(
                "RP/manifest.json",
                &manifest(2, &resource, "resources", &behavior, true),
            ),
        ],
        PackRoots {
            behavior_pack: Some("BP".into()),
            resource_pack: Some("RP".into()),
            ..Default::default()
        },
    );
    let findings = |manifest: &Value| {
        let active = file("RP/manifest.json", manifest);
        let context =
            catalog.validation_context(index.schema_context_for_active(Some(&active), None));
        catalog
            .resolve_schema("manifest", Some(&context))
            .and_then(|schema| schema.validate_value(manifest))
            .unwrap()
    };
    for format in [2, 3] {
        for known in [&behavior, &resource] {
            let found = findings(&manifest(format, &resource, "resources", known, true));
            assert!(found.is_empty(), "{format} {known}: {found:?}");
        }
        let found = findings(&manifest(format, &resource, "resources", &unknown, true));
        assert!(!found.is_empty(), "{format}: an unknown pack is reported");
    }
    let found = findings(&manifest(2, &resource, "resources", &behavior, false));
    assert!(!found.is_empty(), "format 2 needs a description");
    let mut skins = manifest(2, &resource, "skin_pack", &behavior, false);
    skins["format_version"] = json!(1);
    skins.as_object_mut().unwrap().remove("dependencies");
    let found = findings(&skins);
    assert!(found.is_empty(), "format 1 needs none: {found:?}");
}

#[test]
fn manifest_dependency_uuid_completion_uses_resource_pack_manifests() {
    let catalog = catalog();
    let behavior_uuid = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    let resource_uuid = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
    let other_behavior_uuid = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
    let pack_manifest = |uuid: &str, module: &str| {
        json!({
            "format_version": 2,
            "header": {
                "name": "Pack",
                "description": "Demo",
                "uuid": uuid,
                "version": [1, 0, 0]
            },
            "modules": [{
                "type": module,
                "uuid": "dddddddd-dddd-4ddd-8ddd-dddddddddddd",
                "version": [1, 0, 0]
            }],
            "dependencies": [{
                "uuid": "",
                "version": [1, 0, 0]
            }]
        })
    };
    let index = BedrockProjectIndex::build_with_roots(
        BedrockProjectSettings {
            namespace: Some("demo".into()),
            target_version: Some("1.21.0".into()),
            ..Default::default()
        },
        vec![
            BedrockProjectFile {
                path: "BP/manifest.json".into(),
                source: pack_manifest(behavior_uuid, "data").to_string().into(),
            },
            BedrockProjectFile {
                path: "BP/other/manifest.json".into(),
                source: pack_manifest(other_behavior_uuid, "data")
                    .to_string()
                    .into(),
            },
            BedrockProjectFile {
                path: "RP/manifest.json".into(),
                source: pack_manifest(resource_uuid, "resources").to_string().into(),
            },
        ],
        PackRoots {
            behavior_pack: Some("BP".into()),
            resource_pack: Some("RP".into()),
            ..Default::default()
        },
    );
    let active = BedrockProjectFile {
        path: "BP/manifest.json".into(),
        source: pack_manifest(behavior_uuid, "data").to_string().into(),
    };
    let parsed = pack_manifest(behavior_uuid, "data");
    let context = catalog.validation_context(index.schema_context_for_active(Some(&active), None));
    let completion = catalog
        .resolve_schema("manifest", Some(&context))
        .and_then(|schema| {
            schema.value_completions(
                &[
                    JsonPathSegment::Property("dependencies".into()),
                    JsonPathSegment::ArrayIndex(0),
                    JsonPathSegment::Property("uuid".into()),
                ],
                Some(&parsed),
                "",
                32,
            )
        })
        .unwrap();
    let labels = completion_labels(&completion);
    assert!(
        labels.contains(&resource_uuid.to_owned()),
        "expected resource pack uuid, got {labels:?}"
    );
    assert!(
        !labels.iter().any(|label| label == behavior_uuid),
        "behavior pack must not suggest its own uuid: {labels:?}"
    );
    assert!(
        !labels.iter().any(|label| label == other_behavior_uuid),
        "behavior pack must not suggest other behavior uuids: {labels:?}"
    );
}

#[test]
fn material_files_accept_their_version_and_check_their_materials() {
    let catalog = catalog();
    let schema = catalog.resolve_schema("material", None).unwrap();
    let file = |material: Value| json!({"materials": {"version": "1.0.0", "ghost:entity_alphatest": material}});
    let findings = schema
        .validate_value(&file(
            json!({"+states": ["DisableCulling"], "depthFunc": "Always"}),
        ))
        .unwrap();
    assert!(findings.is_empty(), "{findings:?}");
    let findings = schema.validate_value(&file(json!("solid"))).unwrap();
    assert_eq!(findings.len(), 1, "{findings:?}");
}

#[test]
fn material_files_accept_what_the_docs_use() {
    let catalog = catalog();
    let schema = catalog.resolve_schema("material", None).unwrap();
    // Ignored keys and defines only warn.
    let errors = |file: &Value| {
        let mut findings = schema.validate_value(file).unwrap();
        findings.retain(|finding| finding.severity == salp_json::Severity::Error);
        findings
    };
    let accepted = json!({
        "defines": ["BLUR_STEPS 12"], "+defines": ["USE_EMISSIVE"], "-defines": ["ALPHA_TEST"],
        "states": ["DisableDepthTest"], "+states": ["DisableRGBWrite"], "-states": ["Blending"],
        "samplerStates": [{"samplerIndex": 0, "textureFilter": "Point"}],
        "-samplerStates": [{"samplerIndex": 0}],
        "variants": [{"fog.underwater": {"+defines": ["FOG"]}}],
        "+variants": [{"skinning": {"vertexFields": [{"field": "Position"}]}}],
        "isAnimatedTexture": 1, "depthBiasOGL": 1.5, "geometryShader": "shaders/x.geometry",
        "blendSrc": "SourceAlpha", "blendDst": "One",
    });
    // Vanilla's sky.material has neither the wrapper nor a version.
    for file in [
        json!({"materials": {"version": "1.0.0", "ghost:entity": accepted}}),
        json!({"ghost:entity": accepted}),
    ] {
        let findings = errors(&file);
        assert!(findings.is_empty(), "{findings:?}");
    }
    for rejected in [
        json!({"states": ["DisableCuling"]}),
        json!({"-states": ["DisableCuling"]}),
        json!({"defines": 3}),
        json!({"blendDst": "Nope"}),
        json!({"variants": [{"lit": {"+states": ["Nope"]}}]}),
    ] {
        for file in [
            json!({"materials": {"version": "1.0.0", "ghost:entity": rejected}}),
            json!({"ghost:entity": rejected}),
        ] {
            let findings = schema.validate_value(&file).unwrap();
            assert_eq!(findings.len(), 1, "{file}: {findings:?}");
        }
    }
}

#[test]
fn material_files_warn_about_what_minecraft_ignores() {
    let catalog = catalog();
    let schema = catalog.resolve_schema("material", None).unwrap();
    let findings = |file: Value| {
        schema
            .validate_value(&file)
            .unwrap()
            .into_iter()
            .map(|finding| {
                let warns = finding.severity == salp_json::Severity::Warning;
                (warns, finding.instance_path, finding.message)
            })
            .collect::<Vec<_>>()
    };
    let ignored = "Current versions of Minecraft ignore this.";
    let mut found = findings(json!({"materials": {"version": "1.0.0", "own:entity": {
        "msaaSupport": "Both",
        "primitiveMode": "Line",
        "+defines": ["ENABLE_FOG", "Blending", "MY_OPTION", "USE_EMISSIVE"],
        "frontFace": {"depthStencilFaceName": "x"},
        "variants": [{"skinning": {"vertexFields": []}}],
    }}}));
    found.sort();
    let at = |path: &str| format!("/materials/own:entity/{path}");
    assert_eq!(
        found,
        [
            (true, at("+defines/0"), ignored.to_owned()),
            (
                true,
                at("+defines/1"),
                "This is a state, not a define. List it in `+states`.".to_owned()
            ),
            (
                true,
                at("frontFace/depthStencilFaceName"),
                ignored.to_owned()
            ),
            (true, at("msaaSupport"), ignored.to_owned()),
            (true, at("primitiveMode"), ignored.to_owned()),
            (
                true,
                at("variants/0/skinning/vertexFields"),
                ignored.to_owned()
            ),
        ]
    );
    for name in ["demo:glow:entity", ":entity", "glow:", ""] {
        let found = findings(json!({"materials": {"version": "1.0.0", name: {}}}));
        assert!(matches!(found[..], [(false, ..)]), "{name}: {found:?}");
    }
    let found = findings(json!({"materials": {"own:entity": {}}}));
    assert!(matches!(found[..], [(false, ..)]), "no version: {found:?}");
    // Misspelled keys, wrapped in `materials` or not.
    let misspelled = json!({"version": "1.0.0", "own:entity": {
        "+definez": [], "variants": [{"skinning": {"blendDstt": "One"}}],
    }});
    for file in [misspelled.clone(), json!({"materials": misspelled})] {
        let found = findings(file);
        assert!(
            matches!(&found[..], [(true, _, a), (true, _, b)]
                if a.contains("`+defines`") && b.contains("`blendDst`")),
            "{found:?}"
        );
    }
    // Completion offers what works, not what is only accepted.
    let offered = catalog.values_for_schema_reference(
        "bedrock/schema/material/main.json#/definitions/library/defines/items",
        &BedrockSchemaContext::default(),
    );
    assert!(offered.contains(&"USE_EMISSIVE".to_owned()), "{offered:?}");
}

#[test]
fn particles_use_project_materials_and_flag_unknown_ones() {
    let catalog = catalog();
    let index = BedrockProjectIndex::build(
        BedrockProjectSettings::default(),
        vec![BedrockProjectFile {
            path: "RP/materials/spark.material".into(),
            source: r#"{"spark:particles_blend":{}}"#.into(),
        }],
    );
    let schema = catalog
        .resolve_schema(
            "particle",
            Some(&catalog.validation_context(index.schema_context())),
        )
        .unwrap();
    let flagged = |material: &str| {
        let findings = schema
            .validate_value(&json!({
                "format_version": "1.10.0",
                "particle_effect": {
                    "description": {
                        "identifier": "demo:spark",
                        "basic_render_parameters": {
                            "material": material, "texture": "textures/particle/particles"
                        }
                    },
                    "components": {}
                }
            }))
            .unwrap();
        !findings.is_empty()
    };
    assert!(!flagged("spark") && !flagged("particles_alpha"));
    assert!(flagged("sparkk"));
}

/// The editor's schema of `config.json` accepts what a build accepts, and names
/// the same settings.
#[test]
fn the_config_schema_agrees_with_the_config_parser() {
    let catalog = catalog();
    let kind = catalog.classify("config.json", "{}").unwrap();
    let schema = catalog.resolve_schema(kind, None).unwrap();
    let every_list = salp_project_config::DECLARED_NAMES
        .iter()
        .map(|list| (*list, ["a"]))
        .collect::<BTreeMap<_, _>>();
    let every_list = json!({"check": {"definedElsewhere": every_list}}).to_string();
    let accepted = [
        "{}",
        &every_list,
        r#"{"build":{"loaders":["json","mine",{"name":"script","options":{"bundle":false}},{"name":"gem","include":["**/*.gem"]}],
            "finalizers":[{"name":"packContents","packs":["behaviorPack"]}],"packFolder":"[pack]","dash":false}}"#,
        r#"{"check":{"rules":{"std/doctor/*":"off","a/b":["error",{"max":2}]},
            "definedElsewhere":{"tags":["a"]},"usedElsewhere":["RP/textures/ui/**"]},"format":{"indent":"tab"}}"#,
        r#"{"profiles":{"dev":{"target":["minecraft",{"behaviorPack":"x"}],"strict":true},
            "beta":{"extends":"release","channel":"beta","label":"","export":[{"format":"mcpack","fileName":"a"}],
            "server":{"edition":"preview","version":"1.21.0.1"}}}}"#,
        r#"{"profiles":{"store":{"extends":"dev","channel":false,"export":[{"channel":false},{"channel":"rp"}]}}}"#,
    ];
    let rejected = [
        r#"{"ruless":{}}"#,
        r#"{"build":{"loader":[]}}"#,
        r#"{"build":{"loaders":["passthrough"]}}"#,
        r#"{"build":{"loaders":[{"name":"passthrough"}]}}"#,
        r#"{"build":{"loaders":[{"include":["**/*.gem"]}]}}"#,
        r#"{"build":{"loaders":[1]}}"#,
        r#"{"check":{"definedElsewhere":{"tag":["a"]}}}"#,
        r#"{"format":{"indent":17}}"#,
        r#"{"profiles":{"dev":{"brand":"x"}}}"#,
        r#"{"profiles":{"mine":{"server":{"channel":"stable"}}}}"#,
        r#"{"profiles":{"mine":{"channel":true}}}"#,
        r#"{"profiles":{"mine":{"export":{"channel":true}}}}"#,
    ];
    for (salp, accepts) in accepted
        .map(|salp| (salp, true))
        .into_iter()
        .chain(rejected.map(|salp| (salp, false)))
    {
        let source = format!(r#"{{"name":"demo","packs":{{"behaviorPack":"BP"}},"salp":{salp}}}"#);
        let parsed = salp_project_config::parse_project_config(&source);
        assert_eq!(parsed.is_ok(), accepts, "{salp}: {parsed:?}");
        let issues = schema
            .validate_value(&serde_json::from_str(&source).unwrap())
            .unwrap();
        assert_eq!(issues.is_empty(), accepts, "{salp}: {issues:?}");
    }
    for (authors, accepts) in [
        (r#"["Ada",{"name":"Ben","logo":"ben.png"}]"#, true),
        (r#"["", " ", {"name":""}]"#, true),
        ("[1]", false),
        ("[null]", false),
        ("[{}]", false),
        (r#""Ada""#, false),
    ] {
        // bridge. also writes `author`.
        let source =
            format!(r#"{{"name":"demo","packs":{{}},"author":[null],"authors":{authors}}}"#);
        let parsed = salp_project_config::parse_project_config(&source);
        assert_eq!(parsed.is_ok(), accepts, "{authors}: {parsed:?}");
        let issues = schema
            .validate_value(&serde_json::from_str(&source).unwrap())
            .unwrap();
        assert_eq!(issues.is_empty(), accepts, "{authors}: {issues:?}");
    }
    // Salp reads nothing from `author`, so a name there is a mistake.
    let misplaced = json!({"name": "demo", "packs": {}, "author": ["Ada"]});
    let issues = schema.validate_value(&misplaced).unwrap();
    assert_eq!(issues.len(), 1, "{issues:?}");
    assert_eq!(issues[0].code, "deprecated");
    // Other tools write `null` for fields of the shared standard they leave unset.
    let unset = r#"{"name":"demo","packs":{},"description":null,"type":null,"namespace":null,"targetVersion":null,
        "experimentalGameplay":null,"worlds":null,"compiler":null,"authors":[{"name":"A","logo":null}]}"#;
    salp_project_config::parse_project_config(unset).unwrap();
    let issues = schema.validate_value(&serde_json::from_str(unset).unwrap());
    assert!(issues.unwrap().is_empty());
}

/// The animations a controller may play are those of the entities that run it,
/// which its place in the file says.
#[test]
fn a_value_offers_the_names_that_fit_its_place() {
    let catalog = catalog();
    let client = |name: &str, animation: &str| {
        BedrockProjectFile {
        path: format!("RP/entity/{name}.json"),
        source: format!(
            r#"{{"format_version":"1.10.0","minecraft:client_entity":{{"description":{{"identifier":"demo:{name}","animations":{{"{animation}":"animation.{name}","control":"controller.animation.{name}"}}}}}}}}"#
        )
        .into(),
    }
    };
    let index = BedrockProjectIndex::build(
        Default::default(),
        vec![client("goblin", "stomp"), client("dragon", "fly")],
    );
    let context = catalog.validation_context(index.schema_context());
    let schema = catalog
        .resolve_schema("clientAnimationController", Some(&context))
        .unwrap();
    let states = || json!({"states": {"default": {"animations": ["x"]}}});
    let instance = json!({
        "format_version": "1.10.0",
        "animation_controllers": {
            "controller.animation.goblin": states(),
            "controller.animation.dragon": states(),
        }
    });
    let offered = |name: &str| {
        let controller = format!("controller.animation.{name}");
        let mut path: Vec<_> = [
            "animation_controllers",
            &controller,
            "states",
            "default",
            "animations",
        ]
        .map(|name| JsonPathSegment::Property(name.into()))
        .into();
        path.push(JsonPathSegment::ArrayIndex(0));
        let found = schema.value_metadata(&path, Some(&instance)).unwrap();
        let mut values: Vec<_> = found
            .into_iter()
            .flat_map(|property| property.value_options)
            .filter_map(|option| option.value.as_str().map(str::to_owned))
            .collect();
        values.sort();
        values.dedup();
        values
    };
    for _ in 0..2 {
        assert_eq!(offered("goblin"), ["control", "stomp"]);
        assert_eq!(offered("dragon"), ["control", "fly"]);
    }
}

/// Run this test in a process without installed data; only the child receives the bundle path.
#[cfg(not(target_arch = "wasm32"))]
pub(crate) fn missing_bundle_child() -> Option<std::path::PathBuf> {
    const RETRY: &str = "SALP_TEST_RETRY_BUNDLE";
    if let Some(path) = std::env::var_os(RETRY) {
        return Some(path.into());
    }
    let bundle = std::env::var_os("SALP_BEDROCK_DATA")
        .map(std::path::PathBuf::from)
        .unwrap_or_else(|| {
            salp_bedrock_data::checkout::default_bundle_directory()
                .join(salp_bedrock_data::BEDROCK_BUNDLE_NAME)
        });
    let status = std::process::Command::new(std::env::current_exe().unwrap())
        .args(["--exact", std::thread::current().name().unwrap()])
        .env(RETRY, bundle.canonicalize().unwrap())
        .env(
            "SALP_BEDROCK_DATA",
            std::env::temp_dir().join(format!("missing-salp-data-{}", std::process::id())),
        )
        .status()
        .unwrap();
    assert!(status.success());
    None
}
