//! The declared values (`x-salp-index`) of a document. The bundle compiler
//! follows each definition's schema and its references once, and writes only
//! the nodes a declaration is reachable from; hosts walk that table. A walk
//! never descends into instance values (such as hundreds of component groups)
//! that cannot index anything.

#[cfg(any(test, feature = "compile"))]
mod compile;
#[cfg(test)]
pub(super) use compile::collect_document_references;
#[cfg(any(test, feature = "compile"))]
pub(crate) use compile::compile;

use super::*;
use crate::pattern::{self, Pattern};
use crate::schema_ir::{Chunk, Word};
use crate::SchemaIndexValue;
use salp_json::{ChangedValue, JsonNode, JsonObject, Span, Within};

/// Bumped whenever the table's layout changes.
const VERSION: u16 = 1;

/// The parts a node has, in the order they follow its flags. A node is a
/// place in the words, a text two words (start and length).
///
/// A string here is a value to index: its cache key.
const DECLARATION: u16 = 1;
/// The node of a `$ref`.
const REFERENCE: u16 = 1 << 1;
/// The node of `propertyNames`.
const NAMES: u16 = 1 << 2;
/// The node of `additionalProperties`. `properties` and `patternProperties`
/// then include what cannot index, as they exclude names from this one.
const ADDITIONAL: u16 = 1 << 3;
/// `properties`: their count, their [`short_hash`]es in order, then each
/// one's name and node.
const PROPERTIES: u16 = 1 << 4;
/// `patternProperties`: their count, then each one's pattern and node.
const PATTERNS: u16 = 1 << 5;
/// The node of a single `items`.
const ITEMS: u16 = 1 << 6;
/// The nodes of a tuple `items`: their count, then each.
const TUPLE: u16 = 1 << 7;
/// `allOf`, `anyOf` and `oneOf`, in that order: their count, then each node.
const BRANCHES: u16 = 1 << 8;
/// An `if`: its condition, then the nodes of `then` and `else`.
const CONDITION: u16 = 1 << 9;
const FLAGS: u16 = (1 << 10) - 1;

const OBJECT: u16 = NAMES | ADDITIONAL | PROPERTIES | PATTERNS;
/// Words of a property: hash, name and node.
const PROPERTY: usize = 4;

/// A node that cannot index.
const NONE: u16 = u16::MAX;
/// The words before the lists of the header: the version and how many
/// definitions, patterns and conditions there are.
const HEADER: usize = 4;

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

/// The part of a [`name_hash`] that tables keep.
#[inline]
fn short_hash(name: &str) -> u16 {
    (name_hash(name) >> 16) as u16
}

/// The first of the sorted `hashes` that is not below `hash`. They spread
/// evenly, so it is near where it would be if they did so perfectly.
#[inline]
fn hash_position(hashes: &[u16], hash: u16) -> usize {
    let mut at = (usize::from(hash) * hashes.len()) >> 16;
    while at > 0 && hashes[at - 1] >= hash {
        at -= 1;
    }
    while hashes.get(at).is_some_and(|known| *known < hash) {
        at += 1;
    }
    at
}

#[cfg(test)]
thread_local! {
    /// Nodes this thread's walks went through.
    pub(super) static WALKED: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
}

/// The index graphs of all definitions.
#[derive(Debug)]
pub(crate) struct IndexGraphs {
    /// The header, a name and root node per definition in name order, a text
    /// per pattern, two halves of a word of `conditions` per condition, then
    /// the nodes.
    words: Box<[u16]>,
    text: Box<str>,
    patterns: Box<[Pattern]>,
    /// The `if` schemas.
    conditions: Chunk,
}

/// Reads the parts of a node in order.
#[derive(Clone, Copy)]
struct Parts<'g> {
    graphs: &'g IndexGraphs,
    at: usize,
}

impl<'g> Parts<'g> {
    #[inline]
    fn word(&mut self) -> u16 {
        let word = self.graphs.words[self.at];
        self.at += 1;
        word
    }

    #[inline]
    fn words(&mut self, count: usize) -> &'g [u16] {
        let words = &self.graphs.words[self.at..self.at + count];
        self.at += count;
        words
    }

    /// A list of `width` words an item, after its count.
    #[inline]
    fn list(&mut self, width: usize) -> &'g [u16] {
        let count = usize::from(self.word());
        self.words(count * width)
    }
}

impl IndexGraphs {
    /// Read the table [`compile`] wrote, from a bundle that was checked.
    pub(crate) fn load(bytes: &[u8]) -> Result<Self, String> {
        Self::read(bytes, Chunk::load)
    }

    /// Read a table and check all of it.
    pub(crate) fn decode(bytes: &[u8]) -> Result<Self, String> {
        Self::read(bytes, Chunk::decode)
    }

    fn read(
        bytes: &[u8],
        chunk: fn(schema_ir::Bytes, Vec<Arc<Chunk>>) -> Result<Chunk, String>,
    ) -> Result<Self, String> {
        let ([count, length], rest) = bytes
            .split_at_checked(8)
            .map(|(head, rest)| {
                let head = head.as_chunks().0;
                ([0, 1].map(|at| u32::from_le_bytes(head[at]) as usize), rest)
            })
            .ok_or("truncated")?;
        let (words, rest) = count
            .checked_mul(2)
            .and_then(|length| rest.split_at_checked(length))
            .ok_or("truncated")?;
        let (text, conditions) = rest.split_at_checked(length).ok_or("truncated")?;
        let words = words.as_chunks().0.iter();
        let mut graphs = Self {
            words: words.map(|word| u16::from_le_bytes(*word)).collect(),
            text: std::str::from_utf8(text)
                .map_err(|error| error.to_string())?
                .into(),
            patterns: Box::default(),
            conditions: chunk(schema_ir::Bytes::Owned(conditions.into()), Vec::new())?,
        };
        let nodes = graphs.nodes().ok_or("not a table of this version")?;
        graphs.check(nodes).ok_or("invalid node")?;
        for at in 0..graphs.count(3) {
            graphs.conditions.check_root(graphs.condition(at))?;
        }
        let patterns = graphs.words[HEADER + 3 * graphs.count(1)..].as_chunks().0;
        let compiled = patterns[..graphs.count(2)].iter().map(|text| {
            let text = graphs.text(text);
            pattern::compiled(text).ok_or_else(|| format!("invalid pattern {text}"))
        });
        graphs.patterns = compiled.collect::<Result<_, String>>()?;
        Ok(graphs)
    }

    /// Condition `at`, a node of `conditions`.
    fn condition(&self, at: usize) -> Word {
        let at = HEADER + 3 * self.count(1) + 2 * (self.count(2) + at);
        u32::from(self.words[at]) | u32::from(self.words[at + 1]) << 16
    }

    fn count(&self, field: usize) -> usize {
        usize::from(self.words[field])
    }

    /// Where the nodes start, if this is a table of this version.
    fn nodes(&self) -> Option<usize> {
        if self.words.len() < HEADER || self.words[0] != VERSION {
            return None;
        }
        let nodes = HEADER + 3 * self.count(1) + 2 * (self.count(2) + self.count(3));
        (nodes <= self.words.len()).then_some(nodes)
    }

    #[inline]
    fn text(&self, [start, length]: &[u16; 2]) -> &str {
        let start = usize::from(*start);
        &self.text[start..start + usize::from(*length)]
    }

    /// Whether every text lies in the text, and every node a node names is
    /// one. All but references come after the node that names them, so walks
    /// end.
    fn check(&self, nodes: usize) -> Option<()> {
        let text = |word: &[u16]| {
            let start = usize::from(word[0]);
            self.text.get(start..start + usize::from(word[1])).map(drop)
        };
        let ends = |count: usize| (count <= self.words.len()).then_some(());
        let mut starts = vec![false; self.words.len()];
        // `(node that names it, node)`, or no node for one that may come first.
        let mut named = Vec::new();
        let mut parts = Parts {
            graphs: self,
            at: nodes,
        };
        while parts.at < self.words.len() {
            let at = parts.at;
            starts[at] = true;
            let flags = parts.word();
            if flags & !FLAGS != 0 {
                return None;
            }
            // The words each part has before its list, and those of an item.
            for (part, fixed, item) in [
                (DECLARATION, 2, 0),
                (REFERENCE, 1, 0),
                (NAMES, 1, 0),
                (ADDITIONAL, 1, 0),
                (PROPERTIES, 0, PROPERTY),
                (PATTERNS, 0, 2),
                (ITEMS, 1, 0),
                (TUPLE, 0, 1),
                (BRANCHES, 0, 1),
                (CONDITION, 3, 0),
            ] {
                if flags & part == 0 {
                    continue;
                }
                ends(parts.at + fixed.max(1))?;
                let count = if item == 0 {
                    0
                } else {
                    usize::from(self.words[parts.at])
                };
                ends(parts.at + fixed.max(1) + count * item)?;
                let words = match item {
                    0 => parts.words(fixed),
                    _ => parts.list(item),
                };
                match part {
                    DECLARATION => text(words)?,
                    REFERENCE => named.push((0, words[0])),
                    PROPERTIES => {
                        let (hashes, properties) = words.split_at(count);
                        if !hashes.is_sorted() {
                            return None;
                        }
                        for property in properties.as_chunks::<3>().0 {
                            text(property)?;
                            named.push((at, property[2]));
                        }
                    }
                    PATTERNS => {
                        for [pattern, node] in words.as_chunks().0 {
                            if usize::from(*pattern) >= self.count(2) {
                                return None;
                            }
                            named.push((at, *node));
                        }
                    }
                    CONDITION => {
                        if usize::from(words[0]) >= self.count(3) {
                            return None;
                        }
                        named.extend([(at, words[1]), (at, words[2])]);
                    }
                    _ => named.extend(words.iter().map(|node| (at, *node))),
                }
            }
        }
        let (definitions, texts) = self.words[HEADER..nodes].split_at(3 * self.count(1));
        for definition in definitions.as_chunks::<3>().0 {
            text(definition)?;
            named.push((0, definition[2]));
        }
        let patterns = &texts.as_chunks::<2>().0[..self.count(2)];
        patterns.iter().try_for_each(|word| text(word))?;
        named
            .iter()
            .all(|&(from, node)| {
                node == NONE
                    || usize::from(node) > from && starts.get(usize::from(node)) == Some(&true)
            })
            .then_some(())
    }

    /// Every declared value in `instance`, a document of `definition`,
    /// unsorted and possibly repeated.
    pub(super) fn values(&self, definition: &str, instance: JsonNode<'_>) -> Vec<SchemaIndexValue> {
        self.walk_from(definition, instance, None)
    }

    /// What an edit can change in [`Self::values`], before and after it.
    /// `values` hold the changes. Everything beside them is the same in both
    /// versions, so only they are walked.
    pub(super) fn edited_values(
        &self,
        definition: &str,
        values: &[ChangedValue<'_>],
    ) -> (Vec<SchemaIndexValue>, Vec<SchemaIndexValue>) {
        let Some(root) = values.first() else {
            return Default::default();
        };
        let walk = |root, versions: Vec<_>| {
            let mut places: Vec<_> = versions
                .iter()
                .zip(values)
                .filter(|(_, value)| value.within == Within::Itself)
                .map(|((walked, _), _): (&(JsonNode<'_>, JsonNode<'_>), _)| walked.span())
                .collect();
            places.sort_unstable_by_key(|place| place.start);
            let edit = Edited {
                versions: &versions,
                places: &places,
            };
            self.walk_from(definition, root, Some(edit))
        };
        let old = values.iter().map(|value| (value.old, value.new));
        let new = values.iter().map(|value| (value.new, value.old));
        (walk(root.old, old.collect()), walk(root.new, new.collect()))
    }

    fn walk_from(
        &self,
        definition: &str,
        instance: JsonNode<'_>,
        edit: Option<Edited<'_>>,
    ) -> Vec<SchemaIndexValue> {
        let definitions = self.words[HEADER..][..3 * self.count(1)].as_chunks().0;
        let found = definitions
            .binary_search_by(|[start, length, _]| self.text(&[*start, *length]).cmp(definition));
        let Ok(found) = found else {
            return Vec::new();
        };
        let mut walk = Walk {
            graphs: self,
            edit,
            pointer: String::new(),
            depth: 1,
            visited: HashSet::default(),
            output: Vec::new(),
            pattern_children: Vec::new(),
        };
        let [_, _, root] = definitions[found];
        walk.walk(root, Instance::Value(instance));
        walk.output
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

/// The part of a document that an edit can change.
#[derive(Clone, Copy)]
struct Edited<'p> {
    /// Each value that holds a change, as walked and in the other version.
    versions: &'p [(JsonNode<'p>, JsonNode<'p>)],
    /// Where the walked values are that changed themselves, in order.
    places: &'p [Span],
}

impl<'p> Edited<'p> {
    /// Whether `value` is the same in both versions of the document.
    fn is_beside(self, value: JsonNode<'_>) -> bool {
        let at = value.span();
        let next = self.places.partition_point(|place| place.end <= at.start);
        let place = self.places.get(next);
        place.is_none_or(|place| at.end <= place.start)
    }

    fn other_version(self, value: Instance<'_>) -> Option<Instance<'p>> {
        let value = value.value()?;
        let mut versions = self.versions.iter();
        let (_, other) = versions.find(|(walked, _)| walked.id() == value.id())?;
        Some(Instance::Value(*other))
    }
}

struct Walk<'g, 'p> {
    graphs: &'g IndexGraphs,
    /// Given while only what an edit can change is walked.
    edit: Option<Edited<'p>>,
    /// The current JSON pointer; segments are appended and truncated in place.
    pointer: String,
    /// Pointer segments plus one, as `pointer.split('/').count()` counts them.
    depth: usize,
    /// Reference targets entered per instance location, in full or for an edit,
    /// to stop cycles.
    // These keys are places in the table and addresses in the borrowed value,
    // never authored strings. Equality still resolves hash collisions.
    visited: salp_syntax::FastSet<(u16, (usize, bool), bool)>,
    output: Vec<SchemaIndexValue>,
    // Nested walks append beyond the parent's range, then truncate it. Reuse
    // one buffer instead of allocating for every matching object property.
    pattern_children: Vec<u16>,
}

impl Walk<'_, '_> {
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

    // Every reference is followed once per value and other nodes only lead
    // forward, so this ends in documents of any size.
    fn walk(&mut self, node: u16, value: Instance<'_>) {
        if node == NONE || self.depth > MAX_SCHEMA_PROPERTY_TRAVERSAL_DEPTH {
            return;
        }
        if matches!((self.edit, value), (Some(edit), Instance::Value(value)) if edit.is_beside(value))
        {
            return;
        }
        #[cfg(test)]
        WALKED.set(WALKED.get() + 1);
        let graphs = self.graphs;
        let mut parts = Parts {
            graphs,
            at: usize::from(node),
        };
        let flags = parts.word();
        if flags & DECLARATION != 0 {
            let key = [parts.word(), parts.word()];
            if let Some(text) = value.as_str() {
                self.output.push(SchemaIndexValue {
                    range: None,
                    cache_key: graphs.text(&key).to_owned(),
                    path: self.pointer.clone(),
                    value: text.into(),
                });
            }
        }
        if flags & REFERENCE != 0 {
            let target = parts.word();
            if self
                .visited
                .insert((target, value.identity(), self.edit.is_some()))
            {
                self.walk(target, value);
            }
        }
        if flags & OBJECT != 0 {
            let object = Object::read(flags, &mut parts);
            if let Some(members) = value.value().and_then(JsonNode::as_object) {
                self.walk_object(&object, members);
            }
        }
        if flags & (ITEMS | TUPLE) != 0 {
            let (tuple, item) = match flags & TUPLE {
                0 => (None, parts.word()),
                _ => (Some(parts.list(1)), NONE),
            };
            let items = value.value().and_then(JsonNode::as_array);
            for (index, value) in items.into_iter().flatten().enumerate() {
                let child = match tuple.map(|tuple| tuple.get(index)) {
                    None => item,
                    Some(Some(child)) => *child,
                    Some(None) => break,
                };
                if child == NONE {
                    continue;
                }
                let len = self.enter(|pointer| {
                    use std::fmt::Write;
                    let _ = write!(pointer, "{index}");
                });
                self.walk(child, Instance::Value(value));
                self.leave(len);
            }
        }
        if flags & BRANCHES != 0 {
            for child in parts.list(1) {
                self.walk(*child, value);
            }
        }
        if flags & CONDITION != 0 {
            let (condition, then, otherwise) = (parts.word(), parts.word(), parts.word());
            let condition = graphs.condition(usize::from(condition));
            let condition = graphs.conditions.node(condition);
            let matches = schema_condition_matches(condition, Some(value));
            let edit = self.edit;
            // With another answer before the edit, all of the branch counts.
            self.edit = edit.filter(|edit| {
                edit.other_version(value)
                    .is_none_or(|other| matches == schema_condition_matches(condition, Some(other)))
            });
            if matches != Some(false) {
                self.walk(then, value);
            }
            if matches != Some(true) {
                self.walk(otherwise, value);
            }
            self.edit = edit;
        }
    }

    fn walk_object(&mut self, node: &Object<'_>, object: JsonObject<'_>) {
        let graphs = self.graphs;
        if let (&[[start, length, child]], true) = (node.properties, node.only_properties) {
            // Only one named property can contribute a value.
            let name = graphs.text(&[start, length]);
            if let Some(value) = object.get(name) {
                let len = self.enter_name(name);
                self.walk(child, Instance::Value(value));
                self.leave(len);
            }
            return;
        }
        let needs_matched = node.additional != NONE;
        for member in object.members() {
            let (name, value) = (member.key.as_str(), member.value);
            if self.edit.is_some_and(|edit| edit.is_beside(value)) {
                continue;
            }
            let hash = short_hash(name);
            let property = (hash_position(node.hashes, hash)..node.hashes.len())
                .take_while(|at| node.hashes[*at] == hash)
                .map(|at| node.properties[at])
                .find(|[start, length, _]| graphs.text(&[*start, *length]) == name)
                .map(|[_, _, child]| child);
            let mut matched = property.is_some();
            // Skip keys no child can index before building their pointer.
            let children_start = self.pattern_children.len();
            for [pattern, child] in node.patterns {
                let may = *child != NONE;
                if (may || (needs_matched && !matched))
                    && graphs.patterns[usize::from(*pattern)].is_match(name)
                {
                    matched = true;
                    if may {
                        self.pattern_children.push(*child);
                    }
                }
            }
            let property = property.unwrap_or(NONE);
            let additional = if matched { NONE } else { node.additional };
            let children_end = self.pattern_children.len();
            if node.names == NONE
                && property == NONE
                && children_start == children_end
                && additional == NONE
            {
                continue;
            }
            let len = self.enter_name(name);
            self.walk(node.names, Instance::Name(name));
            self.walk(property, Instance::Value(value));
            for index in children_start..children_end {
                let child = self.pattern_children[index];
                self.walk(child, Instance::Value(value));
            }
            self.walk(additional, Instance::Value(value));
            self.leave(len);
            self.pattern_children.truncate(children_start);
        }
    }
}

/// What a node says of an object's members.
struct Object<'g> {
    names: u16,
    additional: u16,
    hashes: &'g [u16],
    properties: &'g [[u16; 3]],
    patterns: &'g [[u16; 2]],
    only_properties: bool,
}

impl<'g> Object<'g> {
    fn read(flags: u16, parts: &mut Parts<'g>) -> Self {
        let mut node = |part| match flags & part {
            0 => NONE,
            _ => parts.word(),
        };
        let (names, additional) = (node(NAMES), node(ADDITIONAL));
        let mut list = |part, width| match flags & part {
            0 => &[][..],
            _ => parts.list(width),
        };
        let properties = list(PROPERTIES, PROPERTY);
        let patterns = list(PATTERNS, 2).as_chunks().0;
        let (hashes, properties) = properties.split_at(properties.len() / PROPERTY);
        Self {
            names,
            additional,
            hashes,
            properties: properties.as_chunks().0,
            patterns,
            only_properties: flags & OBJECT == PROPERTIES,
        }
    }
}
