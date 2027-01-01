use super::*;

/// `(where, include)` key pairs that `includeResolved` rules look up,
/// by searched catalog file type.
fn resolution_catalog_keys() -> Option<&'static BTreeMap<String, BTreeSet<(String, String)>>> {
    static KEYS: OnceLock<BTreeMap<String, BTreeSet<(String, String)>>> = OnceLock::new();
    if let Some(keys) = KEYS.get() {
        return Some(keys);
    }
    let mut keys = BTreeMap::<String, BTreeSet<(String, String)>>::new();
    for instruction in instructions()?.values() {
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
            || (!instruction.include_files.is_empty() && instruction.includes_kind("texture"))
    })
}

/// Whether entries of this file type are searched by `includeResolved`.
pub(crate) fn is_resolution_catalog_type(file_type: &str) -> bool {
    resolution_catalog_keys().is_some_and(|keys| keys.contains_key(file_type))
}

/// Raw catalog entries searched by `includeResolved`, with a texture-key
/// index per looked-up key pair. Resolving one entry then costs its own
/// references instead of a scan of every catalog value, so a single changed
/// file can be resolved alone against the unchanged catalogs.
#[derive(Debug, Default, PartialEq, Eq)]
pub(crate) struct TextureCatalogs {
    pub(super) entries: BTreeMap<String, Vec<Catalog>>,
}

#[derive(Debug)]
pub(super) struct Catalog {
    path: String,
    pub(super) entry: SharedLightningEntry,
    pub(super) indexes: BTreeMap<(&'static str, &'static str), CatalogIndex>,
}

impl Eq for Catalog {}

impl PartialEq for Catalog {
    fn eq(&self, other: &Self) -> bool {
        // The indexes follow from the raw rows.
        self.path == other.path && self.entry == other.entry
    }
}

/// `catalog_cache_paths` for one catalog entry, keyed by short texture key.
#[derive(Debug, Default)]
pub(super) struct CatalogIndex {
    /// Short texture key → include-row indices, ascending; sorted by key.
    by_key: Vec<(String, Vec<usize>)>,
}

impl CatalogIndex {
    fn new(entry: &LightningFileEntry, match_key: &str, include_key: &str) -> Self {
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
        if by_parent.is_empty() {
            return Self::default();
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
        Self { by_key }
    }

    /// Same result as `catalog_cache_paths(entry, .., key)`.
    #[cfg(test)]
    pub(super) fn paths(&self, entry: &LightningFileEntry, key: &str) -> Vec<String> {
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
            paths.extend(
                rows()
                    .filter(|row| {
                        picked.is_none_or(|element| {
                            pointer_last_segment(row.path).as_deref() == Some(element)
                        })
                    })
                    .map(|row| row.value.to_owned()),
            );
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
            let Some(pairs) = keys.get(&*entry.file_type) else {
                continue;
            };
            let indexes = pairs
                .iter()
                .map(|(key, include)| {
                    (
                        (key.as_str(), include.as_str()),
                        CatalogIndex::new(entry, key, include),
                    )
                })
                .collect();
            catalogs
                .entries
                .entry(entry.file_type.to_string())
                .or_default()
                .push(Catalog {
                    path: path.to_owned(),
                    entry: entry.clone(),
                    indexes,
                });
        }
        for entries in catalogs.entries.values_mut() {
            entries.sort_by(|a, b| a.path.cmp(&b.path));
        }
        catalogs
    }

    fn catalog_paths(
        &self,
        catalog_type: &str,
        rule: &'static IncludeResolvedFile,
        key: &str,
        element: Option<&str>,
    ) -> Vec<String> {
        let pair = (rule.where_key.as_str(), rule.include_key.as_str());
        let mut paths = UniqueList::new();
        for catalog in self.entries.get(catalog_type).into_iter().flatten() {
            if let Some(index) = catalog.indexes.get(&pair) {
                paths.extend(index.element_paths(&catalog.entry, key, element));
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
        let Some(instruction) = instruction_for_file_type(&entry.file_type) else {
            return entry.clone();
        };
        let mut paths = UniqueList::new();
        let mut feature_group_paths = UniqueList::new();
        for rule in &instruction.include_resolved_files {
            let mut rule_paths = UniqueList::new();
            for (reference, element) in references_with_elements(entry, rule) {
                for catalog_type in rule.find.as_slice() {
                    rule_paths.extend(self.catalog_paths(catalog_type, rule, reference, element));
                }
                if rule.resolve_direct_resource_pack {
                    if let Some(path) =
                        resolve_resource_texture_path(reference, pack_roots, known_files)
                    {
                        rule_paths.extend([path]);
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
                    if known_files.contains(&sidecar) {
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

#[cfg(test)]
pub(super) fn catalog_cache_paths(
    entry: &LightningFileEntry,
    match_key: &str,
    include_key: &str,
    key: &str,
) -> Vec<String> {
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
            paths.extend([value.value.to_owned()]);
        }
    }
    paths.into_vec()
}
