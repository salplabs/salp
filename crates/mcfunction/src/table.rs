//! The compiled command catalog: one flat table, read in place.
//!
//! Every column is an array of little-endian `u16` rows. A row names strings,
//! lists and rows of other columns by index, and equal strings, lists and
//! metadata rows are stored once, so equal ids mean equal contents.
//! [`Table::load`] checks every index, and reads need no further checks.

use salp_bedrock_data::DataBytes;

/// Changes with the table's layout.
const VERSION: u32 = 3;
/// An absent optional id.
pub(crate) const NONE: u16 = u16::MAX;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Column {
    /// Where each string ends in the text, as a low and a high half. String 0
    /// is empty.
    Strings,
    /// Where each list ends in `Items`. List 0 is empty.
    Lists,
    /// Strings of the lists.
    Items,
    /// A list of `requires` objects as JSON, which must all hold. Condition 0
    /// always does.
    Conditions,
    /// The names of commands and subcommands in order: the name, the first of
    /// the commands and their count, and the same of the subcommands.
    Names,
    /// A hash table over `Names` with linear probing; see [`Table::name`].
    Slots,
    /// Command definitions by name, then subcommands by name, those of one name
    /// in catalog order: name, description, first argument, arguments, condition
    /// and base command.
    Commands,
    /// Names of base commands that have subcommands, and when.
    Groups,
    /// Name, description, type and flags, and extras.
    Arguments,
    /// What few arguments have; see [`extra`]. Row 0 has nothing.
    Extras,
    /// Values, then label, detail, kind, insert text, its format, sort text.
    Completions,
    /// Type names in order and the completion of each.
    Types,
    /// Completions of the selector bases.
    Bases,
    /// First argument and count of each run of selector arguments.
    Selectors,
    /// Distinct `schemaReference` and `keyReference` strings.
    References,
    /// Distinct `salpReference` query lists, as JSON.
    Queries,
}
use Column::*;

pub(crate) const COLUMNS: usize = 16;

/// The fields of an `Extras` row.
pub(crate) mod extra {
    pub const VALUES: usize = 0;
    pub const SCHEMA_REFERENCE: usize = 1;
    pub const KEY_REFERENCE: usize = 2;
    pub const QUERIES: usize = 3;
    pub const MULTIPLE_INSTANCES: usize = 4;
    pub const COMPLETION: usize = 5;
    pub const FIRST_FIELD: usize = 6;
    pub const FIELDS: usize = 7;
    pub const VALUE_TYPE: usize = 8;
    /// The name of a `$custom` type nothing defines.
    pub const CUSTOM: usize = 9;
    pub const CONDITION: usize = 10;
}

/// What a field holds: a row of a column, maybe [`NONE`], or a plain number.
enum Field {
    Id(Column),
    Maybe(Column),
    Plain,
}
use Field::*;

const FIELDS: [&[Field]; COLUMNS] = [
    &[Plain, Plain],
    &[Plain],
    &[Id(Strings)],
    &[Id(Lists)],
    &[Id(Strings), Plain, Plain, Plain, Plain],
    &[Maybe(Names)],
    &[
        Id(Names),
        Id(Strings),
        Plain,
        Plain,
        Id(Conditions),
        Maybe(Names),
    ],
    &[Id(Names), Id(Conditions)],
    &[Id(Strings), Id(Strings), Plain, Id(Extras)],
    &[
        Id(Lists),
        Maybe(References),
        Maybe(References),
        Maybe(Queries),
        Maybe(Strings),
        Maybe(Completions),
        Plain,
        Plain,
        Maybe(Strings),
        Maybe(Strings),
        Id(Conditions),
    ],
    &[
        Id(Lists),
        Maybe(Strings),
        Maybe(Strings),
        Maybe(Strings),
        Maybe(Strings),
        Maybe(Strings),
        Maybe(Strings),
    ],
    &[Id(Strings), Id(Completions)],
    &[Id(Completions)],
    &[Plain, Plain],
    &[Id(Strings)],
    &[Id(Strings)],
];

/// Fields that start a run of another column, whose length is the next field.
const RUNS: [(Column, usize, Column); 5] = [
    (Names, 1, Commands),
    (Names, 3, Commands),
    (Commands, 2, Arguments),
    (Extras, extra::FIRST_FIELD, Arguments),
    (Selectors, 0, Arguments),
];

/// The version, then the rows of each column.
const HEADER: usize = 4 * (1 + COLUMNS);

#[derive(Clone)]
pub(crate) struct Table {
    /// The rows that binding a command reads, resolved once. They borrow from
    /// `bytes`: private fields and accessors must not hand them out for longer.
    hot: Hot<'static>,
    bytes: DataBytes,
    /// Where each column starts, then where the text does.
    starts: [u32; COLUMNS + 1],
    rows: [u32; COLUMNS],
}

#[derive(Clone, Copy, Default)]
pub(crate) struct Hot<'a> {
    pub names: &'a [[u8; 10]],
    pub commands: &'a [[u8; 12]],
    pub arguments: &'a [[u8; 8]],
    pub extras: &'a [[u8; 22]],
    slots: &'a [[u8; 2]],
    ends: &'a [[u8; 4]],
    lists: &'a [[u8; 2]],
    items: &'a [[u8; 2]],
    text: &'a [u8],
}

impl std::fmt::Debug for Table {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "Table({} commands)", self.rows(Commands))
    }
}

impl Table {
    /// The table in `bytes`, or `None` when they are not one of this version.
    pub(crate) fn load(bytes: DataBytes) -> Option<Self> {
        let word = |at: usize| {
            let bytes = bytes.get(at..at + 4)?;
            Some(u32::from_le_bytes(bytes.try_into().ok()?))
        };
        if word(0)? != VERSION {
            return None;
        }
        let mut starts = [0; COLUMNS + 1];
        let mut rows = [0; COLUMNS];
        let mut at = HEADER;
        for column in 0..COLUMNS {
            starts[column] = at as u32;
            rows[column] = word(4 + 4 * column)?;
            let size = (rows[column] as usize).checked_mul(2 * FIELDS[column].len())?;
            at = at.checked_add(size).filter(|&end| end <= bytes.len())?;
        }
        starts[COLUMNS] = at as u32;
        let mut table = Self {
            hot: Hot::default(),
            bytes,
            starts,
            rows,
        };
        // SAFETY: the bytes are behind an `Arc` that `table` and each of its
        // clones hold for as long as they have this, and nothing changes or
        // moves them. `hot` hands them out for a borrow of the table only.
        let bytes: &'static [u8] = unsafe { &*std::ptr::from_ref::<[u8]>(&table.bytes) };
        table.hot = Hot {
            names: rows_in(bytes, &starts, Names),
            commands: rows_in(bytes, &starts, Commands),
            arguments: rows_in(bytes, &starts, Arguments),
            extras: rows_in(bytes, &starts, Extras),
            slots: rows_in(bytes, &starts, Slots),
            ends: rows_in(bytes, &starts, Strings),
            lists: rows_in(bytes, &starts, Lists),
            items: rows_in(bytes, &starts, Items),
            text: &bytes[at..],
        };
        table.check().then_some(table)
    }

    #[inline]
    pub(crate) fn hot(&self) -> &Hot<'_> {
        &self.hot
    }

    fn check(&self) -> bool {
        let Ok(text) = std::str::from_utf8(self.hot.text) else {
            return false;
        };
        let mut end = 0;
        for next in self.hot.ends {
            let next = u32::from_le_bytes(*next) as usize;
            if next < end || !text.is_char_boundary(next) {
                return false;
            }
            end = next;
        }
        let mut item = 0;
        for id in 0..self.rows(Lists) {
            let next = self.get(Lists, id, 0);
            if next < item {
                return false;
            }
            item = next;
        }
        // The rows other columns fall back to.
        let first = [Strings, Lists, Conditions, Extras];
        end == text.len()
            && usize::from(item) == self.rows(Items)
            && first.iter().all(|&column| self.rows(column) > 0)
            && (0..COLUMNS).all(|column| self.check_ids(column))
            && self.rows(Slots).is_power_of_two()
            && RUNS.iter().all(|&(column, field, target)| {
                (0..self.rows(column)).all(|row| {
                    let first = usize::from(self.get(column, row, field));
                    let count = usize::from(self.get(column, row, field + 1));
                    first + count <= self.rows(target)
                })
            })
    }

    /// The ids or numbers in one field of every row.
    fn field(&self, column: usize, field: usize) -> impl Iterator<Item = u16> + '_ {
        let rows = self.starts[column] as usize..self.starts[column + 1] as usize;
        self.bytes[rows]
            .chunks_exact(2 * FIELDS[column].len())
            .map(move |row| u16::from_le_bytes([row[2 * field], row[2 * field + 1]]))
    }

    fn check_ids(&self, column: usize) -> bool {
        FIELDS[column].iter().enumerate().all(|(at, field)| {
            let (target, optional) = match field {
                Id(target) => (*target, false),
                Maybe(target) => (*target, true),
                Plain => return true,
            };
            let limit = self.rows(target);
            self.field(column, at)
                .all(|id| usize::from(id) < limit || optional && id == NONE)
        })
    }

    #[cfg(test)]
    pub(crate) fn shares_bytes_with(&self, other: &Self) -> bool {
        std::ptr::eq(self.bytes.as_ptr(), other.bytes.as_ptr())
    }

    #[inline]
    pub(crate) fn rows(&self, column: Column) -> usize {
        self.rows[column as usize] as usize
    }

    #[inline]
    pub(crate) fn get(&self, column: Column, row: usize, field: usize) -> u16 {
        let width = FIELDS[column as usize].len();
        let at = self.starts[column as usize] as usize + 2 * (row * width + field);
        let word = &self.bytes[at..at + 2];
        u16::from_le_bytes([word[0], word[1]])
    }

    /// The row of `Names` that holds `name`, or [`NONE`].
    pub(crate) fn name(&self, name: &str) -> u16 {
        let slots = self.hot.slots;
        let first = hash(name);
        // Tables have free slots; the bound is for damaged ones.
        for step in 0..slots.len() {
            let id = u16::from_le_bytes(slots[(first + step) & (slots.len() - 1)]);
            if id == NONE || self.string(field(&self.hot.names[usize::from(id)], 0)) == name {
                return id;
            }
        }
        NONE
    }

    #[inline]
    pub(crate) fn string(&self, id: u16) -> &str {
        let Hot { ends, text, .. } = self.hot;
        let end = |id: usize| u32::from_le_bytes(ends[id]) as usize;
        let id = usize::from(id);
        let start = if id == 0 { 0 } else { end(id - 1) };
        let bytes = &text[start..end(id)];
        // SAFETY: `check`, which `load` runs, found the text to be UTF-8 and
        // every end to be a character boundary in it.
        unsafe { std::str::from_utf8_unchecked(bytes) }
    }

    pub(crate) fn maybe_string(&self, id: u16) -> Option<&str> {
        (id != NONE).then(|| self.string(id))
    }

    #[inline]
    pub(crate) fn list(&self, id: u16) -> Values<'_> {
        let Hot { lists, items, .. } = self.hot;
        let end = |id: usize| usize::from(u16::from_le_bytes(lists[id]));
        let items = match usize::from(id) {
            0 => &[],
            id => &items[end(id - 1)..end(id)],
        };
        Values { table: self, items }
    }
}

/// Where the search for `name` starts, before wrapping. It reads no more than a
/// command name has, as a typed word can be a whole JSON argument.
fn hash(name: &str) -> usize {
    let bytes = name.as_bytes();
    let mut hash = bytes.len() as u32;
    for byte in &bytes[..bytes.len().min(24)] {
        hash = (hash ^ u32::from(*byte)).wrapping_mul(0x0100_0193);
    }
    (hash ^ (hash >> 15)) as usize
}

fn rows_in<'a, const N: usize>(
    bytes: &'a [u8],
    starts: &[u32; COLUMNS + 1],
    column: Column,
) -> &'a [[u8; N]] {
    debug_assert_eq!(N, 2 * FIELDS[column as usize].len());
    let column = column as usize;
    bytes[starts[column] as usize..starts[column + 1] as usize]
        .as_chunks()
        .0
}

/// Field `field` of a row.
#[inline]
pub(crate) fn field(row: &[u8], field: usize) -> u16 {
    u16::from_le_bytes([row[2 * field], row[2 * field + 1]])
}

/// The strings of one list, in order.
#[derive(Clone)]
pub struct Values<'a> {
    table: &'a Table,
    items: &'a [[u8; 2]],
}

impl<'a> Values<'a> {
    #[inline]
    pub fn is_empty(&self) -> bool {
        self.items.is_empty()
    }

    pub fn contains(&self, value: &str) -> bool {
        self.clone().any(|item| item == value)
    }
}

impl<'a> Iterator for Values<'a> {
    type Item = &'a str;

    #[inline]
    fn next(&mut self) -> Option<&'a str> {
        let (id, items) = self.items.split_first()?;
        self.items = items;
        Some(self.table.string(u16::from_le_bytes(*id)))
    }

    fn size_hint(&self) -> (usize, Option<usize>) {
        (self.items.len(), Some(self.items.len()))
    }
}

impl std::fmt::Debug for Values<'_> {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_list().entries(self.clone()).finish()
    }
}

/// A table being compiled.
#[derive(Default)]
pub(crate) struct Builder {
    columns: [Vec<u16>; COLUMNS],
    text: String,
    strings: std::collections::HashMap<String, u16>,
    lists: std::collections::HashMap<Vec<u16>, u16>,
    /// Something did not fit a `u16`.
    full: bool,
}

impl Builder {
    pub(crate) fn new() -> Self {
        let mut builder = Self::default();
        builder.string("");
        builder.list(&[]);
        builder.row(Conditions, &[0]);
        builder
    }

    fn id(&mut self, value: usize) -> u16 {
        match u16::try_from(value) {
            Ok(id) if id != NONE => id,
            _ => {
                self.full = true;
                0
            }
        }
    }

    pub(crate) fn string(&mut self, value: &str) -> u16 {
        if let Some(&id) = self.strings.get(value) {
            return id;
        }
        self.text.push_str(value);
        let end = self.text.len() as u32;
        let id = self.push(Strings, &[end as u16, (end >> 16) as u16]);
        self.strings.insert(value.to_owned(), id);
        id
    }

    pub(crate) fn list(&mut self, items: &[u16]) -> u16 {
        if let Some(&id) = self.lists.get(items) {
            return id;
        }
        self.columns[Items as usize].extend_from_slice(items);
        let end = self.id(self.columns[Items as usize].len());
        let id = self.push(Lists, &[end]);
        self.lists.insert(items.to_vec(), id);
        id
    }

    pub(crate) fn push(&mut self, column: Column, row: &[u16]) -> u16 {
        let width = FIELDS[column as usize].len();
        debug_assert_eq!(row.len(), width);
        let id = self.id(self.columns[column as usize].len() / width);
        self.columns[column as usize].extend_from_slice(row);
        id
    }

    /// The row equal to `row`, added if there is none.
    pub(crate) fn row(&mut self, column: Column, row: &[u16]) -> u16 {
        let found = self.columns[column as usize]
            .chunks_exact(row.len())
            .position(|found| found == row);
        match found {
            Some(id) => self.id(id),
            None => self.push(column, row),
        }
    }

    pub(crate) fn extra(&self, row: u16) -> [u16; extra::CONDITION + 1] {
        let width = extra::CONDITION + 1;
        let start = usize::from(row) * width;
        self.columns[Extras as usize][start..start + width]
            .try_into()
            .expect("a whole row")
    }

    /// Add the names, in order, and what finds them.
    pub(crate) fn names(&mut self, names: &[(&str, [u16; 4])]) {
        let mut slots = vec![NONE; (2 * names.len() + 1).next_power_of_two()];
        for (row, &(name, [first, count, first_sub, subs])) in names.iter().enumerate() {
            let string = self.string(name);
            self.push(Names, &[string, first, count, first_sub, subs]);
            let mut slot = hash(name) & (slots.len() - 1);
            while slots[slot] != NONE {
                slot = (slot + 1) & (slots.len() - 1);
            }
            slots[slot] = self.id(row);
        }
        self.columns[Slots as usize] = slots;
    }

    /// The start and length of a run of arguments, added if there is none.
    pub(crate) fn arguments(&mut self, rows: &[[u16; 4]]) -> [u16; 2] {
        let (stored, _) = self.columns[Arguments as usize].as_chunks();
        let found = (0..stored.len()).find(|&start| stored[start..].starts_with(rows));
        let start = self.id(found.unwrap_or(stored.len()));
        if found.is_none() {
            self.columns[Arguments as usize].extend(rows.iter().flatten());
        }
        [start, self.id(rows.len())]
    }

    /// The table's bytes, or `None` when it has too much for its indices.
    pub(crate) fn finish(self) -> Option<Vec<u8>> {
        let mut bytes = VERSION.to_le_bytes().to_vec();
        for (column, fields) in self.columns.iter().zip(FIELDS) {
            bytes.extend(((column.len() / fields.len()) as u32).to_le_bytes());
        }
        for word in self.columns.iter().flatten() {
            bytes.extend(word.to_le_bytes());
        }
        bytes.extend(self.text.as_bytes());
        (!self.full).then_some(bytes)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn bytes() -> Vec<u8> {
        crate::compiled::compile_table(
            r#"{"$completion":{"types":{"string":{"values":["é"]}},"selectorBases":[{"label":"@a"}]},"vanilla":[{
                "selectorArguments":[{"argumentName":"tag","type":"string","requires":{"targetVersion":[">=","1.20.0"]}}],
                "commands":[{"commandName":"say","arguments":[{"type":"$x"},{"type":"string","additionalData":{"schemaReference":"a.json"}}]}],
                "subcommands":[{"commandName":"say","commands":[{"commandName":"loud"}]}]}]}"#,
        )
        .unwrap()
    }

    /// Reads all that `table` names, which must not panic.
    fn read(table: &Table) {
        for (column, fields) in FIELDS.iter().enumerate() {
            for (at, field) in fields.iter().enumerate() {
                for id in table.field(column, at) {
                    let length = match field {
                        Id(Strings) => table.string(id).len(),
                        Maybe(Strings) => table.maybe_string(id).map_or(0, str::len),
                        Id(Lists) => table.list(id).map(str::len).sum(),
                        _ => 0,
                    };
                    assert!(length <= table.bytes.len() * table.rows(Items).max(1));
                }
            }
        }
    }

    #[test]
    fn truncated_tables_do_not_load() {
        let bytes = bytes();
        read(&Table::load(bytes.clone().into()).unwrap());
        for end in 0..bytes.len() {
            assert!(Table::load(bytes[..end].to_vec().into()).is_none(), "{end}");
        }
    }

    #[test]
    fn damaged_tables_fail_to_load_or_stay_in_bounds() {
        let bytes = bytes();
        let mut rejected = 0;
        for at in 0..bytes.len() {
            for flip in [1, 0x80, 0xff] {
                let mut damaged = bytes.clone();
                damaged[at] ^= flip;
                match Table::load(damaged.into()) {
                    Some(table) => read(&table),
                    None => rejected += 1,
                }
            }
        }
        assert!(rejected > bytes.len(), "{rejected} of {}", 3 * bytes.len());
    }
}
