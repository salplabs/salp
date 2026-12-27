//! Bedrock validation-context queries (replaces LSP `validation_context_cache`).

use std::sync::Arc;

use salp_bedrock_catalog::{BedrockCatalog, BedrockValidationContext};

use crate::queries::project::{BedrockCatalogInput, ProjectWorkspaceInput};
use salp_source::SourceFile;

#[derive(Clone, Debug)]
struct ValidationContextMemo {
    key: ValidationContextKey,
    context: BedrockValidationContext,
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct ValidationContextKey {
    catalog_fingerprint: String,
    schema: salp_bedrock::index_queries::SchemaContextView,
}

impl PartialEq for ValidationContextMemo {
    fn eq(&self, other: &Self) -> bool {
        self.key == other.key
    }
}

impl Eq for ValidationContextMemo {}

#[derive(Debug, Clone, PartialEq, Eq, salsa::SalsaValue)]
pub struct ValidationContextView {
    #[salsa_value(unsafe(prove_safe_to_retain_manually))]
    memo: ValidationContextMemo,
}

impl ValidationContextView {
    pub fn context(&self) -> &BedrockValidationContext {
        &self.memo.context
    }

    pub fn cloned_context(&self) -> BedrockValidationContext {
        self.memo.context.clone()
    }
}

/// The latest build output of `file` that transforms (`@import`, `@extend`)
/// changed, parsed: what `file`'s checks count beside its own text.
pub fn built_document(
    db: &dyn crate::queries::Db,
    workspace: Option<ProjectWorkspaceInput>,
    file: Option<SourceFile>,
) -> Option<Arc<salp_json::JsonDocument>> {
    let output = salp_bedrock::index_queries::built_output(db, workspace?, file?)?;
    salp_bedrock::index_queries::parsed_document(db, output)
        .strict()
        .cloned()
}

/// Bedrock validation context for one active document against the project index.
#[salsa::tracked]
pub fn validation_context(
    db: &dyn crate::queries::Db,
    catalog_input: BedrockCatalogInput,
    workspace: ProjectWorkspaceInput,
    active: SourceFile,
) -> ValidationContextView {
    let _ = catalog_input.preview(db);
    let _ = catalog_input.target_version(db);
    let catalog = BedrockCatalog::bundled().expect("bundled Bedrock catalog");
    let schema = salp_bedrock::index_queries::active_schema_context(db, workspace, active);
    let context = catalog.validation_context(Arc::clone(&schema.context));
    let key = ValidationContextKey {
        catalog_fingerprint: catalog_input.fingerprint(db).clone(),
        schema: schema.clone(),
    };
    ValidationContextView {
        memo: ValidationContextMemo { key, context },
    }
}

/// Validation context when no project workspace is seeded.
#[salsa::tracked]
pub fn validation_context_unscoped(
    db: &dyn crate::queries::Db,
    catalog_input: BedrockCatalogInput,
    active: SourceFile,
) -> ValidationContextView {
    let _ = catalog_input.preview(db);
    let catalog = BedrockCatalog::bundled().expect("bundled Bedrock catalog");
    let schema = salp_bedrock::index_queries::unscoped_schema_context(db, active);
    let context = catalog.validation_context(Arc::clone(&schema.context));
    let key = ValidationContextKey {
        catalog_fingerprint: catalog_input.fingerprint(db).clone(),
        schema: schema.clone(),
    };
    ValidationContextView {
        memo: ValidationContextMemo { key, context },
    }
}
