//! Release resources and project-creation metadata without indexing or schema validation.
#[cfg(not(target_arch = "wasm32"))]
pub mod checkout;
mod data;
mod project_catalog;
pub use data::{
    bedrock_data, compiled_path, encode_artifact, initialize_bedrock_data, BedrockData,
    BedrockDataHandle, DataBytes, DataFile, BEDROCK_BUNDLE_NAME, BUNDLE_FORMAT,
};
#[cfg(not(target_arch = "wasm32"))]
pub use data::{prefer_bedrock_data_path, prefer_trusted_bedrock_data_path};
pub use project_catalog::{
    default_pack_folder, default_pack_folders, default_pack_path,
    experimental_gameplay_definitions, format_version_slice, format_versions, pack_definitions,
    pack_type_for_default_path, ExperimentalGameplayDefinition, PackDefinition,
};

#[derive(Debug, Clone, thiserror::Error)]
pub enum BedrockDataError {
    #[error("bundled Bedrock data is invalid: {0}")]
    Data(String),
}
