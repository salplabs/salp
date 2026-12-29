//! Independently shipped engines resolve without unrelated engines, on both hosts.

use std::collections::{BTreeMap, BTreeSet};
use std::thread;

use salp_architecture::*;

fn resolved(package: &str, features: Option<&str>, target: Option<&str>) -> BTreeSet<String> {
    let mut args = vec![
        "tree",
        "--locked",
        "-p",
        package,
        "--edges",
        "normal,build",
        "--prefix",
        "none",
        "--format",
        "{p}",
    ];
    if let Some(features) = features {
        args.push("--no-default-features");
        if !features.is_empty() {
            args.extend(["--features", features]);
        }
    }
    if let Some(target) = target {
        args.extend(["--target", target]);
    }
    cargo(&args)
        .lines()
        .filter_map(|line| line.split_whitespace().next())
        .map(str::to_owned)
        .collect()
}

#[test]
fn query_and_artifact_features_exclude_unrelated_engines() {
    let boundaries = query_boundaries();
    let graphs: Vec<_> = thread::scope(|scope| {
        let handles: Vec<_> = boundaries
            .iter()
            .map(|boundary| {
                scope.spawn(|| resolved(boundary.package, Some(boundary.features), boundary.target))
            })
            .collect();
        handles
            .into_iter()
            .map(|handle| handle.join().unwrap())
            .collect()
    });
    let mut findings = Vec::new();
    for (boundary, graph) in boundaries.iter().zip(graphs) {
        let allowed = resolved_domain_allowlist(boundary.package);
        let leaked: Vec<_> = graph
            .iter()
            .filter(|name| {
                boundary.forbidden.contains(name.as_str())
                    || (boundary.package == "salp_wasm"
                        && WASM_FORBIDDEN_PACKAGE_PREFIXES
                            .iter()
                            .any(|prefix| name.starts_with(prefix)))
                    || allowed.as_ref().is_some_and(|allowed| {
                        name.starts_with("salp_") && !allowed.contains(name.as_str())
                    })
            })
            .cloned()
            .collect();
        if !leaked.is_empty() {
            let features = if boundary.features.is_empty() {
                "core"
            } else {
                boundary.features
            };
            let target = boundary.target.unwrap_or("host");
            findings.push(format!(
                "{}[{features}] on {target} includes {}",
                boundary.package,
                leaked.join(", ")
            ));
        }
    }
    assert!(
        findings.is_empty(),
        "{}",
        report("Resolved engine boundaries", &findings)
    );
}

#[test]
fn shipped_cli_combines_the_native_engines_without_the_desktop_shell() {
    let graph = resolved("salp_cli", None, None);
    let mut findings = Vec::new();
    for name in SHIPPED_CLI_DEPS {
        if !graph.contains(*name) {
            findings.push(format!("the default CLI graph is missing {name}"));
        }
    }
    for name in graph.iter().filter(|name| name.starts_with("tauri")) {
        findings.push(format!("the default CLI graph includes {name}"));
    }
    assert!(
        findings.is_empty(),
        "{}",
        report("Shipped CLI dependency graph", &findings)
    );
}

/// Package features from `cargo tree`, merged over a package's host and target builds.
fn resolved_features(selection: &[&str], target: &str) -> BTreeMap<String, BTreeSet<String>> {
    let mut args = vec!["tree", "--locked", "--prefix", "none"];
    args.extend(["--format", "{p}|{f}", "--target", target]);
    args.extend(selection);
    let mut packages: BTreeMap<String, BTreeSet<String>> = BTreeMap::new();
    for line in cargo(&args).lines() {
        let Some((package, features)) = line.trim_end_matches(" (*)").rsplit_once('|') else {
            continue;
        };
        let name = package.split_whitespace().take(2).collect::<Vec<_>>();
        packages
            .entry(name.join(" "))
            .or_default()
            .extend(features.split(',').map(str::to_owned));
    }
    packages
}

/// A feature the anchor misses makes `cargo test-crate` and `cargo check-crate`
/// compile that package, and everything above it, again for some crates.
#[test]
fn feature_anchor_covers_every_workspace_feature() {
    let mut findings = BTreeSet::new();
    for target in [
        "aarch64-apple-darwin",
        "x86_64-unknown-linux-gnu",
        "x86_64-pc-windows-msvc",
    ] {
        let anchor = resolved_features(&["-p", FEATURE_ANCHOR, "-e", "normal,build"], target);
        let workspace = resolved_features(&["--workspace", "--exclude", "salp_desktop"], target);
        for (package, features) in anchor {
            let name = package.split(' ').next().unwrap();
            for feature in workspace[&package].difference(&features) {
                if !BUNDLE_COMPILE_FEATURES.contains(&(name, feature.as_str())) {
                    findings.insert(format!("crates/dev_features misses {name}/{feature}"));
                }
            }
        }
    }
    let findings: Vec<_> = findings.into_iter().collect();
    assert!(
        findings.is_empty(),
        "{}",
        report("Shared feature selection", &findings)
    );
}

#[test]
fn oxfmt_and_oxc_share_one_source() {
    let metadata: serde_json::Value =
        serde_json::from_str(&cargo(&["metadata", "--locked", "--format-version", "1"])).unwrap();
    let sources: BTreeSet<_> = metadata["packages"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|package| {
            matches!(
                package["name"].as_str(),
                Some("oxc" | "oxc_parser" | "oxc_ast" | "oxc_formatter" | "oxc_formatter_core")
            )
        })
        .map(|package| package["source"].as_str().unwrap())
        .collect();
    assert_eq!(
        sources.len(),
        1,
        "update Oxc and Oxfmt together: {sources:?}"
    );
}
