//! Compact binary transport for streamed world-column previews.
//!
//! World previews are large, repeated messages. Serializing every quad, pick,
//! palette entry, and block-state field as JSON creates unnecessary text,
//! object, and serde work at the IPC boundary. This format deliberately keeps
//! the wire contract small and explicit; the browser/native adapters decode it
//! into the existing renderer-facing objects.

use salp_bedrock_formats::binary::VoxelMeshLayout;
use thiserror::Error;

use crate::chunk_preview::ChunkPreview;
use crate::world_region::{WorldRegionMesh, WorldRegionPart};
use salp_bedrock_formats::nbt::{NbtCompound, NbtList, NbtTag};

const MAGIC: &[u8; 4] = b"SWP1";
const REGION_MAGIC: &[u8; 4] = b"SWR9";
/// One streamed world-column result before it crosses the IPC boundary.
///
/// The wire encoder borrows the renderer data so callers do not need to clone
/// every decoded preview merely to serialize it.
#[derive(Debug, Clone, Copy)]
pub struct WorldChunkWireOutcome<'a> {
    pub x: i32,
    pub z: i32,
    pub error: Option<&'a str>,
    pub preview: Option<&'a ChunkPreview>,
}

#[derive(Debug)]
pub struct WorldRegionWireOutcome<'a, M = WorldRegionMesh> {
    pub region_x: i32,
    pub region_z: i32,
    pub part: WorldRegionPart,
    pub error: Option<&'a str>,
    pub mesh: Option<&'a M>,
}

// The outcome only borrows its payload, even when the mesh is not Copy.
impl<M> Copy for WorldRegionWireOutcome<'_, M> {}
impl<M> Clone for WorldRegionWireOutcome<'_, M> {
    fn clone(&self) -> Self {
        *self
    }
}

#[derive(Debug, Error)]
pub enum WorldWireError {
    #[error("world preview wire value is too large: {what}")]
    ValueTooLarge { what: &'static str },
    #[error("world preview wire value cannot fit in 16 bits: {what}")]
    ValueDoesNotFitU16 { what: &'static str },
    #[error("world preview wire list contains an incompatible NBT value")]
    NbtListTypeMismatch,
    #[error("world region picks are not sorted by cell")]
    UnsortedPicks,
}

/// Encode streamed column outcomes without JSON or serde serialization.
pub fn encode_world_chunk_outcomes(
    outcomes: &[WorldChunkWireOutcome<'_>],
) -> Result<Vec<u8>, WorldWireError> {
    let mut writer = Writer::default();
    writer.bytes.extend_from_slice(MAGIC);
    writer.world_count(outcomes.len(), "outcome count")?;
    for outcome in outcomes {
        writer.i32(outcome.x);
        writer.i32(outcome.z);
        match (&outcome.error, &outcome.preview) {
            (_, Some(preview)) => {
                writer.u8(2);
                write_preview(&mut writer, preview)?;
            }
            (Some(error), None) => {
                writer.u8(1);
                writer.world_string(error)?;
            }
            (None, None) => {
                writer.u8(1);
                writer.world_string("world preview did not produce a result")?;
            }
        }
    }
    Ok(writer.bytes)
}

pub fn encode_world_region_outcomes(
    outcomes: &[WorldRegionWireOutcome<'_>],
) -> Result<Vec<u8>, WorldWireError> {
    encode_regions(outcomes, Writer::default(), |writer, mesh| {
        write_region_mesh(writer, mesh).map(drop)
    })
}

/// A region payload without the per-request coordinates and status. Retain
/// only these bytes once the meshing worker has finished with the geometry.
#[derive(Debug, PartialEq, Eq)]
pub struct EncodedRegionMesh {
    bytes: Box<[u8]>,
    layout: VoxelMeshLayout,
}

impl EncodedRegionMesh {
    pub fn new(mesh: &WorldRegionMesh) -> Result<Self, WorldWireError> {
        let mut writer = Writer::default();
        let layout = write_region_mesh(&mut writer, mesh)?;
        Ok(Self {
            bytes: writer.bytes.into_boxed_slice(),
            layout,
        })
    }

    pub fn estimated_bytes(&self) -> usize {
        std::mem::size_of_val(self) + self.bytes.len()
    }
}

impl crate::PreviewCacheEntry for std::sync::Arc<EncodedRegionMesh> {
    fn estimated_bytes(&self) -> usize {
        EncodedRegionMesh::estimated_bytes(self)
    }
}

/// Assemble a response in request order from encoded region payloads.
pub fn encode_cached_region_outcomes(
    outcomes: &[WorldRegionWireOutcome<'_, EncodedRegionMesh>],
) -> Result<Vec<u8>, WorldWireError> {
    // The header is eight bytes with up to fourteen per section header
    // and up to four additional bytes to realign its GPU buffers.
    let capacity = 8 + outcomes
        .iter()
        .map(|outcome| 18 + outcome.mesh.map_or(0, |mesh| mesh.bytes.len()))
        .sum::<usize>();
    let writer = Writer {
        bytes: Vec::with_capacity(capacity),
    };
    encode_regions(outcomes, writer, |writer, mesh| {
        mesh.layout.append(writer, &mesh.bytes);
        Ok(())
    })
}

fn encode_regions<M>(
    outcomes: &[WorldRegionWireOutcome<'_, M>],
    mut writer: Writer,
    write_mesh: impl Fn(&mut Writer, &M) -> Result<(), WorldWireError>,
) -> Result<Vec<u8>, WorldWireError> {
    writer.bytes.extend_from_slice(REGION_MAGIC);
    writer.world_count(outcomes.len(), "region outcome count")?;
    for outcome in outcomes {
        writer.i32(outcome.region_x);
        writer.i32(outcome.region_z);
        match outcome.part {
            WorldRegionPart::Whole => writer.u8(0),
            WorldRegionPart::Section(section_y) => {
                writer.u8(1);
                writer.i32(section_y);
            }
            WorldRegionPart::Lod(level) => {
                writer.u8(2);
                writer.u8(level);
            }
        }
        match (&outcome.error, &outcome.mesh) {
            (_, Some(mesh)) => {
                writer.u8(2);
                write_mesh(&mut writer, mesh)?;
            }
            (Some(error), None) => {
                writer.u8(1);
                writer.world_string(error)?;
            }
            (None, None) => {
                writer.u8(1);
                writer.world_string("world region did not produce a result")?;
            }
        }
    }
    Ok(writer.bytes)
}

fn write_region_mesh(
    writer: &mut Writer,
    mesh: &WorldRegionMesh,
) -> Result<VoxelMeshLayout, WorldWireError> {
    writer.world_count(mesh.palette.len(), "region palette count")?;
    for block in &mesh.palette {
        writer.world_string(&block.name)?;
        writer.i32(block.version);
        write_compound(writer, &block.states)?;
    }
    match mesh.bounds {
        Some(bounds) => {
            writer.u8(1);
            for value in bounds {
                writer.i32(value);
            }
        }
        None => writer.u8(0),
    }
    writer.u16(mesh.visibility);
    let layout = salp_bedrock_formats::binary::write_voxel_mesh_with_layout(writer, mesh.buffers())
        .map_err(|what| WorldWireError::ValueTooLarge { what })?;
    // Picks are sorted local keys, so they travel as LEB128 deltas followed
    // by palette indices as narrow as the region palette allows.
    let width: u8 = match mesh.palette.len() {
        0..=0x100 => 1,
        0x101..=0x1_0000 => 2,
        _ => 4,
    };
    writer.u8(width);
    writer.world_count(mesh.pick_columns.len(), "region pick column count")?;
    for column in &mesh.pick_columns {
        writer.i32(column.x);
        writer.i32(column.z);
        writer.i32(column.y_base);
        writer
            .bytes
            .extend_from_slice(&column.layer_count.to_le_bytes());
        writer.world_count(column.picks.len(), "region pick count")?;
        let mut previous = None;
        for pick in &column.picks {
            let key = (pick.y * 16 + pick.z) * 16 + pick.x;
            let delta = match previous {
                Some(previous) if key > previous => key - previous,
                Some(_) => return Err(WorldWireError::UnsortedPicks),
                None => key,
            };
            previous = Some(key);
            write_varint(writer, delta);
        }
        for pick in &column.picks {
            let too_large = || WorldWireError::ValueTooLarge {
                what: "region pick palette index",
            };
            match width {
                1 => writer.u8(u8::try_from(pick.palette_index).map_err(|_| too_large())?),
                2 => writer.world_u16(pick.palette_index, "region pick palette index")?,
                _ => writer.u32(pick.palette_index),
            }
        }
    }
    Ok(layout)
}

fn write_varint(writer: &mut Writer, mut value: u32) {
    while value >= 0x80 {
        writer.u8(value as u8 | 0x80);
        value >>= 7;
    }
    writer.u8(value as u8);
}

fn write_preview(writer: &mut Writer, preview: &ChunkPreview) -> Result<(), WorldWireError> {
    writer.i32(preview.dimension.raw());
    writer.i32(preview.y_base);
    writer.world_count(preview.layer_count as usize, "layer count")?;
    writer.world_count(preview.size.x as usize, "size x")?;
    writer.world_count(preview.size.y as usize, "size y")?;
    writer.world_count(preview.size.z as usize, "size z")?;

    writer.world_count(preview.palette.len(), "palette count")?;
    for block in &preview.palette {
        writer.world_string(&block.name)?;
        writer.i32(block.version);
        write_compound(writer, &block.states)?;
    }

    writer.world_count(preview.quads.len(), "quad count")?;
    for quad in &preview.quads {
        writer.world_u16(quad.x, "quad x")?;
        writer.world_u16(quad.y, "quad y")?;
        writer.world_u16(quad.z, "quad z")?;
        writer.world_u16(quad.width, "quad width")?;
        writer.world_u16(quad.height, "quad height")?;
        writer.world_count(quad.palette_index as usize, "quad palette index")?;
        writer.u8(quad.direction as u8);
    }

    writer.world_count(preview.pick_blocks.len(), "pick count")?;
    for pick in &preview.pick_blocks {
        writer.world_u16(pick.x, "pick x")?;
        writer.world_u16(pick.y, "pick y")?;
        writer.world_u16(pick.z, "pick z")?;
        writer.world_count(pick.palette_index as usize, "pick palette index")?;
    }
    Ok(())
}

fn write_compound(writer: &mut Writer, compound: &NbtCompound) -> Result<(), WorldWireError> {
    writer.world_count(compound.len(), "compound count")?;
    for (key, value) in compound {
        writer.world_string(key)?;
        write_tag(writer, value)?;
    }
    Ok(())
}

fn write_tag(writer: &mut Writer, tag: &NbtTag) -> Result<(), WorldWireError> {
    writer.u8(tag.tag_type() as u8);
    write_tag_payload(writer, tag)
}

fn write_list(writer: &mut Writer, list: &NbtList) -> Result<(), WorldWireError> {
    writer.u8(list.element_type as u8);
    writer.world_count(list.values.len(), "list count")?;
    for value in &list.values {
        if value.tag_type() != list.element_type {
            return Err(WorldWireError::NbtListTypeMismatch);
        }
        write_tag_payload(writer, value)?;
    }
    Ok(())
}

fn write_tag_payload(writer: &mut Writer, tag: &NbtTag) -> Result<(), WorldWireError> {
    match tag {
        NbtTag::Byte(value) => writer.i8(*value),
        NbtTag::Short(value) => writer.i16(*value),
        NbtTag::Int(value) => writer.i32(*value),
        NbtTag::Long(value) => writer.i64(*value),
        NbtTag::Float(value) => writer.f32(*value),
        NbtTag::Double(value) => writer.f64(*value),
        NbtTag::ByteArray(values) => {
            writer.world_count(values.len(), "byte array count")?;
            for value in values {
                writer.i8(*value);
            }
        }
        NbtTag::String(value) => writer.world_string(value)?,
        // Readers only take UTF-8.
        NbtTag::RawString(value) => writer.world_string(&String::from_utf8_lossy(value))?,
        NbtTag::List(list) => write_list(writer, list)?,
        NbtTag::Compound(value) => write_compound(writer, value)?,
        NbtTag::IntArray(values) => {
            writer.world_count(values.len(), "int array count")?;
            for value in values {
                writer.i32(*value);
            }
        }
        NbtTag::LongArray(values) => {
            writer.world_count(values.len(), "long array count")?;
            for value in values {
                writer.i64(*value);
            }
        }
    }
    Ok(())
}

type Writer = salp_bedrock_formats::binary::BinaryWriter;

trait WorldWriterExt {
    fn world_u16(&mut self, value: u32, what: &'static str) -> Result<(), WorldWireError>;
    fn world_count(&mut self, value: usize, what: &'static str) -> Result<(), WorldWireError>;
    fn world_string(&mut self, value: &str) -> Result<(), WorldWireError>;
}

impl WorldWriterExt for Writer {
    fn world_u16(&mut self, value: u32, what: &'static str) -> Result<(), WorldWireError> {
        self.u16(u16::try_from(value).map_err(|_| WorldWireError::ValueDoesNotFitU16 { what })?);
        Ok(())
    }

    fn world_count(&mut self, value: usize, what: &'static str) -> Result<(), WorldWireError> {
        self.u32(u32::try_from(value).map_err(|_| WorldWireError::ValueTooLarge { what })?);
        Ok(())
    }

    fn world_string(&mut self, value: &str) -> Result<(), WorldWireError> {
        self.world_count(value.len(), "string length")?;
        self.bytes.extend_from_slice(value.as_bytes());
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::chunk_preview::ChunkPreview;
    use crate::keys::Dimension;
    use salp_bedrock_formats::nbt::NbtTagType;
    use salp_bedrock_formats::structure::{McStructureBlock, McStructureSize};

    #[test]
    fn binary_preview_has_no_json_object_keys_or_numbers() {
        let preview = ChunkPreview {
            x: 3,
            z: -2,
            dimension: Dimension::Overworld,
            y_base: -64,
            layer_count: 1,
            palette: vec![McStructureBlock::air()],
            quads: Vec::new(),
            pick_blocks: Vec::new(),
            size: McStructureSize {
                x: 16,
                y: 16,
                z: 16,
            },
        };
        let bytes = encode_world_chunk_outcomes(&[WorldChunkWireOutcome {
            x: preview.x,
            z: preview.z,
            error: None,
            preview: Some(&preview),
        }])
        .unwrap();
        assert_eq!(&bytes[..4], MAGIC);
        assert!(!String::from_utf8_lossy(&bytes).contains("paletteIndex"));
        assert!(bytes.len() < 256);
    }

    #[test]
    fn binary_preview_preserves_errors_without_json() {
        let bytes = encode_world_chunk_outcomes(&[WorldChunkWireOutcome {
            x: 0,
            z: 0,
            error: Some("bad sub-chunk"),
            preview: None,
        }])
        .unwrap();
        assert_eq!(&bytes[..4], MAGIC);
        assert!(bytes.ends_with(b"bad sub-chunk"));
    }

    #[test]
    fn region_picks_are_delta_coded() {
        let pick = |x, z, palette_index| salp_bedrock_formats::StructurePickBlock {
            x,
            y: 0,
            z,
            palette_index,
        };
        let mesh = WorldRegionMesh {
            region_x: 0,
            region_z: 0,
            palette: vec![McStructureBlock::air(); 301],
            rects: Vec::new(),
            crosses: Vec::new(),
            positions: Vec::new(),
            faces: Vec::new(),
            groups: Vec::new(),
            model_instances: Vec::new(),
            pick_columns: vec![crate::WorldRegionPickColumn {
                x: 0,
                z: 0,
                y_base: 0,
                layer_count: 1,
                picks: vec![pick(5, 0, 3), pick(6, 0, 257), pick(8, 8, 300)],
            }],
            bounds: None,
            visibility: crate::section_visibility::ALL_FACES_CONNECTED,
        };
        let outcome = |mesh| WorldRegionWireOutcome {
            region_x: 0,
            region_z: 0,
            part: WorldRegionPart::Whole,
            error: None,
            mesh: Some(mesh),
        };
        let bytes = encode_world_region_outcomes(&[outcome(&mesh)]).unwrap();
        let encoded = std::sync::Arc::new(EncodedRegionMesh::new(&mesh).unwrap());
        let cached = WorldRegionWireOutcome {
            region_x: 0,
            region_z: 0,
            part: WorldRegionPart::Whole,
            error: None,
            mesh: Some(encoded.as_ref()),
        };
        assert_eq!(encode_cached_region_outcomes(&[cached]).unwrap(), bytes);
        let direct = outcome(&mesh);
        assert_eq!(
            encode_cached_region_outcomes(&[cached, cached]).unwrap(),
            encode_world_region_outcomes(&[direct, direct]).unwrap()
        );
        let mut cache = crate::RegionMeshCache::new(encoded.estimated_bytes());
        cache.insert(
            crate::Dimension::Overworld,
            0,
            0,
            WorldRegionPart::Whole,
            encoded.clone(),
        );
        assert_eq!(
            cache.bytes(),
            std::mem::size_of_val(encoded.as_ref()) + encoded.bytes.len()
        );
        cache.set_budget(encoded.estimated_bytes() - 1);
        assert!(cache
            .get(crate::Dimension::Overworld, 0, 0, WorldRegionPart::Whole)
            .is_none());
        // Shared with `worldPreviewBinary.test.ts`: keys 5, 6, 136 as deltas,
        // then u16 palette indices 3, 257, 300.
        let picks = [0x05, 0x01, 0x82, 0x01, 0x03, 0x00, 0x01, 0x01, 0x2c, 0x01];
        assert!(bytes.ends_with(&picks));
        assert_eq!(bytes[bytes.len() - picks.len() - 25], 2, "wide palette");

        // Past 65536 entries the indices widen to u32 instead of failing.
        let mut huge = mesh.clone();
        huge.palette = vec![McStructureBlock::air(); 70_000];
        huge.pick_columns[0].picks[2].palette_index = 69_999;
        let bytes = encode_world_region_outcomes(&[outcome(&huge)]).unwrap();
        let mut wide = [0x05, 0x01, 0x82, 0x01].to_vec();
        for index in [3u32, 257, 69_999] {
            wide.extend_from_slice(&index.to_le_bytes());
        }
        assert!(bytes.ends_with(&wide));
        assert_eq!(bytes[bytes.len() - wide.len() - 25], 4, "u32 palette");

        let mut unsorted = mesh.clone();
        unsorted.pick_columns[0].picks.swap(0, 1);
        assert!(matches!(
            EncodedRegionMesh::new(&unsorted),
            Err(WorldWireError::UnsortedPicks)
        ));
        assert!(matches!(
            encode_world_region_outcomes(&[outcome(&unsorted)]),
            Err(WorldWireError::UnsortedPicks)
        ));
    }

    #[test]
    fn strings_that_are_not_utf8_do_not_break_the_reader() {
        // `worldPreviewBinary.ts` fails on any other string, and with it on all
        // columns of the response.
        let bytes = |tag: NbtTag| {
            let nested = NbtTag::List(NbtList {
                element_type: NbtTagType::String,
                values: vec![tag.clone()],
            });
            let states = NbtCompound::from_iter([("a".into(), tag), ("b".into(), nested)]);
            let mut writer = Writer::default();
            write_compound(&mut writer, &states).unwrap();
            writer.bytes
        };
        assert_eq!(
            bytes(NbtTag::RawString(vec![b'a', 0xff, b'b'])),
            bytes(NbtTag::String("a\u{fffd}b".into()))
        );
    }

    #[test]
    fn list_writer_rejects_mixed_nbt_types() {
        let list = NbtList {
            element_type: NbtTagType::Int,
            values: vec![NbtTag::Int(1), NbtTag::Short(2)],
        };
        let mut writer = Writer::default();
        assert!(matches!(
            write_list(&mut writer, &list),
            Err(WorldWireError::NbtListTypeMismatch)
        ));
    }
}
