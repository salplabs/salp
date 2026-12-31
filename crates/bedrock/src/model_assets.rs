//! Model preview assets: the geometries, textures and animations each model
//! owner binds, answered from the layered lightning stores in one pass. Every
//! path is resolved project first, then vanilla (see [`Layers`]).

use crate::layers::Layers;
use std::collections::BTreeSet;

pub use salp_protocol::{ModelAssetOwner, ModelAssets, ModelGeometryBinding};

const OWNER_TYPES: [&str; 3] = ["clientEntity", "block", "attachable"];
const ANIMATED_OWNER_TYPES: [&str; 2] = ["clientEntity", "attachable"];

/// Resolve the model owners of `path`, an answer path of `layers`. Owners
/// seed themselves; entity, geometry and client-animation seeds list the
/// owners that reference them; a texture lists the entities, attachables and,
/// through its terrain atlas keys, blocks that draw it.
pub(crate) fn model_assets(layers: &Layers, path: &str) -> ModelAssets {
    let Some(kind) = crate::feature_visual::file_kind(layers, path) else {
        return ModelAssets::default();
    };
    let seed_identifiers = if kind == "texture" {
        layers
            .terrain_keys(path)
            .into_iter()
            .map(|key| key.key)
            .collect()
    } else {
        layers.values(&kind, path, "identifier")
    };
    let owner_paths = match kind.as_str() {
        "clientEntity" | "block" | "attachable" => vec![resolved(layers, path)],
        "entity" => find(
            layers,
            &ANIMATED_OWNER_TYPES,
            "identifier",
            &seed_identifiers,
        ),
        "geometry" => find(
            layers,
            &OWNER_TYPES,
            "geometryIdentifier",
            &seed_identifiers,
        ),
        "clientAnimation" => find(
            layers,
            &ANIMATED_OWNER_TYPES,
            "animationIdentifier",
            &seed_identifiers,
        ),
        "texture" => {
            let mut owners = find(
                layers,
                &ANIMATED_OWNER_TYPES,
                "texturePath",
                &layers.image_references(path),
            );
            let textures = layers.values_named("block", "texture", &seed_identifiers);
            owners.extend(find(layers, &["block"], "texture", &textures));
            owners
        }
        _ => Vec::new(),
    };
    let owner_paths = newest_first(layers, owner_paths);
    ModelAssets {
        seed_kind: Some(kind),
        seed_identifiers,
        owners: owner_paths
            .iter()
            .filter_map(|owner| model_asset_owner(layers, owner))
            .collect(),
    }
}

/// The path an owner is answered at: a vanilla file the project overrides
/// is the project file.
fn resolved(layers: &Layers, path: &str) -> String {
    match layers.locate(path) {
        Some((source, local)) => match source {
            crate::layers::Source::Project => local,
            crate::layers::Source::Vanilla => layers.output(source, &local),
        },
        None => path.to_owned(),
    }
}

fn model_asset_owner(layers: &Layers, path: &str) -> Option<ModelAssetOwner> {
    let kind = layers.file_type(path)?;
    let default_geometry = layers.values(&kind, path, "defaultGeometryIdentifier");
    let mut geometries: Vec<ModelGeometryBinding> = layers
        .values(&kind, path, "geometryIdentifier")
        .into_iter()
        .map(|identifier| ModelGeometryBinding {
            path: layers
                .find(
                    "geometry",
                    "identifier",
                    std::slice::from_ref(&identifier),
                    false,
                )
                .into_iter()
                .next(),
            identifier,
        })
        .collect();
    if let Some(index) = default_geometry.first().and_then(|default| {
        geometries
            .iter()
            .position(|binding| &binding.identifier == default)
    }) {
        geometries[..=index].rotate_right(1);
    }
    let icon_texture_path = crate::feature_visual::owner_icon(layers, &kind, path);
    let mut texture_paths = layers.values(&kind, path, "texturePath");
    if let Some(icon) = &icon_texture_path {
        if let Some(index) = texture_paths.iter().position(|texture| texture == icon) {
            texture_paths[index..].rotate_left(1);
        }
    }
    if let Some(index) = layers
        .values(&kind, path, "defaultTexturePath")
        .first()
        .and_then(|default| texture_paths.iter().position(|texture| texture == default))
    {
        texture_paths[..=index].rotate_right(1);
    }
    let animation_identifiers = if kind == "block" {
        Vec::new()
    } else {
        layers.values(&kind, path, "animationIdentifier")
    };
    let short_names: BTreeSet<String> = if kind == "block" {
        BTreeSet::new()
    } else {
        layers
            .values(&kind, path, "animationReference")
            .into_iter()
            .collect()
    };
    let Animations {
        paths: animation_paths,
        controller_paths: animation_controller_paths,
        unresolved: unresolved_animation_identifiers,
    } = animations(layers, &animation_identifiers, &short_names);
    let render_controller_identifiers = if kind == "block" {
        Vec::new()
    } else {
        // The value table sorts and deduplicates. The rows retain owner order.
        layers
            .entry(path)?
            .2
            .rows_for_key("renderControllerIdentifier")
            .map(|row| row.value.to_owned())
            .collect()
    };
    let (render_controller_paths, unresolved_render_controller_identifiers) =
        render_controllers(layers, &render_controller_identifiers);
    Some(ModelAssetOwner {
        path: path.to_owned(),
        texture_paths,
        icon_texture_path,
        kind,
        geometries,
        animation_identifiers,
        animation_paths,
        unresolved_animation_identifiers,
        animation_controller_paths,
        render_controller_identifiers,
        render_controller_paths,
        unresolved_render_controller_identifiers,
    })
}

/// The files declaring an owner's render controllers, and the identifiers
/// none declares.
fn render_controllers(layers: &Layers, identifiers: &[String]) -> (Vec<String>, Vec<String>) {
    if identifiers.is_empty() {
        return (Vec::new(), Vec::new());
    }
    let mut paths = layers.find("renderController", "identifier", identifiers, true);
    let mut seen = BTreeSet::new();
    paths.retain(|path| seen.insert(path.clone()));
    let declared: BTreeSet<String> = paths
        .iter()
        .flat_map(|path| layers.values("renderController", path, "identifier"))
        .collect();
    let unresolved = identifiers
        .iter()
        .filter(|identifier| !declared.contains(*identifier))
        .cloned()
        .collect();
    (paths, unresolved)
}

struct Animations {
    paths: Vec<String>,
    controller_paths: Vec<String>,
    unresolved: Vec<String>,
}

/// Clips named directly, plus clips named by the animation controllers an
/// owner declares; identifiers no layer declares are reported back. A state
/// names clips by the owner's short names (`graze`), which resolve through
/// the owner's `animations` map to identifiers it already names.
fn animations(
    layers: &Layers,
    identifiers: &[String],
    short_names: &BTreeSet<String>,
) -> Animations {
    if identifiers.is_empty() {
        return Animations {
            paths: Vec::new(),
            controller_paths: Vec::new(),
            unresolved: Vec::new(),
        };
    }
    let mut declared = BTreeSet::new();
    let mut referenced = BTreeSet::new();
    let mut project_paths = BTreeSet::new();
    let mut vanilla_paths = BTreeSet::new();
    let mut pending = std::collections::VecDeque::from(identifiers.to_vec());
    // Resolve each reachable ID in the layers, including project overrides
    // of controllers declared alongside their vanilla parents.
    while let Some(id) = pending.pop_front() {
        if declared.contains(&id) {
            continue;
        }
        for path in layers.find(
            "clientAnimationController",
            "identifier",
            std::slice::from_ref(&id),
            true,
        ) {
            let Some((source, _, entry)) = layers.entry(&path) else {
                continue;
            };
            match source {
                crate::layers::Source::Project => project_paths.insert(path),
                crate::layers::Source::Vanilla => vanilla_paths.insert(path),
            };
            declared.insert(id.clone());
            for name in crate::project_index::controller_references(entry, &id) {
                if short_names.contains(name) || declared.contains(name) {
                    continue;
                }
                if referenced.insert(name.to_owned()) {
                    pending.push_back(name.to_owned());
                }
            }
        }
    }
    // A vanilla file can also define a controller overridden in the
    // project. The preview uses the first definition in file order.
    let controller_paths = project_paths.into_iter().chain(vanilla_paths).collect();
    referenced.retain(|id| !declared.contains(id));
    let referenced: Vec<String> = referenced.into_iter().collect();
    let mut paths = layers.find("clientAnimation", "identifier", identifiers, true);
    if !referenced.is_empty() {
        paths.extend(layers.find("clientAnimation", "identifier", &referenced, true));
    }
    let mut seen = BTreeSet::new();
    paths.retain(|path| seen.insert(path.clone()));
    for path in &paths {
        declared.extend(layers.values("clientAnimation", path, "identifier"));
    }
    let mut unresolved = Vec::new();
    for identifier in identifiers.iter().chain(&referenced) {
        if !declared.contains(identifier) && !unresolved.contains(identifier) {
            unresolved.push(identifier.clone());
        }
    }
    Animations {
        paths,
        controller_paths,
        unresolved,
    }
}

/// Owners in the order the game picks them: a pack keeps old definitions of
/// an identifier (`donkey_v1` to `donkey_v3`) and the game uses the one with
/// the highest `min_engine_version`; one without counts as oldest.
fn newest_first(layers: &Layers, mut paths: Vec<String>) -> Vec<String> {
    if paths.len() < 2 {
        return paths;
    }
    let version = |path: &String| -> Vec<u32> {
        layers
            .file_type(path)
            .map(|kind| layers.values(&kind, path, "minEngineVersion"))
            .and_then(|found| found.into_iter().next())
            .map(|version| {
                version
                    .split('.')
                    .map(|part| part.trim().parse().unwrap_or(0))
                    .collect()
            })
            .unwrap_or_default()
    };
    let mut keyed: Vec<(Vec<u32>, String)> =
        paths.drain(..).map(|path| (version(&path), path)).collect();
    keyed.sort_by(|left, right| right.0.cmp(&left.0));
    keyed.into_iter().map(|(_, path)| path).collect()
}

fn find(layers: &Layers, kinds: &[&str], key: &str, matches: &[String]) -> Vec<String> {
    if matches.is_empty() {
        return Vec::new();
    }
    let kinds: Vec<String> = kinds.iter().map(|kind| (*kind).to_owned()).collect();
    let mut paths = layers.find_multiple(&kinds, key, matches, true);
    let mut seen = BTreeSet::new();
    paths.retain(|path| seen.insert(path.clone()));
    paths
}

#[cfg(test)]
mod tests {
    use super::{ModelAssets, ModelGeometryBinding};
    use crate::{
        BedrockProjectFile, BedrockProjectSettings, Layers, PackRoots, ProjectIndexSession,
        VanillaLayer,
    };
    use salp_protocol::{MinecraftEdition, VanillaVersion};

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
                    "RP/entity/cow.entity.json",
                    r#"{"minecraft:client_entity":{"description":{"identifier":"demo:cow","geometry":{"default":"geometry.cow","baby":"geometry.cow.baby"},"textures":{"default":"textures/entity/cow"},"animations":{"walk":"animation.cow.walk","move":"controller.animation.cow.move","look":"animation.common.look_at_target"},"render_controllers":["controller.render.cow",{"controller.render.cow_saddle":"q.is_saddled"}]}}}"#,
                ),
                file(
                    "RP/models/entity/cow.geo.json",
                    r#"{"format_version":"1.12.0","minecraft:geometry":[{"description":{"identifier":"geometry.cow"}}]}"#,
                ),
                file(
                    "RP/animations/cow.animation.json",
                    r#"{"format_version":"1.8.0","animations":{"animation.cow.walk":{},"animation.cow.graze":{}}}"#,
                ),
                file(
                    "RP/animation_controllers/cow.controller.json",
                    r#"{"format_version":"1.10.0","animation_controllers":{"controller.animation.cow.move":{"states":{"default":{"animations":["graze",{"walk":"q.is_moving"}]}}}}}"#,
                ),
                file(
                    "RP/render_controllers/cow.render_controllers.json",
                    r#"{"format_version":"1.8.0","render_controllers":{"controller.render.cow":{}}}"#,
                ),
                file("RP/textures/entity/cow.png", ""),
            ],
            PackRoots {
                behavior_pack: Some("BP".into()),
                resource_pack: Some("RP".into()),
                ..PackRoots::default()
            },
        )
    }

    #[test]
    fn entities_show_the_definition_the_game_picks() {
        let file = |path: &str, source: &str| BedrockProjectFile {
            path: path.into(),
            source: source.into(),
        };
        let client = |version: &str, geometry: &str| {
            format!(
                r#"{{"minecraft:client_entity":{{"description":{{"identifier":"demo:donkey",{version}"geometry":{{"default":"{geometry}"}}}}}}}}"#
            )
        };
        let session = ProjectIndexSession::from_files(
            BedrockProjectSettings::default(),
            vec![
                file(
                    "BP/entities/donkey.json",
                    r#"{"minecraft:entity":{"description":{"identifier":"demo:donkey"}}}"#,
                ),
                file(
                    "RP/entity/donkey_v1.entity.json",
                    &client("", "geometry.horse"),
                ),
                file(
                    "RP/entity/donkey_v3.entity.json",
                    &client(r#""min_engine_version":"1.17.10","#, "geometry.horse.v3"),
                ),
                file(
                    "RP/entity/donkey_v2.entity.json",
                    &client(r#""min_engine_version":"1.2.6","#, "geometry.horse.v2"),
                ),
            ],
            PackRoots {
                behavior_pack: Some("BP".into()),
                resource_pack: Some("RP".into()),
                ..PackRoots::default()
            },
        );
        let owners: Vec<String> = session
            .model_assets_for_path("BP/entities/donkey.json")
            .owners
            .into_iter()
            .map(|owner| owner.path)
            .collect();
        assert_eq!(
            owners,
            [
                "RP/entity/donkey_v3.entity.json",
                "RP/entity/donkey_v2.entity.json",
                "RP/entity/donkey_v1.entity.json"
            ]
        );
    }

    #[test]
    fn an_entity_finds_a_geometry_that_inherits() {
        let file = |path: &str, source: &str| BedrockProjectFile {
            path: path.into(),
            source: source.into(),
        };
        let session = ProjectIndexSession::from_files(
            Default::default(),
            vec![
                file(
                    "BP/entities/witch.json",
                    r#"{"minecraft:entity":{"description":{"identifier":"demo:witch"}}}"#,
                ),
                file(
                    "RP/entity/witch.json",
                    r#"{"minecraft:client_entity":{"description":{"identifier":"demo:witch","geometry":{"default":"geometry.witch"}}}}"#,
                ),
                file(
                    "RP/models/entity/witch.json",
                    r#"{"format_version":"1.8.0","geometry.witch:geometry.villager":{"bones":[]}}"#,
                ),
            ],
            PackRoots {
                behavior_pack: Some("BP".into()),
                resource_pack: Some("RP".into()),
                ..Default::default()
            },
        );
        let geometry = "RP/models/entity/witch.json";
        assert_eq!(
            session
                .model_assets_for_path("BP/entities/witch.json")
                .owners[0]
                .geometries,
            [ModelGeometryBinding {
                identifier: "geometry.witch".into(),
                path: Some(geometry.into()),
            }]
        );
        let seed = session.model_assets_for_path(geometry);
        assert_eq!(seed.seed_identifiers, ["geometry.witch"]);
        assert_eq!(seed.owners[0].path, "RP/entity/witch.json");
    }

    #[test]
    fn model_assets_keep_render_controllers_in_owner_order() {
        let path = "RP/entity/cow.json";
        let project = ProjectIndexSession::from_files(Default::default(),
            vec![BedrockProjectFile {
                path: path.into(),
                source: r#"{"minecraft:client_entity":{"description":{"identifier":"demo:cow","render_controllers":["controller.render.z",{"controller.render.a":"q.is_saddled"}]}}}"#.into(),
            }], PackRoots {resource_pack: Some("RP".into()), ..Default::default()});
        let assets = project.model_assets_for_path(path);
        assert_eq!(
            assets.owners[0].render_controller_identifiers,
            ["controller.render.z", "controller.render.a"]
        );
    }

    #[test]
    fn model_assets_only_follow_the_named_animation_controller() {
        let mut project = session();
        let path = "RP/animation_controllers/cow.controller.json";
        project.apply_file_change(
            path,
            Some(
                r#"{"format_version":"1.10.0","animation_controllers":{
            "controller.animation.cow.move":{"states":{"default":{"animations":["graze"]}}},
            "controller.animation.other":{"states":{"default":{"animations":["foreign"]}}}
        }}"#
                .into(),
            ),
        );
        let assets = project.model_assets_for_path("RP/entity/cow.entity.json");
        assert_eq!(
            assets.owners[0].unresolved_animation_identifiers,
            ["animation.common.look_at_target", "graze"]
        );
    }

    #[test]
    fn owners_bind_geometries_textures_and_controller_animations() {
        let assets = session().model_assets_for_path("RP/entity/cow.entity.json");
        assert_eq!(assets.seed_kind.as_deref(), Some("clientEntity"));
        let [owner] = assets.owners.as_slice() else {
            panic!("one owner: {assets:?}");
        };
        assert_eq!(owner.path, "RP/entity/cow.entity.json");
        assert_eq!(
            owner.geometries,
            [
                ModelGeometryBinding {
                    identifier: "geometry.cow".into(),
                    path: Some("RP/models/entity/cow.geo.json".into()),
                },
                ModelGeometryBinding {
                    identifier: "geometry.cow.baby".into(),
                    path: None,
                },
            ]
        );
        assert_eq!(owner.texture_paths, ["RP/textures/entity/cow.png"]);
        assert_eq!(owner.animation_paths, ["RP/animations/cow.animation.json"]);
        assert_eq!(
            owner.animation_identifiers,
            [
                "animation.common.look_at_target",
                "animation.cow.walk",
                "controller.animation.cow.move"
            ]
        );
        assert_eq!(
            owner.animation_controller_paths,
            ["RP/animation_controllers/cow.controller.json"]
        );
        // `walk` is the owner's short name for a clip it names; `graze` is
        // neither a short name nor a declared identifier.
        assert_eq!(
            owner.unresolved_animation_identifiers,
            ["animation.common.look_at_target", "graze"]
        );
        assert_eq!(
            owner.render_controller_identifiers,
            ["controller.render.cow", "controller.render.cow_saddle"]
        );
        assert_eq!(
            owner.render_controller_paths,
            ["RP/render_controllers/cow.render_controllers.json"]
        );
        assert_eq!(
            owner.unresolved_render_controller_identifiers,
            ["controller.render.cow_saddle"]
        );
    }

    #[test]
    fn textures_list_the_entities_and_blocks_that_draw_them() {
        let file = |path: &str, source: &str| BedrockProjectFile {
            path: path.into(),
            source: source.into(),
        };
        let index = |files, behavior: &str, resource: &str| {
            ProjectIndexSession::from_files(
                BedrockProjectSettings::default(),
                files,
                PackRoots {
                    behavior_pack: Some(behavior.into()),
                    resource_pack: Some(resource.into()),
                    ..PackRoots::default()
                },
            )
        };
        let entity = |identifier: &str, texture: &str| {
            format!(
                r#"{{"minecraft:client_entity":{{"description":{{"identifier":"{identifier}","textures":{{"default":"{texture}"}}}}}}}}"#
            )
        };
        let project = index(
            vec![
                file("RP/textures/entity/pig.png", ""),
                file("RP/textures/blocks/lamp.png", ""),
                file(
                    "RP/textures/terrain_texture.json",
                    r#"{"texture_data":{"demo:lamp":{"textures":"textures/blocks/lamp"}}}"#,
                ),
                file(
                    "RP/entity/cow.entity.json",
                    &entity("demo:cow", "textures/entity/cow"),
                ),
                file(
                    "BP/blocks/lamp.json",
                    r#"{"minecraft:block":{"description":{"identifier":"demo:lamp"},"components":{"minecraft:geometry":"geometry.lamp","minecraft:material_instances":{"*":{"texture":"demo:lamp"}}}}}"#,
                ),
            ],
            "BP",
            "RP",
        );
        let release = index(
            vec![
                file("resource_pack/textures/entity/pig.tga", ""),
                file("resource_pack/textures/entity/cow.png", ""),
                file(
                    "resource_pack/entity/pig.entity.json",
                    &entity("minecraft:pig", "textures/entity/pig"),
                ),
            ],
            "behavior_pack",
            "resource_pack",
        );
        let vanilla = VanillaLayer::new(
            VanillaVersion {
                edition: MinecraftEdition::Stable,
                version: "1.21.0".into(),
                revision: "0123456789abcdef0123456789abcdef01234567".into(),
            },
            release,
        );
        let pack = project.pack_layer();
        let layers = Layers::new(Some(&pack), Some(&vanilla));
        let owners = |path: &str| -> Vec<String> {
            layers
                .model_assets(path)
                .owners
                .into_iter()
                .map(|owner| owner.path)
                .collect()
        };
        let in_vanilla = |path: &str| vanilla.resource_path(path);
        assert_eq!(
            owners("RP/textures/blocks/lamp.png"),
            ["BP/blocks/lamp.json"]
        );
        // The project's image replaces the one the vanilla entity names.
        assert_eq!(
            owners("RP/textures/entity/pig.png"),
            [in_vanilla("resource_pack/entity/pig.entity.json")]
        );
        // A project entity draws a vanilla image it has no copy of.
        assert_eq!(
            owners(&in_vanilla("resource_pack/textures/entity/cow.png")),
            ["RP/entity/cow.entity.json"]
        );
    }

    #[test]
    fn a_geometry_lists_the_block_that_draws_it_in_any_form() {
        let block = |name: &str, body: &str| BedrockProjectFile {
            path: format!("BP/blocks/{name}.json"),
            source: format!(
                r#"{{"minecraft:block":{{"description":{{"identifier":"demo:{name}"}},{body}}}}}"#
            )
            .into(),
        };
        let mut files = vec![
            block(
                "named",
                r#""components":{"minecraft:geometry":"geometry.named"}"#,
            ),
            block(
                "object",
                r#""components":{"minecraft:geometry":{"identifier":"geometry.object"}}"#,
            ),
            block(
                "permuted",
                r#""components":{},"permutations":[{"condition":"true","components":{"minecraft:geometry":"geometry.permuted"}}]"#,
            ),
        ];
        for name in ["named", "object", "permuted", "unused"] {
            files.push(BedrockProjectFile {
                path: format!("RP/models/blocks/{name}.geo.json"),
                source: format!(
                    r#"{{"minecraft:geometry":[{{"description":{{"identifier":"geometry.{name}"}}}}]}}"#
                )
                .into(),
            });
        }
        let session = ProjectIndexSession::from_files(
            BedrockProjectSettings::default(),
            files,
            PackRoots {
                behavior_pack: Some("BP".into()),
                resource_pack: Some("RP".into()),
                ..PackRoots::default()
            },
        );
        let owners = |name: &str| -> Vec<(String, String)> {
            session
                .model_assets_for_path(&format!("RP/models/blocks/{name}.geo.json"))
                .owners
                .into_iter()
                .map(|owner| (owner.kind, owner.path))
                .collect()
        };
        for name in ["named", "object", "permuted"] {
            assert_eq!(
                owners(name),
                [("block".into(), format!("BP/blocks/{name}.json"))]
            );
        }
        assert_eq!(owners("unused"), []);
    }

    #[test]
    fn entity_geometry_and_animation_seeds_list_their_owners() {
        let session = session();
        for (path, kind, identifiers) in [
            ("BP/entities/cow.json", "entity", vec!["demo:cow"]),
            (
                "RP/models/entity/cow.geo.json",
                "geometry",
                vec!["geometry.cow"],
            ),
            (
                "RP/animations/cow.animation.json",
                "clientAnimation",
                vec!["animation.cow.graze", "animation.cow.walk"],
            ),
        ] {
            let assets = session.model_assets_for_path(path);
            assert_eq!(assets.seed_kind.as_deref(), Some(kind));
            assert_eq!(assets.seed_identifiers, identifiers);
            let owners: Vec<_> = assets
                .owners
                .iter()
                .map(|owner| owner.path.as_str())
                .collect();
            assert_eq!(owners, ["RP/entity/cow.entity.json"], "{path}");
        }
        assert_eq!(
            session.model_assets_for_path("RP/missing.json"),
            ModelAssets::default()
        );
    }
}
