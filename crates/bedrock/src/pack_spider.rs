//! Feature groups and connected-file queries, compiled from each file
//! definition's `feature` kinds and the schema references at its
//! lightning-cache keys.
//!
//! Single-seed queries walk `connect` / `include` / matched-record edges
//! directly. `feature_groups` compiles those edges once
//! into a CSR of dense file IDs: connect matches are a sorted posting list,
//! and the flood reads neighbor slices instead of scanning every file of a type.

#[cfg(any(test, feature = "compile"))]
pub(crate) mod compile;
mod connections;
mod groups;
mod records;
pub(crate) mod symbols;
#[cfg(test)]
mod tests;
mod textures;

use connections::entry_neighbors;
pub(crate) use connections::{connected_files, incoming_files, GroupSource};
pub use groups::{feature_group_for_path, feature_groups, PackSpiderGraph};
pub(crate) use groups::{
    feature_group_for_path_with_classification, feature_groups_with_graph_and_classification,
};
use records::annotate_shared_records;
pub(crate) use textures::{
    is_resolution_catalog_type, resolves_textures, texture_data_key_from_cache_path,
    TextureCatalogs,
};

#[cfg(test)]
use salp_bedrock_catalog::SchemaIndexValue;
use salp_bedrock_catalog::{Names, PackRoots};

use std::borrow::Cow;
use std::collections::{BTreeMap, BTreeSet, HashSet, VecDeque};
use std::hash::Hash;
use std::sync::{Arc, OnceLock, RwLock};

use salp_fs::normalize_slashes;

use salp_bedrock_data::BedrockDataHandle;
#[cfg(test)]
use serde_json::Value;

use crate::lightning_cache::resolve_resource_texture_path;
use crate::paged::Paged;
#[cfg(any(test, feature = "compile"))]
use crate::BedrockCatalog;

pub(crate) fn declared_identifier_key(file_type: &str) -> &'static str {
    if file_type == "terrainTexture" {
        "texture"
    } else {
        "identifier"
    }
}

/// One file type's feature relationships, compiled from its file
/// definition's `feature` kinds and what its cache keys name.
#[derive(Debug, Clone, Default, serde::Serialize, serde::Deserialize)]
pub struct PackSpiderInstruction {
    pub connect: Vec<PackSpiderConnect>,
    /// Cache keys whose values are project paths.
    pub include_files: Vec<String>,
    /// Kinds of the paths `include_files` adds: the file's `parts`.
    pub include_kinds: Vec<String>,
    pub include_resolved_files: Vec<IncludeResolvedFile>,
    pub include_matched_files: Vec<IncludeMatchedFile>,
}

/// Resolve exact identifiers within a shared catalog without traversing unrelated records.
#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
pub struct IncludeMatchedFile {
    pub matches: String,
    pub lookup: MatchedFileLookup,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
pub struct MatchedFileLookup {
    pub find: PackSpiderFind,
    pub where_key: String,
    /// Values joined from each matched record; empty joins only the catalog.
    pub include_key: String,
    /// A scalar identifier property describes its containing record; object-key
    /// identifiers already carry the record's pointer.
    pub match_value_is_property: bool,
    pub then_lookup: Option<Box<MatchedFileLookup>>,
}

/// Resolve a source cache key through matching catalog entries and include the
/// target's concrete cache paths. This remains data-driven while letting the
/// native cache handle provenance and real file extensions.
#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
pub struct IncludeResolvedFile {
    pub find: PackSpiderFind,
    pub where_key: String,
    pub matches: String,
    pub include_key: String,
    /// A value that is already a texture path resolves directly.
    pub resolve_direct_resource_pack: bool,
    /// Keep cache data from aggregate catalog documents without attaching all
    /// of their assets to every feature group that references the catalog.
    pub include_in_feature_group: bool,
    /// Source key whose value, beside a `matches` value, picks one element of
    /// the matched record's paths.
    pub element_key: Option<String>,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
pub struct PackSpiderConnect {
    pub find: PackSpiderFind,
    pub where_key: String,
    pub matches: String,
    /// `Some(false)`: one file per feature (`sameAs`), and the first stable match.
    pub should_find_multiple: Option<bool>,
}

impl PackSpiderConnect {
    pub(crate) fn same_as(&self) -> bool {
        self.should_find_multiple == Some(false)
    }
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
pub enum PackSpiderFind {
    One(String),
    Many(Vec<String>),
}

impl PackSpiderFind {
    pub(crate) fn as_slice(&self) -> &[String] {
        match self {
            Self::One(value) => std::slice::from_ref(value),
            Self::Many(values) => values.as_slice(),
        }
    }
}

pub use salp_protocol::{
    FeatureDuplicateRule, FeatureGroup, FeatureGroupConnection, FeatureGroupMember,
    FeatureGroupRecord, FeatureGroupReference,
};

pub use crate::lightning_entry::{LightningFileEntry, Values as LightningValues};

/// Immutable extracted entry, shared so a workspace view never copies large
/// provenance arrays. Entries from the same file query are one allocation,
/// which equality recognizes before comparing contents.
#[derive(Debug, Clone, Eq)]
pub(crate) struct SharedLightningEntry {
    value: Arc<LightningFileEntry>,
}
impl SharedLightningEntry {
    pub(crate) fn new(value: LightningFileEntry) -> Self {
        Self {
            value: Arc::new(value),
        }
    }
    pub(crate) fn value(&self) -> &LightningFileEntry {
        &self.value
    }
}
impl PartialEq for SharedLightningEntry {
    fn eq(&self, other: &Self) -> bool {
        Arc::ptr_eq(&self.value, &other.value) || self.value == other.value
    }
}
impl std::ops::Deref for SharedLightningEntry {
    type Target = LightningFileEntry;
    fn deref(&self) -> &Self::Target {
        &self.value
    }
}

/// Lightning entries by path and by `file_type` (`kind`), with the names that
/// each kind's files have.
///
/// A file keeps its slot while it is in the store, so an edit replaces one
/// entry and changes the [`Names`] of the values it adds or removes, whatever
/// else the project has. A clone shares everything an edit leaves alone.
#[derive(Debug, Default, Clone)]
pub struct LightningStore {
    /// By slot.
    paths: Arc<Vec<Arc<str>>>,
    entries: Paged<SharedLightningEntry>,
    /// Slots of removed files, used again by the next ones.
    free: Vec<u32>,
    all: Files,
    kinds: BTreeMap<Cow<'static, str>, Arc<Files>>,
}

/// Some files and the names in them.
#[derive(Debug, Default)]
struct Files {
    /// In path order.
    slots: Arc<Vec<u32>>,
    /// The names of each cache key asked for so far, sorted by key.
    columns: RwLock<Vec<(Arc<str>, Names)>>,
}

impl Clone for Files {
    fn clone(&self) -> Self {
        Self {
            slots: self.slots.clone(),
            columns: RwLock::new(self.columns.read().unwrap().clone()),
        }
    }
}

/// Every value under [`EVENT_USE_KEYS`](crate::index_facts::EVENT_USE_KEYS).
pub(crate) const EVENT_USES: &str = "\0event";
/// See [`component_groups`](crate::index_facts::component_groups).
pub(crate) const GROUP_USES: &str = "\0group";

#[cfg(test)]
thread_local! {
    /// How often this thread read the names of an entry.
    static NAMES_READ: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
}

/// The sorted, distinct names `entry` has under `key`.
fn names_of<'e>(entry: &'e LightningFileEntry, key: &str) -> Vec<Cow<'e, str>> {
    #[cfg(test)]
    NAMES_READ.set(NAMES_READ.get() + 1);
    let mut names: Vec<Cow<str>> = match key {
        EVENT_USES => crate::index_facts::EVENT_USE_KEYS
            .iter()
            .filter_map(|key| entry.data(key))
            .flatten()
            .map(Cow::Borrowed)
            .collect(),
        GROUP_USES => {
            let groups = crate::index_facts::component_groups(entry);
            groups.into_iter().map(Cow::Owned).collect()
        }
        key => {
            return entry
                .data(key)
                .into_iter()
                .flatten()
                .map(Cow::Borrowed)
                .collect()
        }
    };
    names.sort_unstable();
    names.dedup();
    names
}

/// Where `path` is among `slots`, or belongs.
fn place(slots: &[u32], paths: &[Arc<str>], path: &str) -> Result<usize, usize> {
    let at = |slot: &u32| (*paths[*slot as usize]).cmp(path);
    // Files mostly arrive in path order.
    if slots.last().is_none_or(|last| at(last).is_lt()) {
        return Err(slots.len());
    }
    slots.binary_search_by(at)
}

impl Files {
    fn names(&self, store: &LightningStore, key: &str) -> Names {
        let find =
            |columns: &[(Arc<str>, Names)]| columns.binary_search_by(|(held, _)| (**held).cmp(key));
        let columns = self.columns.read().unwrap();
        if let Ok(at) = find(&columns) {
            return columns[at].1.clone();
        }
        drop(columns);
        let mut files = 0;
        let mut named = Vec::new();
        for &slot in self.slots.iter() {
            let names = names_of(store.at(slot), key);
            files += usize::from(!names.is_empty());
            named.extend(names.into_iter().map(|name| (name, slot)));
        }
        let mut pairs: Vec<(&str, u32)> =
            named.iter().map(|(name, slot)| (&**name, *slot)).collect();
        // Stable, so each name's files stay in path order.
        pairs.sort_by(|a, b| a.0.cmp(b.0));
        let names = Names::from_pairs(&pairs, files, Arc::clone(&store.paths));
        let mut columns = self.columns.write().unwrap();
        match find(&columns) {
            Ok(at) => columns[at].1.clone(),
            Err(at) => {
                columns.insert(at, (key.into(), names.clone()));
                names
            }
        }
    }

    /// The file at `slot` had the names of `old` and now has those of `new`.
    fn change(
        &mut self,
        paths: &Arc<Vec<Arc<str>>>,
        slot: u32,
        old: Option<&LightningFileEntry>,
        new: Option<&LightningFileEntry>,
    ) {
        let place = place(&self.slots, paths, &paths[slot as usize]);
        match (place, new) {
            (Err(at), Some(_)) => Arc::make_mut(&mut self.slots).insert(at, slot),
            (Ok(at), None) => {
                Arc::make_mut(&mut self.slots).remove(at);
            }
            _ => {}
        }
        for (key, names) in self.columns.get_mut().unwrap() {
            let [old, new] =
                [old, new].map(|entry| entry.map_or_else(Vec::new, |entry| names_of(entry, key)));
            let (old, new) = (
                old.iter().map(|name| &**name),
                new.iter().map(|name| &**name),
            );
            names.change(slot, old, new, paths);
        }
    }
}

impl PartialEq for LightningStore {
    fn eq(&self, other: &Self) -> bool {
        self.compare(other, PartialEq::eq)
    }
}
impl Eq for LightningStore {}

impl LightningStore {
    fn at(&self, slot: u32) -> &SharedLightningEntry {
        self.entries[slot as usize]
            .as_ref()
            .expect("a listed slot has an entry")
    }

    fn row(&self, slot: u32) -> (&str, &LightningFileEntry) {
        (&self.paths[slot as usize], self.at(slot).value())
    }

    /// Whether both hold the same paths, with entries that are `same` or one
    /// allocation.
    fn compare(
        &self,
        other: &Self,
        same: impl Fn(&LightningFileEntry, &LightningFileEntry) -> bool,
    ) -> bool {
        let same = |a: &SharedLightningEntry, b: &SharedLightningEntry| {
            Arc::ptr_eq(&a.value, &b.value) || same(a, b)
        };
        if Arc::ptr_eq(&self.paths, &other.paths) && Arc::ptr_eq(&self.all.slots, &other.all.slots)
        {
            return self.entries.all_same(&other.entries, same);
        }
        self.len() == other.len()
            && self
                .all
                .slots
                .iter()
                .zip(other.all.slots.iter())
                .all(|(&a, &b)| {
                    self.paths[a as usize] == other.paths[b as usize]
                        && same(self.at(a), other.at(b))
                })
    }

    fn slots_of_type(&self, kind: &str) -> &[u32] {
        self.kinds.get(kind).map_or(&[], |files| &files.slots)
    }

    /// The names the files of `kind` have under `key`, except that derived
    /// texture paths are not among those of `texturePath`.
    pub(crate) fn names_in(&self, kind: &str, key: &str) -> Names {
        self.kinds
            .get(kind)
            .map_or_else(Names::default, |files| files.names(self, key))
    }

    /// The names any file has under `key`.
    pub(crate) fn names_in_all(&self, key: &str) -> Names {
        self.all.names(self, key)
    }

    /// The files with a value under `key`.
    pub(crate) fn entries_with(
        &self,
        key: &str,
    ) -> impl Iterator<Item = (&str, &LightningFileEntry)> {
        let names = self.names_in_all(key);
        let slots: BTreeSet<u32> = names
            .iter()
            .flat_map(|name| names.slots(name))
            .copied()
            .collect();
        slots.into_iter().map(|slot| self.row(slot))
    }

    /// How many files of `kind` there are.
    pub(crate) fn count(&self, kind: &str) -> usize {
        self.slots_of_type(kind).len()
    }

    /// `kind`'s `texturePath` values: derived ones as the files name them,
    /// then the raw ones.
    fn texture_paths(&self, kind: &str) -> Vec<String> {
        let mut paths = UniqueList::new();
        for (_, entry) in self.entries_of_type(kind) {
            paths.extend(entry.resolved_texture_paths().iter().cloned());
        }
        paths.extend(self.names_in(kind, "texturePath").to_vec());
        paths.into_vec()
    }

    pub(crate) fn kind_values(&self, kind: &str, key: &str) -> Vec<String> {
        if key == "texturePath" {
            self.texture_paths(kind)
        } else {
            self.names_in(kind, key).to_vec()
        }
    }

    /// Entries of `file_type` whose `cache_key` data contains `value`, in path order.
    pub(crate) fn entries_with_value(
        &self,
        file_type: &str,
        cache_key: &str,
        value: &str,
    ) -> Vec<(&str, &LightningFileEntry)> {
        let names = self.names_in(file_type, cache_key);
        let slots = names.slots(value).iter();
        slots.map(|&slot| self.row(slot)).collect()
    }

    /// Every file's rows of `key` whose value is `value`, as `(path, row)`,
    /// by kind, then by path.
    pub(crate) fn rows_with_value<'s>(
        &'s self,
        key: &str,
        value: &str,
    ) -> Vec<(&'s str, crate::lightning_entry::Row<'s>)> {
        let names = self.names_in_all(key);
        let mut files: Vec<_> = names
            .slots(value)
            .iter()
            .map(|&slot| self.row(slot))
            .collect();
        files.sort_by(|(_, a), (_, b)| a.file_type.cmp(&b.file_type));
        let rows = |(path, entry): (&'s str, &'s LightningFileEntry)| {
            let rows = entry.rows_with_value(key, value).iter();
            rows.filter_map(move |&row| Some((path, entry.row(row as usize)?)))
        };
        files.into_iter().flat_map(rows).collect()
    }

    /// Visit every declared identifier across all files in path order.
    pub(crate) fn for_each_declared_identifier<'a>(
        &'a self,
        mut visit: impl FnMut(&'a str, &'a str, &'a str),
    ) {
        for (path, entry) in self.entries() {
            let key = declared_identifier_key(&entry.file_type);
            for value in entry.data(key).into_iter().flatten() {
                visit(path, &entry.file_type, value);
            }
        }
    }

    /// Whether `other` holds the exact same paths, file types and cache data
    /// (ignoring row spans and derived texture paths).
    pub(crate) fn same_data(&self, other: &Self) -> bool {
        self.compare(other, LightningFileEntry::same_data)
    }

    pub(crate) fn len(&self) -> usize {
        self.all.slots.len()
    }

    /// The file at `rank` in path order.
    pub(crate) fn ranked(&self, rank: usize) -> (&str, &LightningFileEntry) {
        self.row(self.all.slots[rank])
    }

    /// The index of `path` in path order.
    pub(crate) fn rank(&self, path: &str) -> Option<usize> {
        place(&self.all.slots, &self.paths, path).ok()
    }

    /// Every file's entry, in path order.
    pub(crate) fn entries(&self) -> impl Iterator<Item = (&str, &LightningFileEntry)> {
        self.all.slots.iter().map(|&slot| self.row(slot))
    }

    /// Entries of one file type, in path order.
    pub fn entries_of_type(
        &self,
        file_type: &str,
    ) -> impl Iterator<Item = (&str, &LightningFileEntry)> {
        self.slots_of_type(file_type)
            .iter()
            .map(|&slot| self.row(slot))
    }

    pub(crate) fn shared(&self, path: &str) -> Option<&SharedLightningEntry> {
        Some(self.at(self.all.slots[self.rank(path)?]))
    }

    fn of_type(&self, file_type: &str, path: &str) -> Option<&LightningFileEntry> {
        self.get(path).filter(|entry| entry.file_type == file_type)
    }

    /// Every path with its entry, in path order.
    #[cfg(test)]
    fn iter_shared(&self) -> impl Iterator<Item = (&str, &SharedLightningEntry)> {
        let slots = self.all.slots.iter();
        slots.map(|&slot| (&*self.paths[slot as usize], self.at(slot)))
    }

    pub fn insert(&mut self, path: String, entry: LightningFileEntry) {
        self.set(&path, Some(SharedLightningEntry::new(entry)));
    }

    /// Put `next` in place of what `path` had.
    pub(crate) fn set(&mut self, path: &str, next: Option<SharedLightningEntry>) {
        if let Some(slot) = self.slot(path, next.is_some()) {
            self.set_slot(slot, next);
        }
    }

    /// [`Self::set`] for many paths, each given once.
    pub(crate) fn set_all(&mut self, rows: Vec<(Cow<'_, str>, Option<SharedLightningEntry>)>) {
        // Every table that changes shares the list of paths, so adding a path
        // after that copies the list. All new ones get their slots first.
        let slots: Vec<_> = rows
            .iter()
            .map(|(path, next)| self.slot(path, next.is_some()))
            .collect();
        for (slot, (_, next)) in slots.into_iter().zip(rows) {
            if let Some(slot) = slot {
                self.set_slot(slot, next);
            }
        }
    }

    /// The slot of `path`, which gets one when it `has_rows`.
    fn slot(&mut self, path: &str, has_rows: bool) -> Option<u32> {
        if let Ok(at) = place(&self.all.slots, &self.paths, path) {
            return Some(self.all.slots[at]);
        }
        if !has_rows {
            return None;
        }
        let paths = Arc::make_mut(&mut self.paths);
        if let Some(slot) = self.free.pop() {
            paths[slot as usize] = path.into();
            return Some(slot);
        }
        paths.push(path.into());
        Some(u32::try_from(paths.len() - 1).expect("file slots fit in u32"))
    }

    fn set_slot(&mut self, slot: u32, next: Option<SharedLightningEntry>) {
        let old = std::mem::replace(self.entries.row_mut(slot as usize), next.clone());
        let [old, new] = [&old, &next].map(|entry| entry.as_ref().map(SharedLightningEntry::value));
        self.all.change(&self.paths, slot, old, new);
        let moved = old.map(|entry| &entry.file_type) != new.map(|entry| &entry.file_type);
        if let Some(old) = old.filter(|_| moved) {
            let files = self
                .kinds
                .get_mut(&old.file_type)
                .expect("a file's kind is listed");
            Arc::make_mut(files).change(&self.paths, slot, Some(old), None);
            if files.slots.is_empty() {
                self.kinds.remove(&old.file_type);
            }
        }
        let Some(new) = new else {
            self.free.push(slot);
            return;
        };
        let old = old.filter(|_| !moved);
        // Rows that only moved leave every name.
        if old.is_none_or(|old| !old.same_data(new)) {
            let files = self.kinds.entry(new.file_type.clone()).or_default();
            Arc::make_mut(files).change(&self.paths, slot, old, Some(new));
        }
    }

    pub(crate) fn kinds(&self) -> impl Iterator<Item = &str> {
        self.kinds.keys().map(|kind| &**kind)
    }

    pub(crate) fn texture_catalogs(&self) -> TextureCatalogs {
        TextureCatalogs::new(
            self.kinds
                .iter()
                .filter(|(kind, _)| is_resolution_catalog_type(kind))
                .flat_map(|(_, files)| files.slots.iter())
                .map(|&slot| (&*self.paths[slot as usize], self.at(slot))),
        )
    }

    /// The derived paths live on the entries. Resolution only reads their
    /// raw rows, so there is no need to keep a second store for a session.
    pub(crate) fn refresh_textures(
        &mut self,
        catalogs: &TextureCatalogs,
        roots: &PackRoots,
        known: &BTreeSet<String>,
    ) {
        for (kind, files) in &self.kinds {
            if !resolves_textures(kind) {
                continue;
            }
            for &slot in files.slots.iter() {
                let slot = slot as usize;
                let entry = self.entries[slot].as_ref();
                let entry = entry.expect("a listed slot has an entry");
                let next = catalogs.resolve(entry, roots, known);
                if !Arc::ptr_eq(&next.value, &entry.value) {
                    *self.entries.row_mut(slot) = Some(next);
                }
            }
        }
    }

    #[cfg(test)]
    pub fn resolve_texture_paths(&mut self, roots: &PackRoots, known: &BTreeSet<String>) {
        self.refresh_textures(&self.texture_catalogs(), roots, known);
    }

    pub fn get(&self, path: &str) -> Option<&LightningFileEntry> {
        self.shared(path).map(SharedLightningEntry::value)
    }

    pub fn find(
        &self,
        file_type: &str,
        where_key: &str,
        matches_one_of: &[String],
        fetch_all: bool,
    ) -> Vec<String> {
        let names = self.names_in(file_type, where_key);
        let path = |slot: &u32| &*self.paths[*slot as usize];
        let matched = matches_one_of.iter().map(|wanted| names.slots(wanted));
        if !fetch_all {
            let first = matched.filter_map(|slots| slots.first()).map(path).min();
            return first.map(str::to_owned).into_iter().collect();
        }
        let mut paths: Vec<&str> = matched.flatten().map(path).collect();
        paths.sort_unstable();
        paths.dedup();
        paths.into_iter().map(str::to_owned).collect()
    }

    pub fn find_multiple(
        &self,
        file_types: &[String],
        where_key: &str,
        matches_one_of: &[String],
        fetch_all: bool,
    ) -> Vec<String> {
        let mut resulting = Vec::new();
        for file_type in file_types {
            let found = self.find(file_type, where_key, matches_one_of, fetch_all);
            if !found.is_empty() && !fetch_all {
                return found;
            }
            resulting.extend(found);
        }
        resulting
    }

    /// Aggregate lightning-cache data for a file type (optionally one path / key).
    ///
    /// Mirrors bridge `getCacheDataFor(fileType, filePath?, cacheKey?)`:
    /// - with `cache_key`: merged unique values for that key
    /// - without: merged map of all keys → values
    pub fn cache_data_for(
        &self,
        file_type: &str,
        file_path: Option<&str>,
        cache_key: Option<&str>,
    ) -> BTreeMap<String, Vec<String>> {
        if let Some(wanted) = cache_key {
            let (values, known) = match file_path {
                Some(path) => {
                    let Some(entry) = self.of_type(file_type, path) else {
                        return BTreeMap::new();
                    };
                    (
                        entry_values_for_key(entry, wanted),
                        entry.data(wanted).is_some(),
                    )
                }
                None => {
                    let values = self.kind_values(file_type, wanted);
                    // A key can also be there without a value.
                    let known = !values.is_empty()
                        || self.entries_of_type(file_type).any(|(_, entry)| {
                            wanted == "texturePath" || entry.data(wanted).is_some()
                        });
                    (values, known)
                }
            };
            return (known || (wanted == "texturePath" && file_path.is_some()))
                .then(|| (wanted.to_owned(), values))
                .into_iter()
                .collect();
        }

        let mut merged: BTreeMap<String, BTreeSet<String>> = BTreeMap::new();
        let mut resolved_texture_paths = UniqueList::new();
        let entries: Vec<&LightningFileEntry> = match file_path {
            Some(path) => self.of_type(file_type, path).into_iter().collect(),
            None => self
                .entries_of_type(file_type)
                .map(|(_, entry)| entry)
                .collect(),
        };

        for entry in &entries {
            for (key, values) in entry.data_groups() {
                merged
                    .entry(key.to_owned())
                    .or_default()
                    .extend(values.iter().map(str::to_owned));
            }
            resolved_texture_paths.extend(entry.resolved_texture_paths().iter().cloned());
        }
        let mut result: BTreeMap<String, Vec<String>> = merged
            .into_iter()
            .map(|(key, values)| (key, values.into_iter().collect()))
            .collect();
        if !entries.is_empty() {
            resolved_texture_paths.extend(result.remove("texturePath").unwrap_or_default());
            result.insert("texturePath".to_owned(), resolved_texture_paths.into_vec());
        }
        result
    }

    /// Test projection of the existing cache, aggregated by file type and key.
    #[cfg(test)]
    pub fn cache_schema_data(&self) -> BTreeMap<(String, String), Vec<String>> {
        let mut result = BTreeMap::new();
        for file_type in self.kinds() {
            for (cache_key, values) in self.cache_data_for(file_type, None, None) {
                result.insert((file_type.to_owned(), cache_key), values);
            }
        }
        result
    }
}

pub(crate) fn entry_values_for_key(entry: &LightningFileEntry, key: &str) -> Vec<String> {
    if key != "texturePath" || entry.resolved_texture_paths().is_empty() {
        return entry
            .data(key)
            .map(LightningValues::to_vec)
            .unwrap_or_default();
    }
    let mut stable = UniqueList::new();
    stable.extend(entry.resolved_texture_paths().iter().cloned());
    if let Some(raw) = entry.data("texturePath") {
        stable.extend(raw.iter().map(str::to_owned));
    }
    stable.into_vec()
}

/// The instructions `cargo bedrock-data` compiled into the installed bundle.
fn instructions() -> Option<&'static BTreeMap<String, PackSpiderInstruction>> {
    static INSTRUCTIONS: OnceLock<BTreeMap<String, PackSpiderInstruction>> = OnceLock::new();
    if let Some(instructions) = INSTRUCTIONS.get() {
        return Some(instructions);
    }
    // Without data there is nothing to decode yet, and a later call retries.
    let data = BedrockDataHandle::current().ok()?;
    Some(INSTRUCTIONS.get_or_init(|| crate::compiled::decode(&data, crate::compiled::PACK_SPIDER)))
}

/// A file type's compiled relationships.
pub(crate) fn instruction_for_file_type(file_type: &str) -> Option<&'static PackSpiderInstruction> {
    instructions()?.get(file_type)
}

fn default_alias(value: &str) -> Option<&str> {
    value.strip_prefix("minecraft:")
}

pub(crate) fn in_record(pointer: &str, record: &str) -> bool {
    pointer
        .strip_prefix(record)
        .is_some_and(|tail| tail.is_empty() || tail.starts_with('/'))
}

fn pointer_parent(path: &str) -> &str {
    path.rsplit_once('/').map_or("", |(parent, _)| parent)
}

/// Order-preserving unique string list: `items` in first-seen order, and once
/// it grows, `sorted` positions of `items` ordered by value for binary search.
#[derive(Clone, Debug, Default)]
struct UniqueList<V = String> {
    items: Vec<V>,
    sorted: Option<Vec<u32>>,
}

impl<V: Ord + Default> UniqueList<V> {
    fn new() -> Self {
        Self::default()
    }

    fn insert_index(sorted: &mut Vec<u32>, items: &[V], value: &V) -> bool {
        let Err(at) = sorted.binary_search_by(|&index| items[index as usize].cmp(value)) else {
            return false;
        };
        sorted.insert(at, sorted.len() as u32);
        true
    }

    fn extend<T: IntoIterator<Item = V>>(&mut self, values: T) {
        const INDEX_THRESHOLD: usize = 32;
        for value in values {
            let is_new = match &mut self.sorted {
                Some(sorted) => Self::insert_index(sorted, &self.items, &value),
                None => !self.items.contains(&value),
            };
            if !is_new {
                continue;
            }
            self.items.push(value);
            if self.items.len() == INDEX_THRESHOLD {
                let mut sorted = Vec::with_capacity(INDEX_THRESHOLD);
                for item in &self.items {
                    Self::insert_index(&mut sorted, &self.items, item);
                }
                self.sorted = Some(sorted);
            }
        }
    }

    fn as_slice(&self) -> &[V] {
        &self.items
    }

    fn into_vec(self) -> Vec<V> {
        self.items
    }
}

fn cache_values_in_source_order<'a>(
    entry: &'a LightningFileEntry,
    cache_key: &str,
) -> Vec<&'a str> {
    let mut values = UniqueList::new();
    values.extend(entry.rows_for_key(cache_key).map(|row| row.value));
    values.into_vec()
}

pub(crate) use crate::index_facts::indexing_catalog as bundled_catalog;

pub(crate) fn classify_member_kind(path: &str) -> String {
    bundled_catalog()
        .and_then(|catalog| catalog.classify(path, ""))
        .unwrap_or("file")
        .to_owned()
}

/// The unescaped last segment of a JSON pointer.
fn pointer_last_segment(path: &str) -> Option<Cow<'_, str>> {
    Some(salp_json::decode_pointer_segment_cow(
        path.rsplit_once('/')?.1,
    ))
}
