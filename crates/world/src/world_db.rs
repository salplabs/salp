//! LevelDB-backed world access for the configured-world preview and editor.
//!
//! Bedrock stores chunks in a LevelDB database under `world/db`. The database
//! uses Mojang's fork of LevelDB, which differs from the reference
//! implementation in its block compression: blocks carry a one-byte
//! compressor id (0 none / 2 zlib / 4 raw deflate) instead of snappy. Opening
//! through a matching compressor list keeps reads compatible.
//!
//! LevelDB itself never changes a world: it runs on [`crate::db_env`], which
//! keeps its writes in memory. [`WorldDb::commit_staged_records`] adds records to
//! the files through [`crate::db_files::append_records`].
//!
//! `rusty_leveldb::DB` is not `Send`, so each [`WorldDb`] owns a dedicated
//! thread that holds the handle and answers requests over a channel.

use std::collections::{HashMap, HashSet};
use std::hash::{Hash, Hasher};
use std::ops::{Deref, DerefMut};
use std::path::{Path, PathBuf};
use std::sync::atomic::AtomicUsize;
use std::sync::mpsc;
use std::sync::{Arc, Mutex};

use crate::db_reads::{Column, Records, SubChunkIndex};
use crate::error::{Result, WorldError};
use crate::keys::ChunkKeyTag;
use crate::keys::{ChunkKey, Dimension};
use crate::PreviewColumnCache;

pub type ColumnRecords = HashMap<(i32, i32), Vec<(Vec<u8>, Vec<u8>)>>;

// The native scene budget is split evenly between decoded columns and final
// region meshes (the other half lives in the desktop session cache).
const PREVIEW_CACHE_BYTE_BUDGET: usize = 128 * 1024 * 1024;

/// Requests serviced by the owner thread.
pub(crate) enum DbRequest {
    Get {
        key: Vec<u8>,
        response: mpsc::Sender<Result<Option<Vec<u8>>>>,
    },
    GetMany {
        keys: Vec<Vec<u8>>,
        response: mpsc::Sender<Result<Records>>,
    },
    /// List the keys of sub-chunks; see [`crate::db_reads::scan_sub_chunk_keys`].
    ScanSubChunks {
        next: Arc<AtomicUsize>,
        response: mpsc::Sender<Result<Vec<(ChunkKey, bool)>>>,
    },
    /// Have records in memory in place of the stored ones.
    Put {
        records: Records,
        response: mpsc::Sender<Result<()>>,
    },
    /// Close the database, even if a [`SubChunkReader`] is still there.
    Close,
}

/// Cloneable, lock-free handle for reading sub-chunk records from the
/// database owner thread without holding a session mutex across I/O.
#[derive(Clone)]
pub struct SubChunkReader {
    requests: mpsc::Sender<DbRequest>,
    index: Arc<SubChunkIndex>,
}

impl SubChunkReader {
    pub fn load_sub_chunk_records(
        &self,
        columns: &[(i32, i32)],
        dimension: Dimension,
    ) -> Result<ColumnRecords> {
        if columns.is_empty() {
            return Ok(ColumnRecords::new());
        }
        let keys: Vec<Vec<u8>> = columns
            .iter()
            .flat_map(|(x, z)| {
                self.index
                    .get(&(dimension, *x, *z))
                    .into_iter()
                    .flat_map(|column| &column.heights)
                    .filter_map(move |sub_chunk_y| {
                        ChunkKey::build(
                            *x,
                            *z,
                            dimension,
                            ChunkKeyTag::SubChunkPrefix,
                            Some(*sub_chunk_y),
                        )
                        .ok()
                    })
            })
            .collect();
        if keys.is_empty() {
            return Ok(ColumnRecords::new());
        }
        let (response_tx, response_rx) = mpsc::channel();
        self.requests
            .send(DbRequest::GetMany {
                keys,
                response: response_tx,
            })
            .map_err(|_| world_db_gone())?;
        let mut found = ColumnRecords::new();
        let records = response_rx.recv().map_err(|_| world_db_dropped())??;
        for (key, value) in records {
            let Ok(parsed) = ChunkKey::parse(&key) else {
                continue;
            };
            found
                .entry((parsed.x, parsed.z))
                .or_default()
                .push((key, value));
        }
        Ok(found)
    }
}

/// Exclusive access to a world, held as LevelDB does so that neither the game nor
/// another Salp changes the world at the same time.
pub(crate) struct WorldLock {
    directory: PathBuf,
    _file: std::fs::File,
}

impl WorldLock {
    pub(crate) fn acquire(directory: &Path) -> Result<Self> {
        require_db_directory(directory)?;
        let directory = directory
            .canonicalize()
            .map_err(|error| WorldError::from_io(directory, error))?;
        let path = directory.join("LOCK");
        let file = std::fs::OpenOptions::new()
            .create(true)
            .truncate(false)
            .write(true)
            .open(&path)
            .map_err(|error| WorldError::from_io(path.clone(), error))?;
        try_lock(&file).map_err(|error| match error {
            std::fs::TryLockError::WouldBlock => WorldError::Io {
                path: directory.clone(),
                message: "the world is open in another program".into(),
            },
            std::fs::TryLockError::Error(error) => WorldError::from_io(path, error),
        })?;
        Ok(Self {
            directory,
            _file: file,
        })
    }

    pub(crate) fn directory(&self) -> &Path {
        &self.directory
    }

    /// Add records to the world. They are on the disk once this returns, and a
    /// crash leaves all of them or none.
    pub(crate) fn append(&self, records: &[(Vec<u8>, Vec<u8>)]) -> Result<()> {
        if records.is_empty() {
            return Ok(());
        }
        crate::db_files::append_records(&self.directory, records)
    }
}

/// Whether a program, such as Minecraft, has the world with this `db`
/// directory open. Creates nothing; `false` where that can't be told.
pub(crate) fn is_open(directory: &Path) -> bool {
    let open = |path: &Path| std::fs::OpenOptions::new().write(true).open(path);
    match open(&directory.join("LOCK")) {
        Ok(file) => {
            if matches!(try_lock(&file), Err(std::fs::TryLockError::WouldBlock)) {
                return true;
            }
        }
        Err(error) if shared_by_nobody(&error) => return true,
        Err(_) => {}
    }
    // On Windows LevelDB also lets nobody write to the files it writes to.
    cfg!(windows)
        && std::fs::read_dir(directory)
            .into_iter()
            .flatten()
            .flatten()
            .map(|entry| entry.path())
            .filter(|path| {
                let name = path.file_name().unwrap_or_default().to_string_lossy();
                name.starts_with("MANIFEST-") || name.ends_with(".log")
            })
            .any(|path| open(&path).is_err_and(|error| shared_by_nobody(&error)))
}

/// Windows refuses to open a file that a program keeps for itself.
fn shared_by_nobody(error: &std::io::Error) -> bool {
    const ERROR_SHARING_VIOLATION: i32 = 32;
    const ERROR_LOCK_VIOLATION: i32 = 33;
    cfg!(windows)
        && matches!(
            error.raw_os_error(),
            Some(ERROR_SHARING_VIOLATION | ERROR_LOCK_VIOLATION)
        )
}

#[cfg(not(target_os = "linux"))]
fn try_lock(file: &std::fs::File) -> std::result::Result<(), std::fs::TryLockError> {
    file.try_lock()
}

/// LevelDB locks with `fcntl` on Linux, which does not see the `flock` of
/// [`std::fs::File::try_lock`]. This kind of lock conflicts with that of LevelDB, and
/// also with another one of this process.
#[cfg(target_os = "linux")]
fn try_lock(file: &std::fs::File) -> std::result::Result<(), std::fs::TryLockError> {
    use nix::errno::Errno;
    use nix::fcntl::{fcntl, FcntlArg};
    use nix::libc;
    let whole_file = libc::flock {
        l_type: libc::F_WRLCK as libc::c_short,
        l_whence: libc::SEEK_SET as libc::c_short,
        l_start: 0,
        l_len: 0,
        l_pid: 0,
    };
    match fcntl(file, FcntlArg::F_OFD_SETLK(&whole_file)) {
        Ok(_) => Ok(()),
        Err(Errno::EAGAIN | Errno::EACCES) => Err(std::fs::TryLockError::WouldBlock),
        Err(error) => Err(std::fs::TryLockError::Error(error.into())),
    }
}

/// A handle to one world's `db` directory.
pub struct WorldDb {
    requests: mpsc::Sender<DbRequest>,
    /// Why this world is read only.
    damage: Option<String>,
    /// Present if committed records belong into the files, and not only into
    /// this handle.
    lock: Option<WorldLock>,
    index: Arc<SubChunkIndex>,
    preview_cache: PreviewColumnCache<Arc<crate::chunk_preview::ChunkPreview>>,
    decoded_column_cache: PreviewColumnCache<Arc<crate::DecodedChunkColumn>>,
    /// Joined on drop via the request-channel shutdown; kept for ownership.
    _owner: Option<std::thread::JoinHandle<()>>,
}

/// Isolated native preview database.
///
/// The game deletes and replaces the files of a world while it runs, so a preview
/// reads a copy of them. All sessions share one copy, as changes of a session
/// stay in its memory. Explicit Save writes to the source separately.
pub struct WorldDbSnapshot {
    // Declared before the directory: its thread must be done with the files
    // before they are removed.
    db: WorldDb,
    _directory: Arc<tempfile::TempDir>,
    source_fingerprint: u64,
    reused_cached_index: bool,
}

struct CachedSnapshot {
    fingerprint: u64,
    directory: Arc<tempfile::TempDir>,
    index: Arc<SubChunkIndex>,
    last_used: u64,
}

#[derive(Default)]
struct SnapshotCache {
    entries: HashMap<PathBuf, CachedSnapshot>,
    clock: u64,
}

const MAX_CACHED_SNAPSHOTS: usize = 4;

/// Copies of worlds and their indexes, shared across preview opens.
///
/// Owned by the world session host (`WorldStores` / tests), never process-global.
#[derive(Default)]
pub struct WorldSnapshotCache {
    inner: Mutex<SnapshotCache>,
}

impl WorldDbSnapshot {
    pub fn open(source_db: &Path, cache: &WorldSnapshotCache) -> Result<Self> {
        Self::open_with_cache(source_db, cache, None)
    }

    /// Open an isolated preview while persisting the compact LevelDB index in
    /// an application-owned cache. Cache files never live beside the world and
    /// are keyed by the source fingerprint, preserving explicit Save/Revert.
    pub fn open_cached(
        source_db: &Path,
        cache: &WorldSnapshotCache,
        cache_root: &Path,
    ) -> Result<Self> {
        Self::open_with_cache(source_db, cache, Some(cache_root))
    }

    fn open_with_cache(
        source_db: &Path,
        cache: &WorldSnapshotCache,
        cache_root: Option<&Path>,
    ) -> Result<Self> {
        require_db_directory(source_db)?;
        let source_db = source_db
            .canonicalize()
            .map_err(|error| WorldError::from_io(source_db.to_owned(), error))?;
        let fingerprint = db_source_fingerprint(&source_db)?;
        let mut cache = cache.inner.lock().map_err(|_| WorldError::Io {
            path: source_db.clone(),
            message: "world snapshot cache lock is poisoned".into(),
        })?;
        cache.clock = cache.clock.wrapping_add(1);
        let now = cache.clock;
        if let Some(cached) = cache.entries.get_mut(&source_db) {
            if cached.fingerprint == fingerprint {
                cached.last_used = now;
                let directory = Arc::clone(&cached.directory);
                let index = Arc::clone(&cached.index);
                drop(cache);
                let mut db = WorldDb::open_unlocked(&directory.path().join("db"))?;
                db.index = index;
                return Ok(Self {
                    db,
                    _directory: directory,
                    source_fingerprint: fingerprint,
                    reused_cached_index: true,
                });
            }
        }
        let directory = tempfile::tempdir()
            .map_err(|error| WorldError::from_io(std::env::temp_dir(), error))?;
        let copy = directory.path().join("db");
        copy_db_directory(&source_db, &copy)?;
        let (db, reused_cached_index) = match Self::open_copy(&copy, fingerprint, cache_root) {
            Ok(opened) => opened,
            Err(error) => {
                // The rest of a damaged world is worth a look. Not cached, so that it
                // is checked again.
                let damaged = error
                    .damage()
                    .and_then(|damage| WorldDb::open_damaged(&copy, damage).ok());
                return match damaged {
                    Some(db) => Ok(Self {
                        db,
                        _directory: Arc::new(directory),
                        source_fingerprint: fingerprint,
                        reused_cached_index: false,
                    }),
                    None => Err(error),
                };
            }
        };
        let directory = Arc::new(directory);
        cache.entries.insert(
            source_db.clone(),
            CachedSnapshot {
                fingerprint,
                directory: Arc::clone(&directory),
                index: Arc::clone(&db.index),
                last_used: now,
            },
        );
        while cache.entries.len() > MAX_CACHED_SNAPSHOTS {
            let Some(oldest) = cache
                .entries
                .iter()
                .filter(|(path, _)| *path != &source_db)
                .min_by_key(|(_, entry)| entry.last_used)
                .map(|(path, _)| path.clone())
            else {
                break;
            };
            cache.entries.remove(&oldest);
        }
        Ok(Self {
            db,
            _directory: directory,
            source_fingerprint: fingerprint,
            reused_cached_index,
        })
    }

    /// Open the copy of a sound world. Returns whether its index was cached.
    fn open_copy(
        copy: &Path,
        fingerprint: u64,
        cache_root: Option<&Path>,
    ) -> Result<(WorldDb, bool)> {
        let mut db = WorldDb::open_unlocked(copy)?;
        if let Some(index) =
            cache_root.and_then(|root| read_persistent_index(root, fingerprint).ok().flatten())
        {
            db.index = Arc::new(index);
            return Ok((db, true));
        }
        db.index_sub_chunks(copy)?;
        if let Some(root) = cache_root {
            let _ = write_persistent_index(root, fingerprint, &db.index);
        }
        Ok((db, false))
    }

    /// Whether the files of the source are the ones this preview was made of.
    pub(crate) fn matches_source(&self, source_db: &Path) -> bool {
        db_source_fingerprint(source_db).is_ok_and(|found| found == self.source_fingerprint)
    }

    /// Take the source for the one this preview was made of. The caller saved
    /// records to it, and nothing else changed it since
    /// [`Self::matches_source`].
    pub(crate) fn mark_source(&mut self, source_db: &Path) {
        if let Ok(fingerprint) = db_source_fingerprint(source_db) {
            self.source_fingerprint = fingerprint;
        }
    }

    /// Whether this session avoided both the source copy and LevelDB index scan.
    pub fn reused_cached_index(&self) -> bool {
        self.reused_cached_index
    }
}

const PERSISTENT_INDEX_MAGIC: &[u8; 4] = b"SWI2";
const MAX_PERSISTENT_INDEX_COLUMNS: usize = 16 * 1024 * 1024;

fn persistent_index_path(root: &Path, fingerprint: u64) -> PathBuf {
    root.join(format!("{fingerprint:016x}.idx"))
}

fn read_persistent_index(root: &Path, fingerprint: u64) -> Result<Option<SubChunkIndex>> {
    let path = persistent_index_path(root, fingerprint);
    let bytes = match std::fs::read(&path) {
        Ok(bytes) => bytes,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(WorldError::from_io(path, error)),
    };
    let mut offset = 0usize;
    let take = |offset: &mut usize, count: usize| -> Option<&[u8]> {
        let end = offset.checked_add(count)?;
        let value = bytes.get(*offset..end)?;
        *offset = end;
        Some(value)
    };
    if take(&mut offset, 4) != Some(PERSISTENT_INDEX_MAGIC.as_slice()) {
        return Ok(None);
    }
    let stored_fingerprint = u64::from_le_bytes(
        take(&mut offset, 8)
            .and_then(|value| value.try_into().ok())
            .ok_or_else(|| WorldError::Io {
                path: path.clone(),
                message: "cached world index is truncated".into(),
            })?,
    );
    if stored_fingerprint != fingerprint {
        return Ok(None);
    }
    let count = u32::from_le_bytes(
        take(&mut offset, 4)
            .and_then(|value| value.try_into().ok())
            .ok_or_else(|| WorldError::Io {
                path: path.clone(),
                message: "cached world index is truncated".into(),
            })?,
    ) as usize;
    if count > MAX_PERSISTENT_INDEX_COLUMNS {
        return Ok(None);
    }
    let mut index = SubChunkIndex::with_capacity(count);
    for _ in 0..count {
        let dimension = i32::from_le_bytes(
            take(&mut offset, 4)
                .and_then(|value| value.try_into().ok())
                .ok_or_else(|| WorldError::Io {
                    path: path.clone(),
                    message: "cached world index is truncated".into(),
                })?,
        );
        let x = i32::from_le_bytes(
            take(&mut offset, 4)
                .and_then(|value| value.try_into().ok())
                .ok_or_else(|| WorldError::Io {
                    path: path.clone(),
                    message: "cached world index is truncated".into(),
                })?,
        );
        let z = i32::from_le_bytes(
            take(&mut offset, 4)
                .and_then(|value| value.try_into().ok())
                .ok_or_else(|| WorldError::Io {
                    path: path.clone(),
                    message: "cached world index is truncated".into(),
                })?,
        );
        let subchunk_count = u16::from_le_bytes(
            take(&mut offset, 2)
                .and_then(|value| value.try_into().ok())
                .ok_or_else(|| WorldError::Io {
                    path: path.clone(),
                    message: "cached world index is truncated".into(),
                })?,
        ) as usize;
        let ys = take(&mut offset, subchunk_count).ok_or_else(|| WorldError::Io {
            path: path.clone(),
            message: "cached world index is truncated".into(),
        })?;
        index.insert(
            (Dimension::from_raw(dimension), x, z),
            Column {
                heights: ys.iter().map(|value| *value as i8).collect(),
                mismatch: false,
            },
        );
    }
    if offset != bytes.len() {
        return Ok(None);
    }
    Ok(Some(index))
}

fn write_persistent_index(root: &Path, fingerprint: u64, index: &SubChunkIndex) -> Result<()> {
    std::fs::create_dir_all(root).map_err(|error| WorldError::from_io(root.to_owned(), error))?;
    let path = persistent_index_path(root, fingerprint);
    let temporary = path.with_extension(format!("idx.{}.tmp", std::process::id()));
    let mut entries: Vec<_> = index.iter().collect();
    entries.sort_by_key(|((dimension, x, z), _)| (dimension.raw(), *x, *z));
    let mut bytes = Vec::with_capacity(16 + index.len() * 20);
    bytes.extend_from_slice(PERSISTENT_INDEX_MAGIC);
    bytes.extend_from_slice(&fingerprint.to_le_bytes());
    bytes.extend_from_slice(&(entries.len() as u32).to_le_bytes());
    for ((dimension, x, z), column) in entries {
        if column.mismatch {
            return Ok(());
        }
        let ys = &column.heights;
        bytes.extend_from_slice(&dimension.raw().to_le_bytes());
        bytes.extend_from_slice(&x.to_le_bytes());
        bytes.extend_from_slice(&z.to_le_bytes());
        bytes.extend_from_slice(&(ys.len() as u16).to_le_bytes());
        bytes.extend(ys.iter().map(|value| *value as u8));
    }
    std::fs::write(&temporary, bytes)
        .map_err(|error| WorldError::from_io(temporary.clone(), error))?;
    std::fs::rename(&temporary, &path).map_err(|error| WorldError::from_io(path, error))?;
    Ok(())
}

fn db_source_fingerprint(source: &Path) -> Result<u64> {
    // The log and the manifest are small and read in full to open the database
    // anyway, so their contents count. The tables hold the rest of the world:
    // LevelDB never changes one, and size and time show what else did.
    let mut hasher = std::collections::hash_map::DefaultHasher::new();
    let mut entries = std::fs::read_dir(source)
        .map_err(|error| WorldError::from_io(source.to_owned(), error))?
        .collect::<std::result::Result<Vec<_>, _>>()
        .map_err(|error| WorldError::from_io(source.to_owned(), error))?;
    entries.sort_by_key(std::fs::DirEntry::file_name);
    for entry in entries {
        let name = entry.file_name();
        // Never a part of the world.
        if name == "LOCK" {
            continue;
        }
        name.hash(&mut hasher);
        let name = name.to_string_lossy();
        if name == "CURRENT" || name.starts_with("MANIFEST-") || name.ends_with(".log") {
            let path = entry.path();
            std::fs::read(&path)
                .map_err(|error| WorldError::from_io(path, error))?
                .hash(&mut hasher);
        } else if name.ends_with(".ldb") || name.ends_with(".sst") {
            // The game may have deleted it by now.
            let metadata = entry.metadata().ok();
            metadata
                .map(|metadata| (metadata.len(), metadata.modified().ok()))
                .hash(&mut hasher);
        }
    }
    Ok(hasher.finish())
}

impl Deref for WorldDbSnapshot {
    type Target = WorldDb;

    fn deref(&self) -> &Self::Target {
        &self.db
    }
}

impl DerefMut for WorldDbSnapshot {
    fn deref_mut(&mut self) -> &mut Self::Target {
        &mut self.db
    }
}

fn require_db_directory(path: &Path) -> Result<()> {
    let metadata = std::fs::metadata(path).map_err(|error| WorldError::from_io(path, error))?;
    if !metadata.is_dir() {
        return Err(WorldError::from_io(
            path,
            std::io::Error::new(
                std::io::ErrorKind::NotADirectory,
                "world db path is not a directory",
            ),
        ));
    }
    Ok(())
}

fn copy_db_directory(source: &Path, destination: &Path) -> Result<()> {
    std::fs::create_dir_all(destination)
        .map_err(|error| WorldError::from_io(destination.to_owned(), error))?;
    for entry in
        std::fs::read_dir(source).map_err(|error| WorldError::from_io(source.to_owned(), error))?
    {
        let entry = entry.map_err(|error| WorldError::from_io(source.to_owned(), error))?;
        let source_path = entry.path();
        let destination_path = destination.join(entry.file_name());
        let metadata = std::fs::symlink_metadata(&source_path)
            .map_err(|error| WorldError::from_io(source_path.clone(), error))?;
        if metadata.file_type().is_symlink() {
            return Err(WorldError::Io {
                path: source_path,
                message: "world db snapshots do not follow symbolic links".into(),
            });
        }
        if metadata.is_dir() {
            copy_db_directory(&source_path, &destination_path)?;
        } else if metadata.is_file() && entry.file_name() != "LOCK" {
            reflink_copy::reflink_or_copy(&source_path, &destination_path)
                .map_err(|error| WorldError::from_io(source_path, error))?;
        }
    }
    Ok(())
}

impl WorldDb {
    /// Open `db_path` (a world's `db` directory) to read and to commit to it.
    /// Nothing but [`Self::commit_staged_records`] changes its files.
    pub fn open(db_path: &Path) -> Result<Self> {
        let lock = WorldLock::acquire(db_path)?;
        let mut db = Self::open_unlocked(lock.directory())?;
        db.index_sub_chunks(lock.directory())?;
        db.lock = Some(lock);
        Ok(db)
    }

    /// Open a database to read it, without its index. Changes stay in memory.
    pub(crate) fn open_unlocked(db_path: &Path) -> Result<Self> {
        Self::open_owned(db_path, None)
    }

    /// Open what can still be read of a damaged database, which can't be changed.
    fn open_damaged(db_path: &Path, damage: String) -> Result<Self> {
        let mut db = Self::open_owned(db_path, Some(damage))?;
        db.index_sub_chunks(db_path)?;
        Ok(db)
    }

    fn open_owned(db_path: &Path, damage: Option<String>) -> Result<Self> {
        let accept_damage = damage.is_some();
        let path = db_path
            .canonicalize()
            .map_err(|error| WorldError::from_io(db_path, error))?;
        let (requests, request_receiver) = mpsc::channel::<DbRequest>();
        let (opened_sender, opened) = mpsc::channel::<Result<()>>();

        // The DB handle is !Send so it must be constructed on the owner.
        let owner = std::thread::Builder::new()
            .name("salp-world-db".into())
            .spawn(move || {
                let disk = std::rc::Rc::new(rusty_leveldb::PosixDiskEnv::new());
                match crate::db_env::open_database(disk, &path, accept_damage) {
                    Ok(database) => {
                        let _ = opened_sender.send(Ok(()));
                        serve(database, &request_receiver);
                    }
                    Err(error) => {
                        let _ = opened_sender.send(Err(error));
                    }
                }
            })
            .map_err(|error| WorldError::Io {
                path: db_path.to_owned(),
                message: format!("spawning world database thread failed: {error}"),
            })?;
        opened.recv().map_err(|_| WorldError::Damaged {
            path: db_path.to_owned(),
            message: "it could not be opened".into(),
        })??;
        Ok(Self {
            requests,
            damage,
            lock: None,
            index: Arc::new(SubChunkIndex::new()),
            preview_cache: PreviewColumnCache::new(PREVIEW_CACHE_BYTE_BUDGET),
            decoded_column_cache: PreviewColumnCache::new(PREVIEW_CACHE_BYTE_BUDGET),
            _owner: Some(owner),
        })
    }

    /// What is damaged, if this world can only be read.
    pub fn damage(&self) -> Option<&str> {
        self.damage.as_deref()
    }

    /// Fail if this world can only be read.
    pub fn require_writable(&self) -> Result<()> {
        match &self.damage {
            Some(message) => Err(WorldError::ReadOnly {
                message: message.clone(),
            }),
            None => Ok(()),
        }
    }

    /// Read a record for a selection or edit only if its column has unambiguous heights.
    pub fn get_for_edit(&self, key: &[u8]) -> Result<Option<Vec<u8>>> {
        crate::db_reads::check_edit_column(&self.index, key)?;
        self.get(key)
    }

    /// Fetch the raw record stored under `key`, if present.
    pub fn get(&self, key: &[u8]) -> Result<Option<Vec<u8>>> {
        let (response_tx, response_rx) = mpsc::channel();
        self.requests
            .send(DbRequest::Get {
                key: key.to_vec(),
                response: response_tx,
            })
            .map_err(|_| world_db_gone())?;
        response_rx.recv().map_err(|_| world_db_dropped())?
    }

    pub(crate) fn get_many(&self, keys: &[Vec<u8>]) -> Result<Vec<(Vec<u8>, Vec<u8>)>> {
        let (response_tx, response_rx) = mpsc::channel();
        self.requests
            .send(DbRequest::GetMany {
                keys: keys.to_vec(),
                response: response_tx,
            })
            .map_err(|_| world_db_gone())?;
        response_rx.recv().map_err(|_| world_db_dropped())?
    }

    /// Find out which sub-chunks the files in `directory` have, right after
    /// opening them and so before anything is changed in memory.
    ///
    /// That inflates every block. In a large world other threads help, each with
    /// a handle of its own, as nothing changes the files.
    fn index_sub_chunks(&mut self, directory: &Path) -> Result<()> {
        const BYTES_PER_THREAD: u64 = 2 << 20;
        let directory = directory
            .canonicalize()
            .map_err(|error| WorldError::from_io(directory, error))?;
        let bytes: u64 = std::fs::read_dir(&directory)
            .map_err(|error| WorldError::from_io(directory.clone(), error))?
            .filter_map(|entry| entry.ok()?.metadata().ok())
            .map(|metadata| metadata.len())
            .sum();
        let cores = std::thread::available_parallelism().map_or(1, usize::from);
        let threads = (bytes / BYTES_PER_THREAD).clamp(1, cores.min(8) as u64);
        // Threads share the work by seeking, which misses records near damaged ones.
        let helpers = match self.damage {
            Some(_) => 0,
            None => threads as usize - 1,
        };
        let keys = self.scan_sub_chunk_keys(&directory, helpers)?;
        self.index = Arc::new(sub_chunk_index(&keys));
        Ok(())
    }

    /// The keys of all sub-chunks, in no order, read with `helpers` more threads.
    /// `directory` must be canonical.
    fn scan_sub_chunk_keys(
        &self,
        directory: &Path,
        helpers: usize,
    ) -> Result<Vec<(ChunkKey, bool)>> {
        let next = Arc::new(AtomicUsize::new(0));
        let (response, own) = mpsc::channel();
        self.requests
            .send(DbRequest::ScanSubChunks {
                next: Arc::clone(&next),
                response,
            })
            .map_err(|_| world_db_gone())?;
        let help = || {
            let disk = std::rc::Rc::new(rusty_leveldb::PosixDiskEnv::new());
            let mut database = crate::db_env::open_database(disk, directory, false)?;
            crate::db_reads::scan_sub_chunk_keys(&mut database.db, &database.damage, &next)
        };
        std::thread::scope(|scope| {
            let helpers: Vec<_> = (0..helpers).map(|_| scope.spawn(help)).collect();
            let mut keys = own.recv().map_err(|_| world_db_dropped())??;
            for helper in helpers {
                keys.extend(helper.join().map_err(|_| world_db_dropped())??);
            }
            Ok(keys)
        })
    }

    pub fn list_sub_chunk_columns(&self, dimension: Option<Dimension>) -> Vec<((i32, i32), u32)> {
        Self::list_sub_chunk_columns_from_index(self.index.as_ref(), dimension)
    }

    /// Whether the retained index contains at least one sub-chunk for a
    /// column. Streaming metadata and edit overlays use this without touching
    /// LevelDB or materializing the complete world column list.
    pub fn has_sub_chunk_column(&self, dimension: Dimension, x: i32, z: i32) -> bool {
        self.index.contains_key(&(dimension, x, z))
    }

    /// Compact dimension-aware column entries used to build the session's
    /// paged spatial index once at open time.
    pub fn indexed_sub_chunk_columns(
        &self,
    ) -> impl Iterator<Item = (Dimension, i32, i32, u32)> + '_ {
        self.index
            .iter()
            .map(|((dimension, x, z), keys)| (*dimension, *x, *z, keys.heights.len() as u32))
    }

    /// Clone a lightweight reader that talks to the DB thread without holding
    /// the session lock during LevelDB reads.
    pub fn sub_chunk_reader(&self) -> SubChunkReader {
        SubChunkReader {
            requests: self.requests.clone(),
            index: Arc::clone(&self.index),
        }
    }

    pub fn load_sub_chunk_records(
        &self,
        columns: &[(i32, i32)],
        dimension: Dimension,
    ) -> Result<ColumnRecords> {
        self.sub_chunk_reader()
            .load_sub_chunk_records(columns, dimension)
    }

    pub fn cached_preview(
        &mut self,
        dimension: Dimension,
        x: i32,
        z: i32,
    ) -> Option<Arc<crate::chunk_preview::ChunkPreview>> {
        self.preview_cache.get(dimension, x, z)
    }

    pub fn cache_preview(
        &mut self,
        dimension: Dimension,
        x: i32,
        z: i32,
        preview: impl Into<Arc<crate::chunk_preview::ChunkPreview>>,
    ) {
        self.preview_cache.insert(dimension, x, z, preview.into());
    }

    pub fn cached_decoded_column(
        &mut self,
        dimension: Dimension,
        x: i32,
        z: i32,
    ) -> Option<Arc<crate::DecodedChunkColumn>> {
        self.decoded_column_cache.get(dimension, x, z)
    }
    pub fn cache_decoded_column(
        &mut self,
        dimension: Dimension,
        x: i32,
        z: i32,
        column: Arc<crate::DecodedChunkColumn>,
    ) {
        self.decoded_column_cache.insert(dimension, x, z, column);
    }

    pub fn invalidate_preview_columns(
        &mut self,
        dimension: Dimension,
        columns: &HashSet<(i32, i32)>,
    ) {
        self.preview_cache.invalidate_columns(dimension, columns);
        self.decoded_column_cache
            .invalidate_columns(dimension, columns);
    }

    pub(crate) fn list_sub_chunk_columns_from_index(
        index: &SubChunkIndex,
        dimension: Option<Dimension>,
    ) -> Vec<((i32, i32), u32)> {
        let mut columns: Vec<_> = index
            .iter()
            .filter(|((entry_dimension, _, _), _)| {
                dimension.is_none_or(|wanted| *entry_dimension == wanted)
            })
            .map(|((_, x, z), keys)| ((*x, *z), keys.heights.len() as u32))
            .collect();
        columns.sort_by_key(|left| left.0);
        columns
    }

    /// Commit records prepared in a retained editor session. Callers must
    /// derive these bytes through the shared edit engine; this method keeps
    /// the actual world write behind an explicit Save boundary.
    pub(crate) fn commit_staged_records(&mut self, records: &[(Vec<u8>, Vec<u8>)]) -> Result<()> {
        if records.is_empty() {
            return Ok(());
        }
        self.require_writable()?;
        if let Some(lock) = &self.lock {
            lock.append(records)?;
        }
        let (response_tx, response_rx) = mpsc::channel();
        self.requests
            .send(DbRequest::Put {
                records: records.to_vec(),
                response: response_tx,
            })
            .map_err(|_| world_db_gone())?;
        response_rx.recv().map_err(|_| world_db_dropped())??;
        self.index_records(records);
        Ok(())
    }

    /// Add the sub-chunks among committed records to the index.
    fn index_records(&mut self, records: &[(Vec<u8>, Vec<u8>)]) {
        let index = Arc::make_mut(&mut self.index);
        for (key, bytes) in records {
            let Ok(parsed) = ChunkKey::parse(key) else {
                continue;
            };
            let (ChunkKeyTag::SubChunkPrefix, Some(y)) = (parsed.tag, parsed.sub_chunk_index)
            else {
                continue;
            };
            let column = index
                .entry((parsed.dimension, parsed.x, parsed.z))
                .or_default();
            column.mismatch |= crate::subchunk::check_height(bytes, y).is_err();
            if let Err(at) = column.heights.binary_search(&y) {
                column.heights.insert(at, y);
            }
        }
    }
}

/// The heights of the sub-chunks of each column, in order.
fn sub_chunk_index(keys: &[(ChunkKey, bool)]) -> SubChunkIndex {
    let mut index = SubChunkIndex::new();
    for (parsed, mismatch) in keys {
        let column = index
            .entry((parsed.dimension, parsed.x, parsed.z))
            .or_default();
        column.mismatch |= *mismatch;
        column.heights.push(parsed.sub_chunk_index.unwrap());
    }
    for column in index.values_mut() {
        column.heights.sort_unstable();
        column.heights.dedup();
    }
    index
}

/// Answer requests until the database is closed.
fn serve(database: crate::db_env::OpenDatabase, requests: &mpsc::Receiver<DbRequest>) {
    let crate::db_env::OpenDatabase { mut db, damage, .. } = database;
    while let Ok(request) = requests.recv() {
        match request {
            DbRequest::Get { key, response } => {
                let _ = response.send(crate::db_reads::read_record(&mut db, &damage, &key));
            }
            DbRequest::GetMany { keys, response } => {
                let _ = response.send(crate::db_reads::read_records(&mut db, &damage, keys));
            }
            DbRequest::ScanSubChunks { next, response } => {
                let _ = response.send(crate::db_reads::scan_sub_chunk_keys(
                    &mut db, &damage, &next,
                ));
            }
            DbRequest::Put { records, response } => {
                let _ = response.send(crate::db_reads::write_records(&mut db, &damage, &records));
            }
            DbRequest::Close => return,
        }
    }
}

fn world_db_gone() -> WorldError {
    WorldError::Io {
        path: PathBuf::from("world-db"),
        message: "world database thread is gone".into(),
    }
}

fn world_db_dropped() -> WorldError {
    WorldError::Io {
        path: PathBuf::from("world-db"),
        message: "world database thread dropped the response".into(),
    }
}

impl Drop for WorldDb {
    /// Wait until the database is closed. Reads that come later fail.
    fn drop(&mut self) {
        let _ = self.requests.send(DbRequest::Close);
        if let Some(owner) = self._owner.take() {
            let _ = owner.join();
        }
    }
}

#[cfg(test)]
mod tests {

    #[test]
    fn database_preflight_keeps_missing_and_wrong_kind_errors() {
        let temp = tempfile::tempdir().unwrap();
        let missing = temp.path().join("missing");
        let file = temp.path().join("file");
        std::fs::write(&file, b"preserve").unwrap();
        for (path, code) in [
            (missing, salp_protocol::ErrorCode::NotFound),
            (file.clone(), salp_protocol::ErrorCode::InvalidInput),
        ] {
            let error = match super::WorldDb::open(&path) {
                Err(error) => error,
                Ok(_) => panic!("invalid source database opened"),
            };
            let error: salp_protocol::HostError = error.into();
            assert_eq!(error.code, code);
            assert_eq!(error.paths, [path.display().to_string()]);
        }
        assert_eq!(std::fs::read(file).unwrap(), b"preserve");
    }
    use super::*;
    use crate::chunk_preview::ChunkPreview;
    use salp_bedrock_formats::structure::{McStructureBlock, McStructureSize};

    fn preview(x: i32) -> ChunkPreview {
        ChunkPreview {
            x,
            z: 0,
            dimension: Dimension::Overworld,
            y_base: 0,
            layer_count: 1,
            palette: vec![McStructureBlock::air()],
            quads: Vec::new(),
            pick_blocks: Vec::new(),
            size: McStructureSize {
                x: 16,
                y: 16,
                z: 16,
            },
        }
    }

    #[test]
    fn preview_cache_evicts_oldest_and_refreshes_recency() {
        let directory = tempfile::tempdir().unwrap();
        let mut db = WorldDb::open(directory.path()).unwrap();
        db.preview_cache
            .set_budget(preview(0).estimated_bytes() * 2);
        db.cache_preview(Dimension::Overworld, 0, 0, preview(0));
        db.cache_preview(Dimension::Overworld, 1, 0, preview(1));
        assert!(db.cached_preview(Dimension::Overworld, 0, 0).is_some());
        db.cache_preview(Dimension::Overworld, 2, 0, preview(2));
        assert!(db.cached_preview(Dimension::Overworld, 1, 0).is_none());
        assert!(db.cached_preview(Dimension::Overworld, 0, 0).is_some());
    }

    #[test]
    fn snapshot_reuses_fingerprinted_files_and_index_without_touching_source() {
        let directory = tempfile::tempdir().unwrap();
        let source = directory.path().join("db");
        std::fs::create_dir_all(&source).unwrap();
        drop(WorldDb::open(&source).unwrap());
        let before = db_source_fingerprint(&source).unwrap();
        let cache = WorldSnapshotCache::default();

        let first = WorldDbSnapshot::open(&source, &cache).unwrap();
        assert!(!first.reused_cached_index());
        drop(first);
        assert_eq!(db_source_fingerprint(&source).unwrap(), before);

        let second = WorldDbSnapshot::open(&source, &cache).unwrap();
        assert!(second.reused_cached_index());
        drop(second);
        assert_eq!(db_source_fingerprint(&source).unwrap(), before);
    }

    #[test]
    fn persistent_index_round_trips_compact_dimension_entries() {
        let directory = tempfile::tempdir().unwrap();
        let mut index = SubChunkIndex::new();
        index.insert(
            (Dimension::Overworld, -7, 9),
            Column {
                heights: vec![-4, 0, 12],
                mismatch: false,
            },
        );
        index.insert(
            (Dimension::Custom(17), 3, -2),
            Column {
                heights: vec![1],
                mismatch: false,
            },
        );
        write_persistent_index(directory.path(), 42, &index).unwrap();
        assert_eq!(
            read_persistent_index(directory.path(), 42).unwrap(),
            Some(index)
        );
        assert!(read_persistent_index(directory.path(), 41)
            .unwrap()
            .is_none());
    }
}

/// What happens to the files of a world, on disk.
#[cfg(test)]
mod file_tests {
    use super::*;
    use std::collections::BTreeMap;

    fn sub_chunk_key(x: i32, y: i8) -> Vec<u8> {
        ChunkKey::build(
            x,
            0,
            Dimension::Overworld,
            ChunkKeyTag::SubChunkPrefix,
            Some(y),
        )
        .unwrap()
    }

    fn files(directory: &Path) -> BTreeMap<String, Vec<u8>> {
        std::fs::read_dir(directory)
            .unwrap()
            .map(|entry| entry.unwrap())
            .filter(|entry| entry.file_name() != "LOCK")
            .map(|entry| {
                let name = entry.file_name().into_string().unwrap();
                (name, std::fs::read(entry.path()).unwrap())
            })
            .collect()
    }

    /// A database as the game leaves one: tables, a manifest and a log.
    fn world_with_tables() -> (tempfile::TempDir, PathBuf) {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("db");
        let options = || rusty_leveldb::Options {
            write_buffer_size: 20_000,
            reuse_logs: false,
            ..Default::default()
        };
        let mut db = rusty_leveldb::DB::open(&path, options()).unwrap();
        for x in 0..40 {
            for y in 0..4 {
                let value = vec![(x * 4) as u8 + y as u8; 1_000];
                db.put(&sub_chunk_key(x, y), &value).unwrap();
            }
        }
        db.flush().unwrap();
        drop(db);
        // Left over from a write that the manifest never came to mention.
        std::fs::write(path.join("000001.ldb"), b"left over").unwrap();
        assert!(
            files(&path)
                .keys()
                .filter(|name| name.ends_with("ldb"))
                .count()
                > 2
        );
        (directory, path)
    }

    fn largest_table(path: &Path) -> PathBuf {
        let (name, _) = files(path)
            .into_iter()
            .filter(|(name, _)| name.ends_with("ldb"))
            .max_by_key(|(_, bytes)| bytes.len())
            .unwrap();
        path.join(name)
    }

    fn message<T>(result: Result<T>) -> String {
        match result {
            Ok(_) => panic!("the damaged database was accepted"),
            Err(error) => error.to_string(),
        }
    }

    #[test]
    fn a_save_adds_one_log_and_leaves_all_other_files_alone() {
        let (_directory, path) = world_with_tables();
        let before = files(&path);
        let mut db = WorldDb::open(&path).unwrap();
        assert_eq!(files(&path), before, "opening changed the world");
        // Larger than a block of the log.
        let large = vec![7; 100_000];
        db.commit_staged_records(&[
            (sub_chunk_key(3, 1), b"changed".to_vec()),
            (sub_chunk_key(90, 0), large.clone()),
        ])
        .unwrap();
        db.commit_staged_records(&[(sub_chunk_key(3, 2), b"again".to_vec())])
            .unwrap();
        assert_eq!(
            db.get(&sub_chunk_key(3, 1)).unwrap(),
            Some(b"changed".to_vec())
        );
        drop(db);

        let mut after = files(&path);
        after.retain(|name, _| !before.contains_key(name));
        assert_eq!(after.len(), 2);
        assert!(after.keys().all(|name| name.ends_with(".log")));
        assert!(before
            .iter()
            .all(|(name, bytes)| files(&path)[name] == *bytes));

        let check = |found: &mut dyn FnMut(&[u8]) -> Option<Vec<u8>>| {
            assert_eq!(found(&sub_chunk_key(3, 0)), Some(vec![12; 1_000]));
            assert_eq!(found(&sub_chunk_key(3, 1)), Some(b"changed".to_vec()));
            assert_eq!(found(&sub_chunk_key(3, 2)), Some(b"again".to_vec()));
            assert_eq!(found(&sub_chunk_key(90, 0)), Some(large.clone()));
        };
        let db = WorldDb::open(&path).unwrap();
        check(&mut |key| db.get(key).unwrap());
        drop(db);
        // The library on its own, as it stands in for the game here.
        let mut db = rusty_leveldb::DB::open(&path, rusty_leveldb::Options::default()).unwrap();
        check(&mut |key| crate::db_reads::read_record(&mut db, &Default::default(), key).unwrap());
    }

    #[test]
    fn a_first_save_starts_a_database() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path();
        let mut db = WorldDb::open(path).unwrap();
        assert!(files(path).is_empty());
        db.commit_staged_records(&[(b"key".to_vec(), b"value".to_vec())])
            .unwrap();
        drop(db);
        let db = WorldDb::open(path).unwrap();
        assert_eq!(db.get(b"key").unwrap(), Some(b"value".to_vec()));
        drop(db);
        let mut db = rusty_leveldb::DB::open(path, rusty_leveldb::Options::default()).unwrap();
        assert_eq!(db.get(b"key").as_deref(), Some(b"value".as_slice()));
    }

    #[test]
    fn a_complete_final_log_record_with_a_bad_checksum_prevents_writes() {
        // Like all NBT, a sub-chunk ends in a zero.
        for value in [b"value".to_vec(), [vec![7; 1_000], vec![0; 2]].concat()] {
            let directory = tempfile::tempdir().unwrap();
            let path = directory.path();
            let records = [(b"key".to_vec(), value)];
            crate::db_files::append_records(path, &records).unwrap();
            let (name, mut log) = files(path)
                .into_iter()
                .find(|(name, _)| name.ends_with(".log"))
                .unwrap();
            let at = log.len() - 5;
            log[at] ^= 1;
            std::fs::write(path.join(name), log).unwrap();

            let before = files(path);
            assert!(message(WorldDb::open(path)).contains("log cannot be read"));
            assert!(message(crate::db_files::append_records(path, &records))
                .contains("log cannot be read"));
            assert_eq!(files(path), before);
        }
    }

    #[test]
    fn closing_a_world_does_not_wait_for_a_sub_chunk_reader() {
        let (_directory, path) = world_with_tables();
        let db = WorldDb::open(&path).unwrap();
        let reader = db.sub_chunk_reader();
        let (closed, done) = mpsc::channel();
        let owner = std::thread::spawn(move || {
            drop(db);
            let _ = closed.send(());
        });
        let result = done.recv_timeout(std::time::Duration::from_secs(5));
        let read = reader.load_sub_chunk_records(&[(0, 0)], Dimension::Overworld);
        drop(reader);
        owner.join().unwrap();
        result.expect("closing blocked while a reader was alive");
        assert!(read.is_err());
        WorldDb::open(&path).unwrap();
    }

    #[test]
    fn a_save_that_was_cut_off_is_not_there_and_does_not_hide_later_ones() {
        let (_directory, path) = world_with_tables();
        let save = |value: &[u8]| {
            let mut db = WorldDb::open(&path).unwrap();
            db.commit_staged_records(&[(sub_chunk_key(3, 1), value.to_vec())])
                .unwrap();
        };
        save(&[1; 50_000]);
        let (name, log) = files(&path)
            .into_iter()
            .rfind(|(name, _)| name.ends_with(".log"))
            .unwrap();
        for length in [0, 3, 40, 32 * 1024, log.len() - 1] {
            std::fs::write(path.join(&name), &log[..length]).unwrap();
            let db = WorldDb::open(&path).unwrap();
            assert_eq!(
                db.get(&sub_chunk_key(3, 1)).unwrap(),
                Some(vec![13; 1_000]),
                "{length}"
            );
        }
        // Not cut off, but damaged where the length is.
        for length in [60_000_u16, 32_000] {
            let mut damaged = Vec::new();
            for value in [&b"one"[..], b"two"] {
                crate::db_files::write_record(&mut damaged, value);
            }
            damaged[4..6].copy_from_slice(&length.to_le_bytes());
            std::fs::write(path.join(&name), &damaged).unwrap();
            assert!(message(WorldDb::open(&path)).contains("log cannot be read"));
        }
        let mut zeros = log[..100].to_vec();
        zeros.resize(log.len(), 0);
        std::fs::write(path.join(&name), &zeros).unwrap();
        save(b"later");
        let db = WorldDb::open(&path).unwrap();
        assert_eq!(
            db.get(&sub_chunk_key(3, 1)).unwrap(),
            Some(b"later".to_vec())
        );
    }

    #[test]
    fn a_world_without_current_is_read_through_its_newest_manifest() {
        for broken in [
            None,
            Some(&b""[..]),
            Some(b"\0\0\0\0"),
            Some(b"MANIFEST-999999\n"),
        ] {
            let (_directory, path) = world_with_tables();
            let current = path.join("CURRENT");
            let original = std::fs::read(&current).unwrap();
            match broken {
                None => std::fs::remove_file(&current).unwrap(),
                Some(bytes) => std::fs::write(&current, bytes).unwrap(),
            }
            let before = files(&path);
            let snapshot = WorldDbSnapshot::open(&path, &WorldSnapshotCache::default()).unwrap();
            assert_eq!(snapshot.list_sub_chunk_columns(None).len(), 40);
            let mut db = WorldDb::open(&path).unwrap();
            assert_eq!(
                db.get(&sub_chunk_key(39, 3)).unwrap(),
                Some(vec![159; 1_000])
            );
            assert_eq!(files(&path), before);
            db.commit_staged_records(&[(b"key".to_vec(), b"value".to_vec())])
                .unwrap();
            assert_eq!(std::fs::read(&current).unwrap(), original);
            // Written first, so that a failed save is never one without `CURRENT`.
            // Linux can give two quick writes the same time.
            let written = |name: &str| path.join(name).metadata().unwrap().modified().unwrap();
            let log = files(&path)
                .into_keys()
                .rfind(|name| name.ends_with(".log"));
            assert!(written("CURRENT") <= written(&log.unwrap()));
            assert!(before
                .keys()
                .filter(|name| *name != "CURRENT")
                .all(|name| files(&path)[name] == before[name]));
        }
    }

    #[test]
    fn a_damaged_world_is_not_changed_and_only_read() {
        type Damage = fn(&Path);
        // Whether some of it can still be read, too.
        let cases: [(&str, bool, Damage); 8] = [
            ("has no manifest", false, |path| {
                for name in files(path).keys().filter(|name| name.starts_with('M')) {
                    std::fs::remove_file(path.join(name)).unwrap();
                }
            }),
            ("has no manifest", false, |path| {
                for name in files(path).keys().filter(|name| !name.ends_with("ldb")) {
                    std::fs::remove_file(path.join(name)).unwrap();
                }
            }),
            ("is missing", true, |path| {
                std::fs::remove_file(largest_table(path)).unwrap();
            }),
            ("does not match the tables", false, |path| {
                std::fs::remove_file(path.join("CURRENT")).unwrap();
                std::fs::copy(largest_table(path), path.join("000900.ldb")).unwrap();
            }),
            ("manifest cannot be read", false, |path| {
                let name = files(path)
                    .into_keys()
                    .find(|name| name.starts_with('M'))
                    .unwrap();
                let mut bytes = std::fs::read(path.join(&name)).unwrap();
                bytes[10] ^= 1;
                std::fs::write(path.join(name), bytes).unwrap();
            }),
            ("log cannot be read", true, |path| {
                let (name, mut bytes) = files(path)
                    .into_iter()
                    .rfind(|(name, _)| name.ends_with(".log"))
                    .unwrap();
                bytes[10] ^= 1;
                std::fs::write(path.join(name), bytes).unwrap();
            }),
            ("end of a table", true, |path| {
                let table = largest_table(path);
                let zeros = vec![0; std::fs::read(&table).unwrap().len()];
                std::fs::write(table, zeros).unwrap();
            }),
            ("too short", true, |path| {
                std::fs::write(largest_table(path), b"short").unwrap();
            }),
        ];
        for (expected, is_readable, damage) in cases {
            let (_directory, path) = world_with_tables();
            damage(&path);
            let before = files(&path);
            let found = message(WorldDb::open(&path));
            assert!(found.contains(expected), "{found}, not {expected}");
            let snapshot = WorldDbSnapshot::open(&path, &WorldSnapshotCache::default());
            if is_readable {
                let snapshot = snapshot.unwrap();
                assert!(snapshot.damage().unwrap().contains(expected));
                let columns = snapshot.list_sub_chunk_columns(None).len();
                assert!((1..=40).contains(&columns), "{expected}: {columns}");
            } else {
                assert!(message(snapshot).contains(expected));
            }
            assert_eq!(files(&path), before);
        }
    }

    #[test]
    fn helping_threads_find_the_same_sub_chunks() {
        let (_directory, path) = world_with_tables();
        let path = path.canonicalize().unwrap();
        let mut database = WorldDb::open(&path).unwrap();
        // Newer records of old and new sub-chunks, in a log.
        let records = [(-1, 0), (3, 1), (300, 2)].map(|(x, y)| (sub_chunk_key(x, y), vec![1]));
        database.commit_staged_records(&records).unwrap();
        drop(database);
        let mut expected: Vec<_> = (0..40)
            .flat_map(|x| (0..4).map(move |y| sub_chunk_key(x, y)))
            .chain([sub_chunk_key(-1, 0), sub_chunk_key(300, 2)])
            .collect();
        expected.sort();
        let database = WorldDb::open_unlocked(&path).unwrap();
        for helpers in [0, 1, 7] {
            let mut keys: Vec<_> = database
                .scan_sub_chunk_keys(&path, helpers)
                .unwrap()
                .into_iter()
                .map(|(key, _)| {
                    ChunkKey::build(key.x, key.z, key.dimension, key.tag, key.sub_chunk_index)
                        .unwrap()
                })
                .collect();
            keys.sort();
            assert_eq!(keys, expected);
        }
    }

    #[test]
    fn a_damaged_block_is_an_error_and_not_a_missing_record() {
        let (_directory, path) = world_with_tables();
        let sound = WorldDb::open(&path).unwrap();
        let index = Arc::clone(&sound.index);
        drop(sound);
        let table = largest_table(&path);
        let mut bytes = std::fs::read(&table).unwrap();
        bytes[500] ^= 1;
        std::fs::write(&table, &bytes).unwrap();
        // The index shows which sub-chunks there should be.
        let mut db = WorldDb::open_unlocked(&path).unwrap();
        db.index = index;
        let (mut missing, mut failed) = (0, 0);
        for x in 0..40 {
            for y in 0..4 {
                match db.get(&sub_chunk_key(x, y)) {
                    Ok(None) => missing += 1,
                    Ok(Some(_)) => {}
                    Err(error) => {
                        assert!(error.to_string().contains("damaged"), "{error}");
                        failed += 1;
                    }
                }
            }
        }
        assert_eq!(missing, 0);
        assert!((1..160).contains(&failed), "{failed} records failed");
        let path = path.canonicalize().unwrap();
        for helpers in [0, 3] {
            assert!(message(db.scan_sub_chunk_keys(&path, helpers)).contains("damaged"));
        }
        message(WorldDb::open(&path));

        // Everything else can still be looked at, but not changed.
        let mut snapshot = WorldDbSnapshot::open(&path, &WorldSnapshotCache::default()).unwrap();
        assert!(snapshot.damage().is_some());
        let listed: u32 = snapshot
            .list_sub_chunk_columns(None)
            .iter()
            .map(|(_, count)| count)
            .sum();
        assert_eq!(listed, 160 - failed);
        let keys: Vec<_> = (0..40)
            .flat_map(|x| (0..4).map(move |y| sub_chunk_key(x, y)))
            .collect();
        assert_eq!(snapshot.get_many(&keys).unwrap().len() as u32, listed);
        let before = files(&path);
        let edit = (sub_chunk_key(3, 1), b"changed".to_vec());
        let refused = message(snapshot.commit_staged_records(std::slice::from_ref(&edit)));
        assert!(refused.contains("read only"), "{refused}");
        let mut staged = BTreeMap::from([edit]);
        let saved = crate::WorldSaveState::default().save(&mut snapshot, &mut staged, &path);
        assert!(saved.unwrap_err().to_string().contains("read only"));
        assert_eq!(files(&path), before);
    }

    #[test]
    fn records_that_a_compaction_leaves_out_are_not_forgotten() {
        let (_directory, path) = world_with_tables();
        let table = largest_table(&path);
        let mut bytes = std::fs::read(&table).unwrap();
        bytes[500] ^= 1;
        std::fs::write(&table, &bytes).unwrap();
        let disk = std::rc::Rc::new(rusty_leveldb::PosixDiskEnv::new());
        let path = path.canonicalize().unwrap();
        let mut database = crate::db_env::open_database(disk, &path, false).unwrap();
        let (db, damage) = (&mut database.db, &database.damage);
        // As a write does now and then.
        db.compact_range(b"\0", b"\xff\xff").unwrap();
        let record = [(sub_chunk_key(3, 100), vec![1])];
        assert!(message(crate::db_reads::write_records(db, damage, &record)).contains("damaged"));
        for x in 0..40 {
            let found = crate::db_reads::read_record(db, damage, &sub_chunk_key(x, 0));
            assert!(message(found).contains("damaged"));
        }
    }

    #[test]
    fn a_world_is_locked_while_it_is_open() {
        let (_directory, path) = world_with_tables();
        let db = WorldDb::open(&path).unwrap();
        assert!(message(WorldDb::open(&path)).contains("open in another program"));
        // A preview only reads.
        WorldDbSnapshot::open(&path, &WorldSnapshotCache::default()).unwrap();
        drop(db);
        WorldDb::open(&path).unwrap();
    }

    #[test]
    fn worlds_that_differ_only_inside_a_log_do_not_share_an_index() {
        let directory = tempfile::tempdir().unwrap();
        let time = std::time::SystemTime::now();
        let columns = [1, 2].map(|x| {
            let path = directory.path().join(x.to_string());
            std::fs::create_dir(&path).unwrap();
            crate::db_files::append_records(&path, &[(sub_chunk_key(x, 0), vec![1])]).unwrap();
            for name in files(&path).keys() {
                let file = std::fs::File::options().write(true).open(path.join(name));
                file.unwrap().set_modified(time).unwrap();
            }
            let cache_root = directory.path().join("indexes");
            WorldDbSnapshot::open_cached(&path, &WorldSnapshotCache::default(), &cache_root)
                .unwrap()
                .list_sub_chunk_columns(None)
        });
        assert_eq!(columns, [vec![((1, 0), 1)], vec![((2, 0), 1)]]);
    }

    #[test]
    fn damage_to_a_table_is_noticed_although_a_sound_copy_is_cached() {
        let (directory, path) = world_with_tables();
        std::fs::write(path.join(".DS_Store"), b"").unwrap();
        let cache = WorldSnapshotCache::default();
        let cache_root = directory.path().join("indexes");
        let open = |cache| WorldDbSnapshot::open_cached(&path, cache, &cache_root).unwrap();
        let sound = open(&cache);
        // Not a file of the database.
        std::fs::write(path.join(".DS_Store"), b"changed").unwrap();
        assert!(sound.damage().is_none() && sound.matches_source(&path));
        assert!(open(&cache).reused_cached_index());
        std::fs::write(largest_table(&path), b"short").unwrap();
        assert!(!sound.matches_source(&path));
        drop(sound);
        assert!(open(&cache).damage().unwrap().contains("too short"));
        assert!(open(&WorldSnapshotCache::default()).damage().is_some());
    }

    #[test]
    fn sessions_share_a_copy_but_not_their_changes() {
        let (_directory, path) = world_with_tables();
        let cache = WorldSnapshotCache::default();
        let before = files(&path);
        let mut first = WorldDbSnapshot::open(&path, &cache).unwrap();
        let second = WorldDbSnapshot::open(&path, &cache).unwrap();
        assert!(!first.reused_cached_index() && second.reused_cached_index());
        first
            .commit_staged_records(&[(b"preview-only".to_vec(), b"private".to_vec())])
            .unwrap();
        let third = WorldDbSnapshot::open(&path, &cache).unwrap();
        for other in [&second, &third] {
            assert_eq!(other.get(b"preview-only").unwrap(), None);
            assert_eq!(other.list_sub_chunk_columns(None).len(), 40);
        }
        drop(cache);
        assert!(second.get(&sub_chunk_key(1, 1)).unwrap().is_some());
        assert_eq!(files(&path), before);
    }
}
