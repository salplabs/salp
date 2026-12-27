//! Cargo feature flags gate real code: no accidental empty host-axis or artifact features.

use std::collections::BTreeSet;

use salp_architecture::*;
use serde_json::Value;

fn package<'a>(metadata: &'a Value, name: &str) -> &'a Value {
    metadata["packages"]
        .as_array()
        .unwrap()
        .iter()
        .find(|package| package["name"] == name)
        .unwrap_or_else(|| panic!("missing workspace package {name}"))
}

fn feature<'a>(package: &'a Value, name: &str) -> Option<Vec<&'a str>> {
    package["features"][name]
        .as_array()
        .map(|items| items.iter().map(|item| item.as_str().unwrap()).collect())
}

#[test]
fn host_axis_crates_declare_native_and_wasm_features() {
    let metadata = workspace_metadata();
    let mut findings = Vec::new();
    for folder in HOST_AXIS {
        let package = package(&metadata, &format!("salp_{folder}"));
        for axis in ["native", "wasm"] {
            match feature(package, axis) {
                None => findings.push(format!("crates/{folder}: missing `{axis}` feature")),
                Some(items) if items.is_empty() => {
                    if !(axis == "wasm" && ALLOW_EMPTY_WASM.contains(folder)) {
                        findings.push(format!(
                            "crates/{folder}: feature `{axis}` is empty; enable host deps or add to ALLOW_EMPTY_WASM with a comment"
                        ));
                    }
                }
                Some(_) => {}
            }
        }
    }
    assert!(
        findings.is_empty(),
        "{}",
        report("Feature-flag matrix", &findings)
    );
}

#[test]
fn axis_and_artifact_features_are_not_empty_stubs() {
    let root = root();
    let metadata = workspace_metadata();
    let mut findings = Vec::new();
    for package in metadata["packages"].as_array().unwrap() {
        let manifest = std::path::Path::new(package["manifest_path"].as_str().unwrap());
        let Ok(relative) = manifest.strip_prefix(root.join("crates")) else {
            continue;
        };
        let folder = relative.iter().next().unwrap().to_string_lossy();
        for name in ["wasm", "native", "build", "language", "world"] {
            let empty = feature(package, name).is_some_and(|items| items.is_empty());
            if empty && !(name == "wasm" && ALLOW_EMPTY_WASM.contains(&folder.as_ref())) {
                findings.push(format!("crates/{folder}: feature `{name}` is empty []"));
            }
        }
    }
    assert!(
        findings.is_empty(),
        "{}",
        report("Empty stub features", &findings)
    );
}

#[test]
fn wasm_artifact_features_enable_optional_dependencies() {
    let metadata = workspace_metadata();
    let wasm = package(&metadata, "salp_wasm");
    let optional: BTreeSet<&str> = wasm["dependencies"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|dependency| dependency["optional"] == true)
        .map(|dependency| {
            dependency["rename"]
                .as_str()
                .unwrap_or_else(|| dependency["name"].as_str().unwrap())
        })
        .collect();
    let mut findings = Vec::new();
    for name in WASM_FEATURES {
        let Some(items) = feature(wasm, name) else {
            findings.push(format!("missing required feature `{name}`"));
            continue;
        };
        let enabled: Vec<&str> = items
            .iter()
            .filter_map(|item| item.strip_prefix("dep:"))
            .collect();
        if items.is_empty() {
            findings.push(format!(
                "feature `{name}` is empty; must enable optional deps via dep:"
            ));
        } else if enabled.is_empty() {
            findings.push(format!(
                "feature `{name}` enables {items:?} but no `dep:` optional crates"
            ));
        }
        for krate in enabled {
            if !optional.contains(krate) {
                findings.push(format!(
                    "feature `{name}` enables dep:{krate} but `{krate}` is not optional"
                ));
            }
        }
    }
    assert!(
        findings.is_empty(),
        "{}",
        report("salp_wasm artifact features", &findings)
    );
}
