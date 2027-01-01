use serde::{Deserialize, Serialize};
use std::cmp::Ordering;
#[cfg(any(test, feature = "compile"))]
use std::collections::{BTreeMap, BTreeSet};

/// Sorted (file type, cache key) nodes, their rename groups and their
/// transitive ownership siblings. Both tables use the same node IDs.
#[derive(Debug, Default, PartialEq, Serialize, Deserialize)]
pub(crate) struct GroupTables {
    pub(crate) file_types: Vec<Box<str>>,
    pub(crate) cache_keys: Vec<Box<str>>,
    pub(crate) declarations: Vec<bool>,
    pub(crate) group: Vec<u32>,
    group_offs: Vec<u32>,
    group_nodes: Vec<u32>,
    ownership_offs: Vec<u32>,
    ownership_nodes: Vec<u32>,
}

impl GroupTables {
    pub(crate) fn lookup(&self, file_type: &str, cache_key: &str) -> Option<usize> {
        let mut lo = 0;
        let mut hi = self.file_types.len();
        while lo < hi {
            let mid = lo + (hi - lo) / 2;
            match cmp_node(
                self.file_types[mid].as_ref(),
                self.cache_keys[mid].as_ref(),
                file_type,
                cache_key,
            ) {
                Ordering::Less => lo = mid + 1,
                Ordering::Greater => hi = mid,
                Ordering::Equal => return Some(mid),
            }
        }
        None
    }

    pub(crate) fn nodes_in_group(&self, group: u32) -> &[u32] {
        let start = *self.group_offs.get(group as usize).unwrap_or(&0);
        let end = *self.group_offs.get(group as usize + 1).unwrap_or(&start);
        self.group_nodes
            .get(start as usize..end as usize)
            .unwrap_or(&[])
    }

    pub(crate) fn ownership_siblings(&self, node: usize) -> &[u32] {
        let start = *self.ownership_offs.get(node).unwrap_or(&0);
        let end = *self.ownership_offs.get(node + 1).unwrap_or(&start);
        self.ownership_nodes
            .get(start as usize..end as usize)
            .unwrap_or(&[])
    }
}

fn cmp_node(ft_a: &str, key_a: &str, ft_b: &str, key_b: &str) -> Ordering {
    ft_a.cmp(ft_b).then_with(|| key_a.cmp(key_b))
}

/// The symbol groups `cargo bedrock-data` compiled into the installed bundle;
/// empty without Bedrock data.
pub(crate) fn group_tables() -> &'static GroupTables {
    static TABLES: std::sync::OnceLock<GroupTables> = std::sync::OnceLock::new();
    static EMPTY: GroupTables = GroupTables {
        file_types: Vec::new(),
        cache_keys: Vec::new(),
        declarations: Vec::new(),
        group: Vec::new(),
        group_offs: Vec::new(),
        group_nodes: Vec::new(),
        ownership_offs: Vec::new(),
        ownership_nodes: Vec::new(),
    };
    // Without data the groups are empty for now, and a later call retries.
    let Ok(data) = salp_bedrock_data::BedrockDataHandle::current() else {
        return &EMPTY;
    };
    TABLES.get_or_init(|| crate::compiled::decode(&data, crate::compiled::SYMBOL_GROUPS))
}

impl crate::compiled::Validate for GroupTables {
    /// Every node and group id within the tables, nodes sorted for binary
    /// search, and both CSRs well formed.
    fn validate(&self) -> Result<(), String> {
        let nodes = self.file_types.len();
        if self.cache_keys.len() != nodes
            || self.declarations.len() != nodes
            || self.group.len() != nodes
        {
            return Err("symbol groups: node columns differ in length".into());
        }
        let sorted = (1..nodes).all(|node| {
            cmp_node(
                &self.file_types[node - 1],
                &self.cache_keys[node - 1],
                &self.file_types[node],
                &self.cache_keys[node],
            ) == Ordering::Less
        });
        if !sorted {
            return Err("symbol groups: nodes out of order".into());
        }
        let csr = |offsets: &[u32], members: &[u32], rows: usize| {
            offsets.len() == rows + 1
                && offsets.first() == Some(&0)
                && offsets.is_sorted()
                && offsets
                    .last()
                    .is_some_and(|&last| last as usize == members.len())
                && members.iter().all(|&member| (member as usize) < nodes)
        };
        let groups = self.group_offs.len().saturating_sub(1);
        if !csr(&self.group_offs, &self.group_nodes, groups)
            || !self.group.iter().all(|&group| (group as usize) < groups)
        {
            return Err("symbol groups: invalid group table".into());
        }
        if !csr(&self.ownership_offs, &self.ownership_nodes, nodes) {
            return Err("symbol groups: invalid ownership table".into());
        }
        Ok(())
    }
}

#[cfg(any(test, feature = "compile"))]
/// `(file type, symbolKey)` to the `(file type, cache key)` it references.
pub(crate) type SymbolEdge = ((String, String), (String, String));

#[cfg(any(test, feature = "compile"))]
/// Groups of `(file type, cache key)` that name one symbol: the schema's
/// reference edges plus one-per-feature PackSpider ownership.
#[inline]
pub(crate) fn compile_group_tables(
    schema_edges: Vec<SymbolEdge>,
    ownership_edges: Vec<SymbolEdge>,
) -> GroupTables {
    // Preserve declaration roles before grouping erases edge direction.
    // Some targets supply suggestions from uses: event triggers suggest
    // event names, and a flipbook's atlas_tile names a terrain texture.
    let targets: BTreeSet<_> = schema_edges
        .iter()
        .map(|(_, target)| target)
        .filter(|(kind, key)| {
            !(crate::index_facts::EVENT_USE_KEYS.contains(&key.as_str())
                || kind == "flipbookTexture" && key == "texture")
        })
        .cloned()
        .collect();
    // Number nodes in declaration order before sorting for lookup. This
    // keeps group IDs stable when the same symbol appears in several rules.
    let mut ids = BTreeMap::new();
    for (a, b) in schema_edges.iter().chain(&ownership_edges) {
        for node in [a, b] {
            let next = ids.len();
            ids.entry(node).or_insert(next);
        }
    }
    let mut rename = Components::new(ids.len());
    let mut owners = Components::new(ids.len());
    for (a, b) in &schema_edges {
        rename.join(ids[a], ids[b]);
    }
    for (a, b) in &ownership_edges {
        rename.join(ids[a], ids[b]);
        owners.join(ids[a], ids[b]);
    }
    let rename_of = rename.groups();
    let owner_of = owners.groups();

    let mut file_types = Vec::with_capacity(ids.len());
    let mut cache_keys = Vec::with_capacity(ids.len());
    let mut declarations = Vec::with_capacity(ids.len());
    let mut group = Vec::with_capacity(ids.len());
    let mut siblings = vec![Vec::new(); ids.len()];
    for (sorted, (&node, &id)) in ids.iter().enumerate() {
        file_types.push(node.0.clone().into_boxed_str());
        cache_keys.push(node.1.clone().into_boxed_str());
        declarations
            .push(targets.contains(node) || node.1 == super::declared_identifier_key(&node.0));
        group.push(rename_of[id]);
        siblings[owner_of[id] as usize].push(sorted as u32);
    }

    let group_count = group.iter().copied().max().map_or(0, |g| g + 1);
    let mut group_bucket: Vec<Vec<u32>> = vec![Vec::new(); group_count as usize];
    for (sorted, &g) in group.iter().enumerate() {
        group_bucket[g as usize].push(sorted as u32);
    }
    let mut group_offs = Vec::with_capacity(group_count as usize + 1);
    let mut group_nodes = Vec::new();
    group_offs.push(0);
    for members in &group_bucket {
        group_nodes.extend(members);
        group_offs.push(group_nodes.len() as u32);
    }

    let mut ownership_offs = Vec::with_capacity(ids.len() + 1);
    let mut ownership_nodes = Vec::new();
    ownership_offs.push(0);
    for (node, &id) in ids.values().enumerate() {
        for &member in &siblings[owner_of[id] as usize] {
            if member as usize != node {
                ownership_nodes.push(member);
            }
        }
        ownership_offs.push(ownership_nodes.len() as u32);
    }

    GroupTables {
        file_types,
        cache_keys,
        declarations,
        group,
        group_offs,
        group_nodes,
        ownership_offs,
        ownership_nodes,
    }
}

#[cfg(any(test, feature = "compile"))]
struct Components(Vec<usize>);

#[cfg(any(test, feature = "compile"))]
impl Components {
    #[inline]
    fn new(count: usize) -> Self {
        Self((0..count).collect())
    }

    #[inline]
    fn root(&mut self, mut node: usize) -> usize {
        while self.0[node] != node {
            self.0[node] = self.0[self.0[node]];
            node = self.0[node];
        }
        node
    }

    #[inline]
    fn join(&mut self, a: usize, b: usize) {
        let root = self.root(a);
        self.0[root] = self.root(b);
    }

    #[inline]
    fn groups(mut self) -> Vec<u32> {
        let mut ids = vec![u32::MAX; self.0.len()];
        let mut next = 0;
        (0..ids.len())
            .map(|node| {
                let root = self.root(node);
                if ids[root] == u32::MAX {
                    ids[root] = next;
                    next += 1;
                }
                ids[root]
            })
            .collect()
    }
}
