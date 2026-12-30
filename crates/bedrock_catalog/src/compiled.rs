//! Artifacts `cargo bedrock-data` compiles from the bundled schemas, and the
//! process-wide slots catalogs read them from.
//!
//! Runtime catalogs decode each slot on first use. The bundle compiler
//! (feature `compile`) computes the artifacts in order and seeds the slots,
//! so later passes in the same process read what this one compiled.

use crate::schema_ir::bundle::{self, SchemaBundle};
use serde::{de::DeserializeOwned, Deserialize, Serialize};
use std::sync::{Arc, OnceLock};

/// Which documents reference which.
pub const SCHEMA_INVENTORY: &str = "schema/inventory.json";
/// Each file definition's embedded-language automaton and their rules, read
/// in place.
pub const EMBEDDED_LANGUAGES: &str = "embeddedLanguages.bin";
/// Absolute object paths with numeric member ordering, across file definitions.
const NUMERIC_ORDER: &str = "catalog/numericOrder.bin";
/// The member names each file definition's schemas declare, by place: an
/// automaton read in place.
pub const KNOWN_MEMBERS: &str = "schema/knownMembers.bin";
/// File definitions with normalized classification rules and presentation metadata.
pub const FILE_DEFINITIONS: &str = "catalog/fileDefinitions.json";

pub(crate) fn file_definitions(
    data: &salp_bedrock_data::BedrockData,
) -> Result<crate::catalog::PreparedDefinitions, salp_bedrock_data::BedrockDataError> {
    decode(data, FILE_DEFINITIONS).map_err(salp_bedrock_data::BedrockDataError::Data)
}

/// Bumped whenever an artifact's shape changes.
const VERSION: u32 = 3;

/// Facts about the bundled schema documents that only their text decides.
#[derive(Debug, Serialize, Deserialize)]
pub(crate) struct SchemaInventory {
    pub(crate) reach: crate::catalog::SchemaReach,
}

/// An artifact whose tables index into themselves: decoding checks every
/// offset and id before any query reads them.
trait Validate {
    fn validate(&self) -> Result<(), String> {
        Ok(())
    }
}

impl Validate for SchemaInventory {
    fn validate(&self) -> Result<(), String> {
        self.reach.validate()
    }
}

impl Validate for crate::catalog::PreparedDefinitions {}

/// Decode and validate artifact `name` of `data`.
fn decode<T: DeserializeOwned + Validate>(
    data: &salp_bedrock_data::BedrockData,
    name: &str,
) -> Result<T, String> {
    let value: T = data
        .decode_artifact(name, VERSION)
        .map_err(|error| error.to_string())?;
    value
        .validate()
        .map_err(|error| format!("compiled/{name}: {error}; rebuild with `cargo bedrock-data`"))?;
    Ok(value)
}

/// One artifact, decoded from the installed bundle on first use.
struct Slot<T> {
    name: &'static str,
    value: OnceLock<T>,
}

impl<T: DeserializeOwned + Validate> Slot<T> {
    const fn new(name: &'static str) -> Self {
        Self {
            name,
            value: OnceLock::new(),
        }
    }

    /// Every bundle `cargo bedrock-data` writes carries this artifact, and
    /// installers run [`check`] before a bundle is used, so a missing or
    /// invalid one is a bundle built by other code and fails loudly.
    fn get(&self) -> &T {
        self.value.get_or_init(|| {
            salp_bedrock_data::BedrockDataHandle::current()
                .map_err(|error| error.to_string())
                .and_then(|data| decode(&data, self.name))
                .unwrap_or_else(|error| panic!("{error}"))
        })
    }

    /// Install what the compiler just compiled. A slot a test already decoded
    /// from the installed bundle keeps that value.
    #[cfg(any(test, feature = "compile"))]
    fn seed(&self, value: T) {
        let _ = self.value.set(value);
    }
}

static INVENTORY: Slot<SchemaInventory> = Slot::new(SCHEMA_INVENTORY);
/// The embedded-language automata, in the bundle's bytes.
static EMBEDDED: OnceLock<Arc<crate::catalog::EmbeddedLanguageSet>> = OnceLock::new();

/// The known-members automaton, in the bundle's bytes.
static MEMBERS: OnceLock<crate::schema_ir::Bytes> = OnceLock::new();

/// The bundled schemas, compiled: decoded from the installed bundle on first
/// use, or seeded by the compiler. Missing data stays retryable.
static SCHEMAS: OnceLock<SchemaBundle> = OnceLock::new();

pub(crate) fn schema_bundle() -> Result<&'static SchemaBundle, crate::BedrockSchemaError> {
    if let Some(schemas) = SCHEMAS.get() {
        return Ok(schemas);
    }
    let data = salp_bedrock_data::BedrockDataHandle::current()?;
    let schemas = load_schemas(&data, {
        // Chunks are read, and their sections decompressed, when a
        // document first needs them.
        let data = data.arc();
        move |path| data.compiled(path)
    })
    .map_err(crate::BedrockSchemaError::Data)?
    .for_process();
    // A bundle that loses the race is dropped before any chunk loads.
    Ok(SCHEMAS.get_or_init(|| schemas))
}

fn load_schemas(
    data: &salp_bedrock_data::BedrockData,
    fetch: impl Fn(&str) -> Result<salp_bedrock_data::DataBytes, salp_bedrock_data::BedrockDataError>
        + Send
        + Sync
        + 'static,
) -> Result<SchemaBundle, String> {
    let rebuild = |error: salp_bedrock_data::BedrockDataError| {
        format!("{error}; rebuild with `cargo bedrock-data`")
    };
    let index = data.compiled(bundle::INDEX).map_err(rebuild)?;
    SchemaBundle::load(&index, move |path| {
        fetch(path)
            .map(crate::schema_ir::Bytes::Data)
            .map_err(rebuild)
    })
    .map_err(|error| {
        format!(
            "compiled/{}: {error}; rebuild with `cargo bedrock-data`",
            bundle::INDEX
        )
    })
}

#[cfg(test)]
pub(crate) use crate::catalog::sources::json_sources;

pub(crate) fn inventory() -> &'static SchemaInventory {
    INVENTORY.get()
}

pub(crate) fn embedded_languages(
) -> Result<&'static Arc<crate::catalog::EmbeddedLanguageSet>, crate::BedrockSchemaError> {
    if let Some(set) = EMBEDDED.get() {
        return Ok(set);
    }
    let data = salp_bedrock_data::BedrockDataHandle::current()?;
    let set = Arc::new(load_embedded(&data).map_err(crate::BedrockSchemaError::Data)?);
    // Rule lookups index the header by the automata's ids: check them once,
    // so a bundle that skipped `check-data` fails here instead of panicking.
    set.check().map_err(|error| {
        crate::BedrockSchemaError::Data(format!(
            "compiled/{EMBEDDED_LANGUAGES}: {error}; rebuild with `cargo bedrock-data`"
        ))
    })?;
    Ok(EMBEDDED.get_or_init(|| set))
}

pub(crate) fn known_members(
) -> Result<salp_json::PointerAutomaton<'static>, crate::BedrockSchemaError> {
    pointers(&MEMBERS, KNOWN_MEMBERS)
}

/// Formatting needs just this small table from the core bundle, without
/// constructing a catalog or loading any schemas.
pub fn numeric_key_order() -> Result<salp_json::PointerAutomaton<'static>, crate::BedrockSchemaError>
{
    static ORDER: OnceLock<crate::schema_ir::Bytes> = OnceLock::new();
    pointers(&ORDER, NUMERIC_ORDER)
}

fn pointers(
    slot: &'static OnceLock<crate::schema_ir::Bytes>,
    name: &str,
) -> Result<salp_json::PointerAutomaton<'static>, crate::BedrockSchemaError> {
    let bytes = match slot.get() {
        Some(bytes) => bytes,
        None => {
            let data = salp_bedrock_data::BedrockDataHandle::current()?;
            let bytes = load_pointers(&data, name).map_err(crate::BedrockSchemaError::Data)?;
            slot.get_or_init(|| bytes)
        }
    };
    salp_json::PointerAutomaton::new(bytes).map_err(crate::BedrockSchemaError::Data)
}

/// A pointer automaton of `data`, checked once, as lookups trust it.
fn load_pointers(
    data: &salp_bedrock_data::BedrockData,
    name: &str,
) -> Result<crate::schema_ir::Bytes, String> {
    let bytes = data.compiled(name).map_err(|error| error.to_string())?;
    salp_json::PointerAutomaton::new(&bytes)
        .and_then(|automaton| automaton.check())
        .map_err(|error| format!("compiled/{name}: {error}; rebuild with `cargo bedrock-data`"))?;
    Ok(crate::schema_ir::Bytes::Data(bytes))
}

fn load_embedded(
    data: &salp_bedrock_data::BedrockData,
) -> Result<crate::catalog::EmbeddedLanguageSet, String> {
    let bytes = data
        .compiled(EMBEDDED_LANGUAGES)
        .map_err(|error| error.to_string())?;
    crate::catalog::EmbeddedLanguageSet::decode(crate::schema_ir::Bytes::Data(bytes)).map_err(
        |error| {
            format!("compiled/{EMBEDDED_LANGUAGES}: {error}; rebuild with `cargo bedrock-data`")
        },
    )
}

#[cfg(any(test, feature = "compile"))]
fn encode<T: Serialize>(value: &T) -> Vec<u8> {
    salp_bedrock_data::encode_artifact(VERSION, value)
}

/// Compile every artifact this crate reads from the process's Bedrock data,
/// which holds the checkout's sources, as `(bundle path, bytes)`.
///
/// The schemas are compiled to the IR (`x-salp-namespace` expanded first),
/// which replaces their JSON sources in the bundle: hosts never parse a
/// schema document.
#[cfg(any(test, feature = "compile"))]
pub fn compile() -> Result<Vec<(String, Vec<u8>)>, String> {
    crate::catalog::sources::try_json_sources()?;
    let definitions =
        crate::BedrockCatalog::prepare_definitions().map_err(|error| error.to_string())?;
    let order = salp_json::pointer_automaton::compile_pointers(&definitions.numeric_key_order);
    let definitions_bytes = encode(&definitions);
    let entries = definitions.schema_entries();
    let schemas = crate::catalog::sources::compile_ir(&entries)?;
    if SCHEMAS.get().is_none() {
        let chunks: std::collections::HashMap<String, std::sync::Arc<[u8]>> = schemas
            .iter()
            .map(|(path, bytes)| (path.clone(), bytes.as_slice().into()))
            .collect();
        let compiled = SchemaBundle::load(&chunks[bundle::INDEX].clone(), move |path| {
            chunks
                .get(path)
                .map(|bytes| crate::schema_ir::Bytes::Owned(bytes.clone()))
                .ok_or_else(|| format!("{path} was not compiled"))
        })?;
        let _ = SCHEMAS.set(compiled.for_process());
    }
    let catalog = crate::BedrockCatalog::seed_prepared_definitions(definitions)
        .map_err(|error| error.to_string())?;
    let inventory = crate::catalog::sources::compile_inventory();
    let inventory_bytes = encode(&inventory);
    INVENTORY.seed(inventory);
    let embedded_bytes = catalog.compile_embedded_languages()?;
    let _ = EMBEDDED.set(Arc::new(crate::catalog::EmbeddedLanguageSet::decode(
        crate::schema_ir::Bytes::Owned(embedded_bytes.as_slice().into()),
    )?));
    let members_bytes = catalog.compile_known_members()?;
    let mut schemas = schemas;
    for (chunk, menus) in catalog.compile_menus()? {
        let path = bundle::chunk_path(&chunk);
        let found = schemas.iter_mut().find(|(known, _)| *known == path);
        let (_, bytes) = found.ok_or_else(|| format!("{path} was not compiled"))?;
        bytes.extend(menus);
    }
    let mut artifacts: Vec<(String, Vec<u8>)> = schemas
        .into_iter()
        .map(|(path, bytes)| (salp_bedrock_data::compiled_path(&path), bytes))
        .collect();
    artifacts.push((
        salp_bedrock_data::compiled_path(SCHEMA_INVENTORY),
        inventory_bytes,
    ));
    artifacts.push((
        salp_bedrock_data::compiled_path(EMBEDDED_LANGUAGES),
        embedded_bytes,
    ));
    artifacts.push((
        salp_bedrock_data::compiled_path(KNOWN_MEMBERS),
        members_bytes,
    ));
    artifacts.push((
        salp_bedrock_data::compiled_path(FILE_DEFINITIONS),
        definitions_bytes,
    ));
    artifacts.push((salp_bedrock_data::compiled_path(NUMERIC_ORDER), order));
    Ok(artifacts)
}

/// Source prefixes the compiled artifacts replace in the bundle. The IR holds
/// each reference's check, as the table of names decided it.
pub const REPLACED_SOURCES: &[&str] = &["schema/", "referenceKinds.json"];

/// Every name `referenceKinds.json` declares that nothing collects, as an
/// error each; `collects` tells whether a lightning rule does.
#[cfg(any(test, feature = "compile"))]
pub fn check_collected_names(collects: impl Fn(&str, &str) -> bool) -> Result<(), String> {
    crate::catalog::sources::check_collected_names(collects)
}

/// IR chunks at least this large get a bundle section of their own; the
/// smaller ones share one, as a frame each would cost more than it saves.
const OWN_SECTION_BYTES: usize = 40 * 1024;

/// The bundle section of an artifact of this crate, by its path and size.
/// The IR's index, common and standalone chunks and each large definition
/// chunk get their own, the small definition chunks share `ir/kinds`, and
/// the other schema artifacts and the embedded-language automata share
/// `schema`; the file definitions stay in the core section, which every host
/// reads.
pub fn section(path: &str, len: usize) -> Option<String> {
    let path = path.strip_prefix("compiled/")?;
    let ir = path
        .strip_prefix("schema/ir/")
        .and_then(|chunk| chunk.strip_suffix(".bin"));
    match ir {
        Some(chunk)
            if ["common", "standalone", "index"].contains(&chunk) || len >= OWN_SECTION_BYTES =>
        {
            Some(format!("ir/{chunk}"))
        }
        Some(_) => Some("ir/kinds".to_owned()),
        // The embedded-language automata are read with the schemas.
        None if path.starts_with("schema/") || path == EMBEDDED_LANGUAGES => {
            Some("schema".to_owned())
        }
        None => None,
    }
}

/// Decode and validate every artifact this crate reads: the bundle
/// compiler's check of what it wrote, and `salp check-data`'s before a
/// bundle is installed.
pub fn check(data: &salp_bedrock_data::BedrockData) -> Result<(), String> {
    decode::<crate::catalog::PreparedDefinitions>(data, FILE_DEFINITIONS)?;
    decode::<SchemaInventory>(data, SCHEMA_INVENTORY)?;
    Arc::new(load_embedded(data)?).check()?;
    load_pointers(data, KNOWN_MEMBERS)?;
    load_pointers(data, NUMERIC_ORDER)?;
    // Every chunk is read now, from this data, which need not outlive it.
    let chunks: std::collections::HashMap<String, salp_bedrock_data::DataBytes> = data
        .paths("compiled/schema/ir/")
        .map(|path| Ok((path["compiled/".len()..].to_owned(), data.bytes(path)?)))
        .collect::<Result<_, salp_bedrock_data::BedrockDataError>>()
        .map_err(|error| error.to_string())?;
    load_schemas(data, move |path| {
        chunks.get(path).cloned().ok_or_else(|| {
            salp_bedrock_data::BedrockDataError::Data(format!(
                "the Bedrock bundle has no compiled {path}"
            ))
        })
    })?
    .check()?;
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
