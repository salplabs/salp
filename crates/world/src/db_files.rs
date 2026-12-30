//! The files of a world database, read and added to without LevelDB.
//!
//! `rusty-leveldb` trusts what it finds: it stops at the first damaged record of
//! a log, and deletes every table that the part of a manifest it could read does
//! not mention. [`inspect`] therefore checks logs and manifests before a
//! database is opened.
//!
//! [`append_records`] saves by adding one new log. LevelDB replays the logs from
//! the one its manifest names on, in the order of their numbers, whenever it
//! opens a database, which is also how it finishes its own writes after a crash.
//! No file that is already there changes, so a save cannot damage a world.

use salp_syntax::Order as _;
use std::path::Path;

use rusty_leveldb::env::Env;

use crate::error::{Result, WorldError};

const BLOCK_SIZE: usize = 32 * 1024;
const HEADER_SIZE: usize = 7;
const SECTOR_SIZE: usize = 512;

const FULL: u8 = 1;
const FIRST: u8 = 2;
const MIDDLE: u8 = 3;
const LAST: u8 = 4;

fn mask_crc(crc: u32) -> u32 {
    crc.rotate_right(15).wrapping_add(0xa282_ead8)
}

/// The checksum that LevelDB stores for `data`.
pub(crate) fn masked_crc(data: &[u8]) -> u32 {
    mask_crc(crc32c::crc32c(data))
}

fn record_crc(kind: u8, data: &[u8]) -> u32 {
    mask_crc(crc32c::crc32c_append(crc32c::crc32c(&[kind]), data))
}

/// What a log or manifest holds.
#[derive(Debug, Default, PartialEq)]
struct LogRecords {
    records: Vec<Vec<u8>>,
    /// The file ends within a record, as after a crash while writing it.
    torn: bool,
}

/// Whether a sound record starts anywhere in `bytes`, the rest of a block.
fn has_record(bytes: &[u8]) -> bool {
    (0..bytes.len().saturating_sub(HEADER_SIZE)).any(|at| {
        let header = &bytes[at..at + HEADER_SIZE];
        let length = usize::from(u16::from_le_bytes([header[4], header[5]]));
        let start = at + HEADER_SIZE;
        (FULL..=LAST).contains(&header[6])
            && length > 0
            && bytes
                .get(start..start + length)
                .is_some_and(|data| record_crc(header[6], data).to_le_bytes() == header[..4])
    })
}

/// The records of a log or manifest, or `None` if it is damaged. A write that
/// never finished is no damage: LevelDB ignores it too.
fn read_records(bytes: &[u8]) -> Option<LogRecords> {
    let mut log = LogRecords::default();
    let mut record: Option<Vec<u8>> = None;
    let mut at = 0;
    while at < bytes.len() {
        let left = BLOCK_SIZE - at % BLOCK_SIZE;
        if left < HEADER_SIZE {
            at += left;
            continue;
        }
        let Some(header) = bytes.get(at..at + HEADER_SIZE) else {
            log.torn = true;
            return Some(log);
        };
        let length = usize::from(u16::from_le_bytes([header[4], header[5]]));
        let kind = header[6];
        let end = at + HEADER_SIZE + length;
        let data = bytes.get(at + HEADER_SIZE..end);
        let expected = u32::from_le_bytes([header[0], header[1], header[2], header[3]]);
        let intact =
            data.filter(|data| HEADER_SIZE + length <= left && record_crc(kind, data) == expected);
        let Some(data) = intact else {
            // The end of the last write did not reach the disk, or only as
            // zeros. A disk writes whole sectors, so if the last one of the
            // record holds anything, the record is there, but damaged. Sound
            // records end in a few zeros too. A record never crosses a block,
            // and nothing sound follows one that was cut off: otherwise its
            // length is what is damaged.
            log.torn = HEADER_SIZE + length <= left
                && if end <= bytes.len() {
                    let sector = (end - 1) / SECTOR_SIZE * SECTOR_SIZE;
                    bytes[sector.max(at)..].iter().all(|&byte| byte == 0)
                } else {
                    !has_record(&bytes[at + 1..])
                };
            return log.torn.then_some(log);
        };
        match (kind, &mut record) {
            (FULL, None) => log.records.push(data.to_vec()),
            (FIRST, None) => record = Some(data.to_vec()),
            (MIDDLE, Some(record)) => record.extend_from_slice(data),
            (LAST, Some(_)) => {
                let mut whole = record.take().unwrap_or_default();
                whole.extend_from_slice(data);
                log.records.push(whole);
            }
            _ => return None,
        }
        at = end;
    }
    log.torn = record.is_some();
    Some(log)
}

#[cfg(not(target_arch = "wasm32"))]
pub(crate) fn write_record(out: &mut Vec<u8>, mut record: &[u8]) {
    let mut first = true;
    loop {
        let left = BLOCK_SIZE - out.len() % BLOCK_SIZE;
        if left < HEADER_SIZE {
            out.resize(out.len() + left, 0);
            continue;
        }
        let (data, rest) = record.split_at(record.len().min(left - HEADER_SIZE));
        let kind = match (first, rest.is_empty()) {
            (true, true) => FULL,
            (true, false) => FIRST,
            (false, false) => MIDDLE,
            (false, true) => LAST,
        };
        out.extend_from_slice(&record_crc(kind, data).to_le_bytes());
        out.extend_from_slice(&(data.len() as u16).to_le_bytes());
        out.push(kind);
        out.extend_from_slice(data);
        if rest.is_empty() {
            return;
        }
        record = rest;
        first = false;
    }
}

#[cfg(not(target_arch = "wasm32"))]
fn write_varint(out: &mut Vec<u8>, mut value: usize) {
    while value >= 0x80 {
        out.push(value as u8 | 0x80);
        value >>= 7;
    }
    out.push(value as u8);
}

/// A LevelDB write batch that stores `records`: the sequence number of the first
/// one and their count, then each as a kind, a key and a value.
#[cfg(not(target_arch = "wasm32"))]
fn encode_batch(sequence: u64, records: &[(Vec<u8>, Vec<u8>)]) -> Vec<u8> {
    let size: usize = records.iter().map(|(k, v)| k.len() + v.len() + 12).sum();
    let mut batch = Vec::with_capacity(12 + size);
    batch.extend_from_slice(&sequence.to_le_bytes());
    batch.extend_from_slice(&(records.len() as u32).to_le_bytes());
    for (key, value) in records {
        batch.push(1);
        write_varint(&mut batch, key.len());
        batch.extend_from_slice(key);
        write_varint(&mut batch, value.len());
        batch.extend_from_slice(value);
    }
    batch
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum FileKind {
    Manifest,
    Log,
    Table,
}

fn parse_name(name: &str) -> Option<(FileKind, u64)> {
    let (kind, number) = if let Some(number) = name.strip_prefix("MANIFEST-") {
        (FileKind::Manifest, number)
    } else {
        let (number, extension) = name.split_once('.')?;
        let kind = match extension {
            "log" => FileKind::Log,
            "ldb" | "sst" => FileKind::Table,
            _ => return None,
        };
        (kind, number)
    };
    let is_number = !number.is_empty() && number.bytes().all(|byte| byte.is_ascii_digit());
    Some((kind, number.parse().ok().filter(|_| is_number)?))
}

struct Reader<'a>(&'a [u8]);

impl<'a> Reader<'a> {
    fn varint(&mut self) -> Option<u64> {
        let mut value = 0;
        for shift in (0..64).step_by(7) {
            let (&byte, rest) = self.0.split_first()?;
            self.0 = rest;
            value |= u64::from(byte & 0x7f) << shift;
            if byte < 0x80 {
                return Some(value);
            }
        }
        None
    }

    fn bytes(&mut self) -> Option<&'a [u8]> {
        let length = usize::try_from(self.varint()?).ok()?;
        let (bytes, rest) = self.0.split_at_checked(length)?;
        self.0 = rest;
        Some(bytes)
    }
}

/// The state that a manifest describes.
#[derive(Default)]
struct Manifest {
    log_number: u64,
    previous_log: u64,
    next_file: u64,
    last_sequence: u64,
    /// `(level, number, size)` of the live tables.
    tables: Vec<(u64, u64, u64)>,
}

/// Apply every edit of a manifest, or `None` if it is damaged or incomplete.
fn read_manifest(edits: &[Vec<u8>]) -> Option<Manifest> {
    let mut manifest = Manifest::default();
    let (mut log_number, mut next_file, mut last_sequence) = (None, None, None);
    for edit in edits {
        let mut reader = Reader(edit);
        let mut added = Vec::new();
        while !reader.0.is_empty() {
            match reader.varint()? {
                1 => drop(reader.bytes()?),
                2 => log_number = Some(reader.varint()?),
                3 => next_file = Some(reader.varint()?),
                4 => last_sequence = Some(reader.varint()?),
                5 => {
                    reader.varint()?;
                    reader.bytes()?;
                }
                6 => {
                    let (level, number) = (reader.varint()?, reader.varint()?);
                    manifest
                        .tables
                        .retain(|table| (table.0, table.1) != (level, number));
                }
                7 => {
                    added.push((reader.varint()?, reader.varint()?, reader.varint()?));
                    reader.bytes()?;
                    reader.bytes()?;
                }
                9 => manifest.previous_log = reader.varint()?,
                _ => return None,
            }
        }
        // An edit that moves a table deletes it from one level and adds it to another.
        manifest.tables.extend(added);
    }
    manifest.log_number = log_number?;
    manifest.next_file = next_file?;
    manifest.last_sequence = last_sequence?;
    Some(manifest)
}

/// What has to be known about a sound database to open it and to add to it.
#[derive(Debug, PartialEq)]
pub(crate) struct Database {
    /// `CURRENT` is missing or broken. This manifest is the one it should name.
    pub(crate) restored_manifest: Option<String>,
    /// The last log ends in a write that did not finish. What is appended to
    /// that log cannot be read again.
    pub(crate) torn_log: bool,
    /// Only if damage is accepted.
    pub(crate) missing_tables: Vec<u64>,
    next_file: u64,
    last_sequence: u64,
}

fn damaged(path: &Path, what: impl std::fmt::Display) -> WorldError {
    WorldError::Damaged {
        path: path.to_owned(),
        message: what.to_string(),
    }
}

pub(crate) fn env_error(path: &Path, status: rusty_leveldb::Status) -> WorldError {
    WorldError::Io {
        path: path.to_owned(),
        message: status.to_string(),
    }
}

fn read_file(env: &dyn Env, path: &Path) -> Result<Vec<u8>> {
    let mut bytes = Vec::new();
    env.open_sequential_file(path)
        .map_err(|status| env_error(path, status))?
        .read_to_end(&mut bytes)
        .map_err(|error| WorldError::from_io(path, error))?;
    Ok(bytes)
}

/// Check the database in `directory`. `None` means that there is none yet.
///
/// Without `CURRENT`, LevelDB would start a new database and delete the tables
/// of the old one. The newest manifest replaces it if that is certainly the last
/// one: it is whole, all of its tables are there, and there are no newer ones.
///
/// With `accept_damage`, missing tables and damaged logs are fine, as long as nobody
/// adds to the database.
pub(crate) fn inspect(
    env: &dyn Env,
    directory: &Path,
    accept_damage: bool,
) -> Result<Option<Database>> {
    let names: Vec<String> = env
        .children(directory)
        .map_err(|status| env_error(directory, status))?
        .iter()
        .filter_map(|path| path.to_str().map(str::to_owned))
        .collect();
    let mut files: Vec<(FileKind, u64, &str)> = names
        .iter()
        .filter_map(|name| parse_name(name).map(|(kind, number)| (kind, number, name.as_str())))
        .collect();
    files.order_by_key(|&(_, number, _)| number);
    let of_kind = |wanted| files.iter().filter(move |file| file.0 == wanted);
    let has_current = names.iter().any(|name| name == "CURRENT");
    if files.is_empty() && !has_current {
        return Ok(None);
    }

    let current = if has_current {
        read_file(env, &directory.join("CURRENT"))?
    } else {
        Vec::new()
    };
    let named = std::str::from_utf8(&current)
        .ok()
        .and_then(|text| text.strip_suffix('\n'))
        .and_then(|name| of_kind(FileKind::Manifest).find(|file| file.2 == name));
    let Some(&(_, _, manifest_name)) = named.or_else(|| of_kind(FileKind::Manifest).next_back())
    else {
        return Err(damaged(directory, "it has no manifest"));
    };
    let manifest_path = directory.join(manifest_name);
    let log = read_records(&read_file(env, &manifest_path)?);
    let torn_manifest = log.as_ref().is_some_and(|log| log.torn);
    let manifest = log
        .and_then(|log| read_manifest(&log.records))
        .ok_or_else(|| damaged(&manifest_path, "its manifest cannot be read"))?;

    let tables: Vec<u64> = of_kind(FileKind::Table).map(|file| file.1).collect();
    let mut missing_tables = Vec::new();
    for &(_, number, _) in &manifest.tables {
        if tables.binary_search(&number).is_err() {
            if !accept_damage {
                let message = format!("table {number:06} is missing");
                return Err(damaged(directory, message));
            }
            missing_tables.push(number);
        }
    }
    if named.is_none() {
        let is_whole = !torn_manifest
            && tables.last().is_none_or(|&last| last < manifest.next_file)
            && manifest.tables.iter().all(|&(_, number, size)| {
                of_kind(FileKind::Table)
                    .filter(|file| file.1 == number)
                    .any(|file| {
                        env.size_of(&directory.join(file.2))
                            .is_ok_and(|found| found as u64 == size)
                    })
            });
        if !is_whole {
            return Err(damaged(
                directory,
                "CURRENT names no manifest, and the newest one does not match the tables",
            ));
        }
    }

    let mut last_sequence = manifest.last_sequence;
    let mut torn_log = false;
    for &(_, number, name) in of_kind(FileKind::Log) {
        if number < manifest.log_number && number != manifest.previous_log {
            continue;
        }
        let path = directory.join(name);
        let Some(log) = read_records(&read_file(env, &path)?) else {
            if accept_damage {
                // LevelDB reads it up to the damage.
                torn_log = true;
                continue;
            }
            return Err(damaged(&path, "a log cannot be read"));
        };
        torn_log = log.torn;
        for batch in &log.records {
            let Some((sequence, rest)) = batch.split_first_chunk::<8>() else {
                return Err(damaged(&path, "a log holds a broken batch"));
            };
            let Some((count, _)) = rest.split_first_chunk::<4>() else {
                return Err(damaged(&path, "a log holds a broken batch"));
            };
            let end = u64::from_le_bytes(*sequence) + u64::from(u32::from_le_bytes(*count));
            last_sequence = last_sequence.max(end.saturating_sub(1));
        }
    }
    Ok(Some(Database {
        restored_manifest: named.is_none().then(|| manifest_name.to_owned()),
        torn_log,
        missing_tables,
        next_file: files
            .last()
            .map_or(0, |file| file.1 + 1)
            .max(manifest.next_file),
        last_sequence,
    }))
}

/// Add `records` to the database in `directory`. They are there completely or
/// not at all, and on the disk once this returns. The caller holds the lock.
#[cfg(not(target_arch = "wasm32"))]
pub(crate) fn append_records(directory: &Path, records: &[(Vec<u8>, Vec<u8>)]) -> Result<()> {
    const NEW_MANIFEST: &str = "MANIFEST-000001";
    let database = match inspect(&rusty_leveldb::PosixDiskEnv::new(), directory, false)? {
        Some(database) => database,
        None => {
            // Comparator, log number, next file number and last sequence number.
            let mut edit = vec![1];
            let comparator = b"leveldb.BytewiseComparator";
            write_varint(&mut edit, comparator.len());
            edit.extend_from_slice(comparator);
            edit.extend_from_slice(&[2, 0, 3, 2, 4, 0]);
            let mut manifest = Vec::new();
            write_record(&mut manifest, &edit);
            write_durably(directory, NEW_MANIFEST, &manifest)?;
            Database {
                restored_manifest: Some(NEW_MANIFEST.into()),
                torn_log: false,
                missing_tables: Vec::new(),
                next_file: 2,
                last_sequence: 0,
            }
        }
    };
    // Before the records: LevelDB takes a world without `CURRENT` for a new one, so
    // they must never be found in one.
    if let Some(manifest) = database.restored_manifest {
        write_durably(directory, "CURRENT", format!("{manifest}\n").as_bytes())?;
    }
    let mut log = Vec::new();
    write_record(&mut log, &encode_batch(database.last_sequence + 1, records));
    write_durably(directory, &format!("{:06}.log", database.next_file), &log)
}

/// Give `name` this content in one step that survives a power cut.
#[cfg(not(target_arch = "wasm32"))]
fn write_durably(directory: &Path, name: &str, bytes: &[u8]) -> Result<()> {
    use std::io::Write as _;
    // LevelDB removes files with this extension.
    let temporary = directory.join("000000.dbtmp");
    let path = directory.join(name);
    let written = std::fs::File::create(&temporary)
        .and_then(|mut file| {
            file.write_all(bytes)?;
            file.sync_all()
        })
        .and_then(|()| std::fs::rename(&temporary, &path));
    if let Err(error) = written {
        let _ = std::fs::remove_file(&temporary);
        return Err(WorldError::from_io(path, error));
    }
    // The new name is only durable once its directory is. Windows has no way to
    // sync a directory, and needs none.
    #[cfg(unix)]
    std::fs::File::open(directory)
        .and_then(|directory| directory.sync_all())
        .map_err(|error| WorldError::from_io(directory, error))?;
    Ok(())
}
