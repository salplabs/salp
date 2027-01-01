//! Incremental output ownership registry for retained development rebuilds.
//!
//! Tracks source → logical/resolved outputs, reverse ownership for collision
//! detection, and pack-scoped non-omitted output lists.

use std::collections::BTreeSet;

use camino::Utf8Path;

use salp_fs::{canonical_path_str, FileId, PathKey, PathStr};
use salp_project_config::pack_paths::is_under_pack;
use salp_project_config::{OutputTargets, ProjectConfig};

use crate::graph::{ModuleGraph, ModuleNode};

/// Mapping from one source module to its current output identity.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OutputMapping {
    pub logical: PathKey,
    /// Path in the first destination that publishes this output.
    pub resolved: Option<PathKey>,
    /// The same output in every later destination.
    pub also: Box<[PathKey]>,
    pub omitted: bool,
}

impl OutputMapping {
    fn of(node: &ModuleNode, config: &ProjectConfig, targets: &OutputTargets) -> Self {
        let mut resolved = None;
        let mut also = Vec::new();
        if !node.omitted {
            targets.for_each_path(config, &node.output_path, |path| {
                let path = PathKey::from(path);
                if resolved.is_none() {
                    resolved = Some(path);
                } else {
                    also.push(path);
                }
            });
        }
        let also = also.into_boxed_slice();
        Self {
            logical: PathKey::from(node.output_path.as_path()),
            resolved,
            also,
            omitted: node.omitted,
        }
    }

    /// Every destination path of this output, primary first.
    pub(crate) fn resolved_paths(&self) -> impl Iterator<Item = &PathKey> {
        self.resolved.iter().chain(self.also.iter())
    }

    /// Resolved output this source currently emits, if it emits one.
    fn emitted(&self) -> Option<&PathKey> {
        self.resolved.as_ref().filter(|_| !self.omitted)
    }
}

/// Which output a source order is sorted by.
#[derive(Clone, Copy)]
enum Order {
    Logical,
}

/// Rollback-safe registry of emit ownership and pack membership, keyed by
/// module graph ids.
///
/// Sources are kept sorted by their logical and by their resolved output, so
/// the owners of one output, and the outputs under one pack root, are
/// contiguous runs found by binary search. A full build creates each order
/// with one sort; nothing is hashed or kept per output or per pack.
#[derive(Debug, Clone, Default)]
pub struct OutputRegistry {
    /// Output identity of each source module, by graph id.
    mappings: Vec<Option<OutputMapping>>,
    /// Mapped sources by (logical output, id), including omitted ones.
    by_logical: Vec<FileId>,
    /// Every destination path of an emitting source, by (resolved output,
    /// id): the source and the index of the path in its `resolved_paths`.
    by_resolved: Vec<(FileId, u32)>,
    /// Logical paths detached from an emitting source since the last commit.
    /// `None` before the first commit (or after a rollback rebuild), telling
    /// the next commit to prune `built.files` against the full registry once.
    detached: Option<BTreeSet<PathKey>>,
}

/// Ids past the end of `mappings` and unmapped slots are the same state.
impl PartialEq for OutputRegistry {
    fn eq(&self, other: &Self) -> bool {
        fn mapped(registry: &OutputRegistry) -> impl Iterator<Item = (usize, &OutputMapping)> {
            registry
                .mappings
                .iter()
                .enumerate()
                .filter_map(|(index, mapping)| Some((index, mapping.as_ref()?)))
        }
        mapped(self).eq(mapped(other))
            && self.by_logical == other.by_logical
            && self.by_resolved == other.by_resolved
    }
}

impl Eq for OutputRegistry {}

impl OutputRegistry {
    /// Whether any live, emitting module currently owns `logical`.
    pub(crate) fn has_live_logical_output(&self, logical: &Utf8Path) -> bool {
        self.source_owners(logical)
            .iter()
            .any(|&id| self.mapping_at(id).emitted().is_some())
    }

    /// Take the logical paths whose emitting owners detached since the last
    /// commit, and start a fresh empty delta for subsequent rebuilds.
    /// Returns `None` if no baseline delta was tracked yet (e.g. cold build or
    /// after rollback).
    pub(crate) fn take_detached(&mut self) -> Option<BTreeSet<PathKey>> {
        self.detached.replace(BTreeSet::new())
    }

    /// Whether every output a live, non-omitted module emits is in `files`,
    /// including outputs no destination publishes.
    pub(crate) fn all_outputs_in<V>(&self, files: &std::collections::BTreeMap<PathKey, V>) -> bool {
        self.mappings
            .iter()
            .flatten()
            .filter(|mapping| !mapping.omitted)
            .all(|mapping| files.contains_key(&mapping.logical))
    }

    /// Build a complete registry from the post-transform module graph.
    pub(crate) fn from_graph(
        graph: &ModuleGraph,
        config: &ProjectConfig,
        targets: &OutputTargets,
    ) -> Self {
        let mut registry = Self::default();
        let mut mapped = Vec::with_capacity(graph.len());
        let mut by_resolved = Vec::with_capacity(graph.len());
        for id in graph.live_ids() {
            let node = graph.node_at(id).expect("live module");
            let mapping = OutputMapping::of(node, config, targets);
            if mapping.emitted().is_some() {
                let count = 1 + mapping.also.len() as u32;
                for slot in 0..count {
                    by_resolved.push((id, slot));
                }
            }
            registry.set_mapping(id, Some(mapping));
            mapped.push(id);
        }
        let mut by_logical = mapped;
        // `graph.live_ids()` is already in source-path order, so both keys
        // are typically nearly sorted; stable driftsort finishes in O(N).
        by_logical.sort_by(|&a, &b| registry.cmp_in(Order::Logical, a, b));
        by_resolved.sort_by(|&a, &b| registry.cmp_resolved(a, b));
        registry.by_logical = by_logical;
        registry.by_resolved = by_resolved;
        registry
    }

    /// Logical output still claimed by at least one graph module.
    #[cfg(test)]
    fn has_logical_owner(&self, logical: &Utf8Path) -> bool {
        !self.run(Order::Logical, logical).is_empty()
    }

    /// Sources currently emitting `resolved`, in any destination.
    pub(crate) fn resolved_owners(&self, resolved: &Utf8Path) -> Vec<FileId> {
        let path = canonical_path_str(resolved.as_str());
        let path = PathStr::new(&path);
        let start = self
            .by_resolved
            .partition_point(|&entry| self.resolved_key(entry) < path);
        self.by_resolved[start..]
            .iter()
            .take_while(|&&entry| self.resolved_key(entry) == path)
            .map(|&(id, _)| id)
            .collect()
    }

    /// `source`'s entries in `by_resolved`: one per destination path, when it emits.
    fn resolved_entries(&self, source: FileId) -> Vec<(FileId, u32)> {
        let mapping = self.mapping_at(source);
        if mapping.emitted().is_none() {
            return Vec::new();
        }
        (0..mapping.resolved_paths().count() as u32)
            .map(|slot| (source, slot))
            .collect()
    }

    #[inline]
    fn resolved_key(&self, (source, slot): (FileId, u32)) -> &PathStr {
        let mapping = self.mapping_at(source);
        if slot == 0 {
            mapping
                .resolved
                .as_ref()
                .expect("indexed destination path exists")
                .as_path_str()
        } else {
            mapping.also[(slot - 1) as usize].as_path_str()
        }
    }

    fn cmp_resolved(&self, a: (FileId, u32), b: (FileId, u32)) -> std::cmp::Ordering {
        (self.resolved_key(a), a).cmp(&(self.resolved_key(b), b))
    }

    /// Current mapping of a source module, if registered.
    pub(crate) fn mapping_for(&self, source: FileId) -> Option<&OutputMapping> {
        self.mappings.get(source.index())?.as_ref()
    }

    /// Whether the registry keys anything by `source`.
    pub(crate) fn holds(&self, source: FileId) -> bool {
        self.mapping_for(source).is_some()
    }

    pub(crate) fn source_owners(&self, logical: &Utf8Path) -> &[FileId] {
        self.run(Order::Logical, logical)
    }

    /// Non-omitted outputs under the pack root, in the registry's path order.
    pub(crate) fn pack_outputs<'a>(
        &'a self,
        pack_root: &'a str,
    ) -> impl Iterator<Item = (&'a str, FileId)> + 'a {
        let all = matches!(pack_root, "" | ".");
        let start = if all {
            0
        } else {
            let root = PathStr::new(pack_root);
            self.by_logical
                .partition_point(|&id| self.key(Order::Logical, id) < root)
        };
        self.by_logical[start..]
            .iter()
            .map(|&id| (self.mapping_at(id), id))
            .take_while(move |(mapping, _)| {
                all || is_under_pack(mapping.logical.as_str(), pack_root)
            })
            .filter_map(move |(mapping, id)| {
                let logical = mapping.logical.as_str();
                (!mapping.omitted && is_under_pack(logical, pack_root)).then_some((logical, id))
            })
    }

    #[cfg(test)]
    fn pack_output_paths<'a>(&'a self, pack_root: &'a str) -> Vec<&'a str> {
        let mut paths = self
            .pack_outputs(pack_root)
            .map(|(path, _)| path)
            .collect::<Vec<_>>();
        paths.sort_unstable();
        paths.dedup();
        paths
    }

    /// Remove a source mapping, recording affected resolved outputs.
    pub(crate) fn remove_source(
        &mut self,
        source: FileId,

        changed_resolved: &mut BTreeSet<PathKey>,
    ) {
        self.detach(source, changed_resolved);
    }

    /// Insert or update a live graph node, recording resolved outputs whose ownership changed.
    pub(crate) fn upsert_node(
        &mut self,
        source: FileId,
        node: &ModuleNode,
        config: &ProjectConfig,
        targets: &OutputTargets,
        changed_resolved: &mut BTreeSet<PathKey>,
    ) {
        let mapping = OutputMapping::of(node, config, targets);
        if self.mapping_for(source) == Some(&mapping) {
            return;
        }
        self.detach(source, changed_resolved);
        self.attach(source, mapping, changed_resolved);
    }

    fn attach(
        &mut self,
        source: FileId,
        mapping: OutputMapping,
        changed_resolved: &mut BTreeSet<PathKey>,
    ) {
        let emits = mapping.emitted().is_some();
        if emits {
            changed_resolved.extend(mapping.resolved_paths().cloned());
        }
        self.set_mapping(source, Some(mapping));
        let at = self.insertion_point(Order::Logical, source);
        self.by_logical.insert(at, source);
        if emits {
            for entry in self.resolved_entries(source) {
                let at = self
                    .by_resolved
                    .partition_point(|&other| self.cmp_resolved(other, entry).is_lt());
                self.by_resolved.insert(at, entry);
            }
        }
    }

    fn detach(&mut self, source: FileId, changed_resolved: &mut BTreeSet<PathKey>) {
        let Some(mapping) = self.mapping_for(source) else {
            return;
        };
        let detached_logical = (self.detached.is_some() && mapping.emitted().is_some())
            .then(|| mapping.logical.clone());
        changed_resolved.extend(mapping.resolved_paths().cloned());
        if let (Some(detached), Some(logical)) = (&mut self.detached, detached_logical) {
            detached.insert(logical);
        }
        for entry in self.resolved_entries(source) {
            let at = self
                .by_resolved
                .partition_point(|&other| self.cmp_resolved(other, entry).is_lt());
            self.by_resolved.remove(at);
        }
        let at = self.insertion_point(Order::Logical, source);
        self.by_logical.remove(at);
        self.set_mapping(source, None);
    }

    fn set_mapping(&mut self, source: FileId, mapping: Option<OutputMapping>) {
        if self.mappings.len() <= source.index() {
            self.mappings.resize_with(source.index() + 1, || None);
        }
        self.mappings[source.index()] = mapping;
    }

    fn mapping_at(&self, source: FileId) -> &OutputMapping {
        self.mapping_for(source)
            .expect("ordered sources are mapped")
    }

    fn order(&self, order: Order) -> &[FileId] {
        match order {
            Order::Logical => &self.by_logical,
        }
    }

    fn key(&self, order: Order, source: FileId) -> &PathStr {
        let mapping = self.mapping_at(source);
        match order {
            Order::Logical => mapping.logical.as_path_str(),
        }
    }

    fn cmp_in(&self, order: Order, a: FileId, b: FileId) -> std::cmp::Ordering {
        (self.key(order, a), a).cmp(&(self.key(order, b), b))
    }

    /// Position of `source` in `order` by its current mapping.
    fn insertion_point(&self, order: Order, source: FileId) -> usize {
        self.order(order)
            .partition_point(|&other| self.cmp_in(order, other, source).is_lt())
    }

    /// Sources whose output in `order` is `path`.
    fn run(&self, order: Order, path: &Utf8Path) -> &[FileId] {
        let path = canonical_path_str(path.as_str());
        let path = PathStr::new(&path);
        let sources = self.order(order);
        let start = sources.partition_point(|&id| self.key(order, id) < path);
        let len = sources[start..].partition_point(|&id| self.key(order, id) == path);
        &sources[start..start + len]
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use camino::Utf8PathBuf;

    use crate::graph::ModuleContent;
    use salp_project_config::{parse_project_config, TargetPlan};

    fn out(config: &ProjectConfig) -> OutputTargets {
        TargetPlan::folder("out").resolve(config, |_| None)
    }

    fn fallback(config: &ProjectConfig) -> OutputTargets {
        TargetPlan::default().resolve(config, |_| None)
    }

    fn json_node(path: &str, omitted: bool) -> ModuleNode {
        let mut node = ModuleNode::new(
            Utf8PathBuf::from(path),
            Utf8PathBuf::from(path),
            "json".into(),
            ModuleContent::json(serde_json::json!({})),
            Vec::new(),
            false,
        );
        node.omitted = omitted;
        node
    }

    #[test]
    fn content_only_upsert_does_not_change_pack_membership() {
        let config = parse_project_config(
            r#"{
            "name": "t",
            "packs": { "behaviorPack": "BP" },
            "salp": {}
        }"#,
        )
        .unwrap();
        let mut graph = ModuleGraph::default();
        graph.insert(json_node("BP/contents.json", false));
        graph.insert(json_node("BP/entities/a.json", false));
        let mut registry = OutputRegistry::from_graph(&graph, &config, &out(&config));

        let mut changed_resolved = BTreeSet::new();

        let node = json_node("BP/entities/a.json", false);
        let a = graph.file_id(&node.source_path).unwrap();
        registry.upsert_node(a, &node, &config, &out(&config), &mut changed_resolved);

        assert_eq!(
            registry.pack_output_paths("BP"),
            vec![
                "BP/contents.json".to_string(),
                "BP/entities/a.json".to_string()
            ]
        );
    }

    #[test]
    fn omit_and_remove_invalidate_pack_membership() {
        let config = parse_project_config(
            r#"{
            "name": "t",
            "packs": { "behaviorPack": "BP" },
            "salp": {}
        }"#,
        )
        .unwrap();
        let mut graph = ModuleGraph::default();
        graph.insert(json_node("BP/contents.json", false));
        graph.insert(json_node("BP/entities/a.json", false));
        let mut registry = OutputRegistry::from_graph(&graph, &config, &out(&config));

        let mut changed_resolved = BTreeSet::new();
        let a = graph.file_id(Utf8Path::new("BP/entities/a.json")).unwrap();
        registry.upsert_node(
            a,
            &json_node("BP/entities/a.json", true),
            &config,
            &out(&config),
            &mut changed_resolved,
        );

        assert_eq!(
            registry.pack_output_paths("BP"),
            vec!["BP/contents.json".to_string()]
        );

        registry.remove_source(a, &mut changed_resolved);
        assert!(!registry.has_logical_owner(Utf8Path::new("BP/entities/a.json")));
    }

    #[test]
    fn omitted_coowner_does_not_keep_removed_output_in_pack_contents() {
        let config =
            parse_project_config(r#"{"name":"t","packs":{"behaviorPack":"BP"},"salp":{}}"#)
                .unwrap();
        for omit in [false, true] {
            let mut visible = json_node("BP/a.json", false);
            visible.output_path = "BP/shared.json".into();
            let mut omitted = json_node("BP/b.json", true);
            omitted.output_path = visible.output_path.clone();
            let mut graph = ModuleGraph::default();
            graph.insert(visible.clone());
            graph.insert(omitted);
            let mut registry = OutputRegistry::from_graph(&graph, &config, &fallback(&config));

            let mut resolved = BTreeSet::new();
            let id = graph.file_id(&visible.source_path).unwrap();
            if omit {
                visible.omitted = true;
                registry.upsert_node(id, &visible, &config, &fallback(&config), &mut resolved);
            } else {
                registry.remove_source(id, &mut resolved);
            }
            assert!(registry.has_logical_owner(Utf8Path::new("BP/shared.json")));
            assert!(registry.pack_output_paths("BP").is_empty());
        }
    }

    #[test]
    fn pack_outputs_are_a_string_sorted_run_without_prefixed_siblings() {
        let config = parse_project_config(
            r#"{"name":"t","packs":{"behaviorPack":"BP","old":"BP-old"},"salp":{}}"#,
        )
        .unwrap();
        let mut graph = ModuleGraph::default();
        for path in [
            "BP-old/a.json",
            "BP/z.json",
            "BP/a-b.json",
            "BP/a/b.json",
            "BP.json",
        ] {
            graph.insert(json_node(path, false));
        }
        graph.insert(json_node("BP/hidden.json", true));
        let registry = OutputRegistry::from_graph(&graph, &config, &fallback(&config));
        // Path order puts `BP/a/b.json` first; finalizers get string order.
        assert_eq!(
            registry.pack_output_paths("BP"),
            ["BP/a-b.json", "BP/a/b.json", "BP/z.json"]
        );
        assert_eq!(registry.pack_output_paths("BP-old"), ["BP-old/a.json"]);
        assert_eq!(registry.pack_output_paths("").len(), 5);
    }

    #[test]
    fn resolved_collision_visible_via_owners() {
        let config = parse_project_config(
            r#"{
            "name": "t",
            "packs": { "behaviorPack": "BP" },
            "salp": {}
        }"#,
        )
        .unwrap();
        let mut a = json_node("BP/a.json", false);
        a.output_path = Utf8PathBuf::from("BP/out.json");
        let mut b = json_node("BP/b.json", false);
        b.output_path = Utf8PathBuf::from("BP/out.json");
        let mut graph = ModuleGraph::default();
        graph.insert(a);
        graph.insert(b);
        let registry = OutputRegistry::from_graph(&graph, &config, &out(&config));
        let owners = registry.resolved_owners(Utf8Path::new("out/BP/out.json"));
        assert_eq!(owners.len(), 2);
    }

    #[test]
    fn tracks_only_detached_emitting_logical_outputs() {
        let config =
            parse_project_config(r#"{"name":"t","packs":{"behaviorPack":"BP"},"salp":{}}"#)
                .unwrap();
        let targets = out(&config);
        let mut graph = ModuleGraph::default();
        graph.insert(json_node("BP/a.json", false));
        graph.insert(json_node("BP/b.json", false));
        let mut registry = OutputRegistry::from_graph(&graph, &config, &targets);

        // Fresh/rolled-back registry has no incremental baseline yet.
        assert!(registry.take_detached().is_none());

        // Content-only edit leaves delta empty.
        let mut changed_resolved = BTreeSet::new();
        let a = graph.file_id(Utf8Path::new("BP/a.json")).unwrap();
        registry.upsert_node(
            a,
            &json_node("BP/a.json", false),
            &config,
            &targets,
            &mut changed_resolved,
        );
        assert!(registry.take_detached().unwrap().is_empty());

        // Renaming output path records the old logical output.
        let mut moved = json_node("BP/a.json", false);
        moved.output_path = "BP/a_moved.json".into();
        registry.upsert_node(a, &moved, &config, &targets, &mut changed_resolved);
        let detached = registry.take_detached().unwrap();
        assert_eq!(detached, BTreeSet::from([PathKey::from("BP/a.json")]));
        assert!(!registry.has_live_logical_output(Utf8Path::new("BP/a.json")));
        assert!(registry.has_live_logical_output(Utf8Path::new("BP/a_moved.json")));

        // Removing a live source records its logical output.
        let b = graph.file_id(Utf8Path::new("BP/b.json")).unwrap();
        registry.remove_source(b, &mut changed_resolved);
        let detached = registry.take_detached().unwrap();
        assert_eq!(detached, BTreeSet::from([PathKey::from("BP/b.json")]));
        assert!(!registry.has_live_logical_output(Utf8Path::new("BP/b.json")));
    }
}
