//! The bundled Blockbench extension builds a `.bbmodel` into the Bedrock
//! geometry, textures and animations it holds, the way Blockbench exports
//! them, and never writes the project file itself.
use super::common::*;

const CONFIG: &str = r#"{
    "name": "t",
    "packs": { "resourcePack": "RP" },
    "salp": { "build": { "loaders": [
        { "name": "json", "include": ["**/*.json"] },
        { "name": "bbmodel", "include": ["**/*.bbmodel"] }
    ] } }
}"#;

const COW: &str = include_str!("fixtures/cow.bbmodel");

async fn build(files: &[(&str, &str)]) -> Result<Arc<MemFs>, String> {
    build_plugin(files, CONFIG, BuildMode::Production).await
}

async fn written(output: &MemFs) -> Vec<String> {
    let mut paths = output
        .walk_files(Utf8Path::new("out/RP"))
        .await
        .unwrap()
        .into_iter()
        .map(|path| path.to_string())
        .collect::<Vec<_>>();
    paths.sort();
    paths
}

#[tokio::test]
async fn bbmodel_builds_geometry_textures_and_animations() {
    let output = build(&[("RP/models/entity/cow.bbmodel", COW)])
        .await
        .unwrap();
    assert_eq!(
        written(&output).await,
        [
            "out/RP/animations/entity/cow.animation.json",
            "out/RP/models/entity/cow.geo.json",
            "out/RP/textures/entity/cow.png",
        ]
    );
    let png = output
        .read(Utf8Path::new("out/RP/textures/entity/cow.png"))
        .await
        .unwrap();
    assert_eq!(&png[..8], b"\x89PNG\r\n\x1a\n");

    let geometry = json_of(&output, "out/RP/models/entity/cow.geo.json").await;
    assert_eq!(
        geometry,
        serde_json::json!({
            "format_version": "1.21.0",
            "minecraft:geometry": [{
                "description": {
                    "identifier": "geometry.demo_cow",
                    "texture_width": 64,
                    "texture_height": 32,
                    "visible_bounds_width": 2,
                    "visible_bounds_height": 3.5,
                    "visible_bounds_offset": [0, 1.25, 0]
                },
                "bones": [
                    { "name": "bb_main", "pivot": [0, 0, 0], "cubes": [
                        { "origin": [-1, 0, 0], "size": [1, 1, 1], "uv": {} }
                    ] },
                    { "name": "body", "pivot": [0, 19, 2], "rotation": [-90, 0, 0], "cubes": [
                        { "origin": [-6, 10, -7], "size": [12, 10, 18], "uv": [18, 4] }
                    ] },
                    {
                        "name": "head",
                        "parent": "body",
                        "pivot": [-3, 20, -8],
                        "binding": "q.item_slot_to_bone_name(c.item_slot)",
                        "cubes": [{
                            "origin": [-1.1, 22, -9],
                            "size": [0.1, 1.3, 1],
                            "inflate": 0.25,
                            "pivot": [-1, 22, -8],
                            "rotation": [-10, -20, 30],
                            "uv": {
                                "north": { "uv": [0, 0], "uv_size": [1, 2] },
                                "up": {
                                    "uv": [6, 7],
                                    "uv_size": [-2, -3],
                                    "uv_rotation": 90,
                                    "material_instance": "glow"
                                }
                            }
                        }],
                        "locators": {
                            "lead": { "offset": [-2, 18, -8], "rotation": [0, -45, 0] },
                            "tail": [0, 12, 10]
                        }
                    }
                ]
            }]
        })
    );

    let animations = json_of(&output, "out/RP/animations/entity/cow.animation.json").await;
    assert_eq!(
        animations,
        serde_json::json!({
            "format_version": "1.8.0",
            "animations": { "animation.cow.walk": {
                "loop": true,
                "animation_length": 1,
                "bones": { "head": {
                    "rotation": {
                        "0.0": [-10, "-(math.sin(q.anim_time * 90) * 5)", 0],
                        "0.5": [10, 0, 2]
                    },
                    "position": [-1, 2, 3],
                    "scale": 2
                } },
                "sound_effects": { "0.25": { "effect": "mob.cow.step" } },
                "timeline": { "0.0": "v.walking = 1;" }
            } }
        })
    );
}

#[tokio::test]
async fn bbmodel_options_skip_textures_and_animations() {
    let config = CONFIG.replace(
        r#"{ "name": "bbmodel", "include": ["**/*.bbmodel"] }"#,
        r#"{ "name": "bbmodel", "include": ["**/*.bbmodel"], "options": { "textures": false, "animations": false } }"#,
    );
    let source = Arc::new(MemFs::with_files([(
        "RP/models/cow.bbmodel",
        COW.as_bytes(),
    )]));
    let output = Arc::new(MemFs::new());
    let pipeline = plugin_pipeline(&source).await;
    let options = folder_options(BuildMode::Production);
    build_project(source, output.clone(), &config, options, &pipeline)
        .await
        .unwrap();
    assert_eq!(written(&output).await, ["out/RP/models/cow.geo.json"]);
}

#[tokio::test]
async fn bbmodel_outside_a_models_folder_is_an_error() {
    let error = build(&[("RP/cow.bbmodel", COW)]).await.unwrap_err();
    assert!(error.contains("models folder"), "unexpected error: {error}");
}

/// The index sees what a project unwraps to: the geometry and animations as
/// JSON, and the texture by its presence, each read from the `.bbmodel`.
#[tokio::test]
async fn bbmodel_outputs_are_indexed_where_they_land() {
    let source = Arc::new(MemFs::with_files([(
        "RP/models/entity/cow.bbmodel",
        COW.as_bytes(),
    )]));
    let pipeline = plugin_pipeline(&source).await;
    let config = salp_project_config::parse_project_config(CONFIG).unwrap();
    let (_, session) = ProjectSession::start(
        source,
        Arc::new(MemFs::new()),
        &config,
        BuildOptions {
            targets: salp_project_config::TargetPlan::folder("out"),
            no_cache: true,
            ..Default::default()
        },
        &pipeline,
    )
    .await
    .unwrap();
    let (outputs, _) = session.effective_outputs(false);
    let mut indexed = outputs
        .iter()
        .map(|output| {
            assert!(output.authored.is_none());
            assert_eq!(output.inputs[0].0, "RP/models/entity/cow.bbmodel");
            (output.path.as_str(), output.text.is_empty())
        })
        .collect::<Vec<_>>();
    indexed.sort();
    assert_eq!(
        indexed,
        [
            ("RP/animations/entity/cow.animation.json", false),
            ("RP/models/entity/cow.geo.json", false),
            ("RP/textures/entity/cow.png", true),
        ]
    );
}

/// Without a saved box, the bounds cover the posed cubes the way
/// Blockbench's export measures them: a model is never culled while any of
/// it is on screen.
#[tokio::test]
async fn bbmodel_visible_bounds_cover_the_posed_model() {
    // A 32-pixel cube, and a thin one that a 90° bone rotation stands upright.
    let model = r#"{
        "meta": {"format_version": "5.0", "box_uv": true},
        "elements": [
            {"uuid": "big", "from": [-16, 0, -16], "to": [16, 32, 16], "origin": [0, 0, 0]},
            {"uuid": "arm", "from": [0, 0, 0], "to": [1, 1, 48], "origin": [0, 0, 0]}
        ],
        "groups": [{"uuid": "g", "name": "arm", "origin": [0, 0, 0], "rotation": [-90, 0, 0]}],
        "outliner": ["big", {"uuid": "g", "children": ["arm"]}]
    }"#;
    let output = build(&[("RP/models/big.bbmodel", model)]).await.unwrap();
    let geometry = json_of(&output, "out/RP/models/big.geo.json").await;
    let description = &geometry["minecraft:geometry"][0]["description"];
    // Measured 8 pixels off center, as Blockbench does: x and z reach 24,
    // and the upright arm reaches 56 high.
    assert_eq!(description["visible_bounds_width"], 3);
    assert_eq!(description["visible_bounds_height"], 4.5);
    assert_eq!(
        description["visible_bounds_offset"],
        serde_json::json!([0, 1.75, 0])
    );
}
