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
    let mut db = IndexDatabase::new();
    let roots = &session.roots;
    let files = session
        .files()
        .into_iter()
        .map(|file| SourceFile::new(db.write(), file.path, file.source, false))
        .collect();
    let workspace = IndexWorkspace::new(
        db.write(),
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
    assert!(Arc::ptr_eq(&parsed, session.files[path].json()));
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
    let authored = SourceFile::new(db.write(), path.into(), "{}".into(), false);
    let output = SourceFile::new(
        db.write(),
        path.into(),
        r#"{"minecraft:entity":{"description":{"identifier":"demo:generated","properties":{"demo:old":{"type":"bool","default":false}}}}}"#.into(),
        false,
    );
    let workspace = IndexWorkspace::new(
        db.write(),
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
    workspace.set_files(db.write(), vec![authored]);
    let reader = db.clone();
    session.apply_file_change(path, Some(authored.revision(&db).clone()));
    let stale = index(&db);
    assert_eq!(session.index().lightning, stale.lightning);
    assert_eq!(declares(&stale), crate::Lookup::Found);

    // The reader derives the stale output after the next one is written.
    output.set_revision(
        db.write(),
        r#"{"minecraft:entity":{"description":{"identifier":"demo:replacement"}}}"#.into(),
    );
    let late = reader.clone();
    assert!(Arc::ptr_eq(&stale, &index(&reader)));
    workspace.set_files(db.write(), vec![output]);
    assert_eq!(declares(&index(&late)), crate::Lookup::Found);
    session.apply_file_change(path, Some(output.revision(&db).clone()));
    let fresh = index(&db);
    assert_eq!(session.index().lightning, fresh.lightning);
    assert_ne!(declares(&fresh), crate::Lookup::Found);
    assert_eq!(declares(&first), crate::Lookup::Found);
}

/// `text` as an editor makes it from `before`: with equal lengths each run of
/// other characters is typed at a cursor of its own.
pub(crate) fn typed(before: &Revision, text: &str) -> Revision {
    let old = before.to_string();
    if old.len() != text.len() || old == text || !old.is_ascii() || !text.is_ascii() {
        return text.into();
    }
    let differs: Vec<bool> = old.bytes().zip(text.bytes()).map(|(a, b)| a != b).collect();
    let mut revision = before.clone();
    let mut changes = salp_syntax::TextChanges::default();
    let mut at = 0;
    for run in differs.chunk_by(|a, b| a == b) {
        let range = at..at + run.len();
        at = range.end;
        if run[0] {
            revision = revision
                .replace(range.clone(), &text[range.clone()])
                .unwrap();
            changes.push(salp_syntax::TextChange {
                start: range.start as u32,
                old_end: range.end as u32,
                new_end: range.end as u32,
            });
        }
    }
    assert_eq!(&*revision, text);
    revision.set_edit(before, changes);
    revision
}

/// The seeds of a random test: `SALP_INDEX_SEEDS=<first>..<last>` picks others,
/// so that separate processes can each run a part of many.
pub(crate) fn seeds(default: u64) -> std::ops::RangeInclusive<u64> {
    let Ok(range) = std::env::var("SALP_INDEX_SEEDS") else {
        return 1..=default;
    };
    let (first, last) = range.split_once("..").expect("<first>..<last>");
    first.parse().expect("first seed")..=last.parse().expect("last seed")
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
    // Large enough to remember its edits, which are at several places.
    let trader = |id: &str, group: &str, event: &str, family: &str| {
        let groups: Vec<_> = (0..40)
            .map(|at| format!(r#""{}":{{"minecraft:type_family":{{"family":["{family}"]}},"minecraft:timer":{{"time_down_event":{{"event":"demo:e{at}"}}}}}}"#, if at == 20 { group.to_owned() } else { format!("g{at}") }))
            .collect();
        format!(
            r#"{{"minecraft:entity":{{"description":{{"identifier":"{id}"}},"component_groups":{{{}}},"events":{{"{event}":{{"add":{{"component_groups":["{group}"]}}}}}}}}}}"#,
            groups.join(",\n")
        )
    };
    let traded = trader("demo:cow", "g1x", "demo:wake", "mob");
    let pool = |id: &str, location: &str| {
        format!(
            r#"{{"minecraft:template_pool":{{"description":{{"identifier":"{id}"}},"elements":[{{"element":{{"element_type":"minecraft:single_pool_element","location":"{location}"}},"weight":1}}]}}}}"#
        )
    };
    vec![
        ("BP/entities/trader.json", vec![traded.clone(), trader("demo:cow", "g2x", "demo:wake", "cow"), trader("demo:bee", "g1x", "demo:walk", "mob"),
            trader("demo:cow", "g1x", "demo:other", "mob"), traded.replacen(':', ":\n", 9), traded.replacen("\"mob\"", "\"mob", 1)]),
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
        // The content of these decides what they are.
        ("BP/odd/thing.json", vec![pool("demo:start", "demo/house"), block("demo:lamp", "glow"), entity("demo:bee", ""), s(r#"{"minecraft:cubemap_settings":{}}"#), s(r#"{"minecraft:point_light_settings":{}}"#), s("{}"), s("{bad")]),
        ("RP/odd/thing.json", vec![s(r#"{"format_version":"1.12.0","minecraft:geometry":[{"description":{"identifier":"geometry.bee"}}]}"#), s(r#"{"minecraft:cubemap_settings":{}}"#), s(r#"{"minecraft:fog":{"description":{"identifier":"demo:fog"}}}"#), s("")]),
        ("RP/textures/ui/panel.json", vec![s(r#"{"nineslice_size":2,"base_size":[4,4]}"#), s("{}"), s("{bad")]),
        ("RP/textures/ui/panel.png", vec![s("")]),
        ("BP/worldgen/structures/town.json", vec![s(r#"{"minecraft:jigsaw":{"description":{"identifier":"demo:town"},"start_pool":"demo:start"}}"#), s(r#"{"minecraft:jigsaw":{"description":{"identifier":"demo:town"},"start_pool":"demo:street"}}"#), s("{bad"), s("")]),
        ("BP/worldgen/template_pools/start.json", vec![pool("demo:start", "demo/house"), pool("demo:street", "demo/road"), s("{bad")]),
        ("BP/worldgen/processors/ruins.json", vec![s(r#"{"minecraft:processor_list":{"description":{"identifier":"demo:ruins"},"processors":[]}}"#), s("{}")]),
        ("BP/worldgen/structure_sets/set.json", vec![s(r#"{"minecraft:structure_set":{"description":{"identifier":"demo:set"},"placement":{"type":"minecraft:random_spread","salt":1,"spacing":8,"separation":4},"structures":[{"structure":"demo:town","weight":1}]}}"#), s("{}")]),
        ("BP/structures/demo/house.mcstructure", vec![s(""), s("demo:start"), s("demo:street")]),
        ("BP/features/tree.json", vec![s(r#"{"minecraft:structure_template_feature":{"description":{"identifier":"demo:tree"},"structure_name":"demo:house"}}"#), s("{}")]),
        ("BP/feature_rules/tree.json", vec![s(r#"{"minecraft:feature_rules":{"description":{"identifier":"demo:tree_rule","places_feature":"demo:tree"}}}"#), s("{}")]),
        ("BP/trading/t.json", vec![s(r#"{"tiers":[{"trades":[{"wants":[{"item":"demo:hat"}],"gives":[{"item":"demo:lamp"}]}]}]}"#)]),
        ("BP/entities/merchant.json", vec![entity("demo:merchant", r#","components":{"minecraft:loot":{"table":"loot_tables/a.json"},"minecraft:economy_trade_table":{"table":"trading/t.json"}}"#), entity("demo:merchant", r#","components":{"minecraft:loot":{"table":"odd/thing.json"}}"#), entity("demo:merchant", r#","$component:x":{}"#)]),
        ("RP/animations/bee.json", vec![s(r#"{"format_version":"1.8.0","animations":{"animation.bee.walk":{"bones":{}}}}"#), s("{}")]),
        ("RP/render_controllers/bee.json", vec![s(r#"{"format_version":"1.8.0","render_controllers":{"controller.render.bee":{"geometry":"Geometry.default","textures":["Texture.default"]}}}"#), s("{}")]),
        ("RP/materials/bee.material", vec![s(r#"{"materials":{"version":"1.0.0","bee:entity":{}}}"#), s("{}")]),
        // Files only a build reads.
        ("BP/models/bee.bbmodel", vec![s("{}")]),
        ("BP/blocks/made.gen.ts", vec![s("export default []")]),
        ("BP/blocks/extra.yaml", vec![s("a: b")]),
        ("BP/functions/tick.json", vec![s(r#"{"values":["demo/start"]}"#), s(r#"{"values":[]}"#)]),
        ("BP/functions/say.mcfunction", vec![s("playanimation @a animation.bee.walk\nparticle demo:p ~~~"), s("function demo/start")]),
        ("other/ui/hud.json", vec![s(r#"{"a":"textures/items/hat"}"#)]),
        ("config.json", vec![s(r#"{"name":"demo.quest.text"}"#)]),
    ]
}

#[test]
fn random_edits_match_the_database() {
    let pool = edit_pool();
    for seed in seeds(4) {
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
                let before = session.files.get(*path).map(|file| file.text().clone());
                let text = text.map(|text| match &before {
                    Some(before) => typed(before, &text),
                    None => text.as_str().into(),
                });
                session.apply_file_change(*path, text);
            }
            // Some edits land before anything reads the previous one.
            if random(3) != 0 {
                compare(&session);
            }
        }
    }
}

/// The rows of an edited document are those a full extraction finds, in the
/// same order and at the same places.
#[test]
fn random_edits_inside_documents_equal_full_extraction() {
    for seed in seeds(1) {
        edit_inside_documents(seed as u32);
    }
}

fn edit_inside_documents(seed: u32) {
    let entity = r#"{"format_version":"1.21.0","minecraft:entity":{"description":{"identifier":"demo:bee","animations":{"walk":"animation.bee.walk"},"scripts":{"animate":["walk"]},"properties":{"demo:mode":{"type":"enum","values":["a","b"],"default":"a"},"demo:level":{"type":"int","range":[0,4],"default":0}}},"component_groups":{"g1":{"minecraft:variant":{"value":1}},"g2":{"minecraft:transformation":{"into":"demo:cow<demo:wake>","add":{"component_groups":["g1"]}}}},"components":{"minecraft:type_family":{"family":["bee","mob"]},"minecraft:health":{"value":10,"max":20},"minecraft:timer":{"time":[1,2],"time_down_event":{"event":"demo:wake"}},"minecraft:loot":{"table":"loot_tables/entities/bee.json"}},"events":{"demo:wake":{"add":{"component_groups":["g1"]},"queue_command":{"command":["function demo/start","tag @s add tired"]},"set_property":{"demo:level":"q.variant + 1"}},"demo:sleep":{"sequence":[{"remove":{"component_groups":["g1"]}},{"trigger":"demo:wake"}]}}}}"#;
    // The same names again and again, as large entities have them.
    let groups: Vec<_> = (0..30)
        .map(|at| format!(r#""g{at}":{{"minecraft:variant":{{"value":{at}}},"minecraft:type_family":{{"family":["bee","t{at}"]}},"minecraft:timer":{{"time_down_event":{{"event":"demo:e{}"}}}}}}"#, at % 5))
        .collect();
    let events: Vec<_> = (0..5)
        .map(|at| format!(r#""demo:e{at}":{{"sequence":[{{"randomize":[{{"weight":1,"add":{{"component_groups":["g{at}","g1"]}}}},{{"remove":{{"component_groups":["g{at}","g2"]}}}}]}},{{"trigger":"demo:e{}"}}]}}"#, (at + 1) % 5))
        .collect();
    let trader = format!(
        r#"{{"format_version":"1.21.0","minecraft:entity":{{"description":{{"identifier":"demo:trader"}},"component_groups":{{{}}},"events":{{{}}}}}}}"#,
        groups.join(","),
        events.join(",")
    );
    let client = r#"{"format_version":"1.10.0","minecraft:client_entity":{"description":{"identifier":"demo:bee","materials":{"default":"entity"},"textures":{"default":"textures/items/hat","angry":"textures/blocks/gold"},"geometry":{"default":"geometry.bee"},"scripts":{"pre_animation":["v.speed = 1;","v.wing = v.speed * 2;"],"animate":["walk",{"fly":"v.speed > 0"}]},"animations":{"walk":"animation.bee.walk","fly":"controller.animation.bee.fly"},"render_controllers":["controller.render.bee"]}}}"#;
    let sounds = r#"{"format_version":"1.20.20","sound_definitions":{"demo.ping":{"category":"ui","sounds":["sounds/ping",{"name":"sounds/pong","volume":1}]},"demo.pong":{"sounds":["sounds/pong"]}}}"#;
    let recipe = r##"{"format_version":"1.20","minecraft:recipe_shaped":{"description":{"identifier":"demo:hat"},"tags":["crafting_table"],"pattern":["#A#"," # "],"key":{"#":{"item":"demo:hat"},"A":{"item":"minecraft:stick"}},"result":{"item":"demo:hat","count":2}}}"##;
    let block = r#"{"format_version":"1.21.0","minecraft:block":{"description":{"identifier":"demo:lamp","states":{"demo:lit":[false,true],"demo:n":{"values":{"min":0,"max":3}}}},"components":{"minecraft:material_instances":{"*":{"texture":"glow"}},"minecraft:geometry":"geometry.bee"},"permutations":[{"condition":"q.block_state('demo:lit')","components":{"minecraft:light_emission":15}}]}}"#;
    let ui = r#"{"namespace":"hud","root@common.panel":{"type":"panel","$size|default":[1,2],"controls":[{"a@hud.b":{"texture":"textures/ui/a"}}]},"b":{"type":"label","text":"demo.quest.text"}}"#;
    let mut several = 0;
    let documents = [
        ("BP/entities/bee.json", entity),
        ("BP/entities/trader.json", &trader),
        ("RP/entity/bee.json", client),
        ("RP/sounds/sound_definitions.json", sounds),
        ("BP/recipes/hat.json", recipe),
        (BLOCK, block),
        ("RP/ui/hud.json", ui),
    ];
    let atlas = r#"{"texture_data":{"glow":{"textures":"textures/blocks/gold"},"glow2":{"textures":["textures/blocks/a","textures/blocks/b"]}}}"#;
    super::super::facts::EDITS.take();
    let mut seed = 0x6b8b_4567_u32.wrapping_mul(2 * seed - 1);
    let mut next = move |bound: usize| {
        seed ^= seed << 13;
        seed ^= seed >> 17;
        seed ^= seed << 5;
        seed as usize % bound
    };
    for (path, original) in documents.into_iter().chain([(ATLAS, atlas)]) {
        let mut session = project();
        session.apply_file_change(ATLAS, Some(atlas.into()));
        session.apply_file_change("RP/textures/blocks/gold.png", Some("".into()));
        session.apply_file_change("RP/texts/en_US.lang", Some("demo.quest.text=A".into()));
        session.apply_file_change(path, Some(original.into()));
        session.facts();
        let mut text = original.to_owned();
        let mut broken = 0;
        for step in 0..500 {
            // Mostly words and values, sometimes structure or anything else.
            let quoted: Vec<usize> = text.match_indices('"').map(|(at, _)| at).collect();
            let numbers: Vec<usize> = text
                .match_indices(|c: char| c.is_ascii_digit())
                .map(|(at, _)| at)
                .collect();
            let strings = &quoted[..quoted.len() / 2 * 2];
            let mut edited = text.clone();
            let mut cursors = Vec::new();

            match next(13) {
                0..=4 if !strings.is_empty() => {
                    let pair = next(strings.len() / 2) * 2;
                    let (start, end) = (strings[pair] + 1, strings[pair + 1]);
                    let at = (start..=start + next(end - start + 1))
                        .rev()
                        .find(|at| text.is_char_boundary(*at))
                        .unwrap();
                    edited.insert_str(at, ["x", ":", "é", "q.", "g1", "v.a", "@s ", "/"][next(8)]);
                }
                5 | 6 if !strings.is_empty() => {
                    let pair = next(strings.len() / 2) * 2;
                    let value = [
                        "demo:bee",
                        "demo:wake",
                        "g1",
                        "tag @s add x",
                        "v.b = 1;",
                        "glow2",
                        "walk",
                        "textures/blocks/gold",
                        "@import",
                    ][next(9)];
                    edited.replace_range(strings[pair] + 1..strings[pair + 1], value);
                }
                7 if !numbers.is_empty() => {
                    let at = numbers[next(numbers.len())];
                    edited.replace_range(at..=at, ["3", "10", "0"][next(3)]);
                }
                8 | 9 => {
                    let open: Vec<usize> =
                        text.match_indices(['{', '[']).map(|(at, _)| at).collect();
                    let at = open[next(open.len())];
                    let empty = text[at + 1..].trim_start().starts_with(['}', ']']);
                    let comma = if empty { "" } else { "," };
                    let member = if text.as_bytes()[at] == b'{' {
                        [
                            r#""demo:new":{"add":{"component_groups":["g2"]}}"#,
                            r#""event":"demo:wake""#,
                            r#""identifier":"demo:two""#,
                            r#""textures":["glow","textures/blocks/gold"]"#,
                            r#""$x":1"#,
                        ][next(5)]
                    } else {
                        [
                            r#""g2""#,
                            r#"{"trigger":"demo:sleep"}"#,
                            "7",
                            r#""sounds/ping""#,
                        ][next(4)]
                    };
                    edited.insert_str(at + 1, &format!("{member}{comma}"));
                }
                10 => {
                    let at = next(text.len());
                    if text.is_char_boundary(at) {
                        edited.insert_str(at, ["\n", " ", "/* x */", "}", "\"", ","][next(6)]);
                    }
                }
                // The same letter at several cursors.
                11 if strings.len() > 6 => {
                    cursors = (0..3)
                        .map(|_| strings[next(strings.len() / 2) * 2 + 1])
                        .collect();
                    cursors.sort_unstable();
                    cursors.dedup();
                    cursors.iter().rev().for_each(|at| edited.insert(*at, 'x'));
                }
                _ => edited = original.to_owned(),
            }
            if !JsonDocument::parse(edited.as_str()).is_tolerant() {
                // Typing passes through broken text and back.
                broken += 1;
                if broken % 4 != 0 {
                    continue;
                }
            }
            // Edits come as replacements in the open document.
            let before = session.files[path].text().clone();
            let change = salp_syntax::TextChange::between(&text, &edited);
            if let Some(change) = change {
                let range = change.start as usize..change.old_end as usize;
                let new = &edited[change.start as usize..change.new_end as usize];
                let revision = if cursors.is_empty() {
                    before.replace(range, new).unwrap()
                } else {
                    let mut revision = before.clone();
                    let mut changes = salp_syntax::TextChanges::default();
                    for &at in cursors.iter().rev() {
                        revision = revision.replace(at..at, "x").unwrap();
                        let at = at as u32;
                        changes.push(salp_syntax::TextChange {
                            start: at,
                            old_end: at,
                            new_end: at + 1,
                        });
                    }
                    revision.set_edit(&before, changes);
                    let apart = before.changes_to(&revision).unwrap().len();
                    several += usize::from(apart > 1);
                    revision
                };
                assert_eq!(&*revision, edited);
                session.apply_file_change(path, Some(revision));
            }
            let fresh = ProjectIndexSession::from_files(
                session.settings.clone(),
                session.files(),
                session.roots.clone(),
            );
            let [held, full] = [&session, &fresh].map(|s| s.facts().store.get(path).cloned());
            assert_eq!(held, full, "{path} step {step}\n{text}\n{edited}");
            text = edited;
            if text.len() > 3 * original.len() || !JsonDocument::parse(text.as_str()).is_tolerant()
            {
                text = original.to_owned();
                session.apply_file_change(path, Some(original.into()));
            }
        }
        compare(&session);
    }
    let [kept, replaced, full] = super::super::facts::EDITS.take();
    eprintln!("{kept} kept, {replaced} replaced, {full} in full, {several} at several places");
    assert!(several > 20, "{several}");
    assert!(
        kept > 300 && replaced > 300,
        "{kept} kept, {replaced} replaced, {full} full"
    );
}

/// Typing reads the edited value and no other, however large the file is.
#[test]
fn typing_reads_one_value_at_any_document_size() {
    let path = "BP/entities/bee.json";
    let work = [20, 400].map(|count| {
        let groups: Vec<String> = (0..count)
            .map(|at| {
                format!(r#""g{at}":{{"minecraft:type_family":{{"family":["f{at}"]}},"minecraft:health":{{"value":1{at}}}}}"#)
            })
            .collect();
        let text = format!(
            r#"{{"minecraft:entity":{{"description":{{"identifier":"demo:bee"}},"component_groups":{{{}}}}}}}"#,
            groups.join(",")
        );
        let mut session = project();
        session.apply_file_change(path, Some(text.as_str().into()));
        session.facts();
        let mut values = Vec::new();
        for (from, to) in [("demo:bee", "demo:bees"), ("\"f7\"", "\"f7x\""), (":17}", ":187}"), ("demo:bees", "demo:bee")] {
            let at = session.files[path].text().find(from).unwrap();
            let next = session.files[path].text().replace(at..at + from.len(), to).unwrap();
            crate::lightning_cache::VALUES_READ.take();
            session.apply_file_change(path, Some(next));
            values.push(crate::lightning_cache::VALUES_READ.take());
        }
        values
    });
    eprintln!("values read: {work:?}");
    // The first edit after opening reads the whole file.
    assert!(work[1][0] > 10 * work[0][0], "{work:?}");
    assert_eq!(work[0][1..], work[1][1..]);
    assert!(work[0][1..].iter().all(|values| *values <= 8), "{work:?}");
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

#[test]
fn a_new_generator_may_use_every_translation() {
    let mut session = project();
    session.apply_file_change("RP/texts/en_US.lang", Some("demo.quest.free=A".into()));
    let unused = |session: &ProjectIndexSession| session.unreferenced_translations().iter().count();
    assert_eq!(unused(&session), 1);
    session.apply_file_change("BP/entities/made.gen.ts", Some("".into()));
    assert_eq!(unused(&session), 0);
    compare(&session);
}
