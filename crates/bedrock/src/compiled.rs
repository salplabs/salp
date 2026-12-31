//! Artifacts `cargo bedrock-data` compiles into the bundle, and their decoders.
//!
//! Runtime code only decodes. The compile side runs in the bundle compiler
//! (feature `compile`) and in this crate's tests, which check that the
//! installed bundle matches what the current code compiles.

use salp_bedrock_data::BedrockData;
use serde::de::DeserializeOwned;

/// Every file type's PackSpider instructions.
pub const PACK_SPIDER: &str = "packSpider/instructions.json";
/// The `(file type, cache key)` groups that name one symbol.
pub const SYMBOL_GROUPS: &str = "packSpider/symbolGroups.json";
/// Every lightning cache file's compiled rules and path automata.
pub const LIGHTNING: &str = "lightning.bin";

/// Bumped whenever an artifact's shape changes, so a bundle from older code
/// fails to decode with a rebuild hint instead of a field error.
const VERSION: u32 = 2;

#[cfg(any(test, feature = "compile"))]
fn encode<T: serde::Serialize>(value: &T) -> Vec<u8> {
    salp_bedrock_data::encode_artifact(VERSION, value)
}

/// An artifact whose tables index into themselves: decoding checks every
/// offset and id before any query reads them.
pub(crate) trait Validate {
    fn validate(&self) -> Result<(), String> {
        Ok(())
    }
}

impl Validate for std::collections::BTreeMap<String, crate::pack_spider::PackSpiderInstruction> {}

/// Decode the artifact `name` of `data`.
///
/// Every bundle `cargo bedrock-data` writes carries every artifact this
/// build reads, and installers run [`check`] before a bundle is used, so a
/// missing or invalid one is a bundle built by other code: it fails loudly
/// rather than leaving features silently empty.
pub(crate) fn decode<T: DeserializeOwned + Validate>(data: &BedrockData, name: &str) -> T {
    try_decode(data, name).unwrap_or_else(|error| panic!("{error}"))
}

fn try_decode<T: DeserializeOwned + Validate>(data: &BedrockData, name: &str) -> Result<T, String> {
    let value: T = data
        .decode_artifact(name, VERSION)
        .map_err(|error| error.to_string())?;
    value
        .validate()
        .map_err(|error| format!("compiled/{name}: {error}; rebuild with `cargo bedrock-data`"))?;
    Ok(value)
}

/// Compile every artifact this crate reads from the process's Bedrock data,
/// which holds the checkout's sources.
#[cfg(any(test, feature = "compile"))]
#[inline]
pub fn compile() -> Result<Vec<(String, Vec<u8>)>, String> {
    // Every lightning cache compiles here, so an invalid declaration fails
    // the build rather than the first file of its type.
    let lightning = compile_lightning()?;
    let data = salp_bedrock_data::BedrockDataHandle::current().map_err(|e| e.to_string())?;
    crate::materials::MaterialLibrary::read_vanilla(&data)?;
    let catalog = crate::BedrockCatalog::bundled().map_err(|error| error.to_string())?;
    let instructions = crate::pack_spider::compile_instructions(&catalog)?;
    let groups =
        crate::project_index::compile_group_tables(catalog.symbol_reference_edges(), &instructions);
    Ok(vec![
        (
            salp_bedrock_data::compiled_path(PACK_SPIDER),
            encode(&instructions),
        ),
        (
            salp_bedrock_data::compiled_path(SYMBOL_GROUPS),
            encode(&groups),
        ),
        (
            salp_bedrock_data::compiled_path(LIGHTNING),
            crate::lightning_cache::encode_lightning(&lightning),
        ),
    ])
}

/// Every `lightningCache/*.json` source of the process's Bedrock data,
/// validated and compiled, and the script command declaration their
/// whole-file command rules read.
#[cfg(any(test, feature = "compile"))]
#[inline]
fn compile_lightning() -> Result<
    std::collections::BTreeMap<String, crate::lightning_cache::CompiledLightningInstructions>,
    String,
> {
    let data = salp_bedrock_data::BedrockDataHandle::current().map_err(|e| e.to_string())?;
    crate::script_query::ScriptCommandEmbedding::parse(
        &data
            .text("bedrock/fileDefinition/script.json")
            .map_err(|e| e.to_string())?,
    )?;
    let mut compiled = std::collections::BTreeMap::new();
    for file in data
        .folder_files("lightningCache/")
        .map_err(|error| error.to_string())?
    {
        let path = salp_fs::normalize_slashes(&file.path().to_string_lossy());
        let text = file
            .contents_utf8()
            .ok_or_else(|| format!("{path}: not UTF-8"))?;
        let instructions = crate::lightning_cache::compile_lightning_file(&path, text)
            .map_err(|error| error.to_string())?;
        let name = path
            .strip_prefix("bedrock/lightningCache/")
            .unwrap_or(&path);
        compiled.insert(name.to_owned(), instructions);
    }
    // Each rule's `in` must fit every file type that reads it.
    let catalog = crate::BedrockCatalog::bundled().map_err(|e| e.to_string())?;
    for (file_type, name) in catalog.lightning_cache_files() {
        let Some(instructions) = crate::lightning_cache::load_lightning_instructions(name) else {
            continue;
        };
        let extensions = file_extensions(&data, file_type)?;
        crate::lightning_cache::check_hosts(&instructions, file_type, &extensions, &catalog)
            .map_err(|error| format!("bedrock/lightningCache/{name} ({file_type}): {error}"))?;
    }
    // Every name a schema refers to has to be in some file's rules.
    #[cfg(feature = "compile")]
    salp_bedrock_catalog::compiled::check_collected_names(|kind, key| {
        catalog.lightning_cache_files().any(|(file_type, name)| {
            let name = name.strip_prefix("bedrock/lightningCache/").unwrap_or(name);
            file_type == kind
                && compiled
                    .get(name)
                    .is_some_and(|instructions| instructions.collects(key))
        })
    })?;
    Ok(compiled)
}

/// The `detect.fileExtensions` of the file definition `id`.
#[cfg(any(test, feature = "compile"))]
#[inline]
fn file_extensions(data: &salp_bedrock_data::BedrockData, id: &str) -> Result<Vec<String>, String> {
    for file in data
        .folder_files("fileDefinition/")
        .map_err(|error| error.to_string())?
    {
        let text = file.contents_utf8().unwrap_or_default();
        let definition: serde_json::Value =
            salp_json::from_str(text).map_err(|error| error.to_string())?;
        if definition["id"] == id {
            return Ok(definition["detect"]["fileExtensions"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(|extension| extension.as_str().map(str::to_owned))
                .collect());
        }
    }
    Err(format!("no file definition {id}"))
}

/// Decode and validate every artifact this crate reads: the bundle
/// compiler's check of what it wrote, and `salp check-data`'s before a
/// bundle is installed.
pub fn check(data: &BedrockData) -> Result<(), String> {
    try_decode::<std::collections::BTreeMap<String, crate::pack_spider::PackSpiderInstruction>>(
        data,
        PACK_SPIDER,
    )?;
    try_decode::<crate::project_index::GroupTables>(data, SYMBOL_GROUPS)?;
    let lightning = data
        .compiled(LIGHTNING)
        .map_err(|error| error.to_string())?;
    crate::lightning_cache::decode_lightning(&lightning)
        .map_err(|error| format!("compiled/{LIGHTNING}: {error}"))?;
    crate::script_query::ScriptCommandEmbedding::parse(
        &data
            .text("bedrock/fileDefinition/script.json")
            .map_err(|error| error.to_string())?,
    )?;
    crate::materials::MaterialLibrary::read_vanilla(data)?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The installed bundle holds what the current code compiles. Fails after
    /// a compiler change until the bundle is rebuilt.
    #[test]
    fn installed_artifacts_match_the_current_compiler() {
        let data = salp_bedrock_data::BedrockDataHandle::current().unwrap();
        for (path, bytes) in compile().unwrap() {
            assert!(
                *data.bytes(&path).unwrap() == *bytes,
                "{path} is stale; run `cargo bedrock-data`"
            );
        }
        check(&data).unwrap();
    }
}
