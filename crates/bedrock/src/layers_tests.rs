//! Definitions answered over the project layered on a vanilla release.

use salp_bedrock_catalog::{BedrockProjectSettings, PackRoots};
use salp_protocol::{MinecraftEdition, VanillaVersion};

use crate::{BedrockProjectFile, DefinitionTargetPath, Layers, ProjectIndexSession, VanillaLayer};

const V: &str = "__vanilla__/stable/1.21.0/0123456789abcdef0123456789abcdef01234567/";
const GEOMETRY: &str = "/minecraft:client_entity/description/geometry/default";

fn file(path: &str, source: &str) -> BedrockProjectFile {
    BedrockProjectFile {
        path: path.into(),
        source: source.into(),
    }
}

fn entity(identifier: &str, geometry: &str) -> String {
    format!(
        r#"{{"format_version":"1.10.0","minecraft:client_entity":{{"description":{{"identifier":"{identifier}","geometry":{{"default":"{geometry}"}}}}}}}}"#
    )
}

fn geometry(identifier: &str) -> String {
    format!(
        r#"{{"format_version":"1.12.0","minecraft:geometry":[{{"description":{{"identifier":"{identifier}"}}}}]}}"#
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

fn vanilla() -> VanillaLayer {
    let session = session(
        vec![
            file(
                "resource_pack/entity/bee.entity.json",
                &entity("minecraft:bee", "geometry.bee"),
            ),
            file(
                "resource_pack/models/entity/bee.geo.json",
                &geometry("geometry.bee"),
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
        session,
    )
}

fn paths(targets: Vec<DefinitionTargetPath>) -> Vec<String> {
    let mut paths: Vec<String> = targets.into_iter().map(|target| target.path).collect();
    paths.dedup();
    paths
}

fn definitions(layers: &Layers<'_>, path: &str, source: &str) -> Vec<DefinitionTargetPath> {
    let instance: serde_json::Value = serde_json::from_str(source).unwrap();
    layers.definitions(path, GEOMETRY, Some(&instance))
}

#[test]
fn an_identifier_only_vanilla_declares_resolves_to_the_release_file() {
    let source = entity("demo:bee", "geometry.bee");
    let project = session(
        vec![file("RP/entity/custom.entity.json", &source)],
        "BP",
        "RP",
    );
    let layer = project.pack_layer();
    let vanilla = vanilla();
    let layers = Layers::new(Some(&layer), Some(&vanilla));
    let targets = definitions(&layers, "RP/entity/custom.entity.json", &source);
    assert_eq!(
        paths(targets.clone()),
        vec![format!("{V}resource_pack/models/entity/bee.geo.json")]
    );
    // The target points at the declaration inside the vanilla file.
    assert!(targets.iter().all(|target| target.pointer.is_some()));
    // Without the release, the project alone has no declaration.
    let alone = Layers::new(Some(&layer), None);
    assert!(definitions(&alone, "RP/entity/custom.entity.json", &source).is_empty());
}

#[test]
fn a_project_declaration_hides_the_release_one() {
    let source = entity("demo:bee", "geometry.bee");
    let project = session(
        vec![
            file("RP/entity/custom.entity.json", &source),
            file("RP/models/entity/bee.geo.json", &geometry("geometry.bee")),
        ],
        "BP",
        "RP",
    );
    let layer = project.pack_layer();
    let vanilla = vanilla();
    let layers = Layers::new(Some(&layer), Some(&vanilla));
    assert_eq!(
        paths(definitions(
            &layers,
            "RP/entity/custom.entity.json",
            &source
        )),
        vec!["RP/models/entity/bee.geo.json".to_owned()]
    );
}

#[test]
fn a_vanilla_file_resolves_its_references_layered() {
    let vanilla = vanilla();
    let path = format!("{V}resource_pack/entity/bee.entity.json");
    let source = entity("minecraft:bee", "geometry.bee");
    let empty = session(Vec::new(), "BP", "RP");
    let layer = empty.pack_layer();
    let layers = Layers::new(Some(&layer), Some(&vanilla));
    assert_eq!(
        paths(definitions(&layers, &path, &source)),
        vec![format!("{V}resource_pack/models/entity/bee.geo.json")]
    );
    // Without a project the release answers alone.
    let alone = Layers::new(None, Some(&vanilla));
    assert_eq!(
        paths(definitions(&alone, &path, &source)),
        vec![format!("{V}resource_pack/models/entity/bee.geo.json")]
    );
    // A project geometry of that identifier wins, as it does in game.
    let project = session(
        vec![file(
            "RP/models/entity/bee.geo.json",
            &geometry("geometry.bee"),
        )],
        "BP",
        "RP",
    );
    let layer = project.pack_layer();
    let layers = Layers::new(Some(&layer), Some(&vanilla));
    assert_eq!(
        paths(definitions(&layers, &path, &source)),
        vec!["RP/models/entity/bee.geo.json".to_owned()]
    );
}

#[test]
fn a_file_reference_names_the_project_file_else_the_release_file() {
    const TEXTURE: &str = "/minecraft:client_entity/description/textures/default";
    let source = r#"{"format_version":"1.10.0","minecraft:client_entity":{"description":{"identifier":"demo:bee","textures":{"default":"textures/entity/bee"}}}}"#;
    let instance: serde_json::Value = serde_json::from_str(source).unwrap();
    let release = session(
        vec![file("resource_pack/textures/entity/bee.png", "")],
        "behavior_pack",
        "resource_pack",
    );
    let vanilla = VanillaLayer::new(vanilla().version().clone(), release);
    let project = session(
        vec![file("RP/entity/custom.entity.json", source)],
        "BP",
        "RP",
    );
    let layer = project.pack_layer();
    let layers = Layers::new(Some(&layer), Some(&vanilla));
    let targets = layers.definitions("RP/entity/custom.entity.json", TEXTURE, Some(&instance));
    assert_eq!(
        paths(targets),
        vec![format!("{V}resource_pack/textures/entity/bee.png")]
    );
    let project = session(
        vec![
            file("RP/entity/custom.entity.json", source),
            file("RP/textures/entity/bee.png", ""),
        ],
        "BP",
        "RP",
    );
    let layer = project.pack_layer();
    let layers = Layers::new(Some(&layer), Some(&vanilla));
    let targets = layers.definitions("RP/entity/custom.entity.json", TEXTURE, Some(&instance));
    assert_eq!(
        paths(targets),
        vec!["RP/textures/entity/bee.png".to_owned()]
    );
}

#[test]
fn freezing_a_release_keeps_text_without_the_editable_arena() {
    let path = "resource_pack/entity/bee.entity.json";
    let project = session(
        vec![file(path, &entity("minecraft:bee", "geometry.bee"))],
        "behavior_pack",
        "resource_pack",
    );
    let (document, tokens) = project.parsed_json(path).unwrap();
    let source = document.revision().materialize_arc().clone();
    let arena = std::sync::Arc::downgrade(&document);
    drop((document, tokens));
    let layer = VanillaLayer::new(vanilla().version().clone(), project);
    assert!(arena.upgrade().is_none());
    assert!(std::sync::Arc::ptr_eq(
        &source,
        &layer.source(path).unwrap()
    ));
}

#[test]
fn a_vanilla_layer_reads_its_indexed_text() {
    let text: std::sync::Arc<str> = geometry("geometry.bee").into();
    let vanilla = vanilla();
    assert_eq!(
        vanilla
            .source(&format!("{V}resource_pack/models/entity/bee.geo.json"))
            .as_deref(),
        Some(&*text)
    );
    assert_eq!(
        vanilla
            .source("resource_pack/models/entity/bee.geo.json")
            .as_deref(),
        Some(&*text)
    );
    assert!(vanilla
        .source("resource_pack/entity/missing.json")
        .is_none());
}

#[test]
fn root_resource_pack_resolves_texture_paths_in_both_directions() {
    let path = "textures/blocks/lamp.png";
    let project = session(vec![file(path, "")], "BP", ".").pack_layer();
    let layers = Layers::new(Some(&project), None);
    assert_eq!(
        layers.texture_file("textures/blocks/lamp").as_deref(),
        Some(path)
    );
    assert_eq!(
        project.canonical(path).as_deref(),
        Some("resource_pack/textures/blocks/lamp.png")
    );
    assert_eq!(
        project.canonical("BP/entities/a.json").as_deref(),
        Some("behavior_pack/entities/a.json")
    );
}

#[test]
fn root_resource_pack_resolves_an_entity_texture() {
    let owner = "entity/cow.entity.json";
    let project = session(
        vec![
            file(
                owner,
                r#"{"minecraft:client_entity":{"description":{"identifier":"demo:cow","textures":{"default":"textures/entity/cow"}}}}"#,
            ),
            file("textures/entity/cow.tga", ""),
        ],
        "BP",
        ".",
    );
    let assets = project.model_assets_for_path(owner);
    assert_eq!(assets.owners[0].texture_paths, ["textures/entity/cow.tga"]);
}

#[test]
fn model_assets_ignore_overridden_controllers_in_a_shared_vanilla_file() {
    let path = "RP/entity/cow.json";
    let project = session(vec![
        file(path, r#"{"minecraft:client_entity":{"description":{"identifier":"demo:cow","animations":{"a":"controller.animation.a","b":"controller.animation.b"}}}}"#),
        file("RP/animation_controllers/a.json", r#"{"animation_controllers":{"controller.animation.a":{"states":{"default":{"animations":["project"]}}}}}"#),
    ], "BP", "RP").pack_layer();
    let release = session(
        vec![
            file(
                "resource_pack/animation_controllers/shared.json",
                r#"{"animation_controllers":{
            "controller.animation.a":{"states":{"default":{"animations":["hidden"]}}},
            "controller.animation.b":{"states":{"default":{"animations":["vanilla"]}}}
        }}"#,
            ),
            file(
                "resource_pack/animation_controllers/second.json",
                r#"{"animation_controllers":{"controller.animation.b":{"states":{"default":{"animations":["other"]}}}}}"#,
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
    let assets = Layers::new(Some(&project), Some(&vanilla)).model_assets(path);
    assert_eq!(
        assets.owners[0].unresolved_animation_identifiers,
        ["other", "project", "vanilla"]
    );
}

#[test]
fn model_assets_keep_nested_clips_in_the_selected_controller_file() {
    let path = "RP/entity/cow.json";
    let project = session(
        vec![
            file(
                path,
                r#"{"minecraft:client_entity":{"description":{"identifier":"demo:cow","animations":{"a":"controller.animation.a"}}}}"#,
            ),
            file(
                "RP/animation_controllers/shared.json",
                r#"{"animation_controllers":{
            "controller.animation.a":{"states":{"default":{"animations":["controller.animation.b"]}}},
            "controller.animation.b":{"states":{"default":{"animations":["controller.animation.a","nested"]}}}
        }}"#,
            ),
        ],
        "BP",
        "RP",
    );
    let assets = project.model_assets_for_path(path);
    assert_eq!(
        assets.owners[0].unresolved_animation_identifiers,
        ["nested"]
    );
}

#[test]
fn feature_group_omits_shadowed_vanilla_sound_records() {
    let release = session(
        vec![file(
            "resource_pack/sounds/sound_definitions.json",
            r#"{"sound_definitions":{"a":{"sounds":["sounds/a"]},"b":{"sounds":["sounds/b"]}}}"#,
        )],
        "behavior_pack",
        "resource_pack",
    );
    let vanilla = VanillaLayer::new(vanilla().version().clone(), release);
    let project = session(
        vec![
            file(
                "RP/entity/custom.entity.json",
                r#"{"minecraft:client_entity":{"description":{"identifier":"demo:animal","sound_effects":{"ambient":"a","hurt":"b"}}}}"#,
            ),
            file(
                "RP/sounds/sound_definitions.json",
                r#"{"sound_definitions":{"a":{"sounds":["sounds/override"]}}}"#,
            ),
        ],
        "BP",
        "RP",
    );
    let layer = project.pack_layer();
    let layers = Layers::new(Some(&layer), Some(&vanilla));
    let group = layers.feature_group("RP/entity/custom.entity.json");
    for (path, key) in [
        ("RP/sounds/sound_definitions.json".to_owned(), "a"),
        (
            format!("{V}resource_pack/sounds/sound_definitions.json"),
            "b",
        ),
    ] {
        let catalog = group.members.iter().find(|m| m.path == path).unwrap();
        let keys = catalog
            .records
            .as_ref()
            .unwrap()
            .iter()
            .map(|record| record.key.as_str())
            .collect::<Vec<_>>();
        assert_eq!(keys, [key], "{path}");
    }
}

#[test]
fn nested_controller_paths_follow_the_project_override() {
    check_nested_controller_paths(false);
    check_nested_controller_paths(true);
}

fn check_nested_controller_paths(shared: bool) {
    let parent = "controller.animation.parent";
    let child = "controller.animation.child";
    let controller = |name: &str, next: &str| {
        serde_json::json!({"format_version":"1.10.0","animation_controllers":{
            (name):{"states":{"default":{"animations":[next]}}}
        }})
        .to_string()
    };
    let mut files = vec![file(
        "resource_pack/animation_controllers/parent.json",
        &controller(parent, child),
    )];
    if shared {
        files[0] = file(
            "resource_pack/animation_controllers/parent.json",
            r#"{"format_version":"1.10.0","animation_controllers":{
                "controller.animation.parent":{"states":{"default":{"animations":["controller.animation.child"]}}},
                "controller.animation.child":{"states":{"default":{"animations":["vanilla_clip"]}}}
            }}"#,
        );
    } else {
        files.push(file(
            "resource_pack/animation_controllers/child.json",
            &controller(child, "vanilla_clip"),
        ));
    }
    let release = session(files, "behavior_pack", "resource_pack");
    let vanilla = VanillaLayer::new(vanilla().version().clone(), release);
    let owner = "RP/entity/demo.json";
    let mut project = session(
        vec![file(
            owner,
            r#"{"format_version":"1.10.0","minecraft:client_entity":{"description":{"identifier":"demo:a","animations":{"move":"controller.animation.parent"}}}}"#,
        )],
        "BP",
        "RP",
    );
    for overridden in [false, true] {
        let path = "RP/animation_controllers/override.json";
        if overridden {
            project.apply_file_change(path, Some(controller(child, "project_clip").into()));
        }
        let layer = project.pack_layer();
        let assets = Layers::new(Some(&layer), Some(&vanilla)).model_assets(owner);
        let selected = &assets.owners[0];
        let expected = if overridden {
            path.to_string()
        } else if shared {
            format!("{V}resource_pack/animation_controllers/parent.json")
        } else {
            format!("{V}resource_pack/animation_controllers/child.json")
        };
        assert!(
            selected.animation_controller_paths.contains(&expected),
            "{selected:?}"
        );
        if overridden {
            // The preview takes the first matching definition.
            assert_eq!(selected.animation_controller_paths[0], path, "{selected:?}");
        }
        assert_eq!(
            selected.unresolved_animation_identifiers,
            [if overridden {
                "project_clip"
            } else {
                "vanilla_clip"
            }]
        );
    }
}

#[test]
fn nested_controller_paths_keep_layer_file_order() {
    let owner = "RP/entity/demo.json";
    let first = "RP/animation_controllers/a.json";
    let second = "RP/animation_controllers/b.json";
    let project = session(
        vec![
            file(
                owner,
                r#"{"format_version":"1.10.0","minecraft:client_entity":{"description":{"identifier":"demo:a","animations":{"start":"controller.animation.a","end":"controller.animation.z"}}}}"#,
            ),
            file(
                first,
                r#"{"format_version":"1.10.0","animation_controllers":{
                "controller.animation.z":{"states":{"default":{"animations":["earlier"]}}}
            }}"#,
            ),
            file(
                second,
                r#"{"format_version":"1.10.0","animation_controllers":{
                "controller.animation.a":{"states":{"default":{"animations":["controller.animation.z"]}}},
                "controller.animation.z":{"states":{"default":{"animations":["later"]}}}
            }}"#,
            ),
        ],
        "BP",
        "RP",
    );
    let layer = project.pack_layer();
    let assets = Layers::new(Some(&layer), None).model_assets(owner);
    assert_eq!(assets.owners[0].animation_controller_paths, [first, second]);
}
