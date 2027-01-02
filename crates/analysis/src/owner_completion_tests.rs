//! Completion of names that belong to one entity: which names an animation or
//! controller, or an event sent to another entity, is offered.

use crate::Analysis;

const ROOT: &str = "file:///owners";

/// The names `source` is offered at `|`, open at `path` beside `files`, with
/// what says where each comes from.
fn offered(files: &[(&str, &str)], path: &str, source: &str) -> Vec<(String, String)> {
    let offset = source.find('|').unwrap();
    let source = source.replacen('|', "", 1);
    let mut analysis = Analysis::try_new().unwrap();
    analysis
        .install_project(crate::tests::test_snapshot(ROOT, files))
        .unwrap();
    let uri = format!("{ROOT}/{path}");
    analysis.open_document(uri.clone(), "json".into(), 1, source.clone(), false);
    let position = salp_text::LineIndex::new(&source).position(&source, offset);
    let (items, _) = analysis
        .completion_items_at(&uri, position, None, false)
        .unwrap();
    items
        .into_iter()
        .map(|item| (item.label, item.detail.unwrap_or_default()))
        .collect()
}

fn names(files: &[(&str, &str)], path: &str, source: &str) -> Vec<String> {
    offered(files, path, source)
        .into_iter()
        .map(|(name, _)| name)
        .collect()
}

/// A client entity whose `short` animation, particle and sound go with the
/// controller `runs`.
fn client(name: &str, short: &str, runs: &str) -> String {
    format!(
        r#"{{"format_version":"1.10.0","minecraft:client_entity":{{"description":{{"identifier":"demo:{name}","animations":{{"{short}":"animation.{name}","control":"{runs}"}},"particle_effects":{{"{short}_dust":"demo:dust"}},"sound_effects":{{"{short}_noise":"demo.noise"}},"geometry":{{"default":"geometry.{name}"}}}}}}}}"#
    )
}

pub(super) fn geometry(name: &str, locator: &str) -> String {
    format!(
        r#"{{"format_version":"1.21.0","minecraft:geometry":[{{"description":{{"identifier":"geometry.{name}"}},"bones":[{{"name":"body","locators":{{"{locator}":[0,0,0]}}}}]}}]}}"#
    )
}

pub(super) const SHARED: &str = "controller.animation.shared";
const CONTROLLER: &str = "RP/animation_controllers/shared.json";

pub(super) fn controller(state: &str) -> String {
    format!(
        r#"{{"format_version":"1.10.0","animation_controllers":{{"{SHARED}":{{"states":{{"default":{{{state}}}}}}}}}}}"#
    )
}

#[test]
fn controllers_offer_the_names_of_the_entities_that_run_them() {
    let (goblin, dragon) = (
        client("goblin", "stomp", SHARED),
        client("dragon", "fly", "controller.animation.other"),
    );
    let (goblin_model, dragon_model) = (geometry("goblin", "hand"), geometry("dragon", "wing"));
    let files = [
        ("RP/entity/goblin.json", goblin.as_str()),
        ("RP/entity/dragon.json", dragon.as_str()),
        ("RP/models/entity/goblin.geo.json", goblin_model.as_str()),
        ("RP/models/entity/dragon.geo.json", dragon_model.as_str()),
    ];
    let state = |files: &[(&str, &str)], state: &str| names(files, CONTROLLER, &controller(state));
    assert_eq!(state(&files, r#""animations":["|"]"#), ["control", "stomp"]);
    // As the key of a condition too, without those the object has.
    assert_eq!(
        state(&files, r#""animations":[{"|"}]"#),
        ["control", "stomp"]
    );
    assert_eq!(
        state(&files, r#""animations":[{"stomp":"query.is_moving","|"}]"#),
        ["control"]
    );
    assert_eq!(
        state(&files, r#""transitions":[{"|":"query.is_moving"}]"#),
        ["default"]
    );
    assert_eq!(
        state(&files, r#""particle_effects":[{"effect":"|"}]"#),
        ["stomp_dust"]
    );
    assert_eq!(
        state(
            &files,
            r#""particle_effects":[{"effect":"","locator":"|"}]"#
        ),
        ["hand"]
    );
    // Beside the sound events of `sounds.json`, which fit everywhere.
    let sounds = state(&files, r#""sound_effects":[{"effect":"_noise|"}]"#);
    assert!(sounds.contains(&"stomp_noise".into()), "{sounds:?}");
    assert!(!sounds.contains(&"fly_noise".into()), "{sounds:?}");

    // Both entities that run it.
    let ogre = client("ogre", "smash", SHARED);
    let mut shared = files.to_vec();
    shared.push(("RP/entity/ogre.json", &ogre));
    assert_eq!(
        offered(&shared, CONTROLLER, &controller(r#""animations":["s|"]"#)),
        [
            (
                "smash",
                "Client · RP/entity/ogre.json · missing from demo:goblin"
            ),
            (
                "stomp",
                "Client · RP/entity/goblin.json · missing from demo:ogre"
            )
        ]
        .map(|(name, detail)| (name.to_owned(), detail.to_owned()))
    );
    assert_eq!(
        offered(
            &shared,
            CONTROLLER,
            &controller(r#""animations":[{"sma|":"query.is_moving"}]"#)
        ),
        [(
            "smash".to_owned(),
            "Client · RP/entity/ogre.json · missing from demo:goblin".to_owned()
        )]
    );
    // A locator of its own does for an entity whose geometry has none.
    let ogre_model = geometry("ogre", "foot");
    let detail = |ogre: &str| {
        let mut files = files.to_vec();
        files.push(("RP/entity/ogre.json", ogre));
        files.push(("RP/models/entity/ogre.geo.json", &ogre_model));
        let state = controller(r#""particle_effects":[{"effect":"","locator":"hand|"}]"#);
        let found = offered(&files, CONTROLLER, &state);
        found.into_iter().next().unwrap().1
    };
    let lacking = detail(&ogre);
    assert!(lacking.ends_with(" · missing from demo:ogre"), "{lacking}");
    let own = detail(&ogre.replace(
        r#""geometry":"#,
        r#""locators":{"hand":{"body":[0,0,0]}},"geometry":"#,
    ));
    assert!(!own.contains("missing"), "{own}");
    // Any entity's while nothing runs it.
    let unused = state(&files[1..], r#""animations":["|"]"#);
    assert!(unused.contains(&"fly".into()), "{unused:?}");
}

#[test]
fn server_controllers_offer_the_names_of_the_entities_that_run_them() {
    let entity = |name: &str, short: &str, runs: &str| {
        format!(
            r#"{{"format_version":"1.21.0","minecraft:entity":{{"description":{{"identifier":"demo:{name}","animations":{{"{short}":"animation.{name}","control":"{runs}"}}}},"components":{{}},"events":{{"demo:{short}":{{}}}}}}}}"#
        )
    };
    let goblin = entity("goblin", "stomp", SHARED);
    let dragon = entity("dragon", "fly", "controller.animation.other");
    let files = [
        ("BP/entities/goblin.json", goblin.as_str()),
        ("BP/entities/dragon.json", dragon.as_str()),
    ];
    let source = controller(r#""animations":["|"]"#);
    assert_eq!(
        names(&files, "BP/animation_controllers/shared.json", &source),
        ["control", "stomp"]
    );
    let source = controller(r#""on_entry":["@s |"]"#);
    assert_eq!(
        names(&files, "BP/animation_controllers/shared.json", &source),
        ["@s demo:stomp"]
    );
    let source = controller(r#""animations":[{"|":"query.is_moving"}]"#);
    assert_eq!(
        names(&files, "BP/animation_controllers/shared.json", &source),
        ["control", "stomp"]
    );
}

#[test]
fn events_and_component_groups_are_those_of_the_entity_they_are_for() {
    let entity = |name: &str, has: &str| {
        format!(
            r#"{{"format_version":"1.21.0","minecraft:entity":{{"description":{{"identifier":"demo:{name}"}},"component_groups":{{"demo:{has}_group":{{}}}},"events":{{"demo:{has}":{{}}}}}}}}"#
        )
    };
    let (goblin, dragon) = (entity("goblin", "stomp"), entity("dragon", "fly"));
    let files = [
        ("BP/entities/goblin.json", goblin.as_str()),
        ("BP/entities/dragon.json", dragon.as_str()),
    ];
    let component = |component: &str| {
        let source = format!(
            r#"{{"format_version":"1.21.0","minecraft:entity":{{"description":{{"identifier":"demo:egg"}},"components":{{{component}}}}}}}"#
        );
        names(&files, "BP/entities/egg.json", &source)
    };
    assert_eq!(
        component(r#""minecraft:addrider":{"entity_type":"demo:goblin","spawn_event":"demo:|"}"#),
        ["demo:stomp"]
    );
    assert_eq!(
        component(
            r#""minecraft:transformation":{"into":"demo:goblin","add":{"component_groups":["demo:|"]}}"#
        ),
        ["demo:stomp_group"]
    );
    // Any entity's while the entity isn't known.
    let unknown =
        component(r#""minecraft:addrider":{"entity_type":"demo:unknown","spawn_event":"demo:|"}"#);
    assert_eq!(unknown, ["demo:fly", "demo:stomp"]);
}

#[test]
fn a_spawn_rules_event_is_one_of_the_entity_it_spawns() {
    let entity = |name: &str, event: &str| {
        format!(
            r#"{{"format_version":"1.21.0","minecraft:entity":{{"description":{{"identifier":"demo:{name}"}},"components":{{}},"events":{{"{event}":{{}}}}}}}}"#
        )
    };
    let (pig, cow) = (entity("pig", "demo:grow"), entity("cow", "demo:moo"));
    let offered = |condition: &str| {
        let rule = format!(
            r#"{{"format_version":"1.8.0","minecraft:spawn_rules":{{"description":{{"identifier":"demo:pig"}},"conditions":[{{{condition}}}]}}}}"#
        );
        names(
            &[
                ("BP/entities/pig.json", &pig),
                ("BP/entities/cow.json", &cow),
            ],
            "BP/spawn_rules/pig.json",
            &rule,
        )
    };
    for condition in [
        r#""minecraft:spawn_event":{"event":"|"}"#,
        r#""minecraft:herd":{"event":"|"}"#,
        r#""minecraft:herd":[{"initial_event":"|"}]"#,
    ] {
        assert_eq!(offered(condition), ["demo:grow"], "{condition}");
    }
    // The herd may be of the other entity.
    let permuted = offered(
        r#""minecraft:permute_type":[{"weight":1,"entity_type":"demo:cow"}],"minecraft:herd":{"event":"|"}"#,
    );
    assert!(["demo:grow", "demo:moo"]
        .iter()
        .all(|event| permuted.iter().any(|name| name == event)));
}

/// Example of adding a controller file type with owner-scoped names.
/// The pack selects the definition even when both controllers share an ID.
#[test]
fn server_animation_reference_from_classification_through_rename() {
    let owner = "BP/entities/pig.json";
    let path = "BP/animation_controllers/shared.json";
    let entity = |name: &str, id: &str| {
        format!(
            r#"{{"format_version":"1.21.0","minecraft:entity":{{"description":{{"identifier":"demo:{name}","animations":{{"walk":"animation.{name}","control":"{id}"}}}},"components":{{}}}}}}"#
        )
    };
    let pig = entity("pig", SHARED);
    let cow = entity("cow", "controller.animation.other");
    let other_pack = client("pig", "walk", SHARED);
    let source = controller(r#""animations":["walk",{"walk":"query.is_moving"}]"#);
    let files = [
        (owner, pig.as_str()),
        ("BP/entities/cow.json", cow.as_str()),
        ("RP/entity/pig.json", other_pack.as_str()),
        (CONTROLLER, &source),
        (path, &source),
    ];
    let mut analysis = Analysis::try_new().unwrap();
    analysis
        .install_project(crate::tests::test_snapshot(ROOT, &files))
        .unwrap();
    let uri = format!("{ROOT}/{path}");
    analysis.open_document(uri.clone(), "json".into(), 1, source.clone(), false);
    let index = analysis.project_index().unwrap();
    assert_eq!(index.file_type(path), Some("animationController"));
    assert_eq!(
        index.file_type(CONTROLLER),
        Some("clientAnimationController")
    );
    let at = source.find("walk").unwrap() as u32 + 2;
    let (items, _) = analysis
        .completion_items_at(&uri, lsp_types::Position::new(0, at), None, false)
        .unwrap();
    assert!(items.iter().any(|item| item.label == "walk"));
    let params =
        serde_json::json!({"textDocument":{"uri":uri},"position":{"line":0,"character":at}});
    let Some(lsp_types::GotoDefinitionResponse::Array(defs)) =
        analysis.definition(serde_json::from_value(params).unwrap())
    else {
        panic!("missing definition")
    };
    assert_eq!(defs.len(), 1, "{defs:?}");
    assert_eq!(defs[0].uri.as_str(), format!("{ROOT}/{owner}"));
    assert_eq!(
        defs[0].range.start.character,
        pig.find("walk").unwrap() as u32
    );
    let plan = analysis
        .semantic_rename_plan(&uri, (0, at), "stroll")
        .unwrap();
    assert_eq!(plan.changes.len(), 2);
    for (file, before) in [(owner, pig), (path, source)] {
        let changed = plan.changes.iter().find(|edit| edit.path == file).unwrap();
        assert_eq!(changed.source, before.replace("walk", "stroll"));
    }
}
