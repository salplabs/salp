//! Manual probe: visual-editor schema batches on a large entity before and after an edit.
//! Reports observations, never timing assertions.
use salp_analysis::{Analysis, WorkspaceFileEntry, WorkspaceSnapshot};
use std::time::Instant;

const URI: &str = "file:///salp/workspace/BP/entities/large.json";

fn components(index: usize, health: usize) -> serde_json::Value {
    serde_json::json!({
        "minecraft:health": {"value": health, "max": health},
        "minecraft:movement": {"value": 0.25},
        "minecraft:navigation.walk": {"can_path_over_water": true, "avoid_damage_blocks": true},
        "minecraft:collision_box": {"width": 0.6, "height": 1.9},
        "minecraft:behavior.random_stroll": {"priority": 7, "speed_multiplier": 1},
        "minecraft:behavior.nearest_attackable_target": {"priority": 2, "must_see": true, "entity_types": [{"filters": {"any_of": [{"test": "is_family", "subject": "other", "value": "player"}]}, "max_dist": 35}]},
        "minecraft:environment_sensor": {"triggers": [{"filters": {"all_of": [{"test": "is_underwater", "subject": "self", "value": true}]}, "event": format!("ev_{index}")}]},
        "minecraft:damage_sensor": {"triggers": [{"cause": "fall", "deals_damage": "no"}]},
        "minecraft:timer": {"looping": false, "time": [10, 30], "time_down_event": {"event": format!("ev_{index}")}},
        "minecraft:type_family": {"family": ["zombie", "undead", "monster", "mob"]},
        "minecraft:loot": {"table": "loot_tables/entities/zombie.json"}
    })
}

fn source(health: usize) -> String {
    source_with_version(health, "1.21.0")
}

fn source_with_version(health: usize, format_version: &str) -> String {
    let mut groups = serde_json::Map::new();
    let mut events = serde_json::Map::new();
    for index in 0..60 {
        groups.insert(format!("grp_{index}"), components(index, 20));
        events.insert(
            format!("ev_{index}"),
            serde_json::json!({"sequence": [{"filters": {"test": "has_component", "operator": "!=", "value": "minecraft:is_baby"}, "add": {"component_groups": [format!("grp_{index}")]}}]}),
        );
    }
    serde_json::to_string_pretty(&serde_json::json!({
        "format_version": format_version,
        "minecraft:entity": {
            "description": {"identifier": "probe:large", "is_spawnable": true},
            "component_groups": groups,
            "components": components(999, health),
            "events": events
        }
    }))
    .unwrap()
}

fn batch(analysis: &Analysis, label: &str, pointers: &[&str]) {
    let start = Instant::now();
    let mut job = analysis
        .prepare_json_editor_models(
            URI,
            pointers
                .iter()
                .map(|pointer| (*pointer).to_owned())
                .collect(),
            false,
            std::env::var_os("PROBE_VALIDATE").is_none(),
        )
        .unwrap();
    let mut steps = Vec::new();
    loop {
        let step = Instant::now();
        if !job.run_next().unwrap() {
            break;
        }
        steps.push(step.elapsed().as_micros());
    }
    println!(
        "{}",
        serde_json::json!({"case": label, "totalMicros": start.elapsed().as_micros(), "stepMicros": steps})
    );
}

fn main() {
    let first = source(20);
    println!("sourceBytes {}", first.len());
    if std::env::var_os("PROBE_UNSEEDED").is_some() {
        let mut unseeded = Analysis::try_new().unwrap();
        unseeded.open_document(URI.into(), "json".into(), 1, first.as_str().into(), true);
        let start = Instant::now();
        let mut job = unseeded
            .prepare_json_editor_models(
                URI,
                vec![String::new(), "/minecraft:entity/components".into()],
                false,
                true,
            )
            .unwrap();
        while job.run_next().unwrap() {}
        let models = job.into_models();
        println!(
            "{}",
            serde_json::json!({"case": "unseeded", "totalMicros": start.elapsed().as_micros(),
                "answered": models.iter().map(|model| model.as_ref().map(|model| model.properties.len())).collect::<Vec<_>>()})
        );
    }
    let mut analysis = Analysis::try_new().unwrap();
    analysis
        .install_project(WorkspaceSnapshot {
            root_uri: "file:///salp/workspace".into(),
            config_source:
                r#"{"name":"Probe","targetVersion":"1.21.0","packs":{"behaviorPack":"BP"}}"#.into(),
            files: vec![WorkspaceFileEntry {
                bytes: None,
                path: "BP/entities/large.json".into(),
                source: salp_revision::Revision::from(first.as_str()),
            }],
            revision: 0,
        })
        .unwrap();
    analysis.open_document(URI.into(), "json".into(), 1, first.as_str().into(), true);
    let visible = [
        "",
        "/minecraft:entity",
        "/minecraft:entity/description",
        "/minecraft:entity/component_groups",
        "/minecraft:entity/component_groups/grp_0",
        "/minecraft:entity/component_groups/grp_0/minecraft:health",
        "/minecraft:entity/component_groups/grp_0/minecraft:movement",
        "/minecraft:entity/components",
        "/minecraft:entity/events",
    ];
    if std::env::var_os("PROBE_DIAGNOSTICS").is_some() {
        let runs = std::env::var("PROBE_DIAG_RUNS")
            .ok()
            .and_then(|runs| runs.parse().ok())
            .unwrap_or(3);
        for run in 0..runs {
            let start = Instant::now();
            let job = analysis
                .prepare_document_diagnostics(URI, Default::default())
                .unwrap();
            let result = salp_analysis::run_diagnostics(job);
            if let Some(path) = std::env::var_os("PROBE_DUMP_FINDINGS").filter(|_| run == 0) {
                std::fs::write(path, format!("{:#?}", result.findings)).unwrap();
            }
            println!(
                "{}",
                serde_json::json!({"case": format!("diagnostics-{run}"), "totalMicros": start.elapsed().as_micros(), "findings": result.findings.as_ref().map(|findings| findings.len())})
            );
            let edited = source(30 + run);
            analysis.open_document(
                URI.into(),
                "json".into(),
                10 + run as i32,
                edited.as_str().into(),
                true,
            );
        }
    }
    if std::env::var_os("PROBE_COLD_LOOP").is_some() {
        for run in 0..40 {
            let edited = source_with_version(20, &format!("1.21.{run}"));
            analysis.open_document(
                URI.into(),
                "json".into(),
                100 + run,
                edited.as_str().into(),
                true,
            );
            let start = Instant::now();
            let job = analysis
                .prepare_document_diagnostics(URI, Default::default())
                .unwrap();
            let _ = salp_analysis::run_diagnostics(job);
            println!(
                "{}",
                serde_json::json!({"case": format!("cold-validator-{run}"), "totalMicros": start.elapsed().as_micros()})
            );
        }
    }
    batch(&analysis, "cold", &visible);
    batch(&analysis, "warm", &visible);
    let edits = std::env::var("PROBE_EDITS")
        .ok()
        .and_then(|value| value.parse().ok())
        .unwrap_or(3);
    for version in 2..2 + edits {
        let edited = source(20 + version as usize);
        analysis.open_document(
            URI.into(),
            "json".into(),
            version,
            edited.as_str().into(),
            true,
        );
        batch(&analysis, &format!("after-edit-{version}"), &visible);
    }
}
