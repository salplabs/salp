//! Browser world sessions over the File System Access API.
//!
//! WASM cannot use the desktop path (`WorldDb` spawns a thread and LevelDB
//! wants blocking I/O), so a web session works on a snapshot instead:
//!
//! 1. [`open_world_db_snapshot`] reads every file under `<world>/db` through
//!    a [`ProjectFs`] handle (FSA) and seeds an in-memory [`MemEnv`].
//! 2. The same Bedrock compressor list runs against that snapshot — reads,
//!    scans, palette-preserving edits through the shared edit engine.
//! 3. [`WebWorldSnapshot::changed_files`] diffs the snapshot env against the
//!    preloaded originals so the caller writes back only what changed.

#![cfg(target_arch = "wasm32")]

use salp_syntax::Order as _;
use std::{
    cell::RefCell,
    collections::{BTreeMap, HashMap, HashSet},
    io::Write,
    path::{Path, PathBuf},
};

use rusty_leveldb::env::Env as _;

use crate::snapshot_files::{changed_snapshot_files, read_source_file};
use crate::{hash_file, Dimension, WorldFileHashes};
use camino::Utf8Path;
use rusty_leveldb::{LdbIterator as _, MemEnv};
use salp_fs::{normalize_slashes, ProjectFs};

use crate::{
    db_env::{open_database, OpenDatabase},
    error::{Result, WorldError},
    PreviewColumnCache,
};

type SubChunkIndex = HashMap<(crate::keys::Dimension, i32, i32), Vec<i8>>;
// The browser scene budget is shared with the WASM region-mesh cache.
const PREVIEW_CACHE_BYTE_BUDGET: usize = 48 * 1024 * 1024;

/// A loaded in-memory copy of one world's `db` directory.
///
/// The database is opened lazily and retained for the session. The underlying
/// environment already owns the only database byte copy, while retaining the
/// lightweight handle avoids reparsing manifests for every streamed batch.
pub struct WebWorldSnapshot {
    /// The files as they were read.
    env: std::rc::Rc<MemEnv>,
    /// Virtual directory inside the env holding the database files.
    db_dir: PathBuf,
    db: RefCell<Option<OpenDatabase>>,
    /// Why this world is read only.
    damage: Option<String>,
    index: RefCell<Option<SubChunkIndex>>,
    preview_cache: RefCell<PreviewColumnCache<std::rc::Rc<crate::chunk_preview::ChunkPreview>>>,
    decoded_column_cache: RefCell<PreviewColumnCache<std::rc::Rc<crate::DecodedChunkColumn>>>,
}

/// Raw `(key, payload)` records grouped by chunk column.
pub type ColumnRecords = HashMap<(i32, i32), Vec<(Vec<u8>, Vec<u8>)>>;

impl WebWorldSnapshot {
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

    /// Run `body` against the session's retained in-memory database handle.
    fn with_db<T>(&self, body: impl FnOnce(&mut OpenDatabase) -> Result<T>) -> Result<T> {
        let mut db = self.db.borrow_mut();
        let db = match &mut *db {
            Some(db) => db,
            closed => {
                let env = std::rc::Rc::clone(&self.env);
                closed.insert(open_database(env, &self.db_dir, self.damage.is_some())?)
            }
        };
        body(db)
    }

    fn ensure_sub_chunk_index(&self) -> Result<()> {
        if self.index.borrow().is_some() {
            return Ok(());
        }
        let mut index = SubChunkIndex::new();
        self.with_db(|db| {
            let mut iterator = db.db.new_iter().map_err(crate::db_reads::read_error)?;
            while iterator.advance() {
                let Some((key, _)) = iterator.current() else {
                    break;
                };
                let Ok(parsed) = crate::keys::ChunkKey::parse(&key) else {
                    continue;
                };
                let (crate::keys::ChunkKeyTag::SubChunkPrefix, Some(sub_chunk_y)) =
                    (parsed.tag, parsed.sub_chunk_index)
                else {
                    continue;
                };
                let entries = index
                    .entry((parsed.dimension, parsed.x, parsed.z))
                    .or_default();
                if !entries.contains(&sub_chunk_y) {
                    entries.push(sub_chunk_y);
                }
            }
            db.damage.check()
        })?;
        *self.index.borrow_mut() = Some(index);
        Ok(())
    }

    /// Every stored sub-chunk record for the requested chunk columns.
    ///
    /// Returns raw `(key, payload)` pairs; callers decode with
    /// [`crate::chunk_preview::build_chunk_preview`].
    pub fn load_sub_chunk_records(
        &self,
        columns: &[(i32, i32)],
        dimension: crate::keys::Dimension,
    ) -> Result<ColumnRecords> {
        self.ensure_sub_chunk_index()?;
        let keys: Vec<Vec<u8>> = {
            let index = self.index.borrow();
            let index = index.as_ref().expect("sub-chunk index was initialized");
            columns
                .iter()
                .flat_map(|(x, z)| {
                    index
                        .get(&(dimension, *x, *z))
                        .into_iter()
                        .flatten()
                        .filter_map(move |sub_chunk_y| {
                            crate::keys::ChunkKey::build(
                                *x,
                                *z,
                                dimension,
                                crate::keys::ChunkKeyTag::SubChunkPrefix,
                                Some(*sub_chunk_y),
                            )
                            .ok()
                        })
                })
                .collect()
        };
        let mut found: ColumnRecords = HashMap::new();
        self.with_db(|db| {
            let records = crate::db_reads::read_records(&mut db.db, &db.damage, keys)?;
            for (key, value) in records {
                let Ok(parsed) = crate::keys::ChunkKey::parse(&key) else {
                    continue;
                };
                found
                    .entry((parsed.x, parsed.z))
                    .or_default()
                    .push((key, value));
            }
            Ok(())
        })?;
        Ok(found)
    }

    pub fn cached_preview(
        &self,
        dimension: crate::keys::Dimension,
        x: i32,
        z: i32,
    ) -> Option<std::rc::Rc<crate::chunk_preview::ChunkPreview>> {
        self.preview_cache.borrow_mut().get(dimension, x, z)
    }

    pub fn has_cached_preview(&self, dimension: crate::keys::Dimension, x: i32, z: i32) -> bool {
        self.preview_cache.borrow().contains(dimension, x, z)
    }

    pub fn cache_preview(
        &self,
        dimension: crate::keys::Dimension,
        x: i32,
        z: i32,
        preview: impl Into<std::rc::Rc<crate::chunk_preview::ChunkPreview>>,
    ) {
        self.preview_cache
            .borrow_mut()
            .insert(dimension, x, z, preview.into());
    }

    pub fn cached_decoded_column(
        &self,
        dimension: Dimension,
        x: i32,
        z: i32,
    ) -> Option<std::rc::Rc<crate::DecodedChunkColumn>> {
        self.decoded_column_cache.borrow_mut().get(dimension, x, z)
    }
    pub fn has_cached_decoded_column(&self, dimension: Dimension, x: i32, z: i32) -> bool {
        self.decoded_column_cache.borrow().contains(dimension, x, z)
    }
    pub fn cache_decoded_column(
        &self,
        dimension: Dimension,
        x: i32,
        z: i32,
        column: std::rc::Rc<crate::DecodedChunkColumn>,
    ) {
        self.decoded_column_cache
            .borrow_mut()
            .insert(dimension, x, z, column);
    }

    pub fn invalidate_preview_columns(
        &self,
        dimension: crate::keys::Dimension,
        columns: &HashSet<(i32, i32)>,
    ) {
        self.preview_cache
            .borrow_mut()
            .invalidate_columns(dimension, columns);
        self.decoded_column_cache
            .borrow_mut()
            .invalidate_columns(dimension, columns);
    }

    pub fn clear_preview_cache(&self) {
        self.preview_cache.borrow_mut().clear();
        self.decoded_column_cache.borrow_mut().clear();
    }

    /// Add newly written sub-chunk keys to an already-built index. Most edits
    /// touch existing keys; keeping the index current avoids rescanning the
    /// complete database after every paint or undo operation.
    fn register_sub_chunk_records(&self, records: &[(Vec<u8>, Vec<u8>)]) {
        let mut index = self.index.borrow_mut();
        let Some(index) = index.as_mut() else {
            return;
        };
        for (key, _) in records {
            let Ok(parsed) = crate::keys::ChunkKey::parse(key) else {
                continue;
            };
            if parsed.tag != crate::keys::ChunkKeyTag::SubChunkPrefix {
                continue;
            }
            let sub_chunk_y = parsed.sub_chunk_index;
            let keys = index
                .entry((parsed.dimension, parsed.x, parsed.z))
                .or_default();
            if let Some(sub_chunk_y) = sub_chunk_y {
                if !keys.contains(&sub_chunk_y) {
                    keys.push(sub_chunk_y);
                    keys.order();
                }
            }
        }
    }

    /// Every populated sub-chunk column summary, optionally one dimension.
    pub fn list_sub_chunk_columns(&self, dimension: Option<i32>) -> Result<Vec<((i32, i32), u32)>> {
        self.ensure_sub_chunk_index()?;
        let index = self.index.borrow();
        let index = index.as_ref().expect("sub-chunk index was initialized");
        Ok(index
            .iter()
            .filter(|((entry_dimension, _, _), _)| {
                dimension.is_none_or(|wanted| entry_dimension.raw() == wanted)
            })
            .map(|((_, x, z), keys)| ((*x, *z), keys.len() as u32))
            .collect())
    }

    /// Fetch one raw record by exact key.
    pub fn get_record(&self, key: &[u8]) -> Result<Option<Vec<u8>>> {
        self.with_db(|db| crate::db_reads::read_record(&mut db.db, &db.damage, key))
    }

    /// Have `records` in the snapshot, all at once.
    pub fn put_records(&self, records: &[(Vec<u8>, Vec<u8>)]) -> Result<()> {
        self.require_writable()?;
        self.with_db(|db| crate::db_reads::write_records(&mut db.db, &db.damage, records))?;
        self.register_sub_chunk_records(records);
        Ok(())
    }

    /// Files whose current snapshot content differs from the preloaded
    /// original, plus files created after preload.
    pub fn changed_files(&self, originals: &WorldFileHashes) -> Result<BTreeMap<String, Vec<u8>>> {
        self.require_writable()?;
        self.with_db(|db| {
            let flushed = db.db.flush();
            db.damage.check_after_write()?;
            flushed.map_err(crate::db_reads::read_error)?;
            changed_snapshot_files(&*db.written, &self.db_dir, originals)
        })
    }
}

/// Read every file of a world `db` directory into a fresh in-memory snapshot.
pub async fn open_world_db_snapshot(
    fs: &dyn ProjectFs,
    db_dir: &Utf8Path,
) -> Result<(WebWorldSnapshot, WorldFileHashes)> {
    if !fs.exists(db_dir).await? {
        return Err(salp_fs::FsError::NotFound {
            path: db_dir.to_owned(),
        }
        .into());
    }
    if !fs.is_dir(db_dir).await? {
        return Err(salp_fs::FsError::TypeMismatch {
            path: db_dir.to_owned(),
        }
        .into());
    }
    let files = fs.walk_files(db_dir).await.map_err(WorldError::from)?;
    let env = std::rc::Rc::new(MemEnv::new());
    // The virtual dir name matches the source layout's final segment so
    // relative names line up with the FSA directory for write-back.
    let virtual_dir = PathBuf::from("db");
    let mut originals = WorldFileHashes::new();
    for path in files {
        let relative = path
            .strip_prefix(db_dir)
            .map(|rest| normalize_slashes(rest.as_str()))
            .unwrap_or_else(|_| path.file_name().unwrap_or_default().to_owned());
        if relative.is_empty() || relative.split('/').any(|part| part == "..") {
            continue;
        }
        let bytes = read_source_file(fs, &path).await?;
        seed_file(&*env, &virtual_dir.join(&relative), &bytes)?;
        originals.insert(relative, hash_file(&bytes));
    }
    let mut snapshot = WebWorldSnapshot {
        env,
        db_dir: virtual_dir,
        db: RefCell::new(None),
        damage: None,
        index: RefCell::new(None),
        preview_cache: RefCell::new(PreviewColumnCache::new(PREVIEW_CACHE_BYTE_BUDGET)),
        decoded_column_cache: RefCell::new(PreviewColumnCache::new(PREVIEW_CACHE_BYTE_BUDGET)),
    };
    // Reads every block, so it finds all damage. The rest of a damaged world is
    // worth a look.
    if let Err(error) = snapshot.ensure_sub_chunk_index() {
        snapshot.damage = error.damage();
        snapshot.db = RefCell::new(None);
        if snapshot.damage.is_none() || snapshot.ensure_sub_chunk_index().is_err() {
            return Err(error);
        }
    }
    Ok((snapshot, originals))
}

fn seed_file(env: &MemEnv, path: &Path, bytes: &[u8]) -> Result<()> {
    if let Some(parent) = path.parent() {
        if !parent.as_os_str().is_empty() && parent != Path::new(".") {
            let _ = env.mkdir(parent);
        }
    }
    let mut writer = env
        .open_writable_file(path)
        .map_err(|status| WorldError::Io {
            path: path.to_owned(),
            message: status.to_string(),
        })?;
    writer.write_all(bytes).map_err(|error| WorldError::Io {
        path: path.to_owned(),
        message: error.to_string(),
    })?;
    writer.flush().map_err(|error| WorldError::Io {
        path: path.to_owned(),
        message: error.to_string(),
    })
}
