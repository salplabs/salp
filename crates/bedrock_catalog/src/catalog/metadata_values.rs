//! Allowed values as metadata sinks receive them: read where they are
//! stored, and copied only by the sinks whose results must own them.

use super::*;
use crate::schema_ir::Array;
use std::hash::{Hash, Hasher};

/// A value or description a schema offers: a node of a chunk, or a member
/// (or description) of a project reference set.
#[derive(Debug, Clone, Copy)]
pub(super) enum MetadataValue<'a> {
    Node(Schema<'a>),
    Text(&'a str),
}

impl<'a> MetadataValue<'a> {
    pub(super) fn as_str(self) -> Option<&'a str> {
        match self {
            Self::Node(node) => node.as_str(),
            Self::Text(text) => Some(text),
        }
    }

    pub(super) fn to_value(self) -> Value {
        match self {
            Self::Node(node) => node.to_value(),
            Self::Text(text) => Value::String(text.to_owned()),
        }
    }

    /// The label completion shows: a string as is, anything else as JSON.
    pub(super) fn display(self) -> Cow<'a, str> {
        match self.as_str() {
            Some(text) => Cow::Borrowed(text),
            None => Cow::Owned(schema_completion_value_display(&self.to_value())),
        }
    }

    /// Whether [`Self::display`] is `label`, without formatting strings.
    pub(super) fn displays_as(self, label: &str) -> bool {
        match self.as_str() {
            Some(text) => text == label,
            None => self.display() == label,
        }
    }

    /// A hash equal for equal values, whatever form either side takes.
    pub(super) fn hash(self) -> u64 {
        let mut hasher = salp_syntax::FastHasher::default();
        match self {
            Self::Node(node) => hash_node(node, &mut hasher),
            Self::Text(text) => hash_text(text, &mut hasher),
        }
        hasher.finish()
    }

    /// JSON equality, as `serde_json` compares values.
    #[cfg(test)]
    fn equals(self, other: MetadataValue<'_>) -> bool {
        match (self, other) {
            (Self::Node(left), MetadataValue::Node(right)) => left.same(right),
            (Self::Text(left), MetadataValue::Text(right)) => left == right,
            (Self::Node(node), MetadataValue::Text(text)) => node.as_str() == Some(text),
            (Self::Text(text), MetadataValue::Node(node)) => node.as_str() == Some(text),
        }
    }

    pub(super) fn equals_value(self, value: &Value) -> bool {
        match self {
            Self::Node(node) => node.equals(value),
            Self::Text(text) => value.as_str() == Some(text),
        }
    }
}

fn hash_text(text: &str, hasher: &mut impl Hasher) {
    3u8.hash(hasher);
    text.hash(hasher);
}

/// Equal numbers share a representation, so their `f64`s agree; `-0.0`
/// equals `0.0`.
fn hash_number(value: Option<f64>, hasher: &mut impl Hasher) {
    2u8.hash(hasher);
    let value = value.unwrap_or_default();
    (if value == 0.0 { 0 } else { value.to_bits() }).hash(hasher);
}

/// Objects compare regardless of member order, so only their size hashes.
fn hash_node(node: Schema<'_>, hasher: &mut impl Hasher) {
    match node.kind() {
        Kind::Null => 0u8.hash(hasher),
        Kind::Bool(value) => (1u8, value).hash(hasher),
        Kind::Number(number) => hash_number(number.as_f64(), hasher),
        Kind::String(text) => hash_text(text, hasher),
        Kind::Array(items) => {
            (4u8, items.len()).hash(hasher);
            items.iter().for_each(|item| hash_node(item, hasher));
        }
        Kind::Object(members) => (5u8, members.len()).hash(hasher),
    }
}

const NO_VALUE: u32 = u32::MAX;

/// Deduplicates a sink's values by hash, comparing colliding values where
/// the sink stores them, so no key is copied per value.
#[derive(Debug, Default)]
pub(super) struct ValueIndex {
    /// The latest value per hash.
    heads: salp_syntax::FastMap<u64, u32>,
    /// The value recorded before each one under the same hash.
    next: Vec<u32>,
}

impl ValueIndex {
    /// The stored value under `hash` that `same` accepts.
    pub(super) fn find(&self, hash: u64, mut same: impl FnMut(usize) -> bool) -> Option<usize> {
        let mut at = *self.heads.get(&hash)?;
        while at != NO_VALUE {
            if same(at as usize) {
                return Some(at as usize);
            }
            at = self.next[at as usize];
        }
        None
    }

    /// Record the next value, `index`, under `hash`.
    pub(super) fn insert(&mut self, hash: u64, index: usize) {
        debug_assert_eq!(index, self.next.len());
        let previous = self.heads.insert(hash, index as u32);
        self.next.push(previous.unwrap_or(NO_VALUE));
    }
}

/// The values of an `enum` with their descriptions, read where they are
/// stored.
#[derive(Clone, Copy)]
pub(super) struct EnumValues<'s> {
    pub(super) values: Array<'s>,
    /// A description per value, if the schema has a list of them.
    descriptions: Option<Array<'s>>,
    /// The schema's own description, for values the list leaves out.
    fallback: Option<Schema<'s>>,
}

impl<'s> EnumValues<'s> {
    pub(super) fn of(schema: Schema<'s>) -> Option<Self> {
        let array = |keyword| schema.get(keyword).and_then(Schema::as_array);
        Some(Self {
            values: array("enum")?,
            descriptions: array("markdownEnumDescriptions").or_else(|| array("enumDescriptions")),
            fallback: schema.get("description").filter(|node| node.is_string()),
        })
    }

    /// The description of the value at `index` in authored order.
    pub(super) fn description(self, index: usize) -> Option<Schema<'s>> {
        self.descriptions
            .and_then(|descriptions| descriptions.get(index))
            .filter(|node| node.is_string())
            .or(self.fallback)
    }

    /// The string at `position` in text order, of values with a sorted index.
    #[inline]
    pub(super) fn sorted_text(self, position: usize) -> Option<&'s str> {
        self.values
            .get(self.values.sorted_index(position)?)?
            .as_str()
    }

    /// Whether at least `count` different strings start with `text`, of values
    /// with a sorted index.
    pub(super) fn has_starts(self, text: &str, count: usize) -> bool {
        let mut previous = None;
        (self.values.sorted_start(text)..self.values.len())
            .map_while(|at| self.sorted_text(at).filter(|name| name.starts_with(text)))
            .filter(|name| previous.replace(*name) != Some(*name))
            .nth(count - 1)
            .is_some()
    }

    /// The first description among the equal strings from `position` on.
    pub(super) fn sorted_description(self, position: usize) -> Option<&'s str> {
        let text = self.sorted_text(position)?;
        (position..self.values.len())
            .take_while(|&at| self.sorted_text(at) == Some(text))
            .find_map(|at| self.description(self.values.sorted_index(at)?)?.as_str())
    }

    /// Whether both are the same nodes.
    pub(super) fn same(self, other: Self) -> bool {
        let ids = |values: Self| {
            (
                values.values.node().id(),
                values.descriptions.map(|list| list.node().id()),
                values.fallback.map(Schema::id),
            )
        };
        ids(self) == ids(other)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn equal_values_hash_alike_in_every_form() {
        let nodes = SchemaArc::from_value(&json!([
            "a", 1, 1.0, -0.0, 0, {"x": 1, "y": [true, null]}, {"y": [true, null], "x": 1}, "b"
        ]));
        let items = nodes.get().as_array().unwrap();
        let node = |index| MetadataValue::Node(items.get(index).unwrap());
        assert_eq!(node(0).hash(), MetadataValue::Text("a").hash());
        assert!(node(0).equals(MetadataValue::Text("a")));
        assert!(MetadataValue::Text("a").equals(node(0)));
        assert!(!node(0).equals(node(7)));
        assert!(node(3).equals_value(&json!(0.0)));
        assert_eq!(node(5).hash(), node(6).hash());
        assert!(node(5).equals(node(6)));
        let mut index = ValueIndex::default();
        let stored = [node(0), node(1), node(2), node(3), node(5)];
        for (at, value) in stored.iter().enumerate() {
            assert_eq!(
                index.find(value.hash(), |found| stored[found].equals(*value)),
                None
            );
            index.insert(value.hash(), at);
        }
        for (probe, expected) in [
            (0, Some(0)),
            (1, Some(1)),
            (2, Some(2)),
            (4, None),
            (6, Some(4)),
            (7, None),
        ] {
            let probe = node(probe);
            assert_eq!(
                index.find(probe.hash(), |found| stored[found].equals(probe)),
                expected,
            );
        }
        assert_eq!(MetadataValue::Node(items.get(1).unwrap()).display(), "1");
        assert!(node(5).displays_as(r#"{"x":1,"y":[true,null]}"#));
    }
}
