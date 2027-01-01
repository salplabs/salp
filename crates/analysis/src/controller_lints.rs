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
use salp_json::{JsonArray, JsonNode, JsonRead};
use std::collections::{BTreeMap, BTreeSet};

/// Whether files of `definition` have controller checks.
pub(crate) fn checks(definition: &str) -> bool {
    matches!(
        definition,
        "clientAnimationController" | "animationController" | "renderController"
    )
}

/// Findings for `definition`'s documents; none for other file types.
pub(crate) fn controller_findings(definition: &str, root: JsonNode<'_>) -> Vec<Finding> {
    let mut findings = Vec::new();
    let mut report = |at: JsonNode<'_>, name: &str, message: String| {
        findings.push(Finding {
            range: at.place(),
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
            for (_, controller) in entries(root.get("animation_controllers")) {
                animation_controller(controller, &mut report);
            }
        }
        "renderController" => {
            for (_, controller) in entries(root.get("render_controllers")) {
                render_controller(controller, &mut report);
            }
        }
        _ => {}
    }
    findings
}

/// The members of `value`, none if it is no object.
pub(crate) fn entries<'d>(
    value: Option<JsonNode<'d>>,
) -> impl Iterator<Item = (&'d str, JsonNode<'d>)> {
    value.into_iter().flat_map(JsonRead::entries)
}

/// The items of `value`, none if it is no array.
fn items<'d>(value: Option<JsonNode<'d>>) -> impl Iterator<Item = JsonNode<'d>> {
    let array = value.and_then(JsonNode::as_array);
    array.into_iter().flat_map(JsonArray::iter)
}

/// One of a state's `transitions`: `"a"` or `{"a": "condition"}`.
struct Transition<'d> {
    item: JsonNode<'d>,
    target: &'d str,
    condition: Option<JsonNode<'d>>,
}

fn transitions(state: JsonNode<'_>) -> Vec<Transition<'_>> {
    let mut found = Vec::new();
    for item in items(state.get("transitions")) {
        found.extend(item.as_str().map(|target| Transition {
            item,
            target,
            condition: None,
        }));
        found.extend(entries(Some(item)).map(|(target, condition)| Transition {
            item,
            target,
            condition: Some(condition),
        }));
    }
    found
}

/// A condition that holds whatever the entity does: `true`, `1`, `"1"`, `"true"`.
fn always(condition: JsonNode<'_>) -> bool {
    if let Some(text) = condition.as_str() {
        let text = text.trim().trim_end_matches(';').trim();
        return text.eq_ignore_ascii_case("true")
            || text
                .parse::<f64>()
                .is_ok_and(|value| value != 0.0 && value.is_finite());
    }
    condition.as_bool() == Some(true) || condition.as_f64().is_some_and(|value| value != 0.0)
}

/// The position of the first transition that always fires. Those after it
/// never run.
fn last_live(transitions: &[Transition<'_>]) -> Option<usize> {
    let mut conditions = transitions.iter().map(|transition| transition.condition);
    conditions.position(|condition| condition.is_some_and(always))
}

fn animation_controller(
    controller: JsonNode<'_>,
    report: &mut impl FnMut(JsonNode<'_>, &str, String),
) {
    let states: BTreeMap<_, _> = entries(controller.get("states"))
        .map(|(name, state)| (name, (state, transitions(state))))
        .collect();
    let initial = controller
        .get("initial_state")
        .and_then(JsonNode::as_str)
        .unwrap_or("default");
    // Reachability from the state the controller starts in.
    if states.contains_key(initial) {
        let mut reached = BTreeSet::from([initial]);
        let mut pending = vec![initial];
        while let Some(name) = pending.pop() {
            let transitions = &states[name].1;
            let live = last_live(transitions).map_or(transitions.len(), |last| last + 1);
            for &Transition { target, .. } in &transitions[..live] {
                if states.contains_key(target) && reached.insert(target) {
                    pending.push(target);
                }
            }
        }
        for (name, (state, _)) in &states {
            if !reached.contains(name) {
                report(
                    *state,
                    "unreachable-state",
                    format!(
                        "No transition reaches state \"{name}\" from the initial state \"{initial}\"."
                    ),
                );
            }
        }
    }
    for (_, transitions) in states.values() {
        if let Some(last) = last_live(transitions) {
            let winner = transitions[last].target;
            for &Transition { item, target, .. } in &transitions[last + 1..] {
                report(
                    item,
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

/// Every string under `value`, and the value it is.
fn strings<'d>(value: JsonNode<'d>, out: &mut Vec<(JsonNode<'d>, &'d str)>) {
    if let Some(text) = value.as_str() {
        out.push((value, text));
    }
    items(Some(value)).for_each(|item| strings(item, out));
    entries(Some(value)).for_each(|(_, member)| strings(member, out));
}

/// A client entity or attachable listing a render controller, with the short
/// names it declares per resource namespace.
pub(crate) struct Owner {
    pub(crate) label: String,
    pub(crate) declared: BTreeMap<&'static str, BTreeSet<String>>,
    /// Lowercase bone names of its geometries; `None` when Salp doesn't know all.
    bones: Option<BTreeSet<String>>,
    /// A build may still change what it declares.
    unbuilt: bool,
}

const RESOURCES: [(&str, &str, &str); 3] = [
    ("texture.", "textureReference", "Texture"),
    ("geometry.", "geometryReference", "Geometry"),
    ("material.", "materialReference", "Material"),
];

/// The lowercase bones of `geometries` and the ones they inherit from, or
/// `None` when one isn't indexed.
fn bones(index: &BedrockProjectIndex, geometries: &[String]) -> Option<BTreeSet<String>> {
    let files = index.lightning_find("geometry", "identifier", geometries, true);
    if geometries.is_empty() || files.len() < geometries.len() {
        return None;
    }
    let context = index.schema_context();
    let mut bones = BTreeSet::new();
    for geometry in geometries {
        let names = context.members("geometry", geometry, "bone")?;
        bones.extend(names.iter().map(|bone| bone.to_ascii_lowercase()));
    }
    Some(bones)
}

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
            owners.push(Owner {
                label,
                declared,
                bones: bones(index, &geometries),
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
    root: JsonNode<'_>,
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
            unmatched_bones(controller, &bones, &mut findings);
        }
        let mut expressions = Vec::new();
        strings(controller, &mut expressions);
        let mut reported = BTreeSet::new();
        for (at, expression) in expressions {
            let names = resource_names(expression);
            for (prefix, _, label) in RESOURCES {
                for name in namespace_reads(&names, prefix) {
                    let missing: Vec<&str> = owners
                        .iter()
                        .filter(|owner| !owner.unbuilt && !owner.declared[prefix].contains(&name))
                        .map(|owner| owner.label.as_str())
                        .collect();
                    if missing.is_empty() || !reported.insert((at.id(), name.clone())) {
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
                        range: at.place(),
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
    controller: JsonNode<'_>,
    bones: &[&BTreeSet<String>],
    findings: &mut Vec<Finding>,
) {
    for key in ["part_visibility", "materials"] {
        for rule in items(controller.get(key)) {
            for (pattern, value) in entries(Some(rule)) {
                if pattern == "*"
                    || bones
                        .iter()
                        .any(|set| set.iter().any(|bone| bone_matches(pattern, bone)))
                {
                    continue;
                }
                findings.push(Finding {
                    range: value.place(),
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
    controller: JsonNode<'_>,
    report: &mut impl FnMut(JsonNode<'_>, &str, String),
) {
    // Declared arrays by lowercase name, with where each is declared and its kind.
    let mut declared: BTreeMap<String, (JsonNode<'_>, ResourceKind)> = BTreeMap::new();
    for kind in KINDS {
        for (name, listed) in entries(
            controller
                .get("arrays")
                .and_then(|arrays| arrays.get(kind.group)),
        ) {
            match name.trim().split_once('.') {
                Some((prefix, rest))
                    if prefix.eq_ignore_ascii_case("array") && !rest.is_empty() =>
                {
                    declared.insert(rest.to_ascii_lowercase(), (listed, kind));
                }
                _ => report(
                    listed,
                    "array-name",
                    format!("Array \"{name}\" must be named \"Array.<name>\" to be read."),
                ),
            }
            // An array lists resources of its own kind only.
            for item in items(Some(listed)) {
                let Some(entry) = item.as_str() else {
                    continue;
                };
                let names = resource_names(entry);
                for other in KINDS.iter().filter(|other| **other != kind) {
                    for read in namespace_reads(&names, other.namespace) {
                        report(
                            item,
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
        for (_, expression) in expressions {
            let names = resource_names(expression);
            for name in namespace_reads(&names, "array.") {
                match declared.get(&name) {
                    None => report(
                        value,
                        "unknown-array",
                        format!("Array.{name} is not declared under this controller's \"arrays\"."),
                    ),
                    Some((_, kind)) => {
                        if let Some(picked) = picked.filter(|picked| picked != kind) {
                            report(
                                value,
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
                        value,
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
    for (name, (listed, _)) in declared {
        if !read.contains(&name) {
            report(
                listed,
                "unused-array",
                format!("Nothing reads Array.{name}."),
            );
        }
    }
}

#[cfg(test)]
mod tests {
    use super::{always, bone_matches, namespace_reads, resource_names};
    use salp_json::JsonDocument;

    fn array_reads(expression: &str) -> Vec<String> {
        namespace_reads(&resource_names(expression), "array.").collect()
    }

    #[test]
    fn repeated_transition_keeps_its_first_position_and_last_condition() {
        let document = JsonDocument::parse(
            r#"{
            "animation_controllers": {"controller.animation.demo": {"states": {
                "default": {"transitions": [{"walk":"0","run":"1","walk":"1"}]},
                "walk": {}, "run": {}
            }}}
        }"#,
        );
        let findings = super::controller_findings("animationController", document.root().unwrap());
        assert_eq!(findings.len(), 2);
        assert!(findings[0].message.contains("state \"run\""));
        assert!(findings[1]
            .message
            .contains("transition to \"run\" never runs"));
    }

    #[test]
    fn reads_array_names_and_constant_conditions() {
        assert_eq!(
            array_reads("query.is_baby ? Array.Baby[q.v] : array.skins[v.ids[1]]"),
            ["baby", "skins"]
        );
        assert!(array_reads("variable.array.x").is_empty());
        let always = |condition: &str| always(JsonDocument::parse(condition).root().unwrap());
        assert!(always("\"1\"") && always("true") && always("\"true;\""));
        assert!(!always("\"query.is_baby\"") && !always("0") && !always("\"0\""));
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
