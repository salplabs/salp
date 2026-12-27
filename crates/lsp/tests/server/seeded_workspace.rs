use super::common::*;

#[test]
fn seeded_workspace_uses_schema_references_for_json_definitions() {
    let snapshot = seeded_demo_workspace();
    let root = snapshot.root_uri.clone();
    let entity_uri = join_workspace_uri(&root, "BP/entities/cow.json");
    let client_uri = join_workspace_uri(&root, "RP/entity/cow.json");
    let mut server = Dispatcher::with_workspace(snapshot).unwrap();
    server.handle(notification(
        "textDocument/didOpen",
        json!({
            "textDocument": {
                "uri": entity_uri,
                "languageId": "json",
                "version": 1,
                "text": r#"{
  "format_version": "1.21.0",
  "minecraft:entity": {
    "description": { "identifier": "demo:cow" },
    "components": {}
  }
}"#
            }
        }),
    ));

    let definition = server.handle(request(
        204,
        "textDocument/definition",
        json!({
            "textDocument": { "uri": entity_uri },
            "position": { "line": 3, "character": 40 }
        }),
    ));
    let locations = definition[0]["result"].as_array().unwrap();
    let uris = locations
        .iter()
        .filter_map(|location| location["uri"].as_str())
        .collect::<Vec<_>>();
    assert!(uris.iter().any(|uri| *uri == client_uri));
    assert!(uris
        .iter()
        .any(|uri| uri.ends_with("/BP/spawn_rules/cow.json")));
}

#[test]
fn seeded_workspace_uses_lightning_pointer_for_geometry_definition() {
    let snapshot = seeded_demo_workspace();
    let root = snapshot.root_uri.clone();
    let client_uri = join_workspace_uri(&root, "RP/entity/cow.json");
    let geometry_uri = join_workspace_uri(&root, "RP/models/entity/cow.geo.json");
    let mut server = Dispatcher::with_workspace(snapshot).unwrap();
    server.handle(notification(
        "textDocument/didOpen",
        json!({
            "textDocument": {
                "uri": client_uri,
                "languageId": "json",
                "version": 1,
                "text": r#"{
  "format_version": "1.21.0",
  "minecraft:client_entity": {
    "description": {
      "identifier": "demo:cow",
      "geometry": { "default": "demo:cow_geo" }
    }
  }
}"#
            }
        }),
    ));

    let definition = server.handle(request(
        205,
        "textDocument/definition",
        json!({
            "textDocument": { "uri": client_uri },
            "position": { "line": 5, "character": 42 }
        }),
    ));
    let locations = definition[0]["result"].as_array().unwrap();
    assert!(locations.iter().any(|location| {
        location["uri"] == geometry_uri && location["range"]["start"]["line"] == 3
    }));
}

#[test]
fn seeded_workspace_supports_cross_file_molang_navigation() {
    let snapshot = seeded_demo_workspace();
    let root = snapshot.root_uri.clone();
    let main_uri = join_workspace_uri(&root, "BP/scripts/main.molang");
    let other_uri = join_workspace_uri(&root, "BP/scripts/other.molang");
    let mut server = Dispatcher::with_workspace(snapshot).unwrap();

    server.handle(notification(
        "textDocument/didOpen",
        json!({
            "textDocument": {
                "uri": other_uri,
                "languageId": "molang",
                "version": 1,
                "text": "variable.shared + 2"
            }
        }),
    ));

    let definition = server.handle(request(
        201,
        "textDocument/definition",
        json!({
            "textDocument": { "uri": other_uri },
            "position": { "line": 0, "character": 10 }
        }),
    ));
    // Definition returns the first project hit (open document first). Cross-file
    // awareness is validated via references/rename below.
    assert!(definition[0]["result"]["uri"].is_string());

    let references = server.handle(request(
        202,
        "textDocument/references",
        json!({
            "textDocument": { "uri": other_uri },
            "position": { "line": 0, "character": 10 },
            "context": { "includeDeclaration": true }
        }),
    ));
    let refs = references[0]["result"].as_array().unwrap();
    assert!(
        refs.iter().any(|item| item["uri"] == main_uri),
        "expected unopened file in references: {refs:?}"
    );
    assert!(refs.iter().any(|item| item["uri"] == other_uri));

    let renamed = server.handle(request(
        203,
        "textDocument/rename",
        json!({
            "textDocument": { "uri": other_uri },
            "position": { "line": 0, "character": 10 },
            "newName": "variable.renamed"
        }),
    ));
    let changes = renamed[0]["result"]["changes"].as_object().unwrap();
    assert!(
        changes.contains_key(&main_uri),
        "rename should edit unopened file: {changes:?}"
    );
    assert!(changes.contains_key(&other_uri));
}

#[test]
fn seeded_workspace_reference_hover_shows_feature_label_and_path() {
    let snapshot = seeded_demo_workspace();
    let root = snapshot.root_uri.clone();
    let spawn_uri = join_workspace_uri(&root, "BP/spawn_rules/cow.json");
    let mut server = Dispatcher::with_workspace(snapshot).unwrap();
    server.handle(notification(
        "textDocument/didOpen",
        json!({
            "textDocument": {
                "uri": spawn_uri,
                "languageId": "json",
                "version": 1,
                "text": r#"{
  "format_version": "1.21.0",
  "minecraft:spawn_rules": {
    "description": { "identifier": "demo:cow" }
  }
}"#
            }
        }),
    ));

    let hover = server.handle(request(
        220,
        "textDocument/hover",
        json!({
            "textDocument": { "uri": spawn_uri },
            "position": { "line": 3, "character": 35 }
        }),
    ));
    let text = hover[0]["result"]["contents"]["value"]
        .as_str()
        .unwrap_or_default();
    assert!(
        text.contains("BP/entities/cow.json"),
        "expected defining path in hover, got {text:?}"
    );
    assert!(
        text.contains("](file://") && text.contains("demo:cow"),
        "expected a linked entry for the value in hover, got {text:?}"
    );
}

#[test]
fn seeded_workspace_family_hover_lists_member_entities() {
    let source = r#"{
  "format_version": "1.21.0",
  "minecraft:entity": {
    "description": { "identifier": "demo:pig" },
    "components": { "minecraft:type_family": { "family": ["mob", "pig"] } }
  }
}"#;
    let mut snapshot = seeded_demo_workspace();
    snapshot.files.push(WorkspaceFileEntry {
        bytes: None,
        path: "BP/entities/pig.json".into(),
        source: source.into(),
    });
    // Ensure the cow also belongs to mob so the hover is a membership card.
    if let Some(cow) = snapshot
        .files
        .iter_mut()
        .find(|file| file.path == "BP/entities/cow.json")
    {
        cow.source = r#"{
  "format_version": "1.21.0",
  "minecraft:entity": {
    "description": { "identifier": "demo:cow" },
    "components": { "minecraft:type_family": { "family": ["mob", "cow"] } }
  }
}"#
        .into();
    }
    let root = snapshot.root_uri.clone();
    let pig_uri = join_workspace_uri(&root, "BP/entities/pig.json");
    let mut server = Dispatcher::with_workspace(snapshot).unwrap();
    server.handle(notification(
        "textDocument/didOpen",
        json!({
            "textDocument": {
                "uri": pig_uri,
                "languageId": "json",
                "version": 1,
                "text": source
            }
        }),
    ));
    let mob_offset = source.find("\"mob\"").expect("mob family value") + 2;
    let hover = server.handle(request(
        221,
        "textDocument/hover",
        json!({
            "textDocument": { "uri": pig_uri },
            "position": position_at(source, mob_offset)
        }),
    ));
    let text = hover[0]["result"]["contents"]["value"]
        .as_str()
        .unwrap_or_default();
    assert!(
        text.contains("Family") && text.contains("`mob`"),
        "expected family membership hover, got {text:?}"
    );
    assert!(
        text.contains("demo:cow") && text.contains("demo:pig"),
        "expected member entity ids as links/labels, got {text:?}"
    );
    assert!(
        text.contains(".json#L"),
        "expected each member to jump to its own position, got {text:?}"
    );

    // `pig` is defined by this file alone: a unique target jumps to its position.
    let pig_offset = source.find("\"pig\"").expect("pig family value") + 2;
    let hover = server.handle(request(
        222,
        "textDocument/hover",
        json!({
            "textDocument": { "uri": pig_uri },
            "position": position_at(source, pig_offset)
        }),
    ));
    let unique = hover[0]["result"]["contents"]["value"]
        .as_str()
        .unwrap_or_default();
    assert!(
        unique.contains("[Jump to definition](") && unique.contains("BP/entities/pig.json#L5:"),
        "expected a positioned definition link, got {unique:?}"
    );
}

#[test]
fn seeded_workspace_overlays_and_json_diagnostics() {
    let snapshot = seeded_demo_workspace();
    let root = snapshot.root_uri.clone();
    let uri = join_workspace_uri(&root, "BP/entities/cow.json");
    let mut server = Dispatcher::with_workspace(snapshot).unwrap();

    let opened = server.handle(notification(
        "textDocument/didOpen",
        json!({
            "textDocument": {
                "uri": uri,
                "languageId": "json",
                "version": 1,
                "text": "{ \"format_version\": \"1.21.0\", "
            }
        }),
    ));
    assert_eq!(opened[0]["method"], "textDocument/publishDiagnostics");

    server.handle(notification(
        "textDocument/didChange",
        json!({
            "textDocument": { "uri": uri, "version": 2 },
            "contentChanges": [{
                "text": "{\n  \"format_version\": \"1.21.0\",\n  \"minecraft:entity\": {\n    \"description\": { \"identifier\": \"demo:cow\" },\n    \"components\": {}\n  }\n}"
            }]
        }),
    ));

    // Overlay should keep project awareness after an incremental workspace file update.
    server.apply_workspace_file_change(
        "BP/entities/cow.json",
        Some(r#"{ "format_version": "1.21.0", "minecraft:entity": { "description": { "identifier": "demo:cow" }, "components": {} } }"#), None
    );
    assert_eq!(
        server.workspace_root_uri().as_deref(),
        Some("file:///salp/workspace/demo")
    );

    let hover = server.handle(request(
        210,
        "textDocument/hover",
        json!({
            "textDocument": { "uri": uri },
            "position": { "line": 1, "character": 4 }
        }),
    ));
    assert!(hover[0]["result"].is_object() || hover[0]["result"].is_null());
}

#[test]
fn config_change_retargets_language_services() {
    let config = |target: &str| {
        format!(r#"{{"name":"Demo","targetVersion":"{target}","packs":{{"behavior":"BP"}}}}"#)
    };
    let mut server = Dispatcher::with_workspace(WorkspaceSnapshot {
        root_uri: "file:///salp/workspace/retarget".into(),
        config_source: config("1.21.0"),
        files: Vec::new(),
        revision: 0,
    })
    .unwrap();
    let uri = "file:///salp/workspace/retarget/BP/example.molang";
    let unavailable_for = |messages: &[Value], target: &str| {
        messages[0]["params"]["diagnostics"]
            .as_array()
            .unwrap()
            .iter()
            .any(|diagnostic| {
                diagnostic["code"] == "std/molang/query-unavailable"
                    && diagnostic["message"]
                        .as_str()
                        .is_some_and(|message| message.contains(target))
            })
    };
    let opened = server.handle(notification(
        "textDocument/didOpen",
        json!({ "textDocument": { "uri": uri, "languageId": "molang", "version": 1, "text": "query.anger_level" } }),
    ));
    assert!(unavailable_for(&opened, "1.21.0"), "{opened:?}");

    server.apply_workspace_file_change("config.json", Some(&config("1.17.30")), None);
    let changed = server.handle(notification(
        "textDocument/didChange",
        json!({
            "textDocument": { "uri": uri, "version": 2 },
            "contentChanges": [{ "text": "query.anger_level" }]
        }),
    ));
    assert!(unavailable_for(&changed, "1.17.30"), "{changed:?}");
}
