//! Unreferenced entity events and component groups across project files.
use crate::{Analysis, Severity, WorkspaceFileEntry, WorkspaceSnapshot};
use serde_json::json;

const ROOT: &str = "file:///entity-lints";
// A space makes the document URI percent-encoded.
const ENTITY: &str = "BP/entities/my cow.json";

fn entity_uri() -> String {
    format!("{ROOT}/{}", ENTITY.replace(' ', "%20"))
}

fn entity() -> String {
    json!({"format_version":"1.21.0","minecraft:entity":{
        "description":{"identifier":"demo:cow"},
        "component_groups":{
            "grp_added":{},"grp_removed":{},"grp_orphan":{},"grp_kept":{},"grp_transformed":{}
        },
        "components":{
            "minecraft:timer":{"time":1,"time_down_event":{"event":"demo:grow"}},
            "minecraft:admire_item":{"duration":5,"spawn_event":"demo:via_admire"},
            "minecraft:rideable":{"seat_count":1,"on_rider_enter_event":"demo:via_rider_enter"},
            "minecraft:on_equipment_changed":{"slots":[{"slot":"slot.armor.head","on_equip":"demo:via_equip"}]}
        },
        "events":{
            "minecraft:entity_spawned":{"add":{"component_groups":["grp_added"]}},
            "demo:grow":{"sequence":[{"remove":{"component_groups":["grp_removed"]}},{"trigger":"demo:chained"}]},
            "demo:chained":{},
            "demo:via_function":{},
            "demo:via_controller":{},
            "demo:via_script":{},
            "demo:via_module":{},
            "demo:via_summon":{},
            "demo:via_dialogue":{},
            "demo:via_transformation":{},
            "demo:via_spawn_entity":{},
            "demo:via_herd":{},
            "demo:via_permute":{},
            "demo:via_rider":{},
            "demo:via_summon_choice":{},
            "demo:via_herd_leader":{},
            "demo:via_spawn_script":{},
            "demo:via_admire":{},
            "demo:via_rider_enter":{},
            "demo:via_equip":{},
            "demo:via_volume":{},
            "demo:via_egg":{},
            "demo:via_ride_command":{},
            "demo:via_spawn_option":{},
            "demo:kept":{},
            "demo:orphan":{}
        }
    }})
    .to_string()
}

/// Another entity that becomes the cow, adding a group and running an event,
/// and spawns, summons and rides it with events.
fn zombie() -> String {
    json!({"format_version":"1.21.0","minecraft:entity":{
        "description":{"identifier":"demo:zombie"},
        // Its own group of the name it adds to the cow: the cow's use
        // is not the zombie's.
        "component_groups":{"grp_transformed":{}},
        "components":{
            "minecraft:addrider":{"entity_type":"demo:cow","spawn_event":"demo:via_rider"},
            "minecraft:behavior.summon_entity":{"summon_choices":[{"sequence":[
                {"entity_type":"demo:cow","summon_event":"demo:via_summon_choice"}
            ]}]},
            "minecraft:transformation":{
                "into":"demo:cow<demo:via_transformation>",
                "add":{"component_groups":["grp_transformed"]}
            },
            "minecraft:spawn_entity":{"entities":[
                {"spawn_entity":"demo:cow","spawn_event":"demo:via_spawn_entity"}
            ]}
        }
    }})
    .to_string()
}

fn config(keep: &[&str]) -> String {
    json!({
        "name": "Entity",
        "packs": {"behaviorPack": "BP", "resourcePack": "RP"},
        "salp": {"check": {"usedElsewhere": keep}}
    })
    .to_string()
}

fn analysis() -> Analysis {
    analysis_with(&[])
}

fn analysis_with(more: &[(&str, &str)]) -> Analysis {
    let controller =
        json!({"format_version":"1.10.0","animation_controllers":{"controller.animation.cow":{
            "states":{"default":{"on_entry":["@s demo:via_controller"]}}
        }}})
        .to_string();
    let files = [
        (ENTITY, entity()),
        ("BP/functions/grow.mcfunction", "event entity @e[type=demo:cow] demo:via_function\nsummon demo:cow ~ ~ ~ 0 0 demo:via_summon\nride @p summon_rider demo:cow demo:via_ride_command\n".to_owned()),
        ("BP/animation_controllers/cow.json", controller),
        ("BP/dialogue/cow.json", json!({"format_version":"1.17","minecraft:npc_dialogue":{"scenes":[{
            "scene_tag":"cow","buttons":[{"name":"Grow","commands":["/event entity @initiator demo:via_dialogue"]}]
        }]}}).to_string()),
        ("BP/scripts/module.mts", "import { Entity } from '@minecraft/server';\nexport const grow = (entity: Entity): void => entity.triggerEvent('demo:via_module');\n".to_owned()),
        ("BP/scripts/main.js", "import { world } from '@minecraft/server';\nworld.getDimension('overworld').getEntities()[0].triggerEvent('demo:via_script');\nworld.getDimension('overworld').spawnEntity('demo:cow<demo:via_spawn_script>', { x: 0, y: 0, z: 0 });\nworld.getDimension('overworld').spawnEntity('demo:cow', { x: 0, y: 0, z: 0 }, { spawnEvent: 'demo:via_spawn_option' });\n".to_owned()),
        ("BP/entities/zombie.json", zombie()),
        ("BP/spawn_rules/cow.json", json!({"format_version":"1.8.0","minecraft:spawn_rules":{
            "description":{"identifier":"demo:cow","population_control":"animal"},
            "conditions":[{
                "minecraft:herd":{"min_size":2,"max_size":4,"event":"demo:via_herd",
                    "initial_event":"demo:via_herd_leader","initial_event_count":1},
                "minecraft:permute_type":[{"weight":10,"entity_type":"demo:cow<demo:via_permute>"}]
            }]
        }}).to_string()),
        ("BP/volumes/pen.json", json!({"format_version":"1.17.0","minecraft:volume":{
            "description":{"identifier":"demo:pen"},
            "components":{"minecraft:on_actor_enter":{"on_enter":[
                {"event":"demo:via_volume","target":"other"}
            ]}}
        }}).to_string()),
        ("BP/items/cow_egg.json", json!({"format_version":"1.21.0","minecraft:item":{
            "description":{"identifier":"demo:cow_egg"},
            "components":{"minecraft:entity_placer":{"entity":"demo:cow<demo:via_egg>"}}
        }}).to_string()),
    ];
    let mut analysis = Analysis::try_new().unwrap();
    analysis
        .install_project(WorkspaceSnapshot {
            root_uri: ROOT.into(),
            config_source: config(&["BP/entities/my cow.json#demo:kept", "**#grp_kept"]),
            files: files
                .into_iter()
                .chain(
                    more.iter()
                        .map(|(path, source)| (*path, (*source).to_owned())),
                )
                .map(|(path, source)| WorkspaceFileEntry {
                    bytes: None,
                    path: path.into(),
                    source: source.into(),
                })
                .collect(),
            revision: 0,
        })
        .unwrap();
    analysis
}

fn unreferenced(analysis: &mut Analysis) -> Vec<(String, String)> {
    let (_, file) = analysis.findings_at(&entity_uri(), None).unwrap();
    let mut found: Vec<_> = file
        .findings
        .iter()
        .filter(|finding| finding.rule.starts_with("std/entity/"))
        .map(|finding| {
            assert_eq!(finding.severity, Severity::Hint);
            let name = &file.source[finding.range.clone()];
            (finding.rule.clone(), name.trim_matches('"').to_owned())
        })
        .collect();
    found.sort();
    found
}

#[test]
fn reports_only_events_and_groups_nothing_uses() {
    let mut analysis = analysis();
    let uri = entity_uri();
    analysis.open_document(uri.clone(), "json".into(), 1, entity(), false);
    assert_eq!(
        unreferenced(&mut analysis),
        [
            (
                "std/entity/unreferenced-component-group".into(),
                "grp_orphan".into()
            ),
            ("std/entity/unreferenced-event".into(), "demo:orphan".into()),
        ]
    );
    let (_, file) = analysis.findings_at(&uri, None).unwrap();
    let event = file
        .findings
        .iter()
        .find(|finding| finding.rule == "std/entity/unreferenced-event")
        .unwrap();
    assert!(event
        .message
        .contains("Scripts in this project may still trigger it"));
    assert!(event.help.as_deref().unwrap().contains(
        "`\"BP/entities/my cow.json#demo:orphan\"` to `salp.check.usedElsewhere` in config.json"
    ));

    // A use removed in another file, and a keep entry removed, show up.
    analysis.apply_workspace_file_change("BP/functions/grow.mcfunction", Some("say hi\n"), None);
    analysis.apply_workspace_file_change("config.json", Some(&config(&["**#grp_kept"])), None);
    analysis.commit_project_now();
    let names: Vec<_> = unreferenced(&mut analysis)
        .into_iter()
        .map(|(_, name)| name)
        .collect();
    assert_eq!(
        names,
        [
            "grp_orphan",
            "demo:kept",
            "demo:orphan",
            "demo:via_function",
            "demo:via_ride_command",
            "demo:via_summon"
        ]
    );
}

#[test]
fn transformation_groups_count_for_the_entity_they_transform_into() {
    let mut analysis = analysis();
    let uri = format!("{ROOT}/BP/entities/zombie.json");
    analysis.open_document(uri.clone(), "json".into(), 1, zombie(), false);
    let (_, file) = analysis.findings_at(&uri, None).unwrap();
    let groups: Vec<_> = file
        .findings
        .iter()
        .filter(|finding| finding.rule == "std/entity/unreferenced-component-group")
        .map(|finding| {
            file.source[finding.range.clone()]
                .trim_matches('"')
                .to_owned()
        })
        .collect();
    assert_eq!(groups, ["grp_transformed"]);
}

#[test]
fn a_translation_key_in_the_keep_list_is_not_used_there() {
    const LANG: &str = "RP/texts/en_US.lang";
    const KEY: &str = "item.demo:gone.name=Gone\n";
    let mut analysis = Analysis::try_new().unwrap();
    analysis
        .install_project(WorkspaceSnapshot {
            root_uri: ROOT.into(),
            config_source: config(&[]),
            files: vec![WorkspaceFileEntry {
                bytes: None,
                path: LANG.into(),
                source: KEY.into(),
            }],
            revision: 0,
        })
        .unwrap();
    let uri = format!("{ROOT}/{LANG}");
    analysis.open_document(uri.clone(), "lang".into(), 1, KEY.into(), false);
    let mut findings = |keep: &[&str]| {
        let config_uri = format!("{ROOT}/config.json");
        analysis.open_document(config_uri, "json".into(), 1, config(keep), false);
        analysis.apply_workspace_file_change("config.json", Some(&config(keep)), None);
        analysis.commit_project_now();
        let (_, file) = analysis.findings_at(&uri, None).unwrap();
        let rules = file.findings.iter().map(|finding| finding.rule.as_str());
        rules
            .filter(|rule| *rule == "std/lang/unreferenced-key")
            .count()
    };
    assert_eq!(findings(&[]), 1);
    assert_eq!(findings(&["!RP/texts/*.lang#item.demo:gone.name"]), 1);
    assert_eq!(findings(&["RP/texts/*.lang#item.demo:gone.name"]), 0);
}

/// What a build may still use or declare is not reported as missing, in the
/// kinds of files it can add to only.
#[test]
fn findings_wait_for_what_a_build_may_add() {
    let filter = r#"{"format_version":"1.21.0","minecraft:entity":{"description":{"identifier":"demo:pig"},"components":{"minecraft:behavior.nearest_attackable_target":{"entity_types":[{"filters":{"test":"bool_property","subject":"other","domain":"demo:angry"}}]}}}}"#;
    let rules =
        |source: &str, text: &str, built: Option<Option<&[salp_source::EffectiveOutput]>>| {
            let mut analysis = analysis_with(&[
                (source, text),
                ("BP/entities/pig.json", filter),
                ("BP/loot_tables/unused.json", r#"{"pools":[]}"#),
            ]);
            if let Some(built) = built {
                analysis.set_build(built);
            }
            let pig = format!("{ROOT}/BP/entities/pig.json");
            for (uri, text) in [(entity_uri(), entity()), (pig.clone(), filter.to_owned())] {
                analysis.open_document(uri, "json".into(), 1, text, false);
            }
            let mut rules: Vec<_> = unreferenced(&mut analysis)
                .into_iter()
                .map(|(rule, _)| rule)
                .collect();
            let (_, file) = analysis.findings_at(&pig, None).unwrap();
            let findings = file.findings.iter().map(|finding| finding.rule.clone());
            rules.extend(findings.filter(|rule| rule.starts_with("std/entity/")));
            let (unused, _) = analysis.unused_files();
            rules.extend(unused.into_iter().map(|file| file.kind));
            rules
        };
    let event = "std/entity/unreferenced-event";
    let group = "std/entity/unreferenced-component-group";
    let property = "std/entity/unknown-property";
    let all = [group, event, property, "animationController", "lootTable"];
    let generator = ("BP/entities/more.gen.ts", "export default {}");
    assert_eq!(rules("BP/notes.txt", "", None), all);
    assert!(rules(generator.0, generator.1, None).is_empty());
    assert!(rules(generator.0, generator.1, Some(None)).is_empty());
    assert_eq!(rules(generator.0, generator.1, Some(Some(&[]))), all);

    // A transformed item can run an event, but not change an entity.
    let item = r#"/* @import(./base.json) */ {"minecraft:item":{"description":{"identifier":"demo:wand"}}}"#;
    assert_eq!(rules("BP/items/wand.json", item, None), [group, property]);
    // JSON UI names textures and other files in its text.
    let ui = r#"/* @import(./base.json) */ {"namespace":"hud"}"#;
    assert_eq!(rules("RP/ui/hud.json", ui, None), [group, event, property]);
    // JSON UI variables are no transforms, and models use nothing.
    let ui = r#"{"namespace":"hud","panel":{"$size":[1,1],"size":"$size"}}"#;
    assert_eq!(rules("RP/ui/hud.json", ui, None), all);
    assert_eq!(rules("RP/models/cow.bbmodel", "{}", None), all);
}
