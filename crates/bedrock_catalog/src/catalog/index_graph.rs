//! The schema graph `x-salp-index` declarations are extracted from, compiled
//! once per definition into flat nodes addressed by `u32` ids. References are
//! resolved at compile time, and every node knows whether a declaration is
//! reachable from it, so a walk never descends into instance values (such as
//! hundreds of component groups) that cannot index anything.
use super::graph_storage::{
    GraphCompiler, GraphStorage, ParentEdges, ReferenceTargets, Span, NONE,
};
use super::*;
use crate::schema_keywords::IndexDeclaration;
use crate::SchemaIndexValue;
use salp_json::{JsonNode, JsonObject};
use serde::Deserialize;

/// A declaration is reachable from this node.
const MAY_INDEX: u8 = 1;
/// Some per-key child (`propertyNames`, `properties`, `patternProperties`,
/// `additionalProperties`) may index.
const DESCENDS_OBJECT: u8 = 1 << 1;
/// `additionalProperties` may index, so every key's match status matters.
const NEEDS_MATCHED: u8 = 1 << 2;
/// `items` (single or tuple) may index.
const DESCENDS_ARRAY: u8 = 1 << 3;
/// `items` is a tuple, stored in `tuple`.
const TUPLE: u8 = 1 << 4;
/// Only one named property can contribute an index value.
const SINGLE_PROPERTY: u8 = 1 << 5;

#[derive(Debug, Clone)]
struct IndexSchemaNode {
    flags: u8,
    /// Cache key in `declarations`, already filtered to the walked kind.
    declaration: u32,
    reference: u32,
    property_names: u32,
    additional: u32,
    items: u32,
    /// Tuple `items` children in `edges`.
    tuple: Span,
    /// `(name, child)` pairs in `properties`, sorted by [`name_hash`].
    properties: Span,
    /// `(regex, child)` pairs in `patterns`; invalid patterns never match.
    patterns: Span,
    /// `allOf`, `anyOf` and `oneOf` children in `edges`, in that order.
    applicators: Span,
    /// The `if` schema in `conditions`, kept when `then` or `else` exists.
    condition: u32,
    then: u32,
    otherwise: u32,
}

impl IndexSchemaNode {
    const EMPTY: Self = Self {
        flags: 0,
        declaration: NONE,
        reference: NONE,
        property_names: NONE,
        additional: NONE,
        items: NONE,
        tuple: Span::EMPTY,
        properties: Span::EMPTY,
        patterns: Span::EMPTY,
        applicators: Span::EMPTY,
        condition: NONE,
        then: NONE,
        otherwise: NONE,
    };
}

/// Names of one object mostly share a namespace prefix and differ in length
/// or at the end, so their last eight bytes and length tell most apart. Names
/// with equal hashes are compared in full.
#[inline]
pub(super) fn name_hash(name: &str) -> u32 {
    let bytes = name.as_bytes();
    let tail = match bytes.last_chunk() {
        Some(tail) => u64::from_le_bytes(*tail),
        None => bytes
            .iter()
            .fold(0, |tail, byte| tail << 8 | u64::from(*byte)),
    };
    let mixed = (tail ^ bytes.len() as u64).wrapping_mul(0x9e37_79b9_7f4a_7c15);
    ((mixed ^ mixed >> 32).wrapping_mul(0x9e37_79b9_7f4a_7c15) >> 32) as u32
}

/// The first of the sorted `hashes` that is not below `hash`. They spread
/// evenly, so it is near where it would be if they did so perfectly.
#[inline]
fn hash_position(hashes: &[u32], hash: u32) -> usize {
    let mut at = ((u64::from(hash) * hashes.len() as u64) >> 32) as usize;
    while at > 0 && hashes[at - 1] >= hash {
        at -= 1;
    }
    while hashes.get(at).is_some_and(|known| *known < hash) {
        at += 1;
    }
    at
}

/// The compiled graph for one definition. Node 0 is the definition's root.
#[derive(Debug)]
pub(super) struct IndexSchemaGraph {
    storage: GraphStorage<IndexSchemaNode>,
    /// The [`name_hash`] of each of the storage's `properties`.
    hashes: Box<[u32]>,
    conditions: Vec<SchemaArc>,
    declarations: Vec<Box<str>>,
}

/// Graphs compiled in tests, by catalog address and definition.
#[cfg(test)]
pub(super) static COMPILED: std::sync::Mutex<Vec<(usize, String)>> =
    std::sync::Mutex::new(Vec::new());

impl IndexSchemaGraph {
    /// Compile the schema `root` (the raw document at `root_path`) for
    /// declarations of `kind`. Referenced schemas use the catalog's projected
    /// fragments, as the instance walk always has.
    pub(super) fn compile(
        catalog: &BedrockCatalog,
        kind: &str,
        root: Schema<'_>,
        root_path: &str,
    ) -> Self {
        #[cfg(test)]
        COMPILED
            .lock()
            .unwrap()
            .push((std::ptr::from_ref(catalog) as usize, kind.to_owned()));
        let reach = catalog.schemas.reach();
        let mut compiler = Compiler {
            catalog,
            kind,
            graph: Self {
                storage: GraphStorage::new(),
                hashes: Box::default(),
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
        let mut graph = compiler.graph;
        graph.mark_reachable_declarations();
        graph
    }

    /// Every declared value in `instance`, unsorted and possibly repeated.
    pub(super) fn index_values(&self, instance: JsonNode<'_>) -> Vec<SchemaIndexValue> {
        let mut walk = Walk {
            graph: self,
            pointer: String::new(),
            depth: 1,
            visited: HashSet::default(),
            budget: MAX_SCHEMA_PROPERTY_TRAVERSAL_NODES,
            output: Vec::new(),
            pattern_children: Vec::new(),
        };
        walk.walk(0, Instance::Value(instance));
        walk.output
    }

    fn may_index(&self, id: u32) -> bool {
        self.storage
            .nodes
            .get(id as usize)
            .is_some_and(|node| node.flags & MAY_INDEX != 0)
    }

    /// Propagate from declarations to their parents, including cycles.
    fn mark_reachable_declarations(&mut self) {
        let parents = ParentEdges::new(self.storage.nodes.len(), |id| {
            let node = &self.storage.nodes[id];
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
        let mut queue = self
            .storage
            .nodes
            .iter()
            .enumerate()
            .filter(|(_, node)| node.declaration != NONE)
            .map(|(id, _)| id as u32)
            .collect::<Vec<_>>();
        for id in &queue {
            self.storage.nodes[*id as usize].flags |= MAY_INDEX;
        }
        while let Some(id) = queue.pop() {
            for &parent in parents.of(id) {
                let node = &mut self.storage.nodes[parent as usize];
                if node.flags & MAY_INDEX == 0 {
                    node.flags |= MAY_INDEX;
                    queue.push(parent);
                }
            }
        }
        drop(parents);
        // Keep only edges the instance walk can visit. An unreachable name
        // still excludes additionalProperties when that branch indexes.
        let properties = std::mem::take(&mut self.storage.properties);
        let names = std::mem::take(&mut self.storage.names);
        let mut hashes = Vec::new();
        for id in 0..self.storage.nodes.len() {
            let node = &self.storage.nodes[id];
            if node.flags & MAY_INDEX == 0 {
                continue;
            }
            let mut flags = 0;
            if self.may_index(node.additional) {
                flags |= NEEDS_MATCHED | DESCENDS_OBJECT;
            }
            if self.may_index(node.property_names)
                || self.storage.patterns[node.patterns.range()]
                    .iter()
                    .any(|(_, child)| self.may_index(*child))
            {
                flags |= DESCENDS_OBJECT;
            }
            let start = hashes.len();
            for &(name, child) in &properties[node.properties.range()] {
                if flags & NEEDS_MATCHED != 0 || self.may_index(child) {
                    let offset = self.storage.names.len();
                    self.storage.names.push_str(&names[name.range()]);
                    let name = Span::new(offset, self.storage.names.len());
                    self.storage.properties.push((name, child));
                }
            }
            let properties = start..self.storage.properties.len();
            let keys = &self.storage.names;
            let edges = &mut self.storage.properties[properties.clone()];
            edges.sort_unstable_by_key(|(name, _)| name_hash(&keys[name.range()]));
            hashes.extend(edges.iter().map(|(name, _)| name_hash(&keys[name.range()])));
            if !properties.is_empty() {
                if flags & DESCENDS_OBJECT == 0 && properties.len() == 1 {
                    flags |= SINGLE_PROPERTY;
                }
                flags |= DESCENDS_OBJECT;
            }
            if self.may_index(node.items)
                || self.storage.edges[node.tuple.range()]
                    .iter()
                    .any(|child| self.may_index(*child))
            {
                flags |= DESCENDS_ARRAY;
            }
            self.storage.nodes[id].properties = Span::new(properties.start, properties.end);
            self.storage.nodes[id].flags |= flags;
        }
        self.hashes = hashes.into_boxed_slice();
        self.storage.properties.shrink_to_fit();
        self.storage.names.shrink_to_fit();
    }
}

struct Compiler<'c> {
    catalog: &'c BedrockCatalog,
    kind: &'c str,
    graph: IndexSchemaGraph,
    targets: ReferenceTargets<'c>,
}

impl GraphCompiler for Compiler<'_> {
    type Node = IndexSchemaNode;
    const EMPTY: Self::Node = IndexSchemaNode::EMPTY;

    fn storage(&mut self) -> &mut GraphStorage<Self::Node> {
        &mut self.graph.storage
    }

    fn fill(&mut self, id: u32, schema: Schema<'_>, document: u32) {
        let Some(object) = schema.as_object() else {
            return;
        };
        let mut node = IndexSchemaNode::EMPTY;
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
                node.flags |= TUPLE;
            }
            Some((items, None)) => node.items = self.child(items, document),
            None => {}
        }
        let branches = || {
            ["allOf", "anyOf", "oneOf"]
                .into_iter()
                .filter_map(|keyword| object.get(keyword).and_then(Schema::as_array))
                .flatten()
        };
        node.applicators = self.array_children(branches().count(), branches(), document);
        if let Some(condition) = object.get("if") {
            if let Some(then) = object.get("then") {
                node.then = self.child(then, document);
            }
            if let Some(otherwise) = object.get("else") {
                node.otherwise = self.child(otherwise, document);
            }
            if node.then != NONE || node.otherwise != NONE {
                node.condition = self.graph.conditions.len() as u32;
                self.graph.conditions.push(
                    self.catalog
                        .schemas
                        .own(condition)
                        .unwrap_or_else(|| SchemaArc::from_value(&condition.to_value())),
                );
            }
        }
        self.graph.storage.nodes[id as usize] = node;
    }
}

impl Compiler<'_> {
    /// The node for `reference` from `document`, or [`NONE`] when it does
    /// not resolve or its document cannot reach a declaration.
    fn reference(&mut self, document: u32, reference: &str) -> u32 {
        let catalog = self.catalog;
        let storage = &mut self.graph.storage;
        self.targets.resolve(
            document,
            reference,
            |reach, target| reach.reaches(target),
            |key| catalog.schemas.projected_arc(key, false).ok(),
            || storage.reserve(1, IndexSchemaNode::EMPTY),
        )
    }
}

/// The document parts of every `$ref` in a schema; same-document references are skipped.
#[cfg(test)]
pub(super) fn collect_document_references<'a>(value: &'a Value, output: &mut Vec<&'a str>) {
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

/// An instance location: a value, or an object key checked by `propertyNames`.
#[derive(Clone, Copy)]
enum Instance<'v> {
    Value(JsonNode<'v>),
    Name(&'v str),
}

impl<'v> Instance<'v> {
    fn as_str(self) -> Option<&'v str> {
        match self {
            Self::Value(value) => value.as_str(),
            Self::Name(name) => Some(name),
        }
    }

    fn value(self) -> Option<JsonNode<'v>> {
        match self {
            Self::Value(value) => Some(value),
            Self::Name(_) => None,
        }
    }

    /// Instance locations borrow from one document, so node ids and name
    /// addresses identify them.
    fn identity(self) -> (usize, bool) {
        match self {
            Self::Value(value) => (value.id().0 as usize, false),
            Self::Name(name) => (name.as_ptr() as usize, true),
        }
    }
}

impl<'v> super::JsonRead<'v> for Instance<'v> {
    fn get(self, key: &str) -> Option<Self> {
        self.value()?.get(key).map(Self::Value)
    }
    fn at(self, index: usize) -> Option<Self> {
        self.value()?.at(index).map(Self::Value)
    }
    fn as_str(self) -> Option<&'v str> {
        Instance::as_str(self)
    }
    fn as_bool(self) -> Option<bool> {
        self.value().and_then(JsonNode::as_bool)
    }
    fn is_null(self) -> bool {
        self.value().is_some_and(JsonNode::is_null)
    }
    fn is_boolean(self) -> bool {
        self.value().is_some_and(JsonNode::is_boolean)
    }
    fn is_number(self) -> bool {
        self.value().is_some_and(JsonNode::is_number)
    }
    fn is_integer(self) -> bool {
        self.value().is_some_and(salp_json::JsonRead::is_integer)
    }
    fn is_string(self) -> bool {
        self.value().is_none_or(JsonNode::is_string)
    }
    fn is_array(self) -> bool {
        self.value().is_some_and(JsonNode::is_array)
    }
    fn is_object(self) -> bool {
        self.value().is_some_and(JsonNode::is_object)
    }
    fn object_len(self) -> Option<usize> {
        self.value()?.as_object().map(JsonObject::len)
    }
    fn keys(self) -> impl Iterator<Item = &'v str> {
        self.value()
            .and_then(JsonNode::as_object)
            .into_iter()
            .flat_map(JsonObject::keys)
    }
    fn entries(self) -> impl Iterator<Item = (&'v str, Self)> {
        self.value()
            .and_then(JsonNode::as_object)
            .into_iter()
            .flat_map(JsonObject::entries)
            .map(|member| (member.key.as_str(), Self::Value(member.value)))
    }
    fn elements(self) -> impl Iterator<Item = Self> {
        self.value()
            .and_then(JsonNode::as_array)
            .into_iter()
            .flatten()
            .map(Self::Value)
    }
    fn equals(self, expected: &Value) -> bool {
        match self {
            Self::Value(value) => salp_json::JsonRead::equals(value, expected),
            Self::Name(name) => expected.as_str() == Some(name),
        }
    }
    fn to_value(self) -> Value {
        match self {
            Self::Value(value) => value.to_value(),
            Self::Name(name) => Value::String(name.to_owned()),
        }
    }
}

struct Walk<'g> {
    graph: &'g IndexSchemaGraph,
    /// The current JSON pointer; segments are appended and truncated in place.
    pointer: String,
    /// Pointer segments plus one, as `pointer.split('/').count()` counts them.
    depth: usize,
    /// Reference targets entered per instance location, to stop cycles.
    // These keys are compiler node ids and addresses in the borrowed value,
    // never authored strings. Equality still resolves hash collisions.
    visited: salp_syntax::FastSet<(u32, (usize, bool))>,
    budget: usize,
    output: Vec<SchemaIndexValue>,
    // Nested walks append beyond the parent's range, then truncate it. Reuse
    // one buffer instead of allocating for every matching object property.
    pattern_children: Vec<u32>,
}

impl Walk<'_> {
    fn enter(&mut self, segment: impl FnOnce(&mut String)) -> usize {
        let len = self.pointer.len();
        self.pointer.push('/');
        segment(&mut self.pointer);
        self.depth += 1;
        len
    }

    fn leave(&mut self, len: usize) {
        self.pointer.truncate(len);
        self.depth -= 1;
    }

    fn enter_name(&mut self, name: &str) -> usize {
        self.enter(|pointer| {
            if name.contains(['~', '/']) {
                for character in name.chars() {
                    match character {
                        '~' => pointer.push_str("~0"),
                        '/' => pointer.push_str("~1"),
                        character => pointer.push(character),
                    }
                }
            } else {
                pointer.push_str(name);
            }
        })
    }

    fn walk(&mut self, id: u32, value: Instance<'_>) {
        let graph = self.graph;
        let Some(node) = graph.storage.nodes.get(id as usize) else {
            return;
        };
        if node.flags & MAY_INDEX == 0 {
            return;
        }
        if self.budget == 0 || self.depth > MAX_SCHEMA_PROPERTY_TRAVERSAL_DEPTH {
            return;
        }
        self.budget -= 1;
        if node.declaration != NONE {
            if let Some(text) = value.as_str() {
                self.output.push(SchemaIndexValue {
                    range: None,
                    cache_key: graph.declarations[node.declaration as usize].to_string(),
                    path: self.pointer.clone(),
                    value: text.into(),
                });
            }
        }
        if graph.may_index(node.reference)
            && self.visited.insert((node.reference, value.identity()))
        {
            self.walk(node.reference, value);
        }
        if node.flags & DESCENDS_OBJECT != 0 {
            if let Some(object) = match value {
                Instance::Value(value) => value.as_object(),
                Instance::Name(_) => None,
            } {
                self.walk_object(node, object);
            }
        }
        if node.flags & DESCENDS_ARRAY != 0 {
            if let Some(items) = match value {
                Instance::Value(value) => value.as_array(),
                Instance::Name(_) => None,
            } {
                for (index, item) in items.iter().enumerate() {
                    let child = if node.flags & TUPLE != 0 {
                        let tuple = &graph.storage.edges[node.tuple.range()];
                        let Some(child) = tuple.get(index) else {
                            break;
                        };
                        *child
                    } else {
                        node.items
                    };
                    if graph.may_index(child) {
                        let len = self.enter(|pointer| {
                            use std::fmt::Write;
                            let _ = write!(pointer, "{index}");
                        });
                        self.walk(child, Instance::Value(item));
                        self.leave(len);
                    }
                }
            }
        }
        for child in &graph.storage.edges[node.applicators.range()] {
            self.walk(*child, value);
        }
        if node.condition != NONE && (graph.may_index(node.then) || graph.may_index(node.otherwise))
        {
            let condition = &graph.conditions[node.condition as usize];
            let matches = schema_condition_matches(condition.get(), Some(value));
            if matches != Some(false) {
                self.walk(node.then, value);
            }
            if matches != Some(true) {
                self.walk(node.otherwise, value);
            }
        }
    }

    fn walk_object(&mut self, node: &IndexSchemaNode, object: JsonObject<'_>) {
        let graph = self.graph;
        let properties = &graph.storage.properties[node.properties.range()];
        if node.flags & SINGLE_PROPERTY != 0 {
            let (key, child) = properties[0];
            let name = &graph.storage.names[key.range()];
            if let Some(value) = object.get(name) {
                let len = self.enter_name(name);
                self.walk(child, Instance::Value(value));
                self.leave(len);
            }
            return;
        }
        let patterns = &graph.storage.patterns[node.patterns.range()];
        let needs_matched = node.flags & NEEDS_MATCHED != 0;
        let names = graph.may_index(node.property_names);
        let hashes = &graph.hashes[node.properties.range()];
        for member in object.members() {
            let (name, value) = (member.key.as_str(), member.value);
            let hash = name_hash(name);
            let property = (hash_position(hashes, hash)..hashes.len())
                .take_while(|at| hashes[*at] == hash)
                .map(|at| properties[at])
                .find(|(known, _)| graph.storage.names[known.range()] == *name)
                .map(|(_, child)| child);
            let mut matched = property.is_some();
            // Skip keys no child can index before building their pointer.
            let children_start = self.pattern_children.len();
            for (regex, child) in patterns {
                let may = graph.may_index(*child);
                if (may || (needs_matched && !matched)) && regex.is_match(name) {
                    matched = true;
                    if may {
                        self.pattern_children.push(*child);
                    }
                }
            }
            let property = property.filter(|child| graph.may_index(*child));
            let additional = (!matched && needs_matched).then_some(node.additional);
            let children_end = self.pattern_children.len();
            if !names
                && property.is_none()
                && children_start == children_end
                && additional.is_none()
            {
                continue;
            }
            let len = self.enter_name(name);
            if names {
                self.walk(node.property_names, Instance::Name(name));
            }
            if let Some(child) = property {
                self.walk(child, Instance::Value(value));
            }
            for index in children_start..children_end {
                let child = self.pattern_children[index];
                self.walk(child, Instance::Value(value));
            }
            if let Some(child) = additional {
                self.walk(child, Instance::Value(value));
            }
            self.leave(len);
            self.pattern_children.truncate(children_start);
        }
    }
}
