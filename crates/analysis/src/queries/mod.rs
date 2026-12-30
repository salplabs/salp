//! Retained language queries owned by the analysis engine.
//!
//! The language database has no build pipeline, script or output dependencies.

mod database;
mod file_kind;
mod json;
mod json_editor;
mod mcfunction;
mod molang;
mod project;
mod semantic_tokens;
mod validation;

pub use database::{Db, SalpDatabase};
pub use file_kind::{analysis_file_kind, AnalysisFileKind};
pub(crate) use json::json_navigation;
pub use json::{
    json_analysis, json_diagnostics, json_index, json_parse, JsonAnalysisView, JsonDiagnosticEntry,
    JsonIndexView, JsonParseView,
};
#[cfg(test)]
pub(crate) use json_editor::pointer_path;
pub use json_editor::{
    json_editor_model, schema_reference_places, validation_context_for_parsed,
    JsonEditorDiagnostic, JsonEditorModel, JsonEditorModelLimit, JsonEditorModelOptions,
    JsonEditorModelView,
};
pub use mcfunction::{mcfunction_service, modern_requires_input, McfunctionServiceView};
pub use molang::{embedded_molang, molang_analysis, MolangAnalysisView};
pub(crate) use project::file_definition;
pub use project::{
    function_workspace_index, project_index, BedrockCatalogInput, FunctionPages,
    FunctionWorkspaceIndexView, ProjectIndexView, ProjectWorkspaceInput, RequiresInput,
};
pub use salp_bedrock::index_queries::{
    embedded_commands, lang_analysis, mcfunction_analysis, parsed_document, ParsedDocument,
};
pub use salp_source::SourceFile;
pub(crate) use semantic_tokens::lang_tokens;
pub use semantic_tokens::{semantic_token_data, SemanticTokensView};
pub use validation::{
    built_document, validation_context, validation_context_unscoped, ValidationContextView,
};
