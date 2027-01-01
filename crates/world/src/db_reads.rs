//! Record reads for Bedrock world databases.
//!
//! Every read goes through a LevelDB iterator, never `DB::get`:
//! rusty_leveldb's point lookup misses some records in tables Bedrock wrote,
//! which made sub-chunks vanish from previews and made edits rebuild an
//! existing sub-chunk from air. Iteration, which the sub-chunk index is built
//! from, reads them.

use crate::db_env::Damage;
use crate::error::{Result, WorldError};

/// The existing index scan sees every header, including the ones outside
/// the edited height range. A mismatch makes the whole column ambiguous.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub(crate) struct Column {
    pub heights: Vec<i8>,
    pub mismatch: bool,
}

pub(crate) type SubChunkIndex = std::collections::HashMap<(crate::Dimension, i32, i32), Column>;

pub(crate) fn check_edit_column(index: &SubChunkIndex, key: &[u8]) -> Result<()> {
    if let Ok(key) = crate::ChunkKey::parse(key) {
        if key.tag == crate::ChunkKeyTag::SubChunkPrefix
            && index
                .get(&(key.dimension, key.x, key.z))
                .is_some_and(|column| column.mismatch)
        {
            return Err(WorldError::Io {
                path: "world-edit".into(),
                message: format!(
                    "chunk {},{} contains conflicting sub-chunk heights",
                    key.x, key.z
                ),
            });
        }
    }
    Ok(())
}

/// Stored `(key, value)` records.
pub(crate) type Records = Vec<(Vec<u8>, Vec<u8>)>;

/// The stored values of `keys`, in request order, skipping missing keys.
///
/// Reads go through one iterator in key order rather than `DB::get`:
/// rusty_leveldb's point lookup misses some records in tables Bedrock wrote
/// (whole sub-chunks vanished from previews), while iteration, which the
/// sub-chunk index is built from, reads them. A chunk's sub-chunks cost one
/// seek and a few steps forward.
pub(crate) fn read_records(
    db: &mut rusty_leveldb::DB,
    damage: &Damage,
    keys: Vec<Vec<u8>>,
) -> Result<Records> {
    use rusty_leveldb::LdbIterator;
    use std::cmp::Ordering;
    // Keys differing only in their last byte, such as a chunk's sub-chunks.
    let same_run = |a: &[u8], b: &[u8]| {
        a.len() == b.len() && !a.is_empty() && a[..a.len() - 1] == b[..b.len() - 1]
    };
    let mut iterator = db.new_iter().map_err(read_error)?;
    let mut order: Vec<usize> = (0..keys.len()).collect();
    order.sort_unstable_by(|&a, &b| keys[a].cmp(&keys[b]));
    let mut values: Vec<Option<Vec<u8>>> = vec![None; keys.len()];
    let mut previous: Option<&[u8]> = None;
    for index in order {
        let target = keys[index].as_slice();
        // A seek positions every table of the merge; within a run, stepping
        // forward is cheaper. But a table is left out of the merge once a seek in it
        // ends in a damaged block.
        if damage.is_accepted() || !previous.is_some_and(|previous| same_run(previous, target)) {
            iterator.seek(target);
        }
        previous = Some(target);
        while let Some((key, value)) = iterator.current() {
            match key.as_ref().cmp(target) {
                Ordering::Less => {
                    if !iterator.advance() {
                        break;
                    }
                }
                Ordering::Equal => {
                    values[index] = Some(value.to_vec());
                    break;
                }
                Ordering::Greater => break,
            }
        }
    }
    damage.check()?;
    Ok(keys
        .into_iter()
        .zip(values)
        .filter_map(|(key, value)| Some((key, value?)))
        .collect())
}

/// The stored value of `key`, read like [`read_records`].
pub(crate) fn read_record(
    db: &mut rusty_leveldb::DB,
    damage: &Damage,
    key: &[u8],
) -> Result<Option<Vec<u8>>> {
    Ok(read_records(db, damage, vec![key.to_vec()])?
        .pop()
        .map(|(_, value)| value))
}

/// The keys of sub-chunks, for one or more threads with a handle each on the
/// same files. They share `next`: which first byte of a key is read next. As that
/// is the lowest byte of a chunk's x, it spreads the chunks of any world.
#[cfg(not(target_arch = "wasm32"))]
pub(crate) fn scan_sub_chunk_keys(
    db: &mut rusty_leveldb::DB,
    damage: &Damage,
    next: &std::sync::atomic::AtomicUsize,
) -> Result<Vec<(crate::ChunkKey, bool)>> {
    use crate::keys::{ChunkKey, ChunkKeyTag};
    use rusty_leveldb::LdbIterator;

    let mut found = Vec::new();
    let mut visit = |key: &[u8], bytes: &[u8]| {
        if let Ok(key) = ChunkKey::parse(key) {
            if let (ChunkKeyTag::SubChunkPrefix, Some(y)) = (key.tag, key.sub_chunk_index) {
                found.push((key, crate::subchunk::check_height(bytes, y).is_err()));
            }
        }
    };
    let mut iterator = db.new_iter().map_err(read_error)?;
    if damage.is_accepted() {
        // Steps get past damaged blocks, but seeks don't.
        while iterator.advance() {
            if let Some((key, bytes)) = iterator.current() {
                visit(&key, &bytes);
            }
        }
        return Ok(found);
    }
    let mut first = None;
    loop {
        let claimed = next.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        let Ok(claimed) = u8::try_from(claimed) else {
            break;
        };
        // Behind the keys of the last byte are those of the next one there is.
        if first.is_none_or(|first| first < claimed) {
            iterator.seek(&[claimed]);
        }
        loop {
            // `current` borrows the value; `next` would copy every record.
            let Some((key, bytes)) = iterator.current() else {
                damage.check()?;
                return Ok(found);
            };
            first = key.first().copied();
            if first != Some(claimed) {
                break;
            }
            visit(&key, &bytes);
            iterator.advance();
        }
    }
    damage.check()?;
    Ok(found)
}

/// Have `records` in place of the stored ones, all at once.
pub(crate) fn write_records(
    db: &mut rusty_leveldb::DB,
    damage: &Damage,
    records: &[(Vec<u8>, Vec<u8>)],
) -> Result<()> {
    let mut batch = rusty_leveldb::WriteBatch::default();
    for (key, value) in records {
        batch.put(key, value);
    }
    let written = db.write(batch, false);
    damage.check_after_write()?;
    written.map_err(|status| WorldError::Io {
        path: std::path::PathBuf::from("world-db"),
        message: format!("could not change the world database: {status}"),
    })
}

pub(crate) fn read_error(status: rusty_leveldb::Status) -> WorldError {
    WorldError::Io {
        path: std::path::PathBuf::from("world-db"),
        message: format!("could not read the world database: {status}"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn records_read_as_single_lookups_do_in_sound_tables() {
        let mut db = rusty_leveldb::DB::open("get_many", rusty_leveldb::in_memory()).unwrap();
        let key = |chunk: u8, y: u8| vec![chunk, 0, 0, 0, 0x2f, y];
        for chunk in 0..3 {
            for y in [0u8, 1, 2, 3, 5, 8, 0xfc, 0xff] {
                db.put(&key(chunk, y), &[chunk, y, 7]).unwrap();
            }
        }
        db.flush().unwrap();
        // Newer values, deletions and keys only in the memtable.
        db.put(&key(1, 2), b"newer").unwrap();
        db.delete(&key(1, 3)).unwrap();
        db.put(&key(1, 4), b"memtable").unwrap();
        let requests = [
            vec![
                key(1, 0),
                key(1, 1),
                key(1, 2),
                key(1, 3),
                key(1, 4),
                key(1, 0xfc),
            ],
            vec![
                key(0, 0xff),
                key(0, 3),
                key(0, 1),
                key(0, 9),
                key(0, 1),
                key(0, 0xfc),
            ],
            vec![key(2, 0), key(1, 5), key(1, 8), key(2, 3)],
            vec![
                key(0, 0),
                key(0, 1),
                key(0, 2),
                key(0, 3),
                vec![9],
                key(2, 5),
            ],
            Vec::new(),
        ];
        for keys in requests {
            let expected: Vec<_> = keys
                .iter()
                .filter_map(|key| db.get(key).map(|value| (key.clone(), value.to_vec())))
                .collect();
            assert_eq!(
                read_records(&mut db, &Damage::default(), keys).unwrap(),
                expected
            );
        }
    }
}
