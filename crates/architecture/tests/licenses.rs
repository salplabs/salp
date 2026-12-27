//! Every resolved dependency declares an approved SPDX license; Salp itself is AGPL.

use salp_architecture::*;

#[test]
fn resolved_dependencies_use_approved_licenses() {
    let metadata: serde_json::Value =
        serde_json::from_str(&cargo(&["metadata", "--locked", "--format-version", "1"])).unwrap();
    let findings: Vec<String> = metadata["packages"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|package| {
            let license = package["license"].as_str();
            // Not in ALLOWED_LICENSES: an AGPL dependency would keep solvedDev
            // from offering Salp under other terms.
            if package["source"].is_null() && license == Some("AGPL-3.0-only") {
                return None;
            }
            license_failure(license)
                .map(|failure| format!("{} {}: {failure}", package["name"], package["version"]))
        })
        .collect();
    assert!(
        findings.is_empty(),
        "{}",
        report("Unapproved or missing dependency licenses", &findings)
    );
}

#[test]
fn license_expressions_need_every_identifier_approved() {
    assert_eq!(license_failure(Some("MIT OR Apache-2.0")), None);
    assert_eq!(
        license_failure(Some("Apache-2.0 WITH LLVM-exception")),
        None
    );
    assert_eq!(license_failure(Some("(MIT AND Zlib)")), None);
    assert_eq!(license_failure(None).as_deref(), Some("<missing>"));
    assert_eq!(license_failure(Some("")).as_deref(), Some("<missing>"));
    assert_eq!(
        license_failure(Some("MIT OR SSPL-1.0")).as_deref(),
        Some("MIT OR SSPL-1.0 (unknown: SSPL-1.0)")
    );
}
