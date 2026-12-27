use std::path::Path;

use salp_bedrock_catalog::{BedrockCatalog, PackRoots};
use salp_json::JsonDocument;
use serde_json::json;

fn validate(catalog: &BedrockCatalog, roots: &PackRoots, root: &Path, path: &Path) {
    if path.is_dir() {
        let mut entries = std::fs::read_dir(path)
            .unwrap()
            .map(|entry| entry.unwrap().path())
            .collect::<Vec<_>>();
        entries.sort();
        for entry in entries {
            validate(catalog, roots, root, &entry);
        }
        return;
    }
    if path.extension().is_none_or(|extension| extension != "json") {
        return;
    }
    let source = std::fs::read_to_string(path).unwrap();
    let relative = path.strip_prefix(root).unwrap().to_string_lossy();
    let document = JsonDocument::parse(source.as_str());
    let definition = catalog
        .classify_with_content(catalog.classify_pack_path(&relative, roots), || {
            Some(&document)
        });
    let issues = document
        .issues()
        .iter()
        .map(|issue| format!("{issue:?}"))
        .collect::<Vec<_>>();
    let diagnostics = match (definition, document.root()) {
        (Some(definition), Some(instance)) => catalog
            .validate(definition, instance)
            .map(|findings| {
                findings
                    .into_iter()
                    .map(|finding| {
                        json!({
                            "code": finding.code, "pointer": finding.instance_path,
                            "message": finding.message, "help": finding.help,
                        })
                    })
                    .collect::<Vec<_>>()
            })
            .unwrap(),
        _ => Vec::new(),
    };
    println!(
        "{}",
        json!({"path": path, "definition": definition, "issues": issues, "diagnostics": diagnostics})
    );
}

fn main() {
    salp_bedrock_data::bedrock_data().expect("Bedrock data; run `cargo bedrock-data`");
    let catalog = BedrockCatalog::bundled().unwrap();
    for argument in std::env::args_os().skip(1) {
        let root = Path::new(&argument);
        let mut roots = PackRoots::default();
        for component in root.components().rev() {
            match component.as_os_str().to_str() {
                Some("behavior_pack" | "behavior_packs") => {
                    roots.behavior_pack = Some(".".into());
                    break;
                }
                Some("resource_pack" | "resource_packs") => {
                    roots.resource_pack = Some(".".into());
                    break;
                }
                _ => {}
            }
        }
        validate(&catalog, &roots, root, root);
    }
}
