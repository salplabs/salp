//! Protocol scheduling and integration tests over the public analysis boundary.
use crate::dispatcher::Dispatcher;
use crate::{WorkspaceFileEntry, WorkspaceSnapshot};
use serde_json::{json, Value};
use std::collections::{BTreeMap, BTreeSet};
use std::time::Duration;

#[cfg(not(target_arch = "wasm32"))]
#[test]
fn unsaved_custom_block_override_refreshes_open_vanilla_domain_diagnostics() {
    let path = "BP/functions/states.mcfunction";
    let uri = format!("file:///salp/project/{path}");
    let command = "setblock ~ ~ ~ oak_log[\"open_bit\"=true]";
    let mut snapshot = workspace_with(&[(path, command)]);
    snapshot.config_source = config_with_target("1.26.50");
    let mut server = Dispatcher::with_workspace(snapshot).unwrap();
    server.handle_deferred(json!({
        "jsonrpc": "2.0", "method": "textDocument/didOpen",
        "params": {"textDocument": {
            "uri": uri, "languageId": "mcfunction", "version": 1, "text": command
        }}
    }));
    let unknown = |values: &[Value]| {
        values.iter().any(|diagnostic| {
            diagnostic["message"]
                .as_str()
                .is_some_and(|message| message.contains("Unknown block state"))
        })
    };
    assert!(unknown(&drain_published(&mut server)[&uri]));
    let block_uri = "file:///salp/project/BP/blocks/override.json";
    open_json_deferred(
        &mut server,
        block_uri,
        r#"{"format_version":"1.21.0","minecraft:block":{"description":{"identifier":"minecraft:oak_log","states":{"open_bit":[true,false]}}}}"#,
    );
    // Match the real service's early input capture before its diagnostic poll.
    server.typescript_sources();
    let updated = drain_published(&mut server);
    assert!(!unknown(
        updated.get(&uri).expect("cross-file diagnostics refreshed")
    ));
    // Keep the identifier and state name but remove the value in use.
    let changed = json!({"format_version":"1.21.0", "minecraft:block":{
        "description":{"identifier":"minecraft:oak_log","states":{"open_bit":[false]}}
    }});
    server.handle_deferred(json!({
        "method":"textDocument/didChange",
        "params":{"textDocument":{"uri":block_uri,"version":2},
                  "contentChanges":[{"text":changed.to_string()}]}
    }));
    let updated = drain_published(&mut server);
    assert!(updated[&uri].iter().any(|d| d["message"]
        .as_str()
        .is_some_and(|m| m.contains("Unknown value true"))));
    server.handle_deferred(
        json!({"method":"textDocument/didClose","params":{"textDocument":{"uri":block_uri}}}),
    );
    assert!(unknown(&drain_published(&mut server)[&uri]));
}

#[test]
fn replacing_a_snapshot_replaces_declared_names() {
    let snapshot = |prefix: &str| WorkspaceSnapshot {
        root_uri: "file:///salp/test".into(),
        config_source: json!({
            "name": "Demo",
            "namespace": "demo",
            "targetVersion": "1.21.0",
            "packs": { "behaviorPack": "BP" },
            "salp": { "check": { "definedElsewhere": {
                "tags": [prefix],
                "scoreboardObjectives": [format!("{prefix}_score")]
            } } }
        })
        .to_string(),
        files: Vec::new(),
        revision: 0,
    };
    let mut server = Dispatcher::with_workspace(snapshot("before")).unwrap();
    server.set_workspace_snapshot(snapshot("after")).unwrap();

    let index = server.analysis.project_index().expect("seeded project");
    let settings = index.settings();
    let set = |value: &str| BTreeSet::from([value.to_owned()]);
    assert_eq!(settings.declared["tags"], set("after"));
    assert_eq!(
        settings.declared["scoreboardObjectives"],
        set("after_score")
    );
}

#[test]
fn exhausted_budget_still_delivers_completed_semantic_requests() {
    let mut server = Dispatcher::try_new().expect("language server init");
    let uri = "file:///workspace/ready.molang";
    server.handle_deferred(json!({
        "method": "textDocument/didOpen",
        "params": {"textDocument": {"uri": uri, "languageId": "molang", "version": 1, "text": "1"}}
    }));
    server.semantic_tokens.schedule(
        json!(123),
        uri.into(),
        1,
        None,
        None,
        web_time::Instant::now() + crate::schedulers::DIAGNOSTIC_DEBOUNCE,
    );
    server.semantic_tokens.inject(
        json!(123),
        salp_analysis::SemanticResult {
            version: 1,
            tokens: Some(Box::new([0, 0, 1, 0, 0])),
            stop: Default::default(),
        },
    );
    let responses = server.poll_diagnostics_with_budget(false, Some(Duration::ZERO));
    assert_eq!(responses.len(), 1);
    assert_eq!(responses[0]["id"], 123);
    assert!(responses[0].get("result").is_some());
    assert!(!server.semantic_tokens.has_work());
    assert!(server.diagnostics.has_work());
}

#[test]
fn workspace_revision_advances_project_generation_for_stale_publish_checks() {
    let mut server = Dispatcher::try_new().expect("language server init");
    let snapshot = WorkspaceSnapshot {
        root_uri: "file:///workspace".into(),
        config_source: r#"{"name":"Demo","packs":{"behavior":"BP"}}"#.into(),
        files: Vec::new(),
        revision: 4,
    };
    server.set_workspace_snapshot(snapshot).unwrap();
    assert_eq!(server.workspace_revision(), Some(4));
    assert!(server.analysis.project_revision() >= 4);
    server.apply_workspace_file_change("BP/a.json", Some("{}"), Some(9));
    assert_eq!(server.workspace_revision(), Some(9));
    assert!(server.analysis.project_revision() >= 9);
}

#[test]
fn diagnostics_that_a_write_outdates_before_delivery_are_not_published() {
    let mut server = Dispatcher::try_new().expect("language server init");
    let uri = "file:///workspace/ready.molang";
    server.handle(json!({
        "method": "textDocument/didOpen",
        "params": {"textDocument": {"uri": uri, "languageId": "molang", "version": 1, "text": "1"}}
    }));
    let job = server.analysis.prepare_document_diagnostics(uri).unwrap();
    let outdated = salp_analysis::run_diagnostics(job);
    assert!(outdated.findings.is_some());
    server
        .analysis
        .install_project(workspace_with(&[]))
        .unwrap();
    server.diagnostics.inject(outdated);
    assert!(server
        .poll_diagnostics_with_budget(false, Some(Duration::ZERO))
        .is_empty());
}

#[test]
fn pending_project_updates_retain_completed_diagnostics() {
    let mut server = Dispatcher::try_new().expect("language server init");
    let uri = "file:///workspace/ready.molang";
    server.handle(json!({
        "method": "textDocument/didOpen",
        "params": {"textDocument": {"uri": uri, "languageId": "molang", "version": 1, "text": "1"}}
    }));
    server.diagnostics.inject(salp_analysis::DiagnosticResult {
        uri: uri.into(),
        version: 1,
        findings: Some(Vec::new()),
        source: "".into(),
        stop: Default::default(),
        lines: None,
    });
    // While a project update is pending, finished results stay queued.
    assert!(server
        .diagnostics
        .poll(
            &server.analysis,
            false,
            false,
            None,
            web_time::Instant::now(),
            crate::outbound::Encoding::Value
        )
        .is_empty());
    let responses = server.poll_diagnostics_with_budget(false, Some(Duration::ZERO));
    assert_eq!(responses.len(), 1);
    assert_eq!(responses[0]["method"], "textDocument/publishDiagnostics");
}

#[test]
fn agent_schema_scratch_documents_preserve_exact_filename_schemas() {
    let mut server = Dispatcher::try_new().expect("language server init");
    for (path, expected) in [
        ("RP/manifest.json", "manifest"),
        ("RP/textures/terrain_texture.json", "terrainTexture"),
        ("RP/sounds/sound_definitions.json", "soundDefinition"),
        ("BP/entities/demo.json", "entity"),
    ] {
        let uri = format!("file:///salp/workspace/__salp_agent_schema__/lookup-1/{path}");
        server.handle(json!({
            "jsonrpc": "2.0", "method": "textDocument/didOpen",
            "params": { "textDocument": { "uri": uri, "languageId": "json", "version": 1, "text": "{}" } }
        }));
        let models = server
            .analysis()
            .json_editor_models(&uri, &[String::new()], false, true, None)
            .models;
        let model = models[0].as_ref().expect("scratch document model");
        assert_eq!(model.file_type.as_deref(), Some(expected), "path={path}");
        assert!(!model.properties.is_empty(), "path={path}");
        server.handle(json!({
            "jsonrpc": "2.0", "method": "textDocument/didClose",
            "params": { "textDocument": { "uri": uri } }
        }));
    }
}

#[test]
fn json_editor_model_exposes_entity_component_catalog_at_components_pointer() {
    let uri = "file:///salp/workspace/BP/entities/demo.json";
    let source = r#"{
  "format_version": "1.21.0",
  "minecraft:entity": {
"description": { "identifier": "demo:entity" },
"components": {}
  }
}"#;
    let snapshot = WorkspaceSnapshot {
        root_uri: "file:///salp/workspace".into(),
        config_source:
            r#"{"name":"Entity","targetVersion":"1.21.0","packs":{"behaviorPack":"BP"}}"#.into(),
        files: vec![WorkspaceFileEntry { bytes: None,
            path: "BP/entities/demo.json".into(),
            source: source.into(),
        }, WorkspaceFileEntry { bytes: None,
            path: "BP/manifest.json".into(),
            source: r#"{
  "format_version": 2,
  "header": { "name": "Entity", "description": "Entity", "uuid": "00000000-0000-0000-0000-000000000001", "version": [1, 0, 0] },
  "modules": [{ "type": "data", "uuid": "00000000-0000-0000-0000-000000000002", "version": [1, 0, 0] }]
}"#.into(),
        }],
        revision: 0,
    };
    let mut server = Dispatcher::with_workspace(snapshot).unwrap();
    server.handle(json!({
        "jsonrpc": "2.0", "method": "textDocument/didOpen",
        "params": { "textDocument": { "uri": uri, "languageId": "json", "version": 1, "text": source } }
    }));

    let pointer = "/minecraft:entity/components";
    let single = server
        .analysis()
        .json_editor_models(uri, &[pointer.into()], true, false, None);
    let model = single.models[0].as_ref().unwrap();
    assert!(
        model
            .properties
            .iter()
            .any(|property| property.name == "minecraft:health"),
        "model={model:?}"
    );

    // Batched models share a request-wide budget while preserving root names and order.
    let models = server
        .analysis()
        .json_editor_models(uri, &["".into(), pointer.into()], true, false, None)
        .models;
    assert_eq!(models.len(), 2);
    let batched = models[1].as_ref().unwrap();
    assert_eq!(batched.pointer, model.pointer);
    assert!(batched
        .properties
        .iter()
        .map(|property| &property.name)
        .eq(model.properties.iter().map(|property| &property.name)));
    assert!(batched.truncated);
    assert!(models[0].is_some());
}

#[cfg(not(target_arch = "wasm32"))]
fn open_json_deferred(server: &mut Dispatcher, uri: &str, text: &str) {
    server.handle_deferred(json!({
        "jsonrpc": "2.0",
        "method": "textDocument/didOpen",
        "params": { "textDocument": {
            "uri": uri,
            "languageId": "json",
            "version": 1,
            "text": text
        }}
    }));
}

#[cfg(not(target_arch = "wasm32"))]
fn texture_snapshot(old_source: &str, config: &str) -> WorkspaceSnapshot {
    WorkspaceSnapshot {
        root_uri: "file:///salp/workspace/texture".into(),
        config_source: config.into(),
        files: vec![WorkspaceFileEntry {
            bytes: None,
            path: "RP/textures/terrain_texture.json".into(),
            source: old_source.into(),
        }],
        revision: 0,
    }
}

#[cfg(not(target_arch = "wasm32"))]
fn terrain_textures(server: &Dispatcher) -> Vec<String> {
    let project = server.analysis.project_index().unwrap();
    project
        .schema_context()
        .reference_values(&salp_bedrock_catalog::IndexQuery {
            kind: "terrainTexture".into(),
            key: "texture".into(),
            ..Default::default()
        })
}

#[cfg(not(target_arch = "wasm32"))]
#[test]
fn deferred_texture_overlay_does_not_mutate_project_index_until_poll() {
    let uri = "file:///salp/workspace/texture/RP/textures/terrain_texture.json";
    let old_source = r#"{
  "texture_data": { "old": { "textures": "textures/old" } }
}"#;
    let new_source = r#"{
  "texture_data": { "new": { "textures": "textures/new" } }
}"#;
    let snapshot = texture_snapshot(
        old_source,
        r#"{
          "name": "Texture benchmark",
          "targetVersion": "1.21.0",
          "packs": { "resource": "RP" }
        }"#,
    );
    let mut server = Dispatcher::with_workspace(snapshot).unwrap();
    open_json_deferred(&mut server, uri, new_source);

    let before = terrain_textures(&server);
    let due = server
        .analysis
        .next_project_commit()
        .expect("pending overlay");
    server.poll_diagnostics(true);
    if web_time::Instant::now() < due {
        assert!(server.analysis.has_pending_project_changes());
    }

    std::thread::sleep(Duration::from_millis(50));
    server.poll_diagnostics(false);
    let after = terrain_textures(&server);
    assert_eq!(before, after);
    assert!(after.iter().any(|value| value == "new"));
    assert!(!after.iter().any(|value| value == "old"));
}

#[cfg(not(target_arch = "wasm32"))]
#[test]
fn deferred_overlay_stays_pending_until_debounce_elapses() {
    let uri = "file:///salp/workspace/locked/RP/textures/terrain_texture.json";
    let source = r#"{"texture_data":{"demo":{"textures":"textures/demo"}}}"#;
    let snapshot = WorkspaceSnapshot {
        root_uri: "file:///salp/workspace/locked".into(),
        config_source: r#"{"name":"Locked","targetVersion":"1.21.0","packs":{"resource":"RP"}}"#
            .into(),
        files: vec![WorkspaceFileEntry {
            bytes: None,
            path: "RP/textures/terrain_texture.json".into(),
            source: source.into(),
        }],
        revision: 0,
    };
    let mut server = Dispatcher::with_workspace(snapshot).unwrap();
    // Opening on the saved text writes nothing; an unsaved buffer is pending.
    open_json_deferred(&mut server, uri, &source.replace("demo", "draft"));
    assert!(server.analysis.has_pending_project_changes());
    let _ = server.poll_diagnostics_with_budget(false, Some(Duration::from_millis(4)));
    // Still pending when polled before debounce deadline.
    assert!(server.analysis.has_pending_project_changes());
    std::thread::sleep(Duration::from_millis(50));
    let _ = server.poll_diagnostics_with_budget(false, Some(Duration::from_millis(4)));
    assert!(!server.analysis.has_pending_project_changes());
}

#[cfg(not(target_arch = "wasm32"))]
#[test]
fn workspace_update_queues_index_changes_without_blocking() {
    let relative = "RP/textures/terrain_texture.json";
    let old_source = r#"{"texture_data":{"old":{"textures":"textures/old"}}}"#;
    let new_source = r#"{"texture_data":{"new":{"textures":"textures/new"}}}"#;
    let snapshot = WorkspaceSnapshot {
        root_uri: "file:///salp/workspace/update".into(),
        config_source: r#"{"name":"Update","targetVersion":"1.21.0","packs":{"resource":"RP"}}"#
            .into(),
        files: vec![WorkspaceFileEntry {
            bytes: None,
            path: relative.into(),
            source: old_source.into(),
        }],
        revision: 0,
    };
    let mut server = Dispatcher::with_workspace(snapshot).unwrap();
    server.apply_workspace_file_change(relative, Some(new_source), None);
    // The change is visible to the next index read.
    let project = server.analysis.project_index().unwrap();
    let values = project
        .schema_context()
        .reference_values(&salp_bedrock_catalog::IndexQuery {
            kind: "terrainTexture".into(),
            key: "texture".into(),
            ..Default::default()
        });
    assert!(Some(&values).is_some_and(|values| {
        values.iter().any(|value| value == "new") && !values.iter().any(|value| value == "old")
    }));
}

#[test]
fn workspace_queries_materialize_block_texture_data() {
    let snapshot = WorkspaceSnapshot {
        root_uri: "file:///salp/workspace/block".into(),
        config_source: r#"{
          "name": "Block texture benchmark",
          "targetVersion": "1.21.0",
          "packs": { "behavior": "BP" }
        }"#
        .into(),
        files: vec![WorkspaceFileEntry {
            bytes: None,
            path: "BP/blocks/atlas.json".into(),
            source: r#"{
              "minecraft:block": {
                "description": { "identifier": "demo:atlas" },
                "components": {
                  "minecraft:material_instances": {
                    "*": { "texture": "atlas", "tint_method": "default_foliage" }
                  }
                }
              }
            }"#
            .into(),
        }],
        revision: 0,
    };
    let server = Dispatcher::with_workspace(snapshot).unwrap();
    let project = server.analysis.project_index().unwrap();
    assert_eq!(
        project.lightning_cache_data_for("block", Some("BP/blocks/atlas.json"), Some("texture"),)
            ["texture"],
        vec!["atlas"]
    );
    assert_eq!(
        project
            .lightning_cache_data_for("block", Some("BP/blocks/atlas.json"), Some("tintMethod"),)
            ["tintMethod"],
        vec!["default_foliage"]
    );
    assert!(!server.has_deferred_work());
}

#[cfg(not(target_arch = "wasm32"))]
#[test]
fn deferred_saved_overlay_is_committed_before_close() {
    let uri = "file:///salp/workspace/texture/RP/textures/terrain_texture.json";
    let old_source = r#"{"texture_data":{"old":{"textures":"textures/old"}}}"#;
    let saved_source = r#"{"texture_data":{"saved":{"textures":"textures/saved"}}}"#;
    let snapshot = texture_snapshot(
        old_source,
        r#"{"name":"Texture","targetVersion":"1.21.0","packs":{"resource":"RP"}}"#,
    );
    let mut server = Dispatcher::with_workspace(snapshot).unwrap();
    open_json_deferred(&mut server, uri, old_source);
    server.handle_deferred(json!({
        "jsonrpc":"2.0", "method":"textDocument/didChange",
        "params":{"textDocument":{"uri":uri,"version":2},"contentChanges":[{"text":saved_source}]}
    }));
    server.handle_deferred(json!({
        "jsonrpc":"2.0", "method":"textDocument/didSave",
        "params":{"textDocument":{"uri":uri},"text":saved_source}
    }));
    server.handle_deferred(json!({
        "jsonrpc":"2.0", "method":"textDocument/didClose",
        "params":{"textDocument":{"uri":uri}}
    }));

    let textures = terrain_textures(&server);
    assert!(Some(&textures).is_some_and(|values| {
        values.iter().any(|value| value == "saved") && !values.iter().any(|value| value == "old")
    }));
}

fn workspace_with(files: &[(&str, &str)]) -> WorkspaceSnapshot {
    WorkspaceSnapshot {
        root_uri: "file:///salp/project".into(),
        config_source: config_with_target("1.21.0"),
        files: files
            .iter()
            .map(|(path, source)| WorkspaceFileEntry {
                bytes: None,
                path: (*path).into(),
                source: (*source).into(),
            })
            .collect(),
        revision: 0,
    }
}

fn initialize(server: &mut Dispatcher, params: Value) {
    let responses =
        server.handle(json!({"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": params}));
    assert!(responses[0].get("result").is_some(), "{responses:?}");
}

/// Poll until background work settles, collecting published diagnostics by
/// URI. Schema validation is slow in debug builds, so allow plenty of time.
fn drain_published(server: &mut Dispatcher) -> BTreeMap<String, Vec<Value>> {
    let mut published = BTreeMap::new();
    let deadline = std::time::Instant::now() + Duration::from_secs(120);
    while std::time::Instant::now() < deadline {
        for message in server.poll_diagnostics(true) {
            if message["method"] == "textDocument/publishDiagnostics" {
                let uri = message["params"]["uri"].as_str().unwrap().to_owned();
                let diagnostics = message["params"]["diagnostics"].as_array().unwrap().clone();
                published.insert(uri, diagnostics);
            }
        }
        if !server.has_deferred_work() {
            break;
        }
        std::thread::sleep(Duration::from_millis(2));
    }
    published
}

/// [`drain_published`] over the encoded poll that stdio and service sessions
/// use, framed with `write_encoded` and read back as a client would.
fn drain_published_encoded(server: &mut Dispatcher) -> BTreeMap<String, Vec<Value>> {
    let mut wire = Vec::new();
    let deadline = std::time::Instant::now() + Duration::from_secs(120);
    while std::time::Instant::now() < deadline {
        for message in server.poll_encoded_diagnostics_with_budget(true, None) {
            crate::transport::write_encoded(&mut wire, &message.into_json()).unwrap();
        }
        if !server.has_deferred_work() {
            break;
        }
        std::thread::sleep(Duration::from_millis(2));
    }
    let mut published = BTreeMap::new();
    let mut reader = wire.as_slice();
    while let Some(message) = crate::read_message(&mut reader).unwrap() {
        if message["method"] == "textDocument/publishDiagnostics" {
            let uri = message["params"]["uri"].as_str().unwrap().to_owned();
            let diagnostics = message["params"]["diagnostics"].as_array().unwrap().clone();
            published.insert(uri, diagnostics);
        }
    }
    published
}

/// Joining a large text copies all of it, which no key may wait for.
///
/// `.molang` files are left out: each key parses the whole file, which needs
/// the text in one piece.
#[test]
fn a_key_leaves_a_large_text_in_pieces() {
    let lines = |line: &dyn Fn(usize) -> String| (0..1500).map(line).collect::<String>();
    let entity = format!(
        r#"{{"format_version": "1.21.0", "minecraft:entity": {{"description": {{"identifier": "demo:cow"}}, "component_groups": {{{}
"last": {{}}}}}}}}"#,
        lines(&|at| format!("\n\"group_{at}\": {{\"minecraft:variant\": {{\"value\": {at}}}}},")),
    );
    let animation = format!(
        r#"{{"format_version": "1.10.0", "animations": {{{}
"last": {{}}}}}}"#,
        lines(&|at| {
            format!(
            "\n\"animation.cow.{at}\": {{\"loop\": \"query.health > 1\", \"timeline\": {{\"0.0\": \"/say hi\"}}}},"
        )
        }),
    );
    for (path, language, text) in [
        ("BP/entities/cow.json", "json", entity),
        ("BP/animations/cow.json", "json", animation),
        (
            "BP/functions/cow.mcfunction",
            "mcfunction",
            lines(&|at| format!("scoreboard players set @s demo:some_score_{at} 1\n")),
        ),
        (
            "RP/texts/en_US.lang",
            "lang",
            lines(&|at| format!("item.demo:long_item_name_{at}.name=Long item name {at}\n")),
        ),
        (
            "BP/scripts/main.ts",
            "typescript",
            lines(&|at| format!("export const someLongName{at}: number = {at};\n")),
        ),
    ] {
        assert!(text.len() > 64 * 1024, "{path}: {} bytes", text.len());
        let uri = format!("file:///salp/project/{path}");
        let mut server = Dispatcher::with_workspace(workspace_with(&[(path, &text)])).unwrap();
        initialize(&mut server, json!({"capabilities": {}}));
        server.handle_deferred(
            json!({"method": "textDocument/didOpen", "params": {"textDocument": {
            "uri": uri, "languageId": language, "version": 1, "text": text}}}),
        );
        // Keys then work on what the first parse left behind.
        drain_published(&mut server);
        let line = text[..text.len() / 2].matches('\n').count();
        let before_end = text.lines().nth(line).unwrap().len() - 2;
        for version in 2..5 {
            let caret = json!({"line": line, "character": before_end});
            server.handle_deferred(json!({"method": "textDocument/didChange", "params": {
                "textDocument": {"uri": uri, "version": version},
                "contentChanges": [{"range": {"start": caret, "end": caret}, "text": "1"}]}}));
            let document = server.analysis().document_info(&uri).unwrap();
            assert_eq!(document.version, version);
            assert!(
                document.text.contiguous().is_none(),
                "{path}, version {version}"
            );
        }
    }
}

const BROKEN_ENTITY: &str = "{ \"format_version\": \"1.21.0\", \"minecraft:entity\": { ";
const ENTITY_URI: &str = "file:///salp/project/BP/entities/broken.json";
const VALID_ENTITY: &str = r#"{"format_version": "1.21.0", "minecraft:entity": {"description": {"identifier": "demo:broken", "is_spawnable": false, "is_summonable": true}, "components": {}}}"#;

#[test]
fn index_warmup_steps_through_idle_polls_before_open_diagnostics() {
    let mut server = Dispatcher::with_workspace(workspace_with(&[
        ("BP/entities/broken.json", BROKEN_ENTITY),
        ("BP/entities/valid.json", VALID_ENTITY),
        ("RP/texts/en_US.lang", "entity.demo:broken.name=Broken\n"),
    ]))
    .unwrap();
    server.analysis.start_index_warmup();
    server.handle_deferred(json!({"method": "textDocument/didOpen", "params": {
        "textDocument": {"uri": ENTITY_URI, "languageId": "json", "version": 1, "text": BROKEN_ENTITY}
    }}));
    // Exhausted polls never commit the debounced overlay themselves.
    server.analysis.commit_project_now();
    // Each exhausted poll warms one file or fold, and diagnostics wait for
    // the warm index instead of building it in one pass.
    let mut polls = 0;
    while server.analysis.has_index_warmup() {
        assert!(server.has_deferred_work());
        let responses = server.poll_diagnostics_with_budget(true, Some(Duration::ZERO));
        assert!(responses
            .iter()
            .all(|message| message["method"] != "textDocument/publishDiagnostics"));
        polls += 1;
    }
    assert!(polls > 3, "warmed in {polls} polls");
    assert!(!drain_published(&mut server)[ENTITY_URI].is_empty());
}

#[test]
fn workspace_diagnostics_are_opt_in() {
    let mut server = Dispatcher::with_workspace(workspace_with(&[(
        "BP/entities/broken.json",
        BROKEN_ENTITY,
    )]))
    .unwrap();
    initialize(&mut server, json!({"capabilities": {}}));
    assert!(drain_published(&mut server).is_empty());
}

#[test]
fn prepared_lint_never_blocks_an_edit_and_is_cancelled_by_it() {
    let mut server = Dispatcher::with_workspace(workspace_with(&[
        ("BP/entities/broken.json", BROKEN_ENTITY),
        ("BP/functions/ok.mcfunction", "say hi\n"),
    ]))
    .unwrap();
    initialize(&mut server, json!({"capabilities": {}}));
    let paths = server
        .lint_sources()
        .into_iter()
        .map(|(path, _)| path)
        .collect::<Vec<_>>();
    assert_eq!(paths.len(), 2);
    // Prepared jobs wait for a worker while the editor keeps typing.
    let stale = server.prepare_lint(&paths);

    // Leave the jobs queued until the write completes.
    let (done, edited) = std::sync::mpsc::channel();
    let editor = std::thread::spawn(move || {
        server.apply_workspace_file_change(
            "BP/functions/ok.mcfunction",
            Some("say changed\n"),
            None,
        );
        done.send(()).unwrap();
        server
    });
    edited
        .recv_timeout(Duration::from_secs(30))
        .expect("a database write must not wait for prepared lint jobs");
    let mut server = editor.join().unwrap();

    assert!(stale.run().is_none(), "the write cancels the stale lint");
    let fresh = server
        .prepare_lint(&paths)
        .run()
        .expect("a lint prepared after the write completes");
    let function = fresh
        .iter()
        .find(|file| file.path == "BP/functions/ok.mcfunction")
        .unwrap();
    assert_eq!(function.source.as_ref(), "say changed\n");
}

#[test]
fn raw_unicode_document_uris_work_across_editor_requests() {
    let mut server = Dispatcher::try_new().unwrap();
    let uri = "file:///salp/my%20pack/BP/entities/bär.json";
    let encoded = "file:///salp/my%20pack/BP/entities/b%C3%A4r.json";
    server.handle(json!({
        "method": "textDocument/didOpen",
        "params": {"textDocument": {"uri": uri, "languageId": "json", "version": 1, "text": BROKEN_ENTITY}}
    }));
    let response = server.handle(json!({
        "id": 4,
        "method": "textDocument/completion",
        "params": {"textDocument": {"uri": uri}, "position": {"line": 0, "character": 2}}
    }));
    assert!(response[0].get("result").is_some(), "{response:?}");
    assert!(server.analysis.is_open(encoded));
    server.handle(json!({
        "method": "textDocument/didClose",
        "params": {"textDocument": {"uri": uri}}
    }));
    assert!(!server.analysis.is_open(encoded));
}

#[test]
fn workspace_clears_the_diagnostic_uri_used_by_the_editor() {
    let mut server =
        Dispatcher::with_workspace(workspace_with(&[("BP/entities/a+b.json", VALID_ENTITY)]))
            .unwrap();
    initialize(
        &mut server,
        json!({"capabilities": {}, "initializationOptions": {"workspaceDiagnostics": true}}),
    );
    let uri = "file:///salp/project/BP/entities/a+b.json";
    server.handle_deferred(json!({
        "method": "textDocument/didOpen",
        "params": {"textDocument": {"uri": uri, "languageId": "json", "version": 1, "text": BROKEN_ENTITY}}
    }));
    assert!(!drain_published(&mut server)[uri].is_empty());
    let closed = server.handle_deferred(json!({
        "method": "textDocument/didClose",
        "params": {"textDocument": {"uri": uri}}
    }));
    let published = drain_published(&mut server);
    assert!(
        closed.iter().any(|message| {
            message["method"] == "textDocument/publishDiagnostics"
                && message["params"]["uri"] == uri
                && message["params"]["diagnostics"] == json!([])
        }) || published.get(uri) == Some(&Vec::new()),
        "{closed:?} {published:?}"
    );
}

#[test]
fn workspace_diagnostics_cover_closed_files_and_hand_over_to_editors() {
    let mut server = Dispatcher::with_workspace(workspace_with(&[
        ("BP/entities/broken.json", BROKEN_ENTITY),
        ("BP/functions/ok.mcfunction", "say hi\n"),
        ("RP/textures/blocks/stone.png", ""),
    ]))
    .unwrap();
    initialize(
        &mut server,
        json!({"capabilities": {}, "initializationOptions": {"workspaceDiagnostics": true}}),
    );
    let published = drain_published(&mut server);
    assert_eq!(
        published.keys().collect::<Vec<_>>(),
        vec![ENTITY_URI],
        "clean files publish nothing"
    );
    assert!(!published[ENTITY_URI].is_empty());

    // An editor takes over the file; the sweep must not publish over it.
    server.handle_deferred(json!({
        "method": "textDocument/didOpen",
        "params": {"textDocument": {"uri": ENTITY_URI, "languageId": "json", "version": 1, "text": "{}"}}
    }));
    server.apply_workspace_file_change("BP/functions/other.mcfunction", Some("say other\n"), None);
    let mut versions = Vec::new();
    let deadline = std::time::Instant::now() + Duration::from_secs(120);
    while std::time::Instant::now() < deadline {
        for message in server.poll_diagnostics(true) {
            if message["method"] == "textDocument/publishDiagnostics" {
                assert_eq!(message["params"]["uri"], ENTITY_URI);
                versions.push(message["params"]["version"].clone());
            }
        }
        if !server.has_deferred_work() {
            break;
        }
        std::thread::sleep(Duration::from_millis(2));
    }
    assert_eq!(
        versions,
        vec![json!(1)],
        "only the editor publishes for an open file"
    );

    // Closing hands the file back; its disk text is still broken.
    server.handle_deferred(json!({
        "method": "textDocument/didClose",
        "params": {"textDocument": {"uri": ENTITY_URI}}
    }));
    let published = drain_published(&mut server);
    assert!(!published[ENTITY_URI].is_empty());

    // Fixing the file on disk clears it; deleting a file clears it too.
    server.apply_workspace_file_change("BP/entities/broken.json", Some(VALID_ENTITY), None);
    let published = drain_published(&mut server);
    assert_eq!(published.get(ENTITY_URI), Some(&Vec::new()));
    server.apply_workspace_file_change("BP/entities/broken.json", Some(BROKEN_ENTITY), None);
    assert!(!drain_published(&mut server)[ENTITY_URI].is_empty());
    server.apply_workspace_file_change("BP/entities/broken.json", None, None);
    assert_eq!(
        drain_published(&mut server).get(ENTITY_URI),
        Some(&Vec::new())
    );
}

#[test]
fn indexing_progress_requires_client_support() {
    use crate::dispatcher::IndexingProgress;
    let mut server = Dispatcher::try_new().unwrap();
    initialize(&mut server, json!({"capabilities": {}}));
    assert!(server.indexing_progress(IndexingProgress::Begin).is_empty());

    let mut server = Dispatcher::try_new().unwrap();
    initialize(
        &mut server,
        json!({"capabilities": {"window": {"workDoneProgress": true}}}),
    );
    let begin = server.indexing_progress(IndexingProgress::Begin);
    assert_eq!(begin[0]["method"], "$/progress");
    assert_eq!(begin[0]["params"]["token"], "salp/indexing");
    assert_eq!(begin[0]["params"]["value"]["kind"], "begin");
    let report = server.indexing_progress(IndexingProgress::Report {
        done: 25,
        total: 100,
    });
    assert_eq!(report[0]["params"]["value"]["percentage"], 25);
    assert_eq!(report[0]["params"]["value"]["message"], "25/100 files");
    let empty = server.indexing_progress(IndexingProgress::Report { done: 0, total: 0 });
    assert_eq!(empty[0]["params"]["value"]["percentage"], 0);
    let end = server.indexing_progress(IndexingProgress::End { files: Some(3) });
    assert_eq!(end[0]["params"]["value"]["kind"], "end");
    assert_eq!(end[0]["params"]["value"]["message"], "Indexed 3 files");
}

#[test]
fn workspace_symbols_find_identifiers_and_functions() {
    let entity = "{\n  \"format_version\": \"1.21.0\",\n  \"minecraft:entity\": {\n    \"description\": { \"identifier\": \"demo:zombie_king\" }\n  }\n}";
    let item = "{\"format_version\": \"1.21.0\", \"minecraft:item\": {\"description\": {\"identifier\": \"demo:zombie_drop\"}}}";
    let mut server = Dispatcher::with_workspace(workspace_with(&[
        ("BP/entities/zombie_king.json", entity),
        ("BP/items/zombie_drop.json", item),
        ("BP/functions/spawn/zombies.mcfunction", "say spawn\n"),
    ]))
    .unwrap();
    initialize(&mut server, json!({"capabilities": {}}));
    let symbols = |server: &mut Dispatcher, query: &str| {
        server.handle(json!({"jsonrpc": "2.0", "id": 2, "method": "workspace/symbol", "params": {"query": query}}))[0]["result"]
            .as_array()
            .unwrap()
            .clone()
    };
    let results = symbols(&mut server, "zombie_king");
    assert_eq!(results[0]["name"], "demo:zombie_king");
    assert_eq!(results[0]["kind"], 5, "entities are classes");
    assert_eq!(results[0]["containerName"], "BP/entities/zombie_king.json");
    assert_eq!(
        results[0]["location"]["uri"],
        "file:///salp/project/BP/entities/zombie_king.json"
    );
    assert_eq!(
        results[0]["location"]["range"]["start"],
        json!({"line": 3, "character": 36})
    );

    let names = symbols(&mut server, "zombie")
        .iter()
        .map(|symbol| symbol["name"].as_str().unwrap().to_owned())
        .collect::<Vec<_>>();
    assert!(names.contains(&"demo:zombie_king".to_owned()));
    assert!(names.contains(&"demo:zombie_drop".to_owned()));
    assert!(
        names.iter().any(|name| name.contains("spawn/zombies")),
        "{names:?}"
    );
    assert!(symbols(&mut server, "nothing-matches-this").is_empty());
}

#[test]
fn workspace_sweeps_only_when_declarations_change() {
    let mut server = Dispatcher::with_workspace(workspace_with(&[
        ("BP/entities/broken.json", BROKEN_ENTITY),
        ("BP/functions/ok.mcfunction", "say hi\n"),
    ]))
    .unwrap();
    initialize(
        &mut server,
        json!({"capabilities": {}, "initializationOptions": {"workspaceDiagnostics": true}}),
    );
    drain_published(&mut server);
    let swept = server.workspace_diagnostics.swept_inputs().cloned();
    assert!(swept.is_some());

    // Typing in an open file that declares nothing new: no sweep.
    let open_uri = "file:///salp/project/BP/functions/ok.mcfunction";
    server.handle_deferred(json!({
        "method": "textDocument/didOpen",
        "params": {"textDocument": {"uri": open_uri, "languageId": "mcfunction", "version": 1, "text": "say hi\n"}}
    }));
    server.handle_deferred(json!({
        "method": "textDocument/didChange",
        "params": {"textDocument": {"uri": open_uri, "version": 2}, "contentChanges": [{"text": "say hello\n"}]}
    }));
    let published = drain_published(&mut server);
    assert!(!published.contains_key(ENTITY_URI), "{published:?}");
    assert_eq!(server.workspace_diagnostics.swept_inputs(), swept.as_ref());

    // A new identifier changes the declarations and sweeps again.
    server.apply_workspace_file_change(
        "BP/items/new.json",
        Some(r#"{"format_version": "1.21.0", "minecraft:item": {"description": {"identifier": "demo:new"}, "components": {}}}"#),
        None,
    );
    drain_published(&mut server);
    assert_ne!(server.workspace_diagnostics.swept_inputs(), swept.as_ref());
}

#[test]
fn script_dependency_edits_preserve_bedrock_results_and_refresh_importers() {
    let main_uri = "file:///salp/project/BP/scripts/main.ts";
    let helper_uri = "file:///salp/project/BP/scripts/helper.ts";
    let mut server = Dispatcher::with_workspace(workspace_with(&[
        ("BP/entities/broken.json", BROKEN_ENTITY),
        ("BP/functions/ok.mcfunction", "say hi\n"),
        ("BP/scripts/helper.ts", "export const count = 3;"),
        (
            "BP/scripts/main.ts",
            "import { count } from './helper'; export const value: string = count;",
        ),
    ]))
    .unwrap();
    initialize(
        &mut server,
        json!({"capabilities": {}, "initializationOptions": {"workspaceDiagnostics": true}}),
    );
    let before = drain_published(&mut server);
    assert!(!before[main_uri].is_empty());
    assert!(!before[ENTITY_URI].is_empty());
    server.workspace_diagnostics.take_submitted();

    server.apply_workspace_file_change(
        "BP/scripts/helper.ts",
        Some("export const count = 'now a string';"),
        None,
    );
    let after = drain_published(&mut server);
    assert_eq!(after.get(main_uri), Some(&Vec::new()), "{after:?}");
    assert!(
        !after.contains_key(ENTITY_URI),
        "unchanged Bedrock findings remain published"
    );
    let submitted = server.workspace_diagnostics.take_submitted();
    assert!(submitted.iter().any(|uri| uri == main_uri), "{submitted:?}");
    assert!(
        submitted.iter().any(|uri| uri == helper_uri),
        "{submitted:?}"
    );
    assert!(
        submitted.iter().all(|uri| uri.ends_with(".ts")),
        "{submitted:?}"
    );

    // A changed closed JSON file must still be analyzed individually, even
    // when declarations stay equal and its edit also invalidates scripts.
    server.apply_workspace_file_change("BP/entities/broken.json", Some("{}"), None);
    let after = drain_published(&mut server);
    assert!(
        after.get(ENTITY_URI).is_some_and(|findings| {
            !findings.is_empty()
                && findings
                    .iter()
                    .all(|finding| finding["code"] == "std/schema/missing-property")
        }),
        "{after:?}"
    );
    assert!(server
        .workspace_diagnostics
        .take_submitted()
        .iter()
        .any(|uri| uri == ENTITY_URI));

    // A new declaration must retain the full sweep across language families.
    server.apply_workspace_file_change("BP/entities/broken.json", Some(VALID_ENTITY), None);
    drain_published(&mut server);
    assert!(server
        .workspace_diagnostics
        .take_submitted()
        .iter()
        .any(|uri| uri.ends_with("ok.mcfunction")));

    // Settings are dependencies of Bedrock validation too.
    server.apply_workspace_file_change("config.json", Some(&config_with_target("1.20.0")), None);
    drain_published(&mut server);
    assert!(server
        .workspace_diagnostics
        .take_submitted()
        .iter()
        .any(|uri| uri.ends_with("ok.mcfunction")));
}

#[test]
fn closed_file_analysis_yields_to_typing() {
    let files = (0..20)
        .map(|index| {
            (
                format!("BP/functions/f_{index}.mcfunction"),
                format!("say {index}\n"),
            )
        })
        .collect::<Vec<_>>();
    let borrowed = files
        .iter()
        .map(|(path, source)| (path.as_str(), source.as_str()))
        .collect::<Vec<_>>();
    let mut server = Dispatcher::with_workspace(workspace_with(&borrowed)).unwrap();
    initialize(
        &mut server,
        json!({"capabilities": {}, "initializationOptions": {"workspaceDiagnostics": true}}),
    );
    let open_uri = "file:///salp/project/BP/functions/open.mcfunction";
    server.handle_deferred(json!({
        "method": "textDocument/didOpen",
        "params": {"textDocument": {"uri": open_uri, "languageId": "mcfunction", "version": 1, "text": "say\n"}}
    }));
    // Restoring an editor leaves both the initial sweep and the editor due.
    assert!(server.last_edit.is_none());
    assert!(server.diagnostics.pending_due(open_uri).unwrap() <= web_time::Instant::now());
    let now = web_time::Instant::now();
    assert_eq!(server.workspace_diagnostics.next_due(now), Some(now));
    server.poll_diagnostics_with_budget(false, None);
    server.workspace_diagnostics.request_sweep();
    std::thread::sleep(crate::schedulers::WORKSPACE_SWEEP_DEBOUNCE);
    server.handle_deferred(json!({
        "method": "textDocument/didChange",
        "params": {"textDocument": {"uri": open_uri, "version": 2}, "contentChanges": [{"text": "say a\n"}]}
    }));
    server.poll_diagnostics_with_budget(false, None);
    assert_eq!(server.workspace_diagnostics.queued_and_in_flight().1, 0);

    // Once idle, jobs start; the next edit stops them and their files wait again.
    // Fast workers could finish every job within the poll that starts them.
    server.workspace_diagnostics.hold_jobs();
    server.last_edit = None;
    let deadline = std::time::Instant::now() + Duration::from_secs(10);
    let mut in_flight = 0;
    while in_flight == 0 && std::time::Instant::now() < deadline {
        std::thread::sleep(Duration::from_millis(5));
        server.poll_diagnostics_with_budget(false, None);
        in_flight = server.workspace_diagnostics.queued_and_in_flight().1;
    }
    assert!(in_flight > 0);
    server.handle_deferred(json!({
        "method": "textDocument/didChange",
        "params": {"textDocument": {"uri": open_uri, "version": 3}, "contentChanges": [{"text": "say b\n"}]}
    }));
    let mut counts = (0, in_flight);
    while counts.1 > 0 && std::time::Instant::now() < deadline {
        std::thread::sleep(Duration::from_millis(1));
        // Typing goes on, so what stops now does not start again yet.
        server.last_edit = Some(web_time::Instant::now());
        server.poll_diagnostics_with_budget(false, None);
        counts = server.workspace_diagnostics.queued_and_in_flight();
    }
    assert_eq!(counts.1, 0);
    assert!(counts.0 >= in_flight);
    // Nothing is lost: once idle again, every file is analyzed.
    server.workspace_diagnostics.release_jobs();
    server.last_edit = None;
    drain_published(&mut server);
    assert_eq!(server.workspace_diagnostics.queued_and_in_flight(), (0, 0));
}

#[test]
fn typed_references_and_rename_keep_kinds_apart() {
    let entity = "{\"format_version\":\"1.21.0\",\"minecraft:entity\":{\"description\":{\"identifier\":\"demo:zombie\",\"is_spawnable\":true,\"is_summonable\":true},\"components\":{}}}";
    let client = "{\"format_version\":\"1.10.0\",\"minecraft:client_entity\":{\"description\":{\"identifier\":\"demo:zombie\"}}}";
    let spawn = "{\"format_version\":\"1.8.0\",\"minecraft:spawn_rules\":{\"description\":{\"identifier\":\"demo:zombie\",\"population_control\":\"monster\"},\"conditions\":[]}}";
    let item = "{\"format_version\":\"1.21.0\",\"minecraft:item\":{\"description\":{\"identifier\":\"demo:zombie\"},\"components\":{}}}";
    let function = "summon demo:zombie ~ ~ ~\n";
    let mut server = Dispatcher::with_workspace(workspace_with(&[
        ("BP/entities/zombie.json", entity),
        ("RP/entity/zombie.entity.json", client),
        ("BP/spawn_rules/zombie.json", spawn),
        ("BP/items/zombie.json", item),
        ("BP/functions/spawn.mcfunction", function),
    ]))
    .unwrap();
    initialize(&mut server, json!({"capabilities": {}}));
    let entity_uri = "file:///salp/project/BP/entities/zombie.json";
    server.handle(json!({
        "jsonrpc": "2.0", "method": "textDocument/didOpen",
        "params": {"textDocument": {"uri": entity_uri, "languageId": "json", "version": 1, "text": entity}}
    }));
    let character = entity.find("demo:zombie").unwrap() as u32 + 3;
    let position = json!({"line": 0, "character": character});

    let references = server.handle(json!({
        "jsonrpc": "2.0", "id": 1, "method": "textDocument/references",
        "params": {"textDocument": {"uri": entity_uri}, "position": position, "context": {"includeDeclaration": true}}
    }))[0]["result"]
        .as_array()
        .unwrap()
        .iter()
        .map(|location| location["uri"].as_str().unwrap().trim_start_matches("file:///salp/project/").to_owned())
        .collect::<BTreeSet<_>>();
    assert_eq!(
        references,
        BTreeSet::from([
            "BP/entities/zombie.json".to_owned(),
            "RP/entity/zombie.entity.json".to_owned(),
            "BP/spawn_rules/zombie.json".to_owned(),
            "BP/functions/spawn.mcfunction".to_owned(),
        ]),
        "the item with the same identifier is a different thing"
    );

    let uses = server.handle(json!({
        "jsonrpc": "2.0", "id": 11, "method": "textDocument/references",
        "params": {"textDocument": {"uri": entity_uri}, "position": position, "context": {"includeDeclaration": false}}
    }));
    let uses = uses[0]["result"].as_array().unwrap();
    assert!(
        !uses.iter().any(|location| location["uri"] == entity_uri),
        "{uses:?}"
    );
    assert!(uses.iter().any(|location| location["uri"]
        .as_str()
        .unwrap()
        .ends_with("spawn.mcfunction")));

    let prepared = &server.handle(json!({
        "jsonrpc": "2.0", "id": 2, "method": "textDocument/prepareRename",
        "params": {"textDocument": {"uri": entity_uri}, "position": position}
    }))[0]["result"];
    assert_eq!(prepared["start"]["character"], character - 3);
    assert_eq!(prepared["end"]["character"], character - 3 + 11);

    let edit = server.handle(json!({
        "jsonrpc": "2.0", "id": 3, "method": "textDocument/rename",
        "params": {"textDocument": {"uri": entity_uri}, "position": position, "newName": "demo:ghoul"}
    }))[0]["result"]
        .clone();
    let changes = edit["changes"].as_object().unwrap();
    assert_eq!(changes.len(), 4);
    let closed = changes.keys().filter(|uri| *uri != entity_uri);
    let sources = edit["sources"].as_object().unwrap();
    assert_eq!(
        sources.keys().collect::<BTreeSet<_>>(),
        closed.collect::<BTreeSet<_>>()
    );
    assert!(!changes.contains_key("file:///salp/project/BP/items/zombie.json"));
    let client_edits = changes["file:///salp/project/RP/entity/zombie.entity.json"]
        .as_array()
        .unwrap();
    assert_eq!(client_edits.len(), 1);
    assert_eq!(client_edits[0]["newText"], "demo:ghoul");
    let start = client.find("demo:zombie").unwrap() as u64;
    assert_eq!(client_edits[0]["range"]["start"]["character"], start);
    assert_eq!(client_edits[0]["range"]["end"]["character"], start + 11);
}

#[test]
fn identifier_rename_edits_only_resource_pack_key_identifiers() {
    let entity = r#"{"format_version":"1.21.0","minecraft:entity":{"description":{"identifier":"demo:cow"},"components":{}}}"#;
    let client = r#"{"format_version":"1.10.0","minecraft:client_entity":{"description":{"identifier":"demo:cow"}}}"#;
    let en = "## demo:cow\nentity.demo:cow.name=demo:cow\nitem.spawn_egg.entity.demo:cow.name=Egg\nitem.demo:cow.name=Item\nentity.demo:cow.red.name=Red\n";
    let de = "entity.demo:cow.name=Kuh\nentity.demo:pig.name=Schwein\n";
    let mut server = Dispatcher::with_workspace(workspace_with(&[
        ("BP/entities/cow.json", entity),
        ("RP/entity/cow.entity.json", client),
        ("RP/texts/en_US.lang", en),
        ("RP/texts/de_DE.lang", de),
        ("BP/texts/en_US.lang", en),
    ]))
    .unwrap();
    initialize(&mut server, json!({"capabilities": {}}));
    let mut rename = |path: &str, text: &str, new_name: &str| {
        let uri = format!("file:///salp/project/{path}");
        server.handle(
            json!({"method":"textDocument/didOpen","params":{"textDocument":{
                "uri":uri,"languageId":"json","version":1,"text":text
            }}}),
        );
        server.handle(json!({"id":1,"method":"textDocument/rename","params":{
            "textDocument":{"uri":uri},"position":{"line":0,"character":text.find("demo:cow").unwrap()+2},
            "newName":new_name
        }}))[0]["result"].clone()
    };
    let edit = rename("BP/entities/cow.json", entity, "demo:calf");
    let changes = &edit["changes"];
    let key_edit = |line: u32, start: u32| {
        json!({"newText":"demo:calf","range":{
            "start":{"line":line,"character":start},"end":{"line":line,"character":start+8}
        }})
    };
    assert_eq!(
        changes["file:///salp/project/RP/texts/en_US.lang"],
        json!([key_edit(1, 7), key_edit(2, 22)])
    );
    assert_eq!(
        changes["file:///salp/project/RP/texts/de_DE.lang"],
        json!([key_edit(0, 7)])
    );
    assert!(changes
        .get("file:///salp/project/BP/texts/en_US.lang")
        .is_none());
    assert_eq!(
        rename("RP/entity/cow.entity.json", client, "demo:calf")["changes"],
        *changes
    );
    assert!(rename("BP/entities/cow.json", entity, "demo:pig").is_null());
}

#[test]
fn semantic_rename_updates_item_block_and_vanilla_names() {
    for (kind, old, new, keys, expected) in [
        (
            "item",
            "demo:wand",
            "demo:staff",
            "item.demo:wand=Wand\nitem.demo:wand.name=Wand\n",
            "item.demo:staff=Wand\nitem.demo:staff.name=Wand\n",
        ),
        (
            "block",
            "demo:ore",
            "demo:rock",
            "tile.demo:ore.name=Ore\n",
            "tile.demo:rock.name=Ore\n",
        ),
        (
            "entity",
            "demo:cow",
            "demo:calf",
            "action.hint.exit.demo:cow=Exit\nitem.demo:cow_spawn_egg.name=Egg\nentity.demo:cow.name=One\nentity.demo:cow.name=Two\n",
            "action.hint.exit.demo:calf=Exit\nitem.demo:calf_spawn_egg.name=Egg\nentity.demo:calf.name=One\nentity.demo:calf.name=Two\n",
        ),
        (
            "entity",
            "minecraft:cow",
            "minecraft:calf",
            "entity.cow.name=Cow\n",
            "entity.calf.name=Cow\n",
        ),
        (
            "entity",
            "demo:cow",
            "minecraft:calf",
            "entity.demo:cow.name=Cow\n",
            "entity.calf.name=Cow\n",
        ),
    ] {
        let path = format!(
            "BP/{}/test.json",
            match kind {
                "item" => "items",
                "block" => "blocks",
                _ => "entities",
            }
        );
        let source = json!({"format_version":"1.21.0",(format!("minecraft:{kind}")):{"description":{"identifier":old},"components":{}}}).to_string();
        let server = Dispatcher::with_workspace(workspace_with(&[
            (&path, &source),
            ("RP/texts/en_US.lang", keys),
        ]))
        .unwrap();
        let plan = server
            .analysis
            .semantic_rename_plan(
                &format!("file:///salp/project/{path}"),
                (0, source.find(old).unwrap() as u32 + 1),
                new,
            )
            .unwrap();
        assert_eq!(
            plan.changes
                .iter()
                .find(|change| change.path == "RP/texts/en_US.lang")
                .map(|change| change.source.as_str()),
            Some(expected),
            "{kind} {old}"
        );
    }
}

/// The new text of each edit that renaming `old` to `new` asks for, by file.
fn file_rename_edits(server: &mut Dispatcher, old: &str, new: &str) -> Vec<(String, Vec<String>)> {
    let uri = |path: &str| format!("file:///salp/project/{path}");
    let edit = server.handle(json!({
        "jsonrpc": "2.0", "id": 1, "method": "workspace/willRenameFiles",
        "params": {"files": [{"oldUri": uri(old), "newUri": uri(new)}]}
    }))[0]["result"]
        .clone();
    let mut edits = edit["changes"]
        .as_object()
        .into_iter()
        .flatten()
        .map(|(uri, edits)| {
            (
                uri.trim_start_matches("file:///salp/project/").to_owned(),
                edits
                    .as_array()
                    .unwrap()
                    .iter()
                    .map(|edit| edit["newText"].as_str().unwrap().to_owned())
                    .collect(),
            )
        })
        .collect::<Vec<_>>();
    edits.sort();
    edits
}

#[test]
fn renaming_a_file_updates_the_paths_that_name_it() {
    let particle = |texture: &str| {
        format!(
            r#"{{"format_version":"1.10.0","particle_effect":{{"description":{{"identifier":"demo:x","basic_render_parameters":{{"material":"particles_alpha","texture":"{texture}"}}}}}}}}"#
        )
    };
    let ember = particle("textures/particle/ember");
    let mut server = Dispatcher::with_workspace(workspace_with(&[
        ("RP/particles/ember.particle.json", &ember),
        (
            "RP/particles/other.particle.json",
            &particle("textures/particle/ember_two"),
        ),
        ("RP/textures/particle/ember.png", ""),
        ("RP/textures/particle/ember_two.png", ""),
        (
            "BP/entities/cow.json",
            r#"{"format_version":"1.21.0","minecraft:entity":{"description":{"identifier":"demo:cow"},"components":{"minecraft:loot":{"table":"loot_tables/cow.json"}}}}"#,
        ),
        ("BP/loot_tables/cow.json", r#"{"pools":[]}"#),
    ]))
    .unwrap();
    initialize(&mut server, json!({"capabilities": {}}));
    let edits = |path: &str, texts: &[&str]| {
        (
            path.to_owned(),
            texts
                .iter()
                .map(|text| (*text).to_owned())
                .collect::<Vec<_>>(),
        )
    };

    assert_eq!(
        file_rename_edits(
            &mut server,
            "RP/textures/particle/ember.png",
            "RP/textures/particle/spark.png"
        ),
        [edits(
            "RP/particles/ember.particle.json",
            &["textures/particle/spark"]
        )]
    );
    // Only the extension changes, which the effect does not name.
    assert_eq!(
        file_rename_edits(
            &mut server,
            "RP/textures/particle/ember.png",
            "RP/textures/particle/ember.tga"
        ),
        []
    );
    // A path written with its extension keeps it.
    assert_eq!(
        file_rename_edits(
            &mut server,
            "BP/loot_tables/cow.json",
            "BP/loot_tables/calf.json"
        ),
        [edits("BP/entities/cow.json", &["loot_tables/calf.json"])]
    );
}

#[test]
fn renaming_files_updates_the_commands_and_scripts_that_name_them() {
    let mut server = Dispatcher::with_workspace(workspace_with(&[
        (
            "BP/functions/main.mcfunction",
            "function demo/start\nexecute as @a run function demo:start\nloot spawn ~ ~ ~ loot \"mobs/cow\"\nloot spawn ~ ~ ~ loot mobs/cow\nstructure load demo:house ~ ~ ~\nstructure load mystructure:hut ~ ~ ~\ntag @s add demo/start\n",
        ),
        ("BP/functions/demo/start.mcfunction", "say hi\n"),
        ("BP/functions/tick.json", r#"{"values":["demo/start"]}"#),
        ("BP/loot_tables/mobs/cow.json", r#"{"pools":[]}"#),
        ("BP/structures/demo/house.mcstructure", ""),
        ("BP/structures/hut.mcstructure", ""),
        (
            "BP/animation_controllers/cow.json",
            r#"{"format_version":"1.10.0","animation_controllers":{"controller.animation.cow":{"states":{"default":{"on_entry":["/function demo/start","/loot spawn ~ ~ ~ loot \"mobs/cow\""]}}}}}"#,
        ),
        (
            "BP/scripts/main.ts",
            "import { grow } from './lib/grow.js'\nimport './lib'\nplayer.runCommand('function demo/start')\nplayer.runCommand(\"loot spawn ~ ~ ~ loot \\\"mobs/cow\\\"\")\nworld.structureManager.place('demo:house', d, l)\nworld.getLootTableManager().getLootTable('mobs/cow')\n",
        ),
        ("BP/scripts/lib/index.ts", "export {}\n"),
        (
            "BP/scripts/lib/grow.ts",
            "import { size } from './size.js'\nimport { other } from '../other'\nexport const grow = 1\n",
        ),
        ("BP/scripts/lib/size.ts", "export const size = 1\n"),
        ("BP/scripts/other.ts", "export const other = 1\n"),
    ]))
    .unwrap();
    initialize(&mut server, json!({"capabilities": {}}));
    let mut edits = |old: &str, new: &str| {
        file_rename_edits(&mut server, old, new)
            .into_iter()
            .map(|(path, texts)| format!("{path}: {}", texts.join(" | ")))
            .collect::<Vec<_>>()
    };

    assert_eq!(
        edits(
            "BP/functions/demo/start.mcfunction",
            "BP/functions/demo/go.mcfunction"
        ),
        [
            "BP/animation_controllers/cow.json: demo/go",
            "BP/functions/main.mcfunction: demo/go | demo:go",
            "BP/functions/tick.json: demo/go",
            "BP/scripts/main.ts: demo/go",
        ]
    );
    // A name with a space needs quotes, escaped inside a string literal.
    assert_eq!(
        edits(
            "BP/functions/demo/start.mcfunction",
            "BP/functions/demo/go on.mcfunction"
        ),
        [
            r#"BP/animation_controllers/cow.json: \"demo/go on\""#,
            r#"BP/functions/main.mcfunction: "demo/go on" | "demo:go on""#,
            "BP/functions/tick.json: demo/go on",
            r#"BP/scripts/main.ts: \"demo/go on\""#,
        ]
    );
    assert_eq!(
        edits("BP/loot_tables/mobs/cow.json", "BP/loot_tables/calf.json"),
        [
            r#"BP/animation_controllers/cow.json: \"calf\""#,
            r#"BP/functions/main.mcfunction: "calf" | calf"#,
            r#"BP/scripts/main.ts: \"calf\" | calf"#,
        ]
    );
    assert_eq!(
        edits(
            "BP/structures/demo/house.mcstructure",
            "BP/structures/house.mcstructure"
        ),
        [
            "BP/functions/main.mcfunction: mystructure:house",
            "BP/scripts/main.ts: mystructure:house",
        ]
    );
    assert_eq!(
        edits(
            "BP/structures/hut.mcstructure",
            "BP/structures/demo/hut.mcstructure"
        ),
        ["BP/functions/main.mcfunction: demo:hut"]
    );
    // Moving a script changes what names it and what it names.
    assert_eq!(
        edits("BP/scripts/lib/grow.ts", "BP/scripts/grow.ts"),
        [
            "BP/scripts/lib/grow.ts: ./lib/size.js | ./other",
            "BP/scripts/main.ts: ./grow.js",
        ]
    );
    assert_eq!(
        edits("BP/scripts/lib/grow.ts", "grow.ts"),
        [
            "BP/scripts/lib/grow.ts: ./BP/scripts/lib/size.js | ./BP/scripts/other",
            "BP/scripts/main.ts: ../../grow.js",
        ]
    );
    // Scripts moved together keep the imports between them.
    assert_eq!(
        edits("BP/scripts/lib", "BP/scripts/util/lib"),
        [
            "BP/scripts/lib/grow.ts: ../../other",
            "BP/scripts/main.ts: ./util/lib/grow.js | ./util/lib",
        ]
    );
}

#[test]
fn renaming_a_folder_updates_the_paths_into_it_and_deleting_one_forgets_its_files() {
    let mut server = Dispatcher::with_workspace(workspace_with(&[
        (
            "RP/particles/ember.particle.json",
            r#"{"format_version":"1.10.0","particle_effect":{"description":{"identifier":"demo:x","basic_render_parameters":{"material":"particles_alpha","texture":"textures/fx/hot/ember"}}}}"#,
        ),
        ("RP/textures/fx/hot/ember.png", ""),
        ("RP/textures/fxtra/ember.png", ""),
    ]))
    .unwrap();
    initialize(&mut server, json!({"capabilities": {}}));
    assert_eq!(
        file_rename_edits(&mut server, "RP/textures/fx", "RP/textures/effects"),
        [(
            "RP/particles/ember.particle.json".to_owned(),
            vec!["textures/effects/hot/ember".to_owned()]
        )]
    );

    let exists = |server: &Dispatcher, path: &str| {
        server
            .analysis()
            .contains_project_file(&format!("file:///salp/project/{path}"))
    };
    server.apply_workspace_file_change("RP/textures/fx", None, None);
    assert!(!exists(&server, "RP/textures/fx/hot/ember.png"));
    assert!(exists(&server, "RP/textures/fxtra/ember.png"));
}

#[test]
fn renaming_files_updates_the_names_scripts_put_together() {
    let main = r#"
const NS = 'demo'
const GO = 'demo/go'
const LOOT = { cow: 'mobs/cow' }
player.runCommand(`function demo/go`)
player.runCommand(`execute as ${target} run function ${GO}`)
player.runCommand(`function ${NS}/${kind}`)
player.runCommand('function ' + NS + '/go')
player.runCommand(`function other/${kind}`)
player.runCommand(`function ${kind}/go`)
player.runCommand(`execute positioned ~${x} ~ ~ run loot spawn ~ ~ ~ loot "mobs/${kind}"`)
player.sendMessage(NS)
tables.getLootTable(LOOT.cow)
world.structureManager.place(`demo:${kind}`, d, l)
"#;
    let mut server = Dispatcher::with_workspace(workspace_with(&[
        ("BP/functions/demo/go.mcfunction", ""),
        ("BP/functions/demo/stop.mcfunction", ""),
        ("BP/functions/other/go.mcfunction", ""),
        ("BP/loot_tables/mobs/cow.json", r#"{"pools":[]}"#),
        ("BP/structures/demo/house.mcstructure", ""),
        ("BP/scripts/main.ts", main),
    ]))
    .unwrap();
    initialize(&mut server, json!({"capabilities": {}}));
    // Each changed line, as it reads after the rename.
    let mut renamed = |old: &str, new: &str| {
        let uri = |path: &str| format!("file:///salp/project/{path}");
        let response = server.handle(json!({
            "jsonrpc": "2.0", "id": 1, "method": "workspace/willRenameFiles",
            "params": {"files": [{"oldUri": uri(old), "newUri": uri(new)}]}
        }));
        let edits = response[0]["result"]["changes"][uri("BP/scripts/main.ts")]
            .as_array()
            .cloned()
            .unwrap_or_default();
        let mut lines = main.lines().map(str::to_owned).collect::<Vec<_>>();
        for edit in edits.iter().rev() {
            let at = |end: &str, field: &str| edit["range"][end][field].as_u64().unwrap() as usize;
            let line = &mut lines[at("start", "line")];
            line.replace_range(
                at("start", "character")..at("end", "character"),
                edit["newText"].as_str().unwrap(),
            );
        }
        main.lines()
            .zip(lines)
            .filter(|(before, after)| before != after)
            .map(|(_, after)| after)
            .collect::<Vec<_>>()
    };
    // One file: a name whose end is unknown may be any file, so it stays.
    assert_eq!(
        renamed(
            "BP/functions/demo/go.mcfunction",
            "BP/functions/demo/run.mcfunction"
        ),
        [
            "const GO = 'demo/run'",
            "player.runCommand(`function demo/run`)",
            "player.runCommand('function ' + NS + '/run')",
        ]
    );
    // The message reads `NS` too, so it keeps its value.
    assert_eq!(
        renamed("BP/functions/demo", "BP/functions/start"),
        [
            "const GO = 'start/go'",
            "player.runCommand(`function start/go`)",
            "player.runCommand(`function start/${kind}`)",
            "player.runCommand('function ' + 'start' + '/go')",
        ]
    );
    assert_eq!(
        renamed(
            "BP/loot_tables/mobs/cow.json",
            "BP/loot_tables/mobs/calf.json"
        ),
        ["const LOOT = { cow: 'mobs/calf' }"]
    );
    assert_eq!(
        renamed("BP/loot_tables/mobs", "BP/loot_tables/farm/animals"),
        [
            "const LOOT = { cow: 'farm/animals/cow' }",
            "player.runCommand(`execute positioned ~${x} ~ ~ run loot spawn ~ ~ ~ loot \"farm/animals/${kind}\"`)",
        ]
    );
    assert_eq!(
        renamed("BP/structures/demo", "BP/structures/town"),
        ["world.structureManager.place(`town:${kind}`, d, l)"]
    );
}

#[test]
fn renaming_a_loot_table_skips_reassigned_object_members() {
    let script = |assignment: &str| {
        format!("const loot = {{ cow: 'cow' }}; {assignment} tables.getLootTable(loot.cow)")
    };
    let mut server = Dispatcher::with_workspace(workspace_with(&[
        ("BP/loot_tables/cow.json", r#"{"pools":[]}"#),
        ("BP/loot_tables/pig.json", r#"{"pools":[]}"#),
        ("BP/scripts/unchanged.js", &script("")),
        (
            "BP/scripts/typed.ts",
            &script("type LootKey = keyof typeof loot;"),
        ),
        ("BP/scripts/assigned.js", &script("loot.cow = 'pig';")),
        ("BP/scripts/receiver.js", &script("loot.valueOf().cow = 'pig';")),
        ("BP/scripts/method.js", "const loot = { cow: 'cow', change() { this.cow = 'pig'; } }; loot.change(); tables.getLootTable(loot.cow)"),
        ("BP/scripts/non-null.ts", "const loot = { cow: 'cow', change() { this.cow = 'pig'; } }; (loot?.change!)(); tables.getLootTable(loot.cow)"),
        ("BP/scripts/optional.ts", &script("const alias = loot.valueOf?.(); alias.cow = 'pig';")),
        ("BP/scripts/tagged.js", &script("loot.valueOf``.cow = 'pig';")),
        ("BP/scripts/computed.js", &script("loot['valueOf']().cow = 'pig';")),
        ("BP/scripts/exported.js", "export const loot = { cow: 'cow' }; tables.getLootTable(loot.cow)"),
        ("BP/scripts/bracket.js", &script("loot['cow'] = 'pig';")),
        (
            "BP/scripts/alias.js",
            &script("const other = loot; other.cow = 'pig';"),
        ),
        (
            "BP/scripts/assign.js",
            &script("Object.assign(loot, { cow: 'pig' });"),
        ),
    ]))
    .unwrap();
    initialize(&mut server, json!({"capabilities": {}}));
    assert_eq!(
        file_rename_edits(
            &mut server,
            "BP/loot_tables/cow.json",
            "BP/loot_tables/calf.json"
        ),
        [
            ("BP/scripts/typed.ts".to_owned(), vec!["'calf'".to_owned()]),
            (
                "BP/scripts/unchanged.js".to_owned(),
                vec!["calf".to_owned()]
            )
        ]
    );
}

#[test]
fn renamed_names_are_spelled_for_the_string_that_holds_them() {
    let mut server = Dispatcher::with_workspace(workspace_with(&[
        ("BP/functions/go.mcfunction", ""),
        ("BP/loot_tables/cow.json", r#"{"pools":[]}"#),
        (
            "BP/scripts/main.ts",
            "import './lib'\nconst COW = 'cow'\ntables.getLootTable('cow')\ntables.getLootTable(COW)\nplayer.runCommand('function go')\nplayer.runCommand(`function go`)\n",
        ),
        ("BP/scripts/lib.ts", "export {}\n"),
    ]))
    .unwrap();
    initialize(&mut server, json!({"capabilities": {}}));
    let mut edits = |old: &str, new: &str| {
        file_rename_edits(&mut server, old, new)
            .into_iter()
            .flat_map(|(_, texts)| texts)
            .collect::<Vec<_>>()
    };
    // Only commands quote a name with a space.
    assert_eq!(
        edits("BP/loot_tables/cow.json", "BP/loot_tables/big cow.json"),
        ["big cow", "big cow"]
    );
    assert_eq!(
        edits(
            "BP/functions/go.mcfunction",
            "BP/functions/let's go.mcfunction"
        ),
        [r#"\"let\'s go\""#, r#""let's go""#]
    );
    assert_eq!(
        edits("BP/scripts/lib.ts", "BP/scripts/bob's.ts"),
        [r"./bob\'s"]
    );
}

#[test]
fn renaming_a_material_keeps_the_materials_built_on_it() {
    let entity = r#"{"format_version":"1.10.0","minecraft:client_entity":{"description":{"identifier":"demo:ghost","materials":{"default":"ghost"}}}}"#;
    let materials = r#"{"materials":{"version":"1.0.0","ghost:entity_alphatest":{},"glow:ghost":{},"ghost_two:entity":{}}}"#;
    let mut server = Dispatcher::with_workspace(workspace_with(&[
        ("RP/entity/ghost.entity.json", entity),
        ("RP/materials/ghost.material", materials),
    ]))
    .unwrap();
    initialize(&mut server, json!({"capabilities": {}}));
    let uri = "file:///salp/project/RP/entity/ghost.entity.json";
    server.handle(json!({
        "jsonrpc": "2.0", "method": "textDocument/didOpen",
        "params": {"textDocument": {"uri": uri, "languageId": "json", "version": 1, "text": entity}}
    }));
    let character = entity.rfind("ghost").unwrap() + 1;
    let edit = server.handle(json!({
        "jsonrpc": "2.0", "id": 1, "method": "textDocument/rename",
        "params": {"textDocument": {"uri": uri}, "position": {"line": 0, "character": character}, "newName": "spirit"}
    }))[0]["result"]["changes"]
        .clone();
    let edits = |uri: &str| {
        edit[uri]
            .as_array()
            .unwrap()
            .iter()
            .map(|edit| edit["range"]["start"]["character"].as_u64().unwrap() as usize)
            .collect::<BTreeSet<_>>()
    };
    assert_eq!(edits(uri), BTreeSet::from([character - 1]));
    assert_eq!(
        edits("file:///salp/project/RP/materials/ghost.material"),
        BTreeSet::from([
            materials.find("ghost:").unwrap(),
            materials.find("glow:ghost").unwrap() + "glow:".len(),
        ])
    );
}

#[test]
fn hovering_a_material_shows_what_it_inherits_and_how_it_looks() {
    let entity = r#"{"format_version":"1.10.0","minecraft:client_entity":{"description":{"identifier":"demo:ghost","materials":{"default":"ghost","shell":"sheep"}}}}"#;
    let materials = r#"{"materials":{"version":"1.0.0","ghost:entity_alphablend":{"blendDst":"One","+states":["DisableCulling"]}}}"#;
    let mut server = Dispatcher::with_workspace(workspace_with(&[
        ("RP/entity/ghost.entity.json", entity),
        ("RP/materials/ghost.material", materials),
    ]))
    .unwrap();
    initialize(&mut server, json!({"capabilities": {}}));
    let mut hover = |path: &str, text: &str, at: &str| {
        let uri = format!("file:///salp/project/{path}");
        server.handle(json!({
            "jsonrpc": "2.0", "method": "textDocument/didOpen",
            "params": {"textDocument": {"uri": uri, "languageId": "json", "version": 1, "text": text}}
        }));
        server.handle(json!({
            "jsonrpc": "2.0", "id": 1, "method": "textDocument/hover",
            "params": {"textDocument": {"uri": uri}, "position": {"line": 0, "character": text.find(at).unwrap() + 1}}
        }))[0]["result"]["contents"]["value"]
            .as_str()
            .unwrap_or_default()
            .to_owned()
    };
    let used = hover("RP/entity/ghost.entity.json", entity, "ghost\",\"shell");
    // The link to the defining file stays.
    assert!(used.contains("ghost.material"), "{used}");
    for text in [
        &used,
        &hover("RP/materials/ghost.material", materials, "ghost:"),
    ] {
        assert!(text.contains("Inherits `entity_alphablend`\n"), "{text}");
        assert!(
            text.contains("Look: additive, double-sided, takes the overlay color"),
            "{text}"
        );
        assert!(!text.contains("1.16.201"), "{text}");
    }
    let vanilla = hover("RP/entity/ghost.entity.json", entity, "sheep");
    assert!(
        vanilla.contains("tinted by a color mask") && vanilla.contains("1.16.201"),
        "{vanilla}"
    );
}

fn code_actions(
    server: &mut Dispatcher,
    uri: &str,
    position: Value,
    diagnostics: Value,
) -> Vec<Value> {
    server.handle(json!({
        "jsonrpc": "2.0", "id": 7, "method": "textDocument/codeAction",
        "params": {"textDocument": {"uri": uri}, "range": {"start": position, "end": position},
        "context": {"diagnostics": diagnostics}}
    }))[0]["result"]
        .as_array()
        .unwrap()
        .clone()
}

fn open_and_collect(server: &mut Dispatcher, uri: &str, text: &str) -> Vec<Value> {
    server.handle(json!({"jsonrpc": "2.0", "method": "textDocument/didOpen",
        "params": {"textDocument": {"uri": uri, "languageId": "json", "version": 1, "text": text}}}))
        .into_iter()
        .flat_map(|message| message["params"]["diagnostics"].as_array().cloned().unwrap_or_default())
        .collect()
}

#[test]
fn quick_fixes_suggest_allowed_values_and_required_properties() {
    let spawn = r#"{"format_version":"1.8.0","minecraft:spawn_rules":{"description":{"identifier":"demo:zombie","population_control":"monstr"},"conditions":[]}}"#;
    let entity = r#"{"minecraft:entity":{"description":{"identifier":"demo:zombie","is_spawnable":true,"is_summonable":true},"components":{}}}"#;
    let mut server = Dispatcher::with_workspace(workspace_with(&[
        ("BP/spawn_rules/zombie.json", spawn),
        ("BP/entities/zombie.json", entity),
    ]))
    .unwrap();
    initialize(&mut server, json!({"capabilities": {}}));

    let spawn_uri = "file:///salp/project/BP/spawn_rules/zombie.json";
    let diagnostics = open_and_collect(&mut server, spawn_uri, spawn);
    let enum_diagnostic = diagnostics
        .iter()
        .find(|diagnostic| diagnostic["data"]["subcode"] == "enum")
        .expect("population_control is rejected")
        .clone();
    let actions = code_actions(
        &mut server,
        spawn_uri,
        enum_diagnostic["range"]["start"].clone(),
        json!([enum_diagnostic]),
    );
    assert_eq!(actions[0]["title"], "Change to \"monster\"");
    assert_eq!(actions[0]["isPreferred"], true);
    let edit = &actions[0]["edit"]["changes"][spawn_uri][0];
    assert_eq!(edit["newText"], "monster");
    let start = spawn.find("monstr").unwrap() as u64;
    assert_eq!(edit["range"]["start"]["character"], start);
    assert_eq!(edit["range"]["end"]["character"], start + 6);

    assert!(actions.len() <= 3);

    // The project's own names are offered the same way.
    let misspelled = r#"{"format_version":"1.21.0","minecraft:entity":{"description":{"identifier":"demo:cart"},"component_groups":{"demo:grown":{}},"components":{},"events":{"demo:grow":{"add":{"component_groups":["demo:grow"]}}}}}"#;
    let uri = "file:///salp/project/BP/entities/cart.json";
    let diagnostics = open_and_collect(&mut server, uri, misspelled);
    let reference = diagnostics
        .iter()
        .find(|diagnostic| diagnostic["data"]["rule"] == "std/schema/unknown-reference")
        .unwrap_or_else(|| panic!("{diagnostics:#?}"));
    let actions = code_actions(
        &mut server,
        uri,
        reference["range"]["start"].clone(),
        json!([reference]),
    );
    assert_eq!(actions[0]["title"], "Change to \"demo:grown\"");
    assert!(actions.len() <= 3);

    let entity_uri = "file:///salp/project/BP/entities/zombie.json";
    let diagnostics = open_and_collect(&mut server, entity_uri, entity);
    let required = diagnostics
        .iter()
        .find(|diagnostic| diagnostic["data"]["subcode"] == "required")
        .expect("format_version is required")
        .clone();
    let actions = code_actions(
        &mut server,
        entity_uri,
        required["range"]["start"].clone(),
        json!([required]),
    );
    let action = actions
        .iter()
        .find(|action| action["title"] == "Add `format_version`")
        .expect("required fix");
    let edit = &action["edit"]["changes"][entity_uri][0];
    let text = edit["newText"].as_str().unwrap();
    assert!(!text.contains('$'), "{text}");
    // Apply the edit (single-line fixture) and check the result is valid.
    assert_eq!(edit["range"]["start"]["line"], 0);
    let start = edit["range"]["start"]["character"].as_u64().unwrap() as usize;
    let end = edit["range"]["end"]["character"].as_u64().unwrap() as usize;
    let fixed = format!("{}{}{}", &entity[..start], text, &entity[end..]);
    let value: Value = serde_json::from_str(&fixed).expect("fixed entity is JSON");
    assert!(value["format_version"].is_string(), "{fixed}");
}

#[test]
fn a_quick_fix_declares_a_name_another_add_on_defines() {
    let mut server = Dispatcher::with_workspace(workspace_with(&[])).unwrap();
    initialize(&mut server, json!({"capabilities": {}}));
    let uri = "file:///salp/project/BP/functions/a.mcfunction";
    let source = "tag @s remove other:marked\n";
    let diagnostics = open_and_collect(&mut server, uri, source);
    assert_eq!(
        diagnostics[0]["data"]["rule"], "std/schema/undeclared-name",
        "{diagnostics:#?}"
    );
    let start = diagnostics[0]["range"]["start"].clone();
    let actions = code_actions(&mut server, uri, start, json!(diagnostics));
    let action = actions
        .iter()
        .find(|action| action["title"] == "Declare \"other:marked\" in config.json")
        .unwrap_or_else(|| panic!("{actions:#?}"));
    let edits = &action["edit"]["changes"]["file:///salp/project/config.json"];
    let text = edits[0]["newText"].as_str().unwrap();
    let text = text.split_whitespace().collect::<String>();
    assert!(
        text.contains(r#""check":{"definedElsewhere":{"tags":["other:marked"]}}"#),
        "{text}"
    );
}

#[test]
fn a_quick_fix_ignores_a_problem_in_place() {
    let mut server = Dispatcher::with_workspace(workspace_with(&[])).unwrap();
    initialize(&mut server, json!({"capabilities": {}}));
    let uri = "file:///salp/project/BP/functions/a.mcfunction";
    let source = "say hi\r\nnotacommand\r\n";
    let diagnostics = open_and_collect(&mut server, uri, source);
    let rule = diagnostics[0]["data"]["rule"].as_str().unwrap();
    let start = diagnostics[0]["range"]["start"].clone();
    // Two problems of one rule on a line need one comment.
    let twice = json!([diagnostics[0], diagnostics[0]]);
    let actions = code_actions(&mut server, uri, start.clone(), twice);
    let ignores = actions.iter().filter(|action| action["kind"] == "quickfix");
    assert_eq!(ignores.count(), 1, "{actions:#?}");
    let action = actions.last().unwrap();
    assert_eq!(action["title"], format!("Ignore `{rule}` here"));
    assert_eq!(action["kind"], "quickfix");
    assert_eq!(action["isPreferred"], false);
    assert_eq!(action["diagnostics"].as_array().unwrap().len(), 2);
    let line = json!({"line": 1, "character": 0});
    assert_eq!(
        action["edit"]["changes"][uri],
        json!([{"range": {"start": line, "end": line},
                "newText": format!("# salp-ignore {rule}\r\n")}])
    );
    let fixed = format!("say hi\r\n# salp-ignore {rule}\r\nnotacommand\r\n");
    assert!(open_and_collect(&mut server, uri, &fixed).is_empty());

    let broken = "file:///salp/project/BP/entities/broken.json";
    let diagnostics = open_and_collect(&mut server, broken, "{\n\"a\" 1}");
    assert_eq!(diagnostics[0]["data"]["rule"], "std/json/syntax");
    let start = diagnostics[0]["range"]["start"].clone();
    let actions = code_actions(&mut server, broken, start, json!(diagnostics));
    assert!(!actions
        .iter()
        .any(|action| action["title"].as_str().unwrap().starts_with("Ignore")));
}

#[test]
fn quick_fix_adds_missing_translation_keys() {
    let item = r#"{"format_version":"1.21.0","minecraft:item":{"description":{"identifier":"demo:sword"},"components":{"minecraft:display_name":{"value":"item.demo:magic_sword.name"}}}}"#;
    let mut server = Dispatcher::with_workspace(workspace_with(&[
        ("BP/items/sword.json", item),
        ("RP/texts/en_US.lang", "item.demo:other.name=Other"),
    ]))
    .unwrap();
    initialize(&mut server, json!({"capabilities": {}}));
    let uri = "file:///salp/project/BP/items/sword.json";
    open_and_collect(&mut server, uri, item);
    let at = json!({"line": 0, "character": item.find("item.demo:magic").unwrap() + 3});
    let actions = code_actions(&mut server, uri, at, json!([]));
    let action = actions
        .iter()
        .find(|action| action["title"] == "Add \"item.demo:magic_sword.name\" to en_US.lang")
        .expect("translation fix");
    let edit = &action["edit"]["changes"]["file:///salp/project/RP/texts/en_US.lang"][0];
    assert_eq!(
        edit["newText"],
        "\nitem.demo:magic_sword.name=Magic Sword\n"
    );
    assert_eq!(edit["range"]["start"], json!({"line": 0, "character": 26}));

    // A key that already exists gets no action.
    let defined = json!({"line": 0, "character": item.find("item.demo:magic").unwrap() + 3});
    server.apply_workspace_file_change(
        "RP/texts/en_US.lang",
        Some("item.demo:magic_sword.name=Magic Sword\n"),
        None,
    );
    server.poll_diagnostics(true);
    assert!(code_actions(&mut server, uri, defined, json!([]))
        .iter()
        .all(|action| !action["title"].as_str().unwrap().starts_with("Add \"item.")));
}

#[test]
fn inlay_hints_show_translations_and_colors_are_reported() {
    let item = r#"{"format_version":"1.21.0","minecraft:item":{"description":{"identifier":"demo:sword"},"components":{"minecraft:display_name":{"value":"item.demo:sword.name"}}}}"#;
    let fog = "{\n  \"minecraft:fog_settings\": {\n    \"distance\": {\"air\": {\"fog_color\": \"#ABCDEF\", \"render_distance_type\": \"render\"}},\n    \"volumetric\": {\"media_coefficients\": {\"air\": {\"scattering\": [0.5, 0.25, 1.0]}}},\n    \"tint\": {\"color\": [255, 0, 0]}\n  }\n}";
    let mut server = Dispatcher::with_workspace(workspace_with(&[
        ("BP/items/sword.json", item),
        (
            "RP/texts/en_US.lang",
            "item.demo:sword.name=Sword of a Very Long Name That Keeps Going On\n",
        ),
        ("RP/texts/de_DE.lang", "item.demo:sword.name=Schwert\n"),
        ("RP/fogs/demo.json", fog),
    ]))
    .unwrap();
    initialize(&mut server, json!({"capabilities": {}}));
    let item_uri = "file:///salp/project/BP/items/sword.json";
    open_and_collect(&mut server, item_uri, item);
    let hints = server.handle(json!({"jsonrpc": "2.0", "id": 1, "method": "textDocument/inlayHint",
        "params": {"textDocument": {"uri": item_uri}, "range": {"start": {"line": 0, "character": 0}, "end": {"line": 1, "character": 0}}}}))[0]["result"]
        .as_array()
        .unwrap()
        .clone();
    assert_eq!(hints.len(), 1, "{hints:?}");
    assert_eq!(
        hints[0]["label"],
        "= Sword of a Very Long Name That Keeps Goi…"
    );
    let end =
        (item.find("item.demo:sword.name").unwrap() + "item.demo:sword.name".len() + 1) as u64;
    assert_eq!(hints[0]["position"], json!({"line": 0, "character": end}));
    assert!(hints[0]["tooltip"].as_str().unwrap().ends_with("(en_US)"));

    let fog_uri = "file:///salp/project/RP/fogs/demo.json";
    open_and_collect(&mut server, fog_uri, fog);
    let colors = server.handle(
        json!({"jsonrpc": "2.0", "id": 2, "method": "textDocument/documentColor",
        "params": {"textDocument": {"uri": fog_uri}}}),
    )[0]["result"]
        .as_array()
        .unwrap()
        .clone();
    // The hex string and the "color" array; `scattering` is not named as a color.
    assert_eq!(colors.len(), 2, "{colors:?}");
    assert_eq!(
        colors[0]["range"]["start"],
        json!({"line": 2, "character": 38})
    );
    assert_eq!(
        colors[1]["color"],
        json!({"red": 1.0, "green": 0.0, "blue": 0.0, "alpha": 1.0})
    );
    let presentation = server.handle(json!({"jsonrpc": "2.0", "id": 3, "method": "textDocument/colorPresentation",
        "params": {"textDocument": {"uri": fog_uri}, "range": colors[1]["range"], "color": {"red": 0.0, "green": 1.0, "blue": 0.0, "alpha": 1.0}}}))[0]["result"][0]["label"]
        .clone();
    assert_eq!(presentation, "[0, 255, 0]");
}

fn config_with_target(target: &str) -> String {
    json!({
        "name": "Demo",
        "namespace": "demo",
        "targetVersion": target,
        "packs": { "behaviorPack": "BP", "resourcePack": "RP" },
        "salp": {}
    })
    .to_string()
}

#[test]
fn config_changes_sweep_closed_files_again() {
    let item = r#"{"format_version":"1.21.0","minecraft:item":{"description":{"identifier":"demo:sword"},"components":{}}}"#;
    let mut server =
        Dispatcher::with_workspace(workspace_with(&[("BP/items/sword.json", item)])).unwrap();
    initialize(
        &mut server,
        json!({"capabilities": {}, "initializationOptions": {"workspaceDiagnostics": true}}),
    );
    let uri = "file:///salp/project/BP/items/sword.json";
    let before = drain_published(&mut server);
    assert!(before.get(uri).is_none_or(Vec::is_empty), "{before:?}");

    // Validation settings change; no declaration does.
    server.apply_workspace_file_change("config.json", Some(&config_with_target("1.20.0")), None);
    let after = drain_published(&mut server);
    assert!(
        after
            .get(uri)
            .is_some_and(|diagnostics| !diagnostics.is_empty()),
        "an item newer than the target version is reported: {after:?}"
    );
}

#[test]
fn snapshot_replacement_clears_fixed_closed_files() {
    let uri = "file:///salp/project/BP/functions/broken.mcfunction";
    let mut server = Dispatcher::with_workspace(workspace_with(&[(
        "BP/functions/broken.mcfunction",
        "notacommand at all\n",
    )]))
    .unwrap();
    initialize(
        &mut server,
        json!({"capabilities": {}, "initializationOptions": {"workspaceDiagnostics": true}}),
    );
    let before = drain_published(&mut server);
    assert!(
        before
            .get(uri)
            .is_some_and(|diagnostics| !diagnostics.is_empty()),
        "{before:?}"
    );

    server
        .set_workspace_snapshot(workspace_with(&[(
            "BP/functions/broken.mcfunction",
            "say hi\n",
        )]))
        .unwrap();
    let after = drain_published(&mut server);
    assert_eq!(after.get(uri), Some(&Vec::new()), "{after:?}");
}

#[test]
fn workspace_symbols_point_at_declarations_not_comments() {
    let entity = "{\n  // see \"demo:broken\" for details\n  \"format_version\": \"1.21.0\",\n  \"minecraft:entity\": {\n    \"description\": { \"identifier\": \"demo:broken\" }\n  }\n}";
    let animation = "{\n  \"format_version\": \"1.10.0\",\n  // \"animation.demo.walk\"\n  \"animations\": {\n    \"animation.demo.walk\": {}\n  }\n}";
    let mut server = Dispatcher::with_workspace(workspace_with(&[
        ("BP/entities/broken.json", entity),
        ("RP/animations/walk.json", animation),
    ]))
    .unwrap();
    initialize(&mut server, json!({"capabilities": {}}));
    let start = |query: &str, server: &mut Dispatcher| {
        server.handle(json!({"jsonrpc": "2.0", "id": 2, "method": "workspace/symbol", "params": {"query": query}}))[0]["result"][0]["location"]["range"]["start"]
            .clone()
    };
    assert_eq!(
        start("demo:broken", &mut server),
        json!({"line": 4, "character": 36})
    );
    assert_eq!(
        start("animation.demo.walk", &mut server),
        json!({"line": 4, "character": 5})
    );
}

#[test]
fn json_editor_model_exposes_event_references_for_wiring() {
    let uri = "file:///salp/workspace/BP/entities/demo.json";
    let source = r#"{
  "format_version": "1.21.0",
  "minecraft:entity": {
    "description": { "identifier": "demo:entity" },
    "components": {
      "minecraft:damage_sensor": { "triggers": { "on_damage": { "filters": { "test": "is_family", "value": "player" }, "event": "demo:hurt" } } }
    },
    "events": { "demo:hurt": {} }
  }
}"#;
    let snapshot = WorkspaceSnapshot {
        root_uri: "file:///salp/workspace".into(),
        config_source:
            r#"{"name":"Entity","targetVersion":"1.21.0","packs":{"behaviorPack":"BP"}}"#.into(),
        files: vec![WorkspaceFileEntry {
            bytes: None,
            path: "BP/entities/demo.json".into(),
            source: source.into(),
        }],
        revision: 0,
    };
    let mut server = Dispatcher::with_workspace(snapshot).unwrap();
    server.handle(json!({
        "jsonrpc": "2.0", "method": "textDocument/didOpen",
        "params": { "textDocument": { "uri": uri, "languageId": "json", "version": 1, "text": source } }
    }));
    let models = server.analysis().json_editor_models(
        uri,
        &["/minecraft:entity/components/minecraft:damage_sensor/triggers/on_damage".into()],
        false,
        false,
        None,
    );
    let model = models.models[0].as_ref().unwrap();
    let property = |name: &str| {
        model
            .properties
            .iter()
            .find(|property| property.name == name)
            .unwrap_or_else(|| panic!("model={model:?}"))
    };
    let event = property("event").reference.as_ref().unwrap();
    assert_eq!(event.kind, "entity");
    assert_eq!(event.key, "event");
    assert_eq!(event.scope, "document");
    assert!(property("filters").reference.is_none());
}

#[cfg(not(target_arch = "wasm32"))]
#[test]
fn closing_cancels_overlay_jobs_and_restores_the_disk_version() {
    let path = "BP/functions/close.mcfunction";
    let uri = "file:///salp/project/BP/functions/close.mcfunction";
    let mut server = Dispatcher::with_workspace(workspace_with(&[(path, "say disk\n")])).unwrap();
    server.handle(
        json!({"method":"textDocument/didOpen", "params":{"textDocument":{
            "uri":uri,"languageId":"mcfunction","version":1,"text":"say overlay\n"
        }}}),
    );
    let job = server.analysis.prepare_document_diagnostics(uri).unwrap();
    let stop = job.stop().clone();
    server.diagnostics.inject(salp_analysis::DiagnosticResult {
        uri: uri.into(),
        version: 1,
        findings: None,
        source: "".into(),
        stop: stop.clone(),
        lines: None,
    });
    server.handle(json!({"method":"textDocument/didClose", "params":{"textDocument":{"uri":uri}}}));
    assert!(stop.is_cancelled());
    assert!(salp_analysis::run_diagnostics(job).findings.is_none());
    assert!(!server.analysis.is_open(uri));
    assert_eq!(
        server
            .lint_sources()
            .into_iter()
            .find(|(candidate, _)| candidate == path)
            .unwrap()
            .1
            .as_ref(),
        "say disk\n"
    );
}

#[test]
fn cancelled_token_completion_does_not_consume_a_same_id_replacement() {
    let cancelled = salp_analysis::JobStop::default();
    cancelled.cancel();
    let mut server = Dispatcher::try_new().unwrap();
    let uri = "file:///workspace/reopened.molang";
    server.handle_deferred(json!({"method":"textDocument/didOpen", "params":{
        "textDocument":{"uri":uri,"languageId":"molang","version":1,"text":"2"}
    }}));
    server.semantic_tokens.schedule(
        json!(777),
        uri.into(),
        1,
        None,
        None,
        web_time::Instant::now() + crate::schedulers::DIAGNOSTIC_DEBOUNCE,
    );
    server.semantic_tokens.inject(
        json!(777),
        salp_analysis::SemanticResult {
            version: 1,
            tokens: Some(Box::new([0, 0, 1, 0, 0])),
            stop: cancelled,
        },
    );
    let responses = server.poll_diagnostics_with_budget(false, Some(Duration::ZERO));
    assert!(responses
        .iter()
        .all(|response| response.get("id") != Some(&json!(777))));
    assert!(server.semantic_tokens.has_work());
    server.semantic_tokens.inject(
        json!(777),
        salp_analysis::SemanticResult {
            version: 1,
            tokens: Some(Box::new([0, 0, 1, 5, 0])),
            stop: Default::default(),
        },
    );
    let responses = server.poll_diagnostics_with_budget(false, Some(Duration::ZERO));
    let response = responses
        .iter()
        .find(|response| response.get("id") == Some(&json!(777)))
        .unwrap();
    assert_eq!(response["result"]["data"], json!([0, 0, 1, 5, 0]));
    assert!(!server.semantic_tokens.has_work());
}

#[test]
fn encoded_polls_publish_what_value_polls_publish() {
    let open_uri = "file:///salp/project/BP/entities/open.json";
    let mut servers = [(); 2].map(|_| {
        let mut server = Dispatcher::with_workspace(workspace_with(&[
            ("BP/entities/broken.json", BROKEN_ENTITY),
            ("BP/functions/ok.mcfunction", "say hi\n"),
        ]))
        .unwrap();
        initialize(
            &mut server,
            json!({"capabilities": {}, "initializationOptions": {"workspaceDiagnostics": true}}),
        );
        server.handle_deferred(json!({
            "method": "textDocument/didOpen",
            "params": {"textDocument": {
                "uri": open_uri, "languageId": "json", "version": 1, "text": BROKEN_ENTITY
            }}
        }));
        server
    });
    let [values, encoded] = &mut servers;
    let expected = drain_published(values);
    assert!(!expected[ENTITY_URI].is_empty(), "closed file publishes");
    assert!(!expected[open_uri].is_empty(), "open file publishes");
    assert_eq!(drain_published_encoded(encoded), expected);
}

#[test]
fn encoded_polls_answer_semantic_tokens_like_value_polls() {
    let full = "file:///salp/project/BP/entities/full.json";
    let range = "file:///salp/project/BP/entities/range.json";
    let mut servers = [(); 2].map(|_| {
        let mut server = Dispatcher::with_workspace(workspace_with(&[])).unwrap();
        initialize(&mut server, json!({"capabilities": {}}));
        for uri in [full, range] {
            server.handle_deferred(json!({
                "method": "textDocument/didOpen",
                "params": {"textDocument": {
                    "uri": uri, "languageId": "json", "version": 1, "text": VALID_ENTITY
                }}
            }));
        }
        server.handle_deferred(json!({"jsonrpc": "2.0", "id": 0,
            "method": "textDocument/semanticTokens/full",
            "params": {"textDocument": {"uri": full}}}));
        server.handle_deferred(json!({"jsonrpc": "2.0", "id": 1,
        "method": "textDocument/semanticTokens/range",
        "params": {"textDocument": {"uri": range}, "range": {
            "start": {"line": 0, "character": 0}, "end": {"line": 0, "character": 40}
        }}}));
        server
    });
    let drain = |server: &mut Dispatcher, encoded: bool| {
        let mut responses = Vec::new();
        let deadline = std::time::Instant::now() + Duration::from_secs(120);
        while server.has_deferred_work() && std::time::Instant::now() < deadline {
            if encoded {
                responses.extend(
                    server
                        .poll_encoded_diagnostics_with_budget(true, None)
                        .into_iter()
                        .map(|message| {
                            serde_json::from_str::<Value>(&message.into_json()).unwrap()
                        }),
                );
            } else {
                responses.extend(server.poll_diagnostics(true));
            }
            std::thread::sleep(Duration::from_millis(2));
        }
        responses.retain(|message| message.get("id").is_some());
        responses.sort_by_key(|message| message["id"].as_u64());
        responses
    };
    let [values, encoded] = &mut servers;
    let expected = drain(values, false);
    assert_eq!(expected.len(), 2);
    assert!(expected
        .iter()
        .all(|response| !response["result"]["data"].as_array().unwrap().is_empty()));
    assert_eq!(drain(encoded, true), expected);
}

#[test]
fn diagnostic_results_reuse_the_analysis_line_index() {
    let open_uri = "file:///salp/project/BP/entities/open.json";
    let mut server = Dispatcher::with_workspace(workspace_with(&[(
        "BP/entities/broken.json",
        BROKEN_ENTITY,
    )]))
    .unwrap();
    initialize(&mut server, json!({"capabilities": {}}));
    server.handle_deferred(json!({
        "method": "textDocument/didOpen",
        "params": {"textDocument": {
            "uri": open_uri, "languageId": "json", "version": 1, "text": BROKEN_ENTITY
        }}
    }));
    let jobs = [
        server.analysis.prepare_project_diagnostics(ENTITY_URI),
        server.analysis.prepare_document_diagnostics(open_uri),
    ];
    for job in jobs {
        let result = salp_analysis::run_diagnostics(job.unwrap());
        assert!(result.lines.is_some(), "analysis line index");
        let findings = result.findings.as_deref().unwrap();
        assert!(!findings.is_empty());
        let reused = result.publish_diagnostics().unwrap();
        let fresh = salp_analysis::PublishDiagnostics::new(&result.source, findings);
        assert_eq!(reused.fingerprint(), fresh.fingerprint());
    }
}

#[cfg(not(target_arch = "wasm32"))]
#[test]
fn semantic_tokens_for_an_unchanged_document_start_without_typing_debounce() {
    let mut server = Dispatcher::try_new().unwrap();
    let uri = "file:///workspace/settled.molang";
    server.handle_deferred(json!({"method":"textDocument/didOpen", "params":{
        "textDocument":{"uri":uri,"languageId":"molang","version":1,"text":"1 + 2"}
    }}));
    // Opening analyzes at once, so nothing settles any more.
    let _ = server.poll_diagnostics(false);
    server.handle_deferred(json!({"id": 1, "method":"textDocument/semanticTokens/full",
        "params":{"textDocument":{"uri":uri}}}));
    let due = server.semantic_tokens.next_due().expect("queued");
    assert!(due <= web_time::Instant::now());
    assert_eq!(server.until_next_wake(), Some(Duration::ZERO));
}

#[cfg(not(target_arch = "wasm32"))]
#[test]
fn semantic_tokens_after_an_edit_wait_with_its_diagnostics() {
    let mut server = Dispatcher::try_new().unwrap();
    let uri = "file:///workspace/typing.molang";
    server.handle_deferred(json!({"method":"textDocument/didOpen", "params":{
        "textDocument":{"uri":uri,"languageId":"molang","version":1,"text":"1"}
    }}));
    let _ = server.poll_diagnostics(false);
    server.handle_deferred(json!({"method":"textDocument/didChange", "params":{
        "textDocument":{"uri":uri,"version":2},
        "contentChanges":[{"text":"1 + 2"}]
    }}));
    server.handle_deferred(json!({"id": 2, "method":"textDocument/semanticTokens/full",
        "params":{"textDocument":{"uri":uri}}}));
    let diagnostics = server.diagnostics.pending_due(uri).expect("debounced");
    assert_eq!(server.semantic_tokens.next_due(), Some(diagnostics));
    // The host sleeps until the debounce ends instead of ticking meanwhile.
    let wait = server.until_next_wake().expect("deadline");
    assert!(wait > Duration::ZERO && wait <= crate::schedulers::DIAGNOSTIC_DEBOUNCE);
}

#[test]
fn an_idle_server_reports_no_wake_deadline() {
    let server = Dispatcher::try_new().unwrap();
    assert!(!server.has_deferred_work());
    assert_eq!(server.until_next_wake(), None);
}

#[test]
fn call_hierarchy_follows_function_callers_and_callees() {
    let main = "say hi\nfunction demo/start\n";
    let start = "function main\n";
    let tick = "{\"values\":[\"main\"]}";
    let controller = "{\"format_version\":\"1.10.0\",\"animation_controllers\":{\"controller.animation.demo\":{\"states\":{\"default\":{\"on_entry\":[\"/function demo/start\"]}}}}}";
    let mut server = Dispatcher::with_workspace(workspace_with(&[
        ("BP/functions/main.mcfunction", main),
        ("BP/functions/demo/start.mcfunction", start),
        ("BP/functions/tick.json", tick),
        ("BP/animation_controllers/demo.json", controller),
    ]))
    .unwrap();
    initialize(&mut server, json!({"capabilities": {}}));
    let root = "file:///salp/project/";
    let main_uri = format!("{root}BP/functions/main.mcfunction");
    let start_uri = format!("{root}BP/functions/demo/start.mcfunction");
    server.handle(json!({
        "jsonrpc": "2.0", "method": "textDocument/didOpen",
        "params": {"textDocument": {"uri": main_uri, "languageId": "mcfunction", "version": 1, "text": main}}
    }));

    // The file itself, and the function a `function` command names.
    let prepare = |server: &mut Dispatcher, line: u32, character: u32| {
        server.handle(json!({
            "jsonrpc": "2.0", "id": 1, "method": "textDocument/prepareCallHierarchy",
            "params": {"textDocument": {"uri": main_uri}, "position": {"line": line, "character": character}}
        }))[0]["result"][0]
            .clone()
    };
    let item = prepare(&mut server, 0, 1);
    assert_eq!(item["name"], "main");
    assert_eq!(item["kind"], 12);
    let callee = prepare(&mut server, 1, 12);
    assert_eq!(callee["name"], "demo/start");
    assert_eq!(callee["uri"], start_uri);

    let names = |calls: &Value, key: &str| {
        calls
            .as_array()
            .unwrap()
            .iter()
            .map(|call| call[key]["detail"].as_str().unwrap().to_owned())
            .collect::<Vec<_>>()
    };
    let incoming = server.handle(json!({
        "jsonrpc": "2.0", "id": 2, "method": "callHierarchy/incomingCalls",
        "params": {"item": item}
    }))[0]["result"]
        .clone();
    assert_eq!(
        names(&incoming, "from"),
        [
            "BP/functions/demo/start.mcfunction",
            "BP/functions/tick.json"
        ]
    );
    // The caller's range is its command's argument.
    assert_eq!(
        incoming[0]["fromRanges"][0],
        json!({"start": {"line": 0, "character": 9}, "end": {"line": 0, "character": 13}})
    );
    assert_eq!(incoming[0]["from"]["kind"], 12);
    assert_eq!(incoming[1]["from"]["kind"], 1);

    let outgoing = server.handle(json!({
        "jsonrpc": "2.0", "id": 3, "method": "callHierarchy/outgoingCalls",
        "params": {"item": item}
    }))[0]["result"]
        .clone();
    assert_eq!(
        names(&outgoing, "to"),
        ["BP/functions/demo/start.mcfunction"]
    );
    assert_eq!(
        outgoing[0]["fromRanges"][0],
        json!({"start": {"line": 1, "character": 9}, "end": {"line": 1, "character": 19}})
    );

    // A controller command calls `demo/start`; a cycle is one level per request.
    let start_incoming = server.handle(json!({
        "jsonrpc": "2.0", "id": 4, "method": "callHierarchy/incomingCalls",
        "params": {"item": callee}
    }))[0]["result"]
        .clone();
    assert_eq!(
        names(&start_incoming, "from"),
        [
            "BP/animation_controllers/demo.json",
            "BP/functions/main.mcfunction"
        ]
    );

    // An unsaved edit that drops the call drops the caller.
    server.handle(json!({
        "jsonrpc": "2.0", "method": "textDocument/didChange",
        "params": {"textDocument": {"uri": main_uri, "version": 2}, "contentChanges": [{"text": "say hi\n"}]}
    }));
    let start_incoming = server.handle(json!({
        "jsonrpc": "2.0", "id": 5, "method": "callHierarchy/incomingCalls",
        "params": {"item": callee}
    }))[0]["result"]
        .clone();
    assert_eq!(
        names(&start_incoming, "from"),
        ["BP/animation_controllers/demo.json"]
    );
}

#[test]
fn replacing_a_workspace_clears_the_published_uri_in_the_previous_root() {
    let mut server = Dispatcher::with_workspace(workspace_with(&[(
        "BP/entities/broken.json",
        BROKEN_ENTITY,
    )]))
    .unwrap();
    initialize(
        &mut server,
        json!({"capabilities": {}, "initializationOptions": {"workspaceDiagnostics": true}}),
    );
    assert!(!drain_published(&mut server)[ENTITY_URI].is_empty());
    let mut next = workspace_with(&[]);
    next.root_uri = "file:///salp/other".into();
    server.set_workspace_snapshot(next).unwrap();
    assert_eq!(
        drain_published(&mut server),
        BTreeMap::from([(ENTITY_URI.to_owned(), vec![])])
    );
}

#[test]
fn replacing_a_workspace_republishes_matching_problems_at_the_new_root() {
    let mut snapshot = workspace_with(&[("BP/entities/broken.json", BROKEN_ENTITY)]);
    let mut server = Dispatcher::with_workspace(snapshot.clone()).unwrap();
    initialize(
        &mut server,
        json!({"capabilities": {}, "initializationOptions": {"workspaceDiagnostics": true}}),
    );
    let problems = drain_published(&mut server).remove(ENTITY_URI).unwrap();
    assert!(!problems.is_empty());
    snapshot.root_uri = "file:///salp/other".into();
    server.set_workspace_snapshot(snapshot).unwrap();
    assert_eq!(
        drain_published(&mut server),
        BTreeMap::from([
            (ENTITY_URI.to_owned(), vec![]),
            (ENTITY_URI.replace("project", "other"), problems),
        ])
    );
}

#[test]
fn committing_overlay_for_queries_still_sweeps_closed_files() {
    let mut server = Dispatcher::with_workspace(workspace_with(&[
        ("BP/entities/broken.json", VALID_ENTITY),
        ("BP/functions/ok.mcfunction", "say hi\n"),
    ]))
    .unwrap();
    initialize(
        &mut server,
        json!({"capabilities": {}, "initializationOptions": {"workspaceDiagnostics": true}}),
    );
    server.handle_deferred(json!({"method":"textDocument/didOpen", "params":{
        "textDocument": {"uri":ENTITY_URI,"languageId":"json","version":1,"text":VALID_ENTITY}
    }}));
    drain_published(&mut server);
    for version in 2..=5 {
        let swept = server
            .workspace_diagnostics
            .swept_inputs()
            .cloned()
            .unwrap();
        let text = VALID_ENTITY.replace("demo:broken", &format!("demo:edit{version}"));
        server.handle_deferred(json!({"method":"textDocument/didChange","params":{
            "textDocument":{"uri":ENTITY_URI,"version":version},"contentChanges":[{"text":text}]
        }}));
        assert!(server.analysis.has_pending_project_changes());
        match version {
            2 => {
                let _ = server.typescript_sources();
            }
            3 => {
                let _ = server.lint_sources();
            }
            4 => {
                let _ = server.prepare_lint(&[]);
            }
            _ => server.commit_project_query_inputs(),
        }
        drain_published(&mut server);
        assert_ne!(
            server.workspace_diagnostics.swept_inputs(),
            Some(&swept),
            "edit {version}"
        );
    }
}

#[test]
fn replacing_a_workspace_retires_queued_and_editor_diagnostics() {
    for just_closed in [true, false] {
        let path = "BP/entities/broken.json";
        let mut server =
            Dispatcher::with_workspace(workspace_with(&[(path, BROKEN_ENTITY)])).unwrap();
        initialize(
            &mut server,
            json!({"capabilities": {}, "initializationOptions": {"workspaceDiagnostics": true}}),
        );
        if just_closed {
            server.handle_deferred(json!({"method":"textDocument/didOpen", "params":{
                "textDocument":{"uri":ENTITY_URI,"languageId":"json","version":1,"text":BROKEN_ENTITY}
            }}));
        }
        assert!(!drain_published(&mut server)[ENTITY_URI].is_empty());
        if just_closed {
            server.handle_deferred(json!({"method":"textDocument/didClose", "params":{"textDocument":{"uri":ENTITY_URI}}}));
        } else {
            server.apply_workspace_file_change(path, Some(VALID_ENTITY), None);
        }
        assert!(server.workspace_diagnostics.is_queued(path));
        let mut next = workspace_with(&[(path, "{")]);
        next.root_uri = "file:///salp/other".into();
        server.set_workspace_snapshot(next).unwrap();
        let published = drain_published(&mut server);
        assert_eq!(published.get(ENTITY_URI), Some(&vec![]));
        assert!(!published[&ENTITY_URI.replace("project", "other")].is_empty());
    }
}

#[cfg(not(target_arch = "wasm32"))]
#[test]
fn project_commit_keeps_interrupted_diagnostics_waiting_until_flush() {
    let path = "BP/entities/test.json";
    let uri = "file:///salp/project/BP/entities/test.json";
    let mut server = Dispatcher::with_workspace(workspace_with(&[(path, "{}")])).unwrap();
    open_json_deferred(&mut server, uri, r#"{"value":1}"#);
    // The check still running at commit already covers this text version.
    server
        .diagnostics
        .track_in_flight(uri, 1, Default::default());
    let due = server.analysis.next_project_commit().unwrap();
    std::thread::sleep(due.saturating_duration_since(web_time::Instant::now()));
    let edit = web_time::Instant::now() + Duration::from_secs(60);
    server.last_edit = Some(edit);
    server.poll_diagnostics(false);
    assert!(!server.analysis.has_pending_project_changes());
    assert!(server.diagnostics.take_submitted().is_empty());
    assert_eq!(
        server.diagnostics.pending_due(uri),
        Some(edit + crate::schedulers::WORKSPACE_DIAGNOSTICS_IDLE)
    );
    assert!(drain_published(&mut server).contains_key(uri));
    assert_eq!(server.diagnostics.take_submitted(), [uri]);
}

#[cfg(not(target_arch = "wasm32"))]
#[test]
fn project_commit_keeps_edited_document_due_after_budget_expires() {
    let path = "BP/entities/test.json";
    let uri = "file:///salp/project/BP/entities/test.json";
    let other = "file:///other.molang";
    let mut server = Dispatcher::with_workspace(workspace_with(&[(path, "{}")])).unwrap();
    open_json_deferred(&mut server, uri, "{}");
    server.handle_deferred(json!({"method":"textDocument/didOpen", "params":{
        "textDocument":{"uri":other,"languageId":"molang","version":1,"text":"1"}
    }}));
    server
        .diagnostics
        .track_in_flight(other, 1, Default::default());
    server.handle_deferred(json!({"method":"textDocument/didChange","params":{
        "textDocument":{"uri":uri,"version":2},"contentChanges":[{"text":"{\"value\":2}"}]
    }}));
    let due = server.analysis.next_project_commit().unwrap();
    std::thread::sleep(due.saturating_duration_since(web_time::Instant::now()));
    server.last_edit = Some(web_time::Instant::now() + Duration::from_secs(60));
    server.poll_diagnostics_with_budget(false, Some(Duration::ZERO));
    assert!(!server.analysis.has_pending_project_changes());
    let now = web_time::Instant::now();
    assert!(server.diagnostics.pending_due(uri).unwrap() <= now);
    assert!(server.diagnostics.pending_due(other).unwrap() > now);
}

#[test]
fn project_commit_preserves_semantic_delta_until_close() {
    let path = "BP/entities/test.json";
    let uri = "file:///salp/project/BP/entities/test.json";
    let source = r#"{"value":1}"#;
    let mut server = Dispatcher::with_workspace(workspace_with(&[(path, source)])).unwrap();
    server.handle_deferred(json!({"method":"textDocument/didOpen","params":{
        "textDocument":{"uri":uri,"languageId":"json","version":1,"text":source}
    }}));
    let full = json!({"id":1,"method":"textDocument/semanticTokens/full",
        "params":{"textDocument":{"uri":uri}}});
    let before = server.handle(full.clone());
    let baseline = &before[0]["result"];
    let mut data = baseline["data"].as_array().unwrap().clone();
    let revision = server.analysis.project_revision();
    server.handle_deferred(json!({"method":"textDocument/didChange","params":{
        "textDocument":{"uri":uri,"version":2},"contentChanges":[{"text":"{\"value\":123}"}]
    }}));
    server.commit_project_query_inputs();
    assert!(server.analysis.project_revision() > revision);
    let delta = server.handle(
        json!({"id":2,"method":"textDocument/semanticTokens/full/delta",
        "params":{"textDocument":{"uri":uri},"previousResultId":baseline["resultId"]}}),
    );
    let edits = delta[0]["result"]["edits"].as_array().expect("delta");
    assert_eq!(edits.len(), 1);
    let start = edits[0]["start"].as_u64().unwrap() as usize;
    let count = edits[0]["deleteCount"].as_u64().unwrap() as usize;
    data.splice(
        start..start + count,
        edits[0]["data"].as_array().unwrap().iter().cloned(),
    );
    assert_eq!(server.handle(full)[0]["result"]["data"], json!(data));
    server.handle_deferred(
        json!({"method":"textDocument/didClose","params":{"textDocument":{"uri":uri}}}),
    );
    assert!(!server.semantic_token_results.contains_key(uri));
}
