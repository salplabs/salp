//! Exercise utility behavior in fresh processes so resource overrides and the
//! once-initialized data store cannot interfere with other tests.
#![cfg(not(target_arch = "wasm32"))]
use camino::Utf8Path;
use salp_bedrock_data::{initialize_bedrock_data, BedrockData};
use salp_fs::{MemFs, ProjectFs, ProjectFsExt};
use salp_project::{scaffold_catalog, scaffold_project, ScaffoldError, ScaffoldOptions};
use salp_project_config::parse_project_config;
use std::{collections::BTreeMap, process::Command, sync::Arc};

fn fixture(malformed_catalog: bool) -> Arc<[u8]> {
    let root = salp_bedrock_data::checkout::source_directory().unwrap();
    let mut files: BTreeMap<String, Vec<u8>> = BTreeMap::new();
    for path in [
        "bedrock/packDefinitions.json",
        "bedrock/experimentalGameplay.json",
        "bedrock/formatVersions.json",
        "bedrock/minecraftVersions.json",
    ] {
        files.insert(path.into(), std::fs::read(root.join(path)).unwrap());
    }
    // These are intentionally invalid domain declarations. Utilities require
    // their inventory and text encoding, but never compile schemas or indexes.
    for path in [
        "bedrock/fileDefinition/script.json",
        "bedrock/language/mcfunction/main.json",
        "bedrock/schema/test.json",
        "bedrock/lightningCache/test.json",
    ] {
        files.insert(path.into(), b"[".to_vec());
    }
    if malformed_catalog {
        files.insert("bedrock/experimentalGameplay.json".into(), b"[".to_vec());
    }
    BedrockData::from_sources(files)
        .unwrap()
        .encode(env!("CARGO_PKG_VERSION"))
        .into()
}

#[tokio::test]
async fn utilities_keep_resource_and_domain_boundaries() {
    let Ok(scenario) = std::env::var("SALP_TEST_UTILITY_SCENARIO") else {
        let missing = tempfile::tempdir().unwrap();
        for scenario in ["missing", "catalog-error", "domain-invalid"] {
            let output = Command::new(std::env::current_exe().unwrap())
                .args([
                    "--exact",
                    "utilities_keep_resource_and_domain_boundaries",
                    "--nocapture",
                ])
                .env("SALP_TEST_UTILITY_SCENARIO", scenario)
                .env("SALP_BEDROCK_DATA", missing.path().join("missing.bin"))
                .output()
                .unwrap();
            assert!(
                output.status.success(),
                "{scenario}: {}\n{}",
                String::from_utf8_lossy(&output.stdout),
                String::from_utf8_lossy(&output.stderr)
            );
        }
        return;
    };
    let fs = MemFs::new();
    let config = parse_project_config(r#"{"name":"test","packs":{"behaviorPack":"BP"}}"#).unwrap();
    fs.write_string(Utf8Path::new("BP/entities/test.json"), "{}")
        .await
        .unwrap();
    assert_eq!(
        salp_workspace::discover_pack_files(&fs, &config)
            .await
            .unwrap()
            .len(),
        1
    );
    let archive = salp_project::create_mcaddon(&fs, Utf8Path::new("BP"))
        .await
        .unwrap();
    assert_eq!(
        salp_export::extract_zip_entries(&archive).unwrap()[0]
            .0
            .as_str(),
        "entities/test.json"
    );
    let config_error = parse_project_config(r#"{"name": }"#).unwrap_err();
    assert!(!salp_project::host_error_from_config(config_error)
        .message
        .is_empty());
    if scenario == "missing" {
        let error = scaffold_catalog().unwrap_err();
        assert!(matches!(error, ScaffoldError::BedrockData(_)));
        let message = error.to_string();
        assert!(
            message.contains("missing.bin") && message.contains("SALP_BEDROCK_DATA"),
            "{message}"
        );
        return;
    }
    initialize_bedrock_data(
        BedrockData::from_bundle(fixture(scenario == "catalog-error")).unwrap(),
    )
    .unwrap();
    if scenario == "catalog-error" {
        let error = scaffold_project(&fs, &ScaffoldOptions::new("test"))
            .await
            .unwrap_err();
        assert!(matches!(error, ScaffoldError::BedrockData(_)));
        assert!(error
            .to_string()
            .contains("bedrock/experimentalGameplay.json"));
        assert!(!fs.exists(Utf8Path::new("config.json")).await.unwrap());
        return;
    }
    let catalog = scaffold_catalog().unwrap();
    assert_eq!(catalog.pack_types.len(), 4);
    let empty = MemFs::new();
    scaffold_project(&empty, &ScaffoldOptions::new("test"))
        .await
        .unwrap();
    let config = parse_project_config(
        &empty
            .read_to_string(Utf8Path::new("config.json"))
            .await
            .unwrap(),
    )
    .unwrap();
    assert_eq!(config.name, "test");
    assert!(empty
        .exists(Utf8Path::new("BP/manifest.json"))
        .await
        .unwrap());
}
