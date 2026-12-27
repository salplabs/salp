//! Time TypeScript completion on a real project directory: identifier (with
//! auto-imports), call argument and member positions, first, warm and after an
//! edit. Run on a copy of the project; it is only read.
use salp_analysis::{Analysis, WorkspaceSnapshot};
use serde_json::{json, Value};
use std::time::Instant;

mod support;

const URI: &str = "file:///probe/BP/scripts/probe.ts";
const SOURCE: &str =
    "import { world } from '@minecraft/server';\nconst probe = wo\nworld.getDimension(\nworld.\n";
/// (label, line, character)
const POSITIONS: [(&str, u32, u32); 3] =
    [("identifier", 1, 16), ("argument", 2, 19), ("member", 3, 6)];

fn complete(analysis: &Analysis, line: u32, character: u32) -> (f64, usize, usize) {
    let start = Instant::now();
    let result = analysis
        .typescript_request(
            "textDocument/completion",
            &json!({"textDocument":{"uri":URI},"position":{"line":line,"character":character}}),
        )
        .expect("script request routed")
        .expect("completion succeeds");
    let elapsed = start.elapsed().as_secs_f64() * 1e3;
    let items = result["items"].as_array().cloned().unwrap_or_default();
    let auto_imports = items
        .iter()
        .filter(|item| item.pointer("/data/original/autoImport").is_some())
        .count();
    (elapsed, items.len(), auto_imports)
}

fn main() {
    let root = std::path::PathBuf::from(std::env::args().nth(1).expect("project dir"));
    salp_bedrock_data::bedrock_data().expect("Bedrock data; run `cargo bedrock-data`");
    let config_source = std::fs::read_to_string(root.join("config.json")).unwrap();
    let mut files = Vec::new();
    support::Files {
        index_binaries: false,
        skip_git: true,
    }
    .collect(&root, &root, &mut files);
    files.sort_by(|a, b| a.path.cmp(&b.path));
    let mut analysis = Analysis::try_new().unwrap();
    analysis
        .install_project(WorkspaceSnapshot {
            root_uri: "file:///probe".into(),
            config_source,
            files,
            revision: 1,
        })
        .unwrap();
    analysis.open_document(URI.into(), "typescript".into(), 1, SOURCE.into(), true);
    let mut output: Vec<Value> = Vec::new();
    for (phase, version) in [
        ("first", 1),
        ("warm", 1),
        ("edit", 2),
        ("edit_warm", 2),
        ("edit2", 3),
    ] {
        if version > 1 && !output.iter().any(|row| row["version"] == version) {
            let edited = format!("{SOURCE}// edit {version}\n");
            analysis.open_document(URI.into(), "typescript".into(), version, edited, true);
        }
        for (label, line, character) in POSITIONS {
            let (ms, items, auto_imports) = complete(&analysis, line, character);
            output.push(json!({"phase":phase,"version":version,"position":label,
                "ms":(ms * 1000.0).round() / 1000.0,"items":items,"autoImports":auto_imports}));
        }
    }
    for row in output {
        println!("{row}");
    }
}
