//! Decoding of Bedrock sub-chunk block storage.
//!
//! Sub-chunk records (LevelDB tag 47) begin with a format version byte and
//! contain one or more bit-packed block storages, each followed by an NBT
//! block palette. The voxel order inside a storage is XZY, which differs from
//! the ZYX layout used by `.mcstructure` files.

use serde::{Deserialize, Serialize};

use salp_bedrock_formats::nbt::NbtCompound;
use salp_bedrock_formats::nbt::NbtSequence;

/// Blocks along one axis of a sub-chunk cube.
pub use salp_protocol::WORLD_CHUNK_AXIS as SUBCHUNK_AXIS;
/// Total block spaces in a sub-chunk (`16 × 16 × 16`).
pub const SUBCHUNK_VOLUME: usize = SUBCHUNK_AXIS * SUBCHUNK_AXIS * SUBCHUNK_AXIS;

/// Bit-permitted palette widths for persistent (disk) storage. Runtime
/// encodings also allow 16 bits but never reach the world database.
const PERMITTED_BITS_PER_BLOCK: [u32; 7] = [1, 2, 3, 4, 5, 6, 8];

#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum SubChunkError {
    #[error("sub-chunk payload is empty")]
    Empty,
    #[error("unknown sub-chunk format version {version}")]
    UnknownVersion { version: u8 },
    #[error("sub-chunk layer count {count} exceeds the supported maximum")]
    TooManyLayers { count: u8 },
    #[error("unsupported palette width {bits} bits per block")]
    UnsupportedBitWidth { bits: u32 },
    #[error("block storage is truncated: needed {needed} more bytes")]
    TruncatedStorage { needed: usize },
    #[error("palette declares {count} entries which is not a valid length")]
    InvalidPaletteLength { count: i32 },
    #[error("palette index {index} is outside the decoded palette")]
    PaletteIndexOutOfRange { index: u32 },
    #[error("palette entry could not be read as NBT: {message}")]
    InvalidPaletteEntry { message: String },
    #[error("legacy version-1 records cannot carry {count} layers")]
    LegacyLayerCountMismatch { count: usize },
    #[error("a record cannot carry {count} layers")]
    LayerCountOutOfRange { count: usize },
    #[error("storage holds {length} voxels instead of {SUBCHUNK_VOLUME}")]
    StorageLengthMismatch { length: usize },
    #[error("palette holds {count} entries but persistent storage supports at most 256")]
    PaletteTooLarge { count: usize },
}

/// One decoded block storage layer with its NBT palette entries.
///
/// `indices` are palette indexes in the raw XZY voxel order used by Bedrock
/// block storage; use [`BlockLayer::get_xyz`] or [`BlockLayer::indices_zyx`]
/// for `.mcstructure`-style access.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct BlockLayer {
    pub indices: Vec<u16>,
    /// Raw NBT compound for each palette entry, preserving unknown tags.
    pub palette: Vec<NbtCompound>,
}

impl BlockLayer {
    /// Palette index at coordinates within this sub-chunk cube.
    pub fn get_xyz(&self, x: usize, y: usize, z: usize) -> Result<u16, SubChunkError> {
        let index = self
            .indices
            .get(x * 256 + z * 16 + y)
            .copied()
            .ok_or(SubChunkError::PaletteIndexOutOfRange { index: 0 })?;
        if index as usize >= self.palette.len() {
            return Err(SubChunkError::PaletteIndexOutOfRange {
                index: index as u32,
            });
        }
        Ok(index)
    }

    /// The same storage re-ordered into the ZYX layout used by
    /// `.mcstructure` documents and the shared preview mesher.
    pub fn indices_zyx(&self) -> Vec<i32> {
        let mut result = vec![0i32; SUBCHUNK_VOLUME];
        for x in 0..SUBCHUNK_AXIS {
            for y in 0..SUBCHUNK_AXIS {
                for z in 0..SUBCHUNK_AXIS {
                    let xzy = x * 256 + z * 16 + y;
                    let zyx = (x * SUBCHUNK_AXIS + y) * SUBCHUNK_AXIS + z;
                    result[zyx] = self.indices[xzy] as i32;
                }
            }
        }
        result
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum SubChunkVersion {
    Legacy,
    MultiLayer,
    WithSignedY,
}

impl SubChunkVersion {
    fn from_byte(value: u8) -> Result<Self, SubChunkError> {
        match value {
            1 => Ok(Self::Legacy),
            8 => Ok(Self::MultiLayer),
            9 => Ok(Self::WithSignedY),
            other => Err(SubChunkError::UnknownVersion { version: other }),
        }
    }

    /// Byte layout after the version byte: `(layer_count_present, y_present)`.
    fn header(self) -> (bool, bool) {
        match self {
            Self::Legacy => (false, false),
            Self::MultiLayer => (true, false),
            Self::WithSignedY => (true, true),
        }
    }
}

/// A decoded sub-chunk record: version metadata plus its block layers.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct SubChunk {
    /// Raw version byte (1 legacy single-layer, 8 multi-layer, 9 with Y).
    pub version: u8,
    /// Signed sub-chunk Y index carried by version-9 records. Version 8/1
    /// records derive their Y index from the LevelDB key instead.
    pub signed_y: Option<i8>,
    /// One entry per block-storage layer (waterlogged blocks add layers).
    pub layers: Vec<BlockLayer>,
}

impl SubChunk {
    /// Decode one sub-chunk record payload (everything after the LevelDB key).
    ///
    /// `max_layers` bounds accepted layer counts so malformed records cannot
    /// drive unbounded work; normal worlds never exceed two.
    pub fn decode(bytes: &[u8], max_layers: u8) -> Result<Self, SubChunkError> {
        let view = SubChunkView::decode(bytes, max_layers)?;
        Ok(Self {
            version: view.version,
            signed_y: view.signed_y,
            layers: view
                .layers
                .into_iter()
                .map(|layer| BlockLayer {
                    indices: if layer.indices.is_empty() {
                        vec![0; SUBCHUNK_VOLUME]
                    } else {
                        layer.indices.into_iter().map(u16::from).collect()
                    },
                    palette: layer
                        .palette
                        .parse_all()
                        .roots()
                        .map(|entry| entry.to_compound().expect("NBT roots are compounds"))
                        .collect(),
                })
                .collect(),
        })
    }

    /// Encode this sub-chunk back into a Bedrock record payload.
    ///
    /// The output preserves the original format version: legacy version-1
    /// records stay single-layer, multi-layer records keep their count, and
    /// version-9 keeps its signed Y. Each layer re-packs at the smallest
    /// permitted bit width that covers its palette.
    pub fn encode(&self) -> Result<Vec<u8>, SubChunkError> {
        let format = SubChunkVersion::from_byte(self.version)?;
        let (has_layer_count, has_signed_y) = format.header();
        if !has_layer_count && self.layers.len() != 1 {
            return Err(SubChunkError::LegacyLayerCountMismatch {
                count: self.layers.len(),
            });
        }
        if has_layer_count && !(1..=usize::from(u8::MAX)).contains(&self.layers.len()) {
            return Err(SubChunkError::LayerCountOutOfRange {
                count: self.layers.len(),
            });
        }
        if has_signed_y && self.signed_y.is_none() {
            // Version 9 must carry the Y byte it decoded with; callers that
            // build fresh v9 records set `signed_y` explicitly.
            return Err(SubChunkError::LegacyLayerCountMismatch {
                count: self.layers.len(),
            });
        }

        let mut out = Vec::with_capacity(SUBCHUNK_VOLUME * 2);
        out.push(self.version);
        if has_layer_count {
            out.push(self.layers.len() as u8);
        }
        if has_signed_y {
            out.push(self.signed_y.unwrap_or(0) as u8);
        }
        for layer in &self.layers {
            encode_block_storage(layer, &mut out)?;
        }
        Ok(out)
    }

    /// Replace one voxel's palette index on the primary layer.
    pub fn set_xyz(
        &mut self,
        x: usize,
        y: usize,
        z: usize,
        palette_index: u16,
    ) -> Result<(), SubChunkError> {
        if x >= SUBCHUNK_AXIS || y >= SUBCHUNK_AXIS || z >= SUBCHUNK_AXIS {
            return Err(SubChunkError::PaletteIndexOutOfRange { index: u32::MAX });
        }
        let position = x * 256 + z * 16 + y;
        let Some(layer) = self.layers.first_mut() else {
            return Err(SubChunkError::Empty);
        };
        if usize::from(palette_index) >= layer.palette.len() {
            return Err(SubChunkError::PaletteIndexOutOfRange {
                index: u32::from(palette_index),
            });
        }
        layer.indices[position] = palette_index;
        Ok(())
    }

    /// Palette index of the primary-layer voxel at these coordinates.
    pub fn primary_index(&self, x: usize, y: usize, z: usize) -> Option<u16> {
        if x >= SUBCHUNK_AXIS || y >= SUBCHUNK_AXIS || z >= SUBCHUNK_AXIS {
            return None;
        }
        let position = x * 256 + z * 16 + y;
        self.layers.first().map(|layer| layer.indices[position])
    }
}

/// Serialize one block storage plus its trailing NBT palette.
fn encode_block_storage(layer: &BlockLayer, out: &mut Vec<u8>) -> Result<(), SubChunkError> {
    if layer.indices.len() != SUBCHUNK_VOLUME {
        return Err(SubChunkError::StorageLengthMismatch {
            length: layer.indices.len(),
        });
    }
    if layer.palette.len() > 256 {
        return Err(SubChunkError::PaletteTooLarge {
            count: layer.palette.len(),
        });
    }

    let highest_referenced = layer.indices.iter().copied().max().map_or(0, u16::from) as usize;
    if highest_referenced >= layer.palette.len() {
        return Err(SubChunkError::PaletteIndexOutOfRange {
            index: highest_referenced as u32,
        });
    }

    // Zero-bit uniform encoding when every voxel resolves to the single
    // palette entry — exactly what Bedrock writes for all-air sub-chunks.
    let bits = if layer.palette.len() == 1 {
        0
    } else {
        // Smallest permitted width covering the palette.
        PERMITTED_BITS_PER_BLOCK
            .iter()
            .copied()
            .find(|&bits| (1usize << bits) >= layer.palette.len())
            .unwrap_or(PERMITTED_BITS_PER_BLOCK[PERMITTED_BITS_PER_BLOCK.len() - 1])
    };

    // Low bit = persistent flag (0); the high bits carry the width.
    out.push(((bits as usize) << 1) as u8);
    if bits == 0 {
        out.extend_from_slice(
            &salp_bedrock_formats::nbt::write_nbt(&layer.palette[0])
                .map_err(invalid_palette_entry)?,
        );
        return Ok(());
    }
    // Fixed widths let the compiler unroll the packing loop. Each word
    // starts a fresh group, including for widths that leave padding bits.
    match bits {
        1 => pack_indices::<1>(&layer.indices, out),
        2 => pack_indices::<2>(&layer.indices, out),
        3 => pack_indices::<3>(&layer.indices, out),
        4 => pack_indices::<4>(&layer.indices, out),
        5 => pack_indices::<5>(&layer.indices, out),
        6 => pack_indices::<6>(&layer.indices, out),
        8 => pack_indices::<8>(&layer.indices, out),
        _ => unreachable!("permitted storage width"),
    }
    out.extend_from_slice(&(layer.palette.len() as u32).to_le_bytes());
    for entry in &layer.palette {
        out.extend_from_slice(
            &salp_bedrock_formats::nbt::write_nbt(entry).map_err(invalid_palette_entry)?,
        );
    }
    Ok(())
}

fn pack_indices<const BITS: usize>(indices: &[u16], out: &mut Vec<u8>) {
    let per_word = 32 / BITS;
    out.reserve(indices.len().div_ceil(per_word) * 4);
    for group in indices.chunks(per_word) {
        let mut word = 0u32;
        for (slot, &index) in group.iter().enumerate() {
            word |= (u32::from(index) & ((1 << BITS) - 1)) << (slot * BITS);
        }
        out.extend_from_slice(&word.to_le_bytes());
    }
}

/// A decoded sub-chunk record whose palettes stay checked NBT over the record
/// bytes. Readers that only look at palette entries (world previews) use it
/// directly; [`SubChunk::decode`] builds the owned palette from it.
pub(crate) struct SubChunkView<'a> {
    pub version: u8,
    pub signed_y: Option<i8>,
    pub layers: Vec<LayerView<'a>>,
}

/// One storage layer: indices in XZY order and one palette entry per root of
/// `palette`.
pub(crate) struct LayerView<'a> {
    /// Empty for uniform storage, whose every index is 0. Persistent storage
    /// holds at most 8 bits per index.
    pub indices: Vec<u8>,
    pub palette: NbtSequence<'a>,
}

impl<'a> SubChunkView<'a> {
    pub(crate) fn decode(bytes: &'a [u8], max_layers: u8) -> Result<Self, SubChunkError> {
        let Some((&version, rest)) = bytes.split_first() else {
            return Err(SubChunkError::Empty);
        };
        let format = SubChunkVersion::from_byte(version)?;
        let (has_layer_count, has_signed_y) = format.header();

        let mut cursor = rest;
        if has_layer_count {
            let Some((&count, tail)) = cursor.split_first() else {
                return Err(SubChunkError::TruncatedStorage { needed: 1 });
            };
            if count == 0 || count > max_layers {
                return Err(SubChunkError::TooManyLayers { count });
            }
            cursor = tail;
        }
        let mut signed_y = None;
        if has_signed_y {
            let Some((&y, tail)) = cursor.split_first() else {
                return Err(SubChunkError::TruncatedStorage { needed: 1 });
            };
            signed_y = Some(y as i8);
            cursor = tail;
        }

        let layer_count = if has_layer_count { rest[0] } else { 1 };

        let mut layers = Vec::with_capacity(layer_count as usize);
        for _ in 0..layer_count {
            let (layer, remaining) = decode_block_storage(cursor)?;
            layers.push(layer);
            cursor = remaining;
        }
        Ok(Self {
            version,
            signed_y,
            layers,
        })
    }
}

/// Decode one bit-packed block storage plus its trailing NBT palette.
fn decode_block_storage(bytes: &[u8]) -> Result<(LayerView<'_>, &[u8]), SubChunkError> {
    let Some((&header, rest)) = bytes.split_first() else {
        return Err(SubChunkError::Empty);
    };
    // The low bit is a runtime/persistent flag; the high bits are the width.
    let bits_per_block = (header >> 1) as u32;

    if bits_per_block == 0 {
        // Uniform storage: one palette entry fills every voxel position.
        let (palette, consumed) = NbtSequence::scan(rest, 1).map_err(invalid_palette_entry)?;
        let layer = LayerView {
            indices: Vec::new(),
            palette,
        };
        return Ok((layer, &rest[consumed..]));
    }
    if !PERMITTED_BITS_PER_BLOCK.contains(&bits_per_block) {
        return Err(SubChunkError::UnsupportedBitWidth {
            bits: bits_per_block,
        });
    }

    let blocks_per_word = (32 / bits_per_block) as usize;
    let word_count = SUBCHUNK_VOLUME.div_ceil(blocks_per_word);
    let storage_len = word_count * 4;
    // Four more bytes carry the little-endian palette length.
    let total_len = storage_len + 4;
    if rest.len() < total_len {
        return Err(SubChunkError::TruncatedStorage {
            needed: total_len - rest.len(),
        });
    }
    let words = &rest[..storage_len];
    let after_storage = &rest[storage_len..];

    let palette_entries = read_palette_entry_count(after_storage)?;
    if after_storage.len() == 4 && palette_entries > 0 {
        // A declared palette with no encoded entries means truncation.
        return Err(SubChunkError::InvalidPaletteEntry {
            message: "palette payload is missing".into(),
        });
    }

    let (palette, consumed) =
        NbtSequence::scan(&after_storage[4..], palette_entries).map_err(invalid_palette_entry)?;

    let mut indices = vec![0u8; SUBCHUNK_VOLUME];
    let max_index = match bits_per_block {
        1 => unpack_indices::<1>(words, &mut indices),
        2 => unpack_indices::<2>(words, &mut indices),
        3 => unpack_indices::<3>(words, &mut indices),
        4 => unpack_indices::<4>(words, &mut indices),
        5 => unpack_indices::<5>(words, &mut indices),
        6 => unpack_indices::<6>(words, &mut indices),
        // 8, the only other permitted width.
        _ => unpack_indices::<8>(words, &mut indices),
    };
    // Valid Bedrock storages never reference past their own palette.
    if max_index as usize >= palette.len() {
        return Err(SubChunkError::PaletteIndexOutOfRange {
            index: max_index as u32,
        });
    }

    Ok((
        LayerView { indices, palette },
        &after_storage[4 + consumed..],
    ))
}

/// Unpack `BITS`-wide indices, `32 / BITS` per little-endian word, and
/// return the largest. A constant width lets every word unroll.
fn unpack_indices<const BITS: u32>(words: &[u8], indices: &mut [u8]) -> u8 {
    if BITS == 8 {
        indices.copy_from_slice(&words[..indices.len()]);
        return max_u8_slice(indices);
    }
    let per_word = (32 / BITS) as usize;
    let mask = (1u32 << BITS) - 1;
    let words = words.as_chunks::<4>().0;
    let mut chunks = indices.chunks_exact_mut(per_word);
    let mut any_nonzero = 0u32;
    for (word, out) in words.iter().zip(&mut chunks) {
        let value = u32::from_le_bytes(*word);
        any_nonzero |= value;
        for (slot, index) in out.iter_mut().enumerate() {
            *index = ((value >> (slot as u32 * BITS)) & mask) as u8;
        }
    }
    let tail = chunks.into_remainder();
    if !tail.is_empty() {
        let value = u32::from_le_bytes(words[SUBCHUNK_VOLUME / per_word]);
        for (slot, index) in tail.iter_mut().enumerate() {
            let unpacked = ((value >> (slot as u32 * BITS)) & mask) as u8;
            any_nonzero |= u32::from(unpacked);
            *index = unpacked;
        }
    }
    if BITS == 1 {
        return u8::from(any_nonzero != 0);
    }
    max_u8_slice(indices)
}

#[inline]
fn max_u8_slice(slice: &[u8]) -> u8 {
    // Lane-wise reduction auto-vectorizes cleanly (NEON `umaxv` / SSE `pmaxub`)
    // whereas `Iterator::max` lowers through `Ord::cmp`.
    let mut lanes = [0u8; 16];
    let (chunks, remainder) = slice.as_chunks::<16>();
    for chunk in chunks {
        for i in 0..16 {
            lanes[i] = lanes[i].max(chunk[i]);
        }
    }
    let mut best = 0u8;
    for lane in lanes {
        best = best.max(lane);
    }
    for &byte in remainder {
        best = best.max(byte);
    }
    best
}

fn read_palette_entry_count(bytes: &[u8]) -> Result<usize, SubChunkError> {
    let Some(raw) = bytes.first_chunk::<4>().copied() else {
        return Err(SubChunkError::TruncatedStorage { needed: 4 });
    };
    let count = i32::from_le_bytes(raw);
    usize::try_from(count).map_err(|_| SubChunkError::InvalidPaletteLength { count })
}

fn invalid_palette_entry(error: salp_bedrock_formats::nbt::NbtError) -> SubChunkError {
    SubChunkError::InvalidPaletteEntry {
        message: error.to_string(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use salp_bedrock_formats::nbt::write_nbt;

    fn palette_entry(name: &str) -> Vec<u8> {
        let mut compound = NbtCompound::new();
        compound.insert(
            "name".into(),
            salp_bedrock_formats::nbt::NbtTag::String(name.into()),
        );
        compound.insert(
            "states".into(),
            salp_bedrock_formats::nbt::NbtTag::Compound(NbtCompound::new()),
        );
        compound.insert(
            "version".into(),
            salp_bedrock_formats::nbt::NbtTag::Int(18_168_865),
        );
        write_nbt(&compound).unwrap()
    }

    /// Build a persistent-format block storage byte stream for `indices`.
    ///
    /// Uses 2 bits per block (palettes up to four entries) so a test can pack
    /// distinct values into every voxel. `entries` must cover every index
    /// value that appears in `indices`.
    fn packed_storage(indices: &[u16; SUBCHUNK_VOLUME], entries: &[&str]) -> Vec<u8> {
        assert!(entries.len() <= 4);
        let bits = 2usize;
        let per_word = 32 / bits;
        let words = SUBCHUNK_VOLUME.div_ceil(per_word);
        let mut out = Vec::new();
        out.push((bits << 1) as u8); // persistent flag low bit = 0
        for word_index in 0..words {
            let mut word = 0u32;
            for slot in 0..per_word {
                let position = word_index * per_word + slot;
                let value = indices.get(position).copied().unwrap_or(0) as u32;
                word |= value << (slot * bits);
            }
            out.extend_from_slice(&word.to_le_bytes());
        }
        out.extend_from_slice(&(entries.len() as u32).to_le_bytes());
        for name in entries {
            out.extend_from_slice(&palette_entry(name));
        }
        out
    }

    fn sample_indices() -> [u16; SUBCHUNK_VOLUME] {
        let mut indices = [0u16; SUBCHUNK_VOLUME];
        for (position, index) in indices.iter_mut().enumerate() {
            *index = (position % 3) as u16;
        }
        indices
    }

    #[test]
    fn decodes_multi_layer_v8_record() {
        let indices = sample_indices();
        let mut payload = vec![8u8, 2];
        payload.extend_from_slice(&packed_storage(
            &indices,
            &["minecraft:stone", "minecraft:dirt", "minecraft:grass"],
        ));
        // A waterlogged sub-chunk stores every voxel as water on layer two.
        payload.extend_from_slice(&packed_storage(
            &[0u16; SUBCHUNK_VOLUME],
            &["minecraft:water"],
        ));

        let decoded = SubChunk::decode(&payload, 2).unwrap();
        assert_eq!(decoded.version, 8);
        assert_eq!(decoded.signed_y, None);
        assert_eq!(decoded.layers.len(), 2);

        let primary = &decoded.layers[0];
        assert_eq!(primary.palette.len(), 3);
        // Position 5 packs to value `5 % 3 == 2` -> third palette entry.
        assert_eq!(
            primary.palette[primary.indices[5] as usize].get("name"),
            Some(&salp_bedrock_formats::nbt::NbtTag::String(
                "minecraft:grass".into()
            ))
        );

        let secondary = &decoded.layers[1];
        assert_eq!(secondary.palette.len(), 1);
        assert!(secondary.indices.iter().all(|index| *index == 0));
        // Every secondary voxel resolves to the single water entry.
        assert_eq!(
            secondary.palette[secondary.get_xyz(0, 0, 0).unwrap() as usize].get("name"),
            Some(&salp_bedrock_formats::nbt::NbtTag::String(
                "minecraft:water".into()
            ))
        );
    }

    #[test]
    fn decodes_legacy_v1_and_versioned_v9_records() {
        let indices = sample_indices();
        let mut legacy = vec![1u8];
        legacy.extend_from_slice(&packed_storage(
            &indices,
            &["minecraft:stone", "minecraft:dirt", "minecraft:grass"],
        ));
        let decoded = SubChunk::decode(&legacy, 2).unwrap();
        assert_eq!(decoded.version, 1);
        assert_eq!(decoded.signed_y, None);
        assert_eq!(decoded.layers.len(), 1);

        let mut versioned = vec![9u8, 1, (-2i8) as u8];
        // Two distinct values need a palette of at least two entries.
        let mut two_tone = [0u16; SUBCHUNK_VOLUME];
        for (position, index) in two_tone.iter_mut().enumerate() {
            *index = (position % 2) as u16;
        }
        versioned.extend_from_slice(&packed_storage(
            &two_tone,
            &["minecraft:sand", "minecraft:sandstone"],
        ));
        let decoded = SubChunk::decode(&versioned, 2).unwrap();
        assert_eq!(decoded.signed_y, Some(-2));
    }

    #[test]
    fn decodes_uniform_zero_width_storage_with_one_palette_entry() {
        let mut payload = vec![8u8, 1, 0u8]; // zero bits-per-block header
        payload.extend_from_slice(&palette_entry("minecraft:deepslate"));
        let decoded = SubChunk::decode(&payload, 1).unwrap();
        let layer = &decoded.layers[0];
        assert_eq!(layer.palette.len(), 1);
        assert_eq!(layer.indices.len(), SUBCHUNK_VOLUME);
        assert!(layer.indices.iter().all(|index| *index == 0));
        assert_eq!(layer.get_xyz(15, 15, 15).unwrap(), 0);
    }

    #[test]
    fn get_xyz_reads_xzy_layout_correctly() {
        let mut payload = vec![8u8, 1];
        let mut indices = [0u16; SUBCHUNK_VOLUME];
        // Distinct values along all three axes to catch transposition bugs.
        for x in 0..SUBCHUNK_AXIS {
            for y in 0..SUBCHUNK_AXIS {
                for z in 0..SUBCHUNK_AXIS {
                    indices[x * 256 + z * 16 + y] =
                        (x + 4 * y + 64 * z / 16 % 4).clamp(0, 3) as u16;
                }
            }
        }
        payload.extend_from_slice(&packed_storage(&indices, &["a", "b", "c", "d"]));
        let decoded = SubChunk::decode(&payload, 1).unwrap();
        let layer = &decoded.layers[0];
        assert_eq!(
            layer.get_xyz(3, 2, 5).unwrap(),
            indices[3 * 256 + 5 * 16 + 2]
        );
    }

    #[test]
    fn indices_zyx_matches_mcstructure_ordering() {
        let mut payload = vec![8u8, 1];
        let mut indices = [0u16; SUBCHUNK_VOLUME];
        for (position, index) in indices.iter_mut().enumerate() {
            *index = (position % 4) as u16;
        }
        payload.extend_from_slice(&packed_storage(&indices, &["a", "b", "c", "d"]));
        let layer = &SubChunk::decode(&payload, 1).unwrap().layers[0];

        let zyx = layer.indices_zyx();
        for x in 0..SUBCHUNK_AXIS {
            for y in 0..SUBCHUNK_AXIS {
                for z in 0..SUBCHUNK_AXIS {
                    let xzy_value = indices[x * 256 + z * 16 + y] as i32;
                    assert_eq!(zyx[(x * 16 + y) * 16 + z], xzy_value);
                }
            }
        }
    }

    #[test]
    fn rejects_unknown_versions_and_bad_layer_counts() {
        assert!(matches!(
            SubChunk::decode(&[7, 1], 1),
            Err(SubChunkError::UnknownVersion { version: 7 })
        ));
        assert!(matches!(
            SubChunk::decode(&[8, 0], 1),
            Err(SubChunkError::TooManyLayers { count: 0 })
        ));
        assert!(matches!(
            SubChunk::decode(&[8, 5, 0], 2),
            Err(SubChunkError::TooManyLayers { count: 5 })
        ));
        assert!(matches!(
            SubChunk::decode(&[], 1),
            Err(SubChunkError::Empty)
        ));
    }

    #[test]
    fn rejects_unsupported_bit_widths() {
        // Header 22 = 11 bits per block, which Bedrock never writes on disk.
        let mut payload = vec![8u8, 1, 22u8];
        payload.extend_from_slice(&[0u8; 2600]);
        assert!(matches!(
            SubChunk::decode(&payload, 1),
            Err(SubChunkError::UnsupportedBitWidth { bits: 11 })
        ));
    }

    #[test]
    fn rejects_truncated_storages_and_palettes() {
        const WORD_BYTES: usize = SUBCHUNK_VOLUME / 16 * 4;
        let indices = sample_indices();
        let storage = packed_storage(
            &indices,
            &["minecraft:stone", "minecraft:dirt", "minecraft:grass"],
        );

        // Header plus only part of the packed words: the decoder cannot even
        // reach the declared palette length.
        let mut short_storage = vec![8u8, 1];
        short_storage.extend_from_slice(&storage[..1 + WORD_BYTES / 2]);
        assert!(matches!(
            SubChunk::decode(&short_storage, 1),
            Err(SubChunkError::TruncatedStorage { .. })
        ));

        // Complete storage but the final palette entry cut mid-payload.
        let mut truncated_palette = vec![8u8, 1];
        truncated_palette.extend_from_slice(&storage);
        truncated_palette.truncate(truncated_palette.len() - 10);
        assert!(matches!(
            SubChunk::decode(&truncated_palette, 1),
            Err(SubChunkError::InvalidPaletteEntry { .. })
        ));

        // Corrupt the little-endian palette length into a negative value.
        let mut negative = vec![8u8, 1];
        negative.extend_from_slice(&storage);
        let length_offset = 2 + 1 + WORD_BYTES;
        negative[length_offset..length_offset + 4].copy_from_slice(&(-1i32).to_le_bytes());
        assert!(matches!(
            SubChunk::decode(&negative, 1),
            Err(SubChunkError::InvalidPaletteLength { count: -1 })
        ));
    }

    #[test]
    fn rejects_palette_indexes_past_the_decoded_palette() {
        // Two bits per block allow values up to 3 but only one entry exists.
        let mut payload = vec![8u8, 1];
        let indices = [3u16; SUBCHUNK_VOLUME];
        payload.extend_from_slice(&packed_storage(&indices, &["minecraft:stone"]));
        assert!(matches!(
            SubChunk::decode(&payload, 1),
            Err(SubChunkError::PaletteIndexOutOfRange { index: 3 })
        ));
    }

    #[test]
    fn preserves_unknown_palette_tags() {
        let mut compound = NbtCompound::new();
        compound.insert(
            "name".into(),
            salp_bedrock_formats::nbt::NbtTag::String("custom:thing".into()),
        );
        compound.insert(
            "future_tag".into(),
            salp_bedrock_formats::nbt::NbtTag::Byte(9),
        );
        let mut payload = vec![8u8, 1, 0u8];
        payload.extend_from_slice(&write_nbt(&compound).unwrap());

        let decoded = SubChunk::decode(&payload, 1).unwrap();
        assert_eq!(
            decoded.layers[0].palette[0].get("future_tag"),
            Some(&salp_bedrock_formats::nbt::NbtTag::Byte(9))
        );
    }

    #[test]
    fn packed_widths_round_trip_and_clear_padding() {
        for (count, bits) in [
            (2, 1),
            (3, 2),
            (5, 3),
            (9, 4),
            (17, 5),
            (33, 6),
            (65, 8),
            (256, 8),
        ] {
            let layer = BlockLayer {
                indices: (0..SUBCHUNK_VOLUME).map(|i| (i % count) as u16).collect(),
                palette: vec![NbtCompound::new(); count],
            };
            let chunk = SubChunk {
                version: 9,
                signed_y: Some(-1),
                layers: vec![layer],
            };
            let encoded = chunk.encode().unwrap();
            assert_eq!(encoded[3], bits << 1);
            let mut dirty = encoded.clone();
            dirty[3] |= 1;
            if matches!(bits, 3 | 5 | 6) {
                dirty[7] |= 0xc0;
            }
            dirty.extend_from_slice(&[0xde, 0xad]);
            let decoded = SubChunk::decode(&dirty, 2).unwrap();
            assert_eq!(decoded.layers[0].indices, chunk.layers[0].indices);
            assert_eq!(decoded.encode().unwrap(), encoded);
        }
    }

    #[test]
    fn encode_decodes_round_trip_preserves_voxels() {
        let indices = sample_indices();
        let mut payload = vec![8u8, 1];
        payload.extend_from_slice(&packed_storage(
            &indices,
            &["minecraft:stone", "minecraft:dirt", "minecraft:grass"],
        ));
        let decoded = SubChunk::decode(&payload, 2).unwrap();

        let encoded = decoded.encode().unwrap();
        let redecoded = SubChunk::decode(&encoded, 2).unwrap();
        assert_eq!(redecoded.version, 8);
        assert_eq!(redecoded.signed_y, None);
        assert_eq!(redecoded.layers.len(), 1);
        assert_eq!(
            redecoded.layers[0].palette.len(),
            decoded.layers[0].palette.len()
        );
        assert_eq!(redecoded.layers[0].indices, decoded.layers[0].indices);
    }

    #[test]
    fn encode_preserves_multi_layer_and_signed_y() {
        let indices = sample_indices();
        let mut v9 = vec![9u8, 1, (-7i8) as u8];
        v9.extend_from_slice(&packed_storage(
            &indices,
            &["minecraft:stone", "minecraft:dirt", "minecraft:grass"],
        ));

        let decoded = SubChunk::decode(&v9, 2).unwrap();
        assert_eq!(decoded.signed_y, Some(-7));
        let encoded = decoded.encode().unwrap();
        assert_eq!(&encoded[..3], &[9u8, 1, (-7i8) as u8]);
        let redecoded = SubChunk::decode(&encoded, 2).unwrap();
        assert_eq!(redecoded.signed_y, Some(-7));
        assert_eq!(redecoded.primary_index(0, 0, 0), Some(indices[0]));
    }

    #[test]
    fn encode_uses_uniform_storage_for_single_block_layers() {
        let layer = BlockLayer {
            indices: vec![0u16; SUBCHUNK_VOLUME],
            palette: vec![NbtCompound::from_iter([
                (
                    "name".to_string(),
                    salp_bedrock_formats::nbt::NbtTag::String("minecraft:air".into()),
                ),
                (
                    "states".to_string(),
                    salp_bedrock_formats::nbt::NbtTag::Compound(NbtCompound::new()),
                ),
                (
                    "version".to_string(),
                    salp_bedrock_formats::nbt::NbtTag::Int(18_168_865),
                ),
            ])],
        };
        let sub = SubChunk {
            version: 8,
            signed_y: None,
            layers: vec![layer],
        };
        let encoded = sub.encode().unwrap();
        assert_eq!(encoded[0], 8);
        assert_eq!(encoded[2], 0); // zero-bit header byte
        let redecoded = SubChunk::decode(&encoded, 2).unwrap();
        assert!(redecoded.layers[0].indices.iter().all(|index| *index == 0));
    }

    #[test]
    fn set_xyz_writes_through_the_xzy_layout() {
        let mut payload = vec![8u8, 1];
        payload.extend_from_slice(&packed_storage(
            &[0u16; SUBCHUNK_VOLUME],
            &["minecraft:air"],
        ));
        let mut sub = SubChunk::decode(&payload, 1).unwrap();

        // Grow the palette by appending a second entry, then write index 1.
        sub.layers[0].palette.push(NbtCompound::from_iter([(
            "name".to_string(),
            salp_bedrock_formats::nbt::NbtTag::String("minecraft:stone".into()),
        )]));
        sub.set_xyz(5, 3, 9, 1).unwrap();

        assert_eq!(sub.primary_index(5, 3, 9), Some(1));
        assert_eq!(sub.primary_index(9, 3, 5), Some(0));
        let encoded = sub.encode().unwrap();
        let redecoded = SubChunk::decode(&encoded, 1).unwrap();
        assert_eq!(redecoded.primary_index(5, 3, 9), Some(1));
    }

    #[test]
    fn encode_refuses_records_that_decode_would_refuse() {
        let payload = [
            vec![8, 1],
            packed_storage(&sample_indices(), &["a", "b", "c"]),
        ]
        .concat();
        let decoded = SubChunk::decode(&payload, 1).unwrap();
        for version in [8, 9] {
            for count in [0, 256] {
                let sub = SubChunk {
                    version,
                    signed_y: Some(0),
                    layers: vec![decoded.layers[0].clone(); count],
                };
                assert_eq!(
                    sub.encode(),
                    Err(SubChunkError::LayerCountOutOfRange { count })
                );
            }
        }
        let mut most = decoded.clone();
        most.layers = vec![decoded.layers[0].clone(); 255];
        assert_eq!(SubChunk::decode(&most.encode().unwrap(), 255), Ok(most));

        for (names, index) in [(&["a"][..], 1), (&["a", "b", "c"], 3)] {
            let indices = [0; SUBCHUNK_VOLUME];
            let payload = [vec![8, 1], packed_storage(&indices, names)].concat();
            let mut sub = SubChunk::decode(&payload, 1).unwrap();
            let refused = Err(SubChunkError::PaletteIndexOutOfRange {
                index: u32::from(index),
            });
            assert_eq!(sub.set_xyz(0, 0, 0, index), refused);
            assert_eq!(sub.primary_index(0, 0, 0), Some(0));
            sub.layers[0].indices[0] = index;
            assert_eq!(sub.encode().map(drop), refused);
        }
    }
}
