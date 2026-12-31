//! `std/schema/unknown-reference`: which missing names are reported, and when
//! the project cannot tell that a name is missing.

use std::sync::{atomic::AtomicBool, Arc};

use crate::jobs::run_diagnostics;
use crate::{Analysis, WorkspaceSnapshot};

const ROOT: &str = "file:///references";
const GOBLIN: &str = "BP/entities/goblin.json";

fn snapshot(files: &[(&str, &str)]) -> WorkspaceSnapshot {
    crate::tests::test_snapshot(ROOT, files)
}

fn analysis(files: &[(&str, &str)]) -> Analysis {
    let mut analysis = Analysis::try_new().unwrap();
    analysis.install_project(snapshot(files)).unwrap();
    analysis
}

/// The name of every unknown reference in the open or project file at `uri`.
fn unknown_in(analysis: &Analysis, uri: &str, open: bool) -> Vec<String> {
    let cancelled = Arc::new(AtomicBool::new(false));
    let job = if open {
        analysis.prepare_document_diagnostics(uri, cancelled)
    } else {
        analysis.prepare_project_diagnostics(uri, cancelled)
    };
    run_diagnostics(job.unwrap())
        .findings
        .unwrap()
        .into_iter()
        .filter(|finding| finding.rule == "std/schema/unknown-reference")
        .map(|finding| {
            assert_eq!(finding.severity, crate::Severity::Error);
            // `Expected …; found "name"…` or `"name" is not defined…`.
            let message = &finding.message;
            let from = message.find("found \"").map_or(1, |at| at + 7);
            message[from..].split('"').next().unwrap().to_owned()
        })
        .collect()
}

/// Unknown references in the last of `files`.
fn unknown(files: &[(&str, &str)]) -> Vec<String> {
    let (path, _) = files.last().unwrap();
    unknown_in(&analysis(files), &format!("{ROOT}/{path}"), false)
}

/// An entity with `members` whose spawn event adds and removes `demo:missing`.
fn grouped(members: &str) -> String {
    format!(
        r#"{{"format_version":"1.21.0","minecraft:entity":{{"description":{{"identifier":"demo:goblin"}},{members}"components":{{}},"events":{{"minecraft:entity_spawned":{{"add":{{"component_groups":["demo:missing"]}},"remove":{{"component_groups":["demo:missing"]}}}}}}}}}}"#
    )
}

fn looted(table: &str) -> String {
    format!(
        r#"{{"format_version":"1.21.0","minecraft:entity":{{"description":{{"identifier":"demo:goblin"}},"components":{{"minecraft:loot":{{"table":"{table}"}}}}}}}}"#
    )
}

fn spawned(identifier: &str) -> String {
    format!(
        r#"{{"format_version":"1.8.0","minecraft:spawn_rules":{{"description":{{"identifier":"{identifier}","population_control":"monster"}},"conditions":[]}}}}"#
    )
}

#[test]
fn undefined_component_groups_are_reported_with_and_without_other_groups() {
    for members in [
        "",
        r#""component_groups":{},"#,
        r#""component_groups":{"demo:real":{}},"#,
    ] {
        assert_eq!(
            unknown(&[(GOBLIN, &grouped(members))]),
            ["demo:missing", "demo:missing"],
            "{members}"
        );
    }
    assert!(unknown(&[(
        GOBLIN,
        &grouped(r#""component_groups":{"demo:missing":{}},"#)
    )])
    .is_empty());
    // An ordinary comment brings no members in.
    let commented = format!("/* A goblin. */{}", grouped(""));
    assert_eq!(unknown(&[(GOBLIN, &commented)]).len(), 2);
}

#[test]
fn component_groups_a_build_may_add_are_not_reported() {
    for source in [
        format!("/** @extend(./base.json) */{}", grouped("")),
        format!("/** @omit */{}", grouped("")),
        grouped(r#""$component:demo:groups":{},"#),
    ] {
        assert!(unknown(&[(GOBLIN, &source)]).is_empty(), "{source}");
    }
}

#[test]
fn loot_tables_have_to_exist_in_the_project_or_vanilla() {
    let other = ("BP/loot_tables/entities/other.json", "{}");
    let missing = looted("loot_tables/entities/nope.json");
    let expected = ["loot_tables/entities/nope.json"];
    assert_eq!(unknown(&[(GOBLIN, &missing)]), expected);
    assert_eq!(unknown(&[other, (GOBLIN, &missing)]), expected);
    for table in [
        "loot_tables/entities/zombie.json",
        "loot_tables/entities/other.json",
        "loot_tables/entities/other",
        "loot_tables/entities/zombie",
        "loot_tables/entities/commented.json",
        "loot_tables/entities/plain.yaml.json",
        "loot_tables/entities/hard.json",
    ] {
        let files = [
            other,
            ("BP/loot_tables/entities/commented.jsonc", "{}"),
            ("BP/loot_tables/entities/plain.yaml", "pools: []"),
            ("BP/subpacks/hard/loot_tables/entities/hard.json", "{}"),
            (GOBLIN, &looted(table)),
        ];
        assert!(unknown(&files).is_empty(), "{table}");
    }
}

#[test]
fn a_misspelled_entity_is_reported_without_client_entities_or_aliases() {
    const RULE: &str = "BP/spawn_rules/zombie.json";
    let zombie = (
        "BP/entities/zombie.json",
        r#"{"format_version":"1.21.0","minecraft:entity":{"description":{"identifier":"demo:zombie"},"components":{}}}"#,
    );
    assert_eq!(
        unknown(&[zombie, (RULE, &spawned("demo:zombi"))]),
        ["demo:zombi"]
    );
    assert_eq!(unknown(&[(RULE, &spawned("demo:zombi"))]), ["demo:zombi"]);
    for known in [
        "demo:zombie",
        "minecraft:zombie",
        "minecraft:pig_zombie",
        "demo:zombie<demo:grow>",
    ] {
        assert!(
            unknown(&[zombie, (RULE, &spawned(known))]).is_empty(),
            "{known}"
        );
    }
}

#[test]
fn sources_only_a_build_reads_may_define_the_name() {
    let missing = looted("loot_tables/entities/nope.json");
    let rule = spawned("demo:zombi");
    let rule = ("BP/spawn_rules/zombie.json", rule.as_str());
    let generator = ("BP/items/gems.gen.ts", "export default {};");
    let yaml = ("BP/entities/zombie.yaml", "a: 1");
    let model = ("RP/models/zombie.bbmodel", "{}");
    assert!(unknown(&[generator, (GOBLIN, &missing)]).is_empty());
    assert!(unknown(&[generator, rule]).is_empty());
    assert!(unknown(&[yaml, rule]).is_empty());
    // YAML files keep their names, and models define no entities.
    assert_eq!(unknown(&[yaml, (GOBLIN, &missing)]).len(), 1);
    assert_eq!(unknown(&[model, rule]).len(), 1);
}

/// Discovery has to keep the files that turn a check off.
#[test]
fn captured_projects_keep_the_sources_only_a_build_reads() {
    use crate::workspace::{classify_workspace_path, WorkspacePathKind};
    for path in [
        "BP/items/gems.gen.ts",
        "BP/entities/zombie.yaml",
        "RP/models/zombie.bbmodel",
    ] {
        assert_ne!(
            classify_workspace_path(path.into()),
            WorkspacePathKind::Skip,
            "{path}"
        );
    }
    let client = r#"{"format_version":"1.10.0","minecraft:client_entity":{"description":{"identifier":"demo:goblin","materials":{"default":"entity"},"textures":{"default":"textures/entity/zombie/zombie"},"geometry":{"default":"geometry.goblin"},"render_controllers":["controller.render.default"]}}}"#;
    let client = ("RP/entity/goblin.json", client);
    assert_eq!(unknown(&[client]), ["geometry.goblin"]);
    assert!(unknown(&[("RP/models/goblin.bbmodel", ""), client]).is_empty());
}

#[test]
fn nothing_is_reported_without_a_project_index() {
    // The open file already supplies one group, but the project isn't loaded.
    let source = looted("loot_tables/entities/nope.json").replace(
        r#""components""#,
        r#""component_groups":{"demo:other":{}},"events":{"demo:grow":{"add":{"component_groups":["demo:missing"]}}},"components""#,
    );
    let uri = format!("{ROOT}/{GOBLIN}");
    let open = |analysis: &mut Analysis| {
        analysis.open_document(uri.clone(), "json".into(), 1, source.clone(), true);
        analysis.commit_project_now();
        unknown_in(analysis, &uri, true)
    };
    // A file outside any project.
    assert!(open(&mut Analysis::try_new().unwrap()).is_empty());
    // The app opens a project with its configuration, then reads its files.
    let mut opened = Analysis::try_new().unwrap();
    opened.install_project_config(snapshot(&[])).unwrap();
    assert!(open(&mut opened).is_empty());
    opened
        .install_project(snapshot(&[(GOBLIN, &source)]))
        .unwrap();
    assert_eq!(unknown_in(&opened, &uri, true).len(), 2);
    // A project that has no files yet is still a project.
    assert_eq!(open(&mut analysis(&[])).len(), 2);
}

fn component(name: &str, value: &str) -> String {
    format!(
        r#"{{"format_version":"1.21.0","minecraft:entity":{{"description":{{"identifier":"demo:goblin"}},"components":{{"{name}":{value}}}}}}}"#
    )
}

fn event(response: &str) -> String {
    format!(
        r#"{{"format_version":"1.21.0","minecraft:entity":{{"description":{{"identifier":"demo:goblin"}},"components":{{}},"events":{{"demo:grow":{response}}}}}}}"#
    )
}

fn visual(root: &str, members: &str) -> String {
    format!(
        r#"{{"format_version":"1.10.0","{root}":{{"description":{{"identifier":"demo:goblin",{members}}}}}}}"#
    )
}

fn client(members: &str) -> String {
    visual("minecraft:client_entity", members)
}

const ITEM: (&str, &str) = (
    "BP/items/gem.json",
    r#"{"format_version":"1.21.0","minecraft:item":{"description":{"identifier":"demo:gem"},"components":{"minecraft:tags":{"tags":["demo:gems"]}}}}"#,
);
const BLOCK: (&str, &str) = (
    "BP/blocks/gem_block.json",
    r#"{"format_version":"1.21.0","minecraft:block":{"description":{"identifier":"demo:gem_block"},"components":{"minecraft:tags":["demo:gem_blocks"],"tag:demo:ores":{}},"permutations":[{"condition":"true","components":{"tag:demo:lit":{}}}]}}"#,
);
const SOUNDS: (&str, &str) = (
    "RP/sounds/sound_definitions.json",
    r#"{"format_version":"1.14.0","sound_definitions":{"demo.growl":{"sounds":["sounds/demo/growl"]}}}"#,
);
const EVENTS: (&str, &str) = (
    "RP/sounds.json",
    r#"{"individual_event_sounds":{"events":{"demo.event":{"sound":"demo.growl"}}}}"#,
);
const RULE: &str = "BP/spawn_rules/goblin.json";
const CONTROLLER: &str = "RP/animation_controllers/goblin.json";

/// Reports `missing` in the file `source` writes at `path`, with and without
/// `project`, and accepts `known` beside `project`.
fn check(
    path: &str,
    source: &dyn Fn(&str) -> String,
    missing: &str,
    project: &[(&str, &str)],
    known: &[&str],
) {
    let missing_source = source(missing);
    assert_eq!(unknown(&[(path, &missing_source)]), [missing], "{path}");
    let generator = ("BP/items/gems.gen.ts", "export default {};");
    let generated = unknown(&[generator, (path, &missing_source)]);
    assert!(generated.is_empty(), "{path} with a generator");
    let mut files = project.to_vec();
    files.push((path, &missing_source));
    assert_eq!(unknown(&files), [missing], "{path} beside others");
    for name in known {
        let source = source(name);
        let mut files = project.to_vec();
        files.push((path, &source));
        assert!(unknown(&files).is_empty(), "{path}: {name}");
    }
}

#[test]
fn items_particles_and_tags_have_to_exist_in_the_project_or_vanilla() {
    let worn = |name: &str| {
        event(&format!(
            r#"{{"filters":{{"test":"has_equipment","value":"{name}"}}}}"#
        ))
    };
    check(
        GOBLIN,
        &worn,
        "demo:gme",
        &[ITEM, BLOCK],
        &[
            "demo:gem",
            "demo:gem_block",
            "demo:goblin_spawn_egg",
            "minecraft:stick",
            "stick",
            "minecraft:stone",
            "dye:4",
            "minecraft:log2:1",
        ],
    );
    check(GOBLIN, &worn, "minecraft:stikc", &[], &[]);
    let recipe = |name: &str| {
        format!(
            r#"{{"format_version":"1.20.10","minecraft:recipe_brewing_mix":{{"description":{{"identifier":"demo:brew"}},"tags":["brewing_stand"],"input":"{name}","reagent":"minecraft:stick","output":"minecraft:potion_type:mundane"}}}}"#
        )
    };
    check(
        "BP/recipes/brew.json",
        &recipe,
        "demo:gme",
        &[ITEM],
        &["demo:gem", "minecraft:potion_type:awkward"],
    );
    let particle = (
        "RP/particles/spark.json",
        r#"{"format_version":"1.10.0","particle_effect":{"description":{"identifier":"demo:spark","basic_render_parameters":{"material":"particles_alpha","texture":"textures/particle/particles"}},"components":{}}}"#,
    );
    check(
        GOBLIN,
        &|name| event(&format!(r#"{{"emit_particle":{{"particle":"{name}"}}}}"#)),
        "demo:sprak",
        &[particle],
        &["demo:spark", "minecraft:villager_happy", "creakingcrumble"],
    );
    check(
        GOBLIN,
        &|name| {
            event(&format!(
                r#"{{"filters":{{"test":"has_equipment_tag","value":"{name}"}}}}"#
            ))
        },
        "demo:gmes",
        &[ITEM],
        &["demo:gems", "minecraft:is_axe", "minecraft:horse_armor"],
    );
    let ingredient = |name: &str| {
        format!(
            r#"{{"format_version":"1.20.10","minecraft:recipe_shapeless":{{"description":{{"identifier":"demo:mix"}},"tags":["crafting_table"],"ingredients":[{{"tag":"{name}"}}],"result":{{"item":"minecraft:stick"}}}}}}"#
        )
    };
    check(
        "BP/recipes/mix.json",
        &ingredient,
        "demo:gem_blosk",
        &[BLOCK],
        &["demo:gem_blocks", "demo:ores", "demo:lit", "minecraft:crop"],
    );
    let biome = (
        "BP/biomes/swamp.json",
        r#"{"format_version":"1.21.110","minecraft:biome":{"description":{"identifier":"demo:swamp"},"components":{"minecraft:tags":{"tags":["demo_swamp"]}}}}"#,
    );
    check(
        RULE,
        &|name| {
            format!(
                r#"{{"format_version":"1.8.0","minecraft:spawn_rules":{{"description":{{"identifier":"minecraft:zombie","population_control":"monster"}},"conditions":[{{"minecraft:biome_filter":{{"test":"has_biome_tag","operator":"==","value":"{name}"}}}}]}}}}"#
            )
        },
        "demo_swmap",
        &[biome],
        &["demo_swamp", "plains"],
    );
}

#[test]
fn sounds_and_music_have_to_exist_in_the_project_or_vanilla() {
    check(
        GOBLIN,
        &|name| event(&format!(r#"{{"play_sound":{{"sound":"{name}"}}}}"#)),
        "demo.evnet",
        &[SOUNDS, EVENTS],
        &["demo.event", "death", "attack.strong"],
    );
    check(
        "RP/entity/goblin.json",
        &|name| client(&format!(r#""sound_effects":{{"growl":"{name}"}}"#)),
        "demo.gorwl",
        &[SOUNDS],
        &["demo.growl", "mob.zombie.say"],
    );
    check(
        SOUNDS.0,
        &|name| SOUNDS.1.replace("sounds/demo/growl", name),
        "sounds/demo/gorwl",
        &[("RP/sounds/demo/growl.ogg", "")],
        &[
            "sounds/demo/growl",
            "sounds/demo/growl.ogg",
            "sounds/mob/zombie/say1",
            // Files outside the folder are not listed.
            "audio/growl",
        ],
    );
    let music = (
        "RP/sounds/music_definitions.json",
        r#"{"demo_swamp":{"event_name":"music.game","max_delay":10,"min_delay":1}}"#,
    );
    check(
        "RP/biomes/swamp.client_biome.json",
        &|name| {
            format!(
                r#"{{"format_version":"1.21.110","minecraft:client_biome":{{"description":{{"identifier":"minecraft:plains"}},"components":{{"minecraft:biome_music":{{"music_definition":"{name}"}}}}}}}}"#
            )
        },
        "demo_swmap",
        &[music],
        &["demo_swamp", "creative", ""],
    );
}

#[test]
fn texture_and_trade_table_files_have_to_exist_in_the_project_or_vanilla() {
    let textured = |name: &str| client(&format!(r#""textures":{{"default":"{name}"}}"#));
    check(
        "RP/entity/goblin.json",
        &textured,
        "textures/entity/golbin",
        &[
            ("RP/textures/entity/goblin.png", ""),
            ("RP/textures/entity/gem.tga", ""),
            ("RP/textures/entity/photo.jpg", ""),
            ("RP/textures/entity/scan.jpeg", ""),
            ("RP/textures/entity/upper.PNG", ""),
            (
                "RP/textures/entity/metal.texture_set.json",
                r#"{"format_version":"1.16.100","minecraft:texture_set":{"color":[0,0,0]}}"#,
            ),
            ("RP/subpacks/hd/textures/entity/hd.png", ""),
        ],
        &[
            "textures/entity/goblin",
            "textures/entity/gem",
            "textures/entity/photo",
            "textures/entity/scan",
            "textures/entity/upper",
            "textures/entity/metal",
            "textures/entity/hd",
            "textures/entity/zombie/zombie",
            "textures/entity/goblin.png",
        ],
    );
    let extended = textured("textures/entity/other.png");
    assert_eq!(
        unknown(&[("RP/entity/goblin.json", &extended)]),
        ["textures/entity/other.png"]
    );
    // A Blockbench model writes the textures it embeds, but no other file.
    let model = ("RP/models/goblin.bbmodel", "");
    let missing = textured("textures/entity/golbin");
    assert!(unknown(&[model, ("RP/entity/goblin.json", &missing)]).is_empty());
    let trading =
        |name: &str| component("minecraft:trade_table", &format!(r#"{{"table":"{name}"}}"#));
    let missing = "trading/golbin.json";
    check(
        GOBLIN,
        &trading,
        missing,
        &[("BP/trading/goblin.json", r#"{"tiers":[]}"#)],
        &[
            "trading/goblin.json",
            "trading/economy_trades/farmer_trades.json",
            "trading/goblin",
        ],
    );
    assert_eq!(unknown(&[model, (GOBLIN, &trading(missing))]), [missing]);
}

#[test]
fn short_names_of_shared_animations_belong_to_some_client_entity_or_attachable() {
    let entity = client(
        r#""animations":{"walk":"animation.humanoid.move"},"animation_controllers":[{"look":"controller.animation.humanoid.look_at_target"}],"particle_effects":{"sparkle":"minecraft:villager_happy"},"sound_effects":{"growl":"mob.zombie.say"}"#,
    );
    let attachable = visual(
        "minecraft:attachable",
        r#""animations":{"swing":"animation.humanoid.move"},"particle_effects":{"glint":"minecraft:villager_happy"},"sound_effects":{"swoosh":"mob.zombie.say"}"#,
    );
    let owners = [
        ("RP/entity/goblin.json", entity.as_str()),
        ("RP/attachables/goblin.json", attachable.as_str()),
        EVENTS,
        SOUNDS,
    ];
    let state = |members: String| {
        format!(
            r#"{{"format_version":"1.10.0","animation_controllers":{{"controller.animation.goblin.move":{{"initial_state":"default","states":{{"default":{{{members}}}}}}}}}}}"#
        )
    };
    check(
        CONTROLLER,
        &|name| state(format!(r#""animations":["{name}"]"#)),
        "wlak",
        &owners,
        // `move` and `look_at_target` belong to vanilla entities, for add-ons that
        // change vanilla controllers.
        &["walk", "look", "swing", "move", "look_at_target"],
    );
    check(
        CONTROLLER,
        &|name| state(format!(r#""particle_effects":[{{"effect":"{name}"}}]"#)),
        "sprakle",
        &owners,
        &["sparkle", "glint"],
    );
    check(
        CONTROLLER,
        &|name| state(format!(r#""sound_effects":[{{"effect":"{name}"}}]"#)),
        "gorwl",
        &owners,
        &["growl", "swoosh", "demo.event"],
    );
    check(
        "RP/animations/goblin.json",
        &|name| {
            format!(
                r#"{{"format_version":"1.8.0","animations":{{"animation.goblin.roar":{{"sound_effects":{{"0.0":{{"effect":"{name}"}}}}}}}}}}"#
            )
        },
        "gorwl",
        &owners,
        &["growl", "swoosh"],
    );
}

#[test]
fn a_transformation_adds_groups_the_new_entity_defines() {
    let troll = (
        "BP/entities/troll.json",
        r#"{"format_version":"1.21.0","minecraft:entity":{"description":{"identifier":"demo:troll"},"component_groups":{"demo:angry":{}},"components":{}}}"#,
    );
    let into = |entity: &str, group: &str| {
        component(
            "minecraft:transformation",
            &format!(r#"{{"into":"{entity}","add":{{"component_groups":["{group}"]}}}}"#),
        )
    };
    check(
        GOBLIN,
        &|name| into("minecraft:zombie", name),
        "demo:angry",
        &[troll],
        &["minecraft:zombie_baby"],
    );
    let report = |entity: &str, group: &str| unknown(&[troll, (GOBLIN, &into(entity, group))]);
    assert!(report("demo:troll", "demo:angry").is_empty());
    assert!(report("demo:troll<minecraft:entity_spawned>", "demo:angry").is_empty());
    for group in ["demo:agnry", "minecraft:zombie_baby"] {
        assert_eq!(report("demo:troll", group), [group]);
    }
    // Only the entity itself is missing.
    assert_eq!(report("demo:torll", "demo:angry"), ["demo:torll"]);
}

/// Names in `files`' last file the project doesn't define and may not have to.
fn undeclared(config: &str, files: &[(&str, &str)]) -> Vec<String> {
    let mut snapshot = snapshot(files);
    snapshot.config_source = format!(
        r#"{{"name":"test","packs":{{"behaviorPack":"BP","resourcePack":"RP"}},"salp":{{{config}}}}}"#
    );
    let mut analysis = Analysis::try_new().unwrap();
    analysis.install_project(snapshot).unwrap();
    let uri = format!("{ROOT}/{}", files.last().unwrap().0);
    let job = analysis.prepare_project_diagnostics(&uri, Arc::new(AtomicBool::new(false)));
    run_diagnostics(job.unwrap())
        .findings
        .unwrap()
        .into_iter()
        .filter(|finding| finding.rule == "std/schema/undeclared-name")
        .map(|finding| {
            assert_eq!(finding.severity, crate::Severity::Warning);
            finding.message.split('"').nth(1).unwrap().to_owned()
        })
        .collect()
}

#[test]
fn names_from_other_add_ons_are_warnings_until_config_declares_them() {
    let filter = |test: &str, name: &str| {
        event(&format!(
            r#"{{"filters":{{"test":"{test}","value":"{name}"}}}}"#
        ))
    };
    let tagged = filter("has_tag", "other:marked");
    let goblin = |source: &str, config: &str, files: &[(&str, &str)]| {
        let mut files = files.to_vec();
        files.push((GOBLIN, source));
        undeclared(config, &files)
    };
    assert_eq!(goblin(&tagged, "", &[]), ["other:marked"]);
    // A list only covers its own kind, and may hold patterns.
    for (config, reported) in [
        (
            r#""check":{"definedElsewhere":{"tags":["other:marked"]}}"#,
            false,
        ),
        (
            r#""check":{"definedElsewhere":{"tags":["other:*"]}}"#,
            false,
        ),
        (
            r#""check":{"definedElsewhere":{"families":["other:*"]}}"#,
            true,
        ),
        (r#""check":{"definedElsewhere":{"tags":["demo:*"]}}"#, true),
    ] {
        assert_eq!(
            !goblin(&tagged, config, &[]).is_empty(),
            reported,
            "{config}"
        );
    }
    // Commands and scripts that add a tag define it.
    for definition in [
        ("BP/functions/mark.mcfunction", "tag @s add other:marked"),
        ("BP/scripts/main.js", r#"player.addTag("other:marked");"#),
    ] {
        assert!(
            goblin(&tagged, "", &[definition]).is_empty(),
            "{definition:?}"
        );
    }
    let family = filter("is_family", "demo:gobiln");
    assert_eq!(goblin(&family, "", &[]), ["demo:gobiln"]);
    assert!(goblin(&filter("is_family", "zombie"), "", &[]).is_empty());
    let commands = "tag @s remove other:marked\nscoreboard players set @s other_score 1";
    let function = [("BP/functions/run.mcfunction", commands)];
    assert_eq!(undeclared("", &function), ["other:marked", "other_score"]);
    assert!(undeclared(
        r#""check":{"definedElsewhere":{"tags":["other:marked"],"scoreboardObjectives":["other_*"]}}"#,
        &function
    )
    .is_empty());
}

#[test]
fn every_section_of_sounds_json_defines_events() {
    let source = event(r#"{"play_sound":{"sound":"demo.event"}}"#);
    for section in [
        r#""block_sounds":{"stone":{EVENTS}}"#,
        r#""entity_sounds":{"defaults":{EVENTS}}"#,
        r#""entity_sounds":{"entities":{"zombie":{EVENTS}}}"#,
        r#""entity_sounds":{"entities":{"zombie":{"variants":{"key":"a","map":{"a":{EVENTS}}}}}}"#,
        r#""individual_event_sounds":{EVENTS}"#,
        r#""interactive_sounds":{"block_sounds":{"stone":{EVENTS}}}"#,
        r#""interactive_sounds":{"entity_sounds":{"defaults":{EVENTS}}}"#,
        r#""interactive_sounds":{"entity_sounds":{"entities":{"zombie":{EVENTS}}}}"#,
    ] {
        let sounds = section.replace("EVENTS", r#""events":{"demo.event":""}"#);
        let sounds = format!("{{{sounds}}}");
        assert!(
            unknown(&[("RP/sounds.json", &sounds), (GOBLIN, &source)]).is_empty(),
            "{section}"
        );
    }
}

#[test]
fn sound_files_name_sounds_the_resource_pack_defines() {
    check(
        "BP/sounds/sound_definitions.json",
        &|name| {
            format!(
                r#"{{"format_version":"1.26.50","minecraft:server_sound_definitions":[{{"sound_event_name":"{name}"}}]}}"#
            )
        },
        "demo.gorwl",
        &[SOUNDS],
        &["demo.growl"],
    );
    check(
        EVENTS.0,
        &|name| EVENTS.1.replace("demo.growl", name),
        "demo.gorwl",
        &[SOUNDS],
        // Mojang's `sounds.json` uses this placeholder.
        &["demo.growl", "missing.legacyref"],
    );
}

#[test]
fn a_transformer_may_add_names_other_files_use() {
    let recipe = r#"{"format_version":"1.20.10","minecraft:recipe_shapeless":{"description":{"identifier":"demo:mix"},"tags":["crafting_table"],"ingredients":[{"tag":"demo:gems"}],"result":{"item":"minecraft:stick"}}}"#;
    let recipe = ("BP/recipes/mix.json", recipe);
    let item = |comment: &str, schema: &str| {
        format!(
            r#"{comment}{{{schema}"format_version":"1.21.0","minecraft:item":{{"description":{{"identifier":"demo:gem"}},"components":{{}}}}}}"#
        )
    };
    let report = |item: &str| unknown(&[("BP/items/gem.json", item), recipe]);
    assert_eq!(report(&item("", "")), ["demo:gems"]);
    assert_eq!(
        report(&item("/* A gem. */", r#""$schema":"./item.json","#)),
        ["demo:gems"]
    );
    assert!(report(&item("/** @extend(../../tags.json) */", "")).is_empty());
    // The statement is only about files of its kind.
    let entity = format!("/** @extend(./base.json) */{}", grouped(""));
    assert_eq!(unknown(&[(GOBLIN, &entity), recipe]), ["demo:gems"]);
}

#[test]
fn a_file_outside_a_project_keeps_its_names() {
    let source = event(
        r#"{"emit_particle":{"particle":"demo:sprak"},"play_sound":{"sound":"demo.evnet"},"filters":{"test":"has_equipment","value":"demo:gme"}}"#,
    );
    let uri = format!("{ROOT}/{GOBLIN}");
    let mut analysis = Analysis::try_new().unwrap();
    analysis.open_document(uri.clone(), "json".into(), 1, source, true);
    analysis.commit_project_now();
    assert!(unknown_in(&analysis, &uri, true).is_empty());
}

/// It is checked and completed as if no project was open.
#[test]
fn a_file_outside_the_open_project_does_not_see_it() {
    let mut project = snapshot(&[
        ("BP/loot_tables/gems.json", r#"{"pools":[]}"#),
        (
            "RP/materials/entity.material",
            r#"{"materials":{"version":"1.0.0","demo_glow:entity":{"+defines":["GLOW"]}}}"#,
        ),
    ]);
    project.config_source = r#"{"name":"test","targetVersion":"1.20.0","packs":{"behaviorPack":"BP","resourcePack":"RP"}}"#.into();
    let mut analysis = Analysis::try_new().unwrap();
    analysis.install_project(project).unwrap();
    let entity = looted("loot_tables/nope.json");
    // `time pause` is newer than the target version of the project.
    let command = "time pause\n";
    let mut answers = |root: &str| {
        let mut open = |path: &str, language: &str, text: &str| {
            let uri = format!("{root}/{path}");
            analysis.open_document(uri.clone(), language.into(), 1, text.into(), true);
            uri
        };
        let entity_uri = open(GOBLIN, "json", &entity);
        let command_uri = open("BP/functions/time.mcfunction", "mcfunction", command);
        let client = r#"{"format_version":"1.10.0","minecraft:client_entity":{"description":{"identifier":"demo:goblin","materials":{"default":"demo_glow"}}}}"#;
        let client_uri = open("RP/entity/goblin.json", "json", client);
        let molang_uri = open("BP/a.molang", "molang", "query.");
        analysis.commit_project_now();
        let analysis = &analysis;
        let now = analysis.findings_at(&entity_uri, None).unwrap().1.findings;
        let is_reported = !unknown_in(analysis, &entity_uri, true).is_empty();
        assert_eq!(
            now.iter()
                .any(|finding| finding.rule == "std/schema/unknown-reference"),
            is_reported
        );
        let at = |uri: &str, line, character| {
            let position = lsp_types::Position { line, character };
            let (items, _) = analysis
                .completion_items_at(uri, position, None, true)
                .unwrap();
            items.into_iter().map(|item| item.label).collect::<Vec<_>>()
        };
        let table = entity.find("nope").unwrap() as u32;
        let is_offered = at(&entity_uri, 0, table)
            .iter()
            .any(|label| label.contains("gems"));
        let is_gated = !analysis
            .findings_at(&command_uri, None)
            .unwrap()
            .1
            .findings
            .is_empty();
        let position = (0, client.find("demo_glow").unwrap() as u32 + 1);
        let hover = serde_json::json!({
            "textDocument": {"uri": client_uri},
            "position": {"line": position.0, "character": position.1}
        });
        let hover = analysis.hover(serde_json::from_value(hover).unwrap());
        let is_defined = format!("{hover:?}").contains("GLOW");
        let molang = at(&molang_uri, 0, 6).len();
        ([is_reported, is_offered, is_gated, is_defined], molang)
    };
    let inside = answers(ROOT);
    assert_eq!(inside.0, [true; 4]);
    let outside = answers("file:///elsewhere");
    assert_eq!(outside.0, [false; 4]);
    assert!(outside.1 > inside.1);
}

#[test]
fn functions_have_to_exist_in_the_project() {
    let start = ("BP/functions/demo/start.mcfunction", "say hi");
    let tick = |name: &str| format!(r#"{{"values":["{name}"]}}"#);
    let ticking = "BP/functions/tick.json";
    assert_eq!(unknown(&[(ticking, &tick("demo/start"))]), ["demo/start"]);
    assert_eq!(
        unknown(&[start, (ticking, &tick("demo/strat"))]),
        ["demo/strat"]
    );
    assert!(unknown(&[start, (ticking, &tick("demo/start"))]).is_empty());

    let calls = "function demo/start\nfunction demo/strat\nschedule on_area_loaded add circle ~ ~ ~ 5 demo/stop";
    let caller = ("BP/functions/run.mcfunction", calls);
    let missing = |files: &[(&str, &str)]| {
        let uri = format!("{ROOT}/{}", files.last().unwrap().0);
        let cancelled = Arc::new(AtomicBool::new(false));
        let job = analysis(files).prepare_project_diagnostics(&uri, cancelled);
        run_diagnostics(job.unwrap())
            .findings
            .unwrap()
            .into_iter()
            .map(|finding| finding.message)
            .collect::<Vec<_>>()
    };
    assert_eq!(
        missing(&[start, caller]),
        [
            "Unknown function \"demo/strat\"",
            "Unknown function \"demo/stop\""
        ]
    );
    assert_eq!(missing(&[caller]).len(), 3);
}

#[test]
fn commands_know_the_spawn_eggs_of_entities() {
    let goblin = (GOBLIN, &*looted("loot_tables/entities/zombie.json"));
    let run = "BP/functions/run.mcfunction";
    let findings = |command: &str| {
        let analysis = analysis(&[goblin, (run, command)]);
        let job = analysis
            .prepare_project_diagnostics(&format!("{ROOT}/{run}"), Arc::new(AtomicBool::new(false)))
            .unwrap();
        run_diagnostics(job).findings.unwrap()
    };
    for command in [
        "give @s ITEM",
        r#"give @s "ITEM""#,
        "clear @s ITEM",
        "replaceitem entity @s slot.hotbar 0 ITEM",
        "loot spawn ~ ~ ~ kill @e[c=1] ITEM",
    ] {
        for egg in ["demo:goblin_spawn_egg", "minecraft:pig_spawn_egg"] {
            let command = command.replace("ITEM", egg);
            let found = findings(&command);
            assert!(found.is_empty(), "{command}: {found:?}");
        }
        for egg in ["demo:gobln_spawn_egg", "minecraft:gobln_spawn_egg"] {
            let command = command.replace("ITEM", egg);
            assert_eq!(findings(&command).len(), 1, "{command}");
        }
    }
}

#[test]
fn commands_complete_the_spawn_eggs_of_entities() {
    use salp_mcfunction::SchemaValueProvider;
    let goblin = looted("loot_tables/entities/zombie.json");
    let analysis = analysis(&[(GOBLIN, &goblin)]);
    let index = analysis.project_index().unwrap();
    let catalog = salp_bedrock_catalog::BedrockCatalog::bundled().unwrap();
    let provider =
        crate::mcfunction::LspSchemaValueProvider::from_project_index(Some(&catalog), Some(&index));
    let eggs = |definition: &str| {
        let reference = format!("/data/packages/minecraftBedrock/schema/general/reference/identifiers.json#/definitions/{definition}");
        provider
            .name_page(Some(&reference), &[], "", usize::MAX)
            .unwrap()
            .options
            .into_iter()
            .filter(|option| option.value == "demo:goblin_spawn_egg")
            .count()
    };
    assert_eq!(eggs("item_identifiers"), 1);
    assert_eq!(eggs("entity_identifiers"), 0);
}

#[test]
fn structures_have_to_exist_or_be_saved() {
    let run = "BP/functions/run.mcfunction";
    let hut = ("BP/structures/demo/hut.mcstructure", "");
    let loaded = "structure load demo:hut ~ ~ ~\nstructure delete demo:hut";
    assert_eq!(undeclared("", &[(run, loaded)]), ["demo:hut", "demo:hut"]);
    assert!(undeclared("", &[hut, (run, loaded)]).is_empty());
    assert!(undeclared(
        r#""check":{"definedElsewhere":{"structures":["demo:*"]}}"#,
        &[(run, loaded)]
    )
    .is_empty());
    // Saving one defines it, in the same file or another, under both names.
    let save = "structure save hut ~ ~ ~ ~5 ~5 ~5\n";
    let load = "structure load mystructure:hut ~ ~ ~\nstructure load hut ~ ~ ~";
    assert!(undeclared("", &[(run, &format!("{save}{load}"))]).is_empty());
    for definition in [
        ("BP/functions/save.mcfunction", save),
        (
            "BP/scripts/main.js",
            r#"world.structureManager.createEmpty("mystructure:hut", size);"#,
        ),
        (
            "BP/scripts/main.js",
            r#"dimension.runCommand("structure save hut ~ ~ ~ ~5 ~5 ~5");"#,
        ),
    ] {
        assert!(
            undeclared("", &[definition, (run, load)]).is_empty(),
            "{definition:?}"
        );
    }
    let feature = r#"{"format_version":"1.21.0","minecraft:structure_template_feature":{"description":{"identifier":"demo:hut_feature"},"structure_name":"demo:hut","constraints":{}}}"#;
    let feature = ("BP/features/hut_feature.json", feature);
    assert_eq!(undeclared("", &[feature]), ["demo:hut"]);
    assert!(undeclared("", &[hut, feature]).is_empty());
}

/// A client entity with a `walk` animation, a `dust` particle and the geometry
/// `geometry.<name>`, running `animation.shared` and `controller.animation.shared`.
fn runner(name: &str, short: &str) -> String {
    client(&format!(
        r#""identifier":"demo:{name}","animations":{{"{short}":"animation.shared","control":"controller.animation.shared"}},"geometry":{{"default":"geometry.{name}"}}"#
    ))
}

#[test]
fn names_in_shared_animations_belong_to_what_runs_them() {
    use crate::owner_completion_tests::geometry;
    let controller = |short: &str, locator: &str| {
        format!(
            r#"{{"format_version":"1.10.0","animation_controllers":{{"controller.animation.shared":{{"states":{{"default":{{"animations":["{short}"],"particle_effects":[{{"effect":"","locator":"{locator}"}}]}}}}}}}}}}"#
        )
    };
    let goblin = runner("goblin", "stomp");
    let troll = client(
        r#""identifier":"demo:troll","animations":{"leap":"animation.other"},"geometry":{"default":"geometry.troll"}"#,
    );
    let (goblin_model, troll_model) = (geometry("goblin", "hand"), geometry("troll", "tail"));
    let other = [
        ("RP/entity/goblin.json", goblin.as_str()),
        ("RP/entity/troll.json", troll.as_str()),
        ("RP/models/entity/goblin.geo.json", goblin_model.as_str()),
        ("RP/models/entity/troll.geo.json", troll_model.as_str()),
    ];
    let report = |without: &[&str], more: &[(&str, &str)], short: &str, locator: &str| {
        let source = controller(short, locator);
        let mut files: Vec<_> = other
            .iter()
            .filter(|(path, _)| !without.contains(path))
            .copied()
            .collect();
        files.extend(more);
        files.push(("RP/animation_controllers/shared.json", &source));
        let mut names = unknown(&files);
        names.retain(|name| !name.is_empty());
        names
    };
    assert!(report(&[], &[], "stomp", "hand").is_empty());
    // The troll has both names, but doesn't run the controller.
    assert_eq!(report(&[], &[], "leap", "tail"), ["leap", "tail"]);
    // Vanilla's names don't belong to the goblin either.
    assert_eq!(
        report(&[], &[], "look_at_target", "hand"),
        ["look_at_target"]
    );
    // One of two entities that run it has the name.
    let ogre = runner("troll", "leap");
    let shared = [("RP/entity/ogre.json", ogre.as_str())];
    assert!(report(&[], &shared, "leap", "tail").is_empty());
    // Without the entity, or without its geometry, any entity's name passes.
    assert!(report(&["RP/entity/goblin.json"], &[], "leap", "tail").is_empty());
    assert!(report(&["RP/models/entity/goblin.geo.json"], &[], "stomp", "tail").is_empty());
    assert_eq!(
        report(&["RP/entity/goblin.json"], &[], "laep", "tial"),
        ["laep", "tial"]
    );
}

#[test]
fn names_in_server_controllers_belong_to_the_entities_that_run_them() {
    let entity = |name: &str, animations: &str| {
        format!(
            r#"{{"format_version":"1.21.0","minecraft:entity":{{"description":{{"identifier":"demo:{name}","animations":{{{animations}}}}},"components":{{}}}}}}"#
        )
    };
    let goblin = entity(
        "goblin",
        r#""control":"controller.animation.shared","stomp":"animation.stomp""#,
    );
    let troll = entity("troll", r#""leap":"animation.leap""#);
    let report = |short: &str| {
        let source = format!(
            r#"{{"format_version":"1.10.0","animation_controllers":{{"controller.animation.shared":{{"states":{{"default":{{"animations":["{short}"]}}}}}}}}}}"#
        );
        unknown(&[
            (GOBLIN, &goblin),
            ("BP/entities/troll.json", &troll),
            ("BP/animation_controllers/shared.json", &source),
        ])
    };
    assert!(report("stomp").is_empty());
    assert_eq!(report("leap"), ["leap"]);
}

/// The quick fix lists a name as `salp.check.definedElsewhere` reads it, however a command or
/// an animation spells it.
#[test]
fn declaring_a_reported_name_accepts_it() {
    let rule = spawned("other:zombie");
    let run = "BP/functions/run.mcfunction";
    let animation = r#"{"format_version":"1.10.0","animations":{"animation.goblin.hit":{"animation_length":1,"timeline":{"0.0":["@s other:hit"]}}}}"#;
    for (run, source, expected) in [
        (RULE, rule.as_str(), ("entities", "other:zombie")),
        (run, "function other:run", ("functions", "other/run")),
        (
            run,
            "function other/run.mcfunction",
            ("functions", "other/run"),
        ),
        (
            run,
            "event entity @s other:hit",
            ("entityEvents", "other:hit"),
        ),
        (
            "BP/animations/hit.animation.json",
            animation,
            ("entityEvents", "other:hit"),
        ),
    ] {
        let declared = |declare: &str| {
            let mut snapshot = snapshot(&[(run, source)]);
            snapshot.config_source = format!(
                r#"{{"name":"test","packs":{{"behaviorPack":"BP"}},"salp":{{"check":{{"definedElsewhere":{declare}}}}}}}"#
            );
            let mut analysis = Analysis::try_new().unwrap();
            analysis.install_project(snapshot).unwrap();
            let cancelled = Arc::new(AtomicBool::new(false));
            let job = analysis.prepare_project_diagnostics(&format!("{ROOT}/{run}"), cancelled);
            run_diagnostics(job.unwrap())
                .findings
                .unwrap()
                .into_iter()
                .filter_map(|finding| finding.context.undeclared)
                .collect::<Vec<_>>()
        };
        let found = declared("{}");
        assert_eq!(found.len(), 1, "{source}: {found:?}");
        let (list, name) = (found[0].list.as_str(), found[0].name.as_str());
        assert_eq!((list, name), expected);
        let declare = format!(r#"{{"{list}":["{name}"]}}"#);
        assert!(declared(&declare).is_empty(), "{source}");
    }
}

#[test]
fn commands_may_use_names_a_failed_build_would_add() {
    let run = "BP/functions/run.mcfunction";
    let findings = |built: Option<&salp_source::OutputList>| {
        let mut analysis = analysis(&[
            ("BP/items/gems.gen.js", "throw new Error();"),
            (run, "give @s demo:ruby"),
        ]);
        analysis.set_build(built);
        let cancelled = Arc::new(AtomicBool::new(false));
        let job = analysis.prepare_project_diagnostics(&format!("{ROOT}/{run}"), cancelled);
        run_diagnostics(job.unwrap()).findings.unwrap()
    };
    assert_eq!(findings(Some(&Default::default())).len(), 1);
    assert!(findings(None).is_empty());
}

#[test]
fn events_in_animations_and_controllers_are_checked() {
    let entity = (
        GOBLIN,
        r#"{"format_version":"1.21.0","minecraft:entity":{"description":{"identifier":"demo:goblin"},"events":{"demo:hit":{}}}}"#,
    );
    let animation = |event: &str| {
        (
            "BP/animations/hit.animation.json",
            format!(
                r#"{{"format_version":"1.10.0","animations":{{"animation.goblin.hit":{{"animation_length":1,"timeline":{{"0.0":{event},"0.5":[{event}]}}}}}}}}"#
            ),
        )
    };
    let controller = |event: &str| {
        (
            "BP/animation_controllers/hit.json",
            format!(
                r#"{{"format_version":"1.10.0","animation_controllers":{{"controller.animation.goblin":{{"states":{{"default":{{"on_entry":[{event}],"on_exit":[{event}]}}}}}}}}}}"#
            ),
        )
    };
    let report = |(path, source): (&str, String)| {
        let analysis = analysis(&[entity, (path, &source)]);
        let cancelled = Arc::new(AtomicBool::new(false));
        let job = analysis.prepare_project_diagnostics(&format!("{ROOT}/{path}"), cancelled);
        let findings = run_diagnostics(job.unwrap()).findings.unwrap();
        findings
            .into_iter()
            .map(|finding| (finding.rule.to_string(), finding.message))
            .collect::<Vec<_>>()
    };
    for accepted in ["@s demo:hit", "/say hi", "variable.hit = 1;", ""] {
        let event = format!("\"{accepted}\"");
        assert_eq!(report(animation(&event)), [], "{accepted}");
        assert_eq!(report(controller(&event)), [], "{accepted}");
    }
    for found in [
        report(animation(r#""@s demo:hti""#)),
        report(controller(r#""@s demo:hti""#)),
    ] {
        assert_eq!(found.len(), 2, "{found:?}");
        for (rule, message) in found {
            assert_eq!(rule, "std/schema/unknown-reference", "{message}");
            assert!(message.contains("@s demo:hti"), "{message}");
        }
    }
}

#[test]
fn events_in_animations_belong_to_the_entities_that_run_them() {
    let entity = |name: &str, runs: &str| {
        format!(
            r#"{{"format_version":"1.21.0","minecraft:entity":{{"description":{{"identifier":"demo:{name}","animations":{{"control":"{runs}"}}}},"events":{{"demo:{name}_hit":{{}}}}}}}}"#
        )
    };
    let runs_both = r#"controller.animation.shared","attack":"animation.shared"#;
    let (goblin, troll) = (
        entity("goblin", runs_both),
        entity("troll", "animation.other"),
    );
    let ogre = entity("ogre", runs_both);
    let all = [
        (GOBLIN, goblin.as_str()),
        ("BP/entities/troll.json", &troll),
        ("BP/entities/ogre.json", &ogre),
    ];
    let report = |entities: &[(&str, &str)], event: &str| {
        let animation = format!(
            r#"{{"format_version":"1.10.0","animations":{{"animation.shared":{{"timeline":{{"0.0":"{event}"}}}}}}}}"#
        );
        let controller = format!(
            r#"{{"format_version":"1.10.0","animation_controllers":{{"controller.animation.shared":{{"states":{{"default":{{"on_entry":["{event}"]}}}}}}}}}}"#
        );
        [
            ("BP/animations/shared.json", animation),
            ("BP/animation_controllers/shared.json", controller),
        ]
        .iter()
        .flat_map(|(path, source)| {
            let mut files = entities.to_vec();
            files.push((path, source));
            unknown(&files)
        })
        .collect::<Vec<_>>()
    };
    let nothing: [&str; 0] = [];
    for accepted in ["@s demo:goblin_hit", "/say hi", "variable.hit = 1;"] {
        assert_eq!(report(&all[..2], accepted), nothing, "{accepted}");
    }
    // The troll has the event, but runs neither.
    let event = "@s demo:troll_hit";
    assert_eq!(report(&all[..2], event), [event, event]);
    // One of two entities that run them has it.
    assert_eq!(report(&all, "@s demo:ogre_hit"), nothing);
    // Any entity's event passes while nothing runs them.
    assert_eq!(report(&all[1..2], event), nothing);
}
