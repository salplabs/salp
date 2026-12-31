//! Property menus, compiled: the names an object at a schema node offers,
//! merged over every schema that applies there and sorted by name.
//!
//! A table follows the nodes in its chunk's bytes:
//!
//! - **nodes** map a schema node to its menu. A node that is only a `$ref`
//!   has none: it reads as its target.
//! - A **menu** is a run of parts and a run of groups.
//! - A **group** is a condition, evaluated once per request. Its outcomes are
//!   slots, numbered through the menu's groups from 1; slot 0 always holds.
//! - A **part** is a list of entries, a node whose names the project gives,
//!   or the menu of another node. The first part and the first entry that has
//!   a name wins it.
//! - An **entry** names a record, the slot it needs and whether the name is
//!   required there.
//! - A **record** is what a menu shows and inserts for a name. Its texts are
//!   words of the chunk; what no schema spells out, such as a snippet, is in
//!   the table's own texts.
//!
//! What a request searches and scans is packed: columns of small numbers, as
//! LEB128 varints, mostly distances from the number before. [`Table::read`]
//! unpacks them when a chunk's first menu opens, and puts names in order.

use super::{index, word, Chunk, Schema, Tag, Word};

const MAGIC: &[u8; 4] = b"SMN1";
const COUNTS: usize = 12;

/// An entry's record is in the common chunk's table.
pub(crate) const COMMON: u32 = 1 << 18;
/// The entry's schema requires the name.
pub(crate) const REQUIRED: u32 = 1 << 19;
/// The entry has the name of the one before.
pub(crate) const SAME_NAME: u32 = 1 << 20;
pub(crate) const RECORD: u32 = COMMON - 1;
pub(crate) const SLOT_SHIFT: u32 = 21;

/// `propertyNames` may list more names than the parts have.
pub(crate) const LISTS_NAMES: u8 = 1;

pub(crate) const DEPRECATED: u8 = 1;
pub(crate) const HIDDEN: u8 = 2;
/// The name inserts as it is, without escapes.
pub(crate) const PLAIN: u8 = 4;
/// What the name inserts depends on the project: see [`Menus::live`]. A
/// snippet here is for projects without a value, and one of vanilla's names.
pub(crate) const LIVE: u8 = 8;
/// The record has a Markdown description or a sort text, which few do.
const RARE: u8 = 16;

/// What a group asks.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub(crate) enum GroupKind {
    /// The document's format version is in mask `operand`.
    Version,
    /// `if` of node `operand`: a slot for `then`, one for `else`.
    If,
    /// The branches of the union `operand`, a slot each.
    Union,
    /// The object has the member named `operand`.
    Has,
    /// The project meets the requirements of node `operand`: a slot for yes,
    /// one for no.
    Settings,
}

impl GroupKind {
    const ALL: [Self; 5] = [
        Self::Version,
        Self::If,
        Self::Union,
        Self::Has,
        Self::Settings,
    ];

    fn has_document(self) -> bool {
        !matches!(self, Self::Version | Self::Has)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub(crate) struct Group {
    pub(crate) kind: GroupKind,
    pub(crate) parent: u32,
    pub(crate) slots: u32,
    pub(crate) operand: u32,
    /// The document of `operand`, by its number in the bundle; 0 where the
    /// kind needs none.
    pub(crate) document: u32,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub(crate) enum Part {
    List(u32),
    /// What projection adds to the `properties` of `node`, of a
    /// document of the bundle.
    Source {
        node: Word,
        slot: u32,
        document: u32,
    },
    /// The menu of `node`, for the format versions of a mask. A menu of such
    /// parts has no others, and at most one of them applies.
    Link {
        node: Word,
        mask: u32,
    },
}

#[derive(Debug, Clone, Copy)]
struct Menu {
    /// Where the parts and groups end; they start where the last ones do.
    parts: u32,
    groups: u32,
    flags: u8,
}

/// A chunk's menus, unpacked.
#[derive(Debug)]
pub(crate) struct Table {
    nodes: Box<[(Word, u32)]>,
    menus: Box<[Menu]>,
    parts: Box<[Part]>,
    groups: Box<[Group]>,
    list_ends: Box<[u32]>,
    /// Sorted by name in each list, the first one of a name first.
    entries: Box<[u32]>,
    /// [`salp_json::ascii_letters`] of each record's name, for a query to
    /// miss before it reads the name; every letter where it has others.
    letters: Box<[u32]>,
    records: Box<[Row]>,
    /// The place of each record's name among all names here and in the common
    /// chunk, for this chunk's records and for the common one's.
    ranks: [Box<[u16]>; 2],
    /// Markdown description and sort text of the records with [`RARE`].
    rare: Box<[(u32, [Word; 2])]>,
    /// Record, node and document of the records with [`LIVE`].
    lives: Box<[(u32, Word, u32)]>,
    masks: Box<[u32]>,
    mask_words: usize,
    bounds: Box<[u32]>,
    text_ends: Box<[u32]>,
    /// Where the texts start in the chunk's bytes.
    texts: usize,
}

/// A record's part of what every match reads.
#[derive(Debug, Clone, Copy)]
struct Row {
    /// Name, title and description; 0 is none.
    texts: [Word; 3],
    /// See [`RecordWords::value`].
    value: u16,
    flags: u8,
}

#[cfg(any(test, feature = "compile"))]
#[derive(Debug, Clone, Default, PartialEq, Eq, Hash)]
pub(crate) struct RecordWords {
    /// Name, title, description, markdown description, sort text; 0 is none.
    pub(crate) words: [Word; 5],
    /// What it inserts: a snippet and a JSON text, the texts at twice this
    /// and after.
    pub(crate) value: u16,
    pub(crate) flags: u8,
}

/// A table to write.
#[cfg(any(test, feature = "compile"))]
#[derive(Default)]
pub(crate) struct Columns {
    /// Sorted. A menu that is new comes after the ones before.
    pub(crate) nodes: Vec<(Word, u32)>,
    pub(crate) menus: Vec<(Vec<Part>, Vec<Group>, u8)>,
    /// The entries, in the order of their schemas.
    pub(crate) lists: Vec<Vec<u32>>,
    pub(crate) records: Vec<RecordWords>,
    /// Node and document of each record with [`LIVE`].
    pub(crate) lives: Vec<(Word, u32)>,
    pub(crate) masks: Vec<Vec<u32>>,
    pub(crate) bounds: Vec<u32>,
    pub(crate) texts: Vec<String>,
}

/// `[major, minor, patch]` in one word that compares alike.
#[cfg(any(test, feature = "compile"))]
pub(crate) fn pack_version([major, minor, patch]: [u32; 3]) -> Option<u32> {
    (major < 1 << 8 && minor < 1 << 12 && patch < 1 << 12)
        .then_some(major << 24 | minor << 12 | patch)
}

/// A signed distance as a small number.
#[cfg(any(test, feature = "compile"))]
fn folded(distance: u32) -> u32 {
    distance << 1 ^ ((distance as i32) >> 31) as u32
}

fn unfolded(number: u32) -> u32 {
    number >> 1 ^ (number & 1).wrapping_neg()
}

/// Packed columns, read in the order they were written.
struct Packed<'b> {
    bytes: &'b [u8],
    at: usize,
}

impl Packed<'_> {
    fn number(&mut self) -> Result<u32, String> {
        let mut number = 0u32;
        for shift in (0..35).step_by(7) {
            let byte = *self.bytes.get(self.at).ok_or("a menu table ends early")?;
            self.at += 1;
            number |= u32::from(byte & 127) << shift;
            if byte < 128 {
                return Ok(number);
            }
        }
        Err("a number of a menu table is too long".into())
    }

    fn column(&mut self, count: usize) -> Result<Vec<u32>, String> {
        (0..count).map(|_| self.number()).collect()
    }

    /// Numbers written as their distance from the one before.
    fn near(&mut self, count: usize) -> Result<Vec<u32>, String> {
        let mut last = 0u32;
        let mut column = self.column(count)?;
        for number in &mut column {
            last = last.wrapping_add(unfolded(*number));
            *number = last;
        }
        Ok(column)
    }

    /// Texts, written by [`pack_texts`].
    fn texts(&mut self, count: usize, near: Option<&[Word]>) -> Result<Vec<Word>, String> {
        let mut last = 0u32;
        let mut column = self.column(count)?;
        for (at, text) in column.iter_mut().enumerate() {
            if let Some(distance) = text.checked_sub(1) {
                let from = near.map_or(last, |near| near[at] >> 2);
                last = from.wrapping_add(unfolded(distance));
                *text = last << 2 | 3;
            }
        }
        Ok(column)
    }

    /// Lengths, as where each ends.
    fn ends(&mut self, count: usize) -> Result<Vec<u32>, String> {
        let mut end = 0u32;
        let mut column = self.column(count)?;
        for length in &mut column {
            end = end.checked_add(*length).ok_or("a menu table is too long")?;
            *length = end;
        }
        Ok(column)
    }
}

#[cfg(any(test, feature = "compile"))]
fn pack(out: &mut Vec<u8>, column: impl IntoIterator<Item = u32>) {
    for mut number in column {
        while number > 127 {
            out.push(number as u8 | 128);
            number >>= 7;
        }
        out.push(number as u8);
    }
}

#[cfg(any(test, feature = "compile"))]
fn pack_near(out: &mut Vec<u8>, column: impl IntoIterator<Item = u32>) {
    let mut last = 0;
    pack(
        out,
        column.into_iter().map(|number| {
            let distance = number.wrapping_sub(last);
            last = number;
            folded(distance)
        }),
    );
}

/// Words of texts, as their distances from those of `near`, else from the
/// text before; 0 stays none. A chunk's texts are in the order of its schemas,
/// and the tags of both kinds of them end in the same two bits.
#[cfg(any(test, feature = "compile"))]
fn pack_texts(out: &mut Vec<u8>, column: &[Word], near: Option<&[Word]>) {
    let mut last = 0;
    let distances = column.iter().enumerate().map(|(at, text)| {
        if *text == 0 {
            return 0;
        }
        debug_assert_eq!(text & 3, 3);
        let from = near.map_or(last, |near| near[at] >> 2);
        last = text >> 2;
        folded(last.wrapping_sub(from)) + 1
    });
    pack(out, distances);
}

#[cfg(any(test, feature = "compile"))]
impl Columns {
    /// The table's bytes, to follow its chunk's.
    pub(crate) fn encode(&self) -> Vec<u8> {
        let parts = || self.menus.iter().flat_map(|menu| &menu.0);
        let groups = || self.menus.iter().flat_map(|menu| &menu.1);
        let entries = || self.lists.iter().flatten();
        let mut out = MAGIC.to_vec();
        let counts: [usize; COUNTS] = [
            self.nodes.len(),
            self.menus.len(),
            parts().count(),
            groups().count(),
            self.lists.len(),
            entries().count(),
            self.records.len(),
            self.lives.len(),
            self.masks.len(),
            self.masks.first().map_or(0, Vec::len),
            self.bounds.len(),
            self.texts.len(),
        ];
        pack(&mut out, counts.map(|count| count as u32));
        let is_rare = |record: &&RecordWords| record.words[3..] != [0; 2];
        let flags = |it: &RecordWords| it.flags | if is_rare(&it) { RARE } else { 0 };
        out.extend(self.records.iter().map(flags));
        let texts = |column: usize| -> Vec<Word> {
            self.records
                .iter()
                .map(|record| record.words[column])
                .collect()
        };
        let names = texts(0);
        pack_texts(&mut out, &names, None);
        pack_texts(&mut out, &texts(1), Some(&names));
        pack_texts(&mut out, &texts(2), None);
        pack(
            &mut out,
            self.records.iter().map(|record| record.value.into()),
        );
        for column in 3..5 {
            let rare = self.records.iter().filter(is_rare);
            let rare: Vec<Word> = rare.map(|record| record.words[column]).collect();
            pack_texts(&mut out, &rare, None);
        }
        // Nodes are objects of this chunk.
        let node =
            |node: Word| (index(node) as u32) << 1 | (node & 7 == Tag::Dynamic as u32) as u32;
        pack_near(&mut out, self.nodes.iter().map(|it| node(it.0)));
        let mut next = 0;
        pack(
            &mut out,
            self.nodes.iter().map(|(_, menu)| {
                let back = next - menu;
                next += u32::from(back == 0);
                back
            }),
        );
        pack(&mut out, self.menus.iter().map(|menu| menu.2.into()));
        pack(&mut out, self.menus.iter().map(|menu| menu.0.len() as u32));
        pack(&mut out, self.menus.iter().map(|menu| menu.1.len() as u32));
        // Parts: the kind and a slot, mask or list, a node, a document.
        let mut next = 0;
        pack(
            &mut out,
            parts().map(|part| match part {
                Part::List(list) => {
                    let back = next - list;
                    next += u32::from(back == 0);
                    back * 3
                }
                Part::Source { slot, .. } => slot * 3 + 1,
                Part::Link { mask, .. } => mask * 3 + 2,
            }),
        );
        pack_near(
            &mut out,
            parts().filter_map(|part| match part {
                Part::List(_) => None,
                Part::Source { node, .. } | Part::Link { node, .. } => Some(*node),
            }),
        );
        pack(
            &mut out,
            parts().filter_map(|part| match part {
                Part::Source { document, .. } => Some(*document),
                _ => None,
            }),
        );
        pack(&mut out, groups().map(|it| it.kind as u32 | it.slots << 3));
        pack(&mut out, groups().map(|it| it.parent));
        for is_mask in [true, false] {
            let groups = groups().filter(|it| (it.kind == GroupKind::Version) == is_mask);
            pack_near(&mut out, groups.map(|it| it.operand));
        }
        let placed = groups().filter(|it| it.kind.has_document());
        pack_near(&mut out, placed.map(|it| it.document));
        pack(&mut out, self.lists.iter().map(|list| list.len() as u32));
        let mut last = [0u32; 2];
        pack(
            &mut out,
            entries().map(|entry| {
                let last = &mut last[usize::from(entry & COMMON != 0)];
                let distance = (entry & RECORD).wrapping_sub(*last);
                *last = (entry & RECORD) + 1;
                folded(distance)
            }),
        );
        pack(&mut out, entries().map(|entry| entry >> 18 & 3));
        pack(&mut out, entries().map(|entry| entry >> SLOT_SHIFT));
        pack_near(&mut out, self.lives.iter().map(|live| live.0));
        pack(&mut out, self.lives.iter().map(|live| live.1));
        pack(&mut out, self.masks.iter().flatten().copied());
        pack_near(&mut out, self.bounds.iter().copied());
        pack(&mut out, self.texts.iter().map(|text| text.len() as u32));
        out.extend(self.texts.iter().flat_map(|text| text.bytes()));
        out
    }
}

impl Table {
    /// Unpacks the table at `start` of `chunk`'s bytes.
    fn read(chunk: &Chunk, start: usize) -> Result<Self, String> {
        let bytes = &*chunk.bytes;
        if !bytes[start..].starts_with(MAGIC) {
            return Err("not a menu table".into());
        }
        let mut packed = Packed {
            bytes,
            at: start + MAGIC.len(),
        };
        let mut counts = [0usize; COUNTS];
        for count in &mut counts {
            *count = packed.number()? as usize;
            // Each takes a byte at least.
            if *count > bytes.len() {
                return Err("a menu table count is too large".into());
            }
        }
        let [nodes, menus, parts, groups, lists, entries, records, lives, masks, mask_words, bounds, texts] =
            counts;
        let flags = packed.at..packed.at + records;
        let flags = bytes.get(flags).ok_or("a menu table ends early")?;
        packed.at += records;
        let having = |flag: u8| {
            (0u32..)
                .zip(flags)
                .filter(move |it| it.1 & flag != 0)
                .map(|it| it.0)
        };
        let names = packed.texts(records, None)?;
        let titles = packed.texts(records, Some(&names))?;
        let descriptions = packed.texts(records, None)?;
        let values = packed.column(records)?;
        let count = having(RARE).count();
        let markdown = packed.texts(count, None)?;
        let rare = markdown.into_iter().zip(packed.texts(count, None)?);
        let rare = having(RARE).zip(rare.map(|(markdown, sort)| [markdown, sort]));
        let rare = rare.collect();
        let records = (names.iter().zip(titles))
            .zip(descriptions.into_iter().zip(values.iter().zip(flags)))
            .map(|((name, title), (description, (value, flags)))| Row {
                texts: [*name, title, description],
                value: *value as u16,
                flags: *flags,
            })
            .collect();
        let mut last = 0;
        let nodes: Box<[(Word, u32)]> = (packed.near(nodes)?.into_iter())
            .zip(packed.column(nodes)?)
            .map(|(node, back)| {
                let tag = if node & 1 != 0 {
                    Tag::Dynamic
                } else {
                    Tag::Object
                };
                let menu = u32::wrapping_sub(last, back);
                last += u32::from(back == 0);
                (word(tag, 0, node as usize >> 1), menu)
            })
            .collect();
        let menu_flags = packed.column(menus)?;
        let part_ends = packed.ends(menus)?;
        let group_ends = packed.ends(menus)?;
        let menus = (part_ends.into_iter().zip(group_ends).zip(menu_flags))
            .map(|((parts, groups), flags)| Menu {
                parts,
                groups,
                flags: flags as u8,
            })
            .collect();
        let kinds = packed.column(parts)?;
        let count = |kinds: &[u32], kind| kinds.iter().filter(|it| **it % 3 == kind).count();
        let sources = count(&kinds, 1);
        let mut part_nodes = packed.near(sources + count(&kinds, 2))?.into_iter();
        let mut documents = packed.column(sources)?.into_iter();
        let mut last = 0u32;
        let parts = (kinds.into_iter())
            .map(|kind| match kind % 3 {
                0 => {
                    let list = last.wrapping_sub(kind / 3);
                    last += u32::from(kind == 0);
                    Part::List(list)
                }
                1 => Part::Source {
                    node: part_nodes.next().unwrap_or_default(),
                    slot: kind / 3,
                    document: documents.next().unwrap_or_default(),
                },
                _ => Part::Link {
                    node: part_nodes.next().unwrap_or_default(),
                    mask: kind / 3,
                },
            })
            .collect();
        let heads = packed.column(groups)?;
        let parents = packed.column(groups)?;
        let versions = heads.iter().filter(|head| *head & 7 == 0).count();
        let mut versions = packed.near(versions)?.into_iter();
        let mut operands = packed.near(groups - versions.len())?.into_iter();
        let kind = |head: &u32| GroupKind::ALL[(*head as usize & 7).min(GroupKind::ALL.len() - 1)];
        let documents = heads
            .iter()
            .filter(|head| kind(head).has_document())
            .count();
        let mut documents = packed.near(documents)?.into_iter();
        let groups = (heads.iter().zip(parents))
            .map(|(head, parent)| {
                let kind = kind(head);
                let operands = match kind {
                    GroupKind::Version => &mut versions,
                    _ => &mut operands,
                };
                let document = kind.has_document().then(|| documents.next()).flatten();
                Group {
                    kind,
                    slots: head >> 3,
                    parent,
                    operand: operands.next().unwrap_or_default(),
                    document: document.unwrap_or_default(),
                }
            })
            .collect();
        let list_ends = packed.ends(lists)?;
        let distances = packed.column(entries)?;
        let entry_flags = packed.column(entries)?;
        let slots = packed.column(entries)?;
        let mut last = [0u32; 2];
        let mut entries: Vec<u32> = (distances.iter().zip(entry_flags).zip(slots))
            .map(|((distance, flags), slot)| {
                let flags = (flags & 3) << 18;
                let last = &mut last[usize::from(flags & COMMON != 0)];
                let record = last.wrapping_add(unfolded(*distance)) & RECORD;
                *last = record + 1;
                record | flags | slot << SLOT_SHIFT
            })
            .collect();
        let live_nodes = packed.near(lives)?;
        let live_documents = packed.column(lives)?;
        let lives = having(LIVE)
            .zip(live_nodes.into_iter().zip(live_documents))
            .map(|(record, (node, document))| (record, node, document))
            .collect();
        let masks = packed.column(masks * mask_words)?;
        let bounds = packed.near(bounds)?;
        let text_ends = packed.ends(texts)?;
        let mut table = Self {
            letters: (names.iter())
                .map(|name| chunk.node(*name).as_str().unwrap_or_default())
                .map(|name| salp_json::ascii_letters(name).unwrap_or(u32::MAX))
                .collect(),
            nodes,
            menus,
            parts,
            groups,
            list_ends: list_ends.into(),
            entries: Box::new([]),
            records,
            ranks: Default::default(),
            rare,
            lives,
            masks: masks.into(),
            mask_words,
            bounds: bounds.into(),
            text_ends: text_ends.into(),
            texts: packed.at,
        };
        table.ranks = table.rank_names(chunk)?;
        table.sort(&mut entries);
        table.entries = entries.into();
        Ok(table)
    }

    /// Sorts all names once, so that they compare as numbers after.
    fn rank_names(&self, chunk: &Chunk) -> Result<[Box<[u16]>; 2], String> {
        let common = chunk.links().first().and_then(|common| common.menus());
        let own = self
            .records
            .iter()
            .map(|record| chunk.node(record.texts[0]));
        let common = common.iter().flat_map(|common| {
            common
                .table
                .records
                .iter()
                .map(|record| common.chunk.node(record.texts[0]))
        });
        let mut order: Vec<(&str, u32)> = own
            .zip(0..)
            .chain(common.zip(COMMON..))
            .map(|(name, record)| (name.as_str().unwrap_or_default(), record))
            .collect();
        order.sort_unstable();
        let mut ranks = [
            vec![0u16; self.records.len()],
            vec![0; order.len() - self.records.len()],
        ];
        let mut rank = 0u16;
        let mut last = "";
        for (name, record) in order {
            if name != last {
                rank = rank
                    .checked_add(1)
                    .ok_or("a menu table has too many names")?;
                last = name;
            }
            ranks[usize::from(record & COMMON != 0)][(record & RECORD) as usize] = rank;
        }
        Ok(ranks.map(Vec::into_boxed_slice))
    }

    /// Puts each list of `entries` in the order of its names.
    fn sort(&self, entries: &mut [u32]) {
        let rank = |entry: u32| {
            let ranks = &self.ranks[usize::from(entry & COMMON != 0)];
            ranks.get((entry & RECORD) as usize).copied().unwrap_or(0)
        };
        let mut start = 0;
        for end in &self.list_ends {
            let Some(list) = entries.get_mut(start..*end as usize) else {
                return;
            };
            start = *end as usize;
            // The first of a name has to stay the first.
            list.sort_by_key(|entry| rank(*entry));
            for at in 1..list.len() {
                if rank(list[at]) == rank(list[at - 1]) {
                    list[at] |= SAME_NAME;
                }
            }
        }
    }
}

/// A chunk's menus.
#[derive(Clone, Copy)]
pub(crate) struct Menus<'a> {
    pub(crate) chunk: &'a Chunk,
    table: &'a Table,
}

impl Chunk {
    /// The chunk's menus, unpacked on first use. A table that cannot be read
    /// counts as none: installers check it, see [`Self::check_menus`].
    pub(crate) fn menus(&self) -> Option<Menus<'_>> {
        let table = self.menus.get_or_init(|| {
            let start = self.sections.words as usize + self.sections.word_count as usize * 4;
            (start < self.bytes.len())
                .then(|| Table::read(self, start).ok())
                .flatten()
                .map(Box::new)
        });
        Some(Menus {
            chunk: self,
            table: table.as_deref()?,
        })
    }

    /// Whether every read of the chunk's menus succeeds, in a bundle of so
    /// many documents.
    pub(crate) fn check_menus(&self, documents: usize) -> Result<(), String> {
        let start = self.sections.words as usize + self.sections.word_count as usize * 4;
        if start == self.bytes.len() {
            return Ok(());
        }
        Table::read(self, start)?;
        let common = self.links().first().map_or(self, |common| common);
        self.menus().ok_or("no menu table")?.check(
            common.menus().ok_or("the common chunk has no menus")?,
            documents,
        )
    }
}

impl<'a> Menus<'a> {
    /// The menu of `node`, a word of this chunk.
    pub(crate) fn find(self, node: Word) -> Option<usize> {
        let nodes = &self.table.nodes;
        // Two kinds of objects, in the order of their places.
        let found = nodes.binary_search_by_key(&(index(node)), |it| index(it.0));
        let (found, menu) = nodes[found.ok()?];
        (found == node).then_some(menu as usize)
    }

    pub(crate) fn flags(self, menu: usize) -> u8 {
        self.table.menus[menu].flags
    }

    fn start(self, menu: usize) -> (usize, usize) {
        match menu.checked_sub(1) {
            Some(last) => {
                let last = self.table.menus[last];
                (last.parts as usize, last.groups as usize)
            }
            None => (0, 0),
        }
    }

    pub(crate) fn parts(self, menu: usize) -> &'a [Part] {
        &self.table.parts[self.start(menu).0..self.table.menus[menu].parts as usize]
    }

    pub(crate) fn groups(self, menu: usize) -> &'a [Group] {
        &self.table.groups[self.start(menu).1..self.table.menus[menu].groups as usize]
    }

    /// The entries of a list, those for one name next to each other.
    pub(crate) fn entries(self, list: u32) -> &'a [u32] {
        let ends = &self.table.list_ends;
        let start = (list as usize).checked_sub(1).map_or(0, |last| ends[last]);
        &self.table.entries[start as usize..ends[list as usize] as usize]
    }

    /// The bit a document of `version` reads in every mask: two per bound, in
    /// order, for versions before it and the bound itself, then one for later
    /// versions, for `beta` and for documents without a version.
    pub(crate) fn band(self, version: crate::schema_keywords::DocumentVersion) -> usize {
        use crate::schema_keywords::DocumentVersion;
        let bounds = &self.table.bounds;
        let version = match version {
            DocumentVersion::Beta => return 2 * bounds.len() + 1,
            DocumentVersion::Unknown => return 2 * bounds.len() + 2,
            DocumentVersion::Numeric(version) => version,
        };
        let unpacked = |bound: &u32| [bound >> 24, bound >> 12 & 0xfff, bound & 0xfff];
        let at = bounds.partition_point(|bound| unpacked(bound) < version);
        2 * at + usize::from(bounds.get(at).is_some_and(|it| unpacked(it) == version))
    }

    pub(crate) fn mask_has(self, mask: u32, band: usize) -> bool {
        let row = mask as usize * self.table.mask_words;
        self.table.masks[row + band / 32] >> (band % 32) & 1 != 0
    }

    /// The place of a record's name among those of this chunk and the common
    /// one; `record` has [`COMMON`] if it is of the latter.
    #[inline]
    pub(crate) fn rank(self, record: u32) -> u16 {
        // The common chunk has no other one.
        let is_linked = record & COMMON != 0 && !self.chunk.links().is_empty();
        self.table.ranks[usize::from(is_linked)][(record & RECORD) as usize]
    }

    pub(crate) fn letters(self) -> &'a [u32] {
        &self.table.letters
    }

    pub(crate) fn text(self, text: usize) -> &'a str {
        let ends = &self.table.text_ends;
        let start = text.checked_sub(1).map_or(0, |last| ends[last]) as usize;
        let texts = self.table.texts;
        let bytes = &self.chunk.bytes[texts + start..texts + ends[text] as usize];
        std::str::from_utf8(bytes).unwrap_or_default()
    }

    pub(crate) fn record(self, record: u32) -> Record<'a> {
        Record {
            menus: self,
            at: record as usize,
        }
    }

    /// The schema a [`LIVE`] record is read from, and its document's number.
    pub(crate) fn live(self, record: u32) -> Option<(Schema<'a>, u32)> {
        let lives = &self.table.lives;
        let found = lives.binary_search_by_key(&record, |live| live.0);
        let (_, node, document) = lives[found.ok()?];
        Some((self.chunk.node(node), document))
    }

    /// Whether every number names something that is there, so that reads
    /// cannot fail; `common` has the records of [`COMMON`] entries.
    fn check(self, common: Menus<'_>, documents: usize) -> Result<(), String> {
        let table = self.table;
        let text = |text: u32| (text as usize) < table.text_ends.len();
        let node = |word: Word| self.chunk.check_root(word).is_ok();
        let is_document = |document: u32| (document as usize) < documents;
        let string = |word: Word| node(word) && self.chunk.node(word).is_string();
        let is_mask = |mask: u32| (mask as usize + 1) * table.mask_words <= table.masks.len();
        let ends_at = |ends: Option<u32>, count: usize| ends.unwrap_or(0) as usize == count;
        let texts = std::str::from_utf8(&self.chunk.bytes[table.texts..]);
        let checks = [
            (
                "nodes",
                table
                    .nodes
                    .windows(2)
                    .all(|it| index(it[0].0) < index(it[1].0))
                    && (table.nodes.iter())
                        .all(|(word, menu)| node(*word) && (*menu as usize) < table.menus.len()),
            ),
            (
                "runs",
                ends_at(table.menus.last().map(|it| it.parts), table.parts.len())
                    && ends_at(table.menus.last().map(|it| it.groups), table.groups.len())
                    && ends_at(table.list_ends.last().copied(), table.entries.len()),
            ),
            (
                "texts",
                texts.is_ok_and(|texts| {
                    ends_at(table.text_ends.last().copied(), texts.len())
                        && table
                            .text_ends
                            .iter()
                            .all(|end| texts.is_char_boundary(*end as usize))
                }),
            ),
            (
                "masks",
                table.mask_words * 32 >= 2 * table.bounds.len() + 3 || table.masks.is_empty(),
            ),
            (
                "records",
                (0..table.records.len() as u32)
                    .map(|at| self.record(at))
                    .all(|record| {
                        string(record.word(0))
                            && (1..5).all(|column| match record.word(column) {
                                0 => true,
                                word => string(word),
                            })
                            && text(record.value() as u32 + 1)
                            && (record.flags() & LIVE == 0 || self.live(record.at as u32).is_some())
                    }),
            ),
            (
                "project values",
                table
                    .lives
                    .iter()
                    .all(|live| node(live.1) && is_document(live.2)),
            ),
        ];
        if let Some((name, _)) = checks.iter().find(|(_, valid)| !valid) {
            return Err(format!("the menu table's {name} are invalid"));
        }
        for menu in 0..table.menus.len() {
            let mut slots = 1;
            for group in self.groups(menu) {
                let valid = match group.kind {
                    GroupKind::Version => is_mask(group.operand),
                    GroupKind::Has => string(group.operand),
                    _ => node(group.operand) && is_document(group.document),
                };
                if group.parent >= slots || !valid {
                    return Err("a menu condition is invalid".into());
                }
                slots += group.slots;
            }
            for part in self.parts(menu) {
                let valid = match *part {
                    Part::Source {
                        node: word,
                        slot,
                        document,
                    } => node(word) && slot < slots && is_document(document),
                    Part::Link { node: word, mask } => node(word) && is_mask(mask),
                    Part::List(list) => {
                        (list as usize) < table.list_ends.len()
                            && self.entries(list).iter().all(|entry| {
                                let is_common = entry & COMMON != 0;
                                let table = if is_common { common.table } else { table };
                                entry >> SLOT_SHIFT < slots
                                    && ((entry & RECORD) as usize) < table.records.len()
                            })
                    }
                };
                if !valid {
                    return Err("a menu part is invalid".into());
                }
            }
        }
        Ok(())
    }
}

/// What a menu shows and inserts for a name.
#[derive(Clone, Copy)]
pub(crate) struct Record<'a> {
    menus: Menus<'a>,
    at: usize,
}

impl<'a> Record<'a> {
    #[inline]
    fn text(self, column: usize) -> Option<&'a str> {
        self.menus.chunk.node(self.word(column)).as_str()
    }

    #[inline]
    fn row(self) -> &'a Row {
        &self.menus.table.records[self.at]
    }

    /// The word of a text, in the order of [`RecordWords::words`].
    #[inline]
    fn word(self, column: usize) -> Word {
        match column {
            0..3 => self.row().texts[column],
            _ if self.flags() & RARE == 0 => 0,
            _ => {
                let rare = &self.menus.table.rare;
                let found = rare.binary_search_by_key(&(self.at as u32), |it| it.0);
                found.map_or(0, |found| rare[found].1[column - 3])
            }
        }
    }

    #[inline]
    pub(crate) fn name(self) -> &'a str {
        self.text(0).unwrap_or_default()
    }

    pub(crate) fn title(self) -> Option<&'a str> {
        self.text(1)
    }

    pub(crate) fn description(self) -> Option<&'a str> {
        self.text(2)
    }

    pub(crate) fn markdown(self) -> Option<&'a str> {
        self.text(3)
    }

    pub(crate) fn sort_text(self) -> Option<&'a str> {
        self.text(4)
    }

    fn value(self) -> usize {
        usize::from(self.row().value) * 2
    }

    pub(crate) fn snippet(self) -> &'a str {
        self.menus.text(self.value())
    }

    /// Its first value as JSON; empty where that is what the snippet inserts.
    pub(crate) fn starter(self) -> &'a str {
        self.menus.text(self.value() + 1)
    }

    #[inline]
    pub(crate) fn flags(self) -> u8 {
        self.row().flags
    }
}
