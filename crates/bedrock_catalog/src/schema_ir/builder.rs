//! Writing chunks: values and nodes in, hash-consed tables out.

use super::{
    index, inline_int, keywords, link, tag, word, Chunk, NodeId, NumberKind, Schema, Sections, Tag,
    Word, FLAG_BITS, FORMAT_BOUND, HAS_DYNAMIC, MAGIC, MAX_INDEX, MAX_LINKS, OBJECT, SORTED,
    SORTED_ITEMS, SORTED_MEMBERS,
};
use serde_json::{Number, Value};
use std::{collections::HashMap, sync::Arc};

/// Keywords whose value is a map of subschemas.
pub(crate) const SCHEMA_MAPS: [&str; 6] = [
    "properties",
    "patternProperties",
    "definitions",
    "$defs",
    "dependentSchemas",
    "dependencies",
];
/// Keywords whose value is a subschema or an array of them.
pub(crate) const SCHEMA_KEYWORDS: [&str; 12] = [
    "allOf",
    "anyOf",
    "oneOf",
    "if",
    "then",
    "else",
    "not",
    "items",
    "additionalItems",
    "additionalProperties",
    "contains",
    "propertyNames",
];

/// Builds one chunk. Equal strings, numbers and aggregates are stored once;
/// nodes of linked chunks are referenced in place.
pub(crate) struct Builder {
    links: Vec<Arc<Chunk>>,
    string_bytes: Vec<u8>,
    string_offsets: Vec<u32>,
    string_ids: HashMap<Box<str>, u32>,
    numbers: Vec<u64>,
    number_kinds: Vec<u8>,
    number_ids: HashMap<(u8, u64), u32>,
    words: Vec<u32>,
    aggregates: HashMap<Box<[u32]>, u32>,
    /// Nodes of other chunks already written here, by identity.
    imported: HashMap<NodeId, Word>,
}

impl Builder {
    /// A builder whose words may link to `links`, in link order.
    pub(crate) fn new(links: Vec<Arc<Chunk>>) -> Self {
        assert!(links.len() <= MAX_LINKS, "a chunk links to at most three");
        Self {
            links,
            string_bytes: Vec::new(),
            string_offsets: vec![0],
            string_ids: HashMap::new(),
            numbers: Vec::new(),
            number_kinds: Vec::new(),
            number_ids: HashMap::new(),
            words: Vec::new(),
            aggregates: HashMap::new(),
            imported: HashMap::new(),
        }
    }

    /// Record that node `id` of another chunk is `word` here, so imports
    /// reference it instead of copying it.
    #[cfg(any(test, feature = "compile"))]
    #[inline]
    pub(crate) fn know(&mut self, id: NodeId, word: Word) {
        self.imported.insert(id, word);
    }

    pub(crate) fn string(&mut self, text: &str) -> Word {
        if let Some(&id) = self.string_ids.get(text) {
            return word(Tag::String, 0, id as usize);
        }
        let id = self.string_offsets.len() as u32 - 1;
        assert!(id < MAX_INDEX, "too many strings for one chunk");
        self.string_bytes.extend_from_slice(text.as_bytes());
        self.string_offsets.push(self.string_bytes.len() as u32);
        self.string_ids.insert(text.into(), id);
        word(Tag::String, 0, id as usize)
    }

    /// An object key: its keyword word when it names one, else a string.
    pub(crate) fn key(&mut self, text: &str) -> Word {
        match keywords::keyword_id(text) {
            Some(id) => keywords::keyword_word(id),
            None => self.string(text),
        }
    }

    pub(crate) fn number(&mut self, number: &Number) -> Word {
        let (kind, bits) = if let Some(value) = number.as_u64() {
            if let Some(word) = inline_int(value) {
                return word;
            }
            (NumberKind::Unsigned, value)
        } else if let Some(value) = number.as_i64() {
            (NumberKind::Signed, value as u64)
        } else {
            (
                NumberKind::Float,
                number.as_f64().unwrap_or_default().to_bits(),
            )
        };
        let key = (kind as u8, bits);
        let id = *self.number_ids.entry(key).or_insert_with(|| {
            self.numbers.push(bits);
            self.number_kinds.push(kind as u8);
            self.numbers.len() as u32 - 1
        });
        word(Tag::Number, 0, id as usize)
    }

    /// `value` as plain data: no object is marked dynamic.
    pub(crate) fn value(&mut self, value: &Value) -> Word {
        match value {
            Value::Null => super::NULL,
            Value::Bool(false) => super::FALSE,
            Value::Bool(true) => super::TRUE,
            Value::Number(number) => self.number(number),
            Value::String(text) => self.string(text),
            Value::Array(items) => {
                let items = items.iter().map(|item| self.value(item)).collect();
                self.array(items)
            }
            Value::Object(map) => {
                let members = map
                    .iter()
                    .map(|(key, value)| (self.key(key), self.value(value)))
                    .collect();
                self.object(members, false)
            }
        }
    }

    /// `value` as a schema: objects in schema positions for which `dynamic`
    /// holds are marked [`Tag::Dynamic`], the positions projection visits.
    #[cfg(any(test, feature = "compile"))]
    #[inline]
    pub(crate) fn schema(
        &mut self,
        value: &Value,
        dynamic: &dyn Fn(&serde_json::Map<String, Value>) -> bool,
    ) -> Word {
        match value {
            Value::Array(items) => {
                let items = items
                    .iter()
                    .map(|item| self.schema(item, dynamic))
                    .collect();
                self.array(items)
            }
            Value::Object(map) => {
                let members = map
                    .iter()
                    .map(|(key, value)| {
                        let child = if SCHEMA_MAPS.contains(&key.as_str()) {
                            match value {
                                Value::Object(children) => {
                                    let members = children
                                        .iter()
                                        .map(|(name, child)| {
                                            (self.key(name), self.schema(child, dynamic))
                                        })
                                        .collect();
                                    self.object(members, false)
                                }
                                _ => self.value(value),
                            }
                        } else if SCHEMA_KEYWORDS.contains(&key.as_str()) {
                            self.schema(value, dynamic)
                        } else {
                            self.value(value)
                        };
                        (self.key(key), child)
                    })
                    .collect();
                self.object(members, dynamic(map))
            }
            _ => self.value(value),
        }
    }

    pub(crate) fn array(&mut self, items: Vec<Word>) -> Word {
        let len = items.len();
        let has_dynamic = items.iter().any(|&item| self.has_dynamic(item));
        let sorted = len >= SORTED_ITEMS
            && items
                .iter()
                .all(|&item| matches!(tag(item), Tag::String | Tag::Keyword));
        let mut flags = if has_dynamic { HAS_DYNAMIC } else { 0 };
        let mut entries = Vec::with_capacity(1 + len * if sorted { 2 } else { 1 });
        entries.push(0);
        entries.extend_from_slice(&items);
        if sorted {
            let mut order: Vec<u32> = (0..len as u32).collect();
            order.sort_by(|&a, &b| {
                self.text(items[a as usize])
                    .cmp(self.text(items[b as usize]))
                    .then(a.cmp(&b))
            });
            entries.extend(order);
            flags |= SORTED;
        }
        entries[0] = header(len, flags);
        word(Tag::Array, 0, self.aggregate(entries))
    }

    /// An object of `(key, value)` members in authored order; keys must be
    /// distinct string words. A key naming a keyword is stored as its
    /// keyword word.
    pub(crate) fn object(&mut self, mut members: Vec<(Word, Word)>, dynamic: bool) -> Word {
        for (key, _) in &mut members {
            if tag(*key) == Tag::String {
                if let Some(id) = keywords::keyword_id(self.text(*key)) {
                    *key = keywords::keyword_word(id);
                }
            }
        }
        let len = members.len();
        let has_dynamic = dynamic || members.iter().any(|&(_, value)| self.has_dynamic(value));
        let sorted = len > SORTED_MEMBERS;
        let format_bound = members.iter().any(|&(key, value)| {
            self.text(key) == "x-salp-requires" && self.has_member(value, "formatVersion")
        });
        let mut flags = OBJECT
            | if has_dynamic { HAS_DYNAMIC } else { 0 }
            | if format_bound { FORMAT_BOUND } else { 0 };
        let mut entries = Vec::with_capacity(1 + len * if sorted { 3 } else { 2 });
        entries.push(0);
        for &(key, value) in &members {
            debug_assert!(matches!(tag(key), Tag::String | Tag::Keyword));
            entries.push(key);
            entries.push(value);
        }
        if sorted {
            let mut order: Vec<u32> = (0..len as u32).collect();
            order.sort_by(|&a, &b| {
                self.text(members[a as usize].0)
                    .cmp(self.text(members[b as usize].0))
            });
            entries.extend(order);
            flags |= SORTED;
        }
        entries[0] = header(len, flags);
        let tag = if dynamic { Tag::Dynamic } else { Tag::Object };
        word(tag, 0, self.aggregate(entries))
    }

    fn aggregate(&mut self, entries: Vec<u32>) -> usize {
        if let Some(&at) = self.aggregates.get(entries.as_slice()) {
            return at as usize;
        }
        let at = self.words.len();
        assert!(
            ((at + entries.len()) as u64) < MAX_INDEX as u64,
            "too many nodes for one chunk"
        );
        self.words.extend_from_slice(&entries);
        self.aggregates.insert(entries.into(), at as u32);
        at
    }

    /// Nodes of other chunks imported so far, by identity, and their words.
    #[cfg(any(test, feature = "compile"))]
    #[inline]
    pub(crate) fn imported_words(&self) -> impl Iterator<Item = (NodeId, Word)> + '_ {
        self.imported.iter().map(|(&id, &word)| (id, word))
    }

    /// The text of a string word written here or in a linked chunk.
    fn text(&self, word: Word) -> &str {
        if tag(word) == Tag::Keyword {
            return keywords::keyword_text(index(word)).unwrap_or_default();
        }
        match link(word) {
            0 => {
                let at = index(word);
                let (start, end) = (self.string_offsets[at], self.string_offsets[at + 1]);
                std::str::from_utf8(&self.string_bytes[start as usize..end as usize])
                    .expect("strings are UTF-8")
            }
            link => self.links[link - 1]
                .node(super::word(Tag::String, 0, index(word)))
                .as_str()
                .unwrap_or_default(),
        }
    }

    /// Whether `word` is an object with a member `name`.
    fn has_member(&self, word: Word, name: &str) -> bool {
        if !matches!(tag(word), Tag::Object | Tag::Dynamic) {
            return false;
        }
        match link(word) {
            0 => {
                let at = index(word);
                let len = (self.words[at] >> FLAG_BITS) as usize;
                (0..len).any(|member| self.text(self.words[at + 1 + 2 * member]) == name)
            }
            link => self.links[link - 1]
                .node(super::word(tag(word), 0, index(word)))
                .get(name)
                .is_some(),
        }
    }

    fn has_dynamic(&self, word: Word) -> bool {
        match tag(word) {
            Tag::Dynamic => true,
            Tag::Array | Tag::Object => match link(word) {
                0 => self.words[index(word)] & HAS_DYNAMIC != 0,
                link => self.links[link - 1]
                    .node(super::word(tag(word), 0, index(word)))
                    .has_dynamic(),
            },
            _ => false,
        }
    }

    /// The word that links to `node`, if it lives in a linked chunk.
    pub(crate) fn link_to(&self, node: Schema<'_>) -> Option<Word> {
        let (chunk, at) = node.resolve();
        let position = self
            .links
            .iter()
            .position(|link| std::ptr::eq(&**link, chunk))?;
        Some(word(node.tag(), position + 1, at))
    }

    /// `node` as a word of this chunk: a link where `node` lives in a linked
    /// chunk, else a copy.
    pub(crate) fn import(&mut self, node: Schema<'_>) -> Word {
        let tag = node.tag();
        if matches!(tag, Tag::Const | Tag::Int | Tag::Keyword) {
            return node.word();
        }
        if let Some(linked) = self.link_to(node) {
            return linked;
        }
        let id = node.id();
        if let Some(&known) = self.imported.get(&id) {
            return known;
        }
        let word = match tag {
            Tag::String => self.string(node.as_str().unwrap_or_default()),
            Tag::Number => self.number(&node.as_number().expect("number")),
            Tag::Array => {
                let items = node
                    .as_array()
                    .expect("array")
                    .iter()
                    .map(|item| self.import(item))
                    .collect();
                self.array(items)
            }
            Tag::Object | Tag::Dynamic => {
                let object = node.as_object().expect("object");
                let members = (0..object.len())
                    .map(|member| {
                        let key = self.import(object.key_node(member));
                        let (_, value) = object.member(member).expect("in range");
                        (key, self.import(value))
                    })
                    .collect();
                self.object(members, tag == Tag::Dynamic)
            }
            Tag::Const | Tag::Int | Tag::Keyword => unreachable!("inline words return above"),
        };
        self.imported.insert(id, word);
        word
    }

    /// The chunk's bytes, as [`Chunk::decode`] reads them.
    pub(crate) fn into_bytes(self) -> Vec<u8> {
        let mut lengths = Vec::with_capacity(self.string_offsets.len());
        for pair in self.string_offsets.windows(2) {
            let mut length = pair[1] - pair[0];
            loop {
                let byte = (length & 0x7f) as u8;
                length >>= 7;
                if length == 0 {
                    lengths.push(byte);
                    break;
                }
                lengths.push(byte | 0x80);
            }
        }
        let sections = Sections::layout(
            self.string_offsets.len() as u32 - 1,
            lengths.len() as u32,
            self.string_bytes.len() as u32,
            self.numbers.len() as u32,
            self.words.len() as u32,
        );
        let mut bytes = Vec::with_capacity(sections.words as usize + self.words.len() * 4);
        bytes.extend_from_slice(MAGIC);
        for count in [
            sections.string_count,
            sections.lengths_len,
            sections.string_bytes_len,
            sections.number_count,
            sections.word_count,
        ] {
            bytes.extend_from_slice(&count.to_le_bytes());
        }
        bytes.extend_from_slice(&lengths);
        bytes.extend_from_slice(&self.string_bytes);
        bytes.resize(sections.numbers as usize, 0);
        for number in &self.numbers {
            bytes.extend_from_slice(&number.to_le_bytes());
        }
        bytes.extend_from_slice(&self.number_kinds);
        bytes.resize(sections.words as usize, 0);
        for word in &self.words {
            bytes.extend_from_slice(&word.to_le_bytes());
        }
        bytes
    }

    /// The chunk itself, linked to the builder's links. Builders write
    /// valid chunks, so release builds only load it; debug builds decode it
    /// in full, checking words that link to loaded chunks by bounds.
    pub(crate) fn finish(self) -> Chunk {
        let links = self.links.clone();
        let bytes = super::Bytes::Owned(self.into_bytes().into());
        if cfg!(debug_assertions) {
            Chunk::decode(bytes, links)
        } else {
            Chunk::load(bytes, links)
        }
        .expect("builders write valid chunks")
    }
}

fn header(len: usize, flags: u32) -> u32 {
    assert!(
        (len as u64) < (1u64 << (32 - FLAG_BITS)),
        "an aggregate is too large"
    );
    (len as u32) << FLAG_BITS | flags
}
