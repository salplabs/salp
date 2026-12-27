//! Biome tint usages answered over the project layered on a vanilla release.

use salp_bedrock_catalog::{BedrockProjectSettings, PackRoots};
use salp_protocol::{BiomeTintMethod, MinecraftEdition, VanillaVersion};

use crate::{BedrockProjectFile, Layers, ProjectIndexSession, VanillaLayer};

const V: &str = "__vanilla__/stable/1.21.0/0123456789abcdef0123456789abcdef01234567/";
const TERRAIN: &str = "RP/textures/terrain_texture.json";

fn file(path: &str, source: &str) -> BedrockProjectFile {
    BedrockProjectFile {
        path: path.into(),
        source: source.into(),
    }
}

fn block(identifier: &str, components: &str) -> String {
    format!(
        r#"{{"format_version":"1.21.0","minecraft:block":{{"description":{{"identifier":"{identifier}"}},"components":{components}}}}}"#
    )
}

fn session(files: Vec<BedrockProjectFile>, behavior: &str, resource: &str) -> ProjectIndexSession {
    ProjectIndexSession::from_files(
        BedrockProjectSettings::default(),
        files,
        PackRoots {
            behavior_pack: Some(behavior.into()),
            resource_pack: Some(resource.into()),
            ..PackRoots::default()
        },
    )
}

fn project(files: Vec<BedrockProjectFile>) -> ProjectIndexSession {
    session(files, "BP", "RP")
}

/// A release with a grass and a leaves atlas key, and one data-driven block
/// tinting its leaves.
fn vanilla() -> VanillaLayer {
    let session = session(
        vec![
            file(
                "resource_pack/textures/terrain_texture.json",
                r#"{"texture_data":{"grass":{"textures":"textures/blocks/grass"},"leaves":{"textures":["textures/blocks/leaves_oak"]}}}"#,
            ),
            file("resource_pack/textures/blocks/grass.png", ""),
            file("resource_pack/textures/blocks/leaves_oak.png", ""),
            file(
                "behavior_pack/blocks/leaf_litter.json",
                &block(
                    "minecraft:leaf_litter",
                    r#"{"minecraft:material_instances":{"*":{"texture":"leaves","tint_method":"dry_foliage"}}}"#,
                ),
            ),
        ],
        "behavior_pack",
        "resource_pack",
    );
    VanillaLayer::new(
        VanillaVersion {
            edition: MinecraftEdition::Stable,
            version: "1.21.0".into(),
            revision: "0123456789abcdef0123456789abcdef01234567".into(),
        },
        session.pack_layer(),
    )
}

fn keys(tints: &salp_protocol::BiomeTints) -> Vec<(&str, &str)> {
    tints
        .atlas_keys
        .iter()
        .map(|key| (key.key.as_str(), key.texture.as_str()))
        .collect()
}

fn usages(tints: &salp_protocol::BiomeTints) -> Vec<(&str, &str, &str, BiomeTintMethod)> {
    tints
        .usages
        .iter()
        .map(|usage| {
            (
                usage.block_identifier.as_str(),
                usage.block_path.as_str(),
                usage.material_instance.as_str(),
                usage.tint_method,
            )
        })
        .collect()
}

#[test]
fn a_project_atlas_record_hides_the_release_record_of_its_key() {
    let project = project(vec![
        file(
            TERRAIN,
            r#"{"texture_data":{"grass":{"textures":"textures/blocks/custom_grass"}}}"#,
        ),
        file("RP/textures/blocks/custom_grass.png", ""),
        file(
            "BP/blocks/turf.json",
            &block(
                "demo:turf",
                r#"{"minecraft:material_instances":{"*":{"texture":"grass","tint_method":"grass"}}}"#,
            ),
        ),
    ]);
    let layer = project.pack_layer();
    let vanilla = vanilla();
    let layers = Layers::new(Some(&layer), Some(&vanilla));

    let custom = layers.biome_tints("RP/textures/blocks/custom_grass.png");
    assert_eq!(
        keys(&custom),
        [("grass", "RP/textures/blocks/custom_grass.png")]
    );
    assert_eq!(
        usages(&custom),
        [(
            "demo:turf",
            "BP/blocks/turf.json",
            "*",
            BiomeTintMethod::Grass
        )]
    );
    assert_eq!(
        custom.usages[0].source_pointer,
        "/minecraft:block/components/minecraft:material_instances/*"
    );

    // The release's grass image is no longer what the `grass` key draws.
    let release = layers.biome_tints(&format!("{V}resource_pack/textures/blocks/grass.png"));
    assert!(release.atlas_keys.is_empty() && release.usages.is_empty());

    // Keys the project leaves alone stay vanilla's, at their release paths.
    let leaves = layers.biome_tints(&format!("{V}resource_pack/textures/blocks/leaves_oak.png"));
    assert_eq!(
        keys(&leaves),
        [(
            "leaves",
            format!("{V}resource_pack/textures/blocks/leaves_oak.png").as_str()
        )]
    );
    assert_eq!(
        usages(&leaves),
        [(
            "minecraft:leaf_litter",
            format!("{V}behavior_pack/blocks/leaf_litter.json").as_str(),
            "*",
            BiomeTintMethod::DryFoliage
        )]
    );
}

#[test]
fn named_material_instances_permutations_and_visuals_report_their_tints() {
    let project = project(vec![
        file(
            TERRAIN,
            r#"{"texture_data":{"hedge":{"textures":"textures/blocks/hedge"},"other":{"textures":"textures/blocks/other"}}}"#,
        ),
        file("RP/textures/blocks/hedge.tga", ""),
        file(
            "BP/blocks/hedge.json",
            r#"{"format_version":"1.21.0","minecraft:block":{
                "description":{"identifier":"demo:hedge"},
                "components":{
                    "minecraft:material_instances":{
                        "*":"hedge_material",
                        "hedge_material":{"texture":"hedge","tint_method":"Default_Foliage"},
                        "up":{"texture":"other","tint_method":"grass"},
                        "down":{"texture":"hedge","tint_method":"none"}
                    },
                    "minecraft:item_visual":{"material_instances":{"*":{"texture":"hedge","tint_method":"birch_foliage"}}}
                },
                "permutations":[{"condition":"true","components":{
                    "minecraft:material_instances":{"*":{"texture":"hedge","tint_method":"evergreen_foliage"}}
                }}]
            }}"#,
        ),
        // A block without a tint method on the texture is not a usage.
        file(
            "BP/blocks/plain.json",
            &block(
                "demo:plain",
                r#"{"minecraft:material_instances":{"*":{"texture":"hedge"}}}"#,
            ),
        ),
    ]);
    let layer = project.pack_layer();
    let layers = Layers::new(Some(&layer), None);

    // The `.tga` the atlas resolves to matches with or without its extension.
    for path in [
        "RP/textures/blocks/hedge.tga",
        "RP/textures/blocks/hedge.png",
    ] {
        let tints = layers.biome_tints(path);
        assert_eq!(keys(&tints), [("hedge", "RP/textures/blocks/hedge.tga")]);
        let mut found: Vec<_> = tints
            .usages
            .iter()
            .map(|usage| {
                (
                    usage.material_instance.as_str(),
                    usage.tint_method,
                    usage.source_pointer.as_str(),
                )
            })
            .collect();
        found.sort();
        assert_eq!(
            found,
            [
                (
                    "*",
                    BiomeTintMethod::BirchFoliage,
                    "/minecraft:block/components/minecraft:item_visual/material_instances/*"
                ),
                (
                    "*",
                    BiomeTintMethod::EvergreenFoliage,
                    "/minecraft:block/permutations/0/components/minecraft:material_instances/*"
                ),
                (
                    "hedge_material",
                    BiomeTintMethod::DefaultFoliage,
                    "/minecraft:block/components/minecraft:material_instances/*"
                ),
            ]
        );
        assert!(tints
            .usages
            .iter()
            .all(|usage| usage.block_identifier == "demo:hedge"
                && usage.texture_path == "RP/textures/blocks/hedge.tga"));
    }
}

#[test]
fn atlas_variations_and_other_pack_folders_name_their_images() {
    let project = project(vec![
        file(
            TERRAIN,
            r##"{"texture_data":{
                "meadow":{"textures":{"variations":[{"path":"textures/blocks/meadow_a"},{"path":"textures/blocks/meadow_b","weight":2}]}},
                "reed":{"textures":[{"path":"textures/blocks/reed","overlay_color":"#79c05a"}]}
            }}"##,
        ),
        file(
            "BP/blocks/meadow.json",
            &block(
                "demo:meadow",
                r#"{"minecraft:material_instances":{"*":{"texture":"meadow","tint_method":"grass"}}}"#,
            ),
        ),
    ]);
    let layer = project.pack_layer();
    let layers = Layers::new(Some(&layer), None);
    let tints = layers.biome_tints("RP/textures/blocks/meadow_b.png");
    assert_eq!(
        keys(&tints),
        [("meadow", "RP/textures/blocks/meadow_b.png")]
    );
    assert_eq!(tints.usages.len(), 1);
    assert_eq!(
        keys(&layers.biome_tints("RP/textures/blocks/reed.png")),
        [("reed", "RP/textures/blocks/reed.png")]
    );
    // An image in a resource pack folder other than the configured one
    // matches by its pack-relative path, as before.
    assert_eq!(
        keys(&layers.biome_tints("CustomRP/textures/blocks/meadow_a.png")),
        [("meadow", "RP/textures/blocks/meadow_a.png")]
    );
    // A shared stem in another folder does not.
    assert!(layers
        .biome_tints("RP/textures/items/meadow_a.png")
        .atlas_keys
        .is_empty());
}

#[test]
fn the_release_answers_alone_and_a_project_block_hides_its_identifier() {
    let vanilla = vanilla();
    let leaves = format!("{V}resource_pack/textures/blocks/leaves_oak.png");
    let alone = Layers::new(None, Some(&vanilla)).biome_tints(&leaves);
    assert_eq!(keys(&alone), [("leaves", leaves.as_str())]);
    assert_eq!(
        usages(&alone),
        [(
            "minecraft:leaf_litter",
            format!("{V}behavior_pack/blocks/leaf_litter.json").as_str(),
            "*",
            BiomeTintMethod::DryFoliage
        )]
    );

    // A project redeclaring the block replaces the release's materials.
    let project = project(vec![file(
        "BP/blocks/leaf_litter.json",
        &block(
            "minecraft:leaf_litter",
            r#"{"minecraft:material_instances":{"*":{"texture":"leaves","tint_method":"default_foliage"}}}"#,
        ),
    )]);
    let layer = project.pack_layer();
    let layered = Layers::new(Some(&layer), Some(&vanilla)).biome_tints(&leaves);
    assert_eq!(
        usages(&layered),
        [(
            "minecraft:leaf_litter",
            "BP/blocks/leaf_litter.json",
            "*",
            BiomeTintMethod::DefaultFoliage
        )]
    );
}

#[test]
fn an_unsaved_buffer_answers_over_the_saved_file() {
    const BLOCK: &str = "BP/blocks/turf.json";
    let mut project = project(vec![file(
        BLOCK,
        &block(
            "demo:turf",
            r#"{"minecraft:material_instances":{"*":{"texture":"grass","tint_method":"grass"}}}"#,
        ),
    )]);
    let vanilla = vanilla();
    let grass = format!("{V}resource_pack/textures/blocks/grass.png");
    let layer = project.pack_layer();
    assert_eq!(
        Layers::new(Some(&layer), Some(&vanilla))
            .biome_tints(&grass)
            .usages[0]
            .tint_method,
        BiomeTintMethod::Grass
    );

    project.apply_file_change(
        BLOCK,
        Some(
            block(
                "demo:turf",
                r#"{"minecraft:material_instances":{"*":{"texture":"grass","tint_method":"water"}}}"#,
            )
            .into(),
        ),
    );
    let layer = project.pack_layer();
    let tints = Layers::new(Some(&layer), Some(&vanilla)).biome_tints(&grass);
    assert_eq!(
        usages(&tints),
        [("demo:turf", BLOCK, "*", BiomeTintMethod::Water)]
    );

    // A buffer mid-edit drops its block until it parses again.
    project.apply_file_change(BLOCK, Some(r#"{"minecraft:block":"#.into()));
    let layer = project.pack_layer();
    assert!(Layers::new(Some(&layer), Some(&vanilla))
        .biome_tints(&grass)
        .usages
        .is_empty());
}

#[test]
fn a_mixed_case_tint_alone_reaches_the_preview() {
    let texture = "RP/textures/blocks/hedge.png";
    let blocks = project(vec![
        file(
            TERRAIN,
            r#"{"texture_data":{"hedge":{"textures":"textures/blocks/hedge"}}}"#,
        ),
        file(texture, ""),
        file(
            "BP/blocks/hedge.json",
            &block(
                "demo:hedge",
                r#"{"minecraft:material_instances":{"*":{"texture":"hedge","tint_method":"Default_Foliage"}}}"#,
            ),
        ),
    ]);
    let layer = blocks.pack_layer();
    let tints = Layers::new(Some(&layer), None).biome_tints(texture);
    assert_eq!(
        usages(&tints),
        [(
            "demo:hedge",
            "BP/blocks/hedge.json",
            "*",
            BiomeTintMethod::DefaultFoliage
        )]
    );
}
