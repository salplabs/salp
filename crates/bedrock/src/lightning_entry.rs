//! One file's extracted lightning-cache facts as a single arena record.
//!
//! Every string an entry holds (cache keys, JSON pointers, values) lives once
//! in `text`, or, when a value is exactly the file's text at its row's
//! range, in the file's shared source; rows and each key's sorted, distinct
//! values are spans into those. An entry is a handful of allocations however
//! many rows it has, and lends out borrowed views instead of owned strings.

use salp_syntax::Revision;
use std::collections::BTreeMap;
use std::ops::Range;

use salp_bedrock_catalog::SchemaIndexValue;
use salp_syntax::Span;
use serde_json::Value;

/// A span's start with this bit set is into the entry's `source`.
const IN_SOURCE: u32 = 1 << 31;

#[derive(Debug, Clone, Default)]
pub struct LightningFileEntry {
    pub file_type: String,
    text: Box<str>,
    /// The file's source, shared with it, when a value's span is into it.
    source: Option<Revision>,
    /// Emitted rows in extraction order, stored as parallel arrays (SoA) so
    /// key-filtered scans touch only the dense `row_keys` array.
    row_keys: Box<[u32]>,
    row_paths: Box<[Span]>,
    row_values: Box<[Span]>,
    row_ranges: Box<[Option<Span>]>,
    /// Cache keys, sorted, each with its run of `data`.
    keys: Box<[KeyGroup]>,
    /// Each key's distinct values, sorted.
    data: Box<[Span]>,
    /// JSON Schema constraints for indexed names, keyed by cache key then name.
    /// Stored as schema objects (not JSON text) so projection does not re-parse.
    pub schemas: BTreeMap<String, BTreeMap<String, Value>>,
    /// Concrete texture assets derived from this entry's raw texture keys.
    /// Kept separate from the cache data so a refresh can safely replace
    /// derived state.
    pub resolved_texture_paths: Vec<String>,
    /// Derived texture paths that belong in a feature graph. Aggregate catalog
    /// entries can retain their cache values without leaking every asset.
    pub feature_group_texture_paths: Vec<String>,
    /// Each key's rows by value and by path, for lookups that would scan.
    row_index: RowIndex,
}

/// Each cache key's rows, sorted by value and by path, built the first time
/// a lookup reads them. Rows never change once an entry is built, so the
/// index is shared by every query that reads the entry and takes no part in
/// equality.
#[derive(Debug, Default, Clone)]
struct RowIndex(std::sync::OnceLock<RowOrders>);

#[derive(Debug, Clone)]
struct RowOrders {
    /// `by_value[starts[k]..starts[k + 1]]` are key `k`'s rows.
    starts: Box<[u32]>,
    /// Within a key, rows by value, then in row order.
    by_value: Box<[u32]>,
    /// Within a key, rows by path, then in row order.
    by_path: Box<[u32]>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct KeyGroup {
    name: Span,
    data: (u32, u32),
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
    pub fn to_index_value(&self) -> SchemaIndexValue {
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
fn resolve<'a>(text: &'a str, source: Option<&'a str>, span: Span) -> &'a str {
    if span.start & IN_SOURCE != 0 {
        let start = (span.start & !IN_SOURCE) as usize;
        source
            .and_then(|source| source.get(start..span.end as usize))
            .unwrap_or_default()
    } else {
        &text[span.start as usize..span.end as usize]
    }
}

/// Entries are equal when they hold the same rows, data and schemas: an
/// edit that leaves every row's text alone compares equal although the
/// source a value points into changed.
impl PartialEq for LightningFileEntry {
    fn eq(&self, other: &Self) -> bool {
        self.file_type == other.file_type
            && self.row_keys.len() == other.row_keys.len()
            && self.keys.len() == other.keys.len()
            && self.data.len() == other.data.len()
            && self.row_keys == other.row_keys
            && self.row_ranges == other.row_ranges
            && self
                .keys
                .iter()
                .zip(other.keys.iter())
                .all(|(a, b)| a.data == b.data && self.text(a.name) == other.text(b.name))
            && self
                .data
                .iter()
                .zip(other.data.iter())
                .all(|(a, b)| self.text(*a) == other.text(*b))
            && self
                .row_paths
                .iter()
                .zip(other.row_paths.iter())
                .all(|(a, b)| self.text(*a) == other.text(*b))
            && self
                .row_values
                .iter()
                .zip(other.row_values.iter())
                .all(|(a, b)| self.text(*a) == other.text(*b))
            && self.schemas == other.schemas
            && self.resolved_texture_paths == other.resolved_texture_paths
            && self.feature_group_texture_paths == other.feature_group_texture_paths
    }
}
impl Eq for LightningFileEntry {}

impl LightningFileEntry {
    /// An entry of `file_type` holding `rows`, in order.
    pub fn from_rows(
        file_type: impl Into<String>,
        rows: impl IntoIterator<Item = SchemaIndexValue>,
    ) -> Self {
        let mut builder = EntryBuilder::default();
        for row in rows {
            builder.push(&row.cache_key, &row.path, &row.value, row.range);
        }
        builder.finish(file_type.into(), BTreeMap::new())
    }

    /// An entry of `file_type` whose cache data is `data`, without rows.
    pub fn from_data<K: AsRef<str>, V: AsRef<str>>(
        file_type: impl Into<String>,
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
        builder.finish(file_type.into(), BTreeMap::new())
    }

    /// An entry with both `data` and `rows`; its cache data is their union.
    #[cfg(test)]
    pub(crate) fn from_parts<K: AsRef<str>, V: AsRef<str>>(
        file_type: impl Into<String>,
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
        builder.finish(file_type.into(), BTreeMap::new())
    }

    fn text(&self, span: Span) -> &str {
        resolve(&self.text, self.source.as_deref(), span)
    }

    /// Bytes this entry's own text holds, beside the source it shares.
    #[cfg(test)]
    pub(crate) fn owned_text_len(&self) -> usize {
        self.text.len()
    }

    fn key_index(&self, key: &str) -> Option<u32> {
        self.keys
            .binary_search_by(|group| self.text(group.name).cmp(key))
            .ok()
            .map(|position| position as u32)
    }

    fn row_at(&self, index: usize) -> Row<'_> {
        Row {
            cache_key: self.text(self.keys[self.row_keys[index] as usize].name),
            path: self.text(self.row_paths[index]),
            value: self.text(self.row_values[index]),
            range: self
                .row_ranges
                .get(index)
                .copied()
                .flatten()
                .map(|range| range.start as usize..range.end as usize),
        }
    }

    /// `key`'s distinct values, sorted; `None` when no row has the key.
    pub fn data(&self, key: &str) -> Option<Values<'_>> {
        let position = self.key_index(key)? as usize;
        Some(self.group_values(&self.keys[position]))
    }

    fn group_values(&self, group: &KeyGroup) -> Values<'_> {
        Values {
            entry: self,
            spans: &self.data[group.data.0 as usize..group.data.1 as usize],
        }
    }

    /// Every cache key, sorted, with its values.
    pub fn data_groups(&self) -> impl Iterator<Item = (&str, Values<'_>)> + '_ {
        self.keys
            .iter()
            .map(|group| (self.text(group.name), self.group_values(group)))
    }

    /// Whether `other` has the same file type and cache data; rows and
    /// derived texture paths are not compared.
    pub fn same_data(&self, other: &Self) -> bool {
        self.file_type == other.file_type
            && self.keys.len() == other.keys.len()
            && self.data.len() == other.data.len()
            && self.data_groups().zip(other.data_groups()).all(
                |((key, values), (other_key, other_values))| {
                    key == other_key
                        && values.len() == other_values.len()
                        && values.iter().eq(other_values.iter())
                },
            )
    }

    /// The cache data as owned lists, for consumers outside the index.
    pub fn data_map(&self) -> BTreeMap<String, Vec<String>> {
        self.data_groups()
            .map(|(key, values)| (key.to_owned(), values.to_vec()))
            .collect()
    }

    pub fn rows(&self) -> impl ExactSizeIterator<Item = Row<'_>> + DoubleEndedIterator + '_ {
        (0..self.row_keys.len()).map(|index| self.row_at(index))
    }

    /// Rows whose cache key is `key`, in extraction order.
    pub fn rows_for_key(&self, key: &str) -> impl Iterator<Item = Row<'_>> + '_ {
        self.row_indices_for_key(key)
            .map(|index| self.row_at(index))
    }

    /// The indexes of `key`'s rows, in row order. An absent key yields none
    /// without a scan; otherwise only the dense `row_keys` array is read.
    pub(crate) fn row_indices_for_key(&self, key: &str) -> impl Iterator<Item = usize> + '_ {
        let target = self.key_index(key);
        let keys = if target.is_some() {
            &self.row_keys[..]
        } else {
            &[]
        };
        keys.iter()
            .enumerate()
            .filter_map(move |(index, &row_key)| (Some(row_key) == target).then_some(index))
    }

    fn row_orders(&self) -> &RowOrders {
        self.row_index.0.get_or_init(|| {
            let mut starts = vec![0u32; self.keys.len() + 1];
            for &key in self.row_keys.iter() {
                starts[key as usize + 1] += 1;
            }
            for key in 0..self.keys.len() {
                starts[key + 1] += starts[key];
            }
            let mut next = starts.clone();
            let mut grouped = vec![0u32; self.row_keys.len()];
            for (index, &key) in self.row_keys.iter().enumerate() {
                let slot = &mut next[key as usize];
                grouped[*slot as usize] = index as u32;
                *slot += 1;
            }
            let mut by_value = grouped.clone();
            let mut by_path = grouped;
            for key in 0..self.keys.len() {
                let range = starts[key] as usize..starts[key + 1] as usize;
                let field = |order: &mut [u32], spans: &[Span]| {
                    order.sort_unstable_by(|&a, &b| {
                        self.text(spans[a as usize])
                            .cmp(self.text(spans[b as usize]))
                            .then(a.cmp(&b))
                    });
                };
                field(&mut by_value[range.clone()], &self.row_values);
                field(&mut by_path[range], &self.row_paths);
            }
            RowOrders {
                starts: starts.into(),
                by_value: by_value.into(),
                by_path: by_path.into(),
            }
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
        let start = rows.partition_point(|&row| self.text(self.row_values[row as usize]) < value);
        let end = start
            + rows[start..]
                .partition_point(|&row| self.text(self.row_values[row as usize]) == value);
        &rows[start..end]
    }

    /// The indexes of `key`'s rows whose path is `scope` or below it
    /// (`scope/...`), as two runs, each in row order within one path.
    pub(crate) fn rows_under(&self, key: &str, scope: &str) -> [&[u32]; 2] {
        let orders = self.row_orders();
        let rows = self.key_rows(orders, &orders.by_path, key);
        let path = |row: u32| self.text(self.row_paths[row as usize]);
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

    pub fn row(&self, index: usize) -> Option<Row<'_>> {
        (index < self.row_keys.len()).then(|| self.row_at(index))
    }

    pub fn row_count(&self) -> usize {
        self.row_keys.len()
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
        })
    }
}

impl EntryBuilder {
    fn write(&mut self, text: &str) -> Span {
        let start = self.text.len() as u32;
        self.text.push_str(text);
        Span::new(start, self.text.len() as u32)
    }

    fn slice(&self, span: Span) -> &str {
        resolve(&self.text, self.source.as_deref(), span)
    }

    /// The file's source, which rows with a range may point into.
    pub(crate) fn with_source(&mut self, source: &Revision) {
        self.source = Some(source.clone());
    }

    /// `value` as a span: into the source when it is the source's text at
    /// `range`, else written.
    fn value(&mut self, value: &str, range: Option<&Range<usize>>) -> Span {
        if let Some(range) = range {
            let spans_source = self
                .source
                .as_deref()
                .and_then(|source| source.get(range.clone()))
                .is_some_and(|text| text == value);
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

    /// Add `row` unless an identical row is already present.
    pub(crate) fn push_distinct(&mut self, row: &SchemaIndexValue) {
        let range = row
            .range
            .as_ref()
            .map(|range| Span::new(range.start as u32, range.end as u32));
        let present = (0..self.row_keys.len()).any(|index| {
            self.row_ranges[index] == range
                && self.slice(self.keys[self.row_keys[index] as usize]) == row.cache_key
                && self.slice(self.row_paths[index]) == row.path
                && self.slice(self.row_values[index]) == row.value
        });
        if !present {
            self.push(&row.cache_key, &row.path, &row.value, row.range.clone());
        }
    }

    pub(crate) fn finish(
        mut self,
        file_type: String,
        schemas: BTreeMap<String, BTreeMap<String, Value>>,
    ) -> LightningFileEntry {
        let (text, source) = (&self.text, self.source.as_deref());
        let keys = &self.keys;
        let slice = |span: Span| resolve(text, source, span);
        // Keys in name order; rows and data refer to them by that order.
        let mut order: Vec<u32> = (0..keys.len() as u32).collect();
        order.sort_unstable_by(|&a, &b| slice(keys[a as usize]).cmp(slice(keys[b as usize])));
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
        let mut groups: Vec<KeyGroup> = order
            .iter()
            .map(|&key| KeyGroup {
                name: keys[key as usize],
                data: (0, 0),
            })
            .collect();
        let mut start = 0;
        for (position, group) in groups.iter_mut().enumerate() {
            let end = start
                + pairs[start..]
                    .iter()
                    .take_while(|(key, _)| *key == position as u32)
                    .count();
            group.data = (start as u32, end as u32);
            start = end;
        }
        let entry = LightningFileEntry {
            file_type,
            data: pairs.iter().map(|&(_, value)| value).collect(),
            keys: groups.into(),
            row_keys: self.row_keys.as_slice().into(),
            row_paths: self.row_paths.as_slice().into(),
            row_values: self.row_values.as_slice().into(),
            row_ranges: if self.row_ranges.iter().any(Option::is_some) {
                self.row_ranges.as_slice().into()
            } else {
                Box::default()
            },
            text: self.text.as_str().into(),
            source: if self.uses_source {
                self.source.take()
            } else {
                None
            },
            schemas,
            resolved_texture_paths: Vec::new(),
            feature_group_texture_paths: Vec::new(),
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
        assert_eq!(values(exact), ["sounds/self"]);
        assert_eq!(values(below), ["sounds/a", "sounds/deep"]);
        // The root scope holds every row of the key.
        let [exact, below] = entry.rows_under("sound", "");
        assert!(exact.is_empty());
        assert_eq!(below.len(), 4);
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
            builder.finish("lang".into(), BTreeMap::new())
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
        assert_eq!(builder.finish("lang".into(), BTreeMap::new()), first);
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
        builder.push_distinct(&row("identifier", "/id", "demo:a"));
        builder.push_distinct(&row("identifier", "/other", "demo:a"));
        let entry = builder.finish("entity".into(), BTreeMap::new());
        assert_eq!(entry.row_count(), 2);
        assert_eq!(entry.data("identifier").unwrap().to_vec(), ["demo:a"]);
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
