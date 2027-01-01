//! The bundled schemas as chunks: how `cargo bedrock-data` splits them, and
//! how hosts find a document's chunk and load it on first use.
//!
//! Chunk 0 holds every node that documents of more than one chunk share.
//! Chunk 1 holds the documents no file definition reaches through `$ref`
//! (shared fragments that projections and `resolve_schema` name directly).
//! The next ones hold the shared documents that only list vanilla's names.
//! Every other chunk is one file definition's schema entry: the documents
//! only that definition reaches. All link to chunk 0 for the rest. A
//! document's key maps to its chunk and root in the index.

use super::{index, link, Bytes, Chunk, SchemaArc, Tag, Word};
use std::sync::{Arc, OnceLock};

/// The bundle path of the index, under `compiled/`.
pub(crate) const INDEX: &str = "schema/ir/index.bin";
const INDEX_MAGIC: &[u8; 4] = b"SIX2";
#[cfg(any(test, feature = "compile"))]
pub(crate) const COMMON: &str = "common";
#[cfg(any(test, feature = "compile"))]
pub(crate) const STANDALONE: &str = "standalone";

/// Where the documents are that list the names vanilla has. The large ones
/// only load for a request that reads the names.
pub(crate) const VANILLA_NAMES: &str = "bedrock/schema/general/vanilla/";

/// The bundle path of chunk `name`, under `compiled/`.
pub(crate) fn chunk_path(name: &str) -> String {
    format!("schema/ir/{name}.bin")
}

#[derive(Debug, Clone)]
struct Document {
    key: Box<str>,
    chunk: u32,
    root: Word,
    /// The root of the form validation reads.
    validation: Word,
}

/// A chunk, once it is decoded and validated.
type Loaded = OnceLock<Arc<Chunk>>;

/// Chunk names and the documents, by key.
type Index = (Box<[Box<str>]>, Box<[Document]>);

/// Returns a chunk's bytes by its bundle path.
type Fetch = dyn Fn(&str) -> Result<Bytes, String> + Send + Sync;

/// The bundle's schema index and its chunks, each decoded on first use.
pub(crate) struct SchemaBundle {
    names: Box<[Box<str>]>,
    /// Sorted by key.
    documents: Box<[Document]>,
    /// Each chunk's bytes, fetched when the chunk first loads: reading them
    /// decompresses their bundle section.
    sources: Box<[OnceLock<Bytes>]>,
    fetch: Box<Fetch>,
    chunks: Box<[Loaded]>,
    /// The process's own bundle, kept until the process ends: only its
    /// chunks may back nodes shared across validators.
    process: bool,
}

/// The value of `slot`, which `load` makes. A failure is not kept, so the next
/// call tries again.
fn load_once<T: Clone>(
    slot: &OnceLock<T>,
    load: impl FnOnce() -> Result<T, String>,
) -> Result<T, String> {
    if let Some(value) = slot.get() {
        return Ok(value.clone());
    }
    let value = load()?;
    Ok(slot.get_or_init(|| value).clone())
}

impl std::fmt::Debug for SchemaBundle {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("SchemaBundle")
            .field("chunks", &self.names.len())
            .field("documents", &self.documents.len())
            .finish()
    }
}

impl SchemaBundle {
    /// Read the index; chunks stay unread until a document needs one.
    /// `fetch` returns a chunk's bytes by its bundle path, when it first
    /// loads.
    pub(crate) fn load(
        index: &[u8],
        fetch: impl Fn(&str) -> Result<Bytes, String> + Send + Sync + 'static,
    ) -> Result<Self, String> {
        let (names, documents) = decode_index(index)?;
        let sources = names.iter().map(|_| OnceLock::new()).collect();
        let chunks = names.iter().map(|_| OnceLock::new()).collect();
        Ok(Self {
            names,
            documents,
            sources,
            fetch: Box::new(fetch),
            chunks,
            process: false,
        })
    }

    /// Chunk `at`'s bytes, fetched once.
    fn source(&self, at: usize) -> Result<Bytes, String> {
        load_once(&self.sources[at], || {
            (self.fetch)(&chunk_path(&self.names[at]))
        })
    }

    /// This bundle as the process's own, which is never dropped.
    pub(crate) fn for_process(mut self) -> Self {
        self.process = true;
        self
    }

    /// Chunk `at`, if a document loaded it.
    #[cfg(any(test, feature = "compile"))]
    #[inline]
    pub(crate) fn bundled(&self, at: usize) -> Option<&Chunk> {
        self.chunks[at].get().map(|chunk| &**chunk)
    }

    #[cfg(any(test, feature = "compile"))]
    #[inline]
    pub(crate) fn name(&self, at: usize) -> &str {
        &self.names[at]
    }

    /// Every document key, sorted.
    #[cfg(any(test, feature = "compile"))]
    #[inline]
    pub(crate) fn keys(&self) -> impl Iterator<Item = &str> + '_ {
        self.documents.iter().map(|document| &*document.key)
    }

    /// The stored key of document `key`, which lives as long as the bundle.
    pub(crate) fn key(&self, key: &str) -> Option<&str> {
        self.find(key).map(|document| &*document.key)
    }

    fn find(&self, key: &str) -> Option<&Document> {
        self.position(key).map(|position| &self.documents[position])
    }

    /// The number of document `key`, which chunks' menus name it by.
    pub(crate) fn position(&self, key: &str) -> Option<usize> {
        self.documents
            .binary_search_by(|document| (*document.key).cmp(key))
            .ok()
    }

    /// The key of the document [`Self::position`] numbers so.
    pub(crate) fn key_at(&self, position: u32) -> &str {
        &self.documents[position as usize].key
    }

    /// Document `key` as authored: dynamic objects unprojected.
    #[cfg(test)]
    pub(crate) fn document(&self, key: &str) -> Option<Result<SchemaArc, String>> {
        self.form(key, false)
    }

    /// Document `key` as authored, or with `validation` as validation reads
    /// it: what validation projects alike in every context already
    /// projected, the rest dynamic.
    pub(crate) fn form(&self, key: &str, validation: bool) -> Option<Result<SchemaArc, String>> {
        self.form_keyed(key, validation).map(|(_, form)| form)
    }

    /// [`Self::form`] with the document's stored key, found in one lookup.
    pub(crate) fn form_keyed(
        &self,
        key: &str,
        validation: bool,
    ) -> Option<(&str, Result<SchemaArc, String>)> {
        let document = self.find(key)?;
        Some((&document.key, self.document_form(document, key, validation)))
    }

    fn document_form(
        &self,
        document: &Document,
        key: &str,
        validation: bool,
    ) -> Result<SchemaArc, String> {
        let root = if validation {
            document.validation
        } else {
            document.root
        };
        self.chunk(document.chunk as usize).and_then(|chunk| {
            // The index is read without its chunks: check the root against
            // its chunk before any read follows it.
            chunk
                .check_root(root)
                .map_err(|error| format!("{key}: {error}"))?;
            Ok(SchemaArc::new(chunk, root))
        })
    }

    /// Chunk `at`, loaded once. Hosts use bundles `check-data` (or the
    /// bundle compiler) decoded in full, so loading checks only what keeps
    /// reads memory-safe.
    fn chunk(&self, at: usize) -> Result<Arc<Chunk>, String> {
        load_once(&self.chunks[at], || {
            let links = if at == 0 {
                Vec::new()
            } else {
                vec![self.chunk(0)?]
            };
            let mut chunk = Chunk::load(self.source(at)?, links)
                .map_err(|error| format!("{}: {error}", chunk_path(&self.names[at])))?;
            if self.process {
                chunk.mark_bundled(at as u32);
            }
            Ok(Arc::new(chunk))
        })
    }

    /// The chunk of this bundle that `chunk` is.
    pub(crate) fn same_chunk(&self, chunk: &Chunk) -> Option<&Chunk> {
        let found = &**self.chunks[chunk.bundle_place()? as usize].get()?;
        std::ptr::eq(found, chunk).then_some(found)
    }

    /// Decode every chunk in full and check every document root: what
    /// installers run before a bundle is used, and what lets hosts load its
    /// chunks without checking each word. The decoded chunks are dropped;
    /// a bundle checked here is meant to be installed, not read.
    pub(crate) fn check(&self) -> Result<(), String> {
        let decode = |at: usize, links| {
            Chunk::decode(self.source(at)?, links)
                .map_err(|error| format!("{}: {error}", chunk_path(&self.names[at])))
        };
        let common = Arc::new(decode(0, Vec::new())?);
        let mut chunks = vec![Arc::clone(&common)];
        for at in 1..self.names.len() {
            chunks.push(Arc::new(decode(at, vec![Arc::clone(&common)])?));
        }
        for (chunk, name) in chunks.iter().zip(&self.names) {
            chunk
                .check_menus(self.documents.len())
                .map_err(|error| format!("{}: {error}", chunk_path(name)))?;
        }
        for document in self.documents.iter() {
            let chunk = chunks
                .get(document.chunk as usize)
                .ok_or_else(|| format!("{}: chunk out of range", document.key))?;
            for root in [document.root, document.validation] {
                chunk
                    .check_root(root)
                    .map_err(|error| format!("{}: {error}", document.key))?;
            }
        }
        Ok(())
    }

    /// Bytes per chunk, by name; fetches every chunk.
    #[cfg(test)]
    pub(crate) fn chunk_sizes(&self) -> Vec<(&str, usize)> {
        (0..self.names.len())
            .map(|at| {
                (
                    &*self.names[at],
                    self.source(at).map_or(0, |bytes| bytes.len()),
                )
            })
            .collect()
    }
}

fn decode_index(bytes: &[u8]) -> Result<Index, String> {
    let mut reader = Reader { bytes, at: 0 };
    if reader.take(4)? != INDEX_MAGIC {
        return Err("not a schema IR index".into());
    }
    let chunk_count = reader.u32()? as usize;
    if chunk_count < 2 {
        return Err("the index lists no common chunk".into());
    }
    let names = (0..chunk_count)
        .map(|_| reader.text().map(Box::from))
        .collect::<Result<Box<[_]>, _>>()?;
    let document_count = reader.u32()? as usize;
    let mut documents = Vec::with_capacity(document_count.min(bytes.len()));
    for _ in 0..document_count {
        let key = reader.text()?.into();
        let chunk = reader.u32()?;
        let root = reader.u32()?;
        let validation = reader.u32()?;
        if reader.u32()? != 0 {
            return Err(format!("{key}: unknown document flags"));
        }
        if chunk as usize >= chunk_count {
            return Err(format!("{key}: chunk out of range"));
        }
        documents.push(Document {
            key,
            chunk,
            root,
            validation,
        });
    }
    if reader.at != bytes.len() {
        return Err("trailing bytes after the index".into());
    }
    if !documents.windows(2).all(|pair| pair[0].key < pair[1].key) {
        return Err("index keys are not sorted".into());
    }
    Ok((names, documents.into()))
}

struct Reader<'b> {
    bytes: &'b [u8],
    at: usize,
}

impl<'b> Reader<'b> {
    fn take(&mut self, len: usize) -> Result<&'b [u8], String> {
        let end = self
            .at
            .checked_add(len)
            .filter(|&end| end <= self.bytes.len());
        let end = end.ok_or("the index ends early")?;
        let bytes = &self.bytes[self.at..end];
        self.at = end;
        Ok(bytes)
    }

    fn u32(&mut self) -> Result<u32, String> {
        Ok(u32::from_le_bytes(
            self.take(4)?.try_into().expect("four bytes"),
        ))
    }

    fn text(&mut self) -> Result<&'b str, String> {
        let len = self.u32()? as usize;
        std::str::from_utf8(self.take(len)?).map_err(|error| error.to_string())
    }
}

impl Chunk {
    /// Whether `root` names a node of this chunk or its links.
    pub(crate) fn check_root(&self, root: Word) -> Result<(), String> {
        let tag = Tag::of(root).ok_or("unknown root tag")?;
        match tag {
            // Inline roots have the same constraints as inline children.
            Tag::Const | Tag::Int | Tag::Keyword => self.check_child(root, 0, &[]),
            _ if link(root) > 0 => self
                .links
                .get(link(root) - 1)
                .ok_or_else(|| "a root links to a missing chunk".to_owned())
                .and_then(|linked| linked.check_linked(tag, index(root))),
            _ => self.check_linked(tag, index(root)),
        }
    }
}

#[cfg(any(test, feature = "compile"))]
mod compile;
#[cfg(any(test, feature = "compile"))]
pub(crate) use compile::{compile, Source};

/// Sizes of the documents a bundle index lists, for tests and reports.
#[cfg(test)]
pub(crate) fn document_chunks(bundle: &SchemaBundle) -> std::collections::BTreeMap<String, String> {
    bundle
        .documents
        .iter()
        .map(|document| {
            (
                document.key.to_string(),
                bundle.names[document.chunk as usize].to_string(),
            )
        })
        .collect()
}
