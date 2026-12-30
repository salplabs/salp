use super::*;
use crate::index_queries::{
    self as bridge, IndexDatabase, IndexWorkspace, IndexWorkspaceInputs, SourceFile,
};

fn project() -> ProjectIndexSession {
    let mut session = ProjectIndexSession::new(BedrockProjectSettings {
        namespace: Some("demo".into()),
        ..Default::default()
    });
    session.set_pack_roots(PackRoots {
        behavior_pack: Some("BP".into()),
        resource_pack: Some("RP".into()),
        ..Default::default()
    });
    session
}

const BLOCK: &str = "BP/blocks/lamp.json";
const ATLAS: &str = "RP/textures/terrain_texture.json";
const POINTER: &str = "/minecraft:block/components/minecraft:material_instances/*/texture";

fn compare(session: &ProjectIndexSession) {
    // A database that never held anything else is the oracle, including for
    // projections that BedrockProjectIndex equality deliberately skips.
    let mut db = IndexDatabase::new().with_editor_tokens();
    let roots = &session.roots;
    let files = session
        .files()
        .into_iter()
        .map(|file| SourceFile::new(&mut db, file.path, file.source, false))
        .collect();
    let workspace = IndexWorkspace::new(
        &mut db,
        IndexWorkspaceInputs {
            namespace: session.settings.namespace.clone(),
            behavior_pack: roots.behavior_pack.clone(),
            resource_pack: roots.resource_pack.clone(),
            files,
            ..Default::default()
        },
    );
    let expected = &bridge::index_snapshot(&db, workspace).index;
    assert_eq!(session.index(), expected.as_ref());
    assert_eq!(
        session.declarations_fingerprint(),
        expected.declarations_fingerprint()
    );
    assert_eq!(session.has_scripts(), expected.has_scripts());
    assert_eq!(
        session.entity_event_use("demo:wake"),
        expected.entity_event_use("demo:wake")
    );
    assert_eq!(
        session.transformation_adds_group("demo:cow", "g1"),
        expected.transformation_adds_group("demo:cow", "g1")
    );
    assert_eq!(
        session.pack_layer(),
        bridge::pack_layer(&db, workspace).layer
    );
    assert_eq!(
        session.feature_groups(),
        bridge::pack_feature_groups(&db, workspace).groups
    );
    assert_eq!(
        session.definition_paths_for(BLOCK, POINTER),
        bridge::definition_targets(&db, workspace, BLOCK, POINTER).targets
    );
}

#[test]
fn edits_and_replaced_outputs_match_the_database() {
    let mut session = project();
    let block = r#"{"minecraft:block":{"description":{"identifier":"demo:lamp"},"components":{"minecraft:material_instances":{"*":{"texture":"glow"}}}}}"#;
    let atlas = r#"{"texture_data":{"glow":{"textures":"textures/blocks/gold"}}}"#;
    let png = "RP/textures/blocks/gold.png";
    let entity = r#"{"minecraft:entity":{"description":{"identifier":"demo:bee"}}}"#;
    let lang = "RP/texts/en_US.lang";
    let script = "BP/scripts/main.ts";
    compare(&session);
    for (path, text) in [
        (BLOCK, Some(block)),
        (ATLAS, Some(atlas)),
        (png, Some("")),
        ("RP/textures/blocks/gold.texture_set.json", Some("{}")),
        ("BP/entities/bee.json", Some(entity)),
        (
            "BP/functions/spawn.mcfunction",
            Some("event entity @s demo:wake"),
        ),
        (lang, Some("demo.quest.text=Fly\ntile.demo:lamp.name=Light")),
        (
            script,
            Some("blockComponentRegistry.registerCustomComponent('demo:light', {});"),
        ),
        ("RP/texts/languages.json", Some("[\"en_US\"]")),
        (script, Some("const x = 'demo.quest.text'")),
        ("RP/texts/languages.json", Some("[\"demo.quest.text\"]")),
        (script, None),
        ("RP/texts/languages.json", Some("[\"de_DE\"]")),
        (lang, Some("demo.quest.text=Swim")),
        (BLOCK, Some("{broken")),
        (BLOCK, Some(block)),
        (ATLAS, Some("{}")),
        (ATLAS, Some(atlas)),
        (png, None),
        (png, Some("")),
        (
            "BP/entities/bee.json",
            Some("{\"@import\":\"./part.json\"}"),
        ),
        ("BP/entities/bee.json", Some(entity)),
        ("BP/entities/bee.json", None),
        ("BP/entities/renamed.json", Some(entity)),
        (lang, None),
        (ATLAS, None),
        (BLOCK, None),
    ] {
        session.apply_file_change(path, text.map(Revision::from));
        compare(&session);
    }
    session.set_pack_roots(Default::default());
    compare(&session);
    let wire = serde_json::to_string(&session).unwrap();
    let restored: ProjectIndexSession = serde_json::from_str(&wire).unwrap();
    assert_eq!(restored.files(), session.files());
    assert_eq!(restored.index(), session.index());
}

#[test]
fn held_views_are_immutable_and_deleted_sources_are_released() {
    let mut session = project();
    let path = "BP/entities/one.json";
    let first = r#"{"minecraft:entity":{"description":{"identifier":"demo:first"}}}"#;
    let original = Revision::from(first);
    session.apply_file_change(path, Some(original.clone()));
    session.apply_file_change(BLOCK, Some("{}".into()));
    let old = session.index().clone();
    let old_layer = session.pack_layer();
    let parsed = session.parsed_json(path).unwrap().0;
    assert!(parsed.revision().same(&original));
    assert!(Arc::ptr_eq(
        &parsed,
        session.files[path].json()
    ));
    let released = Arc::downgrade(&parsed);
    drop(parsed);
    let block = session.parsed_json(BLOCK).unwrap().0;
    let revision = first.replace("first", "later");
    session.apply_file_change(path, Some(revision.into()));
    assert!(released.upgrade().is_none());
    assert_ne!(session.index(), &old);
    assert!(std::ptr::eq(
        old_layer.store().get(BLOCK).unwrap(),
        session.pack_layer().store().get(BLOCK).unwrap()
    ));
    assert!(Arc::ptr_eq(&block, &session.parsed_json(BLOCK).unwrap().0));
    for n in 0..96 {
        let path = format!("BP/entities/folder{n}/file.json");
        let text: Arc<str> = first.into();
        let held = Arc::downgrade(&text);
        session.apply_file_change(&path, Some(text.into()));
        session.index();
        session.apply_file_change(&path, None);
        assert!(held.upgrade().is_none());
    }
    session.apply_file_change(path, None);
    assert!(old.contains_file(path));
    assert!(!session.contains_file(path));
    assert_eq!(session.files.len(), 1);
    compare(&session);
}

#[test]
fn a_reader_of_an_old_build_output_cannot_publish_its_rows() {
    let mut db = IndexDatabase::new();
    let path = "BP/entities/generated.json";
    let authored = SourceFile::new(&mut db, path.into(), "{}".into(), false);
    let output = SourceFile::new(
        &mut db,
        path.into(),
        r#"{"minecraft:entity":{"description":{"identifier":"demo:generated","properties":{"demo:old":{"type":"bool","default":false}}}}}"#.into(),
        false,
    );
    let workspace = IndexWorkspace::new(
        &mut db,
        IndexWorkspaceInputs {
            namespace: Some("demo".into()),
            behavior_pack: Some("BP".into()),
            resource_pack: Some("RP".into()),
            files: vec![output],
            built_outputs: vec![output],
            ..Default::default()
        },
    );
    let index = |db: &IndexDatabase| Arc::clone(&bridge::index_snapshot(db, workspace).index);
    let declares = |index: &BedrockProjectIndex| index.declares_entity_property("demo:old");
    let first = index(&db);
    let mut session = project();
    session.apply_file_change(path, Some(output.revision(&db).clone()));
    assert_eq!(session.index().lightning, first.lightning);
    assert_eq!(declares(&first), crate::Lookup::Found);

    // The output is stale: its names count, its rows do not.
    workspace.set_files(&mut db, vec![authored]);
    let reader = db.clone();
    session.apply_file_change(path, Some(authored.revision(&db).clone()));
    let stale = index(&db);
    assert_eq!(session.index().lightning, stale.lightning);
    assert_eq!(declares(&stale), crate::Lookup::Found);

    // The reader derives the stale output after the next one is written.
    output.set_revision(
        &mut db,
        r#"{"minecraft:entity":{"description":{"identifier":"demo:replacement"}}}"#.into(),
    );
    let late = reader.clone();
    assert!(Arc::ptr_eq(&stale, &index(&reader)));
    workspace.set_files(&mut db, vec![output]);
    assert_eq!(declares(&index(&late)), crate::Lookup::Found);
    session.apply_file_change(path, Some(output.revision(&db).clone()));
    let fresh = index(&db);
    assert_eq!(session.index().lightning, fresh.lightning);
    assert_ne!(declares(&fresh), crate::Lookup::Found);
    assert_eq!(declares(&first), crate::Lookup::Found);
}

/// Paths with texts whose edits affect each other.
pub(crate) fn edit_pool() -> Vec<(&'static str, Vec<String>)> {
    let block = |id: &str, tex: &str| {
        format!(
            r#"{{"minecraft:block":{{"description":{{"identifier":"{id}"}},"components":{{"minecraft:material_instances":{{"*":{{"texture":"{tex}"}}}}}}}}}}"#
        )
    };
    let entity = |id: &str, extra: &str| {
        format!(r#"{{"minecraft:entity":{{"description":{{"identifier":"{id}"}}{extra}}}}}"#)
    };
    let client = |tex: &str| {
        format!(
            r#"{{"minecraft:client_entity":{{"description":{{"identifier":"demo:bee","textures":{{"default":"{tex}"}},"geometry":{{"default":"geometry.bee"}}}}}}}}"#
        )
    };
    let att = |tex: &str| {
        format!(
            r#"{{"minecraft:attachable":{{"description":{{"identifier":"demo:hat","textures":{{"default":"{tex}"}}}}}}}}"#
        )
    };
    let item = |tex: &str| {
        format!(
            r#"{{"minecraft:item":{{"description":{{"identifier":"demo:hat"}},"components":{{"minecraft:icon":"{tex}"}}}}}}"#
        )
    };
    let atlas = |k: &str, t: &str| format!(r#"{{"texture_data":{{"{k}":{{"textures":"{t}"}}}}}}"#);
    let s = |x: &str| x.to_owned();
    vec![
        (BLOCK, vec![block("demo:lamp", "glow"), block("demo:lamp", "other"), block("demo:lamp2", "glow"), s(""), s("{broken"), s("{broken2"), s("{}")]),
        ("BP/blocks/two.json", vec![block("demo:two", "glow"), s("")]),
        (ATLAS, vec![atlas("glow", "textures/blocks/gold"), atlas("other", "textures/blocks/gold"), atlas("glow", "textures/blocks/readme.txt"), atlas("glow", "RP/textures/blocks/data.json"), s("{}"), s(""), s("{bad"), s("{bad2")]),
        ("RP/subpacks/a/textures/terrain_texture.json", vec![atlas("glow", "textures/blocks/iron")]),
        ("RP/textures/item_texture.json", vec![atlas("hat", "textures/items/hat"), atlas("hat", "textures/items/data.json"), s("{}")]),
        ("RP/textures/flipbook_textures.json", vec![s(r#"[{"flipbook_texture":"textures/blocks/gold","atlas_tile":"glow"}]"#), s("[]")]),
        ("RP/blocks.json", vec![s(r#"{"demo:lamp":{"textures":"glow","sound":"stone"}}"#), s("{}"), s("{bad"), s("")]),
        ("RP/textures/blocks/gold.png", vec![s(""), s("x")]),
        ("RP/textures/blocks/gold.TGA", vec![s("")]),
        ("RP/textures/blocks/gold.tga", vec![s("")]),
        ("RP/textures/blocks/iron.png", vec![s("")]),
        ("RP/textures/blocks/readme.txt", vec![s("hi")]),
        ("RP/textures/blocks/data.json", vec![s("{}")]),
        ("RP/textures/blocks/gold", vec![s("")]),
        ("RP/textures/blocks/data.json.png", vec![s("")]),
        ("RP/textures/items/data.json", vec![s("{}")]),
        ("RP/textures/items/hat.jpg", vec![s("")]),
        ("RP/textures/blocks/gold.texture_set.json", vec![s("{}"), s(r#"{"minecraft:texture_set":{"color":"gold"}}"#)]),
        ("RP/textures/items/hat.texture_set.json", vec![s("{}")]),
        ("RP/entity/bee.json", vec![client("textures/items/hat"), client("textures/blocks/data.json"), client("RP/textures/blocks/data.json"), client("glow"), s("")]),
        ("RP/attachables/hat.json", vec![att("textures/items/hat"), att("RP/textures/items/data.json")]),
        ("BP/items/hat.json", vec![item("hat"), item("nope"), entity("demo:odd", ""), s("{x")]),
        ("RP/models/entity/bee.geo.json", vec![s(r#"{"format_version":"1.12.0","minecraft:geometry":[{"description":{"identifier":"geometry.bee"}}]}"#), s("{bad"), s("")]),
        ("BP/entities/bee.json", vec![entity("demo:bee", ""), entity("demo:bee", r#","@import":"./x.json""#), s(r#"{"@import":"./x.json"}"#),
            entity("demo:bee", r#","component_groups":{"g":{"minecraft:transformation":{"into":"demo:cow<demo:wake>","add":{"component_groups":["g1"]}}}},"events":{"demo:wake":{"queue_command":{"command":"function demo/start"}}}"#), s("")]),
        ("BP/functions/demo/start.mcfunction", vec![s("event entity @s demo:wake\nplaysound demo.ping @a"), s("say hi"), s("")]),
        ("RP/sounds/sound_definitions.json", vec![s(r#"{"sound_definitions":{"demo.ping":{"sounds":["sounds/ping",{"name":"sounds/pong"}]}}}"#), s("{}")]),
        ("RP/sounds/ping.ogg", vec![s("")]),
        ("RP/sounds/pong.wav", vec![s("")]),
        ("RP/texts/en_US.lang", vec![s("demo.quest.text=Fly\ntile.demo:lamp.name=L\nentity.demo:bee.name=B\nitem.demo:hat=H\n"), s("demo.quest.text=Fly2\n"), s("## none"), s("")]),
        ("RP/texts/de_DE.lang", vec![s("demo.other.a=x"), s("")]),
        ("RP/texts/languages.json", vec![s(r#"["en_US"]"#), s(r#"["demo.quest.text"]"#), s("")]),
        ("BP/scripts/main.ts", vec![s("const x='demo.quest.' + y; blockComponentRegistry.registerCustomComponent('demo:light', {});"), s("itemComponentRegistry.registerCustomComponent('demo:it', {}); // demo.other.a"), s("")]),
        ("tools/x.js", vec![s("'demo.quest.text'")]),
        ("BP/loot_tables/a.json", vec![s(r#"{"pools":[{"entries":[{"type":"item","name":"demo:hat"}]}]}"#)]),
        ("RP/ui/hud.json", vec![s(r#"{"a":{"texture":"textures/blocks/gold","text":"demo.quest.text"}}"#), s("{}")]),
        ("RP/particles/p.json", vec![s(r#"{"particle_effect":{"description":{"identifier":"demo:p","basic_render_parameters":{"material":"x","texture":"textures/blocks/gold"}}}}"#), s(r#"{"particle_effect":{"description":{"identifier":"demo:p","basic_render_parameters":{"material":"x","texture":"textures/blocks/data.json"}}}}"#)]),
    ]
}

#[test]
fn random_edits_match_the_database() {
    let pool = edit_pool();
    for seed in 1u64..=4 {
        let mut x = seed.wrapping_mul(0x9E37_79B9_7F4A_7C15) | 1;
        let mut random = |n: usize| {
            x ^= x << 13;
            x ^= x >> 7;
            x ^= x << 17;
            (x >> 20) as usize % n
        };
        let mut session = project();
        for step in 0..60 {
            if random(25) == 0 {
                let mut roots = project().roots;
                match random(3) {
                    0 => roots.behavior_pack = None,
                    1 => roots.resource_pack = None,
                    _ => {}
                }
                session.set_pack_roots(roots);
            } else {
                let (path, texts) = &pool[random(pool.len())];
                let text = (random(4) != 0).then(|| texts[random(texts.len())].clone());
                eprintln!("seed {seed} step {step}: {path} {text:?}");
                session.apply_file_change(*path, text.map(Revision::from));
            }
            // Some edits land before anything reads the previous one.
            if random(3) != 0 {
                compare(&session);
            }
        }
    }
}

#[test]
fn image_rules_ignore_other_files_of_the_exact_name() {
    let mut session = project();
    let particle = "RP/particles/p.json";
    session.apply_file_change(particle, Some(r#"{"particle_effect":{"description":{"identifier":"demo:p","basic_render_parameters":{"material":"x","texture":"textures/blocks/data.json"}}}}"#.into()));
    session.apply_file_change("RP/textures/blocks/data.json.png", Some("".into()));
    for text in [Some("{}"), None] {
        session.apply_file_change("RP/textures/blocks/data.json", text.map(Revision::from));
        let entry = session.index().lightning.get(particle).unwrap();
        assert_eq!(
            entry.data("texturePath").unwrap().to_vec(),
            ["RP/textures/blocks/data.json.png"]
        );
        compare(&session);
    }
}

#[test]
fn words_are_released_with_the_last_authored_key() {
    let mut session = project();
    let lang = "RP/texts/en_US.lang";
    session.apply_file_change("RP/ui/hud.json", Some(r#"{"a":"demo.quest.used"}"#.into()));
    for text in [Some("## none"), None] {
        session.apply_file_change(lang, Some("demo.quest.used=A\ndemo.quest.free=B".into()));
        compare(&session);
        assert!(session.facts().words.get().is_some());
        session.apply_file_change(lang, text.map(Revision::from));
        compare(&session);
        assert!(session.facts().words.get().is_none());
    }
}
