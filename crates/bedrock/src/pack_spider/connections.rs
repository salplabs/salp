use super::*;

impl PackSpiderInstruction {
    pub(super) fn includes_kind(&self, kind: &str) -> bool {
        self.include_kinds.iter().any(|candidate| candidate == kind)
    }
}

/// Return values only within records whose exact identifier matched. The
/// source pointer distinguishes entries even when they share one physical file.
/// Reads the entry's row index, so a catalog is never scanned per reference.
pub(super) fn matched_catalog_values<'a>(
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
        return None;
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

pub(super) fn resolve_matched_files<S: GroupSource + ?Sized>(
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
        .filter_map(|name| default_alias(name))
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
    fn find_files(&self, rule: &PackSpiderConnect, matches: LightningValues<'_>) -> Vec<String>;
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
        rule: &PackSpiderConnect,
        values: LightningValues<'_>,
    ) -> Option<&str> {
        rule.find.as_slice().iter().find_map(|kind| {
            let names = self.names_in(kind, &rule.where_key);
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
    fn find_files(&self, rule: &PackSpiderConnect, matches: LightningValues<'_>) -> Vec<String> {
        if rule.same_as() {
            return self
                .first_matching(rule, matches)
                .map(str::to_owned)
                .into_iter()
                .collect();
        }
        let mut paths = Vec::new();
        for kind in rule.find.as_slice() {
            let names = self.names_in(kind, &rule.where_key);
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
                    if !rule.same_as()
                        || entry.data(&rule.matches).is_some_and(|matches| {
                            store.first_matching(rule, matches) == Some(path)
                        })
                    {
                        incoming.insert(source);
                    }
                }
            }
        }
        if rules.includes_kind(&kind) {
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

pub(super) fn entry_neighbors<S: GroupSource + ?Sized>(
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
            for found in source.find_files(connect, matches_one_of) {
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
                        && instructions.includes_kind(&member_kind(source, &include_path))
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

/// A path's kind as feature-group members report it.
fn member_kind<S: GroupSource + ?Sized>(source: &S, path: &str) -> String {
    source
        .entry(path)
        .map(|entry| entry.file_type.to_string())
        .unwrap_or_else(|| source.classify(path))
}
