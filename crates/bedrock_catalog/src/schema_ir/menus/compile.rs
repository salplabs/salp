//! Writes the table of [`super`].
//!
//! Compile-only, so its functions are `#[inline]`: see `salp_bedrock_bundle`.

use super::*;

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
#[inline]
pub(crate) fn pack_version([major, minor, patch]: [u32; 3]) -> Option<u32> {
    (major < 1 << 8 && minor < 1 << 12 && patch < 1 << 12)
        .then_some(major << 24 | minor << 12 | patch)
}

/// A signed distance as a small number.
#[inline]
fn folded(distance: u32) -> u32 {
    distance << 1 ^ ((distance as i32) >> 31) as u32
}

fn pack(out: &mut Vec<u8>, column: impl IntoIterator<Item = u32>) {
    for mut number in column {
        while number > 127 {
            out.push(number as u8 | 128);
            number >>= 7;
        }
        out.push(number as u8);
    }
}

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
#[inline]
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

impl Columns {
    /// The table's bytes, to follow its chunk's.
    #[inline]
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
