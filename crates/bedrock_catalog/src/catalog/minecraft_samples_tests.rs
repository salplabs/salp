use super::BedrockCatalog;
use crate::PackRoots;
use serde_json::{json, Value};

fn check(kind: &str, document: &Value, valid: bool) {
    let findings = BedrockCatalog::bundled()
        .unwrap()
        .validate_value(kind, document)
        .unwrap();
    assert_eq!(
        findings.is_empty(),
        valid,
        "{kind}: {document}: {findings:?}"
    );
}
fn particle(version: &str, components: Value, events: Value) -> Value {
    json!({"format_version":version,"particle_effect":{
        "description":{"identifier":"example:sample","basic_render_parameters":{"material":"particles_alpha","texture":"textures/particle/particles"}},
        "components":components,"events":events
    }})
}

#[test]
fn samples_configured_pack_roots_override_ambiguous_scopes_and_folder_names() {
    let roots = PackRoots {
        behavior_pack: Some("behavior_packs/custom_item".into()),
        resource_pack: Some("assets".into()),
        ..Default::default()
    };
    let catalog = BedrockCatalog::bundled()
        .unwrap()
        .with_pack_roots("/my project".into(), roots.clone());
    for (path, kind) in [
        ("behavior_packs/custom_item/items/sword.json", Some("item")),
        ("assets/items/sword.json", Some("clientItem")),
        ("assets/biomes/beach.json", Some("clientBiome")),
        (
            "assets/sounds/sound_definitions.json",
            Some("soundDefinition"),
        ),
        ("assets/subpacks/red/items/sword.jsonc", Some("clientItem")),
        ("assets/textures/ui/button.json", Some("uiTexture")),
    ] {
        assert_eq!(catalog.classify(path, "{}"), kind, "relative {path}");
        assert_eq!(
            catalog.classify(&format!("/my project/{path}"), "{}"),
            kind,
            "{path}"
        );
    }
    let nested = PackRoots {
        behavior_pack: Some(".".into()),
        resource_pack: Some("BP/overrides".into()),
        ..Default::default()
    };
    assert_eq!(
        catalog.classify_with_pack_roots("BP/overrides/items/a.json", "{}", &nested),
        Some("clientItem")
    );
    assert_eq!(
        catalog.classify_with_pack_roots("items/a.json", "{}", &nested),
        Some("item")
    );
    assert_eq!(
        roots.classification_path("assets-other/items/a.json"),
        "assets-other/items/a.json"
    );
}

#[test]
fn samples_particle_gradients_accept_mixed_stops_and_keyed_channel_expressions() {
    let languages = BedrockCatalog::bundled()
        .unwrap()
        .embedded_languages("particle")
        .unwrap();
    assert!(languages
        .molang_at(
            "/particle_effect/components/minecraft:particle_appearance_tinting/color/gradient/*/*"
        )
        .is_some());
    for gradient in [
        json!([
            "#FFFF0000",
            "#00FF00",
            [0, 0, 1],
            [1, 1, 0, 1],
            [1, 0, 1, 1],
            [0, 1, 1, 1],
            [1, 1, 1, 0]
        ]),
        json!({"0.0":[1,0,0,"variable.alpha"],"1.0":"#ffffff"}),
    ] {
        check(
            "particle",
            &particle(
                "1.10.0",
                json!({"minecraft:particle_appearance_tinting":{"color":{"gradient":gradient,"interpolant":"variable.particle_age / variable.particle_lifetime"}}}),
                json!({}),
            ),
            true,
        );
    }
    for color in [
        json!([0, 1]),
        json!([0, false, 1]),
        json!("not-a-color"),
        json!({"gradient":[[0,0,0]],"interpolant":0}),
        json!({"gradient":{"bad":[0,0,0]},"interpolant":0}),
    ] {
        check(
            "particle",
            &particle(
                "1.10.0",
                json!({"minecraft:particle_appearance_tinting":{"color":color}}),
                json!({}),
            ),
            false,
        );
    }
    // The particle documentation gives `interpolant` no default but does not
    // mark it required, so a gradient alone stays valid.
    check(
        "particle",
        &particle(
            "1.10.0",
            json!({"minecraft:particle_appearance_tinting":{"color":{"gradient":["#ff0000","#0000ff"]}}}),
            json!({}),
        ),
        true,
    );
}

#[test]
fn samples_particle_events_keep_weighted_responses_closed_and_recursive() {
    for version in ["1.10.0", "1.19.20"] {
        let event = json!({"log":"spawn","randomize":[{"weight":0.5,"log":"a","sequence":[{"expression":"variable.x = 1;"}]},{"weight":2,"randomize":[{"weight":1,"log":"nested"}]}]});
        check(
            "particle",
            &particle(version, json!({}), json!({"spawn":event})),
            true,
        );
        for event in [
            json!({"log":12}),
            json!({"weight":1}),
            json!({"randomize":[{"weight":"bad","log":"a"}]}),
            json!({"randomize":[{"weight":1,"typo":true}]}),
        ] {
            check(
                "particle",
                &particle(version, json!({}), json!({"spawn":event})),
                false,
            );
        }
    }
}

#[test]
fn samples_particle_collision_accepts_single_or_multiple_typed_events() {
    for events in [
        json!({"event":"hit","min_speed":2}),
        json!([{"event":"hit","min_speed":2}]),
    ] {
        check(
            "particle",
            &particle(
                "1.10.0",
                json!({"minecraft:particle_motion_collision":{"events":events}}),
                json!({"hit":{"log":"hit"}}),
            ),
            true,
        );
    }
    for events in [
        json!(false),
        json!({"event":false}),
        json!({"event":"hit","min_speed":"fast"}),
        json!([{"event":"hit","typo":1}]),
    ] {
        check(
            "particle",
            &particle(
                "1.10.0",
                json!({"minecraft:particle_motion_collision":{"events":events}}),
                json!({}),
            ),
            false,
        );
    }
}

#[test]
fn samples_client_blocks_preserve_historical_versions_and_typed_block_fields() {
    for version in ["1.19.30", "1.19.80", "1.21.0", "1.21.40"] {
        check(
            "clientBlock",
            &json!({"format_version":version,"example:block":{"sound":"stone"}}),
            true,
        );
    }
    // Versions outside the format catalog, such as the 1.20.81 game hotfix, stay invalid.
    for version in ["nonsense", "1.20.81", "9.9.9"] {
        check("clientBlock", &json!({"format_version":version}), false);
    }
    check(
        "clientBlock",
        &json!({"format_version":"1.19.30","example:block":{"sounds":"stone"}}),
        false,
    );
}

#[test]
fn samples_jigsaw_terrain_adaptation_accepts_none_in_both_schema_generations() {
    for version in ["1.21.20", "1.21.100"] {
        let mut document = json!({"format_version":version,"minecraft:jigsaw":{"description":{"identifier":"example:dungeon"},"step":"surface_structures","terrain_adaptation":"none","start_pool":"example:start","max_depth":12,"start_height":{"type":"constant","value":{"absolute":10}}}});
        check("jigsawStructure", &document, true);
        document["minecraft:jigsaw"]["terrain_adaptation"] = json!("unknown");
        check("jigsawStructure", &document, false);
    }
}

#[test]
fn samples_block_placer_accepts_typed_block_descriptors() {
    for version in ["1.20.10", "1.21.70", "1.26.10"] {
        let document = |use_on: Value| json!({"format_version":version,"minecraft:item":{"description":{"identifier":"example:planter"},"components":{"minecraft:block_placer":{"block":"minecraft:dirt","use_on":use_on}}}});
        check(
            "item",
            &document(json!(["minecraft:dirt",{"name":"minecraft:anvil"}])),
            true,
        );
        check("item", &document(json!([{"name":false}])), false);
        check("item", &document(json!([false])), false);
    }
}

#[test]
fn samples_manifest_v2_accepts_only_the_documented_product_type() {
    let document = |product_type: Value| json!({"format_version":2,"header":{"name":"sample","description":"sample","uuid":"b6488b3c-c6ce-4c6d-9d6a-22251813b743","version":[1,0,0],"min_engine_version":[1,21,0]},"modules":[{"type":"data","uuid":"7796d814-26b3-4a3c-9f13-a30737fed28f","version":[1,0,0]}],"metadata":{"product_type":product_type}});
    check("manifest", &document(json!("addon")), true);
    for value in [json!(false), json!("other")] {
        check("manifest", &document(value), false);
    }
}
