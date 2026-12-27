//! Entity events and component groups nothing is known to use:
//!
//! - `std/entity/unreferenced-event`: an event no component, event,
//!   command, animation, animation controller or literal script call names,
//!   no entity type string (`demo:cow<demo:grow>`) runs, no other entity
//!   runs on spawning, summoning or adding it as a rider, no spawn rule herd
//!   names, and that the game does not run itself;
//! - `std/entity/unreferenced-component-group`: a component group no event
//!   of the entity adds or removes and no transformation into it adds;
//! - `std/entity/unknown-property`: a property filter on another entity
//!   (`subject` other than `self`) naming a property no project or vanilla
//!   entity declares.
//!
//! A build may add uses and properties, so while the last one is out of date,
//! those it can add are not reported ([`salp_bedrock::Lookup`]).
//!
//! Absence from the project cannot prove an event is never run: scripts can
//! build names at runtime and other add-ons can trigger it. Those findings
//! are hints, say so, and skip what `salp.check.usedElsewhere` keeps. Nothing is
//! deleted. Another add-on can declare a property too, so an unknown one is a
//! warning: the filter's own entity checks its properties as an error.

use crate::{Finding, Severity};
use salp_bedrock::BedrockProjectIndex;
use salp_json::JsonNode;
use salp_project_config::keep::KeepList;

use super::diagnostics::SourcePointers;

/// Events the game runs on its own.
const BUILT_IN_EVENTS: &[&str] = &[
    "minecraft:entity_spawned",
    "minecraft:entity_born",
    "minecraft:entity_transformed",
    "minecraft:on_prime",
];

pub(crate) fn checks(definition: &str) -> bool {
    definition == "entity"
}

/// `file_path` is the document's decoded file path (`uri_path_string`), so
/// percent-encoded names still find their project path. `root` is the
/// document's parsed tree, walked in place. `built` is its latest build
/// output when transforms such as `@import` changed it: the events and group
/// changes it adds count as this entity's own uses.
pub(crate) fn entity_findings(
    file_path: &str,
    root: JsonNode<'_>,
    built: Option<JsonNode<'_>>,
    pointers: &SourcePointers<'_>,
    index: &BedrockProjectIndex,
) -> Vec<Finding> {
    let Some(entity) = root.get("minecraft:entity") else {
        return Vec::new();
    };
    let mut findings = Vec::new();
    let mut pointer = String::from("/minecraft:entity");
    foreign_property_findings(entity, &mut pointer, pointers, index, &mut findings);
    let events = entity.get("events").and_then(JsonNode::as_object);
    let groups = entity.get("component_groups").and_then(JsonNode::as_object);
    if events.is_none_or(|events| events.is_empty())
        && groups.is_none_or(|groups| groups.is_empty())
    {
        return findings;
    }
    let path = index.path_for_uri(file_path);
    let keep = index.keep();
    let kept = |member: &str| path.is_some_and(|path| keep.keeps_member(path, member));
    let keep_help = |member: &str| {
        format!(
            "If scripts or another add-on use it, add `{}` to `salp.check.usedElsewhere` in config.json.",
            serde_json::Value::from(KeepList::member_pattern(path.unwrap_or("<path>"), member))
        )
    };

    // This file's current text and build output, borrowed from the parses;
    // every project file's cached uses come from one sorted table the index
    // builds per revision (unsaved buffers included, this file's commands
    // too).
    let mut local_events = Vec::new();
    let mut local_groups = Vec::new();
    collect_local(entity, None, None, &mut local_events, &mut local_groups);
    if let Some(built) = built.and_then(|root| root.get("minecraft:entity")) {
        collect_local(built, None, None, &mut local_events, &mut local_groups);
    }
    local_events.sort_unstable();
    local_groups.sort_unstable();
    let scripts = index.has_scripts();

    for name in events.into_iter().flat_map(|events| events.keys()) {
        if BUILT_IN_EVENTS.contains(&name)
            || local_events.binary_search(&name).is_ok()
            || !index.entity_event_use(name).is_missing()
            || kept(name)
        {
            continue;
        }
        let mut message = format!("No known use of event \"{name}\".");
        if scripts {
            message.push_str(" Scripts in this project may still trigger it at runtime.");
        }
        findings.push(finding(
            pointers,
            format!("/minecraft:entity/events/{}", escape(name)),
            "unreferenced-event",
            message,
            keep_help(name),
        ));
    }
    let identifier = entity
        .get("description")
        .and_then(|description| description.get("identifier"))
        .and_then(JsonNode::as_str)
        .unwrap_or_default();
    for name in groups.into_iter().flat_map(|groups| groups.keys()) {
        if local_groups.binary_search(&name).is_ok()
            || !index
                .transformation_adds_group(identifier, name)
                .is_missing()
            || kept(name)
        {
            continue;
        }
        findings.push(finding(
            pointers,
            format!("/minecraft:entity/component_groups/{}", escape(name)),
            "unreferenced-component-group",
            format!(
                "No event of this entity adds or removes component group \"{name}\", and no transformation into it adds it."
            ),
            keep_help(name),
        ));
    }
    findings
}

/// Property tests a filter runs on another entity, by the member that names
/// the property.
fn foreign_property_findings(
    node: JsonNode<'_>,
    pointer: &mut String,
    pointers: &SourcePointers<'_>,
    index: &BedrockProjectIndex,
    findings: &mut Vec<Finding>,
) {
    if let Some(items) = node.as_array() {
        for (position, item) in items.iter().enumerate() {
            let len = pointer.len();
            pointer.push('/');
            pointer.push_str(&position.to_string());
            foreign_property_findings(item, pointer, pointers, index, findings);
            pointer.truncate(len);
        }
        return;
    }
    let Some(members) = node.as_object() else {
        return;
    };
    let member = match node.get("test").and_then(JsonNode::as_str) {
        Some("bool_property" | "enum_property" | "float_property" | "int_property") => {
            Some("domain")
        }
        Some("has_property") => Some("value"),
        _ => None,
    };
    // The subjects the filter schema resolves against other entities; a
    // misspelled one is a schema error, not a property question.
    let foreign = matches!(
        node.get("subject").and_then(JsonNode::as_str),
        Some("other" | "target" | "baby" | "parent" | "holder" | "block" | "damager" | "player")
    );
    if let Some((member, name)) = member
        .filter(|_| foreign)
        .and_then(|member| Some((member, node.get(member)?.as_str()?)))
        .filter(|(_, name)| index.declares_entity_property(name).is_missing())
    {
        findings.push(Finding {
            range: pointers.range(&format!("{pointer}/{member}")),
            severity: Severity::Warning,
            code: Some("salp.entity.unknown-property".into()),
            source: Some("salp".into()),
            rule: "std/entity/unknown-property".into(),
            message: format!("No project or vanilla entity declares property \"{name}\"."),
            help: Some(
                "Check the spelling, or declare it under `description.properties` of the entity this filter tests."
                    .into(),
            ),
            ..Default::default()
        });
    }
    for (name, member) in members.iter() {
        let len = pointer.len();
        pointer.push('/');
        pointer.push_str(&escape(name));
        foreign_property_findings(member, pointer, pointers, index, findings);
        pointer.truncate(len);
    }
}

fn finding(
    pointers: &SourcePointers<'_>,
    pointer: String,
    name: &str,
    message: String,
    help: String,
) -> Finding {
    Finding {
        range: pointers.range(&pointer),
        severity: Severity::Hint,
        code: Some(format!("salp.entity.{name}")),
        source: Some("salp".into()),
        rule: format!("std/entity/{name}"),
        message,
        help: Some(help),
        ..Default::default()
    }
}

/// Event names this entity's JSON runs on itself and the component groups
/// its events add or remove, borrowed from the parse. Event keys are those
/// the schemas give an entity event of the same document (`event`,
/// `trigger`, sensor, equipment and rider callbacks, `admire_item`'s
/// `spawn_event`), plus `@s <event>` strings. A transformation's `add`, and
/// the `spawn_event` of an entity spawned or added as a rider, apply to the
/// other entity: the project tables count those.
fn collect_local<'d>(
    node: JsonNode<'d>,
    key: Option<&str>,
    component: Option<&str>,
    events: &mut Vec<&'d str>,
    groups: &mut Vec<&'d str>,
) {
    if let Some(text) = node.as_str() {
        match key {
            Some(
                "event"
                | "trigger"
                | "initial_event"
                | "breed_event"
                | "on_block_broken"
                | "on_equip"
                | "on_unequip"
                | "on_rider_enter_event"
                | "on_rider_exit_event",
            ) => events.push(text),
            Some("spawn_event") if component == Some("minecraft:admire_item") => {
                events.push(text);
            }
            _ => {
                if let Some(event) = text.strip_prefix("@s ") {
                    events.push(event.trim());
                }
            }
        }
    } else if let Some(items) = node.as_array() {
        for item in items.iter() {
            match item.as_str() {
                Some(group) if key == Some("component_groups") => groups.push(group),
                _ => collect_local(item, key, component, events, groups),
            }
        }
    } else if let Some(members) = node.as_object() {
        for (name, member) in members.iter() {
            // A transformation's `add` applies to the entity it becomes.
            if key == Some("minecraft:transformation") && name == "add" {
                continue;
            }
            let component = if name.starts_with("minecraft:") {
                Some(name)
            } else {
                component
            };
            collect_local(member, Some(name), component, events, groups);
        }
    }
}

fn escape(segment: &str) -> String {
    segment.replace('~', "~0").replace('/', "~1")
}
