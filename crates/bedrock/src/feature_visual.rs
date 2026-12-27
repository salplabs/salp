//! What shows a feature: the model, block, sprite or structure a preview or
//! studio draws for it, answered from the layered lightning stores and the
//! feature's pack spider group without reading any file.
//!
//! - Client entities, entities and attachables show their model.
//! - Blocks show themselves.
//! - Items, particles and textures show a texture.
//! - Structures, and the jigsaws, template pools, structure sets and features
//!   that place them, show the structure.
//! - Anything else borrows a visual: from the item or block it names first
//!   (a recipe's result, a loot table's first item, the block a feature
//!   places), then its group, then, as groups link outward only, the feature
//!   of its identifier (a spawn rule shows its entity). Items and blocks the
//!   engine defines without a file show their atlas icon or identifier.
//!
//! Every path a visual carries is resolved through [`Layers`]: project files
//! first, then the vanilla release, so clients read them as given.

use crate::layers::{file_stem, short_name, tokens, Layers};

pub use salp_protocol::FeatureVisual;

/// Group member kinds a feature without its own visual borrows from, in order.
const BORROWED_KINDS: [&str; 9] = [
    "clientEntity",
    "attachable",
    "entity",
    "mcstructure",
    "block",
    "item",
    "clientItem",
    "particle",
    "texture",
];

/// Kinds whose definitions declare an identifier another feature can share
/// (a spawn rule shows the entity of its identifier).
const IDENTIFIED_KINDS: [&str; 7] = [
    "clientEntity",
    "attachable",
    "entity",
    "block",
    "item",
    "clientItem",
    "particle",
];

/// Resolve what shows the feature at `path`, an answer path of `layers`.
pub fn feature_visual(layers: &Layers, path: &str) -> FeatureVisual {
    let Some(kind) = file_kind(layers, path) else {
        return FeatureVisual::None;
    };
    let own = own_visual(layers, &kind, path);
    if own != FeatureVisual::None {
        return own;
    }
    let named = named_visual(layers, &kind, path);
    if named != FeatureVisual::None {
        return named;
    }
    let group = layers.feature_group(path);
    for borrowed in BORROWED_KINDS {
        for member in &group.members {
            if member.kind != borrowed || member.role == "seed" || member.path == path {
                continue;
            }
            let visual = own_visual(layers, borrowed, &member.path);
            if visual != FeatureVisual::None {
                return visual;
            }
        }
    }
    // Groups link outward only: a spawn rule shows the entity of its identifier.
    let identifiers = layers.values(&kind, path, "identifier");
    if !identifiers.is_empty() {
        for borrowed in IDENTIFIED_KINDS {
            for owner in layers.find(borrowed, "identifier", &identifiers, true) {
                if owner == path {
                    continue;
                }
                let visual = own_visual(layers, borrowed, &owner);
                if visual != FeatureVisual::None {
                    return visual;
                }
            }
        }
    }
    FeatureVisual::None
}

/// Cache keys that name what shows a feature, most telling first.
const NAMED: [(&str, &str); 3] = [
    ("resultIdentifier", "item"),
    ("itemIdentifier", "item"),
    ("blockIdentifier", "block"),
];

/// The visual of the first item or block a feature names, by file or, for
/// ones the engine defines, by atlas key or identifier.
fn named_visual(layers: &Layers, kind: &str, path: &str) -> FeatureVisual {
    for (key, named) in NAMED {
        let identifiers: Vec<String> = layers
            .values(kind, path, key)
            .into_iter()
            // Loot entries name loot tables by path too.
            .filter(|value| !value.contains('/') && !value.ends_with(".json"))
            .collect();
        let Some(first) = identifiers.first() else {
            continue;
        };
        let kinds: &[&str] = if named == "item" {
            &["item", "block"]
        } else {
            &["block"]
        };
        for kind in kinds {
            for file in layers.find(kind, "identifier", std::slice::from_ref(first), false) {
                let visual = own_visual(layers, kind, &file);
                if visual != FeatureVisual::None {
                    return visual;
                }
            }
        }
        return if named == "item" {
            engine_item(layers, first)
        } else {
            FeatureVisual::Block {
                identifier: first.clone(),
                path: None,
            }
        };
    }
    FeatureVisual::None
}

/// An item the engine defines: its atlas icon, else the block of its name
/// (`blocks.json` lists engine blocks), else the closest atlas icon.
fn engine_item(layers: &Layers, identifier: &str) -> FeatureVisual {
    let (namespace, name) = item_name(identifier);
    if let Some(texture) = atlas_texture(layers, "itemTexture", name, None) {
        return sprite(texture);
    }
    let names = [name.to_owned(), format!("minecraft:{name}")];
    if !layers
        .find("clientBlock", "identifier", &names, false)
        .is_empty()
    {
        return FeatureVisual::Block {
            identifier: format!("{namespace}:{name}"),
            path: None,
        };
    }
    atlas_sprite(layers, name).map_or(FeatureVisual::None, sprite)
}

fn sprite(texture_path: String) -> FeatureVisual {
    FeatureVisual::Sprite {
        texture_path,
        frame_source: None,
    }
}

/// Split an item reference after stripping its optional numeric data value.
fn item_name(identifier: &str) -> (&str, &str) {
    let item = identifier
        .rsplit_once(':')
        .filter(|(_, data)| data.parse::<u32>().is_ok())
        .map_or(identifier, |(item, _)| item);
    item.split_once(':').unwrap_or(("minecraft", item))
}

/// An item icon by atlas key: the exact key, else an atlas texture of that
/// file name, else the closest key.
fn atlas_sprite(layers: &Layers, name: &str) -> Option<String> {
    atlas_texture(layers, "itemTexture", name, None)
        .or_else(|| layers.atlas_file("itemTexture", name))
        .or_else(|| {
            let key = layers.closest_atlas_key("itemTexture", name)?;
            atlas_texture(layers, "itemTexture", &key, Some(name))
        })
}

/// Files the lightning store does not index, by extension.
pub(crate) fn file_kind(layers: &Layers, path: &str) -> Option<String> {
    if let Some(kind) = layers.file_type(path) {
        return Some(kind);
    }
    let extension = path.rsplit_once('.')?.1.to_ascii_lowercase();
    match extension.as_str() {
        "mcstructure" => Some("mcstructure".to_owned()),
        image if salp_protocol::is_image_extension(image) => Some("texture".to_owned()),
        _ => None,
    }
}

fn own_visual(layers: &Layers, kind: &str, path: &str) -> FeatureVisual {
    match kind {
        "clientEntity" | "entity" | "attachable" | "geometry" => model(layers, path),
        "block" => layers
            .values("block", path, "identifier")
            .into_iter()
            .next()
            .map_or(FeatureVisual::None, |identifier| FeatureVisual::Block {
                identifier,
                path: Some(resolved_path(layers, path)),
            }),
        "item" | "clientItem" => {
            item_sprite(layers, kind, path).map_or(FeatureVisual::None, sprite)
        }
        "particle" => layers
            .values("particle", path, "texturePath")
            .into_iter()
            .next()
            .map_or(FeatureVisual::None, |texture_path| FeatureVisual::Sprite {
                texture_path,
                // A particle shows its billboard's frame of the texture.
                frame_source: Some(resolved_path(layers, path)),
            }),
        "texture" => sprite(resolved_path(layers, path)),
        "mcstructure" => FeatureVisual::Structure {
            path: resolved_path(layers, path),
        },
        _ => FeatureVisual::None,
    }
}

/// The answer path of the file a visual shows itself: a `__vanilla__/` path
/// stays the release's own file even where the project overrides its pack
/// path; only what the file references resolves layered.
fn resolved_path(layers: &Layers, path: &str) -> String {
    layers.locate(path).map_or_else(
        || path.to_owned(),
        |(source, local)| layers.output(source, &local),
    )
}

/// The model of the first client entity or attachable owner; blocks show as blocks.
fn model(layers: &Layers, path: &str) -> FeatureVisual {
    layers
        .model_assets(path)
        .owners
        .into_iter()
        .find(|owner| owner.kind != "block")
        .map_or(FeatureVisual::None, |owner| FeatureVisual::Model {
            owner: Box::new(owner),
        })
}

/// The item icon an owner shows outside the world: a client entity's spawn
/// egg, or the icon of the item an attachable belongs to.
pub(crate) fn owner_icon(layers: &Layers, kind: &str, path: &str) -> Option<String> {
    if kind == "clientEntity" {
        let key = layers
            .values("clientEntity", path, "spawnEggTexture")
            .into_iter()
            .next();
        if let Some(key) = key {
            return atlas_texture(layers, "itemTexture", &key, None);
        }
        // An entity the engine shapes, such as a boat, shows as its item.
        let identifier = layers.values(kind, path, "identifier").into_iter().next()?;
        return atlas_sprite(layers, short_name(&identifier));
    }
    if kind != "attachable" {
        return None;
    }
    let mut identifiers = layers.values(kind, path, "itemIdentifier");
    identifiers.extend(layers.values(kind, path, "identifier"));
    let from_item = ["item", "clientItem"].into_iter().find_map(|kind| {
        layers
            .find(kind, "identifier", &identifiers, true)
            .into_iter()
            .find_map(|item| item_sprite(layers, kind, &item))
    });
    // Engine items, such as the bow, have no item file: their atlas key is their name.
    from_item.or_else(|| atlas_sprite(layers, short_name(identifiers.first()?)))
}

/// An item's icon: the texture its `minecraft:icon` resolves to, else the
/// atlas key closest to its name, as older vanilla items name their icon
/// only in the atlas (`beef` → `beef_raw`). Atlas keys resolve over every
/// layer, so a project item can name a vanilla icon.
fn item_sprite(layers: &Layers, kind: &str, path: &str) -> Option<String> {
    if let Some(texture) = layers.values(kind, path, "texturePath").into_iter().next() {
        return Some(texture);
    }
    if let Some(key) = layers.values(kind, path, "itemTexture").into_iter().next() {
        return atlas_texture(layers, "itemTexture", &key, None);
    }
    let name = layers
        .values(kind, path, "identifier")
        .into_iter()
        .next()
        .map(|identifier| short_name(&identifier).to_owned())
        .or_else(|| file_stem(path).map(str::to_owned))?;
    atlas_sprite(layers, &name)
}

/// A texture of an atlas record. Records can list several (`helmet` names
/// leather to netherite); with `name`, the one whose file shares the most
/// words with it (`diamond_helmet` → `diamond_helmet.png`), else the first.
pub(crate) fn atlas_texture(
    layers: &Layers,
    atlas: &str,
    key: &str,
    name: Option<&str>,
) -> Option<String> {
    let (source, textures) = layers.atlas_record(atlas, key)?;
    let wanted = name.map(tokens).unwrap_or_default();
    let mut best: Option<(usize, &String)> = None;
    for texture in textures {
        if wanted.is_empty() {
            best = Some((0, texture));
            break;
        }
        let words = tokens(file_stem(texture).unwrap_or(texture));
        let shared = words.iter().filter(|word| wanted.contains(word)).count();
        if best.is_none_or(|(score, _)| shared > score) {
            best = Some((shared, texture));
        }
    }
    best.map(|(_, texture)| layers.asset(source, texture))
}

#[cfg(test)]
mod tests {
    use super::FeatureVisual;
    use crate::{BedrockProjectFile, BedrockProjectSettings, PackRoots, ProjectIndexSession};

    fn session() -> ProjectIndexSession {
        let file = |path: &str, source: &str| BedrockProjectFile {
            path: path.into(),
            source: source.into(),
        };
        ProjectIndexSession::from_files(
            BedrockProjectSettings::default(),
            vec![
                file(
                    "BP/entities/cow.json",
                    r#"{"minecraft:entity":{"description":{"identifier":"demo:cow"}}}"#,
                ),
                file(
                    "BP/spawn_rules/cow.json",
                    r#"{"minecraft:spawn_rules":{"description":{"identifier":"demo:cow"}}}"#,
                ),
                file(
                    "RP/entity/cow.entity.json",
                    r#"{"minecraft:client_entity":{"description":{"identifier":"demo:cow","geometry":{"baby":"geometry.cow.baby","default":"geometry.cow"},"textures":{"angry":"textures/entity/cow_angry","default":"textures/entity/cow"},"spawn_egg":{"texture":"cow_egg"}}}}"#,
                ),
                file(
                    "RP/models/entity/cow.geo.json",
                    r#"{"format_version":"1.12.0","minecraft:geometry":[{"description":{"identifier":"geometry.cow"}}]}"#,
                ),
                file("RP/textures/entity/cow.png", ""),
                file("RP/textures/entity/cow_angry.png", ""),
                file(
                    "RP/textures/item_texture.json",
                    r#"{"texture_data":{"helmet":{"textures":["textures/items/leather_helmet","textures/items/diamond_helmet"]},"cow_egg":{"textures":"textures/items/cow_egg"},"ruby":{"textures":"textures/items/ruby"},"beef_raw":{"textures":"textures/items/beef_raw"},"beef_cooked":{"textures":"textures/items/beef_cooked"}}}"#,
                ),
                file("RP/textures/items/cow_egg.png", ""),
                file("RP/textures/items/leather_helmet.png", ""),
                file("RP/textures/items/diamond_helmet.png", ""),
                file(
                    "RP/attachables/diamond_helmet.json",
                    r#"{"minecraft:attachable":{"description":{"identifier":"minecraft:diamond_helmet","textures":{"default":"textures/entity/cow"},"geometry":{"default":"geometry.cow"}}}}"#,
                ),
                file("RP/textures/items/ruby.png", ""),
                file("RP/textures/items/beef_raw.png", ""),
                file("RP/textures/items/beef_cooked.png", ""),
                file(
                    "BP/items/ruby.json",
                    r#"{"minecraft:item":{"description":{"identifier":"demo:ruby"},"components":{"minecraft:icon":"ruby"}}}"#,
                ),
                file(
                    "BP/items/beef.json",
                    r#"{"minecraft:item":{"description":{"identifier":"demo:beef"}}}"#,
                ),
                file(
                    "BP/items/apple.json",
                    r#"{"minecraft:item":{"description":{"identifier":"demo:apple"},"components":{"minecraft:icon":"apple"}}}"#,
                ),
                file(
                    "RP/attachables/ruby.json",
                    r#"{"minecraft:attachable":{"description":{"identifier":"demo:ruby","textures":{"default":"textures/entity/cow"},"geometry":{"default":"geometry.cow"}}}}"#,
                ),
                file(
                    "BP/recipes/ruby.json",
                    r#"{"minecraft:recipe_shapeless":{"description":{"identifier":"demo:ruby_recipe"},"ingredients":[{"item":"demo:beef"}],"result":{"item":"demo:ruby"}}}"#,
                ),
                file(
                    "RP/particles/spark.json",
                    r#"{"particle_effect":{"description":{"identifier":"demo:spark","basic_render_parameters":{"texture":"textures/particle/spark"}}}}"#,
                ),
                file("RP/textures/particle/spark.png", ""),
                file(
                    "BP/blocks/ore.json",
                    r#"{"minecraft:block":{"description":{"identifier":"demo:ore"}}}"#,
                ),
                file(
                    "BP/worldgen/structures/tower.json",
                    r#"{"minecraft:jigsaw":{"description":{"identifier":"demo:tower"},"start_pool":"demo:tower_pool"}}"#,
                ),
                file(
                    "BP/worldgen/template_pools/tower.json",
                    r#"{"minecraft:template_pool":{"description":{"identifier":"demo:tower_pool"},"elements":[{"element":{"element_type":"minecraft:single_pool_element","location":"demo:tower"}}]}}"#,
                ),
                file("BP/structures/demo/tower.mcstructure", ""),
                file(
                    "BP/loot_tables/cow.json",
                    r#"{"pools":[{"entries":[{"type":"loot_table","name":"loot_tables/other.json"},{"type":"item","name":"demo:ruby"}]}]}"#,
                ),
                file(
                    "BP/recipes/steak.json",
                    r#"{"minecraft:recipe_furnace":{"description":{"identifier":"demo:steak"},"input":"minecraft:beef","output":"minecraft:beef_cooked"}}"#,
                ),
                file(
                    "BP/trading/farmer.json",
                    r#"{"tiers":[{"groups":[{"trades":[{"wants":[{"item":"minecraft:emerald"}],"gives":[{"item":"minecraft:cow_egg:0"}]}]}]}]}"#,
                ),
                file(
                    "BP/loot_tables/mineshaft.json",
                    r#"{"pools":[{"entries":[{"type":"item","name":"minecraft:rail"}]}]}"#,
                ),
                file(
                    "RP/blocks.json",
                    r#"{"format_version":"1.1.0","rail":{"textures":"rail"}}"#,
                ),
                file(
                    "BP/features/stone.json",
                    r#"{"minecraft:ore_feature":{"description":{"identifier":"demo:stone_ore"},"places_block":"minecraft:stone"}}"#,
                ),
                file(
                    "BP/features/ore.json",
                    r#"{"minecraft:ore_feature":{"description":{"identifier":"demo:ore_feature"},"places_block":"demo:ore"}}"#,
                ),
            ],
            PackRoots {
                behavior_pack: Some("BP".into()),
                resource_pack: Some("RP".into()),
                ..PackRoots::default()
            },
        )
    }

    fn model(visual: FeatureVisual) -> (String, Option<String>, Option<String>, Option<String>) {
        let FeatureVisual::Model { owner } = visual else {
            panic!("a model: {visual:?}");
        };
        (
            owner.path,
            owner
                .geometries
                .first()
                .map(|binding| binding.identifier.clone()),
            owner.texture_paths.first().cloned(),
            owner.icon_texture_path,
        )
    }

    fn sprite(texture: &str) -> FeatureVisual {
        FeatureVisual::Sprite {
            texture_path: texture.into(),
            frame_source: None,
        }
    }

    #[test]
    fn entities_show_their_default_model_and_never_the_spawn_egg() {
        let session = session();
        let cow = (
            "RP/entity/cow.entity.json".to_owned(),
            Some("geometry.cow".to_owned()),
            Some("RP/textures/entity/cow.png".to_owned()),
            Some("RP/textures/items/cow_egg.png".to_owned()),
        );
        for path in [
            "RP/entity/cow.entity.json",
            "BP/entities/cow.json",
            "BP/spawn_rules/cow.json",
        ] {
            assert_eq!(model(session.feature_visual_for_path(path)), cow, "{path}");
        }
    }

    #[test]
    fn attachables_carry_their_items_icon() {
        let (owner, geometry, texture, icon) =
            model(session().feature_visual_for_path("RP/attachables/ruby.json"));
        assert_eq!(owner, "RP/attachables/ruby.json");
        assert_eq!(geometry.as_deref(), Some("geometry.cow"));
        assert_eq!(texture.as_deref(), Some("RP/textures/entity/cow.png"));
        assert_eq!(icon.as_deref(), Some("RP/textures/items/ruby.png"));
    }

    #[test]
    fn engine_armor_shows_its_own_icon_from_a_shared_record() {
        let (_, _, _, icon) =
            model(session().feature_visual_for_path("RP/attachables/diamond_helmet.json"));
        assert_eq!(
            icon.as_deref(),
            Some("RP/textures/items/diamond_helmet.png")
        );
    }

    #[test]
    fn items_particles_and_recipes_show_textures() {
        let session = session();
        for (path, visual) in [
            ("BP/items/ruby.json", sprite("RP/textures/items/ruby.png")),
            // No icon: the closest atlas key, preferring raw over cooked.
            (
                "BP/items/beef.json",
                sprite("RP/textures/items/beef_raw.png"),
            ),
            // An icon only vanilla's atlas declares: nothing without vanilla.
            ("BP/items/apple.json", FeatureVisual::None),
            ("BP/recipes/ruby.json", sprite("RP/textures/items/ruby.png")),
            // An engine item has no file: its atlas key is its name.
            (
                "BP/recipes/steak.json",
                sprite("RP/textures/items/beef_cooked.png"),
            ),
            (
                "BP/loot_tables/cow.json",
                sprite("RP/textures/items/ruby.png"),
            ),
            // A trade names items with data values.
            (
                "BP/trading/farmer.json",
                sprite("RP/textures/items/cow_egg.png"),
            ),
            (
                "RP/particles/spark.json",
                FeatureVisual::Sprite {
                    texture_path: "RP/textures/particle/spark.png".into(),
                    frame_source: Some("RP/particles/spark.json".into()),
                },
            ),
            (
                "RP/textures/items/ruby.png",
                sprite("RP/textures/items/ruby.png"),
            ),
        ] {
            assert_eq!(session.feature_visual_for_path(path), visual, "{path}");
        }
    }

    #[test]
    fn block_item_data_is_not_a_namespace() {
        let mut project = session();
        let path = "BP/loot_tables/mineshaft.json";
        project.apply_file_change(
            path,
            Some(r#"{"pools":[{"entries":[{"type":"item","name":"rail:0"}]}]}"#.into()),
        );
        assert_eq!(
            project.feature_visual_for_path(path),
            FeatureVisual::Block {
                identifier: "minecraft:rail".into(),
                path: None
            }
        );
    }

    #[test]
    fn blocks_and_structures_show_themselves() {
        let session = session();
        assert_eq!(
            session.feature_visual_for_path("BP/blocks/ore.json"),
            FeatureVisual::Block {
                identifier: "demo:ore".into(),
                path: Some("BP/blocks/ore.json".into()),
            }
        );
        assert_eq!(
            session.feature_visual_for_path("BP/features/ore.json"),
            FeatureVisual::Block {
                identifier: "demo:ore".into(),
                path: Some("BP/blocks/ore.json".into()),
            }
        );
        // An engine item without an atlas icon is an engine block.
        assert_eq!(
            session.feature_visual_for_path("BP/loot_tables/mineshaft.json"),
            FeatureVisual::Block {
                identifier: "minecraft:rail".into(),
                path: None,
            }
        );
        assert_eq!(
            session.feature_visual_for_path("BP/features/stone.json"),
            FeatureVisual::Block {
                identifier: "minecraft:stone".into(),
                path: None,
            }
        );
        let tower = FeatureVisual::Structure {
            path: "BP/structures/demo/tower.mcstructure".into(),
        };
        for path in [
            "BP/worldgen/structures/tower.json",
            "BP/worldgen/template_pools/tower.json",
            "BP/structures/demo/tower.mcstructure",
        ] {
            assert_eq!(session.feature_visual_for_path(path), tower, "{path}");
        }
        assert_eq!(
            session.feature_visual_for_path("RP/missing.json"),
            FeatureVisual::None
        );
    }

    mod layered {
        use super::super::FeatureVisual;
        use crate::{
            BedrockProjectFile, BedrockProjectSettings, Layers, PackRoots, ProjectIndexSession,
            VanillaLayer,
        };
        use salp_protocol::{MinecraftEdition, VanillaVersion};

        const V: &str = "__vanilla__/stable/1.21.0/0123456789abcdef0123456789abcdef01234567/";

        fn file(path: &str, source: &str) -> BedrockProjectFile {
            BedrockProjectFile {
                path: path.into(),
                source: source.into(),
            }
        }

        fn vanilla() -> VanillaLayer {
            let session = ProjectIndexSession::from_files(
                BedrockProjectSettings::default(),
                vec![
                    file(
                        "behavior_pack/entities/cow.json",
                        r#"{"minecraft:entity":{"description":{"identifier":"minecraft:cow"}}}"#,
                    ),
                    file(
                        "behavior_pack/spawn_rules/cow.json",
                        r#"{"minecraft:spawn_rules":{"description":{"identifier":"minecraft:cow"}}}"#,
                    ),
                    file(
                        "resource_pack/entity/cow.entity.json",
                        r#"{"minecraft:client_entity":{"description":{"identifier":"minecraft:cow","geometry":{"default":"geometry.cow"},"textures":{"default":"textures/entity/cow/cow"},"animations":{"walk":"animation.quadruped.walk","look":"animation.common.look_at_target"},"spawn_egg":{"texture":"spawn_egg"}}}}"#,
                    ),
                    file(
                        "resource_pack/models/entity/cow.geo.json",
                        r#"{"format_version":"1.12.0","minecraft:geometry":[{"description":{"identifier":"geometry.cow"}}]}"#,
                    ),
                    file(
                        "resource_pack/animations/quadruped.animation.json",
                        r#"{"format_version":"1.8.0","animations":{"animation.quadruped.walk":{},"animation.common.look_at_target":{}}}"#,
                    ),
                    file("resource_pack/textures/entity/cow/cow.png", ""),
                    file(
                        "resource_pack/textures/item_texture.json",
                        r#"{"texture_data":{"apple":{"textures":"textures/items/apple"},"spawn_egg":{"textures":"textures/items/egg_cow"},"raw":{"textures":"textures/items/raw"}}}"#,
                    ),
                    file("resource_pack/textures/items/apple.png", ""),
                    file("resource_pack/textures/items/egg_cow.png", ""),
                    file("resource_pack/textures/items/raw.png", ""),
                    file(
                        "behavior_pack/blocks/ore.json",
                        r#"{"minecraft:block":{"description":{"identifier":"minecraft:ore"}}}"#,
                    ),
                ],
                PackRoots {
                    behavior_pack: Some("behavior_pack".into()),
                    resource_pack: Some("resource_pack".into()),
                    ..PackRoots::default()
                },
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

        fn project(files: Vec<BedrockProjectFile>) -> ProjectIndexSession {
            ProjectIndexSession::from_files(
                BedrockProjectSettings::default(),
                files,
                PackRoots {
                    behavior_pack: Some("BP".into()),
                    resource_pack: Some("RP".into()),
                    ..PackRoots::default()
                },
            )
        }

        fn owner(visual: FeatureVisual) -> salp_protocol::ModelAssetOwner {
            match visual {
                FeatureVisual::Model { owner } => *owner,
                other => panic!("a model: {other:?}"),
            }
        }

        #[test]
        fn a_vanilla_answer_path_finds_the_release_files_that_name_it() {
            let session = ProjectIndexSession::from_files(
                BedrockProjectSettings::default(),
                vec![
                    file(
                        "resource_pack/textures/flipbook_textures.json",
                        r#"[{"flipbook_texture":"textures/blocks/fire_0","atlas_tile":"fire_0"}]"#,
                    ),
                    file("resource_pack/textures/blocks/fire_0.png", ""),
                ],
                PackRoots {
                    behavior_pack: Some("behavior_pack".into()),
                    resource_pack: Some("resource_pack".into()),
                    ..PackRoots::default()
                },
            );
            let vanilla = VanillaLayer::new(
                VanillaVersion {
                    edition: MinecraftEdition::Stable,
                    version: "1.21.0".into(),
                    revision: "0123456789abcdef0123456789abcdef01234567".into(),
                },
                session.pack_layer(),
            );
            let project = project(Vec::new());
            let layer = project.pack_layer();
            let layers = Layers::new(Some(&layer), Some(&vanilla));
            assert_eq!(
                layers.find(
                    "flipbookTexture",
                    "texturePath",
                    &[format!("{V}resource_pack/textures/blocks/fire_0.png")],
                    true
                ),
                [format!("{V}resource_pack/textures/flipbook_textures.json")]
            );
        }

        #[test]
        fn a_vanilla_only_owner_resolves_every_path_in_vanilla() {
            let vanilla = vanilla();
            let project = project(Vec::new());
            let layer = project.pack_layer();
            let layers = Layers::new(Some(&layer), Some(&vanilla));
            let cow = owner(super::super::feature_visual(
                &layers,
                &format!("{V}behavior_pack/spawn_rules/cow.json"),
            ));
            assert_eq!(cow.path, format!("{V}resource_pack/entity/cow.entity.json"));
            assert_eq!(
                cow.geometries[0].path.as_deref(),
                Some(format!("{V}resource_pack/models/entity/cow.geo.json").as_str())
            );
            assert_eq!(
                cow.texture_paths[0],
                format!("{V}resource_pack/textures/entity/cow/cow.png")
            );
            assert_eq!(
                cow.icon_texture_path,
                Some(format!("{V}resource_pack/textures/items/egg_cow.png"))
            );
            assert_eq!(
                cow.animation_paths,
                vec![format!(
                    "{V}resource_pack/animations/quadruped.animation.json"
                )]
            );
            assert!(cow.unresolved_animation_identifiers.is_empty());
        }

        #[test]
        fn a_project_texture_overrides_vanillas_by_pack_path_and_stem() {
            let vanilla = vanilla();
            // The project ships the texture as a TGA: the game picks it by stem.
            let project = project(vec![file("RP/textures/entity/cow/cow.tga", "")]);
            let layer = project.pack_layer();
            let layers = Layers::new(Some(&layer), Some(&vanilla));
            let cow = owner(super::super::feature_visual(
                &layers,
                &format!("{V}resource_pack/entity/cow.entity.json"),
            ));
            assert_eq!(cow.texture_paths[0], "RP/textures/entity/cow/cow.tga");
            assert_eq!(
                cow.geometries[0].path.as_deref(),
                Some(format!("{V}resource_pack/models/entity/cow.geo.json").as_str())
            );
        }

        #[test]
        fn a_project_definition_overrides_vanillas_by_identifier() {
            let vanilla = vanilla();
            let mut project = project(vec![
                file(
                    "RP/entity/my_cow.entity.json",
                    r#"{"minecraft:client_entity":{"description":{"identifier":"minecraft:cow","geometry":{"default":"geometry.cow"},"textures":{"default":"textures/entity/cow/cow"},"animations":{"walk":"animation.quadruped.walk"}}}}"#,
                ),
                file(
                    "RP/animations/walk.animation.json",
                    r#"{"format_version":"1.8.0","animations":{"animation.quadruped.walk":{}}}"#,
                ),
            ]);
            let layer = project.pack_layer();
            let layers = Layers::new(Some(&layer), Some(&vanilla));
            // Vanilla's spawn rule shows the project's client entity of its identifier.
            let cow = owner(super::super::feature_visual(
                &layers,
                &format!("{V}behavior_pack/entities/cow.json"),
            ));
            assert_eq!(cow.path, "RP/entity/my_cow.entity.json");
            // The project texture is missing: vanilla's of the same pack path shows.
            assert_eq!(
                cow.texture_paths[0],
                format!("{V}resource_pack/textures/entity/cow/cow.png")
            );
            // The redeclared animation comes from the project, vanilla's
            // geometry still resolves.
            assert_eq!(
                cow.animation_paths,
                vec!["RP/animations/walk.animation.json"]
            );
            assert_eq!(
                cow.geometries[0].path.as_deref(),
                Some(format!("{V}resource_pack/models/entity/cow.geo.json").as_str())
            );
            assert_eq!(
                layers.find(
                    "clientEntity",
                    "identifier",
                    &["minecraft:cow".into()],
                    true
                ),
                vec!["RP/entity/my_cow.entity.json"]
            );

            // An unsaved edit is the project's text: the edited texture wins.
            project.apply_file_change(
                "RP/entity/my_cow.entity.json",
                Some(r#"{"minecraft:client_entity":{"description":{"identifier":"minecraft:cow","textures":{"default":"textures/entity/cow/red"}}}}"#.into()),
            );
            project.apply_file_change("RP/textures/entity/cow/red.png", Some("".into()));
            let layer = project.pack_layer();
            let layers = Layers::new(Some(&layer), Some(&vanilla));
            let cow = owner(super::super::feature_visual(
                &layers,
                &format!("{V}behavior_pack/entities/cow.json"),
            ));
            assert_eq!(cow.texture_paths, vec!["RP/textures/entity/cow/red.png"]);
        }

        #[test]
        fn project_items_show_vanilla_atlas_icons() {
            let vanilla = vanilla();
            let project = project(vec![
                file(
                    "BP/items/apple.json",
                    r#"{"minecraft:item":{"description":{"identifier":"demo:apple"},"components":{"minecraft:icon":"apple"}}}"#,
                ),
                // A name that repeats a word of an atlas key.
                file(
                    "BP/items/raw_raw.json",
                    r#"{"minecraft:item":{"description":{"identifier":"demo:raw_raw"}}}"#,
                ),
            ]);
            let layer = project.pack_layer();
            let layers = Layers::new(Some(&layer), Some(&vanilla));
            for (path, texture) in [
                (
                    "BP/items/apple.json",
                    "resource_pack/textures/items/apple.png",
                ),
                (
                    "BP/items/raw_raw.json",
                    "resource_pack/textures/items/raw.png",
                ),
            ] {
                assert_eq!(
                    super::super::feature_visual(&layers, path),
                    FeatureVisual::Sprite {
                        texture_path: format!("{V}{texture}"),
                        frame_source: None,
                    },
                    "{path}"
                );
            }
        }

        #[test]
        fn a_vanilla_path_reads_vanillas_own_file_its_references_layered() {
            let vanilla = vanilla();
            // The project overrides the entity's pack path and the texture
            // vanilla's entity names.
            let project = project(vec![
                file(
                    "RP/entity/cow.entity.json",
                    r#"{"minecraft:client_entity":{"description":{"identifier":"minecraft:cow","textures":{"default":"textures/entity/cow/red"}}}}"#,
                ),
                file("RP/textures/entity/cow/red.png", ""),
                file("RP/textures/entity/cow/cow.png", ""),
            ]);
            let layer = project.pack_layer();
            let layers = Layers::new(Some(&layer), Some(&vanilla));
            let path = format!("{V}resource_pack/entity/cow.entity.json");
            let cow = owner(super::super::feature_visual(&layers, &path));
            assert_eq!(cow.path, path);
            assert_eq!(cow.texture_paths[0], "RP/textures/entity/cow/cow.png");
            assert_eq!(
                cow.geometries[0].path.as_deref(),
                Some(format!("{V}resource_pack/models/entity/cow.geo.json").as_str())
            );
            assert_eq!(layers.file_type(&path).as_deref(), Some("clientEntity"));
            // The project path is the project's file.
            let red = owner(super::super::feature_visual(
                &layers,
                "RP/entity/cow.entity.json",
            ));
            assert_eq!(red.texture_paths, vec!["RP/textures/entity/cow/red.png"]);
        }

        #[test]
        fn a_vanilla_block_or_texture_shows_its_own_file_where_the_project_overrides_it() {
            let vanilla = vanilla();
            let project = project(vec![
                file(
                    "BP/blocks/ore.json",
                    r#"{"minecraft:block":{"description":{"identifier":"demo:other"}}}"#,
                ),
                file("RP/textures/items/apple.png", ""),
            ]);
            let layer = project.pack_layer();
            let layers = Layers::new(Some(&layer), Some(&vanilla));
            let block = format!("{V}behavior_pack/blocks/ore.json");
            assert_eq!(
                super::super::feature_visual(&layers, &block),
                FeatureVisual::Block {
                    identifier: "minecraft:ore".into(),
                    path: Some(block.clone()),
                }
            );
            let apple = format!("{V}resource_pack/textures/items/apple.png");
            assert_eq!(
                super::super::feature_visual(&layers, &apple),
                FeatureVisual::Sprite {
                    texture_path: apple.clone(),
                    frame_source: None,
                }
            );
        }

        #[test]
        fn a_vanilla_group_keeps_its_seed_and_layers_its_members() {
            let vanilla = vanilla();
            // The project overrides the seed's pack path and one member's.
            let project = project(vec![
                file(
                    "RP/entity/cow.entity.json",
                    r#"{"minecraft:client_entity":{"description":{"identifier":"demo:other"}}}"#,
                ),
                file("RP/textures/entity/cow/cow.png", ""),
            ]);
            let layer = project.pack_layer();
            let layers = Layers::new(Some(&layer), Some(&vanilla));
            let seed = format!("{V}resource_pack/entity/cow.entity.json");
            let group = layers.feature_group(&seed);
            let path_of = |role: &str, kind: &str| {
                group
                    .members
                    .iter()
                    .find(|member| member.role == role && member.kind == kind)
                    .map(|member| member.path.clone())
            };
            assert_eq!(group.seed_path.as_deref(), Some(seed.as_str()));
            assert_eq!(path_of("seed", "clientEntity"), Some(seed.clone()));
            assert_eq!(
                path_of("asset", "texture").as_deref(),
                Some("RP/textures/entity/cow/cow.png")
            );
            assert_eq!(
                path_of("connected", "geometry"),
                Some(format!("{V}resource_pack/models/entity/cow.geo.json"))
            );
        }

        #[test]
        fn every_file_cache_data_falls_back_to_vanilla_paths_like_one_files() {
            let vanilla = vanilla();
            // The project's atlas names an image only vanilla ships.
            let project = project(vec![
                file(
                    "BP/items/apple.json",
                    r#"{"minecraft:item":{"description":{"identifier":"demo:apple"},"components":{"minecraft:icon":"apple"}}}"#,
                ),
                file(
                    "RP/textures/item_texture.json",
                    r#"{"texture_data":{"apple":{"textures":"textures/items/apple"}}}"#,
                ),
            ]);
            let layer = project.pack_layer();
            let layers = Layers::new(Some(&layer), Some(&vanilla));
            let one = layers.cache_data("item", Some("BP/items/apple.json"), Some("texturePath"));
            let every = layers.cache_data("item", None, Some("texturePath"));
            let apple = format!("{V}resource_pack/textures/items/apple.png");
            assert_eq!(one["texturePath"], vec![apple.clone()]);
            assert!(every["texturePath"].contains(&apple), "{every:?}");
            assert!(
                every["texturePath"]
                    .iter()
                    .all(|value| !value.starts_with("RP/textures/items/apple")),
                "{every:?}"
            );
        }

        fn release(files: Vec<BedrockProjectFile>) -> VanillaLayer {
            VanillaLayer::new(
                VanillaVersion {
                    edition: MinecraftEdition::Stable,
                    version: "1.21.0".into(),
                    revision: "0123456789abcdef0123456789abcdef01234567".into(),
                },
                ProjectIndexSession::from_files(
                    BedrockProjectSettings::default(),
                    files,
                    PackRoots {
                        behavior_pack: Some("behavior_pack".into()),
                        resource_pack: Some("resource_pack".into()),
                        ..PackRoots::default()
                    },
                )
                .pack_layer(),
            )
        }

        #[test]
        fn shared_files_merge_by_record_project_records_first() {
            let vanilla = release(vec![
                file(
                    "resource_pack/textures/terrain_texture.json",
                    r#"{"texture_data":{"stone":{"textures":"textures/blocks/stone"},"dirt":{"textures":"textures/blocks/dirt"}}}"#,
                ),
                file("resource_pack/textures/blocks/stone.png", ""),
                file("resource_pack/textures/blocks/dirt.png", ""),
                file(
                    "resource_pack/blocks.json",
                    r#"{"format_version":"1.1.0","stone":{"textures":"stone"},"dirt":{"textures":"dirt"}}"#,
                ),
                file(
                    "resource_pack/sounds/sound_definitions.json",
                    r#"{"sound_definitions":{"mob.cow.say":{"sounds":["sounds/mob/cow/say"]},"mob.pig.say":{"sounds":["sounds/mob/pig/say"]}}}"#,
                ),
            ]);
            // The project's files at the same pack paths redeclare one record each.
            let project = project(vec![
                file(
                    "RP/textures/terrain_texture.json",
                    r#"{"texture_data":{"stone":{"textures":"textures/blocks/my_stone"}}}"#,
                ),
                file("RP/textures/blocks/my_stone.png", ""),
                file(
                    "RP/blocks.json",
                    r#"{"format_version":"1.1.0","stone":{"textures":"my_stone"}}"#,
                ),
                file(
                    "RP/sounds/sound_definitions.json",
                    r#"{"sound_definitions":{"mob.cow.say":{"sounds":["sounds/my_cow"]}}}"#,
                ),
            ]);
            let layer = project.pack_layer();
            let layers = Layers::new(Some(&layer), Some(&vanilla));
            let atlas = format!("{V}resource_pack/textures/terrain_texture.json");
            let find = |kind: &str, key: &str, value: &str| {
                layers.find(kind, key, &[value.to_owned()], true)
            };

            // Finds: vanilla's records the project leaves alone stay in play.
            assert_eq!(
                find("terrainTexture", "texture", "dirt"),
                vec![atlas.clone()]
            );
            assert_eq!(
                find("terrainTexture", "texture", "stone"),
                vec!["RP/textures/terrain_texture.json"]
            );
            assert_eq!(
                find("clientBlock", "identifier", "dirt"),
                vec![format!("{V}resource_pack/blocks.json")]
            );
            assert_eq!(
                find("clientBlock", "identifier", "stone"),
                vec!["RP/blocks.json"]
            );
            assert_eq!(
                find("soundDefinition", "identifier", "mob.pig.say"),
                vec![format!("{V}resource_pack/sounds/sound_definitions.json")]
            );
            // A value inside a redeclared record is the project's.
            assert!(find(
                "terrainTexture",
                "texturePath",
                "resource_pack/textures/blocks/stone.png"
            )
            .is_empty());

            // Cache data: every key, the project's record of a shared key.
            let keys = layers.cache_data("terrainTexture", None, Some("texture"));
            assert_eq!(keys["texture"], vec!["stone", "dirt"]);
            let paths = layers.cache_data("terrainTexture", None, Some("texturePath"));
            assert_eq!(
                paths["texturePath"],
                vec![
                    "RP/textures/blocks/my_stone.png".to_owned(),
                    format!("{V}resource_pack/textures/blocks/dirt.png"),
                ]
            );
            let blocks = layers.cache_data("clientBlock", None, None);
            assert_eq!(blocks["identifier"], vec!["stone", "dirt"]);
            assert_eq!(blocks["texture"], vec!["my_stone", "dirt"]);
            let sounds = layers.cache_data("soundDefinition", None, Some("identifier"));
            assert_eq!(sounds["identifier"], vec!["mob.cow.say", "mob.pig.say"]);
            // The release's own file still reads whole.
            let own = layers.cache_data("terrainTexture", Some(&atlas), Some("texture"));
            assert_eq!(own["texture"], vec!["dirt", "stone"]);
        }

        #[test]
        fn a_project_seed_group_includes_the_vanilla_files_it_references() {
            let vanilla = vanilla();
            let project = project(vec![file(
                "RP/entity/cow.entity.json",
                r#"{"minecraft:client_entity":{"description":{"identifier":"demo:cow","geometry":{"default":"geometry.cow"},"textures":{"default":"textures/entity/cow/cow"},"animations":{"walk":"animation.quadruped.walk"}}}}"#,
            )]);
            let layer = project.pack_layer();
            let layers = Layers::new(Some(&layer), Some(&vanilla));
            let group = layers.feature_group("RP/entity/cow.entity.json");
            let path_of = |kind: &str| {
                group
                    .members
                    .iter()
                    .find(|member| member.kind == kind)
                    .map(|member| member.path.clone())
            };
            assert_eq!(
                group.seed_path.as_deref(),
                Some("RP/entity/cow.entity.json")
            );
            assert_eq!(
                path_of("clientEntity").as_deref(),
                Some("RP/entity/cow.entity.json")
            );
            assert_eq!(
                path_of("geometry"),
                Some(format!("{V}resource_pack/models/entity/cow.geo.json"))
            );
            assert_eq!(
                path_of("clientAnimation"),
                Some(format!(
                    "{V}resource_pack/animations/quadruped.animation.json"
                ))
            );
            assert_eq!(
                path_of("texture"),
                Some(format!("{V}resource_pack/textures/entity/cow/cow.png"))
            );
        }

        #[test]
        fn texture_references_resolve_by_stem_project_first_with_block_suffixes() {
            let mut files = vec![file(
                "resource_pack/textures/blocks/leaves_oak_opaque.png",
                "",
            )];
            files.push(file("resource_pack/textures/blocks/stone.png", ""));
            files.push(file("resource_pack/textures/blocks/glass.tga", ""));
            let vanilla = VanillaLayer::new(
                VanillaVersion {
                    edition: MinecraftEdition::Stable,
                    version: "1.21.0".into(),
                    revision: "0123456789abcdef0123456789abcdef01234567".into(),
                },
                ProjectIndexSession::from_files(
                    BedrockProjectSettings::default(),
                    files,
                    PackRoots {
                        behavior_pack: Some("behavior_pack".into()),
                        resource_pack: Some("resource_pack".into()),
                        ..PackRoots::default()
                    },
                )
                .pack_layer(),
            );
            let project = project(vec![file("RP/textures/blocks/stone.tga", "")]);
            let layer = project.pack_layer();
            let layers = Layers::new(Some(&layer), Some(&vanilla));
            let resolve = |reference: &str| layers.texture_file(reference);
            // The project's file of the stem wins, in any image format.
            assert_eq!(
                resolve("textures/blocks/stone").as_deref(),
                Some("RP/textures/blocks/stone.tga")
            );
            assert_eq!(
                resolve("textures/blocks/stone.png").as_deref(),
                Some("RP/textures/blocks/stone.tga")
            );
            // Vanilla's, by stem; block textures fall back to `_opaque`.
            assert_eq!(
                resolve("textures/blocks/glass"),
                Some(format!("{V}resource_pack/textures/blocks/glass.tga"))
            );
            assert_eq!(
                resolve("textures/blocks/leaves_oak"),
                Some(format!(
                    "{V}resource_pack/textures/blocks/leaves_oak_opaque.png"
                ))
            );
            // A vanilla path is the release's own file.
            assert_eq!(
                resolve(&format!("{V}resource_pack/textures/blocks/stone")),
                Some(format!("{V}resource_pack/textures/blocks/stone.png"))
            );
            assert_eq!(resolve("textures/items/leaves_oak"), None);
            // Without a release, the project answers alone.
            let alone = Layers::new(Some(&layer), None);
            assert_eq!(
                alone.texture_file("textures/blocks/stone").as_deref(),
                Some("RP/textures/blocks/stone.tga")
            );
            assert_eq!(alone.texture_file("textures/blocks/glass"), None);
        }
    }
}
