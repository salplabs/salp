use super::compile::{all_key_links, KeyLink};
use super::connections::{matched_catalog_values, resolve_matched_files};
use super::textures::catalog_cache_paths;
use super::*;

use salp_bedrock_catalog::TRANSFORMED_KEY;

#[test]
fn store_keeps_path_order_for_any_insert_order() {
    let paths = ["BP/a.json", "BP/b.json", "BP/c.json", "BP/d.json"];
    fn id(path: &str) -> BTreeMap<&str, Vec<&str>> {
        BTreeMap::from([("identifier", vec![path])])
    }
    let mut sorted = LightningStore::default();
    for path in paths {
        sorted.insert(path.into(), entry("entity", id(path)));
    }
    let mut shuffled = LightningStore::default();
    for path in ["BP/c.json", "BP/a.json", "BP/d.json", "BP/b.json"] {
        shuffled.insert(path.into(), entry("entity", id(path)));
    }
    assert_eq!(sorted, shuffled);
    let order: Vec<_> = shuffled
        .entries_of_type("entity")
        .map(|(path, _)| path)
        .collect();
    assert_eq!(order, paths);

    // Replacing an entry can move it to another file type.
    shuffled.insert("BP/b.json".into(), entry("item", id("BP/b.json")));
    let entities: Vec<_> = shuffled
        .entries_of_type("entity")
        .map(|(path, _)| path)
        .collect();
    assert_eq!(entities, ["BP/a.json", "BP/c.json", "BP/d.json"]);
    assert_eq!(shuffled.get("BP/b.json").unwrap().file_type, "item");
    assert_eq!(
        shuffled.find("entity", "identifier", &["BP/d.json".into()], false),
        ["BP/d.json"]
    );
    assert!(shuffled.get("BP/missing.json").is_none());
}

const KINDS: [&str; 4] = ["entity", "item", "clientEntity", "terrainTexture"];
const KEYS: [&str; 8] = [
    "identifier",
    "family",
    "eventTrigger",
    "entityEvent",
    "texturePath",
    "transformationGroup",
    TRANSFORMED_KEY,
    "absent",
];

/// Every table and list order of `store` is that of one built at once.
fn assert_same_as_fresh(store: &LightningStore, files: &BTreeMap<String, LightningFileEntry>) {
    let mut fresh = LightningStore::default();
    for (path, entry) in files {
        fresh.insert(path.clone(), entry.clone());
    }
    assert_eq!(*store, fresh);
    assert!(store.same_data(&fresh) && fresh.same_data(store));
    assert!(store.entries().eq(fresh.entries()));
    assert!(store.kinds().eq(fresh.kinds()));
    assert_eq!(store.cache_schema_data(), fresh.cache_schema_data());
    for (rank, path) in files.keys().enumerate() {
        assert_eq!(store.rank(path), Some(rank));
        assert_eq!(store.ranked(rank), fresh.ranked(rank));
    }
    let same = |a: &Names, b: &Names| {
        assert_eq!(a.to_vec(), b.to_vec());
        assert_eq!(a.file_count(), b.file_count());
        for ((_, a), (_, b)) in a.entries().zip(b.entries()) {
            assert!(a.eq(b));
        }
        a.to_vec()
    };
    for key in KEYS.into_iter().chain([EVENT_USES, GROUP_USES]) {
        let names = same(&store.names_in_all(key), &fresh.names_in_all(key));
        for name in &names {
            assert_eq!(
                store.rows_with_value(key, name),
                fresh.rows_with_value(key, name)
            );
        }
        let marked = |store: &LightningStore| {
            let files = store.entries_with(key);
            files
                .map(|(path, _)| path.to_owned())
                .collect::<BTreeSet<_>>()
        };
        assert_eq!(marked(store), marked(&fresh));
        for kind in KINDS {
            let names = same(&store.names_in(kind, key), &fresh.names_in(kind, key));
            assert_eq!(store.kind_values(kind, key), fresh.kind_values(kind, key));
            assert_eq!(
                store.cache_data_for(kind, None, Some(key)),
                fresh.cache_data_for(kind, None, Some(key))
            );
            for all in [false, true] {
                let some = names.iter().rev().step_by(3).cloned().collect::<Vec<_>>();
                assert_eq!(
                    store.find(kind, key, &some, all),
                    fresh.find(kind, key, &some, all)
                );
            }
            for name in &names {
                assert_eq!(
                    store.entries_with_value(kind, key, name),
                    fresh.entries_with_value(kind, key, name)
                );
            }
        }
    }
}

#[test]
fn random_edits_leave_every_table_as_a_fresh_store_builds_it() {
    let mut seed = 0x51ed_270b_u32;
    let mut next = move |bound: usize| {
        seed ^= seed << 13;
        seed ^= seed >> 17;
        seed ^= seed << 5;
        seed as usize % bound
    };
    let mut store = LightningStore::default();
    let mut files: BTreeMap<String, LightningFileEntry> = BTreeMap::new();
    let mut held = Vec::new();
    for round in 0..1500 {
        let path = format!("BP/{}.json", next(90));
        let mut rows = Vec::new();
        for _ in 0..next(9) {
            let key = KEYS[next(KEYS.len() - 1)];
            let at = next(2);
            let owner = format!("/{at}/minecraft:transformation/{}", next(9));
            rows.push(row(key, &owner, &format!("n{}", next(40))));
            rows.push(row(
                "transformationTarget",
                &owner,
                &format!("t{}<x>", next(3)),
            ));
        }
        let kind = KINDS[next(KINDS.len())];
        let mut entry = LightningFileEntry::from_rows(kind, rows);
        if next(4) == 0 {
            entry.set_texture_paths(vec![format!("RP/{}.png", next(9))], Vec::new());
        }
        match next(5) {
            // Remove, rename, or add and edit.
            0 => {
                files.remove(&path);
                store.set(&path, None);
            }
            1 => {
                let to = format!("BP/{}.json", next(90));
                if let Some(entry) = files.remove(&path) {
                    store.set(&path, None);
                    store.insert(to.clone(), entry.clone());
                    files.insert(to, entry);
                }
            }
            _ => {
                store.insert(path.clone(), entry.clone());
                files.insert(path, entry);
            }
        }
        if round % 100 == 0 {
            held.push((store.clone(), files.clone()));
        }
        if round % 10 == 0 {
            assert_same_as_fresh(&store, &files);
        }
    }
    // Edits after a clone never reach it.
    for (store, files) in &held {
        assert_same_as_fresh(store, files);
    }
}

fn row(key: &str, path: &str, value: &str) -> SchemaIndexValue {
    SchemaIndexValue {
        range: None,
        cache_key: key.into(),
        path: path.into(),
        value: value.into(),
    }
}

/// An edit reads the names of its own file, and later lookups those of
/// none, however many files there are.
#[test]
fn renaming_costs_one_file_at_any_size() {
    let work = [1500, 6000].map(|count| {
        let file = |at: usize, name: &str| {
            let family = format!("family{}", at % 10);
            let data = [("identifier", vec![name]), ("family", vec![&*family])];
            entry("entity", data.into())
        };
        let mut store = LightningStore::default();
        for at in 0..count {
            store.insert(
                format!("BP/{at:05}.json"),
                file(at, &format!("demo:e{at:05}")),
            );
        }
        let names = |store: &LightningStore| {
            ["identifier", "family"].map(|key| store.names_in("entity", key))
        };
        let [_, families] = names(&store);
        store.names_in_all(EVENT_USES);
        let before = NAMES_READ.get();
        store.insert("BP/00700.json".into(), file(700, "demo:typed"));
        let [identifiers, same] = names(&store);
        assert_eq!(
            identifiers.paths("demo:typed").next(),
            Some("BP/00700.json")
        );
        assert_eq!(same.files_epoch(), families.files_epoch());
        NAMES_READ.get() - before
    });
    assert_eq!(work, [6, 6]);
}

fn entry(file_type: &str, data: BTreeMap<&str, Vec<&str>>) -> LightningFileEntry {
    let rows = data
        .iter()
        .flat_map(|(key, values)| values.iter().map(move |value| row(key, "", value)));
    LightningFileEntry::from_parts(file_type.to_owned(), &data, rows)
}

fn authored(
    store: &mut LightningStore,
    file_type: &str,
    path: &str,
    doc: Value,
    known: &BTreeSet<String>,
) {
    use crate::lightning_cache::{
        extract_compiled_lightning_data_with_provenance, load_lightning_instructions,
        CompiledLightningInstructions,
    };
    let instructions = load_lightning_instructions(&format!("{file_type}.json")).unwrap();
    let instructions = CompiledLightningInstructions::new(instructions).unwrap();
    let (data, values, _) = extract_compiled_lightning_data_with_provenance(
        &instructions,
        path,
        &doc,
        &PackRoots {
            behavior_pack: Some("BP".into()),
            resource_pack: Some("RP".into()),
            ..PackRoots::default()
        },
        known,
    );
    store.insert(
        path.into(),
        LightningFileEntry::from_parts(file_type.to_owned(), data, values),
    );
}

fn check_single_file_reports(store: &LightningStore) {
    let mut reversed = BTreeMap::<String, BTreeSet<&str>>::new();
    for (source, _) in store.entries() {
        reversed.entry(source.to_owned()).or_default();
        for target in connected_files(store, source) {
            if source != target {
                reversed.entry(target).or_default().insert(source);
            }
        }
    }
    let graph = crate::ReferenceGraph::new(store, Arc::new(PackSpiderGraph::build(store)));
    for (target, sources) in reversed {
        assert_eq!(incoming_files(store, &target), sources, "{target}");
        assert_eq!(
            crate::reference_graph::single_file_references(store, &target, &classify_member_kind),
            crate::reference_graph::file_references(store, &graph, &target, &classify_member_kind),
            "{target}"
        );
    }
}

#[test]
fn reverse_every_bundled_name_and_path_rule() {
    for (kind, rules) in instructions().unwrap() {
        for rule in &rules.connect {
            for target in rule.find.as_slice() {
                let mut store = LightningStore::default();
                store.insert(
                    "source".into(),
                    entry(
                        kind,
                        BTreeMap::from([(rule.matches.as_str(), vec!["b", "a"])]),
                    ),
                );
                for path in ["b", "a"] {
                    store.insert(
                        path.into(),
                        entry(
                            target,
                            BTreeMap::from([(rule.where_key.as_str(), vec![path])]),
                        ),
                    );
                }
                assert!(
                    connected_files(&store, "source").contains("a"),
                    "{kind} {rule:?}"
                );
                check_single_file_reports(&store);
            }
        }
        for key in &rules.include_files {
            for target in &rules.include_kinds {
                let mut store = LightningStore::default();
                store.insert(
                    "source".into(),
                    entry(kind, BTreeMap::from([(key.as_str(), vec!["target"])])),
                );
                store.insert("target".into(), entry(target, BTreeMap::new()));
                assert!(
                    connected_files(&store, "source").contains("target"),
                    "{kind} {key}"
                );
                check_single_file_reports(&store);
            }
        }
    }
}

#[test]
fn direct_references_respect_duplicate_precedence_and_self_edges() {
    let mut store = LightningStore::default();
    for path in ["RP/entity/b.json", "RP/entity/a.json"] {
        store.insert(
            path.into(),
            entry(
                "clientEntity",
                BTreeMap::from([("identifier", vec!["demo:cow"])]),
            ),
        );
    }
    store.insert(
        "BP/entities/a.json".into(),
        entry("entity", BTreeMap::from([("identifier", vec!["demo:cow"])])),
    );
    store.insert(
        "BP/functions/self.mcfunction".into(),
        entry(
            "function",
            BTreeMap::from([("functionPath", vec!["BP/functions/self.mcfunction"])]),
        ),
    );
    check_single_file_reports(&store);
}

fn group_paths(store: &LightningStore, path: &str) -> BTreeSet<String> {
    check_single_file_reports(store);
    feature_group_for_path(store, path)
        .members
        .into_iter()
        .map(|member| member.path)
        .collect()
}

#[test]
fn unique_list_keeps_order_across_index_threshold() {
    let mut list = UniqueList::new();
    list.extend((0..40).map(|i| i.to_string()));
    list.extend(["1".to_owned(), "40".to_owned(), "39".to_owned()]);
    assert_eq!(
        list.into_vec(),
        (0..=40).map(|i| i.to_string()).collect::<Vec<_>>()
    );
}

#[test]
fn camera_aim_assist_reaches_categories_without_unrelated_items() {
    let mut store = LightningStore::default();
    let known = BTreeSet::new();
    authored(
        &mut store,
        "cameraPreset",
        "BP/cameras/aim.json",
        serde_json::json!({"minecraft:camera_preset": {
        "identifier":"demo:camera", "aim_assist":{"preset":"demo:aim"}}}),
        &known,
    );
    authored(
        &mut store,
        "aimAssistPreset",
        "BP/aim_assist/presets/aim.json",
        serde_json::json!({"minecraft:aim_assist_preset": {
        "identifier":"demo:aim", "default_item_settings":"demo:near", "item_settings":{"demo:wand":"demo:near"}, "exclusion_list":["demo:excluded_entity","demo:excluded_block"]}}),
        &known,
    );
    authored(
        &mut store,
        "aimAssistCategories",
        "BP/aim_assist/categories/near.json",
        serde_json::json!({"minecraft:aim_assist_categories": {
        "categories":[{"name":"demo:near","priorities":{"entities":{"demo:unrelated":1}}}]}}),
        &known,
    );
    authored(
        &mut store,
        "item",
        "BP/items/wand.json",
        serde_json::json!({"minecraft:item":{"description":{"identifier":"demo:wand"}}}),
        &known,
    );
    authored(
        &mut store,
        "entity",
        "BP/entities/unrelated.json",
        serde_json::json!({"minecraft:entity":{"description":{"identifier":"demo:unrelated"}}}),
        &known,
    );
    authored(
        &mut store,
        "entity",
        "BP/entities/excluded.json",
        serde_json::json!({"minecraft:entity":{
        "description":{"identifier":"demo:excluded_entity"}}}),
        &known,
    );
    authored(
        &mut store,
        "block",
        "BP/blocks/excluded.json",
        serde_json::json!({"minecraft:block":{
        "description":{"identifier":"demo:excluded_block"}}}),
        &known,
    );
    let paths = group_paths(&store, "BP/cameras/aim.json");
    assert!(paths.contains("BP/aim_assist/presets/aim.json"));
    assert!(paths.contains("BP/aim_assist/categories/near.json"));
    assert!(paths.contains("BP/items/wand.json"));
    assert!(paths.contains("BP/entities/excluded.json"));
    assert!(paths.contains("BP/blocks/excluded.json"));
    assert!(!paths.contains("BP/entities/unrelated.json"));
}

#[test]
fn feature_group_keeps_sidecars_of_uppercase_images() {
    let mut store = LightningStore::default();
    let sidecar = "RP/textures/entity/cow.texture_set.json";
    let normal = "RP/textures/entity/cow_normal.tga";
    let known = BTreeSet::from([
        "RP/textures/entity/cow.PNG".into(),
        sidecar.into(),
        normal.into(),
    ]);
    authored(
        &mut store,
        "clientEntity",
        "RP/entity/cow.json",
        serde_json::json!({"minecraft:client_entity":{"description":{
            "identifier":"demo:cow","textures":{"default":"textures/entity/cow.PNG"}}}}),
        &known,
    );
    authored(
        &mut store,
        "textureSet",
        sidecar,
        serde_json::json!({"minecraft:texture_set":{"normal":"cow_normal"}}),
        &known,
    );
    store.resolve_texture_paths(&PackRoots::default(), &known);
    let paths = group_paths(&store, "RP/entity/cow.json");
    assert!(paths.contains("RP/textures/entity/cow.PNG"), "{paths:?}");
    assert!(
        paths.contains(sidecar) && paths.contains(normal),
        "{paths:?}"
    );
}

#[test]
fn feature_group_decodes_escaped_atlas_keys() {
    let mut store = LightningStore::default();
    let known = BTreeSet::from([
        "RP/textures/items/one.png".into(),
        "RP/textures/items/two.png".into(),
    ]);
    let path = "BP/items/one.json";
    authored(
        &mut store,
        "item",
        path,
        serde_json::json!({"minecraft:item":{
            "description":{"identifier":"demo:one"},"components":{"minecraft:icon":{"textures":{"default":"a~b"}}}
        }}),
        &known,
    );
    authored(
        &mut store,
        "itemTexture",
        "RP/textures/item_texture.json",
        serde_json::json!({"texture_data":{
            "a~b":{"textures":"textures/items/one"},"other":{"textures":"textures/items/two"}
        }}),
        &known,
    );
    store.resolve_texture_paths(&PackRoots::default(), &known);
    assert_eq!(
        store.cache_data_for("item", Some(path), Some("texturePath"))["texturePath"],
        ["RP/textures/items/one.png"]
    );
    let paths = group_paths(&store, path);
    assert!(
        paths.contains("RP/textures/items/one.png") && !paths.contains("RP/textures/items/two.png"),
        "{paths:?}"
    );
}

#[test]
fn bulk_group_recognizes_seed_with_backslashes() {
    let mut store = LightningStore::default();
    store.insert(
        r"BP\blocks\ore.json".into(),
        entry("block", BTreeMap::from([("identifier", vec!["demo:ore"])])),
    );
    let bulk = feature_groups(&store, &["block".into()]);
    assert_eq!(bulk[0].seed_identifier.as_deref(), Some("demo:ore"));
    assert_eq!(bulk[0].members[0].role, "seed");
}

#[test]
fn feature_group_does_not_borrow_a_connected_identifier() {
    let mut store = LightningStore::default();
    let path = "BP/blocks/ore.json";
    let geometry = "RP/models/blocks/ore.json";
    store.insert(
        path.into(),
        entry(
            "block",
            BTreeMap::from([("geometryIdentifier", vec!["geometry.demo.ore"])]),
        ),
    );
    store.insert(
        geometry.into(),
        entry(
            "geometry",
            BTreeMap::from([("identifier", vec!["geometry.demo.ore"])]),
        ),
    );
    let single = feature_group_for_path(&store, path);
    let bulk = feature_groups(&store, &["block".into()]);
    assert_eq!(bulk.len(), 1);
    for group in [&single, &bulk[0]] {
        assert_eq!(member(group, geometry).identifiers, ["geometry.demo.ore"]);
        assert_eq!(group.seed_identifier, None);
    }
}

#[test]
#[cfg(not(target_arch = "wasm32"))]
fn feature_group_recovers_after_a_missing_bundle() {
    use salp_bedrock_data::{BedrockData, BedrockDataHandle};
    let Some(bundle) = crate::catalog_integration_tests::missing_bundle_child() else {
        return;
    };
    let mut store = LightningStore::default();
    let path = "BP/blocks/a.json";
    feature_group_for_path(&store, path);
    assert!(BedrockCatalog::bundled().is_err());
    assert!(!is_resolution_catalog_type("terrainTexture"));
    BedrockDataHandle::initialize(BedrockData::from_file(&bundle).unwrap()).unwrap();
    assert!(is_resolution_catalog_type("terrainTexture"));
    store.insert(
        path.into(),
        entry("block", BTreeMap::from([("identifier", vec!["demo:a"])])),
    );
    let group = feature_group_for_path(&store, path);
    assert!(group.duplicate.is_some(), "{group:?}");
    assert_eq!(member(&group, path).owned, Some(true));
}

#[test]
fn feature_group_recognizes_scalar_keys_named_like_their_field() {
    let mut store = LightningStore::default();
    let known = BTreeSet::new();
    let path = "BP/blocks/ore.json";
    let target = "RP/textures/flipbook_textures.json";
    authored(
        &mut store,
        "block",
        path,
        serde_json::json!({"minecraft:block":{
            "description":{"identifier":"demo:ore"},"components":{"minecraft:material_instances":{"*":{"texture":"atlas_tile"}}}
        }}),
        &known,
    );
    authored(
        &mut store,
        "flipbookTexture",
        target,
        serde_json::json!([
            {"flipbook_texture":"textures/blocks/other","atlas_tile":"other"},
            {"flipbook_texture":"textures/blocks/ore","atlas_tile":"atlas_tile"}
        ]),
        &known,
    );
    let group = feature_group_for_path(&store, path);
    assert_eq!(
        member(&group, target).records,
        Some(vec![record("/1", "atlas_tile", Some("/1/atlas_tile"))])
    );
}

#[test]
fn feature_group_matches_only_the_named_sound_record() {
    let mut store = LightningStore::default();
    let known = BTreeSet::from(["RP/sounds/a.ogg".into(), "RP/sounds/b.ogg".into()]);
    let target = "RP/sounds/sound_definitions.json";
    authored(
        &mut store,
        "soundDefinition",
        target,
        serde_json::json!({"sound_definitions":{
            "demo:a":{"sounds":["sounds/a"]},"a":{"sounds":["sounds/b"]}
        }}),
        &known,
    );
    authored(
        &mut store,
        "clientEntity",
        "RP/entity/a.json",
        serde_json::json!({"minecraft:client_entity":{
            "description":{"identifier":"demo:animal","sound_effects":{"ambient":"demo:a"}}
        }}),
        &known,
    );
    let group = feature_group_for_path(&store, "RP/entity/a.json");
    assert_eq!(
        member(&group, target).records,
        Some(vec![record("/sound_definitions/demo:a", "demo:a", None)])
    );
}

#[test]
fn shared_sound_catalog_matches_each_record_and_keeps_other_assets_out() {
    let mut store = LightningStore::default();
    let known = BTreeSet::from([
        "RP/sounds/a.ogg".into(),
        "RP/sounds/b.wav".into(),
        "RP/sounds/unrelated.ogg".into(),
    ]);
    authored(
        &mut store,
        "soundDefinition",
        "RP/sounds/sound_definitions.json",
        serde_json::json!({"sound_definitions":{
        "demo:a":{"sounds":["sounds/a"]},"demo:b":{"sounds":[{"name":"sounds/b","volume":0.5}]},
        "demo:unrelated":{"sounds":["sounds/unrelated"]}}}),
        &known,
    );
    authored(
        &mut store,
        "clientEntity",
        "RP/entity/a.json",
        serde_json::json!({"minecraft:client_entity":{"description":{
        "identifier":"demo:a", "sound_effects":{"ambient":"demo:a"}}}}),
        &known,
    );
    let paths = group_paths(&store, "RP/entity/a.json");
    assert!(paths.contains("RP/sounds/sound_definitions.json"));
    assert!(paths.contains("RP/sounds/a.ogg"));
    assert!(!paths.contains("RP/sounds/b.wav"));
    // A second lookup in the same group must still resolve after the first
    // lookup visited their shared physical catalog file.
    authored(
        &mut store,
        "clientEntity",
        "RP/entity/both.json",
        serde_json::json!({"minecraft:client_entity":{"description":{
        "identifier":"demo:both", "sound_effects":{"ambient":"demo:a","hurt":"demo:b"}}}}),
        &known,
    );
    let paths = group_paths(&store, "RP/entity/both.json");
    assert!(paths.contains("RP/sounds/a.ogg"));
    assert!(paths.contains("RP/sounds/b.wav"));
    assert!(!paths.contains("RP/sounds/unrelated.ogg"));
}

#[test]
fn separate_sources_resolve_distinct_entries_of_one_visited_sound_catalog() {
    let mut store = LightningStore::default();
    let known = BTreeSet::new();
    authored(
        &mut store,
        "aimAssistPreset",
        "BP/aim_assist/presets/both.json",
        serde_json::json!({"minecraft:aim_assist_preset":{
        "identifier":"demo:both","item_settings":{"demo:a":"near","demo:b":"near"}}}),
        &known,
    );
    for id in ["a", "b"] {
        authored(
            &mut store,
            "item",
            &format!("BP/items/{id}.json"),
            serde_json::json!({"minecraft:item":{
            "description":{"identifier":format!("demo:{id}")}}}),
            &known,
        );
        authored(
            &mut store,
            "attachable",
            &format!("RP/attachables/{id}.json"),
            serde_json::json!({"minecraft:attachable":{
            "description":{"identifier":format!("demo:{id}"),"sound_effects":{"ambient":format!("demo:{id}")}}}}),
            &known,
        );
    }
    authored(
        &mut store,
        "soundDefinition",
        "RP/sounds/sound_definitions.json",
        serde_json::json!({"sound_definitions":{
        "demo:a":{"sounds":["sounds/a"]},"demo:b":{"sounds":["sounds/b"]},"demo:other":{"sounds":["sounds/other"]}}}),
        &known,
    );
    let paths = group_paths(&store, "BP/aim_assist/presets/both.json");
    assert!(paths.contains("RP/sounds/a.ogg"));
    assert!(paths.contains("RP/sounds/b.ogg"));
    assert!(!paths.contains("RP/sounds/other.ogg"));
}

#[test]
fn crafting_catalog_membership_does_not_traverse_unrelated_catalog_items() {
    let mut store = LightningStore::default();
    let known = BTreeSet::new();
    for id in ["a", "b"] {
        authored(
            &mut store,
            "item",
            &format!("BP/items/{id}.json"),
            serde_json::json!({"minecraft:item":{
            "description":{"identifier":format!("demo:{id}"),"menu_category":{"group":"demo:group"}}}}),
            &known,
        );
    }
    authored(
        &mut store,
        "craftingItemCatalog",
        "BP/item_catalog/crafting_item_catalog.json",
        serde_json::json!({"minecraft:crafting_items_catalog":{
        "categories":[{"groups":[{"group_identifier":{"name":"demo:group","icon":"demo:a"},"items":["demo:a","demo:b"]}]}]}}),
        &known,
    );
    let paths = group_paths(&store, "BP/items/a.json");
    assert!(paths.contains("BP/item_catalog/crafting_item_catalog.json"));
    assert!(!paths.contains("BP/items/b.json"));
}

#[test]
fn client_biome_resolves_environment_and_named_audio_chains() {
    let mut store = LightningStore::default();
    let known = BTreeSet::new();
    authored(
        &mut store,
        "clientBiome",
        "RP/biomes/forest.client_biome.json",
        serde_json::json!({"minecraft:client_biome":{
        "description":{"identifier":"demo:forest"},"components":{
            "minecraft:atmosphere_identifier":{"atmosphere_identifier":"demo:sky"},
            "minecraft:water_identifier":{"water_identifier":"demo:water"},
            "minecraft:ambient_sounds":{"loop":"demo:wind"},
            "minecraft:biome_music":{"music_definition":"demo:forest_music"}}}}),
        &known,
    );
    authored(
        &mut store,
        "atmosphereSettings",
        "RP/atmospherics/sky.json",
        serde_json::json!({"minecraft:atmosphere_settings":{"description":{"identifier":"demo:sky"}}}),
        &known,
    );
    authored(
        &mut store,
        "waterSettings",
        "RP/water/forest.json",
        serde_json::json!({"minecraft:water_settings":{"description":{"identifier":"demo:water"},"caustics":{"texture":"textures/water/caustics"}}}),
        &known,
    );
    authored(
        &mut store,
        "clientSound",
        "RP/sounds.json",
        serde_json::json!({"individual_named_sounds":{"sounds":{
        "demo:wind":{"sound":"demo:wind_event"},"demo:other":{"sound":"demo:other_event"}}}}),
        &known,
    );
    authored(
        &mut store,
        "musicDefinition",
        "RP/sounds/music_definitions.json",
        serde_json::json!({
        "demo:forest_music":{"event_name":"demo:music"}, "demo:other_music":{"event_name":"demo:other_event"}}),
        &known,
    );
    authored(
        &mut store,
        "soundDefinition",
        "RP/sounds/sound_definitions.json",
        serde_json::json!({"sound_definitions":{
        "demo:wind_event":{"sounds":["sounds/wind"]},"demo:music":{"sounds":["sounds/forest_music"]},
        "demo:other_event":{"sounds":["sounds/other"]}}}),
        &known,
    );
    let paths = group_paths(&store, "RP/biomes/forest.client_biome.json");
    for expected in [
        "RP/atmospherics/sky.json",
        "RP/water/forest.json",
        "RP/textures/water/caustics.png",
        "RP/sounds.json",
        "RP/sounds/music_definitions.json",
        "RP/sounds/wind.ogg",
        "RP/sounds/forest_music.ogg",
    ] {
        assert!(paths.contains(expected), "missing {expected}: {paths:?}");
    }
    assert!(!paths.contains("RP/sounds/other.ogg"));
}

#[test]
fn conditional_features_reach_only_their_referenced_features() {
    let mut store = LightningStore::default();
    let known = BTreeSet::new();
    authored(
        &mut store,
        "feature",
        "BP/features/conditional.json",
        serde_json::json!({"minecraft:conditional_list":{
            "description":{"identifier":"demo:conditional"},
            "conditional_features":[{"places_feature":"demo:stone","condition":"1.0"}]
        }}),
        &known,
    );
    for (path, identifier) in [
        ("BP/features/stone.json", "demo:stone"),
        ("BP/features/unrelated.json", "demo:unrelated"),
    ] {
        authored(
            &mut store,
            "feature",
            path,
            serde_json::json!({"minecraft:single_block_feature":{
                "description":{"identifier":identifier},"places_block":"minecraft:stone"
            }}),
            &known,
        );
    }
    let paths = group_paths(&store, "BP/features/conditional.json");
    assert!(paths.contains("BP/features/stone.json"));
    assert!(!paths.contains("BP/features/unrelated.json"));
}

#[test]
fn jigsaw_worldgen_reaches_nested_assets_and_handles_cycles() {
    let mut store = LightningStore::default();
    let known = BTreeSet::new();
    authored(
        &mut store,
        "structureSet",
        "BP/worldgen/structure_sets/town.json",
        serde_json::json!({"minecraft:structure_set":{
        "description":{"identifier":"demo:towns"},"structures":[{"structure":"demo:town","weight":1}]}}),
        &known,
    );
    authored(
        &mut store,
        "jigsawStructure",
        "BP/worldgen/jigsaw/town.json",
        serde_json::json!({"minecraft:jigsaw":{
        "description":{"identifier":"demo:town"},"start_pool":"demo:start"}}),
        &known,
    );
    authored(
        &mut store,
        "templatePool",
        "BP/worldgen/template_pools/start.json",
        serde_json::json!({"minecraft:template_pool":{
        "description":{"identifier":"demo:start"},"fallback":"demo:start","elements":[{"element":{
            "location":"demo/town/house","processors":"demo:aging"}}]}}),
        &known,
    );
    authored(
        &mut store,
        "processorList",
        "BP/worldgen/processors/aging.json",
        serde_json::json!({"minecraft:processor_list":{
        "description":{"identifier":"demo:aging"},"processors":[{"processor_type":"minecraft:rule","rules":[{
            "output_state":{"name":"demo:stone"}}]}]}}),
        &known,
    );
    authored(
        &mut store,
        "block",
        "BP/blocks/stone.json",
        serde_json::json!({"minecraft:block":{"description":{"identifier":"demo:stone"}}}),
        &known,
    );
    // The jigsaw structure seeds the feature; its structure set joins it.
    let groups = feature_groups(&store, &bundled_catalog().unwrap().pack_spider_seed_types());
    let seeds: Vec<_> = groups
        .iter()
        .map(|group| group.seed_path.as_deref())
        .collect();
    // The processed block stays its own feature; sets, pools and
    // processor lists never seed one.
    assert_eq!(
        seeds,
        [
            Some("BP/blocks/stone.json"),
            Some("BP/worldgen/jigsaw/town.json")
        ]
    );
    // A copy owns the structure and the set placing it; pools and
    // templates other structures can share stay references.
    let owned: BTreeSet<_> = feature_group_for_path(&store, "BP/worldgen/jigsaw/town.json")
        .members
        .into_iter()
        .filter(|member| member.owned == Some(true))
        .map(|member| member.path)
        .collect();
    assert_eq!(
        owned,
        BTreeSet::from([
            "BP/worldgen/jigsaw/town.json".to_owned(),
            "BP/worldgen/structure_sets/town.json".to_owned(),
        ])
    );
    let paths = group_paths(&store, "BP/worldgen/jigsaw/town.json");
    for expected in [
        "BP/worldgen/structure_sets/town.json",
        "BP/worldgen/template_pools/start.json",
        "BP/worldgen/processors/aging.json",
        "BP/structures/demo/town/house.mcstructure",
        "BP/blocks/stone.json",
    ] {
        assert!(paths.contains(expected), "missing {expected}: {paths:?}");
    }
}

#[test]
fn placers_particles_spawn_eggs_and_legacy_client_biomes_join_their_features() {
    let mut store = LightningStore::default();
    let known = BTreeSet::new();
    for (kind, path, doc) in [
        (
            "entity",
            "BP/entities/cow.json",
            serde_json::json!({"minecraft:entity":{"description":{"identifier":"demo:cow"},
            "components":{"minecraft:interact":{"interactions":[{"particle_on_start":{"particle_type":"demo:puff"}}]}},
            "events":{"demo:sparkle":{"emit_particle":{"particle":"demo:spark"}}}}}),
        ),
        (
            "clientEntity",
            "RP/entity/cow.json",
            serde_json::json!({"minecraft:client_entity":{"description":{"identifier":"demo:cow","spawn_egg":{"texture":"demo_cow_egg"}}}}),
        ),
        (
            "clientEntity",
            "RP/entity/pig.json",
            serde_json::json!({"minecraft:client_entity":{"description":{"identifier":"demo:pig","spawn_egg":{"texture":"demo_eggs","texture_index":1}}}}),
        ),
        (
            "entity",
            "BP/entities/pig.json",
            serde_json::json!({"minecraft:entity":{"description":{"identifier":"demo:pig"}}}),
        ),
        (
            "itemTexture",
            "RP/textures/item_texture.json",
            serde_json::json!({"texture_data":{"demo_cow_egg":{"textures":"textures/items/cow_egg"},"other":{"textures":"textures/items/other"},
            "demo_eggs":{"textures":["textures/items/egg_a","textures/items/egg_pig","textures/items/egg_c"]}}}),
        ),
        (
            "block",
            "BP/blocks/ore.json",
            serde_json::json!({"minecraft:block":{"description":{"identifier":"demo:ore"}}}),
        ),
        (
            "item",
            "BP/items/ore_seed.json",
            serde_json::json!({"minecraft:item":{"description":{"identifier":"demo:ore_seed"},"components":{"minecraft:block_placer":{"block":"demo:ore"}}}}),
        ),
        (
            "item",
            "BP/items/cow_egg.json",
            serde_json::json!({"minecraft:item":{"description":{"identifier":"demo:cow_egg"},"components":{"minecraft:entity_placer":{"entity":"demo:cow"}}}}),
        ),
        (
            "item",
            "BP/items/blade.json",
            serde_json::json!({"minecraft:item":{"description":{"identifier":"demo:blade"},"components":{"minecraft:durability_sensor":{"durability_thresholds":[{"durability":1,"particle_type":"demo:spark"}]}}}}),
        ),
        (
            "particle",
            "RP/particles/spark.json",
            serde_json::json!({"particle_effect":{"description":{"identifier":"demo:spark"}}}),
        ),
        (
            "particle",
            "RP/particles/puff.json",
            serde_json::json!({"particle_effect":{"description":{"identifier":"demo:puff"}}}),
        ),
        (
            "biome",
            "BP/biomes/plains.json",
            serde_json::json!({"minecraft:biome":{"description":{"identifier":"minecraft:plains"}}}),
        ),
        (
            "biomesClient",
            "RP/biomes_client.json",
            serde_json::json!({"biomes":{"plains":{"fog_identifier":"demo:plains_fog"},"desert":{"fog_identifier":"demo:desert_fog"}}}),
        ),
        (
            "fog",
            "RP/fogs/plains.json",
            serde_json::json!({"minecraft:fog_settings":{"description":{"identifier":"demo:plains_fog"}}}),
        ),
        (
            "fog",
            "RP/fogs/desert.json",
            serde_json::json!({"minecraft:fog_settings":{"description":{"identifier":"demo:desert_fog"}}}),
        ),
    ] {
        authored(&mut store, kind, path, doc, &known);
    }
    store.resolve_texture_paths(&PackRoots::default(), &known);
    let cow = group_paths(&store, "BP/entities/cow.json");
    for expected in [
        "RP/particles/spark.json",
        "RP/particles/puff.json",
        "BP/items/cow_egg.json",
        "RP/textures/item_texture.json",
    ] {
        assert!(cow.contains(expected), "missing {expected}: {cow:?}");
    }
    assert!(cow.contains("RP/textures/items/cow_egg.png"), "{cow:?}");
    // An indexed spawn egg takes only its element of the shared record.
    let pig = group_paths(&store, "BP/entities/pig.json");
    assert!(pig.contains("RP/textures/items/egg_pig.png"), "{pig:?}");
    assert!(!pig.contains("RP/textures/items/egg_a.png"), "{pig:?}");
    assert!(!pig.contains("RP/textures/items/egg_c.png"), "{pig:?}");
    let ore = group_paths(&store, "BP/blocks/ore.json");
    assert!(ore.contains("BP/items/ore_seed.json"), "{ore:?}");
    assert!(group_paths(&store, "BP/items/blade.json").contains("RP/particles/spark.json"));
    // The vanilla catalog names the biome without its namespace, and only
    // the fog of its own record joins.
    let plains = group_paths(&store, "BP/biomes/plains.json");
    assert!(plains.contains("RP/biomes_client.json"), "{plains:?}");
    assert!(plains.contains("RP/fogs/plains.json"), "{plains:?}");
    assert!(!plains.contains("RP/fogs/desert.json"), "{plains:?}");
}

#[test]
fn dimensions_poi_and_voxel_shapes_follow_authored_ids() {
    let mut store = LightningStore::default();
    let known = BTreeSet::new();
    for (kind, path, doc) in [
        (
            "dimension",
            "BP/dimensions/moon.json",
            serde_json::json!({"minecraft:dimension":{"description":{"identifier":"demo:moon"},"components":{"minecraft:default_biome":{"biome":"demo:moon"}}}}),
        ),
        (
            "biome",
            "BP/biomes/moon.json",
            serde_json::json!({"minecraft:biome":{"description":{"identifier":"demo:moon"}}}),
        ),
        (
            "clientBiome",
            "RP/biomes/moon.client_biome.json",
            serde_json::json!({"minecraft:client_biome":{"description":{"identifier":"demo:moon"}}}),
        ),
        (
            "poiBlock",
            "BP/poi/blocks/altar.json",
            serde_json::json!({"minecraft:poi_block":{"description":{"identifier":"demo:altar"},"blocks":["demo:altar"],"tags":["demo:work"]}}),
        ),
        (
            "poiTag",
            "BP/poi/tags/work.json",
            serde_json::json!({"minecraft:poi_tag":{"description":{"identifier":"demo:work"},"children":["demo:work"]}}),
        ),
        (
            "block",
            "BP/blocks/altar.json",
            serde_json::json!({"minecraft:block":{"description":{"identifier":"demo:altar"},"components":{"minecraft:geometry":{"identifier":"geometry.altar","culling_shape":"demo:slab","culling":"demo:cull"}}}}),
        ),
        (
            "voxelShape",
            "BP/shapes/slab.json",
            serde_json::json!({"minecraft:voxel_shape":{"description":{"identifier":"demo:slab"},"shape":{"boxes":[]}}}),
        ),
        (
            "blockCulling",
            "RP/block_culling/cull.json",
            serde_json::json!({"minecraft:block_culling_rules":{"description":{"identifier":"demo:cull"}}}),
        ),
    ] {
        authored(&mut store, kind, path, doc, &known);
    }
    let dimension = group_paths(&store, "BP/dimensions/moon.json");
    assert!(dimension.contains("BP/biomes/moon.json"));
    assert!(dimension.contains("RP/biomes/moon.client_biome.json"));
    let poi = group_paths(&store, "BP/poi/blocks/altar.json");
    for expected in [
        "BP/blocks/altar.json",
        "BP/poi/tags/work.json",
        "BP/shapes/slab.json",
        "RP/block_culling/cull.json",
    ] {
        assert!(poi.contains(expected), "missing {expected}: {poi:?}");
    }
}

#[test]
fn texture_sets_resolve_existing_relative_layers_and_ignore_uniforms() {
    let mut store = LightningStore::default();
    let known = BTreeSet::from([
        "RP/textures/entity/cow.png".into(),
        "RP/textures/entity/cow.texture_set.json".into(),
        "RP/textures/entity/cow_normal.tga".into(),
        "RP/textures/entity/cow_mer.png".into(),
        "RP/textures/entity/notes.json".into(),
    ]);
    authored(
        &mut store,
        "clientEntity",
        "RP/entity/cow.json",
        serde_json::json!({"minecraft:client_entity":{"description":{
        "identifier":"demo:cow","textures":{"default":"textures/entity/cow"}}}}),
        &known,
    );
    authored(
        &mut store,
        "textureSet",
        "RP/textures/entity/cow.texture_set.json",
        serde_json::json!({"minecraft:texture_set":{
        "color":"#FF00FF", "normal":"cow_normal", "metalness_emissive_roughness":"cow_mer", "heightmap":[0,255,0], "metalness_emissive_roughness_subsurface":"notes.json"}}),
        &known,
    );
    store.resolve_texture_paths(&PackRoots::default(), &known);
    let paths = group_paths(&store, "RP/entity/cow.json");
    for expected in known.iter().filter(|path| !path.ends_with("notes.json")) {
        assert!(paths.contains(expected), "missing {expected}: {paths:?}");
    }
    assert!(!paths.contains("RP/textures/entity/notes.json"));
    assert!(!paths
        .iter()
        .any(|path| path.contains("FF00FF") || path.ends_with("/255.png")));
    assert!(!store.cache_data_for(
        "clientEntity",
        Some("RP/entity/cow.json"),
        Some("texturePath")
    )["texturePath"]
        .iter()
        .any(|path| path.ends_with(".json")));
}

#[test]
fn texture_sets_resolve_dotted_stems_to_existing_images_only() {
    let mut store = LightningStore::default();
    let seed = "RP/textures/blocks/stone.texture_set.json";
    let known = BTreeSet::from([
        seed.into(),
        "RP/textures/blocks/stone.color.png".into(),
        "RP/textures/blocks/stone.color".into(),
        "RP/textures/blocks/stone.mer.jpeg".into(),
        "RP/textures/blocks/stone.mer.json".into(),
        "RP/textures/blocks/stone.normal.tga".into(),
        "RP/textures/blocks/stone.normal.tga.png".into(),
        "RP/textures/blocks/stone.height.png.png".into(),
    ]);
    authored(
        &mut store,
        "textureSet",
        seed,
        serde_json::json!({"minecraft:texture_set":{
            "color":"stone.color",
            "normal":"stone.normal.tga",
            "metalness_emissive_roughness":"stone.mer",
            "heightmap":"stone.height.png"
        }}),
        &known,
    );
    store.resolve_texture_paths(&PackRoots::default(), &known);
    assert_eq!(
        group_paths(&store, seed),
        BTreeSet::from([
            seed.into(),
            "RP/textures/blocks/stone.color.png".into(),
            "RP/textures/blocks/stone.mer.jpeg".into(),
            "RP/textures/blocks/stone.normal.tga".into(),
        ])
    );
}

#[test]
fn texture_sets_keep_explicit_image_extensions_exact() {
    for extension in ["png", "tga", "jpg", "jpeg", "PNG"] {
        let mut store = LightningStore::default();
        let seed = "RP/textures/blocks/stone.texture_set.json";
        let image = format!("RP/textures/blocks/stone.color.{extension}");
        let known = BTreeSet::from([image.clone(), format!("{image}.png")]);
        authored(
            &mut store,
            "textureSet",
            seed,
            serde_json::json!({"minecraft:texture_set":{
                "color":format!("stone.color.{extension}")
            }}),
            &known,
        );
        store.resolve_texture_paths(&PackRoots::default(), &known);
        assert_eq!(
            group_paths(&store, seed),
            BTreeSet::from([seed.into(), image])
        );
    }
}

#[test]
fn texture_sets_resolve_numeric_image_names_without_inventing_uniform_paths() {
    let mut store = LightningStore::default();
    let known = BTreeSet::from([
        "RP/textures/entity/123.png".into(),
        "RP/textures/entity/255.png".into(),
    ]);
    authored(
        &mut store,
        "textureSet",
        "RP/textures/entity/cow.texture_set.json",
        serde_json::json!({"minecraft:texture_set":{
            "normal":"123", "heightmap":255
        }}),
        &known,
    );
    store.resolve_texture_paths(&PackRoots::default(), &known);
    let paths = group_paths(&store, "RP/textures/entity/cow.texture_set.json");
    assert!(paths.contains("RP/textures/entity/123.png"));
    assert!(!paths.contains("RP/textures/entity/255.png"));
    assert_eq!(
        store.cache_data_for(
            "textureSet",
            Some("RP/textures/entity/cow.texture_set.json"),
            Some("texturePath")
        )["texturePath"],
        vec!["RP/textures/entity/123.png"]
    );
}

#[test]
fn connects_entity_to_client_entity_and_textures() {
    let mut store = LightningStore::default();
    store.insert(
        "BP/entities/cow.json".into(),
        entry("entity", BTreeMap::from([("identifier", vec!["demo:cow"])])),
    );
    store.insert(
        "RP/entity/cow.json".into(),
        entry(
            "clientEntity",
            BTreeMap::from([
                ("identifier", vec!["demo:cow"]),
                ("geometryIdentifier", vec!["geometry.demo.cow"]),
                ("texturePath", vec!["RP/textures/entity/cow.png"]),
            ]),
        ),
    );
    store.insert(
        "RP/models/entity/cow.json".into(),
        entry(
            "geometry",
            BTreeMap::from([("identifier", vec!["geometry.demo.cow"])]),
        ),
    );

    let group = feature_group_for_path(&store, "BP/entities/cow.json");
    let paths: BTreeSet<_> = group.members.iter().map(|m| m.path.as_str()).collect();
    assert!(paths.contains("BP/entities/cow.json"));
    assert!(paths.contains("RP/entity/cow.json"));
    assert!(paths.contains("RP/models/entity/cow.json"));
    assert_eq!(
        group
            .members
            .iter()
            .find(|member| member.path == "RP/textures/entity/cow.png")
            .map(|member| member.kind.as_str()),
        Some("texture")
    );
}

#[test]
fn resolved_item_texture_is_shared_by_cache_and_feature_group() {
    let mut store = LightningStore::default();
    store.insert(
        "BP/items/pearl.json".into(),
        entry(
            "item",
            BTreeMap::from([
                ("identifier", vec!["demo:pearl"]),
                ("itemTexture", vec!["pearl"]),
            ]),
        ),
    );
    store.insert(
        "RP/textures/item_texture.json".into(),
        entry(
            "itemTexture",
            BTreeMap::from([
                ("texture", vec!["pearl"]),
                ("texturePath", vec!["RP/textures/items/pearl.png"]),
            ]),
        ),
    );
    store.resolve_texture_paths(&PackRoots::default(), &BTreeSet::new());
    check_single_file_reports(&store);
    let group = feature_group_for_path(&store, "BP/items/pearl.json");
    let paths: BTreeSet<_> = group.members.iter().map(|m| m.path.as_str()).collect();
    assert!(paths.contains("BP/items/pearl.json"));
    assert!(paths.contains("RP/textures/items/pearl.png"));
    assert_eq!(
        store.cache_data_for("item", Some("BP/items/pearl.json"), Some("texturePath")),
        BTreeMap::from([(
            "texturePath".into(),
            vec!["RP/textures/items/pearl.png".into()]
        )]),
    );
    assert_eq!(
        store
            .cache_schema_data()
            .get(&("item".into(), "texturePath".into())),
        Some(&vec!["RP/textures/items/pearl.png".into()]),
    );
}

#[test]
fn connects_modern_client_item_to_catalog_texture_path() {
    let mut store = LightningStore::default();
    store.insert(
        "RP/items/pearl.json".into(),
        entry(
            "clientItem",
            BTreeMap::from([
                ("identifier", vec!["demo:pearl"]),
                ("itemTexture", vec!["pearl"]),
            ]),
        ),
    );
    store.insert(
        "RP/textures/item_texture.json".into(),
        entry(
            "itemTexture",
            BTreeMap::from([
                ("texture", vec!["pearl"]),
                ("texturePath", vec!["RP/textures/items/pearl.png"]),
            ]),
        ),
    );
    store.resolve_texture_paths(&PackRoots::default(), &BTreeSet::new());
    check_single_file_reports(&store);

    let group = feature_group_for_path(&store, "RP/items/pearl.json");
    let paths: BTreeSet<_> = group.members.iter().map(|m| m.path.as_str()).collect();
    assert!(paths.contains("RP/textures/items/pearl.png"));
}

#[test]
fn connects_block_to_assigned_terrain_texture_path() {
    let mut store = LightningStore::default();
    store.insert(
        "BP/blocks/ore.json".into(),
        entry(
            "block",
            BTreeMap::from([
                ("identifier", vec!["demo:ore"]),
                ("geometryIdentifier", vec!["geometry.demo.ore"]),
                ("texture", vec!["demo:ore"]),
            ]),
        ),
    );
    store.insert(
        "RP/models/blocks/ore.json".into(),
        entry(
            "geometry",
            BTreeMap::from([("identifier", vec!["geometry.demo.ore"])]),
        ),
    );
    store.insert(
        "RP/textures/terrain_texture.json".into(),
        entry(
            "terrainTexture",
            BTreeMap::from([
                ("texture", vec!["ore"]),
                ("texturePath", vec!["RP/textures/blocks/ore.png"]),
            ]),
        ),
    );
    store.resolve_texture_paths(&PackRoots::default(), &BTreeSet::new());
    check_single_file_reports(&store);

    let group = feature_group_for_path(&store, "BP/blocks/ore.json");
    let paths: BTreeSet<_> = group.members.iter().map(|m| m.path.as_str()).collect();
    assert!(paths.contains("RP/models/blocks/ore.json"));
    assert!(paths.contains("RP/textures/blocks/ore.png"));
    assert_eq!(
        store.cache_data_for("block", Some("BP/blocks/ore.json"), Some("texturePath")),
        BTreeMap::from([(
            "texturePath".into(),
            vec!["RP/textures/blocks/ore.png".into()]
        )]),
    );
}

#[test]
fn aggregate_client_block_cache_paths_do_not_leak_into_block_groups() {
    let mut store = LightningStore::default();
    store.insert(
        "BP/blocks/ore.json".into(),
        entry("block", BTreeMap::from([("identifier", vec!["demo:ore"])])),
    );
    let client_blocks = entry(
        "clientBlock",
        BTreeMap::from([
            ("identifier", vec!["demo:ore"]),
            ("texture", vec!["ore", "quartz"]),
        ]),
    );
    // `RP/blocks.json` is shared by every block, so aggregate results must
    // remain available through cache data but not become group members.
    store.insert("RP/blocks.json".into(), client_blocks);
    let mut terrain = entry(
        "terrainTexture",
        BTreeMap::from([
            ("texture", vec!["ore", "quartz"]),
            (
                "texturePath",
                vec![
                    "RP/textures/blocks/ore.png",
                    "RP/textures/blocks/quartz.png",
                ],
            ),
        ]),
    );
    terrain = LightningFileEntry::from_parts(
        terrain.file_type.clone(),
        terrain.data_map(),
        vec![
            SchemaIndexValue {
                range: None,
                cache_key: "texturePath".into(),
                path: "/texture_data/ore/textures".into(),
                value: "RP/textures/blocks/ore.png".into(),
            },
            SchemaIndexValue {
                range: None,
                cache_key: "texturePath".into(),
                path: "/texture_data/quartz/textures".into(),
                value: "RP/textures/blocks/quartz.png".into(),
            },
        ],
    );
    store.insert("RP/textures/terrain_texture.json".into(), terrain);
    store.resolve_texture_paths(
        &PackRoots::default(),
        &BTreeSet::from(["RP/textures/blocks/quartz.texture_set.json".into()]),
    );
    assert_eq!(
        store.cache_data_for("clientBlock", Some("RP/blocks.json"), Some("texturePath")),
        BTreeMap::from([(
            "texturePath".into(),
            vec![
                "RP/textures/blocks/ore.png".into(),
                "RP/textures/blocks/quartz.png".into(),
            ],
        )]),
    );

    assert!(!group_paths(&store, "BP/blocks/ore.json")
        .contains("RP/textures/blocks/quartz.texture_set.json"));
    let group = feature_group_for_path(&store, "BP/blocks/ore.json");
    let paths: BTreeSet<_> = group
        .members
        .iter()
        .map(|member| member.path.as_str())
        .collect();
    assert!(paths.contains("RP/blocks.json"));
    assert!(!paths.contains("RP/textures/blocks/ore.png"));
    assert!(!paths.contains("RP/textures/blocks/quartz.png"));
}

#[test]
fn feature_group_textures_keep_native_resolution_order() {
    let mut store = LightningStore::default();
    let mut block = entry("block", BTreeMap::from([("identifier", vec!["demo:ore"])]));
    block.set_texture_paths(
        Vec::new(),
        vec![
            "RP/textures/blocks/z_primary.png".into(),
            "RP/textures/blocks/a_secondary.png".into(),
        ],
    );
    store.insert("BP/blocks/ore.json".into(), block);

    let textures: Vec<_> = feature_group_for_path(&store, "BP/blocks/ore.json")
        .members
        .into_iter()
        .filter(|member| member.kind == "texture")
        .map(|member| member.path)
        .collect();
    assert_eq!(
        textures,
        vec![
            "RP/textures/blocks/z_primary.png",
            "RP/textures/blocks/a_secondary.png",
        ]
    );
}

#[test]
fn resolves_flipbook_and_direct_block_textures_without_hard_coded_roots() {
    let mut store = LightningStore::default();
    store.insert(
        "BP/blocks/animated.json".into(),
        entry(
            "block",
            BTreeMap::from([("texture", vec!["animated", "textures/blocks/direct"])]),
        ),
    );
    let mut flipbook = entry(
        "flipbookTexture",
        BTreeMap::from([
            ("texture", vec!["animated"]),
            ("texturePath", vec!["Assets/textures/blocks/animated.tga"]),
        ]),
    );
    flipbook = LightningFileEntry::from_parts(
        flipbook.file_type.clone(),
        flipbook.data_map(),
        vec![
            SchemaIndexValue {
                range: None,
                cache_key: "texture".into(),
                path: "/0/atlas_tile".into(),
                value: "animated".into(),
            },
            SchemaIndexValue {
                range: None,
                cache_key: "texturePath".into(),
                path: "/0/flipbook_texture".into(),
                value: "Assets/textures/blocks/animated.tga".into(),
            },
        ],
    );
    store.insert("Assets/textures/flipbook_textures.json".into(), flipbook);
    store.insert(
        "BP/blocks/static.json".into(),
        entry("block", BTreeMap::from([("texture", vec!["static"])])),
    );
    let known = BTreeSet::from([
        "Assets/textures/blocks/animated.tga".into(),
        "Assets/textures/blocks/direct.jpeg".into(),
    ]);
    store.resolve_texture_paths(
        &PackRoots {
            resource_pack: Some("Assets".into()),
            ..PackRoots::default()
        },
        &known,
    );
    check_single_file_reports(&store);
    assert_eq!(
        store.cache_data_for(
            "block",
            Some("BP/blocks/animated.json"),
            Some("texturePath")
        ),
        BTreeMap::from([(
            "texturePath".into(),
            vec![
                "Assets/textures/blocks/animated.tga".into(),
                "Assets/textures/blocks/direct.jpeg".into(),
            ],
        )]),
    );
    let animated_members: BTreeSet<_> = feature_group_for_path(&store, "BP/blocks/animated.json")
        .members
        .into_iter()
        .map(|member| member.path)
        .collect();
    assert!(animated_members.contains("Assets/textures/flipbook_textures.json"));
    let static_members: BTreeSet<_> = feature_group_for_path(&store, "BP/blocks/static.json")
        .members
        .into_iter()
        .map(|member| member.path)
        .collect();
    assert!(!static_members.contains("Assets/textures/flipbook_textures.json"));
}

#[test]
fn feature_groups_use_provided_seed_types() {
    let mut store = LightningStore::default();
    store.insert(
        "BP/items/pearl.json".into(),
        entry("item", BTreeMap::from([("identifier", vec!["demo:pearl"])])),
    );
    store.insert(
        "BP/entities/cow.json".into(),
        entry("entity", BTreeMap::from([("identifier", vec!["demo:cow"])])),
    );
    let groups = feature_groups(&store, &["item".into()]);
    assert_eq!(groups.len(), 1);
    assert_eq!(groups[0].seed_path.as_deref(), Some("BP/items/pearl.json"));
}

#[test]
fn filtered_lookup_preserves_present_empty_keys() {
    let mut store = LightningStore::default();
    store.insert(
        "a".into(),
        entry("entity", BTreeMap::from([("empty", vec![])])),
    );
    for path in [None, Some("a")] {
        assert_eq!(
            store.cache_data_for("entity", path, Some("empty")),
            BTreeMap::from([("empty".into(), Vec::new())])
        );
        assert!(store
            .cache_data_for("entity", path, Some("missing"))
            .is_empty());
    }
}

#[test]
fn cache_data_for_aggregates_keys() {
    let mut store = LightningStore::default();
    store.insert(
        "RP/entity/cow.json".into(),
        entry(
            "clientEntity",
            BTreeMap::from([
                ("texturePath", vec!["RP/textures/entity/cow.png"]),
                ("geometryIdentifier", vec!["geometry.cow"]),
            ]),
        ),
    );
    let all = store.cache_data_for("clientEntity", Some("RP/entity/cow.json"), None);
    assert_eq!(
        all.get("texturePath").unwrap(),
        &vec!["RP/textures/entity/cow.png".to_owned()]
    );
    let textures = store.cache_data_for(
        "clientEntity",
        Some("RP/entity/cow.json"),
        Some("texturePath"),
    );
    assert_eq!(
        textures.get("texturePath").unwrap(),
        &vec!["RP/textures/entity/cow.png".to_owned()]
    );
    let found = store.find("geometry", "identifier", &["geometry.cow".into()], false);
    assert!(found.is_empty());
    store.insert(
        "RP/models/entity/cow.json".into(),
        entry(
            "geometry",
            BTreeMap::from([("identifier", vec!["geometry.cow"])]),
        ),
    );
    assert_eq!(
        store.find("geometry", "identifier", &["geometry.cow".into()], false),
        vec!["RP/models/entity/cow.json".to_owned()]
    );
}

#[test]
fn find_index_matches_linear_scan_and_invalidates_on_insert() {
    let mut store = LightningStore::default();
    store.insert(
        "RP/models/c.json".into(),
        entry(
            "geometry",
            BTreeMap::from([("identifier", vec!["geo.c", "geo.shared"])]),
        ),
    );
    store.insert(
        "RP/models/a.json".into(),
        entry(
            "geometry",
            BTreeMap::from([("identifier", vec!["geo.a", "geo.shared"])]),
        ),
    );
    store.insert(
        "RP/models/b.json".into(),
        entry(
            "geometry",
            BTreeMap::from([("identifier", vec!["geo.b", "geo.a"])]),
        ),
    );

    // Single match, fetch_all = false returns earliest path in sorted order.
    assert_eq!(
        store.find("geometry", "identifier", &["geo.a".into()], false),
        vec!["RP/models/a.json"]
    );
    // Single match, fetch_all = true returns all matching paths in sorted order.
    assert_eq!(
        store.find("geometry", "identifier", &["geo.shared".into()], true),
        vec!["RP/models/a.json", "RP/models/c.json"]
    );
    // Multi-match, fetch_all = false still returns earliest path regardless of query order.
    assert_eq!(
        store.find(
            "geometry",
            "identifier",
            &["geo.c".into(), "geo.b".into()],
            false
        ),
        vec!["RP/models/b.json"]
    );
    // Multi-match, fetch_all = true deduplicates files matching multiple values and preserves path order.
    assert_eq!(
        store.find(
            "geometry",
            "identifier",
            &["geo.shared".into(), "geo.a".into()],
            true
        ),
        vec!["RP/models/a.json", "RP/models/b.json", "RP/models/c.json"]
    );
    // Empty query and missing type/key/value return empty.
    assert!(store.find("geometry", "identifier", &[], true).is_empty());
    assert!(store
        .find("geometry", "missing", &["geo.a".into()], true)
        .is_empty());
    assert!(store
        .find("missing", "identifier", &["geo.a".into()], true)
        .is_empty());

    // Overwriting an existing entry invalidates the inverted index.
    store.insert(
        "RP/models/a.json".into(),
        entry(
            "geometry",
            BTreeMap::from([("identifier", vec!["geo.replaced"])]),
        ),
    );
    assert_eq!(
        store.find("geometry", "identifier", &["geo.a".into()], true),
        vec!["RP/models/b.json"]
    );
    assert_eq!(
        store.find("geometry", "identifier", &["geo.replaced".into()], true),
        vec!["RP/models/a.json"]
    );
}

/// The linear scan `LightningStore::find` did before its inverted index.
fn find_by_scan(
    store: &LightningStore,
    file_type: &str,
    where_key: &str,
    matches_one_of: &[String],
    fetch_all: bool,
) -> Vec<String> {
    let mut resulting = Vec::new();
    for (path, entry) in store.entries_of_type(file_type) {
        let Some(values) = entry.data(where_key) else {
            continue;
        };
        if values
            .iter()
            .any(|value| matches_one_of.iter().any(|m| m == value))
        {
            if !fetch_all {
                return vec![path.to_owned()];
            }
            resulting.push(path.to_owned());
        }
    }
    resulting
}

#[test]
fn find_index_matches_linear_scan_on_generated_stores() {
    let mut seed = 0x9e37_79b9_u32;
    let mut next = move |bound: u32| {
        seed ^= seed << 13;
        seed ^= seed >> 17;
        seed ^= seed << 5;
        seed % bound
    };
    let types = ["entity", "item", "block"];
    let keys = ["identifier", "family"];
    let mut store = LightningStore::default();
    for round in 0..3 {
        // Unsorted paths exercise mid-store inserts and overwrites.
        for _ in 0..40 {
            let path = format!("BP/f{}.json", next(60));
            let mut data = BTreeMap::new();
            for key in keys {
                if next(4) == 0 {
                    continue;
                }
                let count = next(4) as usize;
                let values: Vec<&str> = (0..count)
                    .map(|_| ["v0", "v1", "v2", "v3", "v4", "v5"][next(6) as usize])
                    .collect();
                data.insert(key, values);
            }
            store.insert(path, entry(types[next(3) as usize], data));
        }
        for file_type in types.iter().chain(&["missing"]) {
            for key in keys.iter().chain(&["missing"]) {
                for _ in 0..30 {
                    let query: Vec<String> =
                        (0..next(4)).map(|_| format!("v{}", next(8))).collect();
                    for fetch_all in [false, true] {
                        assert_eq!(
                            store.find(file_type, key, &query, fetch_all),
                            find_by_scan(&store, file_type, key, &query, fetch_all),
                            "round {round}: {file_type}.{key} {query:?} all={fetch_all}"
                        );
                    }
                }
            }
        }
    }
}

#[test]
fn find_index_handles_duplicate_queries_and_clone_isolation() {
    let mut store = LightningStore::default();
    for (path, ids) in [
        ("BP/a.json", vec!["x", "y"]),
        ("BP/b.json", vec!["y"]),
        ("BP/c.json", vec!["x"]),
    ] {
        store.insert(
            path.into(),
            entry("entity", BTreeMap::from([("identifier", ids)])),
        );
    }
    let query: Vec<String> = vec!["x".into(), "x".into(), "y".into(), "x".into()];
    assert_eq!(
        store.find("entity", "identifier", &query, true),
        vec!["BP/a.json", "BP/b.json", "BP/c.json"]
    );
    assert_eq!(
        store.find("entity", "identifier", &query, false),
        vec!["BP/a.json"]
    );

    // A clone carries the warmed index, but mutating it must neither
    // read a stale index nor disturb the original's.
    let mut cloned = store.clone();
    cloned.insert(
        "BP/0.json".into(),
        entry("entity", BTreeMap::from([("identifier", vec!["x"])])),
    );
    cloned.insert(
        "BP/b.json".into(),
        entry("entity", BTreeMap::from([("identifier", vec!["z"])])),
    );
    assert_eq!(
        cloned.find("entity", "identifier", &["x".into()], true),
        vec!["BP/0.json", "BP/a.json", "BP/c.json"]
    );
    assert_eq!(
        cloned.find("entity", "identifier", &["y".into()], true),
        vec!["BP/a.json"]
    );
    assert_eq!(
        store.find("entity", "identifier", &["x".into()], true),
        vec!["BP/a.json", "BP/c.json"]
    );
    assert_eq!(
        store.find("entity", "identifier", &["y".into()], true),
        vec!["BP/a.json", "BP/b.json"]
    );
}

#[test]
fn find_index_matches_linear_scan_across_resolve_texture_paths() {
    let mut store = LightningStore::default();
    store.insert(
        "BP/items/pearl.json".into(),
        entry(
            "item",
            BTreeMap::from([
                ("identifier", vec!["demo:pearl"]),
                ("itemTexture", vec!["pearl"]),
            ]),
        ),
    );
    store.insert(
        "RP/textures/item_texture.json".into(),
        entry(
            "itemTexture",
            BTreeMap::from([
                ("texture", vec!["pearl"]),
                ("texturePath", vec!["RP/textures/items/pearl.png"]),
            ]),
        ),
    );
    // Resolution keeps cached `data` (resolved paths live beside it), so
    // `find` answers stay those of the linear scan across it.
    let queries: [Vec<String>; 2] = [
        vec!["RP/textures/items/pearl.png".into()],
        vec!["pearl".into(), "demo:pearl".into()],
    ];
    let check = |store: &LightningStore| {
        for (file_type, key) in [
            ("item", "texturePath"),
            ("item", "itemTexture"),
            ("itemTexture", "texture"),
        ] {
            for query in &queries {
                assert_eq!(
                    store.find(file_type, key, query, true),
                    find_by_scan(store, file_type, key, query, true),
                );
            }
        }
    };
    check(&store);
    store.resolve_texture_paths(&PackRoots::default(), &BTreeSet::new());
    check(&store);
    assert_eq!(
        store.find("item", "itemTexture", &queries[1], true),
        vec!["BP/items/pearl.json"]
    );
}

/// The row scan `matched_catalog_values` did before entries indexed
/// their rows; the index must give the same answers.
fn matched_catalog_values_by_scan(
    entry: &LightningFileEntry,
    lookup: &MatchedFileLookup,
    reference: &str,
) -> Option<Vec<String>> {
    let scopes: BTreeSet<_> = entry
        .rows()
        .filter(|value| value.cache_key == lookup.where_key && value.value == reference)
        .map(|value| {
            if lookup.match_value_is_property {
                pointer_parent(value.path)
            } else {
                value.path
            }
        })
        .collect();
    if scopes.is_empty() {
        return None;
    }
    let mut values = UniqueList::new();
    for value in entry.rows() {
        if value.cache_key == lookup.include_key
            && scopes
                .iter()
                .any(|scope| path_matches_scope(value.path, scope))
        {
            values.extend([value.value.to_owned()]);
        }
    }
    Some(values.into_vec())
}

#[test]
fn matched_catalog_index_matches_linear_scan() {
    let mut store = LightningStore::default();
    let known = BTreeSet::from([
        "RP/sounds/a.ogg".into(),
        "RP/sounds/b.wav".into(),
        "RP/sounds/c.ogg".into(),
        "RP/sounds/solo.ogg".into(),
    ]);
    authored(
        &mut store,
        "soundDefinition",
        "RP/sounds/sound_definitions.json",
        serde_json::json!({"sound_definitions":{
            "demo:a":{"sounds":["sounds/a"]},
            "demo:b":{"sounds":[{"name":"sounds/b","volume":0.5},"sounds/c"]},
            "demo:empty":{"sounds":[]}
        }}),
        &known,
    );
    authored(
        &mut store,
        "soundDefinition",
        "RP/sounds/sole.json",
        serde_json::json!({"sound_definitions":{
            "demo:sole":{"sounds":["sounds/solo"]},
            "demo:other":{"sounds":[]}
        }}),
        &known,
    );
    let lookup = MatchedFileLookup {
        find: PackSpiderFind::One("soundDefinition".into()),
        where_key: "identifier".into(),
        include_key: "soundPath".into(),
        match_value_is_property: false,
        then_lookup: None,
    };
    let property_lookup = MatchedFileLookup {
        match_value_is_property: true,
        ..lookup.clone()
    };
    let mut checked = 0;
    for (_, catalog) in store.entries_of_type("soundDefinition") {
        for lookup in [&lookup, &property_lookup] {
            for reference in [
                "demo:a",
                "demo:b",
                "demo:empty",
                "demo:sole",
                "demo:other",
                "demo:missing",
                "",
            ] {
                assert_eq!(
                    matched_catalog_values(catalog, lookup, reference)
                        .map(|values| values.into_iter().map(str::to_owned).collect::<Vec<_>>()),
                    matched_catalog_values_by_scan(catalog, lookup, reference),
                    "{} match_value_is_property={} ref={reference}",
                    catalog
                        .data("identifier")
                        .and_then(|ids| ids.first())
                        .unwrap_or("?"),
                    lookup.match_value_is_property
                );
                checked += 1;
            }
        }
    }
    assert!(checked >= 28, "{checked}");
    for references in [
        vec![],
        vec!["demo:a"],
        vec!["demo:a", "demo:b"],
        vec!["demo:a"; 24],
        vec!["demo:a"; 25],
    ] {
        let mut expected = BTreeSet::new();
        for (path, catalog) in store.entries_of_type("soundDefinition") {
            for reference in &references {
                if let Some(values) = matched_catalog_values(catalog, &lookup, reference) {
                    expected.insert(path.to_owned());
                    expected.extend(values.into_iter().map(str::to_owned));
                }
            }
        }
        let mut actual = BTreeSet::new();
        resolve_matched_files(&store, &lookup, &references, &mut actual);
        assert_eq!(actual, expected);
    }
}

#[test]
fn catalog_index_matches_linear_catalog_scan() {
    let mut store = LightningStore::default();
    let known = ["a", "b", "c", "d", "e"]
        .map(|name| format!("RP/textures/{name}.png"))
        .into_iter()
        .collect::<BTreeSet<_>>();
    authored(
        &mut store,
        "terrainTexture",
        "RP/textures/terrain_texture.json",
        serde_json::json!({"texture_data":{
            "a":{"textures":"textures/a"},
            "demo:b":{"textures":["textures/b","textures/c"]},
            "flip":{"textures":[{"path":"textures/d"},{"path":"textures/a"}]},
            "variants":{"textures":{"variations":[{"path":"textures/e"}]}}
        }}),
        &known,
    );
    authored(
        &mut store,
        "itemTexture",
        "RP/textures/item_texture.json",
        serde_json::json!({"texture_data":{"x":{"textures":"textures/e"}}}),
        &known,
    );
    authored(
        &mut store,
        "terrainTexture",
        "RP/textures/sole.json",
        serde_json::json!({"texture_data":{"sole":{"textures":"textures/b"}}}),
        &known,
    );
    let catalogs = TextureCatalogs::new(store.iter_shared());
    let mut checked = 0;
    for (file_type, entries) in &catalogs.entries {
        for file in entries {
            let catalog = &file.entry;
            for ((match_key, include_key), index) in &file.indexes {
                for key in [
                    "a", "demo:a", "b", "demo:b", "other:b", "flip", "variants", "x", "sole",
                    "missing", "",
                ] {
                    assert_eq!(
                        index.paths(catalog, key),
                        catalog_cache_paths(catalog, match_key, include_key, key),
                        "{file_type} {match_key}/{include_key} {key}"
                    );
                    checked += 1;
                }
            }
        }
    }
    assert!(checked >= 33, "{checked}");
}

#[test]
fn instructions_compile_from_feature_kinds_and_schema_references() {
    let connects = |file_type: &str| {
        instruction_for_file_type(file_type)
            .unwrap()
            .connect
            .iter()
            .map(|connect| {
                (
                    connect.matches.clone(),
                    connect.find.as_slice().to_vec(),
                    connect.where_key.clone(),
                    connect.should_find_multiple,
                )
            })
            .collect::<Vec<_>>()
    };
    let entity = connects("entity");
    // `clientEntity` is `sameAs` the entity its identifier names: one per feature.
    assert!(entity.contains(&(
        "identifier".into(),
        vec!["clientEntity".into()],
        "identifier".into(),
        Some(false)
    )));
    // `parts` follows the schema reference at `animations`.
    assert!(entity.contains(&(
        "animationIdentifier".into(),
        vec!["animation".into()],
        "identifier".into(),
        None
    )));
    let instruction = instruction_for_file_type("entity").unwrap();
    for key in ["lootTablePath", "tradeTablePath", "functionPath"] {
        assert!(
            instruction.include_files.iter().any(|known| known == key),
            "{key}"
        );
    }
    // A block's texture key resolves through both texture catalogs.
    let block = instruction_for_file_type("block").unwrap();
    assert!(block
        .include_resolved_files
        .iter()
        .any(|rule| rule.matches == "texture"
            && rule.find.as_slice() == ["terrainTexture", "flipbookTexture"]));
}

#[test]
fn feature_kinds_name_file_types_their_keys_link_to() {
    let catalog = &BedrockCatalog::bundled().unwrap();
    let links = all_key_links(catalog).unwrap();
    for (file_type, type_links) in &links {
        let Some(feature) = catalog.feature_membership(file_type) else {
            continue;
        };
        let names = |kind: &str| {
            type_links.iter().any(
                |(_, link)| matches!(link, KeyLink::Names { kind: linked, .. } if linked == kind),
            )
        };
        let has_paths = type_links.iter().any(|(_, link)| *link == KeyLink::Path);
        for kind in &feature.parts {
            assert!(
                names(kind) || has_paths,
                "{file_type} lists part {kind}, which none of its keys names"
            );
        }
        for kind in feature.part_of.iter().chain(&feature.same_as) {
            assert!(
                names(kind),
                "{file_type} is part of {kind}, which none of its keys names"
            );
        }
    }
}

#[test]
fn item_and_block_connect_custom_component_scripts_and_relative_imports() {
    let mut store = LightningStore::default();
    store.insert(
        "BP/items/wand.json".into(),
        entry(
            "item",
            BTreeMap::from([
                ("identifier", vec!["demo:wand"]),
                ("itemCustomComponent", vec!["demo:glow"]),
            ]),
        ),
    );
    store.insert(
        "BP/blocks/lamp.json".into(),
        entry(
            "block",
            BTreeMap::from([
                ("identifier", vec!["demo:lamp"]),
                ("blockCustomComponent", vec!["demo:pulse"]),
            ]),
        ),
    );
    store.insert(
        "BP/scripts/items/glow.ts".into(),
        entry(
            "script",
            BTreeMap::from([
                ("itemCustomComponent", vec!["demo:glow"]),
                ("scriptImportPath", vec!["BP/scripts/items/glow_helpers.ts"]),
            ]),
        ),
    );
    store.insert(
        "BP/scripts/items/glow_helpers.ts".into(),
        entry("script", BTreeMap::from([("scriptImportPath", vec![])])),
    );
    store.insert(
        "BP/scripts/blocks/pulse.ts".into(),
        entry(
            "script",
            BTreeMap::from([
                ("blockCustomComponent", vec!["demo:pulse"]),
                ("scriptImportPath", vec!["BP/scripts/blocks/pulse_lib.ts"]),
            ]),
        ),
    );
    store.insert(
        "BP/scripts/blocks/pulse_lib.ts".into(),
        entry("script", BTreeMap::from([("scriptImportPath", vec![])])),
    );

    let item_group = group_paths(&store, "BP/items/wand.json");
    assert!(item_group.contains("BP/scripts/items/glow.ts"));
    assert!(item_group.contains("BP/scripts/items/glow_helpers.ts"));
    assert!(!item_group.contains("BP/scripts/blocks/pulse.ts"));

    let block_group = group_paths(&store, "BP/blocks/lamp.json");
    assert!(block_group.contains("BP/scripts/blocks/pulse.ts"));
    assert!(block_group.contains("BP/scripts/blocks/pulse_lib.ts"));
    assert!(!block_group.contains("BP/scripts/items/glow.ts"));
}

#[test]
fn project_index_extracts_script_custom_components_into_feature_groups() {
    use crate::{BedrockProjectFile, BedrockProjectSettings, ProjectIndexSession};

    let files = vec![
        BedrockProjectFile {
            path: "BP/items/wand.json".into(),
            source: serde_json::json!({
                "format_version": "1.21.10",
                "minecraft:item": {
                    "description": { "identifier": "demo:wand" },
                    "components": {
                        "minecraft:custom_components": ["demo:glow"]
                    }
                }
            })
            .to_string()
            .into(),
        },
        BedrockProjectFile {
            path: "BP/blocks/lamp.json".into(),
            source: serde_json::json!({
                "format_version": "1.21.90",
                "minecraft:block": {
                    "description": { "identifier": "demo:lamp" },
                    "components": {
                        "demo:pulse": {},
                        "minecraft:geometry": "geometry.lamp"
                    },
                    "permutations": [{
                        "components": {
                            "minecraft:custom_components": ["demo:pulse_perm"]
                        }
                    }]
                }
            })
            .to_string()
            .into(),
        },
        BedrockProjectFile {
            path: "BP/scripts/items/glow.ts".into(),
            source: concat!(
                "import { system } from '@minecraft/server';\n",
                "import { helpers } from './glow_helpers.js';\n",
                "import type { Hidden } from './type_only';\n",
                "system.beforeEvents.startup.subscribe(({ itemComponentRegistry }) => {\n",
                "  (itemComponentRegistry).registerCustomComponent('demo:glow', {});\n",
                "});\n",
                "await import('./glow_extra.js');\n",
            )
            .into(),
        },
        BedrockProjectFile {
            path: "BP/scripts/items/glow_helpers.ts".into(),
            source: "export const helpers = {};\n".into(),
        },
        BedrockProjectFile {
            path: "BP/scripts/items/glow_extra.ts".into(),
            source: "export const extra = {};\n".into(),
        },
        BedrockProjectFile {
            path: "BP/scripts/items/type_only.ts".into(),
            source: "export type Hidden = string;\n".into(),
        },
        BedrockProjectFile {
            path: "BP/scripts/blocks/pulse.ts".into(),
            source: concat!(
                "import { system } from '@minecraft/server';\n",
                "import './pulse_lib';\n",
                "system.beforeEvents.startup.subscribe((initEvent) => {\n",
                "  initEvent.blockComponentRegistry.registerCustomComponent('demo:pulse', {});\n",
                "});\n",
            )
            .into(),
        },
        BedrockProjectFile {
            path: "BP/scripts/blocks/pulse_lib.ts".into(),
            source: "export {};\n".into(),
        },
        BedrockProjectFile {
            path: "BP/scripts/blocks/pulse_perm.ts".into(),
            source: concat!(
                "import { system } from '@minecraft/server';\n",
                "system.beforeEvents.startup.subscribe((initEvent) => {\n",
                "  initEvent.blockComponentRegistry.registerCustomComponent('demo:pulse_perm', {});\n",
                "});\n",
            )
            .into(),
        },
    ];
    let index = ProjectIndexSession::from_files(
        BedrockProjectSettings::default(),
        files,
        PackRoots {
            behavior_pack: Some("BP".into()),
            resource_pack: Some("RP".into()),
            ..PackRoots::default()
        },
    );

    let item_paths: BTreeSet<_> = index
        .feature_group_for_path("BP/items/wand.json")
        .members
        .into_iter()
        .map(|member| member.path)
        .collect();
    assert!(item_paths.contains("BP/scripts/items/glow.ts"));
    assert!(item_paths.contains("BP/scripts/items/glow_helpers.ts"));
    assert!(item_paths.contains("BP/scripts/items/glow_extra.ts"));
    assert!(!item_paths.contains("BP/scripts/items/type_only.ts"));

    let block_paths: BTreeSet<_> = index
        .feature_group_for_path("BP/blocks/lamp.json")
        .members
        .into_iter()
        .map(|member| member.path)
        .collect();
    assert!(block_paths.contains("BP/scripts/blocks/pulse.ts"));
    assert!(block_paths.contains("BP/scripts/blocks/pulse_lib.ts"));
    assert!(block_paths.contains("BP/scripts/blocks/pulse_perm.ts"));
}

#[test]
fn csr_feature_groups_match_per_seed_bfs() {
    let mut store = LightningStore::default();
    for index in 0..6 {
        let id = format!("demo:entity_{index}");
        let geom = format!("geometry.demo.entity_{index}");
        let texture = format!("RP/textures/entity/entity_{index}.png");
        store.insert(
            format!("BP/entities/entity_{index}.json"),
            entry(
                "entity",
                BTreeMap::from([("identifier", vec![id.as_str()])]),
            ),
        );
        store.insert(
            format!("RP/entity/entity_{index}.json"),
            entry(
                "clientEntity",
                BTreeMap::from([
                    ("identifier", vec![id.as_str()]),
                    ("geometryIdentifier", vec![geom.as_str()]),
                    ("texturePath", vec![texture.as_str()]),
                ]),
            ),
        );
        store.insert(
            format!("RP/models/entity/entity_{index}.json"),
            entry(
                "geometry",
                BTreeMap::from([("identifier", vec![geom.as_str()])]),
            ),
        );
    }
    // Two client entities share an identifier so `shouldFindMultiple: false`
    // must keep the path-ordered first hit.
    store.insert(
        "BP/entities/shared.json".into(),
        entry(
            "entity",
            BTreeMap::from([("identifier", vec!["demo:shared"])]),
        ),
    );
    for path in ["RP/entity/shared_b.json", "RP/entity/shared_a.json"] {
        store.insert(
            path.into(),
            entry(
                "clientEntity",
                BTreeMap::from([("identifier", vec!["demo:shared"])]),
            ),
        );
    }

    let seeds = vec!["entity".to_owned(), "clientEntity".to_owned()];
    let compiled = feature_groups(&store, &seeds);
    let mut claimed = BTreeSet::new();
    let mut scanned = Vec::new();
    for seed_type in &seeds {
        for (path, _) in store.entries_of_type(seed_type) {
            if claimed.contains(path) {
                continue;
            }
            let mut group = feature_group_for_path(&store, path);
            let connections = group.connections.take().expect("single-group connections");
            let expected: BTreeSet<_> = group
                .members
                .iter()
                .flat_map(|member| {
                    connected_files(&store, &member.path)
                        .into_iter()
                        .filter(|to| to != &member.path)
                        .map(|to| (member.path.clone(), to))
                })
                .collect();
            let actual: BTreeSet<_> = connections
                .into_iter()
                .map(|edge| (edge.from, edge.to))
                .collect();
            assert_eq!(actual, expected);
            for member in &mut group.members {
                claimed.insert(member.path.clone());
                member.records = None;
                member.references = None;
                member.owned = None;
            }
            scanned.push(group);
        }
    }
    scanned.sort_by(|a, b| {
        a.seed_identifier
            .cmp(&b.seed_identifier)
            .then(a.seed_path.cmp(&b.seed_path))
    });
    assert_eq!(compiled, scanned);
    assert!(compiled.len() >= 7);
    let shared = compiled
        .iter()
        .find(|group| group.seed_identifier.as_deref() == Some("demo:shared"))
        .expect("shared entity group");
    let client_paths: Vec<_> = shared
        .members
        .iter()
        .filter(|member| member.kind == "clientEntity")
        .map(|member| member.path.as_str())
        .collect();
    assert_eq!(client_paths, ["RP/entity/shared_a.json"]);
}

fn member<'g>(group: &'g FeatureGroup, path: &str) -> &'g FeatureGroupMember {
    group
        .members
        .iter()
        .find(|member| member.path == path)
        .unwrap_or_else(|| panic!("{path} is not a member"))
}

fn record(pointer: &str, key: &str, key_pointer: Option<&str>) -> FeatureGroupRecord {
    FeatureGroupRecord {
        pointer: pointer.into(),
        key: key.into(),
        key_pointer: key_pointer.map(Into::into),
    }
}

fn reference(pointer: &str, value: &str, target: &str) -> FeatureGroupReference {
    FeatureGroupReference {
        pointer: pointer.into(),
        value: value.into(),
        target: target.into(),
    }
}

#[test]
fn shared_files_follow_their_type_and_report_the_records_a_block_uses() {
    let mut store = LightningStore::default();
    let known = BTreeSet::new();
    authored(
        &mut store,
        "block",
        "packs/BP/blocks/ore.json",
        serde_json::json!({"minecraft:block": {
            "description": {"identifier": "demo:ore"},
            "components": {"minecraft:material_instances": {"*": {"texture": "demo_ore"}}}
        }}),
        &known,
    );
    authored(
        &mut store,
        "clientBlock",
        "packs/RP/blocks.json",
        serde_json::json!({
            "format_version": "1.21.40",
            "demo:ore": {"textures": "demo_ore"},
            "demo:other": {"textures": "other"}
        }),
        &known,
    );
    authored(
        &mut store,
        "terrainTexture",
        "packs/RP/textures/terrain_texture.json",
        serde_json::json!({"texture_data": {
            "demo_ore": {"textures": "textures/blocks/ore"},
            "other": {"textures": "textures/blocks/other"}
        }}),
        &known,
    );
    authored(
        &mut store,
        "flipbookTexture",
        "packs/RP/textures/flipbook_textures.json",
        serde_json::json!([
            {"flipbook_texture": "textures/blocks/other", "atlas_tile": "other"},
            {"flipbook_texture": "textures/blocks/ore", "atlas_tile": "demo_ore"}
        ]),
        &known,
    );
    let group = feature_group_for_path(&store, "packs/BP/blocks/ore.json");
    assert!(!group
        .members
        .iter()
        .any(|member| member.path.starts_with("RP/")));
    assert_eq!(
        member(&group, "packs/RP/blocks.json").records,
        Some(vec![record("/demo:ore", "demo:ore", None)])
    );
    assert_eq!(
        member(&group, "packs/RP/textures/terrain_texture.json").records,
        Some(vec![record("/texture_data/demo_ore", "demo_ore", None)])
    );
    assert_eq!(
        member(&group, "packs/RP/textures/flipbook_textures.json").records,
        Some(vec![record("/1", "demo_ore", Some("/1/atlas_tile"))])
    );
    assert_eq!(
        member(&group, "packs/BP/blocks/ore.json").references,
        Some(vec![
            reference(
                "/minecraft:block/components/minecraft:material_instances/*/texture",
                "demo_ore",
                "packs/RP/textures/flipbook_textures.json"
            ),
            reference(
                "/minecraft:block/components/minecraft:material_instances/*/texture",
                "demo_ore",
                "packs/RP/textures/terrain_texture.json"
            ),
            reference(
                "/minecraft:block/description/identifier",
                "demo:ore",
                "packs/RP/blocks.json"
            ),
        ])
    );
    let duplicate = group.duplicate.expect("blocks can be duplicated");
    assert_eq!(duplicate.owns, ["block", "recipe"]);
    assert_eq!(
        duplicate.name_key.as_deref(),
        Some("tile.{identifier}.name")
    );
}

#[test]
fn item_icons_name_one_item_texture_record() {
    let mut store = LightningStore::default();
    let known = BTreeSet::new();
    authored(
        &mut store,
        "item",
        "BP/items/sword.json",
        serde_json::json!({"minecraft:item": {
            "description": {"identifier": "demo:sword"},
            "components": {"minecraft:icon": {"textures": {"default": "demo_sword"}}}
        }}),
        &known,
    );
    authored(
        &mut store,
        "itemTexture",
        "RP/textures/item_texture.json",
        serde_json::json!({"texture_data": {
            "demo_sword": {"textures": "textures/items/sword"},
            "apple": {"textures": "textures/items/apple"}
        }}),
        &known,
    );
    let group = feature_group_for_path(&store, "BP/items/sword.json");
    assert_eq!(
        member(&group, "RP/textures/item_texture.json").records,
        Some(vec![record("/texture_data/demo_sword", "demo_sword", None)])
    );
    assert_eq!(
        member(&group, "BP/items/sword.json").references,
        Some(vec![reference(
            "/minecraft:item/components/minecraft:icon/textures/default",
            "demo_sword",
            "RP/textures/item_texture.json"
        )])
    );
}

#[test]
fn entity_sound_records_chain_into_sound_definitions() {
    let mut store = LightningStore::default();
    let known = BTreeSet::from(["RP/sounds/mob/pig/say1.ogg".into()]);
    authored(
        &mut store,
        "entity",
        "BP/entities/pig.json",
        serde_json::json!({"minecraft:entity": {"description": {"identifier": "demo:pig"}}}),
        &known,
    );
    authored(
        &mut store,
        "clientSound",
        "RP/sounds.json",
        serde_json::json!({"entity_sounds": {"entities": {
            "demo:pig": {"events": {"ambient": "mob.pig.say", "step": {"sound": "step.mud"}}},
            "demo:cow": {"events": {"ambient": "mob.cow.say"}}
        }}}),
        &known,
    );
    authored(
        &mut store,
        "soundDefinition",
        "RP/sounds/sound_definitions.json",
        serde_json::json!({"sound_definitions": {
            "mob.pig.say": {"sounds": ["sounds/mob/pig/say1"]},
            "mob.cow.say": {"sounds": ["sounds/mob/cow/say1"]}
        }}),
        &known,
    );
    store.resolve_texture_paths(&PackRoots::default(), &known);
    check_single_file_reports(&store);
    let group = feature_group_for_path(&store, "BP/entities/pig.json");
    assert_eq!(
        member(&group, "RP/sounds.json").records,
        Some(vec![record(
            "/entity_sounds/entities/demo:pig",
            "demo:pig",
            None
        )])
    );
    assert_eq!(
        member(&group, "RP/sounds/sound_definitions.json").records,
        Some(vec![record(
            "/sound_definitions/mob.pig.say",
            "mob.pig.say",
            None
        )])
    );
    assert_eq!(
        member(&group, "RP/sounds.json").references,
        Some(vec![reference(
            "/entity_sounds/entities/demo:pig/events/ambient",
            "mob.pig.say",
            "RP/sounds/sound_definitions.json"
        )])
    );
}

#[test]
fn duplicates_own_the_recipes_that_produce_the_feature() {
    let mut store = LightningStore::default();
    let known = BTreeSet::new();
    authored(
        &mut store,
        "item",
        "BP/items/sword.json",
        serde_json::json!({"minecraft:item": {"description": {"identifier": "demo:sword"}}}),
        &known,
    );
    authored(
        &mut store,
        "recipe",
        "BP/recipes/sword.json",
        serde_json::json!({"minecraft:recipe_shaped": {
            "description": {"identifier": "demo:sword"},
            "pattern": ["#"],
            "key": {"#": {"item": "minecraft:stick"}},
            "result": {"item": "demo:sword"}
        }}),
        &known,
    );
    authored(
        &mut store,
        "recipe",
        "BP/recipes/melt.json",
        serde_json::json!({"minecraft:recipe_shapeless": {
            "description": {"identifier": "demo:melt"},
            "ingredients": [{"item": "demo:sword"}],
            "result": {"item": "minecraft:iron_ingot"}
        }}),
        &known,
    );
    let group = feature_group_for_path(&store, "BP/items/sword.json");
    assert_eq!(member(&group, "BP/items/sword.json").owned, Some(true));
    assert_eq!(member(&group, "BP/recipes/sword.json").owned, Some(true));
    assert_eq!(member(&group, "BP/recipes/melt.json").owned, Some(false));
    assert!(group
        .duplicate
        .is_some_and(|rule| rule.owns.contains(&"recipe".to_owned())));
}

#[test]
fn biome_duplicates_own_their_client_biome() {
    let mut store = LightningStore::default();
    let known = BTreeSet::new();
    authored(
        &mut store,
        "biome",
        "BP/biomes/mire.json",
        serde_json::json!({"minecraft:biome": {"description": {"identifier": "demo:mire"}}}),
        &known,
    );
    authored(
        &mut store,
        "clientBiome",
        "RP/biomes/mire.client_biome.json",
        serde_json::json!({"minecraft:client_biome": {"description": {"identifier": "demo:mire"}}}),
        &known,
    );
    let group = feature_group_for_path(&store, "BP/biomes/mire.json");
    assert_eq!(member(&group, "BP/biomes/mire.json").owned, Some(true));
    assert_eq!(
        member(&group, "RP/biomes/mire.client_biome.json").owned,
        Some(true)
    );
    let duplicate = group.duplicate.expect("biomes can be duplicated");
    assert_eq!(duplicate.label, "Biome");
    assert_eq!(duplicate.name_key, None);
}
#[cfg(test)]
fn path_matches_scope(path: &str, scope: &str) -> bool {
    path == scope
        || path
            .strip_prefix(scope)
            .is_some_and(|tail| tail.starts_with('/'))
}
