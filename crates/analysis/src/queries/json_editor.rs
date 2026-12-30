//! JSON editor model + schema diagnostics.

use salp_json::JsonRead;
use std::sync::Arc;

use salp_bedrock::BedrockProjectFile;
use salp_bedrock_catalog::{
    BedrockCatalog, BedrockSchemaProperty, BedrockValidationContext, Stopped,
};
use salp_json::JsonPathSegment;

pub use salp_editor_types::{JsonEditorDiagnostic, JsonEditorModel};

use crate::queries::{parsed_document, SalpDatabase};
use salp_source::SourceFile;

/// Why a model has no answer.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum NoModel {
    TooLarge,
    Stopped,
}

/// Count encoded bytes without allocating a serialized copy of a retained model.
struct ByteBudget(usize);
impl std::io::Write for ByteBudget {
    fn write(&mut self, bytes: &[u8]) -> std::io::Result<usize> {
        self.0 = self
            .0
            .checked_sub(bytes.len())
            .ok_or_else(|| std::io::Error::other("editor model byte budget exceeded"))?;
        Ok(bytes.len())
    }
    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

// Measure each node's own metadata once. Reserve all root identities before
// distributing descendant bytes; large indivisible root metadata is an explicit error.
struct MeasuredProperty {
    property: BedrockSchemaProperty,
    children: Vec<MeasuredProperty>,
    item: Option<Box<MeasuredProperty>>,
    bytes: usize,
}
fn encoded_bytes(
    value: &impl serde::Serialize,
    limit: usize,
) -> Result<usize, NoModel> {
    let mut budget = ByteBudget(limit);
    serde_json::to_writer(&mut budget, value).map_err(|_| NoModel::TooLarge)?;
    Ok(limit - budget.0)
}
impl MeasuredProperty {
    fn measure(
        mut property: BedrockSchemaProperty,
        limit: usize,
        truncated: &mut bool,
        stopped: Stopped<'_>,
    ) -> Result<Self, NoModel> {
        if stopped() {
            return Err(NoModel::Stopped);
        }
        let children = std::mem::take(&mut property.properties);
        let item = property.items.take();
        let bytes = encoded_bytes(&property, limit)?;
        let children = children
            .into_iter()
            .filter_map(
                |child| match Self::measure(child, limit, truncated, stopped) {
                    Ok(child) => Some(child),
                    Err(_) => {
                        *truncated = true;
                        None
                    }
                },
            )
            .collect();
        let item = item.and_then(
            |item| match Self::measure(*item, limit, truncated, stopped) {
                Ok(item) => Some(Box::new(item)),
                Err(_) => {
                    *truncated = true;
                    None
                }
            },
        );
        Ok(Self {
            property,
            children,
            item,
            bytes,
        })
    }
    /// Without its list of values if that takes too much room. The property itself
    /// matters more, and completion can list its values too.
    fn fit(mut self, share: usize) -> Self {
        if self.bytes >= share {
            let property = &mut self.property;
            property.values = Vec::new();
            property.value_descriptions = Default::default();
            property.value_options = Vec::new();
            property.examples = Vec::new();
            if let Ok(bytes) = encoded_bytes(property, self.bytes) {
                self.bytes = bytes;
            }
        }
        self
    }
    fn materialize(self, budget: usize, truncated: &mut bool) -> (BedrockSchemaProperty, usize) {
        let Self {
            mut property,
            children,
            item,
            bytes,
        } = self;
        let mut used = bytes;
        let mut remaining = children.len() + usize::from(item.is_some());
        for child in children {
            let share = (budget - used) / remaining;
            remaining -= 1;
            let child = child.fit(share);
            // Conservatively reserve a comma even for the first array member.
            if child.bytes >= share {
                *truncated = true;
                continue;
            }
            let (child, bytes) = child.materialize(share - 1, truncated);
            used += bytes + 1;
            property.properties.push(child);
        }
        if let Some(item) = item {
            if item.bytes > budget - used {
                *truncated = true;
            } else {
                let (item, bytes) = item.materialize(budget - used, truncated);
                used += bytes; // The existing null costs four bytes, so this is conservative.
                property.items = Some(Box::new(item));
            }
        }
        (property, used)
    }
}
fn bound_model(
    mut model: JsonEditorModel,
    limit: usize,
    stopped: Stopped<'_>,
) -> Result<Arc<JsonEditorModel>, NoModel> {
    let properties = std::mem::take(&mut model.properties);
    let mut truncated = model.truncated;
    model.truncated = true; // Reserve the optional flag even when no pruning is necessary.
    let mut used = encoded_bytes(&model, limit)?;
    let measured = properties
        .into_iter()
        .map(|property| MeasuredProperty::measure(property, limit, &mut truncated, stopped))
        .collect::<Result<Vec<_>, _>>()?;
    let roots = measured
        .iter()
        .map(|property| property.bytes + 1)
        .sum::<usize>();
    let extra = limit
        .checked_sub(used + roots)
        .ok_or(NoModel::TooLarge)?;
    let count = measured.len().max(1);
    for property in measured {
        if stopped() {
            return Err(NoModel::Stopped);
        }
        let budget = property.bytes + extra / count;
        let (property, bytes) = property.materialize(budget, &mut truncated);
        used += bytes + 1;
        model.properties.push(property);
    }
    model.truncated = truncated;
    debug_assert!(used <= limit);
    Ok(Arc::new(model))
}

pub(crate) fn pointer_path<'v>(
    pointer: &str,
    root: Option<impl JsonRead<'v>>,
) -> Vec<JsonPathSegment> {
    let mut path = Vec::new();
    let mut current = root;
    for raw_segment in pointer.split('/').skip(1) {
        let segment = salp_json::decode_pointer_segment(raw_segment);
        if current.is_some_and(JsonRead::is_array) {
            if let Ok(index) = segment.parse::<usize>() {
                path.push(JsonPathSegment::ArrayIndex(index));
                current = current.and_then(|value| value.at(index));
                continue;
            }
        }
        path.push(JsonPathSegment::Property(segment.clone()));
        current = current.and_then(|value| value.get(segment.as_str()));
    }
    path
}

/// Schema shape and validation mode.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct JsonEditorModelOptions {
    pub recursive: bool,
    pub skip_validation: bool,
    pub max_nodes: usize,
    pub max_bytes: usize,
}

/// Schema-aware JSON editor model at an optional JSON Pointer.
pub(crate) fn json_editor_model(
    db: &SalpDatabase,
    file: SourceFile,
    definition: Option<&str>,
    context: &BedrockValidationContext,
    pointer: &str,
    options: JsonEditorModelOptions,
    stopped: Stopped<'_>,
) -> Result<Arc<JsonEditorModel>, NoModel> {
    let JsonEditorModelOptions {
        recursive,
        skip_validation,
        max_nodes,
        max_bytes,
    } = options;
    let catalog = BedrockCatalog::bundled().expect("bundled Bedrock catalog");
    let root = parsed_document(db, file)
        .strict()
        .and_then(|document| document.root());
    let json_path = pointer_path(pointer, root);
    let schema =
        definition.and_then(|definition| catalog.resolve_schema(definition, Some(context)).ok());
    let projection = match &schema {
        Some(schema) => {
            match schema.project_properties(&json_path, root, recursive, max_nodes, stopped) {
                Ok(None) => return Err(NoModel::Stopped),
                Ok(projection) => projection,
                Err(_) => None,
            }
        }
        None => None,
    };
    if projection
        .as_ref()
        .is_some_and(|projection| projection.root_limit_exceeded)
    {
        return Err(NoModel::TooLarge);
    }
    let (properties, truncated) = projection
        .map(|projection| (projection.properties, projection.truncated))
        .unwrap_or_default();
    let dynamic_properties = schema
        .as_ref()
        .and_then(|schema| schema.dynamic_properties(&json_path, root).ok().flatten());
    let schema_diagnostics = if pointer.is_empty() && !skip_validation {
        schema
            .as_ref()
            .zip(root)
            .and_then(|(schema, root)| {
                let findings = schema.validate(root).ok()?;
                Some(
                    findings
                        .into_iter()
                        .map(|finding| JsonEditorDiagnostic {
                            code: finding.code,
                            pointer: finding.instance_path,
                            message: finding.message,
                            help: finding.help,
                        })
                        .collect::<Vec<_>>(),
                )
            })
            .unwrap_or_default()
    } else {
        Vec::new()
    };
    let model = JsonEditorModel {
        file_type: definition.map(str::to_owned),
        pointer: pointer.to_owned(),
        allows_dynamic_properties: dynamic_properties.is_some(),
        properties,
        dynamic_properties,
        valid: root.is_some(),
        diagnostics: schema_diagnostics,
        truncated,
    };
    let model = bound_model(model, max_bytes, stopped);
    // A stop within a member looks like one that did not fit.
    if stopped() {
        return Err(NoModel::Stopped);
    }
    model
}

/// Every place below a pointer whose schema refers to a kind and key of names.
pub(crate) fn schema_reference_places(
    db: &SalpDatabase,
    file: SourceFile,
    definition: Option<&str>,
    context: &BedrockValidationContext,
    pointer: &str,
    (kind, key): (&str, &str),
) -> Vec<salp_editor_types::SchemaReferencePlace> {
    let catalog = BedrockCatalog::bundled().expect("bundled Bedrock catalog");
    let root = parsed_document(db, file)
        .strict()
        .and_then(|document| document.root());
    definition
        .and_then(|definition| catalog.resolve_schema(definition, Some(context)).ok())
        .and_then(|schema| {
            schema
                .reference_places(&pointer_path(pointer, root), root, kind, key, &|| false)
                .ok()?
        })
        .unwrap_or_default()
}

/// Helper used by hosts that already hold a parsed project index handle.
pub fn validation_context_for_parsed(
    catalog: &BedrockCatalog,
    project_index: Option<&salp_bedrock::BedrockProjectIndex>,
    path: &str,
    source: &str,
    parsed: Option<salp_json::JsonNode<'_>>,
) -> BedrockValidationContext {
    let active = BedrockProjectFile {
        path: path.to_owned(),
        source: source.into(),
    };
    let fallback;
    let index = match project_index {
        Some(index) => index,
        None => {
            fallback = salp_bedrock::BedrockProjectIndex::default();
            &fallback
        }
    };
    catalog.validation_context(index.schema_context_for_active(Some(&active), parsed))
}
