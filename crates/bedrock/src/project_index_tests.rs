use super::*;
use salp_bedrock_catalog::IndexQuery;
use serde_json::json;

fn pack_roots() -> PackRoots {
    PackRoots {
        behavior_pack: Some("BP".into()),
        resource_pack: Some("RP".into()),
        ..Default::default()
    }
}

fn member_paths(index: &crate::ProjectIndexSession, path: &str) -> BTreeSet<String> {
    index
        .feature_group_for_path(path)
        .members
        .into_iter()
        .map(|member| member.path)
        .collect()
}

fn definition_targets(
    index: &BedrockProjectIndex,
    instance: &serde_json::Value,
    path: &str,
    pointer: &str,
) -> Vec<DefinitionTargetPath> {
    definition_paths(
        &index.lightning,
        Some(instance),
        path,
        pointer,
        &|kind, key, matches, all| index.lightning_find(kind, key, matches, all),
        &|kind, key| {
            index
                .lightning_cache_data_for(kind, None, Some(key))
                .remove(key)
                .unwrap_or_default()
        },
        index.pack_roots(),
        index.known_files.as_ref(),
    )
    .targets
}

#[test]
fn path_suffixes_match_in_any_ascii_case_without_lowercasing() {
    for (path, suffix) in [
        ("RP/texts/en_US.lang", ".lang"),
        ("RP/texts/EN_us.LANG", ".lang"),
        ("BP/functions/Tick.McFunction", ".mcfunction"),
        ("BP/scripts/ü/main.TS", ".ts"),
        (".lang", ".lang"),
    ] {
        assert!(ends_with_ignore_ascii_case(path, suffix), "{path}");
    }
    for (path, suffix) in [
        ("lang", ".lang"),
        ("RP/texts/en_US.lang.json", ".lang"),
        ("BP/scripts/main.tsx", ".ts"),
        ("ü", ".ts"),
    ] {
        assert!(!ends_with_ignore_ascii_case(path, suffix), "{path}");
    }
    assert!(is_script_path("BP/scripts/Main.MJS"));
    assert!(!is_script_path("BP/scripts/main.json"));
    for script in ["a.mts", "a.TSX", "a.jsx", "a.cts", "a.cjs", "a.js"] {
        assert!(is_script_path(script), "{script}");
        assert!(crate::project_index::is_runtime_script(script), "{script}");
    }
    assert!(!crate::project_index::is_runtime_script("types/env.d.ts"));
    assert!(!crate::project_index::is_runtime_script(
        "BP/scripts/main.json"
    ));
}

#[test]
fn custom_components_only_come_from_script_files() {
    let source = "blockComponentRegistry.registerCustomComponent('demo:activate', {});";
    let index = BedrockProjectIndex::build(
        BedrockProjectSettings::default(),
        vec![
            BedrockProjectFile {
                path: "BP/entities/notes.json".into(),
                source: format!(r#"{{"note": "{source}"}}"#).into(),
            },
            BedrockProjectFile {
                path: "BP/scripts/components.js".into(),
                source: source.into(),
            },
        ],
    );
    assert_eq!(index.custom_component_names("block"), vec!["demo:activate"]);
}

#[test]
fn queries_paths_identifiers_and_current_recipe_keys() {
    let index = BedrockProjectIndex::build(BedrockProjectSettings { namespace: Some("demo".into()), target_version: Some("1.21.0".into()), ..Default::default() }, vec![
            BedrockProjectFile { path: "BP/functions/a/test.mcfunction".into(), source: "".into() },
            BedrockProjectFile { path: "BP/structures/demo/house.mcstructure".into(), source: "".into() },
            BedrockProjectFile { path: "RP/animations/a.json".into(), source: r#"{"animations": {"animation.demo.walk": {"identifier": "animation.demo.walk"}}}"#.into() },
            BedrockProjectFile { path: "RP/models/entity/astro.json".into(), source: r#"{"minecraft:geometry": [{"description": {"identifier": "geometry.astroexp_infusion_table"}}]}"#.into() },
            BedrockProjectFile { path: "RP/models/entity/legacy.json".into(), source: r#"{"format_version":"1.10.0","geometry.legacy_table":{"bones":[]}}"#.into() },
            BedrockProjectFile { path: "RP/textures/terrain_texture.json".into(), source: r#"{"texture_data": {"astroexp_infusion_table": {"textures": "textures/blocks/astroexp_infusion_table"}}}"#.into() },
            BedrockProjectFile { path: "BP/scripts/components.js".into(), source: "blockComponentRegistry.registerCustomComponent('demo:activate', {});".into() },
            BedrockProjectFile { path: "BP/items/pearl.json".into(), source: r#"{"minecraft:item": {"description": {"identifier": "astroexp:pearl"}}}"#.into() },
            BedrockProjectFile { path: "BP/entities/meteor.json".into(), source: r#"{"minecraft:entity": {"description": {"identifier": "astroexp:meteor", "animations": {"tick": "animation.astroexp.meteor.tick"}}}}"#.into() },
            BedrockProjectFile { path: "BP/features/meteor.json".into(), source: r#"{"minecraft:feature": {"description": {"identifier": "astroexp:meteor_feature"}}}"#.into() },
            BedrockProjectFile { path: "BP/loot_tables/entities/meteor.json".into(), source: "{}".into() },
        ]);
    let active = BedrockProjectFile {
        path: "BP/recipes/test.json".into(),
        source: r#"{"minecraft:recipe_shaped": {"pattern": ["AB"]}}"#.into(),
    };
    let context = index.schema_context_for_active(Some(&active), None);

    for (kind, expected) in [
        ("geometry", "geometry.legacy_table"),
        ("geometry", "geometry.astroexp_infusion_table"),
        ("item", "astroexp:pearl"),
        ("entity", "astroexp:meteor"),
        ("feature", "astroexp:meteor_feature"),
        ("terrainTexture", "astroexp_infusion_table"),
    ] {
        assert!(
            context
                .reference_values(&IndexQuery {
                    kind: kind.into(),
                    key: if kind == "terrainTexture" {
                        "texture"
                    } else {
                        "identifier"
                    }
                    .into(),
                    ..Default::default()
                })
                .contains(&expected.to_owned()),
            "{kind}: {expected}"
        );
    }
    assert_eq!(
        context.reference_values(&IndexQuery {
            kind: "recipe".into(),
            key: "recipeKey".into(),
            scope: salp_bedrock_catalog::QueryScope::Document,
            ..Default::default()
        }),
        vec!["A".to_owned(), "B".to_owned()]
    );
    assert_eq!(index.custom_component_names("block"), vec!["demo:activate"]);
    assert_eq!(
        index.lightning_find(
            "geometry",
            "identifier",
            &["geometry.legacy_table".into()],
            false
        ),
        vec!["RP/models/entity/legacy.json"]
    );
}

#[test]
fn script_modules_gate_bds_only_entries() {
    let settings = BedrockProjectSettings {
        experimental_gameplay: BTreeMap::from([("enableGameTestFramework".into(), true)]),
        bds_project: Some(false),
        ..Default::default()
    };
    let regular = BedrockProjectIndex::build(settings, Vec::new());
    assert!(!regular
        .script_modules()
        .iter()
        .any(|module| module.module_name == "@minecraft/server-admin"));

    let bds = BedrockProjectIndex::build(
        BedrockProjectSettings {
            experimental_gameplay: BTreeMap::from([("enableGameTestFramework".into(), true)]),
            bds_project: Some(true),
            ..Default::default()
        },
        Vec::new(),
    );
    assert!(bds
        .script_modules()
        .iter()
        .any(|module| module.module_name == "@minecraft/server-admin"));
}

#[test]
fn references_query_existing_lightning_cache_keys() {
    let index = BedrockProjectIndex::build(
        BedrockProjectSettings::default(),
        vec![BedrockProjectFile {
            path: "BP/blocks/example.json".into(),
            source: r#"{
                    "minecraft:block": {
                        "description": { "identifier": "demo:block" },
                        "events": { "demo:on_activate": {} }
                    }
                }"#
            .into(),
        }],
    );
    let context = index.schema_context();
    assert_eq!(
        context.reference_values(&IndexQuery {
            kind: "block".into(),
            key: "event".into(),
            ..Default::default()
        }),
        vec!["demo:on_activate"]
    );
}

#[test]
fn replacing_one_file_updates_only_its_index_contribution() {
    let mut index = crate::ProjectIndexSession::from_files(
        BedrockProjectSettings::default(),
        vec![
            BedrockProjectFile {
                path: "BP/entities/one.json".into(),
                source: r#"{"minecraft:entity":{"description":{"identifier":"demo:one"}}}"#.into(),
            },
            BedrockProjectFile {
                path: "BP/entities/two.json".into(),
                source: r#"{"minecraft:entity":{"description":{"identifier":"demo:two"}}}"#.into(),
            },
        ],
        Default::default(),
    );
    let values = |index: &BedrockProjectIndex| {
        index
            .schema_context()
            .reference_values(&IndexQuery {
                kind: "entity".into(),
                key: "identifier".into(),
                ..Default::default()
            })
            .into_iter()
            .map(Value::from)
            .collect::<Vec<_>>()
    };
    assert_eq!(values(&index), vec![json!("demo:one"), json!("demo:two")]);
    index.apply_file_change(
        "BP/entities/one.json",
        Some(r#"{"minecraft:entity":{"description":{"identifier":"demo:three"}}}"#.into()),
    );
    assert_eq!(values(&index), vec![json!("demo:three"), json!("demo:two")]);
    index.apply_file_change("BP/entities/two.json", None);
    assert_eq!(values(&index), vec![json!("demo:three")]);
}

#[test]
fn shared_schema_context_is_cached_until_an_index_change() {
    let mut index = crate::ProjectIndexSession::from_files(
        BedrockProjectSettings::default(),
        vec![BedrockProjectFile {
            path: "BP/blocks/ore.json".into(),
            source: r#"{"minecraft:block":{"description":{"identifier":"demo:ore"}}}"#.into(),
        }],
        Default::default(),
    );
    let first = index.schema_context();
    assert!(Arc::ptr_eq(&first, &index.schema_context()));
    let query = IndexQuery {
        kind: "block".into(),
        key: "identifier".into(),
        ..Default::default()
    };
    assert_eq!(first.reference_values(&query), vec!["demo:ore"]);
    index.apply_file_change(
        "BP/blocks/ore.json",
        Some(r#"{"minecraft:block":{"description":{"identifier":"demo:new_ore"}}}"#.into()),
    );
    let next = index.schema_context();
    assert!(!Arc::ptr_eq(&first, &next));
    assert_eq!(first.reference_values(&query), vec!["demo:ore"]);
    assert_eq!(next.reference_values(&query), vec!["demo:new_ore"]);
    index.apply_file_change("BP/blocks/ore.json", None);
    assert!(index.schema_context().reference_values(&query).is_empty());
}

#[test]
fn texture_queries_are_extensionless_and_reuse_project_context() {
    let index = BedrockProjectIndex::build(
        BedrockProjectSettings::default(),
        vec![
            BedrockProjectFile {
                path: "RP/textures/items/pearl.png".into(),
                source: "".into(),
            },
            BedrockProjectFile {
                path: "RP/textures/items/pearl.jpg".into(),
                source: "".into(),
            },
            BedrockProjectFile {
                path: "RP/textures/entity/cow.tga".into(),
                source: "".into(),
            },
        ],
    );
    let first = index.schema_context();
    let second = index.schema_context();
    assert!(Arc::ptr_eq(&first, &second));
    let catalog = BedrockCatalog::bundled().unwrap();
    let context = catalog.validation_context(first);
    let mut values = Vec::new();
    for prefix in ["textures/items/pearl", "textures/entity/cow"] {
        values.extend(
            catalog
                .resolve_schema(
                    "/data/bedrock/schema/general/reference/paths.json#/definitions/texture_paths",
                    Some(&context),
                )
                .and_then(|schema| {
                    schema.value_completions(&[], None::<&serde_json::Value>, prefix, 16)
                })
                .unwrap()
                .options
                .into_iter()
                .map(|option| option.value),
        );
    }

    assert!(values.iter().any(|value| value == "textures/items/pearl"));
    assert!(values.iter().any(|value| value == "textures/entity/cow"));
    assert!(!values
        .iter()
        .any(|value| value == "textures/items/pearl.png"));
    assert!(!values
        .iter()
        .any(|value| value == "textures/items/pearl.jpg"));
}

#[test]
fn dotted_texture_stems_find_their_flipbook_and_client_entity() {
    let flipbook = "RP/textures/flipbook_textures.json";
    let entity = "RP/entity/cow.entity.json";
    let file = |path: &str, source: &str| BedrockProjectFile {
        path: path.into(),
        source: source.to_owned().into(),
    };
    let index = BedrockProjectIndex::build_with_roots(
        Default::default(),
        vec![
            file(
                flipbook,
                r#"[{"atlas_tile":"stone","flipbook_texture":"textures/blocks/stone.v2"}]"#,
            ),
            file(
                entity,
                r#"{"minecraft:client_entity":{"description":{"identifier":"demo:cow","textures":{"default":"textures/entity/cow.v2"}}}}"#,
            ),
            file("RP/textures/blocks/stone.v2.png", ""),
            file("RP/textures/entity/cow.v2.tga", ""),
        ],
        PackRoots {
            resource_pack: Some("RP".into()),
            ..Default::default()
        },
    );
    let owners =
        |kind, image: &str| index.lightning_find(kind, "texturePath", &[image.into()], true);
    assert_eq!(
        [
            owners("flipbookTexture", "RP/textures/blocks/stone.v2.png"),
            owners("clientEntity", "RP/textures/entity/cow.v2.tga"),
        ],
        [vec![flipbook], vec![entity]]
    );
}

#[test]
fn texture_paths_are_shared_by_lightning_cache_and_feature_groups_after_updates() {
    let mut index = crate::ProjectIndexSession::from_files(
            BedrockProjectSettings::default(),
            vec![
                BedrockProjectFile {
                    path: "BP/items/pearl.json".into(),
                    source: r#"{"minecraft:item":{"description":{"identifier":"demo:pearl"},"components":{"minecraft:icon":{"texture":"pearl"}}}}"#.into(),
                },
                BedrockProjectFile {
                    path: "BP/items/emerald.json".into(),
                    source: r#"{"minecraft:item":{"description":{"identifier":"demo:emerald"},"components":{"minecraft:icon":{"texture":"emerald"}}}}"#.into(),
                },
                BedrockProjectFile {
                    path: "BP/blocks/ore.json".into(),
                    source: r#"{"minecraft:block":{"description":{"identifier":"demo:ore"},"components":{"minecraft:geometry":"geometry.demo.ore","minecraft:material_instances":{"*":{"texture":"ore"}}}}}"#.into(),
                },
                BedrockProjectFile {
                    path: "RP/models/blocks/ore.json".into(),
                    source: r#"{"minecraft:geometry":[{"description":{"identifier":"geometry.demo.ore"}}]}"#.into(),
                },
                BedrockProjectFile {
                    path: "RP/textures/item_texture.json".into(),
                    source: r#"{"texture_data":{"pearl":{"textures":"textures/items/pearl"},"emerald":{"textures":"textures/items/emerald"}}}"#.into(),
                },
                BedrockProjectFile {
                    path: "RP/textures/terrain_texture.json".into(),
                    source: r#"{"texture_data":{"ore":{"textures":"textures/blocks/ore"}}}"#.into(),
                },
                BedrockProjectFile { path: "RP/textures/items/pearl.tga".into(), source: "".into() },
                BedrockProjectFile { path: "RP/textures/items/emerald.png".into(), source: "".into() },
                BedrockProjectFile { path: "RP/textures/blocks/ore.png".into(), source: "".into() },
            ],
            pack_roots());

    assert_eq!(
        index.lightning_cache_data_for("item", Some("BP/items/pearl.json"), Some("texturePath")),
        BTreeMap::from([(
            "texturePath".into(),
            vec!["RP/textures/items/pearl.tga".into()]
        )]),
    );
    assert_eq!(
        index.lightning_cache_data_for("block", Some("BP/blocks/ore.json"), Some("texturePath")),
        BTreeMap::from([(
            "texturePath".into(),
            vec!["RP/textures/blocks/ore.png".into()]
        )]),
    );
    assert_eq!(
        index.lightning_cache_data_for("item", Some("BP/items/emerald.json"), Some("texturePath")),
        BTreeMap::from([(
            "texturePath".into(),
            vec!["RP/textures/items/emerald.png".into()]
        )]),
    );
    let item_members = member_paths(&index, "BP/items/pearl.json");
    assert!(item_members.contains("RP/textures/items/pearl.tga"));
    let block_members = member_paths(&index, "BP/blocks/ore.json");
    assert!(block_members.contains("RP/models/blocks/ore.json"));
    assert!(block_members.contains("RP/textures/blocks/ore.png"));

    // Binary workspace updates are represented by an empty source. They
    // must remain known path-only assets so all cache consumers retain the
    // resolved texture after an image save.
    index.apply_file_change("RP/textures/items/pearl.tga", Some("".into()));
    assert_eq!(
        index.lightning_cache_data_for("item", Some("BP/items/pearl.json"), Some("texturePath")),
        BTreeMap::from([(
            "texturePath".into(),
            vec!["RP/textures/items/pearl.tga".into()]
        )]),
    );

    index.apply_file_change(
        "RP/textures/item_texture.json",
        Some(r#"{"texture_data":{"pearl":{"textures":"textures/items/emerald"}}}"#.into()),
    );
    assert_eq!(
        index.lightning_cache_data_for("item", Some("BP/items/pearl.json"), Some("texturePath")),
        BTreeMap::from([(
            "texturePath".into(),
            vec!["RP/textures/items/emerald.png".into()]
        )]),
    );
}

#[test]
fn legacy_client_item_icon_connects_its_concrete_texture() {
    let index = crate::ProjectIndexSession::from_files(
            BedrockProjectSettings::default(),
            vec![
                BedrockProjectFile {
                    path: "BP/items/bobber.json".into(),
                    source: r#"{"minecraft:item":{"description":{"identifier":"demo:bobber"}}}"#.into(),
                },
                BedrockProjectFile {
                    path: "RP/items/bobber.json".into(),
                    source: r#"{"minecraft:item":{"description":{"identifier":"demo:bobber"},"components":{"minecraft:icon":"bobber_equipped"}}}"#.into(),
                },
                BedrockProjectFile {
                    path: "RP/textures/item_texture.json".into(),
                    source: r#"{"texture_data":{"bobber_equipped":{"textures":"textures/items/bobber_equipped"}}}"#.into(),
                },
                BedrockProjectFile {
                    path: "RP/textures/items/bobber_equipped.png".into(),
                    source: "".into(),
                },
            ],
            pack_roots(),
        );

    let path = "RP/items/bobber.json";
    let icon = "/minecraft:item/components/minecraft:icon";
    let symbol = index.typed_symbol_at(path, icon).expect("item icon");
    assert_eq!(
        index.typed_references(&symbol, false),
        [(path.to_owned(), icon.to_owned())]
    );

    let members = member_paths(&index, "BP/items/bobber.json");
    assert!(members.contains("RP/items/bobber.json"));
    assert!(members.contains("RP/textures/items/bobber_equipped.png"));
}

#[test]
fn server_entity_owns_matching_client_entity_and_visual_assets() {
    let index = crate::ProjectIndexSession::from_files(
            BedrockProjectSettings::default(),
            vec![
                BedrockProjectFile {
                    path: "BP/entities/critter_seagull.json".into(),
                    source: r#"{"minecraft:entity":{"description":{"identifier":"chum:critter_seagull"},"components":{"minecraft:health":{"value":20,},},}}"#.into(),
                },
                BedrockProjectFile {
                    path: "RP/entity/critter_seagull.json".into(),
                    source: r#"{"minecraft:client_entity":{"description":{"identifier":"chum:critter_seagull","geometry":{"default":"geometry.critter_seagull"},"textures":{"default":"textures/entity/seagull"}}}}"#.into(),
                },
                BedrockProjectFile {
                    path: "RP/models/entity/critter_seagull.json".into(),
                    source: r#"{"minecraft:geometry":[{"description":{"identifier":"geometry.critter_seagull"}}]}"#.into(),
                },
                BedrockProjectFile {
                    path: "RP/textures/entity/seagull.png".into(),
                    source: "".into(),
                },
            ],
            pack_roots(),
        );

    let group = index.feature_group_for_path("BP/entities/critter_seagull.json");
    let members: BTreeMap<_, _> = group
        .members
        .iter()
        .map(|member| (member.path.as_str(), member.kind.as_str()))
        .collect();
    assert_eq!(
        members.get("RP/entity/critter_seagull.json"),
        Some(&"clientEntity")
    );
    assert_eq!(
        members.get("RP/models/entity/critter_seagull.json"),
        Some(&"geometry")
    );
    assert_eq!(
        members.get("RP/textures/entity/seagull.png"),
        Some(&"texture")
    );

    let overview_matches: Vec<_> = index
        .feature_groups()
        .into_iter()
        .filter(|candidate| candidate.seed_identifier.as_deref() == Some("chum:critter_seagull"))
        .collect();
    assert_eq!(overview_matches.len(), 1);
    assert_eq!(
        overview_matches[0].seed_path.as_deref(),
        Some("BP/entities/critter_seagull.json")
    );
}

#[test]
fn lens_separates_same_named_item_block_and_entity_across_languages() {
    let item = "BP/items/ore.json";
    let block = "BP/blocks/ore.json";
    let entity = "BP/entities/ore.json";
    let script = "BP/scripts/main.js";
    let commands = "BP/functions/use.mcfunction";
    let files = [
        (item, r#"{"minecraft:item":{"description":{"identifier":"demo:ore"}}}"#),
        ("RP/items/ore.json", r#"{"minecraft:item":{"description":{"identifier":"demo:ore"}}}"#),
        (block, r#"{"minecraft:block":{"description":{"identifier":"demo:ore"}}}"#),
        ("RP/blocks.json", r#"{"format_version":"1.1.0","demo:ore":{"textures":"ore"}}"#),
        (entity, r#"{"minecraft:entity":{"description":{"identifier":"demo:ore"}}}"#),
        (script, "new ItemStack('demo:ore'); BlockPermutation.resolve('demo:ore'); dimension.spawnEntity('demo:ore', loc);"),
        (commands, "give @s demo:ore\nsetblock ~ ~ ~ demo:ore\nsummon demo:ore"),
    ];
    let index = BedrockProjectIndex::build_with_roots(
        BedrockProjectSettings::default(),
        files
            .into_iter()
            .map(|(path, source)| BedrockProjectFile {
                path: path.into(),
                source: source.into(),
            })
            .collect(),
        pack_roots(),
    );
    for (path, counterpart, ordinal) in [
        (item, Some("RP/items/ore.json"), 0),
        (block, Some("RP/blocks.json"), 1),
        (entity, None, 2),
    ] {
        let mut rows = Vec::new();
        index.lens_places(path, |row, _, _| rows.push(row));
        assert_eq!(rows.len(), 1, "{path}");
        let refs = index.lens_references(path, rows[0]).unwrap();
        assert_eq!(
            refs.sites.iter().map(|(file, _)| *file).collect::<Vec<_>>(),
            counterpart.into_iter().collect::<Vec<_>>(),
            "{path}"
        );
        assert_eq!(refs.spans.len(), 2, "{path}");
        for (file, start, end) in refs.spans {
            let source = files.iter().find(|(p, _)| *p == file).unwrap().1;
            assert_eq!(
                source.match_indices("demo:ore").nth(ordinal).unwrap().0,
                start,
                "{path} in {file}"
            );
            assert_eq!(&source[start..end], "demo:ore");
        }
    }
}

#[test]
fn lens_sites_follow_ownership_and_keep_distinct_geometry_uses() {
    let entity = "BP/entities/cow.json";
    let client = "RP/entity/cow.entity.json";
    let spawn = "BP/spawn_rules/cow.json";
    let geometry = "RP/models/entity/cow.geo.json";
    let files = [
        (
            entity,
            r#"{"minecraft:entity":{"description":{"identifier":"demo:cow"}}}"#,
        ),
        (
            client,
            r#"{"minecraft:client_entity":{"description":{"identifier":"demo:cow","geometry":{"default":"geometry.cow","baby":"geometry.cow"}}}}"#,
        ),
        (
            spawn,
            r#"{"minecraft:spawn_rules":{"description":{"identifier":"demo:cow"}}}"#,
        ),
        (
            geometry,
            r#"{"format_version":"1.16.0","minecraft:geometry":[{"description":{"identifier":"geometry.cow"},"bones":[]}]}"#,
        ),
    ];
    let index = BedrockProjectIndex::build_with_roots(
        BedrockProjectSettings::default(),
        files
            .into_iter()
            .map(|(path, source)| BedrockProjectFile {
                path: path.into(),
                source: source.into(),
            })
            .collect(),
        pack_roots(),
    );
    let sites = |path: &str| {
        let mut rows = Vec::new();
        index.lens_places(path, |row, _, _| rows.push(row));
        assert_eq!(rows.len(), 1, "{path}");
        let files = if path == geometry { 1 } else { 2 };
        assert_eq!(index.lens_count(path, rows[0]), Some(files), "{path}");
        index.lens_references(path, rows[0]).unwrap().sites
    };
    let behavior_id = (entity, "/minecraft:entity/description/identifier");
    let client_id = (client, "/minecraft:client_entity/description/identifier");
    let spawn_id = (spawn, "/minecraft:spawn_rules/description/identifier");
    assert_eq!(sites(entity), BTreeSet::from([client_id, spawn_id]));
    assert_eq!(sites(client), BTreeSet::from([behavior_id, spawn_id]));
    assert_eq!(sites(spawn), BTreeSet::from([behavior_id, client_id]));
    assert_eq!(
        sites(geometry),
        BTreeSet::from([
            (
                client,
                "/minecraft:client_entity/description/geometry/default"
            ),
            (client, "/minecraft:client_entity/description/geometry/baby"),
        ])
    );
    assert_eq!(index.lens_count(entity, u32::MAX), None);
}

#[test]
fn client_entity_resolves_single_object_geometry_through_lightning_and_feature_groups() {
    let index = crate::ProjectIndexSession::from_files(
            BedrockProjectSettings::default(),
            vec![
                BedrockProjectFile {
                    path: "BP/entities/cow.json".into(),
                    source: r#"{"minecraft:entity":{"description":{"identifier":"demo:cow"}}}"#.into(),
                },
                BedrockProjectFile {
                    path: "RP/entity/cow.json".into(),
                    source: r#"{"minecraft:client_entity":{"description":{"identifier":"demo:cow","geometry":{"default":"geometry.demo.cow"}}}}"#.into(),
                },
                BedrockProjectFile {
                    path: "RP/models/entity/cow.json".into(),
                    source: r#"{"format_version":"1.16.0","minecraft:geometry":{"description":{"identifier":"geometry.demo.cow"},"bones":[]}}"#.into(),
                },
            ],
            pack_roots(),
        );

    assert_eq!(
        index.lightning_cache_data_for(
            "clientEntity",
            Some("RP/entity/cow.json"),
            Some("geometryIdentifier"),
        ),
        BTreeMap::from([(
            "geometryIdentifier".into(),
            vec!["geometry.demo.cow".into()]
        )]),
    );
    assert_eq!(
        index.lightning_find(
            "geometry",
            "identifier",
            &["geometry.demo.cow".into()],
            false,
        ),
        vec!["RP/models/entity/cow.json".to_owned()],
    );

    let members = member_paths(&index, "BP/entities/cow.json");
    assert!(members.contains("RP/entity/cow.json"));
    assert!(members.contains("RP/models/entity/cow.json"));
}

#[test]
fn buoy_project_shape_links_behavior_entity_to_array_geometry() {
    let index = crate::ProjectIndexSession::from_files(
        BedrockProjectSettings::default(),
        vec![
            BedrockProjectFile {
                path: "BP/entities/buoy.json".into(),
                source: r#"{
                        "format_version": "1.16.0",
                        "minecraft:entity": {
                            "description": { "identifier": "chum:buoy" }
                        }
                    }"#
                .into(),
            },
            BedrockProjectFile {
                path: "RP/entity/buoy.json".into(),
                source: r#"{
                        "format_version": "1.10.0",
                        "minecraft:client_entity": {
                            "description": {
                                "identifier": "chum:buoy",
                                "geometry": { "default": "geometry.buoy" }
        }
    }

                    }"#
                .into(),
            },
            BedrockProjectFile {
                path: "RP/models/entity/buoy.geo.json".into(),
                source: r#"{
                        "format_version": "1.12.0",
                        "minecraft:geometry": [{
                            "description": { "identifier": "geometry.buoy" },
                            "bones": []
                        }]
                    }"#
                .into(),
            },
        ],
        pack_roots(),
    );

    let catalog = BedrockCatalog::bundled().expect("bundled catalog");
    assert_eq!(
        catalog.classify("BP/entities/buoy.json", ""),
        Some("entity")
    );
    assert_eq!(
        catalog.classify("RP/entity/buoy.json", ""),
        Some("clientEntity")
    );
    assert_eq!(
        catalog.classify("RP/models/entity/buoy.geo.json", ""),
        Some("geometry")
    );
    assert_eq!(
        index.lightning_cache_data_for(
            "clientEntity",
            Some("RP/entity/buoy.json"),
            Some("geometryIdentifier"),
        ),
        BTreeMap::from([("geometryIdentifier".into(), vec!["geometry.buoy".into()])]),
    );
    assert_eq!(
        index.lightning_find("geometry", "identifier", &["geometry.buoy".into()], false,),
        vec!["RP/models/entity/buoy.geo.json".to_owned()],
    );

    let members = member_paths(&index, "BP/entities/buoy.json");
    assert!(members.contains("RP/entity/buoy.json"));
    assert!(members.contains("RP/models/entity/buoy.geo.json"));
}

#[test]
fn materialized_queries_include_block_textures_and_tints() {
    let path = "BP/blocks/atlas_block.json";
    let source = r#"{
            "minecraft:block": {
                "description": { "identifier": "demo:atlas_block" },
                "components": {
                    "minecraft:material_instances": {
                        "*": { "texture": "atlas_block", "tint_method": "default_foliage" }
                    }
                }
            }
        }"#;
    let index = crate::ProjectIndexSession::from_files(
        BedrockProjectSettings::default(),
        vec![BedrockProjectFile {
            path: path.into(),
            source: source.into(),
        }],
        PackRoots::default(),
    );
    assert_eq!(
        index.lightning_cache_data_for("block", Some(path), Some("texture"))["texture"],
        vec!["atlas_block"]
    );
    assert_eq!(
        index.lightning_cache_data_for("block", Some(path), Some("tintMethod"))["tintMethod"],
        vec!["default_foliage"]
    );
}

#[test]
fn edits_replace_texture_facts_on_the_next_query() {
    let path = "BP/blocks/atlas_block.json";
    let source = |texture: &str| {
        format!(
            r#"{{"minecraft:block":{{"description":{{"identifier":"demo:atlas_block"}},"components":{{"minecraft:material_instances":{{"*":{{"texture":"{texture}"}}}}}}}}}}"#
        )
    };
    let mut index = crate::ProjectIndexSession::from_files(
        BedrockProjectSettings::default(),
        vec![BedrockProjectFile {
            path: path.into(),
            source: source("old_texture").into(),
        }],
        PackRoots::default(),
    );
    index.apply_file_change(path, Some(source("new_texture").into()));
    assert_eq!(
        index.lightning_cache_data_for("block", Some(path), Some("texture"))["texture"],
        vec!["new_texture"]
    );
}

#[test]
fn feature_group_cache_is_invalidated_by_project_file_changes() {
    let files = vec![
            BedrockProjectFile {
                path: "BP/entities/cache_test.json".into(),
                source: r#"{"minecraft:entity":{"description":{"identifier":"demo:cache_test"}}}"#.into(),
            },
            BedrockProjectFile {
                path: "RP/entity/cache_test.json".into(),
                source: r#"{"minecraft:client_entity":{"description":{"identifier":"demo:cache_test","geometry":{"default":"geometry.cache_test"}}}}"#.into(),
            },
        ];
    let mut index = crate::ProjectIndexSession::from_files(
        BedrockProjectSettings::default(),
        files.clone(),
        pack_roots(),
    );
    let before = member_paths(&index, "BP/entities/cache_test.json");
    assert!(!before.contains("RP/models/entity/cache_test.geo.json"));

    let mut sibling = crate::ProjectIndexSession::from_files(
        BedrockProjectSettings::default(),
        files,
        pack_roots(),
    );
    sibling.apply_file_change(
        "RP/models/entity/cache_test.geo.json",
        Some(
            r#"{"minecraft:geometry":[{"description":{"identifier":"geometry.cache_test"}}]}"#
                .into(),
        ),
    );
    let original_after_sibling = member_paths(&index, "BP/entities/cache_test.json");
    assert!(!original_after_sibling.contains("RP/models/entity/cache_test.geo.json"));

    index.apply_file_change(
        "RP/models/entity/cache_test.geo.json",
        Some(
            r#"{"minecraft:geometry":[{"description":{"identifier":"geometry.cache_test"}}]}"#
                .into(),
        ),
    );
    let after = member_paths(&index, "BP/entities/cache_test.json");
    assert!(after.contains("RP/models/entity/cache_test.geo.json"));
}

#[test]
fn translation_index_is_sorted_and_updates_incrementally() {
    let mut index = crate::ProjectIndexSession::from_files(
        BedrockProjectSettings::default(),
        vec![
            BedrockProjectFile {
                path: "RP/texts/de_DE.lang".into(),
                source: "tile.demo.name=Demo DE\n".into(),
            },
            BedrockProjectFile {
                path: "RP/texts/en_US.lang".into(),
                source: "tile.demo.name=Demo EN\ntile.demo.name=Last EN\n".into(),
            },
        ],
        Default::default(),
    );
    let matches = index.translation_matches("tile.demo.name");
    assert_eq!(matches.len(), 2);
    assert_eq!(matches[0].locale, "de_DE");
    assert_eq!(matches[1].value, "Last EN");
    assert_eq!(index.language_files().len(), 2);

    index.apply_file_change(
        "RP/texts/en_US.lang",
        Some("tile.demo.name=Updated EN\n".into()),
    );
    assert_eq!(
        index.translation_matches("tile.demo.name")[1].value,
        "Updated EN"
    );
    index.apply_file_change("RP/texts/de_DE.lang", None);
    assert_eq!(index.translation_matches("tile.demo.name").len(), 1);
}

#[test]
fn translation_lookups_match_a_merged_key_map() {
    let files = [
        ("RP/texts/en_US.lang", "b=RP b\na=RP a\na=RP a last\n"),
        ("BP/texts/en_US.lang", "a=BP a\nc=BP c\n"),
        ("RP/texts/de_DE.lang", "c=DE c\nb=DE b\n"),
        ("RP/texts/empty.lang", ""),
        ("BP/scripts/main.js", "a=not a translation\n"),
        ("RP\\texts\\pt_BR.LANG", "a=PT a\n"),
    ]
    .map(|(path, source)| BedrockProjectFile {
        path: path.into(),
        source: source.into(),
    });
    // The fold this index replaced: clone every entry into one map, then sort
    // each key's entries by locale and path.
    let mut merged = BTreeMap::<String, Vec<BedrockTranslation>>::new();
    for file in &files {
        if file.path.to_ascii_lowercase().ends_with(".lang") {
            let contribution = file_contribution(
                &file.path,
                std::sync::Arc::new(crate::LangDocument::parse(file.source.clone())),
            );
            for entry in contribution
                .translations
                .iter()
                .flat_map(|file| file.iter())
            {
                merged
                    .entry(entry.key.to_owned())
                    .or_default()
                    .push(entry.to_owned());
            }
        }
    }
    for entries in merged.values_mut() {
        entries.sort_by(|a, b| (&a.locale, &a.path).cmp(&(&b.locale, &b.path)));
    }

    let index = BedrockProjectIndex::build(BedrockProjectSettings::default(), files.to_vec());
    for key in ["a", "b", "c", "missing", ""] {
        let expected = merged.get(key).map(Vec::as_slice).unwrap_or_default();
        let actual = index.translation_matches(key);
        assert_eq!(actual.len(), expected.len(), "{key}");
        assert!(
            actual.iter().zip(expected).all(|(a, e)| a.to_owned() == *e),
            "{key}"
        );
    }
    let paths = index
        .translation_matches("a")
        .iter()
        .map(|entry| (entry.path, entry.value))
        .collect::<Vec<_>>();
    assert_eq!(
        paths,
        [
            ("BP/texts/en_US.lang", "BP a"),
            ("RP/texts/en_US.lang", "RP a last"),
            ("RP/texts/pt_BR.LANG", "PT a"),
        ]
    );
}

#[test]
fn pack_spider_ownership_navigates_forward_reverse_and_transitive_siblings() {
    let index = crate::ProjectIndexSession::from_files(
        Default::default(),
        vec![
            BedrockProjectFile {
                path: "BP/entities/source.json".into(),
                source: r#"{"format_version":"1.26.50","minecraft:entity":{"description":{"identifier":"demo:source"},"components":{}}}"#.into(),
            },
            BedrockProjectFile {
                path: "RP/entity/source.json".into(),
                source: r#"{"format_version":"1.10.0","minecraft:client_entity":{"description":{"identifier":"demo:source","materials":{"default":"entity_alphatest"},"textures":{"default":"textures/entity/source"},"geometry":{"default":"geometry.source"},"render_controllers":["controller.render.default"]}}}"#.into(),
            },
            BedrockProjectFile {
                path: "BP/spawn_rules/source.json".into(),
                source: r#"{"format_version":"1.17.0","minecraft:spawn_rules":{"description":{"identifier":"demo:source","population_control":"animal"},"conditions":[]}}"#.into(),
            },
        ],
        pack_roots(),
    );
    let paths = |file: &str, pointer: &str| -> BTreeSet<String> {
        index
            .definition_paths_for(file, pointer)
            .into_iter()
            .map(|target| target.path)
            .collect()
    };
    assert_eq!(
        paths(
            "BP/entities/source.json",
            "/minecraft:entity/description/identifier",
        ),
        BTreeSet::from([
            "BP/spawn_rules/source.json".into(),
            "RP/entity/source.json".into(),
        ]),
    );
    assert_eq!(
        paths(
            "RP/entity/source.json",
            "/minecraft:client_entity/description/identifier",
        ),
        BTreeSet::from([
            "BP/entities/source.json".into(),
            "BP/spawn_rules/source.json".into(),
        ]),
        "ownership connects are undirected like rename groups"
    );
    assert_eq!(
        paths(
            "BP/spawn_rules/source.json",
            "/minecraft:spawn_rules/description/identifier",
        ),
        BTreeSet::from([
            "BP/entities/source.json".into(),
            "RP/entity/source.json".into(),
        ]),
        "spawn rule reaches client entity transitively through the entity hub"
    );
}

#[test]
fn identifier_references_resolve_to_definition_files_not_usage_sites() {
    // Shared identifier schemas must look up definition lightning keys only.
    // Usage-site keys (particleIdentifier, fogIdentifier, …) would turn hover /
    // go-to-definition into a membership list of every referencing file.
    let index = crate::ProjectIndexSession::from_files(
        Default::default(),
        vec![
            BedrockProjectFile {
                path: "RP/particles/spark.json".into(),
                source: r#"{"format_version":"1.10.0","particle_effect":{"description":{"identifier":"demo:spark","basic_render_parameters":{"texture":"textures/particle/spark"}}}}"#.into(),
            },
            BedrockProjectFile {
                path: "RP/render_controllers/glow.json".into(),
                source: r#"{"format_version":"1.10.0","render_controllers":{"controller.render.demo.glow":{}}}"#.into(),
            },
            BedrockProjectFile {
                path: "RP/entity/one.json".into(),
                source: r#"{"format_version":"1.10.0","minecraft:client_entity":{"description":{"identifier":"demo:one","particle_effects":{"spark":"demo:spark"},"materials":{"default":"entity_alphatest"},"textures":{"default":"textures/entity/one"},"geometry":{"default":"geometry.one"},"render_controllers":["controller.render.demo.glow"]}}}"#.into(),
            },
            BedrockProjectFile {
                path: "RP/entity/two.json".into(),
                source: r#"{"format_version":"1.10.0","minecraft:client_entity":{"description":{"identifier":"demo:two","particle_effects":{"spark":"demo:spark"},"materials":{"default":"entity_alphatest"},"textures":{"default":"textures/entity/two"},"geometry":{"default":"geometry.two"},"render_controllers":["controller.render.demo.glow"]}}}"#.into(),
            },
            BedrockProjectFile {
                path: "RP/attachables/tool.json".into(),
                source: r#"{"format_version":"1.10.0","minecraft:attachable":{"description":{"identifier":"demo:tool","particle_effects":{"spark":"demo:spark"},"materials":{"default":"entity_alphatest"},"textures":{"default":"textures/entity/tool"},"geometry":{"default":"geometry.tool"},"render_controllers":["controller.render.demo.glow"]}}}"#.into(),
            },
            BedrockProjectFile {
                path: "RP/fogs/mist.json".into(),
                source: r##"{"format_version":"1.16.100","minecraft:fog_settings":{"description":{"identifier":"demo:mist"},"distance":{"air":{"fog_start":0.9,"fog_end":1.0,"fog_color":"#FFFFFF"}}}}"##.into(),
            },
            BedrockProjectFile {
                path: "BP/volumes/alpha.json".into(),
                source: r#"{"format_version":"1.17.0","minecraft:volume":{"description":{"identifier":"demo:alpha"},"components":{"minecraft:fog":{"fog_identifier":"demo:mist","priority":0}}}}"#.into(),
            },
            BedrockProjectFile {
                path: "BP/volumes/beta.json".into(),
                source: r#"{"format_version":"1.17.0","minecraft:volume":{"description":{"identifier":"demo:beta"},"components":{"minecraft:fog":{"fog_identifier":"demo:mist","priority":0}}}}"#.into(),
            },
            BedrockProjectFile {
                path: "BP/items/gem.json".into(),
                source: r#"{"format_version":"1.20.50","minecraft:item":{"description":{"identifier":"demo:gem"},"components":{}}}"#.into(),
            },
            BedrockProjectFile {
                path: "BP/recipes/a.json".into(),
                source: r#"{"format_version":"1.20.10","minecraft:recipe_shapeless":{"description":{"identifier":"demo:a"},"tags":["crafting_table"],"ingredients":[{"item":"demo:gem"}],"result":{"item":"minecraft:diamond"}}}"#.into(),
            },
            BedrockProjectFile {
                path: "BP/recipes/b.json".into(),
                source: r#"{"format_version":"1.20.10","minecraft:recipe_shapeless":{"description":{"identifier":"demo:b"},"tags":["crafting_table"],"ingredients":[{"item":"demo:gem"}],"result":{"item":"minecraft:stick"}}}"#.into(),
            },
            BedrockProjectFile {
                path: "BP/aim_assist/categories/combat.json".into(),
                source: r#"{"format_version":"1.21.50","minecraft:aim_assist_categories":{"identifier":"demo:combat","categories":[{"name":"hostile","priority":0,"default_entity":true}]}}"#.into(),
            },
            BedrockProjectFile {
                path: "BP/aim_assist/presets/a.json".into(),
                source: r#"{"format_version":"1.21.50","minecraft:aim_assist_preset":{"identifier":"demo:a","categories":"demo:combat"}}"#.into(),
            },
            BedrockProjectFile {
                path: "BP/aim_assist/presets/b.json".into(),
                source: r#"{"format_version":"1.21.50","minecraft:aim_assist_preset":{"identifier":"demo:b","categories":"demo:combat"}}"#.into(),
            },
        ],
        pack_roots(),
    );
    let paths = |file: &str, pointer: &str| -> BTreeSet<String> {
        index
            .definition_paths_for(file, pointer)
            .into_iter()
            .map(|target| target.path)
            .collect()
    };
    assert_eq!(
        paths(
            "RP/entity/one.json",
            "/minecraft:client_entity/description/particle_effects/spark",
        ),
        BTreeSet::from(["RP/particles/spark.json".into()]),
        "particle ids must resolve to the particle definition, not every CE/attachable usage"
    );
    assert_eq!(
        paths(
            "RP/entity/one.json",
            "/minecraft:client_entity/description/render_controllers/0",
        ),
        BTreeSet::from(["RP/render_controllers/glow.json".into()]),
        "render controller ids must resolve to the RC definition, not every CE/attachable usage"
    );
    assert_eq!(
        paths(
            "BP/volumes/alpha.json",
            "/minecraft:volume/components/minecraft:fog/fog_identifier",
        ),
        BTreeSet::from(["RP/fogs/mist.json".into()]),
        "fog ids must resolve to the fog definition, not every volume usage"
    );
    assert_eq!(
        paths(
            "BP/recipes/a.json",
            "/minecraft:recipe_shapeless/ingredients/0/item",
        ),
        BTreeSet::from(["BP/items/gem.json".into()]),
        "item ids must resolve to item definitions, not every recipe/attachable usage"
    );
    assert_eq!(
        paths(
            "BP/aim_assist/presets/a.json",
            "/minecraft:aim_assist_preset/categories",
        ),
        BTreeSet::from(["BP/aim_assist/categories/combat.json".into()]),
        "aim-assist category ids must resolve to the categories definition, not every preset usage"
    );
}

#[test]
fn pack_spider_block_ownership_reaches_client_block() {
    let index = crate::ProjectIndexSession::from_files(
        Default::default(),
        vec![
            BedrockProjectFile {
                path: "BP/blocks/demo.json".into(),
                source: r#"{"format_version":"1.26.50","minecraft:block":{"description":{"identifier":"demo:ore"},"components":{}}}"#.into(),
            },
            BedrockProjectFile {
                path: "RP/blocks.json".into(),
                source: r#"{"format_version":"1.1.0","demo:ore":{"textures":"demo_ore"}}"#.into(),
            },
        ],
        pack_roots(),
    );
    let forward = index.definition_paths_for(
        "BP/blocks/demo.json",
        "/minecraft:block/description/identifier",
    );
    assert!(
        forward.iter().any(|target| target.path == "RP/blocks.json"),
        "expected block → clientBlock ownership, got {forward:?}"
    );
    let identifier_pointer = index
        .lightning
        .get("RP/blocks.json")
        .into_iter()
        .flat_map(|entry| entry.rows())
        .find(|value| value.cache_key == "identifier" && value.value == "demo:ore")
        .map(|value| value.path.to_owned())
        .expect("clientBlock identifier lightning value");
    let reverse = index.definition_paths_for("RP/blocks.json", &identifier_pointer);
    assert!(
        reverse
            .iter()
            .any(|target| target.path == "BP/blocks/demo.json"),
        "expected inferred clientBlock → block ownership from {identifier_pointer}, got {reverse:?}"
    );
}

#[test]
fn declarative_references_navigate_without_a_legacy_cache_reference_rule() {
    let source = r#"{"format_version":"1.26.50","minecraft:entity":{"description":{"identifier":"demo:source"},"components":{"minecraft:projectile":{"ignored_entities":["demo:target"]}}}}"#;
    let index = crate::ProjectIndexSession::from_files(Default::default(),vec![
        BedrockProjectFile {path:"BP/entities/source.json".into(),source:source.into()},
        BedrockProjectFile {path:"BP/entities/target.json".into(),source:r#"{"format_version":"1.26.50","minecraft:entity":{"description":{"identifier":"demo:target"},"components":{}}}"#.into()},
    ], Default::default());
    let pointer = "/minecraft:entity/components/minecraft:projectile/ignored_entities/0";
    let path = "BP/entities/source.json";
    let target = "BP/entities/target.json";
    let symbol = index
        .typed_symbol_at(path, pointer)
        .expect("indexed entity reference");
    assert_eq!(
        index.typed_references(&symbol, false),
        [(path.into(), pointer.into())]
    );
    assert!(index
        .definition_paths_for(path, pointer)
        .iter()
        .any(|entry| entry.path == target));

    // The common entity schema now also emits this use for CodeLens. Keep
    // exercising the schema-only navigation fallback without that row.
    let mut index = index.into_index();
    let source_entry = index.lightning.get(path).unwrap();
    let without_use = LightningFileEntry::from_rows(
        "entity",
        source_entry
            .rows()
            .filter(|row| row.path != pointer)
            .map(|row| row.to_index_value()),
    );
    Arc::make_mut(&mut index.lightning).insert(path.into(), without_use);
    assert!(definition_targets(
        &index,
        &serde_json::from_str(source).unwrap(),
        path,
        pointer
    )
    .iter()
    .any(|entry| entry.path == target));
}

#[test]
fn schema_path_references_open_the_named_project_file() {
    let source = r#"{"format_version":"1.26.50","minecraft:entity":{"description":{"identifier":"demo:source"},"components":{"minecraft:loot":{"table":"loot_tables/drops.json"}}}}"#;
    let index = crate::ProjectIndexSession::from_files(
        Default::default(),
        vec![
            BedrockProjectFile {
                path: "BP/entities/source.json".into(),
                source: source.into(),
            },
            BedrockProjectFile {
                path: "BP/loot_tables/drops.json".into(),
                source: r#"{"pools":[]}"#.into(),
            },
        ],
        salp_bedrock_catalog::PackRoots {
            behavior_pack: Some("BP".into()),
            ..Default::default()
        },
    );
    let targets = index.definition_paths_for(
        "BP/entities/source.json",
        "/minecraft:entity/components/minecraft:loot/table",
    );
    assert!(
        targets
            .iter()
            .any(|target| { target.path == "BP/loot_tables/drops.json" && target.direct }),
        "{targets:?}"
    );
}

#[test]
fn session_changes_match_a_fresh_snapshot() {
    let settings = BedrockProjectSettings {
        namespace: Some("demo".into()),
        target_version: Some("1.21.0".into()),
        ..Default::default()
    };
    let roots = pack_roots();
    let file = |path: &str, source: &str| BedrockProjectFile {
        path: path.into(),
        source: source.into(),
    };
    let entity = |identifier: &str, event: &str| {
        format!(
            r#"{{"minecraft:entity":{{"description":{{"identifier":"{identifier}"}},"component_groups":{{"demo:g":{{}}}},"events":{{"{event}":{{}}}}}}}}"#
        )
    };
    let before = vec![
        file("BP/entities/one.json", &entity("demo:one", "demo:a")),
        file("BP/entities/two.json", &entity("demo:two", "demo:b")),
        file(
            "BP/items/pearl.json",
            r#"{"minecraft:item":{"description":{"identifier":"demo:pearl"}}}"#,
        ),
        file("RP/textures/items/pearl.png", ""),
        file("RP/texts/en_US.lang", "item.demo:pearl.name=Pearl\n"),
    ];
    let after = vec![
        file("BP/entities/one.json", &entity("demo:uno", "demo:c")),
        file(
            "BP/items/pearl.json",
            r#"{"minecraft:item":{"description":{"identifier":"demo:pearl"}}}"#,
        ),
        file(
            "BP/blocks/ore.json",
            r#"{"minecraft:block":{"description":{"identifier":"demo:ore"}}}"#,
        ),
        file("RP/textures/items/pearl.png", ""),
        file("RP/texts/en_US.lang", "item.demo:pearl.name=Shiny Pearl\n"),
    ];

    let original =
        BedrockProjectIndex::build_with_roots(settings.clone(), before.clone(), roots.clone());
    let original_documents = original.lightning_cache_data_for("entity", None, None);
    let mut forked =
        crate::ProjectIndexSession::from_files(settings.clone(), before, roots.clone());
    forked.apply_file_change(
        "BP/entities/one.json",
        Some(entity("demo:uno", "demo:c").into()),
    );
    forked.apply_file_change("BP/entities/two.json", None);
    forked.apply_file_change(
        "BP/blocks/ore.json",
        Some(r#"{"minecraft:block":{"description":{"identifier":"demo:ore"}}}"#.into()),
    );
    forked.apply_file_change(
        "RP/texts/en_US.lang",
        Some("item.demo:pearl.name=Shiny Pearl\n".into()),
    );
    let rebuilt = crate::ProjectIndexSession::from_files(settings, after, roots);

    assert_eq!(
        forked.lightning_cache_data_for("entity", None, None),
        rebuilt.lightning_cache_data_for("entity", None, None)
    );
    let paths = |index: &crate::ProjectIndexSession| {
        index
            .files()
            .into_iter()
            .map(|file| (file.path.clone(), file.source.to_string()))
            .collect::<Vec<_>>()
    };
    assert_eq!(paths(&forked), paths(&rebuilt));
    assert_eq!(forked.feature_groups(), rebuilt.feature_groups());
    // The fork owns its state: the original index is unchanged.
    assert_eq!(
        original.lightning_cache_data_for("entity", None, None),
        original_documents
    );
    assert!(original.contains_file("BP/entities/two.json"));
}

/// Independent public-format fixtures; no project captures are embedded here.
#[test]
fn legacy_cache_categories_preserve_aliases_identifiers_and_known_asset_paths() {
    let mut files = Vec::new();
    let mut expected: Vec<(&str, &str, &str, Vec<&str>)> = Vec::new();
    let mut fixture = |kind: &'static str,
                       path: &'static str,
                       source: Value,
                       fields: Vec<(&'static str, Vec<&'static str>)>| {
        files.push(BedrockProjectFile {
            path: path.into(),
            source: source.to_string().into(),
        });
        for (key, values) in fields {
            expected.push((kind, path, key, values));
        }
    };
    for (kind, root, path) in [
        (
            "clientEntity",
            "minecraft:client_entity",
            "RP/entity/salp_fixture.json",
        ),
        (
            "attachable",
            "minecraft:attachable",
            "RP/attachables/salp_fixture.json",
        ),
    ] {
        fixture(
            kind,
            path,
            json!({root:{"description":{
                "identifier":"salp_fixture:visual", "item":"salp_fixture:item",
                "textures":{"fixture_texture":"textures/salp_fixture/albedo"},
                "materials":{"fixture_material":"salp_fixture_material"},
                "geometry":{"fixture_geometry":"geometry.salp_fixture"},
                "animations":{"fixture_animation":"animation.salp_fixture"},
                "animation_controllers":[{"fixture_legacy":"controller.animation.salp_fixture"}],
                "particle_effects":{"fixture_particle":"salp_fixture:particle"},
                "sound_effects":{"fixture_sound":"salp_fixture.sound"},
                "render_controllers":["controller.render.salp_fixture"]
            }}}),
            vec![
                ("identifier", vec!["salp_fixture:visual"]),
                ("textureReference", vec!["fixture_texture"]),
                ("texturePath", vec!["RP/textures/salp_fixture/albedo.tga"]),
                ("materialReference", vec!["fixture_material"]),
                ("materialIdentifier", vec!["salp_fixture_material"]),
                ("geometryReference", vec!["fixture_geometry"]),
                ("geometryIdentifier", vec!["geometry.salp_fixture"]),
                (
                    "animationReference",
                    if kind == "clientEntity" {
                        vec!["fixture_animation", "fixture_legacy"]
                    } else {
                        vec!["fixture_animation"]
                    },
                ),
                (
                    "animationIdentifier",
                    if kind == "clientEntity" {
                        vec![
                            "animation.salp_fixture",
                            "controller.animation.salp_fixture",
                        ]
                    } else {
                        vec!["animation.salp_fixture"]
                    },
                ),
                ("particleReference", vec!["fixture_particle"]),
                ("particleIdentifier", vec!["salp_fixture:particle"]),
                (
                    "renderControllerIdentifier",
                    vec!["controller.render.salp_fixture"],
                ),
            ],
        );
    }
    fixture(
        "geometry",
        "RP/models/entity/salp_fixture.json",
        json!({"minecraft:geometry":[{
            "description":{"identifier":"geometry.salp_fixture"},
            "bones":[{"name":"fixture_bone","locators":{"fixture_locator":[0,0,0]}}]
        }]}),
        vec![
            ("identifier", vec!["geometry.salp_fixture"]),
            ("bone", vec!["fixture_bone"]),
            ("locator", vec!["fixture_locator"]),
        ],
    );
    fixture(
        "geometry",
        "RP/models/entity/salp_fixture_legacy.json",
        json!({"format_version":"1.8.0","geometry.salp_fixture_legacy":{"bones":[{"name":"fixture_legacy_bone"}]}}),
        vec![
            ("identifier", vec!["geometry.salp_fixture_legacy"]),
            ("bone", vec!["fixture_legacy_bone"]),
        ],
    );
    fixture(
        "entity",
        "BP/entities/salp_fixture.json",
        json!({"minecraft:entity":{
            "description":{"identifier":"salp_fixture:entity","animations":{"fixture_alias":"animation.salp_fixture.server"}},
            "components":{"minecraft:type_family":{"family":["fixture_family"]},"minecraft:timer":{"time_down_event":{"event":"fixture_event"}}},
            "component_groups":{"fixture_group":{}},"events":{"fixture_event":{}}
        }}),
        vec![
            ("identifier", vec!["salp_fixture:entity"]),
            ("animation", vec!["fixture_alias"]),
            ("animationIdentifier", vec!["animation.salp_fixture.server"]),
            ("event", vec!["fixture_event"]),
            ("eventReference", vec!["fixture_event"]),
            ("family", vec!["fixture_family"]),
            ("componentGroup", vec!["fixture_group"]),
        ],
    );
    for (kind, path) in [
        ("item", "BP/items/salp_fixture.json"),
        ("clientItem", "RP/items/salp_fixture.json"),
    ] {
        fixture(
            kind,
            path,
            json!({"minecraft:item":{"description":{"identifier":"salp_fixture:item"},"components":{"minecraft:icon":"fixture_icon"}}}),
            vec![
                ("identifier", vec!["salp_fixture:item"]),
                ("itemTexture", vec!["fixture_icon"]),
            ],
        );
    }
    for (kind, path) in [
        ("itemTexture", "RP/textures/item_texture.json"),
        ("terrainTexture", "RP/textures/terrain_texture.json"),
    ] {
        fixture(
            kind,
            path,
            json!({"texture_data":{"fixture_tile":{"textures":["textures/salp_fixture/albedo","textures/salp_fixture/detail"]}}}),
            vec![
                ("texture", vec!["fixture_tile"]),
                (
                    "texturePath",
                    vec![
                        "RP/textures/salp_fixture/albedo.tga",
                        "RP/textures/salp_fixture/detail.jpg",
                    ],
                ),
            ],
        );
    }
    fixture(
        "particle",
        "RP/particles/salp_fixture.json",
        json!({"particle_effect":{"description":{"identifier":"salp_fixture:particle","basic_render_parameters":{"texture":"textures/salp_fixture/albedo"}},"events":{"fixture_particle_event":{}}}}),
        vec![
            ("identifier", vec!["salp_fixture:particle"]),
            ("texturePath", vec!["RP/textures/salp_fixture/albedo.tga"]),
            ("event", vec!["fixture_particle_event"]),
        ],
    );
    fixture(
        "clientAnimation",
        "RP/animations/salp_fixture.json",
        json!({"animations":{"animation.salp_fixture":{"particle_effects":{"0.0":{"effect":"fixture_particle"}},"sound_effects":{"0.0":{"effect":"fixture_sound"}}}}}),
        vec![
            ("identifier", vec!["animation.salp_fixture"]),
            ("particleEffect", vec!["fixture_particle"]),
            ("soundEffect", vec!["fixture_sound"]),
        ],
    );
    fixture(
        "clientAnimationController",
        "RP/animation_controllers/salp_fixture.json",
        json!({"animation_controllers":{"controller.animation.salp_fixture":{"states":{"fixture_state":{"animations":["fixture_animation"]}}}}}),
        vec![
            ("identifier", vec!["controller.animation.salp_fixture"]),
            ("state", vec!["fixture_state"]),
            ("animationReference", vec!["fixture_animation"]),
        ],
    );
    fixture(
        "renderController",
        "RP/render_controllers/salp_fixture.json",
        json!({"render_controllers":{"controller.render.salp_fixture":{}}}),
        vec![("identifier", vec!["controller.render.salp_fixture"])],
    );
    fixture(
        "clientBlock",
        "RP/blocks.json",
        json!({"format_version":"1.1.0","salp_fixture:block":{}}),
        vec![("identifier", vec!["salp_fixture:block"])],
    );
    fixture(
        "manifest",
        "RP/manifest.json",
        json!({"header":{"uuid":"aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee"}}),
        vec![("uuid", vec!["aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee"])],
    );
    fixture(
        "clientSound",
        "RP/sounds.json",
        json!({"block_sounds":{"salp_fixture:block":{"events":{"fixture_sound_event":{}}}}}),
        vec![("soundEvent", vec!["fixture_sound_event"])],
    );
    fixture(
        "soundDefinition",
        "RP/sounds/sound_definitions.json",
        json!({"sound_definitions":{"salp_fixture.sound":{}}}),
        vec![("identifier", vec!["salp_fixture.sound"])],
    );
    fixture(
        "spawnRule",
        "BP/spawn_rules/salp_fixture.json",
        json!({"minecraft:spawn_rules":{"description":{"identifier":"salp_fixture:entity"}}}),
        vec![("identifier", vec!["salp_fixture:entity"])],
    );
    fixture(
        "dialogue",
        "BP/dialogue/salp_fixture.json",
        json!({"minecraft:npc_dialogue":{"scenes":[{"scene_tag":"fixture_scene"}]}}),
        vec![("sceneTag", vec!["fixture_scene"])],
    );
    fixture(
        "lootTable",
        "BP/loot_tables/salp_fixture.json",
        json!({"pools":[{"entries":[{"type":"loot_table","name":"loot_tables/salp_fixture_nested.json"}]}]}),
        vec![(
            "lootTablePath",
            vec!["BP/loot_tables/salp_fixture_nested.json"],
        )],
    );
    fixture(
        "flipbookTexture",
        "RP/textures/flipbook_textures.json",
        json!([{"atlas_tile":"fixture_tile","flipbook_texture":"textures/salp_fixture/albedo"}]),
        vec![
            ("texture", vec!["fixture_tile"]),
            ("texturePath", vec!["RP/textures/salp_fixture/albedo.tga"]),
        ],
    );
    for path in [
        "RP/textures/salp_fixture/albedo.tga",
        "RP/textures/salp_fixture/albedo.png",
        "RP/textures/salp_fixture/detail.jpg",
    ] {
        files.push(BedrockProjectFile {
            path: path.into(),
            source: "".into(),
        });
    }
    let index = BedrockProjectIndex::build_with_roots(Default::default(), files, pack_roots());
    for (kind, path, key, mut values) in expected {
        values.sort();
        assert_eq!(
            index
                .lightning_cache_data_for(kind, Some(path), Some(key))
                .remove(key)
                .unwrap_or_default(),
            values,
            "{kind}/{key}"
        );
    }
    let data =
        index.lightning_cache_data_for("clientEntity", Some("RP/entity/salp_fixture.json"), None);
    assert_eq!(data["soundEffectReference"], vec!["fixture_sound"]);
    assert_eq!(data["soundEffectIdentifier"], vec!["salp_fixture.sound"]);
    assert_eq!(
        index.lightning_cache_data_for(
            "attachable",
            Some("RP/attachables/salp_fixture.json"),
            Some("itemIdentifier")
        )["itemIdentifier"],
        vec!["salp_fixture:item"]
    );
}

#[test]
fn translation_values_and_catalog_edits_invalidate_project_diagnostics() {
    let mut index = crate::ProjectIndexSession::from_files(
        Default::default(),
        vec![
            BedrockProjectFile {
                path: "RP/texts/en_US.lang".into(),
                source: "demo.key=Hello %s\n".into(),
            },
            BedrockProjectFile {
                path: "RP/texts/languages.json".into(),
                source: "[\"en_US\"]".into(),
            },
        ],
        Default::default(),
    );
    let first = index.declarations_fingerprint();
    index.apply_file_change("RP/texts/en_US.lang", Some("demo.key=Hello\n".into()));
    let second = index.declarations_fingerprint();
    assert_ne!(first, second);
    index.apply_file_change(
        "RP/texts/languages.json",
        Some("[\"en_US\", \"de_DE\"]".into()),
    );
    assert_ne!(second, index.declarations_fingerprint());
}

#[test]
fn script_modules_selective_refresh_retains_beta_api_gates() {
    let definitions = [
        "https://cdn.jsdelivr.net/npm/@minecraft/server@2.10.0-beta.1.26.40-stable/index.d.ts",
        "https://cdn.jsdelivr.net/npm/@minecraft/server-ui@2.2.0-beta.1.26.40-stable/index.d.ts",
    ];
    for enabled in [false, true] {
        let index = BedrockProjectIndex::build(
            BedrockProjectSettings {
                experimental_gameplay: BTreeMap::from([(
                    "enableGameTestFramework".into(),
                    enabled,
                )]),
                ..Default::default()
            },
            Vec::new(),
        );
        let modules = index.script_modules();
        for definition in definitions {
            assert_eq!(
                modules.iter().any(|m| m.definition == definition),
                enabled,
                "{definition}"
            );
        }
    }
}

#[test]
fn item_and_block_feature_groups_discover_all_recipe_item_forms() {
    let recipes = [
        (
            "shaped",
            json!({"minecraft:recipe_shaped":{"key":{"A":{"item":"demo:ore"}},"result":[{"item":"demo:gem"}]}}),
        ),
        (
            "shapeless",
            json!({"minecraft:recipe_shapeless":{"ingredients":[{"item":"demo:gem"}],"result":{"item":"demo:ore"}}}),
        ),
        (
            "furnace",
            json!({"minecraft:recipe_furnace":{"input":"demo:ore","output":"demo:gem"}}),
        ),
        (
            "smithing",
            json!({"minecraft:recipe_smithing_transform":{"base":"demo:gem","addition":{"item":"demo:ore"},"template":"minecraft:netherite_upgrade_smithing_template","result":"demo:gem"}}),
        ),
        (
            "trim",
            json!({"minecraft:recipe_smithing_trim":{"base":{"item":"demo:gem"},"addition":"demo:ore","template":"minecraft:coast_armor_trim_smithing_template"}}),
        ),
        (
            "brewing",
            json!({"minecraft:recipe_brewing_mix":{"input":"demo:ore","reagent":"demo:gem","output":"minecraft:potion"}}),
        ),
        (
            "reduction",
            json!({"minecraft:recipe_material_reduction":{"input":{"item":"demo:ore"},"output":[{"item":"demo:gem","count":2}]}}),
        ),
    ];
    let mut files = vec![
        BedrockProjectFile {
            path: "BP/items/gem.json".into(),
            source: json!({"minecraft:item":{"description":{"identifier":"demo:gem"}}})
                .to_string()
                .into(),
        },
        BedrockProjectFile {
            path: "BP/blocks/ore.json".into(),
            source: json!({"minecraft:block":{"description":{"identifier":"demo:ore"}}})
                .to_string()
                .into(),
        },
    ];
    files.extend(recipes.iter().map(|(name, source)| BedrockProjectFile {
        path: format!("BP/recipes/{name}.json"),
        source: source.to_string().into(),
    }));
    let index = crate::ProjectIndexSession::from_files(
        BedrockProjectSettings::default(),
        files,
        pack_roots(),
    );
    for root in ["BP/items/gem.json", "BP/blocks/ore.json"] {
        let group = index.feature_group_for_path(root);
        for (name, _) in &recipes {
            assert!(
                group
                    .members
                    .iter()
                    .any(|member| member.path == format!("BP/recipes/{name}.json")),
                "{root} did not discover {name}"
            );
        }
    }
}

#[test]
fn feature_groups_discover_tag_ingredients_and_custom_crafting_stations() {
    let files = [
        ("BP/items/gem.json", json!({"minecraft:item":{"description":{"identifier":"demo:gem"},"components":{"minecraft:tags":{"tags":["demo:gem_material"]}}}})),
        ("BP/blocks/forge.json", json!({"minecraft:block":{"description":{"identifier":"demo:forge"},"components":{"minecraft:crafting_table":{"crafting_tags":["demo:forge"]}}}})),
        ("BP/recipes/tagged.json", json!({"minecraft:recipe_shapeless":{"ingredients":[{"tag":"demo:gem_material"}],"result":{"item":"minecraft:diamond"}}})),
        ("BP/recipes/station.json", json!({"minecraft:recipe_shapeless":{"tags":["demo:forge"],"ingredients":[{"item":"minecraft:stone"}],"result":{"item":"minecraft:diamond"}}})),
    ].into_iter().map(|(path, source)| BedrockProjectFile { path: path.into(), source: source.to_string().into() }).collect();
    let index = crate::ProjectIndexSession::from_files(
        BedrockProjectSettings::default(),
        files,
        pack_roots(),
    );
    for (root, recipe) in [
        ("BP/items/gem.json", "BP/recipes/tagged.json"),
        ("BP/blocks/forge.json", "BP/recipes/station.json"),
    ] {
        assert!(index
            .feature_group_for_path(root)
            .members
            .iter()
            .any(|member| member.path == recipe));
    }
}

#[test]
fn recipe_key_definition_highlights_the_pattern_character() {
    let source = r#"{"format_version":"1.20.80","minecraft:recipe_shaped":{"pattern":["AB","C "],"key":{"A":{"item":"minecraft:stick"}}}}"#;
    let path = "BP/recipes/test.json";
    let index = BedrockProjectIndex::build(
        BedrockProjectSettings::default(),
        vec![BedrockProjectFile {
            path: path.into(),
            source: source.into(),
        }],
    );
    let instance = serde_json::from_str::<serde_json::Value>(source).unwrap();
    let pointer = "/minecraft:recipe_shaped/key/A";
    let targets = definition_targets(&index, &instance, path, pointer);
    assert_eq!(
        targets,
        vec![DefinitionTargetPath {
            path: path.into(),
            direct: false,
            pointer: Some("/minecraft:recipe_shaped/pattern/0".into()),
            span: Some((0, 1)),
        }]
    );
}

#[test]
fn entity_property_definition_keeps_the_property_pointer() {
    let source = r#"{"format_version":"1.21.0","minecraft:entity":{"description":{"identifier":"demo:one","properties":{"demo:mode":{"type":"enum","values":["a","b"]}},"aliases":{"default":{"demo:mode":"a"}}}}}"#;
    let path = "BP/entities/one.json";
    let index = BedrockProjectIndex::build(
        BedrockProjectSettings::default(),
        vec![BedrockProjectFile {
            path: path.into(),
            source: source.into(),
        }],
    );
    let instance = serde_json::from_str::<serde_json::Value>(source).unwrap();
    let pointer = "/minecraft:entity/description/aliases/default/demo:mode";
    let targets = definition_targets(&index, &instance, path, pointer);
    assert_eq!(
        targets,
        vec![DefinitionTargetPath {
            path: path.into(),
            direct: false,
            pointer: Some("/minecraft:entity/description/properties/demo:mode".into()),
            span: None,
        }]
    );
}

#[test]
fn pack_scoped_manifest_definition_normalizes_absolute_source_paths() {
    let manifest = r#"{
  "format_version": 2,
  "header": {
    "name": "pack.name",
    "description": "Demo",
    "uuid": "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
    "version": [1, 0, 0]
  },
  "modules": [{
    "type": "data",
    "uuid": "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
    "version": [1, 0, 0]
  }]
}"#;
    let index = BedrockProjectIndex::build_with_roots(
        BedrockProjectSettings::default(),
        vec![
            BedrockProjectFile {
                path: "BP/manifest.json".into(),
                source: manifest.into(),
            },
            BedrockProjectFile {
                path: "BP/texts/en_US.lang".into(),
                source: "pack.name=Behavior\n".into(),
            },
            BedrockProjectFile {
                path: "RP/texts/en_US.lang".into(),
                source: "pack.name=Resource\n".into(),
            },
        ],
        pack_roots(),
    );
    let instance = serde_json::from_str::<serde_json::Value>(manifest).unwrap();
    let targets = definition_targets(
        &index,
        &instance,
        "/salp/workspace/demo/BP/manifest.json",
        "/header/name",
    );
    assert_eq!(
        targets
            .iter()
            .map(|target| target.path.as_str())
            .collect::<Vec<_>>(),
        vec!["BP/texts/en_US.lang"]
    );
}

#[test]
fn client_biome_environment_identifiers_point_at_one_definition() {
    let client = r#"{"format_version":"1.21.130","minecraft:client_biome":{"description":{"identifier":"demo:mire"},"components":{
      "minecraft:fog_appearance":{"fog_identifier":"demo:fog"},
      "minecraft:atmosphere_identifier":{"atmosphere_identifier":"demo:atmosphere"},
      "minecraft:color_grading_identifier":{"color_grading_identifier":"demo:grading"},
      "minecraft:lighting_identifier":{"lighting_identifier":"demo:lighting"},
      "minecraft:water_identifier":{"water_identifier":"demo:water"}
    }}}"#;
    let definition = |root: &str, identifier: &str| {
        format!(
            r#"{{"format_version":"1.21.40","minecraft:{root}":{{"description":{{"identifier":"{identifier}"}}}}}}"#
        )
    };
    let files = [
        ("RP/biomes/mire.client_biome.json", client.to_owned()),
        ("RP/fogs/fog.json", definition("fog_settings", "demo:fog")),
        (
            "RP/atmospherics/atmosphere.json",
            definition("atmosphere_settings", "demo:atmosphere"),
        ),
        (
            "RP/color_grading/grading.json",
            definition("color_grading_settings", "demo:grading"),
        ),
        (
            "RP/lighting/lighting.json",
            definition("lighting_settings", "demo:lighting"),
        ),
        (
            "RP/water/water.json",
            definition("water_settings", "demo:water"),
        ),
    ];
    let index = crate::ProjectIndexSession::from_files(
        Default::default(),
        files
            .into_iter()
            .map(|(path, source)| BedrockProjectFile {
                path: path.into(),
                source: source.into(),
            })
            .collect(),
        salp_bedrock_catalog::PackRoots {
            resource_pack: Some("RP".into()),
            ..Default::default()
        },
    );
    let components = "/minecraft:client_biome/components";
    for (component, path, root) in [
        (
            "fog_appearance/fog_identifier",
            "RP/fogs/fog.json",
            "fog_settings",
        ),
        (
            "atmosphere_identifier/atmosphere_identifier",
            "RP/atmospherics/atmosphere.json",
            "atmosphere_settings",
        ),
        (
            "color_grading_identifier/color_grading_identifier",
            "RP/color_grading/grading.json",
            "color_grading_settings",
        ),
        (
            "lighting_identifier/lighting_identifier",
            "RP/lighting/lighting.json",
            "lighting_settings",
        ),
        (
            "water_identifier/water_identifier",
            "RP/water/water.json",
            "water_settings",
        ),
    ] {
        let pointer = format!("{components}/minecraft:{component}");
        let targets = index.definition_paths_for("RP/biomes/mire.client_biome.json", &pointer);
        // One target, so the editor jumps instead of asking which to open.
        assert_eq!(
            targets
                .iter()
                .map(|target| (target.path.as_str(), target.pointer.as_deref()))
                .collect::<Vec<_>>(),
            [(
                path,
                Some(format!("/minecraft:{root}/description/identifier").as_str())
            )],
            "{pointer}"
        );
        assert!(
            index
                .typed_symbol_at("RP/biomes/mire.client_biome.json", &pointer)
                .is_some(),
            "{pointer} is not a typed symbol"
        );
    }
}

#[test]
fn client_biome_ambient_sounds_link_their_named_sounds() {
    let client = r#"{"format_version":"1.21.120","minecraft:client_biome":{"description":{"identifier":"demo:mire"},"components":{
      "minecraft:ambient_sounds":{"underwater_addition":{"asset":"demo.bubbles","chance":0.01},"underwater_loop":"demo.drone"}
    }}}"#;
    let sounds = r#"{"individual_named_sounds":{"sounds":{"demo.bubbles":{"sound":"demo.bubbles"},"demo.drone":{"sound":"demo.drone"}}}}"#;
    let index = crate::ProjectIndexSession::from_files(
        Default::default(),
        vec![
            BedrockProjectFile {
                path: "RP/biomes/mire.client_biome.json".into(),
                source: client.into(),
            },
            BedrockProjectFile {
                path: "RP/sounds.json".into(),
                source: sounds.into(),
            },
        ],
        salp_bedrock_catalog::PackRoots {
            resource_pack: Some("RP".into()),
            ..Default::default()
        },
    );
    let sounds = "/minecraft:client_biome/components/minecraft:ambient_sounds";
    for (pointer, name) in [
        (
            format!("{sounds}/underwater_addition/asset"),
            "demo.bubbles",
        ),
        (format!("{sounds}/underwater_loop"), "demo.drone"),
    ] {
        let named = format!("/individual_named_sounds/sounds/{name}");
        assert_eq!(
            index
                .definition_paths_for("RP/biomes/mire.client_biome.json", &pointer)
                .iter()
                .map(|target| (target.path.as_str(), target.pointer.as_deref()))
                .collect::<Vec<_>>(),
            [("RP/sounds.json", Some(named.as_str()))]
        );
        // References, rename and highlights see the biome's use and the declaration.
        let symbol = index
            .typed_symbol_at("RP/biomes/mire.client_biome.json", &pointer)
            .expect("ambient sounds are typed symbols");
        assert_eq!(
            index.typed_references(&symbol, false),
            [(
                "RP/biomes/mire.client_biome.json".to_owned(),
                pointer.clone()
            )]
        );
        assert_eq!(
            index.typed_occurrences(&symbol),
            [
                (
                    "RP/biomes/mire.client_biome.json".to_owned(),
                    pointer.clone()
                ),
                ("RP/sounds.json".to_owned(), named.clone()),
            ]
        );
    }
}

#[test]
fn entity_and_attachable_materials_link_their_material_files() {
    let index = crate::ProjectIndexSession::from_files(
        Default::default(),
        vec![
            BedrockProjectFile {
                path: "RP/entity/ghost.entity.json".into(),
                source: r#"{"format_version":"1.10.0","minecraft:client_entity":{"description":{"identifier":"demo:ghost","materials":{"default":"ghost"}}}}"#.into(),
            },
            BedrockProjectFile {
                path: "RP/attachables/veil.json".into(),
                source: r#"{"format_version":"1.10.0","minecraft:attachable":{"description":{"identifier":"demo:veil","materials":{"default":"ghost","enchanted":"entity_alphatest_glint"}}}}"#.into(),
            },
            BedrockProjectFile {
                path: "RP/materials/ghost.material".into(),
                source: r#"{"materials":{"version":"1.0.0","ghost:entity_alphatest":{"+states":["Blending"]}}}"#.into(),
            },
        ],
        salp_bedrock_catalog::PackRoots {
            resource_pack: Some("RP".into()),
            ..Default::default()
        },
    );
    // A material file names its materials without their parents, and never its version.
    assert_eq!(
        index.lightning_cache_data_for("material", None, Some("identifier")),
        BTreeMap::from([("identifier".into(), vec!["ghost".into()])]),
    );
    let declared = "/materials/ghost:entity_alphatest";
    for (path, pointer) in [
        (
            "RP/entity/ghost.entity.json",
            "/minecraft:client_entity/description/materials/default",
        ),
        (
            "RP/attachables/veil.json",
            "/minecraft:attachable/description/materials/default",
        ),
    ] {
        assert_eq!(
            index
                .definition_paths_for(path, pointer)
                .iter()
                .map(|target| (target.path.as_str(), target.pointer.as_deref()))
                .collect::<Vec<_>>(),
            [("RP/materials/ghost.material", Some(declared))]
        );
        // References, rename and highlights see both uses and the declaration.
        let symbol = index
            .typed_symbol_at(path, pointer)
            .expect("materials are typed symbols");
        assert_eq!(
            index.typed_occurrences(&symbol),
            [
                (
                    "RP/attachables/veil.json".to_owned(),
                    "/minecraft:attachable/description/materials/default".to_owned()
                ),
                (
                    "RP/entity/ghost.entity.json".to_owned(),
                    "/minecraft:client_entity/description/materials/default".to_owned()
                ),
                (
                    "RP/materials/ghost.material".to_owned(),
                    declared.to_owned()
                ),
            ]
        );
    }
}

#[test]
fn a_geometry_that_inherits_is_named_before_the_colon() {
    let index = crate::ProjectIndexSession::from_files(
        Default::default(),
        vec![
            BedrockProjectFile {
                path: "RP/entity/king.entity.json".into(),
                source: r#"{"format_version":"1.10.0","minecraft:client_entity":{"description":{"identifier":"demo:king","geometry":{"default":"geometry.king"}}}}"#.into(),
            },
            BedrockProjectFile {
                path: "RP/models/entity/king.json".into(),
                source: r#"{"format_version":"1.8.0","geometry.king:geometry.knight":{"bones":[]}}"#.into(),
            },
            BedrockProjectFile {
                path: "RP/models/entity/knight.json".into(),
                source: r#"{"format_version":"1.8.0","geometry.knight":{"bones":[]}}"#.into(),
            },
        ],
        salp_bedrock_catalog::PackRoots {
            resource_pack: Some("RP".into()),
            ..Default::default()
        },
    );
    assert_eq!(
        index.lightning_cache_data_for("geometry", None, Some("identifier")),
        BTreeMap::from([(
            "identifier".into(),
            vec!["geometry.king".into(), "geometry.knight".into()]
        )]),
    );
    let entity = "RP/entity/king.entity.json";
    let used = "/minecraft:client_entity/description/geometry/default";
    let declared = "/geometry.king:geometry.knight";
    assert_eq!(
        index
            .definition_paths_for(entity, used)
            .iter()
            .map(|target| (target.path.as_str(), target.pointer.as_deref()))
            .collect::<Vec<_>>(),
        [("RP/models/entity/king.json", Some(declared))]
    );
    // References and rename see the use and the name half of the key.
    let symbol = index
        .typed_symbol_at(entity, used)
        .expect("geometries are typed symbols");
    assert_eq!(
        index.typed_occurrences(&symbol),
        [
            (entity.to_owned(), used.to_owned()),
            ("RP/models/entity/king.json".to_owned(), declared.to_owned()),
        ]
    );
    // The base is in use through the model that inherits it.
    let knight = crate::TypedSymbol {
        value: "geometry.knight".into(),
        ..symbol
    };
    assert_eq!(
        index.typed_occurrences(&knight),
        [
            ("RP/models/entity/king.json".to_owned(), declared.to_owned()),
            (
                "RP/models/entity/knight.json".to_owned(),
                "/geometry.knight".to_owned()
            ),
        ]
    );
}

#[test]
fn unwrapped_material_files_declare_their_materials_to_particles() {
    let index = crate::ProjectIndexSession::from_files(
        Default::default(),
        vec![
            BedrockProjectFile {
                path: "RP/particles/spark.json".into(),
                source: r#"{"format_version":"1.10.0","particle_effect":{"description":{"identifier":"demo:spark","basic_render_parameters":{"material":"spark","texture":"textures/particle/particles"}}}}"#.into(),
            },
            BedrockProjectFile {
                path: "RP/materials/spark.material".into(),
                source: r#"{"spark:particles_blend":{}}"#.into(),
            },
        ],
        salp_bedrock_catalog::PackRoots {
            resource_pack: Some("RP".into()),
            ..Default::default()
        },
    );
    assert_eq!(
        index.lightning_cache_data_for("material", None, Some("identifier")),
        BTreeMap::from([("identifier".into(), vec!["spark".into()])]),
    );
    let symbol = index
        .typed_symbol_at(
            "RP/particles/spark.json",
            "/particle_effect/description/basic_render_parameters/material",
        )
        .expect("particle materials are typed symbols");
    assert_eq!(
        index.typed_occurrences(&symbol),
        [
            (
                "RP/materials/spark.material".to_owned(),
                "/spark:particles_blend".to_owned()
            ),
            (
                "RP/particles/spark.json".to_owned(),
                "/particle_effect/description/basic_render_parameters/material".to_owned()
            ),
        ]
    );
}

#[test]
fn incremental_updates_match_fresh_build_across_all_indexed_queries() {
    let settings = BedrockProjectSettings {
        namespace: Some("demo".into()),
        target_version: Some("1.21.0".into()),
        ..Default::default()
    };
    let roots = pack_roots();
    let file = |path: &str, source: &str| BedrockProjectFile {
        path: path.into(),
        source: source.into(),
    };
    let entity_src = |id: &str, health: u32, event: &str| {
        format!(
            r#"{{"format_version":"1.21.0","minecraft:entity":{{"description":{{"identifier":"{id}","is_spawnable":true,"properties":{{"demo:mode":{{"type":"int","range":[0,2],"default":0}}}}}},"component_groups":{{"demo:active":{{"minecraft:scale":{{"value":1.5}}}}}},"components":{{"minecraft:health":{{"value":{health}}}}},"events":{{"{event}":{{"add":{{"component_groups":["demo:active"]}}}}}}}}}}"#
        )
    };
    let initial = vec![
        file(
            "BP/entities/alpha.json",
            &entity_src("demo:alpha", 20, "demo:go"),
        ),
        file(
            "BP/entities/beta.json",
            &entity_src("demo:beta", 10, "demo:run"),
        ),
        file(
            "RP/entity/alpha.entity.json",
            r#"{"format_version":"1.10.0","minecraft:client_entity":{"description":{"identifier":"demo:alpha","materials":{"default":"entity_alphatest"},"textures":{"default":"textures/entity/alpha"},"geometry":{"default":"geometry.demo.alpha"},"render_controllers":["controller.render.default"]}}}"#,
        ),
        file(
            "BP/spawn_rules/alpha.json",
            r#"{"format_version":"1.17.0","minecraft:spawn_rules":{"description":{"identifier":"demo:alpha","population_control":"animal"},"conditions":[]}}"#,
        ),
        file(
            "RP/models/entity/alpha.geo.json",
            r#"{"format_version":"1.12.0","minecraft:geometry":[{"description":{"identifier":"geometry.demo.alpha"},"bones":[]}]}"#,
        ),
        file(
            "BP/blocks/lamp.json",
            r#"{"format_version":"1.21.0","minecraft:block":{"description":{"identifier":"demo:lamp","states":{"demo:lit":[false,true]}},"components":{"minecraft:material_instances":{"*":{"texture":"lamp_tex"}}}}}"#,
        ),
        file(
            "BP/blocks/stone.json",
            r#"{"format_version":"1.21.0","minecraft:block":{"description":{"identifier":"demo:stone"},"components":{"minecraft:material_instances":{"*":{"texture":"stone_tex"}}}}}"#,
        ),
        file(
            "BP/items/gem.json",
            r#"{"format_version":"1.21.0","minecraft:item":{"description":{"identifier":"demo:gem"},"components":{"minecraft:icon":"gem_icon"}}}"#,
        ),
        file(
            "RP/textures/terrain_texture.json",
            r#"{"texture_data":{"lamp_tex":{"textures":"textures/blocks/lamp"},"stone_tex":{"textures":["textures/blocks/stone_a","textures/blocks/stone_b"]}}}"#,
        ),
        file(
            "RP/textures/item_texture.json",
            r#"{"texture_data":{"gem_icon":{"textures":"textures/items/gem"}}}"#,
        ),
        file("RP/textures/entity/alpha.png", ""),
        file("RP/textures/blocks/lamp.png", ""),
        file("RP/textures/blocks/stone_a.png", ""),
        file("RP/textures/blocks/stone_b.png", ""),
        file("RP/textures/items/gem.png", ""),
        file(
            "RP/texts/en_US.lang",
            "entity.demo:alpha.name=Alpha\ntile.demo:lamp.name=Lamp\nitem.demo:gem.name=Gem\ndemo.unused.tip=Unused\n",
        ),
        file(
            "RP/texts/de_DE.lang",
            "entity.demo:alpha.name=Alpha DE\ntile.demo:lamp.name=Lampe\n",
        ),
        file(
            "BP/texts/en_US.lang",
            "entity.demo:alpha.name=Alpha BP\n",
        ),
        file(
            "BP/scripts/main.ts",
            "blockComponentRegistry.registerCustomComponent('demo:glow', {});\n",
        ),
    ];

    let mut session =
        crate::ProjectIndexSession::from_files(settings.clone(), initial, roots.clone());

    let assert_full_parity = |label: &str, session: &crate::ProjectIndexSession| {
        let fresh = crate::ProjectIndexSession::from_files(
            settings.clone(),
            session.files(),
            roots.clone(),
        );
        let inc = session.index();
        let ref_idx = fresh.index();

        assert_eq!(inc, ref_idx, "{label}: index equality");
        assert!(inc.same_declarations(ref_idx), "{label}: same_declarations");
        assert_eq!(
            inc.declarations_fingerprint(),
            ref_idx.declarations_fingerprint(),
            "{label}: declarations_fingerprint"
        );

        let collect_declared = |idx: &BedrockProjectIndex| {
            let mut out = Vec::new();
            idx.for_each_declared_identifier(|p, k, v| {
                out.push((p.to_owned(), k.to_owned(), v.to_owned()));
            });
            out
        };
        assert_eq!(
            collect_declared(inc),
            collect_declared(ref_idx),
            "{label}: for_each_declared_identifier"
        );

        for (path, ptr) in [
            (
                "BP/entities/alpha.json",
                "/minecraft:entity/description/identifier",
            ),
            (
                "RP/entity/alpha.entity.json",
                "/minecraft:client_entity/description/identifier",
            ),
            (
                "RP/models/entity/alpha.geo.json",
                "/minecraft:geometry/0/description/identifier",
            ),
            (
                "BP/blocks/lamp.json",
                "/minecraft:block/description/identifier",
            ),
        ] {
            let sym_inc = inc.typed_symbol_at(path, ptr);
            let sym_ref = ref_idx.typed_symbol_at(path, ptr);
            assert_eq!(sym_inc, sym_ref, "{label}: typed_symbol_at({path}, {ptr})");
            if let Some(sym) = sym_inc {
                assert_eq!(
                    inc.typed_occurrences(&sym),
                    ref_idx.typed_occurrences(&sym),
                    "{label}: typed_occurrences({sym:?})"
                );
            }
        }

        for key in [
            "entity.demo:alpha.name",
            "entity.demo:alpha_v2.name",
            "tile.demo:lamp.name",
            "item.demo:gem.name",
            "demo.unused.tip",
            "demo.added.key",
            "missing.key",
        ] {
            assert_eq!(
                inc.translation_matches(key),
                ref_idx.translation_matches(key),
                "{label}: translation_matches({key})"
            );
        }

        let catalog = BedrockCatalog::bundled().unwrap();
        let ctx_inc = inc.schema_context();
        let ctx_ref = ref_idx.schema_context();
        for (kind, key) in [
            ("entity", "identifier"),
            ("entity", "event"),
            ("entity", "property"),
            ("clientEntity", "identifier"),
            ("clientEntity", "texturePath"),
            ("block", "identifier"),
            ("block", "texturePath"),
            ("item", "identifier"),
            ("item", "texturePath"),
            ("terrainTexture", "texture"),
            ("lang", "key"),
        ] {
            assert_eq!(
                inc.lightning_cache_data_for(kind, None, Some(key)),
                ref_idx.lightning_cache_data_for(kind, None, Some(key)),
                "{label}: cache_data_for({kind}, {key})"
            );
            assert_eq!(
                inc.lightning_cache_data_for(kind, None, None),
                ref_idx.lightning_cache_data_for(kind, None, None),
                "{label}: cache_data_for({kind}, None)"
            );
            let query = IndexQuery {
                kind: kind.into(),
                key: key.into(),
                ..Default::default()
            };
            assert_eq!(
                ctx_inc.reference_values(&query),
                ctx_ref.reference_values(&query),
                "{label}: ctx.reference_values({kind}, {key})"
            );
        }
        assert_eq!(
            catalog.block_state_domains("demo:lamp", &ctx_inc),
            catalog.block_state_domains("demo:lamp", &ctx_ref),
            "{label}: block_state_domains"
        );
        assert_eq!(
            inc.unreferenced_translations(),
            ref_idx.unreferenced_translations(),
            "{label}: unreferenced_translations"
        );
        assert_eq!(
            inc.entity_event_uses, ref_idx.entity_event_uses,
            "{label}: entity_event_uses"
        );
        assert_eq!(
            inc.entity_event_use("demo:go"),
            ref_idx.entity_event_use("demo:go"),
            "{label}: entity_event_use"
        );
        assert_eq!(
            inc.declares_entity_property("demo:mode"),
            ref_idx.declares_entity_property("demo:mode"),
            "{label}: declares_entity_property"
        );
        assert_eq!(
            session.feature_groups(),
            fresh.feature_groups(),
            "{label}: feature_groups"
        );
        assert_eq!(
            session.feature_catalog("entity"),
            fresh.feature_catalog("entity"),
            "{label}: feature_catalog(entity)"
        );
    };

    assert_full_parity("initial", &session);

    // 1. Entity body edit (non-declaration)
    session.apply_file_change(
        "BP/entities/alpha.json",
        Some(entity_src("demo:alpha", 42, "demo:go").into()),
    );
    assert_full_parity("entity body edit", &session);

    // 2. Entity rename (identifier + event change)
    session.apply_file_change(
        "BP/entities/alpha.json",
        Some(entity_src("demo:alpha_v2", 42, "demo:go_v2").into()),
    );
    assert_full_parity("entity rename", &session);

    // 3. Add a new entity and delete another
    session.apply_file_change(
        "BP/entities/gamma.json",
        Some(entity_src("demo:gamma", 15, "demo:spark").into()),
    );
    assert_full_parity("entity add", &session);
    session.apply_file_change("BP/entities/beta.json", None);
    assert_full_parity("entity delete", &session);

    // 4. Atlas edit: change one key, add another, remove another
    session.apply_file_change(
        "RP/textures/terrain_texture.json",
        Some(
            r#"{"texture_data":{"lamp_tex":{"textures":"textures/blocks/stone_a"},"extra_tex":{"textures":"textures/blocks/lamp"}}}"#
                .into(),
        ),
    );
    assert_full_parity("atlas edit", &session);

    // 5. Texture add (.tga preferred over .png) & texture_set sidecar add/delete
    session.apply_file_change("RP/textures/blocks/stone_a.tga", Some("".into()));
    assert_full_parity("texture tga add", &session);
    session.apply_file_change(
        "RP/textures/blocks/stone_a.texture_set.json",
        Some(r#"{"format_version":"1.16.100","minecraft:texture_set":{"color":"stone_a"}}"#.into()),
    );
    assert_full_parity("texture_set sidecar add", &session);
    session.apply_file_change("RP/textures/blocks/stone_a.tga", None);
    session.apply_file_change("RP/textures/blocks/stone_a.texture_set.json", None);
    assert_full_parity("texture + sidecar remove", &session);

    // 6. Lang value edit, key addition, and locale removal
    session.apply_file_change(
        "RP/texts/en_US.lang",
        Some(
            "entity.demo:alpha.name=Alpha Updated\nentity.demo:alpha_v2.name=Alpha Two\ntile.demo:lamp.name=Bright Lamp\ndemo.added.key=Added\n"
                .into(),
        ),
    );
    assert_full_parity("lang edit + key add/remove", &session);
    session.apply_file_change("RP/texts/de_DE.lang", None);
    assert_full_parity("lang locale delete", &session);

    // 7. Block state domain edit
    session.apply_file_change(
        "BP/blocks/lamp.json",
        Some(
            r#"{"format_version":"1.21.0","minecraft:block":{"description":{"identifier":"demo:lamp","states":{"demo:lit":[false,true],"demo:level":[0,1,2]}},"components":{"minecraft:material_instances":{"*":{"texture":"lamp_tex"}}}}}"#
                .into(),
        ),
    );
    assert_full_parity("block state domain edit", &session);

    // 8. Random edits, additions, removals and renames
    let mut seed = 0x2545_f491_u32;
    let mut next = move |bound: usize| {
        seed ^= seed << 13;
        seed ^= seed >> 17;
        seed ^= seed << 5;
        seed as usize % bound
    };
    for step in 0..120 {
        let entity = format!("BP/entities/{}.json", ["alpha", "beta", "gamma"][next(3)]);
        let (path, source) = match next(6) {
            0 | 1 => {
                let source = entity_src(
                    ["demo:alpha", "demo:beta", "demo:alpha_v2"][next(3)],
                    next(3) as u32,
                    ["demo:go", "demo:spark"][next(2)],
                );
                // The same facts at other places, or none while it is broken.
                let source = match next(4) {
                    0 => format!("\n\n{source}"),
                    1 => source[..source.len() - 1 - next(source.len() / 2)].to_owned(),
                    _ => source,
                };
                (entity, Some(source))
            }
            2 => (
                "BP/scripts/main.ts".to_owned(),
                Some(format!(
                    "blockComponentRegistry.registerCustomComponent('demo:{}', {{}});\nentity.triggerEvent('demo:{}');\n",
                    ["glow", "dim"][next(2)],
                    ["go", "gone"][next(2)],
                )),
            ),
            3 => (
                "RP/texts/en_US.lang".to_owned(),
                Some(format!(
                    "entity.demo:{}.name=A\ndemo.unused.tip=Unused\n",
                    ["alpha", "beta"][next(2)]
                )),
            ),
            4 => (entity, None),
            _ => {
                let held = session.file(&entity).map(|file| file.source.to_string());
                session.apply_file_change(&*entity, None);
                let to = format!("BP/entities/{}.json", ["moved", "aaa"][next(2)]);
                (to, held)
            }
        };
        session.apply_file_change(path, source.map(Into::into));
        assert_full_parity(&format!("random step {step}"), &session);
    }
}

#[test]
fn schema_contexts_outlive_edits_that_name_nothing_else() {
    let entity = |name: &str, event: &str| {
        format!(
            r#"{{"format_version":"1.21.0","minecraft:entity":{{"description":{{"identifier":"{name}"}},"components":{{"minecraft:type_family":{{"family":["mob"]}}}},"events":{{"{event}":{{}}}}}}}}"#
        )
    };
    let file = |path: &str, source: String| BedrockProjectFile {
        path: path.into(),
        source: source.into(),
    };
    let mut session = crate::ProjectIndexSession::from_files(
        Default::default(),
        vec![
            file("BP/entities/a.json", entity("demo:a", "demo:go")),
            file("BP/entities/b.json", entity("demo:b", "demo:stop")),
        ],
        Default::default(),
    );
    let query = |key: &str| IndexQuery {
        kind: "entity".into(),
        key: key.into(),
        ..Default::default()
    };
    let names = |session: &crate::ProjectIndexSession, key: &str| {
        session
            .schema_context()
            .shared_reference_values(&query(key))
    };
    let context = session.schema_context();
    let identifiers = names(&session, "identifier");
    let events = names(&session, "event");
    assert_eq!(events.to_vec(), ["demo:go", "demo:stop"]);

    // Everything moves, and nothing is named differently.
    let moved = format!("\n\n{}", entity("demo:a", "demo:go"));
    session.apply_file_change("BP/entities/a.json", Some(moved.into()));
    assert!(Arc::ptr_eq(&context, &session.schema_context()));

    // Only the names of the renamed event change.
    session.apply_file_change(
        "BP/entities/a.json",
        Some(entity("demo:a", "demo:went").into()),
    );
    assert!(!Arc::ptr_eq(&context, &session.schema_context()));
    assert_eq!(
        names(&session, "event").to_vec(),
        ["demo:stop", "demo:went"]
    );
    assert_eq!(
        names(&session, "identifier").files_epoch(),
        identifiers.files_epoch()
    );
    // The held context still answers for its own revision.
    let held = context.shared_reference_values(&query("event"));
    assert_eq!(held.epoch(), events.epoch());
}

#[test]
fn use_only_references_keep_event_triggers_and_flipbook_tiles() {
    let events = "BP/entities/demo.json";
    let tiles = "RP/textures/flipbook_textures.json";
    let index = BedrockProjectIndex::build(
        BedrockProjectSettings::default(),
        vec![
            BedrockProjectFile {
                path: events.into(),
                source: r#"{"minecraft:entity":{"description":{"identifier":"demo:timer"},"components":{"minecraft:timer":{"time_down_event":{"event":"tick"}}},"events":{"tick":{}}}}"#.into(),
            },
            BedrockProjectFile {
                path: tiles.into(),
                source: r#"[{"atlas_tile":"water","flipbook_texture":"textures/blocks/water"}]"#.into(),
            },
            BedrockProjectFile {
                path: "RP/textures/terrain_texture.json".into(),
                source: r#"{"texture_data":{"water":{"textures":"textures/blocks/water"}}}"#.into(),
            },
        ],
    );
    let uses = |path: &str, pointer: &str| {
        let symbol = index.typed_symbol_at(path, pointer).expect(pointer);
        index.typed_references(&symbol, false)
    };
    let event = "/minecraft:entity/components/minecraft:timer/time_down_event/event";
    let tile = "/0/atlas_tile";
    assert_eq!(
        [uses(events, event), uses(tiles, tile)],
        [
            vec![(events.to_owned(), event.to_owned())],
            vec![(tiles.to_owned(), tile.to_owned())]
        ]
    );
}

#[test]
fn language_paths_search_all_configured_packs() {
    let source = "RP/texts/languages.json";
    let target = "RP/texts/de_DE.lang";
    let session = crate::ProjectIndexSession::from_files(
        Default::default(),
        vec![
            BedrockProjectFile {
                path: source.into(),
                source: r#"["de_DE"]"#.into(),
            },
            BedrockProjectFile {
                path: target.into(),
                source: "hello=Hallo".into(),
            },
        ],
        pack_roots(),
    );
    let targets = session.definition_paths_for(source, "/0");
    assert!(
        targets.iter().any(|t| t.direct && t.path == target),
        "{targets:?}"
    );
}

#[test]
fn loot_paths_open_the_authored_source() {
    for (name, file) in [
        ("commented.json", "commented.jsonc"),
        ("boss.v2", "boss.v2.json"),
    ] {
        let path = "BP/entities/source.json";
        let target = format!("BP/loot_tables/{file}");
        let session=crate::ProjectIndexSession::from_files(Default::default(),vec![
            BedrockProjectFile{path:path.into(),source:json!({"format_version":"1.26.50","minecraft:entity":{
                "description":{"identifier":"demo:source"},"components":{"minecraft:loot":{"table":format!("loot_tables/{name}")}}
            }}).to_string().into()},
            BedrockProjectFile{path:target.clone(),source:r#"{"pools":[]}"#.into()},
        ],PackRoots{behavior_pack:Some("BP".into()),..Default::default()});
        let targets =
            session.definition_paths_for(path, "/minecraft:entity/components/minecraft:loot/table");
        assert!(
            targets.iter().any(|t| t.direct && t.path == target),
            "{targets:?}"
        );
    }
}

#[cfg(not(target_arch = "wasm32"))]
#[test]
fn binary_indexing_recovers_after_installing_data() {
    let Some(bundle) = crate::catalog_integration_tests::missing_bundle_child() else {
        return;
    };
    let path = "BP/structures/demo/house.mcstructure";
    assert!(!indexes_binary_contents(path));
    salp_bedrock_data::BedrockDataHandle::initialize(
        salp_bedrock_data::BedrockData::from_file(&bundle).unwrap(),
    )
    .unwrap();
    assert!(indexes_binary_contents(path));
}

#[cfg(not(target_arch = "wasm32"))]
#[test]
fn vanilla_properties_recover_after_installing_data() {
    let Some(bundle) = crate::catalog_integration_tests::missing_bundle_child() else {
        return;
    };
    let name = "minecraft:has_nectar";
    assert_ne!(
        BedrockProjectIndex::default().declares_entity_property(name),
        Lookup::Found
    );
    salp_bedrock_data::BedrockDataHandle::initialize(
        salp_bedrock_data::BedrockData::from_file(&bundle).unwrap(),
    )
    .unwrap();
    let index = BedrockProjectIndex::build(Default::default(), vec![]);
    assert_eq!(index.declares_entity_property(name), Lookup::Found);
}

#[test]
fn reference_location_distinguishes_escaped_properties_and_array_indices() {
    let document = salp_json::JsonDocument::parse(r#"{"":{"a/b~1":[{"0":"target"}]}}"#);
    let root = document.root().unwrap();
    let (value, path) = reference_location(root, "//a~1b~01/0/0").unwrap();
    assert_eq!(value.as_str(), Some("target"));
    assert_eq!(
        path,
        [
            JsonPathSegment::Property(String::new()),
            JsonPathSegment::Property("a/b~1".into()),
            JsonPathSegment::ArrayIndex(0),
            JsonPathSegment::Property("0".into()),
        ]
    );
    for invalid in ["//a~1b~01/00", "//a~1b~01/+0", "//a~1b~01/1"] {
        assert!(reference_location(root, invalid).is_none());
    }
}

#[test]
fn bone_parent_resolves_only_in_its_own_geometry() {
    let path = "RP/models/entity/pair.geo.json";
    let instance = json!({"format_version":"1.21.0","minecraft:geometry":[
        {"description":{"identifier":"geometry.one"},"bones":[{"name":"root"}]},
        {"description":{"identifier":"geometry.two"},"bones":[{"name":"root"},{"name":"child","parent":"root"}]}
    ]});
    let index = crate::ProjectIndexSession::from_files(
        BedrockProjectSettings::default(),
        vec![BedrockProjectFile {
            path: path.into(),
            source: instance.to_string().into(),
        }],
        pack_roots(),
    );
    let targets = index.definition_paths_for(path, "/minecraft:geometry/1/bones/1/parent");
    assert_eq!(
        targets,
        vec![DefinitionTargetPath {
            path: path.into(),
            direct: false,
            pointer: Some("/minecraft:geometry/1/bones/0/name".into()),
            span: None,
        }]
    );
}
