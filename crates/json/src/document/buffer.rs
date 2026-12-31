//! Raw transfer of a [`JsonDocument`] to JavaScript.
//!
//! The buffer is the document's own arena plus a small header, so encoding is
//! a few `memcpy`s and a JavaScript reader can walk it lazily, decoding only
//! the values it touches (see `@salplabs/protocol`'s `openJsonBuffer`).
//!
//! Offsets are UTF-16 code units, the unit JavaScript strings index by, so a
//! reader slices the source string directly and never decodes UTF-8 per
//! value. For ASCII sources (most Bedrock files) they equal byte offsets and
//! the arena is copied as is; otherwise one pass converts them.
//!
//! Layout, all integers little-endian `u32`, sections 4-byte aligned:
//!
//! | Offset | Content |
//! |--------|---------|
//! | 0 | magic `SJD2` |
//! | 4 | flags: [`SOURCE_ASCII`], [`SOURCE_INCLUDED`] |
//! | 8 | node count |
//! | 12 | escape count |
//! | 16 | source byte length |
//! | 20 | decoded-string byte length |
//! | 24 | distinct key count |
//! | 28 | nodes: `start, end, data, info` per node (16 bytes) |
//! | … | escapes: `start, end` into the decoded strings' text (8 bytes each) |
//! | … | keys: the first node with each distinct key name (4 bytes each) |
//! | … | source UTF-8 bytes when included, zero-padded to 4 |
//! | … | decoded strings UTF-8 bytes |
//!
//! `info` packs the kind (bits 0–3, [`JsonKind`](super::JsonKind) values),
//! flags (bits 4–7: escaped 1, float 2, incomplete 4, shadowed 8) and a
//! container's child count (bits 8–31). A key node's bits 8–31 hold its
//! distinct-key id instead, so a reader decodes each name once and shares one
//! string between every object using it. A container's `data` is the index
//! just past its subtree; an escaped string's `data` indexes the escapes. On
//! a number, flag 1 marks a short integer whose `data` is its `i32` value.
//! Object children alternate key and value nodes.

use std::hash::{BuildHasher, RandomState};

use super::{same_bytes, JsonDocument, JsonKind, Node, ESCAPED, INCOMPLETE};

pub const MAGIC: [u8; 4] = *b"SJD2";
/// Every source byte is ASCII; offsets were copied, not converted.
pub const SOURCE_ASCII: u32 = 1;
/// The source bytes are in the buffer. Callers that already hold the
/// source text (it is what they asked to parse) leave it out.
pub const SOURCE_INCLUDED: u32 = 2;
pub const HEADER_LEN: usize = 28;

impl JsonDocument {
    /// Encode the document for a JavaScript reader. See the module docs for
    /// the layout. Without the source, the reader needs the source string.
    pub fn to_buffer(&self, include_source: bool) -> Vec<u8> {
        assert!(
            !self.projected,
            "a projected document has no JSON source to address"
        );
        let source = self.source.as_bytes();
        let source_len = if include_source { source.len() } else { 0 };
        let padded = source_len.next_multiple_of(4);
        let mut names = Names::default();
        let mut out = Vec::with_capacity(
            HEADER_LEN
                + self.nodes.len() * 16
                + self.escapes.len() * 8
                + padded
                + self.strings.len(),
        );
        let mut flags = 0;
        if source.is_ascii() {
            flags |= SOURCE_ASCII;
        }
        if include_source {
            flags |= SOURCE_INCLUDED;
        }
        out.extend_from_slice(&MAGIC);
        for word in [
            flags,
            self.nodes.len() as u32,
            self.escapes.len() as u32,
            source.len() as u32,
            self.strings.len() as u32,
            0, // distinct key count, patched below
        ] {
            out.extend_from_slice(&word.to_le_bytes());
        }
        let offsets = Utf16Offsets::new(&self.source);
        for (index, node) in self.nodes.iter().enumerate() {
            let (start, end) = match &offsets {
                Some(map) => (map.at(node.start), map.at(node.end)),
                None => (node.start, node.end),
            };
            let mut info = node.info;
            if node.kind() == JsonKind::Key {
                info |= names.id(self, index as u32, *node) << 8;
            }
            let mut record = [0; 16];
            for (bytes, word) in record
                .as_chunks_mut()
                .0
                .iter_mut()
                .zip([start, end, node.data, info])
            {
                *bytes = word.to_le_bytes();
            }
            out.extend_from_slice(&record);
        }
        let keys = names.first;
        out[24..28].copy_from_slice(&(keys.len() as u32).to_le_bytes());
        let strings = Utf16Offsets::new(&self.strings);
        for span in &self.escapes {
            let (start, end) = match &strings {
                Some(map) => (map.at(span.start), map.at(span.end)),
                None => (span.start, span.end),
            };
            out.extend_from_slice(&start.to_le_bytes());
            out.extend_from_slice(&end.to_le_bytes());
        }
        for node in keys {
            out.extend_from_slice(&node.to_le_bytes());
        }
        if include_source {
            out.extend_from_slice(source);
            out.resize(out.len() + padded - source_len, 0);
        }
        out.extend_from_slice(self.strings.as_bytes());
        out
    }
}

/// The distinct names so far, found through a table of their hashes.
struct Names {
    /// Random, so that no document can be written to make its names collide.
    seed: u64,
    /// At least half of them are free. A power of two.
    slots: Vec<NameSlot>,
    /// The first node with each name.
    first: Vec<u32>,
}

/// A name with where its text is, so finding it again takes no other lookup.
#[derive(Clone, Copy, Default)]
struct NameSlot {
    hash: u32,
    /// Of the quoted name in the source; [`ELSEWHERE`] if it has escapes or no
    /// closing quote.
    start: u32,
    len: u32,
    /// The name's id plus one; 0 in a free slot.
    id: u32,
}

const ELSEWHERE: u32 = u32::MAX;
const FIRST_SLOTS: usize = 64;

impl Default for Names {
    fn default() -> Self {
        Self {
            seed: RandomState::new().hash_one(0),
            slots: vec![NameSlot::default(); FIRST_SLOTS],
            first: Vec::new(),
        }
    }
}

impl Names {
    /// The id of the name of `key`, which is node `index`.
    #[inline(always)]
    fn id(&mut self, document: &JsonDocument, index: u32, key: Node) -> u32 {
        let text = document.text_of(key).as_bytes();
        let hash = hash_name(text, self.seed) as u32;
        let plain = !key.has(ESCAPED | INCOMPLETE);
        let start = if plain { key.start } else { ELSEWHERE };
        let len = text.len() as u32;
        let mask = self.slots.len() - 1;
        let mut slot = hash as usize & mask;
        loop {
            let known = self.slots[slot];
            if known.id == 0 {
                break;
            }
            if known.hash == hash && known.len == len {
                let same = if plain && known.start != ELSEWHERE {
                    let source = document.source.as_bytes();
                    same_bytes(
                        source,
                        known.start as usize + 1,
                        source,
                        start as usize + 1,
                        text.len(),
                    )
                } else {
                    let first = self.first[known.id as usize - 1];
                    document.text_of(document.nodes[first as usize]).as_bytes() == text
                };
                if same {
                    return known.id - 1;
                }
            }
            slot = (slot + 1) & mask;
        }
        self.first.push(index);
        let id = self.first.len() as u32;
        self.slots[slot] = NameSlot {
            hash,
            start,
            len,
            id,
        };
        if self.first.len() * 2 > mask {
            self.grow();
        }
        id - 1
    }

    #[cold]
    fn grow(&mut self) {
        // Documents either repeat a few names or have thousands of them, so the
        // first step is a big one.
        let factor = if self.slots.len() == FIRST_SLOTS {
            16
        } else {
            4
        };
        let size = self.slots.len() * factor;
        let old = std::mem::replace(&mut self.slots, vec![NameSlot::default(); size]);
        for name in old {
            if name.id != 0 {
                let mut slot = name.hash as usize & (size - 1);
                while self.slots[slot].id != 0 {
                    slot = (slot + 1) & (size - 1);
                }
                self.slots[slot] = name;
            }
        }
    }
}

/// A hash of every byte of a name. Every bit of it is well mixed.
#[inline]
fn hash_name(name: &[u8], seed: u64) -> u64 {
    let word = |at: usize| u64::from_le_bytes(name[at..at + 8].try_into().expect("8 bytes"));
    let len = name.len();
    // The product's halves together depend on every bit of both factors.
    let mix = |a: u64, b: u64| {
        let product = u128::from(a) * u128::from(b);
        product as u64 ^ (product >> 64) as u64
    };
    let mut hash = seed ^ len as u64;
    // Two possibly overlapping words cover what is left at the end.
    let (head, tail) = if len >= 8 {
        let mut at = 0;
        while at + 16 < len {
            hash = mix(word(at) ^ MULTIPLIERS[0], word(at + 8) ^ hash);
            at += 16;
        }
        (word(at.min(len - 8)), word(len - 8))
    } else if len >= 4 {
        let half = |at: usize| u32::from_le_bytes(name[at..at + 4].try_into().expect("4 bytes"));
        (half(0).into(), half(len - 4).into())
    } else {
        let byte = |at: usize| name.get(at).copied().map_or(0, u64::from);
        (byte(0) | byte(1) << 8 | byte(2) << 16, 0)
    };
    mix(
        mix(head ^ MULTIPLIERS[0], tail ^ hash) ^ MULTIPLIERS[1],
        seed,
    )
}

/// Arbitrary odd numbers with as many ones as zeros.
const MULTIPLIERS: [u64; 2] = [0xa076_1d64_78bd_642f, 0xe703_7ed1_a0b4_28db];

/// Converts byte offsets of a text to UTF-16 offsets by counting the bytes in
/// front that do not take exactly one unit.
struct Utf16Offsets(Vec<TextBlock>);

/// 64 bytes of a text, one bit per byte in the masks.
struct TextBlock {
    /// UTF-16 units in front of the block.
    before: u32,
    /// Bytes that continue a character.
    inner: u64,
    /// First bytes of characters that take two units.
    wide: u64,
}

impl Utf16Offsets {
    /// `None` when both offsets agree because the text is ASCII.
    fn new(text: &str) -> Option<Self> {
        if text.is_ascii() {
            return None;
        }
        // One block more than the text fills, for the offset of its end.
        let mut blocks = Vec::with_capacity(text.len() / 64 + 1);
        let mut before = 0;
        for start in (0..=text.len()).step_by(64) {
            let bytes = &text.as_bytes()[start..text.len().min(start + 64)];
            let (mut inner, mut wide) = (0, 0);
            for (index, chunk) in bytes.chunks(8).enumerate() {
                let mut word = [0; 8];
                word[..chunk.len()].copy_from_slice(chunk);
                let word = u64::from_le_bytes(word);
                // `10xxxxxx` continues a character, `11110xxx` starts one of
                // four bytes. Bits from the byte below stay out of the high bit.
                inner |= high_bits(word & !(word << 1)) << (index * 8);
                wide |= high_bits(word & word << 1 & word << 2 & word << 3) << (index * 8);
            }
            blocks.push(TextBlock {
                before,
                inner,
                wide,
            });
            before += 64 - inner.count_ones() + wide.count_ones();
        }
        Some(Self(blocks))
    }

    /// `offset` is where a character starts or the text ends.
    #[inline]
    fn at(&self, offset: u32) -> u32 {
        let block = &self.0[offset as usize / 64];
        let bits = offset % 64;
        debug_assert!(block.inner >> bits & 1 == 0, "offset in a character");
        let below = (1u64 << bits) - 1;
        block.before + bits - (block.inner & below).count_ones() + (block.wide & below).count_ones()
    }
}

/// The highest bit of each byte, the first byte's lowest.
#[inline]
fn high_bits(word: u64) -> u64 {
    ((word >> 7 & 0x0101_0101_0101_0101).wrapping_mul(0x0102_0408_1020_4080)) >> 56
}

/// Reader fixture sources, and whether each buffer carries its source bytes.
const FIXTURES: [(&str, bool); 3] = [
    ("ascii.jsonc", false),
    ("unicode.json", true),
    ("bom-proto.json", true),
];

/// The reader fixtures as a TypeScript module: each source, its buffer and the
/// value the Rust document materializes. `buffer.rs` checks it is current.
#[doc(hidden)]
pub fn javascript_reader_fixtures(dir: &std::path::Path) -> String {
    let mut out = String::from(
        "// Generated by `cargo run -p salp_json --example json_buffer_fixtures`; do not edit.\n\
         export const jsonBufferFixtures: Record<string, { source: string; bytes: Uint8Array; expected: unknown }> = {\n",
    );
    for (name, include_source) in FIXTURES {
        let source = std::fs::read_to_string(dir.join(name)).expect("fixture source");
        let document = JsonDocument::parse(source.as_str());
        let bytes = document.to_buffer(include_source);
        let bytes = bytes
            .iter()
            .map(u8::to_string)
            .collect::<Vec<_>>()
            .join(", ");
        out.push_str(&format!(
            "  {name}: {{\n    source: {source},\n    bytes: new Uint8Array([{bytes}]),\n    expected: {expected},\n  }},\n",
            name = serde_json::to_string(name).unwrap(),
            source = serde_json::to_string(&source).unwrap(),
            expected = serde_json::to_string(&document.root_value()).unwrap(),
        ));
    }
    out.push_str("}\n");
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn word(bytes: &[u8], at: usize) -> u32 {
        u32::from_le_bytes(bytes[at..at + 4].try_into().unwrap())
    }

    /// The JavaScript reader's fixtures are this encoder's output; regenerate
    /// with `cargo run -p salp_json --example json_buffer_fixtures`.
    #[test]
    fn javascript_reader_fixtures_are_current() {
        let fixtures = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../../packages/protocol/src/fixtures");
        let current = std::fs::read_to_string(fixtures.join("jsonBufferFixtures.ts")).unwrap();
        assert!(
            current == javascript_reader_fixtures(&fixtures),
            "jsonBufferFixtures.ts is stale; regenerate the fixtures"
        );
    }

    #[test]
    fn buffer_holds_header_arena_and_optional_source() {
        let document = JsonDocument::parse(r#"{"k\n":"v","n":[1]}"#);
        let with = document.to_buffer(true);
        let without = document.to_buffer(false);
        assert_eq!(&with[..4], b"SJD2");
        assert_eq!(word(&with, 4), SOURCE_ASCII | SOURCE_INCLUDED);
        assert_eq!(word(&without, 4), SOURCE_ASCII);
        let nodes = word(&with, 8) as usize;
        assert_eq!(nodes, document.node_count());
        assert_eq!(word(&with, 12), 1, "one escaped key");
        assert_eq!(word(&with, 16) as usize, document.source().len());
        // One escape (8 bytes) and two distinct keys (4 bytes each).
        assert_eq!(word(&with, 24), 2);
        let source_at = HEADER_LEN + nodes * 16 + 8 + 2 * 4;
        assert_eq!(
            &with[source_at..source_at + document.source().len()],
            document.source().as_bytes()
        );
        assert_eq!(&with[with.len() - 2..], b"k\n");
        assert_eq!(
            with.len() - without.len(),
            document.source().len().next_multiple_of(4)
        );
        // Offsets are UTF-16 units: `😀` is two, `雪` one.
        let unicode = JsonDocument::parse(r#"["😀","雪"]"#).to_buffer(false);
        assert_eq!(word(&unicode, 4), 0);
        let node = |index: usize| {
            (
                word(&unicode, 28 + index * 16),
                word(&unicode, 32 + index * 16),
            )
        };
        assert_eq!(node(1), (1, 5));
        assert_eq!(node(2), (6, 9));
    }

    #[test]
    fn utf16_offsets_match_the_text() {
        // Characters of one to four bytes at every position of a block.
        for shift in 0..70 {
            let text = format!("{}é雪😀a{}é😀", "x".repeat(shift), "雪".repeat(40));
            let map = Utf16Offsets::new(&text).unwrap();
            for (at, _) in text.char_indices().chain([(text.len(), ' ')]) {
                let expected = text[..at].encode_utf16().count() as u32;
                assert_eq!(map.at(at as u32), expected, "{shift} {at}");
            }
        }
        assert!(Utf16Offsets::new("ascii").is_none());
    }

    #[test]
    fn names_share_ids_however_they_are_written() {
        // Enough names to grow the table, each three times: plain, escaped and
        // in an unclosed string at the end.
        let mut source = String::from("[");
        for round in 0..2 {
            for name in 0..3000 {
                let first = if round == 0 { "n" } else { "\\u006e" };
                source.push_str(&format!("{{\"{first}ame_that_is_long_{name}\":{name}}},"));
            }
        }
        source.push_str("{\"name_that_is_long_7");
        let document = JsonDocument::parse(source.as_str());
        let buffer = document.to_buffer(false);
        assert_eq!(word(&buffer, 24), 3000);
        let ids: Vec<u32> = (0..document.node_count())
            .map(|node| word(&buffer, HEADER_LEN + node * 16 + 12))
            .filter(|info| info & 0xF == JsonKind::Key as u32)
            .map(|info| info >> 8)
            .collect();
        let expected: Vec<u32> = (0..3000).chain(0..3000).chain([7]).collect();
        assert_eq!(ids, expected);
    }

    #[test]
    fn similar_names_get_different_slots() {
        // Names that differ in few bytes, at each place a word can start or end.
        for len in 4..40 {
            for at in 0..=len - 4 {
                let mut slots = std::collections::HashSet::new();
                for name in 0..1000 {
                    let mut text = "x".repeat(len);
                    text.replace_range(at..at + 4, &format!("{name:04}"));
                    slots.insert(hash_name(text.as_bytes(), 0x9e37_79b9_7f4a_7c15) & 0xFFFF);
                }
                // A random function leaves about 992 of 65536.
                assert!(slots.len() > 960, "{len} {at}: {}", slots.len());
            }
        }
    }
}
