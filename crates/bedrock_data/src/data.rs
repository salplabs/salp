//! External, release-pinned Bedrock resources. No resource bytes enter rustc.
//!
//! Every host loads one bundle that `cargo bedrock-data` wrote. Checkout
//! builds load the same bytes as releases; they only add a check that the
//! bundle still matches the checkout's sources.
use crate::BedrockDataError;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
#[cfg(not(target_arch = "wasm32"))]
use std::sync::atomic::{AtomicBool, Ordering};
use std::{
    borrow::Cow,
    collections::BTreeMap,
    ops::Deref,
    path::{Path, PathBuf},
    sync::{Arc, Mutex, OnceLock, Weak},
};

pub const BEDROCK_BUNDLE_NAME: &str = concat!("salp-bedrock-", env!("CARGO_PKG_VERSION"), ".bin");
/// The bundle layout this build reads and writes. Format 3 added the artifacts
/// `cargo bedrock-data` compiles under `compiled/`; format 4 replaced the JSON
/// index with a binary one and the second checksum with the body checksum;
/// format 5 stores the payload as one zstd frame instead of one gzip member;
/// format 6 stores identical files once, with an offset per index entry;
/// format 7 splits the payload into sections, one zstd frame each, which
/// decompress when a file of theirs is first read; format 8 compiles every
/// schema `$ref` to its absolute bundled URL, which catalogs rely on to
/// identify a reference's target by its node; format 9 flags schema objects
/// bounded by `x-salp-requires` `formatVersion` in the compiled IR; format 10
/// stores object keys naming a schema keyword as fixed keyword words; format 11
/// adds the `x-salp-removed` keyword word; format 12 adds the
/// compiled `schema/knownMembers.bin`; format 13 names files and schemas by
/// their path in the data, such as `bedrock/schema/entity/main.json`; format 14
/// adds each section's SHA-256 to the head, which hosts check when they read
/// the section.
pub(crate) const BUNDLE_FORMAT: u32 = 14;
/// Where compiled artifacts live in a bundle, beside the sources.
const COMPILED: &str = "compiled/";
/// Upper bound on the JSON head. Real heads are about 100 bytes.
const MAX_BUNDLE_HEAD: usize = 64 * 1024;
/// Upper bound on the zstd window. The compiler writes 4 MB windows.
const MAX_ZSTD_WINDOW: u64 = 8 * 1024 * 1024;
/// Upper bound on an inflated bundle payload. The index is a tighter cap when it is smaller.
const MAX_BUNDLE_PAYLOAD: usize = 64 * 1024 * 1024;
/// The process data, written once. Readers take no lock: every analysis
/// thread asks for it, often several times per file.
static STORE: OnceLock<Arc<BedrockData>> = OnceLock::new();
/// Held while the store is filled, so loading, installing and pinning a
/// preferred path are ordered.
static INSTALL: Mutex<()> = Mutex::new(());
#[cfg(not(target_arch = "wasm32"))]
static PREFERRED: Mutex<Option<PathBuf>> = Mutex::new(None);
#[cfg(not(target_arch = "wasm32"))]
static PREFERRED_TRUSTED: AtomicBool = AtomicBool::new(false);

pub(crate) fn error(message: impl Into<String>) -> BedrockDataError {
    BedrockDataError::Data(message.into())
}

/// A section's bytes. The extra box lets a [`Weak`] outlive the bytes: a weak `Arc<[u8]>` would keep the whole allocation.
type Buffer = Arc<Box<[u8]>>;

#[derive(Debug, Clone)]
pub struct DataBytes {
    bytes: Buffer,
    range: std::ops::Range<usize>,
}
impl Deref for DataBytes {
    type Target = [u8];
    #[inline]
    fn deref(&self) -> &[u8] {
        &self.bytes[self.range.clone()]
    }
}
impl DataBytes {
    /// `range` of these bytes, sharing their buffer, or `None` past their end.
    pub fn slice(&self, range: std::ops::Range<usize>) -> Option<Self> {
        if range.start > range.end || range.end > self.range.len() {
            return None;
        }
        Some(Self {
            bytes: Arc::clone(&self.bytes),
            range: self.range.start + range.start..self.range.start + range.end,
        })
    }
}
impl From<Vec<u8>> for DataBytes {
    fn from(bytes: Vec<u8>) -> Self {
        let range = 0..bytes.len();
        Self {
            bytes: Arc::new(bytes.into_boxed_slice()),
            range,
        }
    }
}
#[derive(Debug, Clone)]
pub struct DataFile {
    path: PathBuf,
    data: DataBytes,
}
impl DataFile {
    pub fn path(&self) -> &Path {
        &self.path
    }
    pub fn contents(&self) -> &[u8] {
        &self.data
    }
    pub fn contents_utf8(&self) -> Option<&str> {
        std::str::from_utf8(self.contents()).ok()
    }
}

/// Immutable release-pinned resources shared by project utilities and domain consumers.
/// Loads validate the resource inventory and lightning UTF-8. Domain-specific
/// declaration compilation belongs to `salp_bedrock::LightningResources`.
///
/// A bundle's files sit in sections, each read and decompressed the first
/// time one of its files is, so a host holds only the sections it reads.
pub struct BedrockData {
    files: BTreeMap<String, Entry>,
    sections: Box<[Section]>,
    source: Source,
    digest: Option<[u8; 32]>,
}

impl std::fmt::Debug for BedrockData {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("BedrockData")
            .field("files", &self.files.len())
            .field("sections", &self.sections)
            .finish()
    }
}

/// Where a file's bytes are: a range of one section.
#[derive(Debug, Clone)]
struct Entry {
    section: usize,
    range: std::ops::Range<usize>,
}

/// The section a pass assigns its artifacts to, or that the bundle compiler
/// assigns a source to; files without one go to [`CORE_SECTION`].
pub(crate) const CORE_SECTION: &str = "core";

/// Where a bundle's compressed sections are.
enum Source {
    /// The bytes the host handed over, or none when every section is plain.
    Bytes(Arc<[u8]>),
    /// The open bundle. Replacing the file at its path leaves this one as it
    /// is; writing into it fails the digest of the sections read afterwards.
    #[cfg(not(target_arch = "wasm32"))]
    File(std::fs::File),
}

impl Source {
    fn read(&self, range: std::ops::Range<usize>) -> Result<Cow<'_, [u8]>, BedrockDataError> {
        match self {
            Self::Bytes(bytes) => bytes
                .get(range)
                .map(Cow::Borrowed)
                .ok_or_else(|| error("truncated Bedrock bundle")),
            #[cfg(not(target_arch = "wasm32"))]
            Self::File(file) => {
                let mut frame = vec![0; range.len()];
                read_exact_at(file, &mut frame, range.start as u64).map_err(|err| {
                    match err.kind() {
                        std::io::ErrorKind::UnexpectedEof => {
                            error("truncated; the bundle changed while open")
                        }
                        _ => error(err.to_string()),
                    }
                })?;
                Ok(Cow::Owned(frame))
            }
        }
    }
}

/// Fill `bytes` from `offset` of `file`, whatever other threads read of it.
#[cfg(unix)]
fn read_exact_at(file: &std::fs::File, bytes: &mut [u8], offset: u64) -> std::io::Result<()> {
    std::os::unix::fs::FileExt::read_exact_at(file, bytes, offset)
}
#[cfg(windows)]
fn read_exact_at(
    file: &std::fs::File,
    mut bytes: &mut [u8],
    mut offset: u64,
) -> std::io::Result<()> {
    while !bytes.is_empty() {
        match std::os::windows::fs::FileExt::seek_read(file, bytes, offset) {
            Ok(0) => return Err(std::io::ErrorKind::UnexpectedEof.into()),
            Ok(read) => {
                bytes = &mut bytes[read..];
                offset += read as u64;
            }
            Err(err) if err.kind() == std::io::ErrorKind::Interrupted => {}
            Err(err) => return Err(err),
        }
    }
    Ok(())
}

/// One part of the payload, decompressed when one of its files is read.
///
/// Only the core section stays decompressed for the data's lifetime. Every
/// other section lives while something holds bytes of it: most are read once
/// and decoded into values that own their contents, so their buffer is freed
/// then; a later read decompresses again.
struct Section {
    name: Box<str>,
    /// Bytes once decompressed.
    length: usize,
    /// The section's zstd frame, unless its bytes were pinned from the start.
    frame: std::ops::Range<usize>,
    digest: [u8; 32],
    /// The core section once decompressed, and sources, which never are.
    /// Readers take no lock.
    pinned: OnceLock<Buffer>,
    /// Any other section, while some [`DataBytes`] holds it.
    held: Mutex<Weak<Box<[u8]>>>,
}

impl std::fmt::Debug for Section {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Section")
            .field("name", &self.name)
            .field("length", &self.length)
            .field("decompressed", &self.decompressed())
            .finish()
    }
}

impl Section {
    /// The section's bytes, read from `source` unless they are in memory.
    fn bytes(&self, source: &Source) -> Result<Buffer, BedrockDataError> {
        if let Some(bytes) = self.pinned.get() {
            return Ok(Arc::clone(bytes));
        }
        // Holding the lock while decompressing keeps concurrent first reads
        // from each decompressing their own copy.
        let mut held = self
            .held
            .lock()
            .unwrap_or_else(|poison| poison.into_inner());
        if let Some(bytes) = held.upgrade() {
            return Ok(bytes);
        }
        let bytes = Arc::new(
            self.decompress(source)
                .map_err(|err| error(format!("Bedrock bundle section {}: {err}", self.name)))?,
        );
        *held = Arc::downgrade(&bytes);
        if *self.name == *CORE_SECTION {
            let _ = self.pinned.set(Arc::clone(&bytes));
        }
        Ok(bytes)
    }

    fn decompress(&self, source: &Source) -> Result<Box<[u8]>, BedrockDataError> {
        let frame = source.read(self.frame.clone())?;
        if Sha256::digest(&frame)[..] != self.digest {
            return Err(error("checksum mismatch; the bundle changed while open"));
        }
        decompress(&frame, self.length)
    }

    /// Whether the section's bytes are in memory.
    fn decompressed(&self) -> bool {
        self.pinned.get().is_some()
            || self
                .held
                .lock()
                .unwrap_or_else(|poison| poison.into_inner())
                .strong_count()
                > 0
    }
}
/// The bundle path of the compiled artifact `name`.
pub fn compiled_path(name: &str) -> String {
    format!("{COMPILED}{name}")
}

/// A compiled artifact as versioned JSON, for [`BedrockData::decode_artifact`].
pub fn encode_artifact<T: Serialize>(version: u32, value: &T) -> Vec<u8> {
    #[derive(Serialize)]
    struct Envelope<'a, T> {
        version: u32,
        value: &'a T,
    }
    serde_json::to_vec(&Envelope { version, value }).expect("compiled artifacts serialize")
}

/// The JSON head every build can read, so an older or newer layout reports
/// itself as incompatible instead of failing to parse.
#[derive(Serialize, Deserialize)]
struct Head {
    format: u32,
    salp_version: String,
    /// The binary index's frame, which follows the head.
    index: StoredFrame,
    /// The sections' frames, which follow the index in this order.
    sections: Vec<SectionHead>,
}

/// A zstd frame's size as stored and once decompressed.
#[derive(Serialize, Deserialize)]
struct StoredFrame {
    stored: usize,
    length: usize,
}

#[derive(Serialize, Deserialize)]
struct SectionHead {
    name: String,
    #[serde(flatten)]
    frame: StoredFrame,
    /// SHA-256 of the stored frame.
    #[serde(with = "hex")]
    sha256: [u8; 32],
}

/// Digests in the head, as lowercase hex.
mod hex {
    use serde::{de::Error, Deserialize, Deserializer, Serializer};

    pub(super) fn encode(digest: &[u8; 32]) -> String {
        const DIGITS: &[u8; 16] = b"0123456789abcdef";
        digest
            .iter()
            .flat_map(|byte| [byte >> 4, byte & 15])
            .map(|digit| char::from(DIGITS[usize::from(digit)]))
            .collect()
    }

    pub(super) fn serialize<S: Serializer>(digest: &[u8; 32], out: S) -> Result<S::Ok, S::Error> {
        out.serialize_str(&encode(digest))
    }

    pub(super) fn deserialize<'de, D: Deserializer<'de>>(from: D) -> Result<[u8; 32], D::Error> {
        let text = String::deserialize(from)?;
        let mut digest = [0; 32];
        let (pairs, rest) = text.as_bytes().as_chunks::<2>();
        if pairs.len() != digest.len() || !rest.is_empty() {
            return Err(D::Error::custom("invalid SHA-256"));
        }
        for (byte, pair) in digest.iter_mut().zip(pairs) {
            let digit = |at: usize| char::from(pair[at]).to_digit(16);
            let (Some(high), Some(low)) = (digit(0), digit(1)) else {
                return Err(D::Error::custom("invalid SHA-256"));
            };
            *byte = (high << 4 | low) as u8;
        }
        Ok(digest)
    }
}

fn valid_path(path: &str) -> bool {
    !path.is_empty()
        && !path.contains(['\\', ':'])
        && path
            .split('/')
            .all(|p| !p.is_empty() && p != "." && p != "..")
}

/// One index entry: a file's bundle path and where its bytes are.
type IndexEntry = (String, Entry);

/// `(path, section, offset, length)` per entry in strictly ascending path
/// order: a `u16` path length, the path, a `u16` section, then `u32` offset
/// and length into that section, little-endian. Identical files share one
/// range.
fn encode_index<'a>(entries: impl Iterator<Item = (&'a str, &'a Entry)>) -> Vec<u8> {
    let mut index = Vec::new();
    for (path, entry) in entries {
        let path_length = u16::try_from(path.len()).expect("Bedrock resource paths fit u16");
        let section = u16::try_from(entry.section).expect("Bedrock sections fit u16");
        let offset = u32::try_from(entry.range.start).expect("Bedrock sections fit u32");
        let length = u32::try_from(entry.range.len()).expect("Bedrock resources fit u32");
        index.extend_from_slice(&path_length.to_le_bytes());
        index.extend_from_slice(path.as_bytes());
        index.extend_from_slice(&section.to_le_bytes());
        index.extend_from_slice(&offset.to_le_bytes());
        index.extend_from_slice(&length.to_le_bytes());
    }
    index
}

/// The entries of `index` over sections of `lengths` bytes. Each section's
/// distinct ranges must tile it exactly, so no byte is unindexed or shared
/// by two different files.
fn decode_index(mut index: &[u8], lengths: &[usize]) -> Result<Vec<IndexEntry>, BedrockDataError> {
    fn take<'a>(index: &mut &'a [u8], count: usize) -> Result<&'a [u8], BedrockDataError> {
        let (head, rest) = index
            .split_at_checked(count)
            .ok_or_else(|| error("truncated Bedrock bundle index"))?;
        *index = rest;
        Ok(head)
    }
    let word = |index: &mut &[u8]| -> Result<usize, BedrockDataError> {
        Ok(u32::from_le_bytes(take(index, 4)?.try_into().unwrap()) as usize)
    };
    let mut entries: Vec<IndexEntry> = Vec::new();
    while !index.is_empty() {
        let path_length = u16::from_le_bytes(take(&mut index, 2)?.try_into().unwrap()) as usize;
        let path = std::str::from_utf8(take(&mut index, path_length)?)
            .map_err(|_| error("invalid Bedrock bundle path"))?;
        let section = u16::from_le_bytes(take(&mut index, 2)?.try_into().unwrap()) as usize;
        let offset = word(&mut index)?;
        let length = word(&mut index)?;
        if !valid_path(path) {
            return Err(error("invalid Bedrock bundle path"));
        }
        // Ascending order is how encoding writes them, and rules out duplicates.
        if entries
            .last()
            .is_some_and(|(previous, _)| previous.as_str() >= path)
        {
            return Err(error("duplicate or unordered Bedrock bundle path"));
        }
        let section_length = *lengths
            .get(section)
            .ok_or_else(|| error("Bedrock bundle entry names a missing section"))?;
        let end = offset
            .checked_add(length)
            .filter(|&end| end <= section_length)
            .ok_or_else(|| error("Bedrock bundle entry out of bounds"))?;
        entries.push((
            path.to_owned(),
            Entry {
                section,
                range: offset..end,
            },
        ));
    }
    let mut ranges: Vec<_> = entries
        .iter()
        .map(|(_, entry)| (entry.section, entry.range.start, entry.range.end))
        .collect();
    ranges.sort_unstable();
    ranges.dedup();
    let mut covered = vec![0; lengths.len()];
    for (section, start, end) in ranges {
        if start != covered[section] {
            return Err(error("Bedrock bundle index does not tile its sections"));
        }
        covered[section] = end;
    }
    if covered != lengths {
        return Err(error("Bedrock bundle index does not cover its sections"));
    }
    Ok(entries)
}

/// Decompress one zstd frame, the index or a section, into a buffer of
/// exactly `length`. zstd's window sees across a section's files, which
/// gzip's 32 KB window cannot: the files of a section repeat each other.
fn decompress(stored: &[u8], length: usize) -> Result<Box<[u8]>, BedrockDataError> {
    if length > MAX_BUNDLE_PAYLOAD {
        return Err(error("Bedrock bundle payload too large"));
    }
    check_frame_header(stored, length as u64)?;
    let bytes = salp_zstd::decode(stored, length, &[])
        .map_err(|err| error(format!("Bedrock bundle zstd: {err}")))?;
    Ok(bytes.into_boxed_slice())
}

/// Reject a frame with a window beyond [`MAX_ZSTD_WINDOW`], another size, or
/// that needs a dictionary, from its first bytes.
fn check_frame_header(stored: &[u8], length: u64) -> Result<(), BedrockDataError> {
    let header = salp_zstd::Header::read(stored)
        .map_err(|err| error(format!("invalid Bedrock bundle zstd frame header: {err}")))?;
    if header.size.is_some_and(|size| size != length) {
        return Err(error(
            "Bedrock bundle zstd frame size does not match its head",
        ));
    }
    if header.window > MAX_ZSTD_WINDOW {
        return Err(error("Bedrock bundle zstd window too large"));
    }
    Ok(())
}

/// `payload` in a zstd frame of raw blocks, for bundles nobody ships: test
/// fixtures and callers of [`BedrockData::encode`]. `cargo bedrock-data`
/// compresses through [`BedrockData::encode_with`].
fn store_uncompressed(payload: &[u8]) -> Vec<u8> {
    const BLOCK: usize = 128 * 1024;
    let size = u32::try_from(payload.len()).expect("a bundle section is far below 4 GiB");
    // The magic number, a 4-byte content size, and a window of one block.
    let mut frame = vec![0x28, 0xb5, 0x2f, 0xfd, 0b1000_0000, 7 << 3];
    frame.extend(size.to_le_bytes());
    let count = payload.len().div_ceil(BLOCK).max(1);
    for index in 0..count {
        let block = &payload[index * BLOCK..payload.len().min((index + 1) * BLOCK)];
        // Bit 0 marks the last block, bits 1 and 2 its type (0: raw).
        let header = (block.len() as u32) << 3 | u32::from(index + 1 == count);
        frame.extend(&header.to_le_bytes()[..3]);
        frame.extend(block);
    }
    frame
}

/// The compatibility fields of a bundle index, read before the rest so an
/// older or newer layout reports itself instead of a parse error.
#[derive(Deserialize)]
struct BundleHeader {
    #[serde(default)]
    format: u64,
    #[serde(default)]
    salp_version: String,
}

/// Why a bundle with these compatibility fields cannot be read by this build.
fn incompatibility(header: &BundleHeader, version: &str) -> Option<String> {
    (header.format != u64::from(BUNDLE_FORMAT) || header.salp_version != version).then(|| {
        format!(
            "incompatible Bedrock bundle: format {}, Salp {}; expected format {BUNDLE_FORMAT}, Salp {version}",
            header.format, header.salp_version
        )
    })
}

/// Where the head ends, from a bundle's first [`PREFIX`] bytes and its size.
fn head_end(prefix: &[u8], length: usize) -> Result<usize, BedrockDataError> {
    if prefix.len() < PREFIX || &prefix[..8] != b"SALPDATA" {
        return Err(error("invalid Bedrock bundle header"));
    }
    let size = usize::try_from(u64::from_le_bytes(prefix[8..16].try_into().unwrap()))
        .ok()
        .filter(|size| (1..=MAX_BUNDLE_HEAD).contains(size))
        .ok_or_else(|| error("invalid Bedrock bundle head length"))?;
    PREFIX
        .checked_add(size)
        .filter(|&end| end <= length)
        .ok_or_else(|| error("truncated Bedrock bundle index"))
}

fn checksum_mismatch() -> BedrockDataError {
    error("Bedrock bundle checksum mismatch")
}

/// The digest in a bundle's prefix.
fn stored_digest(prefix: &[u8]) -> [u8; 32] {
    prefix[16..PREFIX].try_into().unwrap()
}

/// A bundle's layout: everything its head says, checked against its size.
struct Layout {
    index: std::ops::Range<usize>,
    index_length: usize,
    sections: Box<[Section]>,
}

impl Layout {
    /// Read the head of a bundle of `length` bytes, which ends at `end`.
    fn read(
        head: &[u8],
        end: usize,
        length: usize,
        version: &str,
    ) -> Result<Self, BedrockDataError> {
        // Parse the full Head in one pass; fall back to minimal BundleHeader only on
        // deserialize failure so older/incompatible bundle formats report cleanly.
        let head: Head = match serde_json::from_slice(head) {
            Ok(head) => head,
            Err(parse_err) => {
                let message = serde_json::from_slice::<BundleHeader>(head)
                    .ok()
                    .and_then(|header| incompatibility(&header, version))
                    .unwrap_or_else(|| format!("invalid Bedrock bundle head: {parse_err}"));
                return Err(error(message));
            }
        };
        let header = BundleHeader {
            format: u64::from(head.format),
            salp_version: head.salp_version,
        };
        if let Some(message) = incompatibility(&header, version) {
            return Err(error(message));
        }
        head.sections
            .iter()
            .try_fold(head.index.length, |total, section| {
                total.checked_add(section.frame.length)
            })
            .filter(|&total| total <= MAX_BUNDLE_PAYLOAD)
            .ok_or_else(|| error("Bedrock bundle payload too large"))?;
        // The frames follow the head back to back and fill the body.
        let mut at = end;
        let mut frame = |stored: usize| {
            let start = at;
            at = at
                .checked_add(stored)
                .filter(|&end| end <= length)
                .ok_or_else(|| error("truncated Bedrock bundle sections"))?;
            Ok(start..at)
        };
        let index = frame(head.index.stored)?;
        let sections = head
            .sections
            .into_iter()
            .map(|section| {
                Ok(Section {
                    name: section.name.into(),
                    length: section.frame.length,
                    frame: frame(section.frame.stored)?,
                    digest: section.sha256,
                    pinned: OnceLock::new(),
                    held: Mutex::default(),
                })
            })
            .collect::<Result<_, BedrockDataError>>()?;
        if at != length {
            return Err(error("trailing Bedrock bundle bytes"));
        }
        Ok(Self {
            index,
            index_length: head.index.length,
            sections,
        })
    }

    /// The files of the bundle, from its stored index.
    fn files(&self, index: &[u8]) -> Result<BTreeMap<String, Entry>, BedrockDataError> {
        let index = decompress(index, self.index_length)?;
        let lengths: Vec<usize> = self.sections.iter().map(|section| section.length).collect();
        Ok(decode_index(&index, &lengths)?.into_iter().collect())
    }
}

/// Magic, head length and the body's SHA-256.
const PREFIX: usize = 48;

impl BedrockData {
    pub fn from_bundle(bytes: Arc<[u8]>) -> Result<Self, BedrockDataError> {
        Self::from_versioned_bundle(bytes, env!("CARGO_PKG_VERSION"))
    }
    /// Decode and check a release bundle against its expected Salp version.
    /// Domain declaration/schema validation is performed by the domain consumers.
    pub fn from_versioned_bundle(
        bytes: Arc<[u8]>,
        version: &str,
    ) -> Result<Self, BedrockDataError> {
        Self::decode_bundle(bytes, version, None)
    }

    /// Compute the body digest with the host's SHA-256 implementation when
    /// available. The decoder owns the bytes throughout and checks the digest
    /// against the header just as on the synchronous path.
    pub async fn from_bundle_with_sha256(
        bytes: Arc<[u8]>,
        sha256: impl AsyncFnOnce(&[u8]) -> Option<[u8; 32]>,
    ) -> Result<Self, BedrockDataError> {
        head_end(&bytes, bytes.len())?;
        let digest = sha256(&bytes[PREFIX..]).await;
        Self::decode_bundle(bytes, env!("CARGO_PKG_VERSION"), digest)
    }

    /// The bundle in `bytes`, whose body has `digest` if the host hashed it.
    fn decode_bundle(
        bytes: Arc<[u8]>,
        version: &str,
        digest: Option<[u8; 32]>,
    ) -> Result<Self, BedrockDataError> {
        let end = head_end(&bytes, bytes.len())?;
        let stored = stored_digest(&bytes);
        if digest.unwrap_or_else(|| Sha256::digest(&bytes[PREFIX..]).into()) != stored {
            return Err(checksum_mismatch());
        }
        let layout = Layout::read(&bytes[PREFIX..end], end, bytes.len(), version)?;
        for section in &layout.sections {
            // Rejects windows and dictionaries before any section is read.
            check_frame_header(&bytes[section.frame.clone()], section.length as u64)?;
        }
        let files = layout.files(&bytes[layout.index.clone()])?;
        let source = Source::Bytes(bytes);
        Self::from_parts(files, layout.sections, source, Some(stored), true)
    }
    /// Resources from files keyed by bundle path: what the packager reads
    /// from a checkout, and what tests build fixtures from. Hosts load
    /// bundles.
    pub fn from_sources(files: BTreeMap<String, Vec<u8>>) -> Result<Self, BedrockDataError> {
        if let Some(path) = files.keys().find(|path| !valid_path(path)) {
            return Err(error(format!("invalid Bedrock resource path {path}")));
        }
        // Each source is a section of its own, already in memory.
        let mut sections = Vec::with_capacity(files.len());
        let files = files
            .into_iter()
            .map(|(path, bytes)| {
                let entry = Entry {
                    section: sections.len(),
                    range: 0..bytes.len(),
                };
                sections.push(Section {
                    name: CORE_SECTION.into(),
                    length: bytes.len(),
                    frame: 0..0,
                    digest: [0; 32],
                    pinned: OnceLock::from(Arc::new(bytes.into_boxed_slice())),
                    held: Mutex::default(),
                });
                (path, entry)
            })
            .collect();
        let source = Source::Bytes(Arc::default());
        Self::from_parts(files, sections.into(), source, None, true)
    }
    /// The bundle of these files for Salp `version`, uncompressed, in one
    /// section.
    pub fn encode(&self, version: &str) -> Vec<u8> {
        self.encode_with(version, |_| None, store_uncompressed)
    }
    /// The bundle of these files for Salp `version`: magic, head length,
    /// SHA-256 of the body, then the body: the JSON head, the binary index's
    /// zstd frame, and one zstd frame per section, which `compress` writes,
    /// of its files in path order. `section` names a file's section
    /// ([`CORE_SECTION`] when `None`). Deterministic when `compress` is.
    ///
    /// Fails when a file cannot be read, as when one of the bundle's own
    /// sections does not decompress.
    pub fn encode_with(
        &self,
        version: &str,
        section: impl Fn(&str) -> Option<String>,
        compress: impl Fn(&[u8]) -> Vec<u8>,
    ) -> Vec<u8> {
        // The core section first, then the others by name.
        let mut names: Vec<String> = vec![CORE_SECTION.to_owned()];
        let assigned: Vec<(&str, usize)> = self
            .files
            .keys()
            .map(|path| {
                let name = section(path).unwrap_or_else(|| CORE_SECTION.to_owned());
                let at = names
                    .iter()
                    .position(|known| *known == name)
                    .unwrap_or_else(|| {
                        names.push(name);
                        names.len() - 1
                    });
                (path.as_str(), at)
            })
            .collect();
        let mut order: Vec<usize> = (0..names.len()).collect();
        order[1..].sort_by(|a, b| names[*a].cmp(&names[*b]));
        let position: Vec<usize> = {
            let mut position = vec![0; names.len()];
            for (at, &name) in order.iter().enumerate() {
                position[name] = at;
            }
            position
        };
        // Each distinct file is stored once, in the section of its first
        // path; identical files share its range.
        let mut payloads: Vec<Vec<u8>> = vec![Vec::new(); names.len()];
        let mut stored_at: std::collections::HashMap<Vec<u8>, Entry> =
            std::collections::HashMap::new();
        let entries: Vec<(&str, Entry)> = assigned
            .into_iter()
            .map(|(path, name)| {
                let bytes = self.bytes(path).expect("bundled files read");
                let section = position[name];
                let entry = stored_at
                    .entry(bytes.to_vec())
                    .or_insert_with(|| {
                        let payload = &mut payloads[name];
                        let start = payload.len();
                        payload.extend_from_slice(&bytes);
                        Entry {
                            section,
                            range: start..payload.len(),
                        }
                    })
                    .clone();
                (path, entry)
            })
            .collect();
        let mut payloads: Vec<(String, Vec<u8>)> = order
            .iter()
            .map(|&name| (names[name].clone(), std::mem::take(&mut payloads[name])))
            .collect();
        // A section no file is stored in (the core, when every file was
        // assigned elsewhere) is left out, which shifts the sections after it
        // down by one. One holding only empty files stays, with no bytes.
        let empty: Vec<usize> = (0..payloads.len())
            .filter(|&at| entries.iter().all(|(_, entry)| entry.section != at))
            .collect();
        let mut at = 0;
        payloads.retain(|_| {
            at += 1;
            !empty.contains(&(at - 1))
        });
        let shift = |section: usize| section - empty.iter().filter(|&&gone| gone < section).count();
        let entries: Vec<(&str, Entry)> = entries
            .into_iter()
            .map(|(path, entry)| {
                (
                    path,
                    Entry {
                        section: shift(entry.section),
                        range: entry.range,
                    },
                )
            })
            .collect();
        let index = encode_index(entries.iter().map(|(path, entry)| (*path, entry)));
        let index_frame = compress(&index);
        let frames: Vec<(String, usize, Vec<u8>)> = payloads
            .into_iter()
            .map(|(name, payload)| (name, payload.len(), compress(&payload)))
            .collect();
        let mut body = serde_json::to_vec(&Head {
            format: BUNDLE_FORMAT,
            salp_version: version.to_owned(),
            index: StoredFrame {
                stored: index_frame.len(),
                length: index.len(),
            },
            sections: frames
                .iter()
                .map(|(name, length, frame)| SectionHead {
                    name: name.clone(),
                    frame: StoredFrame {
                        stored: frame.len(),
                        length: *length,
                    },
                    sha256: Sha256::digest(frame).into(),
                })
                .collect(),
        })
        .expect("bundle head serializes");
        let head_len = body.len() as u64;
        body.extend_from_slice(&index_frame);
        for (_, _, frame) in &frames {
            body.extend_from_slice(frame);
        }
        let mut bundle = b"SALPDATA".to_vec();
        bundle.extend_from_slice(&head_len.to_le_bytes());
        bundle.extend_from_slice(&Sha256::digest(&body));
        bundle.extend_from_slice(&body);
        bundle
    }
    /// Load the bundle file at `path`.
    #[cfg(not(target_arch = "wasm32"))]
    pub fn from_file(path: &Path) -> Result<Self, BedrockDataError> {
        Self::read_file(path, None)
    }

    #[cfg(not(target_arch = "wasm32"))]
    pub(crate) fn read_file(
        path: &Path,
        checkout: Option<(&Path, bool)>,
    ) -> Result<Self, BedrockDataError> {
        Self::read_file_with_trust(path, checkout, false)
    }

    #[cfg(not(target_arch = "wasm32"))]
    fn read_file_with_trust(
        path: &Path,
        checkout: Option<(&Path, bool)>,
        trusted_installed: bool,
    ) -> Result<Self, BedrockDataError> {
        let read = || {
            use std::io::Read;
            let mut file = std::fs::File::open(path).map_err(|e| error(e.to_string()))?;
            let length = file.metadata().map_err(|e| error(e.to_string()))?.len();
            let length = usize::try_from(length).map_err(|e| error(e.to_string()))?;
            let mut read = |bytes: &mut [u8]| {
                file.read_exact(bytes)
                    .map_err(|_| error("truncated Bedrock bundle"))
            };
            let mut prefix = [0; PREFIX];
            if length < PREFIX {
                return Err(error("invalid Bedrock bundle header"));
            }
            read(&mut prefix)?;
            if let Some((source, require_stamp)) = checkout {
                crate::checkout::ensure_current(path, source, &prefix, require_stamp)?;
            }
            let end = head_end(&prefix, length)?;
            let mut head = vec![0; end - PREFIX];
            read(&mut head)?;
            let layout = Layout::read(&head, end, length, env!("CARGO_PKG_VERSION"));
            // The index and head used are the bytes hashed. The sections pass
            // through a small buffer; each is checked again when it is read.
            let mut index = Vec::new();
            if let Ok(layout) = &layout {
                index.resize(layout.index.len(), 0);
                read(&mut index)?;
            }
            if !trusted_installed {
                let mut digest = Sha256::new();
                digest.update(&head);
                digest.update(&index);
                let mut left = length - end - index.len();
                let mut buffer = vec![0; left.min(64 * 1024)];
                while left > 0 {
                    let count = left.min(buffer.len());
                    let part = &mut buffer[..count];
                    read(part)?;
                    digest.update(part);
                    left -= count;
                }
                if digest.finalize()[..] != prefix[16..] {
                    return Err(checksum_mismatch());
                }
            }
            drop(head);
            let layout = layout?;
            let files = layout.files(&index)?;
            Self::from_parts(
                files,
                layout.sections,
                Source::File(file),
                Some(stored_digest(&prefix)),
                !trusted_installed,
            )
        };
        read()
            .map_err(|e| {
                error(format!(
                    "{}: {e}. Run `cargo bedrock-data` in a checkout, install the matching Bedrock resource or set SALP_BEDROCK_DATA to its location",
                    path.display()
                ))
            })
    }
    fn from_parts(
        files: BTreeMap<String, Entry>,
        sections: Box<[Section]>,
        source: Source,
        digest: Option<[u8; 32]>,
        eager_utf8_check: bool,
    ) -> Result<Self, BedrockDataError> {
        let data = Self {
            files,
            sections,
            source,
            digest,
        };
        if eager_utf8_check {
            for path in data.files.keys() {
                if crate::in_folder(path, "lightningCache/") {
                    std::str::from_utf8(&data.bytes(path)?)
                        .map_err(|err| error(format!("{path}: {err}")))?;
                }
            }
        }
        data.validate()?;
        Ok(data)
    }

    /// Header SHA-256 digest of the loaded Bedrock bundle, when loaded from a bundle.
    pub fn bundle_digest_hex(&self) -> Option<String> {
        self.digest.as_ref().map(hex::encode)
    }

    /// The sections of this data by name, and whether each is in memory.
    pub fn sections(&self) -> impl Iterator<Item = (&str, bool)> {
        self.sections
            .iter()
            .map(|section| (&*section.name, section.decompressed()))
    }

    /// The shapes of vanilla blocks, as their checked JSON text: hosts relay
    /// them without building a tree.
    pub fn read_block_models(&self) -> Result<Box<serde_json::value::RawValue>, BedrockDataError> {
        let path = "bedrock/studio/voxel/blockModels.json";
        let text = String::from_utf8(self.bytes(path)?.to_vec())
            .map_err(|err| error(format!("{path}: {err}")))?;
        let value = serde_json::value::RawValue::from_string(text)
            .map_err(|err| error(format!("{path}: {err}")))?;
        if !value.get().starts_with('{') {
            return Err(error(format!("{path}: expected a JSON object")));
        }
        Ok(value)
    }

    /// The artifact the bundle compiler wrote under `name`.
    pub fn compiled(&self, name: &str) -> Result<DataBytes, BedrockDataError> {
        let path = compiled_path(name);
        if !self.files.contains_key(&path) {
            return Err(error(format!(
                "the Bedrock bundle has no compiled {name}; rebuild it with `cargo bedrock-data`"
            )));
        }
        self.bytes(&path)
    }

    /// The artifact `name`, written by [`encode_artifact`] with `version`.
    /// Any other version is a bundle built by other code.
    pub fn decode_artifact<T: serde::de::DeserializeOwned>(
        &self,
        name: &str,
        version: u32,
    ) -> Result<T, BedrockDataError> {
        let bytes = self.compiled(name)?;
        let stale = || {
            error(format!(
                "compiled/{name} is from other code; rebuild with `cargo bedrock-data`"
            ))
        };
        #[derive(Deserialize)]
        struct Envelope<T> {
            version: u32,
            value: T,
        }
        match serde_json::from_slice::<Envelope<T>>(&bytes) {
            Ok(envelope) if envelope.version == version => Ok(envelope.value),
            Ok(_) => Err(stale()),
            Err(err) => {
                #[derive(Deserialize)]
                struct Version {
                    version: u32,
                }
                match serde_json::from_slice::<Version>(&bytes) {
                    Ok(found) if found.version != version => Err(stale()),
                    Ok(_) => Err(error(format!(
                        "compiled/{name}: {err}; rebuild with `cargo bedrock-data`"
                    ))),
                    Err(_) => Err(stale()),
                }
            }
        }
    }

    fn validate(&self) -> Result<(), BedrockDataError> {
        for name in [
            "bedrock/fileDefinition/script.json",
            "bedrock/packDefinitions.json",
            "bedrock/experimentalGameplay.json",
            "bedrock/formatVersions.json",
            "bedrock/minecraftVersions.json",
        ] {
            // Presence only: reading would decompress their sections.
            if !self.files.contains_key(name) {
                return Err(error(format!("missing Bedrock resource {name}")));
            }
        }
        for prefix in ["bedrock/fileDefinition/", "bedrock/lightningCache/"] {
            if !self.files.keys().any(|p| p.starts_with(prefix)) {
                return Err(error(format!("missing Bedrock resources: {prefix}")));
            }
        }
        Ok(())
    }
    /// The bytes of file `path`, decompressing its section on first read.
    pub fn bytes(&self, path: &str) -> Result<DataBytes, BedrockDataError> {
        let entry = self
            .files
            .get(path)
            .ok_or_else(|| error(format!("missing Bedrock resource {path}")))?;
        Ok(DataBytes {
            bytes: self.sections[entry.section].bytes(&self.source)?,
            range: entry.range.clone(),
        })
    }
    pub fn text(&self, path: &str) -> Result<Arc<str>, BedrockDataError> {
        let bytes = self.bytes(path)?;
        std::str::from_utf8(&bytes)
            .map(Arc::from)
            .map_err(|e| error(format!("{path}: {e}")))
    }
    /// Every file under `prefix`, decompressing the sections they sit in.
    pub fn files(&self, prefix: &str) -> Result<Vec<DataFile>, BedrockDataError> {
        self.files
            .keys()
            .filter_map(|path| Some((path, path.strip_prefix(prefix)?)))
            .map(|(path, relative)| {
                Ok(DataFile {
                    path: relative.into(),
                    data: self.bytes(path)?,
                })
            })
            .collect()
    }

    /// Every file under `folder`, such as `schema/`, of the shared data and of
    /// the target, with its whole path.
    pub fn folder_files(&self, folder: &str) -> Result<Vec<DataFile>, BedrockDataError> {
        self.files
            .keys()
            .filter(|path| crate::in_folder(path, folder))
            .map(|path| {
                Ok(DataFile {
                    path: path.into(),
                    data: self.bytes(path)?,
                })
            })
            .collect()
    }

    /// Every file path under `prefix`, without reading any.
    pub fn paths<'a>(&'a self, prefix: &'a str) -> impl Iterator<Item = &'a str> + 'a {
        self.files
            .keys()
            .filter(move |path| path.starts_with(prefix))
            .map(String::as_str)
    }
}

/// Explicit handle to immutable Bedrock resources.
///
/// Prefer threading this through callers instead of calling [`bedrock_data`].
/// The process store remains the installer until session-scoped ownership lands.
#[derive(Debug, Clone)]
pub struct BedrockDataHandle {
    data: Arc<BedrockData>,
}

impl BedrockDataHandle {
    /// Process-installed data, loading native discovery on first use.
    pub fn current() -> Result<Self, BedrockDataError> {
        Ok(Self {
            data: bedrock_data()?,
        })
    }

    /// Install `data` as the process store and return its handle.
    pub fn initialize(data: BedrockData) -> Result<Self, BedrockDataError> {
        let handle = Self {
            data: Arc::new(data),
        };
        let _install = INSTALL
            .lock()
            .map_err(|_| error("Bedrock data lock poisoned"))?;
        STORE
            .set(Arc::clone(&handle.data))
            .map_err(|_| error("Bedrock data is already initialized"))?;
        Ok(handle)
    }

    pub fn arc(&self) -> Arc<BedrockData> {
        Arc::clone(&self.data)
    }
}

impl Deref for BedrockDataHandle {
    type Target = BedrockData;

    fn deref(&self) -> &Self::Target {
        &self.data
    }
}

/// Publish immutable data before constructing any data-dependent services.
/// Reinitializing with different data is forbidden; failures leave initialization retryable.
pub fn initialize_bedrock_data(data: BedrockData) -> Result<(), BedrockDataError> {
    BedrockDataHandle::initialize(data).map(|_| ())
}
/// Pin the native data path before any concurrent `bedrock_data()` call.
/// Does not load bytes.
///
/// Returns `true` when the pin was recorded, `false` when the process store is
/// already populated (order-sensitive no-op) or a lock is poisoned.
///
/// Sets `PREFERRED` while still holding `INSTALL` so a concurrent
/// `bedrock_data()` cannot load the default path into the store before the
/// pin is visible (TOCTOU).
#[cfg(not(target_arch = "wasm32"))]
pub fn prefer_bedrock_data_path(path: PathBuf) -> bool {
    let Ok(_install) = INSTALL.lock() else {
        return false;
    };
    let ok = prefer_path_while_store_empty(STORE.get().is_some(), &PREFERRED, path);
    if ok {
        PREFERRED_TRUSTED.store(false, Ordering::Release);
    }
    ok
}

/// Pin a trusted packaged resource-dir Bedrock bundle path (e.g., inside a
/// signed desktop application bundle), allowing `bedrock_data()` to skip
/// redundant full-body SHA-256 re-hashing on startup.
#[cfg(not(target_arch = "wasm32"))]
pub fn prefer_trusted_bedrock_data_path(path: PathBuf) -> bool {
    let Ok(_install) = INSTALL.lock() else {
        return false;
    };
    let ok = prefer_path_while_store_empty(STORE.get().is_some(), &PREFERRED, path);
    if ok {
        PREFERRED_TRUSTED.store(true, Ordering::Release);
    }
    ok
}

/// Lock protocol for [`prefer_bedrock_data_path`]: write the pin under the
/// install lock so loaders that require the same lock observe it.
///
/// Returns `false` when the store is already filled — callers/tests treat that
/// as the explicit late-pin failure mode.
#[cfg(not(target_arch = "wasm32"))]
fn prefer_path_while_store_empty(
    filled: bool,
    preferred: &Mutex<Option<PathBuf>>,
    path: PathBuf,
) -> bool {
    if filled {
        return false;
    }
    if let Ok(mut preferred) = preferred.lock() {
        *preferred = Some(path);
        return true;
    }
    false
}

/// Installed binaries must report missing or corrupt resources even on the
/// machine that built them. Only Cargo outputs can use the checkout bundle.
#[cfg(not(target_arch = "wasm32"))]
fn resolve_bedrock_data_path(
    env: Option<PathBuf>,
    preferred: Option<PathBuf>,
    bundles: [PathBuf; 2],
) -> PathBuf {
    if let Some(path) = env {
        return path;
    }
    if let Some(path) = preferred {
        return path;
    }
    let [adjacent, workspace] = bundles;
    let cargo_output = workspace.parent().and_then(Path::parent);
    if cargo_output.is_some_and(|target| adjacent.starts_with(target)) && !adjacent.exists() {
        workspace
    } else {
        adjacent
    }
}

pub fn bedrock_data() -> Result<Arc<BedrockData>, BedrockDataError> {
    if let Some(data) = STORE.get() {
        return Ok(Arc::clone(data));
    }
    let _install = INSTALL
        .lock()
        .map_err(|_| error("Bedrock data lock poisoned"))?;
    // Another thread may have filled the store while this one waited.
    if let Some(data) = STORE.get() {
        return Ok(Arc::clone(data));
    }
    #[cfg(not(target_arch = "wasm32"))]
    {
        let env = std::env::var_os("SALP_BEDROCK_DATA").map(PathBuf::from);
        let preferred = PREFERRED
            .lock()
            .map_err(|_| error("Bedrock preferred path lock poisoned"))?
            .clone();
        let executable = std::env::current_exe().map_err(|e| error(e.to_string()))?;
        let adjacent = executable
            .parent()
            .ok_or_else(|| error("executable has no directory"))?
            .join(BEDROCK_BUNDLE_NAME);
        let workspace = crate::checkout::default_bundle_directory().join(BEDROCK_BUNDLE_NAME);
        // Desktop builds copy an unstamped bundle beside the executable.
        // A checkout's default must be the stamped workspace bundle.
        let in_checkout = cfg!(any(debug_assertions, test))
            && crate::checkout::root().join("data.json").is_file();
        let env_set = env.is_some();
        let preferred_pinned = preferred.clone();
        let preferred = preferred.or_else(|| in_checkout.then(|| workspace.clone()));
        let path = resolve_bedrock_data_path(env, preferred, [adjacent, workspace.clone()]);
        let source = match in_checkout {
            true if path == workspace => Some(crate::checkout::source_directory()?),
            // A bundle from elsewhere may have a stamp, but needs none.
            true => crate::checkout::source_directory().ok(),
            false => None,
        };
        let check_checkout = source
            .as_ref()
            .map(|source| (source.as_path(), path == workspace));
        let trusted_installed = !env_set
            && check_checkout.is_none()
            && PREFERRED_TRUSTED.load(Ordering::Acquire)
            && preferred_pinned
                .as_ref()
                .is_some_and(|pinned| pinned == &path);
        let data = Arc::new(BedrockData::read_file_with_trust(
            &path,
            check_checkout,
            trusted_installed,
        )?);
        // Filled under `INSTALL` after the check above, so this cannot race.
        let _ = STORE.set(Arc::clone(&data));
        Ok(data)
    }
    #[cfg(target_arch = "wasm32")]
    {
        Err(error(
            "Bedrock data is not initialized; call initializeBedrockData before creating services",
        ))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::checkout::{read_sources, source_directory};
    use serde_json::{json, Value};

    fn source() -> BedrockData {
        BedrockData::from_sources(read_sources(&source_directory().unwrap()).unwrap())
            .expect("checkout resources load")
    }

    /// A bundle around hand-written parts, for tampering: one section, as
    /// [`BedrockData::encode`] writes it.
    struct Parts {
        head: Value,
        entries: Vec<IndexEntry>,
        payload: Vec<u8>,
    }
    impl Parts {
        /// The checkout's resources, split into parts.
        fn checkout() -> Self {
            let source = source();
            let mut payload = Vec::new();
            let mut stored_at = std::collections::HashMap::<Vec<u8>, std::ops::Range<usize>>::new();
            let entries = source
                .files
                .keys()
                .map(|path| {
                    let bytes = source.bytes(path).unwrap();
                    let range = stored_at
                        .entry(bytes.to_vec())
                        .or_insert_with(|| {
                            let start = payload.len();
                            payload.extend_from_slice(&bytes);
                            start..payload.len()
                        })
                        .clone();
                    (path.clone(), Entry { section: 0, range })
                })
                .collect();
            Self {
                head: json!({"format": BUNDLE_FORMAT, "salp_version": env!("CARGO_PKG_VERSION")}),
                entries,
                payload,
            }
        }
        fn assemble(&self) -> Arc<[u8]> {
            self.assemble_with(|_| {})
        }
        /// The bundle, with `edit` applied to the section's compressed frame.
        fn assemble_with(&self, edit: impl FnOnce(&mut Vec<u8>)) -> Arc<[u8]> {
            let index = encode_index(
                self.entries
                    .iter()
                    .map(|(path, entry)| (path.as_str(), entry)),
            );
            let index_frame = store_uncompressed(&index);
            let mut section = store_uncompressed(&self.payload);
            edit(&mut section);
            let mut head = self.head.clone();
            head["index"] = json!({"stored": index_frame.len(), "length": index.len()});
            head["sections"] = json!([{
                "name": CORE_SECTION,
                "stored": section.len(),
                "length": self.payload.len(),
                "sha256": hex::encode(&Sha256::digest(&section).into()),
            }]);
            let mut body = serde_json::to_vec(&head).unwrap();
            let head_len = body.len() as u64;
            body.extend(index_frame);
            body.extend(section);
            let mut bytes = b"SALPDATA".to_vec();
            bytes.extend(head_len.to_le_bytes());
            bytes.extend(Sha256::digest(&body));
            bytes.extend(body);
            bytes.into()
        }
    }

    #[test]
    fn encoded_bundles_round_trip_into_one_buffer() {
        let sources = source();
        let bytes = sources.encode(env!("CARGO_PKG_VERSION"));
        assert_eq!(bytes, sources.encode(env!("CARGO_PKG_VERSION")));
        let parts = Parts::checkout();
        assert_eq!(
            &*parts.assemble(),
            bytes.as_slice(),
            "the parts mirror encode"
        );
        let bundle = BedrockData::from_bundle(bytes.into()).expect("encoded bundle loads");
        assert_eq!(sources.files.len(), bundle.files.len());
        for path in sources.files.keys() {
            assert_eq!(
                &*sources.bytes(path).unwrap(),
                &*bundle.bytes(path).unwrap(),
                "{path}"
            );
        }
        // One section: every file shares its buffer.
        let first = bundle.bytes("bedrock/packDefinitions.json").unwrap();
        assert!(bundle
            .files
            .keys()
            .all(|path| Arc::ptr_eq(&first.bytes, &bundle.bytes(path).unwrap().bytes)));
    }

    /// The sources with every file under `schema/` in a `schemas` section and
    /// `studio/` in an `art` section: the order sections are first seen in
    /// (by path) is not their sorted order.
    fn sectioned(data: &BedrockData) -> Vec<u8> {
        data.encode_with(
            env!("CARGO_PKG_VERSION"),
            |path| {
                ["schema", "studio"]
                    .into_iter()
                    .find(|folder| crate::in_folder(path, &format!("{folder}/")))
                    .map(|folder| if folder == "studio" { "art" } else { "schemas" }.to_owned())
            },
            store_uncompressed,
        )
    }

    #[test]
    fn sections_are_in_memory_while_their_bytes_are_held() {
        let sources = source();
        let bundle = BedrockData::from_bundle(sectioned(&sources).into()).unwrap();
        let state = |bundle: &BedrockData| {
            bundle
                .sections()
                .map(|(name, decompressed)| (name.to_owned(), decompressed))
                .collect::<Vec<_>>()
        };
        // Loading reads the core section (lightning is checked), not the
        // others.
        assert_eq!(
            state(&bundle),
            [
                ("core".to_owned(), true),
                ("art".to_owned(), false),
                ("schemas".to_owned(), false),
            ]
        );
        assert!(bundle.paths("bedrock/schema/").count() > 100);
        assert!(
            !bundle.sections().nth(2).unwrap().1,
            "listing reads nothing"
        );
        let path = bundle.paths("bedrock/schema/").next().unwrap().to_owned();
        let held = bundle.bytes(&path).unwrap();
        assert_eq!(&*held, &*sources.bytes(&path).unwrap());
        let other = bundle.paths("bedrock/schema/").nth(1).unwrap().to_owned();
        assert!(
            Arc::ptr_eq(&held.bytes, &bundle.bytes(&other).unwrap().bytes),
            "a held section is not decompressed again"
        );
        assert_eq!(
            state(&bundle),
            [
                ("core".to_owned(), true),
                ("art".to_owned(), false),
                ("schemas".to_owned(), true),
            ]
        );
        // Once nothing holds its bytes, a section other than the core is
        // freed, and decompressed again on the next read.
        drop(held);
        assert_eq!(
            state(&bundle),
            [
                ("core".to_owned(), true),
                ("art".to_owned(), false),
                ("schemas".to_owned(), false),
            ]
        );
        assert_eq!(
            &*bundle.bytes(&path).unwrap(),
            &*sources.bytes(&path).unwrap()
        );
        for path in sources.files.keys() {
            assert_eq!(
                &*bundle.bytes(path).unwrap(),
                &*sources.bytes(path).unwrap(),
                "{path}"
            );
        }
        // Re-encoding a bundle gives the same bytes.
        assert_eq!(sectioned(&bundle), sectioned(&sources));
    }

    #[test]
    fn a_corrupt_section_fails_its_reads_and_nothing_else() {
        let sources = source();
        let mut bytes = sectioned(&sources);
        let head_len = u64::from_le_bytes(bytes[8..16].try_into().unwrap()) as usize;
        let mut head: Head = serde_json::from_slice(&bytes[48..48 + head_len]).unwrap();
        let mut at = 48 + head_len + head.index.stored;
        for section in &mut head.sections {
            if section.name == "schemas" {
                // Valid zstd header without a size, then a reserved block type.
                assert!(section.frame.stored >= 9);
                bytes[at + 4..at + 9].copy_from_slice(&[0, 0, 7, 0, 0]);
                section.sha256 = Sha256::digest(&bytes[at..at + section.frame.stored]).into();
                break;
            }
            at += section.frame.stored;
        }
        let head = serde_json::to_vec(&head).unwrap();
        assert_eq!(head.len(), head_len);
        bytes[48..48 + head_len].copy_from_slice(&head);
        let digest = Sha256::digest(&bytes[48..]);
        bytes[16..48].copy_from_slice(&digest);
        let bundle = BedrockData::from_bundle(bytes.into()).expect("other sections load");
        let schema = bundle.paths("bedrock/schema/").next().unwrap().to_owned();
        let error = bundle.bytes(&schema).expect_err("invalid schemas block");
        assert!(error.to_string().contains("schemas"), "{error}");
        assert!(bundle.bytes(&schema).is_err());
        assert!(bundle.files("bedrock/schema/").is_err());
        assert_eq!(
            &*bundle.bytes("bedrock/packDefinitions.json").unwrap(),
            &*sources.bytes("bedrock/packDefinitions.json").unwrap()
        );
    }

    #[test]
    fn sections_of_empty_files_and_an_empty_core_round_trip() {
        let mut files = read_sources(&source_directory().unwrap()).unwrap();
        files.insert("zz/empty.txt".into(), Vec::new());
        let data = BedrockData::from_sources(files).unwrap();
        for section in [
            // `zz` holds only an empty file.
            &(|path: &str| path.starts_with("zz/").then(|| "zz".to_owned())) as &dyn Fn(&str) -> _,
            // Nothing is left in the core.
            &|path: &str| Some(if path.starts_with("zz/") { "zz" } else { "all" }.to_owned()),
        ] {
            let bytes = data.encode_with(env!("CARGO_PKG_VERSION"), section, store_uncompressed);
            let bundle = BedrockData::from_bundle(bytes.into()).unwrap();
            for path in data.files.keys() {
                assert_eq!(
                    &*bundle.bytes(path).unwrap(),
                    &*data.bytes(path).unwrap(),
                    "{path}"
                );
            }
        }
    }

    #[test]
    fn identical_files_are_stored_once() {
        let mut files = read_sources(&source_directory().unwrap()).unwrap();
        let copied = files["bedrock/packDefinitions.json"].clone();
        let single = BedrockData::from_sources(files.clone()).unwrap();
        files.insert("bedrock/schema/copy-of-packs.json".into(), copied.clone());
        let doubled = BedrockData::from_sources(files).unwrap();
        let payload = |data: &BedrockData| {
            let bundle =
                BedrockData::from_bundle(data.encode(env!("CARGO_PKG_VERSION")).into()).unwrap();
            bundle.sections[0].length
        };
        assert_eq!(payload(&doubled), payload(&single));
        let bundle =
            BedrockData::from_bundle(doubled.encode(env!("CARGO_PKG_VERSION")).into()).unwrap();
        assert_eq!(
            &*bundle.bytes("bedrock/schema/copy-of-packs.json").unwrap(),
            copied.as_slice()
        );
        assert_eq!(
            bundle.files["bedrock/schema/copy-of-packs.json"].range,
            bundle.files["bedrock/packDefinitions.json"].range
        );
    }

    #[test]
    fn invalid_headers_fail_before_host_hashing() {
        use std::future::Future;
        use std::task::{Context, Poll, Waker};
        async fn unexpected_hash(_: &[u8]) -> Option<[u8; 32]> {
            panic!("invalid bundle passed to host")
        }
        let mut bytes = [0; 48];
        for length in [None, Some(0u64), Some(1), Some(u64::MAX)] {
            if let Some(size) = length {
                bytes[..8].copy_from_slice(b"SALPDATA");
                bytes[8..16].copy_from_slice(&size.to_le_bytes());
            }
            let check = BedrockData::from_bundle_with_sha256(Arc::from(bytes), unexpected_hash);
            assert!(matches!(
                std::pin::pin!(check).poll(&mut Context::from_waker(Waker::noop())),
                Poll::Ready(Err(_))
            ));
        }
    }

    #[test]
    fn oversized_heads_are_rejected_like_discovery_does() {
        let mut parts = Parts::checkout();
        parts.head["padding"] = json!("x".repeat(MAX_BUNDLE_HEAD));
        let err = BedrockData::from_bundle(parts.assemble())
            .expect_err("a head discovery would skip is rejected")
            .to_string();
        assert!(err.contains("head length"), "{err}");
    }

    #[test]
    fn zstd_bundle_rejects_a_truncated_frame() {
        let parts = Parts::checkout();
        let truncated = parts.assemble_with(|stored| stored.truncate(stored.len() / 2));
        let err = BedrockData::from_bundle(truncated)
            .expect_err("truncated zstd frame is rejected")
            .to_string();
        assert!(err.contains("zstd"), "{err}");
    }

    #[test]
    fn zstd_bundle_rejects_trailing_bytes() {
        let parts = Parts::checkout();
        let err = BedrockData::from_bundle(parts.assemble_with(|stored| stored.push(1)))
            .expect_err("trailing zstd bytes are rejected")
            .to_string();
        assert!(
            err.contains("trailing"),
            "one byte after the zstd frame must fail before resource checks: {err}"
        );
    }

    /// Readers before format 2, including `salp upgrade` on those builds, hash the
    /// stored body and then require format 1. They never reach a payload checksum
    /// of the gzip bytes.
    fn format1_client_error(bytes: &[u8], version: &str) -> Result<(), String> {
        let size = usize::try_from(u64::from_le_bytes(bytes[8..16].try_into().unwrap())).unwrap();
        if Sha256::digest(&bytes[48..]).as_slice() != &bytes[16..48] {
            return Err("Bedrock bundle checksum mismatch".into());
        }
        let header: BundleHeader = serde_json::from_slice(&bytes[48..48 + size])
            .map_err(|err| format!("invalid Bedrock bundle index: {err}"))?;
        if header.format != 1 || header.salp_version != version {
            return Err(format!(
                "incompatible Bedrock bundle: format {}, Salp {}; expected format 1, Salp {version}",
                header.format, header.salp_version
            ));
        }
        Ok(())
    }
    #[test]
    fn older_clients_reject_current_bundles_as_incompatible() {
        let version = env!("CARGO_PKG_VERSION");
        let bundle = source().encode(version);
        let err = format1_client_error(&bundle, version)
            .expect_err("format 1 client rejects a current bundle");
        assert!(err.contains("incompatible"), "{err}");
        assert!(!err.contains("checksum"), "{err}");
    }

    #[test]
    fn invalid_bundle_never_becomes_usable() {
        let parts = Parts::checkout();
        let mut bytes = parts.assemble().to_vec();
        *bytes.last_mut().expect("encoded bundle is non-empty") ^= 1;
        assert!(BedrockData::from_bundle(bytes.into())
            .expect_err("flipped bundle byte fails the checksum")
            .to_string()
            .contains("checksum"));
        assert!(BedrockData::from_bundle(Arc::from(&b"SALPDATA"[..])).is_err());
        for change in [
            "version",
            "format",
            "duplicate",
            "unordered",
            "bounds",
            "gap",
            "overlap",
            "traversal",
            "missing",
            "section",
        ] {
            let mut modified = Parts::checkout();
            match change {
                "version" => modified.head["salp_version"] = json!("999.0.0"),
                "format" => modified.head["format"] = json!(99),
                "duplicate" => modified.entries[1].0 = modified.entries[0].0.clone(),
                "unordered" => modified.entries.swap(0, 1),
                "bounds" => modified.entries[0].1.range.end = modified.payload.len() + 1,
                "gap" => {
                    let last = modified.entries.len() - 1;
                    modified.entries[last].1.range.end -= 1;
                }
                "overlap" => modified.entries[1].1.range.start -= 1,
                "section" => modified.entries[0].1.section = 1,
                "traversal" => modified.entries[0].0 = "../outside".into(),
                "missing" => {
                    for entry in &mut modified.entries {
                        if entry.0 == "bedrock/packDefinitions.json" {
                            entry.0 = "packDefinitionz.json".into();
                        }
                    }
                }
                _ => unreachable!(),
            }
            assert!(
                BedrockData::from_bundle(modified.assemble()).is_err(),
                "{change}"
            );
        }
        // A later valid attempt works after each failed decode.
        assert!(BedrockData::from_bundle(parts.assemble()).is_ok());
    }

    #[test]
    fn runtime_bundle_rejects_non_utf8_lightning_before_publication() {
        let mut files = read_sources(&source_directory().unwrap()).unwrap();
        files.insert("bedrock/lightningCache/not-text.json".into(), vec![0xff]);
        let error = BedrockData::from_sources(files).unwrap_err().to_string();
        assert!(
            error.contains("bedrock/lightningCache/not-text.json"),
            "{error}"
        );
        assert!(error.contains("utf-8"), "{error}");
    }

    #[cfg(not(target_arch = "wasm32"))]
    #[test]
    fn discovery_accepts_what_the_packager_writes() {
        let dir = tempfile::tempdir().unwrap();
        let current = dir.path().join("current.bin");
        std::fs::write(&current, source().encode(env!("CARGO_PKG_VERSION"))).unwrap();
        BedrockData::read_file(&current, None).unwrap();
        let other = dir.path().join("other.bin");
        std::fs::write(&other, source().encode("999.0.0")).unwrap();
        assert!(BedrockData::read_file(&other, None).is_err());
    }

    #[cfg(not(target_arch = "wasm32"))]
    #[test]
    fn bundles_read_from_files_hold_the_same_bytes() {
        let sources = source();
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("bundle.bin");
        let bytes = sectioned(&sources);
        std::fs::write(&path, &bytes).unwrap();
        let memory = BedrockData::from_bundle(bytes.into()).unwrap();
        for trusted in [false, true] {
            let file = BedrockData::read_file_with_trust(&path, None, trusted).unwrap();
            assert_eq!(file.bundle_digest_hex(), memory.bundle_digest_hex());
            assert!(file.files.keys().eq(sources.files.keys()));
            for path in sources.files.keys() {
                assert_eq!(
                    &*file.bytes(path).unwrap(),
                    &*sources.bytes(path).unwrap(),
                    "{path}"
                );
            }
        }
    }

    /// An open bundle keeps to its own file when another takes its path, and
    /// reports a file written over in place instead of mixing the two.
    #[cfg(not(target_arch = "wasm32"))]
    #[test]
    fn a_bundle_replaced_while_open_never_mixes_versions() {
        let old = source();
        let mut files = read_sources(&source_directory().unwrap()).unwrap();
        for (path, bytes) in &mut files {
            if path.starts_with("bedrock/schema/") {
                bytes.push(b'\n');
            }
        }
        let new = sectioned(&BedrockData::from_sources(files).unwrap());
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("bundle.bin");
        let schema = old.paths("bedrock/schema/").next().unwrap();
        for trusted in [false, true] {
            std::fs::write(&path, sectioned(&old)).unwrap();
            let open = BedrockData::read_file_with_trust(&path, None, trusted).unwrap();
            crate::checkout::write_atomically(&path, &new).unwrap();
            assert_eq!(&*open.bytes(schema).unwrap(), &*old.bytes(schema).unwrap());

            std::fs::write(&path, sectioned(&old)).unwrap();
            let open = BedrockData::read_file_with_trust(&path, None, trusted).unwrap();
            std::fs::write(&path, &new).unwrap();
            let error = open.bytes(schema).unwrap_err().to_string();
            assert!(error.contains("changed while open"), "{error}");
            // Cut short, then whole again.
            std::fs::write(&path, &new[..new.len() / 2]).unwrap();
            assert!(open.bytes(schema).is_err());
            std::fs::write(&path, sectioned(&old)).unwrap();
            assert_eq!(&*open.bytes(schema).unwrap(), &*old.bytes(schema).unwrap());
        }
    }

    #[cfg(not(target_arch = "wasm32"))]
    #[test]
    fn truncated_and_damaged_files_do_not_load() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("bundle.bin");
        let bytes = sectioned(&source());
        let head = 48 + u64::from_le_bytes(bytes[8..16].try_into().unwrap()) as usize;
        for length in [0, 7, 47, 48, head - 1, head, head + 20, bytes.len() - 1] {
            std::fs::write(&path, &bytes[..length]).unwrap();
            assert!(BedrockData::from_file(&path).is_err(), "{length}");
        }
        std::fs::write(&path, [&bytes[..], b"!"].concat()).unwrap();
        assert!(BedrockData::from_file(&path).is_err());
        for at in [20, 60, head + 9, bytes.len() / 2, bytes.len() - 1] {
            let mut damaged = bytes.clone();
            damaged[at] ^= 1;
            std::fs::write(&path, damaged).unwrap();
            let error = BedrockData::from_file(&path).unwrap_err().to_string();
            assert!(error.contains("checksum"), "{at}: {error}");
        }
    }

    #[cfg(not(target_arch = "wasm32"))]
    #[test]
    fn only_a_cargo_output_can_use_the_workspace_bundle() {
        let dir = tempfile::tempdir().unwrap();
        let workspace = dir.path().join("target/bedrock-data/data.bin");
        let installed = dir.path().join("bin/data.bin");
        let local = dir.path().join("target/release/data.bin");
        let resolve = |path: &Path| {
            resolve_bedrock_data_path(None, None, [path.to_owned(), workspace.clone()])
        };
        std::fs::create_dir_all(workspace.parent().unwrap()).unwrap();
        std::fs::write(&workspace, source().encode(env!("CARGO_PKG_VERSION"))).unwrap();
        assert_eq!(resolve(&local), workspace);
        assert_eq!(resolve(&installed), installed);
        for path in [&local, &installed] {
            std::fs::create_dir_all(path.parent().unwrap()).unwrap();
            std::fs::write(path, "corrupt").unwrap();
            assert_eq!(resolve(path), *path);
            assert!(BedrockData::read_file(path, None).is_err());
        }
    }

    #[cfg(not(target_arch = "wasm32"))]
    #[test]
    fn preferred_path_beats_bundles_when_env_unset() {
        let preferred = PathBuf::from("/app/resources/salp-bedrock.bin");
        let bundles = [
            PathBuf::from("/app/exe/salp-bedrock.bin"),
            PathBuf::from("/checkout/target/bedrock-data/salp-bedrock.bin"),
        ];
        let selected = resolve_bedrock_data_path(None, Some(preferred.clone()), bundles);
        assert_eq!(selected, preferred);
    }

    #[cfg(not(target_arch = "wasm32"))]
    #[test]
    fn env_beats_preferred_path() {
        let env = PathBuf::from("/override/salp-bedrock.bin");
        let preferred = PathBuf::from("/app/resources/salp-bedrock.bin");
        let bundles = [PathBuf::from("/a.bin"), PathBuf::from("/b.bin")];
        let selected = resolve_bedrock_data_path(Some(env.clone()), Some(preferred), bundles);
        assert_eq!(selected, env);
    }

    #[cfg(not(target_arch = "wasm32"))]
    #[test]
    fn prefer_is_a_noop_once_the_store_is_populated() {
        let preferred = Mutex::new(None::<PathBuf>);
        assert!(
            !prefer_path_while_store_empty(
                true,
                &preferred,
                PathBuf::from("/app/resources/salp-bedrock.bin"),
            ),
            "late prefer after store fill must report failure explicitly"
        );
        assert!(preferred.lock().unwrap().is_none());
    }

    #[cfg(not(target_arch = "wasm32"))]
    #[test]
    fn prefer_pins_the_path_while_the_store_is_empty() {
        let preferred = Mutex::new(None::<PathBuf>);
        let pin = PathBuf::from("/app/resources/salp-bedrock.bin");
        assert!(prefer_path_while_store_empty(
            false,
            &preferred,
            pin.clone()
        ));
        assert_eq!(preferred.lock().unwrap().as_ref(), Some(&pin));
    }

    #[test]
    fn concurrent_resource_access_shares_the_store() {
        let threads: Vec<_> = (0..8).map(|_| std::thread::spawn(bedrock_data)).collect();
        let stores: Vec<_> = threads
            .into_iter()
            .map(|thread| {
                thread
                    .join()
                    .expect("bedrock data thread finished")
                    .expect("bedrock data loaded")
            })
            .collect();
        assert!(stores.iter().all(|s| Arc::ptr_eq(s, &stores[0])));
    }
}
