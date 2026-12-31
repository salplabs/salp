//! `@debug` transformer — inject tellraw wrappers into entity/animation JSON.

use serde_json::{json, Map, Value};

pub(crate) fn apply_debug(
    content: Value,
    args: &[String],
    options: &std::collections::BTreeMap<String, Value>,
) -> Value {
    let mut root = content;
    let Some(obj) = root.as_object_mut() else {
        return root;
    };

    let mut event_filter = std::collections::HashSet::new();
    for arg in args {
        event_filter.insert(arg.clone());
    }
    if let Some(Value::String(id)) = options.get("id") {
        if !id.is_empty() {
            event_filter.insert(id.clone());
        }
    }
    let event_filter = if event_filter.is_empty() {
        None
    } else {
        Some(event_filter)
    };
    let id_filter = options
        .get("id")
        .and_then(|v| v.as_str())
        .map(str::to_string);

    if let Some(entity) = obj
        .get_mut("minecraft:entity")
        .and_then(|v| v.as_object_mut())
    {
        debug_any_event(entity, "Entity", event_filter.as_ref());
    }
    if let Some(item) = obj
        .get_mut("minecraft:item")
        .and_then(|v| v.as_object_mut())
    {
        debug_any_event(item, "Item", event_filter.as_ref());
    }
    if let Some(block) = obj
        .get_mut("minecraft:block")
        .and_then(|v| v.as_object_mut())
    {
        debug_any_event(block, "Block", event_filter.as_ref());
    }

    if let Some(anims) = obj.get_mut("animations").and_then(|v| v.as_object_mut()) {
        debug_animation(anims, id_filter.as_deref());
    }
    if let Some(controllers) = obj
        .get_mut("animation_controllers")
        .and_then(|v| v.as_object_mut())
    {
        debug_animation_controller(controllers, id_filter.as_deref());
    }

    root
}

fn as_object_mut(value: &mut Value) -> Option<&mut Map<String, Value>> {
    value.as_object_mut()
}

fn debug_any_event(
    json_container: &mut Map<String, Value>,
    container_type: &str,
    event_filter: Option<&std::collections::HashSet<String>>,
) {
    let identifier = json_container
        .get("description")
        .and_then(|d| d.get("identifier"))
        .and_then(|v| v.as_str())
        .unwrap_or("unknown entity")
        .to_string();

    let Some(events) = json_container.get_mut("events").and_then(as_object_mut) else {
        return;
    };

    let keys: Vec<_> = events.keys().cloned().collect();
    for event_name in keys {
        if let Some(filter) = event_filter {
            if !filter.contains(&event_name) {
                continue;
            }
        }
        let original = events.remove(&event_name).unwrap_or(Value::Null);
        let command = format!(
            "/tellraw @a {{\"rawtext\": [{{\"text\": \"§2[{container_type} Event] §7{event_name}§f triggered on §7{identifier}§f\"}}]}}"
        );
        events.insert(
            event_name,
            json!({
                "sequence": [
                    { "queue_command": { "command": command } },
                    original
                ]
            }),
        );
    }
}

fn debug_animation(animations: &mut Map<String, Value>, id: Option<&str>) {
    let keys: Vec<_> = animations.keys().cloned().collect();
    for animation_id in keys {
        if let Some(id) = id {
            if animation_id != id {
                continue;
            }
        }
        let Some(animation) = animations.get_mut(&animation_id).and_then(as_object_mut) else {
            continue;
        };
        let Some(timeline) = animation.get_mut("timeline").and_then(as_object_mut) else {
            continue;
        };
        let times: Vec<_> = timeline.keys().cloned().collect();
        for time in times {
            let original = timeline.remove(&time).unwrap_or(Value::Null);
            let tellraw = format!(
                "/tellraw @a {{\"rawtext\": [{{\"text\": \"§2[Animation Progress] §7{animation_id}§f is now at §7{time}§f\"}}]}}"
            );
            let mut entries = vec![Value::String(tellraw)];
            match original {
                Value::Array(arr) => entries.extend(arr),
                other => entries.push(other),
            }
            timeline.insert(time, Value::Array(entries));
        }
    }
}

fn debug_animation_controller(controllers: &mut Map<String, Value>, id: Option<&str>) {
    let keys: Vec<_> = controllers.keys().cloned().collect();
    for controller_id in keys {
        if let Some(id) = id {
            if controller_id != id {
                continue;
            }
        }
        let Some(controller) = controllers.get_mut(&controller_id).and_then(as_object_mut) else {
            continue;
        };
        let Some(states) = controller.get_mut("states").and_then(as_object_mut) else {
            continue;
        };
        let state_names: Vec<_> = states.keys().cloned().collect();
        for state_name in state_names {
            let Some(state) = states.get_mut(&state_name).and_then(as_object_mut) else {
                continue;
            };
            let tellraw = format!(
                "/tellraw @a {{\"rawtext\": [{{\"text\": \"§2[State Change] §7{state_name}§f is now active on §7{controller_id}§f\"}}]}}"
            );
            let mut on_entry = vec![Value::String(tellraw)];
            match state.remove("on_entry") {
                Some(Value::Array(arr)) => on_entry.extend(arr),
                Some(other) => on_entry.push(other),
                None => {}
            }
            state.insert("on_entry".into(), Value::Array(on_entry));
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn filters_entity_events_by_argument() {
        let value = apply_debug(
            json!({"minecraft:entity": {"description": {"identifier": "demo:pig"}, "events": {
                "spawn": {"add": {}}, "hurt": {"remove": {}}
            }}}),
            &["spawn".into()],
            &Default::default(),
        );
        let events = &value["minecraft:entity"]["events"];
        assert!(events["spawn"]["sequence"][0]["queue_command"]["command"]
            .as_str()
            .unwrap()
            .contains("demo:pig"));
        assert_eq!(events["hurt"], json!({"remove": {}}));
    }

    #[test]
    fn wraps_animation_timeline_and_controller_entry() {
        let value = apply_debug(
            json!({
                "animations": {"animation.demo": {"timeline": {"0.0": ["sound"]}}},
                "animation_controllers": {"controller.demo": {"states": {"default": {"on_entry": "old"}}}}
            }),
            &[],
            &Default::default(),
        );
        let timeline = value["animations"]["animation.demo"]["timeline"]["0.0"]
            .as_array()
            .unwrap();
        assert!(timeline[0].as_str().unwrap().contains("Animation Progress"));
        assert_eq!(timeline[1], json!("sound"));
        let entry = value["animation_controllers"]["controller.demo"]["states"]["default"]
            ["on_entry"]
            .as_array()
            .unwrap();
        assert!(entry[0].as_str().unwrap().contains("State Change"));
        assert_eq!(entry[1], json!("old"));
    }
}
