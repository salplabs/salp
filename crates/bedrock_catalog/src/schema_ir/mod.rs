//! The schema IR: bundled JSON schemas compiled into flat, hash-consed node
//! tables that validation, completion and traversal read in place.
//!
//! Schemas are authored as JSON. `cargo bedrock-data` compiles every bundled
//! document into [`Chunk`]s: one per file definition's schema entry, one for
//! the nodes several entries share, and one for documents no definition
//! reaches. A [`Schema`] handle reads a node without allocating; nothing
//! decodes a chunk back into `serde_json::Value` except where a value leaves
//! the catalog.
//!
//! # Layout
//!
//! Every node is one 32-bit [`Word`]: a 3-bit tag, a 2-bit link and a 27-bit
//! index. Constants and small integers sit in the word itself. Strings and
//! numbers index the chunk's tables; arrays and objects index its aggregate
//! words, written children first, so a local child always sits before its
//! parent and a chunk cannot hold a cycle. The link names the chunk the index
//! belongs to: the chunk itself, or one it links to (a definition chunk links
//! to the common chunk, a projection overlay to the chunks it was built
//! from).
//!
//! An aggregate starts with a header word, `len << 4 | flags`, followed by
//! its items (arrays) or key/value word pairs in authored order (objects).
//! Large objects and large all-string arrays also carry a permutation sorted
//! by key or text, for binary search.
//!
//! [`Tag::Dynamic`] marks an object whose projection reads the semantic
//! context (`x-salp-reference`, `x-salp-completion`, `x-salp-requires`,
//! `x-salp-version`). Read as is, it is the authored object; projection
//! replaces it, and every aggregate on the path to it carries
//! [`HAS_DYNAMIC`], so a projection copies only those paths. An
//! `x-salp-requires` that only bounds the document's `format_version` is not
//! projected; [`FORMAT_BOUND`] marks its object for the readers that check
//! it.
//!
//! An object key naming a schema keyword is a [`Tag::Keyword`] word instead
//! of a string: the same word in every chunk, so keyword lookups compare
//! words without reading any text (see [`keywords`]).

mod builder;
pub(crate) mod bundle;
mod de;
pub(crate) mod keywords;
pub(crate) mod menus;
pub(crate) mod project;
pub(crate) mod tree;

pub(crate) use builder::{Builder, SCHEMA_KEYWORDS, SCHEMA_MAPS};
pub(crate) use tree::Tree;

use serde_json::{Map, Number, Value};
use std::{fmt, sync::Arc};

/// One node: `tag | link << 3 | index << 5`.
pub(crate) type Word = u32;

/// A node's identity across chunks, from [`Schema::id`].
pub(crate) type NodeId = (usize, Word);

const TAG_BITS: u32 = 3;
const LINK_BITS: u32 = 2;
const INDEX_SHIFT: u32 = TAG_BITS + LINK_BITS;
/// Indices and inline integers stay below this.
pub(crate) const MAX_INDEX: u32 = 1 << (32 - INDEX_SHIFT);
const INLINE_MAX: u64 = (1 << (32 - TAG_BITS)) - 1;

/// An aggregate's projection replaces a [`Tag::Dynamic`] node below it.
pub(crate) const HAS_DYNAMIC: u32 = 1;
/// The aggregate carries a sorted permutation after its entries.
const SORTED: u32 = 2;
/// The aggregate is an object; otherwise an array.
const OBJECT: u32 = 4;
/// The object has an `x-salp-requires` with a `formatVersion` bound, which
/// readers check on every node they visit; the flag spares the others a
/// member lookup.
pub(crate) const FORMAT_BOUND: u32 = 8;
const FLAG_BITS: u32 = 4;
/// Objects with more members than this carry a sorted key permutation.
const SORTED_MEMBERS: usize = 8;
/// All-string arrays with at least this many items carry a sorted one.
const SORTED_ITEMS: usize = 16;

const MAGIC: &[u8; 4] = b"SIR4";
/// Chunks may link to at most this many others (two link bits, 0 is local).
pub(crate) const MAX_LINKS: usize = 3;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[repr(u8)]
pub(crate) enum Tag {
    /// `null`, `false` or `true` by index 0, 1 or 2; carries no link.
    Const = 0,
    /// An unsigned integer below 2^29, inline in the link and index bits.
    Int = 1,
    Number = 2,
    String = 3,
    Array = 4,
    Object = 5,
    /// An object whose projection reads the context.
    Dynamic = 6,
    /// An object key naming entry `index` of [`keywords::KEYWORDS`]; carries
    /// no link.
    Keyword = 7,
}

impl Tag {
    fn of(word: Word) -> Option<Self> {
        Some(match word & 7 {
            0 => Self::Const,
            1 => Self::Int,
            2 => Self::Number,
            3 => Self::String,
            4 => Self::Array,
            5 => Self::Object,
            6 => Self::Dynamic,
            7 => Self::Keyword,
            _ => return None,
        })
    }
}

pub(crate) const NULL: Word = 0;
pub(crate) const FALSE: Word = 1 << INDEX_SHIFT;
pub(crate) const TRUE: Word = 2 << INDEX_SHIFT;

#[inline]
fn tag(word: Word) -> Tag {
    // Three bits name one of eight tags; `of` only fails for wider masks.
    Tag::of(word).unwrap_or(Tag::Const)
}

#[inline]
fn link(word: Word) -> usize {
    ((word >> TAG_BITS) & ((1 << LINK_BITS) - 1)) as usize
}

#[inline]
fn index(word: Word) -> usize {
    (word >> INDEX_SHIFT) as usize
}

#[inline]
pub(crate) fn word(tag: Tag, link: usize, index: usize) -> Word {
    debug_assert!(link < 1 << LINK_BITS && (index as u64) < MAX_INDEX as u64);
    tag as u32 | (link as u32) << TAG_BITS | (index as u32) << INDEX_SHIFT
}

#[inline]
fn inline_int(value: u64) -> Option<Word> {
    (value <= INLINE_MAX).then_some(Tag::Int as u32 | (value as u32) << TAG_BITS)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[repr(u8)]
enum NumberKind {
    Unsigned = 0,
    Signed = 1,
    Float = 2,
}

/// The bytes a chunk reads: bundle bytes in place, or a buffer built at
/// runtime.
#[derive(Clone)]
pub(crate) enum Bytes {
    Data(salp_bedrock_data::DataBytes),
    Owned(Arc<[u8]>),
}

impl std::ops::Deref for Bytes {
    type Target = [u8];
    fn deref(&self) -> &[u8] {
        match self {
            Self::Data(bytes) => bytes,
            Self::Owned(bytes) => bytes,
        }
    }
}

/// Where a chunk's sections start, in bytes.
#[derive(Debug, Clone, Copy, Default)]
struct Sections {
    /// String lengths, as LEB128 varints in string order.
    strings: u32,
    lengths_len: u32,
    string_bytes: u32,
    string_bytes_len: u32,
    numbers: u32,
    number_kinds: u32,
    words: u32,
    string_count: u32,
    number_count: u32,
    word_count: u32,
}

/// One table of nodes, and the chunks its words link to.
pub(crate) struct Chunk {
    bytes: Bytes,
    sections: Sections,
    links: Box<[Arc<Chunk>]>,
    /// A bit per aggregate word: set where an aggregate starts.
    starts: Box<[u64]>,
    /// Where each string starts in the string bytes, and where the last ends,
    /// decoded from the stored lengths.
    offsets: Box<[u32]>,
    /// A chunk of the process's bundle, kept until the process ends, with its
    /// place in the bundle.
    bundled: Option<u32>,
    /// The compiled property menus of the nodes here, after the words.
    menus: std::sync::OnceLock<Option<Box<menus::Table>>>,
    /// For a projection: the nodes it rebuilt, as words that link to them,
    /// and what they became. Sorted.
    rebuilt: Box<[(Word, Word)]>,
}

impl fmt::Debug for Chunk {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("Chunk")
            .field("bytes", &self.bytes.len())
            .field("links", &self.links.len())
            .finish()
    }
}

#[inline]
fn read_u32(bytes: &[u8], at: usize) -> u32 {
    u32::from_le_bytes(bytes[at..at + 4].try_into().expect("four bytes"))
}

#[inline]
fn read_u64(bytes: &[u8], at: usize) -> u64 {
    u64::from_le_bytes(bytes[at..at + 8].try_into().expect("eight bytes"))
}

impl Chunk {
    /// Read and validate a chunk written by [`Builder::finish`]: every
    /// table and word is checked, so no read of it can fail. `links` are the
    /// chunks its words link to, in link order, themselves decoded.
    pub(crate) fn decode(bytes: Bytes, links: Vec<Arc<Chunk>>) -> Result<Self, String> {
        let mut chunk = Self::load(bytes, links)?;
        chunk.starts = chunk.check_words()?;
        Ok(chunk)
    }

    /// Read a chunk of a bundle `check-data` (or the bundle compiler)
    /// already decoded: hosts trust what installers and `salp upgrade`
    /// checked, and the web IDE loads the bundle its own build compiled.
    /// Only what keeps reads memory-safe is checked: the sections lie in the
    /// chunk and the strings are UTF-8, split at character boundaries.
    /// Words are not: in a bundle that skipped the check, a malformed word
    /// can panic where it is read, read as the wrong node, or form a cycle
    /// that recursive readers follow until the stack overflows.
    pub(crate) fn load(bytes: Bytes, links: Vec<Arc<Chunk>>) -> Result<Self, String> {
        if links.len() > MAX_LINKS {
            return Err("a chunk links to at most three others".into());
        }
        let mut chunk = Self {
            sections: Sections::read(&bytes)?,
            bytes,
            links: links.into(),
            starts: Box::new([]),
            offsets: Box::new([]),
            bundled: None,
            menus: Default::default(),
            rebuilt: Box::new([]),
        };
        chunk.offsets = chunk.string_offsets()?;
        chunk.check_sections()?;
        Ok(chunk)
    }

    #[cfg(test)]
    pub(crate) fn len(&self) -> usize {
        self.bytes.len()
    }

    /// Whether this is a chunk of the process's bundle, which lives until
    /// the process ends and reads alike in every context.
    pub(crate) fn is_bundled(&self) -> bool {
        self.bundled.is_some()
    }

    /// Where the chunk is in the process's bundle.
    pub(crate) fn bundle_place(&self) -> Option<u32> {
        self.bundled
    }

    pub(crate) fn mark_bundled(&mut self, place: u32) {
        self.bundled = Some(place);
    }

    pub(crate) fn set_rebuilt(&mut self, mut rebuilt: Vec<(Word, Word)>) {
        rebuilt.sort_unstable();
        self.rebuilt = rebuilt.into();
    }

    /// The node `node` was authored as, if this projection rebuilt it.
    pub(crate) fn authored<'a>(&'a self, node: Schema<'a>) -> Schema<'a> {
        let node = node.canonical();
        if !std::ptr::eq(node.chunk, self) {
            return node;
        }
        self.rebuilt
            .iter()
            .find(|(_, to)| *to == node.word)
            .map_or(node, |(from, _)| self.node(*from).canonical())
    }

    /// What this projection made of `node`, a node of a chunk it links to.
    pub(crate) fn projected<'a>(&'a self, node: Schema<'a>) -> Option<Schema<'a>> {
        let (chunk, at) = node.resolve();
        let place = self
            .links
            .iter()
            .position(|link| std::ptr::eq(&**link, chunk))?;
        let from = word(node.tag(), place + 1, at);
        let found = self.rebuilt.binary_search_by_key(&from, |(from, _)| *from);
        Some(self.node(self.rebuilt[found.ok()?].1))
    }

    /// Every string the chunk itself has.
    #[cfg(any(test, feature = "compile"))]
    #[inline]
    pub(crate) fn strings(&self) -> impl Iterator<Item = Schema<'_>> {
        (0..self.sections.string_count as usize).map(|at| self.node(word(Tag::String, 0, at)))
    }

    pub(crate) fn links(&self) -> &[Arc<Chunk>] {
        &self.links
    }

    /// A handle to `word` in this chunk.
    #[inline]
    pub(crate) fn node(&self, word: Word) -> Schema<'_> {
        Schema { chunk: self, word }
    }

    #[inline]
    fn aggregate(&self, at: usize) -> u32 {
        read_u32(&self.bytes, self.sections.words as usize + at * 4)
    }

    #[inline]
    fn string(&self, at: usize) -> &str {
        let (start, end) = (self.offsets[at] as usize, self.offsets[at + 1] as usize);
        let base = self.sections.string_bytes as usize;
        let bytes = &self.bytes[base + start..base + end];
        // SAFETY: `check_sections`, which every decode and load runs,
        // checked the string section is UTF-8 and every offset is a
        // character boundary inside it.
        unsafe { std::str::from_utf8_unchecked(bytes) }
    }

    #[inline]
    fn number(&self, at: usize) -> Number {
        let bits = read_u64(&self.bytes, self.sections.numbers as usize + at * 8);
        match self.bytes[self.sections.number_kinds as usize + at] {
            0 => Number::from(bits),
            1 => Number::from(bits as i64),
            _ => Number::from_f64(f64::from_bits(bits)).unwrap_or_else(|| Number::from(0)),
        }
    }

    #[inline]
    fn number_f64(&self, at: usize) -> f64 {
        let bits = read_u64(&self.bytes, self.sections.numbers as usize + at * 8);
        match self.bytes[self.sections.number_kinds as usize + at] {
            0 => bits as f64,
            1 => bits as i64 as f64,
            _ => f64::from_bits(bits),
        }
    }

    /// The chunk and index `word` points at, from this chunk.
    #[inline]
    fn target(&self, word: Word) -> (&Chunk, usize) {
        match link(word) {
            0 => (self, index(word)),
            link => (&self.links[link - 1], index(word)),
        }
    }

    /// Whether the sections lie in the chunk and the strings are UTF-8,
    /// split at character boundaries: what `string` relies on.
    fn check_sections(&self) -> Result<(), String> {
        let s = self.sections;
        let total = self.bytes.len();
        let end = |start: u32, len: u64| -> Result<(), String> {
            if start as u64 + len > total as u64 {
                return Err("a section runs past the chunk".into());
            }
            Ok(())
        };
        end(s.string_bytes, s.string_bytes_len as u64)?;
        end(s.numbers, s.number_count as u64 * 8)?;
        end(s.number_kinds, s.number_count as u64)?;
        end(s.words, s.word_count as u64 * 4)?;
        for count in [s.string_count, s.number_count, s.word_count] {
            if count >= MAX_INDEX {
                return Err("a chunk table is too large".into());
            }
        }
        let text = std::str::from_utf8(
            &self.bytes[s.string_bytes as usize..(s.string_bytes + s.string_bytes_len) as usize],
        )
        .map_err(|error| format!("strings are not UTF-8: {error}"))?;
        if self
            .offsets
            .iter()
            .any(|&offset| !text.is_char_boundary(offset as usize))
        {
            return Err("a string length splits a character".into());
        }
        Ok(())
    }

    /// Check every number kind and word, returning the aggregate starts.
    fn check_words(&self) -> Result<Box<[u64]>, String> {
        let s = self.sections;
        for at in 0..s.number_count as usize {
            let kind = self.bytes[s.number_kinds as usize + at];
            if kind > NumberKind::Float as u8 {
                return Err("unknown number kind".into());
            }
            if kind == NumberKind::Float as u8 && !self.number_f64(at).is_finite() {
                return Err("non-finite schema number".into());
            }
        }
        // Walk the aggregates in order: each starts where the previous ends.
        let mut starts = vec![0u64; (s.word_count as usize).div_ceil(64)];
        let mut at = 0usize;
        let count = s.word_count as usize;
        while at < count {
            let header = self.aggregate(at);
            let len = (header >> FLAG_BITS) as usize;
            let object = header & OBJECT != 0;
            let entries = if object { len * 2 } else { len };
            let sorted = if header & SORTED != 0 { len } else { 0 };
            // Readers rely on large objects carrying their sorted index.
            if object && sorted == 0 && len > SORTED_MEMBERS {
                return Err("a large object has no sorted index".into());
            }
            let next = at + 1 + entries + sorted;
            if next > count {
                return Err("an aggregate runs past the chunk".into());
            }
            for item in 0..entries {
                let child = self.aggregate(at + 1 + item);
                self.check_child(child, at, &starts)?;
                if object && item % 2 == 0 {
                    match tag(child) {
                        Tag::Keyword => {}
                        // Lookups compare keyword keys by word alone.
                        Tag::String
                            if keywords::keyword_id(
                                self.node(child).as_str().unwrap_or_default(),
                            )
                            .is_none() => {}
                        Tag::String => return Err("a keyword key is not a keyword word".into()),
                        _ => return Err("an object key is not a string".into()),
                    }
                    // Large objects get this check in check_sorted. Small
                    // objects have at most SORTED_MEMBERS keys.
                    if sorted == 0
                        && (0..item).step_by(2).any(|previous| {
                            self.node(self.aggregate(at + 1 + previous)).as_str()
                                == self.node(child).as_str()
                        })
                    {
                        return Err("duplicate object key".into());
                    }
                }
            }
            if sorted > 0 {
                self.check_sorted(at, len, object)?;
            }
            starts[at / 64] |= 1 << (at % 64);
            at = next;
        }
        Ok(starts.into())
    }

    /// The sorted index of the aggregate at `at`: a permutation of its
    /// members by key, or of its items (all strings) by text.
    fn check_sorted(&self, at: usize, len: usize, object: bool) -> Result<(), String> {
        let entries = if object { len * 2 } else { len };
        let mut seen = vec![false; len];
        let mut previous: Option<&str> = None;
        for position in 0..len {
            let item = self.aggregate(at + 1 + entries + position) as usize;
            if item >= len || std::mem::replace(&mut seen[item], true) {
                return Err("a sorted index is not a permutation".into());
            }
            let word = self.aggregate(at + 1 + if object { item * 2 } else { item });
            let text = self
                .node(word)
                .as_str()
                .ok_or("a sorted array holds a non-string")?;
            // Keys are distinct; array items may repeat.
            if previous.is_some_and(|previous| previous > text || object && previous == text) {
                return Err("a sorted index is out of order".into());
            }
            previous = Some(text);
        }
        Ok(())
    }

    /// A child word of the aggregate at `parent` must name an earlier local
    /// aggregate, or an entry of a linked chunk.
    fn check_child(&self, child: Word, parent: usize, starts: &[u64]) -> Result<(), String> {
        let tag = Tag::of(child).ok_or("unknown node tag")?;
        match tag {
            Tag::Const => {
                if !matches!(child, NULL | FALSE | TRUE) {
                    return Err("unknown constant".into());
                }
                return Ok(());
            }
            Tag::Int => return Ok(()),
            Tag::Keyword => {
                if link(child) != 0 || keywords::keyword_text(index(child)).is_none() {
                    return Err("unknown keyword".into());
                }
                return Ok(());
            }
            _ => {}
        }
        let at = index(child);
        if link(child) > 0 {
            let linked = self
                .links
                .get(link(child) - 1)
                .ok_or("a node links to a missing chunk")?;
            return linked.check_linked(tag, at);
        }
        let s = self.sections;
        let valid = match tag {
            Tag::Number => at < s.number_count as usize,
            Tag::String => at < s.string_count as usize,
            Tag::Array | Tag::Object | Tag::Dynamic => {
                at < parent
                    && starts[at / 64] & (1 << (at % 64)) != 0
                    && (self.aggregate(at) & OBJECT != 0) == (tag != Tag::Array)
            }
            Tag::Const | Tag::Int | Tag::Keyword => true,
        };
        if valid {
            Ok(())
        } else {
            Err("a node points outside its chunk".into())
        }
    }

    /// Whether a linked chunk holds an entry of kind `tag` at `at`. Linked
    /// chunks were validated when they loaded.
    /// A loaded chunk keeps no aggregate starts, so only bounds and kind
    /// are checked against it.
    fn check_linked(&self, tag: Tag, at: usize) -> Result<(), String> {
        let s = self.sections;
        let valid = match tag {
            Tag::Number => at < s.number_count as usize,
            Tag::String => at < s.string_count as usize,
            Tag::Array | Tag::Object | Tag::Dynamic => {
                at < s.word_count as usize
                    && self
                        .starts
                        .get(at / 64)
                        .is_none_or(|bits| bits & (1 << (at % 64)) != 0)
                    && (self.aggregate(at) & OBJECT != 0) == (tag != Tag::Array)
            }
            Tag::Const | Tag::Int | Tag::Keyword => true,
        };
        if valid {
            Ok(())
        } else {
            Err("a node points outside its linked chunk".into())
        }
    }
}

impl Chunk {
    /// The string offsets the stored lengths give, checked to cover the
    /// string bytes exactly.
    fn string_offsets(&self) -> Result<Box<[u32]>, String> {
        let s = self.sections;
        if s.strings as u64 + s.lengths_len as u64 > self.bytes.len() as u64
            || s.string_count >= MAX_INDEX
        {
            return Err("a section runs past the chunk".into());
        }
        let mut lengths = &self.bytes[s.strings as usize..(s.strings + s.lengths_len) as usize];
        let mut offsets = Vec::with_capacity(s.string_count as usize + 1);
        let mut end = 0u64;
        offsets.push(0);
        for _ in 0..s.string_count {
            let mut length = 0u64;
            let mut shift = 0;
            loop {
                let (&byte, rest) = lengths.split_first().ok_or("string lengths end early")?;
                lengths = rest;
                length |= u64::from(byte & 0x7f) << shift;
                if byte & 0x80 == 0 {
                    break;
                }
                shift += 7;
                if shift > 28 {
                    return Err("a string length is too long".into());
                }
            }
            end += length;
            if end > s.string_bytes_len as u64 {
                return Err("string lengths run past the string bytes".into());
            }
            offsets.push(end as u32);
        }
        if !lengths.is_empty() || end != s.string_bytes_len as u64 {
            return Err("string lengths do not cover the string bytes".into());
        }
        Ok(offsets.into())
    }
}

impl Sections {
    const HEADER: usize = 4 + 5 * 4;

    fn read(bytes: &[u8]) -> Result<Self, String> {
        if bytes.len() < Self::HEADER || &bytes[..4] != MAGIC {
            return Err("not a schema IR chunk".into());
        }
        let string_count = read_u32(bytes, 4);
        let lengths_len = read_u32(bytes, 8);
        let string_bytes_len = read_u32(bytes, 12);
        let number_count = read_u32(bytes, 16);
        let word_count = read_u32(bytes, 20);
        Ok(Self::layout(
            string_count,
            lengths_len,
            string_bytes_len,
            number_count,
            word_count,
        ))
    }

    /// Section offsets for the given table sizes; [`Builder::finish`] writes
    /// the same layout.
    fn layout(
        string_count: u32,
        lengths_len: u32,
        string_bytes_len: u32,
        number_count: u32,
        word_count: u32,
    ) -> Self {
        let strings = Self::HEADER as u64;
        let string_bytes = strings + lengths_len as u64;
        let numbers = (string_bytes + string_bytes_len as u64).next_multiple_of(8);
        let number_kinds = numbers + number_count as u64 * 8;
        let words = (number_kinds + number_count as u64).next_multiple_of(4);
        let clamp = |value: u64| u32::try_from(value).unwrap_or(u32::MAX);
        Self {
            strings: clamp(strings),
            lengths_len,
            string_bytes: clamp(string_bytes),
            string_bytes_len,
            numbers: clamp(numbers),
            number_kinds: clamp(number_kinds),
            words: clamp(words),
            string_count,
            number_count,
            word_count,
        }
    }
}

/// A node of a chunk: a borrowed JSON value read in place.
#[derive(Clone, Copy)]
pub(crate) struct Schema<'a> {
    chunk: &'a Chunk,
    word: Word,
}

/// The shape of a node, for matching.
#[derive(Clone, Copy)]
pub(crate) enum Kind<'a> {
    Null,
    Bool(bool),
    Number(Schema<'a>),
    String(&'a str),
    Array(Array<'a>),
    Object(Object<'a>),
}

impl<'a> Schema<'a> {
    /// The chunk and word a handle resolves to: links followed, so the word
    /// is local to the chunk.
    #[inline]
    fn resolve(self) -> (&'a Chunk, usize) {
        self.chunk.target(self.word)
    }

    pub(crate) fn word(self) -> Word {
        self.word
    }

    /// The chunk that holds this node and the node's position in it.
    #[cfg(any(test, feature = "compile"))]
    #[inline]
    pub(crate) fn position(self) -> (&'a Chunk, u32) {
        let (chunk, at) = self.resolve();
        (chunk, at as u32)
    }

    pub(crate) fn chunk(self) -> &'a Chunk {
        self.chunk
    }

    /// The same node, addressed in the chunk that holds it.
    pub(crate) fn canonical(self) -> Schema<'a> {
        match self.tag() {
            Tag::Const | Tag::Int | Tag::Keyword => self,
            tag => {
                let (chunk, at) = self.resolve();
                Schema {
                    chunk,
                    word: word(tag, 0, at),
                }
            }
        }
    }

    /// The node's identity: equal for the same node of the same chunk.
    pub(crate) fn id(self) -> NodeId {
        match self.tag() {
            Tag::Const | Tag::Int | Tag::Keyword => (0, self.word),
            tag => {
                let (chunk, at) = self.resolve();
                (chunk as *const Chunk as usize, word(tag, 0, at))
            }
        }
    }

    #[inline]
    pub(crate) fn tag(self) -> Tag {
        tag(self.word)
    }

    pub(crate) fn kind(self) -> Kind<'a> {
        match self.tag() {
            Tag::Const => match self.word {
                FALSE => Kind::Bool(false),
                TRUE => Kind::Bool(true),
                _ => Kind::Null,
            },
            Tag::Int | Tag::Number => Kind::Number(self),
            Tag::String | Tag::Keyword => Kind::String(self.as_str().unwrap_or_default()),
            Tag::Array => Kind::Array(self.as_array().expect("array")),
            Tag::Object | Tag::Dynamic => Kind::Object(self.as_object().expect("object")),
        }
    }

    /// Whether this node is an object projection replaces.
    pub(crate) fn is_dynamic(self) -> bool {
        self.tag() == Tag::Dynamic
    }

    /// Whether this object has an `x-salp-requires` `formatVersion` bound.
    #[inline]
    pub(crate) fn has_format_bound(self) -> bool {
        match self.tag() {
            Tag::Object | Tag::Dynamic => {
                let (chunk, at) = self.resolve();
                chunk.aggregate(at) & FORMAT_BOUND != 0
            }
            _ => false,
        }
    }

    /// Whether projection replaces this node or one below it.
    pub(crate) fn has_dynamic(self) -> bool {
        match self.tag() {
            Tag::Dynamic => true,
            Tag::Array | Tag::Object => {
                let (chunk, at) = self.resolve();
                chunk.aggregate(at) & HAS_DYNAMIC != 0
            }
            _ => false,
        }
    }

    pub(crate) fn is_null(self) -> bool {
        self.word == NULL
    }
    pub(crate) fn is_string(self) -> bool {
        matches!(self.tag(), Tag::String | Tag::Keyword)
    }
    pub(crate) fn is_array(self) -> bool {
        self.tag() == Tag::Array
    }
    pub(crate) fn is_object(self) -> bool {
        matches!(self.tag(), Tag::Object | Tag::Dynamic)
    }

    pub(crate) fn as_bool(self) -> Option<bool> {
        match self.word {
            TRUE => Some(true),
            FALSE => Some(false),
            _ => None,
        }
    }

    pub(crate) fn as_str(self) -> Option<&'a str> {
        match self.tag() {
            Tag::String => {
                let (chunk, at) = self.resolve();
                Some(chunk.string(at))
            }
            Tag::Keyword => keywords::keyword_text(index(self.word)),
            _ => None,
        }
    }

    pub(crate) fn as_number(self) -> Option<Number> {
        match self.tag() {
            Tag::Int => Some(Number::from((self.word >> TAG_BITS) as u64)),
            Tag::Number => {
                let (chunk, at) = self.resolve();
                Some(chunk.number(at))
            }
            _ => None,
        }
    }

    pub(crate) fn as_f64(self) -> Option<f64> {
        match self.tag() {
            Tag::Int => Some((self.word >> TAG_BITS) as f64),
            Tag::Number => {
                let (chunk, at) = self.resolve();
                Some(chunk.number_f64(at))
            }
            _ => None,
        }
    }

    pub(crate) fn as_u64(self) -> Option<u64> {
        match self.tag() {
            Tag::Int => Some((self.word >> TAG_BITS) as u64),
            Tag::Number => self.as_number()?.as_u64(),
            _ => None,
        }
    }

    #[cfg(test)]
    pub(crate) fn as_i64(self) -> Option<i64> {
        match self.tag() {
            Tag::Int => Some((self.word >> TAG_BITS) as i64),
            Tag::Number => self.as_number()?.as_i64(),
            _ => None,
        }
    }

    #[cfg(test)]
    pub(crate) fn is_f64(self) -> bool {
        self.as_number().is_some_and(|number| number.is_f64())
    }

    pub(crate) fn as_array(self) -> Option<Array<'a>> {
        if self.tag() != Tag::Array {
            return None;
        }
        let (chunk, at) = self.resolve();
        let header = chunk.aggregate(at);
        Some(Array {
            chunk,
            at,
            len: (header >> FLAG_BITS) as usize,
            sorted: header & SORTED != 0,
        })
    }

    pub(crate) fn as_object(self) -> Option<Object<'a>> {
        if !self.is_object() {
            return None;
        }
        let (chunk, at) = self.resolve();
        let header = chunk.aggregate(at);
        Some(Object {
            chunk,
            at,
            len: (header >> FLAG_BITS) as usize,
            sorted: header & SORTED != 0,
        })
    }

    /// Member `key` of an object, or `None`.
    #[inline]
    pub(crate) fn get(self, key: &str) -> Option<Schema<'a>> {
        self.as_object()?.get(key)
    }

    /// Item `index` of an array, or `None`.
    pub(crate) fn at(self, index: usize) -> Option<Schema<'a>> {
        self.as_array()?.get(index)
    }

    /// A JSON pointer (RFC 6901) into this node.
    pub(crate) fn pointer(self, pointer: &str) -> Option<Schema<'a>> {
        if pointer.is_empty() {
            return Some(self);
        }
        let rest = pointer.strip_prefix('/')?;
        let mut node = self;
        for token in rest.split('/') {
            let token: std::borrow::Cow<'_, str> = if token.contains('~') {
                token.replace("~1", "/").replace("~0", "~").into()
            } else {
                token.into()
            };
            node = match node.tag() {
                Tag::Object | Tag::Dynamic => node.get(&token)?,
                Tag::Array => {
                    if token.len() > 1 && token.starts_with('0') || token.starts_with('+') {
                        return None;
                    }
                    node.at(token.parse().ok()?)?
                }
                _ => return None,
            };
        }
        Some(node)
    }

    /// [`Self::pointer`] when projection cannot change its answer: `None`
    /// when the path passes through a dynamic object or ends in a subtree
    /// projection rewrites, else the node it names, if any.
    pub(crate) fn static_pointer(self, pointer: &str) -> Option<Option<Schema<'a>>> {
        let mut node = self;
        if !pointer.is_empty() {
            let Some(rest) = pointer.strip_prefix('/') else {
                return Some(None);
            };
            for token in rest.split('/') {
                if node.is_dynamic() {
                    return None;
                }
                let next = match node.tag() {
                    Tag::Object => node.get(&token.replace("~1", "/").replace("~0", "~")),
                    Tag::Array
                        if !(token.len() > 1 && token.starts_with('0')
                            || token.starts_with('+')) =>
                    {
                        token.parse().ok().and_then(|index| node.at(index))
                    }
                    _ => None,
                };
                let Some(next) = next else {
                    // Only a dynamic object could add the member, and none
                    // is on the path.
                    return Some(None);
                };
                node = next;
            }
        }
        if node.has_dynamic() {
            return None;
        }
        Some(Some(node))
    }

    /// The node as a `serde_json` value, for values that leave the catalog.
    pub(crate) fn to_value(self) -> Value {
        match self.kind() {
            Kind::Null => Value::Null,
            Kind::Bool(value) => Value::Bool(value),
            Kind::Number(number) => Value::Number(number.as_number().expect("number")),
            Kind::String(text) => Value::String(text.to_owned()),
            Kind::Array(array) => Value::Array(array.iter().map(Schema::to_value).collect()),
            Kind::Object(object) => Value::Object(
                object
                    .iter()
                    .map(|(key, value)| (key.to_owned(), value.to_value()))
                    .collect::<Map<_, _>>(),
            ),
        }
    }

    /// Structural equality with `value`, as `serde_json` compares values.
    pub(crate) fn equals(self, value: &Value) -> bool {
        match (self.kind(), value) {
            (Kind::Null, Value::Null) => true,
            (Kind::Bool(a), Value::Bool(b)) => a == *b,
            (Kind::Number(a), Value::Number(b)) => a.as_number().as_ref() == Some(b),
            (Kind::String(a), Value::String(b)) => a == b,
            (Kind::Array(a), Value::Array(b)) => {
                a.len() == b.len() && a.iter().zip(b).all(|(a, b)| a.equals(b))
            }
            (Kind::Object(a), Value::Object(b)) => {
                a.len() == b.len()
                    && b.iter()
                        .all(|(key, b)| a.get(key).is_some_and(|a| a.equals(b)))
            }
            _ => false,
        }
    }

    /// Structural equality with another node, by identity where both are
    /// the same node.
    pub(crate) fn same(self, other: Schema<'_>) -> bool {
        if self.id() == other.id() {
            return true;
        }
        match (self.kind(), other.kind()) {
            (Kind::Null, Kind::Null) => true,
            (Kind::Bool(a), Kind::Bool(b)) => a == b,
            (Kind::Number(a), Kind::Number(b)) => a.as_number() == b.as_number(),
            (Kind::String(a), Kind::String(b)) => a == b,
            (Kind::Array(a), Kind::Array(b)) => {
                a.len() == b.len() && a.iter().zip(b.iter()).all(|(a, b)| a.same(b))
            }
            (Kind::Object(a), Kind::Object(b)) => {
                a.len() == b.len()
                    && a.iter()
                        .all(|(key, a)| b.get(key).is_some_and(|b| a.same(b)))
            }
            _ => false,
        }
    }

    /// `serde_json`'s structural hash order is not needed; this hashes the
    /// node's content for cache keys.
    pub(crate) fn content_hash<H: std::hash::Hasher>(self, hasher: &mut H) {
        use std::hash::Hash;
        match self.kind() {
            Kind::Null => 0u8.hash(hasher),
            Kind::Bool(value) => (1u8, value).hash(hasher),
            Kind::Number(number) => {
                2u8.hash(hasher);
                number.as_number().map(|n| n.to_string()).hash(hasher)
            }
            Kind::String(text) => (3u8, text).hash(hasher),
            Kind::Array(array) => {
                (4u8, array.len()).hash(hasher);
                array.iter().for_each(|item| item.content_hash(hasher));
            }
            Kind::Object(object) => {
                (5u8, object.len()).hash(hasher);
                for (key, value) in object.iter() {
                    key.hash(hasher);
                    value.content_hash(hasher);
                }
            }
        }
    }
}

impl fmt::Debug for Schema<'_> {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{}", self.to_value())
    }
}

/// The node as compact JSON text, as `serde_json` displays values.
impl fmt::Display for Schema<'_> {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        fmt::Display::fmt(&self.to_value(), f)
    }
}

impl PartialEq<Value> for Schema<'_> {
    fn eq(&self, other: &Value) -> bool {
        self.equals(other)
    }
}

/// Whether a JSON instance equals schema literal `expected`, numbers
/// compared mathematically as [`salp_json::JsonRead::equals`] does.
pub(crate) fn instance_equals<'v, I: salp_json::JsonRead<'v>>(
    instance: I,
    expected: Schema<'_>,
) -> bool {
    match expected.kind() {
        Kind::Null => instance.is_null(),
        Kind::Bool(value) => instance.as_bool() == Some(value),
        Kind::String(text) => instance.as_str() == Some(text),
        // A number value holds no allocation.
        Kind::Number(number) => instance.is_number() && instance.equals(&number.to_value()),
        Kind::Array(items) => {
            instance.is_array()
                && instance.elements().count() == items.len()
                && instance
                    .elements()
                    .zip(items.iter())
                    .all(|(instance, expected)| instance_equals(instance, expected))
        }
        Kind::Object(members) => {
            instance.object_len() == Some(members.len())
                && members.iter().all(|(key, expected)| {
                    instance
                        .get(key)
                        .is_some_and(|instance| instance_equals(instance, expected))
                })
        }
    }
}

/// Whether a JSON instance equals one of the literals of an `enum`.
pub(crate) fn instance_is_one_of<'v, I: salp_json::JsonRead<'v>>(
    instance: I,
    values: Array<'_>,
) -> bool {
    match instance.as_str() {
        Some(text) => values.contains_str(text),
        None => values.iter().any(|value| instance_equals(instance, value)),
    }
}

/// An array node's items.
#[derive(Clone, Copy)]
pub(crate) struct Array<'a> {
    chunk: &'a Chunk,
    at: usize,
    len: usize,
    sorted: bool,
}

impl<'a> Array<'a> {
    pub(crate) fn len(self) -> usize {
        self.len
    }

    pub(crate) fn is_empty(self) -> bool {
        self.len == 0
    }

    #[inline]
    pub(crate) fn get(self, index: usize) -> Option<Schema<'a>> {
        (index < self.len).then(|| self.chunk.node(self.chunk.aggregate(self.at + 1 + index)))
    }

    pub(crate) fn first(self) -> Option<Schema<'a>> {
        self.get(0)
    }

    pub(crate) fn iter(self) -> ArrayIter<'a> {
        ArrayIter {
            array: self,
            next: 0,
            end: self.len,
        }
    }

    /// Whether the array holds the string `text`, by binary search when the
    /// array is large and all strings.
    pub(crate) fn contains_str(self, text: &str) -> bool {
        if self.sorted {
            return self.sorted_position(text).is_some();
        }
        self.iter().any(|item| item.as_str() == Some(text))
    }

    /// Whether the array carries a sorted index: it is large and all
    /// strings.
    pub(crate) fn is_sorted_strings(self) -> bool {
        self.sorted
    }

    fn sorted_position(self, text: &str) -> Option<usize> {
        let item = self.sorted_index(self.sorted_start(text))?;
        (self.get(item)?.as_str() == Some(text)).then_some(item)
    }

    /// The item at `position` in text order, of an array with a sorted index.
    /// Equal strings keep their authored order.
    #[inline]
    pub(crate) fn sorted_index(self, position: usize) -> Option<usize> {
        debug_assert!(self.sorted);
        (position < self.len)
            .then(|| self.chunk.aggregate(self.at + 1 + self.len + position) as usize)
    }

    /// The first position in text order whose string is not below `text`, of
    /// an array with a sorted index.
    pub(crate) fn sorted_start(self, text: &str) -> usize {
        let (mut low, mut high) = (0, self.len);
        while low < high {
            let middle = (low + high) / 2;
            let found = self
                .sorted_index(middle)
                .and_then(|item| self.get(item)?.as_str());
            if found.is_some_and(|found| found < text) {
                low = middle + 1;
            } else {
                high = middle;
            }
        }
        low
    }

    pub(crate) fn to_vec(self) -> Vec<Value> {
        self.iter().map(Schema::to_value).collect()
    }

    /// The node this array is.
    pub(crate) fn node(self) -> Schema<'a> {
        Schema {
            chunk: self.chunk,
            word: word(Tag::Array, 0, self.at),
        }
    }
}

impl<'a> IntoIterator for Array<'a> {
    type Item = Schema<'a>;
    type IntoIter = ArrayIter<'a>;
    fn into_iter(self) -> ArrayIter<'a> {
        self.iter()
    }
}

#[derive(Clone)]
pub(crate) struct ArrayIter<'a> {
    array: Array<'a>,
    next: usize,
    end: usize,
}

impl<'a> Iterator for ArrayIter<'a> {
    type Item = Schema<'a>;
    #[inline]
    fn next(&mut self) -> Option<Schema<'a>> {
        if self.next == self.end {
            return None;
        }
        let item = self.array.get(self.next);
        self.next += 1;
        item
    }
    fn size_hint(&self) -> (usize, Option<usize>) {
        let left = self.end - self.next;
        (left, Some(left))
    }
}

impl ExactSizeIterator for ArrayIter<'_> {}

impl<'a> DoubleEndedIterator for ArrayIter<'a> {
    fn next_back(&mut self) -> Option<Schema<'a>> {
        if self.next == self.end {
            return None;
        }
        self.end -= 1;
        self.array.get(self.end)
    }
}

/// An object node's members, in authored order.
#[derive(Clone, Copy)]
pub(crate) struct Object<'a> {
    chunk: &'a Chunk,
    at: usize,
    len: usize,
    sorted: bool,
}

impl<'a> Object<'a> {
    pub(crate) fn len(self) -> usize {
        self.len
    }

    pub(crate) fn is_empty(self) -> bool {
        self.len == 0
    }

    #[inline]
    fn key_at(self, member: usize) -> &'a str {
        self.chunk
            .node(self.key_word(member))
            .as_str()
            .unwrap_or_default()
    }

    /// The key of the member at `member`, as a node.
    #[inline]
    pub(crate) fn key_node(self, member: usize) -> Schema<'a> {
        self.chunk
            .node(self.chunk.aggregate(self.at + 1 + member * 2))
    }

    #[inline]
    fn value_at(self, member: usize) -> Schema<'a> {
        self.chunk
            .node(self.chunk.aggregate(self.at + 2 + member * 2))
    }

    /// The member at `position` in authored order.
    pub(crate) fn member(self, position: usize) -> Option<(&'a str, Schema<'a>)> {
        (position < self.len).then(|| (self.key_at(position), self.value_at(position)))
    }

    #[inline]
    pub(crate) fn get(self, key: &str) -> Option<Schema<'a>> {
        self.position(key).map(|member| self.value_at(member))
    }

    #[inline]
    pub(crate) fn contains_key(self, key: &str) -> bool {
        self.position(key).is_some()
    }

    #[inline]
    fn key_word(self, member: usize) -> Word {
        self.chunk.aggregate(self.at + 1 + member * 2)
    }

    /// The authored position of member `key`.
    #[inline]
    pub(crate) fn position(self, key: &str) -> Option<usize> {
        match keywords::keyword_id(key) {
            // Keyword keys are always keyword words.
            Some(id) if !self.sorted => {
                let word = keywords::keyword_word(id);
                (0..self.len).find(|&member| self.key_word(member) == word)
            }
            // Other keys are never keyword words.
            None if !self.sorted => (0..self.len).find(|&member| {
                let word = self.key_word(member);
                tag(word) != Tag::Keyword && self.chunk.node(word).as_str() == Some(key)
            }),
            _ => self.sorted_position(key),
        }
    }

    fn sorted_position(self, key: &str) -> Option<usize> {
        let base = self.at + 1 + self.len * 2;
        let (mut low, mut high) = (0, self.len);
        while low < high {
            let middle = (low + high) / 2;
            let member = self.chunk.aggregate(base + middle) as usize;
            match self.key_at(member).cmp(key) {
                std::cmp::Ordering::Less => low = middle + 1,
                std::cmp::Ordering::Greater => high = middle,
                std::cmp::Ordering::Equal => return Some(member),
            }
        }
        None
    }

    pub(crate) fn iter(self) -> ObjectIter<'a> {
        ObjectIter {
            object: self,
            next: 0,
        }
    }

    /// The members in key order: by the stored permutation of a large
    /// object, else sorted in place, as a small object has at most
    /// [`SORTED_MEMBERS`] of them. A large object of a chunk loaded without
    /// [`Chunk::decode`]'s checks may lack its permutation; it iterates in
    /// authored order.
    #[cfg(test)]
    pub(crate) fn iter_by_key(self) -> impl Iterator<Item = (&'a str, Schema<'a>)> + 'a {
        let mut order = [0u8; SORTED_MEMBERS];
        let unsorted_large = !self.sorted && self.len > SORTED_MEMBERS;
        let small = if self.sorted || unsorted_large {
            0
        } else {
            self.len
        };
        for member in 0..small {
            // Insertion sort: at most eight keys.
            let key = self.key_at(member);
            let mut at = member;
            while at > 0 && self.key_at(order[at - 1] as usize) > key {
                order[at] = order[at - 1];
                at -= 1;
            }
            order[at] = member as u8;
        }
        let base = self.at + 1 + self.len * 2;
        (0..self.len).map(move |position| {
            let member = if self.sorted {
                self.chunk.aggregate(base + position) as usize
            } else if unsorted_large {
                position
            } else {
                order[position] as usize
            };
            (self.key_at(member), self.value_at(member))
        })
    }

    pub(crate) fn keys(self) -> impl Iterator<Item = &'a str> + Clone {
        (0..self.len).map(move |member| self.key_at(member))
    }

    #[cfg(any(test, feature = "compile"))]
    #[inline]
    pub(crate) fn values(self) -> impl Iterator<Item = Schema<'a>> + Clone {
        (0..self.len).map(move |member| self.value_at(member))
    }
}

impl<'a> IntoIterator for Object<'a> {
    type Item = (&'a str, Schema<'a>);
    type IntoIter = ObjectIter<'a>;
    fn into_iter(self) -> ObjectIter<'a> {
        self.iter()
    }
}

#[derive(Clone)]
pub(crate) struct ObjectIter<'a> {
    object: Object<'a>,
    next: usize,
}

impl<'a> Iterator for ObjectIter<'a> {
    type Item = (&'a str, Schema<'a>);
    #[inline]
    fn next(&mut self) -> Option<Self::Item> {
        let member = self.object.member(self.next)?;
        self.next += 1;
        Some(member)
    }
    fn size_hint(&self) -> (usize, Option<usize>) {
        let left = self.object.len - self.next;
        (left, Some(left))
    }
}

impl ExactSizeIterator for ObjectIter<'_> {}

/// An owned handle: a node and the chunk that keeps it alive.
#[derive(Clone)]
pub(crate) struct SchemaArc {
    chunk: Arc<Chunk>,
    word: Word,
}

impl SchemaArc {
    pub(crate) fn new(chunk: Arc<Chunk>, word: Word) -> Self {
        Self { chunk, word }
    }

    /// A standalone chunk holding `value`, without projection markers.
    pub(crate) fn from_value(value: &Value) -> Self {
        let mut builder = Builder::new(Vec::new());
        let word = builder.value(value);
        Self::new(Arc::new(builder.finish()), word)
    }

    #[inline]
    pub(crate) fn get(&self) -> Schema<'_> {
        self.chunk.node(self.word)
    }

    pub(crate) fn chunk(&self) -> &Arc<Chunk> {
        &self.chunk
    }

    pub(crate) fn word(&self) -> Word {
        self.word
    }

    /// The node at `node`, which must be a node of this handle's chunk or
    /// of a chunk it links to, kept alive by this handle's chunk.
    pub(crate) fn rebase(&self, node: Schema<'_>) -> Option<SchemaArc> {
        // Inline payloads use the bits that would otherwise identify a chunk.
        let tag = node.tag();
        if matches!(tag, Tag::Const | Tag::Int | Tag::Keyword) {
            return Some(Self::new(Arc::clone(&self.chunk), node.word));
        }
        let (chunk, at) = node.resolve();
        if std::ptr::eq(chunk, &*self.chunk) {
            return Some(Self::new(Arc::clone(&self.chunk), word(tag, 0, at)));
        }
        // A node of a linked chunk: keep that chunk alive instead.
        fn find(from: &Arc<Chunk>, target: *const Chunk) -> Option<Arc<Chunk>> {
            if std::ptr::eq(&**from, target) {
                return Some(Arc::clone(from));
            }
            from.links.iter().find_map(|link| find(link, target))
        }
        find(&self.chunk, chunk).map(|chunk| Self::new(chunk, word(tag, 0, at)))
    }

    #[cfg(test)]
    pub(crate) fn to_value(&self) -> Value {
        self.get().to_value()
    }
}

impl fmt::Debug for SchemaArc {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        self.get().fmt(f)
    }
}

impl PartialEq for SchemaArc {
    fn eq(&self, other: &Self) -> bool {
        self.get().same(other.get())
    }
}

#[cfg(test)]
mod tests;
