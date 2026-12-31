use super::BedrockCatalog;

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
