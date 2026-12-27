//! The layered world block library (`Layers::world_blocks`) on the wire.

/// The library in columns, with inventory item boxes from the shape
/// definitions the native mesher draws placed blocks with, so icons and
/// worlds share one shape source.
pub(crate) fn layered(layers: &salp_bedrock::Layers<'_>) -> Box<salp_protocol::LayeredWorldBlocks> {
    let (library, files) = layers.world_blocks();
    let mut library = library.into_inner();
    let shapes = library
        .blocks
        .keys()
        .filter_map(|identifier| {
            salp_bedrock_formats::inventory_shape(identifier)
                .map(|boxes| (identifier.clone(), boxes))
        })
        .collect();
    library.inventory_shapes = Some(shapes);
    Box::new(salp_protocol::LayeredWorldBlocks {
        library: salp_protocol::WorldBlockLibraryColumns::from_library(library),
        files,
    })
}

#[cfg(test)]
mod tests {
    #[test]
    fn libraries_carry_inventory_shapes_for_box_blocks() {
        let project = salp_bedrock::ProjectIndexSession::from_files(
            salp_bedrock_catalog::BedrockProjectSettings::default(),
            vec![salp_bedrock::BedrockProjectFile {
                path: "RP/blocks.json".into(),
                source: r#"{
                    "minecraft:oak_stairs": { "textures": "wood_oak" },
                    "minecraft:stone": { "textures": "stone" },
                    "demo:stairs": { "textures": "stone" }
                }"#
                .into(),
            }],
            salp_bedrock_catalog::PackRoots {
                resource_pack: Some("RP".into()),
                ..salp_bedrock_catalog::PackRoots::default()
            },
        );
        let layer = project.pack_layer();
        let blocks = super::layered(&salp_bedrock::Layers::new(Some(&layer), None));
        let shapes = blocks.library.inventory_shapes.unwrap();
        assert_eq!(
            shapes.keys().map(String::as_str).collect::<Vec<_>>(),
            ["minecraft:oak_stairs"]
        );
        assert_eq!(
            shapes["minecraft:oak_stairs"],
            salp_bedrock_formats::inventory_shape("minecraft:oak_stairs").unwrap()
        );
    }
}
