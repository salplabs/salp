//! Generic read access shared by documents and `serde_json` values.

use serde_json::Value;

use crate::document::Member;
use crate::{EditedValue, JsonNode, JsonObject};

/// Read access to a JSON value: a parsed [`JsonNode`] or a `serde_json`
/// value. Consumers that serve both (schema traversal, `requires`
/// evaluation) are generic over it, so callers pass their parsed document
/// without first materializing a value.
pub trait JsonRead<'v>: Copy {
    /// Object member by key; `None` for other types.
    fn get(self, key: &str) -> Option<Self>;
    /// Array element by position; `None` for other types.
    fn at(self, index: usize) -> Option<Self>;
    fn as_str(self) -> Option<&'v str>;
    fn as_bool(self) -> Option<bool>;
    fn is_null(self) -> bool;
    fn is_boolean(self) -> bool;
    fn is_number(self) -> bool;
    /// An integer by value, as JSON Schema's `integer` type checks it.
    fn is_integer(self) -> bool;
    fn is_string(self) -> bool;
    fn is_array(self) -> bool;
    fn is_object(self) -> bool;
    /// Member count of an object.
    fn object_len(self) -> Option<usize>;
    /// Member names of an object in document order; empty for other types.
    fn keys(self) -> impl Iterator<Item = &'v str>;
    /// Members of an object as `serde_json` orders them: a duplicated key
    /// once, at its first position, with its last value.
    fn entries(self) -> impl Iterator<Item = (&'v str, Self)>;
    /// Elements of an array; empty for other types.
    fn elements(self) -> impl Iterator<Item = Self>;
    /// JSON equality with a schema literal; numbers compare mathematically.
    fn equals(self, expected: &Value) -> bool;
    /// An owned copy, for the rare results that retain instance data.
    fn to_value(self) -> Value;
}

impl<'v> JsonRead<'v> for &'v Value {
    fn get(self, key: &str) -> Option<Self> {
        self.as_object()?.get(key)
    }
    fn at(self, index: usize) -> Option<Self> {
        self.as_array()?.get(index)
    }
    fn as_str(self) -> Option<&'v str> {
        Value::as_str(self)
    }
    fn as_bool(self) -> Option<bool> {
        Value::as_bool(self)
    }
    fn is_null(self) -> bool {
        Value::is_null(self)
    }
    fn is_boolean(self) -> bool {
        Value::is_boolean(self)
    }
    fn is_number(self) -> bool {
        Value::is_number(self)
    }
    fn is_integer(self) -> bool {
        self.as_number().is_some_and(|number| {
            !number.is_f64() || number.as_f64().is_some_and(|value| value.fract() == 0.0)
        })
    }
    fn is_string(self) -> bool {
        Value::is_string(self)
    }
    fn is_array(self) -> bool {
        Value::is_array(self)
    }
    fn is_object(self) -> bool {
        Value::is_object(self)
    }
    fn object_len(self) -> Option<usize> {
        self.as_object().map(serde_json::Map::len)
    }
    fn keys(self) -> impl Iterator<Item = &'v str> {
        self.as_object()
            .into_iter()
            .flat_map(|object| object.keys().map(String::as_str))
    }
    fn entries(self) -> impl Iterator<Item = (&'v str, Self)> {
        self.as_object()
            .into_iter()
            .flat_map(|object| object.iter().map(|(key, value)| (key.as_str(), value)))
    }
    fn elements(self) -> impl Iterator<Item = Self> {
        self.as_array().into_iter().flatten()
    }
    fn equals(self, expected: &Value) -> bool {
        values_equal(self, expected)
    }
    fn to_value(self) -> Value {
        self.clone()
    }
}

impl<'v> JsonRead<'v> for JsonNode<'v> {
    fn get(self, key: &str) -> Option<Self> {
        JsonNode::get(self, key)
    }
    fn at(self, index: usize) -> Option<Self> {
        JsonNode::at(self, index)
    }
    fn as_str(self) -> Option<&'v str> {
        JsonNode::as_str(self)
    }
    fn as_bool(self) -> Option<bool> {
        JsonNode::as_bool(self)
    }
    fn is_null(self) -> bool {
        JsonNode::is_null(self)
    }
    fn is_boolean(self) -> bool {
        JsonNode::is_boolean(self)
    }
    fn is_number(self) -> bool {
        JsonNode::is_number(self)
    }
    fn is_integer(self) -> bool {
        self.is_integral_number()
    }
    fn is_string(self) -> bool {
        JsonNode::is_string(self)
    }
    fn is_array(self) -> bool {
        JsonNode::is_array(self)
    }
    fn is_object(self) -> bool {
        JsonNode::is_object(self)
    }
    fn object_len(self) -> Option<usize> {
        self.as_object().map(JsonObject::len)
    }
    fn keys(self) -> impl Iterator<Item = &'v str> {
        self.as_object().into_iter().flat_map(JsonObject::keys)
    }
    fn entries(self) -> impl Iterator<Item = (&'v str, Self)> {
        self.as_object()
            .into_iter()
            .flat_map(JsonObject::entries)
            .map(|member| (member.key.as_str(), member.value))
    }
    fn elements(self) -> impl Iterator<Item = Self> {
        self.as_array().into_iter().flatten()
    }
    fn equals(self, expected: &Value) -> bool {
        JsonNode::equals_value(self, expected)
    }
    fn to_value(self) -> Value {
        JsonNode::to_value(self)
    }
}

/// A JSON value that is either a parsed document node or a `serde_json`
/// value, for content that holds one or the other (a loaded document until
/// something writes to it). Reads dispatch to the held form, so read-only
/// consumers never materialize a document.
#[derive(Debug, Clone, Copy)]
pub enum JsonView<'v> {
    Value(&'v Value),
    Node(JsonNode<'v>),
    /// An opened container of an [`EditedValue`]; its untouched members read
    /// as [`JsonView::Node`].
    Edited(&'v EditedValue),
}

/// The edited value's opened containers; references and owned values
/// resolve to their own view.
fn opened<'v>(value: &'v EditedValue) -> JsonView<'v> {
    value.view()
}

macro_rules! dispatch {
    ($self:expr, $view:ident => $body:expr, $edited:ident => $edited_body:expr) => {
        match $self {
            JsonView::Value($view) => $body,
            JsonView::Node($view) => $body,
            JsonView::Edited($edited) => $edited_body,
        }
    };
}

impl<'v> JsonRead<'v> for JsonView<'v> {
    fn get(self, key: &str) -> Option<Self> {
        match self {
            Self::Value(value) => JsonRead::get(value, key).map(Self::Value),
            Self::Node(node) => JsonRead::get(node, key).map(Self::Node),
            Self::Edited(edited) => edited.member(key).map(Member::view),
        }
    }
    fn at(self, index: usize) -> Option<Self> {
        match self {
            Self::Value(value) => JsonRead::at(value, index).map(Self::Value),
            Self::Node(node) => JsonRead::at(node, index).map(Self::Node),
            Self::Edited(EditedValue::Array(elements)) => elements.get(index).map(opened),
            Self::Edited(_) => None,
        }
    }
    fn as_str(self) -> Option<&'v str> {
        dispatch!(self, view => JsonRead::as_str(view), _edited => None)
    }
    fn as_bool(self) -> Option<bool> {
        dispatch!(self, view => JsonRead::as_bool(view), _edited => None)
    }
    fn is_null(self) -> bool {
        dispatch!(self, view => JsonRead::is_null(view), _edited => false)
    }
    fn is_boolean(self) -> bool {
        dispatch!(self, view => JsonRead::is_boolean(view), _edited => false)
    }
    fn is_number(self) -> bool {
        dispatch!(self, view => JsonRead::is_number(view), _edited => false)
    }
    fn is_integer(self) -> bool {
        dispatch!(self, view => JsonRead::is_integer(view), _edited => false)
    }
    fn is_string(self) -> bool {
        dispatch!(self, view => JsonRead::is_string(view), _edited => false)
    }
    fn is_array(self) -> bool {
        dispatch!(self, view => JsonRead::is_array(view), edited => matches!(edited, EditedValue::Array(_)))
    }
    fn is_object(self) -> bool {
        dispatch!(self, view => JsonRead::is_object(view), edited => edited.object_len().is_some())
    }
    fn object_len(self) -> Option<usize> {
        dispatch!(self, view => JsonRead::object_len(view), edited => edited.object_len())
    }
    fn keys(self) -> impl Iterator<Item = &'v str> {
        self.entries().map(|(key, _)| key)
    }
    fn entries(self) -> impl Iterator<Item = (&'v str, Self)> {
        let (values, nodes, edited) = match self {
            Self::Value(value) => (Some(JsonRead::entries(value)), None, None),
            Self::Node(node) => (None, Some(JsonRead::entries(node)), None),
            Self::Edited(edited) => (None, None, edited.members()),
        };
        let values = values
            .into_iter()
            .flatten()
            .map(|(key, value)| (key, Self::Value(value)));
        let nodes = nodes
            .into_iter()
            .flatten()
            .map(|(key, node)| (key, Self::Node(node)));
        let edited = edited
            .into_iter()
            .flatten()
            .map(|(key, member)| (key, member.view()));
        values.chain(nodes).chain(edited)
    }
    fn elements(self) -> impl Iterator<Item = Self> {
        let (values, nodes, edited) = match self {
            Self::Value(value) => (Some(JsonRead::elements(value)), None, None),
            Self::Node(node) => (None, Some(JsonRead::elements(node)), None),
            Self::Edited(EditedValue::Array(elements)) => (None, None, Some(elements.iter())),
            Self::Edited(_) => (None, None, None),
        };
        let values = values.into_iter().flatten().map(Self::Value);
        let nodes = nodes.into_iter().flatten().map(Self::Node);
        values
            .chain(nodes)
            .chain(edited.into_iter().flatten().map(opened))
    }
    fn equals(self, expected: &Value) -> bool {
        match (self, expected) {
            (Self::Value(view), _) => JsonRead::equals(view, expected),
            (Self::Node(view), _) => JsonRead::equals(view, expected),
            (Self::Edited(edited), Value::Object(expected)) if edited.object_len().is_some() => {
                edited.object_len() == Some(expected.len())
                    && edited.members().into_iter().flatten().all(|(key, member)| {
                        expected
                            .get(key)
                            .is_some_and(|expected| member.view().equals(expected))
                    })
            }
            (Self::Edited(EditedValue::Array(elements)), Value::Array(expected)) => {
                elements.len() == expected.len()
                    && elements
                        .iter()
                        .zip(expected)
                        .all(|(value, expected)| opened(value).equals(expected))
            }
            (Self::Edited(_), _) => false,
        }
    }
    fn to_value(self) -> Value {
        dispatch!(self, view => JsonRead::to_value(view), edited => edited.to_value())
    }
}

impl serde::Serialize for JsonView<'_> {
    fn serialize<S: serde::Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        use serde::ser::{SerializeMap, SerializeSeq};
        match self {
            Self::Value(view) => view.serialize(serializer),
            Self::Node(view) => view.serialize(serializer),
            Self::Edited(edited) if edited.object_len().is_some() => {
                let mut map = serializer.serialize_map(edited.object_len())?;
                for (key, member) in edited.members().into_iter().flatten() {
                    map.serialize_entry(key, &member.view())?;
                }
                map.end()
            }
            Self::Edited(EditedValue::Array(elements)) => {
                let mut seq = serializer.serialize_seq(Some(elements.len()))?;
                for value in elements {
                    seq.serialize_element(&opened(value))?;
                }
                seq.end()
            }
            Self::Edited(value) => value.view().serialize(serializer),
        }
    }
}

/// Only serde_json's integer range reaches here. Require a round trip,
/// excluding 2^64 because a saturating cast would produce u64::MAX.
pub(crate) fn integer_matches_float(integer: i128, float: f64) -> bool {
    if integer < 0 {
        let n = integer as i64;
        n as f64 == float && float as i64 == n
    } else {
        let n = integer as u64;
        n as f64 == float && n != u64::MAX && float as u64 == n
    }
}

/// JSON Schema equality, as [`JsonNode`] reads it: numbers compare by value
/// (`1.0` equals `1`), where `serde_json` compares their representation.
fn values_equal(left: &Value, right: &Value) -> bool {
    match (left, right) {
        (Value::Number(left), Value::Number(right)) => match (left.as_i128(), right.as_i128()) {
            (Some(a), Some(b)) => a == b,
            (Some(a), None) => right.as_f64().is_some_and(|b| integer_matches_float(a, b)),
            (None, Some(b)) => left.as_f64().is_some_and(|a| integer_matches_float(b, a)),
            (None, None) => left == right,
        },
        (Value::Array(left), Value::Array(right)) => {
            left.len() == right.len()
                && left
                    .iter()
                    .zip(right)
                    .all(|(left, right)| values_equal(left, right))
        }
        (Value::Object(left), Value::Object(right)) => {
            left.len() == right.len()
                && left.iter().all(|(key, left)| {
                    right
                        .get(key)
                        .is_some_and(|right| values_equal(left, right))
                })
        }
        _ => left == right,
    }
}

#[cfg(test)]
mod equality_tests {
    use super::JsonRead;
    use serde_json::json;

    #[test]
    fn negative_zero_matches_an_integer_zero() {
        let doc = crate::JsonDocument::parse("-0");
        assert!(doc.root().unwrap().equals_value(&json!(0)));
    }

    #[test]
    fn mixed_numeric_equality_preserves_exact_integers() {
        for (integer, float, equal) in [
            ("9007199254740993", "9007199254740992.0", false),
            ("-9007199254740993", "-9007199254740992.0", false),
            ("18446744073709551615", "18446744073709551616.0", false),
            ("9007199254740992", "9007199254740992.0", true),
            ("-1", "-1.25", false),
        ] {
            let a = crate::JsonDocument::parse(integer);
            let b = crate::JsonDocument::parse(float);
            let (a, b) = (a.root().unwrap(), b.root().unwrap());
            for (left, right) in [(a, b), (b, a)] {
                assert_eq!(left.json_eq(right), equal, "{integer}, {float}");
                assert_eq!(
                    left.equals_value(&right.to_value()),
                    equal,
                    "{integer}, {float}"
                );
                assert_eq!(
                    JsonRead::equals(&left.to_value(), &right.to_value()),
                    equal,
                    "{integer}, {float}"
                );
            }
        }
    }

    #[test]
    fn equivalent_large_decimal_spellings_match_the_exact_integer() {
        let exact = crate::JsonDocument::parse("9007199254740993");
        let rounded = crate::JsonDocument::parse("9007199254740992");
        for spelling in [
            "9007199254740993.0",
            "9.007199254740993e15",
            "90071992547409930e-1",
        ] {
            let decimal = crate::JsonDocument::parse(spelling);
            let number = decimal.root().unwrap();
            assert!(!number.json_eq(rounded.root().unwrap()), "{spelling}");
            assert!(number.json_eq(exact.root().unwrap()), "{spelling}");
            assert!(
                number.equals_value(&json!(9007199254740993_u64)),
                "{spelling}"
            );
        }
    }

    #[test]
    fn decimal_integer_does_not_equal_a_rounded_float_constant() {
        let doc = crate::JsonDocument::parse("9007199254740993.0");
        assert!(!doc.root().unwrap().equals_value(&json!(9007199254740992.0)));
    }

    #[test]
    fn decimal_scale_is_exact_even_for_exponents_that_underflow() {
        let a = crate::JsonDocument::parse("1e-9223372036854775808");
        let b = crate::JsonDocument::parse("10e-9223372036854775809");
        let c = crate::JsonDocument::parse("1e-9223372036854775809");
        let a = a.root().unwrap();
        assert!(a.json_eq(b.root().unwrap()));
        assert!(!a.json_eq(c.root().unwrap()));
    }

    #[test]
    fn large_numbers_match_their_materialized_values() {
        for source in ["1e23", "100000000000000000000000", "-9223372036854775809"] {
            let doc = crate::JsonDocument::parse(source);
            let node = doc.root().unwrap();
            assert!(node.equals_value(&node.to_value()), "{source}");
        }
    }

    #[test]
    fn scaling_precedes_integer_conversion() {
        let a = crate::JsonDocument::parse("18446744073709551615");
        let b = crate::JsonDocument::parse("184467440737095516150000000000000000000e-19");
        assert!(a.root().unwrap().json_eq(b.root().unwrap()));
    }

    #[test]
    fn exact_fractions_do_not_match_integral_float_constants() {
        for (text, constant) in [
            ("9007199254740992.5", 9007199254740992.0),
            ("-90071992547409925e-1", -9007199254740992.0),
            ("1.000000000000000001", 1.0),
            ("1e-400", -0.0),
        ] {
            let doc = crate::JsonDocument::parse(text);
            let number = doc.root().unwrap();
            assert_eq!(number.as_f64(), Some(constant), "{text}");
            assert!(!number.equals_value(&json!(constant)), "{text}");
        }
        let doc = crate::JsonDocument::parse("1.250");
        assert!(doc.root().unwrap().equals_value(&json!(1.25)));
    }

    #[test]
    fn rounding_cannot_turn_a_fraction_into_an_integer() {
        for (whole, fraction) in [
            ("9007199254740992", "9007199254740992.5"),
            ("1", "1.000000000000000001"),
            ("0", "1e-400"),
        ] {
            let a = crate::JsonDocument::parse(whole);
            let b = crate::JsonDocument::parse(fraction);
            let (a, b) = (a.root().unwrap(), b.root().unwrap());
            assert!(!a.json_eq(b), "{fraction}");
            assert!(!b.equals_value(&a.to_value()), "{fraction}");
            assert!(!b.is_integer(), "{fraction}");
        }
    }

    #[test]
    fn schema_integer_matches_integral_floats() {
        for (source, integer) in [
            ("1.0", true),
            ("1e2", true),
            ("-0.0", true),
            ("1.5", false),
            ("null", false),
        ] {
            let doc = crate::JsonDocument::parse(source);
            let node = doc.root().unwrap();
            assert_eq!(node.is_integer(), integer, "{source}");
            assert_eq!(JsonRead::is_integer(&node.to_value()), integer, "{source}");
        }
    }

    #[test]
    fn values_and_nodes_compare_numbers_alike() {
        let document = crate::JsonDocument::parse(r#"{"a": [1.0, 2], "b": 3}"#);
        let node = document.root().unwrap();
        let value = node.to_value();
        for expected in [
            json!({"a": [1, 2.0], "b": 3}),
            json!({"a": [1, 2], "b": 3.0}),
        ] {
            assert!(node.equals(&expected), "{expected}");
            assert!(JsonRead::equals(&value, &expected), "{expected}");
        }
        assert!(!JsonRead::equals(&value, &json!({"a": [1, 2], "b": 4})));
        assert!(!JsonRead::equals(&json!(1), &json!("1")));
    }
}
