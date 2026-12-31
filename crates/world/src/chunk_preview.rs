//! Chunk-level preview data for configured-world streaming.
//!
//! One [`ChunkPreview`] covers a 16×H×16 column: decoded sub-chunks are
//! stitched into a structure-style ZYX index array so the existing greedy
//! quad mesher (`compact_quads`) runs unchanged over world data. Vertical
//! faces between stacked sub-chunks cull naturally because the merged array
//! spans the full covered height; gaps between populated layers stay air.
//!
//! The palette deduplicates every distinct `name` + `states` + `version`
//! triple, mirroring `.mcstructure` palettes so the renderer reuses its
//! block-library texture path.

use serde::Serialize;

use crate::decoded_column::{decode_chunk_column, DecodedBlockLayer, DecodedChunkSlab};
use crate::keys::{ChunkKey, Dimension};
use crate::subchunk::{SubChunkError, SUBCHUNK_AXIS};
use salp_bedrock_formats::structure::{
    McStructureBlock, McStructureSize, McStructureSizeExt, StructurePickBlock, StructureQuad,
};

/// Bedrock worlds span Y -64..320 since 1.18 (24 sub-chunk layers).
pub(crate) const MAX_SUB_CHUNKS_PER_COLUMN: usize = 24;
/// Hard cap for one preview payload; keeps IPC transfers bounded.
pub(crate) const MAX_QUADS_PER_PREVIEW: usize = 400_000;

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum ChunkPreviewError {
    Decode { message: String },
    TooManyQuads { count: usize, limit: usize },
}

impl std::fmt::Display for ChunkPreviewError {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Decode { message } => write!(formatter, "{message}"),
            Self::TooManyQuads { count, limit } => write!(
                formatter,
                "chunk produces {count} quads which exceeds the {limit} limit"
            ),
        }
    }
}

impl std::error::Error for ChunkPreviewError {}

impl From<SubChunkError> for ChunkPreviewError {
    fn from(error: SubChunkError) -> Self {
        Self::Decode {
            message: error.to_string(),
        }
    }
}

/// A decoded sub-chunk record paired with the key that located it.
#[derive(Debug, Clone)]
pub struct RawChunkRecord {
    pub key: ChunkKey,
    pub payload: Vec<u8>,
}

/// Renderable preview for one chunk column.
///
/// Coordinates are chunk-local and non-negative for the wire format (the
/// mesher requires unsigned extents); `x`/`z`/`dimension` on this struct give
/// the world-absolute placement, and `y_min` is the world height of voxel
/// row zero. Negative world coordinates therefore never appear inside quad
/// records — hosts add `(x * 16 + quad.x, y_min + quad.y, z * 16 + quad.z)`.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ChunkPreview {
    /// World-absolute chunk X coordinate (negative-safe).
    pub x: i32,
    /// World-absolute chunk Z coordinate (negative-safe).
    pub z: i32,
    pub dimension: Dimension,
    /// World Y of voxel row zero (`sub_chunk_y_min * 16`).
    pub y_base: i32,
    /// Number of 16-block layers covered by the mesh, including gaps.
    pub layer_count: u32,
    /// Deduplicated block palette shared by all quads and picks.
    pub palette: Vec<McStructureBlock>,
    /// Greedily merged full-cube faces for the whole column.
    pub quads: Vec<StructureQuad>,
    /// One record per visible voxel, for picking and inspection.
    #[serde(rename = "pickBlocks", serialize_with = "serialize_pick_blocks")]
    pub pick_blocks: Vec<StructurePickBlock>,
    /// Column extent for renderer framing (`16 × layers*16 × 16`).
    pub size: McStructureSize,
}

impl ChunkPreview {
    /// Approximate retained heap bytes for byte-budgeted preview caches.
    pub fn estimated_bytes(&self) -> usize {
        std::mem::size_of::<Self>()
            + self
                .palette
                .iter()
                .map(|block| {
                    std::mem::size_of_val(block) + block.name.len() + block.states.len() * 32
                })
                .sum::<usize>()
            + self.quads.len() * std::mem::size_of::<StructureQuad>()
            + self.pick_blocks.len() * std::mem::size_of::<StructurePickBlock>()
    }
}

fn serialize_pick_blocks<S>(blocks: &[StructurePickBlock], serializer: S) -> Result<S::Ok, S::Error>
where
    S: serde::Serializer,
{
    blocks
        .iter()
        .map(|block| [block.x, block.y, block.z, block.palette_index])
        .collect::<Vec<_>>()
        .serialize(serializer)
}

/// Build one column preview from raw sub-chunk records.
///
/// `records` may arrive in any order and may repeat a Y index; later entries
/// win, matching LevelDB read semantics where newer records shadow older
/// versions. Records outside [`MAX_SUB_CHUNKS_PER_COLUMN`] of each other are
/// rejected rather than materializing an unbounded volume.
pub fn build_chunk_preview(
    x: i32,
    z: i32,
    dimension: Dimension,
    records: &[RawChunkRecord],
) -> Result<ChunkPreview, ChunkPreviewError> {
    let column = decode_chunk_column(x, z, dimension, records)?;
    let (palette, prepared) = {
        let blocks = crate::block_registry::blocks();
        let ids = column.palette.iter();
        (
            ids.map(|&id| blocks.block(id).clone()).collect::<Vec<_>>(),
            blocks.prepared().gather(&column.palette),
        )
    };
    let height = column.layer_count as usize * SUBCHUNK_AXIS;
    let size = McStructureSize {
        x: SUBCHUNK_AXIS as u32,
        y: height as u32,
        z: SUBCHUNK_AXIS as u32,
    };
    // Stitch the storage layers, whose voxels are in XZY order, into ZYX arrays.
    // Layers of nothing but air are absent.
    let stitch = |layer: fn(&DecodedChunkSlab) -> &Option<DecodedBlockLayer>| {
        let mut indices = vec![-1i32; height * SUBCHUNK_AXIS * SUBCHUNK_AXIS];
        for (slab, slot) in column.slabs.iter().enumerate() {
            let Some(layer) = slot.as_ref().and_then(|slab| layer(slab).as_ref()) else {
                continue;
            };
            if let Some(index) = layer.uniform_index() {
                let start = slab * SUBCHUNK_AXIS * SUBCHUNK_AXIS;
                for plane in indices.chunks_exact_mut(height * SUBCHUNK_AXIS) {
                    plane[start..start + SUBCHUNK_AXIS * SUBCHUNK_AXIS].fill(index as i32);
                }
                continue;
            }
            let mut rows = [0; SUBCHUNK_AXIS];
            for vx in 0..SUBCHUNK_AXIS {
                for vz in 0..SUBCHUNK_AXIS {
                    layer.copy_rows(vx, vz, 0..SUBCHUNK_AXIS, layer.palette(), &mut rows);
                    let first = (vx * height + slab * SUBCHUNK_AXIS) * SUBCHUNK_AXIS + vz;
                    let cells = indices[first..].iter_mut().step_by(SUBCHUNK_AXIS);
                    for (cell, &index) in cells.zip(&rows) {
                        *cell = index as i32;
                    }
                }
            }
        }
        indices
    };
    let indices = stitch(|slab| &slab.primary);

    let (mut quads, mut pick_blocks) = prepared.compact_quads_with_picks(&indices, size, &palette);
    // The second layer carries the fluid of waterlogged blocks, which has to be
    // drawn even where a solid block occupies the same voxel.
    if column
        .slabs
        .iter()
        .flatten()
        .any(|slab| slab.secondary.is_some())
    {
        let secondary_indices = stitch(|slab| &slab.secondary);
        let (secondary_quads, secondary_picks) =
            prepared.compact_quads_with_picks(&secondary_indices, size, &palette);
        quads.extend(secondary_quads);
        // Keep the solid primary voxel as the interaction target for
        // waterlogged cells, but make a secondary-only fluid pickable.
        let secondary_picks: Vec<_> = secondary_picks
            .into_iter()
            .filter(|pick| {
                let index = size.index(pick.x, pick.y, pick.z).unwrap_or(0);
                usize::try_from(indices[index])
                    .ok()
                    .and_then(|index| palette.get(index))
                    .is_none_or(McStructureBlock::is_air)
            })
            .collect();
        let pick_key = |pick: &StructurePickBlock| {
            (pick.y * SUBCHUNK_AXIS as u32 + pick.z) * SUBCHUNK_AXIS as u32 + pick.x
        };
        let mut primary = std::mem::take(&mut pick_blocks).into_iter().peekable();
        let mut secondary = secondary_picks.into_iter().peekable();
        let mut merged = Vec::with_capacity(primary.len() + secondary.len());
        while let (Some(left), Some(right)) = (primary.peek(), secondary.peek()) {
            if pick_key(left) <= pick_key(right) {
                merged.push(primary.next().expect("peeked primary pick"));
            } else {
                merged.push(secondary.next().expect("peeked secondary pick"));
            }
        }
        merged.extend(primary);
        merged.extend(secondary);
        pick_blocks = merged;
    }
    if quads.len() > MAX_QUADS_PER_PREVIEW {
        return Err(ChunkPreviewError::TooManyQuads {
            count: quads.len(),
            limit: MAX_QUADS_PER_PREVIEW,
        });
    }

    Ok(ChunkPreview {
        x,
        z,
        dimension,
        y_base: column.y_base,
        layer_count: column.layer_count,
        palette,
        pick_blocks,
        quads,
        size,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::keys::ChunkKey;
    use crate::subchunk::SUBCHUNK_VOLUME;
    use salp_bedrock_formats::nbt::{write_nbt, NbtCompound, NbtTag};

    fn palette_entry(name: &str) -> Vec<u8> {
        let mut compound = NbtCompound::new();
        compound.insert("name".into(), NbtTag::String(name.into()));
        write_nbt(&compound).unwrap()
    }

    /// One-layer v8 sub-chunk where every voxel stores `entry_index`.
    fn uniform_sub_chunk(entry_index: u16, names: &[&str]) -> Vec<u8> {
        let mut payload = vec![8u8, 1, 0u8];
        payload.extend_from_slice(&palette_entry(names[usize::from(entry_index)]));
        // The uniform storage maps every voxel to entry 0, so the requested
        // entry must be first for these fixtures.
        assert_eq!(entry_index, 0);
        payload
    }

    fn uniform_two_layer_sub_chunk(primary: &str, secondary: &str) -> Vec<u8> {
        let mut payload = vec![8u8, 2, 0u8];
        payload.extend_from_slice(&palette_entry(primary));
        payload.push(0);
        payload.extend_from_slice(&palette_entry(secondary));
        payload
    }

    /// Two-bit packed storage with `indices[x*256 + z*16 + y]` values.
    fn packed_sub_chunk(indices: &[u16; SUBCHUNK_VOLUME], names: &[&str]) -> Vec<u8> {
        let bits = 2usize;
        let per_word = 32 / bits;
        let words = SUBCHUNK_VOLUME.div_ceil(per_word);
        let mut out = vec![8u8, 1, (bits << 1) as u8];
        for word_index in 0..words {
            let mut word = 0u32;
            for slot in 0..per_word {
                let position = word_index * per_word + slot;
                let value = indices.get(position).copied().unwrap_or(0) as u32;
                word |= value << (slot * bits);
            }
            out.extend_from_slice(&word.to_le_bytes());
        }
        out.extend_from_slice(&(names.len() as u32).to_le_bytes());
        for name in names {
            out.extend_from_slice(&palette_entry(name));
        }
        out
    }

    fn key(x: i32, z: i32, y: i8) -> ChunkKey {
        ChunkKey {
            x,
            z,
            dimension: Dimension::Overworld,
            tag: crate::keys::ChunkKeyTag::SubChunkPrefix,
            sub_chunk_index: Some(y),
        }
    }

    #[test]
    fn single_layer_produces_top_and_bottom_quads() {
        let indices = [1u16; SUBCHUNK_VOLUME];
        let payload = packed_sub_chunk(&indices, &["minecraft:air", "minecraft:stone"]);
        let records = [RawChunkRecord {
            key: key(-2, 5, 0),
            payload,
        }];

        let preview = build_chunk_preview(-2, 5, Dimension::Overworld, &records).unwrap();
        assert_eq!(preview.x, -2);
        assert_eq!(preview.z, 5);
        assert_eq!(preview.y_base, 0);
        assert_eq!(preview.layer_count, 1);
        assert_eq!(preview.size.x, 16);
        assert_eq!(preview.size.y, 16);
        assert_eq!(preview.size.z, 16);

        // Interior faces are fully culled by greedy meshing: only the six
        // outer faces of the cube remain, and air occupies palette slot 0.
        assert_eq!(preview.quads.len(), 6);
        for quad in &preview.quads {
            assert_eq!(quad.palette_index, 1);
        }
        // The shared palette carries every storage entry (air filler plus
        // stone); distinct blocks stay distinct slots.
        assert_eq!(preview.palette.len(), 2);
        assert_eq!(preview.palette[0].name, "minecraft:air");
        assert_eq!(preview.palette[1].name, "minecraft:stone");
        assert!(!preview.pick_blocks.is_empty());
        assert!(preview.pick_blocks.windows(2).all(|pair| {
            let key = |pick: &StructurePickBlock| {
                (pick.y * SUBCHUNK_AXIS as u32 + pick.z) * SUBCHUNK_AXIS as u32 + pick.x
            };
            key(&pair[0]) < key(&pair[1])
        }));
    }

    #[test]
    fn secondary_waterlogged_layer_is_included_in_world_geometry() {
        let records = [RawChunkRecord {
            key: key(0, 0, 0),
            payload: uniform_two_layer_sub_chunk("minecraft:stone", "minecraft:water"),
        }];

        let preview = build_chunk_preview(0, 0, Dimension::Overworld, &records).unwrap();
        let water_index = preview
            .palette
            .iter()
            .position(|block| block.name == "minecraft:water")
            .unwrap() as u32;
        assert_eq!(
            preview
                .quads
                .iter()
                .filter(|quad| quad.palette_index == water_index)
                .count(),
            6
        );
        assert!(preview.palette[water_index as usize].is_translucent());
        assert!(preview
            .pick_blocks
            .iter()
            .all(|pick| pick.palette_index != water_index));
    }

    #[test]
    fn stacked_layers_share_one_palette_and_cull_between() {
        let lower = uniform_sub_chunk(0, &["minecraft:dirt"]);
        let upper = uniform_sub_chunk(0, &["minecraft:grass_block"]);
        let records = [
            RawChunkRecord {
                key: key(0, 0, 4),
                payload: upper.clone(),
            },
            RawChunkRecord {
                key: key(0, 0, 3),
                payload: lower.clone(),
            },
        ];

        let preview = build_chunk_preview(0, 0, Dimension::Overworld, &records).unwrap();
        assert_eq!(preview.layer_count, 2);
        assert_eq!(preview.size.y, 32);
        assert_eq!(preview.y_base, 48); // sub-chunk 3 * 16
                                        // Distinct block names stay distinct palette entries even though the
                                        // storages are structurally identical.
        assert_eq!(preview.palette.len(), 2);
    }

    #[test]
    fn gap_between_layers_becomes_air_not_error() {
        let bottom = uniform_sub_chunk(0, &["minecraft:bedrock"]);
        let top = uniform_sub_chunk(0, &["minecraft:snow"]);
        let records = [
            RawChunkRecord {
                key: key(7, -7, -1),
                payload: bottom.clone(),
            },
            RawChunkRecord {
                key: key(7, -7, 1),
                payload: top.clone(),
            },
        ];

        let preview = build_chunk_preview(7, -7, Dimension::Overworld, &records).unwrap();
        // Sub-chunks -1 and 1 span three layers with the middle one empty.
        assert_eq!(preview.layer_count, 3);
        assert_eq!(preview.size.y, 48);
        assert_eq!(preview.y_base, -16);
        assert_eq!(preview.palette.len(), 2);
    }

    #[test]
    fn duplicate_y_records_resolve_to_the_last_one() {
        let stale = uniform_sub_chunk(0, &["minecraft:stone"]);
        let fresh = uniform_sub_chunk(0, &["minecraft:diamond_block"]);
        let key0 = key(0, 0, 0);
        let records = [
            RawChunkRecord {
                key: key0.clone(),
                payload: stale,
            },
            RawChunkRecord {
                key: key0,
                payload: fresh,
            },
        ];

        let preview = build_chunk_preview(0, 0, Dimension::Overworld, &records).unwrap();
        assert_eq!(preview.palette.len(), 1);
        assert_eq!(preview.palette[0].name, "minecraft:diamond_block");
    }

    #[test]
    fn voxel_mapping_matches_xzy_storage_layout() {
        // Paint a diagonal stripe that is only correct if XZY decoding holds:
        // voxel (x=1,y=2,z=3) must read storage position 1*256+3*16+2=306.
        let mut indices = [0u16; SUBCHUNK_VOLUME];
        indices[306] = 1;
        let payload = packed_sub_chunk(&indices, &["minecraft:air", "minecraft:gold_block"]);
        let records = [RawChunkRecord {
            key: key(0, 0, 0),
            payload,
        }];
        let preview = build_chunk_preview(0, 0, Dimension::Overworld, &records).unwrap();

        // The single gold voxel exposes all six faces as unit quads.
        let unit_quads = preview
            .quads
            .iter()
            .filter(|quad| quad.width == 1 && quad.height == 1)
            .count();
        assert_eq!(unit_quads, 6);

        // Every exposed face belongs to the gold palette entry (slot 1;
        // slot 0 is the air filler used by the packed fixture).
        assert!(preview.quads.iter().all(|quad| quad.palette_index == 1));

        // The pick list contains exactly the painted voxel at (1,2,3).
        assert_eq!(preview.pick_blocks.len(), 1);
        assert_eq!(preview.pick_blocks[0].x, 1);
        assert_eq!(preview.pick_blocks[0].y, 2);
        assert_eq!(preview.pick_blocks[0].z, 3);
    }

    #[test]
    fn rejects_records_from_another_column_or_dimension() {
        let payload = uniform_sub_chunk(0, &["minecraft:stone"]);
        let wrong_key = key(9, 9, 0);
        let records = [RawChunkRecord {
            key: wrong_key,
            payload: payload.clone(),
        }];
        assert!(build_chunk_preview(0, 0, Dimension::Overworld, &records).is_err());

        let nether_payload = uniform_sub_chunk(0, &["minecraft:netherrack"]);
        let nether_key = ChunkKey {
            dimension: Dimension::Nether,
            ..key(0, 0, 0)
        };
        let nether_records = [RawChunkRecord {
            key: nether_key,
            payload: nether_payload,
        }];
        assert!(
            build_chunk_preview(0, 0, Dimension::Nether, &nether_records).is_ok(),
            "matching dimension records are accepted"
        );
    }

    #[test]
    fn rejects_span_beyond_supported_layers() {
        let far_bottom = key(0, 0, -12);
        let far_top = key(0, 0, 12);
        let payload_a = uniform_sub_chunk(0, &["minecraft:stone"]);
        let payload_b = uniform_sub_chunk(0, &["minecraft:grass_block"]);
        let records = [
            RawChunkRecord {
                key: far_bottom,
                payload: payload_a,
            },
            RawChunkRecord {
                key: far_top,
                payload: payload_b,
            },
        ];
        assert!(matches!(
            build_chunk_preview(0, 0, Dimension::Overworld, &records),
            Err(ChunkPreviewError::Decode { .. })
        ));
    }

    #[test]
    fn empty_record_list_is_an_error_not_a_crash() {
        let records: [RawChunkRecord; 0] = [];
        assert!(matches!(
            build_chunk_preview(0, 0, Dimension::Overworld, &records),
            Err(ChunkPreviewError::Decode { .. })
        ));
    }

    #[test]
    fn state_differences_create_distinct_palette_entries() {
        use salp_bedrock_formats::nbt::NbtList;

        let mut open_gate = NbtCompound::new();
        open_gate.insert("name".into(), NbtTag::String("minecraft:oak_door".into()));
        let mut states = NbtCompound::new();
        states.insert("open".into(), NbtTag::Byte(1));
        open_gate.insert("states".into(), NbtTag::Compound(states));
        let closed_gate = {
            let mut compound = NbtCompound::new();
            compound.insert("name".into(), NbtTag::String("minecraft:oak_door".into()));
            let mut states = NbtCompound::new();
            states.insert("open".into(), NbtTag::Byte(0));
            compound.insert("states".into(), NbtTag::Compound(states));
            write_nbt(&compound).unwrap()
        };

        // Uniform storages always map entry zero; craft two layers with the
        // same name but opposite state values through raw payloads.
        let make_payload = |palette_bytes: Vec<u8>| {
            let mut out = vec![8u8, 1, 0u8];
            out.extend_from_slice(&palette_bytes);
            out
        };
        let open_payload = make_payload(write_nbt(&open_gate).unwrap());
        let closed_payload = make_payload(closed_gate);
        let key_low = key(0, 0, 0);
        let key_high = key(0, 0, 1);
        let records = [
            RawChunkRecord {
                key: key_low,
                payload: open_payload,
            },
            RawChunkRecord {
                key: key_high,
                payload: closed_payload,
            },
        ];
        let preview = build_chunk_preview(0, 0, Dimension::Overworld, &records).unwrap();

        assert_eq!(preview.palette.len(), 2);
        assert!(preview
            .palette
            .iter()
            .all(|block| block.name == "minecraft:oak_door"));
        // States survive into the renderer-facing palette.
        let opened = preview
            .palette
            .iter()
            .find(|block| matches!(block.states.get("open"), Some(NbtTag::Byte(1))))
            .expect("open door state kept");
        assert_eq!(opened.states.get("open"), Some(&NbtTag::Byte(1)));
        // Silence unused import warning for NbtList in this scope.
        drop(NbtList {
            element_type: salp_bedrock_formats::nbt::NbtTagType::End,
            values: Vec::new(),
        });
    }

    #[test]
    fn pick_blocks_use_compact_wire_tuples() {
        let records = [RawChunkRecord {
            key: key(0, 0, 0),
            payload: uniform_sub_chunk(0, &["minecraft:stone"]),
        }];
        let preview = build_chunk_preview(0, 0, Dimension::Overworld, &records).unwrap();
        let encoded = serde_json::to_value(preview).unwrap();
        let pick = encoded["pickBlocks"][0].as_array().unwrap();
        assert_eq!(pick.len(), 4);
        assert!(encoded["pickBlocks"][0].get("x").is_none());
    }

    fn block(states: &[(&str, NbtTag)]) -> NbtCompound {
        let states = states
            .iter()
            .map(|(name, value)| ((*name).into(), value.clone()))
            .collect();
        NbtCompound::from_iter([
            ("name".into(), NbtTag::String("minecraft:stone".into())),
            ("states".into(), NbtTag::Compound(states)),
        ])
    }

    fn column_of(blocks: Vec<NbtCompound>) -> RawChunkRecord {
        let sub_chunk = crate::SubChunk {
            version: 9,
            signed_y: Some(-4),
            layers: vec![crate::BlockLayer {
                indices: (0..SUBCHUNK_VOLUME)
                    .map(|at| (at / 16 % blocks.len()) as u16)
                    .collect(),
                palette: blocks,
            }],
        };
        RawChunkRecord {
            key: key(0, 0, -4),
            payload: sub_chunk.encode().unwrap(),
        }
    }

    #[test]
    fn a_height_in_the_record_is_enough() {
        let mut record = column_of(vec![block(&[])]);
        record.key.sub_chunk_index = None;
        let preview = build_chunk_preview(0, 0, Dimension::Overworld, &[record]).unwrap();
        assert_eq!(preview.y_base, -64);
    }

    #[test]
    fn blocks_are_equal_whatever_the_order_of_their_states_but_not_of_other_types() {
        let (a, b) = (("a", NbtTag::Byte(1)), ("b", NbtTag::Int(2)));
        let preview =
            |blocks| build_chunk_preview(0, 0, Dimension::Overworld, &[column_of(blocks)]).unwrap();
        let same = preview(vec![block(&[a.clone(), b.clone()]), block(&[b, a.clone()])]);
        assert_eq!(same.palette.len(), 1);
        assert_eq!(same.quads.len(), 6);
        let other = preview(vec![block(&[a]), block(&[("a", NbtTag::Int(1))])]);
        assert_eq!(other.palette.len(), 2);
    }
}
