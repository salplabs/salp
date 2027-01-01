//! The file that says which outputs Salp wrote.
//!
//! It starts with a base of fixed-width columns in path order, and later saves
//! append records after it, each with its own checksum. This file decides what
//! a build may delete, so nothing damaged is believed: a base with a wrong
//! checksum holds no output at all, and reading stops at the first record that
//! is cut off or changed.
//!
//! ```text
//! base    magic, count u32, path bytes u32, checksum of the rest u64,
//!         path ends [u32], lengths [u64], times [u64], hashes [u128], paths
//! record  checksum of the rest u64, path bytes u32, kind u32,
//!         length u64, time u64, hash u128, path
//! ```
//!
//! Numbers are little-endian. A time of zero stands for none.

use std::collections::BTreeMap;

use xxhash_rust::xxh3::xxh3_64;

const MAGIC: [u8; 8] = *b"SalpOwn\x01";
const HEADER: usize = 24;
/// Bytes of one output in the base, without its path.
const ENTRY: usize = 36;
/// Bytes of a record before its path.
const RECORD: usize = 48;
const PUBLISHED: u32 = 1;
const REMOVED: u32 = 0;

/// An output as it was last published.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Owned {
    pub length: u64,
    /// See [`crate::hash128`].
    pub hash: u128,
    /// [`salp_fs::FileVersion::short`] as it was last seen holding these bytes.
    pub time: Option<u64>,
}

/// What a file says, as far as it can be believed.
#[derive(Debug, PartialEq, Eq)]
pub struct Decoded {
    pub entries: BTreeMap<String, Owned>,
    pub base: usize,
    /// Bytes read. The file is damaged when it has more.
    pub valid: usize,
}

/// A whole file of `entries`, which are in path order.
pub fn encode<'a>(entries: impl ExactSizeIterator<Item = (&'a str, Owned)> + Clone) -> Vec<u8> {
    let count = entries.len();
    let paths: usize = entries.clone().map(|(path, _)| path.len()).sum();
    let mut out = Vec::with_capacity(HEADER + count * ENTRY + paths);
    out.extend(MAGIC);
    out.extend(size(count).to_le_bytes());
    out.extend(size(paths).to_le_bytes());
    out.extend([0; 8]);
    let mut end = 0;
    for (path, _) in entries.clone() {
        end += path.len();
        out.extend(size(end).to_le_bytes());
    }
    for (_, owned) in entries.clone() {
        out.extend(owned.length.to_le_bytes());
    }
    for (_, owned) in entries.clone() {
        out.extend(owned.time.unwrap_or(0).to_le_bytes());
    }
    for (_, owned) in entries.clone() {
        out.extend(owned.hash.to_le_bytes());
    }
    for (path, _) in entries {
        out.extend(path.as_bytes());
    }
    let checksum = checksum(&out[8..16], &out[HEADER..]);
    out[16..HEADER].copy_from_slice(&checksum.to_le_bytes());
    out
}

/// Add a record that `path` was published, or removed when there is none.
pub fn append(out: &mut Vec<u8>, path: &str, owned: Option<Owned>) {
    let start = out.len();
    out.extend([0; 8]);
    out.extend(size(path.len()).to_le_bytes());
    let kind = if owned.is_some() { PUBLISHED } else { REMOVED };
    out.extend(kind.to_le_bytes());
    let Owned { length, hash, time } = owned.unwrap_or(Owned {
        length: 0,
        hash: 0,
        time: None,
    });
    out.extend(length.to_le_bytes());
    out.extend(time.unwrap_or(0).to_le_bytes());
    out.extend(hash.to_le_bytes());
    out.extend(path.as_bytes());
    let checksum = xxh3_64(&out[start + 8..]);
    out[start..start + 8].copy_from_slice(&checksum.to_le_bytes());
}

/// Read a file; `None` when its base is damaged.
pub fn decode(bytes: &[u8]) -> Option<Decoded> {
    if bytes.get(..8)? != MAGIC {
        return None;
    }
    let count = u32_at(bytes, 8)? as usize;
    let base = (u32_at(bytes, 12)? as usize)
        .checked_add(count.checked_mul(ENTRY)?)?
        .checked_add(HEADER)?;
    let body = bytes.get(HEADER..base)?;
    if checksum(&bytes[8..16], body) != u64_at(bytes, 16)? {
        return None;
    }
    let (ends, rest) = body.split_at(count * 4);
    let (lengths, rest) = rest.split_at(count * 8);
    let (times, rest) = rest.split_at(count * 8);
    let (hashes, paths) = rest.split_at(count * 16);
    let paths = std::str::from_utf8(paths).ok()?;
    let mut start = 0;
    let mut entries = Vec::with_capacity(count);
    for index in 0..count {
        let end = u32_at(ends, index * 4)? as usize;
        entries.push((
            paths.get(start..end)?.to_owned(),
            Owned {
                length: u64_at(lengths, index * 8)?,
                hash: u128_at(hashes, index * 16)?,
                time: time(u64_at(times, index * 8)?),
            },
        ));
        start = end;
    }
    // Sorted entries build the map in one pass.
    let mut entries: BTreeMap<_, _> = entries.into_iter().collect();
    let mut valid = base;
    while let Some((path, owned, end)) = record(bytes, valid) {
        match owned {
            Some(owned) => {
                entries.insert(path.to_owned(), owned);
            }
            None => {
                entries.remove(path);
            }
        }
        valid = end;
    }
    Some(Decoded {
        entries,
        base,
        valid,
    })
}

/// The whole and unchanged record at `start`, and where it ends.
fn record(bytes: &[u8], start: usize) -> Option<(&str, Option<Owned>, usize)> {
    let head = bytes.get(start..start.checked_add(RECORD)?)?;
    let end = (start + RECORD).checked_add(u32_at(head, 8)? as usize)?;
    if xxh3_64(bytes.get(start + 8..end)?) != u64_at(head, 0)? {
        return None;
    }
    let path = std::str::from_utf8(&bytes[start + RECORD..end]).ok()?;
    let owned = match u32_at(head, 12)? {
        PUBLISHED => Some(Owned {
            length: u64_at(head, 16)?,
            time: time(u64_at(head, 24)?),
            hash: u128_at(head, 32)?,
        }),
        REMOVED => None,
        _ => return None,
    };
    Some((path, owned, end))
}

/// The sizes are checked too: they decide where the log starts.
fn checksum(sizes: &[u8], body: &[u8]) -> u64 {
    let mut hasher = xxhash_rust::xxh3::Xxh3::new();
    hasher.update(sizes);
    hasher.update(body);
    hasher.digest()
}

fn size(value: usize) -> u32 {
    u32::try_from(value).expect("an ownership file stays below 4 GiB")
}

fn time(value: u64) -> Option<u64> {
    (value != 0).then_some(value)
}

fn u32_at(bytes: &[u8], at: usize) -> Option<u32> {
    Some(u32::from_le_bytes(bytes.get(at..at + 4)?.try_into().ok()?))
}

fn u64_at(bytes: &[u8], at: usize) -> Option<u64> {
    Some(u64::from_le_bytes(bytes.get(at..at + 8)?.try_into().ok()?))
}

fn u128_at(bytes: &[u8], at: usize) -> Option<u128> {
    Some(u128::from_le_bytes(
        bytes.get(at..at + 16)?.try_into().ok()?,
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn owned(seed: u8) -> Owned {
        Owned {
            length: seed.into(),
            hash: crate::hash128(&[seed]),
            time: (seed % 2 == 1).then_some(u64::MAX - u64::from(seed)),
        }
    }

    /// Where a record ends, and what a file holds up to there.
    type State = (usize, BTreeMap<String, Owned>);

    /// A file with a base and a log, and its state after each record.
    fn history() -> (Vec<u8>, Vec<State>) {
        let mut entries: BTreeMap<String, Owned> = ["", "out/BP/a.json", "out/BP/é🦀.json"]
            .into_iter()
            .zip(0..)
            .map(|(path, seed)| (path.to_owned(), owned(seed)))
            .collect();
        let mut bytes = encode(entries.iter().map(|(path, owned)| (path.as_str(), *owned)));
        let mut states = vec![(bytes.len(), entries.clone())];
        for (path, change) in [
            ("out/BP/a.json.bak", Some(owned(7))),
            ("out/BP/a.json", Some(owned(8))),
            ("out/BP/é🦀.json", None),
            ("out/BP/a.json.bak", None),
            ("out/BP/é🦀.json", Some(owned(9))),
        ] {
            append(&mut bytes, path, change);
            match change {
                Some(owned) => entries.insert(path.to_owned(), owned),
                None => entries.remove(path),
            };
            states.push((bytes.len(), entries.clone()));
        }
        (bytes, states)
    }

    #[test]
    fn a_file_cut_at_any_byte_holds_only_whole_records() {
        let (bytes, states) = history();
        assert_eq!(decode(&bytes).unwrap().valid, bytes.len());
        for length in 0..=bytes.len() {
            let read = decode(&bytes[..length]);
            let expected = states.iter().rev().find(|(end, _)| *end <= length);
            match (read, expected) {
                (None, None) => {}
                (Some(read), Some((end, entries))) => {
                    assert_eq!(&read.entries, entries, "cut at {length}");
                    assert_eq!((read.base, read.valid), (states[0].0, *end));
                }
                (read, expected) => panic!("cut at {length}: {read:?}, expected {expected:?}"),
            }
        }
    }

    #[test]
    fn a_changed_byte_ends_what_is_believed() {
        let (bytes, states) = history();
        for at in 0..bytes.len() {
            for flip in [1, 0x80, 0xff] {
                let mut damaged = bytes.clone();
                damaged[at] ^= flip;
                // Everything before the record the byte is in.
                let expected = states.iter().rev().find(|(end, _)| *end <= at);
                assert_eq!(
                    decode(&damaged).map(|read| (read.valid, read.entries)),
                    expected.cloned(),
                    "byte {at} ^ {flip}"
                );
            }
        }
    }

    #[test]
    fn no_outputs_are_a_file_too() {
        let bytes = encode(std::iter::empty());
        assert_eq!(bytes.len(), HEADER);
        assert!(decode(&bytes).unwrap().entries.is_empty());
        assert!(decode(b"").is_none());
        assert!(decode(b"{\"version\":7}").is_none());
    }
}
