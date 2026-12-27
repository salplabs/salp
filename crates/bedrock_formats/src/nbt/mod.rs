//! Little-endian Bedrock NBT reader and writer.
//!
//! Bedrock's NBT encoding is deliberately kept here instead of using a
//! Java-oriented NBT crate: Bedrock uses little-endian numeric payloads.
//! Structure compression is handled by the `.mcstructure` document layer;
//! this reader and writer operate on uncompressed NBT.
//!
//! Reading builds an [`NbtDocument`]: flat nodes over the input bytes, read
//! through Copy views. The owned [`NbtTag`] tree is the editing model, a
//! lossless home for tags Salp does not understand yet; build it from a
//! document only where something is edited or retained.

use indexmap::IndexMap;
use serde::{Deserialize, Serialize};
use thiserror::Error;

mod document;
#[cfg(test)]
mod document_tests;
#[cfg(test)]
mod legacy;
mod level_dat;

pub use document::{NbtDocument, NbtMembers, NbtNode, NbtNumbers, NbtSequence};
pub use level_dat::{read_level_dat, write_level_dat};

/// Two full structure layers plus 16 MiB for headers, palette and entity data.
pub const MAX_NBT_BYTES: usize =
    2 * crate::structure::MAX_STRUCTURE_BLOCKS * size_of::<i32>() + 16 * 1024 * 1024;
pub const MAX_NBT_DEPTH: usize = 128;
pub const MAX_NBT_ITEMS: usize = 16 * 1024 * 1024;

pub type NbtCompound = IndexMap<String, NbtTag>;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[repr(u8)]
pub enum NbtTagType {
    End = 0,
    Byte = 1,
    Short = 2,
    Int = 3,
    Long = 4,
    Float = 5,
    Double = 6,
    ByteArray = 7,
    String = 8,
    List = 9,
    Compound = 10,
    IntArray = 11,
    LongArray = 12,
}

impl TryFrom<u8> for NbtTagType {
    type Error = NbtError;

    fn try_from(value: u8) -> Result<Self, Self::Error> {
        match value {
            0 => Ok(Self::End),
            1 => Ok(Self::Byte),
            2 => Ok(Self::Short),
            3 => Ok(Self::Int),
            4 => Ok(Self::Long),
            5 => Ok(Self::Float),
            6 => Ok(Self::Double),
            7 => Ok(Self::ByteArray),
            8 => Ok(Self::String),
            9 => Ok(Self::List),
            10 => Ok(Self::Compound),
            11 => Ok(Self::IntArray),
            12 => Ok(Self::LongArray),
            other => Err(NbtError::UnknownTag(other)),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct NbtList {
    pub element_type: NbtTagType,
    pub values: Vec<NbtTag>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub enum NbtTag {
    Byte(i8),
    Short(i16),
    Int(i32),
    Long(i64),
    Float(f32),
    Double(f64),
    ByteArray(Vec<i8>),
    String(String),
    /// Bedrock actor StorageKey strings contain arbitrary bytes.
    RawString(Vec<u8>),
    List(NbtList),
    Compound(NbtCompound),
    IntArray(Vec<i32>),
    LongArray(Vec<i64>),
}

impl NbtTag {
    pub const fn tag_type(&self) -> NbtTagType {
        match self {
            Self::Byte(_) => NbtTagType::Byte,
            Self::Short(_) => NbtTagType::Short,
            Self::Int(_) => NbtTagType::Int,
            Self::Long(_) => NbtTagType::Long,
            Self::Float(_) => NbtTagType::Float,
            Self::Double(_) => NbtTagType::Double,
            Self::ByteArray(_) => NbtTagType::ByteArray,
            Self::String(_) | Self::RawString(_) => NbtTagType::String,
            Self::List(_) => NbtTagType::List,
            Self::Compound(_) => NbtTagType::Compound,
            Self::IntArray(_) => NbtTagType::IntArray,
            Self::LongArray(_) => NbtTagType::LongArray,
        }
    }

    pub fn as_compound(&self) -> Option<&NbtCompound> {
        match self {
            Self::Compound(value) => Some(value),
            _ => None,
        }
    }

    pub fn as_compound_mut(&mut self) -> Option<&mut NbtCompound> {
        match self {
            Self::Compound(value) => Some(value),
            _ => None,
        }
    }

    pub fn as_list(&self) -> Option<&NbtList> {
        match self {
            Self::List(value) => Some(value),
            _ => None,
        }
    }

    pub fn as_str(&self) -> Option<&str> {
        match self {
            Self::String(value) => Some(value),
            _ => None,
        }
    }

    /// Coerce numeric NBT tags to `i32`, matching Bedrock tooling conventions.
    pub fn as_i32_coerced(&self) -> Option<i32> {
        match self {
            Self::Byte(value) => Some(i32::from(*value)),
            Self::Short(value) => Some(i32::from(*value)),
            Self::Int(value) => Some(*value),
            Self::Long(value) => i32::try_from(*value).ok(),
            _ => None,
        }
    }

    pub fn as_string_coerced(&self) -> Option<&str> {
        self.as_str()
    }

    /// Coerce numeric NBT tags to `f32` for entity pose and rotation lists.
    pub fn as_f32_coerced(&self) -> Option<f32> {
        match self {
            Self::Byte(value) => Some(f32::from(*value)),
            Self::Short(value) => Some(f32::from(*value)),
            Self::Int(value) => Some(*value as f32),
            Self::Long(value) => Some(*value as f32),
            Self::Float(value) => Some(*value),
            Self::Double(value) => Some(*value as f32),
            _ => None,
        }
    }

    pub fn as_list_mut(&mut self) -> Option<&mut NbtList> {
        match self {
            Self::List(value) => Some(value),
            _ => None,
        }
    }
}

#[derive(Debug, Error)]
pub enum NbtError {
    #[error("NBT input is empty")]
    Empty,
    #[error("unknown NBT tag type {0}")]
    UnknownTag(u8),
    #[error("NBT input ended while reading {0}")]
    UnexpectedEof(&'static str),
    #[error("NBT string is not valid UTF-8")]
    InvalidUtf8,
    #[error("NBT list contains values of type {actual_type:?}, expected {expected_type:?}")]
    ListTypeMismatch {
        actual_type: NbtTagType,
        expected_type: NbtTagType,
    },
    #[error("NBT collection is too large: {0} values")]
    CollectionTooLarge(usize),
    #[error("NBT nesting exceeds the maximum depth of {MAX_NBT_DEPTH}")]
    DepthExceeded,
    #[error("NBT root tag must be a compound, found {0:?}")]
    RootNotCompound(NbtTagType),
    #[error("NBT contains a list with the End type and values")]
    EndListNotEmpty,
    #[error("NBT integer is negative where a length was expected: {0}")]
    NegativeLength(i32),
    #[error("NBT value is too large to encode")]
    EncodeTooLarge,
}

pub fn read_nbt(bytes: &[u8]) -> Result<NbtCompound, NbtError> {
    let document = NbtDocument::parse(bytes)?;
    Ok(document
        .root()
        .to_compound()
        .expect("NBT roots are compounds"))
}

/// Read at most `count` consecutive NBT compounds from the front of `bytes`,
/// returning them with the total bytes consumed.
pub fn read_nbt_sequence(
    bytes: &[u8],
    count: usize,
) -> Result<(Vec<NbtCompound>, usize), NbtError> {
    let (document, consumed) = NbtDocument::parse_sequence(bytes, count)?;
    let compounds = document
        .roots()
        .map(|root| root.to_compound().expect("NBT roots are compounds"))
        .collect();
    Ok((compounds, consumed))
}

struct Writer {
    bytes: Vec<u8>,
    items: usize,
}

impl Writer {
    fn new() -> Self {
        Self {
            bytes: Vec::with_capacity(1024),
            items: 0,
        }
    }
    fn count(&mut self) -> Result<(), NbtError> {
        self.items = self.items.checked_add(1).ok_or(NbtError::EncodeTooLarge)?;
        if self.items > MAX_NBT_ITEMS {
            return Err(NbtError::CollectionTooLarge(self.items));
        }
        Ok(())
    }
    fn ensure(&self, additional: usize) -> Result<(), NbtError> {
        let length = self
            .bytes
            .len()
            .checked_add(additional)
            .ok_or(NbtError::EncodeTooLarge)?;
        if length > MAX_NBT_BYTES {
            return Err(NbtError::EncodeTooLarge);
        }
        Ok(())
    }
    fn push(&mut self, value: u8) -> Result<(), NbtError> {
        self.ensure(1)?;
        self.bytes.push(value);
        Ok(())
    }
    fn extend(&mut self, values: &[u8]) -> Result<(), NbtError> {
        self.ensure(values.len())?;
        self.bytes.extend_from_slice(values);
        Ok(())
    }
    fn string(&mut self, value: &str) -> Result<(), NbtError> {
        let length = u16::try_from(value.len()).map_err(|_| NbtError::EncodeTooLarge)?;
        self.extend(&length.to_le_bytes())?;
        self.extend(value.as_bytes())?;
        Ok(())
    }
    fn collection_length(&self, length: usize) -> Result<i32, NbtError> {
        if length > MAX_NBT_ITEMS {
            return Err(NbtError::CollectionTooLarge(length));
        }
        i32::try_from(length).map_err(|_| NbtError::EncodeTooLarge)
    }
    fn i16(&mut self, value: i16) -> Result<(), NbtError> {
        self.extend(&value.to_le_bytes())
    }
    fn i32(&mut self, value: i32) -> Result<(), NbtError> {
        self.extend(&value.to_le_bytes())
    }
    fn i64(&mut self, value: i64) -> Result<(), NbtError> {
        self.extend(&value.to_le_bytes())
    }
    fn compound(&mut self, values: &NbtCompound, depth: usize) -> Result<(), NbtError> {
        for (name, value) in values {
            self.push(value.tag_type() as u8)?;
            self.string(name)?;
            self.value(value, depth + 1)?;
        }
        self.push(NbtTagType::End as u8)
    }

    fn value(&mut self, value: &NbtTag, depth: usize) -> Result<(), NbtError> {
        self.count()?;
        // The reader counts open containers, including the root. A scalar
        // inside the last permitted container does not open another one.
        if depth >= MAX_NBT_DEPTH && matches!(value, NbtTag::List(_) | NbtTag::Compound(_)) {
            return Err(NbtError::DepthExceeded);
        }
        match value {
            NbtTag::Byte(value) => self.push(*value as u8)?,
            NbtTag::Short(value) => self.i16(*value)?,
            NbtTag::Int(value) => self.i32(*value)?,
            NbtTag::Long(value) => self.i64(*value)?,
            NbtTag::Float(value) => self.extend(&value.to_le_bytes())?,
            NbtTag::Double(value) => self.extend(&value.to_le_bytes())?,
            NbtTag::ByteArray(values) => {
                self.i32(self.collection_length(values.len())?)?;
                self.ensure(values.len())?;
                for value in values {
                    self.bytes.push(*value as u8);
                }
            }
            NbtTag::String(value) => self.string(value)?,
            NbtTag::RawString(value) => {
                let length = u16::try_from(value.len()).map_err(|_| NbtError::EncodeTooLarge)?;
                self.extend(&length.to_le_bytes())?;
                self.extend(value)?;
            }
            NbtTag::List(list) => {
                if list.element_type == NbtTagType::End && !list.values.is_empty() {
                    return Err(NbtError::EndListNotEmpty);
                }
                for value in &list.values {
                    if value.tag_type() != list.element_type {
                        return Err(NbtError::ListTypeMismatch {
                            actual_type: value.tag_type(),
                            expected_type: list.element_type,
                        });
                    }
                }
                self.push(list.element_type as u8)?;
                self.i32(i32::try_from(list.values.len()).map_err(|_| NbtError::EncodeTooLarge)?)?;
                for value in &list.values {
                    self.value(value, depth + 1)?;
                }
            }
            NbtTag::Compound(values) => self.compound(values, depth)?,
            NbtTag::IntArray(values) => {
                self.i32(self.collection_length(values.len())?)?;
                self.ensure(values.len() * 4)?;
                for value in values {
                    self.bytes.extend_from_slice(&value.to_le_bytes());
                }
            }
            NbtTag::LongArray(values) => {
                self.i32(self.collection_length(values.len())?)?;
                self.ensure(values.len() * 8)?;
                for value in values {
                    self.bytes.extend_from_slice(&value.to_le_bytes());
                }
            }
        }
        Ok(())
    }
}

pub fn write_nbt(root: &NbtCompound) -> Result<Vec<u8>, NbtError> {
    let mut writer = Writer::new();
    writer.push(NbtTagType::Compound as u8)?;
    writer.string("")?;
    // The root counts as one value at depth zero, as a nested compound would.
    writer.count()?;
    writer.compound(root, 0)?;
    if writer.bytes.len() > MAX_NBT_BYTES {
        return Err(NbtError::EncodeTooLarge);
    }
    Ok(writer.bytes)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn round_trips_all_tag_types_and_nested_unknown_data() {
        let mut root = IndexMap::new();
        root.insert("byte".into(), NbtTag::Byte(-1));
        root.insert("short".into(), NbtTag::Short(-2));
        root.insert("int".into(), NbtTag::Int(-3));
        root.insert("long".into(), NbtTag::Long(-4));
        root.insert("float".into(), NbtTag::Float(1.5));
        root.insert("double".into(), NbtTag::Double(-2.5));
        root.insert("bytes".into(), NbtTag::ByteArray(vec![-1, 0, 1]));
        root.insert("string".into(), NbtTag::String("opaque".into()));
        root.insert("ints".into(), NbtTag::IntArray(vec![1, 2, 3]));
        root.insert("longs".into(), NbtTag::LongArray(vec![4, 5, 6]));
        root.insert(
            "list".into(),
            NbtTag::List(NbtList {
                element_type: NbtTagType::String,
                values: vec![NbtTag::String("one".into()), NbtTag::String("two".into())],
            }),
        );
        root.insert(
            "nested".into(),
            NbtTag::Compound(IndexMap::from([("unknown".into(), NbtTag::Byte(7))])),
        );
        let bytes = write_nbt(&root).unwrap();
        assert_eq!(read_nbt(&bytes).unwrap(), root);
    }

    #[test]
    fn writer_observes_reader_container_depth_including_the_root() {
        let nested = |mut leaf| {
            for _ in 1..MAX_NBT_DEPTH {
                leaf = NbtTag::Compound(IndexMap::from([("child".into(), leaf)]));
            }
            IndexMap::from([("root".into(), leaf)])
        };
        let valid = nested(NbtTag::Int(1));
        assert_eq!(read_nbt(&write_nbt(&valid).unwrap()).unwrap(), valid);
        for extra in [
            NbtTag::Compound(IndexMap::new()),
            NbtTag::List(NbtList {
                element_type: NbtTagType::Int,
                values: Vec::new(),
            }),
        ] {
            let encoded = write_nbt(&nested(extra));
            if let Ok(bytes) = &encoded {
                assert!(matches!(read_nbt(bytes), Err(NbtError::DepthExceeded)));
            }
            assert!(matches!(encoded, Err(NbtError::DepthExceeded)));
        }
    }

    #[test]
    fn accepts_valid_unsigned_short_string_lengths() {
        let mut root = IndexMap::new();
        root.insert("large".into(), NbtTag::String("x".repeat(40_000)));
        let bytes = write_nbt(&root).unwrap();
        assert_eq!(read_nbt(&bytes).unwrap(), root);
    }
}
