use super::{
    tests::{invalid, valid},
    BedrockCatalog,
};
use serde_json::{json, Value};

#[test]
fn fog_media_coefficients_accept_rgb_vectors_and_hex_colors() {
    let catalog = BedrockCatalog::bundled().unwrap();
    let document = |color: Value| {
        json!({"format_version":"1.19.0","minecraft:fog_settings":{
            "description":{"identifier":"example:fog"},"volumetric":{"media_coefficients":{
                "air":{"scattering":color,"absorption":[0,0,0]}
            }}
        }})
    };
    for color in [json!([0.06, 0.06, 0.06]), json!("#123456")] {
        valid(&catalog, "fog", &document(color));
    }
    for color in [json!([0, 0]), json!([-1, 0, 0]), json!([false, 0, 0])] {
        invalid(&catalog, "fog", &document(color));
    }
}

#[test]
fn interactive_sound_variants_and_inherited_sound_groups_stay_typed() {
    let catalog = BedrockCatalog::bundled().unwrap();
    let document = json!({"block_sounds":{"example":{"base":"stone","events":{}}},
        "entity_sounds":{"entities":{"cat":{"__molang_version":13,"events":{}}}},
        "individual_event_sounds":{"events":{"example":{"sound":"","attenuation_distance":12}}},
        "interactive_sounds":{"entity_sounds":{
            "defaults":{"events":{"fall":{"default":{"sound":"","volume":1}}}},
            "entities":{"donkey":{"events":{"step":{"default":"","wood":""}}}}
        }}
    });
    valid(&catalog, "clientSound", &document);
    invalid(
        &catalog,
        "clientSound",
        &json!({"block_sounds":{"example":{"base":false}}}),
    );
    invalid(
        &catalog,
        "clientSound",
        &json!({"entity_sounds":{"entities":{"cat":{"__molang_version":"13"}}}}),
    );
    valid(
        &catalog,
        "clientSound",
        &json!({"block_sounds":{"example":{"events":{"fall":{"sound":"","sounds":""}}}}}),
    );
    invalid(
        &catalog,
        "clientSound",
        &json!({"block_sounds":{"example":{"events":{"fall":{"sound":"","sounds":1}}}}}),
    );
}

#[test]
fn builtin_client_descriptions_can_omit_explicit_render_resources() {
    let catalog = BedrockCatalog::bundled().unwrap();
    for version in ["1.8.0", "1.10.0", "1.19.10", "1.26.10", "1.26.30"] {
        let document = |description: Value| json!({"format_version":version,"minecraft:client_entity":{"description":description}});
        valid(
            &catalog,
            "clientEntity",
            &document(json!({"identifier":"minecraft:bed","min_engine_version":"1.2.6"})),
        );
        valid(
            &catalog,
            "clientEntity",
            &document(json!({"identifier":"example:entity",
                "animation_controllers":[], "held_item_ignores_lighting":true,
                "scripts":{"scaleX":"variable.x","scaley":"variable.y"}
            })),
        );
        invalid(
            &catalog,
            "clientEntity",
            &document(json!({"identifier":"example:entity","materials":false})),
        );
        invalid(
            &catalog,
            "clientEntity",
            &document(json!({"identifier":"example:entity","min_engine_version":"not a version"})),
        );
        invalid(
            &catalog,
            "clientEntity",
            &document(json!({"identifier":"example:entity","held_item_ignores_lighting":[]})),
        );
    }
}

#[test]
fn client_entity_min_engine_version_stays_within_the_target() {
    let catalog = BedrockCatalog::bundled().unwrap();
    let context = crate::BedrockSchemaContext::new(
        crate::BedrockProjectSettings {
            target_version: Some("1.20.0".into()),
            ..Default::default()
        },
        Default::default(),
        Default::default(),
        None,
        Default::default(),
    );
    let context = catalog.validation_context(std::sync::Arc::new(context));
    let schema = catalog
        .resolve_schema("clientEntity", Some(&context))
        .unwrap();
    for (version, accepted) in [
        ("1.2.6", true),
        ("1.8.0", true),
        ("1.20.0", true),
        ("1.21.0", false),
        ("9.99.0", false),
    ] {
        let document = json!({"format_version":"1.10.0","minecraft:client_entity":{
            "description":{"identifier":"example:entity","min_engine_version":version}
        }});
        let findings = schema.validate_value(&document).unwrap();
        assert_eq!(findings.is_empty(), accepted, "{version}: {findings:?}");
    }
}

#[test]
fn modern_geometry_identifiers_keep_the_geometry_prefix() {
    let catalog = BedrockCatalog::bundled().unwrap();
    let document = |identifier: &str| {
        json!({"format_version":"1.12.0","minecraft:geometry":[{
            "description":{"identifier":identifier,"texture_width":16,"texture_height":16},"bones":[]
        }]})
    };
    for name in [
        "geometry.example",
        "minecraft:geometry.shelf_mushroom_large",
    ] {
        valid(&catalog, "geometry", &document(name));
    }
    for name in ["shelf_mushroom_large", "example:shape", "not an identifier"] {
        invalid(&catalog, "geometry", &document(name));
    }
}

#[test]
fn vanilla_ui_additions_preserve_types_and_unknown_property_checks() {
    let catalog = BedrockCatalog::bundled().unwrap();
    let document = |root: Value| json!({"namespace":"example","root":root});
    valid(
        &catalog,
        "ui",
        &document(json!({"renderer":"qr_code_renderer",
            "color_corrected":true, "rotation_x":30, "text_labels":["one"],
            "property_bag_for_children":{"#section_name":"value"},
            "property_bag":{"drop_shadow":true,"is_storage_bar":true,"skin_pack_collection_name":"example"}
        })),
    );
    valid(
        &catalog,
        "ui",
        &document(json!({
            "anim_type":"aseprite_flip_book",
            "alpha":"#alpha", "ignored":"(not $education_edition) or $creator_build",
            "grid_dimension_binding":"#bundle_tooltip_grid_dimensions",
            "state_controls":[{"control_name":"default_state"}],
            "variables":[{"$title_text":"example"}],
            "factory":{"name":"example", "$factory_args|default":[]},
            "button_mappings":[{"from_button_id":"button.test", "to_button_id":"button.other", "scope":"global", "input_mode_condition":"gamepad"}],
            "bindings":[{"binding_name_override":"visible"}]
        })),
    );
    for kind in [
        "collection_panel",
        "tooltip_trigger",
        "grid_page_indicator",
        "image_cycler",
        "label_cycler",
    ] {
        valid(&catalog, "ui", &document(json!({"type":kind})));
    }
    for root in [
        json!({"color_corrected":[]}),
        json!({"text_labels":[false]}),
        json!({"property_bag":{"typo":true}}),
        json!({"renderer":"qr_cod_renderer"}),
        json!({"grid_dimension_binding":"#invalid grid dimensions"}),
    ] {
        invalid(&catalog, "ui", &document(root));
    }
}

#[test]
fn sound_export_null_distances_and_string_booleans_are_accepted() {
    let catalog = BedrockCatalog::bundled().unwrap();
    valid(
        &catalog,
        "soundDefinition",
        &json!({"format_version":"1.26.60","sound_definitions":{"example":{"category":"bottle","sounds":[]}}}),
    );
    for properties in [
        json!({"min_distance":null,"max_distance":null}),
        json!({"max_distance":8.0,"__use_legacy_max_distance":"true"}),
        json!({"__use_legacy_max_distance":"false"}),
        json!({"__use_legacy_max_distance":false}),
    ] {
        valid(
            &catalog,
            "soundDefinition",
            &json!({"format_version":"1.26.60","sound_definitions":{"example":properties}}),
        );
    }
    for properties in [
        json!({"max_distance":"null"}),
        json!({"min_distance":[]}),
        json!({"__use_legacy_max_distance":"yes"}),
    ] {
        invalid(
            &catalog,
            "soundDefinition",
            &json!({"format_version":"1.26.60","sound_definitions":{"example":properties}}),
        );
    }
}

#[test]
fn render_controller_short_version_still_validates_its_body() {
    let catalog = BedrockCatalog::bundled().unwrap();
    valid(
        &catalog,
        "renderController",
        &json!({"format_version":"1.10","render_controllers":{}}),
    );
    invalid(
        &catalog,
        "renderController",
        &json!({"format_version":"1.10","render_controllers":false}),
    );
    valid(
        &catalog,
        "attachable",
        &json!({"format_version":"1.10","minecraft:attachable":{"description":{
            "identifier":"example:item","materials":{},"textures":{},"geometry":{},"render_controllers":[]
        }}}),
    );
    invalid(
        &catalog,
        "attachable",
        &json!({"format_version":"1.10","minecraft:attachable":false}),
    );
}
