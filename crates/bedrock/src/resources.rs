//! Domain-owned compiled lightning declarations over immutable release resources.
use crate::BedrockSchemaError;
use salp_bedrock_data::{BedrockData, BedrockDataHandle};
use std::{
    collections::BTreeMap,
    sync::{Arc, OnceLock},
};

type Lightning = BTreeMap<String, Arc<crate::lightning_cache::CompiledLightningInstructions>>;

/// The lightning rules `cargo bedrock-data` compiled into a bundle, decoded
/// on first use. The bundle compiler validated the declarations; decoding
/// checks what the walks trust.
#[derive(Debug)]
pub struct LightningResources {
    data: Arc<BedrockData>,
    lightning: OnceLock<Result<Lightning, String>>,
}
impl LightningResources {
    pub fn new(data: Arc<BedrockData>) -> Self {
        Self {
            data,
            lightning: OnceLock::new(),
        }
    }

    fn lightning(&self) -> Result<&Lightning, BedrockSchemaError> {
        self.lightning
            .get_or_init(|| {
                let bytes = self
                    .data
                    .compiled(crate::compiled::LIGHTNING)
                    .map_err(|error| error.to_string())?;
                crate::lightning_cache::decode_lightning(&bytes).map_err(|error| {
                    format!(
                        "compiled/{}: {error}; rebuild with `cargo bedrock-data`",
                        crate::compiled::LIGHTNING
                    )
                })
            })
            .as_ref()
            .map_err(|error| BedrockSchemaError::Data(error.clone()))
    }

    /// The compiled instructions of `lightningCache/<name>`.
    ///
    /// A file the bundle has no rules for yields `Ok(None)`. A bundle whose
    /// rules do not decode is `Err`, on every call; do not treat it as a
    /// missing cache.
    pub(crate) fn load_lightning_instructions(
        &self,
        name: &str,
    ) -> Result<
        Option<Arc<crate::lightning_cache::CompiledLightningInstructions>>,
        BedrockSchemaError,
    > {
        let name = name.strip_prefix("bedrock/lightningCache/").unwrap_or(name);
        Ok(self.lightning()?.get(name).cloned())
    }

    /// Decode every file's rules and check the script command declaration
    /// that whole-file command rules read.
    ///
    /// Used by packaging / upgrade validation.
    pub fn validate_lightning_caches(&self) -> Result<(), BedrockSchemaError> {
        crate::script_query::ScriptCommandEmbedding::parse(
            &self.data.text("bedrock/fileDefinition/script.json")?,
        )
        .map_err(BedrockSchemaError::Data)?;
        self.lightning().map(|_| ())
    }
}

/// The installed data's lightning declarations. Built once; every file's
/// facts read them, so later calls take no lock. Failed loads stay retryable.
pub(crate) fn bundled_lightning_resources(
) -> Result<&'static LightningResources, BedrockSchemaError> {
    static RESOURCES: OnceLock<LightningResources> = OnceLock::new();
    if let Some(resources) = RESOURCES.get() {
        return Ok(resources);
    }
    let data = BedrockDataHandle::current()?.arc();
    Ok(RESOURCES.get_or_init(|| LightningResources::new(data)))
}

/// Validate release bytes and decode every lightning rule before installation.
pub fn validate_bedrock_bundle(bytes: Arc<[u8]>, version: &str) -> Result<(), BedrockSchemaError> {
    let data = BedrockData::from_versioned_bundle(bytes, version)?;
    LightningResources::new(Arc::new(data)).validate_lightning_caches()
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::BTreeMap;
    fn source() -> LightningResources {
        LightningResources::new(Arc::new(salp_bedrock_data::checkout::bundle().unwrap()))
    }
    /// The checkout's bundle, with `extra` added or replaced, encoded.
    fn bundle(extra: Option<(&str, &[u8])>) -> Arc<[u8]> {
        let mut files: BTreeMap<String, Vec<u8>> = source()
            .data
            .files("")
            .unwrap()
            .into_iter()
            .map(|file| {
                let path = file.path().to_string_lossy().into_owned();
                (path, file.contents().to_vec())
            })
            .collect();
        if let Some((name, content)) = extra {
            files.insert(name.into(), content.to_vec());
        }
        BedrockData::from_sources(files)
            .unwrap()
            .encode(env!("CARGO_PKG_VERSION"))
            .into()
    }

    #[test]
    fn bundles_with_undecodable_rules_fail_validation_and_every_load() {
        let valid = bundle(None);
        validate_bedrock_bundle(Arc::clone(&valid), env!("CARGO_PKG_VERSION")).unwrap();
        let path = salp_bedrock_data::compiled_path(crate::compiled::LIGHTNING);
        let compiled = source().data.bytes(&path).unwrap().to_vec();
        let mut truncated = compiled.clone();
        truncated.truncate(compiled.len() - 4);
        for corrupt in [b"SLC1\x09\0\0\0{}".to_vec(), b"nope".to_vec(), truncated] {
            let encoded = bundle(Some((&path, &corrupt)));
            let packaging =
                validate_bedrock_bundle(Arc::clone(&encoded), env!("CARGO_PKG_VERSION"))
                    .unwrap_err()
                    .to_string();
            assert!(packaging.contains("lightning"), "{packaging}");
            let data =
                LightningResources::new(Arc::new(BedrockData::from_bundle(encoded).unwrap()));
            for _ in 0..2 {
                let error = data
                    .load_lightning_instructions("function.json")
                    .unwrap_err()
                    .to_string();
                assert_eq!(error, packaging, "loads and packaging report alike");
            }
        }
    }

    #[test]
    fn lightning_rules_decode_once_and_are_shared() {
        let data = source();
        let first = data
            .load_lightning_instructions("function.json")
            .unwrap()
            .unwrap();
        let second = data
            .load_lightning_instructions("bedrock/lightningCache/function.json")
            .unwrap()
            .unwrap();
        assert!(Arc::ptr_eq(&first, &second));
        assert!(data
            .load_lightning_instructions("entity.json")
            .unwrap()
            .is_some());
        assert!(data
            .load_lightning_instructions("missing.json")
            .unwrap()
            .is_none());
    }

    #[test]
    fn packaged_lightning_rules_decode() {
        source().validate_lightning_caches().unwrap();
    }

    #[cfg(not(target_arch = "wasm32"))]
    #[test]
    fn concurrent_lightning_access_shares_one_decode() {
        let data = Arc::new(source());
        let threads: Vec<_> = (0..8)
            .map(|_| {
                let data = Arc::clone(&data);
                std::thread::spawn(move || {
                    data.load_lightning_instructions("entity.json")
                        .expect("result")
                })
            })
            .collect();
        let results: Vec<_> = threads
            .into_iter()
            .map(|t| t.join().unwrap().expect("compiled"))
            .collect();
        assert!(results.iter().all(|r| Arc::ptr_eq(r, &results[0])));
    }
}
