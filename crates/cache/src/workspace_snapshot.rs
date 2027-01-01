//! Compact binary startup snapshot for persisting file stamps and settled
//! LSP workspace diagnostics across restarts (`salp/.local/cache/db/lsp_snapshot.bin`).
//!
//! Stamps provide a cheap first check. Only a matching fingerprint of the
//! files the index actually captured can suppress fresh diagnostics.

use std::collections::BTreeMap;

use camino::Utf8Path;
use salp_fs::{FileVersion, ProjectFs};

use crate::{CacheError, CacheStore};

const MAGIC: &[u8; 8] = b"SALPSNP1";
pub(crate) const WORKSPACE_SNAPSHOT_VERSION: u32 = 5;
pub const LSP_SNAPSHOT_NAME: &str = "lsp_snapshot.bin";
/// Upper bound on persisted snapshot payload size to bound decode allocations.
const MAX_SNAPSHOT_BYTES: usize = 32 * 1024 * 1024;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SnapshotFileStamp {
    pub path: String,
    pub length: u64,
    /// [`salp_fs::FsMetadata::version`].
    pub version: Option<FileVersion>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SnapshotFileDiagnostics {
    pub path: String,
    pub uri: String,
    /// Pre-encoded JSON-RPC `textDocument/publishDiagnostics` wire payload.
    pub payload: Vec<u8>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WorkspaceStartupSnapshot {
    pub version: u32,
    pub key: String,
    pub inputs: String,
    pub files: Vec<SnapshotFileStamp>,
    pub diagnostics: Vec<SnapshotFileDiagnostics>,
}

#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct SnapshotDiff {
    pub unchanged: Vec<String>,
    pub dirty: Vec<String>,
    pub removed: Vec<String>,
}

impl SnapshotDiff {
    /// True when every file in the workspace matches the persisted snapshot.
    pub fn is_fresh(&self) -> bool {
        self.dirty.is_empty() && self.removed.is_empty()
    }
}

impl WorkspaceStartupSnapshot {
    pub fn new(
        key: impl Into<String>,
        inputs: String,
        mut files: Vec<SnapshotFileStamp>,
        mut diagnostics: Vec<SnapshotFileDiagnostics>,
    ) -> Self {
        files.sort_by(|a, b| a.path.cmp(&b.path));
        diagnostics.sort_by(|a, b| a.path.cmp(&b.path));
        Self {
            version: WORKSPACE_SNAPSHOT_VERSION,
            key: key.into(),
            inputs,
            files,
            diagnostics,
        }
    }

    /// Fingerprint paths and captured content in a stable order, without
    /// reopening files or relying on modification times.
    pub fn fingerprint_inputs<'a>(files: impl Iterator<Item = (&'a str, &'a [u8])>) -> String {
        let mut files: Vec<_> = files.collect();
        files.sort_unstable_by_key(|(path, _)| *path);
        crate::fingerprint(
            files
                .into_iter()
                .flat_map(|(path, bytes)| [path.as_bytes(), bytes]),
        )
    }

    /// Compare persisted file stamps against current disk/FSA stamps.
    pub fn diff_stamps(&self, current: &[SnapshotFileStamp]) -> SnapshotDiff {
        let mut by_path: BTreeMap<&str, &SnapshotFileStamp> = BTreeMap::new();
        for entry in &self.files {
            by_path.insert(entry.path.as_str(), entry);
        }
        let mut diff = SnapshotDiff::default();
        for stamp in current {
            match by_path.remove(stamp.path.as_str()) {
                Some(prev)
                    if prev.length == stamp.length
                        && prev.version.is_some()
                        && prev.version == stamp.version =>
                {
                    diff.unchanged.push(stamp.path.clone());
                }
                _ => diff.dirty.push(stamp.path.clone()),
            }
        }
        for path in by_path.into_keys() {
            diff.removed.push(path.to_owned());
        }
        diff.unchanged.sort();
        diff.dirty.sort();
        diff.removed.sort();
        diff
    }

    pub fn encode(&self) -> Vec<u8> {
        let mut out = Vec::with_capacity(64 + self.files.len() * 48 + self.diagnostics.len() * 128);
        out.extend_from_slice(MAGIC);
        out.extend_from_slice(&self.version.to_le_bytes());
        write_bytes(&mut out, self.key.as_bytes());
        write_bytes(&mut out, self.inputs.as_bytes());
        out.extend_from_slice(&(self.files.len() as u32).to_le_bytes());
        for file in &self.files {
            write_bytes(&mut out, file.path.as_bytes());
            out.extend_from_slice(&file.length.to_le_bytes());
            match file.version {
                Some(version) => {
                    out.push(1);
                    out.extend_from_slice(&version.0.to_le_bytes());
                }
                None => out.push(0),
            }
        }
        out.extend_from_slice(&(self.diagnostics.len() as u32).to_le_bytes());
        for diag in &self.diagnostics {
            write_bytes(&mut out, diag.path.as_bytes());
            write_bytes(&mut out, diag.uri.as_bytes());
            write_bytes(&mut out, &diag.payload);
        }
        out
    }

    pub fn decode(bytes: &[u8], expected_key: &str) -> Option<Self> {
        if bytes.len() > MAX_SNAPSHOT_BYTES {
            return None;
        }
        let mut cursor = Cursor(bytes);
        if cursor.take(8)? != MAGIC {
            return None;
        }
        let version = cursor.read_u32()?;
        if version != WORKSPACE_SNAPSHOT_VERSION {
            return None;
        }
        let key = cursor.read_string()?;
        if key != expected_key {
            return None;
        }
        let inputs = cursor.read_string()?;
        let file_count = cursor.read_u32()? as usize;
        let mut files = Vec::with_capacity(file_count.min(65_536));
        for _ in 0..file_count {
            let path = cursor.read_string()?;
            let length = cursor.read_u64()?;
            let known = cursor.read_u8()?;
            let version = match known {
                0 => None,
                1 => Some(FileVersion(cursor.read_u128()?)),
                _ => return None,
            };
            files.push(SnapshotFileStamp {
                path,
                length,
                version,
            });
        }
        let diag_count = cursor.read_u32()? as usize;
        let mut diagnostics = Vec::with_capacity(diag_count.min(65_536));
        for _ in 0..diag_count {
            let path = cursor.read_string()?;
            let uri = cursor.read_string()?;
            let payload = cursor.read_bytes()?.to_vec();
            diagnostics.push(SnapshotFileDiagnostics { path, uri, payload });
        }
        if !cursor.0.is_empty() {
            return None;
        }
        Some(Self {
            version,
            key,
            inputs,
            files,
            diagnostics,
        })
    }

    pub async fn load_from(
        store: &CacheStore,
        fs: &dyn ProjectFs,
        expected_key: &str,
    ) -> Option<Self> {
        let bytes = fs.read(&store.path(LSP_SNAPSHOT_NAME)).await.ok()?;
        Self::decode(&bytes, expected_key)
    }

    pub async fn save_to(&self, store: &CacheStore, fs: &dyn ProjectFs) -> Result<(), CacheError> {
        let bytes = self.encode();
        store.save_binary(fs, LSP_SNAPSHOT_NAME, &bytes).await
    }

    /// Collect current file stamps via `ProjectFs::metadata_batch`.
    pub async fn collect_stamps(
        fs: &dyn ProjectFs,
        paths: &[camino::Utf8PathBuf],
    ) -> Option<Vec<SnapshotFileStamp>> {
        let metadata = fs.metadata_batch(paths).await.ok()?;
        Some(
            paths
                .iter()
                .zip(metadata)
                .filter_map(|(path, meta)| {
                    let meta = meta?;
                    Some(SnapshotFileStamp {
                        path: path.as_str().to_owned(),
                        length: meta.len,
                        version: meta.version(),
                    })
                })
                .collect(),
        )
    }

    /// Convenience helper for the project DB cache store (`salp/.local/cache/db`).
    pub fn db_store() -> CacheStore {
        CacheStore::new(Utf8Path::new(crate::DB_CACHE_ROOT))
    }

    /// Build a deterministic cache key invalidating on Salp version, Bedrock
    /// bundle digest, root URI, `config.json`, or extensions changing.
    pub fn key_for_workspace(
        salp_version: &str,
        bedrock_digest: &str,
        root_uri: &str,
        config_source: &str,
        extensions_key: &str,
    ) -> String {
        let digest = crate::fingerprint([
            salp_version.as_bytes(),
            bedrock_digest.as_bytes(),
            root_uri.as_bytes(),
            config_source.as_bytes(),
            extensions_key.as_bytes(),
        ]);
        format!("v{WORKSPACE_SNAPSHOT_VERSION}:{salp_version}:{digest}")
    }
}

fn write_bytes(out: &mut Vec<u8>, bytes: &[u8]) {
    out.extend_from_slice(&(bytes.len() as u32).to_le_bytes());
    out.extend_from_slice(bytes);
}

struct Cursor<'a>(&'a [u8]);

impl<'a> Cursor<'a> {
    fn take(&mut self, n: usize) -> Option<&'a [u8]> {
        if self.0.len() < n {
            return None;
        }
        let (head, tail) = self.0.split_at(n);
        self.0 = tail;
        Some(head)
    }

    fn read_u8(&mut self) -> Option<u8> {
        Some(self.take(1)?[0])
    }

    fn read_u32(&mut self) -> Option<u32> {
        Some(u32::from_le_bytes(self.take(4)?.try_into().ok()?))
    }

    fn read_u64(&mut self) -> Option<u64> {
        Some(u64::from_le_bytes(self.take(8)?.try_into().ok()?))
    }

    fn read_u128(&mut self) -> Option<u128> {
        Some(u128::from_le_bytes(self.take(16)?.try_into().ok()?))
    }

    fn read_bytes(&mut self) -> Option<&'a [u8]> {
        let len = self.read_u32()? as usize;
        self.take(len)
    }

    fn read_string(&mut self) -> Option<String> {
        std::str::from_utf8(self.read_bytes()?)
            .ok()
            .map(ToOwned::to_owned)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn binary_snapshot_round_trips_and_rejects_mismatched_key_or_truncation() {
        let snapshot = WorkspaceStartupSnapshot::new(
            "engine-1:cfg-abc",
            "inputs".into(),
            vec![
                SnapshotFileStamp {
                    path: "BP/entities/b.json".into(),
                    length: 120,
                    version: Some(FileVersion(42_000)),
                },
                SnapshotFileStamp {
                    path: "BP/entities/a.json".into(),
                    length: 64,
                    version: None,
                },
            ],
            vec![SnapshotFileDiagnostics {
                path: "BP/entities/b.json".into(),
                uri: "file:///p/BP/entities/b.json".into(),
                payload: br#"{"jsonrpc":"2.0","method":"textDocument/publishDiagnostics"}"#
                    .to_vec(),
            }],
        );
        let bytes = snapshot.encode();
        let decoded = WorkspaceStartupSnapshot::decode(&bytes, "engine-1:cfg-abc").unwrap();
        assert_eq!(decoded, snapshot);
        assert!(WorkspaceStartupSnapshot::decode(&bytes, "engine-1:other").is_none());
        assert!(
            WorkspaceStartupSnapshot::decode(&bytes[..bytes.len() - 3], "engine-1:cfg-abc")
                .is_none()
        );
    }

    #[test]
    fn diff_stamps_detects_fresh_dirty_and_removed_files() {
        let snapshot = WorkspaceStartupSnapshot::new(
            "k",
            "inputs".into(),
            vec![
                SnapshotFileStamp {
                    path: "BP/a.json".into(),
                    length: 10,
                    version: Some(FileVersion(100)),
                },
                SnapshotFileStamp {
                    path: "BP/b.json".into(),
                    length: 20,
                    version: Some(FileVersion(200)),
                },
            ],
            vec![],
        );
        let fresh = snapshot.diff_stamps(&snapshot.files);
        assert!(fresh.is_fresh());
        assert_eq!(fresh.unchanged, vec!["BP/a.json", "BP/b.json"]);

        let changed = snapshot.diff_stamps(&[
            SnapshotFileStamp {
                path: "BP/a.json".into(),
                length: 10,
                version: Some(FileVersion(100)),
            },
            SnapshotFileStamp {
                path: "BP/c.json".into(),
                length: 30,
                version: Some(FileVersion(300)),
            },
        ]);
        assert!(!changed.is_fresh());
        assert_eq!(changed.unchanged, vec!["BP/a.json"]);
        assert_eq!(changed.dirty, vec!["BP/c.json"]);
        assert_eq!(changed.removed, vec!["BP/b.json"]);
    }

    #[tokio::test]
    async fn snapshot_persists_atomically_through_project_fs() {
        let fs = salp_fs::MemFs::new();
        let store = WorkspaceStartupSnapshot::db_store();
        let snapshot = WorkspaceStartupSnapshot::new(
            "k1",
            "inputs".into(),
            vec![SnapshotFileStamp {
                path: "BP/a.json".into(),
                length: 12,
                version: Some(FileVersion(999)),
            }],
            vec![],
        );
        snapshot.save_to(&store, &fs).await.unwrap();
        let loaded = WorkspaceStartupSnapshot::load_from(&store, &fs, "k1")
            .await
            .unwrap();
        assert_eq!(loaded, snapshot);
    }
}
