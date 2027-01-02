//! Share property records across chunks and encode menu tables.

use super::*;
use crate::schema_ir::menus::{Columns, Group, GroupKind, Part, RecordWords};
use crate::schema_ir::NULL;
use std::hash::Hash;

/// A record to write. Equal records are stored once.
#[derive(Clone, PartialEq, Eq, Hash)]
struct Row {
    words: RecordWords,
    /// The snippet, and the first value if the snippet doesn't insert it.
    value: [String; 2],
    /// The property and its document if its metadata depends on the project.
    live: Option<(Word, &'static str)>,
}

/// The distinct records of one chunk, numbered in the order they are added.
pub(super) struct Records {
    words: HashMap<&'static str, Word>,
    chunk: &'static Chunk,
    ids: HashMap<Row, u32>,
    rows: Vec<Row>,
}

impl Records {
    #[inline]
    pub(super) fn new(chunk: &'static Chunk) -> Self {
        let mut words = HashMap::new();
        for text in chunk.strings() {
            words.insert(text.as_str().expect("a string"), text.word());
        }
        for common in chunk.links() {
            let common: &'static Arc<Chunk> = common;
            for text in common.strings() {
                let word = word_in(chunk, text).expect("a linked string");
                words
                    .entry(text.as_str().expect("a string"))
                    .or_insert(word);
            }
        }
        for text in schema_ir::keywords::KEYWORDS {
            let id = schema_ir::keywords::keyword_id(text).expect("a keyword");
            words
                .entry(text)
                .or_insert(schema_ir::keywords::keyword_word(id));
        }
        Self {
            words,
            chunk,
            ids: HashMap::new(),
            rows: Vec::new(),
        }
    }

    /// The number of the record, or `None` if this chunk lacks its texts.
    #[inline]
    fn add(&mut self, entry: &Entry) -> Option<u32> {
        let text = &entry.text;
        let mut words = [NULL; 5];
        words[0] = word_in(self.chunk, entry.key)?;
        for (word, text) in words[1..].iter_mut().zip(&text.texts) {
            if let Some(text) = text {
                *word = *self.words.get(text.as_str())?;
            }
        }
        let live = if text.live {
            Some((word_in(self.chunk, entry.property)?, entry.document))
        } else {
            None
        };
        let flag = |flag: u8, is_set: bool| if is_set { flag } else { 0 };
        // Usually the snippet inserts the first value, which then isn't stored
        // again.
        let starter = if starter(&text.snippet) == text.starter {
            String::new()
        } else {
            text.starter.clone()
        };
        let row = Row {
            words: RecordWords {
                words,
                flags: flag(table::DEPRECATED, text.deprecated)
                    | flag(table::HIDDEN, text.hidden)
                    | flag(table::LIVE, text.live)
                    | flag(table::PLAIN, is_plain(entry.name)),
                ..Default::default()
            },
            value: [text.snippet.clone(), starter],
            live,
        };
        let next = self.rows.len() as u32;
        let rows = &mut self.rows;
        Some(*self.ids.entry(row).or_insert_with_key(|row| {
            rows.push(row.clone());
            next
        }))
    }

    /// Number the records of a list, then sort the list by these numbers.
    /// Entries with the same name stay together and keep their order.
    #[inline]
    fn list(&mut self, entries: &[Entry], mut shared: Option<&mut Self>) -> Vec<u32> {
        let mut places = HashMap::new();
        let mut numbered = Vec::with_capacity(entries.len());
        for entry in entries {
            let common = shared
                .as_deref_mut()
                .filter(|shared| std::ptr::eq(entry.holder.chunk(), shared.chunk))
                .and_then(|shared| shared.add(entry));
            let record = match common {
                Some(number) => number | table::COMMON,
                None => self.add(entry).expect("a chunk has its texts"),
            };
            let place = places.entry(entry.name).or_insert(record);
            *place = (*place).min(record);
            let required = if entry.is_required {
                table::REQUIRED
            } else {
                0
            };
            let slot = (entry.slot as u32) << table::SLOT_SHIFT;
            numbered.push((entry.name, record | required | slot));
        }
        numbered.sort_by_cached_key(|(name, _)| places[*name]);
        numbered.into_iter().map(|(_, record)| record).collect()
    }
}

/// Distinct values, numbered in the order they are added.
struct Pool<T>(HashMap<T, u32>, Vec<T>);

impl<T: Clone + Eq + Hash> Pool<T> {
    fn new() -> Self {
        Self(HashMap::new(), Vec::new())
    }

    fn add(&mut self, value: &T) -> u32 {
        if let Some(&at) = self.0.get(value) {
            return at;
        }
        let next = self.1.len() as u32;
        self.0.insert(value.clone(), next);
        self.1.push(value.clone());
        next
    }
}

impl Records {
    /// Encode menus in node order. This also adds records to `shared`, so the
    /// common chunk has to be encoded last.
    #[inline]
    pub(super) fn columns(
        &mut self,
        compiler: &Compiler<'_>,
        menus: BTreeMap<Word, Menu>,
        mut shared: Option<&mut Self>,
    ) -> Result<Columns, String> {
        let mut masks = Pool::<Mask>::new();
        let mut lists = Pool::<Vec<u32>>::new();
        let mut unique = Pool::<(Vec<Part>, Vec<Group>, u8)>::new();
        let document = |document: &str| {
            let bundle = compiler.catalog.schemas.bundle;
            bundle.position(document).unwrap_or_default() as u32
        };
        let mut nodes = Vec::new();
        for (node, menu) in menus {
            let parts = (menu.parts.iter()).map(|part| match part {
                Piece::Source(node, path, slot) => Part::Source {
                    node: *node,
                    slot: *slot as u32,
                    document: document(path),
                },
                Piece::Link(node, mask) => Part::Link {
                    node: *node,
                    mask: masks.add(mask),
                },
                Piece::List(entries) => {
                    let list = self.list(entries, shared.as_deref_mut());
                    Part::List(lists.add(&list))
                }
            });
            let parts = parts.collect();
            let groups = (menu.conditions.iter()).map(|condition| {
                let (kind, operand) = match condition.ask {
                    Ask::Version(mask) => (GroupKind::Version, masks.add(&mask)),
                    Ask::If(node) => (GroupKind::If, node),
                    Ask::Union(node) => (GroupKind::Union, node),
                    Ask::Has(name) => (GroupKind::Has, name),
                    Ask::Settings(node) => (GroupKind::Settings, node),
                };
                Group {
                    kind,
                    parent: condition.parent as u32,
                    slots: condition.slots as u32,
                    operand,
                    document: document(condition.document),
                }
            });
            let groups = groups.collect();
            let flags = if menu.lists_names {
                table::LISTS_NAMES
            } else {
                0
            };
            nodes.push((node, unique.add(&(parts, groups, flags))));
        }

        let mut values = Pool::<[String; 2]>::new();
        let mut words = Vec::new();
        for row in &self.rows {
            let value = values.add(&row.value);
            let value = u16::try_from(value).map_err(|_| "a menu table has too many values")?;
            words.push(RecordWords {
                value,
                ..row.words.clone()
            });
        }
        let lives = (self.rows.iter())
            .filter_map(|row| row.live)
            .map(|(node, path)| (node, document(path)))
            .collect();
        if self.rows.len() > table::RECORD as usize {
            return Err("a menu table has too many records".into());
        }

        // Keep only the version bounds that affect a mask of this chunk.
        let has = |mask: &Mask, bit: usize| !mask.and(Mask::one(bit)).is_empty();
        let is_bound = |bound: &usize| {
            let bit = bound * 2;
            (masks.1.iter()).any(|mask| (1..3).any(|to| has(mask, bit) != has(mask, bit + to)))
        };
        let bounds: Vec<usize> = (0..compiler.bounds.len()).filter(is_bound).collect();
        let last = compiler.bounds.len() * 2;
        let bits: Vec<usize> = (bounds.iter())
            .flat_map(|bound| [bound * 2, bound * 2 + 1])
            .chain(last..last + 3)
            .collect();
        let masks = (masks.1.iter()).map(|mask| {
            let words = bits.chunks(32).map(|bits| {
                let bits = bits.iter().enumerate();
                bits.fold(0, |word, (at, bit)| word | u32::from(has(mask, *bit)) << at)
            });
            words.collect()
        });
        Ok(Columns {
            nodes,
            menus: unique.1,
            lists: lists.1,
            records: words,
            lives,
            masks: masks.collect(),
            bounds: bounds
                .into_iter()
                .map(|bound| compiler.bounds[bound])
                .collect(),
            texts: values.1.into_iter().flatten().collect(),
        })
    }
}
