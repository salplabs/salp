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
pub use catalog::{
    BedrockCatalog, BedrockCompletionDocumentation, BedrockCompletionTarget,
    BedrockDynamicProperty, BedrockEmbeddedLanguage, BedrockPropertyNamePattern,
    BedrockResolvedSchema, BedrockSchemaConstraints, BedrockSchemaDiagnostic, BedrockSchemaError,
    BedrockSchemaFix, BedrockSchemaFixTarget, BedrockSchemaProperty, BedrockSchemaValue,
    BedrockValidationContext, BedrockValueCompletion, CachedValidationResult,
    EmbeddedLanguageActivation, EmbeddedLanguages, EmbeddedMcfunctionLeadingSlash, EmbeddedRule,
    FeatureDuplication, FeatureMembership, FileFeatureView, MissingName, OwnedMember,
    PropertyMatch, PropertyMatches, SchemaReferenceValues, UndeclaredName, ValuePage, MENU_PAGE,
    UNDECLARED_HELP,
};
pub use names::Names;
pub use projection::{
    BedrockProjectSettings, PackRoots, SchemaDocumentReferences, SchemaIndexValue,
    SchemaReferenceSource,
};
pub use reference_presentation::{
    format_identity_detail, format_identity_hover, format_membership_detail,
    format_membership_hover, format_property_card, format_reference_hover, format_text_card,
    format_value_card, humanize_cache_key, ReferenceHoverTarget, ReferenceMembershipTarget,
    ReferenceOpenKind,
};
pub use schema_keywords::{
    authored_path_relative, format_reference_source, is_transformed, is_transformed_revision,
    is_transformed_ui, is_unbuilt_source, pack_root, pack_texts_directory, path_in_directory,
    query_pack_directory, relative_project_path, resolve_reference_path_files,
    BedrockSchemaContext, BuildState, FileOutput, IndexQuery, Provider as BedrockSchemaProvider,
    QueryOutput, QueryScope, ReferenceCheck, ReferencePath, ReferencePathBase, ValueTransform,
    PARENT_KEY, TRANSFORMED_KEY,
};
pub use texture_set::{
    TextureSetDiagnostic, TextureSetDocument, TextureSetLayer, TextureSetLayerKind,
};

pub use catalog::{BedrockPropertyProjection, Stopped};

pub use catalog::{schema_value_snippet, InlineSchema};
