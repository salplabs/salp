//! Native language-session startup phases. Run each sample in a fresh process.
//!
//! Supply an absolute SALP_BEDROCK_DATA pointing to the packaged data bundle.
//! This follows the desktop's data/catalog warm-up, config-only Dispatcher
//! activation, and initial workspace seed installation. It excludes Tauri,
//! filesystem discovery, IPC, rendering, and subsequent background diagnostics.

use std::time::Instant;

use salp_lsp::{Dispatcher, WorkspaceFileEntry, WorkspaceSnapshot};

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let file_count = std::env::args()
        .nth(1)
        .map(|value| value.parse::<usize>())
        .transpose()?
        .unwrap_or(1_000);
    let root_uri = "file:///salp-language-startup";
    let config = r#"{"name":"startup","targetVersion":"1.26.50","packs":{"behaviorPack":"BP","resourcePack":"RP"}}"#;
    let initial = WorkspaceSnapshot {
        root_uri: root_uri.into(),
        config_source: config.into(),
        files: Vec::new(),
        revision: 0,
    };
    let seeded = WorkspaceSnapshot {
        files: (0..file_count)
            .map(|index| WorkspaceFileEntry { bytes: None,
                path: format!("BP/entities/entity_{index}.json"),
                source: salp_revision::Revision::from(format!(
                    r#"{{"minecraft:entity":{{"description":{{"identifier":"startup:entity_{index}"}}}}}}"#
                )),
            })
            .collect(),
        revision: 1,
        ..initial.clone()
    };

    let start = Instant::now();
    salp_bedrock_data::bedrock_data()?;
    let data_ms = start.elapsed().as_secs_f64() * 1_000.0;
    let start = Instant::now();
    salp_bedrock_catalog::BedrockCatalog::prefetch_bundled()?;
    let catalog_ms = start.elapsed().as_secs_f64() * 1_000.0;
    let start = Instant::now();
    let mut server = Dispatcher::with_workspace(initial)?;
    let activation_ms = start.elapsed().as_secs_f64() * 1_000.0;
    let start = Instant::now();
    server.set_workspace_snapshot(seeded)?;
    let seed_install_ms = start.elapsed().as_secs_f64() * 1_000.0;

    assert_eq!(server.workspace_root_uri().as_deref(), Some(root_uri));
    assert_eq!(server.workspace_revision(), Some(1));
    assert_eq!(server.lint_sources().len(), file_count);
    println!(
        "{}",
        serde_json::json!({
            "files": file_count,
            "data_ms": data_ms,
            "catalog_ms": catalog_ms,
            "activation_ms": activation_ms,
            "seed_install_ms": seed_install_ms,
            "activation_and_seed_ms": activation_ms + seed_install_ms,
            "all_phases_ms": data_ms + catalog_ms + activation_ms + seed_install_ms,
        })
    );
    Ok(())
}
