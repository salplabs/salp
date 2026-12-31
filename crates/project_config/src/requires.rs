//! Bridge-style `requires` evaluation for catalog and language-service data.

use std::collections::BTreeMap;

use salp_json::JsonRead;
#[cfg(test)]
use serde_json::json;

use crate::latest_stable;

#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum RequiresFailure {
    TargetVersion,
    ExperimentalGameplay,
    PackTypes,
    ManifestDependency,
    BdsProject,
}

#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RequiresEvaluation {
    pub ok: bool,
    pub failures: Vec<RequiresFailure>,
}

/// Cache key for language services keyed by project requires context.
#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub struct RequiresCacheKey {
    target_version: Option<String>,
    experimental: Vec<(String, bool)>,
    bds_project: Option<bool>,
}

impl From<&RequiresContext> for RequiresCacheKey {
    fn from(context: &RequiresContext) -> Self {
        Self {
            target_version: context.target_version.clone(),
            experimental: context
                .experimental_gameplay
                .iter()
                .map(|(name, enabled)| (name.clone(), *enabled))
                .collect(),
            bds_project: context.bds_project,
        }
    }
}

/// Project context used to evaluate catalog `requires` blocks.
#[derive(Debug, Clone, Default, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RequiresContext {
    /// Without one, rules see the [latest stable version](latest_stable).
    pub target_version: Option<String>,
    pub experimental_gameplay: BTreeMap<String, bool>,
    pub pack_types: Vec<String>,
    pub manifest_dependencies: Vec<String>,
    pub bds_project: Option<bool>,
}

impl RequiresContext {
    pub fn with_target_version(target_version: impl Into<String>) -> Self {
        Self {
            target_version: Some(target_version.into()),
            ..Self::default()
        }
    }

    /// Modern Bedrock defaults for unscoped catalog loads (excludes legacy-only entries).
    pub fn modern_default() -> Self {
        Self {
            target_version: latest_stable().map(str::to_owned),
            experimental_gameplay: BTreeMap::from([("upcomingCreatorFeatures".into(), true)]),
            ..Self::default()
        }
    }

    pub fn from_standard_config(
        config: &super::StandardProjectConfig,
        pack_types: impl IntoIterator<Item = impl Into<String>>,
        manifest_dependencies: impl IntoIterator<Item = impl Into<String>>,
    ) -> Self {
        Self {
            target_version: config.target_version.clone(),
            experimental_gameplay: config.experimental_gameplay.clone().unwrap_or_default(),
            pack_types: pack_types.into_iter().map(Into::into).collect(),
            manifest_dependencies: manifest_dependencies.into_iter().map(Into::into).collect(),
            bds_project: config.bds_project,
        }
    }
}

/// Parse Bedrock-style version strings into numeric segments.
pub(crate) fn parse_version_parts(version: &str) -> Vec<u32> {
    version
        .trim()
        .split(['.', '+', '-'])
        .filter(|part| !part.is_empty())
        .map(|part| part.parse().unwrap_or(0))
        .collect()
}

pub fn compare_versions(left: &str, right: &str, operator: &str) -> bool {
    let left_parts = parse_version_parts(left);
    let right_parts = parse_version_parts(right);
    let len = left_parts.len().max(right_parts.len());
    let mut ordering = std::cmp::Ordering::Equal;
    for index in 0..len {
        let left_value = left_parts.get(index).copied().unwrap_or(0);
        let right_value = right_parts.get(index).copied().unwrap_or(0);
        ordering = left_value.cmp(&right_value);
        if ordering != std::cmp::Ordering::Equal {
            break;
        }
    }
    match operator {
        ">" => ordering == std::cmp::Ordering::Greater,
        ">=" => ordering != std::cmp::Ordering::Less,
        "=" | "==" => ordering == std::cmp::Ordering::Equal,
        "!=" => ordering != std::cmp::Ordering::Equal,
        "<" => ordering == std::cmp::Ordering::Less,
        "<=" => ordering != std::cmp::Ordering::Greater,
        _ => false,
    }
}

/// Evaluate a Bridge `requires` object against project context. Accepts a
/// parsed document node or a `serde_json` value.
pub fn evaluate_requires<'v>(
    requires: Option<impl JsonRead<'v>>,
    context: &RequiresContext,
) -> RequiresEvaluation {
    let Some(requires) = requires else {
        return RequiresEvaluation {
            ok: true,
            failures: Vec::new(),
        };
    };

    let match_all = requires
        .get("matchAll")
        .and_then(JsonRead::as_bool)
        .unwrap_or(true);

    let pack_types = string_array(requires.get("packTypes"));
    let experimental_gameplay = string_array(requires.get("experimentalGameplay"));
    let dependencies = dependency_strings(requires.get("dependencies"));
    let bds_rule = requires.get("bdsProject").and_then(JsonRead::as_bool);

    let has_pack_rule = !pack_types.is_empty();
    let has_version_rule = requires.get("targetVersion").is_some();
    let has_exp_rule = !experimental_gameplay.is_empty();
    let has_dep_rule = !dependencies.is_empty();
    let has_bds_rule = bds_rule.is_some();

    let pack_ok = matches_pack_types(&pack_types, &context.pack_types);
    let version_ok = matches_target_version(
        requires.get("targetVersion"),
        context.target_version.as_deref(),
    );
    let exp_ok =
        matches_experimental_gameplay(&experimental_gameplay, &context.experimental_gameplay);
    let dep_ok = matches_manifest_dependencies(&dependencies, &context.manifest_dependencies);
    let bds_ok = bds_rule.is_none_or(|required| context.bds_project == Some(required));

    let mut failures = Vec::new();
    if !pack_ok {
        failures.push(RequiresFailure::PackTypes);
    }
    if !version_ok {
        failures.push(RequiresFailure::TargetVersion);
    }
    if !exp_ok {
        failures.push(RequiresFailure::ExperimentalGameplay);
    }
    if !dep_ok {
        failures.push(RequiresFailure::ManifestDependency);
    }
    if !bds_ok {
        failures.push(RequiresFailure::BdsProject);
    }

    let ok = if match_all {
        pack_ok && version_ok && exp_ok && dep_ok && bds_ok
    } else {
        (has_pack_rule && pack_ok)
            || (has_version_rule && version_ok)
            || (has_exp_rule && exp_ok)
            || (has_dep_rule && dep_ok)
            || (has_bds_rule && bds_ok)
    };

    RequiresEvaluation { ok, failures }
}

fn string_array<'v>(value: Option<impl JsonRead<'v>>) -> Vec<String> {
    value
        .into_iter()
        .flat_map(JsonRead::elements)
        .filter_map(JsonRead::as_str)
        .map(str::to_owned)
        .collect()
}

fn dependency_strings<'v>(value: Option<impl JsonRead<'v>>) -> Vec<String> {
    value
        .into_iter()
        .flat_map(JsonRead::elements)
        .filter_map(|item| {
            item.as_str()
                .or_else(|| item.get("module_name").and_then(JsonRead::as_str))
                .map(str::to_owned)
        })
        .collect()
}

fn matches_target_version<'v>(
    rule: Option<impl JsonRead<'v>>,
    project_target_version: Option<&str>,
) -> bool {
    let Some(rule) = rule else {
        return true;
    };
    let chosen = project_target_version
        .map(str::trim)
        .filter(|value| !value.is_empty());
    let Some(current) = (match chosen {
        Some(version) => Some(version),
        None => latest_stable(),
    }) else {
        return true;
    };
    if rule.is_array() {
        let mut items = rule.elements();
        let (Some(op), Some(version), None) = (items.next(), items.next(), items.next()) else {
            return true;
        };
        return compare_versions(
            current,
            version.as_str().unwrap_or("0.0.0"),
            op.as_str().unwrap_or(">="),
        );
    }
    if rule.is_object() {
        let min = rule
            .get("min")
            .and_then(JsonRead::as_str)
            .unwrap_or("1.8.0");
        let max = rule
            .get("max")
            .and_then(JsonRead::as_str)
            .unwrap_or("1.18.0");
        return compare_versions(current, min, ">=") && compare_versions(current, max, "<=");
    }
    true
}

fn matches_pack_types(required: &[String], present: &[String]) -> bool {
    if required.is_empty() {
        return true;
    }
    let present: std::collections::BTreeSet<_> = present.iter().map(String::as_str).collect();
    required.iter().all(|pack_id| {
        if let Some(stripped) = pack_id.strip_prefix('!') {
            !present.contains(stripped)
        } else {
            present.contains(pack_id.as_str())
        }
    })
}

fn matches_experimental_gameplay(required: &[String], toggles: &BTreeMap<String, bool>) -> bool {
    if required.is_empty() {
        return true;
    }
    required.iter().all(|feature| {
        if let Some(stripped) = feature.strip_prefix('!') {
            !toggles.get(stripped).copied().unwrap_or(false)
        } else {
            toggles.get(feature).copied().unwrap_or(false)
        }
    })
}

fn matches_manifest_dependencies(required: &[String], present: &[String]) -> bool {
    if required.is_empty() {
        return true;
    }
    let Some(present) = (!present.is_empty()).then_some(present) else {
        return false;
    };
    required
        .iter()
        .all(|dep| present.iter().any(|item| item == dep))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::StandardProjectConfig;

    #[test]
    fn compares_bedrock_style_versions() {
        assert!(compare_versions("1.21.0", "1.16.100", ">="));
        assert!(!compare_versions("1.16.0", "1.16.100", ">="));
        assert!(compare_versions("1.21.0", "1.21.0", "="));
        assert!(compare_versions("1.19.0", "1.19.10", "<"));
    }

    #[test]
    fn passes_when_pack_and_version_requirements_match() {
        let context = RequiresContext {
            target_version: Some("1.21.0".into()),
            pack_types: vec!["behaviorPack".into(), "resourcePack".into()],
            ..Default::default()
        };
        let result = evaluate_requires(
            Some(&json!({
                "packTypes": ["behaviorPack", "resourcePack"],
                "targetVersion": [">=", "1.16.100"]
            })),
            &context,
        );
        assert!(result.ok);
    }

    #[test]
    fn fails_when_required_pack_is_missing() {
        let context = RequiresContext {
            pack_types: vec!["behaviorPack".into()],
            ..Default::default()
        };
        let result = evaluate_requires(
            Some(&json!({ "packTypes": ["behaviorPack", "skinPack"] })),
            &context,
        );
        assert!(!result.ok);
        assert!(result.failures.contains(&RequiresFailure::PackTypes));
    }

    #[test]
    fn gates_bds_only_modules() {
        let requires = json!({ "bdsProject": true });
        let regular = evaluate_requires(Some(&requires), &RequiresContext::default());
        assert!(!regular.ok);
        assert!(regular.failures.contains(&RequiresFailure::BdsProject));

        let bds = evaluate_requires(
            Some(&requires),
            &RequiresContext {
                bds_project: Some(true),
                ..Default::default()
            },
        );
        assert!(bds.ok);
    }

    #[test]
    fn legacy_execute_requires_match_any_rule() {
        let requires = json!({
            "matchAll": false,
            "experimentalGameplay": ["!upcomingCreatorFeatures"],
            "targetVersion": ["<", "1.19.10"]
        });

        let modern = RequiresContext::modern_default();
        assert!(!evaluate_requires(Some(&requires), &modern).ok);

        let old_version = RequiresContext {
            target_version: Some("1.19.0".into()),
            ..Default::default()
        };
        assert!(evaluate_requires(Some(&requires), &old_version).ok);
    }

    #[test]
    fn a_project_without_a_target_version_counts_as_the_latest_stable() {
        let stable = latest_stable().unwrap();
        for target_version in [None, Some(" ".into())] {
            let project = RequiresContext {
                target_version,
                ..Default::default()
            };
            let ok = |requires| evaluate_requires(Some(&requires), &project).ok;
            assert!(ok(json!({ "targetVersion": [">=", stable] })));
            assert!(ok(
                json!({ "targetVersion": { "min": "1.19.50", "max": stable } })
            ));
            assert!(!ok(json!({ "targetVersion": [">", stable] })));
            assert!(!ok(json!({ "targetVersion": ["<", "1.19.10"] })));
            assert!(!ok(json!({ "targetVersion": { "max": "1.18.0" } })));
            // Its experiments stay those it names.
            assert!(!ok(
                json!({ "experimentalGameplay": ["upcomingCreatorFeatures"] })
            ));
        }
    }

    #[test]
    fn builds_context_from_standard_config() {
        let config = StandardProjectConfig {
            authors: None,
            target_version: Some("1.21.0".into()),
            namespace: None,
            experimental_gameplay: Some(BTreeMap::from([("upcomingCreatorFeatures".into(), true)])),
            bds_project: None,
            salp: None,
        };
        let context =
            RequiresContext::from_standard_config(&config, ["behaviorPack"], ["@minecraft/server"]);
        assert_eq!(context.target_version.as_deref(), Some("1.21.0"));
        assert!(context.experimental_gameplay["upcomingCreatorFeatures"]);
        assert_eq!(context.pack_types, vec!["behaviorPack"]);
    }
}
