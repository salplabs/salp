//! Feature groups and connected-file queries, compiled from each file
//! definition's `feature` kinds and the schema references at its
//! lightning-cache keys.
//!
//! Single-seed queries walk `connect` / `include` / matched-record edges
//! directly. `feature_groups` compiles those edges once
//! into a CSR of dense [`FileId`]s: connect matches are a sorted posting list,
//! and the flood reads neighbor slices instead of scanning every file of a type.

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
            append_unique(&mut paths, entry.resolved_texture_paths().iter().cloned());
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
            append_unique(
                &mut resolved_texture_paths,
                entry.resolved_texture_paths().iter().cloned(),
            );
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
    if key != "texturePath" {
        return entry
            .data(key)
            .map(LightningValues::to_vec)
            .unwrap_or_default();
    }
    if entry.resolved_texture_paths().is_empty() {
        return entry
            .data("texturePath")
            .map(LightningValues::to_vec)
            .unwrap_or_default();
    }
    let mut stable = UniqueList::new();
    append_unique(&mut stable, entry.resolved_texture_paths().iter().cloned());
    if let Some(raw) = entry.data("texturePath") {
        append_unique(&mut stable, raw.iter().map(str::to_owned));
    }
    stable.into_vec()
}

/// `(where, include)` key pairs that `includeResolved` rules look up,
/// by searched catalog file type.
fn resolution_catalog_keys() -> Option<&'static BTreeMap<String, BTreeSet<(String, String)>>> {
    static KEYS: OnceLock<BTreeMap<String, BTreeSet<(String, String)>>> = OnceLock::new();
    if let Some(keys) = KEYS.get() {
        return Some(keys);
    }
    let mut keys = BTreeMap::<String, BTreeSet<(String, String)>>::new();
    for (_, instruction) in instructions_by_type() {
        for rule in &instruction.include_resolved_files {
            for catalog_type in rule.find.as_slice() {
                keys.entry(catalog_type.clone())
                    .or_default()
                    .insert((rule.where_key.clone(), rule.include_key.clone()));
            }
        }
    }
    Some(KEYS.get_or_init(|| keys))
}

/// Whether `resolve_texture_paths` can derive anything for this file type:
/// either it has `includeResolved` rules, or its `include_files` can include
/// textures (which may carry `.texture_set.json` sidecars).
pub(crate) fn resolves_textures(file_type: &str) -> bool {
    instruction_for_file_type(file_type).is_some_and(|instruction| {
        !instruction.include_resolved_files.is_empty()
            || (!instruction.include_files.is_empty()
                && instruction
                    .include_kinds
                    .iter()
                    .any(|kind| kind == "texture"))
    })
}

/// Resolve one entry's derived texture paths using caller-supplied catalog,
/// direct-path, and sidecar lookups.
fn resolve_entry_textures(
    entry: &SharedLightningEntry,
    mut catalog_lookup: impl FnMut(&str, &IncludeResolvedFile, &str, Option<&str>) -> Vec<String>,
    mut direct_lookup: impl FnMut(&str) -> Option<String>,
    mut has_sidecar: impl FnMut(&str) -> bool,
) -> SharedLightningEntry {
    let Some(instruction) = instruction_for_file_type(&entry.file_type) else {
        return entry.clone();
    };
    let mut paths = UniqueList::new();
    let mut feature_group_paths = UniqueList::new();
    for rule in &instruction.include_resolved_files {
        let mut rule_paths = UniqueList::new();
        for (reference, element) in references_with_elements(entry, rule) {
            for catalog_type in rule.find.as_slice() {
                append_unique(
                    &mut rule_paths,
                    catalog_lookup(catalog_type, rule, reference, element),
                );
            }
            if rule.resolve_direct_resource_pack {
                if let Some(path) = direct_lookup(reference) {
                    append_unique(&mut rule_paths, [path]);
                }
            }
        }
        if rule.include_in_feature_group {
            feature_group_paths.extend(rule_paths.as_slice().iter().cloned());
        }
        paths.extend(rule_paths.into_vec());
    }
    // Image sidecars belong to the feature graph, but are not images in
    // the existing lightning texturePath projection.
    let mut sidecars = Vec::new();
    let direct = instruction
        .include_files
        .iter()
        .filter_map(|key| entry.data(key))
        .flatten();
    for texture in feature_group_paths
        .as_slice()
        .iter()
        .map(String::as_str)
        .chain(direct)
    {
        if let Some((stem, extension)) = texture.rsplit_once('.') {
            if salp_protocol::is_image_extension(extension) {
                let sidecar = format!("{stem}.texture_set.json");
                if has_sidecar(&sidecar) {
                    sidecars.push(sidecar);
                }
            }
        }
    }
    feature_group_paths.extend(sidecars);
    let paths = paths.into_vec();
    let feature_group_paths = feature_group_paths.into_vec();
    if entry.resolved_texture_paths() == paths
        && entry.feature_group_texture_paths() == feature_group_paths
    {
        return entry.clone();
    }
    let mut value = entry.value().clone();
    value.set_texture_paths(paths, feature_group_paths);
    SharedLightningEntry::new(value)
}

/// Whether entries of this file type are searched by `includeResolved`.
pub(crate) fn is_resolution_catalog_type(file_type: &str) -> bool {
    resolution_catalog_keys().is_some_and(|keys| keys.contains_key(file_type))
}

/// Raw catalog entries searched by `includeResolved`, with a texture-key
/// index per looked-up key pair. Resolving one entry then costs its own
/// references instead of a scan of every catalog value, so a single changed
/// file can be resolved alone against the unchanged catalogs.
#[derive(Debug, Default)]
pub(crate) struct TextureCatalogs {
    /// file type → path-sorted raw entries.
    entries: BTreeMap<String, Vec<(String, SharedLightningEntry)>>,
    /// Parallel to `entries`.
    indexes: BTreeMap<String, Vec<PairIndexes>>,
}
/// One catalog entry's index per `(where, include)` key pair.
type PairIndexes = BTreeMap<(String, String), CatalogIndex>;
impl PartialEq for TextureCatalogs {
    fn eq(&self, other: &Self) -> bool {
        // Indexes are derived from the entries.
        self.entries == other.entries
    }
}
impl Eq for TextureCatalogs {}

/// `catalog_cache_paths` for one catalog entry, keyed by short texture key.
#[derive(Debug, Default)]
struct CatalogIndex {
    /// Short texture key → include-row indices, ascending; sorted by key.
    by_key: Vec<(String, Vec<usize>)>,
    /// The sole include path, used when no provenance matched.
    sole_path: Option<String>,
    sole_keys: BTreeSet<String>,
}

impl CatalogIndex {
    fn new(entry: &LightningFileEntry, match_key: &str, include_key: &str) -> Self {
        let Some(all_paths) = entry.data(include_key).filter(|paths| !paths.is_empty()) else {
            return Self::default();
        };
        // Include rows by their pointer's parent, sorted for range lookups.
        let mut by_parent: Vec<(&str, usize)> = Vec::new();
        let mut pairs: Vec<(String, usize)> = Vec::new();
        for index in entry.row_indices_for_key(include_key) {
            let Some(value) = entry.row(index) else {
                continue;
            };
            if let Some(key) = texture_data_key_from_cache_path(value.path) {
                pairs.push((short_texture_key(&key).to_owned(), index));
            }
            by_parent.push((pointer_parent(value.path), index));
        }
        by_parent.sort_unstable();
        for value in entry.rows_for_key(match_key) {
            let parent = pointer_parent(value.path);
            let start = by_parent.partition_point(|(probe, _)| *probe < parent);
            let key = short_texture_key(value.value);
            for &(_, index) in by_parent[start..]
                .iter()
                .take_while(|(probe, _)| *probe == parent)
            {
                pairs.push((key.to_owned(), index));
            }
        }
        pairs.sort_unstable();
        pairs.dedup();
        let mut by_key: Vec<(String, Vec<usize>)> = Vec::new();
        for (key, index) in pairs {
            match by_key.last_mut() {
                Some((last, indices)) if *last == key => indices.push(index),
                _ => by_key.push((key, vec![index])),
            }
        }
        let (sole_path, sole_keys) = if all_paths.len() == 1 {
            (
                all_paths.first().map(str::to_owned),
                entry
                    .data(match_key)
                    .into_iter()
                    .flatten()
                    .map(|key| short_texture_key(key).to_owned())
                    .collect(),
            )
        } else {
            (None, BTreeSet::new())
        };
        Self {
            by_key,
            sole_path,
            sole_keys,
        }
    }

    /// Same result as `catalog_cache_paths(entry, .., key)`.
    #[cfg(test)]
    fn paths(&self, entry: &LightningFileEntry, key: &str) -> Vec<String> {
        self.element_paths(entry, key, None)
    }

    /// The paths of `key`'s record; with `element`, only that array element's
    /// (all of them when the record has no such element).
    fn element_paths(
        &self,
        entry: &LightningFileEntry,
        key: &str,
        element: Option<&str>,
    ) -> Vec<String> {
        let key = short_texture_key(key);
        let mut paths = UniqueList::new();
        if let Ok(position) = self
            .by_key
            .binary_search_by(|(probe, _)| probe.as_str().cmp(key))
        {
            let rows = || {
                self.by_key[position]
                    .1
                    .iter()
                    .filter_map(|&index| entry.row(index))
            };
            let picked = element.filter(|element| {
                rows().any(|row| pointer_last_segment(row.path).as_deref() == Some(element))
            });
            append_unique(
                &mut paths,
                rows()
                    .filter(|row| {
                        picked.is_none_or(|element| {
                            pointer_last_segment(row.path).as_deref() == Some(element)
                        })
                    })
                    .map(|row| row.value.to_owned()),
            );
        }
        if paths.as_slice().is_empty() && self.sole_keys.contains(key) {
            paths.extend(self.sole_path.clone());
        }
        paths.into_vec()
    }
}

impl TextureCatalogs {
    /// Collect catalog entries from `(path, raw entry)` pairs; others are ignored.
    pub(crate) fn new<'a>(
        entries: impl IntoIterator<Item = (&'a str, &'a SharedLightningEntry)>,
    ) -> Self {
        let Some(keys) = resolution_catalog_keys() else {
            return Self::default();
        };
        let mut catalogs = Self::default();
        for (path, entry) in entries {
            if keys.contains_key(&*entry.file_type) {
                catalogs
                    .entries
                    .entry(entry.file_type.to_string())
                    .or_default()
                    .push((path.to_owned(), entry.clone()));
            }
        }
        for (file_type, entries) in &mut catalogs.entries {
            entries.sort_by(|a, b| a.0.cmp(&b.0));
            let pairs = &keys[file_type];
            catalogs.indexes.insert(
                file_type.clone(),
                entries
                    .iter()
                    .map(|(_, entry)| {
                        pairs
                            .iter()
                            .map(|(match_key, include_key)| {
                                (
                                    (match_key.clone(), include_key.clone()),
                                    CatalogIndex::new(entry, match_key, include_key),
                                )
                            })
                            .collect()
                    })
                    .collect(),
            );
        }
        catalogs
    }

    fn catalog_paths(
        &self,
        catalog_type: &str,
        where_key: &str,
        include_key: &str,
        key: &str,
        element: Option<&str>,
    ) -> Vec<String> {
        let (Some(entries), Some(indexes)) = (
            self.entries.get(catalog_type),
            self.indexes.get(catalog_type),
        ) else {
            return Vec::new();
        };
        let pair = (where_key.to_owned(), include_key.to_owned());
        let mut paths = UniqueList::new();
        for ((_, catalog), index) in entries.iter().zip(indexes) {
            if let Some(index) = index.get(&pair) {
                append_unique(&mut paths, index.element_paths(catalog, key, element));
            }
        }
        paths.into_vec()
    }

    /// Derive one entry's texture paths from its raw cache values. The raw
    /// entry is returned unchanged (same allocation) when nothing differs.
    pub(crate) fn resolve(
        &self,
        entry: &SharedLightningEntry,
        pack_roots: &PackRoots,
        known_files: &BTreeSet<String>,
    ) -> SharedLightningEntry {
        resolve_entry_textures(
            entry,
            |catalog_type, rule, reference, element| {
                self.catalog_paths(
                    catalog_type,
                    &rule.where_key,
                    &rule.include_key,
                    reference,
                    element,
                )
            },
            |reference| resolve_resource_texture_path(reference, pack_roots, known_files),
            |sidecar| known_files.contains(sidecar),
        )
    }
}

#[cfg(any(test, feature = "compile"))]
/// Every file type's relationships, compiled once from its file
/// definition's `feature` kinds and what its cache keys name.
///
/// - `parts`: a key naming a file of a listed kind connects it. A shared
///   catalog joins too, and its matched record's own parts are followed in
///   place (texture catalogs resolve their texture paths).
/// - `partOf` / `sameAs`: the named file's feature connects back to this file;
///   `sameAs` is one file per feature. A shared file's record is matched in place.
/// - Path-valued keys add the paths whose kind is among `parts`.
#[inline]
pub(crate) fn compile_instructions(
    catalog: &BedrockCatalog,
) -> Result<BTreeMap<String, PackSpiderInstruction>, String> {
    let links = all_key_links(catalog)?;
    let mut instructions: BTreeMap<String, PackSpiderInstruction> = links
        .keys()
        .map(|file_type| (file_type.clone(), PackSpiderInstruction::default()))
        .collect();
    for (file_type, type_links) in &links {
        let feature = catalog
            .feature_membership(file_type)
            .cloned()
            .unwrap_or_default();
        let shared = catalog.is_shared_file_type(file_type);
        for (key, link) in type_links {
            let KeyLink::Names {
                kind,
                key: target_key,
            } = link
            else {
                // Shared files are leaves; their parts are matched in place.
                if *link == KeyLink::Path && !shared && !feature.parts.is_empty() {
                    let instruction = instructions.get_mut(file_type).unwrap();
                    if !instruction.include_files.contains(key) {
                        instruction.include_files.push(key.clone());
                    }
                    instruction.include_kinds = feature.parts.clone();
                }
                continue;
            };
            if feature.parts.contains(kind) {
                let instruction = instructions.get_mut(file_type).unwrap();
                if catalog.is_shared_file_type(kind) {
                    part_in_shared_file(
                        instruction,
                        catalog,
                        &links,
                        type_links,
                        shared,
                        key,
                        kind,
                        target_key,
                    );
                } else if !shared {
                    instruction.connect.push(PackSpiderConnect {
                        find: PackSpiderFind::One(kind.clone()),
                        where_key: target_key.clone(),
                        matches: key.clone(),
                        should_find_multiple: None,
                    });
                }
            }
            let same = feature.same_as.contains(kind);
            if !same && !feature.part_of.contains(kind) {
                continue;
            }
            let Some(owner) = instructions.get_mut(kind) else {
                continue;
            };
            // A shared file joins through the record naming the owner; the
            // same-as connect only marks ownership.
            if shared {
                for lookup in matched_lookups(catalog, &links, file_type, key, 0) {
                    owner.include_matched_files.push(IncludeMatchedFile {
                        matches: target_key.clone(),
                        lookup,
                    });
                }
            }
            if !shared || same {
                owner.connect.push(PackSpiderConnect {
                    find: PackSpiderFind::One(file_type.clone()),
                    where_key: key.clone(),
                    matches: target_key.clone(),
                    should_find_multiple: same.then_some(false),
                });
            }
        }
    }
    Ok(instructions)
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

#[cfg(any(test, feature = "compile"))]
/// `key` of a file names a record of the shared `shared_kind` by its
/// `where_key`. The catalog joins the feature, and the record's parts are
/// followed in place; a texture catalog's record resolves to its texture paths.
#[allow(clippy::too_many_arguments)]
#[inline]
fn part_in_shared_file(
    instruction: &mut PackSpiderInstruction,
    catalog: &BedrockCatalog,
    links: &BTreeMap<String, Vec<(String, KeyLink)>>,
    source_links: &[(String, KeyLink)],
    source_shared: bool,
    key: &str,
    shared_kind: &str,
    where_key: &str,
) {
    let texture_paths = catalog
        .feature_membership(shared_kind)
        .is_some_and(|feature| feature.parts.iter().any(|part| part == "texture"))
        .then(|| {
            links
                .get(shared_kind)
                .into_iter()
                .flatten()
                .find(|(_, link)| *link == KeyLink::Path)
                .map(|(path_key, _)| path_key.clone())
        })
        .flatten();
    if let Some(include_key) = texture_paths {
        // One rule per source key and include, searching each catalog in turn.
        let existing = instruction.include_resolved_files.iter_mut().find(|rule| {
            rule.matches == key && rule.where_key == where_key && rule.include_key == include_key
        });
        match existing {
            Some(rule) => {
                if let PackSpiderFind::Many(kinds) = &mut rule.find {
                    kinds.push(shared_kind.to_owned());
                }
            }
            None => instruction
                .include_resolved_files
                .push(IncludeResolvedFile {
                    find: PackSpiderFind::Many(vec![shared_kind.to_owned()]),
                    where_key: where_key.to_owned(),
                    matches: key.to_owned(),
                    include_key,
                    resolve_direct_resource_pack: true,
                    include_in_feature_group: !source_shared,
                    element_key: source_links.iter().find_map(|(index_key, link)| {
                        matches!(link, KeyLink::Index { of } if of == key)
                            .then(|| index_key.clone())
                    }),
                }),
        }
    } else if !source_shared {
        for lookup in matched_lookups(catalog, links, shared_kind, where_key, 0) {
            instruction.include_matched_files.push(IncludeMatchedFile {
                matches: key.to_owned(),
                lookup,
            });
        }
    }
    if !source_shared {
        instruction.connect.push(PackSpiderConnect {
            find: PackSpiderFind::One(shared_kind.to_owned()),
            where_key: where_key.to_owned(),
            matches: key.to_owned(),
            should_find_multiple: None,
        });
    }
}

#[cfg(any(test, feature = "compile"))]
/// Lookups from a record of the shared `kind` matched by `where_key` to the
/// paths its parts end in, one per chain through further shared records.
#[inline]
fn matched_lookups(
    catalog: &BedrockCatalog,
    links: &BTreeMap<String, Vec<(String, KeyLink)>>,
    kind: &str,
    where_key: &str,
    depth: usize,
) -> Vec<MatchedFileLookup> {
    let Some(feature) = catalog.feature_membership(kind) else {
        return Vec::new();
    };
    let lookup = |include_key: &str, then_lookup| MatchedFileLookup {
        find: PackSpiderFind::One(kind.to_owned()),
        where_key: where_key.to_owned(),
        include_key: include_key.to_owned(),
        match_value_is_property: false,
        then_lookup,
    };
    let mut lookups = Vec::new();
    for (key, link) in links.get(kind).into_iter().flatten() {
        match link {
            // Texture paths resolve through `include_resolved_files`, which
            // keeps a shared catalog's textures out of the group; the matched
            // texture catalog itself still joins.
            KeyLink::Path if feature.parts.iter().any(|part| part == "texture") => {
                lookups.push(lookup("", None));
            }
            KeyLink::Path if !feature.parts.is_empty() => lookups.push(lookup(key, None)),
            KeyLink::Names {
                kind: next,
                key: next_key,
            } if depth < 4 && feature.parts.contains(next) && catalog.is_shared_file_type(next) => {
                for then in matched_lookups(catalog, links, next, next_key, depth + 1) {
                    lookups.push(lookup(key, Some(Box::new(then))));
                }
            }
            // A record naming a file of its own (a fog) brings that file.
            KeyLink::Names {
                kind: next,
                key: next_key,
            } if feature.parts.contains(next) => {
                let file = MatchedFileLookup {
                    find: PackSpiderFind::One(next.clone()),
                    where_key: next_key.clone(),
                    include_key: String::new(),
                    match_value_is_property: false,
                    then_lookup: None,
                };
                lookups.push(lookup(key, Some(Box::new(file))));
            }
            _ => {}
        }
    }
    lookups
}

#[cfg(any(test, feature = "compile"))]
/// Every file type's key links, from its validated lightning-cache
/// instructions. A file definition naming a missing or invalid cache file
/// fails compilation.
#[inline]
fn all_key_links(
    catalog: &BedrockCatalog,
) -> Result<BTreeMap<String, Vec<(String, KeyLink)>>, String> {
    let mut links = BTreeMap::new();
    for (file_type, name) in catalog.lightning_cache_files() {
        // The bundle compiler validates every source before this pass.
        let instructions = crate::lightning_cache::load_lightning_instructions(name)
            .ok_or_else(|| format!("{file_type} names missing lightningCache/{name}"))?;
        links.insert(
            file_type.to_owned(),
            key_links(catalog, file_type, &instructions),
        );
    }
    Ok(links)
}

#[cfg(any(test, feature = "compile"))]
/// What the values of one lightning-cache key name.
#[derive(Debug, Clone, PartialEq, Eq)]
enum KeyLink {
    /// Files of `kind` whose `key` holds the value, from the schema
    /// reference where the value is cached.
    Names { kind: String, key: String },
    /// Project-relative paths, from the key's path-resolving transform.
    Path,
    /// Element indexes into the array record the key `of` names.
    Index { of: String },
}

#[cfg(any(test, feature = "compile"))]
/// Each cache key's links for one file type, in declaration order.
#[inline]
fn key_links(
    catalog: &BedrockCatalog,
    file_type: &str,
    entries: &[crate::lightning_cache::LightningInstruction],
) -> Vec<(String, KeyLink)> {
    use crate::lightning_cache::{LightningSource, Transform};
    let mut links: Vec<(String, KeyLink)> = Vec::new();
    let mut add = |key: &str, link: KeyLink| {
        if !links
            .iter()
            .any(|(known, known_link)| known == key && *known_link == link)
        {
            links.push((key.to_owned(), link));
        }
    };
    let expanded: Vec<Vec<String>> = entries
        .iter()
        .map(|entry| entry.path.expanded().unwrap_or_default())
        .collect();
    let names_path = |entry: &crate::lightning_cache::LightningInstruction| {
        entry.transform.iter().any(|transform| {
            matches!(
                transform,
                Transform::ResolvePackPath { .. }
                    | Transform::ResolveScriptImport
                    | Transform::ResolveRelativeToFile { .. }
            )
        })
    };
    // Commands and scripts are not JSON values; their schema location is a
    // command string, not a reference. NBT values are described by the file
    // type's schema like JSON ones.
    let reads_values =
        |source: LightningSource| matches!(source, LightningSource::Json | LightningSource::Nbt);
    let mut walked: Vec<&str> = entries
        .iter()
        .zip(&expanded)
        .filter(|(entry, _)| {
            !names_path(entry) && entry.index_of.is_none() && reads_values(entry.source)
        })
        .flat_map(|(_, paths)| paths.iter().map(String::as_str))
        .collect();
    walked.sort_unstable();
    walked.dedup();
    // Only kinds the file type relates to can become a relationship.
    let kinds: Vec<&str> = catalog
        .feature_membership(file_type)
        .into_iter()
        .flat_map(|feature| [&feature.parts, &feature.part_of, &feature.same_as])
        .flatten()
        .map(String::as_str)
        .collect();
    let references = catalog.named_kinds_at_lightning_paths(file_type, &walked, &kinds);
    for (entry, paths) in entries.iter().zip(&expanded) {
        if let Some(of) = &entry.index_of {
            add(&entry.cache_key, KeyLink::Index { of: of.clone() });
            continue;
        }
        if names_path(entry) {
            add(&entry.cache_key, KeyLink::Path);
            continue;
        }
        if !reads_values(entry.source) {
            continue;
        }
        for path in paths {
            let Ok(index) = walked.binary_search(&path.as_str()) else {
                continue;
            };
            for (kind, key) in &references[index] {
                // Keys cached from the same location (`identifier` and
                // `prefixedIdentifier`) share its references; one named like
                // the referenced key takes them.
                let named_like_target =
                    entries.iter().zip(&expanded).any(|(other, other_paths)| {
                        &other.cache_key == key
                            && reads_values(other.source)
                            && other_paths.contains(path)
                    });
                let takes_reference = if !named_like_target {
                    true
                } else if kind == file_type {
                    // `name:parent`: the parent refers, the name doesn't.
                    &entry.cache_key != key
                } else {
                    &entry.cache_key == key
                };
                if takes_reference {
                    add(
                        &entry.cache_key,
                        KeyLink::Names {
                            kind: kind.clone(),
                            key: key.clone(),
                        },
                    );
                }
            }
        }
    }
    links
}

/// A file type's compiled relationships.
pub(crate) fn instruction_for_file_type(file_type: &str) -> Option<&'static PackSpiderInstruction> {
    instructions()?.get(file_type)
}

/// Every file type's compiled relationships, in id order.
pub(crate) fn instructions_by_type(
) -> impl Iterator<Item = (&'static String, &'static PackSpiderInstruction)> {
    instructions().into_iter().flatten()
}

fn short_texture_key(value: &str) -> &str {
    value.rsplit_once(':').map_or(value, |(_, short)| short)
}

#[cfg(test)]
fn texture_keys_match(left: &str, right: &str) -> bool {
    left == right || short_texture_key(left) == short_texture_key(right)
}

pub(crate) fn texture_data_key_from_cache_path(path: &str) -> Option<Cow<'_, str>> {
    let suffix = path.split_once("/texture_data/")?.1;
    suffix
        .split('/')
        .next()
        .filter(|key| !key.is_empty())
        .map(salp_json::decode_pointer_segment_cow)
}

/// Select the concrete paths emitted by itemTexture/terrainTexture lightning
/// entries for one texture_data key. The provenance path keeps a catalog with
/// multiple textures from attaching every image to every item or block.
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

    fn extend<T: IntoIterator<Item = V>>(&mut self, values: T) {
        const INDEX_THRESHOLD: usize = 32;
        for value in values {
            match &mut self.sorted {
                Some(sorted) => {
                    let items = &self.items;
                    let Err(at) =
                        sorted.binary_search_by(|&index| items[index as usize].cmp(&value))
                    else {
                        continue;
                    };
                    sorted.insert(at, self.items.len() as u32);
                    self.items.push(value);
                }
                None => {
                    if self.items.contains(&value) {
                        continue;
                    }
                    self.items.push(value);
                    if self.items.len() == INDEX_THRESHOLD {
                        let items = &self.items;
                        let mut sorted: Vec<u32> = (0..items.len() as u32).collect();
                        sorted.sort_unstable_by(|&a, &b| items[a as usize].cmp(&items[b as usize]));
                        self.sorted = Some(sorted);
                    }
                }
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

fn append_unique<T: IntoIterator<Item = String>>(target: &mut UniqueList, values: T) {
    target.extend(values);
}

/// `rule.matches` values in source order, each with the element its
/// `element_key` value beside it picks.
fn references_with_elements<'a>(
    entry: &'a LightningFileEntry,
    rule: &IncludeResolvedFile,
) -> Vec<(&'a str, Option<&'a str>)> {
    let Some(element_key) = &rule.element_key else {
        return cache_values_in_source_order(entry, &rule.matches)
            .into_iter()
            .map(|reference| (reference, None))
            .collect();
    };
    let mut references: Vec<(&'a str, Option<&'a str>)> = Vec::new();
    for row in entry.rows_for_key(&rule.matches) {
        let parent = pointer_parent(row.path);
        // The first element row beside it: under the same parent, one level.
        let element = entry
            .rows_under(element_key, parent)
            .into_iter()
            .flatten()
            .copied()
            .filter(|&other| {
                entry
                    .row(other as usize)
                    .is_some_and(|other| pointer_parent(other.path) == parent)
            })
            .min()
            .and_then(|other| entry.row(other as usize))
            .map(|other| other.value);
        let reference = (row.value, element);
        if !references.contains(&reference) {
            references.push(reference);
        }
    }
    references
}

fn cache_values_in_source_order<'a>(
    entry: &'a LightningFileEntry,
    cache_key: &str,
) -> Vec<&'a str> {
    let mut values = UniqueList::new();
    values.extend(entry.rows_for_key(cache_key).map(|row| row.value));
    if values.as_slice().is_empty() {
        values.extend(entry.data(cache_key).into_iter().flatten());
    }
    values.into_vec()
}

#[cfg(test)]
fn catalog_cache_paths(
    entry: &LightningFileEntry,
    match_key: &str,
    include_key: &str,
    key: &str,
) -> Vec<String> {
    let all_paths = entry
        .data(include_key)
        .map(LightningValues::to_vec)
        .unwrap_or_default();
    if all_paths.is_empty() {
        return Vec::new();
    }

    let matching_texture_parents: BTreeSet<_> = entry
        .rows_for_key(match_key)
        .filter(|value| texture_keys_match(value.value, key))
        .map(|value| pointer_parent(value.path).to_owned())
        .collect();
    let mut paths = UniqueList::new();
    for value in entry.rows_for_key(include_key) {
        if texture_data_key_from_cache_path(value.path)
            .is_some_and(|candidate| texture_keys_match(&candidate, key))
            || matching_texture_parents.contains(pointer_parent(value.path))
        {
            append_unique(&mut paths, [value.value.to_owned()]);
        }
    }
    // Keep the helper useful for synthetic/test stores and older cache entries
    // without provenance when the catalog has only one matching image.
    if paths.as_slice().is_empty()
        && entry.data(match_key).is_some_and(|keys| {
            keys.iter()
                .any(|candidate| texture_keys_match(candidate, key))
        })
        && all_paths.len() == 1
    {
        append_unique(&mut paths, all_paths);
    }
    paths.into_vec()
}

#[cfg(test)]
fn path_matches_scope(path: &str, scope: &str) -> bool {
    path == scope
        || path
            .strip_prefix(scope)
            .is_some_and(|tail| tail.starts_with('/'))
}

/// Return values only within records whose exact identifier matched. The
/// source pointer distinguishes entries even when they share one physical file.
/// Reads the entry's row index, so a catalog is never scanned per reference.
fn matched_catalog_values<'a>(
    entry: &'a LightningFileEntry,
    lookup: &MatchedFileLookup,
    reference: &str,
) -> Option<Vec<&'a str>> {
    let scopes: BTreeSet<&str> = entry
        .rows_with_value(&lookup.where_key, reference)
        .iter()
        .filter_map(|&row| entry.row(row as usize))
        .map(|row| {
            if lookup.match_value_is_property {
                pointer_parent(row.path)
            } else {
                row.path
            }
        })
        .collect();
    if scopes.is_empty() {
        // No guessed associations for old cache entries without provenance.
        // A sole value is unambiguous and keeps synthetic stores useful.
        return entry
            .data(&lookup.where_key)
            .filter(|values| values.contains(reference))
            .and_then(|_| entry.data(&lookup.include_key))
            .filter(|values| values.len() == 1)
            .map(|values| values.iter().collect());
    }
    // Included rows within any scope, in row (source) order.
    let mut rows: Vec<u32> = scopes
        .iter()
        .flat_map(|scope| entry.rows_under(&lookup.include_key, scope))
        .flatten()
        .copied()
        .collect();
    rows.sort_unstable();
    rows.dedup();
    let mut values = UniqueList::new();
    for row in rows {
        if let Some(row) = entry.row(row as usize) {
            values.extend([row.value]);
        }
    }
    Some(values.into_vec())
}

fn resolve_matched_files<S: GroupSource + ?Sized>(
    source: &S,
    lookup: &MatchedFileLookup,
    references: &[&str],
    connected: &mut BTreeSet<String>,
) {
    if references.is_empty() {
        return;
    }
    // A vanilla catalog may omit the default namespace. Keep full names
    // first and skip aliases the source already supplied.
    let short = references
        .iter()
        .filter_map(|name| name.strip_prefix("minecraft:"))
        .filter(|name| !references.contains(name));
    let mut answered = HashSet::new();
    for file_type in lookup.find.as_slice() {
        for (catalog_path, catalog) in source.files_of_type(file_type) {
            let fallback = source.fallback(&catalog_path);
            for reference in references.iter().copied().chain(short.clone()) {
                if fallback && answered.contains(reference) {
                    continue;
                }
                let Some(values) = matched_catalog_values(catalog, lookup, reference) else {
                    continue;
                };
                if !connected.contains(catalog_path.as_ref()) {
                    connected.insert(catalog_path.to_string());
                }
                if !fallback {
                    answered.insert(reference);
                }
                if let Some(next) = &lookup.then_lookup {
                    resolve_matched_files(source, next, &values, connected);
                } else {
                    connected.extend(
                        values
                            .into_iter()
                            .map(|value| source.resolve_path(&catalog_path, value)),
                    );
                }
            }
        }
    }
}

/// What a feature-group walk reads: one lightning store, or packs layered
/// over a vanilla release ([`crate::Layers`]). Paths are the source's answer
/// paths.
pub(crate) trait GroupSource {
    fn entry(&self, path: &str) -> Option<&LightningFileEntry>;
    fn find_files(
        &self,
        kinds: &[String],
        key: &str,
        matches: LightningValues<'_>,
        all: bool,
    ) -> Vec<String>;
    /// Files of a type in play, primary files first.
    fn files_of_type(&self, kind: &str) -> Vec<(Cow<'_, str>, &LightningFileEntry)>;
    /// A path value read from the file at `from`, at its answer path.
    fn resolve_path(&self, _from: &str, value: &str) -> String {
        value.to_owned()
    }
    /// Whether the file at `path` only fills in records the primary files
    /// leave out (a vanilla catalog under the project's).
    fn fallback(&self, _path: &str) -> bool {
        false
    }
    /// Record names the primary layer supplies in place of fallback records.
    fn overridden_records(&self, _kind: &str, _key: &str) -> Option<Arc<HashSet<String>>> {
        None
    }
    /// A member's kind when it has no entry.
    fn classify(&self, path: &str) -> String {
        classify_member_kind(path)
    }
}

impl LightningStore {
    fn first_matching(
        &self,
        kinds: &[String],
        key: &str,
        values: LightningValues<'_>,
    ) -> Option<&str> {
        kinds.iter().find_map(|kind| {
            let names = self.names_in(kind, key);
            // Each name's files are already in path order.
            values
                .iter()
                .filter_map(|value| names.slots(value).first())
                .map(|slot| &*self.paths[*slot as usize])
                .min()
        })
    }
}

impl GroupSource for LightningStore {
    fn entry(&self, path: &str) -> Option<&LightningFileEntry> {
        self.get(path)
    }
    fn find_files(
        &self,
        kinds: &[String],
        key: &str,
        matches: LightningValues<'_>,
        all: bool,
    ) -> Vec<String> {
        if !all {
            return self
                .first_matching(kinds, key, matches)
                .map(str::to_owned)
                .into_iter()
                .collect();
        }
        let mut paths = Vec::new();
        for kind in kinds {
            let names = self.names_in(kind, key);
            // The caller already deduplicates and sorts all edges together.
            for value in matches {
                paths.extend(names.paths(value).map(str::to_owned));
            }
        }
        paths
    }
    fn files_of_type(&self, kind: &str) -> Vec<(Cow<'_, str>, &LightningFileEntry)> {
        self.entries_of_type(kind)
            .map(|(path, entry)| (Cow::Borrowed(path), entry))
            .collect()
    }
}

/// A matched-record edge names a catalog on its lookup chain or a
/// terminal value in one of those catalogs. Check that necessary condition
/// once per rule before resolving any source records.
fn may_name(store: &LightningStore, lookup: &MatchedFileLookup, path: &str) -> bool {
    lookup.find.as_slice().iter().any(|kind| {
        store.of_type(kind, path).is_some()
            || (lookup.then_lookup.is_none()
                && store.names_in(kind, &lookup.include_key).contains(path))
    }) || lookup
        .then_lookup
        .as_deref()
        .is_some_and(|next| may_name(store, next, path))
}

/// Reverse one target through the store's existing posting lists. Only
/// first-match rules depend on precedence among other possible targets.
/// Catalog joins still use the forward resolver to preserve record scope.
pub(crate) fn incoming_files<'a>(store: &'a LightningStore, path: &str) -> BTreeSet<&'a str> {
    let target = store.get(path);
    let kind = target.map_or_else(
        || Cow::Owned(store.classify(path)),
        |entry| Cow::Borrowed(&*entry.file_type),
    );
    let mut incoming = BTreeSet::new();
    for source_kind in store.kinds() {
        let Some(rules) = instruction_for_file_type(source_kind) else {
            continue;
        };
        for rule in &rules.connect {
            let Some(values) = target
                .filter(|_| rule.find.as_slice().iter().any(|k| k == kind.as_ref()))
                .and_then(|entry| entry.data(&rule.where_key))
            else {
                continue;
            };
            let names = store.names_in(source_kind, &rule.matches);
            for value in values {
                for &slot in names.slots(value) {
                    let (source, entry) = store.row(slot);
                    if rule.should_find_multiple != Some(false)
                        || entry.data(&rule.matches).is_some_and(|matches| {
                            store.first_matching(rule.find.as_slice(), &rule.where_key, matches)
                                == Some(path)
                        })
                    {
                        incoming.insert(source);
                    }
                }
            }
        }
        if rules.include_kinds.iter().any(|k| k == kind.as_ref()) {
            for key in &rules.include_files {
                let names = store.names_in(source_kind, key);
                incoming.extend(names.slots(path).iter().map(|&slot| store.row(slot).0));
            }
        }
        for rule in &rules.include_matched_files {
            if !may_name(store, &rule.lookup, path) {
                continue;
            }
            for (source, entry) in store.entries_of_type(source_kind) {
                if entry.data(&rule.matches).is_none() {
                    continue;
                }
                let mut paths = BTreeSet::new();
                resolve_matched_files(
                    store,
                    &rule.lookup,
                    &cache_values_in_source_order(entry, &rule.matches),
                    &mut paths,
                );
                if paths.contains(path) {
                    incoming.insert(source);
                }
            }
        }
        // Derived textures and sidecars have no raw posting list.
        if resolves_textures(source_kind) {
            for (source, entry) in store.entries_of_type(source_kind) {
                if entry
                    .feature_group_texture_paths()
                    .iter()
                    .any(|texture| texture == path)
                {
                    incoming.insert(source);
                }
            }
        }
    }
    incoming.remove(path);
    incoming
}

/// One-hop connected files for a path (bridge `loadAllConnected`).
pub(crate) fn connected_files<S: GroupSource + ?Sized>(source: &S, path: &str) -> BTreeSet<String> {
    let Some(entry) = source.entry(path) else {
        return BTreeSet::new();
    };

    entry_neighbors(source, path, entry)
}

fn entry_neighbors<S: GroupSource + ?Sized>(
    source: &S,
    path: &str,
    entry: &LightningFileEntry,
) -> BTreeSet<String> {
    let mut connected = BTreeSet::new();

    if let Some(instructions) = instruction_for_file_type(&entry.file_type) {
        for connect in &instructions.connect {
            let Some(matches_one_of) = entry.data(&connect.matches) else {
                continue;
            };
            if matches_one_of.is_empty() {
                continue;
            }
            let fetch_all = connect.should_find_multiple.unwrap_or(true);
            for found in source.find_files(
                connect.find.as_slice(),
                &connect.where_key,
                matches_one_of,
                fetch_all,
            ) {
                if found != path {
                    connected.insert(found);
                }
            }
        }

        for rule in &instructions.include_matched_files {
            resolve_matched_files(
                source,
                &rule.lookup,
                &cache_values_in_source_order(entry, &rule.matches),
                &mut connected,
            );
        }

        for cache_key in &instructions.include_files {
            if let Some(paths) = entry.data(cache_key) {
                for include_path in paths {
                    let include_path = source.resolve_path(path, include_path);
                    if include_path != path
                        && instructions
                            .include_kinds
                            .contains(&member_kind(source, &include_path))
                    {
                        connected.insert(include_path);
                    }
                }
            }
        }
    }

    connected.extend(
        entry
            .feature_group_texture_paths()
            .iter()
            .map(|texture| source.resolve_path(path, texture)),
    );

    connected
}

/// BFS feature group starting from a seed path, walking packSpider edges.
pub fn feature_group_for_path(store: &LightningStore, seed_path: &str) -> FeatureGroup {
    feature_group_for_path_with_classification(store, seed_path, &classify_member_kind)
}

pub(crate) fn feature_group_for_path_with_classification<S: GroupSource + ?Sized>(
    store: &S,
    seed_path: &str,
    classify: &dyn Fn(&str) -> String,
) -> FeatureGroup {
    let seed_path = normalize_slashes(seed_path);
    let mut visited = BTreeSet::new();
    let mut queue = VecDeque::new();
    queue.push_back(seed_path.clone());
    visited.insert(seed_path.clone());

    let mut members = Vec::new();
    let mut connections = Vec::new();
    let mut seed_identifier = None;
    let mut texture_priority = BTreeMap::new();

    while let Some(path) = queue.pop_front() {
        let entry = store.entry(&path);
        let kind = entry
            .map(|e| e.file_type.to_string())
            .unwrap_or_else(|| classify(&path));
        let identifiers = entry
            .and_then(|e| e.data("identifier"))
            .map(LightningValues::to_vec)
            .unwrap_or_default();
        if path == seed_path {
            seed_identifier = identifiers.first().cloned();
        }
        let role = if path == seed_path {
            "seed"
        } else if entry.is_some() {
            "connected"
        } else {
            "asset"
        };
        members.push(FeatureGroupMember {
            path: path.clone(),
            kind,
            role: role.to_owned(),
            identifiers,
            records: None,
            references: None,
            owned: None,
        });

        if let Some(entry) = entry {
            for texture_path in entry.feature_group_texture_paths() {
                let priority = texture_priority.len();
                texture_priority
                    .entry(store.resolve_path(&path, texture_path))
                    .or_insert(priority);
            }
        }

        for next in connected_files(store, &path) {
            if next == path {
                continue;
            }
            if visited.insert(next.clone()) {
                queue.push_back(next.clone());
            }
            connections.push(FeatureGroupConnection {
                from: path.clone(),
                to: next,
            });
        }
    }

    members.sort_by(|a, b| match (a.kind.as_str(), b.kind.as_str()) {
        ("texture", "texture") => texture_priority
            .get(&a.path)
            .cmp(&texture_priority.get(&b.path))
            .then(a.path.cmp(&b.path)),
        ("texture", _) => std::cmp::Ordering::Greater,
        (_, "texture") => std::cmp::Ordering::Less,
        _ => a.path.cmp(&b.path),
    });
    annotate_shared_records(store, &mut members);
    let duplicate = duplicate_rule(&members);
    mark_owned_members(store, &mut members, seed_identifier.as_deref());
    FeatureGroup {
        seed_path: Some(seed_path),
        seed_identifier,
        members,
        connections: Some(connections),
        duplicate,
    }
}

/// The seed kind's `duplicate` rule from its file definition.
fn duplicate_rule(members: &[FeatureGroupMember]) -> Option<FeatureDuplicateRule> {
    let seed = members.iter().find(|member| member.role == "seed")?;
    let rule = bundled_catalog()?.duplication(&seed.kind)?;
    Some(FeatureDuplicateRule {
        label: rule.label.clone(),
        owns: rule
            .owns
            .iter()
            .map(|owned| owned.kind().to_owned())
            .collect(),
        name_key: rule.name_key.clone(),
        related_name_keys: rule.related_name_keys.clone(),
        skip: rule.skip.clone(),
    })
}

/// Mark the members a duplicate owns: the seed, and members of an owned kind
/// whose rule's cache key contains the seed's identifier.
fn mark_owned_members<S: GroupSource + ?Sized>(
    store: &S,
    members: &mut [FeatureGroupMember],
    seed_identifier: Option<&str>,
) {
    let Some(seed) = members.iter().find(|member| member.role == "seed") else {
        return;
    };
    let Some(rule) = bundled_catalog().and_then(|catalog| catalog.duplication(&seed.kind)) else {
        return;
    };
    for member in members.iter_mut() {
        let owned = member.role == "seed"
            || seed_identifier.is_some_and(|identifier| {
                rule.owns
                    .iter()
                    .filter(|owned| owned.kind() == member.kind)
                    .any(|owned| {
                        store
                            .entry(&member.path)
                            .and_then(|entry| entry.data(owned.cache_key()))
                            .is_some_and(|values| values.contains(identifier))
                    })
            });
        member.owned = Some(owned);
    }
}

pub(crate) use crate::index_facts::indexing_catalog as bundled_catalog;

/// One rule's view of a reference: which shared kinds it searches, the
/// cache key holding the record keys there, the referencing cache key, and
/// the next lookup into the records it finds.
struct RecordRule<'a> {
    find: &'a [String],
    where_key: &'a str,
    matches: &'a str,
    value_is_property: bool,
    /// Texture resolution matches short keys in every namespace. Matched
    /// catalog lookups only expand the default namespace, direct links neither.
    texture: bool,
    /// `includeMatched`: the cache key whose values inside a matched
    /// record feed `then`.
    include_key: Option<&'a str>,
    then: Option<&'a MatchedFileLookup>,
}

impl<'a> RecordRule<'a> {
    fn short_reference<'v>(&self, value: &'v str) -> Option<&'v str> {
        if self.texture {
            value.rsplit_once(':').map(|(_, short)| short)
        } else {
            self.include_key?;
            value.strip_prefix("minecraft:")
        }
    }

    fn lookup(lookup: &'a MatchedFileLookup, matches: &'a str) -> Self {
        Self {
            find: lookup.find.as_slice(),
            where_key: &lookup.where_key,
            matches,
            value_is_property: lookup.match_value_is_property,
            texture: false,
            include_key: Some(&lookup.include_key),
            then: lookup.then_lookup.as_deref(),
        }
    }
}

/// Fill `records` on shared members and `references` on the members that
/// name them, from the same packSpider rules and lightning provenance that
/// built the group. Nothing here knows a file type: every rule targeting a
/// shared file type contributes.
fn annotate_shared_records<S: GroupSource + ?Sized>(store: &S, members: &mut [FeatureGroupMember]) {
    let Some(catalog) = bundled_catalog() else {
        return;
    };
    let shared: Vec<usize> = (0..members.len())
        .filter(|&index| catalog.is_shared_file_type(&members[index].kind))
        .collect();
    if shared.is_empty() {
        return;
    }
    let mut records = vec![BTreeSet::new(); members.len()];
    let mut references = vec![BTreeSet::new(); members.len()];
    // Ordinary members reference shared records with all their values. A
    // shared file is a source only inside the records this feature uses, so
    // those passes repeat while new records appear.
    let ordinary: Vec<usize> = (0..members.len())
        .filter(|index| !shared.contains(index))
        .collect();
    let mut sources = ordinary;
    let mut seen = 0;
    loop {
        for &source in &sources {
            collect_source_records(
                store,
                members,
                &shared,
                source,
                &mut records,
                &mut references,
            );
        }
        let total: usize = records.iter().map(BTreeSet::len).sum();
        if total == seen {
            break;
        }
        seen = total;
        sources = shared.clone();
    }
    for index in shared {
        members[index].records = Some(std::mem::take(&mut records[index]).into_iter().collect());
    }
    for (member, found) in members.iter_mut().zip(references) {
        if !found.is_empty() {
            member.references = Some(found.into_iter().collect());
        }
    }
}

/// Match one member's referencing values against the shared members' records.
/// A shared source only contributes values inside its own known records.
fn collect_source_records<S: GroupSource + ?Sized>(
    store: &S,
    members: &[FeatureGroupMember],
    shared: &[usize],
    source: usize,
    records: &mut [BTreeSet<FeatureGroupRecord>],
    references: &mut [BTreeSet<FeatureGroupReference>],
) {
    let Some(entry) = store.entry(&members[source].path) else {
        return;
    };
    let Some(instructions) = instruction_for_file_type(&entry.file_type) else {
        return;
    };
    // Each scope with its `/`-terminated prefix, so rows match without allocating.
    let scopes: Option<Vec<(String, String)>> = shared.contains(&source).then(|| {
        records[source]
            .iter()
            .map(|record| (record.pointer.clone(), format!("{}/", record.pointer)))
            .collect()
    });
    let in_scope = |path: &str| {
        scopes.as_ref().is_none_or(|scopes| {
            scopes
                .iter()
                .any(|(scope, prefix)| path == scope || path.starts_with(prefix.as_str()))
        })
    };
    let rules = instructions
        .connect
        .iter()
        .map(|rule| RecordRule {
            find: rule.find.as_slice(),
            where_key: &rule.where_key,
            matches: &rule.matches,
            value_is_property: false,
            texture: false,
            include_key: None,
            then: None,
        })
        .chain(
            instructions
                .include_resolved_files
                .iter()
                .map(|rule| RecordRule {
                    find: rule.find.as_slice(),
                    where_key: &rule.where_key,
                    matches: &rule.matches,
                    value_is_property: false,
                    texture: true,
                    include_key: None,
                    then: None,
                }),
        )
        .chain(
            instructions
                .include_matched_files
                .iter()
                .map(|rule| RecordRule::lookup(&rule.lookup, &rule.matches)),
        )
        .collect::<Vec<_>>();
    for rule in &rules {
        let values: Vec<(String, String)> = entry
            .rows_for_key(rule.matches)
            .filter(|row| in_scope(row.path))
            .map(|row| (row.path.to_owned(), row.value.to_owned()))
            .collect();
        match_records(
            store, members, shared, source, &values, rule, records, references,
        );
    }
}

/// Match `values` (pointer, value) of member `source` against the records of
/// every shared member the rule searches, then follow its `then` lookup with
/// the values inside each matched record.
#[allow(clippy::too_many_arguments)]
fn match_records<S: GroupSource + ?Sized>(
    store: &S,
    members: &[FeatureGroupMember],
    shared: &[usize],
    source: usize,
    values: &[(String, String)],
    rule: &RecordRule<'_>,
    records: &mut [BTreeSet<FeatureGroupRecord>],
    references: &mut [BTreeSet<FeatureGroupReference>],
) {
    if values.is_empty() {
        return;
    }
    for &target in shared {
        if target == source || !rule.find.contains(&members[target].kind) {
            continue;
        }
        let Some(entry) = store.entry(&members[target].path) else {
            continue;
        };
        // The rows naming a value, by its full name or, for a symbolic key,
        // its short name: lookups, not a scan of the catalog.
        let mut named_rows: Vec<u32> = values
            .iter()
            .flat_map(|(_, value)| {
                let short = rule.short_reference(value);
                std::iter::once(value.as_str())
                    .chain(short)
                    .flat_map(|name| entry.rows_with_value(rule.where_key, name))
                    .copied()
            })
            .collect();
        named_rows.sort_unstable();
        named_rows.dedup();
        let overridden = if store.fallback(&members[target].path) {
            store.overridden_records(&entry.file_type, rule.where_key)
        } else {
            None
        };
        for row in named_rows
            .into_iter()
            .filter_map(|row| entry.row(row as usize))
        {
            if overridden
                .as_ref()
                .is_some_and(|keys| keys.contains(row.value))
            {
                continue;
            }
            let named = values.iter().filter(|(_, value)| {
                value == row.value || rule.short_reference(value) == Some(row.value)
            });
            let mut matched = false;
            for (pointer, value) in named {
                matched = true;
                references[source].insert(FeatureGroupReference {
                    pointer: pointer.clone(),
                    value: value.clone(),
                    target: members[target].path.clone(),
                });
            }
            if !matched {
                continue;
            }
            let own_key = !rule.value_is_property
                && pointer_last_segment(row.path).as_deref() == Some(row.value)
                && bundled_catalog()
                    .and_then(|catalog| {
                        crate::project_index::compiled_lightning(catalog, &entry.file_type)
                    })
                    .is_some_and(|rules| {
                        rules.reads_key_at(rule.where_key, pointer_parent(row.path))
                    });
            let scope = if own_key {
                row.path.to_owned()
            } else {
                pointer_parent(row.path).to_owned()
            };
            records[target].insert(FeatureGroupRecord {
                pointer: scope.clone(),
                key: row.value.to_owned(),
                key_pointer: (!own_key).then(|| row.path.to_owned()),
            });
            if let (Some(include_key), Some(then)) = (rule.include_key, rule.then) {
                let mut inside: Vec<u32> = entry
                    .rows_under(include_key, &scope)
                    .into_iter()
                    .flatten()
                    .copied()
                    .collect();
                inside.sort_unstable();
                let inner: Vec<(String, String)> = inside
                    .into_iter()
                    .filter_map(|inner| entry.row(inner as usize))
                    .map(|inner| (inner.path.to_owned(), inner.value.to_owned()))
                    .collect();
                match_records(
                    store,
                    members,
                    shared,
                    target,
                    &inner,
                    &RecordRule::lookup(then, include_key),
                    records,
                    references,
                );
            }
        }
    }
}

/// The unescaped last segment of a JSON pointer.
fn pointer_last_segment(path: &str) -> Option<Cow<'_, str>> {
    Some(salp_json::decode_pointer_segment_cow(
        path.rsplit_once('/')?.1,
    ))
}

/// Dense path handle for a PackSpider CSR walk.
///
/// Bits 0..24 are an index. Indexed files use their rank in path order.
/// Externals (paths named by an edge but absent from the store) use
/// `indexed_count + n`. Bit 24 is set for externals.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct FileId(u32);

const FILE_INDEX_BITS: u32 = 24;
const FILE_INDEX_MASK: u32 = (1 << FILE_INDEX_BITS) - 1;
const FILE_EXTERNAL_BIT: u32 = 1 << FILE_INDEX_BITS;

impl FileId {
    fn pack(index: usize, external: bool) -> Self {
        let index = u32::try_from(index).expect("PackSpider file index fits in u32");
        assert!(
            index <= FILE_INDEX_MASK,
            "PackSpider graph exceeds FileId index space"
        );
        Self(index | if external { FILE_EXTERNAL_BIT } else { 0 })
    }

    #[inline]
    fn index(self) -> usize {
        (self.0 & FILE_INDEX_MASK) as usize
    }

    #[inline]
    fn is_external(self) -> bool {
        self.0 & FILE_EXTERNAL_BIT != 0
    }
}

/// Compressed-sparse-row PackSpider adjacency.
///
/// Built once per project revision (`index_queries::pack_spider_graph`) and
/// shared by feature groups and the reference graph. Single-target and
/// whole-project walks read the same per-kind posting lists.
#[derive(Debug, Default, Clone, PartialEq, Eq)]
pub struct PackSpiderGraph {
    indexed_count: u32,
    external_paths: Vec<String>,
    /// `neighbors[offsets[i]..offsets[i + 1]]` are the outgoing edges of file `i`.
    offsets: Vec<u32>,
    neighbors: Vec<FileId>,
}

impl PackSpiderGraph {
    /// Expand every indexed file's PackSpider out-edges once.
    pub fn build(store: &LightningStore) -> Self {
        let indexed_count = store.len();
        let mut offsets = Vec::with_capacity(indexed_count + 1);
        let mut neighbors = Vec::new();
        offsets.push(0);
        let mut external_paths: Vec<String> = Vec::new();
        let mut external_ids: BTreeMap<String, u32> = BTreeMap::new();
        for slot in 0..indexed_count {
            let (path, entry) = store.ranked(slot);
            for next in entry_neighbors(store, path, entry) {
                let id = match store.rank(&next) {
                    Some(found) if found != slot => FileId::pack(found, false),
                    Some(_) => continue,
                    None => {
                        let local = if let Some(&id) = external_ids.get(&next) {
                            id
                        } else {
                            let id = external_paths.len() as u32;
                            external_ids.insert(next.clone(), id);
                            external_paths.push(next);
                            id
                        };
                        FileId::pack(indexed_count + local as usize, true)
                    }
                };
                neighbors.push(id);
            }
            offsets.push(u32::try_from(neighbors.len()).expect("too many PackSpider edges"));
        }
        // External nodes have no outgoing edges.
        offsets.resize(
            indexed_count + external_paths.len() + 1,
            *offsets.last().unwrap(),
        );

        Self {
            indexed_count: indexed_count as u32,
            external_paths,
            offsets,
            neighbors,
        }
    }

    pub fn file_count(&self) -> usize {
        self.indexed_count as usize + self.external_paths.len()
    }

    fn path<'a>(&'a self, store: &'a LightningStore, id: FileId) -> &'a str {
        let index = id.index();
        if id.is_external() {
            &self.external_paths[index - self.indexed_count as usize]
        } else {
            store.ranked(index).0
        }
    }

    fn neighbors(&self, id: FileId) -> &[FileId] {
        let index = id.index();
        let start = self.offsets[index] as usize;
        let end = self.offsets[index + 1] as usize;
        &self.neighbors[start..end]
    }

    /// The path of node `index`: indexed files first, in store order, then
    /// the paths their edges name that the store does not hold.
    pub(crate) fn node_path<'a>(&'a self, store: &'a LightningStore, index: usize) -> &'a str {
        let external = index >= self.indexed_count as usize;
        self.path(store, FileId::pack(index, external))
    }

    /// The node indexes `index` has an edge to.
    pub(crate) fn node_neighbors(&self, index: usize) -> impl ExactSizeIterator<Item = usize> + '_ {
        let start = self.offsets[index] as usize;
        let end = self.offsets[index + 1] as usize;
        self.neighbors[start..end].iter().map(|id| id.index())
    }

    /// Whether node `index` is an indexed file rather than a named path.
    pub(crate) fn node_is_indexed(&self, index: usize) -> bool {
        index < self.indexed_count as usize
    }
}

/// Feature groups for every file whose type is a packSpider seed.
///
/// Compiles edges into a [`PackSpiderGraph`] once, then flood-fills unclaimed
/// seeds. The graph is not retained.
pub fn feature_groups(store: &LightningStore, seed_types: &[String]) -> Vec<FeatureGroup> {
    feature_groups_with_classification(store, seed_types, &classify_member_kind)
}

pub(crate) fn feature_groups_with_classification(
    store: &LightningStore,
    seed_types: &[String],
    classify: &dyn Fn(&str) -> String,
) -> Vec<FeatureGroup> {
    let graph = PackSpiderGraph::build(store);
    feature_groups_with_graph_and_classification(store, &graph, seed_types, classify)
}

/// Walk an already-built CSR graph.
pub fn feature_groups_with_graph(
    store: &LightningStore,
    graph: &PackSpiderGraph,
    seed_types: &[String],
) -> Vec<FeatureGroup> {
    feature_groups_with_graph_and_classification(store, graph, seed_types, &classify_member_kind)
}

pub(crate) fn feature_groups_with_graph_and_classification(
    store: &LightningStore,
    graph: &PackSpiderGraph,
    seed_types: &[String],
    classify: &dyn Fn(&str) -> String,
) -> Vec<FeatureGroup> {
    let mut groups = Vec::new();
    let mut claimed = vec![false; graph.indexed_count as usize];
    let mut visit_gen = vec![0u32; graph.file_count()];
    let mut gen = 0u32;

    for seed_type in seed_types {
        for (path, _) in store.entries_of_type(seed_type) {
            let slot = store.rank(path).expect("the store has its own files");
            if claimed[slot] {
                continue;
            }
            let seed_id = FileId::pack(slot, false);
            let seed_path = normalize_slashes(path);

            gen = gen.wrapping_add(1);
            if gen == 0 {
                visit_gen.fill(0);
                gen = 1;
            }

            let mut members = Vec::new();
            let mut seed_identifier = None;
            let mut texture_priority = BTreeMap::new();
            let mut queue = VecDeque::new();
            visit_gen[seed_id.index()] = gen;
            claimed[slot] = true;
            queue.push_back(seed_id);

            while let Some(id) = queue.pop_front() {
                let path = graph.path(store, id).to_owned();
                let entry = if id.is_external() {
                    None
                } else {
                    Some(store.ranked(id.index()).1)
                };
                let kind = entry
                    .map(|item| item.file_type.to_string())
                    .unwrap_or_else(|| classify(&path));
                let identifiers = entry
                    .and_then(|item| item.data("identifier"))
                    .map(LightningValues::to_vec)
                    .unwrap_or_default();
                let role = if id == seed_id {
                    seed_identifier = identifiers.first().cloned();
                    "seed"
                } else if entry.is_some() {
                    "connected"
                } else {
                    "asset"
                };
                members.push(FeatureGroupMember {
                    path: path.clone(),
                    kind,
                    role: role.to_owned(),
                    identifiers,
                    records: None,
                    references: None,
                    owned: None,
                });
                if let Some(entry) = entry {
                    for texture_path in entry.feature_group_texture_paths() {
                        let priority = texture_priority.len();
                        texture_priority
                            .entry(texture_path.clone())
                            .or_insert(priority);
                    }
                }
                for &next in graph.neighbors(id) {
                    let next_index = next.index();
                    if visit_gen[next_index] == gen {
                        continue;
                    }
                    visit_gen[next_index] = gen;
                    if !next.is_external() {
                        claimed[next_index] = true;
                    }
                    queue.push_back(next);
                }
            }

            members.sort_by(|a, b| match (a.kind.as_str(), b.kind.as_str()) {
                ("texture", "texture") => texture_priority
                    .get(&a.path)
                    .cmp(&texture_priority.get(&b.path))
                    .then(a.path.cmp(&b.path)),
                ("texture", _) => std::cmp::Ordering::Greater,
                (_, "texture") => std::cmp::Ordering::Less,
                _ => a.path.cmp(&b.path),
            });
            // Records and references are left to single-group queries: they
            // scan shared files per feature, and pickers never read them.
            let duplicate = duplicate_rule(&members);
            groups.push(FeatureGroup {
                seed_path: Some(seed_path),
                seed_identifier,
                members,
                connections: None,
                duplicate,
            });
        }
    }

    groups.sort_by(|a, b| {
        a.seed_identifier
            .cmp(&b.seed_identifier)
            .then(a.seed_path.cmp(&b.seed_path))
    });
    groups
}

/// A path's kind as feature-group members report it.
fn member_kind<S: GroupSource + ?Sized>(source: &S, path: &str) -> String {
    source
        .entry(path)
        .map(|entry| entry.file_type.to_string())
        .unwrap_or_else(|| source.classify(path))
}

pub(crate) fn classify_member_kind(path: &str) -> String {
    bundled_catalog()
        .and_then(|catalog| catalog.classify(path, ""))
        .unwrap_or("file")
        .to_owned()
}

#[cfg(test)]
mod tests {
    use super::*;
    use salp_bedrock_catalog::TRANSFORMED_KEY;

    #[test]
    fn store_keeps_path_order_for_any_insert_order() {
        let paths = ["BP/a.json", "BP/b.json", "BP/c.json", "BP/d.json"];
        fn id(path: &str) -> BTreeMap<&str, Vec<&str>> {
            BTreeMap::from([("identifier", vec![path])])
        }
        let mut sorted = LightningStore::default();
        for path in paths {
            sorted.insert(path.into(), entry("entity", id(path)));
        }
        let mut shuffled = LightningStore::default();
        for path in ["BP/c.json", "BP/a.json", "BP/d.json", "BP/b.json"] {
            shuffled.insert(path.into(), entry("entity", id(path)));
        }
        assert_eq!(sorted, shuffled);
        let order: Vec<_> = shuffled
            .entries_of_type("entity")
            .map(|(path, _)| path)
            .collect();
        assert_eq!(order, paths);

        // Replacing an entry can move it to another file type.
        shuffled.insert("BP/b.json".into(), entry("item", id("BP/b.json")));
        let entities: Vec<_> = shuffled
            .entries_of_type("entity")
            .map(|(path, _)| path)
            .collect();
        assert_eq!(entities, ["BP/a.json", "BP/c.json", "BP/d.json"]);
        assert_eq!(shuffled.get("BP/b.json").unwrap().file_type, "item");
        assert_eq!(
            shuffled.find("entity", "identifier", &["BP/d.json".into()], false),
            ["BP/d.json"]
        );
        assert!(shuffled.get("BP/missing.json").is_none());
    }

    const KINDS: [&str; 4] = ["entity", "item", "clientEntity", "terrainTexture"];
    const KEYS: [&str; 8] = [
        "identifier",
        "family",
        "eventTrigger",
        "entityEvent",
        "texturePath",
        "transformationGroup",
        TRANSFORMED_KEY,
        "absent",
    ];

    /// Every table and list order of `store` is that of one built at once.
    fn assert_same_as_fresh(store: &LightningStore, files: &BTreeMap<String, LightningFileEntry>) {
        let mut fresh = LightningStore::default();
        for (path, entry) in files {
            fresh.insert(path.clone(), entry.clone());
        }
        assert_eq!(*store, fresh);
        assert!(store.same_data(&fresh) && fresh.same_data(store));
        assert!(store.entries().eq(fresh.entries()));
        assert!(store.kinds().eq(fresh.kinds()));
        assert_eq!(store.cache_schema_data(), fresh.cache_schema_data());
        for (rank, path) in files.keys().enumerate() {
            assert_eq!(store.rank(path), Some(rank));
            assert_eq!(store.ranked(rank), fresh.ranked(rank));
        }
        let same = |a: &Names, b: &Names| {
            assert_eq!(a.to_vec(), b.to_vec());
            assert_eq!(a.file_count(), b.file_count());
            for ((_, a), (_, b)) in a.entries().zip(b.entries()) {
                assert!(a.eq(b));
            }
            a.to_vec()
        };
        for key in KEYS.into_iter().chain([EVENT_USES, GROUP_USES]) {
            let names = same(&store.names_in_all(key), &fresh.names_in_all(key));
            for name in &names {
                assert_eq!(
                    store.rows_with_value(key, name),
                    fresh.rows_with_value(key, name)
                );
            }
            let marked = |store: &LightningStore| {
                let files = store.entries_with(key);
                files
                    .map(|(path, _)| path.to_owned())
                    .collect::<BTreeSet<_>>()
            };
            assert_eq!(marked(store), marked(&fresh));
            for kind in KINDS {
                let names = same(&store.names_in(kind, key), &fresh.names_in(kind, key));
                assert_eq!(store.kind_values(kind, key), fresh.kind_values(kind, key));
                assert_eq!(
                    store.cache_data_for(kind, None, Some(key)),
                    fresh.cache_data_for(kind, None, Some(key))
                );
                for all in [false, true] {
                    let some = names.iter().rev().step_by(3).cloned().collect::<Vec<_>>();
                    assert_eq!(
                        store.find(kind, key, &some, all),
                        fresh.find(kind, key, &some, all)
                    );
                }
                for name in &names {
                    assert_eq!(
                        store.entries_with_value(kind, key, name),
                        fresh.entries_with_value(kind, key, name)
                    );
                }
            }
        }
    }

    #[test]
    fn random_edits_leave_every_table_as_a_fresh_store_builds_it() {
        let mut seed = 0x51ed_270b_u32;
        let mut next = move |bound: usize| {
            seed ^= seed << 13;
            seed ^= seed >> 17;
            seed ^= seed << 5;
            seed as usize % bound
        };
        let mut store = LightningStore::default();
        let mut files: BTreeMap<String, LightningFileEntry> = BTreeMap::new();
        let mut held = Vec::new();
        for round in 0..1500 {
            let path = format!("BP/{}.json", next(90));
            let mut rows = Vec::new();
            for _ in 0..next(9) {
                let key = KEYS[next(KEYS.len() - 1)];
                let at = next(2);
                let owner = format!("/{at}/minecraft:transformation/{}", next(9));
                rows.push(row(key, &owner, &format!("n{}", next(40))));
                rows.push(row(
                    "transformationTarget",
                    &owner,
                    &format!("t{}<x>", next(3)),
                ));
            }
            let kind = KINDS[next(KINDS.len())];
            let mut entry = LightningFileEntry::from_rows(kind, rows);
            if next(4) == 0 {
                entry.set_texture_paths(vec![format!("RP/{}.png", next(9))], Vec::new());
            }
            match next(5) {
                // Remove, rename, or add and edit.
                0 => {
                    files.remove(&path);
                    store.set(&path, None);
                }
                1 => {
                    let to = format!("BP/{}.json", next(90));
                    if let Some(entry) = files.remove(&path) {
                        store.set(&path, None);
                        store.insert(to.clone(), entry.clone());
                        files.insert(to, entry);
                    }
                }
                _ => {
                    store.insert(path.clone(), entry.clone());
                    files.insert(path, entry);
                }
            }
            if round % 100 == 0 {
                held.push((store.clone(), files.clone()));
            }
            if round % 10 == 0 {
                assert_same_as_fresh(&store, &files);
            }
        }
        // Edits after a clone never reach it.
        for (store, files) in &held {
            assert_same_as_fresh(store, files);
        }
    }

    fn row(key: &str, path: &str, value: &str) -> SchemaIndexValue {
        SchemaIndexValue {
            range: None,
            cache_key: key.into(),
            path: path.into(),
            value: value.into(),
        }
    }

    /// An edit reads the names of its own file, and later lookups those of
    /// none, however many files there are.
    #[test]
    fn renaming_costs_one_file_at_any_size() {
        let work = [1500, 6000].map(|count| {
            let file = |at: usize, name: &str| {
                let family = format!("family{}", at % 10);
                let data = [("identifier", vec![name]), ("family", vec![&*family])];
                entry("entity", data.into())
            };
            let mut store = LightningStore::default();
            for at in 0..count {
                store.insert(
                    format!("BP/{at:05}.json"),
                    file(at, &format!("demo:e{at:05}")),
                );
            }
            let names = |store: &LightningStore| {
                ["identifier", "family"].map(|key| store.names_in("entity", key))
            };
            let [_, families] = names(&store);
            store.names_in_all(EVENT_USES);
            let before = NAMES_READ.get();
            store.insert("BP/00700.json".into(), file(700, "demo:typed"));
            let [identifiers, same] = names(&store);
            assert_eq!(
                identifiers.paths("demo:typed").next(),
                Some("BP/00700.json")
            );
            assert_eq!(same.files_epoch(), families.files_epoch());
            NAMES_READ.get() - before
        });
        assert_eq!(work, [6, 6]);
    }

    fn entry(file_type: &str, data: BTreeMap<&str, Vec<&str>>) -> LightningFileEntry {
        LightningFileEntry::from_data(file_type.to_owned(), data)
    }

    fn authored(
        store: &mut LightningStore,
        file_type: &str,
        path: &str,
        doc: Value,
        known: &BTreeSet<String>,
    ) {
        use crate::lightning_cache::{
            extract_compiled_lightning_data_with_provenance, load_lightning_instructions,
            CompiledLightningInstructions,
        };
        let instructions = load_lightning_instructions(&format!("{file_type}.json")).unwrap();
        let instructions = CompiledLightningInstructions::new(instructions).unwrap();
        let (data, values, _) = extract_compiled_lightning_data_with_provenance(
            &instructions,
            path,
            &doc,
            &PackRoots {
                behavior_pack: Some("BP".into()),
                resource_pack: Some("RP".into()),
                ..PackRoots::default()
            },
            known,
        );
        store.insert(
            path.into(),
            LightningFileEntry::from_parts(file_type.to_owned(), data, values),
        );
    }

    fn check_single_file_reports(store: &LightningStore) {
        let graph = crate::ReferenceGraph::build(store);
        for id in 0..store.len() {
            let path = graph.path(store, id as u32);
            for target in std::iter::once(path).chain(
                graph
                    .outgoing(id as u32)
                    .map(|other| graph.path(store, other)),
            ) {
                assert_eq!(
                    crate::reference_graph::single_file_references(
                        store,
                        target,
                        &classify_member_kind
                    ),
                    crate::file_references(store, &graph, target, &classify_member_kind),
                    "{target}"
                );
            }
        }
    }

    #[test]
    fn direct_references_respect_duplicate_precedence_and_self_edges() {
        let mut store = LightningStore::default();
        for path in ["RP/entity/b.json", "RP/entity/a.json"] {
            store.insert(
                path.into(),
                entry(
                    "clientEntity",
                    BTreeMap::from([("identifier", vec!["demo:cow"])]),
                ),
            );
        }
        store.insert(
            "BP/entities/a.json".into(),
            entry("entity", BTreeMap::from([("identifier", vec!["demo:cow"])])),
        );
        store.insert(
            "BP/functions/self.mcfunction".into(),
            entry(
                "function",
                BTreeMap::from([("functionPath", vec!["BP/functions/self.mcfunction"])]),
            ),
        );
        check_single_file_reports(&store);
    }

    fn group_paths(store: &LightningStore, path: &str) -> BTreeSet<String> {
        check_single_file_reports(store);
        feature_group_for_path(store, path)
            .members
            .into_iter()
            .map(|member| member.path)
            .collect()
    }

    #[test]
    fn unique_list_keeps_order_across_index_threshold() {
        let mut list = UniqueList::new();
        list.extend((0..40).map(|i| i.to_string()));
        list.extend(["1".to_owned(), "40".to_owned(), "39".to_owned()]);
        assert_eq!(
            list.into_vec(),
            (0..=40).map(|i| i.to_string()).collect::<Vec<_>>()
        );
    }

    #[test]
    fn camera_aim_assist_reaches_categories_without_unrelated_items() {
        let mut store = LightningStore::default();
        let known = BTreeSet::new();
        authored(
            &mut store,
            "cameraPreset",
            "BP/cameras/aim.json",
            serde_json::json!({"minecraft:camera_preset": {
            "identifier":"demo:camera", "aim_assist":{"preset":"demo:aim"}}}),
            &known,
        );
        authored(
            &mut store,
            "aimAssistPreset",
            "BP/aim_assist/presets/aim.json",
            serde_json::json!({"minecraft:aim_assist_preset": {
            "identifier":"demo:aim", "default_item_settings":"demo:near", "item_settings":{"demo:wand":"demo:near"}, "exclusion_list":["demo:excluded_entity","demo:excluded_block"]}}),
            &known,
        );
        authored(
            &mut store,
            "aimAssistCategories",
            "BP/aim_assist/categories/near.json",
            serde_json::json!({"minecraft:aim_assist_categories": {
            "categories":[{"name":"demo:near","priorities":{"entities":{"demo:unrelated":1}}}]}}),
            &known,
        );
        authored(
            &mut store,
            "item",
            "BP/items/wand.json",
            serde_json::json!({"minecraft:item":{"description":{"identifier":"demo:wand"}}}),
            &known,
        );
        authored(
            &mut store,
            "entity",
            "BP/entities/unrelated.json",
            serde_json::json!({"minecraft:entity":{"description":{"identifier":"demo:unrelated"}}}),
            &known,
        );
        authored(
            &mut store,
            "entity",
            "BP/entities/excluded.json",
            serde_json::json!({"minecraft:entity":{
            "description":{"identifier":"demo:excluded_entity"}}}),
            &known,
        );
        authored(
            &mut store,
            "block",
            "BP/blocks/excluded.json",
            serde_json::json!({"minecraft:block":{
            "description":{"identifier":"demo:excluded_block"}}}),
            &known,
        );
        let paths = group_paths(&store, "BP/cameras/aim.json");
        assert!(paths.contains("BP/aim_assist/presets/aim.json"));
        assert!(paths.contains("BP/aim_assist/categories/near.json"));
        assert!(paths.contains("BP/items/wand.json"));
        assert!(paths.contains("BP/entities/excluded.json"));
        assert!(paths.contains("BP/blocks/excluded.json"));
        assert!(!paths.contains("BP/entities/unrelated.json"));
    }

    #[test]
    fn feature_group_keeps_sidecars_of_uppercase_images() {
        let mut store = LightningStore::default();
        let sidecar = "RP/textures/entity/cow.texture_set.json";
        let normal = "RP/textures/entity/cow_normal.tga";
        let known = BTreeSet::from([
            "RP/textures/entity/cow.PNG".into(),
            sidecar.into(),
            normal.into(),
        ]);
        authored(
            &mut store,
            "clientEntity",
            "RP/entity/cow.json",
            serde_json::json!({"minecraft:client_entity":{"description":{
                "identifier":"demo:cow","textures":{"default":"textures/entity/cow.PNG"}}}}),
            &known,
        );
        authored(
            &mut store,
            "textureSet",
            sidecar,
            serde_json::json!({"minecraft:texture_set":{"normal":"cow_normal"}}),
            &known,
        );
        store.resolve_texture_paths(&PackRoots::default(), &known);
        let paths = group_paths(&store, "RP/entity/cow.json");
        assert!(paths.contains("RP/textures/entity/cow.PNG"), "{paths:?}");
        assert!(
            paths.contains(sidecar) && paths.contains(normal),
            "{paths:?}"
        );
    }

    #[test]
    fn feature_group_decodes_escaped_atlas_keys() {
        let mut store = LightningStore::default();
        let known = BTreeSet::from([
            "RP/textures/items/one.png".into(),
            "RP/textures/items/two.png".into(),
        ]);
        let path = "BP/items/one.json";
        authored(
            &mut store,
            "item",
            path,
            serde_json::json!({"minecraft:item":{
                "description":{"identifier":"demo:one"},"components":{"minecraft:icon":{"textures":{"default":"a~b"}}}
            }}),
            &known,
        );
        authored(
            &mut store,
            "itemTexture",
            "RP/textures/item_texture.json",
            serde_json::json!({"texture_data":{
                "a~b":{"textures":"textures/items/one"},"other":{"textures":"textures/items/two"}
            }}),
            &known,
        );
        store.resolve_texture_paths(&PackRoots::default(), &known);
        assert_eq!(
            store.cache_data_for("item", Some(path), Some("texturePath"))["texturePath"],
            ["RP/textures/items/one.png"]
        );
        let paths = group_paths(&store, path);
        assert!(
            paths.contains("RP/textures/items/one.png")
                && !paths.contains("RP/textures/items/two.png"),
            "{paths:?}"
        );
    }

    #[test]
    fn bulk_group_recognizes_seed_with_backslashes() {
        let mut store = LightningStore::default();
        store.insert(
            r"BP\blocks\ore.json".into(),
            entry("block", BTreeMap::from([("identifier", vec!["demo:ore"])])),
        );
        let bulk = feature_groups(&store, &["block".into()]);
        assert_eq!(bulk[0].seed_identifier.as_deref(), Some("demo:ore"));
        assert_eq!(bulk[0].members[0].role, "seed");
    }

    #[test]
    fn feature_group_does_not_borrow_a_connected_identifier() {
        let mut store = LightningStore::default();
        let path = "BP/blocks/ore.json";
        let geometry = "RP/models/blocks/ore.json";
        store.insert(
            path.into(),
            entry(
                "block",
                BTreeMap::from([("geometryIdentifier", vec!["geometry.demo.ore"])]),
            ),
        );
        store.insert(
            geometry.into(),
            entry(
                "geometry",
                BTreeMap::from([("identifier", vec!["geometry.demo.ore"])]),
            ),
        );
        let single = feature_group_for_path(&store, path);
        let bulk = feature_groups(&store, &["block".into()]);
        assert_eq!(bulk.len(), 1);
        for group in [&single, &bulk[0]] {
            assert_eq!(member(group, geometry).identifiers, ["geometry.demo.ore"]);
            assert_eq!(group.seed_identifier, None);
        }
    }

    #[test]
    #[cfg(not(target_arch = "wasm32"))]
    fn feature_group_recovers_after_a_missing_bundle() {
        use salp_bedrock_data::{BedrockData, BedrockDataHandle};
        let Some(bundle) = crate::catalog_integration_tests::missing_bundle_child() else {
            return;
        };
        let mut store = LightningStore::default();
        let path = "BP/blocks/a.json";
        feature_group_for_path(&store, path);
        assert!(BedrockCatalog::bundled().is_err());
        BedrockDataHandle::initialize(BedrockData::from_file(&bundle).unwrap()).unwrap();
        store.insert(
            path.into(),
            entry("block", BTreeMap::from([("identifier", vec!["demo:a"])])),
        );
        let group = feature_group_for_path(&store, path);
        assert!(group.duplicate.is_some(), "{group:?}");
        assert_eq!(member(&group, path).owned, Some(true));
    }

    #[test]
    fn feature_group_recognizes_scalar_keys_named_like_their_field() {
        let mut store = LightningStore::default();
        let known = BTreeSet::new();
        let path = "BP/blocks/ore.json";
        let target = "RP/textures/flipbook_textures.json";
        authored(
            &mut store,
            "block",
            path,
            serde_json::json!({"minecraft:block":{
                "description":{"identifier":"demo:ore"},"components":{"minecraft:material_instances":{"*":{"texture":"atlas_tile"}}}
            }}),
            &known,
        );
        authored(
            &mut store,
            "flipbookTexture",
            target,
            serde_json::json!([
                {"flipbook_texture":"textures/blocks/other","atlas_tile":"other"},
                {"flipbook_texture":"textures/blocks/ore","atlas_tile":"atlas_tile"}
            ]),
            &known,
        );
        let group = feature_group_for_path(&store, path);
        assert_eq!(
            member(&group, target).records,
            Some(vec![record("/1", "atlas_tile", Some("/1/atlas_tile"))])
        );
    }

    #[test]
    fn feature_group_matches_only_the_named_sound_record() {
        let mut store = LightningStore::default();
        let known = BTreeSet::from(["RP/sounds/a.ogg".into(), "RP/sounds/b.ogg".into()]);
        let target = "RP/sounds/sound_definitions.json";
        authored(
            &mut store,
            "soundDefinition",
            target,
            serde_json::json!({"sound_definitions":{
                "demo:a":{"sounds":["sounds/a"]},"a":{"sounds":["sounds/b"]}
            }}),
            &known,
        );
        authored(
            &mut store,
            "clientEntity",
            "RP/entity/a.json",
            serde_json::json!({"minecraft:client_entity":{
                "description":{"identifier":"demo:animal","sound_effects":{"ambient":"demo:a"}}
            }}),
            &known,
        );
        let group = feature_group_for_path(&store, "RP/entity/a.json");
        assert_eq!(
            member(&group, target).records,
            Some(vec![record("/sound_definitions/demo:a", "demo:a", None)])
        );
    }

    #[test]
    fn shared_sound_catalog_matches_each_record_and_keeps_other_assets_out() {
        let mut store = LightningStore::default();
        let known = BTreeSet::from([
            "RP/sounds/a.ogg".into(),
            "RP/sounds/b.wav".into(),
            "RP/sounds/unrelated.ogg".into(),
        ]);
        authored(
            &mut store,
            "soundDefinition",
            "RP/sounds/sound_definitions.json",
            serde_json::json!({"sound_definitions":{
            "demo:a":{"sounds":["sounds/a"]},"demo:b":{"sounds":[{"name":"sounds/b","volume":0.5}]},
            "demo:unrelated":{"sounds":["sounds/unrelated"]}}}),
            &known,
        );
        authored(
            &mut store,
            "clientEntity",
            "RP/entity/a.json",
            serde_json::json!({"minecraft:client_entity":{"description":{
            "identifier":"demo:a", "sound_effects":{"ambient":"demo:a"}}}}),
            &known,
        );
        let paths = group_paths(&store, "RP/entity/a.json");
        assert!(paths.contains("RP/sounds/sound_definitions.json"));
        assert!(paths.contains("RP/sounds/a.ogg"));
        assert!(!paths.contains("RP/sounds/b.wav"));
        // A second lookup in the same group must still resolve after the first
        // lookup visited their shared physical catalog file.
        authored(
            &mut store,
            "clientEntity",
            "RP/entity/both.json",
            serde_json::json!({"minecraft:client_entity":{"description":{
            "identifier":"demo:both", "sound_effects":{"ambient":"demo:a","hurt":"demo:b"}}}}),
            &known,
        );
        let paths = group_paths(&store, "RP/entity/both.json");
        assert!(paths.contains("RP/sounds/a.ogg"));
        assert!(paths.contains("RP/sounds/b.wav"));
        assert!(!paths.contains("RP/sounds/unrelated.ogg"));
    }

    #[test]
    fn separate_sources_resolve_distinct_entries_of_one_visited_sound_catalog() {
        let mut store = LightningStore::default();
        let known = BTreeSet::new();
        authored(
            &mut store,
            "aimAssistPreset",
            "BP/aim_assist/presets/both.json",
            serde_json::json!({"minecraft:aim_assist_preset":{
            "identifier":"demo:both","item_settings":{"demo:a":"near","demo:b":"near"}}}),
            &known,
        );
        for id in ["a", "b"] {
            authored(
                &mut store,
                "item",
                &format!("BP/items/{id}.json"),
                serde_json::json!({"minecraft:item":{
                "description":{"identifier":format!("demo:{id}")}}}),
                &known,
            );
            authored(
                &mut store,
                "attachable",
                &format!("RP/attachables/{id}.json"),
                serde_json::json!({"minecraft:attachable":{
                "description":{"identifier":format!("demo:{id}"),"sound_effects":{"ambient":format!("demo:{id}")}}}}),
                &known,
            );
        }
        authored(
            &mut store,
            "soundDefinition",
            "RP/sounds/sound_definitions.json",
            serde_json::json!({"sound_definitions":{
            "demo:a":{"sounds":["sounds/a"]},"demo:b":{"sounds":["sounds/b"]},"demo:other":{"sounds":["sounds/other"]}}}),
            &known,
        );
        let paths = group_paths(&store, "BP/aim_assist/presets/both.json");
        assert!(paths.contains("RP/sounds/a.ogg"));
        assert!(paths.contains("RP/sounds/b.ogg"));
        assert!(!paths.contains("RP/sounds/other.ogg"));
    }

    #[test]
    fn crafting_catalog_membership_does_not_traverse_unrelated_catalog_items() {
        let mut store = LightningStore::default();
        let known = BTreeSet::new();
        for id in ["a", "b"] {
            authored(
                &mut store,
                "item",
                &format!("BP/items/{id}.json"),
                serde_json::json!({"minecraft:item":{
                "description":{"identifier":format!("demo:{id}"),"menu_category":{"group":"demo:group"}}}}),
                &known,
            );
        }
        authored(
            &mut store,
            "craftingItemCatalog",
            "BP/item_catalog/crafting_item_catalog.json",
            serde_json::json!({"minecraft:crafting_items_catalog":{
            "categories":[{"groups":[{"group_identifier":{"name":"demo:group","icon":"demo:a"},"items":["demo:a","demo:b"]}]}]}}),
            &known,
        );
        let paths = group_paths(&store, "BP/items/a.json");
        assert!(paths.contains("BP/item_catalog/crafting_item_catalog.json"));
        assert!(!paths.contains("BP/items/b.json"));
    }

    #[test]
    fn client_biome_resolves_environment_and_named_audio_chains() {
        let mut store = LightningStore::default();
        let known = BTreeSet::new();
        authored(
            &mut store,
            "clientBiome",
            "RP/biomes/forest.client_biome.json",
            serde_json::json!({"minecraft:client_biome":{
            "description":{"identifier":"demo:forest"},"components":{
                "minecraft:atmosphere_identifier":{"atmosphere_identifier":"demo:sky"},
                "minecraft:water_identifier":{"water_identifier":"demo:water"},
                "minecraft:ambient_sounds":{"loop":"demo:wind"},
                "minecraft:biome_music":{"music_definition":"demo:forest_music"}}}}),
            &known,
        );
        authored(
            &mut store,
            "atmosphereSettings",
            "RP/atmospherics/sky.json",
            serde_json::json!({"minecraft:atmosphere_settings":{"description":{"identifier":"demo:sky"}}}),
            &known,
        );
        authored(
            &mut store,
            "waterSettings",
            "RP/water/forest.json",
            serde_json::json!({"minecraft:water_settings":{"description":{"identifier":"demo:water"},"caustics":{"texture":"textures/water/caustics"}}}),
            &known,
        );
        authored(
            &mut store,
            "clientSound",
            "RP/sounds.json",
            serde_json::json!({"individual_named_sounds":{"sounds":{
            "demo:wind":{"sound":"demo:wind_event"},"demo:other":{"sound":"demo:other_event"}}}}),
            &known,
        );
        authored(
            &mut store,
            "musicDefinition",
            "RP/sounds/music_definitions.json",
            serde_json::json!({
            "demo:forest_music":{"event_name":"demo:music"}, "demo:other_music":{"event_name":"demo:other_event"}}),
            &known,
        );
        authored(
            &mut store,
            "soundDefinition",
            "RP/sounds/sound_definitions.json",
            serde_json::json!({"sound_definitions":{
            "demo:wind_event":{"sounds":["sounds/wind"]},"demo:music":{"sounds":["sounds/forest_music"]},
            "demo:other_event":{"sounds":["sounds/other"]}}}),
            &known,
        );
        let paths = group_paths(&store, "RP/biomes/forest.client_biome.json");
        for expected in [
            "RP/atmospherics/sky.json",
            "RP/water/forest.json",
            "RP/textures/water/caustics.png",
            "RP/sounds.json",
            "RP/sounds/music_definitions.json",
            "RP/sounds/wind.ogg",
            "RP/sounds/forest_music.ogg",
        ] {
            assert!(paths.contains(expected), "missing {expected}: {paths:?}");
        }
        assert!(!paths.contains("RP/sounds/other.ogg"));
    }

    #[test]
    fn conditional_features_reach_only_their_referenced_features() {
        let mut store = LightningStore::default();
        let known = BTreeSet::new();
        authored(
            &mut store,
            "feature",
            "BP/features/conditional.json",
            serde_json::json!({"minecraft:conditional_list":{
                "description":{"identifier":"demo:conditional"},
                "conditional_features":[{"places_feature":"demo:stone","condition":"1.0"}]
            }}),
            &known,
        );
        for (path, identifier) in [
            ("BP/features/stone.json", "demo:stone"),
            ("BP/features/unrelated.json", "demo:unrelated"),
        ] {
            authored(
                &mut store,
                "feature",
                path,
                serde_json::json!({"minecraft:single_block_feature":{
                    "description":{"identifier":identifier},"places_block":"minecraft:stone"
                }}),
                &known,
            );
        }
        let paths = group_paths(&store, "BP/features/conditional.json");
        assert!(paths.contains("BP/features/stone.json"));
        assert!(!paths.contains("BP/features/unrelated.json"));
    }

    #[test]
    fn jigsaw_worldgen_reaches_nested_assets_and_handles_cycles() {
        let mut store = LightningStore::default();
        let known = BTreeSet::new();
        authored(
            &mut store,
            "structureSet",
            "BP/worldgen/structure_sets/town.json",
            serde_json::json!({"minecraft:structure_set":{
            "description":{"identifier":"demo:towns"},"structures":[{"structure":"demo:town","weight":1}]}}),
            &known,
        );
        authored(
            &mut store,
            "jigsawStructure",
            "BP/worldgen/jigsaw/town.json",
            serde_json::json!({"minecraft:jigsaw":{
            "description":{"identifier":"demo:town"},"start_pool":"demo:start"}}),
            &known,
        );
        authored(
            &mut store,
            "templatePool",
            "BP/worldgen/template_pools/start.json",
            serde_json::json!({"minecraft:template_pool":{
            "description":{"identifier":"demo:start"},"fallback":"demo:start","elements":[{"element":{
                "location":"demo/town/house","processors":"demo:aging"}}]}}),
            &known,
        );
        authored(
            &mut store,
            "processorList",
            "BP/worldgen/processors/aging.json",
            serde_json::json!({"minecraft:processor_list":{
            "description":{"identifier":"demo:aging"},"processors":[{"processor_type":"minecraft:rule","rules":[{
                "output_state":{"name":"demo:stone"}}]}]}}),
            &known,
        );
        authored(
            &mut store,
            "block",
            "BP/blocks/stone.json",
            serde_json::json!({"minecraft:block":{"description":{"identifier":"demo:stone"}}}),
            &known,
        );
        // The jigsaw structure seeds the feature; its structure set joins it.
        let groups = feature_groups(&store, &bundled_catalog().unwrap().pack_spider_seed_types());
        let seeds: Vec<_> = groups
            .iter()
            .map(|group| group.seed_path.as_deref())
            .collect();
        // The processed block stays its own feature; sets, pools and
        // processor lists never seed one.
        assert_eq!(
            seeds,
            [
                Some("BP/blocks/stone.json"),
                Some("BP/worldgen/jigsaw/town.json")
            ]
        );
        // A copy owns the structure and the set placing it; pools and
        // templates other structures can share stay references.
        let owned: BTreeSet<_> = feature_group_for_path(&store, "BP/worldgen/jigsaw/town.json")
            .members
            .into_iter()
            .filter(|member| member.owned == Some(true))
            .map(|member| member.path)
            .collect();
        assert_eq!(
            owned,
            BTreeSet::from([
                "BP/worldgen/jigsaw/town.json".to_owned(),
                "BP/worldgen/structure_sets/town.json".to_owned(),
            ])
        );
        let paths = group_paths(&store, "BP/worldgen/jigsaw/town.json");
        for expected in [
            "BP/worldgen/structure_sets/town.json",
            "BP/worldgen/template_pools/start.json",
            "BP/worldgen/processors/aging.json",
            "BP/structures/demo/town/house.mcstructure",
            "BP/blocks/stone.json",
        ] {
            assert!(paths.contains(expected), "missing {expected}: {paths:?}");
        }
    }

    #[test]
    fn placers_particles_spawn_eggs_and_legacy_client_biomes_join_their_features() {
        let mut store = LightningStore::default();
        let known = BTreeSet::new();
        for (kind, path, doc) in [
            (
                "entity",
                "BP/entities/cow.json",
                serde_json::json!({"minecraft:entity":{"description":{"identifier":"demo:cow"},
                "components":{"minecraft:interact":{"interactions":[{"particle_on_start":{"particle_type":"demo:puff"}}]}},
                "events":{"demo:sparkle":{"emit_particle":{"particle":"demo:spark"}}}}}),
            ),
            (
                "clientEntity",
                "RP/entity/cow.json",
                serde_json::json!({"minecraft:client_entity":{"description":{"identifier":"demo:cow","spawn_egg":{"texture":"demo_cow_egg"}}}}),
            ),
            (
                "clientEntity",
                "RP/entity/pig.json",
                serde_json::json!({"minecraft:client_entity":{"description":{"identifier":"demo:pig","spawn_egg":{"texture":"demo_eggs","texture_index":1}}}}),
            ),
            (
                "entity",
                "BP/entities/pig.json",
                serde_json::json!({"minecraft:entity":{"description":{"identifier":"demo:pig"}}}),
            ),
            (
                "itemTexture",
                "RP/textures/item_texture.json",
                serde_json::json!({"texture_data":{"demo_cow_egg":{"textures":"textures/items/cow_egg"},"other":{"textures":"textures/items/other"},
                "demo_eggs":{"textures":["textures/items/egg_a","textures/items/egg_pig","textures/items/egg_c"]}}}),
            ),
            (
                "block",
                "BP/blocks/ore.json",
                serde_json::json!({"minecraft:block":{"description":{"identifier":"demo:ore"}}}),
            ),
            (
                "item",
                "BP/items/ore_seed.json",
                serde_json::json!({"minecraft:item":{"description":{"identifier":"demo:ore_seed"},"components":{"minecraft:block_placer":{"block":"demo:ore"}}}}),
            ),
            (
                "item",
                "BP/items/cow_egg.json",
                serde_json::json!({"minecraft:item":{"description":{"identifier":"demo:cow_egg"},"components":{"minecraft:entity_placer":{"entity":"demo:cow"}}}}),
            ),
            (
                "item",
                "BP/items/blade.json",
                serde_json::json!({"minecraft:item":{"description":{"identifier":"demo:blade"},"components":{"minecraft:durability_sensor":{"durability_thresholds":[{"durability":1,"particle_type":"demo:spark"}]}}}}),
            ),
            (
                "particle",
                "RP/particles/spark.json",
                serde_json::json!({"particle_effect":{"description":{"identifier":"demo:spark"}}}),
            ),
            (
                "particle",
                "RP/particles/puff.json",
                serde_json::json!({"particle_effect":{"description":{"identifier":"demo:puff"}}}),
            ),
            (
                "biome",
                "BP/biomes/plains.json",
                serde_json::json!({"minecraft:biome":{"description":{"identifier":"minecraft:plains"}}}),
            ),
            (
                "biomesClient",
                "RP/biomes_client.json",
                serde_json::json!({"biomes":{"plains":{"fog_identifier":"demo:plains_fog"},"desert":{"fog_identifier":"demo:desert_fog"}}}),
            ),
            (
                "fog",
                "RP/fogs/plains.json",
                serde_json::json!({"minecraft:fog_settings":{"description":{"identifier":"demo:plains_fog"}}}),
            ),
            (
                "fog",
                "RP/fogs/desert.json",
                serde_json::json!({"minecraft:fog_settings":{"description":{"identifier":"demo:desert_fog"}}}),
            ),
        ] {
            authored(&mut store, kind, path, doc, &known);
        }
        store.resolve_texture_paths(&PackRoots::default(), &known);
        let cow = group_paths(&store, "BP/entities/cow.json");
        for expected in [
            "RP/particles/spark.json",
            "RP/particles/puff.json",
            "BP/items/cow_egg.json",
            "RP/textures/item_texture.json",
        ] {
            assert!(cow.contains(expected), "missing {expected}: {cow:?}");
        }
        assert!(cow.contains("RP/textures/items/cow_egg.png"), "{cow:?}");
        // An indexed spawn egg takes only its element of the shared record.
        let pig = group_paths(&store, "BP/entities/pig.json");
        assert!(pig.contains("RP/textures/items/egg_pig.png"), "{pig:?}");
        assert!(!pig.contains("RP/textures/items/egg_a.png"), "{pig:?}");
        assert!(!pig.contains("RP/textures/items/egg_c.png"), "{pig:?}");
        let ore = group_paths(&store, "BP/blocks/ore.json");
        assert!(ore.contains("BP/items/ore_seed.json"), "{ore:?}");
        assert!(group_paths(&store, "BP/items/blade.json").contains("RP/particles/spark.json"));
        // The vanilla catalog names the biome without its namespace, and only
        // the fog of its own record joins.
        let plains = group_paths(&store, "BP/biomes/plains.json");
        assert!(plains.contains("RP/biomes_client.json"), "{plains:?}");
        assert!(plains.contains("RP/fogs/plains.json"), "{plains:?}");
        assert!(!plains.contains("RP/fogs/desert.json"), "{plains:?}");
    }

    #[test]
    fn dimensions_poi_and_voxel_shapes_follow_authored_ids() {
        let mut store = LightningStore::default();
        let known = BTreeSet::new();
        for (kind, path, doc) in [
            (
                "dimension",
                "BP/dimensions/moon.json",
                serde_json::json!({"minecraft:dimension":{"description":{"identifier":"demo:moon"},"components":{"minecraft:default_biome":{"biome":"demo:moon"}}}}),
            ),
            (
                "biome",
                "BP/biomes/moon.json",
                serde_json::json!({"minecraft:biome":{"description":{"identifier":"demo:moon"}}}),
            ),
            (
                "clientBiome",
                "RP/biomes/moon.client_biome.json",
                serde_json::json!({"minecraft:client_biome":{"description":{"identifier":"demo:moon"}}}),
            ),
            (
                "poiBlock",
                "BP/poi/blocks/altar.json",
                serde_json::json!({"minecraft:poi_block":{"description":{"identifier":"demo:altar"},"blocks":["demo:altar"],"tags":["demo:work"]}}),
            ),
            (
                "poiTag",
                "BP/poi/tags/work.json",
                serde_json::json!({"minecraft:poi_tag":{"description":{"identifier":"demo:work"},"children":["demo:work"]}}),
            ),
            (
                "block",
                "BP/blocks/altar.json",
                serde_json::json!({"minecraft:block":{"description":{"identifier":"demo:altar"},"components":{"minecraft:geometry":{"identifier":"geometry.altar","culling_shape":"demo:slab","culling":"demo:cull"}}}}),
            ),
            (
                "voxelShape",
                "BP/shapes/slab.json",
                serde_json::json!({"minecraft:voxel_shape":{"description":{"identifier":"demo:slab"},"shape":{"boxes":[]}}}),
            ),
            (
                "blockCulling",
                "RP/block_culling/cull.json",
                serde_json::json!({"minecraft:block_culling_rules":{"description":{"identifier":"demo:cull"}}}),
            ),
        ] {
            authored(&mut store, kind, path, doc, &known);
        }
        let dimension = group_paths(&store, "BP/dimensions/moon.json");
        assert!(dimension.contains("BP/biomes/moon.json"));
        assert!(dimension.contains("RP/biomes/moon.client_biome.json"));
        let poi = group_paths(&store, "BP/poi/blocks/altar.json");
        for expected in [
            "BP/blocks/altar.json",
            "BP/poi/tags/work.json",
            "BP/shapes/slab.json",
            "RP/block_culling/cull.json",
        ] {
            assert!(poi.contains(expected), "missing {expected}: {poi:?}");
        }
    }

    #[test]
    fn texture_sets_resolve_existing_relative_layers_and_ignore_uniforms() {
        let mut store = LightningStore::default();
        let known = BTreeSet::from([
            "RP/textures/entity/cow.png".into(),
            "RP/textures/entity/cow.texture_set.json".into(),
            "RP/textures/entity/cow_normal.tga".into(),
            "RP/textures/entity/cow_mer.png".into(),
            "RP/textures/entity/notes.json".into(),
        ]);
        authored(
            &mut store,
            "clientEntity",
            "RP/entity/cow.json",
            serde_json::json!({"minecraft:client_entity":{"description":{
            "identifier":"demo:cow","textures":{"default":"textures/entity/cow"}}}}),
            &known,
        );
        authored(
            &mut store,
            "textureSet",
            "RP/textures/entity/cow.texture_set.json",
            serde_json::json!({"minecraft:texture_set":{
            "color":"#FF00FF", "normal":"cow_normal", "metalness_emissive_roughness":"cow_mer", "heightmap":[0,255,0], "metalness_emissive_roughness_subsurface":"notes.json"}}),
            &known,
        );
        store.resolve_texture_paths(&PackRoots::default(), &known);
        let paths = group_paths(&store, "RP/entity/cow.json");
        for expected in known.iter().filter(|path| !path.ends_with("notes.json")) {
            assert!(paths.contains(expected), "missing {expected}: {paths:?}");
        }
        assert!(!paths.contains("RP/textures/entity/notes.json"));
        assert!(!paths
            .iter()
            .any(|path| path.contains("FF00FF") || path.ends_with("/255.png")));
        assert!(!store.cache_data_for(
            "clientEntity",
            Some("RP/entity/cow.json"),
            Some("texturePath")
        )["texturePath"]
            .iter()
            .any(|path| path.ends_with(".json")));
    }

    #[test]
    fn texture_sets_resolve_dotted_stems_to_existing_images_only() {
        let mut store = LightningStore::default();
        let seed = "RP/textures/blocks/stone.texture_set.json";
        let known = BTreeSet::from([
            seed.into(),
            "RP/textures/blocks/stone.color.png".into(),
            "RP/textures/blocks/stone.color".into(),
            "RP/textures/blocks/stone.mer.jpeg".into(),
            "RP/textures/blocks/stone.mer.json".into(),
            "RP/textures/blocks/stone.normal.tga".into(),
            "RP/textures/blocks/stone.normal.tga.png".into(),
            "RP/textures/blocks/stone.height.png.png".into(),
        ]);
        authored(
            &mut store,
            "textureSet",
            seed,
            serde_json::json!({"minecraft:texture_set":{
                "color":"stone.color",
                "normal":"stone.normal.tga",
                "metalness_emissive_roughness":"stone.mer",
                "heightmap":"stone.height.png"
            }}),
            &known,
        );
        store.resolve_texture_paths(&PackRoots::default(), &known);
        assert_eq!(
            group_paths(&store, seed),
            BTreeSet::from([
                seed.into(),
                "RP/textures/blocks/stone.color.png".into(),
                "RP/textures/blocks/stone.mer.jpeg".into(),
                "RP/textures/blocks/stone.normal.tga".into(),
            ])
        );
    }

    #[test]
    fn texture_sets_keep_explicit_image_extensions_exact() {
        for extension in ["png", "tga", "jpg", "jpeg", "PNG"] {
            let mut store = LightningStore::default();
            let seed = "RP/textures/blocks/stone.texture_set.json";
            let image = format!("RP/textures/blocks/stone.color.{extension}");
            let known = BTreeSet::from([image.clone(), format!("{image}.png")]);
            authored(
                &mut store,
                "textureSet",
                seed,
                serde_json::json!({"minecraft:texture_set":{
                    "color":format!("stone.color.{extension}")
                }}),
                &known,
            );
            store.resolve_texture_paths(&PackRoots::default(), &known);
            assert_eq!(
                group_paths(&store, seed),
                BTreeSet::from([seed.into(), image])
            );
        }
    }

    #[test]
    fn texture_sets_resolve_numeric_image_names_without_inventing_uniform_paths() {
        let mut store = LightningStore::default();
        let known = BTreeSet::from([
            "RP/textures/entity/123.png".into(),
            "RP/textures/entity/255.png".into(),
        ]);
        authored(
            &mut store,
            "textureSet",
            "RP/textures/entity/cow.texture_set.json",
            serde_json::json!({"minecraft:texture_set":{
                "normal":"123", "heightmap":255
            }}),
            &known,
        );
        store.resolve_texture_paths(&PackRoots::default(), &known);
        let paths = group_paths(&store, "RP/textures/entity/cow.texture_set.json");
        assert!(paths.contains("RP/textures/entity/123.png"));
        assert!(!paths.contains("RP/textures/entity/255.png"));
        assert_eq!(
            store.cache_data_for(
                "textureSet",
                Some("RP/textures/entity/cow.texture_set.json"),
                Some("texturePath")
            )["texturePath"],
            vec!["RP/textures/entity/123.png"]
        );
    }

    #[test]
    fn connects_entity_to_client_entity_and_textures() {
        let mut store = LightningStore::default();
        store.insert(
            "BP/entities/cow.json".into(),
            entry("entity", BTreeMap::from([("identifier", vec!["demo:cow"])])),
        );
        store.insert(
            "RP/entity/cow.json".into(),
            entry(
                "clientEntity",
                BTreeMap::from([
                    ("identifier", vec!["demo:cow"]),
                    ("geometryIdentifier", vec!["geometry.demo.cow"]),
                    ("texturePath", vec!["RP/textures/entity/cow.png"]),
                ]),
            ),
        );
        store.insert(
            "RP/models/entity/cow.json".into(),
            entry(
                "geometry",
                BTreeMap::from([("identifier", vec!["geometry.demo.cow"])]),
            ),
        );

        let group = feature_group_for_path(&store, "BP/entities/cow.json");
        let paths: BTreeSet<_> = group.members.iter().map(|m| m.path.as_str()).collect();
        assert!(paths.contains("BP/entities/cow.json"));
        assert!(paths.contains("RP/entity/cow.json"));
        assert!(paths.contains("RP/models/entity/cow.json"));
        assert_eq!(
            group
                .members
                .iter()
                .find(|member| member.path == "RP/textures/entity/cow.png")
                .map(|member| member.kind.as_str()),
            Some("texture")
        );
    }

    #[test]
    fn resolved_item_texture_is_shared_by_cache_and_feature_group() {
        let mut store = LightningStore::default();
        store.insert(
            "BP/items/pearl.json".into(),
            entry(
                "item",
                BTreeMap::from([
                    ("identifier", vec!["demo:pearl"]),
                    ("itemTexture", vec!["pearl"]),
                ]),
            ),
        );
        store.insert(
            "RP/textures/item_texture.json".into(),
            entry(
                "itemTexture",
                BTreeMap::from([
                    ("texture", vec!["pearl"]),
                    ("texturePath", vec!["RP/textures/items/pearl.png"]),
                ]),
            ),
        );
        store.resolve_texture_paths(&PackRoots::default(), &BTreeSet::new());
        let group = feature_group_for_path(&store, "BP/items/pearl.json");
        let paths: BTreeSet<_> = group.members.iter().map(|m| m.path.as_str()).collect();
        assert!(paths.contains("BP/items/pearl.json"));
        assert!(paths.contains("RP/textures/items/pearl.png"));
        assert_eq!(
            store.cache_data_for("item", Some("BP/items/pearl.json"), Some("texturePath")),
            BTreeMap::from([(
                "texturePath".into(),
                vec!["RP/textures/items/pearl.png".into()]
            )]),
        );
        assert_eq!(
            store
                .cache_schema_data()
                .get(&("item".into(), "texturePath".into())),
            Some(&vec!["RP/textures/items/pearl.png".into()]),
        );
    }

    #[test]
    fn connects_modern_client_item_to_catalog_texture_path() {
        let mut store = LightningStore::default();
        store.insert(
            "RP/items/pearl.json".into(),
            entry(
                "clientItem",
                BTreeMap::from([
                    ("identifier", vec!["demo:pearl"]),
                    ("itemTexture", vec!["pearl"]),
                ]),
            ),
        );
        store.insert(
            "RP/textures/item_texture.json".into(),
            entry(
                "itemTexture",
                BTreeMap::from([
                    ("texture", vec!["pearl"]),
                    ("texturePath", vec!["RP/textures/items/pearl.png"]),
                ]),
            ),
        );
        store.resolve_texture_paths(&PackRoots::default(), &BTreeSet::new());

        let group = feature_group_for_path(&store, "RP/items/pearl.json");
        let paths: BTreeSet<_> = group.members.iter().map(|m| m.path.as_str()).collect();
        assert!(paths.contains("RP/textures/items/pearl.png"));
    }

    #[test]
    fn connects_block_to_assigned_terrain_texture_path() {
        let mut store = LightningStore::default();
        store.insert(
            "BP/blocks/ore.json".into(),
            entry(
                "block",
                BTreeMap::from([
                    ("identifier", vec!["demo:ore"]),
                    ("geometryIdentifier", vec!["geometry.demo.ore"]),
                    ("texture", vec!["demo:ore"]),
                ]),
            ),
        );
        store.insert(
            "RP/models/blocks/ore.json".into(),
            entry(
                "geometry",
                BTreeMap::from([("identifier", vec!["geometry.demo.ore"])]),
            ),
        );
        store.insert(
            "RP/textures/terrain_texture.json".into(),
            entry(
                "terrainTexture",
                BTreeMap::from([
                    ("texture", vec!["ore"]),
                    ("texturePath", vec!["RP/textures/blocks/ore.png"]),
                ]),
            ),
        );
        store.resolve_texture_paths(&PackRoots::default(), &BTreeSet::new());

        let group = feature_group_for_path(&store, "BP/blocks/ore.json");
        let paths: BTreeSet<_> = group.members.iter().map(|m| m.path.as_str()).collect();
        assert!(paths.contains("RP/models/blocks/ore.json"));
        assert!(paths.contains("RP/textures/blocks/ore.png"));
        assert_eq!(
            store.cache_data_for("block", Some("BP/blocks/ore.json"), Some("texturePath")),
            BTreeMap::from([(
                "texturePath".into(),
                vec!["RP/textures/blocks/ore.png".into()]
            )]),
        );
    }

    #[test]
    fn aggregate_client_block_cache_paths_do_not_leak_into_block_groups() {
        let mut store = LightningStore::default();
        store.insert(
            "BP/blocks/ore.json".into(),
            entry("block", BTreeMap::from([("identifier", vec!["demo:ore"])])),
        );
        let client_blocks = entry(
            "clientBlock",
            BTreeMap::from([
                ("identifier", vec!["demo:ore"]),
                ("texture", vec!["ore", "quartz"]),
            ]),
        );
        // `RP/blocks.json` is shared by every block, so aggregate results must
        // remain available through cache data but not become group members.
        store.insert("RP/blocks.json".into(), client_blocks);
        let mut terrain = entry(
            "terrainTexture",
            BTreeMap::from([
                ("texture", vec!["ore", "quartz"]),
                (
                    "texturePath",
                    vec![
                        "RP/textures/blocks/ore.png",
                        "RP/textures/blocks/quartz.png",
                    ],
                ),
            ]),
        );
        terrain = LightningFileEntry::from_parts(
            terrain.file_type.clone(),
            terrain.data_map(),
            vec![
                SchemaIndexValue {
                    range: None,
                    cache_key: "texturePath".into(),
                    path: "/texture_data/ore/textures".into(),
                    value: "RP/textures/blocks/ore.png".into(),
                },
                SchemaIndexValue {
                    range: None,
                    cache_key: "texturePath".into(),
                    path: "/texture_data/quartz/textures".into(),
                    value: "RP/textures/blocks/quartz.png".into(),
                },
            ],
        );
        store.insert("RP/textures/terrain_texture.json".into(), terrain);
        store.resolve_texture_paths(
            &PackRoots::default(),
            &BTreeSet::from(["RP/textures/blocks/quartz.texture_set.json".into()]),
        );
        assert_eq!(
            store.cache_data_for("clientBlock", Some("RP/blocks.json"), Some("texturePath")),
            BTreeMap::from([(
                "texturePath".into(),
                vec![
                    "RP/textures/blocks/ore.png".into(),
                    "RP/textures/blocks/quartz.png".into(),
                ],
            )]),
        );

        assert!(!group_paths(&store, "BP/blocks/ore.json")
            .contains("RP/textures/blocks/quartz.texture_set.json"));
        let group = feature_group_for_path(&store, "BP/blocks/ore.json");
        let paths: BTreeSet<_> = group
            .members
            .iter()
            .map(|member| member.path.as_str())
            .collect();
        assert!(paths.contains("RP/blocks.json"));
        assert!(!paths.contains("RP/textures/blocks/ore.png"));
        assert!(!paths.contains("RP/textures/blocks/quartz.png"));
    }

    #[test]
    fn feature_group_textures_keep_native_resolution_order() {
        let mut store = LightningStore::default();
        let mut block = entry("block", BTreeMap::from([("identifier", vec!["demo:ore"])]));
        block.set_texture_paths(
            Vec::new(),
            vec![
                "RP/textures/blocks/z_primary.png".into(),
                "RP/textures/blocks/a_secondary.png".into(),
            ],
        );
        store.insert("BP/blocks/ore.json".into(), block);

        let textures: Vec<_> = feature_group_for_path(&store, "BP/blocks/ore.json")
            .members
            .into_iter()
            .filter(|member| member.kind == "texture")
            .map(|member| member.path)
            .collect();
        assert_eq!(
            textures,
            vec![
                "RP/textures/blocks/z_primary.png",
                "RP/textures/blocks/a_secondary.png",
            ]
        );
    }

    #[test]
    fn resolves_flipbook_and_direct_block_textures_without_hard_coded_roots() {
        let mut store = LightningStore::default();
        store.insert(
            "BP/blocks/animated.json".into(),
            entry(
                "block",
                BTreeMap::from([("texture", vec!["animated", "textures/blocks/direct"])]),
            ),
        );
        let mut flipbook = entry(
            "flipbookTexture",
            BTreeMap::from([
                ("texture", vec!["animated"]),
                ("texturePath", vec!["Assets/textures/blocks/animated.tga"]),
            ]),
        );
        flipbook = LightningFileEntry::from_parts(
            flipbook.file_type.clone(),
            flipbook.data_map(),
            vec![
                SchemaIndexValue {
                    range: None,
                    cache_key: "texture".into(),
                    path: "/0/atlas_tile".into(),
                    value: "animated".into(),
                },
                SchemaIndexValue {
                    range: None,
                    cache_key: "texturePath".into(),
                    path: "/0/flipbook_texture".into(),
                    value: "Assets/textures/blocks/animated.tga".into(),
                },
            ],
        );
        store.insert("Assets/textures/flipbook_textures.json".into(), flipbook);
        store.insert(
            "BP/blocks/static.json".into(),
            entry("block", BTreeMap::from([("texture", vec!["static"])])),
        );
        let known = BTreeSet::from([
            "Assets/textures/blocks/animated.tga".into(),
            "Assets/textures/blocks/direct.jpeg".into(),
        ]);
        store.resolve_texture_paths(
            &PackRoots {
                resource_pack: Some("Assets".into()),
                ..PackRoots::default()
            },
            &known,
        );
        assert_eq!(
            store.cache_data_for(
                "block",
                Some("BP/blocks/animated.json"),
                Some("texturePath")
            ),
            BTreeMap::from([(
                "texturePath".into(),
                vec![
                    "Assets/textures/blocks/animated.tga".into(),
                    "Assets/textures/blocks/direct.jpeg".into(),
                ],
            )]),
        );
        let animated_members: BTreeSet<_> =
            feature_group_for_path(&store, "BP/blocks/animated.json")
                .members
                .into_iter()
                .map(|member| member.path)
                .collect();
        assert!(animated_members.contains("Assets/textures/flipbook_textures.json"));
        let static_members: BTreeSet<_> = feature_group_for_path(&store, "BP/blocks/static.json")
            .members
            .into_iter()
            .map(|member| member.path)
            .collect();
        assert!(!static_members.contains("Assets/textures/flipbook_textures.json"));
    }

    #[test]
    fn feature_groups_use_provided_seed_types() {
        let mut store = LightningStore::default();
        store.insert(
            "BP/items/pearl.json".into(),
            entry("item", BTreeMap::from([("identifier", vec!["demo:pearl"])])),
        );
        store.insert(
            "BP/entities/cow.json".into(),
            entry("entity", BTreeMap::from([("identifier", vec!["demo:cow"])])),
        );
        let groups = feature_groups(&store, &["item".into()]);
        assert_eq!(groups.len(), 1);
        assert_eq!(groups[0].seed_path.as_deref(), Some("BP/items/pearl.json"));
    }

    #[test]
    fn filtered_lookup_preserves_present_empty_keys() {
        let mut store = LightningStore::default();
        store.insert(
            "a".into(),
            entry("entity", BTreeMap::from([("empty", vec![])])),
        );
        for path in [None, Some("a")] {
            assert_eq!(
                store.cache_data_for("entity", path, Some("empty")),
                BTreeMap::from([("empty".into(), Vec::new())])
            );
            assert!(store
                .cache_data_for("entity", path, Some("missing"))
                .is_empty());
        }
    }

    #[test]
    fn cache_data_for_aggregates_keys() {
        let mut store = LightningStore::default();
        store.insert(
            "RP/entity/cow.json".into(),
            entry(
                "clientEntity",
                BTreeMap::from([
                    ("texturePath", vec!["RP/textures/entity/cow.png"]),
                    ("geometryIdentifier", vec!["geometry.cow"]),
                ]),
            ),
        );
        let all = store.cache_data_for("clientEntity", Some("RP/entity/cow.json"), None);
        assert_eq!(
            all.get("texturePath").unwrap(),
            &vec!["RP/textures/entity/cow.png".to_owned()]
        );
        let textures = store.cache_data_for(
            "clientEntity",
            Some("RP/entity/cow.json"),
            Some("texturePath"),
        );
        assert_eq!(
            textures.get("texturePath").unwrap(),
            &vec!["RP/textures/entity/cow.png".to_owned()]
        );
        let found = store.find("geometry", "identifier", &["geometry.cow".into()], false);
        assert!(found.is_empty());
        store.insert(
            "RP/models/entity/cow.json".into(),
            entry(
                "geometry",
                BTreeMap::from([("identifier", vec!["geometry.cow"])]),
            ),
        );
        assert_eq!(
            store.find("geometry", "identifier", &["geometry.cow".into()], false),
            vec!["RP/models/entity/cow.json".to_owned()]
        );
    }

    #[test]
    fn find_index_matches_linear_scan_and_invalidates_on_insert() {
        let mut store = LightningStore::default();
        store.insert(
            "RP/models/c.json".into(),
            entry(
                "geometry",
                BTreeMap::from([("identifier", vec!["geo.c", "geo.shared"])]),
            ),
        );
        store.insert(
            "RP/models/a.json".into(),
            entry(
                "geometry",
                BTreeMap::from([("identifier", vec!["geo.a", "geo.shared"])]),
            ),
        );
        store.insert(
            "RP/models/b.json".into(),
            entry(
                "geometry",
                BTreeMap::from([("identifier", vec!["geo.b", "geo.a"])]),
            ),
        );

        // Single match, fetch_all = false returns earliest path in sorted order.
        assert_eq!(
            store.find("geometry", "identifier", &["geo.a".into()], false),
            vec!["RP/models/a.json"]
        );
        // Single match, fetch_all = true returns all matching paths in sorted order.
        assert_eq!(
            store.find("geometry", "identifier", &["geo.shared".into()], true),
            vec!["RP/models/a.json", "RP/models/c.json"]
        );
        // Multi-match, fetch_all = false still returns earliest path regardless of query order.
        assert_eq!(
            store.find(
                "geometry",
                "identifier",
                &["geo.c".into(), "geo.b".into()],
                false
            ),
            vec!["RP/models/b.json"]
        );
        // Multi-match, fetch_all = true deduplicates files matching multiple values and preserves path order.
        assert_eq!(
            store.find(
                "geometry",
                "identifier",
                &["geo.shared".into(), "geo.a".into()],
                true
            ),
            vec!["RP/models/a.json", "RP/models/b.json", "RP/models/c.json"]
        );
        // Empty query and missing type/key/value return empty.
        assert!(store.find("geometry", "identifier", &[], true).is_empty());
        assert!(store
            .find("geometry", "missing", &["geo.a".into()], true)
            .is_empty());
        assert!(store
            .find("missing", "identifier", &["geo.a".into()], true)
            .is_empty());

        // Overwriting an existing entry invalidates the inverted index.
        store.insert(
            "RP/models/a.json".into(),
            entry(
                "geometry",
                BTreeMap::from([("identifier", vec!["geo.replaced"])]),
            ),
        );
        assert_eq!(
            store.find("geometry", "identifier", &["geo.a".into()], true),
            vec!["RP/models/b.json"]
        );
        assert_eq!(
            store.find("geometry", "identifier", &["geo.replaced".into()], true),
            vec!["RP/models/a.json"]
        );
    }

    /// The linear scan `LightningStore::find` did before its inverted index.
    fn find_by_scan(
        store: &LightningStore,
        file_type: &str,
        where_key: &str,
        matches_one_of: &[String],
        fetch_all: bool,
    ) -> Vec<String> {
        let mut resulting = Vec::new();
        for (path, entry) in store.entries_of_type(file_type) {
            let Some(values) = entry.data(where_key) else {
                continue;
            };
            if values
                .iter()
                .any(|value| matches_one_of.iter().any(|m| m == value))
            {
                if !fetch_all {
                    return vec![path.to_owned()];
                }
                resulting.push(path.to_owned());
            }
        }
        resulting
    }

    #[test]
    fn find_index_matches_linear_scan_on_generated_stores() {
        let mut seed = 0x9e37_79b9_u32;
        let mut next = move |bound: u32| {
            seed ^= seed << 13;
            seed ^= seed >> 17;
            seed ^= seed << 5;
            seed % bound
        };
        let types = ["entity", "item", "block"];
        let keys = ["identifier", "family"];
        let mut store = LightningStore::default();
        for round in 0..3 {
            // Unsorted paths exercise mid-store inserts and overwrites.
            for _ in 0..40 {
                let path = format!("BP/f{}.json", next(60));
                let mut data = BTreeMap::new();
                for key in keys {
                    if next(4) == 0 {
                        continue;
                    }
                    let count = next(4) as usize;
                    let values: Vec<&str> = (0..count)
                        .map(|_| ["v0", "v1", "v2", "v3", "v4", "v5"][next(6) as usize])
                        .collect();
                    data.insert(key, values);
                }
                store.insert(path, entry(types[next(3) as usize], data));
            }
            for file_type in types.iter().chain(&["missing"]) {
                for key in keys.iter().chain(&["missing"]) {
                    for _ in 0..30 {
                        let query: Vec<String> =
                            (0..next(4)).map(|_| format!("v{}", next(8))).collect();
                        for fetch_all in [false, true] {
                            assert_eq!(
                                store.find(file_type, key, &query, fetch_all),
                                find_by_scan(&store, file_type, key, &query, fetch_all),
                                "round {round}: {file_type}.{key} {query:?} all={fetch_all}"
                            );
                        }
                    }
                }
            }
        }
    }

    #[test]
    fn find_index_handles_duplicate_queries_and_clone_isolation() {
        let mut store = LightningStore::default();
        for (path, ids) in [
            ("BP/a.json", vec!["x", "y"]),
            ("BP/b.json", vec!["y"]),
            ("BP/c.json", vec!["x"]),
        ] {
            store.insert(
                path.into(),
                entry("entity", BTreeMap::from([("identifier", ids)])),
            );
        }
        let query: Vec<String> = vec!["x".into(), "x".into(), "y".into(), "x".into()];
        assert_eq!(
            store.find("entity", "identifier", &query, true),
            vec!["BP/a.json", "BP/b.json", "BP/c.json"]
        );
        assert_eq!(
            store.find("entity", "identifier", &query, false),
            vec!["BP/a.json"]
        );

        // A clone carries the warmed index, but mutating it must neither
        // read a stale index nor disturb the original's.
        let mut cloned = store.clone();
        cloned.insert(
            "BP/0.json".into(),
            entry("entity", BTreeMap::from([("identifier", vec!["x"])])),
        );
        cloned.insert(
            "BP/b.json".into(),
            entry("entity", BTreeMap::from([("identifier", vec!["z"])])),
        );
        assert_eq!(
            cloned.find("entity", "identifier", &["x".into()], true),
            vec!["BP/0.json", "BP/a.json", "BP/c.json"]
        );
        assert_eq!(
            cloned.find("entity", "identifier", &["y".into()], true),
            vec!["BP/a.json"]
        );
        assert_eq!(
            store.find("entity", "identifier", &["x".into()], true),
            vec!["BP/a.json", "BP/c.json"]
        );
        assert_eq!(
            store.find("entity", "identifier", &["y".into()], true),
            vec!["BP/a.json", "BP/b.json"]
        );
    }

    #[test]
    fn find_index_matches_linear_scan_across_resolve_texture_paths() {
        let mut store = LightningStore::default();
        store.insert(
            "BP/items/pearl.json".into(),
            entry(
                "item",
                BTreeMap::from([
                    ("identifier", vec!["demo:pearl"]),
                    ("itemTexture", vec!["pearl"]),
                ]),
            ),
        );
        store.insert(
            "RP/textures/item_texture.json".into(),
            entry(
                "itemTexture",
                BTreeMap::from([
                    ("texture", vec!["pearl"]),
                    ("texturePath", vec!["RP/textures/items/pearl.png"]),
                ]),
            ),
        );
        // Resolution keeps cached `data` (resolved paths live beside it), so
        // `find` answers stay those of the linear scan across it.
        let queries: [Vec<String>; 2] = [
            vec!["RP/textures/items/pearl.png".into()],
            vec!["pearl".into(), "demo:pearl".into()],
        ];
        let check = |store: &LightningStore| {
            for (file_type, key) in [
                ("item", "texturePath"),
                ("item", "itemTexture"),
                ("itemTexture", "texture"),
            ] {
                for query in &queries {
                    assert_eq!(
                        store.find(file_type, key, query, true),
                        find_by_scan(store, file_type, key, query, true),
                    );
                }
            }
        };
        check(&store);
        store.resolve_texture_paths(&PackRoots::default(), &BTreeSet::new());
        check(&store);
        assert_eq!(
            store.find("item", "itemTexture", &queries[1], true),
            vec!["BP/items/pearl.json"]
        );
    }

    /// The row scan `matched_catalog_values` did before entries indexed
    /// their rows; the index must give the same answers.
    fn matched_catalog_values_by_scan(
        entry: &LightningFileEntry,
        lookup: &MatchedFileLookup,
        reference: &str,
    ) -> Option<Vec<String>> {
        let scopes: BTreeSet<_> = entry
            .rows()
            .filter(|value| value.cache_key == lookup.where_key && value.value == reference)
            .map(|value| {
                if lookup.match_value_is_property {
                    pointer_parent(value.path)
                } else {
                    value.path
                }
            })
            .collect();
        if scopes.is_empty() {
            return entry
                .data(&lookup.where_key)
                .filter(|values| values.iter().any(|value| value == reference))
                .and_then(|_| entry.data(&lookup.include_key))
                .filter(|values| values.len() == 1)
                .map(LightningValues::to_vec);
        }
        let mut values = UniqueList::new();
        for value in entry.rows() {
            if value.cache_key == lookup.include_key
                && scopes
                    .iter()
                    .any(|scope| path_matches_scope(value.path, scope))
            {
                append_unique(&mut values, [value.value.to_owned()]);
            }
        }
        Some(values.into_vec())
    }

    #[test]
    fn matched_catalog_index_matches_linear_scan() {
        let mut store = LightningStore::default();
        let known = BTreeSet::from([
            "RP/sounds/a.ogg".into(),
            "RP/sounds/b.wav".into(),
            "RP/sounds/c.ogg".into(),
            "RP/sounds/solo.ogg".into(),
        ]);
        authored(
            &mut store,
            "soundDefinition",
            "RP/sounds/sound_definitions.json",
            serde_json::json!({"sound_definitions":{
                "demo:a":{"sounds":["sounds/a"]},
                "demo:b":{"sounds":[{"name":"sounds/b","volume":0.5},"sounds/c"]},
                "demo:empty":{"sounds":[]}
            }}),
            &known,
        );
        // Synthetic store without provenance uses the sole-value fallback.
        store.insert(
            "RP/sounds/sole.json".into(),
            entry(
                "soundDefinition",
                BTreeMap::from([
                    ("identifier", vec!["demo:sole", "demo:other"]),
                    ("soundPath", vec!["RP/sounds/solo.ogg"]),
                ]),
            ),
        );
        let lookup = MatchedFileLookup {
            find: PackSpiderFind::One("soundDefinition".into()),
            where_key: "identifier".into(),
            include_key: "soundPath".into(),
            match_value_is_property: false,
            then_lookup: None,
        };
        let property_lookup = MatchedFileLookup {
            match_value_is_property: true,
            ..lookup.clone()
        };
        let mut checked = 0;
        for (_, catalog) in store.entries_of_type("soundDefinition") {
            for lookup in [&lookup, &property_lookup] {
                for reference in [
                    "demo:a",
                    "demo:b",
                    "demo:empty",
                    "demo:sole",
                    "demo:other",
                    "demo:missing",
                    "",
                ] {
                    assert_eq!(
                        matched_catalog_values(catalog, lookup, reference).map(|values| values
                            .into_iter()
                            .map(str::to_owned)
                            .collect::<Vec<_>>()),
                        matched_catalog_values_by_scan(catalog, lookup, reference),
                        "{} match_value_is_property={} ref={reference}",
                        catalog
                            .data("identifier")
                            .and_then(|ids| ids.first())
                            .unwrap_or("?"),
                        lookup.match_value_is_property
                    );
                    checked += 1;
                }
            }
        }
        assert!(checked >= 28, "{checked}");
        for references in [
            vec![],
            vec!["demo:a"],
            vec!["demo:a", "demo:b"],
            vec!["demo:a"; 24],
            vec!["demo:a"; 25],
        ] {
            let mut expected = BTreeSet::new();
            for (path, catalog) in store.entries_of_type("soundDefinition") {
                for reference in &references {
                    if let Some(values) = matched_catalog_values(catalog, &lookup, reference) {
                        expected.insert(path.to_owned());
                        expected.extend(values.into_iter().map(str::to_owned));
                    }
                }
            }
            let mut actual = BTreeSet::new();
            resolve_matched_files(&store, &lookup, &references, &mut actual);
            assert_eq!(actual, expected);
        }
    }

    #[test]
    fn catalog_index_matches_linear_catalog_scan() {
        let mut store = LightningStore::default();
        let known = ["a", "b", "c", "d", "e"]
            .map(|name| format!("RP/textures/{name}.png"))
            .into_iter()
            .collect::<BTreeSet<_>>();
        authored(
            &mut store,
            "terrainTexture",
            "RP/textures/terrain_texture.json",
            serde_json::json!({"texture_data":{
                "a":{"textures":"textures/a"},
                "demo:b":{"textures":["textures/b","textures/c"]},
                "flip":{"textures":[{"path":"textures/d"},{"path":"textures/a"}]},
                "variants":{"textures":{"variations":[{"path":"textures/e"}]}}
            }}),
            &known,
        );
        authored(
            &mut store,
            "itemTexture",
            "RP/textures/item_texture.json",
            serde_json::json!({"texture_data":{"x":{"textures":"textures/e"}}}),
            &known,
        );
        // Entries without provenance use the sole-path fallback.
        store.insert(
            "RP/textures/sole.json".into(),
            entry(
                "terrainTexture",
                BTreeMap::from([
                    ("texture", vec!["sole"]),
                    ("texturePath", vec!["RP/textures/b.png"]),
                ]),
            ),
        );
        let catalogs = TextureCatalogs::new(store.iter_shared());
        let mut checked = 0;
        for (file_type, entries) in &catalogs.entries {
            for ((_, catalog), indexes) in entries.iter().zip(&catalogs.indexes[file_type]) {
                for ((match_key, include_key), index) in indexes {
                    for key in [
                        "a", "demo:a", "b", "demo:b", "other:b", "flip", "variants", "x", "sole",
                        "missing", "",
                    ] {
                        assert_eq!(
                            index.paths(catalog, key),
                            catalog_cache_paths(catalog, match_key, include_key, key),
                            "{file_type} {match_key}/{include_key} {key}"
                        );
                        checked += 1;
                    }
                }
            }
        }
        assert!(checked >= 33, "{checked}");
    }

    #[test]
    fn instructions_compile_from_feature_kinds_and_schema_references() {
        let connects = |file_type: &str| {
            instruction_for_file_type(file_type)
                .unwrap()
                .connect
                .iter()
                .map(|connect| {
                    (
                        connect.matches.clone(),
                        connect.find.as_slice().to_vec(),
                        connect.where_key.clone(),
                        connect.should_find_multiple,
                    )
                })
                .collect::<Vec<_>>()
        };
        let entity = connects("entity");
        // `clientEntity` is `sameAs` the entity its identifier names: one per feature.
        assert!(entity.contains(&(
            "identifier".into(),
            vec!["clientEntity".into()],
            "identifier".into(),
            Some(false)
        )));
        // `parts` follows the schema reference at `animations`.
        assert!(entity.contains(&(
            "animationIdentifier".into(),
            vec!["animation".into()],
            "identifier".into(),
            None
        )));
        let instruction = instruction_for_file_type("entity").unwrap();
        for key in ["lootTablePath", "tradeTablePath", "functionPath"] {
            assert!(
                instruction.include_files.iter().any(|known| known == key),
                "{key}"
            );
        }
        // A block's texture key resolves through both texture catalogs.
        let block = instruction_for_file_type("block").unwrap();
        assert!(block
            .include_resolved_files
            .iter()
            .any(|rule| rule.matches == "texture"
                && rule.find.as_slice() == ["terrainTexture", "flipbookTexture"]));
    }

    #[test]
    fn feature_kinds_name_file_types_their_keys_link_to() {
        let catalog = &BedrockCatalog::bundled().unwrap();
        let links = all_key_links(catalog).unwrap();
        for (file_type, type_links) in &links {
            let Some(feature) = catalog.feature_membership(file_type) else {
                continue;
            };
            let names = |kind: &str| {
                type_links
                    .iter()
                    .any(|(_, link)| matches!(link, KeyLink::Names { kind: linked, .. } if linked == kind))
            };
            let has_paths = type_links.iter().any(|(_, link)| *link == KeyLink::Path);
            for kind in &feature.parts {
                assert!(
                    names(kind) || has_paths,
                    "{file_type} lists part {kind}, which none of its keys names"
                );
            }
            for kind in feature.part_of.iter().chain(&feature.same_as) {
                assert!(
                    names(kind),
                    "{file_type} is part of {kind}, which none of its keys names"
                );
            }
        }
    }

    #[test]
    fn item_and_block_connect_custom_component_scripts_and_relative_imports() {
        let mut store = LightningStore::default();
        store.insert(
            "BP/items/wand.json".into(),
            entry(
                "item",
                BTreeMap::from([
                    ("identifier", vec!["demo:wand"]),
                    ("itemCustomComponent", vec!["demo:glow"]),
                ]),
            ),
        );
        store.insert(
            "BP/blocks/lamp.json".into(),
            entry(
                "block",
                BTreeMap::from([
                    ("identifier", vec!["demo:lamp"]),
                    ("blockCustomComponent", vec!["demo:pulse"]),
                ]),
            ),
        );
        store.insert(
            "BP/scripts/items/glow.ts".into(),
            entry(
                "script",
                BTreeMap::from([
                    ("itemCustomComponent", vec!["demo:glow"]),
                    ("scriptImportPath", vec!["BP/scripts/items/glow_helpers.ts"]),
                ]),
            ),
        );
        store.insert(
            "BP/scripts/items/glow_helpers.ts".into(),
            entry("script", BTreeMap::from([("scriptImportPath", vec![])])),
        );
        store.insert(
            "BP/scripts/blocks/pulse.ts".into(),
            entry(
                "script",
                BTreeMap::from([
                    ("blockCustomComponent", vec!["demo:pulse"]),
                    ("scriptImportPath", vec!["BP/scripts/blocks/pulse_lib.ts"]),
                ]),
            ),
        );
        store.insert(
            "BP/scripts/blocks/pulse_lib.ts".into(),
            entry("script", BTreeMap::from([("scriptImportPath", vec![])])),
        );

        let item_group = group_paths(&store, "BP/items/wand.json");
        assert!(item_group.contains("BP/scripts/items/glow.ts"));
        assert!(item_group.contains("BP/scripts/items/glow_helpers.ts"));
        assert!(!item_group.contains("BP/scripts/blocks/pulse.ts"));

        let block_group = group_paths(&store, "BP/blocks/lamp.json");
        assert!(block_group.contains("BP/scripts/blocks/pulse.ts"));
        assert!(block_group.contains("BP/scripts/blocks/pulse_lib.ts"));
        assert!(!block_group.contains("BP/scripts/items/glow.ts"));
    }

    #[test]
    fn project_index_extracts_script_custom_components_into_feature_groups() {
        use crate::{BedrockProjectFile, BedrockProjectSettings, ProjectIndexSession};

        let files = vec![
            BedrockProjectFile {
                path: "BP/items/wand.json".into(),
                source: serde_json::json!({
                    "format_version": "1.21.10",
                    "minecraft:item": {
                        "description": { "identifier": "demo:wand" },
                        "components": {
                            "minecraft:custom_components": ["demo:glow"]
                        }
                    }
                })
                .to_string()
                .into(),
            },
            BedrockProjectFile {
                path: "BP/blocks/lamp.json".into(),
                source: serde_json::json!({
                    "format_version": "1.21.90",
                    "minecraft:block": {
                        "description": { "identifier": "demo:lamp" },
                        "components": {
                            "demo:pulse": {},
                            "minecraft:geometry": "geometry.lamp"
                        },
                        "permutations": [{
                            "components": {
                                "minecraft:custom_components": ["demo:pulse_perm"]
                            }
                        }]
                    }
                })
                .to_string()
                .into(),
            },
            BedrockProjectFile {
                path: "BP/scripts/items/glow.ts".into(),
                source: concat!(
                    "import { system } from '@minecraft/server';\n",
                    "import { helpers } from './glow_helpers.js';\n",
                    "import type { Hidden } from './type_only';\n",
                    "system.beforeEvents.startup.subscribe(({ itemComponentRegistry }) => {\n",
                    "  (itemComponentRegistry).registerCustomComponent('demo:glow', {});\n",
                    "});\n",
                    "await import('./glow_extra.js');\n",
                )
                .into(),
            },
            BedrockProjectFile {
                path: "BP/scripts/items/glow_helpers.ts".into(),
                source: "export const helpers = {};\n".into(),
            },
            BedrockProjectFile {
                path: "BP/scripts/items/glow_extra.ts".into(),
                source: "export const extra = {};\n".into(),
            },
            BedrockProjectFile {
                path: "BP/scripts/items/type_only.ts".into(),
                source: "export type Hidden = string;\n".into(),
            },
            BedrockProjectFile {
                path: "BP/scripts/blocks/pulse.ts".into(),
                source: concat!(
                    "import { system } from '@minecraft/server';\n",
                    "import './pulse_lib';\n",
                    "system.beforeEvents.startup.subscribe((initEvent) => {\n",
                    "  initEvent.blockComponentRegistry.registerCustomComponent('demo:pulse', {});\n",
                    "});\n",
                )
                .into(),
            },
            BedrockProjectFile {
                path: "BP/scripts/blocks/pulse_lib.ts".into(),
                source: "export {};\n".into(),
            },
            BedrockProjectFile {
                path: "BP/scripts/blocks/pulse_perm.ts".into(),
                source: concat!(
                    "import { system } from '@minecraft/server';\n",
                    "system.beforeEvents.startup.subscribe((initEvent) => {\n",
                    "  initEvent.blockComponentRegistry.registerCustomComponent('demo:pulse_perm', {});\n",
                    "});\n",
                )
                .into(),
            },
        ];
        let index = ProjectIndexSession::from_files(
            BedrockProjectSettings::default(),
            files,
            PackRoots {
                behavior_pack: Some("BP".into()),
                resource_pack: Some("RP".into()),
                ..PackRoots::default()
            },
        );

        let item_paths: BTreeSet<_> = index
            .feature_group_for_path("BP/items/wand.json")
            .members
            .into_iter()
            .map(|member| member.path)
            .collect();
        assert!(item_paths.contains("BP/scripts/items/glow.ts"));
        assert!(item_paths.contains("BP/scripts/items/glow_helpers.ts"));
        assert!(item_paths.contains("BP/scripts/items/glow_extra.ts"));
        assert!(!item_paths.contains("BP/scripts/items/type_only.ts"));

        let block_paths: BTreeSet<_> = index
            .feature_group_for_path("BP/blocks/lamp.json")
            .members
            .into_iter()
            .map(|member| member.path)
            .collect();
        assert!(block_paths.contains("BP/scripts/blocks/pulse.ts"));
        assert!(block_paths.contains("BP/scripts/blocks/pulse_lib.ts"));
        assert!(block_paths.contains("BP/scripts/blocks/pulse_perm.ts"));
    }

    #[test]
    fn csr_feature_groups_match_per_seed_bfs() {
        let mut store = LightningStore::default();
        for index in 0..6 {
            let id = format!("demo:entity_{index}");
            let geom = format!("geometry.demo.entity_{index}");
            let texture = format!("RP/textures/entity/entity_{index}.png");
            store.insert(
                format!("BP/entities/entity_{index}.json"),
                entry(
                    "entity",
                    BTreeMap::from([("identifier", vec![id.as_str()])]),
                ),
            );
            store.insert(
                format!("RP/entity/entity_{index}.json"),
                entry(
                    "clientEntity",
                    BTreeMap::from([
                        ("identifier", vec![id.as_str()]),
                        ("geometryIdentifier", vec![geom.as_str()]),
                        ("texturePath", vec![texture.as_str()]),
                    ]),
                ),
            );
            store.insert(
                format!("RP/models/entity/entity_{index}.json"),
                entry(
                    "geometry",
                    BTreeMap::from([("identifier", vec![geom.as_str()])]),
                ),
            );
        }
        // Two client entities share an identifier so `shouldFindMultiple: false`
        // must keep the path-ordered first hit.
        store.insert(
            "BP/entities/shared.json".into(),
            entry(
                "entity",
                BTreeMap::from([("identifier", vec!["demo:shared"])]),
            ),
        );
        for path in ["RP/entity/shared_b.json", "RP/entity/shared_a.json"] {
            store.insert(
                path.into(),
                entry(
                    "clientEntity",
                    BTreeMap::from([("identifier", vec!["demo:shared"])]),
                ),
            );
        }

        let seeds = vec!["entity".to_owned(), "clientEntity".to_owned()];
        let compiled = feature_groups(&store, &seeds);
        let mut claimed = BTreeSet::new();
        let mut scanned = Vec::new();
        for seed_type in &seeds {
            for (path, _) in store.entries_of_type(seed_type) {
                if claimed.contains(path) {
                    continue;
                }
                let mut group = feature_group_for_path(&store, path);
                let connections = group.connections.take().expect("single-group connections");
                let expected: BTreeSet<_> = group
                    .members
                    .iter()
                    .flat_map(|member| {
                        connected_files(&store, &member.path)
                            .into_iter()
                            .filter(|to| to != &member.path)
                            .map(|to| (member.path.clone(), to))
                    })
                    .collect();
                let actual: BTreeSet<_> = connections
                    .into_iter()
                    .map(|edge| (edge.from, edge.to))
                    .collect();
                assert_eq!(actual, expected);
                for member in &mut group.members {
                    claimed.insert(member.path.clone());
                    member.records = None;
                    member.references = None;
                    member.owned = None;
                }
                scanned.push(group);
            }
        }
        scanned.sort_by(|a, b| {
            a.seed_identifier
                .cmp(&b.seed_identifier)
                .then(a.seed_path.cmp(&b.seed_path))
        });
        assert_eq!(compiled, scanned);
        assert!(compiled.len() >= 7);
        let shared = compiled
            .iter()
            .find(|group| group.seed_identifier.as_deref() == Some("demo:shared"))
            .expect("shared entity group");
        let client_paths: Vec<_> = shared
            .members
            .iter()
            .filter(|member| member.kind == "clientEntity")
            .map(|member| member.path.as_str())
            .collect();
        assert_eq!(client_paths, ["RP/entity/shared_a.json"]);
    }

    fn member<'g>(group: &'g FeatureGroup, path: &str) -> &'g FeatureGroupMember {
        group
            .members
            .iter()
            .find(|member| member.path == path)
            .unwrap_or_else(|| panic!("{path} is not a member"))
    }

    fn record(pointer: &str, key: &str, key_pointer: Option<&str>) -> FeatureGroupRecord {
        FeatureGroupRecord {
            pointer: pointer.into(),
            key: key.into(),
            key_pointer: key_pointer.map(Into::into),
        }
    }

    fn reference(pointer: &str, value: &str, target: &str) -> FeatureGroupReference {
        FeatureGroupReference {
            pointer: pointer.into(),
            value: value.into(),
            target: target.into(),
        }
    }

    #[test]
    fn shared_files_follow_their_type_and_report_the_records_a_block_uses() {
        let mut store = LightningStore::default();
        let known = BTreeSet::new();
        authored(
            &mut store,
            "block",
            "packs/BP/blocks/ore.json",
            serde_json::json!({"minecraft:block": {
                "description": {"identifier": "demo:ore"},
                "components": {"minecraft:material_instances": {"*": {"texture": "demo_ore"}}}
            }}),
            &known,
        );
        authored(
            &mut store,
            "clientBlock",
            "packs/RP/blocks.json",
            serde_json::json!({
                "format_version": "1.21.40",
                "demo:ore": {"textures": "demo_ore"},
                "demo:other": {"textures": "other"}
            }),
            &known,
        );
        authored(
            &mut store,
            "terrainTexture",
            "packs/RP/textures/terrain_texture.json",
            serde_json::json!({"texture_data": {
                "demo_ore": {"textures": "textures/blocks/ore"},
                "other": {"textures": "textures/blocks/other"}
            }}),
            &known,
        );
        authored(
            &mut store,
            "flipbookTexture",
            "packs/RP/textures/flipbook_textures.json",
            serde_json::json!([
                {"flipbook_texture": "textures/blocks/other", "atlas_tile": "other"},
                {"flipbook_texture": "textures/blocks/ore", "atlas_tile": "demo_ore"}
            ]),
            &known,
        );
        let group = feature_group_for_path(&store, "packs/BP/blocks/ore.json");
        assert!(!group
            .members
            .iter()
            .any(|member| member.path.starts_with("RP/")));
        assert_eq!(
            member(&group, "packs/RP/blocks.json").records,
            Some(vec![record("/demo:ore", "demo:ore", None)])
        );
        assert_eq!(
            member(&group, "packs/RP/textures/terrain_texture.json").records,
            Some(vec![record("/texture_data/demo_ore", "demo_ore", None)])
        );
        assert_eq!(
            member(&group, "packs/RP/textures/flipbook_textures.json").records,
            Some(vec![record("/1", "demo_ore", Some("/1/atlas_tile"))])
        );
        assert_eq!(
            member(&group, "packs/BP/blocks/ore.json").references,
            Some(vec![
                reference(
                    "/minecraft:block/components/minecraft:material_instances/*/texture",
                    "demo_ore",
                    "packs/RP/textures/flipbook_textures.json"
                ),
                reference(
                    "/minecraft:block/components/minecraft:material_instances/*/texture",
                    "demo_ore",
                    "packs/RP/textures/terrain_texture.json"
                ),
                reference(
                    "/minecraft:block/description/identifier",
                    "demo:ore",
                    "packs/RP/blocks.json"
                ),
            ])
        );
        let duplicate = group.duplicate.expect("blocks can be duplicated");
        assert_eq!(duplicate.owns, ["block", "recipe"]);
        assert_eq!(
            duplicate.name_key.as_deref(),
            Some("tile.{identifier}.name")
        );
    }

    #[test]
    fn item_icons_name_one_item_texture_record() {
        let mut store = LightningStore::default();
        let known = BTreeSet::new();
        authored(
            &mut store,
            "item",
            "BP/items/sword.json",
            serde_json::json!({"minecraft:item": {
                "description": {"identifier": "demo:sword"},
                "components": {"minecraft:icon": {"textures": {"default": "demo_sword"}}}
            }}),
            &known,
        );
        authored(
            &mut store,
            "itemTexture",
            "RP/textures/item_texture.json",
            serde_json::json!({"texture_data": {
                "demo_sword": {"textures": "textures/items/sword"},
                "apple": {"textures": "textures/items/apple"}
            }}),
            &known,
        );
        let group = feature_group_for_path(&store, "BP/items/sword.json");
        assert_eq!(
            member(&group, "RP/textures/item_texture.json").records,
            Some(vec![record("/texture_data/demo_sword", "demo_sword", None)])
        );
        assert_eq!(
            member(&group, "BP/items/sword.json").references,
            Some(vec![reference(
                "/minecraft:item/components/minecraft:icon/textures/default",
                "demo_sword",
                "RP/textures/item_texture.json"
            )])
        );
    }

    #[test]
    fn entity_sound_records_chain_into_sound_definitions() {
        let mut store = LightningStore::default();
        let known = BTreeSet::from(["RP/sounds/mob/pig/say1.ogg".into()]);
        authored(
            &mut store,
            "entity",
            "BP/entities/pig.json",
            serde_json::json!({"minecraft:entity": {"description": {"identifier": "demo:pig"}}}),
            &known,
        );
        authored(
            &mut store,
            "clientSound",
            "RP/sounds.json",
            serde_json::json!({"entity_sounds": {"entities": {
                "demo:pig": {"events": {"ambient": "mob.pig.say", "step": {"sound": "step.mud"}}},
                "demo:cow": {"events": {"ambient": "mob.cow.say"}}
            }}}),
            &known,
        );
        authored(
            &mut store,
            "soundDefinition",
            "RP/sounds/sound_definitions.json",
            serde_json::json!({"sound_definitions": {
                "mob.pig.say": {"sounds": ["sounds/mob/pig/say1"]},
                "mob.cow.say": {"sounds": ["sounds/mob/cow/say1"]}
            }}),
            &known,
        );
        store.resolve_texture_paths(&PackRoots::default(), &known);
        let group = feature_group_for_path(&store, "BP/entities/pig.json");
        assert_eq!(
            member(&group, "RP/sounds.json").records,
            Some(vec![record(
                "/entity_sounds/entities/demo:pig",
                "demo:pig",
                None
            )])
        );
        assert_eq!(
            member(&group, "RP/sounds/sound_definitions.json").records,
            Some(vec![record(
                "/sound_definitions/mob.pig.say",
                "mob.pig.say",
                None
            )])
        );
        assert_eq!(
            member(&group, "RP/sounds.json").references,
            Some(vec![reference(
                "/entity_sounds/entities/demo:pig/events/ambient",
                "mob.pig.say",
                "RP/sounds/sound_definitions.json"
            )])
        );
    }

    #[test]
    fn duplicates_own_the_recipes_that_produce_the_feature() {
        let mut store = LightningStore::default();
        let known = BTreeSet::new();
        authored(
            &mut store,
            "item",
            "BP/items/sword.json",
            serde_json::json!({"minecraft:item": {"description": {"identifier": "demo:sword"}}}),
            &known,
        );
        authored(
            &mut store,
            "recipe",
            "BP/recipes/sword.json",
            serde_json::json!({"minecraft:recipe_shaped": {
                "description": {"identifier": "demo:sword"},
                "pattern": ["#"],
                "key": {"#": {"item": "minecraft:stick"}},
                "result": {"item": "demo:sword"}
            }}),
            &known,
        );
        authored(
            &mut store,
            "recipe",
            "BP/recipes/melt.json",
            serde_json::json!({"minecraft:recipe_shapeless": {
                "description": {"identifier": "demo:melt"},
                "ingredients": [{"item": "demo:sword"}],
                "result": {"item": "minecraft:iron_ingot"}
            }}),
            &known,
        );
        let group = feature_group_for_path(&store, "BP/items/sword.json");
        assert_eq!(member(&group, "BP/items/sword.json").owned, Some(true));
        assert_eq!(member(&group, "BP/recipes/sword.json").owned, Some(true));
        assert_eq!(member(&group, "BP/recipes/melt.json").owned, Some(false));
        assert!(group
            .duplicate
            .is_some_and(|rule| rule.owns.contains(&"recipe".to_owned())));
    }

    #[test]
    fn biome_duplicates_own_their_client_biome() {
        let mut store = LightningStore::default();
        let known = BTreeSet::new();
        authored(
            &mut store,
            "biome",
            "BP/biomes/mire.json",
            serde_json::json!({"minecraft:biome": {"description": {"identifier": "demo:mire"}}}),
            &known,
        );
        authored(
            &mut store,
            "clientBiome",
            "RP/biomes/mire.client_biome.json",
            serde_json::json!({"minecraft:client_biome": {"description": {"identifier": "demo:mire"}}}),
            &known,
        );
        let group = feature_group_for_path(&store, "BP/biomes/mire.json");
        assert_eq!(member(&group, "BP/biomes/mire.json").owned, Some(true));
        assert_eq!(
            member(&group, "RP/biomes/mire.client_biome.json").owned,
            Some(true)
        );
        let duplicate = group.duplicate.expect("biomes can be duplicated");
        assert_eq!(duplicate.label, "Biome");
        assert_eq!(duplicate.name_key, None);
    }
}
