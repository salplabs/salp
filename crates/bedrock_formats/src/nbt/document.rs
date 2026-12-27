//! Arena NBT documents.
//!
//! One pass over little-endian Bedrock NBT records every tag as a 16-byte
//! [`Node`] in a single vector. Names, text and arrays are never copied: a
//! node points into the input, so a document is two vectors to fill and two to
//! free. Lists of fixed-size numbers are one node whose payload is the packed
//! little-endian elements, read through typed views instead of one tag per
//! element. Compound members are the nodes that follow their compound; a
//! lookup scans them, which beats hashing for the few members compounds hold.
//!
//! The reader accepts and rejects exactly what the previous tree reader did,
//! with the same errors; [`NbtNode::to_tag`] builds that reader's owned tree.

use super::{
    NbtCompound, NbtError, NbtList, NbtTag, NbtTagType, MAX_NBT_BYTES, MAX_NBT_DEPTH, MAX_NBT_ITEMS,
};

/// One tag. Containers that hold nodes (compounds, and lists of compounds,
/// lists, strings or arrays) are followed by their members' subtrees.
#[derive(Clone, Copy, Debug)]
struct Node {
    /// [`NbtTagType`] in the low nibble; for lists, the element type in the
    /// high nibble.
    kind: u8,
    name_len: u16,
    name_start: u32,
    /// Numbers: the value's offset. Strings and arrays, and lists of
    /// fixed-size numbers: the first byte of their elements. Other lists and
    /// compounds: their member count.
    payload: u32,
    /// Strings: their byte length. Arrays and number lists: their element
    /// count. Other lists and compounds: one past their last descendant.
    extent: u32,
}

const _: () = assert!(std::mem::size_of::<Node>() == 16);

const TAG_TYPES: [NbtTagType; 13] = [
    NbtTagType::End,
    NbtTagType::Byte,
    NbtTagType::Short,
    NbtTagType::Int,
    NbtTagType::Long,
    NbtTagType::Float,
    NbtTagType::Double,
    NbtTagType::ByteArray,
    NbtTagType::String,
    NbtTagType::List,
    NbtTagType::Compound,
    NbtTagType::IntArray,
    NbtTagType::LongArray,
];

/// Byte width of a list element stored packed, or `None` when elements are
/// nodes. `End` lists are always empty and store nothing.
const fn packed_width(element: NbtTagType) -> Option<usize> {
    match element {
        NbtTagType::End => Some(0),
        NbtTagType::Byte => Some(1),
        NbtTagType::Short => Some(2),
        NbtTagType::Int | NbtTagType::Float => Some(4),
        NbtTagType::Long | NbtTagType::Double => Some(8),
        _ => None,
    }
}

/// What a truncated number of each type reports, as the tree reader did.
const fn number_name(tag: NbtTagType) -> &'static str {
    match tag {
        NbtTagType::Byte => "a byte",
        NbtTagType::Short => "an i16",
        NbtTagType::Int => "an i32",
        NbtTagType::Long => "an i64",
        NbtTagType::Float => "an f32",
        _ => "an f64",
    }
}

impl Node {
    #[inline]
    fn tag(self) -> NbtTagType {
        TAG_TYPES[usize::from(self.kind & 0x0f)]
    }

    #[inline]
    fn element(self) -> NbtTagType {
        TAG_TYPES[usize::from(self.kind >> 4)]
    }

    /// Whether this node's members are the nodes that follow it.
    #[inline]
    fn holds_nodes(self) -> bool {
        match self.tag() {
            NbtTagType::Compound => true,
            NbtTagType::List => packed_width(self.element()).is_none(),
            _ => false,
        }
    }
}

/// A top-level compound of a document and the bytes it was read from.
#[derive(Clone, Copy, Debug)]
struct Root {
    node: u32,
    start: u32,
    end: u32,
}

/// Parsed NBT over borrowed input: one or more named root compounds.
#[derive(Clone, Debug)]
pub struct NbtDocument<'s> {
    source: &'s [u8],
    nodes: Vec<Node>,
    roots: Vec<Root>,
}

impl<'s> NbtDocument<'s> {
    /// One root compound that spans all of `bytes`.
    pub fn parse(bytes: &'s [u8]) -> Result<Self, NbtError> {
        let mut parser = Parser::<true>::new(bytes)?;
        parser.root()?;
        if parser.offset != bytes.len() {
            return Err(NbtError::UnexpectedEof("the complete NBT payload"));
        }
        Ok(parser.finish())
    }

    /// `count` consecutive root compounds from the front of `bytes`, with the
    /// number of bytes they span.
    pub fn parse_sequence(bytes: &'s [u8], count: usize) -> Result<(Self, usize), NbtError> {
        let mut parser = Parser::<true>::new(bytes)?;
        parser.roots.reserve(count.min(4096));
        for _ in 0..count {
            parser.root()?;
        }
        let consumed = parser.offset;
        Ok((parser.finish(), consumed))
    }

    pub fn source(&self) -> &'s [u8] {
        self.source
    }

    pub fn root_count(&self) -> usize {
        self.roots.len()
    }

    /// The first root. Panics for a sequence parsed with a count of zero;
    /// [`Self::parse`] always yields one.
    pub fn root(&self) -> NbtNode<'_, 's> {
        self.root_at(0)
    }

    pub fn root_at(&self, index: usize) -> NbtNode<'_, 's> {
        NbtNode {
            doc: self,
            id: self.roots[index].node,
        }
    }

    pub fn roots(&self) -> impl ExactSizeIterator<Item = NbtNode<'_, 's>> + '_ {
        self.roots.iter().map(|root| NbtNode {
            doc: self,
            id: root.node,
        })
    }

    /// The encoded bytes of root `index`, from its tag byte to its end, for
    /// byte-wise comparison or verbatim copies.
    pub fn root_bytes(&self, index: usize) -> &'s [u8] {
        let root = self.roots[index];
        &self.source[root.start as usize..root.end as usize]
    }

    #[inline]
    fn node(&self, id: u32) -> Node {
        self.nodes[id as usize]
    }

    /// One past the last node of the subtree at `id`.
    #[inline]
    fn subtree_end(&self, id: u32) -> u32 {
        let node = self.node(id);
        if node.holds_nodes() {
            node.extent
        } else {
            id + 1
        }
    }
}

/// `count` root compounds checked exactly as [`NbtDocument::parse_sequence`]
/// checks them, keeping only where each one lies. Readers that recognize most
/// entries by their bytes parse just the others ([`Self::parse_root`]).
#[derive(Clone, Debug)]
pub struct NbtSequence<'s> {
    source: &'s [u8],
    roots: Vec<Root>,
}

impl<'s> NbtSequence<'s> {
    /// `count` consecutive root compounds from the front of `bytes`, with the
    /// number of bytes they span.
    pub fn scan(bytes: &'s [u8], count: usize) -> Result<(Self, usize), NbtError> {
        let mut parser = Parser::<false>::new(bytes)?;
        parser.roots.reserve(count.min(4096));
        for _ in 0..count {
            parser.root()?;
        }
        let consumed = parser.offset;
        Ok((
            Self {
                source: bytes,
                roots: parser.roots,
            },
            consumed,
        ))
    }

    pub fn len(&self) -> usize {
        self.roots.len()
    }

    pub fn is_empty(&self) -> bool {
        self.roots.is_empty()
    }

    /// The encoded bytes of root `index`, from its tag byte to its end.
    pub fn root_bytes(&self, index: usize) -> &'s [u8] {
        let root = self.roots[index];
        &self.source[root.start as usize..root.end as usize]
    }

    /// Root `index` as a document of its own.
    pub fn parse_root(&self, index: usize) -> NbtDocument<'s> {
        NbtDocument::parse(self.root_bytes(index)).expect("scanned roots parse")
    }

    /// Every root as one document.
    pub fn parse_all(&self) -> NbtDocument<'s> {
        let Some(last) = self.roots.last() else {
            return NbtDocument {
                source: &self.source[..0],
                nodes: Vec::new(),
                roots: Vec::new(),
            };
        };
        let end = last.end as usize;
        NbtDocument::parse_sequence(&self.source[..end], self.roots.len())
            .expect("scanned roots parse")
            .0
    }
}

/// Reads NBT; `BUILD` keeps a node per tag, otherwise only the roots.
struct Parser<'s, const BUILD: bool> {
    bytes: &'s [u8],
    offset: usize,
    items: usize,
    depth: usize,
    nodes: Vec<Node>,
    roots: Vec<Root>,
}

impl<'s, const BUILD: bool> Parser<'s, BUILD> {
    fn new(bytes: &'s [u8]) -> Result<Self, NbtError> {
        if bytes.is_empty() {
            return Err(NbtError::Empty);
        }
        if bytes.len() > MAX_NBT_BYTES {
            return Err(NbtError::EncodeTooLarge);
        }
        Ok(Self {
            bytes,
            offset: 0,
            items: 0,
            depth: 0,
            // About one node per 24 input bytes in palettes and structures.
            nodes: Vec::with_capacity(if BUILD { bytes.len() / 24 + 4 } else { 0 }),
            roots: Vec::new(),
        })
    }

    fn finish(self) -> NbtDocument<'s> {
        debug_assert!(BUILD);
        NbtDocument {
            source: self.bytes,
            nodes: self.nodes,
            roots: self.roots,
        }
    }

    /// Advance over `length` bytes and return where they start.
    #[inline]
    fn take(&mut self, length: usize, what: &'static str) -> Result<usize, NbtError> {
        let start = self.offset;
        match start.checked_add(length) {
            Some(end) if end <= self.bytes.len() => {
                self.offset = end;
                Ok(start)
            }
            _ => Err(NbtError::UnexpectedEof(what)),
        }
    }

    #[inline]
    fn byte(&mut self) -> Result<u8, NbtError> {
        let at = self.take(1, "a byte")?;
        Ok(self.bytes[at])
    }

    #[inline]
    fn u16(&mut self, what: &'static str) -> Result<usize, NbtError> {
        let at = self.take(2, what)?;
        Ok(usize::from(u16::from_le_bytes([
            self.bytes[at],
            self.bytes[at + 1],
        ])))
    }

    fn length(&mut self) -> Result<usize, NbtError> {
        let at = self.take(4, "an i32")?;
        let length = i32::from_le_bytes(self.bytes[at..at + 4].try_into().unwrap());
        if length < 0 {
            return Err(NbtError::NegativeLength(length));
        }
        let length = length as usize;
        if length > MAX_NBT_ITEMS {
            return Err(NbtError::CollectionTooLarge(length));
        }
        Ok(length)
    }

    #[inline]
    fn count(&mut self) -> Result<(), NbtError> {
        self.items += 1;
        if self.items > MAX_NBT_ITEMS {
            return Err(NbtError::CollectionTooLarge(self.items));
        }
        Ok(())
    }

    /// `count` numbers of `width` bytes, counted and bounds-checked at once.
    /// The tree reader counted and read them one at a time; this reports
    /// whichever of its errors it would have met first.
    fn numbers(
        &mut self,
        count: usize,
        width: usize,
        what: &'static str,
    ) -> Result<usize, NbtError> {
        let start = self.offset;
        if count == 0 {
            return Ok(start);
        }
        let fits = (self.bytes.len() - start) / width;
        let countable = MAX_NBT_ITEMS - self.items;
        if count > countable && countable <= fits {
            self.items = MAX_NBT_ITEMS + 1;
            return Err(NbtError::CollectionTooLarge(self.items));
        }
        if count > fits {
            return Err(NbtError::UnexpectedEof(what));
        }
        self.items += count;
        self.offset = start + count * width;
        Ok(start)
    }

    /// A compound member's name: UTF-8, as the tree reader required.
    #[inline]
    fn name(&mut self) -> Result<(u32, u16), NbtError> {
        let length = self.u16("a string length")?;
        let start = self.take(length, "a string")?;
        let bytes = &self.bytes[start..start + length];
        if !bytes.is_ascii() && std::str::from_utf8(bytes).is_err() {
            return Err(NbtError::InvalidUtf8);
        }
        Ok((start as u32, length as u16))
    }

    fn root(&mut self) -> Result<(), NbtError> {
        let start = self.offset;
        let tag = NbtTagType::try_from(self.byte()?)?;
        if tag != NbtTagType::Compound {
            return Err(NbtError::RootNotCompound(tag));
        }
        let (name_start, name_len) = self.name()?;
        let node = self.nodes.len() as u32;
        self.value(tag, name_start, name_len)?;
        self.roots.push(Root {
            node,
            start: start as u32,
            end: self.offset as u32,
        });
        Ok(())
    }

    fn enter(&mut self) -> Result<usize, NbtError> {
        let previous = self.depth;
        self.depth += 1;
        if self.depth > MAX_NBT_DEPTH {
            return Err(NbtError::DepthExceeded);
        }
        Ok(previous)
    }

    fn value(&mut self, tag: NbtTagType, name_start: u32, name_len: u16) -> Result<(), NbtError> {
        self.count()?;
        let id = self.nodes.len();
        let mut node = Node {
            kind: tag as u8,
            name_len,
            name_start,
            payload: 0,
            extent: 0,
        };
        match tag {
            NbtTagType::End => return Err(NbtError::UnknownTag(0)),
            NbtTagType::Byte
            | NbtTagType::Short
            | NbtTagType::Int
            | NbtTagType::Long
            | NbtTagType::Float
            | NbtTagType::Double => {
                let width = packed_width(tag).unwrap();
                node.payload = self.take(width, number_name(tag))? as u32;
            }
            NbtTagType::ByteArray => {
                let length = self.length()?;
                node.payload = self.take(length, "a byte array")? as u32;
                node.extent = length as u32;
            }
            NbtTagType::String => {
                let length = self.u16("a string length")?;
                node.payload = self.take(length, "a string")? as u32;
                node.extent = length as u32;
            }
            NbtTagType::IntArray => {
                let length = self.length()?;
                node.payload = self.take(length * 4, "an int array")? as u32;
                node.extent = length as u32;
            }
            NbtTagType::LongArray => {
                let length = self.length()?;
                node.payload = self.take(length * 8, "a long array")? as u32;
                node.extent = length as u32;
            }
            NbtTagType::List => {
                let element = NbtTagType::try_from(self.byte()?)?;
                let length = self.length()?;
                if element == NbtTagType::End && length != 0 {
                    return Err(NbtError::EndListNotEmpty);
                }
                let depth = self.enter()?;
                node.kind |= (element as u8) << 4;
                if let Some(width) = packed_width(element) {
                    node.payload = self.numbers(length, width, number_name(element))? as u32;
                    node.extent = length as u32;
                    self.push(node);
                } else {
                    self.push(node);
                    for _ in 0..length {
                        self.value(element, 0, 0)?;
                    }
                    if BUILD {
                        let end = self.nodes.len() as u32;
                        let node = &mut self.nodes[id];
                        node.payload = length as u32;
                        node.extent = end;
                    }
                }
                self.depth = depth;
                return Ok(());
            }
            NbtTagType::Compound => {
                let depth = self.enter()?;
                self.push(node);
                let mut members = 0u32;
                loop {
                    let child = NbtTagType::try_from(self.byte()?)?;
                    if child == NbtTagType::End {
                        break;
                    }
                    let (child_name, child_len) = self.name()?;
                    self.value(child, child_name, child_len)?;
                    members += 1;
                }
                if BUILD {
                    let end = self.nodes.len() as u32;
                    let node = &mut self.nodes[id];
                    node.payload = members;
                    node.extent = end;
                }
                self.depth = depth;
                return Ok(());
            }
        }
        self.push(node);
        Ok(())
    }

    #[inline(always)]
    fn push(&mut self, node: Node) {
        if BUILD {
            self.nodes.push(node);
        }
    }
}

/// A tag in an [`NbtDocument`]. Copy; reading it never allocates.
#[derive(Clone, Copy)]
pub struct NbtNode<'d, 's> {
    doc: &'d NbtDocument<'s>,
    id: u32,
}

impl std::fmt::Debug for NbtNode<'_, '_> {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{:?}#{}", self.tag_type(), self.id)
    }
}

/// The members of a compound or the elements of a list of nodes.
#[derive(Clone)]
pub struct NbtMembers<'d, 's> {
    doc: &'d NbtDocument<'s>,
    next: u32,
    end: u32,
}

impl<'d, 's> Iterator for NbtMembers<'d, 's> {
    type Item = NbtNode<'d, 's>;

    #[inline]
    fn next(&mut self) -> Option<Self::Item> {
        if self.next >= self.end {
            return None;
        }
        let id = self.next;
        self.next = self.doc.subtree_end(id);
        Some(NbtNode { doc: self.doc, id })
    }
}

/// The packed elements of an array or a list of fixed-size numbers.
#[derive(Clone, Copy, Debug)]
pub struct NbtNumbers<'s> {
    element: NbtTagType,
    bytes: &'s [u8],
}

impl<'s> NbtNumbers<'s> {
    pub fn element_type(self) -> NbtTagType {
        self.element
    }

    /// The packed little-endian elements as stored (a byte array's bytes).
    pub fn bytes(self) -> &'s [u8] {
        self.bytes
    }

    pub fn len(self) -> usize {
        match packed_width(self.element) {
            Some(0) | None => 0,
            Some(width) => self.bytes.len() / width,
        }
    }

    pub fn is_empty(self) -> bool {
        self.len() == 0
    }

    /// Integer elements widened to `i64`; `None` for floating point.
    pub fn integers(self) -> Option<impl ExactSizeIterator<Item = i64> + 's> {
        let width = match self.element {
            NbtTagType::Byte => 1,
            NbtTagType::Short => 2,
            NbtTagType::Int => 4,
            NbtTagType::Long => 8,
            NbtTagType::End => 1,
            _ => return None,
        };
        let element = self.element;
        Some(
            self.bytes
                .chunks_exact(width)
                .map(move |bytes| match element {
                    NbtTagType::Byte => i64::from(bytes[0] as i8),
                    NbtTagType::Short => i64::from(i16::from_le_bytes([bytes[0], bytes[1]])),
                    NbtTagType::Int => i64::from(i32::from_le_bytes(bytes.try_into().unwrap())),
                    _ => i64::from_le_bytes(bytes.try_into().unwrap()),
                }),
        )
    }

    /// `Int` elements, decoded in bulk.
    pub fn ints(self) -> Option<impl ExactSizeIterator<Item = i32> + 's> {
        (self.element == NbtTagType::Int).then(|| {
            self.bytes
                .as_chunks::<4>()
                .0
                .iter()
                .map(|bytes| i32::from_le_bytes(*bytes))
        })
    }

    fn tags(self) -> impl Iterator<Item = NbtTag> + 's {
        let element = self.element;
        let width = packed_width(element).unwrap_or(0).max(1);
        let bytes = if packed_width(element) == Some(0) {
            &[][..]
        } else {
            self.bytes
        };
        bytes.chunks_exact(width).map(move |bytes| match element {
            NbtTagType::Byte => NbtTag::Byte(bytes[0] as i8),
            NbtTagType::Short => NbtTag::Short(i16::from_le_bytes([bytes[0], bytes[1]])),
            NbtTagType::Int => NbtTag::Int(i32::from_le_bytes(bytes.try_into().unwrap())),
            NbtTagType::Long => NbtTag::Long(i64::from_le_bytes(bytes.try_into().unwrap())),
            NbtTagType::Float => NbtTag::Float(f32::from_le_bytes(bytes.try_into().unwrap())),
            _ => NbtTag::Double(f64::from_le_bytes(bytes.try_into().unwrap())),
        })
    }
}

impl<'d, 's> NbtNode<'d, 's> {
    #[inline]
    fn node(self) -> Node {
        self.doc.node(self.id)
    }

    #[inline]
    fn bytes(self, start: u32, len: usize) -> &'s [u8] {
        &self.doc.source[start as usize..start as usize + len]
    }

    pub fn tag_type(self) -> NbtTagType {
        self.node().tag()
    }

    /// The member name, empty for list elements and roots read in sequences
    /// without one. Names were checked as UTF-8 when parsed.
    pub fn name(self) -> &'s str {
        let node = self.node();
        std::str::from_utf8(self.bytes(node.name_start, usize::from(node.name_len)))
            .unwrap_or_default()
    }

    pub fn name_bytes(self) -> &'s [u8] {
        let node = self.node();
        self.bytes(node.name_start, usize::from(node.name_len))
    }

    /// A list's element type.
    pub fn element_type(self) -> Option<NbtTagType> {
        let node = self.node();
        (node.tag() == NbtTagType::List).then(|| node.element())
    }

    /// Members of a compound, or elements of a list whose elements are tags
    /// (compounds, lists, strings and arrays). Empty for everything else.
    pub fn members(self) -> NbtMembers<'d, 's> {
        let node = self.node();
        let (next, end) = if node.holds_nodes() {
            (self.id + 1, node.extent)
        } else {
            (0, 0)
        };
        NbtMembers {
            doc: self.doc,
            next,
            end,
        }
    }

    /// Members of a compound, elements of any list, bytes of a string, or
    /// elements of an array.
    pub fn len(self) -> usize {
        let node = self.node();
        match node.tag() {
            NbtTagType::Compound => node.payload as usize,
            NbtTagType::List if node.holds_nodes() => node.payload as usize,
            NbtTagType::List
            | NbtTagType::String
            | NbtTagType::ByteArray
            | NbtTagType::IntArray
            | NbtTagType::LongArray => node.extent as usize,
            _ => 0,
        }
    }

    pub fn is_empty(self) -> bool {
        self.len() == 0
    }

    /// The compound member named `name`. A name that occurs twice resolves to
    /// its last occurrence, as inserting into a map would.
    pub fn get(self, name: &str) -> Option<Self> {
        if self.tag_type() != NbtTagType::Compound {
            return None;
        }
        let name = name.as_bytes();
        self.members()
            .filter(|member| member.name_bytes() == name)
            .last()
    }

    /// The packed elements of an array or a list of fixed-size numbers.
    pub fn numbers(self) -> Option<NbtNumbers<'s>> {
        let node = self.node();
        let (element, width) = match node.tag() {
            NbtTagType::ByteArray => (NbtTagType::Byte, 1),
            NbtTagType::IntArray => (NbtTagType::Int, 4),
            NbtTagType::LongArray => (NbtTagType::Long, 8),
            NbtTagType::List => {
                let element = node.element();
                (element, packed_width(element)?)
            }
            _ => return None,
        };
        Some(NbtNumbers {
            element,
            bytes: self.bytes(node.payload, node.extent as usize * width),
        })
    }

    /// A string's bytes, which may not be UTF-8.
    pub fn string_bytes(self) -> Option<&'s [u8]> {
        let node = self.node();
        (node.tag() == NbtTagType::String).then(|| self.bytes(node.payload, node.extent as usize))
    }

    /// A string that is valid UTF-8.
    pub fn as_str(self) -> Option<&'s str> {
        std::str::from_utf8(self.string_bytes()?).ok()
    }

    fn scalar<const N: usize>(self) -> [u8; N] {
        self.bytes(self.node().payload, N).try_into().unwrap()
    }

    /// Integer tags widened to `i64`.
    pub fn as_i64(self) -> Option<i64> {
        Some(match self.tag_type() {
            NbtTagType::Byte => i64::from(self.scalar::<1>()[0] as i8),
            NbtTagType::Short => i64::from(i16::from_le_bytes(self.scalar())),
            NbtTagType::Int => i64::from(i32::from_le_bytes(self.scalar())),
            NbtTagType::Long => i64::from_le_bytes(self.scalar()),
            _ => return None,
        })
    }

    /// [`NbtTag::as_i32_coerced`] without building the tag.
    pub fn as_i32_coerced(self) -> Option<i32> {
        i32::try_from(self.as_i64()?).ok()
    }

    /// [`NbtTag::as_f32_coerced`] without building the tag.
    pub fn as_f32_coerced(self) -> Option<f32> {
        Some(match self.tag_type() {
            NbtTagType::Float => f32::from_le_bytes(self.scalar()),
            NbtTagType::Double => f64::from_le_bytes(self.scalar()) as f32,
            NbtTagType::Byte | NbtTagType::Short => self.as_i64()? as f32,
            NbtTagType::Int => i32::from_le_bytes(self.scalar()) as f32,
            NbtTagType::Long => i64::from_le_bytes(self.scalar()) as f32,
            _ => return None,
        })
    }

    /// The owned tag the tree reader built for this node.
    pub fn to_tag(self) -> NbtTag {
        self.to_tag_replacing(u32::MAX, &|| NbtTag::Byte(0))
    }

    /// The owned compound of a compound node.
    pub fn to_compound(self) -> Option<NbtCompound> {
        match self.to_tag() {
            NbtTag::Compound(compound) => Some(compound),
            _ => None,
        }
    }

    /// [`Self::to_compound`] with `skip` (a descendant) built by
    /// `placeholder` instead of converted, for callers that read it in place.
    pub fn to_compound_without(self, skip: Self, placeholder: NbtTag) -> Option<NbtCompound> {
        debug_assert!(std::ptr::eq(self.doc, skip.doc));
        match self.to_tag_replacing(skip.id, &|| placeholder.clone()) {
            NbtTag::Compound(compound) => Some(compound),
            _ => None,
        }
    }

    fn to_tag_replacing(self, skip: u32, placeholder: &dyn Fn() -> NbtTag) -> NbtTag {
        if self.id == skip {
            return placeholder();
        }
        let node = self.node();
        match node.tag() {
            NbtTagType::Byte => NbtTag::Byte(self.scalar::<1>()[0] as i8),
            NbtTagType::Short => NbtTag::Short(i16::from_le_bytes(self.scalar())),
            NbtTagType::Int => NbtTag::Int(i32::from_le_bytes(self.scalar())),
            NbtTagType::Long => NbtTag::Long(i64::from_le_bytes(self.scalar())),
            NbtTagType::Float => NbtTag::Float(f32::from_le_bytes(self.scalar())),
            NbtTagType::Double => NbtTag::Double(f64::from_le_bytes(self.scalar())),
            NbtTagType::ByteArray => NbtTag::ByteArray(
                self.bytes(node.payload, node.extent as usize)
                    .iter()
                    .map(|&byte| byte as i8)
                    .collect(),
            ),
            NbtTagType::String => {
                let bytes = self.bytes(node.payload, node.extent as usize);
                match std::str::from_utf8(bytes) {
                    Ok(text) => NbtTag::String(text.to_owned()),
                    Err(_) => NbtTag::RawString(bytes.to_vec()),
                }
            }
            NbtTagType::IntArray => NbtTag::IntArray(
                self.bytes(node.payload, node.extent as usize * 4)
                    .as_chunks::<4>()
                    .0
                    .iter()
                    .map(|bytes| i32::from_le_bytes(*bytes))
                    .collect(),
            ),
            NbtTagType::LongArray => NbtTag::LongArray(
                self.bytes(node.payload, node.extent as usize * 8)
                    .as_chunks::<8>()
                    .0
                    .iter()
                    .map(|bytes| i64::from_le_bytes(*bytes))
                    .collect(),
            ),
            NbtTagType::List => {
                let element_type = node.element();
                let values = match self.numbers() {
                    Some(numbers) => numbers.tags().collect(),
                    None => self
                        .members()
                        .map(|member| member.to_tag_replacing(skip, placeholder))
                        .collect(),
                };
                NbtTag::List(NbtList {
                    element_type,
                    values,
                })
            }
            NbtTagType::Compound => {
                let mut compound = NbtCompound::with_capacity_and_hasher(
                    node.payload as usize,
                    Default::default(),
                );
                for member in self.members() {
                    compound.insert(
                        member.name().to_owned(),
                        member.to_tag_replacing(skip, placeholder),
                    );
                }
                NbtTag::Compound(compound)
            }
            NbtTagType::End => unreachable!("End is never stored"),
        }
    }
}
