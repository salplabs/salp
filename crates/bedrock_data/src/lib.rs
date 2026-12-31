//! Release resources and project-creation metadata without indexing or schema validation.
#[cfg(not(target_arch = "wasm32"))]
pub mod checkout;
mod data;

/// The folder of the data every target may use, such as the schema of
/// `config.json`. It never refers to a target.
pub const SHARED: &str = "salp";
/// The target this crate loads: the data's folder for Minecraft Bedrock. A
/// bundle holds one target and [`SHARED`], which have the same layout.
pub const TARGET: &str = "bedrock";

/// Whether `path` is a file under `folder` (such as `schema/`) of either
/// [`SHARED`] or [`TARGET`].
pub fn in_folder(path: &str, folder: &str) -> bool {
    path.split_once('/').is_some_and(|(owner, rest)| {
        (owner == SHARED || owner == TARGET) && rest.starts_with(folder)
    })
}

mod project_catalog;
pub use data::{
    bedrock_data, compiled_path, encode_artifact, initialize_bedrock_data, BedrockData,
    BedrockDataHandle, DataBytes, DataFile, BEDROCK_BUNDLE_NAME, BUNDLE_FORMAT,
};
#[cfg(not(target_arch = "wasm32"))]
pub use data::{prefer_bedrock_data_path, prefer_trusted_bedrock_data_path};
pub use project_catalog::{
    default_pack_folder, default_pack_folders, default_pack_path,
    experimental_gameplay_definitions, format_version_slice, format_versions, minecraft_versions,
    pack_definitions, pack_type_for_default_path, ExperimentalGameplayDefinition,
    MinecraftVersions, PackDefinition,
};

#[derive(Debug, Clone, thiserror::Error)]
pub enum BedrockDataError {
    #[error("bundled Bedrock data is invalid: {0}")]
    Data(String),
}
