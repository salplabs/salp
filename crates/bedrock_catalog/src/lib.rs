//! Stateless Bedrock file catalog, schema validation, completion and texture-set parsing.
mod catalog;
pub mod compiled;
mod names;
mod pattern;
mod projection;
mod reference_presentation;
mod schema_ir;
mod schema_keywords;
mod texture_set;
pub use catalog::FileClassification;
pub use catalog::Stopped;
pub use catalog::{
    BedrockCatalog, BedrockCompletionDocumentation, BedrockCompletionTarget, BedrockResolvedSchema,
    BedrockSchemaDiagnostic, BedrockSchemaError, BedrockSchemaFix, BedrockSchemaFixTarget,
    BedrockSchemaProperty, BedrockSchemaValue, BedrockValidationContext, BedrockValueCompletion,
    CachedValidationResult, ControllerReference, EmbeddedLanguages, EmbeddedMcfunctionLeadingSlash,
    EmbeddedRule, MissingName, NameRequest, PropertyMatch, PropertyMatches, RenderResource,
    SchemaReferenceValues, UndeclaredName, ValuePage, MENU_PAGE, RENDER_CONTROLLER,
    RENDER_RESOURCES, UNDECLARED_HELP,
};
pub use names::Names;
pub use projection::{
    BedrockProjectSettings, PackRoots, SchemaDocumentReferences, SchemaIndexValue,
    SchemaReferenceSource,
};
pub use reference_presentation::{
    format_property_card, format_reference_hover, format_text_card, format_value_card,
    humanize_cache_key, ReferenceHoverTarget, ReferenceOpenKind,
};
pub use schema_keywords::{
    authored_path_relative, is_transformed, is_transformed_revision, is_transformed_ui,
    is_unbuilt_source, pack_texts_directory, path_in_directory, query_pack_directory,
    relative_project_path, resolve_reference_path_files, BedrockSchemaContext, BuildState,
    IndexQuery, QueryScope, ReferencePath, PARENT_KEY, TRANSFORMED_KEY,
};

pub use catalog::{schema_value_snippet, InlineSchema};
