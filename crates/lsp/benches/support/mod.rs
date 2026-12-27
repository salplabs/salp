use salp_lsp::{Dispatcher, WorkspaceFileEntry, WorkspaceSnapshot};

pub(super) fn entity_workspace(
    file_count: usize,
    root_uri: &str,
) -> (Dispatcher, String, &'static str) {
    let source = r#"{
  "format_version": "1.21.0",
  "minecraft:entity": {
    "description": { "identifier": "demo:bench" },
    "components": {}
  }
}"#;
    let files = (0..file_count)
        .map(|index| WorkspaceFileEntry {
            bytes: None,
            path: format!("BP/entities/entity_{index}.json"),
            source: source.into(),
        })
        .collect();
    let snapshot = WorkspaceSnapshot {
        root_uri: root_uri.into(),
        config_source: r#"{
          "name": "Bench",
          "targetVersion": "1.21.0",
          "packs": { "behavior": "BP" }
        }"#
        .into(),
        files,
        revision: 0,
    };
    let server = Dispatcher::with_workspace(snapshot).unwrap();
    let uri = format!("{root_uri}/BP/entities/entity_0.json");
    (server, uri, source)
}
