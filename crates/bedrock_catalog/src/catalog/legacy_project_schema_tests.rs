use super::BedrockCatalog;
use serde_json::json;

#[test]
fn nested_asset_folders_do_not_become_pack_root_scopes() {
    let catalog = BedrockCatalog::bundled().unwrap();
    for path in [
        "RP/textures/ui/example.json",
        "/workspace/RP/textures/ui/example.jsonc",
    ] {
        assert_eq!(
            catalog.classify(path, r#"{"nineslice_size":4,"base_size":[16,16]}"#),
            Some("uiTexture"),
            "{path}"
        );
    }
    assert_eq!(
        catalog.classify("RP/ui/example.json", r#"{"namespace":"example"}"#),
        Some("ui")
    );
    assert_eq!(
        catalog.classify("RP/models/entity/example.geo.json", "{}"),
        Some("geometry")
    );
    for path in [
        "RP/subpacks/high/textures/terrain_texture.json",
        "/workspace/RP/subpacks/high/textures/terrain_texture.jsonc",
    ] {
        assert_eq!(
            catalog.classify(path, "{}"),
            Some("terrainTexture"),
            "{path}"
        );
    }
    assert_eq!(
        catalog.classify("RP/subpacks/high/textures/ui/example.json", "{}"),
        Some("uiTexture")
    );
    // A nested ui folder does not make an unrelated document a UI screen.
    assert_eq!(
        catalog.classify("RP/textures/ui/example.json", r#"{"frames":[]}"#),
        None
    );
}

#[test]
fn legacy_geometry_headers_do_not_require_modern_geometry_arrays() {
    let catalog = BedrockCatalog::bundled().unwrap();
    for version in ["1.8.0", "1.10.0"] {
        let document = json!({"format_version": version, "geometry.example": {
            "texturewidth": 64, "textureheight": 64,
            "bones": [{"name": "root", "pivot": [0, 0, 0]}]
        }});
        assert!(catalog
            .validate_value("geometry", &document)
            .unwrap()
            .is_empty());
    }
    for document in [
        json!({"format_version": "1.12.0", "geometry.example": {}}),
        json!({"format_version": "1.10.0", "geometry.example": {"texturewidth": false}}),
        json!({"format_version": "1.10.0", "geometry.example": {"bones": false}}),
    ] {
        assert!(!catalog
            .validate_value("geometry", &document)
            .unwrap()
            .is_empty());
    }
}

#[test]
fn legacy_dialogue_accepts_documented_version_and_empty_command_buttons() {
    let catalog = BedrockCatalog::bundled().unwrap();
    let document = |commands| {
        json!({"format_version": "1.17", "minecraft:npc_dialogue": {
            "scenes": [{"scene_tag": "example", "buttons": commands}]
        }})
    };
    assert!(catalog
        .validate_value(
            "dialogue",
            &document(json!([{"name": "Close", "commands": []}]))
        )
        .unwrap()
        .is_empty());
    assert!(!catalog
        .validate_value("dialogue", &document(json!([{"commands": false}])))
        .unwrap()
        .is_empty());
}

#[test]
fn empty_sound_mappings_are_scoped_silencing_values() {
    let catalog = BedrockCatalog::bundled().unwrap();
    for sound in [json!(""), json!({"sound": ""})] {
        let document =
            json!({"entity_sounds": {"entities": {"player": {"events": {"hurt": sound}}}}});
        assert!(catalog
            .validate_value("clientSound", &document)
            .unwrap()
            .is_empty());
    }
    let document = json!({"entity_sounds": {"entities": {"player": {"events": {"hurt": false}}}}});
    assert!(!catalog
        .validate_value("clientSound", &document)
        .unwrap()
        .is_empty());
}

#[test]
fn vanilla_arrow_sound_and_bat_population_are_accepted() {
    let catalog = BedrockCatalog::bundled().unwrap();
    let document = json!({"format_version": "1.16.0", "minecraft:entity": {
        "description": {"identifier": "minecraft:arrow"}, "components": {
            "minecraft:projectile": {"hit_sound": "bow.hit"}
        }
    }});
    assert!(catalog
        .validate_value("entity", &document)
        .unwrap()
        .is_empty());
    for version in ["1.8.0", "1.17.20", "1.20.70"] {
        let document = json!({"format_version": version, "minecraft:spawn_rules": {
            "description": {"identifier": "minecraft:bat", "population_control": "ambient"}
        }});
        assert!(catalog
            .validate_value("spawnRule", &document)
            .unwrap()
            .is_empty());
    }
}

#[test]
fn particle_rgba_accepts_molang_and_keeps_numeric_bounds() {
    let catalog = BedrockCatalog::bundled().unwrap();
    let schema = catalog
        .resolve_schema("particle/components/particle_appearance_tinting.json", None)
        .unwrap();
    for color in [
        json!([1, 0, "math.random(0, 1)", 1]),
        json!(["variable.red", 0, 0, 1]),
        json!([0, 0, 1]),
    ] {
        assert!(schema
            .validate_value(&json!({"color": color}))
            .unwrap()
            .is_empty());
    }
    for color in [json!([2, 0, 0, 1]), json!([true, 0, 0, 1]), json!([0, 1])] {
        assert!(!schema
            .validate_value(&json!({"color": color}))
            .unwrap()
            .is_empty());
    }
}
