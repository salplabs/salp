//! Completion of the names a render controller expression picks: where it
//! picks a geometry, texture layer or material, the names the entities and
//! attachables using the controller declare for that kind (`Texture.saddle`)
//! and the controller's arrays of that kind (`Array.skins`), and nothing of
//! another kind.

use lsp_types::{CompletionItem, CompletionItemKind};
use salp_bedrock::BedrockProjectIndex;
use salp_json::JsonNode;
use std::collections::{BTreeMap, BTreeSet};

use crate::controller_lints::{entries, owners};
use salp_bedrock_catalog::{RenderResource, RENDER_RESOURCES};

/// `~1` and `~0` in a JSON pointer segment, as written.
fn unescape(segment: &str) -> String {
    segment.replace("~1", "/").replace("~0", "~")
}

/// Whether `label` (lowercase) completes what is typed: its letters in order.
fn completes(label: &str, typed: &str) -> bool {
    let mut letters = label.chars();
    typed
        .chars()
        .all(|wanted| letters.any(|letter| letter == wanted))
}

/// Narrow `items`, the Molang completions at `pointer` in a render
/// controller file, to the resources its field picks, and add the names the
/// controller's owners declare and its arrays of that kind. `typed` is the
/// path before the cursor (`Texture.sa`).
pub(crate) fn complete_render_controller_names(
    items: &mut Vec<CompletionItem>,
    root: JsonNode<'_>,
    pointer: &str,
    index: Option<&BedrockProjectIndex>,
    typed: &str,
) {
    let segments: Vec<String> = pointer.split('/').skip(1).map(unescape).collect();
    let [root_key, id, key, ..] = segments.as_slice() else {
        return;
    };
    if root_key != "render_controllers" {
        return;
    }
    let Some(kind) = RenderResource::picked_by(key) else {
        return;
    };
    let Some(controller) = root.get("render_controllers").and_then(|all| all.get(id)) else {
        return;
    };
    // Another kind's names, and arrays (offered below with their kind), draw nothing here.
    items.retain(|item| {
        let label = item.label.to_ascii_lowercase();
        !RENDER_RESOURCES
            .iter()
            .filter(|other| *other != kind)
            .any(|other| label.starts_with(other.namespace))
            && !label.starts_with("array.")
    });
    let mut names: BTreeMap<String, String> = BTreeMap::new();
    for (name, _) in entries(
        controller
            .get("arrays")
            .and_then(|arrays| arrays.get(kind.group)),
    ) {
        if name.to_ascii_lowercase().starts_with("array.") {
            names.insert(
                name.to_owned(),
                format!("This controller's {} array", kind.noun()),
            );
        }
    }
    if let Some(index) = index {
        let mut declared_by: BTreeMap<String, BTreeSet<String>> = BTreeMap::new();
        for owner in owners(index, id) {
            for name in owner.declared.get(kind.namespace).into_iter().flatten() {
                declared_by
                    .entry(format!("{}.{name}", kind.label))
                    .or_default()
                    .insert(owner.label.clone());
            }
        }
        for (label, owners) in declared_by {
            let owners: Vec<&str> = owners.iter().map(String::as_str).collect();
            names.insert(label, format!("Declared by {}", owners.join(", ")));
        }
    }
    let typed = typed.to_ascii_lowercase();
    let known: BTreeSet<String> = items
        .iter()
        .map(|item| item.label.to_ascii_lowercase())
        .collect();
    // Past a dot, insert only the last segment, as the Molang completions do:
    // the client replaces the word after the dot, not `Texture.`.
    let qualified = typed.contains('.');
    for (label, detail) in names {
        let lower = label.to_ascii_lowercase();
        if known.contains(&lower) || !completes(&lower, &typed) {
            continue;
        }
        let insert_text = qualified.then(|| label.rsplit('.').next().unwrap_or(&label).to_owned());
        items.push(CompletionItem {
            label,
            kind: Some(CompletionItemKind::VALUE),
            detail: Some(detail),
            insert_text,
            ..Default::default()
        });
    }
}
