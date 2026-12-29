//! JSON editor model + schema diagnostics queries (replaces `json_editor_cache`).

use salp_json::JsonRead;
use std::sync::Arc;

use salp_bedrock::BedrockProjectFile;
use salp_bedrock_catalog::{BedrockCatalog, BedrockSchemaProperty, BedrockValidationContext};
use salp_json::JsonPathSegment;

pub use salp_editor_types::{JsonEditorDiagnostic, JsonEditorModel};

use crate::queries::project::{project_index, BedrockCatalogInput, ProjectWorkspaceInput};
use crate::queries::validation::{validation_context, validation_context_unscoped};
use salp_source::SourceFile;

/// Immutable native projection retained by Salsa; serialization belongs to the host adapter.
#[derive(Debug, Clone, PartialEq, Eq, salsa::SalsaValue)]
pub struct JsonEditorModelView {
    pub model: Result<Arc<JsonEditorModel>, JsonEditorModelLimit>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, salsa::SalsaValue)]
pub struct JsonEditorModelLimit;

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
) -> Result<usize, JsonEditorModelLimit> {
    let mut budget = ByteBudget(limit);
    serde_json::to_writer(&mut budget, value).map_err(|_| JsonEditorModelLimit)?;
    Ok(limit - budget.0)
}
impl MeasuredProperty {
    fn measure(
        mut property: BedrockSchemaProperty,
        limit: usize,
        truncated: &mut bool,
        checkpoint: &dyn Fn(),
    ) -> Result<Self, JsonEditorModelLimit> {
        checkpoint();
        let children = std::mem::take(&mut property.properties);
        let item = property.items.take();
        let bytes = encoded_bytes(&property, limit)?;
        let children = children
            .into_iter()
            .filter_map(
                |child| match Self::measure(child, limit, truncated, checkpoint) {
                    Ok(child) => Some(child),
                    Err(_) => {
                        *truncated = true;
                        None
                    }
                },
            )
            .collect();
        let item = item.and_then(
            |item| match Self::measure(*item, limit, truncated, checkpoint) {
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
    checkpoint: &dyn Fn(),
) -> Result<Arc<JsonEditorModel>, JsonEditorModelLimit> {
    let properties = std::mem::take(&mut model.properties);
    let mut truncated = model.truncated;
    model.truncated = true; // Reserve the optional flag even when no pruning is necessary.
    let mut used = encoded_bytes(&model, limit)?;
    let measured = properties
        .into_iter()
        .map(|property| MeasuredProperty::measure(property, limit, &mut truncated, checkpoint))
        .collect::<Result<Vec<_>, _>>()?;
    let roots = measured
        .iter()
        .map(|property| property.bytes + 1)
        .sum::<usize>();
    let extra = limit
        .checked_sub(used + roots)
        .ok_or(JsonEditorModelLimit)?;
    let count = measured.len().max(1);
    for property in measured {
        checkpoint();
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

fn schema_context_for(
    db: &dyn crate::queries::Db,
    catalog_input: BedrockCatalogInput,
    workspace: Option<ProjectWorkspaceInput>,
    file: SourceFile,
    _version: i32,
) -> BedrockValidationContext {
    match workspace {
        Some(workspace) => validation_context(db, catalog_input, workspace, file).cloned_context(),
        None => validation_context_unscoped(db, catalog_input, file).cloned_context(),
    }
}

/// Schema shape and validation mode, both part of the Salsa query key.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, salsa::SalsaValue)]
pub struct JsonEditorModelOptions {
    pub recursive: bool,
    pub skip_validation: bool,
    pub max_nodes: usize,
    pub max_bytes: usize,
}

/// Schema-aware JSON editor model at an optional JSON Pointer.
#[salsa::tracked]
pub fn json_editor_model(
    db: &dyn crate::queries::Db,
    catalog_input: BedrockCatalogInput,
    workspace: Option<ProjectWorkspaceInput>,
    file: SourceFile,
    version: i32,
    pointer: String,
    options: JsonEditorModelOptions,
) -> JsonEditorModelView {
    let JsonEditorModelOptions {
        recursive,
        skip_validation,
        max_nodes,
        max_bytes,
    } = options;
    let _ = catalog_input.preview(db);
    let catalog = BedrockCatalog::bundled().expect("bundled Bedrock catalog");
    let document = salp_bedrock::index_queries::parsed_document(db, file)
        .strict()
        .cloned();
    let root = document.as_deref().and_then(salp_json::JsonDocument::root);
    let file_type = super::project::file_definition(db, workspace, file).map(str::to_owned);
    let schema_context = schema_context_for(db, catalog_input, workspace, file, version);
    let json_path = pointer_path(&pointer, root);
    let checkpoint = || salsa::Database::unwind_if_revision_cancelled(db);
    let schema = file_type.as_deref().and_then(|definition| {
        catalog
            .resolve_schema(definition, Some(&schema_context))
            .ok()
    });
    let projection = schema.as_ref().and_then(|schema| {
        schema
            .project_properties(&json_path, root, recursive, max_nodes, &checkpoint)
            .ok()
    });
    if projection
        .as_ref()
        .is_some_and(|projection| projection.root_limit_exceeded)
    {
        return JsonEditorModelView {
            model: Err(JsonEditorModelLimit),
        };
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
        file_type,
        pointer,
        allows_dynamic_properties: dynamic_properties.is_some(),
        properties,
        dynamic_properties,
        valid: root.is_some(),
        diagnostics: schema_diagnostics,
        truncated,
    };
    checkpoint();
    let model = bound_model(model, max_bytes, &checkpoint);
    JsonEditorModelView { model }
}

/// Every place below a pointer whose schema refers to a kind and key of names.
pub fn schema_reference_places(
    db: &dyn crate::queries::Db,
    catalog_input: BedrockCatalogInput,
    workspace: Option<ProjectWorkspaceInput>,
    file: SourceFile,
    version: i32,
    pointer: &str,
    (kind, key): (&str, &str),
) -> Vec<salp_editor_types::SchemaReferencePlace> {
    let catalog = BedrockCatalog::bundled().expect("bundled Bedrock catalog");
    let document = salp_bedrock::index_queries::parsed_document(db, file)
        .strict()
        .cloned();
    let root = document.as_deref().and_then(salp_json::JsonDocument::root);
    let context = schema_context_for(db, catalog_input, workspace, file, version);
    super::project::file_definition(db, workspace, file)
        .and_then(|definition| catalog.resolve_schema(definition, Some(&context)).ok())
        .and_then(|schema| {
            schema
                .reference_places(&pointer_path(pointer, root), root, kind, key, &|| {
                    salsa::Database::unwind_if_revision_cancelled(db)
                })
                .ok()
        })
        .unwrap_or_default()
}

/// Schema diagnostics for a JSON document (empty pointer, full document).
#[salsa::tracked]
pub fn json_schema_diagnostics(
    db: &dyn crate::queries::Db,
    catalog_input: BedrockCatalogInput,
    workspace: Option<ProjectWorkspaceInput>,
    file: SourceFile,
    version: i32,
) -> Box<[JsonSchemaDiagnosticEntry]> {
    let _ = catalog_input.preview(db);
    let catalog = BedrockCatalog::bundled().expect("bundled Bedrock catalog");
    let parsed = salp_bedrock::index_queries::parsed_document(db, file);
    let Some(value) = parsed.strict().and_then(|document| document.root()) else {
        return Box::new([]);
    };
    let Some(definition) = super::project::file_definition(db, workspace, file) else {
        return Box::new([]);
    };
    let schema_context = schema_context_for(db, catalog_input, workspace, file, version);
    match catalog
        .resolve_schema(definition, Some(&schema_context))
        .and_then(|schema| schema.validate(value))
    {
        Ok(findings) => findings
            .into_iter()
            .map(|finding| JsonSchemaDiagnosticEntry {
                code: finding.code,
                pointer: finding.instance_path,
                message: finding.message,
                help: Some(finding.help).filter(|help| !help.is_empty()),
                definition: definition.to_owned(),
            })
            .collect::<Vec<_>>()
            .into_boxed_slice(),
        Err(_) => Box::new([]),
    }
}

#[derive(Debug, Clone, PartialEq, Eq, salsa::SalsaValue)]
pub struct JsonSchemaDiagnosticEntry {
    pub code: String,
    pub pointer: String,
    pub message: String,
    pub help: Option<String>,
    pub definition: String,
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
        source: Arc::<str>::from(source),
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

/// Ensure the project index query is warmed for `workspace`.
pub fn warm_project_index(db: &dyn crate::queries::Db, workspace: ProjectWorkspaceInput) {
    let _ = project_index(db, workspace);
}
