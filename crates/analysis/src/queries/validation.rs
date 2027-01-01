//! What one document's schema checks and completions read of the project.

use std::sync::Arc;

use salp_bedrock_catalog::{BedrockCatalog, BedrockSchemaContext, BedrockValidationContext};
use salp_source::SourceFile;

use super::{ProjectWorkspaceInput, SalpDatabase};

/// The latest build output of `file` that transforms (`@import`, `@extend`)
/// changed, parsed: what `file`'s checks count beside its own text.
pub(crate) fn built_document(
    db: &SalpDatabase,
    workspace: Option<ProjectWorkspaceInput>,
    file: Option<SourceFile>,
) -> Option<Arc<salp_json::JsonDocument>> {
    let output = salp_bedrock::index_queries::built_output(db, workspace?, file?)?;
    super::parsed_document(db, output).strict().cloned()
}

/// The project's facts as the file `active` reads them; the same allocation
/// while an edit changes none of them.
pub(crate) fn active_schema(
    db: &SalpDatabase,
    workspace: Option<ProjectWorkspaceInput>,
    active: SourceFile,
) -> Arc<BedrockSchemaContext> {
    match workspace {
        Some(workspace) => {
            salp_bedrock::index_queries::active_schema_context(db, workspace, active).context
        }
        None => salp_bedrock::index_queries::unscoped_schema_context(db, active).context,
    }
}

/// Bedrock validation context for one document, against the project index
/// when it belongs to one. An open document keeps its own; see
/// [`crate::documents::DocumentLineage`].
pub(crate) fn validation_context(
    db: &SalpDatabase,
    workspace: Option<ProjectWorkspaceInput>,
    active: SourceFile,
) -> BedrockValidationContext {
    validation_context_of(active_schema(db, workspace, active))
}

pub(crate) fn validation_context_of(schema: Arc<BedrockSchemaContext>) -> BedrockValidationContext {
    BedrockCatalog::bundled()
        .expect("bundled Bedrock catalog")
        .validation_context(schema)
}
