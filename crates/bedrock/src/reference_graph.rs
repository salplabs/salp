//! Who uses a file and what it uses.
//!
//! The edges are PackSpider's one-hop edges ([`PackSpiderGraph`]), so usages,
//! feature groups and connected-file lists agree on what links two files.
//! This graph keeps them, renumbered by path, in both directions: the usage
//! view reads a file's incoming edges, the call hierarchy a function's, and
//! unused-file hints whether a file has any.

use std::ops::Range;
use std::sync::Arc;

use crate::pack_spider::{LightningStore, PackSpiderGraph};

/// PackSpider's one-hop edges in both directions. Outgoing edges are the
/// retained [`PackSpiderGraph`] itself; this adds the transpose as a
/// compressed-sparse-row table over the same node ids, so nothing is
/// renumbered or copied. Node ids: indexed files are store slots (path
/// order), then the paths edges name that the store holds no entry for.
#[derive(Debug, Default, Clone, PartialEq, Eq)]
pub struct ReferenceGraph {
    edges: Arc<PackSpiderGraph>,
    /// Named (non-indexed) node ids, sorted by path, for lookups.
    named_order: Box<[u32]>,
    /// `incoming[in_offsets[i]..in_offsets[i + 1]]` are node `i`'s sources,
    /// in id order, which is path order: only indexed files have edges.
    in_offsets: Box<[u32]>,
    incoming: Box<[u32]>,
}

impl ReferenceGraph {
    pub fn build(store: &LightningStore) -> Self {
        Self::new(store, Arc::new(PackSpiderGraph::build(store)))
    }

    /// The transpose of `edges`, built over `store` (the store `edges` was
    /// built from), by counting: O(nodes + edges).
    pub fn new(store: &LightningStore, edges: Arc<PackSpiderGraph>) -> Self {
        let count = edges.file_count();
        let mut in_offsets = vec![0u32; count + 1];
        for node in 0..count {
            for target in edges.node_neighbors(node) {
                in_offsets[target + 1] += 1;
            }
        }
        for node in 0..count {
            in_offsets[node + 1] += in_offsets[node];
        }
        let mut next: Vec<u32> = in_offsets[..count].to_vec();
        let mut incoming = vec![0u32; in_offsets[count] as usize];
        for node in 0..count {
            for target in edges.node_neighbors(node) {
                incoming[next[target] as usize] = node as u32;
                next[target] += 1;
            }
        }
        let indexed = (0..count)
            .take_while(|&node| edges.node_is_indexed(node))
            .count();
        let mut named_order: Vec<u32> = (indexed as u32..count as u32).collect();
        named_order.sort_unstable_by(|&a, &b| {
            edges
                .node_path(store, a as usize)
                .cmp(edges.node_path(store, b as usize))
        });
        Self {
            edges,
            named_order: named_order.into(),
            in_offsets: in_offsets.into(),
            incoming: incoming.into(),
        }
    }

    /// The node of `path`, when the store holds it or an edge names it.
    pub fn id(&self, store: &LightningStore, path: &str) -> Option<u32> {
        if let Some(slot) = store.rank(path) {
            return Some(slot as u32);
        }
        self.named_order
            .binary_search_by(|&id| self.edges.node_path(store, id as usize).cmp(path))
            .ok()
            .map(|position| self.named_order[position])
    }

    pub fn path<'a>(&'a self, store: &'a LightningStore, id: u32) -> &'a str {
        self.edges.node_path(store, id as usize)
    }

    pub fn is_indexed(&self, id: u32) -> bool {
        self.edges.node_is_indexed(id as usize)
    }

    /// The nodes `id` names, in path order.
    pub fn outgoing(&self, id: u32) -> impl ExactSizeIterator<Item = u32> + '_ {
        self.edges
            .node_neighbors(id as usize)
            .map(|node| node as u32)
    }

    /// The nodes that name `id`, in path order.
    pub fn incoming(&self, id: u32) -> &[u32] {
        let id = id as usize;
        if id + 1 >= self.in_offsets.len() {
            return &[];
        }
        &self.incoming[self.in_offsets[id] as usize..self.in_offsets[id + 1] as usize]
    }
}

/// Where a file uses another and what it uses.
#[derive(Debug, Default, Clone, PartialEq, Eq, Hash)]
pub struct FileReferences {
    pub path: String,
    pub kind: String,
    /// Files that name this one, sorted by path; their sites are in them.
    pub incoming: Vec<ReferenceLink>,
    /// What this file names, sorted by path; the sites are in this file.
    pub outgoing: Vec<ReferenceLink>,
}

/// One file on the other end of a reference.
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct ReferenceLink {
    pub path: String,
    pub kind: String,
    /// Whether the store indexes the file. A path the store does not hold
    /// is an asset (an image, a sound) or a file outside the project.
    pub indexed: bool,
    /// The values in the referencing file that name the other one. Empty
    /// when the link comes through a shared catalog record rather than a
    /// value naming the file itself.
    pub sites: Vec<ReferenceSite>,
}

/// A value in a file naming another file.
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct ReferenceSite {
    /// The JSON pointer of the value; for a file in a command or script
    /// language, of the file itself (`""`).
    pub pointer: String,
    /// Source bytes of the value, when the cache keeps them (commands,
    /// scripts).
    pub range: Option<Range<usize>>,
    pub value: String,
}

/// `path`'s incoming and outgoing references in `graph`, each with the
/// values that make them. `classify` names the kind of a path the store
/// holds no entry for.
pub fn file_references(
    store: &LightningStore,
    graph: &ReferenceGraph,
    path: &str,
    classify: &dyn Fn(&str) -> String,
) -> FileReferences {
    let id = graph.id(store, path);
    let incoming = id
        .into_iter()
        .flat_map(|id| graph.incoming(id))
        .map(|&id| graph.path(store, id).to_owned());
    let outgoing = id
        .into_iter()
        .flat_map(|id| graph.outgoing(id))
        .map(|id| graph.path(store, id).to_owned());
    report(store, path, classify, incoming, outgoing)
}

/// Interactive requests need just one row and one column, even after an
/// edit invalidated the project-wide graph used by unused-file analysis.
pub(crate) fn single_file_references(
    store: &LightningStore,
    path: &str,
    classify: &dyn Fn(&str) -> String,
) -> FileReferences {
    use crate::pack_spider::{connected_files, incoming_files};
    let mut outgoing = connected_files(store, path);
    outgoing.remove(path);
    report(
        store,
        path,
        classify,
        incoming_files(store, path).into_iter().map(str::to_owned),
        outgoing,
    )
}

fn report(
    store: &LightningStore,
    path: &str,
    classify: &dyn Fn(&str) -> String,
    incoming: impl IntoIterator<Item = String>,
    outgoing: impl IntoIterator<Item = String>,
) -> FileReferences {
    let current = store.get(path);
    let link = |other: String, incoming: bool| {
        let peer = store.get(&other);
        let sites = if incoming {
            sites_for_entries(peer, path, current)
        } else {
            sites_for_entries(current, &other, peer)
        };
        ReferenceLink {
            kind: peer.map_or_else(|| classify(&other), |entry| entry.file_type.to_string()),
            indexed: peer.is_some(),
            path: other,
            sites,
        }
    };
    FileReferences {
        path: path.to_owned(),
        kind: current.map_or_else(|| classify(path), |entry| entry.file_type.to_string()),
        incoming: incoming
            .into_iter()
            .map(|other| link(other, true))
            .collect(),
        outgoing: outgoing
            .into_iter()
            .map(|other| link(other, false))
            .collect(),
    }
}

/// The values in `from` that name `to`: its path (cache values that resolve
/// to project paths), the path without its extension (texture references),
/// or an identifier `to` declares. In source order.
pub fn reference_sites(store: &LightningStore, from: &str, to: &str) -> Vec<ReferenceSite> {
    sites_for_entries(store.get(from), to, store.get(to))
}

fn sites_for_entries(
    from: Option<&crate::LightningFileEntry>,
    to: &str,
    target: Option<&crate::LightningFileEntry>,
) -> Vec<ReferenceSite> {
    let Some(entry) = from else {
        return Vec::new();
    };
    let identifiers = target.and_then(|target| target.data("identifier"));
    let stem = to
        .rsplit_once('.')
        .filter(|(_, extension)| !extension.contains('/'))
        .map_or(to, |(stem, _)| stem);
    // A function is named by its full name: `main` names
    // `BP/functions/main.mcfunction`, never `BP/functions/sub/main.mcfunction`.
    let function = salp_language_analysis::is_function_path(to)
        .then(|| salp_language_analysis::function_name_from_path(to))
        .flatten();
    let rules = crate::pack_spider::instruction_for_file_type(&entry.file_type);
    let names_target = |key: &str, value: &str| {
        if value.is_empty() {
            return false;
        }
        if value == to || value == stem || identifiers.is_some_and(|known| known.contains(value)) {
            return true;
        }
        if let Some(function) = &function {
            return same_function_name(value, function);
        }
        let value = value.trim_start_matches('/');
        // Some texture keys name either atlas entries or direct paths.
        // Match their path form only when PackSpider resolves it directly.
        let direct_texture = value.contains('/')
            && rules.is_some_and(|rules| {
                rules
                    .include_resolved_files
                    .iter()
                    .any(|rule| rule.resolve_direct_resource_pack && rule.matches == key)
            });
        if !crate::layers::is_path_key(key) && !direct_texture {
            return false;
        }
        [to, stem].iter().any(|full| {
            full.len() > value.len()
                && full.ends_with(value)
                && full.as_bytes()[full.len() - value.len() - 1] == b'/'
        })
    };
    let mut sites: Vec<ReferenceSite> = Vec::new();
    for row in entry.rows() {
        if !names_target(row.cache_key, row.value) {
            continue;
        }
        // Two cache keys can read one value (`identifier` and
        // `prefixedIdentifier`); one site per location.
        // An embedded function call has both the resolved file path and
        // the argument's byte range. Keep the precise site in source order.
        if let Some(known) = sites.iter_mut().find(|known| {
            known.pointer == row.path
                && (known.range == row.range
                    || (function.is_some()
                        && !row.path.is_empty()
                        && (known.range.is_none() || row.range.is_none())))
        }) {
            if known.range.is_none() {
                known.range = row.range;
            }
            continue;
        }
        sites.push(ReferenceSite {
            pointer: row.path.to_owned(),
            range: row.range,
            value: row.value.to_owned(),
        });
    }
    sites
}

/// Whether `value` normalizes to the function name `normalized`, as
/// [`salp_language_analysis::normalize_function_name`] does, without
/// allocating.
fn same_function_name(value: &str, normalized: &str) -> bool {
    let value = value.trim().trim_start_matches('/');
    let value = value.strip_suffix(".mcfunction").unwrap_or(value);
    value.len() == normalized.len()
        && value
            .bytes()
            .map(|byte| {
                if matches!(byte, b'\\' | b':') {
                    b'/'
                } else {
                    byte
                }
            })
            .eq(normalized.bytes())
}
