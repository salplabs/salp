//! Storage and reference resolution shared by the two compiled schema walks.
//!
//! Compile-only, so its functions are `#[inline]`: see `salp_bedrock_bundle`.

use super::{schema_reach::SchemaReach, Schema, SchemaArc};
use crate::pattern::{self, Pattern};
use crate::schema_ir::Object;
use std::ops::Range;

/// No node: an absent keyword or an unresolved reference.
pub(super) const NONE: u32 = u32::MAX;

#[derive(Debug, Clone, Copy)]
pub(super) struct Span {
    start: u32,
    len: u32,
}

impl Span {
    pub(super) const EMPTY: Self = Self { start: 0, len: 0 };

    #[inline]
    pub(super) fn new(start: usize, end: usize) -> Self {
        Self {
            start: start as u32,
            len: (end - start) as u32,
        }
    }

    #[inline]
    pub(super) fn range(self) -> Range<usize> {
        self.start as usize..(self.start + self.len) as usize
    }
}

#[derive(Debug)]
pub(super) struct GraphStorage<Node> {
    pub(super) nodes: Vec<Node>,
    pub(super) edges: Vec<u32>,
    pub(super) properties: Vec<(Span, u32)>,
    pub(super) names: String,
    pub(super) patterns: Vec<(Pattern, u32)>,
}

impl<Node: Clone> GraphStorage<Node> {
    pub(super) fn new() -> Self {
        Self {
            nodes: Vec::new(),
            edges: Vec::new(),
            properties: Vec::new(),
            names: String::new(),
            patterns: Vec::new(),
        }
    }

    /// Reserve consecutive node IDs before recursively filling them.
    pub(super) fn reserve(&mut self, count: usize, empty: Node) -> u32 {
        let first = self.nodes.len();
        let end = first + count;
        u32::try_from(end).expect("schema graph overflow");
        self.nodes.resize(end, empty);
        first as u32
    }

    pub(super) fn append_edges(&mut self, first: u32, count: usize) -> Span {
        let start = self.edges.len();
        self.edges.extend(first..first + count as u32);
        Span::new(start, self.edges.len())
    }

    pub(super) fn properties<'a>(
        &mut self,
        first: u32,
        keys: impl Iterator<Item = &'a str>,
    ) -> Span {
        let start = self.properties.len();
        for (offset, name) in keys.enumerate() {
            let name_start = self.names.len();
            self.names.push_str(name);
            self.properties.push((
                Span::new(name_start, self.names.len()),
                first + offset as u32,
            ));
        }
        Span::new(start, self.properties.len())
    }

    pub(super) fn children<const FIXED: usize>(
        &self,
        fixed: [u32; FIXED],
        tuple: Span,
        applicators: Span,
        properties: Span,
        patterns: Span,
    ) -> impl Iterator<Item = u32> + '_ {
        fixed
            .into_iter()
            .filter(|&id| id != NONE)
            .chain(self.edges[tuple.range()].iter().copied())
            .chain(self.edges[applicators.range()].iter().copied())
            .chain(
                self.properties[properties.range()]
                    .iter()
                    .map(|&(_, id)| id),
            )
            .chain(self.patterns[patterns.range()].iter().map(|(_, id)| *id))
    }
}

/// Compile the common child tables while each walk chooses its keywords and
/// how it loads referenced documents.
pub(super) trait GraphCompiler {
    type Node: Clone;
    const EMPTY: Self::Node;

    fn storage(&mut self) -> &mut GraphStorage<Self::Node>;
    fn fill(&mut self, id: u32, schema: Schema<'_>, document: u32);

    fn reserve(&mut self, count: usize) -> u32 {
        self.storage().reserve(count, Self::EMPTY)
    }

    fn child(&mut self, schema: Schema<'_>, document: u32) -> u32 {
        let id = self.reserve(1);
        self.fill(id, schema, document);
        id
    }

    fn property_children(&mut self, properties: Object<'_>, document: u32) -> Span {
        let first = self.reserve(properties.len());
        let span = self.storage().properties(first, properties.keys());
        for (offset, child) in properties.values().enumerate() {
            self.fill(first + offset as u32, child, document);
        }
        span
    }

    fn pattern_children(&mut self, patterns: Object<'_>, document: u32) -> Span {
        let start = self.storage().patterns.len();
        for pattern in patterns.keys() {
            // Invalid patterns have no matching child.
            if let Some(regex) = pattern::compiled(pattern) {
                let id = self.reserve(1);
                self.storage().patterns.push((regex, id));
            }
        }
        let end = self.storage().patterns.len();
        let mut next = start;
        for (pattern, child) in patterns {
            if next == end {
                break;
            }
            let (regex, id) = &self.storage().patterns[next];
            if regex.as_str() == pattern {
                let id = *id;
                next += 1;
                self.fill(id, child, document);
            }
        }
        Span::new(start, end)
    }

    fn array_children<'a>(
        &mut self,
        count: usize,
        children: impl Iterator<Item = Schema<'a>>,
        document: u32,
    ) -> Span {
        let first = self.reserve(count);
        let span = self.storage().append_edges(first, count);
        for (offset, child) in children.enumerate() {
            self.fill(first + offset as u32, child, document);
        }
        span
    }
}

/// Flat reverse adjacency, grouped by child. Each worklist can propagate
/// reachability through cycles without keeping a separate set of visited edges.
#[derive(Default)]
pub(super) struct ParentEdges {
    parents: Vec<u32>,
    ends: Vec<u32>,
}

impl ParentEdges {
    pub(super) fn new<I: Iterator<Item = u32>>(
        nodes: usize,
        children: impl Fn(usize) -> I,
    ) -> Self {
        let mut ends = vec![0; nodes + 1];
        for id in 0..nodes {
            for child in children(id) {
                ends[child as usize + 1] += 1;
            }
        }
        for index in 1..ends.len() {
            ends[index] += ends[index - 1];
        }
        let mut parents = vec![0; ends[nodes] as usize];
        for id in 0..nodes {
            for child in children(id) {
                let slot = &mut ends[child as usize];
                parents[*slot as usize] = id as u32;
                *slot += 1;
            }
        }
        ends.pop();
        Self { parents, ends }
    }

    #[inline]
    pub(super) fn of(&self, id: u32) -> &[u32] {
        let start = id
            .checked_sub(1)
            .map_or(0, |previous| self.ends[previous as usize]);
        &self.parents[start as usize..self.ends[id as usize] as usize]
    }
}

/// Cache every document-and-pointer target and queue it after reserving its ID.
/// This keeps long reference chains off the WASM call stack.
pub(super) struct ReferenceTargets<'a> {
    reach: &'a SchemaReach,
    targets: Vec<Vec<(Box<str>, u32)>>,
    pending: Vec<(u32, u32, usize, SchemaArc)>,
    key: String,
}

impl<'a> ReferenceTargets<'a> {
    #[inline]
    pub(super) fn new(reach: &'a SchemaReach) -> Self {
        Self {
            reach,
            targets: vec![Vec::new(); reach.len()],
            pending: Vec::new(),
            key: String::new(),
        }
    }

    pub(super) fn resolve(
        &mut self,
        document: u32,
        reference: &str,
        reaches: impl FnOnce(&SchemaReach, u32) -> bool,
        select: impl FnOnce(&str) -> Option<SchemaArc>,
        reserve: impl FnOnce() -> u32,
    ) -> u32 {
        let (part, pointer) = reference.split_once('#').unwrap_or((reference, ""));
        let target = if part.is_empty() {
            document
        } else {
            super::resolve_schema_reference_into(self.reach.key(document), part, &mut self.key);
            let Some(target) = self.reach.id(&self.key) else {
                return NONE;
            };
            target
        };
        if !reaches(self.reach, target) {
            return NONE;
        }
        let targets = &mut self.targets[target as usize];
        if let Some((_, node)) = targets.iter().find(|(known, _)| **known == *pointer) {
            return *node;
        }
        let index = targets.len();
        let node = match select(self.reach.key(target)) {
            Some(root) if root.get().pointer(pointer).is_some() => {
                let node = reserve();
                self.pending.push((node, target, index, root));
                node
            }
            _ => NONE,
        };
        targets.push((pointer.into(), node));
        node
    }

    #[inline]
    pub(super) fn next(&mut self) -> Option<(u32, u32, usize, SchemaArc)> {
        self.pending.pop()
    }

    #[inline]
    pub(super) fn pointer(&self, document: u32, index: usize) -> &str {
        &self.targets[document as usize][index].0
    }
}
