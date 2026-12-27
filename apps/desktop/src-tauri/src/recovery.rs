//! Workspace recovery journals (open tabs, layouts and unsaved drafts) kept by
//! the shell instead of the WebView's IndexedDB.
//!
//! Each journal contains a revision followed by an opaque protocol frame.
//! The frontend owns the record schema and merges concurrent checkpoints.
//! The shell owns writer liveness, revision checks and atomic replacement.

use std::collections::HashMap;
use std::fs::{File, OpenOptions};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use sha2::{Digest, Sha256};

use crate::error::AppError;

/// Header naming the journal a write belongs to; the body is the record frame.
const PROJECT_KEY_HEADER: &str = "salp-project-key";
/// Upper bound on one project's journal, drafts included. A World Studio draft
/// at its cell limit takes several hundred MiB, and one rejected journal would
/// stop checkpoints for every other draft in the project.
const MAX_RECORD_BYTES: usize = 1024 * 1024 * 1024;
const ABSENT: u8 = 0;
const PRESENT: u8 = 1;

pub(crate) fn recovery_dir() -> Result<PathBuf, AppError> {
    Ok(salp_host::device_dir(salp_protocol::StorageArea::Ide.path()).join("recovery"))
}

/// A file name per project key: keys are paths and URLs, so they are hashed
/// instead of escaped.
fn record_path(dir: &Path, project_key: &str) -> PathBuf {
    let digest = Sha256::digest(project_key.as_bytes());
    let mut name = String::with_capacity(68);
    for byte in digest {
        use std::fmt::Write as _;
        let _ = write!(name, "{byte:02x}");
    }
    name.push_str(".bin");
    dir.join(name)
}

// Each on-disk frame starts with a fresh UUID (32 ASCII hex digits). Writers
// compare this token under a separate, stable file lock before publishing.
const REVISION_LEN: usize = 32;

fn lock_file(path: &Path) -> std::io::Result<File> {
    OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .open(path)
}

// Opening a writer file must not race with unlinking it. Otherwise two
// processes can lock different inodes for the same writer. Never unlink the
// directory guard itself, and hold it only for the open/lock or unlink.
fn writer_directory_guard(dir: &Path) -> std::io::Result<File> {
    let guard = lock_file(&dir.join("writers.lock"))?;
    guard.lock()?;
    Ok(guard)
}

/// Hold each live writer's lock through its final checkpoint. Claims on a
/// closed writer hold the same lock until its drafts have been transferred.
#[derive(Default)]
pub struct WriterLocks(Mutex<HashMap<String, (File, PathBuf)>>);

impl WriterLocks {
    fn acquire(&self, dir: &Path, id: &str) -> Result<Option<String>, AppError> {
        std::fs::create_dir_all(dir)?;
        let path = record_path(dir, id).with_extension("writer");
        let guard = writer_directory_guard(dir)?;
        let file = lock_file(&path)?;
        match file.try_lock() {
            Ok(()) => (),
            Err(std::fs::TryLockError::WouldBlock) => return Ok(None),
            Err(std::fs::TryLockError::Error(error)) => return Err(error.into()),
        }
        drop(guard);
        let token = uuid::Uuid::new_v4().to_string();
        self.0.lock()?.insert(token.clone(), (file, path));
        Ok(Some(token))
    }

    // A prewarmed journal may have changed before we acquired its writer.
    // Check just the header after locking, without transferring the frame again.
    fn adopt(
        &self,
        dir: &Path,
        id: &str,
        key: &str,
        revision: &str,
    ) -> Result<Option<String>, AppError> {
        let Some(token) = self.acquire(dir, id)? else {
            return Ok(None);
        };
        let current = matches_revision(&record_path(dir, key), revision);
        if matches!(current, Ok(true)) {
            return Ok(Some(token));
        }
        self.release(&token)?;
        current.map(|_| None)
    }

    fn release(&self, token: &str) -> Result<(), AppError> {
        let held = self.0.lock()?.remove(token);
        if let Some((file, path)) = held {
            let _guard = writer_directory_guard(path.parent().expect("writer directory"))?;
            drop(file);
            let _ = std::fs::remove_file(path);
        }
        Ok(())
    }

    pub fn reset(&self) {
        self.0.lock().unwrap_or_else(|e| e.into_inner()).clear();
    }
}

// Writer commands stay on the main thread, where page loads also reset the
// locks. A request from the old page then cannot leave a lock behind after a
// reload. Other processes hold the directory guard only to open or unlink.
#[tauri::command]
pub fn lock_recovery_writer(
    writer_id: String,
    journal: Option<(String, String)>,
    locks: tauri::State<'_, WriterLocks>,
) -> Result<Option<String>, AppError> {
    let dir = recovery_dir()?;
    match journal {
        Some((key, revision)) => locks.adopt(&dir, &writer_id, &key, &revision),
        None => locks.acquire(&dir, &writer_id),
    }
}

#[tauri::command]
pub fn unlock_recovery_writer(
    token: String,
    locks: tauri::State<'_, WriterLocks>,
) -> Result<(), AppError> {
    locks.release(&token)
}

fn open_record(path: &Path) -> Result<Option<File>, AppError> {
    match File::open(path) {
        Ok(file) => Ok(Some(file)),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(error.into()),
    }
}

pub(crate) fn read_record(dir: &Path, project_key: &str) -> Result<Vec<u8>, AppError> {
    let Some(file) = open_record(&record_path(dir, project_key))? else {
        return Ok(vec![ABSENT]);
    };
    let mut response = vec![PRESENT];
    let limit = REVISION_LEN + MAX_RECORD_BYTES;
    file.take((limit + 1) as u64).read_to_end(&mut response)?;
    if response.len() <= REVISION_LEN + 1 || response.len() > limit + 1 {
        return Err(AppError::from("Invalid recovery journal length"));
    }
    Ok(response)
}

fn matches_revision(path: &Path, expected: &str) -> Result<bool, AppError> {
    let Some(mut file) = open_record(path)? else {
        return Ok(expected == "absent");
    };
    let mut revision = [0; REVISION_LEN];
    file.read_exact(&mut revision)?;
    Ok(revision == expected.as_bytes())
}

/// Drafts can hold private source, so only the user may read them.
fn create_private(path: &Path) -> std::io::Result<File> {
    let mut options = OpenOptions::new();
    options.write(true).create(true).truncate(true);
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
    options.open(path)
}

/// None means another writer won. Never publish a stale read-modify-write.
fn write_record(
    dir: &Path,
    project_key: &str,
    expected: &str,
    record: &[u8],
) -> Result<Option<String>, AppError> {
    if record.is_empty() || record.len() > MAX_RECORD_BYTES {
        return Err(AppError::from("Invalid workspace recovery journal size"));
    }
    std::fs::create_dir_all(dir)?;
    let path = record_path(dir, project_key);
    let lock = lock_file(&path.with_extension("lock"))?;
    lock.lock()?;
    if !matches_revision(&path, expected)? {
        return Ok(None);
    }
    let revision = uuid::Uuid::new_v4().simple().to_string();
    // The project lock makes this name exclusive, so the next write reuses a
    // file that a crash left behind.
    let temporary = path.with_extension("tmp");
    let mut file = create_private(&temporary)?;
    file.write_all(revision.as_bytes())?;
    file.write_all(record)?;
    file.sync_all()?;
    drop(file);
    std::fs::rename(&temporary, &path)?;
    // The journal is already replaced. Some network filesystems refuse to sync
    // directories, which must not report the save as failed.
    #[cfg(unix)]
    if let Err(error) = File::open(dir).and_then(|dir| dir.sync_all()) {
        log::warn!("Could not sync the recovery directory: {error}");
    }
    Ok(Some(revision))
}

/// Undo `encodeURIComponent`, which the frontend applies because header
/// values are ASCII and project keys are paths.
fn percent_decode(encoded: &str) -> Option<String> {
    let mut bytes = Vec::with_capacity(encoded.len());
    let mut rest = encoded.as_bytes();
    while let Some((&byte, tail)) = rest.split_first() {
        if byte == b'%' {
            let hex = std::str::from_utf8(tail.get(..2)?).ok()?;
            bytes.push(u8::from_str_radix(hex, 16).ok()?);
            rest = &tail[2..];
        } else {
            bytes.push(byte);
            rest = tail;
        }
    }
    String::from_utf8(bytes).ok()
}

/// The journal of `project_key`: `[0]` when none is stored, otherwise `[1]`
/// followed by the record frame.
#[tauri::command]
pub async fn read_workspace_recovery(
    project_key: String,
) -> Result<tauri::ipc::Response, AppError> {
    let dir = recovery_dir()?;
    let record = tauri::async_runtime::spawn_blocking(move || read_record(&dir, &project_key))
        .await
        .map_err(|error| AppError::from(error.to_string()))??;
    Ok(tauri::ipc::Response::new(record))
}

/// Store the record frame in the request body as the journal named by the
/// `salp-project-key` header.
#[tauri::command]
pub async fn write_workspace_recovery(
    request: tauri::ipc::Request<'_>,
    bootstrap: tauri::State<'_, crate::bootstrap::BootstrapState>,
) -> Result<Option<String>, AppError> {
    let tauri::ipc::InvokeBody::Raw(record) = request.body() else {
        return Err(AppError::from(
            "Workspace recovery writes require a raw body",
        ));
    };
    let project_key = request
        .headers()
        .get(PROJECT_KEY_HEADER)
        .and_then(|value| value.to_str().ok())
        .and_then(percent_decode)
        .filter(|key| !key.is_empty())
        .ok_or_else(|| AppError::from("Workspace recovery writes require a project key"))?;
    let expected = request
        .headers()
        .get("salp-revision")
        .and_then(|v| v.to_str().ok())
        .ok_or_else(|| AppError::from("Missing recovery revision"))?
        .to_owned();
    let record = record.clone();
    let dir = recovery_dir()?;
    // The journal read at launch is stale once the frontend writes.
    bootstrap.invalidate_recovery();
    tauri::async_runtime::spawn_blocking(move || {
        write_record(&dir, &project_key, &expected, &record)
    })
    .await
    .map_err(|error| AppError::from(error.to_string()))?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn stale_writes_and_racing_migrations_cannot_replace_a_journal() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path();
        assert_eq!(read_record(path, "a").unwrap(), vec![ABSENT]);
        let rev = write_record(path, "a", "absent", b"first")
            .unwrap()
            .unwrap();
        assert!(write_record(path, "a", "absent", b"lost")
            .unwrap()
            .is_none());
        let next = write_record(path, "a", &rev, b"second").unwrap().unwrap();
        assert!(write_record(path, "a", &rev, b"stale").unwrap().is_none());
        let record = read_record(path, "a").unwrap();
        assert_eq!(&record[1..33], next.as_bytes());
        assert_eq!(&record[33..], b"second");
        assert_eq!(read_record(path, "b").unwrap(), vec![ABSENT]);
        assert_eq!(std::fs::read_dir(path).unwrap().count(), 2);
    }

    #[test]
    fn a_write_replaces_the_temporary_file_left_by_a_crash() {
        let dir = tempfile::tempdir().unwrap();
        let path = record_path(dir.path(), "a");
        std::fs::write(path.with_extension("tmp"), b"longer than the next record").unwrap();
        write_record(dir.path(), "a", "absent", b"new")
            .unwrap()
            .unwrap();
        assert_eq!(&read_record(dir.path(), "a").unwrap()[33..], b"new");
        assert!(!path.with_extension("tmp").exists());
    }

    #[test]
    fn concurrent_replacements_have_one_winner() {
        let dir = tempfile::tempdir().unwrap();
        let barrier = std::sync::Barrier::new(4);
        std::thread::scope(|scope| {
            let handles: Vec<_> = (0..4)
                .map(|_| {
                    scope.spawn(|| {
                        barrier.wait();
                        write_record(dir.path(), "a", "absent", b"first").unwrap()
                    })
                })
                .collect();
            assert_eq!(
                handles
                    .into_iter()
                    .filter_map(|h| h.join().unwrap())
                    .count(),
                1
            );
        });
    }

    #[test]
    fn adoption_checks_the_launch_revision_and_holds_the_writer_without_rewriting() {
        let dir = tempfile::tempdir().unwrap();
        let dir = dir.path();
        let a = WriterLocks::default();
        let b = WriterLocks::default();
        let old = write_record(dir, "project", "absent", b"first")
            .unwrap()
            .unwrap();
        let latest = write_record(dir, "project", &old, b"latest")
            .unwrap()
            .unwrap();
        assert!(a.adopt(dir, "owner", "project", &old).unwrap().is_none());
        let token = a.adopt(dir, "owner", "project", &latest).unwrap().unwrap();
        assert!(b.adopt(dir, "owner", "project", &latest).unwrap().is_none());
        assert!(matches_revision(&record_path(dir, "project"), &latest).unwrap());
        a.release(&token).unwrap();
        assert!(b.adopt(dir, "owner", "project", &latest).unwrap().is_some());
    }

    #[test]
    fn independent_shells_cannot_claim_a_live_writer() {
        let dir = tempfile::tempdir().unwrap();
        let a = WriterLocks::default();
        let b = WriterLocks::default();
        let token = a.acquire(dir.path(), "live").unwrap().unwrap();
        assert!(b.acquire(dir.path(), "live").unwrap().is_none());
        a.release(&token).unwrap();
        assert!(b.acquire(dir.path(), "live").unwrap().is_some());
        b.reset();
        assert!(a.acquire(dir.path(), "live").unwrap().is_some());
    }

    #[test]
    fn decodes_uri_component_keys() {
        assert_eq!(
            percent_decode("native%3A%2FUsers%2Fj%C3%BCrgen%2Fmy%20pack").as_deref(),
            Some("native:/Users/jürgen/my pack")
        );
        assert_eq!(percent_decode("plain").as_deref(), Some("plain"));
        assert_eq!(percent_decode("bad%2"), None);
        assert_eq!(percent_decode("bad%zz"), None);
        assert_eq!(percent_decode("%ff"), None);
    }

    #[test]
    fn keys_hash_to_distinct_safe_file_names() {
        let dir = Path::new("/journals");
        let a = record_path(dir, "native:/Users/me/projects/a");
        let b = record_path(dir, "native:/Users/me/projects/b");
        assert_ne!(a, b);
        let name = a.file_name().unwrap().to_str().unwrap();
        assert_eq!(name.len(), 64 + ".bin".len());
        assert!(name
            .trim_end_matches(".bin")
            .bytes()
            .all(|byte| byte.is_ascii_hexdigit()));
    }
}
