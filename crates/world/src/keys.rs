//! Bedrock LevelDB chunk-key codec.
//!
//! World records are keyed by a packed coordinate prefix plus a one-byte tag
//! that selects the record type. Overworld keys omit the dimension field;
//! every other dimension stores it as a little-endian i32 between the
//! coordinates and the tag. Sub-chunk records append the sub-chunk Y index.

use serde::Serialize;

/// Record type byte for chunk-related LevelDB keys.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize)]
#[repr(u8)]
pub enum ChunkKeyTag {
    Data3D = 43,
    Version = 44,
    Data2D = 45,
    Data2DLegacy = 46,
    SubChunkPrefix = 47,
    LegacyTerrain = 48,
    BlockEntity = 49,
    Entity = 50,
    PendingTicks = 51,
    BlockExtraData = 52,
    BiomeState = 53,
    FinalizedState = 54,
    BorderBlocks = 56,
    HardCodedSpawnAreas = 57,
    RandomTicks = 58,
    Checksums = 59,
    OldVersion = 118,
}

impl TryFrom<u8> for ChunkKeyTag {
    type Error = ChunkKeyError;

    fn try_from(value: u8) -> Result<Self, Self::Error> {
        match value {
            43 => Ok(Self::Data3D),
            44 => Ok(Self::Version),
            45 => Ok(Self::Data2D),
            46 => Ok(Self::Data2DLegacy),
            47 => Ok(Self::SubChunkPrefix),
            48 => Ok(Self::LegacyTerrain),
            49 => Ok(Self::BlockEntity),
            50 => Ok(Self::Entity),
            51 => Ok(Self::PendingTicks),
            52 => Ok(Self::BlockExtraData),
            53 => Ok(Self::BiomeState),
            54 => Ok(Self::FinalizedState),
            56 => Ok(Self::BorderBlocks),
            57 => Ok(Self::HardCodedSpawnAreas),
            58 => Ok(Self::RandomTicks),
            59 => Ok(Self::Checksums),
            118 => Ok(Self::OldVersion),
            other => Err(ChunkKeyError::UnknownTag { tag: other }),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum ChunkKeyError {
    #[error("chunk key is too short ({length} bytes)")]
    TooShort { length: usize },
    #[error("unknown chunk key tag {tag}")]
    UnknownTag { tag: u8 },
    #[error("sub-chunk index is only valid on `{expected}` keys")]
    SubChunkIndexInvalid { expected: &'static str },
}

/// Dimension identifier stored in non-overworld chunk keys.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum Dimension {
    Overworld,
    Nether,
    TheEnd,
    Custom(i32),
}

impl From<Dimension> for salp_protocol::WorldDimensionWire {
    fn from(dimension: Dimension) -> Self {
        match dimension {
            Dimension::Overworld => Self::Overworld,
            Dimension::Nether => Self::Nether,
            Dimension::TheEnd => Self::TheEnd,
            Dimension::Custom(value) => Self::Custom(value),
        }
    }
}

impl Serialize for Dimension {
    fn serialize<S: serde::Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        salp_protocol::WorldDimensionWire::from(*self).serialize(serializer)
    }
}

impl Dimension {
    pub fn from_raw(raw: i32) -> Self {
        match raw {
            0 => Self::Overworld,
            1 => Self::Nether,
            2 => Self::TheEnd,
            other => Self::Custom(other),
        }
    }

    pub fn raw(self) -> i32 {
        match self {
            Self::Overworld => 0,
            Self::Nether => 1,
            Self::TheEnd => 2,
            Self::Custom(value) => value,
        }
    }

    /// Whether keys in this dimension carry an explicit dimension word.
    pub(crate) fn has_dimension_word(self) -> bool {
        !matches!(self, Self::Overworld)
    }
}

/// A parsed Bedrock LevelDB chunk key.
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct ChunkKey {
    pub x: i32,
    pub z: i32,
    pub dimension: Dimension,
    pub tag: ChunkKeyTag,
    /// Sub-chunk Y index; only present on `SubChunkPrefix` keys.
    pub sub_chunk_index: Option<i8>,
}

impl ChunkKey {
    pub fn build(
        x: i32,
        z: i32,
        dimension: Dimension,
        tag: ChunkKeyTag,
        sub_chunk_index: Option<i8>,
    ) -> Result<Vec<u8>, ChunkKeyError> {
        if sub_chunk_index.is_some() && tag != ChunkKeyTag::SubChunkPrefix {
            return Err(ChunkKeyError::SubChunkIndexInvalid {
                expected: "SubChunkPrefix",
            });
        }
        let mut key = Vec::with_capacity(9 + usize::from(dimension.has_dimension_word()) + 1);
        key.extend_from_slice(&x.to_le_bytes());
        key.extend_from_slice(&z.to_le_bytes());
        if dimension.has_dimension_word() {
            key.extend_from_slice(&dimension.raw().to_le_bytes());
        }
        key.push(tag as u8);
        if let Some(index) = sub_chunk_index {
            key.push(index as u8);
        }
        Ok(key)
    }

    pub fn parse(bytes: &[u8]) -> Result<Self, ChunkKeyError> {
        let too_short = || ChunkKeyError::TooShort {
            length: bytes.len(),
        };
        // Canonical shapes only: [x z tag] 9 bytes, [x z tag index] 10,
        // [x z dim tag] 13, [x z dim tag index] 14. Anything else is either
        // not a chunk key or corrupt beyond interpretation.
        let (has_dimension, has_index, expected) = match bytes.len() {
            9 => (false, false, 9),
            10 => (false, true, 10),
            13 => (true, false, 13),
            14 => (true, true, 14),
            _ => return Err(too_short()),
        };
        debug_assert_eq!(bytes.len(), expected);

        let read_i32 = |offset: usize| -> Result<i32, ChunkKeyError> {
            bytes
                .get(offset..offset + 4)
                .and_then(|slice| slice.try_into().ok())
                .map(i32::from_le_bytes)
                .ok_or_else(too_short)
        };
        let x = read_i32(0)?;
        let z = read_i32(4)?;
        let dimension = if has_dimension {
            Dimension::from_raw(read_i32(8)?)
        } else {
            Dimension::Overworld
        };

        let tag_offset = if has_dimension { 12 } else { 8 };
        let tag_byte = bytes[tag_offset];
        let tag = ChunkKeyTag::try_from(tag_byte)
            .map_err(|_| ChunkKeyError::UnknownTag { tag: tag_byte })?;
        // A trailing byte is only meaningful on sub-chunk keys; on other tags
        // it would have produced a non-canonical length above.
        let sub_chunk_index = if has_index {
            Some(bytes[bytes.len() - 1] as i8)
        } else {
            None
        };
        Ok(Self {
            x,
            z,
            dimension,
            tag,
            sub_chunk_index,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn overworld_sub_chunk_key_round_trips() {
        let key = ChunkKey::build(
            -3,
            17,
            Dimension::Overworld,
            ChunkKeyTag::SubChunkPrefix,
            Some(-1),
        )
        .unwrap();
        assert_eq!(key.len(), 10);
        let parsed = ChunkKey::parse(&key).unwrap();
        assert_eq!(parsed.x, -3);
        assert_eq!(parsed.z, 17);
        assert_eq!(parsed.dimension, Dimension::Overworld);
        assert_eq!(parsed.tag, ChunkKeyTag::SubChunkPrefix);
        assert_eq!(parsed.sub_chunk_index, Some(-1));
    }

    #[test]
    fn nether_data_3d_key_round_trips() {
        let key = ChunkKey::build(5, -6, Dimension::Nether, ChunkKeyTag::Data3D, None).unwrap();
        assert_eq!(key.len(), 13);
        let parsed = ChunkKey::parse(&key).unwrap();
        assert_eq!(parsed.x, 5);
        assert_eq!(parsed.z, -6);
        assert_eq!(parsed.dimension, Dimension::Nether);
        assert_eq!(parsed.tag, ChunkKeyTag::Data3D);
        assert_eq!(parsed.sub_chunk_index, None);
    }

    #[test]
    fn overworld_keys_omit_the_dimension_word() {
        let key = ChunkKey::build(0, 0, Dimension::Overworld, ChunkKeyTag::Version, None).unwrap();
        assert_eq!(key.len(), 9);
        let key_nether =
            ChunkKey::build(0, 0, Dimension::Nether, ChunkKeyTag::Version, None).unwrap();
        assert_eq!(key_nether.len(), 13);
    }

    #[test]
    fn custom_dimensions_keep_their_id() {
        let key = ChunkKey::build(1, 2, Dimension::Custom(777), ChunkKeyTag::Data2D, None).unwrap();
        assert_eq!(
            ChunkKey::parse(&key).unwrap().dimension,
            Dimension::Custom(777)
        );
    }

    #[test]
    fn rejects_unknown_tags() {
        let mut key =
            ChunkKey::build(0, 0, Dimension::Overworld, ChunkKeyTag::Version, None).unwrap();
        *key.last_mut().unwrap() = 99;
        assert!(matches!(
            ChunkKey::parse(&key),
            Err(ChunkKeyError::UnknownTag { tag: 99 })
        ));
    }

    #[test]
    fn rejects_short_input() {
        assert!(matches!(
            ChunkKey::parse(&[1, 2, 3]),
            Err(ChunkKeyError::TooShort { .. })
        ));
    }

    #[test]
    fn rejects_sub_chunk_index_on_plain_keys() {
        assert!(matches!(
            ChunkKey::build(0, 0, Dimension::Overworld, ChunkKeyTag::Data2D, Some(0)),
            Err(ChunkKeyError::SubChunkIndexInvalid { .. })
        ));
    }
}
