//! Follows the schemas for [`IndexGraphs`]: every node first, then which of
//! them a declaration is reachable from, then the table of only those, with
//! nodes that index alike stored once.
//!
//! Compile-only, so its functions are `#[inline]`: see `salp_bedrock_bundle`.

use super::*;
use crate::catalog::graph_storage::{
    GraphCompiler, GraphStorage, ParentEdges, ReferenceTargets, Span, NONE as ABSENT,
};
use crate::schema_ir::Word;
use crate::schema_keywords::IndexDeclaration;

#[derive(Debug, Clone)]
struct IndexSchemaNode {
    /// Cache key in `declarations`, already filtered to the walked kind.
    declaration: u32,
    reference: u32,
    property_names: u32,
    additional: u32,
    items: u32,
    /// Tuple `items` children in `edges`.
    tuple: Span,
    /// `(name, child)` pairs in `properties`.
    properties: Span,
    /// `(regex, child)` pairs in `patterns`; invalid patterns never match.
    patterns: Span,
    /// `allOf`, `anyOf` and `oneOf` children in `edges`, in that order.
    applicators: Span,
    /// The `if` schema in `conditions`.
    condition: u32,
    then: u32,
    otherwise: u32,
}

/// One definition's graph. Node 0 is the definition's root.
struct IndexSchemaGraph {
    storage: GraphStorage<IndexSchemaNode>,
    conditions: Vec<Value>,
    declarations: Vec<Box<str>>,
}

/// The table of `definitions`, each with its schema's path. References use
/// the catalog's projected fragments. A definition without a schema, or whose
/// schema declares nothing, is not in it.
pub(crate) fn compile<'a>(
    catalog: &BedrockCatalog,
    definitions: impl Iterator<Item = (&'a str, &'a str)>,
) -> Result<Vec<u8>, String> {
    let mut definitions: Vec<_> = definitions.collect();
    definitions.sort_unstable();
    let mut table = Table {
        definitions: Vec::new(),
        patterns: Vec::new(),
        conditions: Vec::new(),
        builder: schema_ir::Builder::new(Vec::new()),
        nodes: Vec::new(),
        text: String::new(),
    };
    for (id, path) in definitions {
        let Ok(schema) = catalog.schemas.raw(path) else {
            continue;
        };
        let graph = IndexSchemaGraph::compile(catalog, id, schema, path);
        let live = graph.live();
        if live[0] {
            table.graph(id, &graph, &live)?;
        }
    }
    table.finish()
}

impl IndexSchemaGraph {
    /// Compile the schema `root` (the raw document at `root_path`) for
    /// declarations of `kind`.
    #[inline]
    fn compile(catalog: &BedrockCatalog, kind: &str, root: Schema<'_>, root_path: &str) -> Self {
        let reach = catalog.schemas.reach();
        let mut compiler = Compiler {
            catalog,
            kind,
            graph: Self {
                storage: GraphStorage::new(),
                conditions: Vec::new(),
                declarations: Vec::new(),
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
        compiler.graph
    }

    /// Whether a declaration is reachable from each node, propagated from
    /// declarations to their parents, including cycles.
    #[inline]
    fn live(&self) -> Vec<bool> {
        let nodes = &self.storage.nodes;
        let parents = ParentEdges::new(nodes.len(), |id| {
            let node = &nodes[id];
            self.storage.children(
                [
                    node.reference,
                    node.property_names,
                    node.additional,
                    node.items,
                    node.then,
                    node.otherwise,
                ],
                node.tuple,
                node.applicators,
                node.properties,
                node.patterns,
            )
        });
        let mut live: Vec<bool> = nodes
            .iter()
            .map(|node| node.declaration != ABSENT)
            .collect();
        let mut queue: Vec<u32> = (0..nodes.len() as u32)
            .filter(|id| live[*id as usize])
            .collect();
        while let Some(id) = queue.pop() {
            for &parent in parents.of(id) {
                if !std::mem::replace(&mut live[parent as usize], true) {
                    queue.push(parent);
                }
            }
        }
        live
    }
}

/// The table being written.
struct Table {
    /// A definition's name and root.
    definitions: Vec<([u16; 2], usize)>,
    patterns: Vec<String>,
    conditions: Vec<Word>,
    /// The nodes of `conditions`.
    builder: schema_ir::Builder,
    /// The nodes of all graphs that can index.
    nodes: Vec<Vec<Part>>,
    text: String,
}

/// A word of a node, or the node it names: by its place in
/// [`Table::nodes`], then by the [`merged`] one.
#[derive(Clone, Copy, PartialEq, Eq, Hash)]
enum Part {
    Word(u16),
    Child(usize),
    /// The only nodes that can lead back to the one naming them.
    Reference(usize),
}

/// A number for each of `nodes` that is equal for those that index alike,
/// and how many there are. All start out alike, and each round tells apart
/// those whose own words, or whose nodes, already differ.
#[inline]
fn merged(nodes: &[Vec<Part>]) -> (Vec<usize>, usize) {
    let mut classes = vec![0; nodes.len()];
    let mut count = 1;
    loop {
        let mut known = HashMap::new();
        let next: Vec<usize> = nodes
            .iter()
            .map(|node| {
                let class = known.len();
                *known.entry(renamed(node, &classes)).or_insert(class)
            })
            .collect();
        let found = known.len();
        classes = next;
        if found == count {
            return (classes, count);
        }
        count = found;
    }
}

#[inline]
fn renamed(node: &[Part], names: &[usize]) -> Vec<Part> {
    node.iter()
        .map(|part| match *part {
            Part::Word(word) => Part::Word(word),
            Part::Child(node) => Part::Child(names[node]),
            Part::Reference(node) => Part::Reference(names[node]),
        })
        .collect()
}

#[inline]
fn short(value: usize) -> Result<u16, String> {
    u16::try_from(value)
        .ok()
        .filter(|value| *value != NONE)
        .ok_or_else(|| "the index graphs outgrew their 16-bit places".into())
}

impl Table {
    #[inline]
    fn text(&mut self, text: &str) -> Result<[u16; 2], String> {
        let start = self.text.find(text).unwrap_or_else(|| {
            self.text.push_str(text);
            self.text.len() - text.len()
        });
        Ok([short(start)?, short(text.len())?])
    }

    #[inline]
    fn graph(&mut self, id: &str, graph: &IndexSchemaGraph, live: &[bool]) -> Result<(), String> {
        let name = self.text(id)?;
        self.definitions.push((name, self.nodes.len()));
        let mut next = self.nodes.len();
        let places: Vec<Option<usize>> = live
            .iter()
            .map(|live| {
                next += usize::from(*live);
                live.then(|| next - 1)
            })
            .collect();
        for at in (0..live.len()).filter(|at| live[*at]) {
            let node = self.node(graph, at, &places)?;
            self.nodes.push(node);
        }
        Ok(())
    }

    #[inline]
    fn node(
        &mut self,
        graph: &IndexSchemaGraph,
        at: usize,
        places: &[Option<usize>],
    ) -> Result<Vec<Part>, String> {
        let storage = &graph.storage;
        let node = &storage.nodes[at];
        let place = |id: u32| places.get(id as usize).copied().flatten();
        let child = |id: u32| place(id).map_or(Part::Word(NONE), Part::Child);
        let mut flags = 0;
        let mut parts = vec![Part::Word(0)];
        if node.declaration != ABSENT {
            flags |= DECLARATION;
            let key = self.text(&graph.declarations[node.declaration as usize])?;
            parts.extend(key.map(Part::Word));
        }
        if let Some(target) = place(node.reference) {
            flags |= REFERENCE;
            parts.push(Part::Reference(target));
        }
        for (part, id) in [(NAMES, node.property_names), (ADDITIONAL, node.additional)] {
            if let Some(node) = place(id) {
                flags |= part;
                parts.push(Part::Child(node));
            }
        }
        // A name that cannot index still excludes `additionalProperties`.
        let excludes = flags & ADDITIONAL != 0;
        let mut properties: Vec<(&str, u32)> = storage.properties[node.properties.range()]
            .iter()
            .filter(|(_, id)| excludes || place(*id).is_some())
            .map(|(name, id)| (&storage.names[name.range()], *id))
            .collect();
        properties.sort_by_key(|(name, _)| (short_hash(name), *name));
        if !properties.is_empty() {
            flags |= PROPERTIES;
            parts.push(Part::Word(short(properties.len())?));
            let hashes = properties.iter().map(|(name, _)| short_hash(name));
            parts.extend(hashes.map(Part::Word));
            for (name, id) in properties {
                parts.extend(self.text(name)?.map(Part::Word));
                parts.push(child(id));
            }
        }
        let patterns: Vec<_> = storage.patterns[node.patterns.range()]
            .iter()
            .filter(|(_, id)| excludes || place(*id).is_some())
            .collect();
        if !patterns.is_empty() {
            flags |= PATTERNS;
            parts.push(Part::Word(short(patterns.len())?));
            for (pattern, id) in patterns {
                let pattern = place_of(&mut self.patterns, pattern.as_str().to_owned())?;
                parts.extend([Part::Word(pattern), child(*id)]);
            }
        }
        let tuple = &storage.edges[node.tuple.range()];
        if let Some(items) = place(node.items) {
            flags |= ITEMS;
            parts.push(Part::Child(items));
        } else if tuple.iter().any(|id| place(*id).is_some()) {
            flags |= TUPLE;
            parts.push(Part::Word(short(tuple.len())?));
            parts.extend(tuple.iter().map(|id| child(*id)));
        }
        let branches = storage.edges[node.applicators.range()].iter();
        let branches: Vec<usize> = branches.filter_map(|id| place(*id)).collect();
        if !branches.is_empty() {
            flags |= BRANCHES;
            parts.push(Part::Word(short(branches.len())?));
            parts.extend(branches.into_iter().map(Part::Child));
        }
        if place(node.then).or(place(node.otherwise)).is_some() {
            flags |= CONDITION;
            let condition = &graph.conditions[node.condition as usize];
            let condition = self.builder.value(condition);
            let condition = place_of(&mut self.conditions, condition)?;
            parts.extend([
                Part::Word(condition),
                child(node.then),
                child(node.otherwise),
            ]);
        }
        parts[0] = Part::Word(flags);
        Ok(parts)
    }

    #[inline]
    fn finish(mut self) -> Result<Vec<u8>, String> {
        let (classes, count) = merged(&self.nodes);
        let mut nodes = vec![Vec::new(); count];
        // How far each leads without references. Children have higher ids.
        let mut heights = vec![0; count];
        for (at, node) in self.nodes.iter().enumerate().rev() {
            let children = node.iter().filter_map(|part| match part {
                Part::Child(child) => Some(heights[classes[*child]] + 1),
                _ => None,
            });
            heights[classes[at]] = children.max().unwrap_or(0);
            nodes[classes[at]] = renamed(node, &classes);
        }
        // Each before its children.
        let mut order: Vec<usize> = (0..count).collect();
        order.sort_by_key(|class| std::cmp::Reverse(heights[*class]));

        let mut words = vec![
            VERSION,
            short(self.definitions.len())?,
            short(self.patterns.len())?,
            short(self.conditions.len())?,
        ];
        let first = words.len()
            + 3 * self.definitions.len()
            + 2 * (self.patterns.len() + self.conditions.len());
        let mut places = vec![0; count];
        let mut place = first;
        for &class in &order {
            places[class] = short(place)?;
            place += nodes[class].len();
        }
        for ([start, length], root) in &self.definitions {
            words.extend([*start, *length, places[classes[*root]]]);
        }
        for pattern in std::mem::take(&mut self.patterns) {
            words.extend(self.text(&pattern)?);
        }
        for condition in &self.conditions {
            words.extend([*condition as u16, (condition >> 16) as u16]);
        }
        for class in order {
            words.extend(nodes[class].iter().map(|part| match part {
                Part::Word(word) => *word,
                Part::Child(node) | Part::Reference(node) => places[*node],
            }));
        }
        let mut bytes = Vec::new();
        for length in [words.len(), self.text.len()] {
            bytes.extend((length as u32).to_le_bytes());
        }
        bytes.extend(words.iter().flat_map(|word| word.to_le_bytes()));
        bytes.extend(self.text.as_bytes());
        bytes.extend(self.builder.into_bytes());
        Ok(bytes)
    }
}

/// The place of `item` in `items`, added if it is new.
fn place_of<T: PartialEq>(items: &mut Vec<T>, item: T) -> Result<u16, String> {
    let at = items.iter().position(|known| *known == item);
    short(at.unwrap_or_else(|| {
        items.push(item);
        items.len() - 1
    }))
}

struct Compiler<'c> {
    catalog: &'c BedrockCatalog,
    kind: &'c str,
    graph: IndexSchemaGraph,
    targets: ReferenceTargets<'c>,
}

impl GraphCompiler for Compiler<'_> {
    type Node = IndexSchemaNode;
    const EMPTY: Self::Node = IndexSchemaNode {
        declaration: ABSENT,
        reference: ABSENT,
        property_names: ABSENT,
        additional: ABSENT,
        items: ABSENT,
        tuple: Span::EMPTY,
        properties: Span::EMPTY,
        patterns: Span::EMPTY,
        applicators: Span::EMPTY,
        condition: ABSENT,
        then: ABSENT,
        otherwise: ABSENT,
    };

    #[inline]
    fn storage(&mut self) -> &mut GraphStorage<Self::Node> {
        &mut self.graph.storage
    }

    #[inline]
    fn fill(&mut self, id: u32, schema: Schema<'_>, document: u32) {
        let Some(object) = schema.as_object() else {
            return;
        };
        let mut node = Self::EMPTY;
        if let Some(marker) = object.get("x-salp-index") {
            if let Ok(declaration) = IndexDeclaration::deserialize(marker) {
                // Document scope is retained by the existing per-file cache.
                let _ = declaration.scope;
                if declaration
                    .kind
                    .as_deref()
                    .is_none_or(|declared| declared == self.kind)
                {
                    node.declaration = self.graph.declarations.len() as u32;
                    self.graph.declarations.push(Box::from(&*declaration.key));
                }
            }
        }
        if let Some(reference) = object.get("$ref").and_then(Schema::as_str) {
            node.reference = self.reference(document, reference);
        }
        if let Some(names) = object.get("propertyNames") {
            node.property_names = self.child(names, document);
        }
        if let Some(properties) = object.get("properties").and_then(Schema::as_object) {
            node.properties = self.property_children(properties, document);
        }
        if let Some(patterns) = object.get("patternProperties").and_then(Schema::as_object) {
            node.patterns = self.pattern_children(patterns, document);
        }
        if let Some(child) = object.get("additionalProperties") {
            node.additional = self.child(child, document);
        }
        match object.get("items").map(|items| (items, items.as_array())) {
            Some((_, Some(items))) => {
                node.tuple = self.array_children(items.len(), items.iter(), document);
            }
            Some((items, None)) => node.items = self.child(items, document),
            None => {}
        }
        let condition = object.get("if");
        // Projection adds `not` to requirements that no setting meets. This
        // graph is for every project, and one may have the experiment.
        let either = condition.is_some_and(|condition| {
            condition.get("x-salp-requires").is_some() && condition.get("not").is_some()
        });
        let branches = || {
            let outcomes = ["then", "else"].into_iter().filter(|_| either);
            ["allOf", "anyOf", "oneOf"]
                .into_iter()
                .filter_map(|keyword| object.get(keyword).and_then(Schema::as_array))
                .flatten()
                .chain(outcomes.filter_map(|keyword| object.get(keyword)))
        };
        node.applicators = self.array_children(branches().count(), branches(), document);
        if let Some(condition) = condition.filter(|_| !either) {
            if let Some(then) = object.get("then") {
                node.then = self.child(then, document);
            }
            if let Some(otherwise) = object.get("else") {
                node.otherwise = self.child(otherwise, document);
            }
            node.condition = self.graph.conditions.len() as u32;
            self.graph.conditions.push(condition.to_value());
        }
        self.graph.storage.nodes[id as usize] = node;
    }
}

impl Compiler<'_> {
    /// The node for `reference` from `document`, or [`ABSENT`] when it does
    /// not resolve or its document cannot reach a declaration.
    #[inline]
    fn reference(&mut self, document: u32, reference: &str) -> u32 {
        let catalog = self.catalog;
        let storage = &mut self.graph.storage;
        self.targets.resolve(
            document,
            reference,
            |reach, target| reach.reaches(target),
            |key| catalog.schemas.projected_arc(key, false).ok(),
            || storage.reserve(1, <Self as GraphCompiler>::EMPTY),
        )
    }
}

/// The document parts of every `$ref` in a schema; same-document references are skipped.
#[cfg(test)]
#[inline]
pub(in crate::catalog) fn collect_document_references<'a>(
    value: &'a Value,
    output: &mut Vec<&'a str>,
) {
    match value {
        Value::Object(object) => {
            for (name, child) in object {
                match (name.as_str(), child) {
                    ("$ref", Value::String(reference)) => {
                        let document = reference
                            .split_once('#')
                            .map_or(reference.as_str(), |(document, _)| document);
                        if !document.is_empty() {
                            output.push(document);
                        }
                    }
                    _ => collect_document_references(child, output),
                }
            }
        }
        Value::Array(items) => items
            .iter()
            .for_each(|item| collect_document_references(item, output)),
        _ => {}
    }
}
