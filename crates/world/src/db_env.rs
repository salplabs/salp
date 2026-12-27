//! How `rusty-leveldb` sees a world database: it can read the files, but what it
//! writes, renames and deletes stays in memory.
//!
//! Opening a database is enough for LevelDB to replay logs, compact tables and
//! delete what is left over. `rusty-leveldb` does that without syncing files, and
//! drops what it cannot read. With this environment it can't change a world, and
//! any number of sessions can read the same files.

use std::cell::{Cell, RefCell};
use std::collections::BTreeSet;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::rc::Rc;

use rusty_leveldb::env::{Env, FileLock, Logger, RandomAccess};
use rusty_leveldb::{Compressor, FilterPolicy, MemEnv, Options, StatusCode, DB};

use crate::compressors::bedrock_compressor_list;
use crate::db_files::{env_error, inspect, masked_crc};
use crate::error::{Result, WorldError};

/// Notices blocks that cannot be read.
///
/// The iterators of `rusty-leveldb` skip a damaged block without an error. Each
/// block it reads is decoded next unless its checksum is wrong, so a block that
/// is never decoded is damaged.
#[derive(Default)]
pub(crate) struct Damage {
    undecoded: RefCell<Option<Rc<Path>>>,
    found: RefCell<Option<(PathBuf, String)>>,
    /// Records are missing from what is in memory now.
    lost: RefCell<Option<(PathBuf, String)>>,
    /// The database is only looked at, so what cannot be read is left out.
    accepted: bool,
}

impl Damage {
    fn report(&self, path: &Path, message: impl std::fmt::Display) {
        self.found
            .borrow_mut()
            .get_or_insert_with(|| (path.to_owned(), message.to_string()));
    }

    fn settle(&self) {
        if let Some(path) = self.undecoded.take() {
            self.report(&path, "a block cannot be read");
        }
    }

    pub(crate) fn is_accepted(&self) -> bool {
        self.accepted
    }

    /// Fail if something could not be read since the last check.
    pub(crate) fn check(&self) -> Result<()> {
        self.settle();
        let found = self.found.take();
        match self.lost.borrow().clone().or(found) {
            Some((path, message)) if !self.accepted => Err(WorldError::Damaged { path, message }),
            _ => Ok(()),
        }
    }

    /// Like [`Self::check`], after something that can compact tables. LevelDB leaves
    /// the records of a damaged block out of the new table, and later reads would
    /// not notice. So every check fails from then on.
    pub(crate) fn check_after_write(&self) -> Result<()> {
        self.settle();
        if let Some(found) = self.found.take() {
            self.lost.borrow_mut().get_or_insert(found);
        }
        self.check()
    }
}

struct WatchedCompressor {
    inner: Box<dyn Compressor>,
    damage: Rc<Damage>,
}

impl Compressor for WatchedCompressor {
    fn encode(&self, block: Vec<u8>) -> rusty_leveldb::Result<Vec<u8>> {
        self.inner.encode(block)
    }

    fn decode(&self, block: Vec<u8>) -> rusty_leveldb::Result<Vec<u8>> {
        let block = self.inner.decode(block)?;
        self.damage.undecoded.take();
        Ok(block)
    }
}

struct WatchedFile {
    file: Box<dyn RandomAccess>,
    /// `None` for tables in memory, which this process wrote.
    path: Option<Rc<Path>>,
    /// A table is opened by reading its footer, which is not a block.
    read_footer: Cell<bool>,
    damage: Rc<Damage>,
}

impl RandomAccess for WatchedFile {
    fn read_at(&self, offset: usize, into: &mut [u8]) -> rusty_leveldb::Result<usize> {
        self.damage.settle();
        let read = self.file.read_at(offset, into);
        if let Some(path) = &self.path {
            match &read {
                Err(status) => self.damage.report(path, status),
                Ok(length) if *length != into.len() => {
                    self.damage.report(path, "a table ends too early");
                }
                Ok(_) if self.read_footer.replace(true) => {
                    self.damage.undecoded.replace(Some(Rc::clone(path)));
                }
                Ok(_) => {}
            }
        }
        read
    }
}

/// Bloom filters only serve `DB::get`, which misses records, so none are read.
struct NoFilter;

impl FilterPolicy for NoFilter {
    fn name(&self) -> &'static str {
        // The search for a filter of this name takes the next name if there is
        // none, so it has to come behind all others. The last eight bytes do not
        // count, as names are compared like keys with a sequence number.
        "~~~~~~~~~"
    }

    fn create_filter(&self, _: &[u8], _: &[usize]) -> Vec<u8> {
        Vec::new()
    }

    fn key_may_match(&self, _: &[u8], _: &[u8]) -> bool {
        true
    }
}

const FOOTER_SIZE: usize = 48;
/// The last bytes of every table.
const TABLE_MAGIC: [u8; 8] = 0xdb47_7524_8b80_fb57_u64.to_le_bytes();

/// A table without records: one empty block, which is both of its indexes.
fn empty_table() -> Vec<u8> {
    // Where the only restart point is, how many there are, and no compression.
    let mut table = vec![0, 0, 0, 0, 1, 0, 0, 0, 0];
    table.extend_from_slice(&masked_crc(&table).to_le_bytes());
    let footer = table.len();
    table.extend_from_slice(&[0, 8, 0, 8]);
    table.resize(footer + FOOTER_SIZE - TABLE_MAGIC.len(), 0);
    table.extend_from_slice(&TABLE_MAGIC);
    table
}

pub(crate) struct ReadOnlyEnv {
    base: Rc<dyn Env>,
    written: Rc<MemEnv>,
    /// Files of `base` that LevelDB deleted.
    deleted: RefCell<BTreeSet<PathBuf>>,
    damage: Rc<Damage>,
}

impl ReadOnlyEnv {
    fn is_written(&self, path: &Path) -> bool {
        self.written.exists(path).unwrap_or(false)
    }

    /// The environment that has the file.
    fn owner(&self, path: &Path) -> rusty_leveldb::Result<&dyn Env> {
        if self.is_written(path) {
            Ok(&*self.written)
        } else if self.deleted.borrow().contains(path) {
            Err(rusty_leveldb::Status::new(
                StatusCode::NotFound,
                &path.display().to_string(),
            ))
        } else {
            Ok(&*self.base)
        }
    }

    /// Open a table and get its size. `rusty-leveldb` panics if it has no footer.
    fn open_table(&self, path: &Path) -> rusty_leveldb::Result<(Box<dyn RandomAccess>, usize)> {
        let broken = |message| rusty_leveldb::Status::new(StatusCode::Corruption, message);
        let env = self.owner(path)?;
        let size = env.size_of(path)?;
        if size < FOOTER_SIZE {
            return Err(broken("a table is too short"));
        }
        let file = env.open_random_access_file(path)?;
        let mut magic = [0; TABLE_MAGIC.len()];
        file.read_at(size - magic.len(), &mut magic)?;
        if magic != TABLE_MAGIC {
            return Err(broken("the end of a table cannot be read"));
        }
        Ok((file, size))
    }

    /// [`Self::open_table`], but if damage is accepted, a table that can't be opened
    /// has no records.
    fn open_table_or_empty(
        &self,
        path: &Path,
    ) -> rusty_leveldb::Result<(Box<dyn RandomAccess>, usize)> {
        self.open_table(path).or_else(|status| {
            if self.damage.is_accepted() {
                let table = empty_table();
                let size = table.len();
                return Ok((Box::new(table) as Box<dyn RandomAccess>, size));
            }
            self.damage.report(path, &status);
            Err(status)
        })
    }

    /// Have a copy of a file in memory, so that it can be changed.
    fn take(&self, path: &Path) -> rusty_leveldb::Result<()> {
        if self.is_written(path) || !self.exists(path)? {
            return Ok(());
        }
        let mut bytes = Vec::new();
        self.base
            .open_sequential_file(path)?
            .read_to_end(&mut bytes)?;
        self.written.open_writable_file(path)?.write_all(&bytes)?;
        Ok(())
    }
}

impl Env for ReadOnlyEnv {
    fn open_sequential_file(&self, path: &Path) -> rusty_leveldb::Result<Box<dyn Read>> {
        self.owner(path)?.open_sequential_file(path)
    }

    fn open_random_access_file(&self, path: &Path) -> rusty_leveldb::Result<Box<dyn RandomAccess>> {
        // Only used for tables.
        let (file, _) = self.open_table_or_empty(path)?;
        Ok(Box::new(WatchedFile {
            file,
            path: (!self.is_written(path)).then(|| Rc::from(path)),
            read_footer: Cell::new(false),
            damage: Rc::clone(&self.damage),
        }))
    }

    fn open_writable_file(&self, path: &Path) -> rusty_leveldb::Result<Box<dyn Write>> {
        self.written.open_writable_file(path)
    }

    fn open_appendable_file(&self, path: &Path) -> rusty_leveldb::Result<Box<dyn Write>> {
        self.take(path)?;
        self.written.open_appendable_file(path)
    }

    fn exists(&self, path: &Path) -> rusty_leveldb::Result<bool> {
        match self.owner(path) {
            Ok(env) => env.exists(path),
            Err(_) => Ok(false),
        }
    }

    fn children(&self, directory: &Path) -> rusty_leveldb::Result<Vec<PathBuf>> {
        let mut children = self.base.children(directory)?;
        let deleted = self.deleted.borrow();
        children.retain(|name| {
            let path = directory.join(name);
            !deleted.contains(&path) && !self.is_written(&path)
        });
        children.extend(self.written.children(directory)?);
        Ok(children)
    }

    fn size_of(&self, path: &Path) -> rusty_leveldb::Result<usize> {
        // Asked of tables before they are opened, and of logs to append to.
        if path.extension().is_some_and(|extension| extension == "ldb") {
            return Ok(self.open_table_or_empty(path)?.1);
        }
        self.owner(path)
            .and_then(|env| env.size_of(path))
            .inspect_err(|status| self.damage.report(path, status))
    }

    fn delete(&self, path: &Path) -> rusty_leveldb::Result<()> {
        if self.is_written(path) {
            self.written.delete(path)?;
        }
        self.deleted.borrow_mut().insert(path.to_owned());
        Ok(())
    }

    fn mkdir(&self, _: &Path) -> rusty_leveldb::Result<()> {
        Ok(())
    }

    fn rmdir(&self, _: &Path) -> rusty_leveldb::Result<()> {
        Ok(())
    }

    fn rename(&self, from: &Path, to: &Path) -> rusty_leveldb::Result<()> {
        self.take(from)?;
        self.written.rename(from, to)?;
        self.deleted.borrow_mut().insert(from.to_owned());
        Ok(())
    }

    fn lock(&self, path: &Path) -> rusty_leveldb::Result<FileLock> {
        self.written.lock(path)
    }

    fn unlock(&self, lock: FileLock) -> rusty_leveldb::Result<()> {
        self.written.unlock(lock)
    }

    fn new_logger(&self, path: &Path) -> rusty_leveldb::Result<Logger> {
        self.written.new_logger(path)
    }

    fn micros(&self) -> u64 {
        // Only for statistics, and browsers have no such clock.
        0
    }

    fn sleep_for(&self, micros: u32) {
        self.written.sleep_for(micros);
    }
}

/// An open database whose changes stay in memory.
pub(crate) struct OpenDatabase {
    pub(crate) db: DB,
    pub(crate) damage: Rc<Damage>,
    /// The files that LevelDB wrote since it was opened.
    #[cfg_attr(not(target_arch = "wasm32"), expect(dead_code))]
    pub(crate) written: Rc<MemEnv>,
}

/// Open the database in `directory` of `base`, which may be empty. Fails if the
/// database is damaged, unless `accept_damage` is set: then what cannot be read is
/// left out. `directory` must be canonical if it is on a disk.
pub(crate) fn open_database(
    base: Rc<dyn Env>,
    directory: &Path,
    accept_damage: bool,
) -> Result<OpenDatabase> {
    let found = inspect(&*base, directory, accept_damage)?;
    let written = Rc::new(MemEnv::new());
    let add = |name: &str, bytes: &[u8]| {
        let path = directory.join(name);
        written
            .open_writable_file(&path)
            .map_err(|status| env_error(&path, status))?
            .write_all(bytes)
            .map_err(|error| WorldError::from_io(path, error))
    };
    if let Some(database) = &found {
        if let Some(manifest) = &database.restored_manifest {
            add("CURRENT", format!("{manifest}\n").as_bytes())?;
        }
        // LevelDB refuses to open a database without all of its tables.
        for number in &database.missing_tables {
            add(&format!("{number:06}.ldb"), &empty_table())?;
        }
    }
    let damage = Rc::new(Damage {
        accepted: accept_damage,
        ..Damage::default()
    });
    let env = ReadOnlyEnv {
        base,
        written: Rc::clone(&written),
        deleted: RefCell::default(),
        damage: Rc::clone(&damage),
    };
    let options = Options {
        env: Rc::new(Box::new(env)),
        create_if_missing: found.is_none(),
        // A record behind one that was cut off is never found again.
        reuse_logs: !found.is_some_and(|database| database.torn_log),
        compressor_list: Rc::new(bedrock_compressor_list(|inner| WatchedCompressor {
            inner,
            damage: Rc::clone(&damage),
        })),
        filter_policy: Rc::new(Box::new(NoFilter)),
        log: Some(Rc::new(RefCell::new(rusty_leveldb::infolog::Logger(
            Box::new(std::io::sink()),
        )))),
        ..Default::default()
    };
    let opened = DB::open(directory, options);
    // Damage first, as it says more than the error that follows from it.
    damage.check()?;
    let db = opened.map_err(|status| WorldError::Io {
        path: directory.to_owned(),
        message: format!("could not open the world database: {status}"),
    })?;
    Ok(OpenDatabase {
        db,
        damage,
        written,
    })
}
