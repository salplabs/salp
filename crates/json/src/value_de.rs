//! `serde_json::from_value` for types that name the one kind they read.
//!
//! serde_json compiles every type's code for every kind of value. This reads
//! the same values and compiles only the kind a type asks for.

use serde::de::{
    self, value::StrDeserializer, DeserializeOwned, DeserializeSeed, Error as _, Expected,
    IntoDeserializer, MapAccess, SeqAccess, Unexpected, Visitor,
};
use serde_json::{Error, Value};

/// Read an owned `T`. An array does not read as a struct, and map keys must be
/// strings: `BTreeMap<u32, _>` needs its own key reader.
pub fn from_value<T: DeserializeOwned>(value: Value) -> Result<T, Error> {
    T::deserialize(Input(value))
}

struct Input(Value);

#[inline(never)]
fn mismatch(value: &Value, expected: &dyn Expected) -> Error {
    let found = match value {
        Value::Null => Unexpected::Unit,
        Value::Bool(value) => Unexpected::Bool(*value),
        Value::Number(number) => match (number.as_u64(), number.as_i64()) {
            (Some(value), _) => Unexpected::Unsigned(value),
            (None, Some(value)) => Unexpected::Signed(value),
            (None, None) => Unexpected::Float(number.as_f64().unwrap_or(f64::NAN)),
        },
        Value::String(text) => Unexpected::Str(text),
        Value::Array(_) => Unexpected::Seq,
        Value::Object(_) => Unexpected::Map,
    };
    Error::invalid_type(found, expected)
}

impl<'de> de::Deserializer<'de> for Input {
    type Error = Error;

    fn deserialize_any<V: Visitor<'de>>(self, visitor: V) -> Result<V::Value, Error> {
        match self.0 {
            Value::Null => visitor.visit_unit(),
            Value::Bool(value) => visitor.visit_bool(value),
            Value::Number(number) => match (number.as_u64(), number.as_i64()) {
                (Some(value), _) => visitor.visit_u64(value),
                (None, Some(value)) => visitor.visit_i64(value),
                (None, None) => visitor.visit_f64(number.as_f64().unwrap_or(f64::NAN)),
            },
            Value::String(text) => visitor.visit_string(text),
            Value::Array(_) => self.deserialize_seq(visitor),
            Value::Object(_) => self.deserialize_map(visitor),
        }
    }

    fn deserialize_struct<V: Visitor<'de>>(
        self,
        _name: &'static str,
        _fields: &'static [&'static str],
        visitor: V,
    ) -> Result<V::Value, Error> {
        if self.0.is_array() {
            return Err(Error::custom(crate::ARRAY_FOR_OBJECT));
        }
        self.deserialize_map(visitor)
    }

    fn deserialize_map<V: Visitor<'de>>(self, visitor: V) -> Result<V::Value, Error> {
        let Value::Object(object) = self.0 else {
            return Err(mismatch(&self.0, &visitor));
        };
        let len = object.len();
        let mut members = Members {
            members: object.into_iter(),
            value: None,
        };
        let read = visitor.visit_map(&mut members)?;
        complete(members.members.len(), len, &"fewer elements in map").map(|()| read)
    }

    fn deserialize_seq<V: Visitor<'de>>(self, visitor: V) -> Result<V::Value, Error> {
        let Value::Array(items) = self.0 else {
            return Err(mismatch(&self.0, &visitor));
        };
        let len = items.len();
        let mut items = Elements(items.into_iter());
        let read = visitor.visit_seq(&mut items)?;
        complete(items.0.len(), len, &"fewer elements in array").map(|()| read)
    }

    fn deserialize_string<V: Visitor<'de>>(self, visitor: V) -> Result<V::Value, Error> {
        match self.0 {
            Value::String(text) => visitor.visit_string(text),
            value => Err(mismatch(&value, &visitor)),
        }
    }

    fn deserialize_str<V: Visitor<'de>>(self, visitor: V) -> Result<V::Value, Error> {
        self.deserialize_string(visitor)
    }

    fn deserialize_bool<V: Visitor<'de>>(self, visitor: V) -> Result<V::Value, Error> {
        match self.0 {
            Value::Bool(value) => visitor.visit_bool(value),
            value => Err(mismatch(&value, &visitor)),
        }
    }

    fn deserialize_option<V: Visitor<'de>>(self, visitor: V) -> Result<V::Value, Error> {
        match self.0 {
            Value::Null => visitor.visit_none(),
            _ => visitor.visit_some(self),
        }
    }

    fn deserialize_newtype_struct<V: Visitor<'de>>(
        self,
        _name: &'static str,
        visitor: V,
    ) -> Result<V::Value, Error> {
        visitor.visit_newtype_struct(self)
    }

    fn deserialize_ignored_any<V: Visitor<'de>>(self, visitor: V) -> Result<V::Value, Error> {
        visitor.visit_unit()
    }

    fn deserialize_enum<V: Visitor<'de>>(
        self,
        _name: &'static str,
        _variants: &'static [&'static str],
        visitor: V,
    ) -> Result<V::Value, Error> {
        match self.0 {
            Value::String(name) => visitor.visit_enum(Variant(name, None)),
            Value::Object(object) if object.len() == 1 => {
                let (name, value) = object.into_iter().next().expect("one member");
                visitor.visit_enum(Variant(name, Some(value)))
            }
            Value::Object(_) => Err(Error::invalid_value(
                Unexpected::Map,
                &"map with a single key",
            )),
            value => Err(mismatch(&value, &"string or map")),
        }
    }

    serde::forward_to_deserialize_any! {
        i8 i16 i32 i64 i128 u8 u16 u32 u64 u128 f32 f64 char
        bytes byte_buf unit unit_struct tuple tuple_struct identifier
    }
}

#[inline(never)]
fn complete(left: usize, len: usize, expected: &dyn serde::de::Expected) -> Result<(), Error> {
    if left == 0 {
        return Ok(());
    }
    Err(Error::invalid_length(len, expected))
}

struct Elements(std::vec::IntoIter<Value>);

impl<'de> SeqAccess<'de> for Elements {
    type Error = Error;

    fn next_element_seed<T: DeserializeSeed<'de>>(
        &mut self,
        seed: T,
    ) -> Result<Option<T::Value>, Error> {
        self.0
            .next()
            .map(|item| seed.deserialize(Input(item)))
            .transpose()
    }

    fn size_hint(&self) -> Option<usize> {
        Some(self.0.len())
    }
}

struct Members {
    members: serde_json::map::IntoIter,
    value: Option<Value>,
}

impl<'de> MapAccess<'de> for Members {
    type Error = Error;

    fn next_key_seed<K: DeserializeSeed<'de>>(
        &mut self,
        seed: K,
    ) -> Result<Option<K::Value>, Error> {
        let Some((key, value)) = self.members.next() else {
            return Ok(None);
        };
        self.value = Some(value);
        seed.deserialize(key.into_deserializer()).map(Some)
    }

    fn next_value_seed<T: DeserializeSeed<'de>>(&mut self, seed: T) -> Result<T::Value, Error> {
        seed.deserialize(Input(self.value.take().expect("value follows its key")))
    }
}

struct Variant(String, Option<Value>);

impl<'de> de::EnumAccess<'de> for Variant {
    type Error = Error;
    type Variant = Content;

    fn variant_seed<V: DeserializeSeed<'de>>(self, seed: V) -> Result<(V::Value, Content), Error> {
        let name: StrDeserializer<'_, Error> = self.0.as_str().into_deserializer();
        Ok((seed.deserialize(name)?, Content(self.1)))
    }
}

struct Content(Option<Value>);

impl<'de> de::VariantAccess<'de> for Content {
    type Error = Error;

    fn unit_variant(self) -> Result<(), Error> {
        match self.0 {
            None | Some(Value::Null) => Ok(()),
            Some(value) => Err(mismatch(&value, &"unit")),
        }
    }

    fn newtype_variant_seed<T: DeserializeSeed<'de>>(self, seed: T) -> Result<T::Value, Error> {
        match self.0 {
            Some(value) => seed.deserialize(Input(value)),
            None => Err(Error::invalid_type(
                Unexpected::UnitVariant,
                &"newtype variant",
            )),
        }
    }

    fn tuple_variant<V: Visitor<'de>>(self, _len: usize, visitor: V) -> Result<V::Value, Error> {
        de::Deserializer::deserialize_seq(Input(self.0.unwrap_or_default()), visitor)
    }

    fn struct_variant<V: Visitor<'de>>(
        self,
        _fields: &'static [&'static str],
        visitor: V,
    ) -> Result<V::Value, Error> {
        de::Deserializer::deserialize_map(Input(self.0.unwrap_or_default()), visitor)
    }
}

#[cfg(test)]
mod tests {
    use std::collections::BTreeMap;

    use serde::Deserialize;
    use serde_json::json;

    use super::*;

    #[derive(Debug, Deserialize, PartialEq)]
    struct Pack {
        name: String,
        size: Option<u32>,
        #[serde(default)]
        tags: Vec<String>,
        #[serde(default)]
        kinds: BTreeMap<String, Kind>,
        #[serde(default)]
        at: Option<(i64, f64)>,
    }

    #[derive(Debug, Deserialize, PartialEq)]
    #[serde(rename_all = "lowercase")]
    enum Kind {
        Plain,
        Sized(u8),
        Pair(bool, char),
        Named { id: String },
    }

    #[test]
    fn an_array_does_not_read_as_a_struct() {
        let error = from_value::<Pack>(json!(["Example", 3])).unwrap_err();
        assert_eq!(error.to_string(), crate::ARRAY_FOR_OBJECT);
        let error = from_value::<Vec<Pack>>(json!([["Example", 3]])).unwrap_err();
        assert_eq!(error.to_string(), crate::ARRAY_FOR_OBJECT);
    }

    /// Everything else reads and fails as it does with serde_json.
    #[test]
    fn matches_serde_json() {
        for value in [
            json!({"name": "a", "size": 3, "tags": ["x", "y"], "extra": [1, {"b": null}]}),
            json!({"name": "a", "size": null, "at": [-4, 1]}),
            json!({"name": "a", "kinds": {
                "a": "plain", "b": {"sized": 7}, "c": {"pair": [true, "x"]},
                "d": {"named": {"id": "n"}}, "e": {"plain": null}
            }}),
            json!({"name": 4}),
            json!({"name": "a", "size": -1}),
            json!({"name": "a", "size": 1.5}),
            json!({"name": "a", "tags": "x"}),
            json!({"name": "a", "tags": [true]}),
            json!({"name": "a", "at": [1]}),
            json!({"name": "a", "at": [1, 2, 3]}),
            json!({"name": "a", "kinds": {"a": "other"}}),
            json!({"name": "a", "kinds": {"a": "sized"}}),
            json!({"name": "a", "kinds": {"a": {"sized": 300}}}),
            json!({"name": "a", "kinds": {"a": {"plain": 1}}}),
            json!({"name": "a", "kinds": {"a": {"plain": null, "sized": 1}}}),
            json!({"name": "a", "kinds": {"a": 3}}),
            json!({"size": 3}),
            json!("a"),
            json!(null),
        ] {
            let ours = from_value::<Pack>(value.clone()).map_err(|error| error.to_string());
            let theirs =
                serde_json::from_value::<Pack>(value.clone()).map_err(|error| error.to_string());
            assert_eq!(ours, theirs, "{value}");
        }
    }
}
