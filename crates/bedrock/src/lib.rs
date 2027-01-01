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
pub use resources::LightningResources;
mod biome_tints;
mod feature_catalog;
mod feature_visual;
mod jigsaw;
pub mod jigsaw_assembly;
mod layers;
mod lightning_cache;
mod lightning_entry;
pub mod materials;
mod model_assets;
mod name_words;
mod pack_spider;
mod paged;
mod reference_graph;
mod sorted_names;
use sorted_names::SortedNames;
mod script_query;
mod translation_uses;
mod unbuilt;
pub use unbuilt::Lookup;
mod unused_files;
mod world_blocks;

pub use project_index::{
    indexes_binary_contents, is_runtime_script, BedrockProjectFile, BedrockProjectIndex,
    DefinitionTargetPath, PathOccurrence, TypedSymbol,
};
mod project_index_session;
pub use project_index_session::ProjectIndexSession;
mod project_settings;
use feature_catalog::feature_catalog;
pub use feature_catalog::FeatureCatalogEntry;
pub use feature_visual::{feature_visual, FeatureVisual};
pub(crate) use jigsaw::is_vanilla_feature_identifier;
pub use jigsaw::JigsawPackIndexError;
use jigsaw::{
    JigsawAnchorPoint, JigsawBlockEntityModifier, JigsawBlockState, JigsawFeature,
    JigsawHeightmapProjection, JigsawIntProvider, JigsawPackDiagnostic, JigsawPackIndex,
    JigsawPoolAlias, JigsawPoolElement, JigsawPoolElementKind, JigsawPositionPredicate,
    JigsawPredicate, JigsawProcessor, JigsawProcessorList, JigsawProjection, JigsawStartHeight,
    JigsawStructureDefinition, JigsawStructureSet, JigsawTemplatePool, JigsawWeightedAliasGroup,
    JigsawWeightedPool,
};
pub use layers::{vanilla_prefix, Layers, PackLayer, VanillaLayer};
use layers::{AtlasIndex, TrackedQueries};
pub use lightning_cache::script_texts;
pub use model_assets::{ModelAssetOwner, ModelAssets};
use pack_spider::PackSpiderGraph;
pub use pack_spider::{
    feature_group_for_path, feature_groups, FeatureGroup, LightningFileEntry, LightningStore,
};
pub use project_settings::{bedrock_pack_roots, bedrock_project_settings};
use reference_graph::ReferenceGraph;
pub use reference_graph::{FileReferences, ReferenceLink, ReferenceSite};
pub use salp_language_analysis::lang::{
    parse as parse_lang, LangDocument, LangEntry, LangIssueKind, LangIssueSeverity,
};
pub use script_query::computed::{ScriptText, ScriptTextPart, ScriptTextUse};
pub use script_query::{
    renamed_script_import, script_command_literals, script_format_literals, ScriptLanguage,
};
pub use unused_files::UnusedFile;
pub use world_blocks::{WorldBlockLibrary, WorldBlockSources};

use salp_bedrock_catalog::{
    BedrockCatalog, BedrockProjectSettings, BedrockSchemaContext, BedrockSchemaError, PackRoots,
    QueryScope,
};

#[cfg(test)]
mod catalog_integration_tests;
