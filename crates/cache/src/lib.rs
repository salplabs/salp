//! Shared primitives for Salp's persistent, optimisation-only caches.
//!
//! Domain crates own their serialized payloads. This crate owns the mechanics:
//! stable fingerprints, version/key envelopes, and tolerant reads through the
//! project filesystem.

use std::collections::BTreeMap;
use std::sync::atomic::{AtomicU64, Ordering};

use camino::{Utf8Path, Utf8PathBuf};
use salp_fs::{FileVersion, FsError, FsMetadata, ProjectFs};
use salp_fs::{PathKey, PathMapExt};
use serde::{de::DeserializeOwned, Deserialize, Serialize};
use thiserror::Error;

mod keys;
pub mod ownership;
pub mod workspace_snapshot;
pub use keys::{PersistKey, DB_CACHE_FORMAT_VERSION, DB_CACHE_ROOT, LINT_MEMO_NAME};
pub use workspace_snapshot::{
    SnapshotDiff, SnapshotFileDiagnostics, SnapshotFileStamp, WorkspaceStartupSnapshot,
    LSP_SNAPSHOT_NAME,
};

/// Persistent cache I/O and serialization failures.
#[derive(Debug, Error)]
pub enum CacheError {
    #[error("cache serialization failed: {0}")]
    Serialize(#[from] serde_json::Error),
    #[error("cache filesystem error: {0}")]
    Fs(#[from] FsError),
}

/// Stable root shared by every Salp command and frontend cache.
pub const PROJECT_CACHE_ROOT: &str = salp_fs::layout::CACHE_DIR;
/// Bump when the on-disk cache layout or serialized records change. Each
/// namespace validates this version independently and cold-starts on mismatch.
pub const CACHE_FORMAT_VERSION: u8 = 7;
/// Another release can find other problems and write other files for the same
/// project, so versioned results end with the Salp version that made them.
const SALP_VERSION: &str = env!("CARGO_PKG_VERSION");
static NEXT_TEMP_FILE: AtomicU64 = AtomicU64::new(1);

/// Stable per-file state shared by retained project sessions and command
/// caches. The fingerprint is the canonical identity; length lets filesystem
/// adapters reject unchanged candidates before hashing when they can provide
/// metadata cheaply. The times are `None` for states built from in-memory
/// sources (editor overlays, `MemFs`) that have no filesystem timestamp.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct ProjectFileState {
    pub length: u64,
    pub fingerprint: String,
    #[serde(default)]
    pub modified_ns: Option<u128>,
    /// [`FsMetadata::version`] as the contents were read. Build sessions
    /// don't read a file again while this and its length still match.
    #[serde(default)]
    pub version: Option<FileVersion>,
}

impl ProjectFileState {
    /// Take over the times of the file the contents were read from.
    pub fn set_times(&mut self, file: Option<&FsMetadata>) {
        self.modified_ns = file.and_then(|file| file.modified_ns);
        self.version = file.and_then(FsMetadata::version);
    }
}

/// Shared inventory container for frontends that need to compare disk and
/// editor-overlay state without rebuilding their whole project index.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct ProjectInventory {
    files: BTreeMap<PathKey, ProjectFileState>,
}

impl ProjectInventory {
    pub fn new(files: BTreeMap<PathKey, ProjectFileState>) -> Self {
        Self { files }
    }

    pub fn get(&self, path: &Utf8Path) -> Option<&ProjectFileState> {
        self.files.get_path(path)
    }

    pub fn insert(&mut self, path: Utf8PathBuf, state: ProjectFileState) {
        self.files.insert(PathKey::from(path), state);
    }

    pub fn remove(&mut self, path: &Utf8Path) -> Option<ProjectFileState> {
        self.files.remove_path(path)
    }

    pub fn iter(&self) -> impl Iterator<Item = (&Utf8PathBuf, &ProjectFileState)> {
        self.files.iter().map(|(path, state)| (&**path, state))
    }

    pub fn as_map(&self) -> &BTreeMap<PathKey, ProjectFileState> {
        &self.files
    }

    pub fn replace(&mut self, files: BTreeMap<PathKey, ProjectFileState>) {
        self.files = files;
    }
}

#[derive(Debug, Clone)]
pub struct CacheStore {
    root: Utf8PathBuf,
}

impl CacheStore {
    pub fn new(root: impl Into<Utf8PathBuf>) -> Self {
        Self { root: root.into() }
    }

    /// Construct a store rooted at the project-wide Salp cache directory.
    pub fn project() -> Self {
        Self::new(PROJECT_CACHE_ROOT)
    }

    /// Create a child namespace without allowing callers to reimplement the
    /// project cache layout with ad-hoc path strings.
    pub fn namespace(&self, name: &str) -> Self {
        Self {
            root: self.root.join(name),
        }
    }

    pub fn root(&self) -> &Utf8Path {
        &self.root
    }

    pub fn path(&self, name: &str) -> Utf8PathBuf {
        salp_fs::project_path(self.root.join(name))
    }

    pub async fn load<T: DeserializeOwned>(&self, fs: &dyn ProjectFs, name: &str) -> Option<T> {
        let bytes = fs.read(&self.path(name)).await.ok()?;
        serde_json::from_slice(&bytes).ok()
    }

    pub async fn load_versioned<T: DeserializeOwned>(
        &self,
        fs: &dyn ProjectFs,
        name: &str,
        version: u8,
        key: &str,
    ) -> Option<T> {
        let envelope: CacheEnvelope<T> = self.load(fs, name).await?;
        (envelope.salp == SALP_VERSION && envelope.version == version && envelope.key == key)
            .then_some(envelope.value)
    }

    pub async fn save<T: Serialize>(
        &self,
        fs: &dyn ProjectFs,
        name: &str,
        value: &T,
    ) -> Result<(), CacheError> {
        let bytes = serde_json::to_vec(value)?;
        self.write_atomic(fs, name, &bytes).await?;
        Ok(())
    }

    /// Persist a version/key envelope through the same atomic writer used by
    /// every cache namespace. A mismatched envelope is ignored by
    /// [`Self::load_versioned`] rather than deserialized by each caller. So is
    /// one from another Salp version: save only what can be computed again.
    pub async fn save_versioned<T: Serialize>(
        &self,
        fs: &dyn ProjectFs,
        name: &str,
        version: u8,
        key: &str,
        value: &T,
    ) -> Result<(), CacheError> {
        let envelope = CacheEnvelope::new(version, key, value);
        let bytes = serde_json::to_vec(&envelope)?;
        self.write_atomic(fs, name, &bytes)
            .await
            .map_err(CacheError::from)
    }

    /// Persist raw binary cache bytes atomically.
    pub async fn save_binary(
        &self,
        fs: &dyn ProjectFs,
        name: &str,
        bytes: &[u8],
    ) -> Result<(), CacheError> {
        self.write_atomic(fs, name, bytes)
            .await
            .map_err(CacheError::from)
    }

    async fn write_atomic(
        &self,
        fs: &dyn ProjectFs,
        name: &str,
        bytes: &[u8],
    ) -> Result<(), salp_fs::FsError> {
        let destination = self.path(name);
        let sequence = NEXT_TEMP_FILE.fetch_add(1, Ordering::Relaxed);
        // Another process may save the same name at the same time.
        #[cfg(target_family = "wasm")]
        let process = 0;
        #[cfg(not(target_family = "wasm"))]
        let process = std::process::id();
        let temporary = self.root.join(format!(".{name}.{process}.{sequence}.tmp"));
        fs.write(&temporary, bytes).await?;
        match fs.rename(&temporary, &destination).await {
            Ok(()) => Ok(()),
            Err(FsError::Unsupported { .. })
            | Err(FsError::Io {
                kind: std::io::ErrorKind::Unsupported,
                ..
            }) => {
                let result = fs.write(&destination, bytes).await;
                let _ = fs.remove_file(&temporary).await;
                result
            }
            Err(error) => {
                let _ = fs.remove_file(&temporary).await;
                Err(error)
            }
        }
    }
}

/// Shared namespace registry for all Salp cache consumers.
#[derive(Debug, Clone)]
pub struct CacheCatalog {
    root: CacheStore,
}

impl CacheCatalog {
    pub fn project() -> Self {
        Self {
            root: CacheStore::project(),
        }
    }

    pub fn namespace(&self, name: &str) -> CacheStore {
        self.root.namespace(name)
    }

    pub fn build(&self) -> CacheStore {
        self.namespace(salp_fs::layout::OWNERSHIP_CACHE)
    }

    pub fn root(&self) -> &Utf8Path {
        self.root.root()
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CacheEnvelope<T> {
    /// The Salp version that wrote the value.
    pub salp: String,
    pub version: u8,
    pub key: String,
    pub value: T,
}

impl<T> CacheEnvelope<T> {
    pub fn new(version: u8, key: impl Into<String>, value: T) -> Self {
        Self {
            salp: SALP_VERSION.to_owned(),
            version,
            key: key.into(),
            value,
        }
    }
}

/// Content fingerprint of `parts`, each prefixed by its length so boundaries
/// can't shift. XXH3-128: these detect changes between builds and never
/// guard against an adversary, and it runs about ten times faster than
/// SHA-256 over large assets.
pub fn fingerprint(parts: impl IntoIterator<Item = impl AsRef<[u8]>>) -> String {
    let mut fingerprint = Fingerprint::default();
    for part in parts {
        fingerprint.bytes(part.as_ref());
    }
    fingerprint.finish()
}

/// Streaming version of [`fingerprint`]. A revision is one part regardless
/// of how many fragments the editor used to represent it.
#[derive(Default)]
pub struct Fingerprint(xxhash_rust::xxh3::Xxh3);

impl Fingerprint {
    pub fn bytes(&mut self, part: &[u8]) {
        self.0.update(&(part.len() as u64).to_le_bytes());
        self.0.update(part);
    }

    pub fn revision(&mut self, text: &salp_revision::Revision) {
        self.0.update(&(text.len() as u64).to_le_bytes());
        text.for_each_chunk(|chunk| self.0.update(chunk.as_bytes()));
    }

    pub fn finish(self) -> String {
        digest_hex(self.0.digest128().to_be_bytes())
    }
}

pub fn hash_revision(text: &salp_revision::Revision) -> String {
    let mut fingerprint = Fingerprint::default();
    fingerprint.revision(text);
    fingerprint.finish()
}

/// [`fingerprint`] of one part.
pub fn hash(bytes: &[u8]) -> String {
    fingerprint([bytes])
}

/// [`hash`] as a number.
pub fn hash128(bytes: &[u8]) -> u128 {
    let mut fingerprint = Fingerprint::default();
    fingerprint.bytes(bytes);
    fingerprint.0.digest128()
}

/// The number a [`hash`] writes.
pub fn parse_hash(hash: &str) -> Option<u128> {
    (hash.len() == 32)
        .then(|| u128::from_str_radix(hash, 16).ok())
        .flatten()
}

/// Format digest bytes as lowercase hexadecimal without changing their hash identity.
pub fn digest_hex(digest: impl AsRef<[u8]>) -> String {
    let bytes = digest.as_ref();
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(bytes.len() * 2);
    for byte in bytes {
        out.push(HEX[(byte >> 4) as usize] as char);
        out.push(HEX[(byte & 0x0f) as usize] as char);
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn one_revision_hashes_as_one_part_across_edits() {
        let original = salp_revision::Revision::editable("雪😀\r\n".repeat(9000));
        let split = original.replace(3..7, "こんにちは").unwrap();
        let mut hasher = Fingerprint::default();
        hasher.bytes(b"before");
        hasher.revision(&split);
        hasher.bytes(b"after");
        let text = original.replacen('😀', "こんにちは", 1);
        assert_eq!(hasher.finish(), fingerprint(["before", &text, "after"]));
        assert_eq!(hash_revision(&split), hash(text.as_bytes()));
        assert!(split.contiguous().is_none());
    }

    struct RenameFs {
        inner: salp_fs::MemFs,
        failure: Option<std::io::ErrorKind>,
    }

    impl ProjectFs for RenameFs {
        salp_fs::delegate_project_fs!(inner; read, write, remove_file, create_dir_all, remove_dir_all, exists, is_dir, read_dir);

        fn rename<'a>(
            &'a self,
            from: &'a Utf8Path,
            _to: &'a Utf8Path,
        ) -> salp_fs::FsFuture<'a, ()> {
            Box::pin(async move {
                match self.failure {
                    Some(kind) => Err(FsError::from_io(
                        from.to_owned(),
                        "rename",
                        std::io::Error::new(kind, "unsupported appears in this detail"),
                    )),
                    None => Err(FsError::Unsupported {
                        operation: "atomic rename",
                    }),
                }
            })
        }
    }

    #[tokio::test]
    async fn atomic_write_falls_back_only_for_unsupported_operations() {
        for failure in [
            None,
            Some(std::io::ErrorKind::Unsupported),
            Some(std::io::ErrorKind::PermissionDenied),
        ] {
            let fs = RenameFs {
                inner: salp_fs::MemFs::with_files([("cache/state.json", b"old".as_slice())]),
                failure,
            };
            let store = CacheStore::new("cache");
            let result = store.save(&fs, "state.json", &42).await;
            if failure == Some(std::io::ErrorKind::PermissionDenied) {
                let error = result.unwrap_err();
                assert!(std::error::Error::source(&error).unwrap().is::<FsError>());
                let CacheError::Fs(FsError::PermissionDenied { path, .. }) = error else {
                    panic!("{error}");
                };
                // Processes that save at the same time use different files.
                let process = std::process::id().to_string();
                assert_eq!(path.as_str().split('.').nth(3), Some(&*process), "{path}");
                assert_eq!(
                    fs.read(Utf8Path::new("cache/state.json")).await.unwrap(),
                    b"old"
                );
            } else {
                result.unwrap();
                assert_eq!(
                    fs.read(Utf8Path::new("cache/state.json")).await.unwrap(),
                    b"42"
                );
            }
            let entries = fs.read_dir(store.root()).await.unwrap();
            assert_eq!(entries.len(), 1, "temporary file must be cleaned up");
            assert_eq!(entries[0].name, "state.json");
        }
    }

    #[tokio::test]
    async fn serialization_errors_keep_their_source_without_writing() {
        let fs = salp_fs::MemFs::new();
        let store = CacheStore::new("cache");
        let invalid = BTreeMap::from([((1, 2), "not a JSON object key")]);
        let error = store.save(&fs, "state.json", &invalid).await.unwrap_err();
        assert!(std::error::Error::source(&error)
            .unwrap()
            .is::<serde_json::Error>());
        assert!(matches!(error, CacheError::Serialize(_)));
        assert!(!fs.exists(store.root()).await.unwrap());
    }

    #[test]
    fn a_hash_is_the_same_as_text_and_as_a_number() {
        for bytes in [b"".as_slice(), b"text"] {
            assert_eq!(parse_hash(&hash(bytes)), Some(hash128(bytes)));
        }
        assert_eq!(parse_hash("12"), None);
    }

    #[test]
    fn project_cache_namespaces_share_one_root() {
        let catalog = CacheCatalog::project();
        assert_eq!(catalog.root(), Utf8Path::new("salp/.local/cache"));
        assert_eq!(
            catalog.build().path("release.json"),
            Utf8PathBuf::from("salp/.local/cache/build/release.json")
        );
        assert_eq!(CACHE_FORMAT_VERSION, 7);
    }

    #[tokio::test]
    async fn versioned_payloads_ignore_old_or_wrong_keys() {
        let fs = salp_fs::MemFs::new();
        let store = CacheStore::new(DB_CACHE_ROOT);
        store
            .save_versioned(
                &fs,
                "state.json",
                2,
                "current",
                &serde_json::json!({"ok": true}),
            )
            .await
            .unwrap();
        let current: Option<serde_json::Value> =
            store.load_versioned(&fs, "state.json", 2, "current").await;
        assert_eq!(current.unwrap()["ok"], true);
        let old: Option<serde_json::Value> =
            store.load_versioned(&fs, "state.json", 1, "current").await;
        assert!(old.is_none());
        let wrong_key: Option<serde_json::Value> =
            store.load_versioned(&fs, "state.json", 2, "other").await;
        assert!(wrong_key.is_none());

        let mut upgraded = CacheEnvelope::new(2, "current", true);
        upgraded.salp = "0.0.0-other".to_owned();
        store.save(&fs, "state.json", &upgraded).await.unwrap();
        let other_salp: Option<bool> = store.load_versioned(&fs, "state.json", 2, "current").await;
        assert!(other_salp.is_none());
    }
}
