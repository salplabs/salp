//! The schema graph lightning-cache paths are matched against to find the
//! kinds their values name, compiled once per definition into flat nodes
//! addressed by `u32` ids. References are resolved at compile time, once per
//! target, so a definition shared by hundreds of components is one subgraph.
//! A query first marks the nodes from which a reference to one of its kinds
//! is reachable, then walks only those, so `**` paths skip whole component
//! bodies that name nothing it asks for.
//!
//! Compile-only, so its functions are `#[inline]`: see `salp_bedrock_bundle`.
use super::graph_storage::{
    GraphCompiler, GraphStorage, ParentEdges, ReferenceTargets, Span, NONE,
};
use super::*;

#[derive(Debug, Clone, Copy)]
struct ReferenceNode {
    reference: u32,
    property_names: u32,
    additional: u32,
    items: u32,
    /// Tuple `items` children in `edges`.
    tuple: Span,
    /// `(name, child)` pairs in `properties`, sorted by name.
    properties: Span,
    /// `(regex, child)` pairs in `patterns`; invalid patterns never match.
    patterns: Span,
    /// `allOf`, `anyOf`, `oneOf`, `then` and `else` children in `edges`.
    applicators: Span,
    /// `(kind, key)` pairs in `named`.
    named: Span,
}

impl ReferenceNode {
    const EMPTY: Self = Self {
        reference: NONE,
        property_names: NONE,
        additional: NONE,
        items: NONE,
        tuple: Span::EMPTY,
        properties: Span::EMPTY,
        patterns: Span::EMPTY,
        applicators: Span::EMPTY,
        named: Span::EMPTY,
    };
}

/// The compiled graph for one definition. Node 0 is the definition's root.
pub(super) struct ReferenceSchemaGraph {
    storage: GraphStorage<ReferenceNode>,
    /// Plain `x-salp-reference` targets: no provider or path.
    named: Vec<(Box<str>, Box<str>)>,
    parents: ParentEdges,
}

impl ReferenceSchemaGraph {
    /// Compile the schema `root` (the raw document at `root_path`) for
    /// references to `kinds`. Referenced documents are read raw too, so every
    /// versioned branch counts; documents that cannot reach such a reference
    /// are never loaded.
    #[inline]
    pub(super) fn compile(
        catalog: &BedrockCatalog,
        root: Schema<'_>,
        root_path: &str,
        kinds: &[&str],
    ) -> Self {
        let reach = catalog.schemas.reach();
        let mut compiler = Compiler {
            catalog,
            documents: reach.naming(kinds),
            graph: Self {
                storage: GraphStorage::new(),
                named: Vec::new(),
                parents: ParentEdges::default(),
            },
            targets: ReferenceTargets::new(reach),
        };
        let document = reach
            .id(root_path)
            .expect("a schema that loaded is installed");
        compiler.child(root, document);
        while let Some((id, document, index, root)) = compiler.targets.next() {
            let pointer = compiler.targets.pointer(document, index);
            if let Some(schema) = root.get().pointer(pointer) {
                compiler.fill(id, schema, document);
            }
        }
        let mut graph = compiler.graph;
        graph.parents = ParentEdges::new(graph.storage.nodes.len(), |id| {
            let node = &graph.storage.nodes[id];
            graph.storage.children(
                [
                    node.reference,
                    node.property_names,
                    node.additional,
                    node.items,
                ],
                node.tuple,
                node.applicators,
                node.properties,
                node.patterns,
            )
        });
        graph
    }

    /// Children at the same instance location: `$ref` and applicators.
    #[inline]
    fn same_location(&self, node: &ReferenceNode) -> impl Iterator<Item = u32> + '_ {
        std::iter::once(node.reference)
            .chain(self.storage.edges[node.applicators.range()].iter().copied())
            .filter(|id| *id != NONE)
    }

    /// Children describing an object's keys or an array's items, whose
    /// values a path ending here caches.
    #[inline]
    fn values(&self, node: &ReferenceNode) -> impl Iterator<Item = u32> + '_ {
        [node.property_names, node.items]
            .into_iter()
            .chain(self.storage.edges[node.tuple.range()].iter().copied())
            .filter(|id| *id != NONE)
    }

    /// Member schemas a path segment selects into `output`: `*` selects
    /// every member.
    #[inline]
    fn members(&self, node: &ReferenceNode, name: &str, output: &mut Vec<u32>) {
        let any = name == "*";
        let properties = &self.storage.properties[node.properties.range()];
        let mut matched = false;
        if any {
            output.extend(properties.iter().map(|(_, child)| *child));
        } else if let Ok(index) =
            properties.binary_search_by(|(key, _)| self.storage.names[key.range()].cmp(name))
        {
            matched = true;
            output.push(properties[index].1);
        }
        for (regex, child) in &self.storage.patterns[node.patterns.range()] {
            if any || regex.is_match(name) {
                matched |= !any;
                output.push(*child);
            }
        }
        if !matched && node.additional != NONE {
            output.push(node.additional);
        }
        let index = if any {
            None
        } else {
            name.parse::<usize>().ok()
        };
        if any || index.is_some() {
            if node.items != NONE {
                output.push(node.items);
            }
            let tuple = &self.storage.edges[node.tuple.range()];
            match index {
                Some(index) => output.extend(tuple.get(index)),
                None => output.extend(tuple),
            }
        }
    }

    /// One bit per node: a reference to one of `kinds` is reachable from it,
    /// propagated from the naming nodes to their parents so cycles need no
    /// special care.
    #[inline]
    fn live(&self, kinds: &[&str]) -> Vec<u64> {
        let mut live = vec![0u64; self.storage.nodes.len().div_ceil(64)];
        let mut queue = Vec::new();
        for (id, node) in self.storage.nodes.iter().enumerate() {
            if self.named[node.named.range()]
                .iter()
                .any(|(kind, _)| kinds.contains(&&**kind))
            {
                live[id / 64] |= 1 << (id % 64);
                queue.push(id as u32);
            }
        }
        while let Some(id) = queue.pop() {
            for &parent in self.parents.of(id) {
                let (word, bit) = (parent as usize / 64, 1 << (parent % 64));
                if live[word] & bit == 0 {
                    live[word] |= bit;
                    queue.push(parent);
                }
            }
        }
        live
    }

    /// The `(kind, key)` of `kinds` each path's cached values name, distinct.
    /// Alternatives at one location keep their schema order, which ranks
    /// texture catalogs; members follow by name. `*` is any member and `**`
    /// any depth.
    #[inline]
    pub(super) fn named_at_paths(
        &self,
        paths: &[&str],
        kinds: &[&str],
    ) -> Vec<Vec<(String, String)>> {
        let live = self.live(kinds);
        let is_live = |id: u32| live[id as usize / 64] & (1 << (id % 64)) != 0;
        // `(node, depth)` states entered for the current path, stamped with
        // its number so the buffer needs no clearing between paths.
        let mut entered: Vec<u32> = Vec::new();
        let mut stack: Vec<(u32, usize)> = Vec::new();
        // One node's next states in schema order, pushed reversed so the
        // stack pops them in order.
        let mut next: Vec<(u32, usize)> = Vec::new();
        let mut members = Vec::new();
        paths
            .iter()
            .enumerate()
            .map(|(number, path)| {
                let stamp = number as u32 + 1;
                let segments: Vec<&str> = if *path == "$" {
                    Vec::new()
                } else {
                    path.split('/')
                        .filter(|segment| !segment.is_empty())
                        .collect()
                };
                let states = segments.len() + 1;
                entered.resize(self.storage.nodes.len() * states, 0);
                let mut found: Vec<(String, String)> = Vec::new();
                stack.clear();
                if !self.storage.nodes.is_empty() {
                    stack.push((0, 0));
                }
                while let Some((id, depth)) = stack.pop() {
                    if !is_live(id) {
                        continue;
                    }
                    let state = &mut entered[id as usize * states + depth];
                    if *state == stamp {
                        continue;
                    }
                    *state = stamp;
                    let node = &self.storage.nodes[id as usize];
                    next.clear();
                    next.extend(self.same_location(node).map(|child| (child, depth)));
                    match segments.get(depth) {
                        None => {
                            for (kind, key) in &self.named[node.named.range()] {
                                if kinds.contains(&&**kind)
                                    && !found.iter().any(|(known_kind, known_key)| {
                                        known_kind == &**kind && known_key == &**key
                                    })
                                {
                                    found.push((kind.to_string(), key.to_string()));
                                }
                            }
                            next.extend(self.values(node).map(|child| (child, depth)));
                        }
                        Some(&"**") => {
                            // Zero levels, then one more with `**` still ahead.
                            next.push((id, depth + 1));
                            members.clear();
                            self.members(node, "*", &mut members);
                            next.extend(members.iter().map(|child| (*child, depth)));
                        }
                        Some(name) => {
                            members.clear();
                            self.members(node, name, &mut members);
                            next.extend(members.iter().map(|child| (*child, depth + 1)));
                        }
                    }
                    stack.extend(next.iter().rev());
                }
                found
            })
            .collect()
    }
}

struct Compiler<'c> {
    catalog: &'c BedrockCatalog,
    /// One bit per document that may reach a reference to an asked kind.
    documents: Vec<u64>,
    graph: ReferenceSchemaGraph,
    targets: ReferenceTargets<'c>,
}

impl GraphCompiler for Compiler<'_> {
    type Node = ReferenceNode;
    const EMPTY: Self::Node = ReferenceNode::EMPTY;

    #[inline]
    fn storage(&mut self) -> &mut GraphStorage<Self::Node> {
        &mut self.graph.storage
    }

    #[inline]
    fn fill(&mut self, id: u32, schema: Schema<'_>, document: u32) {
        let Some(object) = schema.as_object() else {
            return;
        };
        let mut node = ReferenceNode::EMPTY;
        let mut branches: Vec<Schema<'_>> = Vec::new();
        for (name, value) in object {
            match (name, value.kind()) {
                ("$ref", Kind::String(reference)) => {
                    node.reference = self.reference(document, reference);
                }
                ("x-salp-reference", _) => {
                    let start = self.graph.named.len();
                    self.graph.named.extend(
                        crate::IndexQuery::deserialize(value)
                            .ok()
                            .filter(|query| {
                                query.provider.is_none()
                                    && query.path.is_none()
                                    && !query.kind.is_empty()
                                    && !query.key.is_empty()
                            })
                            .map(|query| (query.kind.into(), query.key.into())),
                    );
                    node.named = Span::new(start, self.graph.named.len());
                }
                ("propertyNames", _) => node.property_names = self.child(value, document),
                ("properties", Kind::Object(properties)) => {
                    node.properties = self.property_children(properties, document);
                    let storage = self.storage();
                    let names = &storage.names;
                    storage.properties[node.properties.range()].sort_unstable_by(|left, right| {
                        names[left.0.range()].cmp(&names[right.0.range()])
                    });
                }
                ("patternProperties", Kind::Object(patterns)) => {
                    node.patterns = self.pattern_children(patterns, document);
                }
                ("additionalProperties", Kind::Object(_)) => {
                    node.additional = self.child(value, document);
                }
                ("items", Kind::Array(items)) => {
                    node.tuple = self.array_children(items.len(), items.iter(), document);
                }
                ("items", Kind::Object(_)) => node.items = self.child(value, document),
                ("allOf" | "anyOf" | "oneOf", Kind::Array(items)) => branches.extend(items),
                ("then" | "else", Kind::Object(_)) => branches.push(value),
                _ => {}
            }
        }
        node.applicators = self.array_children(branches.len(), branches.into_iter(), document);
        self.graph.storage.nodes[id as usize] = node;
    }
}

impl Compiler<'_> {
    /// The node for `reference` from `document`, or [`NONE`] when it does
    /// not resolve or its document cannot reach an asked reference.
    #[inline]
    fn reference(&mut self, document: u32, reference: &str) -> u32 {
        let catalog = self.catalog;
        let documents = &self.documents;
        let storage = &mut self.graph.storage;
        self.targets.resolve(
            document,
            reference,
            |_, target| documents[target as usize / 64] & (1 << (target % 64)) != 0,
            |key| catalog.schemas.raw_arc(key).ok(),
            || storage.reserve(1, ReferenceNode::EMPTY),
        )
    }
}
