//! JSON adapter for `McStructureBlock.states` NBT compounds.

use serde::{Deserialize, Deserializer, Serialize, Serializer};
use serde_json::{Map, Number, Value};
use thiserror::Error;

use crate::nbt::{NbtCompound, NbtList, NbtTag, NbtTagType};

#[derive(Debug, Clone, PartialEq, Eq, Error)]
pub enum NbtStateJsonError {
    #[error("{0}")]
    Json(String),
    #[error("block states must be a JSON object")]
    NotObject,
    #[error("null is not a valid NBT block state")]
    Null,
    #[error("invalid JSON number in block state")]
    InvalidNumber,
    #[error("block state lists must contain one NBT type")]
    ListTypeMismatch,
}

pub fn serialize<S>(value: &NbtCompound, serializer: S) -> Result<S::Ok, S::Error>
where
    S: Serializer,
{
    compound_to_json(value).serialize(serializer)
}

pub fn deserialize<'de, D>(deserializer: D) -> Result<NbtCompound, D::Error>
where
    D: Deserializer<'de>,
{
    let value = Value::deserialize(deserializer)?;
    json_to_compound(&value).map_err(serde::de::Error::custom)
}

pub fn compound_to_json(value: &NbtCompound) -> Value {
    let mut object = Map::new();
    for (key, value) in value {
        object.insert(key.clone(), tag_to_json(value));
    }
    Value::Object(object)
}

fn tag_to_json(value: &NbtTag) -> Value {
    match value {
        NbtTag::Byte(value) if *value == 0 || *value == 1 => Value::Bool(*value == 1),
        NbtTag::Byte(value) => Value::Number(Number::from(*value)),
        NbtTag::Short(value) => Value::Number(Number::from(*value)),
        NbtTag::Int(value) => Value::Number(Number::from(*value)),
        NbtTag::Long(value) => Value::Number(Number::from(*value)),
        NbtTag::Float(value) => Number::from_f64(*value as f64)
            .map(Value::Number)
            .unwrap_or(Value::Null),
        NbtTag::Double(value) => Number::from_f64(*value)
            .map(Value::Number)
            .unwrap_or(Value::Null),
        NbtTag::ByteArray(values) => Value::Array(
            values
                .iter()
                .map(|value| Value::Number(Number::from(*value)))
                .collect(),
        ),
        NbtTag::String(value) => Value::String(value.clone()),
        NbtTag::RawString(value) => Value::Array(value.iter().map(|v| Value::from(*v)).collect()),
        NbtTag::List(list) => Value::Array(list.values.iter().map(tag_to_json).collect()),
        NbtTag::Compound(value) => compound_to_json(value),
        NbtTag::IntArray(values) => Value::Array(
            values
                .iter()
                .map(|value| Value::Number(Number::from(*value)))
                .collect(),
        ),
        NbtTag::LongArray(values) => Value::Array(
            values
                .iter()
                .map(|value| Value::Number(Number::from(*value)))
                .collect(),
        ),
    }
}

fn json_to_compound(value: &Value) -> Result<NbtCompound, NbtStateJsonError> {
    let Value::Object(object) = value else {
        return Err(NbtStateJsonError::NotObject);
    };
    object_to_compound(object)
}

pub fn object_to_compound(object: &Map<String, Value>) -> Result<NbtCompound, NbtStateJsonError> {
    object
        .iter()
        .map(|(key, value)| Ok((key.clone(), json_to_tag(value)?)))
        .collect()
}

fn json_to_tag(value: &Value) -> Result<NbtTag, NbtStateJsonError> {
    match value {
        Value::Null => Err(NbtStateJsonError::Null),
        Value::Bool(value) => Ok(NbtTag::Byte(if *value { 1 } else { 0 })),
        Value::Number(value) => {
            if let Some(value) = value.as_i64() {
                if let Ok(value) = i32::try_from(value) {
                    Ok(NbtTag::Int(value))
                } else {
                    Ok(NbtTag::Long(value))
                }
            } else {
                value
                    .as_f64()
                    .map(NbtTag::Double)
                    .ok_or(NbtStateJsonError::InvalidNumber)
            }
        }
        Value::String(value) => Ok(NbtTag::String(value.clone())),
        Value::Array(values) => {
            let tags: Vec<_> = values.iter().map(json_to_tag).collect::<Result<_, _>>()?;
            let element_type = tags
                .first()
                .map(NbtTag::tag_type)
                .unwrap_or(NbtTagType::End);
            if tags.iter().any(|tag| tag.tag_type() != element_type) {
                return Err(NbtStateJsonError::ListTypeMismatch);
            }
            Ok(NbtTag::List(NbtList {
                element_type,
                values: tags,
            }))
        }
        Value::Object(_) => Ok(NbtTag::Compound(json_to_compound(value)?)),
    }
}
