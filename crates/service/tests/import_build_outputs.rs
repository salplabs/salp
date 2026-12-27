//! What an entity `@import`s reaches the importing entity's completions and
//! diagnostics once a development build publishes its outputs.
#![cfg(all(feature = "build", feature = "language", feature = "native"))]

use std::sync::Arc;

use salp_fs::MemFs;
use salp_project::{BuildOptions, MemoryOutputState, ProjectBuildHost};
use salp_project_config::BuildMode;

const ROOT: &str = "file:///workspace";
const CONFIG: &str = r#"{
    "name": "imports",
    "namespace": "demo",
    "packs": { "behaviorPack": "BP", "resourcePack": "RP" },
    "salp": { "build": { "loaders": [{ "name": "json", "include": ["**/*.json"] }] } }
}"#;
const PLAYER_PATH: &str = "BP/entities/player.json";
/// Outside the entity folder: only the player's build output declares what
/// it holds.
const PART_PATH: &str = "BP/parts/part.json";
const CLIENT_PATH: &str = "RP/entity/player.entity.json";

/// Like the vanilla player: property filters on another entity (`other`), a
/// vanilla one, a project one and a misspelled one, besides filters on its
/// own and on imported properties. `by_import` is a group and `on_import` an
/// event only the imported event uses. A misspelled subject is not taken
/// for another entity.
const PLAYER: &str = r#"/* @import(../parts/part.json) */
{
	"format_version": "1.21.0",
	"minecraft:entity": {
		"description": {
			"identifier": "minecraft:player",
			"properties": {
				"demo:own": { "type": "enum", "values": ["a", "b"], "default": "a" }
			}
		},
		"component_groups": {
			"own_group": { "minecraft:health": { "value": 20 } },
			"by_import": { "minecraft:health": { "value": 30 } }
		},
		"components": {
			"minecraft:environment_sensor": {
				"triggers": [
					{ "filters": { "test": "enum_property", "domain": "demo:own", "value": "b" }, "event": "own_event" },
					{ "filters": { "test": "enum_property", "domain": "demo:imported", "value": "on" }, "event": "own_event" },
					{ "filters": { "test": "enum_property", "subject": "other", "domain": "minecraft:sulfur_cube_archetype", "value": "bouncy" }, "event": "own_event" },
					{ "filters": { "any_of": [
						{ "test": "has_property", "subject": "target", "value": "demo:imported" },
						{ "test": "bool_property", "subject": "other", "domain": "demo:typo" },
						{ "test": "bool_property", "subject": "Self", "domain": "demo:nope" }
					] }, "event": "own_event" },
					{ "filters": { "test": "enum_property", "subject": "self", "domain": "demo:undeclared", "value": "x" }, "event": "own_event" }
				]
			}
		},
		"events": {
			"own_event": {
				"add": { "component_groups": [ "own_group", "" ] },
				"set_property": { "demo:own": "q.property('')" }
			},
			"on_import": {}
		}
	}
}"#;

const PART: &str = r#"{
	"format_version": "1.21.0",
	"minecraft:entity": {
		"description": {
			"properties": {
				"demo:imported": { "type": "enum", "values": ["on", "off"], "default": "off", "client_sync": true }
			}
		},
		"component_groups": {
			"imported_group": { "minecraft:health": { "value": 40 } }
		},
		"events": {
			"imported_event": {
				"add": { "component_groups": ["by_import", "imported_group"] },
				"trigger": "on_import"
			}
		}
	}
}"#;

/// Reads the player's synced properties while the player file is closed.
const CLIENT: &str = r#"{
	"format_version": "1.10.0",
	"minecraft:client_entity": {
		"description": {
			"identifier": "minecraft:player",
			"scripts": { "pre_animation": ["v.mode = q.property('');"] }
		}
	}
}"#;

fn position_after(text: &str, needle: &str) -> lsp_types::Position {
    let before = &text[..text.find(needle).unwrap() + needle.len()];
    let line = before.matches('\n').count() as u32;
    let column = before.rsplit('\n').next().unwrap().len() as u32;
    lsp_types::Position::new(line, column)
}

/// Property name findings and hints about `by_import` and `on_import`, with
/// their severity, sorted. The placeholder group (`""`) is left out.
fn findings(findings: &[salp_analysis::Finding]) -> Vec<String> {
    let mut found = findings
        .iter()
        .filter(|finding| {
            !finding.message.ends_with("found \"\".")
                && ["\"demo:", "sulfur", "by_import", "on_import"]
                    .iter()
                    .any(|needle| finding.message.contains(needle))
        })
        .map(|finding| format!("{:?}: {}", finding.severity, finding.message))
        .collect::<Vec<_>>();
    found.sort();
    found
}

fn completions(
    analysis: &salp_analysis::Analysis,
    uri: &str,
    text: &str,
    after: &str,
) -> Vec<String> {
    let (items, _) = analysis
        .completion_items_at(uri, position_after(text, after), None, false)
        .unwrap();
    items
        .iter()
        .map(|item| item.label.trim_matches(['"', '\'']).to_owned())
        .collect()
}

fn assert_contains(labels: &[String], expected: &[&str]) {
    for label in expected {
        assert!(
            labels.iter().any(|held| held == label),
            "{label}: {labels:?}"
        );
    }
}

#[test]
fn imported_entity_parts_reach_completions_and_diagnostics() {
    let runtime = tokio::runtime::Runtime::new().unwrap();
    let pipeline = salp_std::BuiltinPipeline::new();
    let config = salp_project_config::parse_project_config(CONFIG).unwrap();
    let files = [
        (PLAYER_PATH, PLAYER),
        (PART_PATH, PART),
        (CLIENT_PATH, CLIENT),
    ];
    let source = Arc::new(MemFs::with_files(
        files.map(|(path, text)| (path.to_owned(), text.as_bytes().to_vec())),
    ));
    let (_, build) = runtime
        .block_on(ProjectBuildHost::start(
            source,
            Arc::new(MemFs::new()),
            &config,
            BuildOptions {
                mode: BuildMode::Debug,
                targets: salp_project_config::TargetPlan::folder("out"),
                memory_outputs: Some(Arc::new(MemoryOutputState::default())),
                no_cache: true,
                ..Default::default()
            },
            &pipeline,
        ))
        .unwrap();
    let store = salp_analysis::ArtifactStore::new();
    let mut analysis = salp_analysis::Analysis::try_new().unwrap();
    analysis.share_artifacts(Arc::clone(&store), Some("editor".into()));
    analysis
        .install_project(salp_analysis::WorkspaceSnapshot {
            root_uri: ROOT.into(),
            config_source: CONFIG.into(),
            files: files
                .iter()
                .map(|(path, text)| salp_analysis::WorkspaceFileEntry {
                    bytes: None,
                    path: (*path).into(),
                    source: (*text).into(),
                })
                .collect(),
            revision: 0,
        })
        .unwrap();
    let uri = format!("{ROOT}/{PLAYER_PATH}");
    let client = format!("{ROOT}/{CLIENT_PATH}");
    analysis.open_document(client.clone(), "json".into(), 1, CLIENT.into(), false);

    let (outputs, documents) = build.effective_outputs(false);
    store.publish_outputs(
        store.begin_outputs(),
        salp_analysis::OutputProvenance::Development {
            config: CONFIG.into(),
            editor: Some("editor".into()),
        },
        outputs,
        &documents,
    );
    assert!(
        analysis.commit_project_now(),
        "the index adopts the outputs"
    );

    let molang = "q.property('";
    // The client entity reads the closed player's build output.
    assert_contains(
        &completions(&analysis, &client, CLIENT, molang),
        &["demo:imported"],
    );
    analysis.open_document(uri.clone(), "json".into(), 1, PLAYER.into(), false);

    let groups = r#""own_group", ""#;
    assert_contains(
        &completions(&analysis, &uri, PLAYER, groups),
        &["own_group", "imported_group"],
    );
    assert_contains(
        &completions(&analysis, &uri, PLAYER, molang),
        &["demo:own", "demo:imported"],
    );

    // Open editor and project check agree: imported properties are known,
    // undeclared own ones are errors, another entity's properties only warn
    // when no project or vanilla entity declares them, and what the imported
    // event uses is not reported unused.
    let expected = vec![
        r#"Error: Expected one of "demo:imported" or "demo:own"; found "demo:undeclared"."#,
        r#"Warning: No project or vanilla entity declares property "demo:typo"."#,
    ];
    let open_findings = |analysis: &salp_analysis::Analysis| {
        findings(&analysis.findings_at(&uri, None).unwrap().1.findings)
    };
    let project_findings = |analysis: &mut salp_analysis::Analysis| {
        let project = analysis
            .prepare_lint(&[PLAYER_PATH.to_owned()])
            .run()
            .unwrap();
        findings(&project[0].findings)
    };
    assert_eq!(open_findings(&analysis), expected);
    assert_eq!(project_findings(&mut analysis), expected);

    // An edit makes the output stale. Until the next build, the editor and
    // the project check keep what the import added beside the edit's facts,
    // and other entities' filters still find the imported property.
    let edited = PLAYER.replace(
        r#""own_group": { "minecraft:health": { "value": 20 } },"#,
        r#""own_group": { "minecraft:health": { "value": 20 } }, "new_group": {},"#,
    );
    let change = analysis
        .prepare_document_change(
            &uri,
            2,
            vec![salp_analysis::DocumentContentChange {
                range: None,
                text: edited.clone(),
            }],
        )
        .unwrap();
    analysis.apply_document_change(change, false);
    analysis.commit_project_now();
    assert_contains(
        &completions(&analysis, &uri, &edited, groups),
        &["own_group", "new_group", "imported_group"],
    );
    assert_contains(
        &completions(&analysis, &uri, &edited, molang),
        &["demo:own", "demo:imported"],
    );
    // The next build may add the property that only warns.
    let waiting = &expected[..1];
    assert_eq!(open_findings(&analysis), waiting);
    assert_eq!(project_findings(&mut analysis), waiting);
}
