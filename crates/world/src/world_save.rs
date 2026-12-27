//! Retain acknowledgement of a source Save until its isolated preview catches up.
//! A failed preview repair must never replay a source write or authorize edits
//! against an outdated baseline.

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

use crate::db_reads::Records;
use crate::world_db::WorldLock;
use crate::{WorldDb, WorldDbSnapshot, WorldError};

#[derive(Debug, thiserror::Error)]
pub enum WorldSaveError {
    #[error(transparent)]
    Source(#[from] WorldError),
    #[error(
        "the world changed outside Salp after this preview opened; revert or reopen before saving"
    )]
    StaleRevision { path: PathBuf },
    #[error("world Save did not finish: {cause}; retry Save to resolve the commit and repair the preview")]
    Commit { path: PathBuf, cause: WorldError },
    #[error("The world was saved, but its preview baseline could not be updated. Retry Save to repair the preview.")]
    PreviewBaseline { path: PathBuf, cause: String },
}

#[derive(Default)]
pub struct WorldSaveState {
    pending_baseline: Option<Records>,
    /// A write failure does not prove that the records were not saved. Reopen
    /// and compare exact bytes before deciding on a retry.
    unresolved_source_commit: Option<Records>,
}

impl WorldSaveState {
    /// Repair a previously acknowledged source write before editing or Revert.
    /// On failure the acknowledgement and staged bytes stay intact.
    pub fn repair(
        &mut self,
        db: &mut WorldDbSnapshot,
        staged: &mut BTreeMap<Vec<u8>, Vec<u8>>,
        source_path: &Path,
    ) -> Result<u32, WorldSaveError> {
        self.repair_with(db, staged, source_path, &mut synchronize_baseline)
    }

    pub fn save(
        &mut self,
        db: &mut WorldDbSnapshot,
        staged: &mut BTreeMap<Vec<u8>, Vec<u8>>,
        source_path: &Path,
    ) -> Result<u32, WorldSaveError> {
        self.save_with(db, staged, source_path, synchronize_baseline)
    }

    fn repair_with<E: std::fmt::Display>(
        &mut self,
        db: &mut WorldDbSnapshot,
        staged: &mut BTreeMap<Vec<u8>, Vec<u8>>,
        source_path: &Path,
        synchronize: &mut impl FnMut(&mut WorldDbSnapshot, &[(Vec<u8>, Vec<u8>)]) -> Result<(), E>,
    ) -> Result<u32, WorldSaveError> {
        if let Some(records) = self.unresolved_source_commit.as_ref() {
            let lock = WorldLock::acquire(source_path)?;
            let source = WorldDb::open_unlocked(lock.directory())?;
            let mut matches_saved = true;
            let mut matches_baseline = true;
            for (key, saved) in records {
                let current = source.get(key)?;
                matches_saved &= current.as_deref() == Some(saved.as_slice());
                matches_baseline &= current == db.get(key)?;
            }
            drop(source);
            if matches_saved {
                self.pending_baseline = self.unresolved_source_commit.take();
            } else if matches_baseline {
                self.unresolved_source_commit = None;
            } else {
                return Err(WorldSaveError::StaleRevision {
                    path: source_path.to_owned(),
                });
            }
        }
        let Some(records) = self.pending_baseline.as_ref() else {
            return Ok(0);
        };
        synchronize(db, records).map_err(|error| WorldSaveError::PreviewBaseline {
            path: source_path.to_owned(),
            cause: error.to_string(),
        })?;
        let count = records.len() as u32;
        for (key, value) in records {
            if staged.get(key) == Some(value) {
                staged.remove(key);
            }
        }
        self.pending_baseline = None;
        Ok(count)
    }

    fn save_with<E: std::fmt::Display>(
        &mut self,
        db: &mut WorldDbSnapshot,
        staged: &mut BTreeMap<Vec<u8>, Vec<u8>>,
        source_path: &Path,
        synchronize: impl FnMut(&mut WorldDbSnapshot, &[(Vec<u8>, Vec<u8>)]) -> Result<(), E>,
    ) -> Result<u32, WorldSaveError> {
        self.save_with_commit(db, staged, source_path, synchronize, WorldLock::append)
    }

    fn save_with_commit<E: std::fmt::Display>(
        &mut self,
        db: &mut WorldDbSnapshot,
        staged: &mut BTreeMap<Vec<u8>, Vec<u8>>,
        source_path: &Path,
        mut synchronize: impl FnMut(&mut WorldDbSnapshot, &[(Vec<u8>, Vec<u8>)]) -> Result<(), E>,
        mut commit: impl FnMut(&WorldLock, &[(Vec<u8>, Vec<u8>)]) -> Result<(), WorldError>,
    ) -> Result<u32, WorldSaveError> {
        let repaired = self.repair_with(db, staged, source_path, &mut synchronize)?;
        if staged.is_empty() {
            return Ok(repaired);
        }
        db.require_writable()?;
        let records: Records = staged
            .iter()
            .map(|(key, value)| (key.clone(), value.clone()))
            .collect();
        let lock = WorldLock::acquire(source_path)?;
        // Other records may have changed since the preview opened. Only then do
        // the ones to save have to be compared.
        let is_unchanged = db.matches_source(lock.directory());
        if !is_unchanged {
            let source = WorldDb::open_unlocked(lock.directory())?;
            let keys: Vec<Vec<u8>> = records.iter().map(|(key, _)| key.clone()).collect();
            if source.get_many(&keys)? != db.get_many(&keys)? {
                return Err(WorldSaveError::StaleRevision {
                    path: source_path.to_owned(),
                });
            }
        }
        self.unresolved_source_commit = Some(records);
        commit(
            &lock,
            self.unresolved_source_commit
                .as_ref()
                .expect("retained write attempt"),
        )
        .map_err(|cause| WorldSaveError::Commit {
            path: source_path.to_owned(),
            cause,
        })?;
        if is_unchanged {
            db.mark_source(lock.directory());
        }
        drop(lock);
        self.pending_baseline = self.unresolved_source_commit.take();
        Ok(repaired + self.repair_with(db, staged, source_path, &mut synchronize)?)
    }
}

fn synchronize_baseline(
    db: &mut WorldDbSnapshot,
    records: &[(Vec<u8>, Vec<u8>)],
) -> Result<(), WorldSaveError> {
    db.commit_staged_records(records)
        .map_err(|cause| WorldSaveError::Commit {
            path: PathBuf::from("isolated-preview"),
            cause,
        })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn injected(message: &str) -> WorldError {
        WorldError::Io {
            path: PathBuf::from("injected"),
            message: message.into(),
        }
    }

    fn fixture() -> (
        tempfile::TempDir,
        PathBuf,
        WorldDbSnapshot,
        BTreeMap<Vec<u8>, Vec<u8>>,
    ) {
        let directory = tempfile::tempdir().unwrap();
        let source_path = directory.path().join("db");
        std::fs::create_dir(&source_path).unwrap();
        let mut source = WorldDb::open(&source_path).unwrap();
        source
            .commit_staged_records(&[(b"fixture".to_vec(), b"original".to_vec())])
            .unwrap();
        drop(source);
        let cache = crate::WorldSnapshotCache::default();
        let db = WorldDbSnapshot::open(&source_path, &cache).unwrap();
        let staged = BTreeMap::from([(b"fixture".to_vec(), b"saved".to_vec())]);
        (directory, source_path, db, staged)
    }

    #[test]
    fn retry_repairs_acknowledged_source_save_without_false_external_conflict() {
        let (_directory, path, mut db, mut staged) = fixture();
        let mut state = WorldSaveState::default();
        let failure = state
            .save_with(&mut db, &mut staged, &path, |_, _| {
                Err::<(), _>("injected preview failure")
            })
            .unwrap_err();
        assert!(matches!(failure, WorldSaveError::PreviewBaseline { .. }));
        assert!(!staged.is_empty());
        let source = WorldDb::open(&path).unwrap();
        assert_eq!(source.get(b"fixture").unwrap(), Some(b"saved".to_vec()));
        drop(source);
        assert_eq!(state.save(&mut db, &mut staged, &path).unwrap(), 1);
        assert!(staged.is_empty());
        assert_eq!(db.get(b"fixture").unwrap(), Some(b"saved".to_vec()));
    }

    #[test]
    fn repair_never_rewrites_source_changed_after_acknowledged_save() {
        let (_directory, path, mut db, mut staged) = fixture();
        let mut state = WorldSaveState::default();
        state
            .save_with(&mut db, &mut staged, &path, |_, _| {
                Err::<(), _>("injected preview failure")
            })
            .unwrap_err();
        let mut source = WorldDb::open(&path).unwrap();
        source
            .commit_staged_records(&[(b"fixture".to_vec(), b"external".to_vec())])
            .unwrap();
        drop(source);
        assert_eq!(state.save(&mut db, &mut staged, &path).unwrap(), 1);
        let source = WorldDb::open(&path).unwrap();
        assert_eq!(source.get(b"fixture").unwrap(), Some(b"external".to_vec()));
        drop(source);
        staged.insert(b"fixture".to_vec(), b"next edit".to_vec());
        assert!(matches!(
            state.save(&mut db, &mut staged, &path),
            Err(WorldSaveError::StaleRevision { .. })
        ));
        assert_eq!(
            staged.get(b"fixture".as_slice()),
            Some(&b"next edit".to_vec())
        );
    }

    #[test]
    fn repeated_repair_failure_retains_saved_bytes_and_acknowledgement() {
        let (_directory, path, mut db, mut staged) = fixture();
        let mut state = WorldSaveState::default();
        state
            .save_with(&mut db, &mut staged, &path, |_, _| {
                Err::<(), _>("initial failure")
            })
            .unwrap_err();
        let retained = staged.clone();
        assert!(matches!(
            state.repair_with(&mut db, &mut staged, &path, &mut |_, _| Err::<(), _>(
                "still failing"
            )),
            Err(WorldSaveError::PreviewBaseline { .. })
        ));
        assert_eq!(staged, retained);
        assert_eq!(state.repair(&mut db, &mut staged, &path).unwrap(), 1);
        assert!(staged.is_empty());
    }

    #[test]
    fn write_error_after_application_is_resolved_without_replaying_source() {
        let (_directory, path, mut db, mut staged) = fixture();
        let mut state = WorldSaveState::default();
        let failure = state
            .save_with_commit(
                &mut db,
                &mut staged,
                &path,
                synchronize_baseline,
                |source, records| {
                    source.append(records)?;
                    Err(injected("lost acknowledgement"))
                },
            )
            .unwrap_err();
        assert!(matches!(failure, WorldSaveError::Commit { .. }));
        assert_eq!(
            state
                .save_with_commit(
                    &mut db,
                    &mut staged,
                    &path,
                    synchronize_baseline,
                    |_, _| panic!("must not repeat an applied source write")
                )
                .unwrap(),
            1
        );
        assert!(staged.is_empty());
        assert_eq!(db.get(b"fixture").unwrap(), Some(b"saved".to_vec()));
    }

    #[test]
    fn unapplied_write_failure_retains_edits_and_can_be_retried() {
        let (_directory, path, mut db, mut staged) = fixture();
        let mut state = WorldSaveState::default();
        state
            .save_with_commit(&mut db, &mut staged, &path, synchronize_baseline, |_, _| {
                Err(injected("rejected write"))
            })
            .unwrap_err();
        assert_eq!(state.repair(&mut db, &mut staged, &path).unwrap(), 0);
        assert!(!staged.is_empty());
        assert_eq!(db.get(b"fixture").unwrap(), Some(b"original".to_vec()));
        assert_eq!(state.save(&mut db, &mut staged, &path).unwrap(), 1);
        assert!(staged.is_empty());
    }

    #[test]
    fn uncertain_commit_followed_by_external_change_is_not_replayed() {
        let (_directory, path, mut db, mut staged) = fixture();
        let mut state = WorldSaveState::default();
        state
            .save_with_commit(
                &mut db,
                &mut staged,
                &path,
                synchronize_baseline,
                |source, records| {
                    source.append(records)?;
                    Err(injected("lost acknowledgement"))
                },
            )
            .unwrap_err();
        let mut source = WorldDb::open(&path).unwrap();
        source
            .commit_staged_records(&[(b"fixture".to_vec(), b"external".to_vec())])
            .unwrap();
        drop(source);
        assert!(matches!(
            state.save_with_commit(
                &mut db,
                &mut staged,
                &path,
                synchronize_baseline,
                |_, _| panic!("must not replay an uncertain commit over external bytes")
            ),
            Err(WorldSaveError::StaleRevision { .. })
        ));
        assert_eq!(staged.get(b"fixture".as_slice()), Some(&b"saved".to_vec()));
        let source = WorldDb::open(&path).unwrap();
        assert_eq!(source.get(b"fixture").unwrap(), Some(b"external".to_vec()));
    }
}
