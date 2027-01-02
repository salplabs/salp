//! Shared document and project analysis for editor features and lint.
//! Host scheduling and LSP request state belong to `salp_lsp`.
mod analysis;
mod batch;
mod completion;
mod controller_lints;
mod diagnostic_fingerprint;
mod diagnostics;
mod documents;
mod editor_models;
mod entity_lints;
mod features;
mod findings;
mod formatting;
mod geometry_lints;
mod handlers;
mod ignore_completion;
mod ignore_hover;
mod index_warmup;
mod indexed_json;
mod jobs;
mod json_document;
mod lang;
mod languages;
mod lifecycle;
mod live_database;
mod lsp_findings;
mod material_hover;
mod material_lints;
mod mcfunction;
mod molang_arguments;
mod molang_variables;
mod navigation;
mod open_documents;
pub use open_documents::{DocumentChanges, DocumentEvent, DocumentSave, WatchedFile};
mod project;
pub mod queries;
mod render_controller_names;
mod rules;
mod schema_fixes;
mod semantic_plans;
mod semantic_tokens;
mod short_names;
pub use semantic_plans::{
    SemanticActionPlan, SemanticEditPlan, SemanticResourceOperation, SemanticTextChange,
};
mod transformer;
mod typescript;

/// Progress signal for the script request benchmark. Only its sweep uses the worker.
#[cfg(feature = "script-benchmark")]
#[doc(hidden)]
pub static SCRIPT_FILES_CHECKED: std::sync::atomic::AtomicUsize =
    std::sync::atomic::AtomicUsize::new(0);
#[cfg(feature = "script-benchmark")]
#[doc(hidden)]
pub static SCRIPT_FILES_AT_ENQUEUE: std::sync::atomic::AtomicUsize =
    std::sync::atomic::AtomicUsize::new(0);

mod workspace;
pub use crate::queries::JsonEditorModel;
pub use analysis::{
    reads_script_inputs, Analysis, DocumentInfo, SweepFingerprint, SweepInputs, WorkspaceChanges,
};
pub use batch::{LintJobs, ProjectDiagnostics};
pub use completion::{
    CompletionItems, CompletionMenu, CompletionOrigin, PropertyMenu, PropertySuggestion,
    TRIGGER_SUGGEST,
};
pub use documents::{file_uri, file_uri_path, DocumentSnapshot, Language};
pub use editor_models::{JsonEditorModelError, JsonEditorModelJob, JsonEditorModels};
pub use findings::{
    FileFindings, Finding, FindingContext, FindingEdit, FindingFix, FindingRelated, Severity,
};
pub use formatting::{format_source, FormatError};
pub use handlers::edit_sources::SourcedEdit;
pub use handlers::queries::{
    ProvenanceReferences, ReferenceKind, SourceTransformerComment, SourceTransformerStatement,
    TranslationFile, TranslationMatch,
};
pub use handlers::quick_fixes::plain_snippet;
pub use handlers::usages::{
    unused_file_reason, FileReferenceLink, FileReferenceReport, FileReferenceSite, LensRequest,
    FILE_REFERENCE_COVERAGE,
};
pub use jobs::{
    run_diagnostics, run_index, run_semantic_tokens, DiagnosticJob, DiagnosticResult, IndexJob,
    IndexResult, JobStop, SemanticJob, SemanticResult,
};
pub use languages::Languages;
pub use lifecycle::{DocumentChange, DocumentContentChange, SourcePosition, SourceRange};
pub use lsp_findings::{findings_to_lsp, PublishDiagnostics};
pub use salp_bedrock::{FeatureGroup, UnusedFile};
use salp_bedrock_catalog::BedrockSchemaError;
pub(crate) use salp_text::LineIndex;
/// Script workspace inputs captured for host type acquisition.
pub use salp_typescript::{acquisition_input, Sources as ScriptSources};
use thiserror::Error;
pub use transformer::{TransformerInfo, TransformerOption};
pub use workspace::{
    accepts_workspace_change, capture, capture_config_only, join_workspace_uri,
    relative_path_from_workspace_uri, CapturePolicy, WorkspaceError, WorkspaceFileEntry,
    WorkspaceInput, WorkspaceSnapshot,
};

/// Errors from constructing or seeding a language server.
#[derive(Debug, Error)]
pub enum AnalysisError {
    #[error(transparent)]
    Bedrock(#[from] BedrockSchemaError),
    #[error("invalid project config: {0}")]
    Config(String),
    #[error("workspace index: {0}")]
    Workspace(String),
}

/// Neutral semantic-token legend; LSP adapters map names onto `lsp_types`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SemanticTokensLegendInfo {
    pub token_types: Vec<String>,
    pub token_modifiers: Vec<String>,
}

/// Token classification shared by the supported language features.
pub fn semantic_tokens_legend() -> SemanticTokensLegendInfo {
    let legend = salp_molang::MolangLanguageService::semantic_tokens_legend();
    SemanticTokensLegendInfo {
        token_types: legend
            .token_types
            .iter()
            .map(|token| token.as_str().to_owned())
            .collect(),
        token_modifiers: legend
            .token_modifiers
            .iter()
            .map(|modifier| modifier.as_str().to_owned())
            .collect(),
    }
}

pub(crate) fn lsp_range(range: SourceRange) -> lsp_types::Range {
    lsp_types::Range::new(
        lsp_types::Position::new(range.0 .0, range.0 .1),
        lsp_types::Position::new(range.1 .0, range.1 .1),
    )
}

#[cfg(test)]
mod tests;

#[cfg(test)]
mod feature_group_tests;

#[cfg(test)]
mod broken_file_tests;
#[cfg(test)]
mod command_menu_tests;
#[cfg(test)]
mod entity_lint_tests;
#[cfg(test)]
mod inherited_geometry_tests;
#[cfg(test)]
mod molang_context_tests;
#[cfg(test)]
mod owner_completion_tests;
#[cfg(test)]
mod reference_names_tests;
#[cfg(test)]
mod unknown_reference_tests;
#[cfg(test)]
mod unshared_name_tests;

#[cfg(test)]
mod source_identity_tests;

/// The per-root parse store the build and language engines share.
pub use salp_source::{
    ArtifactStore, EffectiveOutput, EffectiveOutputs, OutputList, OutputProvenance,
};
