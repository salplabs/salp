//! Hover for entity and particle materials: where a material comes from,
//! what it inherits and what it ends up drawing with.

use lsp_types::{Hover, HoverContents, MarkupContent, MarkupKind};
use salp_bedrock::materials::{MaterialKey, MaterialLibrary};
use std::fmt::Write as _;

use crate::analysis::Analysis;
use crate::documents::{byte_range_with_index, Document};
use crate::features::json::{property_name_at, referenced_text};

/// Hover on a `name:parent` key of a `.material` file.
pub(crate) fn material_key_hover(
    analysis: &Analysis,
    document: &Document,
    offset: usize,
) -> Option<Hover> {
    let snapshot = document.effective_snapshot();
    if snapshot.schema_context() != Some("material") {
        return None;
    }
    let (pointer, key) = property_name_at(snapshot, offset)?;
    let segments = pointer.split('/').skip(1).collect::<Vec<_>>();
    if !matches!(segments[..], [_] | ["materials", _])
        || matches!(key.as_str(), "materials" | "version")
    {
        return None;
    }
    let MaterialKey { name, .. } = MaterialKey::parse(&key)?;
    let details = details(&analysis.materials_for(&document.uri), name)?;
    let range = snapshot
        .json_document_of(&snapshot.source)?
        .pointer_range(&pointer)?;
    Some(card(
        name,
        &details,
        Some(byte_range_with_index(
            &snapshot.source,
            range,
            &snapshot.line_index,
        )),
    ))
}

/// Hover on a material an entity, attachable or particle names. `reference`
/// is the generic hover for the name, which links the project file defining it.
pub(crate) fn material_value_hover(
    analysis: &Analysis,
    document: &Document,
    offset: usize,
    reference: &Option<Hover>,
) -> Option<Hover> {
    let snapshot = document.effective_snapshot();
    let parents = match snapshot.schema_context()? {
        "clientEntity" => "/minecraft:client_entity/description/materials/",
        "attachable" => "/minecraft:attachable/description/materials/",
        "particle" => "/particle_effect/description/basic_render_parameters/material",
        _ => return None,
    };
    if property_name_at(snapshot, offset).is_some() {
        return None;
    }
    let (pointer, name) = referenced_text(snapshot, offset)?;
    if !pointer.starts_with(parents) {
        return None;
    }
    let details = details(&analysis.materials_for(&document.uri), &name)?;
    let Some(reference) = reference else {
        return Some(card(&name, &details, None));
    };
    let mut hover = reference.clone();
    if let HoverContents::Markup(content) = &mut hover.contents {
        let _ = write!(content.value, "\n\n{details}");
    }
    Some(hover)
}

fn card(name: &str, details: &str, range: Option<lsp_types::Range>) -> Hover {
    Hover {
        contents: HoverContents::Markup(MarkupContent {
            kind: MarkupKind::Markdown,
            value: format!("### Material\n\n**`{name}`**\n\n{details}"),
        }),
        range,
    }
}

fn code(items: &[String], separator: &str) -> String {
    items
        .iter()
        .map(|item| format!("`{item}`"))
        .collect::<Vec<_>>()
        .join(separator)
}

/// What `name` resolves to; `None` when Salp has no definition of it.
fn details(materials: &MaterialLibrary, name: &str) -> Option<String> {
    let material = materials.resolve(name)?;
    let mut lines = Vec::new();
    if !material.inherits.is_empty() {
        lines.push(format!("Inherits {}", code(&material.inherits, " → ")));
    }
    if let Some(parent) = &material.unknown_parent {
        lines.push(format!(
            "Salp has no definition of its parent `{parent}`, so this may be incomplete."
        ));
    }
    if !material.defines.is_empty() {
        lines.push(format!("Defines: {}", code(&material.defines, " ")));
    }
    if !material.states.is_empty() {
        lines.push(format!("States: {}", code(&material.states, " ")));
    }
    if material.states.iter().any(|state| state == "Blending") {
        lines.push(format!(
            "Blending: material × `{}` + behind × `{}`",
            material.blend_src, material.blend_dst
        ));
    }
    if !materials.defined_by_project(name) {
        lines.push("*As vanilla defined it in 1.16.201; newer versions may differ.*".into());
    }
    Some(lines.join("\n\n"))
}
