//! `serde` over the document arena, without a `serde_json::Value` between.
//!
//! [`JsonNode`] implements `Serialize`, so any serde serializer (compact,
//! pretty, filtering wrappers) writes a parsed document directly; the output
//! matches serializing the equivalent `Value`. It also implements
//! `Deserializer`, so typed configuration and manifests deserialize straight
//! from the arena, borrowing strings from the document.

use std::fmt;

use salp_syntax::Span;
use serde::de::{
    self, DeserializeSeed, Error as _, IntoDeserializer, MapAccess, SeqAccess, Visitor,
};
use serde::ser::{Serialize, SerializeMap, SerializeSeq, Serializer};

use super::view::JsonMember;
use super::{JsonElements, JsonKind, JsonNode};

impl Serialize for JsonNode<'_> {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        match self.kind() {
            JsonKind::Null | JsonKind::Missing => serializer.serialize_unit(),
            JsonKind::True => serializer.serialize_bool(true),
            JsonKind::False => serializer.serialize_bool(false),
            JsonKind::Number => serialize_number(*self, serializer),
            JsonKind::String | JsonKind::Key => serializer.serialize_str(self.decoded_text()),
            JsonKind::Array => {
                let array = self.as_array().expect("array node");
                let mut seq = serializer.serialize_seq(Some(array.len()))?;
                for item in array {
                    seq.serialize_element(&item)?;
                }
                seq.end()
            }
            JsonKind::Object => {
                let object = self.as_object().expect("object node");
                let mut map = serializer.serialize_map(Some(object.len()))?;
                for member in object.entries() {
                    map.serialize_entry(member.key.as_str(), &member.value)?;
                }
                map.end()
            }
        }
    }
}

/// Numbers serialize as `serde_json::Number` would after parsing the
/// literal: integers in range as integers, everything else as `f64`.
fn serialize_number<S: Serializer>(node: JsonNode<'_>, serializer: S) -> Result<S::Ok, S::Error> {
    if node.is_integer_literal() {
        let text = node.number_text().unwrap_or_default();
        // `-0` parses as a float in serde_json.
        if !text.starts_with("-0") {
            if let Some(value) = node.as_u64() {
                return serializer.serialize_u64(value);
            }
            if let Some(value) = node.as_i64() {
                return serializer.serialize_i64(value);
            }
        }
    }
    serializer.serialize_f64(node.as_f64().unwrap_or(f64::NAN))
}

/// A deserialization failure and the span of the value it concerns.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct JsonDeError {
    pub message: String,
    /// The innermost value being deserialized when the failure occurred.
    pub span: Option<Span>,
}

impl fmt::Display for JsonDeError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.message)
    }
}

impl std::error::Error for JsonDeError {}

impl de::Error for JsonDeError {
    fn custom<T: fmt::Display>(message: T) -> Self {
        Self {
            message: message.to_string(),
            span: None,
        }
    }
}

impl JsonDeError {
    fn at(mut self, span: Span) -> Self {
        self.span.get_or_insert(span);
        self
    }
}

/// Why a typed read of JSON text failed.
#[derive(Debug, thiserror::Error)]
pub enum JsonReadError {
    #[error(transparent)]
    Syntax(#[from] crate::JsonParseError),
    #[error("{0}")]
    Data(#[from] JsonDeError),
}

/// Parse strict JSONC and deserialize an owned `T` from it, without an
/// intermediate `serde_json::Value`.
pub fn from_str<T: de::DeserializeOwned>(source: &str) -> Result<T, JsonReadError> {
    let document = super::JsonDocument::parse_strict(source, None)?;
    match document.root() {
        Some(root) => Ok(from_node(root)?),
        None => Err(JsonDeError::custom("empty document").into()),
    }
}

/// Deserialize `T` from a node, borrowing strings from its document.
pub fn from_node<'d, T: de::Deserialize<'d>>(node: JsonNode<'d>) -> Result<T, JsonDeError> {
    T::deserialize(node)
}

impl<'de> de::Deserializer<'de> for JsonNode<'de> {
    type Error = JsonDeError;

    fn deserialize_any<V: Visitor<'de>>(self, visitor: V) -> Result<V::Value, JsonDeError> {
        let span = self.span();
        match self.kind() {
            JsonKind::Null | JsonKind::Missing => visitor.visit_unit(),
            JsonKind::True => visitor.visit_bool(true),
            JsonKind::False => visitor.visit_bool(false),
            JsonKind::Number => {
                let integer = self.is_integer_literal()
                    && !self.number_text().unwrap_or_default().starts_with("-0");
                match (
                    integer.then(|| self.as_u64()).flatten(),
                    integer.then(|| self.as_i64()).flatten(),
                ) {
                    (Some(value), _) => visitor.visit_u64(value),
                    (None, Some(value)) => visitor.visit_i64(value),
                    (None, None) => visitor.visit_f64(self.as_f64().unwrap_or(f64::NAN)),
                }
            }
            JsonKind::String | JsonKind::Key => visitor.visit_borrowed_str(self.decoded_text()),
            JsonKind::Array => visitor.visit_seq(Elements(self.as_array().expect("array").iter())),
            JsonKind::Object => visitor.visit_map(Members {
                members: self.as_object().expect("object").entries(),
                value: None,
            }),
        }
        .map_err(|error| error.at(span))
    }

    fn deserialize_option<V: Visitor<'de>>(self, visitor: V) -> Result<V::Value, JsonDeError> {
        if self.is_null() {
            visitor.visit_none()
        } else {
            visitor.visit_some(self)
        }
    }

    fn deserialize_newtype_struct<V: Visitor<'de>>(
        self,
        _name: &'static str,
        visitor: V,
    ) -> Result<V::Value, JsonDeError> {
        visitor.visit_newtype_struct(self)
    }

    fn deserialize_enum<V: Visitor<'de>>(
        self,
        _name: &'static str,
        _variants: &'static [&'static str],
        visitor: V,
    ) -> Result<V::Value, JsonDeError> {
        let span = self.span();
        if let Some(name) = self.as_str() {
            return visitor
                .visit_enum(name.into_deserializer())
                .map_err(|error: JsonDeError| error.at(span));
        }
        let Some(object) = self.as_object() else {
            return Err(<JsonDeError as de::Error>::invalid_type(
                de::Unexpected::Other("non-enum value"),
                &visitor,
            )
            .at(span));
        };
        let mut members = object.entries();
        let (Some(member), None) = (members.next(), members.next()) else {
            return Err(<JsonDeError as de::Error>::custom(
                "an enum object must have exactly one member",
            )
            .at(span));
        };
        visitor
            .visit_enum(Variant(member))
            .map_err(|error| error.at(span))
    }

    // Name the one kind a type reads, so its code for the others is never
    // compiled. An array does not read as a struct.
    fn deserialize_struct<V: Visitor<'de>>(
        self,
        _name: &'static str,
        _fields: &'static [&'static str],
        visitor: V,
    ) -> Result<V::Value, JsonDeError> {
        if self.kind() == JsonKind::Array {
            return Err(<JsonDeError as de::Error>::custom(crate::ARRAY_FOR_OBJECT).at(self.span()));
        }
        self.deserialize_map(visitor)
    }

    fn deserialize_map<V: Visitor<'de>>(self, visitor: V) -> Result<V::Value, JsonDeError> {
        match self.as_object() {
            Some(object) => visitor
                .visit_map(Members {
                    members: object.entries(),
                    value: None,
                })
                .map_err(|error| error.at(self.span())),
            None => Err(mismatch(self, &visitor)),
        }
    }

    fn deserialize_seq<V: Visitor<'de>>(self, visitor: V) -> Result<V::Value, JsonDeError> {
        match self.as_array() {
            Some(array) => visitor
                .visit_seq(Elements(array.iter()))
                .map_err(|error| error.at(self.span())),
            None => Err(mismatch(self, &visitor)),
        }
    }

    fn deserialize_str<V: Visitor<'de>>(self, visitor: V) -> Result<V::Value, JsonDeError> {
        match self.kind() {
            JsonKind::String | JsonKind::Key => visitor
                .visit_borrowed_str(self.decoded_text())
                .map_err(|error: JsonDeError| error.at(self.span())),
            _ => Err(mismatch(self, &visitor)),
        }
    }

    fn deserialize_string<V: Visitor<'de>>(self, visitor: V) -> Result<V::Value, JsonDeError> {
        self.deserialize_str(visitor)
    }

    fn deserialize_bool<V: Visitor<'de>>(self, visitor: V) -> Result<V::Value, JsonDeError> {
        match self.kind() {
            JsonKind::True => visitor.visit_bool(true),
            JsonKind::False => visitor.visit_bool(false),
            _ => Err(mismatch(self, &visitor)),
        }
    }

    fn deserialize_ignored_any<V: Visitor<'de>>(self, visitor: V) -> Result<V::Value, JsonDeError> {
        visitor.visit_unit()
    }

    serde::forward_to_deserialize_any! {
        i8 i16 i32 i64 i128 u8 u16 u32 u64 u128 f32 f64 char
        bytes byte_buf unit unit_struct tuple tuple_struct identifier
    }
}

/// The error a visitor gives for a kind it does not read.
#[inline(never)]
fn mismatch(node: JsonNode<'_>, expected: &dyn de::Expected) -> JsonDeError {
    let found = match node.kind() {
        JsonKind::Null | JsonKind::Missing => de::Unexpected::Unit,
        JsonKind::True => de::Unexpected::Bool(true),
        JsonKind::False => de::Unexpected::Bool(false),
        JsonKind::Number => {
            let integer = node.is_integer_literal()
                && !node.number_text().unwrap_or_default().starts_with("-0");
            match (node.as_u64(), node.as_i64()) {
                (Some(value), _) if integer => de::Unexpected::Unsigned(value),
                (None, Some(value)) if integer => de::Unexpected::Signed(value),
                _ => de::Unexpected::Float(node.as_f64().unwrap_or(f64::NAN)),
            }
        }
        JsonKind::String | JsonKind::Key => de::Unexpected::Str(node.decoded_text()),
        JsonKind::Array => de::Unexpected::Seq,
        JsonKind::Object => de::Unexpected::Map,
    };
    <JsonDeError as de::Error>::invalid_type(found, expected).at(node.span())
}

struct Elements<'de>(JsonElements<'de>);

impl<'de> SeqAccess<'de> for Elements<'de> {
    type Error = JsonDeError;

    fn next_element_seed<T: DeserializeSeed<'de>>(
        &mut self,
        seed: T,
    ) -> Result<Option<T::Value>, JsonDeError> {
        self.0.next().map(|item| seed.deserialize(item)).transpose()
    }
}

struct Members<'de, I> {
    members: I,
    value: Option<JsonNode<'de>>,
}

impl<'de, I: Iterator<Item = JsonMember<'de>>> MapAccess<'de> for Members<'de, I> {
    type Error = JsonDeError;

    fn next_key_seed<K: DeserializeSeed<'de>>(
        &mut self,
        seed: K,
    ) -> Result<Option<K::Value>, JsonDeError> {
        let Some(member) = self.members.next() else {
            return Ok(None);
        };
        self.value = Some(member.value);
        let key: de::value::BorrowedStrDeserializer<'de, JsonDeError> =
            de::value::BorrowedStrDeserializer::new(member.key.as_str());
        seed.deserialize(key)
            .map(Some)
            .map_err(|error| error.at(member.key.span()))
    }

    fn next_value_seed<V: DeserializeSeed<'de>>(
        &mut self,
        seed: V,
    ) -> Result<V::Value, JsonDeError> {
        seed.deserialize(self.value.take().expect("value follows its key"))
    }
}

struct Variant<'de>(JsonMember<'de>);

impl<'de> de::EnumAccess<'de> for Variant<'de> {
    type Error = JsonDeError;
    type Variant = JsonNode<'de>;

    fn variant_seed<V: DeserializeSeed<'de>>(
        self,
        seed: V,
    ) -> Result<(V::Value, JsonNode<'de>), JsonDeError> {
        let key: de::value::BorrowedStrDeserializer<'de, JsonDeError> =
            de::value::BorrowedStrDeserializer::new(self.0.key.as_str());
        Ok((seed.deserialize(key)?, self.0.value))
    }
}

impl<'de> de::VariantAccess<'de> for JsonNode<'de> {
    type Error = JsonDeError;

    fn unit_variant(self) -> Result<(), JsonDeError> {
        de::Deserialize::deserialize(self)
    }

    fn newtype_variant_seed<T: DeserializeSeed<'de>>(
        self,
        seed: T,
    ) -> Result<T::Value, JsonDeError> {
        seed.deserialize(self)
    }

    fn tuple_variant<V: Visitor<'de>>(
        self,
        _len: usize,
        visitor: V,
    ) -> Result<V::Value, JsonDeError> {
        de::Deserializer::deserialize_seq(self, visitor)
    }

    fn struct_variant<V: Visitor<'de>>(
        self,
        _fields: &'static [&'static str],
        visitor: V,
    ) -> Result<V::Value, JsonDeError> {
        de::Deserializer::deserialize_map(self, visitor)
    }
}
