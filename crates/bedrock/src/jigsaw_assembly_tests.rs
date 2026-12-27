use indexmap::IndexMap;

use salp_bedrock_formats::NbtCompound;

use super::*;

fn depth_one_files(extra: impl IntoIterator<Item = JigsawProjectFile>) -> Vec<JigsawProjectFile> {
    let mut files = vec![
                JigsawProjectFile {
                    path: "BP/worldgen/structures/root.json".into(),
                    source: r#"{"minecraft:jigsaw":{"description":{"identifier":"demo:root"},"start_pool":"demo:start","max_depth":1}}"#.into(),
                },
                JigsawProjectFile {
                    path: "BP/worldgen/template_pools/start.json".into(),
                    source: r#"{"minecraft:template_pool":{"description":{"identifier":"demo:start"},"elements":[{"element":{"element_type":"minecraft:single_pool_element","location":"demo/root"},"weight":1}]}}"#.into(),
                },
    ];
    files.extend(extra);
    files
}

fn block(name: &str) -> McStructureBlock {
    McStructureBlock {
        name: name.into(),
        states: NbtCompound::new(),
        version: 18168865,
    }
}

pub(crate) fn piece(
    solid: (&str, u32),
    connector_x: u32,
    facing: i32,
    connector: &[(&str, &str)],
) -> Vec<u8> {
    let mut document = McStructureDocument::create(
        McStructureSize { x: 2, y: 1, z: 1 },
        McStructureBlock::air(),
    )
    .unwrap();
    document.set_block(solid.1, 0, 0, block(solid.0)).unwrap();
    let mut states = NbtCompound::new();
    states.insert("facing_direction".into(), NbtTag::Int(facing));
    document
        .set_block(
            connector_x,
            0,
            0,
            McStructureBlock {
                name: "minecraft:jigsaw".into(),
                states,
                version: 18168865,
            },
        )
        .unwrap();
    let mut root = document.to_root();
    let positions = root
        .get_mut("structure")
        .and_then(NbtTag::as_compound_mut)
        .and_then(|value| value.get_mut("palette"))
        .and_then(NbtTag::as_compound_mut)
        .and_then(|value| value.get_mut("default"))
        .and_then(NbtTag::as_compound_mut)
        .and_then(|value| value.get_mut("block_position_data"))
        .and_then(NbtTag::as_compound_mut)
        .unwrap();
    let mut entity = IndexMap::new();
    for (key, value) in connector {
        entity.insert((*key).into(), NbtTag::String((*value).into()));
    }
    entity.insert("final_state".into(), NbtTag::String("minecraft:air".into()));
    let mut position = IndexMap::new();
    position.insert("block_entity_data".into(), NbtTag::Compound(entity));
    positions.insert(connector_x.to_string(), NbtTag::Compound(position));
    McStructureDocument::from_root(root)
        .unwrap()
        .to_bytes()
        .unwrap()
}

#[test]
fn assembles_connected_pieces_through_the_pack_index() {
    let root = piece(
        ("minecraft:stone", 0),
        1,
        5,
        &[("target", "demo:door"), ("target_pool", "demo:children")],
    );
    let child = piece(("minecraft:gold_block", 1), 0, 4, &[("name", "demo:door")]);
    let result = assemble_project_jigsaw_preview(
            r#"{"name":"demo","packs":{"behaviorPack":"BP"},"salp":{}}"#,
            "BP/worldgen/structures/root.json",
            depth_one_files([
                JigsawProjectFile {
                    path: "BP/worldgen/template_pools/children.json".into(),
                    source: r#"{"minecraft:template_pool":{"description":{"identifier":"demo:children"},"elements":[{"element":{"element_type":"minecraft:single_pool_element","location":"demo/child"},"weight":1}]}}"#.into(),
                },
            ]),
            vec![
                JigsawStructureFile { path: "BP/structures/demo/root.mcstructure".into(), bytes: root },
                JigsawStructureFile { path: "BP/structures/demo/child.mcstructure".into(), bytes: child },
            ],
            42,
            None,
        )
        .unwrap();
    assert_eq!(result.piece_count, 2);
    assert_eq!(result.preview.size, McStructureSize { x: 4, y: 1, z: 1 });
    let names = result
        .preview
        .pick_blocks
        .iter()
        .map(|pick| {
            result.preview.palette[pick.palette_index as usize]
                .name
                .as_str()
        })
        .collect::<BTreeSet<_>>();
    assert_eq!(
        names,
        BTreeSet::from(["minecraft:gold_block", "minecraft:stone"])
    );
}

#[test]
fn same_seed_produces_the_same_weighted_start_piece() {
    let first = piece(("minecraft:stone", 0), 1, 5, &[]);
    let second = piece(("minecraft:gold_block", 0), 1, 5, &[]);
    let run = || {
        assemble_project_jigsaw_preview(
                r#"{"name":"demo","packs":{"behaviorPack":"BP"},"salp":{}}"#,
                "BP/worldgen/structures/root.json",
                vec![
                    JigsawProjectFile { path: "BP/worldgen/structures/root.json".into(), source: r#"{"minecraft:jigsaw":{"description":{"identifier":"demo:root"},"start_pool":"demo:start"}}"#.into() },
                    JigsawProjectFile { path: "BP/worldgen/template_pools/start.json".into(), source: r#"{"minecraft:template_pool":{"description":{"identifier":"demo:start"},"elements":[{"element":{"element_type":"minecraft:single_pool_element","location":"demo/first"},"weight":1},{"element":{"element_type":"minecraft:single_pool_element","location":"demo/second"},"weight":3}]}}"#.into() },
                ],
                vec![
                    JigsawStructureFile { path: "BP/structures/demo/first.mcstructure".into(), bytes: first.clone() },
                    JigsawStructureFile { path: "BP/structures/demo/second.mcstructure".into(), bytes: second.clone() },
                ],
                7,
                None,
            ).unwrap().preview
    };
    assert_eq!(run().palette, run().palette);
    assert_eq!(run().primary_block_indices, run().primary_block_indices);
}

fn assert_stone_replaced_by_gold(result: &JigsawPreviewResult) {
    let names = result
        .preview
        .palette
        .iter()
        .map(|block| block.name.as_str())
        .collect::<BTreeSet<_>>();
    assert!(names.contains("minecraft:gold_block"));
    assert!(!names.contains("minecraft:stone"));
}

#[test]
fn resolves_pool_aliases_and_applies_processor_rules() {
    let root = piece(("minecraft:stone", 0), 1, 5, &[]);
    let result = assemble_project_jigsaw_preview(
            r#"{"name":"demo","packs":{"behaviorPack":"BP"},"salp":{}}"#,
            "BP/worldgen/structures/root.json",
            vec![
                JigsawProjectFile {
                    path: "BP/worldgen/structures/root.json".into(),
                    source: r#"{"minecraft:jigsaw":{"description":{"identifier":"demo:root"},"start_pool":"demo:alias","pool_aliases":[{"alias":"demo:alias","target":"demo:start"}]}}"#.into(),
                },
                JigsawProjectFile {
                    path: "BP/worldgen/template_pools/start.json".into(),
                    source: r#"{"minecraft:template_pool":{"description":{"identifier":"demo:start"},"elements":[{"element":{"element_type":"minecraft:single_pool_element","location":"demo/root","processors":"demo:processors"},"weight":1}]}}"#.into(),
                },
                JigsawProjectFile {
                    path: "BP/worldgen/processors/processors.json".into(),
                    source: r#"{"minecraft:processor_list":{"description":{"identifier":"demo:processors"},"processors":[{"processor_type":"minecraft:rule","rules":[{"input_predicate":{"predicate_type":"minecraft:block_match","block":"minecraft:stone"},"output_state":{"name":"minecraft:gold_block"}}]}]}}"#.into(),
                },
            ],
            vec![JigsawStructureFile {
                path: "BP/structures/demo/root.mcstructure".into(),
                bytes: root,
            }],
            42,
            None,
        )
        .unwrap();
    assert_stone_replaced_by_gold(&result);
    let definition = &result.graph.as_ref().unwrap().structures[0];
    assert_eq!(definition.pool_aliases["demo:alias"], ["demo:start"]);
    assert_eq!(definition.pools, ["demo:start"]);
}

#[test]
fn structure_set_reports_the_selected_definition_even_when_assembly_fails() {
    let (mut files, structures) = two_piece_project("demo:children");
    files.push(JigsawProjectFile {
        path: "BP/worldgen/structures/other.json".into(),
        source: r#"{"minecraft:jigsaw":{"description":{"identifier":"demo:other"},"start_pool":"demo:missing"}}"#.into(),
    });
    files.push(JigsawProjectFile {
        path: "BP/worldgen/structure_sets/set.json".into(),
        source: r#"{"minecraft:structure_set":{"description":{"identifier":"demo:set"},"structures":[{"structure":"demo:root","weight":1},{"structure":"demo:other","weight":1}]}}"#.into(),
    });
    let results = (0..32)
        .map(|seed| {
            assemble_project_jigsaw_preview(
                r#"{"name":"demo","packs":{"behaviorPack":"BP"},"salp":{}}"#,
                "BP/worldgen/structure_sets/set.json",
                files.clone(),
                structures.clone(),
                seed,
                None,
            )
            .unwrap()
        })
        .collect::<Vec<_>>();
    let success = results
        .iter()
        .find(|result| result.error.is_none())
        .unwrap();
    assert_eq!(
        success.structure_path.as_deref(),
        Some("BP/worldgen/structures/root.json")
    );
    assert!(!success.pieces.is_empty());
    let failed = results
        .iter()
        .find(|result| result.error.is_some())
        .unwrap();
    assert_eq!(
        failed.structure_path.as_deref(),
        Some("BP/worldgen/structures/other.json")
    );
    assert!(failed.pieces.is_empty());
}

#[test]
fn graph_preserves_random_grouped_and_chained_alias_targets() {
    let (mut files, structures) = two_piece_project("demo:random");
    let mut source: serde_json::Value = serde_json::from_str(&files[0].source).unwrap();
    source["minecraft:jigsaw"]["pool_aliases"] = serde_json::json!([
        {"alias": "demo:random", "targets": [
            {"data": "demo:grouped", "weight": 1},
            {"data": "demo:ignored", "weight": 0}
        ]},
        {"groups": [
            {"weight": 1, "data": [{"alias": "demo:grouped", "target": "demo:chain"}]},
            {"weight": 1, "data": [{"alias": "demo:grouped", "target": "demo:children"}]},
            {"weight": 0, "data": [{"alias": "demo:ignored_group", "target": "demo:ignored"}]}
        ]},
        {"alias": "demo:chain", "target": "demo:children"}
    ]);
    files[0].source = source.to_string();
    let result = assemble_project_jigsaw_preview(
        r#"{"name":"demo","packs":{"behaviorPack":"BP"},"salp":{}}"#,
        "BP/worldgen/structures/root.json",
        files,
        structures,
        42,
        None,
    )
    .unwrap();
    let definition = &result.graph.as_ref().unwrap().structures[0];
    assert_eq!(definition.pool_aliases["demo:random"], ["demo:grouped"]);
    assert_eq!(
        definition.pool_aliases["demo:grouped"],
        ["demo:chain", "demo:children"]
    );
    assert_eq!(definition.pool_aliases["demo:chain"], ["demo:children"]);
    assert!(!definition.pool_aliases.contains_key("demo:ignored_group"));
    assert_eq!(definition.pools, ["demo:start", "demo:children"]);
}

#[test]
fn position_predicates_use_structure_relative_coordinates() {
    let root = piece(("minecraft:stone", 0), 1, 5, &[]);
    let result = assemble_project_jigsaw_preview(
            r#"{"name":"demo","packs":{"behaviorPack":"BP"},"salp":{}}"#,
            "BP/worldgen/structures/root.json",
            vec![
                JigsawProjectFile {
                    path: "BP/worldgen/structures/root.json".into(),
                    source: r#"{"minecraft:jigsaw":{"description":{"identifier":"demo:root"},"start_pool":"demo:start","start_height":{"type":"constant","value":{"absolute":10}}}}"#.into(),
                },
                JigsawProjectFile {
                    path: "BP/worldgen/template_pools/start.json".into(),
                    source: r#"{"minecraft:template_pool":{"description":{"identifier":"demo:start"},"elements":[{"element":{"element_type":"minecraft:single_pool_element","location":"demo/root","processors":"demo:processors"},"weight":1}]}}"#.into(),
                },
                JigsawProjectFile {
                    path: "BP/worldgen/processors/processors.json".into(),
                    source: r#"{"minecraft:processor_list":{"description":{"identifier":"demo:processors"},"processors":[{"processor_type":"minecraft:rule","rules":[{"input_predicate":{"predicate_type":"minecraft:block_match","block":"minecraft:stone"},"position_predicate":{"predicate_type":"minecraft:axis_aligned_linear_pos","axis":"y","min_chance":1,"min_dist":0,"max_chance":0,"max_dist":1},"output_state":{"name":"minecraft:gold_block"}}]}]}}"#.into(),
                },
            ],
            vec![JigsawStructureFile {
                path: "BP/structures/demo/root.mcstructure".into(),
                bytes: root,
            }],
            42,
            None,
        )
        .unwrap();
    assert_stone_replaced_by_gold(&result);
}

#[test]
fn reports_a_missing_start_jigsaw_name() {
    let root = piece(("minecraft:stone", 0), 1, 5, &[("name", "demo:present")]);
    let result = assemble_project_jigsaw_preview(
            r#"{"name":"demo","packs":{"behaviorPack":"BP"},"salp":{}}"#,
            "BP/worldgen/structures/root.json",
            vec![
                JigsawProjectFile {
                    path: "BP/worldgen/structures/root.json".into(),
                    source: r#"{"minecraft:jigsaw":{"description":{"identifier":"demo:root"},"start_pool":"demo:start","start_jigsaw_name":"demo:missing"}}"#.into(),
                },
                JigsawProjectFile {
                    path: "BP/worldgen/template_pools/start.json".into(),
                    source: r#"{"minecraft:template_pool":{"description":{"identifier":"demo:start"},"elements":[{"element":{"element_type":"minecraft:single_pool_element","location":"demo/root"},"weight":1}]}}"#.into(),
                },
            ],
            vec![JigsawStructureFile {
                path: "BP/structures/demo/root.mcstructure".into(),
                bytes: root,
            }],
            42,
            None,
        )
        .unwrap();
    assert!(result.diagnostics.iter().any(|diagnostic| {
        diagnostic
            .message
            .contains("start_jigsaw_name `demo:missing`")
    }));
}

#[test]
fn places_structure_template_features_from_feature_pool_elements() {
    let root = piece(
        ("minecraft:stone", 0),
        1,
        5,
        &[
            ("target", "demo:feature_connector"),
            ("target_pool", "demo:features"),
        ],
    );
    let feature = piece(("minecraft:gold_block", 0), 1, 5, &[]);
    let result = assemble_project_jigsaw_preview(
            r#"{"name":"demo","packs":{"behaviorPack":"BP"},"salp":{}}"#,
            "BP/worldgen/structures/root.json",
            depth_one_files([
                JigsawProjectFile {
                    path: "BP/worldgen/template_pools/features.json".into(),
                    source: r#"{"minecraft:template_pool":{"description":{"identifier":"demo:features"},"elements":[{"element":{"element_type":"minecraft:feature_pool_element","feature":"demo:feature"},"weight":1}]}}"#.into(),
                },
                JigsawProjectFile {
                    path: "BP/features/feature.json".into(),
                    source: r#"{"minecraft:structure_template_feature":{"description":{"identifier":"demo:feature"},"structure_name":"demo/feature","facing_direction":"north"}}"#.into(),
                },
            ]),
            vec![
                JigsawStructureFile {
                    path: "BP/structures/demo/root.mcstructure".into(),
                    bytes: root,
                },
                JigsawStructureFile {
                    path: "BP/structures/demo/feature.mcstructure".into(),
                    bytes: feature,
                },
            ],
            42,
            None,
        )
        .unwrap();
    assert_eq!(result.piece_count, 2);
    assert!(result
        .preview
        .palette
        .iter()
        .any(|block| block.name == "minecraft:gold_block"));
}

#[test]
fn diagnoses_omitted_vanilla_feature_pool_elements() {
    let root = piece(
        ("minecraft:stone", 0),
        1,
        5,
        &[
            ("target", "demo:feature_connector"),
            ("target_pool", "demo:features"),
        ],
    );
    let result = assemble_project_jigsaw_preview(
            r#"{"name":"demo","packs":{"behaviorPack":"BP"},"salp":{}}"#,
            "BP/worldgen/structures/root.json",
            depth_one_files([
                JigsawProjectFile {
                    path: "BP/worldgen/template_pools/features.json".into(),
                    source: r#"{"minecraft:template_pool":{"description":{"identifier":"demo:features"},"elements":[{"element":{"element_type":"minecraft:feature_pool_element","feature":"minecraft:oak"},"weight":1}]}}"#.into(),
                },
            ]),
            vec![JigsawStructureFile {
                path: "BP/structures/demo/root.mcstructure".into(),
                bytes: root,
            }],
            42,
            None,
        )
        .unwrap();
    assert_eq!(result.piece_count, 1);
    assert!(result.diagnostics.iter().any(|diagnostic| {
        diagnostic.message.contains("minecraft:oak") && diagnostic.message.contains("omitted")
    }));
}

#[test]
fn selects_a_jigsaw_structure_from_a_structure_set_preview() {
    let root = piece(("minecraft:emerald_block", 0), 1, 5, &[]);
    let result = assemble_project_jigsaw_preview(
            r#"{"name":"demo","packs":{"behaviorPack":"BP"},"salp":{}}"#,
            "BP/worldgen/structure_sets/demo.json",
            vec![
                JigsawProjectFile {
                    path: "BP/worldgen/structures/root.json".into(),
                    source: r#"{"minecraft:jigsaw":{"description":{"identifier":"demo:root"},"start_pool":"demo:start"}}"#.into(),
                },
                JigsawProjectFile {
                    path: "BP/worldgen/template_pools/start.json".into(),
                    source: r#"{"minecraft:template_pool":{"description":{"identifier":"demo:start"},"elements":[{"element":{"element_type":"minecraft:single_pool_element","location":"demo/root"},"weight":1}]}}"#.into(),
                },
                JigsawProjectFile {
                    path: "BP/worldgen/structure_sets/demo.json".into(),
                    source: r#"{"minecraft:structure_set":{"description":{"identifier":"demo:set"},"structures":[{"structure":"demo:root","weight":1}]}}"#.into(),
                },
            ],
            vec![JigsawStructureFile {
                path: "BP/structures/demo/root.mcstructure".into(),
                bytes: root,
            }],
            42,
            None,
        )
        .unwrap();
    assert_eq!(result.piece_count, 1);
    assert!(result
        .preview
        .palette
        .iter()
        .any(|block| block.name == "minecraft:emerald_block"));
}

#[test]
fn capped_processors_limit_replacements_across_the_piece() {
    let mut document = McStructureDocument::create(
        McStructureSize { x: 2, y: 1, z: 1 },
        McStructureBlock::air(),
    )
    .unwrap();
    document
        .set_block(0, 0, 0, block("minecraft:stone"))
        .unwrap();
    document
        .set_block(1, 0, 0, block("minecraft:stone"))
        .unwrap();
    let result = assemble_project_jigsaw_preview(
            r#"{"name":"demo","packs":{"behaviorPack":"BP"},"salp":{}}"#,
            "BP/worldgen/structures/root.json",
            vec![
                JigsawProjectFile {
                    path: "BP/worldgen/structures/root.json".into(),
                    source: r#"{"minecraft:jigsaw":{"description":{"identifier":"demo:root"},"start_pool":"demo:start"}}"#.into(),
                },
                JigsawProjectFile {
                    path: "BP/worldgen/template_pools/start.json".into(),
                    source: r#"{"minecraft:template_pool":{"description":{"identifier":"demo:start"},"elements":[{"element":{"element_type":"minecraft:single_pool_element","location":"demo/root","processors":"demo:processors"},"weight":1}]}}"#.into(),
                },
                JigsawProjectFile {
                    path: "BP/worldgen/processors/processors.json".into(),
                    source: r#"{"minecraft:processor_list":{"description":{"identifier":"demo:processors"},"processors":[{"processor_type":"minecraft:capped","limit":1,"delegate":{"processor_type":"minecraft:rule","rules":[{"input_predicate":{"predicate_type":"minecraft:block_match","block":"minecraft:stone"},"output_state":{"name":"minecraft:gold_block"}}]}}]}}"#.into(),
                },
            ],
            vec![JigsawStructureFile {
                path: "BP/structures/demo/root.mcstructure".into(),
                bytes: document.to_bytes().unwrap(),
            }],
            42,
            None,
        )
        .unwrap();
    let names = result
        .preview
        .primary_block_indices
        .iter()
        .map(|index| result.preview.palette[*index as usize].name.as_str())
        .collect::<Vec<_>>();
    assert_eq!(names, ["minecraft:gold_block", "minecraft:stone"]);
}

fn two_piece_project(child_pool: &str) -> (Vec<JigsawProjectFile>, Vec<JigsawStructureFile>) {
    let root = piece(
        ("minecraft:stone", 0),
        1,
        5,
        &[("target", "demo:door"), ("target_pool", child_pool)],
    );
    let child = piece(("minecraft:gold_block", 1), 0, 4, &[("name", "demo:door")]);
    (
        vec![
            JigsawProjectFile {
                path: "BP/worldgen/structures/root.json".into(),
                source: r#"{"minecraft:jigsaw":{"description":{"identifier":"demo:root"},"start_pool":"demo:start","max_depth":3}}"#.into(),
            },
            JigsawProjectFile {
                path: "BP/worldgen/template_pools/start.json".into(),
                source: r#"{"minecraft:template_pool":{"description":{"identifier":"demo:start"},"elements":[{"element":{"element_type":"minecraft:single_pool_element","location":"demo/root"},"weight":1}]}}"#.into(),
            },
            JigsawProjectFile {
                path: "BP/worldgen/template_pools/children.json".into(),
                source: r#"{"minecraft:template_pool":{"description":{"identifier":"demo:children"},"elements":[{"element":{"element_type":"minecraft:empty_pool_element"}},{"element":{"element_type":"minecraft:single_pool_element","location":"demo/child","projection":"minecraft:terrain_matching"},"weight":2}]}}"#.into(),
            },
        ],
        vec![
            JigsawStructureFile { path: "BP/structures/demo/root.mcstructure".into(), bytes: root },
            JigsawStructureFile { path: "BP/structures/demo/child.mcstructure".into(), bytes: child },
        ],
    )
}

#[test]
fn reports_placed_pieces_connectors_and_the_pack_graph() {
    // The empty element has weight 1 of 3, so pick a seed that attaches the child.
    let result = (0..32)
        .map(|seed| {
            let (files, structures) = two_piece_project("demo:children");
            assemble_project_jigsaw_preview(
                r#"{"name":"demo","packs":{"behaviorPack":"BP"},"salp":{}}"#,
                "BP/worldgen/structures/root.json",
                files,
                structures,
                seed,
                None,
            )
            .unwrap()
        })
        .find(|result| result.piece_count == 2)
        .expect("a seed that places the child piece");
    assert!(result.error.is_none());
    let child = &result.pieces[1];
    assert_eq!(child.path, "BP/structures/demo/child.mcstructure");
    assert_eq!(child.pool, "demo:children");
    assert_eq!(child.element, Some(1));
    assert_eq!(child.parent, Some(0));
    assert_eq!(child.depth, 1);
    assert_eq!(result.connectors.len(), 2);
    assert!(result
        .connectors
        .iter()
        .all(|connector| connector.state == JigsawConnectorState::Connected));
    assert_eq!(result.pieces[0].pool, "demo:start");
    assert_eq!(result.pieces[0].min, [0, 0, 0]);

    let graph = result.graph.unwrap();
    assert_eq!(graph.behavior_pack_root, "BP");
    assert_eq!(graph.structures[0].pools, ["demo:start", "demo:children"]);
    let children = graph
        .pools
        .iter()
        .find(|pool| pool.identifier == "demo:children")
        .unwrap();
    assert_eq!(children.elements.len(), 2);
    assert_eq!(children.elements[1].index, 1);
    assert!(children.elements[1].terrain_matching);
    let root = graph
        .templates
        .iter()
        .find(|template| template.path.ends_with("root.mcstructure"))
        .unwrap();
    assert_eq!(root.size, [2, 1, 1]);
    assert_eq!(root.connectors[0].data.target, "demo:door");
    assert_eq!(root.connectors[0].facing, FaceDirection::East);
}

#[test]
fn missing_target_pools_leave_open_connectors_instead_of_failing() {
    let (files, structures) = two_piece_project("demo:missing");
    let result = assemble_project_jigsaw_preview(
        r#"{"name":"demo","packs":{"behaviorPack":"BP"},"salp":{}}"#,
        "BP/worldgen/structures/root.json",
        files,
        structures,
        0,
        None,
    )
    .unwrap();
    assert!(result.error.is_none());
    assert_eq!(result.piece_count, 1);
    assert_eq!(result.connectors[0].state, JigsawConnectorState::Open);
    assert!(result
        .diagnostics
        .iter()
        .any(|diagnostic| diagnostic.message.contains("demo:missing")));
    assert_eq!(
        result.graph.unwrap().structures[0].pools,
        ["demo:start", "demo:missing"]
    );
}

#[test]
fn depth_override_and_broken_start_pools_still_return_a_graph() {
    let (mut files, structures) = two_piece_project("demo:children");
    let result = assemble_project_jigsaw_preview(
        r#"{"name":"demo","packs":{"behaviorPack":"BP"},"salp":{}}"#,
        "BP/worldgen/structures/root.json",
        files.clone(),
        structures.clone(),
        3,
        Some(0),
    )
    .unwrap();
    assert_eq!(result.piece_count, 1);

    files[0].source = r#"{"minecraft:jigsaw":{"description":{"identifier":"demo:root"},"start_pool":"demo:nowhere","max_depth":3}}"#.into();
    let result = assemble_project_jigsaw_preview(
        r#"{"name":"demo","packs":{"behaviorPack":"BP"},"salp":{}}"#,
        "BP/worldgen/structures/root.json",
        files,
        structures,
        3,
        None,
    )
    .unwrap();
    assert!(result.error.unwrap().contains("demo:nowhere"));
    assert_eq!(result.piece_count, 0);
    assert_eq!(result.graph.unwrap().pools.len(), 2);
}

#[test]
fn set_jigsaw_writes_connector_fields_that_round_trip() {
    let bytes = piece(
        ("minecraft:stone", 0),
        1,
        5,
        &[("name", "old"), ("custom", "kept")],
    );
    let mut document = McStructureDocument::from_bytes(&bytes).unwrap();
    document
        .set_jigsaw(
            1,
            0,
            0,
            &salp_protocol::JigsawConnectorData {
                name: "demo:door".into(),
                target: "demo:hall".into(),
                target_pool: "demo:halls".into(),
                final_state: "minecraft:stone_bricks".into(),
                joint: "aligned".into(),
                selection_priority: 2,
                placement_priority: 3,
            },
        )
        .unwrap();
    let reloaded = McStructureDocument::from_bytes(&document.to_bytes().unwrap()).unwrap();
    let jigsaw = reloaded.jigsaws().into_iter().next().unwrap();
    assert_eq!(jigsaw.name, "demo:door");
    assert_eq!(jigsaw.target, "demo:hall");
    assert_eq!(jigsaw.target_pool, "demo:halls");
    assert_eq!(jigsaw.turns_into.name, "minecraft:stone_bricks");
    assert_eq!(jigsaw.joint, "aligned");
    assert_eq!(jigsaw.selection_priority, 2);
    assert_eq!(jigsaw.placement_priority, 3);
    let entity = reloaded.to_root();
    let entity = entity["structure"].as_compound().unwrap()["palette"]
        .as_compound()
        .unwrap()["default"]
        .as_compound()
        .unwrap()["block_position_data"]
        .as_compound()
        .unwrap()["1"]
        .as_compound()
        .unwrap()["block_entity_data"]
        .as_compound()
        .unwrap()
        .clone();
    assert_eq!(entity.get("custom"), Some(&NbtTag::String("kept".into())));

    // A fresh connector on a block without entity data gets the Bedrock id.
    let mut fresh = McStructureDocument::create(
        McStructureSize { x: 1, y: 1, z: 1 },
        McStructureBlock::air(),
    )
    .unwrap();
    fresh.set_block(0, 0, 0, block("minecraft:jigsaw")).unwrap();
    fresh
        .set_jigsaw(0, 0, 0, &salp_protocol::JigsawConnectorData::default())
        .unwrap();
    let reloaded = McStructureDocument::from_bytes(&fresh.to_bytes().unwrap()).unwrap();
    let jigsaw = reloaded.jigsaws().into_iter().next().unwrap();
    assert_eq!(jigsaw.joint, "rollable");
}

#[test]
fn reads_minecrafts_empty_connector_values_as_not_set() {
    let bytes = piece(
        ("minecraft:stone", 0),
        1,
        5,
        &[
            ("name", "minecraft:empty"),
            ("target", "minecraft:empty"),
            ("target_pool", "minecraft:empty"),
        ],
    );
    let jigsaws = McStructureDocument::from_bytes(&bytes).unwrap().jigsaws();
    assert_eq!(jigsaws.len(), 1);
    let jigsaw = &jigsaws[0];
    assert_eq!(
        [&jigsaw.name, &jigsaw.target, &jigsaw.target_pool],
        ["", "", ""]
    );
}

#[test]
fn newly_placed_jigsaw_blocks_are_exposed_and_can_be_named() {
    let mut document = McStructureDocument::create(
        McStructureSize { x: 2, y: 2, z: 3 },
        McStructureBlock::air(),
    )
    .unwrap();
    let mut jigsaw = block("minecraft:jigsaw");
    jigsaw
        .states
        .insert("facing_direction".into(), NbtTag::Int(5));
    document.set_block(1, 1, 2, jigsaw).unwrap();
    // Structure Studio places voxels without block entity NBT.
    assert_eq!(document.jigsaws().len(), 1);
    let bytes = document.to_bytes().unwrap();
    let (files, mut structures) = two_piece_project("demo:children");
    structures[0].bytes = bytes.clone();
    let result = assemble_project_jigsaw_preview(
        r#"{"name":"demo","packs":{"behaviorPack":"BP"},"salp":{}}"#,
        "BP/worldgen/structures/root.json",
        files,
        structures,
        0,
        None,
    )
    .unwrap();
    let graph = result.graph.unwrap();
    let template = graph
        .templates
        .iter()
        .find(|template| template.path.ends_with("/root.mcstructure"))
        .unwrap();
    assert_eq!(template.connectors.len(), 1);
    let connector = &template.connectors[0];
    assert_eq!(connector.position, [1, 1, 2]);
    assert_eq!(connector.facing, FaceDirection::East);
    assert_eq!(connector.data.name, "");
    assert_eq!(connector.data.final_state, "minecraft:air");
    assert_eq!(connector.data.joint, "rollable");

    let mut reloaded = McStructureDocument::from_bytes(&bytes).unwrap();
    reloaded
        .patch_jigsaw(
            1,
            1,
            2,
            &salp_protocol::JigsawConnectorPatch {
                name: Some("demo:new_door".into()),
                ..Default::default()
            },
        )
        .unwrap();
    let reloaded = McStructureDocument::from_bytes(&reloaded.to_bytes().unwrap()).unwrap();
    assert_eq!(reloaded.jigsaws()[0].name, "demo:new_door");
}

#[test]
fn jigsaw_discovery_keeps_authored_data_and_ignores_replaced_voxels() {
    let bytes = piece(("minecraft:stone", 0), 1, 5, &[("name", "demo:existing")]);
    let mut document = McStructureDocument::from_bytes(&bytes).unwrap();
    document
        .set_block(0, 0, 0, block("minecraft:jigsaw"))
        .unwrap();
    let connectors = document.jigsaws();
    assert_eq!(connectors.len(), 2);
    assert_eq!(connectors[0].name, "");
    assert_eq!(connectors[1].name, "demo:existing");
    document
        .set_block(1, 0, 0, block("minecraft:stone"))
        .unwrap();
    let connectors = document.jigsaws();
    assert_eq!(connectors.len(), 1);
    assert_eq!(connectors[0].x, 0);
}

#[test]
fn connector_patches_preserve_legacy_and_unknown_nbt() {
    let final_state = "minecraft:stone[\"stone_type\" = \"granite\"]";
    let bytes = piece(
        ("minecraft:stone", 0),
        1,
        5,
        &[
            ("name", "demo:door"),
            ("pool", "demo:old"),
            ("custom", "kept"),
        ],
    );
    for nested in [true, false] {
        let mut root = McStructureDocument::from_bytes(&bytes).unwrap().to_root();
        let entry = root
            .get_mut("structure")
            .unwrap()
            .as_compound_mut()
            .unwrap()
            .get_mut("palette")
            .unwrap()
            .as_compound_mut()
            .unwrap()
            .get_mut("default")
            .unwrap()
            .as_compound_mut()
            .unwrap()
            .get_mut("block_position_data")
            .unwrap()
            .as_compound_mut()
            .unwrap()
            .get_mut("1")
            .unwrap()
            .as_compound_mut()
            .unwrap();
        let mut entity = entry
            .shift_remove("block_entity_data")
            .unwrap()
            .as_compound()
            .unwrap()
            .clone();
        entity.insert("final_state".into(), NbtTag::String(final_state.into()));
        if nested {
            entry.insert("blockEntityData".into(), NbtTag::Compound(entity));
        } else {
            *entry = entity;
        }
        let mut document = McStructureDocument::from_root(root).unwrap();
        document
            .patch_jigsaw(
                1,
                0,
                0,
                &salp_protocol::JigsawConnectorPatch {
                    target: Some("demo:new".into()),
                    ..Default::default()
                },
            )
            .unwrap();
        let reloaded = McStructureDocument::from_bytes(&document.to_bytes().unwrap()).unwrap();
        let connector = &reloaded.jigsaws()[0];
        assert_eq!(connector.target, "demo:new");
        assert_eq!(connector.target_pool, "demo:old");
        let root = reloaded.to_root();
        let entry = root["structure"].as_compound().unwrap()["palette"]
            .as_compound()
            .unwrap()["default"]
            .as_compound()
            .unwrap()["block_position_data"]
            .as_compound()
            .unwrap()["1"]
            .as_compound()
            .unwrap();
        let entity = if nested {
            entry["blockEntityData"].as_compound().unwrap()
        } else {
            entry
        };
        assert_eq!(entity["custom"], NbtTag::String("kept".into()));
        assert_eq!(entity["final_state"], NbtTag::String(final_state.into()));
    }
}

#[test]
fn connectors_at_the_depth_limit_still_draw_from_fallback_pools() {
    let (mut files, structures) = two_piece_project("demo:children");
    files[2].source = r#"{"minecraft:template_pool":{"description":{"identifier":"demo:children"},"fallback":"demo:caps","elements":[]}}"#.into();
    files.push(JigsawProjectFile {
        path: "BP/worldgen/template_pools/caps.json".into(),
        source: r#"{"minecraft:template_pool":{"description":{"identifier":"demo:caps"},"elements":[{"element":{"element_type":"minecraft:single_pool_element","location":"demo/child"}}]}}"#.into(),
    });
    let result = assemble_project_jigsaw_preview(
        r#"{"name":"demo","packs":{"behaviorPack":"BP"},"salp":{}}"#,
        "BP/worldgen/structures/root.json",
        files,
        structures,
        0,
        Some(0),
    )
    .unwrap();
    assert_eq!(result.piece_count, 2);
    assert_eq!(result.pieces[1].pool, "demo:caps");
    assert_eq!(result.pieces[1].depth, 1);
}

#[test]
fn patch_jigsaw_reorients_the_block_and_keeps_connector_data() {
    let bytes = piece(
        ("minecraft:stone", 0),
        1,
        5,
        &[("name", "demo:door"), ("target_pool", "demo:halls")],
    );
    let mut document = McStructureDocument::from_bytes(&bytes).unwrap();
    document
        .patch_jigsaw(
            1,
            0,
            0,
            &salp_protocol::JigsawConnectorPatch {
                facing: Some(FaceDirection::Up),
                rotation: Some(2),
                ..Default::default()
            },
        )
        .unwrap();
    let reloaded = McStructureDocument::from_bytes(&document.to_bytes().unwrap()).unwrap();
    let jigsaw = reloaded.jigsaws().into_iter().next().unwrap();
    assert_eq!(jigsaw.facing, FaceDirection::Up);
    assert_eq!(jigsaw.rotation, 2);
    assert_eq!(jigsaw.name, "demo:door");
    assert_eq!(jigsaw.target_pool, "demo:halls");
    // The solid block next to it is untouched.
    assert_eq!(
        reloaded.block(0, 0, 0).unwrap().unwrap().name,
        "minecraft:stone"
    );
}

#[test]
fn rotating_a_piece_turns_vertical_jigsaw_tops_only() {
    let mut up = block("minecraft:jigsaw");
    up.states.insert("facing_direction".into(), NbtTag::Int(1));
    up.states.insert("rotation".into(), NbtTag::Int(3));
    let turned = rotate_block(up, 2);
    assert_eq!(turned.states.get("facing_direction"), Some(&NbtTag::Int(1)));
    assert_eq!(turned.states.get("rotation"), Some(&NbtTag::Int(1)));

    let mut north = block("minecraft:jigsaw");
    north
        .states
        .insert("facing_direction".into(), NbtTag::Int(2));
    north.states.insert("rotation".into(), NbtTag::Int(0));
    let turned = rotate_block(north, 1);
    assert_eq!(turned.states.get("facing_direction"), Some(&NbtTag::Int(5)));
    assert_eq!(turned.states.get("rotation"), Some(&NbtTag::Int(0)));
}

fn root_preview(
    files: Vec<JigsawProjectFile>,
    structures: Vec<JigsawStructureFile>,
) -> JigsawPreviewResult {
    assemble_project_jigsaw_preview(
        r#"{"name":"demo","packs":{"behaviorPack":"BP"}}"#,
        "BP/worldgen/structures/root.json",
        files,
        structures,
        42,
        None,
    )
    .unwrap()
}

#[test]
fn project_root_pack_assembles_relative_jigsaw_files() {
    let (mut files, mut structures) = two_piece_project("demo:children");
    for file in &mut files {
        file.path = file.path.trim_start_matches("BP/").to_owned();
    }
    for file in &mut structures {
        file.path = file.path.trim_start_matches("BP/").to_owned();
    }
    let result = assemble_project_jigsaw_preview(
        r#"{"name":"demo","packs":{"behaviorPack":"."}}"#,
        "worldgen/structures/root.json",
        files,
        structures,
        42,
        None,
    )
    .unwrap();
    assert!(result.error.is_none(), "{:?}", result.error);
    assert!(result.piece_count >= 1);
}

#[test]
fn rotated_feature_start_uses_the_named_anchor_for_distance() {
    let (mut files, mut structures) = two_piece_project("demo:children");
    files[0].source = r#"{"minecraft:jigsaw":{"description":{"identifier":"demo:root"},"start_pool":"demo:start","start_jigsaw_name":"demo:anchor","max_distance_from_center":1}}"#.into();
    files[1].source = r#"{"minecraft:template_pool":{"description":{"identifier":"demo:start"},"elements":[{"element":{"element_type":"minecraft:feature_pool_element","feature":"demo:feature"},"weight":1}]}}"#.into();
    files[2].source = r#"{"minecraft:template_pool":{"description":{"identifier":"demo:children"},"elements":[{"element":{"element_type":"minecraft:single_pool_element","location":"demo/child"},"weight":1}]}}"#.into();
    files.push(JigsawProjectFile {
        path:"BP/features/feature.json".into(),
        source:r#"{"minecraft:structure_template_feature":{"description":{"identifier":"demo:feature"},"structure_name":"demo/root","facing_direction":"east"}}"#.into(),
    });
    structures[0].bytes = piece(
        ("minecraft:stone", 0),
        1,
        5,
        &[
            ("name", "demo:anchor"),
            ("target", "demo:door"),
            ("target_pool", "demo:children"),
        ],
    );
    let mut child = McStructureDocument::from_bytes(&structures[1].bytes).unwrap();
    child.resize(McStructureSize { x: 1, y: 1, z: 1 }).unwrap();
    structures[1].bytes = child.to_bytes().unwrap();
    let result = root_preview(files, structures);
    assert_eq!(result.pieces[0].rotation, 1);
    assert_eq!(result.piece_count, 2, "{:?}", result.diagnostics);
}

#[test]
fn inclusive_bounds_can_end_at_maximum_height() {
    let (mut files, mut structures) = two_piece_project("demo:children");
    files[0].source = r#"{"minecraft:jigsaw":{"description":{"identifier":"demo:root"},"start_pool":"demo:start","start_height":{"type":"constant","value":{"absolute":2147483647}}}}"#.into();
    structures[0].bytes = McStructureDocument::create(
        McStructureSize { x: 1, y: 1, z: 1 },
        block("minecraft:stone"),
    )
    .unwrap()
    .to_bytes()
    .unwrap();
    let result = root_preview(files.clone(), structures.clone());
    assert_eq!(result.piece_count, 1, "{:?}", result.error);
    assert_eq!(result.preview.size.y, 1);

    structures[0].bytes = McStructureDocument::create(
        McStructureSize { x: 1, y: 2, z: 1 },
        block("minecraft:stone"),
    )
    .unwrap()
    .to_bytes()
    .unwrap();
    let result = root_preview(files, structures);
    assert_eq!(
        result.error,
        Some(JigsawAssemblyError::CoordinateOverflow.to_string())
    );
}

#[test]
fn missing_block_state_cannot_turn_a_rule_unconditional() {
    let (mut files, mut structures) = two_piece_project("demo:children");
    structures[0].bytes = piece(("minecraft:stone", 0), 1, 5, &[]);
    files[1].source = r#"{"minecraft:template_pool":{"description":{"identifier":"demo:start"},"elements":[{"element":{"element_type":"minecraft:single_pool_element","location":"demo/root","processors":"demo:rules"},"weight":1}]}}"#.into();
    files.push(JigsawProjectFile {
        path: "BP/worldgen/processors/rules.json".into(),
        source: r#"{"minecraft:processor_list":{
            "description":{"identifier":"demo:rules"},
            "processors":[{"processor_type":"minecraft:rule","rules":[
                {"input_predicate":{"predicate_type":"minecraft:blockstate_match"},"output_state":{"name":"minecraft:gold_block"}},
                {"location_predicate":{"predicate_type":"minecraft:random_blockstate_match"},"output_state":{"name":"minecraft:gold_block"}}
            ]}]
        }}"#.into(),
    });
    let result = root_preview(files, structures);
    assert!(result
        .preview
        .palette
        .iter()
        .any(|b| b.name == "minecraft:stone"));
    assert!(!result
        .preview
        .palette
        .iter()
        .any(|b| b.name == "minecraft:gold_block"));
    assert!(result
        .diagnostics
        .iter()
        .any(|d| d.message.contains("block_state")));
}

#[test]
fn fallback_alias_is_not_a_missing_pool() {
    check_fallback_alias(false);
}

#[test]
fn the_graph_follows_a_self_aliased_pools_fallback() {
    check_fallback_alias(true);
}

fn check_fallback_alias(self_alias: bool) {
    let (mut files, structures) = two_piece_project("demo:children");
    files[0].source = r#"{"minecraft:jigsaw":{"description":{"identifier":"demo:root"},"start_pool":"demo:start","pool_aliases":[{"alias":"demo:cap_alias","target":"demo:cap"}]}}"#.into();
    if self_alias {
        files[0].source = files[0].source.replace(
            r#""pool_aliases":["#,
            r#""pool_aliases":[{"alias":"demo:children","target":"demo:children"},"#,
        );
    }
    files[2].source = r#"{"minecraft:template_pool":{"description":{"identifier":"demo:children"},"fallback":"demo:cap_alias","elements":[]}}"#.into();
    files.push(JigsawProjectFile {
        path:"BP/worldgen/template_pools/cap.json".into(),
        source:r#"{"minecraft:template_pool":{"description":{"identifier":"demo:cap"},"elements":[{"element":{"element_type":"minecraft:single_pool_element","location":"demo/child"},"weight":1}]}}"#.into(),
    });
    let result = root_preview(files, structures);
    assert_eq!(result.piece_count, 2);
    assert!(result.graph.as_ref().unwrap().structures[0]
        .pools
        .iter()
        .any(|id| id == "demo:cap"));
    assert!(
        !result
            .diagnostics
            .iter()
            .any(|d| d.message.contains("fallback pool")),
        "{:?}",
        result.diagnostics
    );
}

#[test]
fn unused_alias_does_not_make_a_pool_reachable() {
    let (mut files, mut structures) = two_piece_project("demo:children");
    structures[0].bytes = piece(("minecraft:stone", 0), 1, 5, &[]);
    files[0].source = r#"{"minecraft:jigsaw":{"description":{"identifier":"demo:root"},"start_pool":"demo:start","pool_aliases":[{"alias":"demo:spare","target":"demo:children"}]}}"#.into();
    let result = root_preview(files, structures);
    let structure = &result.graph.as_ref().unwrap().structures[0];
    assert_eq!(structure.pool_aliases["demo:spare"], ["demo:children"]);
    assert_eq!(structure.pools, ["demo:start"]);
}

#[test]
fn an_unrelated_alias_does_not_hide_a_missing_fallback() {
    check_missing_fallback(None);
}

#[test]
fn an_alias_cycle_does_not_hide_a_missing_fallback() {
    check_missing_fallback(Some(
        r#"[{"alias":"demo:cap_alias","target":"demo:loop"},{"alias":"demo:loop","target":"demo:cap_alias"}]"#,
    ));
}

#[test]
fn fallback_cannot_cross_mutually_exclusive_alias_groups() {
    check_missing_fallback(Some(
        r#"[{"groups":[
        {"weight":1,"data":[
            {"alias":"demo:cap_alias","target":"demo:b"},
            {"alias":"demo:b","target":"demo:cap_alias"},
            {"alias":"demo:c","target":"demo:children"}
        ]},
        {"weight":1,"data":[
            {"alias":"demo:cap_alias","target":"demo:c"},
            {"alias":"demo:c","target":"demo:cap_alias"},
            {"alias":"demo:b","target":"demo:children"}
        ]}
    ]}]"#,
    ));
}

#[test]
fn a_self_alias_does_not_hide_a_concrete_pools_missing_fallback() {
    check_missing_fallback(Some(
        r#"[{"alias":"demo:children","target":"demo:children"}]"#,
    ));
}

#[test]
fn a_zero_weight_group_does_not_hide_an_orphan_pools_missing_fallback() {
    let (mut files, structures) = two_piece_project("demo:children");
    files[0].source = r#"{"minecraft:jigsaw":{"description":{"identifier":"demo:root"},"start_pool":"demo:start","pool_aliases":[{"groups":[{"weight":0,"data":[{"alias":"demo:missing","target":"demo:children"}]}]}]}}"#.into();
    files.push(JigsawProjectFile {
        path: "BP/worldgen/template_pools/unused.json".into(),
        source: r#"{"minecraft:template_pool":{"description":{"identifier":"demo:unused"},"fallback":"demo:missing","elements":[]}}"#.into(),
    });
    let pack = pack_for_aliases(&files);
    assert!(pack
        .diagnostics()
        .iter()
        .any(|d| d.message.contains("fallback pool `demo:missing`")));
    let result = root_preview(files, structures);
    assert!(result
        .diagnostics
        .iter()
        .any(|diagnostic| diagnostic.message.contains("fallback pool `demo:missing`")));
}

fn check_missing_fallback(aliases: Option<&str>) {
    let (mut files, structures) = two_piece_project("demo:children");
    files[2].source = r#"{"minecraft:template_pool":{"description":{"identifier":"demo:children"},"fallback":"demo:cap_alias","elements":[{"element":{"element_type":"minecraft:single_pool_element","location":"demo/child"},"weight":1}]}}"#.into();
    files.push(JigsawProjectFile {
        path: "BP/worldgen/structures/other.json".into(),
        source: r#"{"minecraft:jigsaw":{"description":{"identifier":"demo:other"},"start_pool":"demo:start","pool_aliases":[{"alias":"demo:cap_alias","target":"demo:children"}]}}"#.into(),
    });
    if let Some(aliases) = aliases {
        files[0].source = files[0]
            .source
            .replace(r#""max_depth":3"#, &format!(r#""pool_aliases":{aliases}"#));
    }
    let result = root_preview(files, structures);
    assert_eq!(result.piece_count, 2);
    assert!(result.diagnostics.iter().any(|diagnostic| diagnostic
        .message
        .contains("fallback pool `demo:cap_alias`")));
}

#[test]
fn an_alias_cycle_uses_only_the_repeated_physical_pool() {
    let (mut files, structures) = two_piece_project("demo:children");
    files[0].source = r#"{"minecraft:jigsaw":{"description":{"identifier":"demo:root"},"start_pool":"demo:start","pool_aliases":[{"alias":"demo:children","target":"demo:other"},{"alias":"demo:other","target":"demo:children"}]}}"#.into();
    files.push(JigsawProjectFile {
        path: "BP/worldgen/template_pools/other.json".into(),
        source: r#"{"minecraft:template_pool":{"description":{"identifier":"demo:other"},"fallback":"demo:unreachable","elements":[]}}"#.into(),
    });
    let result = root_preview(files, structures);
    let pools = &result.graph.as_ref().unwrap().structures[0].pools;
    assert!(
        pools.iter().any(|pool| pool == "demo:children"),
        "{pools:?}"
    );
    assert!(
        !pools
            .iter()
            .any(|pool| matches!(pool.as_str(), "demo:other" | "demo:unreachable")),
        "{pools:?}"
    );
}

fn pack_for_aliases(files: &[JigsawProjectFile]) -> JigsawPackIndex {
    let sources = files
        .iter()
        .map(|file| BedrockProjectFile {
            path: file.path.clone(),
            source: file.source.as_str().into(),
        })
        .collect::<Vec<_>>();
    JigsawPackIndex::build(
        &sources,
        &crate::PackRoots {
            behavior_pack: Some("BP".into()),
            ..Default::default()
        },
        "BP/worldgen/structures/root.json",
    )
    .unwrap()
}

#[test]
fn separate_choices_cannot_create_a_physical_cycle() {
    let (mut files, structures) = two_piece_project("demo:children");
    files[0].source = r#"{"minecraft:jigsaw":{"description":{"identifier":"demo:root"},"start_pool":"demo:a","pool_aliases":[{"groups":[
        {"weight":1,"data":[{"alias":"demo:a","target":"demo:b"},{"alias":"demo:b","target":"demo:start"}]},
        {"weight":1,"data":[{"alias":"demo:a","target":"demo:start"},{"alias":"demo:b","target":"demo:a"}]}
    ]}]}}"#.into();
    files.push(JigsawProjectFile {
        path: "BP/worldgen/template_pools/a.json".into(),
        source: r#"{"minecraft:template_pool":{"description":{"identifier":"demo:a"},"fallback":"demo:phantom","elements":[]}}"#.into(),
    });
    let result = root_preview(files, structures);
    let pools = &result.graph.as_ref().unwrap().structures[0].pools;
    assert_eq!(pools, &["demo:start", "demo:children"]);
}

#[test]
fn disabled_group_targets_do_not_report_missing_aliases() {
    let (mut files, structures) = two_piece_project("demo:children");
    files[0].source = r#"{"minecraft:jigsaw":{"description":{"identifier":"demo:root"},"start_pool":"demo:start","pool_aliases":[{"groups":[
        {"weight":0,"data":[{"alias":"demo:a","target":"demo:b"},{"alias":"demo:b","target":"demo:start"}]},
        {"weight":1,"data":[{"alias":"demo:a","target":"demo:start"}]}
    ]}]}}"#.into();
    let result = root_preview(files, structures);
    assert!(!result
        .diagnostics
        .iter()
        .any(|d| d.message.contains("alias target `demo:b`")));
}

#[test]
fn unrelated_previews_leave_valid_fallbacks_alone() {
    let (mut files, structures) = two_piece_project("demo:children");
    files.push(JigsawProjectFile {
        path: "BP/worldgen/structures/other.json".into(),
        source: r#"{"minecraft:jigsaw":{"description":{"identifier":"demo:other"},"start_pool":"demo:cap","pool_aliases":[{"alias":"demo:alias","target":"demo:children"}]}}"#.into(),
    });
    files.push(JigsawProjectFile {
        path: "BP/worldgen/template_pools/cap.json".into(),
        source: r#"{"minecraft:template_pool":{"description":{"identifier":"demo:cap"},"fallback":"demo:alias","elements":[]}}"#.into(),
    });
    let result = root_preview(files, structures);
    assert!(!result
        .diagnostics
        .iter()
        .any(|d| d.message.contains("fallback pool `demo:alias`")));
}

#[test]
fn standalone_index_reports_cycles_without_a_pool() {
    let (mut files, _) = two_piece_project("demo:children");
    files[0].source = r#"{"minecraft:jigsaw":{"description":{"identifier":"demo:root"},"start_pool":"demo:start","pool_aliases":[{"alias":"demo:missing","target":"demo:b"},{"alias":"demo:b","target":"demo:missing"}]}}"#.into();
    files[2].source = r#"{"minecraft:template_pool":{"description":{"identifier":"demo:children"},"fallback":"demo:missing","elements":[]}}"#.into();
    let pack = pack_for_aliases(&files);
    assert!(pack
        .diagnostics()
        .iter()
        .any(|d| d.message.contains("fallback pool `demo:missing`")));
}

#[test]
fn preview_checks_only_the_selected_groups_fallbacks() {
    let (mut files, mut structures) = two_piece_project("demo:children");
    structures[0].bytes = piece(("minecraft:stone", 0), 1, 5, &[]);
    files[0].source = r#"{"minecraft:jigsaw":{"description":{"identifier":"demo:root"},"start_pool":"demo:a","pool_aliases":[{"groups":[
        {"weight":1,"data":[{"alias":"demo:a","target":"demo:start"},{"alias":"demo:b","target":"demo:unused"}]},
        {"weight":1,"data":[{"alias":"demo:a","target":"demo:b"},{"alias":"demo:b","target":"demo:children"},{"alias":"demo:cap_alias","target":"demo:start"}]}
    ]}]}}"#.into();
    files[2].source = r#"{"minecraft:template_pool":{"description":{"identifier":"demo:children"},"fallback":"demo:cap_alias","elements":[]}}"#.into();
    files.push(JigsawProjectFile {
        path: "BP/worldgen/template_pools/unused.json".into(),
        source: r#"{"minecraft:template_pool":{"description":{"identifier":"demo:unused"},"elements":[]}}"#.into(),
    });
    let result = root_preview(files, structures);
    assert_eq!(result.piece_count, 1);
    assert!(!result
        .diagnostics
        .iter()
        .any(|d| d.message.contains("fallback pool `demo:cap_alias`")));
}

#[test]
fn standalone_index_does_not_combine_exclusive_alias_targets() {
    let (mut files, _) = two_piece_project("demo:children");
    files[0].source = r#"{"minecraft:jigsaw":{"description":{"identifier":"demo:root"},"start_pool":"demo:start","pool_aliases":[{"groups":[
        {"weight":1,"data":[{"alias":"demo:missing","target":"demo:b"},{"alias":"demo:b","target":"demo:missing"},{"alias":"demo:c","target":"demo:start"}]},
        {"weight":1,"data":[{"alias":"demo:missing","target":"demo:c"},{"alias":"demo:c","target":"demo:missing"},{"alias":"demo:b","target":"demo:start"}]}
    ]}]}}"#.into();
    files[2].source = r#"{"minecraft:template_pool":{"description":{"identifier":"demo:children"},"fallback":"demo:missing","elements":[]}}"#.into();
    let pack = pack_for_aliases(&files);
    assert!(pack
        .diagnostics()
        .iter()
        .any(|d| d.message.contains("fallback pool `demo:missing`")));
}
