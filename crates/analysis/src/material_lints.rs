//! Checks on a `.material` file that need other files or vanilla's materials;
//! `schema/material/main.json` covers the rest:
//!
//! - a parent neither vanilla nor the project defines
//!   (`std/material/unknown-parent`);
//! - a material inheriting from itself (`std/material/inheritance-cycle`);
//! - a material replacing one of vanilla's (`std/material/overrides-vanilla`).
//!
//! A name several project files define is not reported: those files merge.

use std::collections::HashSet;

use salp_bedrock::materials::{material_entries, MaterialKey, MaterialLibrary};
use salp_bedrock::BedrockProjectIndex;
use salp_bedrock_catalog::BedrockCatalog;
use serde_json::Value;

use super::diagnostics::SourcePointers;
use crate::{Finding, Severity};

/// Whether files of `definition` have material checks.
pub(crate) fn checks(definition: &str) -> bool {
    definition == "material"
}

/// Vanilla's material names, lowercase: the current list and the snapshot's.
fn is_vanilla(names: &HashSet<String>, vanilla: &MaterialLibrary, name: &str) -> bool {
    names.contains(&name.to_ascii_lowercase()) || vanilla.contains(name)
}

pub(crate) fn material_findings(
    path: &str,
    root: &Value,
    pointers: &SourcePointers<'_>,
    catalog: &BedrockCatalog,
    index: Option<&BedrockProjectIndex>,
) -> Vec<Finding> {
    let Some((prefix, entries)) = material_entries(root) else {
        return Vec::new();
    };
    let mut findings = Vec::new();
    let mut report = |pointer: &str, severity: Severity, rule: &str, message: String| {
        findings.push(Finding {
            range: pointers.range(pointer),
            severity,
            code: Some(format!("salp.material.{rule}")),
            source: Some("salp".into()),
            rule: format!("std/material/{rule}"),
            message,
            ..Default::default()
        });
    };
    let vanilla = MaterialLibrary::vanilla();
    // The snapshot misses names newer than it: the entity schemas list
    // theirs, and `particles_add` is the one particles gained.
    let names: HashSet<String> = catalog
        .values_for_schema_reference(
            "bedrock/schema/general/vanilla/material.json",
            &Default::default(),
        )
        .into_iter()
        .map(|name| name.to_ascii_lowercase())
        .chain(["particles_add".to_owned()])
        .collect();
    let materials = match index {
        Some(index) => MaterialLibrary::for_project(index, Some((path, root))),
        None => {
            let mut materials = vanilla.clone();
            materials.read(root, true);
            materials
        }
    };
    for key in entries.keys().filter(|key| *key != "version") {
        // The schema reports a key that is not `name` or `name:parent`.
        let Some(MaterialKey { name, parent }) = MaterialKey::parse(key) else {
            continue;
        };
        let pointer = format!("{prefix}/{}", salp_json::escape_pointer_segment(key));
        if is_vanilla(&names, &vanilla, name) {
            report(
                &pointer,
                Severity::Hint,
                "overrides-vanilla",
                format!(
                    "Vanilla already has a material named \"{name}\", and this changes it. If you want your own material instead, use another name."
                ),
            );
        }
        let Some(parent) = parent else {
            continue;
        };
        // Without the project, another file may define the parent.
        if index.is_some()
            && !materials.contains(parent)
            && !names.contains(&parent.to_ascii_lowercase())
        {
            report(
                &pointer,
                Severity::Error,
                "unknown-parent",
                format!(
                    "Neither vanilla nor this project defines the parent material \"{parent}\"."
                ),
            );
        } else if let Some(cycle) = materials.cycle(name) {
            report(
                &pointer,
                Severity::Error,
                "inheritance-cycle",
                format!("\"{name}\" inherits from itself: {}.", cycle.join(" → ")),
            );
        }
    }
    findings
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::diagnostics::SourcePointers;
    use salp_bedrock::{BedrockProjectFile, BedrockProjectIndex};

    /// Each finding as `severity rule: text it marks`.
    fn lint(source: &str, others: &[(&str, &str)]) -> Vec<String> {
        const PATH: &str = "RP/materials/own.material";
        let files = others
            .iter()
            .copied()
            .chain([(PATH, source)])
            .map(|(path, source)| BedrockProjectFile {
                path: path.into(),
                source: source.into(),
            })
            .collect();
        let index = BedrockProjectIndex::build(Default::default(), files);
        let document = salp_json::JsonDocument::parse(source);
        let tokens = salp_json::JsonSourceIndex::scan(source);
        let catalog = BedrockCatalog::bundled().unwrap();
        material_findings(
            PATH,
            &document.root_value().unwrap(),
            &SourcePointers::new(source, &tokens, &document),
            &catalog,
            Some(&index),
        )
        .into_iter()
        .map(|finding| {
            let rule = finding.rule.trim_start_matches("std/material/").to_owned();
            format!(
                "{:?} {rule}: {}",
                finding.severity,
                source[finding.range].trim_matches('"')
            )
        })
        .collect()
    }

    #[test]
    fn names_and_parents_are_checked_across_the_project() {
        let source = r#"{"materials":{"version":"1.0.0",
            "a:b":{}, "own:other":{}, "newer:entity_emissive_layer":{}, "spark:particles_add":{}, "lit:entity.skinning":{},
            "lost:entity_alphatset":{}, "demo:glow:entity":{}, "pig:entity":{}, "self:self":{}}}"#;
        let other = r#"{"materials":{"version":"1.0.0","b:a":{},"other:entity":{}}}"#;
        assert_eq!(
            lint(source, &[("RP/materials/other.material", other)]),
            [
                "Error inheritance-cycle: a:b",
                "Error unknown-parent: lost:entity_alphatset",
                "Hint overrides-vanilla: pig:entity",
                "Error inheritance-cycle: self:self",
            ]
        );
        // Files defining the same name merge.
        assert!(lint(
            r#"{"materials":{"version":"1.0.0","other:entity":{}}}"#,
            &[("RP/materials/other.material", other)]
        )
        .is_empty());
    }
}
