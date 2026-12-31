//! Compiled guests in the user cache shared by the CLI, language server and
//! desktop app, so each extension version is compiled once per machine.

#[cfg(not(target_arch = "wasm32"))]
use sha2::{Digest, Sha256};

/// Compiled extension modules.
pub struct CompiledModules {
    #[cfg(not(target_arch = "wasm32"))]
    store: salp_host::CacheStore,
}

#[cfg(not(target_arch = "wasm32"))]
const ENTRY_LIMIT: usize = 64 * 1024 * 1024;

impl CompiledModules {
    /// The `extensions` area of the device cache.
    pub fn user() -> Self {
        Self {
            #[cfg(not(target_arch = "wasm32"))]
            store: salp_host::CacheStore::new(
                salp_protocol::StorageArea::Extensions.path(),
                ENTRY_LIMIT,
            ),
        }
    }

    /// A cache under `root`, for tests.
    #[cfg(not(target_arch = "wasm32"))]
    pub fn at(root: impl Into<std::path::PathBuf>) -> Self {
        Self {
            store: salp_host::CacheStore::new(
                salp_protocol::StorageArea::Extensions.path(),
                ENTRY_LIMIT,
            )
            .with_native_root(root),
        }
    }
}

#[cfg(not(target_arch = "wasm32"))]
impl CompiledModules {
    pub(crate) async fn load(
        &self,
        bytes: &[u8],
        compiling: impl FnOnce() + Send,
    ) -> Result<wasmtime::Module, crate::ExtensionError> {
        use std::fmt::Write;
        let mut key = String::with_capacity(64);
        for byte in Sha256::digest(bytes) {
            write!(key, "{byte:02x}").expect("writing to a string");
        }
        // One partition per engine build: modules compiled by an older Salp
        // stay together, so Settings › Storage can remove them as one entry.
        let store = self
            .store
            .partition(&format!("engine_{:016x}", crate::native::compatibility()))
            .map_err(crate::ExtensionError::Failed)?;
        // A missing, unreadable, damaged or stale entry only costs a compile.
        if let Ok(Some(entry)) = store.read(&key).await {
            if let Some(module) = intact(&entry).and_then(crate::native::deserialize) {
                return Ok(module);
            }
        }
        compiling();
        // Compiling takes tens of milliseconds or more: keep it off the
        // async workers when a runtime has a blocking pool.
        let module = match tokio::runtime::Handle::try_current() {
            Ok(runtime) => {
                let bytes = bytes.to_vec();
                runtime
                    .spawn_blocking(move || crate::native::compile(&bytes))
                    .await
                    .map_err(|error| crate::ExtensionError::Failed(error.to_string()))??
            }
            Err(_) => crate::native::compile(bytes)?,
        };
        if let Ok(artifact) = module.serialize() {
            let entry = [&Sha256::digest(&artifact)[..], &artifact].concat();
            let _ = store.write(&key, &entry).await;
        }
        Ok(module)
    }
}

/// The machine code in a cache entry, unless it differs from what was written:
/// the checksum in front no longer fits.
#[cfg(not(target_arch = "wasm32"))]
fn intact(entry: &[u8]) -> Option<&[u8]> {
    let (checksum, artifact) = entry.split_first_chunk::<32>()?;
    (Sha256::digest(artifact)[..] == checksum[..]).then_some(artifact)
}
