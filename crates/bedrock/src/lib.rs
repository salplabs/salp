//! Bedrock project indexing, lightning extraction, pack graphs and world resources.
//! Stateless catalog and schema consumers use `salp_bedrock_catalog` directly.

pub mod compiled;
mod derived;
mod facts;
mod file_facts;
mod index_facts;
pub mod index_queries;
mod project_index;
mod resources;
mod schema_projection;
pub use resources::{validate_bedrock_bundle, LightningResources};
mod biome_tints;
mod feature_catalog;
mod feature_visual;
mod jigsaw;
pub mod jigsaw_assembly;
mod lang;
mod layers;
mod lightning_cache;
mod lightning_entry;
pub mod materials;
mod model_assets;
mod name_words;
mod pack_spider;
mod paged;
mod reads;
mod reference_graph;
mod sorted_names;
pub use sorted_names::SortedNames;
mod script_query;
mod translation_uses;
mod unbuilt;
pub use unbuilt::Lookup;
mod unused_files;
mod world_blocks;

pub use project_index::{
    indexes_binary_contents, is_runtime_script, BedrockLanguageFile, BedrockProjectFile,
    BedrockProjectIndex, BedrockScriptModule, BedrockTranslation, BedrockTranslationView,
    DefinitionTargetPath, LensReferences, PathOccurrence, TypedSymbol,
};
mod project_index_session;
pub use project_index_session::ProjectIndexSession;
mod project_settings;
pub use feature_catalog::{feature_catalog, FeatureCatalogEntry, FeatureCatalogVariant};
pub use feature_visual::{feature_visual, FeatureVisual};
pub use jigsaw::{
    is_vanilla_feature_identifier, JigsawAnchorPoint, JigsawBlockEntityModifier, JigsawBlockState,
    JigsawDiagnosticSeverity, JigsawDimensionalPadding, JigsawFeature, JigsawHeightmapProjection,
    JigsawIntProvider, JigsawPackDiagnostic, JigsawPackIndex, JigsawPackIndexError,
    JigsawPoolAlias, JigsawPoolElement, JigsawPoolElementKind, JigsawPositionPredicate,
    JigsawPredicate, JigsawProcessor, JigsawProcessorList, JigsawProcessorRule, JigsawProjection,
    JigsawStartHeight, JigsawStructureDefinition, JigsawStructureSet, JigsawStructureSetPlacement,
    JigsawTemplatePool, JigsawWeightedAliasGroup, JigsawWeightedPool, JigsawWeightedStructure,
};
pub use lang::{
    parse as parse_lang, LangDocument, LangEntry, LangIssue, LangIssueKind, LangIssueSeverity,
};
pub use layers::{vanilla_prefix, AtlasIndex, Layers, PackLayer, TrackedQueries, VanillaLayer};
pub use lightning_cache::script_texts;
pub use model_assets::{ModelAssetOwner, ModelAssets, ModelGeometryBinding};
pub use pack_spider::{
    feature_group_for_path, feature_groups, feature_groups_with_graph, FeatureGroup,
    FeatureGroupMember, FileId, LightningFileEntry, LightningStore, PackSpiderGraph,
};
pub use project_settings::{bedrock_pack_roots, bedrock_project_settings};
pub use reference_graph::{
    file_references, reference_sites, FileReferences, ReferenceGraph, ReferenceLink, ReferenceSite,
};
pub use script_query::computed::{ScriptConstantUse, ScriptText, ScriptTextPart, ScriptTextUse};
pub use script_query::{
    renamed_script_import, script_command_literals, script_format_literals, ScriptCommandLiteral,
    ScriptLanguage, ScriptQueryHit,
};
pub use unused_files::{UnusedFile, CHECKED_KINDS as UNUSED_CHECKED_KINDS};
pub use world_blocks::{
    WorldBlockDefinition, WorldBlockDiagnostic, WorldBlockError, WorldBlockLibrary,
    WorldBlockSource, WorldBlockSources,
};

use salp_bedrock_catalog::{
    BedrockCatalog, BedrockProjectSettings, BedrockSchemaContext, BedrockSchemaError, PackRoots,
    QueryScope,
};

#[cfg(test)]
mod catalog_integration_tests;
