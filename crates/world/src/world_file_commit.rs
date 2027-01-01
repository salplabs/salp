//! Portable world-file publication with preflight conflict checks and handled-I/O recovery.
//! This is not a crash-atomic replacement of a LevelDB directory. Callers must
//! keep the source world closed; ProjectFs has no cross-process compare-and-swap.

use camino::Utf8Path;
use salp_fs::{
    normalize_slashes, project_child, FileMutation, FileMutationBatch, FileMutationError, ProjectFs,
};
use salp_protocol::{ErrorCode, HostError};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, BTreeSet};

pub type WorldFileHashes = BTreeMap<String, [u8; 32]>;
/// Files above this size are rejected rather than risking a browser
/// out-of-memory on a hostile or corrupt world folder.
pub(crate) const MAX_DB_FILE_BYTES: u64 = 256 * 1024 * 1024;

pub fn hash_file(bytes: &[u8]) -> [u8; 32] {
    Sha256::digest(bytes).into()
}

pub(crate) fn internal_world_file(name: &str) -> bool {
    name == "LOCK"
}

fn validate_name(name: &str) -> Result<(), HostError> {
    if name.is_empty()
        || name.contains(['/', '\\'])
        || matches!(name, "." | "..")
        || internal_world_file(name)
    {
        return Err(
            HostError::new(ErrorCode::InvalidInput, "invalid world database file name")
                .with_paths([name]),
        );
    }
    Ok(())
}

/// Reject a changed source before publishing any file. Retain backups of only
/// replaced files, and restore attempted writes (including a partially failed
/// write) on a handled error. Baseline hashes are updated by the caller only
/// after this operation succeeds.
pub async fn commit_world_files(
    fs: &dyn ProjectFs,
    db_dir: &Utf8Path,
    originals: &WorldFileHashes,
    changes: &BTreeMap<String, Vec<u8>>,
) -> Result<u32, HostError> {
    if changes.is_empty() {
        return Ok(0);
    }
    for name in changes.keys() {
        validate_name(name)?;
    }
    let paths = fs.walk_files(db_dir).await.map_err(HostError::from)?;
    let current: BTreeSet<String> = paths
        .iter()
        .filter_map(|path| {
            path.strip_prefix(db_dir)
                .ok()
                .map(|relative| normalize_slashes(relative.as_str()))
        })
        .filter(|name| !internal_world_file(name))
        .collect();
    let expected: BTreeSet<String> = originals
        .keys()
        .filter(|name| !internal_world_file(name))
        .cloned()
        .collect();
    if current != expected {
        return Err(HostError::new(
            ErrorCode::StaleRevision,
            "world database files changed outside Salp; reopen before saving",
        )
        .with_paths([db_dir.to_string()]));
    }
    let mut backups = BTreeMap::new();
    for name in &expected {
        let path = project_child(db_dir, name);
        let metadata = fs.metadata(&path).await.map_err(HostError::from)?;
        if metadata.len > MAX_DB_FILE_BYTES {
            return Err(HostError::new(
                ErrorCode::InvalidInput,
                "world database file exceeds the snapshot size limit",
            )
            .with_paths([path.to_string()]));
        }
        let bytes = fs.read(&path).await.map_err(HostError::from)?;
        if originals.get(name) != Some(&hash_file(&bytes)) {
            return Err(HostError::new(
                ErrorCode::StaleRevision,
                "world database file changed outside Salp; reopen before saving",
            )
            .with_paths([path.to_string()]));
        }
        if changes.contains_key(name) {
            backups.insert(salp_fs::PathKey::from(path), bytes);
        }
    }
    let mutations = changes
        .iter()
        .map(|(name, bytes)| FileMutation::Write {
            path: project_child(db_dir, name),
            bytes,
        })
        .collect();
    FileMutationBatch::from_originals(mutations, backups)
        .commit(fs)
        .await
        .map_err(world_commit_error)?;
    Ok(changes.len() as u32)
}

fn world_commit_error(error: FileMutationError) -> HostError {
    match error {
        FileMutationError::Write { path, source } | FileMutationError::Remove { path, source } => {
            HostError::new(
                ErrorCode::CommitFailed,
                "world Save failed; attempted files were restored",
            )
            .with_paths([path.to_string()])
            .with_causes([source.to_string()])
        }
        FileMutationError::Fs(source) => HostError::from(source),
        FileMutationError::Rollback { cause, failures } => {
            let cause = world_commit_error(*cause);
            let paths = failures
                .iter()
                .map(|(path, _)| path.to_string())
                .collect::<Vec<_>>();
            let causes = cause.causes.into_iter().chain(
                failures
                    .into_iter()
                    .map(|(path, error)| format!("{path}: {error}")),
            );
            HostError::new(
                ErrorCode::RollbackFailed,
                "world Save failed and some files could not be restored",
            )
            .with_paths(paths)
            .with_causes(causes)
        }
    }
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use salp_fs::{FsError, FsFuture, MemFs};
    use std::sync::atomic::{AtomicUsize, Ordering};

    pub(crate) fn block_on<F: std::future::Future>(future: F) -> F::Output {
        let mut context = std::task::Context::from_waker(std::task::Waker::noop());
        let mut future = std::pin::pin!(future);
        loop {
            if let std::task::Poll::Ready(result) = future.as_mut().poll(&mut context) {
                return result;
            }
            std::thread::yield_now();
        }
    }

    struct FaultFs {
        inner: MemFs,
        writes: AtomicUsize,
        fail_write: usize,
        fail_restore: Option<usize>,
    }
    impl ProjectFs for FaultFs {
        salp_fs::delegate_project_fs!(inner; read, remove_file, create_dir_all, remove_dir_all, exists, is_dir, read_dir);

        fn write<'a>(&'a self, path: &'a Utf8Path, bytes: &'a [u8]) -> FsFuture<'a, ()> {
            Box::pin(async move {
                let index = self.writes.fetch_add(1, Ordering::SeqCst);
                if index == self.fail_write {
                    self.inner.write(path, b"partial write").await?;
                    return Err(FsError::Write {
                        path: path.to_owned(),
                        message: "injected write failure".into(),
                    });
                }
                if self.fail_restore == Some(index) {
                    return Err(FsError::Write {
                        path: path.to_owned(),
                        message: "injected restore failure".into(),
                    });
                }
                self.inner.write(path, bytes).await
            })
        }
    }

    fn fixture(
        fail_write: usize,
        fail_restore: Option<usize>,
    ) -> (FaultFs, WorldFileHashes, BTreeMap<String, Vec<u8>>) {
        let inner = MemFs::with_files([("db/a", "original a"), ("db/b", "original b")]);
        let originals = BTreeMap::from([
            ("a".into(), hash_file(b"original a")),
            ("b".into(), hash_file(b"original b")),
        ]);
        let changes = BTreeMap::from([
            ("a".into(), b"saved a".to_vec()),
            ("aa-created".into(), b"new file".to_vec()),
            ("b".into(), b"saved b".to_vec()),
        ]);
        (
            FaultFs {
                inner,
                writes: AtomicUsize::new(0),
                fail_write,
                fail_restore,
            },
            originals,
            changes,
        )
    }

    #[test]
    fn rejects_changed_source_before_any_world_file_write() {
        let (fs, originals, changes) = fixture(usize::MAX, None);
        block_on(fs.inner.write(Utf8Path::new("db/b"), b"external")).unwrap();
        let error = block_on(commit_world_files(
            &fs,
            Utf8Path::new("db"),
            &originals,
            &changes,
        ))
        .unwrap_err();
        assert_eq!(error.code, ErrorCode::StaleRevision);
        assert_eq!(fs.writes.load(Ordering::SeqCst), 0);
        assert_eq!(
            block_on(fs.read(Utf8Path::new("db/b"))).unwrap(),
            b"external"
        );
    }

    #[test]
    fn detects_new_database_files_before_writing_an_old_snapshot() {
        let (fs, originals, changes) = fixture(usize::MAX, None);
        block_on(
            fs.inner
                .write(Utf8Path::new("db/new-manifest"), b"external"),
        )
        .unwrap();
        assert_eq!(
            block_on(commit_world_files(
                &fs,
                Utf8Path::new("db"),
                &originals,
                &changes
            ))
            .unwrap_err()
            .code,
            ErrorCode::StaleRevision
        );
        assert_eq!(fs.writes.load(Ordering::SeqCst), 0);
    }

    #[test]
    fn handled_partial_write_restores_old_files_and_removes_new_files() {
        let (fs, originals, changes) = fixture(2, None);
        let error = block_on(commit_world_files(
            &fs,
            Utf8Path::new("db"),
            &originals,
            &changes,
        ))
        .unwrap_err();
        assert_eq!(error.code, ErrorCode::CommitFailed);
        assert_eq!(
            block_on(fs.read(Utf8Path::new("db/a"))).unwrap(),
            b"original a"
        );
        assert_eq!(
            block_on(fs.read(Utf8Path::new("db/b"))).unwrap(),
            b"original b"
        );
        assert!(!block_on(fs.exists(Utf8Path::new("db/aa-created"))).unwrap());
    }

    #[test]
    fn failed_restoration_preserves_primary_and_recovery_failures() {
        let (fs, originals, changes) = fixture(2, Some(3));
        let error = block_on(commit_world_files(
            &fs,
            Utf8Path::new("db"),
            &originals,
            &changes,
        ))
        .unwrap_err();
        assert_eq!(error.code, ErrorCode::RollbackFailed);
        assert_eq!(error.paths, ["db/b"]);
        assert_eq!(error.causes.len(), 2);
        assert!(error.causes[0].contains("injected write failure"));
        assert!(error.causes[1].contains("injected restore failure"));
        assert_eq!(
            block_on(fs.read(Utf8Path::new("db/a"))).unwrap(),
            b"original a"
        );
    }

    #[test]
    fn successful_save_publishes_every_changed_file() {
        let (fs, originals, changes) = fixture(usize::MAX, None);
        assert_eq!(
            block_on(commit_world_files(
                &fs,
                Utf8Path::new("db"),
                &originals,
                &changes
            ))
            .unwrap(),
            3
        );
        for (name, bytes) in &changes {
            assert_eq!(
                block_on(fs.read(&Utf8Path::new("db").join(name))).unwrap(),
                *bytes
            );
        }
    }

    #[test]
    fn rejects_non_database_paths_before_accessing_the_filesystem() {
        let (fs, originals, _) = fixture(usize::MAX, None);
        let changes = BTreeMap::from([("../outside".into(), b"bad".to_vec())]);
        assert_eq!(
            block_on(commit_world_files(
                &fs,
                Utf8Path::new("db"),
                &originals,
                &changes
            ))
            .unwrap_err()
            .code,
            ErrorCode::InvalidInput
        );
        assert_eq!(fs.writes.load(Ordering::SeqCst), 0);
    }
}
