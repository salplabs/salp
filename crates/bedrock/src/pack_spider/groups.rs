use super::*;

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
        let member = group_member(&path, entry, path == seed_path, classify);
        if path == seed_path {
            seed_identifier = member.identifiers.first().cloned();
        }
        members.push(member);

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

    sort_members(&mut members, &texture_priority);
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

fn group_member(
    path: &str,
    entry: Option<&LightningFileEntry>,
    seed: bool,
    classify: &dyn Fn(&str) -> String,
) -> FeatureGroupMember {
    let role = if seed {
        "seed"
    } else if entry.is_some() {
        "connected"
    } else {
        "asset"
    };
    FeatureGroupMember {
        path: path.to_owned(),
        kind: entry
            .map(|file| file.file_type.to_string())
            .unwrap_or_else(|| classify(path)),
        identifiers: entry
            .and_then(|file| file.data("identifier"))
            .map(LightningValues::to_vec)
            .unwrap_or_default(),
        role: role.to_owned(),
        records: None,
        references: None,
        owned: None,
    }
}

fn sort_members(members: &mut [FeatureGroupMember], texture_priority: &BTreeMap<String, usize>) {
    members.sort_by(|a, b| match (a.kind.as_str(), b.kind.as_str()) {
        ("texture", "texture") => texture_priority
            .get(&a.path)
            .cmp(&texture_priority.get(&b.path))
            .then(a.path.cmp(&b.path)),
        ("texture", _) => std::cmp::Ordering::Greater,
        (_, "texture") => std::cmp::Ordering::Less,
        _ => a.path.cmp(&b.path),
    });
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

/// Dense path handle for a PackSpider CSR walk.
///
/// Bits 0..24 are an index. Indexed files use their rank in path order.
/// Externals (paths named by an edge but absent from the store) use
/// `indexed_count + n`. Bit 24 is set for externals.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
struct FileId(u32);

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
/// Built once per project revision (`crate::derived`) and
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
    let graph = PackSpiderGraph::build(store);
    feature_groups_with_graph_and_classification(store, &graph, seed_types, &classify_member_kind)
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
                let path = graph.path(store, id);
                let entry = (!id.is_external()).then(|| store.ranked(id.index()).1);
                let member = group_member(path, entry, id == seed_id, classify);
                if id == seed_id {
                    seed_identifier = member.identifiers.first().cloned();
                }
                members.push(member);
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

            sort_members(&mut members, &texture_priority);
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
