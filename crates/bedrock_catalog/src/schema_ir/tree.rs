//! A schema being edited: chunk nodes, with the parts an edit replaced
//! held as values.

use super::{Builder, Schema, Word};
use serde_json::Value;

/// A node of a chunk, a value, or an object or array whose members are
/// trees. Projection edits a dynamic object as a tree, so members it does
/// not touch stay nodes and are never copied.
#[derive(Debug, Clone)]
pub(crate) enum Tree<'a> {
    Node(Schema<'a>),
    Value(Value),
    /// Members in order, with distinct keys.
    Object(Vec<(String, Tree<'a>)>),
    Array(Vec<Tree<'a>>),
}

impl<'a> Tree<'a> {
    /// An object node's members as trees, one level deep.
    pub(crate) fn members(node: Schema<'a>) -> Option<Vec<(String, Tree<'a>)>> {
        Some(
            node.as_object()?
                .iter()
                .map(|(key, value)| (key.to_owned(), Tree::Node(value)))
                .collect(),
        )
    }

    pub(crate) fn to_value(&self) -> Value {
        match self {
            Self::Node(node) => node.to_value(),
            Self::Value(value) => value.clone(),
            Self::Object(members) => Value::Object(
                members
                    .iter()
                    .map(|(key, value)| (key.clone(), value.to_value()))
                    .collect(),
            ),
            Self::Array(items) => Value::Array(items.iter().map(Self::to_value).collect()),
        }
    }

    /// Structural equality with `value`.
    pub(crate) fn equals(&self, value: &Value) -> bool {
        match self {
            Self::Node(node) => node.equals(value),
            Self::Value(own) => own == value,
            Self::Object(members) => value.as_object().is_some_and(|object| {
                object.len() == members.len()
                    && members.iter().all(|(key, member)| {
                        object.get(key).is_some_and(|value| member.equals(value))
                    })
            }),
            Self::Array(items) => value.as_array().is_some_and(|values| {
                values.len() == items.len()
                    && items
                        .iter()
                        .zip(values)
                        .all(|(item, value)| item.equals(value))
            }),
        }
    }

    /// The tree as plain data: nodes are imported as they are.
    pub(crate) fn encode(&self, builder: &mut Builder) -> Word {
        match self {
            Self::Node(node) => builder.import(*node),
            Self::Value(value) => builder.value(value),
            Self::Object(members) => {
                let members = members
                    .iter()
                    .map(|(key, value)| (builder.key(key), value.encode(builder)))
                    .collect();
                builder.object(members, false)
            }
            Self::Array(items) => {
                let items = items.iter().map(|item| item.encode(builder)).collect();
                builder.array(items)
            }
        }
    }
}

/// Lookup helpers for a tree object's members.
pub(crate) trait Members<'a> {
    fn member(&self, key: &str) -> Option<&Tree<'a>>;
    fn member_mut(&mut self, key: &str) -> Option<&mut Tree<'a>>;
    fn has_member(&self, key: &str) -> bool {
        self.member(key).is_some()
    }
    /// Replace or append member `key`.
    fn set_member(&mut self, key: &str, value: Tree<'a>);
    fn take_member(&mut self, key: &str) -> Option<Tree<'a>>;
    /// Member `key` as an editable object, created empty where missing;
    /// `None` where it is not an object.
    fn take_or_insert_object(&mut self, key: &str) -> Option<&mut Vec<(String, Tree<'a>)>>;
}

impl<'a> Members<'a> for Vec<(String, Tree<'a>)> {
    fn member(&self, key: &str) -> Option<&Tree<'a>> {
        self.iter()
            .find(|(name, _)| name == key)
            .map(|(_, value)| value)
    }

    fn member_mut(&mut self, key: &str) -> Option<&mut Tree<'a>> {
        self.iter_mut()
            .find(|(name, _)| name == key)
            .map(|(_, value)| value)
    }

    fn set_member(&mut self, key: &str, value: Tree<'a>) {
        match self.member_mut(key) {
            Some(slot) => *slot = value,
            None => self.push((key.to_owned(), value)),
        }
    }

    fn take_member(&mut self, key: &str) -> Option<Tree<'a>> {
        let position = self.iter().position(|(name, _)| name == key)?;
        // As `serde_json::Map::remove` under `preserve_order`: the last
        // member takes the removed one's place.
        Some(self.swap_remove(position).1)
    }

    fn take_or_insert_object(&mut self, key: &str) -> Option<&mut Vec<(String, Tree<'a>)>> {
        if !self.has_member(key) {
            self.push((key.to_owned(), Tree::Object(Vec::new())));
        }
        let slot = self.member_mut(key).expect("just ensured");
        let members = match slot {
            Tree::Node(node) => Tree::members(*node)?,
            Tree::Value(Value::Object(map)) => std::mem::take(map)
                .into_iter()
                .map(|(key, value)| (key, Tree::Value(value)))
                .collect(),
            Tree::Value(_) | Tree::Array(_) => return None,
            Tree::Object(_) => Vec::new(),
        };
        if !matches!(slot, Tree::Object(_)) {
            *slot = Tree::Object(members);
        }
        match slot {
            Tree::Object(members) => Some(members),
            _ => unreachable!("converted above"),
        }
    }
}
