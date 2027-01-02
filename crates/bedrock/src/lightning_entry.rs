//! One file's extracted lightning-cache facts as a single arena record.
//!
//! Every string an entry holds (cache keys, JSON pointers, values) lives once
//! in `text`, or, when a value is exactly the file's text at its row's
//! range, in the file's shared source; rows and each key's sorted, distinct
//! values are spans into those. An entry is three allocations however many
//! rows it has, and lends out borrowed views instead of owned strings.

use salp_revision::Revision;
use std::borrow::Cow;
use std::collections::BTreeMap;
use std::ops::Range;

use salp_bedrock_catalog::{SchemaIndexValue, PARENT_KEY};
use salp_syntax::Span;
use serde_json::Value;

/// The hash of a path that an import tested. A collision only causes an
/// unaffected script to be read again.
pub(crate) fn import_probe(path: &str) -> u32 {
    use std::hash::{BuildHasher, BuildHasherDefault};
    let hash = BuildHasherDefault::<salp_syntax::FastHasher>::default().hash_one(path);
    (hash ^ (hash >> 32)) as u32
}

/// A span's start with this bit set is into the entry's `source`.
const IN_SOURCE: u32 = 1 << 31;

/// The range of a row without one. Sources end before it.
const NO_RANGE: Span = Span::new(u32::MAX, u32::MAX);

/// JSON Schema constraints for indexed names, by cache key then name. Stored
/// as schema objects (not JSON text) so projection does not re-parse.
pub(crate) type ValueSchemas = BTreeMap<String, BTreeMap<String, Value>>;

#[derive(Debug, Clone, Default)]
pub struct LightningFileEntry {
    /// A definition's name, borrowed from the catalog for indexed files.
    pub file_type: Cow<'static, str>,
    text: Box<str>,
    /// The file's source, shared with it, when a value's span is into it.
    source: Option<Revision>,
    /// Columns end to end, so a file pays for one allocation: each row's
    /// path, each row's value, the sorted cache keys' names, every key's
    /// sorted distinct values, then each row's range unless none has one.
    spans: Box<[Span]>,
    /// Each row's key, which key-filtered scans read alone, then the end of
    /// each key's run of distinct values, then the [`import_probe`] hashes of a
    /// script.
    numbers: Box<[u32]>,
    rows: u32,
    keys: u32,
    /// Few files have any of these.
    extra: Option<Box<Extra>>,
    /// Each key's rows by value and by path, for lookups that would scan.
    row_index: RowIndex,
}

// Every indexed file holds one.
const _: () = assert!(std::mem::size_of::<LightningFileEntry>() <= 128);

#[derive(Debug, Clone, Default, PartialEq, Eq)]
struct Extra {
    schemas: ValueSchemas,
    resolved_texture_paths: Vec<String>,
    feature_group_texture_paths: Vec<String>,
}

impl Extra {
    fn boxed(self) -> Option<Box<Self>> {
        (self != Self::default()).then(|| Box::new(self))
    }
}

/// Each cache key's rows, sorted by value and by path, built the first time
/// a lookup reads them. Rows never change once an entry is built, so the
/// index is shared by every query that reads the entry and takes no part in
/// equality.
#[derive(Debug, Default, Clone)]
struct RowIndex(std::sync::OnceLock<Box<RowOrders>>);

#[derive(Debug, Clone)]
struct RowOrders {
    /// `by_value[starts[k]..starts[k + 1]]` are key `k`'s rows.
    starts: Box<[u32]>,
    /// Within a key, rows by value, then in row order.
    by_value: Box<[u32]>,
    /// Within a key, rows by path, then in row order.
    by_path: Box<[u32]>,
}

/// One emitted cache value and the JSON pointer that emitted it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Row<'e> {
    pub cache_key: &'e str,
    pub path: &'e str,
    pub value: &'e str,
    pub range: Option<Range<usize>>,
}

impl Row<'_> {
    #[cfg(test)]
    pub(crate) fn to_index_value(&self) -> SchemaIndexValue {
        SchemaIndexValue {
            range: self.range.clone(),
            cache_key: self.cache_key.to_owned(),
            path: self.path.to_owned(),
            value: self.value.to_owned(),
        }
    }
}

/// One cache key's distinct values, sorted.
#[derive(Debug, Clone, Copy)]
pub struct Values<'e> {
    entry: &'e LightningFileEntry,
    spans: &'e [Span],
}

impl<'e> Values<'e> {
    pub fn len(self) -> usize {
        self.spans.len()
    }

    pub fn is_empty(self) -> bool {
        self.spans.is_empty()
    }

    pub fn get(self, index: usize) -> Option<&'e str> {
        self.spans.get(index).map(|span| self.entry.text(*span))
    }

    pub fn first(self) -> Option<&'e str> {
        self.get(0)
    }

    pub fn iter(self) -> impl DoubleEndedIterator<Item = &'e str> + ExactSizeIterator + Clone + 'e {
        self.into_iter()
    }

    /// Whether `value` is one of these; the values are sorted.
    pub fn contains(self, value: &str) -> bool {
        self.spans
            .binary_search_by(|span| self.entry.text(*span).cmp(value))
            .is_ok()
    }

    /// The contiguous run of sorted values beginning with this prefix.
    pub(crate) fn with_prefix(self, prefix: &str) -> Self {
        let start = self
            .spans
            .partition_point(|span| self.entry.text(*span) < prefix);
        let rest = &self.spans[start..];
        let count = rest.partition_point(|span| self.entry.text(*span).starts_with(prefix));
        Self {
            entry: self.entry,
            spans: &rest[..count],
        }
    }

    pub fn to_vec(self) -> Vec<String> {
        self.iter().map(str::to_owned).collect()
    }
}

#[derive(Clone)]
pub struct ValueIter<'e> {
    entry: &'e LightningFileEntry,
    spans: std::slice::Iter<'e, Span>,
}

impl<'e> Iterator for ValueIter<'e> {
    type Item = &'e str;
    fn next(&mut self) -> Option<Self::Item> {
        self.spans.next().map(|span| self.entry.text(*span))
    }
    fn size_hint(&self) -> (usize, Option<usize>) {
        self.spans.size_hint()
    }
}
impl DoubleEndedIterator for ValueIter<'_> {
    fn next_back(&mut self) -> Option<Self::Item> {
        self.spans.next_back().map(|span| self.entry.text(*span))
    }
}
impl ExactSizeIterator for ValueIter<'_> {}

impl<'e> IntoIterator for Values<'e> {
    type Item = &'e str;
    type IntoIter = ValueIter<'e>;

    fn into_iter(self) -> Self::IntoIter {
        ValueIter {
            entry: self.entry,
            spans: self.spans.iter(),
        }
    }
}

/// `span`'s text: in `text`, or in `source` when it is marked.
fn resolve<'a>(text: &'a str, source: Option<&'a Revision>, span: Span) -> &'a str {
    if span.start & IN_SOURCE != 0 {
        let start = (span.start & !IN_SOURCE) as usize;
        source
            .map(|source| source.slice(start..span.end as usize))
            .unwrap_or_default()
    } else {
        &text[span.start as usize..span.end as usize]
    }
}

/// Order equal texts by row so duplicate paths and values retain source order.
fn sort_by_text(order: &mut [u32], spans: &[Span], text: &str, source: Option<&Revision>) {
    let value = |row: u32| resolve(text, source, spans[row as usize]);
    order.sort_unstable_by(|&a, &b| value(a).cmp(value(b)).then(a.cmp(&b)));
}

/// Import probes are compared too, because scripts with unresolved imports can
/// have equal rows but depend on different files. Of `source`, only the values
/// that rows refer to are compared.
impl PartialEq for LightningFileEntry {
    fn eq(&self, other: &Self) -> bool {
        let texts = |entry: &Self| entry.spans.len() - entry.row_ranges().len();
        self.file_type == other.file_type
            && self.rows == other.rows
            && self.keys == other.keys
            && self.numbers == other.numbers
            && self.row_ranges() == other.row_ranges()
            && self.extra == other.extra
            && self.spans[..texts(self)]
                .iter()
                .zip(&other.spans[..texts(other)])
                .all(|(a, b)| self.text(*a) == other.text(*b))
    }
}
impl Eq for LightningFileEntry {}

impl LightningFileEntry {
    /// An entry of `file_type` holding `rows`, in order.
    #[cfg(test)]
    pub(crate) fn from_rows(
        file_type: impl Into<Cow<'static, str>>,
        rows: impl IntoIterator<Item = SchemaIndexValue>,
    ) -> Self {
        let mut builder = EntryBuilder::default();
        for row in rows {
            builder.push(&row.cache_key, &row.path, &row.value, row.range);
        }
        builder.finish(file_type, BTreeMap::new())
    }

    /// An entry of `file_type` whose cache data is `data`, without rows.
    pub fn from_data<K: AsRef<str>, V: AsRef<str>>(
        file_type: impl Into<Cow<'static, str>>,
        data: impl IntoIterator<Item = (K, impl IntoIterator<Item = V>)>,
    ) -> Self {
        let mut builder = EntryBuilder::default();
        for (key, values) in data {
            let key = builder.key(key.as_ref());
            for value in values {
                let value = builder.write(value.as_ref());
                builder.data.push((key, value));
            }
        }
        builder.finish(file_type, BTreeMap::new())
    }

    /// An entry with both `data` and `rows`; its cache data is their union.
    #[cfg(test)]
    pub(crate) fn from_parts<K: AsRef<str>, V: AsRef<str>>(
        file_type: impl Into<Cow<'static, str>>,
        data: impl IntoIterator<Item = (K, impl IntoIterator<Item = V>)>,
        rows: impl IntoIterator<Item = SchemaIndexValue>,
    ) -> Self {
        let mut builder = EntryBuilder::default();
        for (key, values) in data {
            let key = builder.key(key.as_ref());
            for value in values {
                let value = builder.write(value.as_ref());
                builder.data.push((key, value));
            }
        }
        for row in rows {
            builder.push(&row.cache_key, &row.path, &row.value, row.range);
        }
        builder.finish(file_type, BTreeMap::new())
    }

    fn text(&self, span: Span) -> &str {
        resolve(&self.text, self.source.as_ref(), span)
    }

    fn row_keys(&self) -> &[u32] {
        &self.numbers[..self.rows as usize]
    }

    fn row_paths(&self) -> &[Span] {
        &self.spans[..self.rows as usize]
    }

    fn row_values(&self) -> &[Span] {
        let rows = self.rows as usize;
        &self.spans[rows..2 * rows]
    }

    fn key_names(&self) -> &[Span] {
        let start = 2 * self.rows as usize;
        &self.spans[start..start + self.keys as usize]
    }

    /// Where each key's distinct values end, among all keys' values.
    fn data_ends(&self) -> &[u32] {
        &self.numbers[self.rows as usize..][..self.keys as usize]
    }

    /// The sorted [`import_probe`] hashes of the paths that this script's
    /// imports tested. They include missing files that would take precedence
    /// over the imported one.
    pub(crate) fn import_probes(&self) -> &[u32] {
        &self.numbers[self.rows as usize + self.keys as usize..]
    }

    /// Where the keys' distinct values start in `spans`.
    fn data_start(&self) -> usize {
        2 * self.rows as usize + self.keys as usize
    }

    /// Empty when no row has a range.
    fn row_ranges(&self) -> &[Span] {
        let data = self.data_ends().last().map_or(0, |end| *end as usize);
        &self.spans[self.data_start() + data..]
    }

    /// See [`ValueSchemas`].
    pub(crate) fn schemas(&self) -> Option<&ValueSchemas> {
        self.extra.as_ref().map(|extra| &extra.schemas)
    }

    /// Concrete texture assets derived from this entry's raw texture keys.
    /// Kept separate from the cache data so a refresh can safely replace
    /// derived state.
    pub(crate) fn resolved_texture_paths(&self) -> &[String] {
        self.extra
            .as_ref()
            .map_or(&[], |extra| &extra.resolved_texture_paths)
    }

    /// Derived texture paths that belong in a feature graph. Aggregate catalog
    /// entries can retain their cache values without leaking every asset.
    pub(crate) fn feature_group_texture_paths(&self) -> &[String] {
        self.extra
            .as_ref()
            .map_or(&[], |extra| &extra.feature_group_texture_paths)
    }

    /// Replace both derived texture lists.
    pub(crate) fn set_texture_paths(&mut self, resolved: Vec<String>, feature_group: Vec<String>) {
        let mut extra = self
            .extra
            .take()
            .map_or_else(Extra::default, |extra| *extra);
        extra.resolved_texture_paths = resolved;
        extra.feature_group_texture_paths = feature_group;
        self.extra = extra.boxed();
    }

    /// Bytes this entry's own text holds, beside the source it shares.
    #[cfg(test)]
    pub(crate) fn owned_text_len(&self) -> usize {
        self.text.len()
    }

    fn key_index(&self, key: &str) -> Option<u32> {
        self.key_names()
            .binary_search_by(|name| self.text(*name).cmp(key))
            .ok()
            .map(|position| position as u32)
    }

    fn row_at(&self, index: usize) -> Row<'_> {
        Row {
            cache_key: self.text(self.key_names()[self.row_keys()[index] as usize]),
            path: self.text(self.row_paths()[index]),
            value: self.text(self.row_values()[index]),
            range: self
                .row_ranges()
                .get(index)
                .filter(|range| **range != NO_RANGE)
                .map(|range| range.start as usize..range.end as usize),
        }
    }

    /// `key`'s distinct values, sorted; `None` when no row has the key.
    pub fn data(&self, key: &str) -> Option<Values<'_>> {
        let position = self.key_index(key)? as usize;
        Some(self.key_values(position))
    }

    fn key_values(&self, key: usize) -> Values<'_> {
        let ends = self.data_ends();
        let start = key.checked_sub(1).map_or(0, |before| ends[before]);
        let data = self.data_start();
        Values {
            entry: self,
            spans: &self.spans[data + start as usize..data + ends[key] as usize],
        }
    }

    /// Every cache key, sorted, with its values.
    pub(crate) fn data_groups(&self) -> impl Iterator<Item = (&str, Values<'_>)> + '_ {
        self.key_names()
            .iter()
            .enumerate()
            .map(|(key, name)| (self.text(*name), self.key_values(key)))
    }

    /// What the file's definitions of `identifier` inherit from. A definition
    /// writes its name and its parent in one place, `name:parent`.
    pub(crate) fn parents(&self, identifier: &str) -> Vec<&str> {
        if self.data(PARENT_KEY).is_none() {
            return Vec::new();
        }
        let text = |row: u32, texts: &[Span]| self.text(texts[row as usize]);
        let definitions = self.rows_with_value("identifier", identifier).iter();
        definitions
            .flat_map(|&row| self.rows_under(PARENT_KEY, text(row, self.row_paths()))[0])
            .map(|&row| text(row, self.row_values()))
            .collect()
    }

    /// Where each parent is written, and its name.
    pub(crate) fn parent_rows(&self) -> impl Iterator<Item = (&str, &str)> + '_ {
        self.rows_for_key(PARENT_KEY)
            .map(|row| (row.path, row.value))
    }

    /// Whether `other` has the same file type, cache data and parents; other
    /// rows and derived texture paths are not compared.
    pub(crate) fn same_data(&self, other: &Self) -> bool {
        self.file_type == other.file_type
            && self.keys == other.keys
            && self.data_groups().zip(other.data_groups()).all(
                |((key, values), (other_key, other_values))| {
                    key == other_key
                        && values.len() == other_values.len()
                        && values.iter().eq(other_values.iter())
                },
            )
            && self.parent_rows().eq(other.parent_rows())
    }

    /// The cache data as owned lists, for consumers outside the index.
    pub(crate) fn data_map(&self) -> BTreeMap<String, Vec<String>> {
        self.data_groups()
            .map(|(key, values)| (key.to_owned(), values.to_vec()))
            .collect()
    }

    pub fn rows(&self) -> impl ExactSizeIterator<Item = Row<'_>> + DoubleEndedIterator + '_ {
        (0..self.rows as usize).map(|index| self.row_at(index))
    }

    /// Rows whose cache key is `key`, in extraction order.
    pub(crate) fn rows_for_key(&self, key: &str) -> impl Iterator<Item = Row<'_>> + '_ {
        self.row_indices_for_key(key)
            .map(|index| self.row_at(index))
    }

    /// The indexes of `key`'s rows, in row order. An absent key yields none
    /// without a scan; otherwise only the dense `row_keys` array is read.
    pub(crate) fn row_indices_for_key(&self, key: &str) -> impl Iterator<Item = usize> + '_ {
        let target = self.key_index(key);
        let keys = if target.is_some() {
            self.row_keys()
        } else {
            &[]
        };
        keys.iter()
            .enumerate()
            .filter_map(move |(index, &row_key)| (Some(row_key) == target).then_some(index))
    }

    fn row_orders(&self) -> &RowOrders {
        self.row_index.0.get_or_init(|| {
            let mut starts = vec![0u32; self.keys as usize + 1];
            for &key in self.row_keys().iter() {
                starts[key as usize + 1] += 1;
            }
            for key in 0..self.keys as usize {
                starts[key + 1] += starts[key];
            }
            let mut next = starts.clone();
            let mut grouped = vec![0u32; self.rows as usize];
            for (index, &key) in self.row_keys().iter().enumerate() {
                let slot = &mut next[key as usize];
                grouped[*slot as usize] = index as u32;
                *slot += 1;
            }
            let mut by_value = grouped.clone();
            let mut by_path = grouped;
            let source = self.source.as_ref();
            for key in 0..self.keys as usize {
                let range = starts[key] as usize..starts[key + 1] as usize;
                sort_by_text(
                    &mut by_value[range.clone()],
                    self.row_values(),
                    &self.text,
                    source,
                );
                sort_by_text(&mut by_path[range], self.row_paths(), &self.text, source);
            }
            Box::new(RowOrders {
                starts: starts.into(),
                by_value: by_value.into(),
                by_path: by_path.into(),
            })
        })
    }

    /// `key`'s rows in `order`, or none when no row has the key.
    fn key_rows<'s>(&self, orders: &'s RowOrders, order: &'s [u32], key: &str) -> &'s [u32] {
        let Some(position) = self.key_index(key) else {
            return &[];
        };
        let position = position as usize;
        &order[orders.starts[position] as usize..orders.starts[position + 1] as usize]
    }

    /// The indexes of `key`'s rows whose value is `value`, in row order.
    pub(crate) fn rows_with_value(&self, key: &str, value: &str) -> &[u32] {
        let orders = self.row_orders();
        let rows = self.key_rows(orders, &orders.by_value, key);
        let start = rows.partition_point(|&row| self.text(self.row_values()[row as usize]) < value);
        let end = start
            + rows[start..]
                .partition_point(|&row| self.text(self.row_values()[row as usize]) == value);
        &rows[start..end]
    }

    /// The indexes of `key`'s rows whose path is `scope` or below it
    /// (`scope/...`), as two runs, each in row order within one path.
    pub(crate) fn rows_under(&self, key: &str, scope: &str) -> [&[u32]; 2] {
        let orders = self.row_orders();
        let rows = self.key_rows(orders, &orders.by_path, key);
        let path = |row: u32| self.text(self.row_paths()[row as usize]);
        let exact_start = rows.partition_point(|&row| path(row) < scope);
        let exact_end =
            exact_start + rows[exact_start..].partition_point(|&row| path(row) == scope);
        // Paths below `scope` start with `scope/`, so they sort together.
        let below = |row: u32| {
            let path = path(row);
            path.len() > scope.len()
                && path.as_bytes()[scope.len()] == b'/'
                && path.starts_with(scope)
        };
        let prefix = format!("{scope}/");
        let below_start = rows.partition_point(|&row| path(row) < prefix.as_str());
        let below_end = below_start + rows[below_start..].partition_point(|&row| below(row));
        [&rows[exact_start..exact_end], &rows[below_start..below_end]]
    }

    /// Whether this holds exactly `row`.
    pub(crate) fn has_row(&self, row: &SchemaIndexValue) -> bool {
        let [at, _] = self.rows_under(&row.cache_key, &row.path);
        at.iter().any(|&index| {
            let held = self.row_at(index as usize);
            held.value == row.value && held.range == row.range
        })
    }

    /// These rows after `changes` of the file that none of them is about:
    /// `Some(None)` when no position moves, `None` when one is inside.
    pub(crate) fn moved(&self, changes: &salp_json::TextChanges) -> Option<Option<Self>> {
        // Other ranges are places in a string.
        let of_file: Vec<bool> = self
            .key_names()
            .iter()
            .map(|name| self.text(*name).starts_with("use:"))
            .collect();
        let mut ranges = self.row_ranges().to_vec();
        let mut moved = false;
        for (range, key) in ranges.iter_mut().zip(self.row_keys()) {
            if !of_file[*key as usize] || *range == NO_RANGE {
                continue;
            }
            let place = changes.moved(*range)?;
            moved |= place != *range;
            *range = place;
        }
        Some(moved.then(|| {
            let mut entry = self.clone();
            let start = entry.spans.len() - ranges.len();
            entry.spans[start..].copy_from_slice(&ranges);
            entry
        }))
    }

    /// These rows with those of `rows` in place of those of `old`, all at
    /// `scope` or below: `Some(None)` when they are the same, `None` when only
    /// a full extraction knows their order or keys. With `named`, rows at
    /// `scope` before them stay.
    pub(crate) fn with_rows(
        &self,
        scope: &str,
        named: bool,
        old: &Self,
        rows: &Self,
    ) -> Option<Option<Self>> {
        if old.rows().eq(rows.rows()) {
            return Some(None);
        }
        let paths = self.row_paths();
        let inside = |path: &Span| {
            let rest = self.text(*path).strip_prefix(scope);
            rest.is_some_and(|rest| rest.is_empty() || rest.starts_with('/'))
        };
        let end = paths.iter().rposition(inside)? + 1;
        let start = end.checked_sub(old.row_count())?;
        let mut others = paths[..start].iter();
        if start == end
            || !(start..end).map(|at| self.row_at(at)).eq(old.rows())
            || others.any(|path| inside(path) && !(named && self.text(*path) == scope))
        {
            return None;
        }
        // Texts of replaced rows stay behind until they are half of it all.
        let used = |spans: &[Span]| {
            let own = spans.iter().filter(|span| span.start & IN_SOURCE == 0);
            own.map(|span| span.len()).sum::<u32>() as usize
        };
        let live = used(paths) + used(self.row_values());
        if self.text.len() > 2 * live + 1024 {
            return None;
        }
        let keys = rows
            .key_names()
            .iter()
            .map(|name| self.key_index(rows.text(*name)))
            .collect::<Option<Vec<u32>>>()?;
        let offset = self.text.len() as u32;
        let text = [&*self.text, &*rows.text].concat();
        let added = |spans: &[Span]| -> Vec<Span> {
            let place = |span: &Span| Span::new(span.start + offset, span.end + offset);
            spans.iter().map(place).collect()
        };
        let splice =
            |old: &[Span], new: &[Span]| [&old[..start], &added(new), &old[end..]].concat();
        let new_keys: Vec<u32> = rows
            .row_keys()
            .iter()
            .map(|key| keys[*key as usize])
            .collect();
        let row_keys = [
            &self.row_keys()[..start],
            &new_keys,
            &self.row_keys()[end..],
        ]
        .concat();
        let row_values = splice(self.row_values(), rows.row_values());
        let mut spans = splice(paths, rows.row_paths());
        spans.extend_from_slice(&row_values);
        spans.extend_from_slice(self.key_names());
        let mut numbers = row_keys.clone();
        let mut ends = 0;
        for key in 0..self.keys {
            if self.row_keys()[start..end].contains(&key) || new_keys.contains(&key) {
                let mut values: Vec<Span> = row_keys
                    .iter()
                    .zip(&row_values)
                    .filter(|(row, _)| **row == key)
                    .map(|(_, value)| *value)
                    .collect();
                let slice = |span: &Span| resolve(&text, self.source.as_ref(), *span);
                values.sort_unstable_by(|a, b| slice(a).cmp(slice(b)));
                values.dedup_by(|b, a| slice(a) == slice(b));
                if values.is_empty() {
                    return None;
                }
                spans.extend_from_slice(&values);
                ends += values.len() as u32;
            } else {
                let values = self.key_values(key as usize).spans;
                spans.extend_from_slice(values);
                ends += values.len() as u32;
            }
            numbers.push(ends);
        }
        numbers.extend_from_slice(self.import_probes());
        let ranges = |entry: &Self| match entry.row_ranges() {
            [] => vec![NO_RANGE; entry.row_count()],
            ranges => ranges.to_vec(),
        };
        let held = ranges(self);
        let ranges = [&held[..start], &ranges(rows), &held[end..]].concat();
        if ranges.iter().any(|range| *range != NO_RANGE) {
            spans.extend_from_slice(&ranges);
        }
        Some(Some(Self {
            file_type: self.file_type.clone(),
            text: text.into(),
            source: self.source.clone(),
            spans: spans.into(),
            rows: row_keys.len() as u32,
            numbers: numbers.into(),
            keys: self.keys,
            extra: self.extra.clone(),
            row_index: RowIndex::default(),
        }))
    }

    pub fn row(&self, index: usize) -> Option<Row<'_>> {
        (index < self.row_count()).then(|| self.row_at(index))
    }

    pub fn row_count(&self) -> usize {
        self.rows as usize
    }
}

/// Collects an entry's strings into one buffer as they are emitted.
pub(crate) struct EntryBuilder {
    text: String,
    /// The file's source: a value that is exactly its text at the row's
    /// range is a span into it instead of a copy.
    source: Option<Revision>,
    /// Whether a span is into `source`, so the entry keeps it.
    uses_source: bool,
    row_keys: Vec<u32>,
    row_paths: Vec<Span>,
    row_values: Vec<Span>,
    row_ranges: Vec<Option<Span>>,
    /// Distinct key names, in first-seen order; files have a few.
    keys: Vec<Span>,
    /// `(key, value)` pairs for the cache data beside the rows' own.
    data: Vec<(u32, Span)>,
    /// Builder key per caller key number, for [`Self::push_keyed`].
    numbered: Vec<u32>,
    import_probes: Vec<u32>,
}

thread_local! {
    /// The buffers of this thread's last finished builder, emptied, so each
    /// file's rows grow into capacity the previous file left instead of
    /// reallocating from empty.
    static SPARE: std::cell::Cell<Option<EntryBuilder>> = const { std::cell::Cell::new(None) };
}

impl Default for EntryBuilder {
    fn default() -> Self {
        SPARE.take().unwrap_or_else(|| Self {
            text: String::new(),
            source: None,
            uses_source: false,
            row_keys: Vec::new(),
            row_paths: Vec::new(),
            row_values: Vec::new(),
            row_ranges: Vec::new(),
            keys: Vec::new(),
            data: Vec::new(),
            numbered: Vec::new(),
            import_probes: Vec::new(),
        })
    }
}

impl EntryBuilder {
    pub(crate) fn probe_import(&mut self, path: &str) {
        self.import_probes.push(import_probe(path));
    }

    fn write(&mut self, text: &str) -> Span {
        let start = self.text.len() as u32;
        self.text.push_str(text);
        Span::new(start, self.text.len() as u32)
    }

    fn slice(&self, span: Span) -> &str {
        resolve(&self.text, self.source.as_ref(), span)
    }

    /// The file's source, which rows with a range may point into.
    pub(crate) fn with_source(&mut self, source: &Revision) {
        self.source = Some(source.clone());
    }

    /// `value` as a span: into the source when it is the source's text at
    /// `range`, else written.
    fn value(&mut self, value: &str, range: Option<&Range<usize>>) -> Span {
        if let Some(range) = range {
            // Only keep a span if it can be borrowed from one piece. A
            // value crossing the edit is cheaper to copy than the whole file.
            let spans_source = self.source.as_ref().is_some_and(|source| {
                if let Some(text) = source.contiguous() {
                    return text.get(range.clone()) == Some(value);
                }
                source.with_chunks_in(range.clone(), |chunks| {
                    chunks.next() == Some(value) && chunks.next().is_none()
                }) == Some(true)
            });
            if spans_source && range.end < IN_SOURCE as usize {
                self.uses_source = true;
                return Span::new(range.start as u32 | IN_SOURCE, range.end as u32);
            }
        }
        self.write(value)
    }

    fn key(&mut self, name: &str) -> u32 {
        if let Some(position) = self.keys.iter().position(|key| self.slice(*key) == name) {
            return position as u32;
        }
        let span = self.write(name);
        self.keys.push(span);
        self.keys.len() as u32 - 1
    }

    /// Give `cache_key` a value without a row, so nothing refers to it.
    pub(crate) fn mark(&mut self, cache_key: &str) {
        let key = self.key(cache_key);
        let value = self.write("true");
        self.data.push((key, value));
    }

    pub(crate) fn push(
        &mut self,
        cache_key: &str,
        path: &str,
        value: &str,
        range: Option<Range<usize>>,
    ) {
        let key = self.key(cache_key);
        let path = self.write(path);
        let value = self.value(value, range.as_ref());
        self.row_keys.push(key);
        self.row_paths.push(path);
        self.row_values.push(value);
        self.row_ranges
            .push(range.map(|range| Span::new(range.start as u32, range.end as u32)));
    }

    /// Like [`Self::push`] for a caller that numbers its cache keys, equal
    /// exactly when the names are, so a row finds its key without comparing
    /// names.
    pub(crate) fn push_keyed(
        &mut self,
        number: u32,
        cache_key: &str,
        path: &str,
        value: &str,
        range: Option<Range<usize>>,
    ) {
        let slot = number as usize;
        if self.numbered.len() <= slot {
            self.numbered.resize(slot + 1, u32::MAX);
        }
        if self.numbered[slot] == u32::MAX {
            self.numbered[slot] = self.key(cache_key);
        }
        let key = self.numbered[slot];
        let path = self.write(path);
        let value = self.value(value, range.as_ref());
        self.row_keys.push(key);
        self.row_paths.push(path);
        self.row_values.push(value);
        self.row_ranges
            .push(range.map(|range| Span::new(range.start as u32, range.end as u32)));
    }

    /// Add those of the distinct `rows` that are not already present.
    pub(crate) fn extend_distinct(&mut self, rows: &[SchemaIndexValue]) {
        let mut held: Vec<u32> = (0..self.row_keys.len() as u32).collect();
        sort_by_text(&mut held, &self.row_paths, &self.text, self.source.as_ref());
        for row in rows {
            let range = row
                .range
                .as_ref()
                .map(|range| Span::new(range.start as u32, range.end as u32));
            let first = held
                .partition_point(|&at| self.slice(self.row_paths[at as usize]) < row.path.as_str());
            let present = held[first..]
                .iter()
                .map(|&at| at as usize)
                .take_while(|&at| self.slice(self.row_paths[at]) == row.path)
                .any(|at| {
                    self.row_ranges[at] == range
                        && self.slice(self.keys[self.row_keys[at] as usize]) == row.cache_key
                        && self.slice(self.row_values[at]) == row.value
                });
            if !present {
                self.push(&row.cache_key, &row.path, &row.value, row.range.clone());
            }
        }
    }

    pub(crate) fn finish(
        mut self,
        file_type: impl Into<Cow<'static, str>>,
        schemas: ValueSchemas,
    ) -> LightningFileEntry {
        let (text, source) = (&self.text, self.source.as_ref());
        let keys = &self.keys;
        let slice = |span: Span| resolve(text, source, span);
        // Keys in name order; rows and data refer to them by that order.
        let mut order: Vec<u32> = (0..keys.len() as u32).collect();
        sort_by_text(&mut order, keys, text, source);
        let mut rank = vec![0u32; keys.len()];
        for (position, &key) in order.iter().enumerate() {
            rank[key as usize] = position as u32;
        }
        for key in &mut self.row_keys {
            *key = rank[*key as usize];
        }
        let pairs = &mut self.data;
        for (key, _) in pairs.iter_mut() {
            *key = rank[*key as usize];
        }
        pairs.extend(
            self.row_keys
                .iter()
                .copied()
                .zip(self.row_values.iter().copied()),
        );
        pairs.sort_unstable_by(|a, b| a.0.cmp(&b.0).then_with(|| slice(a.1).cmp(slice(b.1))));
        pairs.dedup_by(|b, a| a.0 == b.0 && slice(a.1) == slice(b.1));
        let rows = self.row_keys.len();
        let ranged = self.row_ranges.iter().any(Option::is_some);
        self.import_probes.sort_unstable();
        self.import_probes.dedup();
        let mut numbers = Vec::with_capacity(rows + order.len() + self.import_probes.len());
        numbers.extend_from_slice(&self.row_keys);
        let mut end = 0;
        for key in 0..order.len() as u32 {
            end += pairs[end..].iter().take_while(|pair| pair.0 == key).count();
            numbers.push(end as u32);
        }
        numbers.append(&mut self.import_probes);
        let ranges = if ranged { rows } else { 0 };
        let mut spans = Vec::with_capacity(2 * rows + order.len() + pairs.len() + ranges);
        spans.extend_from_slice(&self.row_paths);
        spans.extend_from_slice(&self.row_values);
        spans.extend(order.iter().map(|&key| keys[key as usize]));
        spans.extend(pairs.iter().map(|&(_, value)| value));
        if ranged {
            let range = |range: &Option<Span>| range.unwrap_or(NO_RANGE);
            spans.extend(self.row_ranges.iter().map(range));
        }
        let entry = LightningFileEntry {
            file_type: file_type.into(),
            text: self.text.as_str().into(),
            source: if self.uses_source {
                self.source.take()
            } else {
                None
            },
            spans: spans.into(),
            numbers: numbers.into(),
            rows: rows as u32,
            keys: order.len() as u32,
            extra: Extra {
                schemas,
                ..Extra::default()
            }
            .boxed(),
            row_index: RowIndex::default(),
        };
        self.source = None;
        self.uses_source = false;
        self.text.clear();
        self.row_keys.clear();
        self.row_paths.clear();
        self.row_values.clear();
        self.row_ranges.clear();
        self.keys.clear();
        self.data.clear();
        self.numbered.clear();
        SPARE.set(Some(self));
        entry
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn row_index_finds_rows_by_value_and_under_a_path() {
        let entry = LightningFileEntry::from_rows(
            "soundDefinition",
            [
                row("identifier", "/a", "demo:a"),
                row("sound", "/a/0", "sounds/a"),
                row("sound", "/a-b/0", "sounds/sibling"),
                row("identifier", "/b", "demo:b"),
                row("sound", "/a", "sounds/self"),
                row("sound", "/a/1/x", "sounds/deep"),
                row("identifier", "/c", "demo:a"),
                row("sound", "/a", "sounds/also"),
            ],
        );
        let values = |rows: &[u32]| {
            rows.iter()
                .map(|&row| entry.row(row as usize).unwrap().value)
                .collect::<Vec<_>>()
        };
        // Every row of the value, in row order.
        assert_eq!(entry.rows_with_value("identifier", "demo:a"), [0, 6]);
        assert!(entry.rows_with_value("identifier", "demo:x").is_empty());
        assert!(entry.rows_with_value("missing", "demo:a").is_empty());
        // The path itself, then below it; `/a-b` sorts between them but is
        // not below `/a`.
        let [exact, below] = entry.rows_under("sound", "/a");
        assert_eq!(values(exact), ["sounds/self", "sounds/also"]);
        assert_eq!(values(below), ["sounds/a", "sounds/deep"]);
        // The root scope holds every row of the key.
        let [exact, below] = entry.rows_under("sound", "");
        assert!(exact.is_empty());
        assert_eq!(below.len(), 5);
        // Equal entries with and without a built index stay equal.
        let other = entry.clone();
        assert_eq!(other, entry);
    }

    #[test]
    fn values_that_are_their_source_text_share_the_source() {
        let entry = |source: &str| {
            let source: Revision = source.into();
            let mut builder = EntryBuilder::default();
            builder.with_source(&source);
            // The source's text at the range: shared.
            builder.push("key", "", "greeting", Some(0..8));
            // Transformed, so not the text at its range: written.
            builder.push("key", "", "GREETING", Some(0..8));
            builder.finish("lang", BTreeMap::new())
        };
        let first = entry("greeting=Hello");
        assert_eq!(first.owned_text_len(), "keyGREETING".len());
        assert_eq!(
            first.rows().map(|row| row.value).collect::<Vec<_>>(),
            ["greeting", "GREETING"]
        );
        assert_eq!(
            first.data("key").unwrap().to_vec(),
            ["GREETING", "greeting"]
        );
        // An edit that leaves every row's text alone compares equal.
        assert_eq!(first, entry("greeting=Hi there"));
        // A value the source no longer spells at its range is written.
        let written = entry("greeted!=Hello");
        assert_eq!(written.owned_text_len(), "keygreetingGREETING".len());
        assert_eq!(written, first);
        // Without a source, the value is written and the entry still equal.
        let mut builder = EntryBuilder::default();
        builder.push("key", "", "greeting", Some(0..8));
        builder.push("key", "", "GREETING", Some(0..8));
        assert_eq!(builder.finish("lang", BTreeMap::new()), first);
    }

    #[test]
    fn only_a_value_crossing_an_edit_is_copied() {
        let source = Revision::editable_from_parts(&["greetng=Hello", &" ".repeat(65536)]);
        let edited = source.replace(5..5, "i").unwrap();
        let mut builder = EntryBuilder::default();
        builder.with_source(&edited);
        builder.push("key", "", "greeting", Some(0..8));
        builder.push("key", "", "Hello", Some(9..14));
        let entry = builder.finish("lang", BTreeMap::new());
        assert_eq!(entry.owned_text_len(), "keygreeting".len());
        assert_eq!(entry.data("key").unwrap().to_vec(), ["Hello", "greeting"]);
        assert!(edited.contiguous().is_none());
    }

    #[test]
    fn packed_columns_keep_missing_ranges_and_optional_parts_apart() {
        let build = |second: Option<Range<usize>>| {
            let mut builder = EntryBuilder::default();
            builder.push("b", "/1", "x", Some(3..4));
            builder.push("a", "/2", "y", second);
            builder.mark("c");
            builder.finish("entity", BTreeMap::new())
        };
        let entry = build(None);
        let ranges: Vec<_> = entry.rows().map(|row| row.range).collect();
        assert_eq!(ranges, [Some(3..4), None]);
        let groups: Vec<_> = entry
            .data_groups()
            .map(|(key, values)| (key, values.to_vec()))
            .collect();
        assert_eq!(
            groups,
            [
                ("a", vec!["y".to_owned()]),
                ("b", vec!["x".to_owned()]),
                ("c", vec!["true".to_owned()])
            ]
        );
        assert_eq!(entry, build(None));
        assert_ne!(entry, build(Some(5..6)));

        // Clearing derived textures leaves nothing behind.
        let mut textured = entry.clone();
        textured.set_texture_paths(vec!["a.png".into()], vec!["b.png".into()]);
        assert_ne!(textured, entry);
        assert_eq!(textured.resolved_texture_paths(), ["a.png"]);
        assert_eq!(textured.feature_group_texture_paths(), ["b.png"]);
        textured.set_texture_paths(Vec::new(), Vec::new());
        assert!(textured.extra.is_none());
        assert_eq!(textured, entry);
    }

    fn row(key: &str, path: &str, value: &str) -> SchemaIndexValue {
        SchemaIndexValue {
            range: None,
            cache_key: key.into(),
            path: path.into(),
            value: value.into(),
        }
    }

    #[test]
    fn rows_keep_their_order_and_data_groups_sorted_distinct_values_by_key() {
        let entry = LightningFileEntry::from_rows(
            "entity",
            [
                row("texture", "/b", "b"),
                row("identifier", "/id", "z"),
                row("texture", "/a", "a"),
                row("texture", "/c", "b"),
            ],
        );
        let rows: Vec<_> = entry.rows().map(|row| (row.cache_key, row.value)).collect();
        assert_eq!(
            rows,
            [
                ("texture", "b"),
                ("identifier", "z"),
                ("texture", "a"),
                ("texture", "b")
            ]
        );
        assert_eq!(
            entry.data_map(),
            BTreeMap::from([
                ("identifier".to_owned(), vec!["z".to_owned()]),
                ("texture".to_owned(), vec!["a".to_owned(), "b".to_owned()]),
            ])
        );
        let textures = entry.data("texture").unwrap();
        assert!(textures.contains("a") && textures.contains("b") && !textures.contains("c"));
        assert!(entry.data("missing").is_none());
        assert_eq!(entry.row(1).unwrap().path, "/id");
        assert!(LightningFileEntry::from_rows("entity", [])
            .data_map()
            .is_empty());
    }

    #[test]
    fn data_only_entries_have_no_rows() {
        let entry = LightningFileEntry::from_data(
            "block",
            [("identifier", ["demo:b", "demo:a", "demo:a"])],
        );
        assert_eq!(entry.row_count(), 0);
        assert_eq!(
            entry.data("identifier").unwrap().to_vec(),
            ["demo:a", "demo:b"]
        );
    }

    #[test]
    fn distinct_pushes_skip_identical_rows_only() {
        let mut builder = EntryBuilder::default();
        builder.push("identifier", "/id", "demo:a", None);
        builder.push("texture", "/id", "demo:b", None);
        builder.extend_distinct(&[
            row("identifier", "/id", "demo:a"),
            row("identifier", "/id", "demo:b"),
            row("identifier", "/other", "demo:a"),
            row("texture", "/id", "demo:b"),
        ]);
        let entry = builder.finish("entity", BTreeMap::new());
        let rows: Vec<_> = entry.rows().map(|row| (row.path, row.value)).collect();
        assert_eq!(
            rows,
            [
                ("/id", "demo:a"),
                ("/id", "demo:b"),
                ("/id", "demo:b"),
                ("/other", "demo:a")
            ]
        );
        for (row, held) in [
            (row("identifier", "/id", "demo:b"), true),
            (row("identifier", "/other", "demo:b"), false),
            (row("texture", "/other", "demo:a"), false),
            (row("missing", "/id", "demo:a"), false),
        ] {
            assert_eq!(entry.has_row(&row), held, "{row:?}");
        }
        assert_eq!(
            entry.data("identifier").unwrap().to_vec(),
            ["demo:a", "demo:b"]
        );
    }

    #[test]
    fn rows_for_key_matches_filtered_rows_and_skips_absent_keys() {
        let entry = LightningFileEntry::from_rows(
            "entity",
            [
                row("texture", "/b", "b"),
                row("identifier", "/id", "z"),
                row("texture", "/a", "a"),
                row("texture", "/c", "b"),
            ],
        );
        let filtered: Vec<_> = entry
            .rows()
            .filter(|row| row.cache_key == "texture")
            .collect();
        let keyed: Vec<_> = entry.rows_for_key("texture").collect();
        assert_eq!(keyed, filtered);
        assert_eq!(
            entry
                .rows_for_key("identifier")
                .map(|row| (row.path, row.value))
                .collect::<Vec<_>>(),
            [("/id", "z")]
        );
        assert_eq!(
            entry.row_indices_for_key("texture").collect::<Vec<_>>(),
            [0, 2, 3]
        );
        assert_eq!(entry.rows_for_key("missing").count(), 0);
        assert_eq!(entry.row_indices_for_key("missing").count(), 0);
    }
}
