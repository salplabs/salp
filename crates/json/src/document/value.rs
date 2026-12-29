//! Escape decoding and `serde_json::Value` materialization.

use serde_json::{Map, Number, Value};

use super::{JsonDocument, JsonKind, JsonNode, NodeId, SHADOWED};

/// The `serde_json` number for a literal: integers in range stay integers;
/// others are correctly rounded `f64`s, as every other reader of the
/// document (views, serialization, JavaScript) sees them.
#[inline]
fn number_value(node: JsonNode<'_>) -> Value {
    if node.is_integer_literal() && !node.number_text().unwrap_or_default().starts_with("-0") {
        if let Some(value) = node.as_u64() {
            return Value::Number(value.into());
        }
        if let Some(value) = node.as_i64() {
            return Value::Number(value.into());
        }
    }
    node.as_f64()
        .and_then(Number::from_f64)
        .map_or(Value::Null, Value::Number)
}

impl JsonDocument {
    /// Materialize a node as an owned `serde_json::Value`. Duplicate keys keep
    /// their first position and last value, like `serde_json` with
    /// `preserve_order`; members without a value are omitted.
    pub fn to_value(&self, id: NodeId) -> Value {
        let node = self.raw(id);
        match node.kind() {
            JsonKind::Null | JsonKind::Missing => Value::Null,
            JsonKind::True => Value::Bool(true),
            JsonKind::False => Value::Bool(false),
            JsonKind::Number => number_value(JsonNode::new(self, id)),
            JsonKind::String | JsonKind::Key => Value::String(self.text_of(node).to_owned()),
            JsonKind::Array => {
                let mut items = Vec::with_capacity(node.count() as usize);
                let mut child = id.0 + 1;
                while child < node.data {
                    items.push(self.to_value(NodeId(child)));
                    child = self.subtree_end(child);
                }
                Value::Array(items)
            }
            JsonKind::Object => {
                let mut map = Map::with_capacity(node.count() as usize);
                let mut key = id.0 + 1;
                while key < node.data {
                    let value = key + 1;
                    let key_node = self.arena.nodes[key as usize];
                    if self.arena.nodes[value as usize].kind() != JsonKind::Missing {
                        let name = self.text_of(key_node);
                        // A shadowed key reserves the position its last
                        // occurrence's value later fills.
                        if key_node.has(SHADOWED) {
                            if !map.contains_key(name) {
                                map.insert(name.to_owned(), Value::Null);
                            }
                        } else {
                            map.insert(name.to_owned(), self.to_value(NodeId(value)));
                        }
                    }
                    key = self.subtree_end(value);
                }
                Value::Object(map)
            }
        }
    }

    /// The whole document as a `serde_json::Value`, if it has a root.
    pub fn root_value(&self) -> Option<Value> {
        self.root().map(|root| self.to_value(root.id()))
    }
}
