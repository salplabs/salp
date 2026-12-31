//! Checks on a controller file the schema cannot express, read from the file
//! alone:
//!
//! - an animation controller state no transition reaches from the initial
//!   state (`std/controller/unreachable-state`);
//! - a transition after one that always fires, which never runs
//!   (`std/controller/shadowed-transition`);
//! - a render controller expression reading an array its controller does
//!   not declare (`std/controller/unknown-array`), an array nothing reads
//!   (`std/controller/unused-array`), and an array whose name does not start
//!   with `Array.` (`std/controller/array-name`);
//! - a render controller picking a resource of another kind, such as a
//!   texture for its geometry or a geometry array for a texture layer, or an
//!   array listing another kind's resources (`std/controller/wrong-resource`).

use crate::short_names::resource_names;
use crate::{Finding, Severity};
use salp_bedrock::BedrockProjectIndex;
use serde_json::Value;
use std::collections::{BTreeMap, BTreeSet};

use super::diagnostics::SourcePointers;

/// Whether files of `definition` have controller checks.
pub(crate) fn checks(definition: &str) -> bool {
    matches!(
        definition,
        "clientAnimationController" | "animationController" | "renderController"
    )
}

/// Findings for `definition`'s documents; none for other file types.
pub(crate) fn controller_findings(
    definition: &str,
    root: &Value,
    pointers: &SourcePointers<'_>,
) -> Vec<Finding> {
    let mut findings = Vec::new();
    let mut report = |pointer: String, name: &str, message: String| {
        findings.push(Finding {
            range: pointers.range(&pointer),
            severity: Severity::Warning,
            code: Some(format!("salp.controller.{name}").into()),
            source: Some("salp".into()),
            rule: format!("std/controller/{name}").into(),
            message,
            ..Default::default()
        })
    };
    match definition {
        "clientAnimationController" | "animationController" => {
            for (id, controller) in entries(root.get("animation_controllers")) {
                let base = format!("/animation_controllers/{}", escape(id));
                animation_controller(controller, &base, &mut report);
            }
        }
        "renderController" => {
            for (id, controller) in entries(root.get("render_controllers")) {
                let base = format!("/render_controllers/{}", escape(id));
                render_controller(controller, &base, &mut report);
            }
        }
        _ => {}
    }
    findings
}

pub(crate) fn entries(value: Option<&Value>) -> impl Iterator<Item = (&String, &Value)> {
    value.and_then(Value::as_object).into_iter().flatten()
}

/// A JSON pointer segment: `~` and `/` escaped.
fn escape(segment: &str) -> String {
    segment.replace('~', "~0").replace('/', "~1")
}

/// `["a", {"b": "condition"}]` as (name, condition) pairs with their index.
fn weighted(value: Option<&Value>) -> Vec<(usize, String, Option<&Value>)> {
    let mut result = Vec::new();
    for (index, entry) in value
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .enumerate()
    {
        match entry {
            Value::String(name) => result.push((index, name.clone(), None)),
            Value::Object(map) => {
                for (name, condition) in map {
                    result.push((index, name.clone(), Some(condition)));
                }
            }
            _ => {}
        }
    }
    result
}

/// A condition that holds whatever the entity does: `true`, `1`, `"1"`, `"true"`.
fn always(condition: &Value) -> bool {
    match condition {
        Value::Bool(value) => *value,
        Value::Number(number) => number.as_f64().is_some_and(|value| value != 0.0),
        Value::String(text) => {
            let text = text.trim().trim_end_matches(';').trim();
            text.eq_ignore_ascii_case("true")
                || text
                    .parse::<f64>()
                    .is_ok_and(|value| value != 0.0 && value.is_finite())
        }
        _ => false,
    }
}

/// A state's transitions up to and including the first that always fires.
fn live_transitions(state: Option<&Value>) -> Vec<(usize, String, Option<&Value>)> {
    let mut transitions = weighted(state.and_then(|state| state.get("transitions")));
    if let Some(position) = transitions
        .iter()
        .position(|(_, _, condition)| condition.is_some_and(always))
    {
        transitions.truncate(position + 1);
    }
    transitions
}

fn animation_controller(
    controller: &Value,
    base: &str,
    report: &mut impl FnMut(String, &str, String),
) {
    let Some(states) = controller.get("states").and_then(Value::as_object) else {
        return;
    };
    let initial = controller
        .get("initial_state")
        .and_then(Value::as_str)
        .unwrap_or("default");
    // Reachability from the state the controller starts in.
    if states.contains_key(initial) {
        let mut reached = BTreeSet::from([initial]);
        let mut pending = vec![initial];
        while let Some(name) = pending.pop() {
            // A transition after one that always fires never runs, so it reaches nothing.
            for (_, target, _) in live_transitions(states.get(name)) {
                if let Some((key, _)) = states.get_key_value(target.as_str()) {
                    if reached.insert(key.as_str()) {
                        pending.push(key.as_str());
                    }
                }
            }
        }
        for name in states.keys() {
            if !reached.contains(name.as_str()) {
                report(
                    format!("{base}/states/{}", escape(name)),
                    "unreachable-state",
                    format!(
                        "No transition reaches state \"{name}\" from the initial state \"{initial}\"."
                    ),
                );
            }
        }
    }
    for (name, state) in states {
        let transitions = weighted(state.get("transitions"));
        if let Some(position) = transitions
            .iter()
            .position(|(_, _, condition)| condition.is_some_and(always))
        {
            let (_, winner, _) = &transitions[position];
            for (index, target, _) in &transitions[position + 1..] {
                report(
                    format!("{base}/states/{}/transitions/{index}", escape(name)),
                    "shadowed-transition",
                    format!(
                        "The transition to \"{target}\" never runs: the transition to \"{winner}\" before it always fires."
                    ),
                );
            }
        }
    }
}

/// Read all resource names once, even when checking multiple namespaces.
fn namespace_reads<'a>(
    names: &'a [(&str, &str, std::ops::Range<usize>)],
    prefix: &'a str,
) -> impl Iterator<Item = String> + 'a {
    let namespace = prefix.trim_end_matches('.');
    names
        .iter()
        .filter(move |(scope, _, _)| *scope == namespace)
        .map(|(_, name, _)| name.to_ascii_lowercase())
}

fn strings<'a>(value: &'a Value, out: &mut Vec<&'a str>) {
    match value {
        Value::String(text) => out.push(text),
        Value::Array(items) => items.iter().for_each(|item| strings(item, out)),
        Value::Object(map) => map.values().for_each(|item| strings(item, out)),
        _ => {}
    }
}

/// Every string under `value` with its JSON pointer.
fn strings_at<'a>(value: &'a Value, pointer: String, out: &mut Vec<(String, &'a str)>) {
    match value {
        Value::String(text) => out.push((pointer, text)),
        Value::Array(items) => {
            for (index, item) in items.iter().enumerate() {
                strings_at(item, format!("{pointer}/{index}"), out);
            }
        }
        Value::Object(map) => {
            for (key, item) in map {
                strings_at(item, format!("{pointer}/{}", escape(key)), out);
            }
        }
        _ => {}
    }
}

/// A client entity or attachable listing a render controller, with the short
/// names it declares per resource namespace.
pub(crate) struct Owner {
    pub(crate) label: String,
    pub(crate) declared: BTreeMap<&'static str, BTreeSet<String>>,
    /// Lowercase bone names of its geometries; none when one is not indexed.
    bones: Option<BTreeSet<String>>,
    /// A build may still change what it declares.
    unbuilt: bool,
}

const RESOURCES: [(&str, &str, &str); 3] = [
    ("texture.", "textureReference", "Texture"),
    ("geometry.", "geometryReference", "Geometry"),
    ("material.", "materialReference", "Material"),
];

pub(crate) fn owners(index: &BedrockProjectIndex, id: &str) -> Vec<Owner> {
    let mut owners = Vec::new();
    for file_type in ["clientEntity", "attachable"] {
        for path in index.lightning_find(
            file_type,
            "renderControllerIdentifier",
            &[id.to_owned()],
            true,
        ) {
            let data = index.lightning_cache_data_for(file_type, Some(&path), None);
            let values = |key: &str| data.get(key).cloned().unwrap_or_default();
            let unbuilt = index.may_change_file(&path);
            let label = values("identifier").into_iter().next().unwrap_or(path);
            let declared = RESOURCES
                .iter()
                .map(|(prefix, key, _)| {
                    let names = values(key)
                        .into_iter()
                        .map(|name| name.to_ascii_lowercase())
                        .collect();
                    (*prefix, names)
                })
                .collect();
            let geometries = values("geometryIdentifier");
            let files = index.lightning_find("geometry", "identifier", &geometries, true);
            let bones = (!geometries.is_empty() && files.len() >= geometries.len()).then(|| {
                files
                    .iter()
                    .flat_map(|file| {
                        index
                            .lightning_cache_data_for("geometry", Some(file), Some("bone"))
                            .remove("bone")
                            .unwrap_or_default()
                    })
                    .map(|bone| bone.to_ascii_lowercase())
                    .collect()
            });
            owners.push(Owner {
                label,
                declared,
                bones,
                unbuilt,
            });
        }
    }
    owners
}

/// Resource names a render controller reads that an entity or attachable
/// listing it does not declare.
pub(crate) fn owner_findings(
    definition: &str,
    root: &Value,
    pointers: &SourcePointers<'_>,
    index: &BedrockProjectIndex,
) -> Vec<Finding> {
    let mut findings = Vec::new();
    if definition != "renderController" {
        return findings;
    }
    for (id, controller) in entries(root.get("render_controllers")) {
        let owners = owners(index, id);
        if owners.is_empty() {
            continue;
        }
        let bones: Option<Vec<&BTreeSet<String>>> =
            owners.iter().map(|owner| owner.bones.as_ref()).collect();
        // A build may add owners, or geometries and bones to them.
        let open = ["clientEntity", "attachable", "geometry"]
            .into_iter()
            .any(|kind| index.may_change(kind));
        if let Some(bones) = bones.filter(|_| !open) {
            unmatched_bones(controller, id, &bones, pointers, &mut findings);
        }
        let mut expressions = Vec::new();
        strings_at(
            controller,
            format!("/render_controllers/{}", escape(id)),
            &mut expressions,
        );
        let mut reported = BTreeSet::new();
        for (pointer, expression) in expressions {
            let names = resource_names(expression);
            for (prefix, _, label) in RESOURCES {
                for name in namespace_reads(&names, prefix) {
                    let missing: Vec<&str> = owners
                        .iter()
                        .filter(|owner| !owner.unbuilt && !owner.declared[prefix].contains(&name))
                        .map(|owner| owner.label.as_str())
                        .collect();
                    if missing.is_empty() || !reported.insert((pointer.clone(), name.clone())) {
                        continue;
                    }
                    let shown = missing
                        .iter()
                        .take(3)
                        .copied()
                        .collect::<Vec<_>>()
                        .join(", ");
                    let more = missing.len().saturating_sub(3);
                    findings.push(Finding {
                        range: pointers.range(&pointer),
                        severity: Severity::Warning,
                        code: Some("salp.controller.undeclared-resource".into()),
                        source: Some("salp".into()),
                        rule: "std/controller/undeclared-resource".into(),
                        message: format!(
                            "{label}.{name} is not declared by {shown}{}, so it draws nothing there.",
                            if more > 0 { format!(" and {more} more") } else { String::new() }
                        ),
                        ..Default::default()
                    });
                }
            }
        }
    }
    findings
}

/// Whether a bone pattern (`leg*`, case-insensitive) matches `bone` (lowercase).
fn bone_matches(pattern: &str, bone: &str) -> bool {
    let pattern = pattern.to_ascii_lowercase();
    let mut parts = pattern.split('*');
    let first = parts.next().unwrap_or_default();
    let Some(mut rest) = bone.strip_prefix(first) else {
        return false;
    };
    let parts: Vec<&str> = parts.collect();
    let Some((last, middle)) = parts.split_last() else {
        return rest.is_empty();
    };
    for part in middle {
        match rest.find(part) {
            Some(at) => rest = &rest[at + part.len()..],
            None => return false,
        }
    }
    rest.len() >= last.len() && rest.ends_with(last)
}

/// `part_visibility` and `materials` patterns no owner's bone matches.
fn unmatched_bones(
    controller: &Value,
    id: &str,
    bones: &[&BTreeSet<String>],
    pointers: &SourcePointers<'_>,
    findings: &mut Vec<Finding>,
) {
    for key in ["part_visibility", "materials"] {
        let rules = controller.get(key).and_then(Value::as_array);
        for (index, rule) in rules.into_iter().flatten().enumerate() {
            for (pattern, _) in entries(Some(rule)) {
                if pattern == "*"
                    || bones
                        .iter()
                        .any(|set| set.iter().any(|bone| bone_matches(pattern, bone)))
                {
                    continue;
                }
                findings.push(Finding {
                    range: pointers.range(&format!(
                        "/render_controllers/{}/{key}/{index}/{}",
                        escape(id),
                        escape(pattern)
                    )),
                    severity: Severity::Warning,
                    code: Some("salp.controller.unmatched-bone".into()),
                    source: Some("salp".into()),
                    rule: "std/controller/unmatched-bone".into(),
                    message: format!(
                        "\"{pattern}\" matches no bone of the geometries this controller draws."
                    ),
                    ..Default::default()
                });
            }
        }
    }
}

/// A render controller resource kind: its `arrays` group, its Molang
/// namespace (lowercase, with its dot) and how messages name it.
#[derive(Clone, Copy, PartialEq, Eq)]
pub(crate) struct ResourceKind {
    pub(crate) group: &'static str,
    pub(crate) namespace: &'static str,
    pub(crate) noun: &'static str,
    plural: &'static str,
}

pub(crate) const KINDS: [ResourceKind; 3] = [
    ResourceKind {
        group: "textures",
        namespace: "texture.",
        noun: "texture",
        plural: "textures",
    },
    ResourceKind {
        group: "geometries",
        namespace: "geometry.",
        noun: "geometry",
        plural: "geometries",
    },
    ResourceKind {
        group: "materials",
        namespace: "material.",
        noun: "material",
        plural: "materials",
    },
];

/// The kind of resource a controller key picks: `geometry` a geometry,
/// `textures` texture layers, `materials` rule values materials.
pub(crate) fn picks(key: &str) -> Option<ResourceKind> {
    let group = match key {
        "geometry" => "geometries",
        "textures" => "textures",
        "materials" => "materials",
        _ => return None,
    };
    KINDS.into_iter().find(|kind| kind.group == group)
}

/// `texture.` → `Texture`, as resource names are written.
pub(crate) fn written(namespace: &str) -> String {
    let name = namespace.trim_end_matches('.');
    let mut chars = name.chars();
    chars
        .next()
        .map(|first| first.to_ascii_uppercase().to_string() + chars.as_str())
        .unwrap_or_default()
}

fn render_controller(
    controller: &Value,
    base: &str,
    report: &mut impl FnMut(String, &str, String),
) {
    // Declared arrays by lowercase name, with where each is declared and its kind.
    let mut declared: BTreeMap<String, (String, ResourceKind)> = BTreeMap::new();
    for kind in KINDS {
        for (name, listed) in entries(
            controller
                .get("arrays")
                .and_then(|arrays| arrays.get(kind.group)),
        ) {
            let pointer = format!("{base}/arrays/{}/{}", kind.group, escape(name));
            match name.trim().split_once('.') {
                Some((prefix, rest))
                    if prefix.eq_ignore_ascii_case("array") && !rest.is_empty() =>
                {
                    declared.insert(rest.to_ascii_lowercase(), (pointer.clone(), kind));
                }
                _ => report(
                    pointer.clone(),
                    "array-name",
                    format!("Array \"{name}\" must be named \"Array.<name>\" to be read."),
                ),
            }
            // An array lists resources of its own kind only.
            for (index, entry) in listed.as_array().into_iter().flatten().enumerate() {
                let Some(entry) = entry.as_str() else {
                    continue;
                };
                let names = resource_names(entry);
                for other in KINDS.iter().filter(|other| **other != kind) {
                    for read in namespace_reads(&names, other.namespace) {
                        report(
                            format!("{pointer}/{index}"),
                            "wrong-resource",
                            format!(
                                "{}.{read} is a {}, but {name} lists {}.",
                                written(other.namespace),
                                other.noun,
                                kind.plural
                            ),
                        );
                    }
                }
            }
        }
    }
    let mut read = BTreeSet::new();
    for key in [
        "geometry",
        "textures",
        "materials",
        "part_visibility",
        "color",
        "overlay_color",
        "is_hurt_color",
        "on_fire_color",
        "uv_anim",
        "light_color_multiplier",
    ] {
        let Some(value) = controller.get(key) else {
            continue;
        };
        let mut expressions = Vec::new();
        strings(value, &mut expressions);
        let picked = picks(key);
        for expression in expressions {
            let names = resource_names(expression);
            for name in namespace_reads(&names, "array.") {
                match declared.get(&name) {
                    None => report(
                        format!("{base}/{key}"),
                        "unknown-array",
                        format!("Array.{name} is not declared under this controller's \"arrays\"."),
                    ),
                    Some((_, kind)) => {
                        if let Some(picked) = picked.filter(|picked| picked != kind) {
                            report(
                                format!("{base}/{key}"),
                                "wrong-resource",
                                format!(
                                    "Array.{name} lists {}, but \"{key}\" picks a {}.",
                                    kind.plural, picked.noun
                                ),
                            );
                        }
                    }
                }
                read.insert(name);
            }
            let Some(picked) = picked else {
                continue;
            };
            for other in KINDS.iter().filter(|other| **other != picked) {
                for name in namespace_reads(&names, other.namespace) {
                    report(
                        format!("{base}/{key}"),
                        "wrong-resource",
                        format!(
                            "{}.{name} is a {}, but \"{key}\" picks a {}.",
                            written(other.namespace),
                            other.noun,
                            picked.noun
                        ),
                    );
                }
            }
        }
    }
    for (name, (pointer, _)) in declared {
        if !read.contains(&name) {
            report(
                pointer,
                "unused-array",
                format!("Nothing reads Array.{name}."),
            );
        }
    }
}

#[cfg(test)]
mod tests {
    use super::{always, bone_matches, namespace_reads, resource_names};
    use serde_json::json;

    fn array_reads(expression: &str) -> Vec<String> {
        namespace_reads(&resource_names(expression), "array.").collect()
    }

    #[test]
    fn reads_array_names_and_constant_conditions() {
        assert_eq!(
            array_reads("query.is_baby ? Array.Baby[q.v] : array.skins[v.ids[1]]"),
            ["baby", "skins"]
        );
        assert!(array_reads("variable.array.x").is_empty());
        assert!(always(&json!("1")) && always(&json!(true)) && always(&json!("true;")));
        assert!(!always(&json!("query.is_baby")) && !always(&json!(0)) && !always(&json!("0")));
    }

    #[test]
    fn only_array_reads_outside_molang_literals_count() {
        assert_eq!(
            array_reads("query.is_name_any('Array.ghost') ? Array.skins[0] : Texture.b"),
            ["skins"]
        );
    }

    #[test]
    fn matches_bone_patterns_like_the_engine() {
        assert!(bone_matches("Leg*", "leg0") && bone_matches("*arm", "leftarm"));
        assert!(bone_matches("l*g*", "leg0") && bone_matches("head", "head"));
        assert!(!bone_matches("head", "headwear") && !bone_matches("*arm", "armor"));
        assert!(!bone_matches("a*a", "a"));
    }
}
