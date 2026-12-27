//! Versioned binary snapshots and incremental patches for retained structure scenes.

use thiserror::Error;

use crate::{
    AdaptiveVoxelBuffer, McStructureBlock, StructureEntityPreview, StructurePickBlock,
    StructureRegionKey, StructureRegionScene, StructureScenePatch, StructureSceneSnapshot,
};

const SNAPSHOT_MAGIC: &[u8; 4] = b"VSS7";
const PATCH_MAGIC: &[u8; 4] = b"VSP8";

#[derive(Debug, Error)]
pub enum StructureWireError {
    #[error("structure scene wire value is too large: {what}")]
    ValueTooLarge { what: &'static str },
    #[error("structure scene mesh is too large: {what}")]
    MeshTooLarge { what: &'static str },
    #[error("structure scene block states could not be encoded: {0}")]
    InvalidStates(#[from] serde_json::Error),
}

pub fn encode_structure_scene_snapshot(
    snapshot: &StructureSceneSnapshot,
) -> Result<Vec<u8>, StructureWireError> {
    let mut writer = Writer::default();
    writer.bytes.extend_from_slice(SNAPSHOT_MAGIC);
    write_snapshot(&mut writer, snapshot)?;
    Ok(writer.bytes)
}

pub fn encode_structure_scene_patch(
    patch: &StructureScenePatch,
) -> Result<Vec<u8>, StructureWireError> {
    let mut writer = Writer::default();
    writer.bytes.extend_from_slice(PATCH_MAGIC);
    writer.u64(patch.generation);
    if let Some(reset) = &patch.reset {
        writer.u8(1);
        write_snapshot(&mut writer, reset)?;
    } else {
        writer.u8(0);
    }
    write_palette(&mut writer, &patch.palette_append)?;

    // Run headers keep dense brush edits compact while retaining explicit
    // primary/secondary values for every changed voxel.
    let mut voxels = patch.voxels.clone();
    voxels.sort_by_key(|voxel| voxel.index);
    let mut runs = Vec::new();
    let mut start = 0;
    while start < voxels.len() {
        let mut end = start + 1;
        while end < voxels.len() && voxels[end].index == voxels[end - 1].index + 1 {
            end += 1;
        }
        runs.push((start, end));
        start = end;
    }
    writer.count(runs.len(), "voxel run count")?;
    for (start, end) in runs {
        writer.u32(voxels[start].index);
        writer.count(end - start, "voxel run length")?;
        for voxel in &voxels[start..end] {
            writer.i32(voxel.primary);
            writer.i32(voxel.secondary);
        }
    }
    write_regions(&mut writer, &patch.regions)?;
    writer.count(patch.removed_regions.len(), "removed region count")?;
    for key in &patch.removed_regions {
        write_region_key(&mut writer, *key);
    }
    writer.u8(u8::from(patch.palette_truncate.is_some()));
    if let Some(length) = patch.palette_truncate {
        writer.u32(length);
    }
    writer.u8(u8::from(patch.entities.is_some()));
    if let Some(entities) = &patch.entities {
        write_entities(&mut writer, entities)?;
    }
    Ok(writer.bytes)
}

fn write_snapshot(
    writer: &mut Writer,
    snapshot: &StructureSceneSnapshot,
) -> Result<(), StructureWireError> {
    writer.u64(snapshot.generation);
    writer.u32(snapshot.size.x);
    writer.u32(snapshot.size.y);
    writer.u32(snapshot.size.z);
    write_palette(writer, &snapshot.palette)?;
    write_voxels(writer, &snapshot.primary)?;
    write_voxels(writer, &snapshot.secondary)?;
    write_regions(writer, &snapshot.regions)?;
    write_entities(writer, &snapshot.entities)
}

fn write_palette(
    writer: &mut Writer,
    palette: &[McStructureBlock],
) -> Result<(), StructureWireError> {
    writer.count(palette.len(), "palette count")?;
    for block in palette {
        writer.string(&block.name)?;
        writer.i32(block.version);
        // Same plain JSON states as every other wire path (`facing_direction: 2`,
        // not `{"Int": 2}`), so editors can read and send them back unchanged.
        let states = serde_json::to_vec(&crate::nbt_state_json::compound_to_json(&block.states))?;
        writer.count(states.len(), "block state bytes")?;
        writer.bytes.extend_from_slice(&states);
    }
    Ok(())
}

fn write_voxels(
    writer: &mut Writer,
    voxels: &AdaptiveVoxelBuffer,
) -> Result<(), StructureWireError> {
    match voxels {
        AdaptiveVoxelBuffer::U8(values) => {
            writer.u8(1);
            writer.count(values.len(), "u8 voxel count")?;
            writer.bytes.extend_from_slice(values);
        }
        AdaptiveVoxelBuffer::U16(values) => {
            writer.u8(2);
            writer.count(values.len(), "u16 voxel count")?;
            writer.align(2);
            for value in values {
                writer.bytes.extend_from_slice(&value.to_le_bytes());
            }
        }
        AdaptiveVoxelBuffer::U32(values) => {
            writer.u8(4);
            writer.count(values.len(), "u32 voxel count")?;
            writer.align(4);
            for value in values {
                writer.u32(*value);
            }
        }
    }
    Ok(())
}

fn write_regions(
    writer: &mut Writer,
    regions: &[StructureRegionScene],
) -> Result<(), StructureWireError> {
    writer.count(regions.len(), "region count")?;
    for region in regions {
        write_region_key(writer, region.key);
        for mesh in [&region.mesh, &region.secondary_mesh] {
            crate::binary::write_voxel_mesh(writer, mesh.into())
                .map_err(|what| StructureWireError::MeshTooLarge { what })?;
        }
        writer.align(4);
        write_picks(writer, &region.pick_blocks)?;
        write_picks(writer, &region.secondary_pick_blocks)?;
    }
    Ok(())
}

fn write_region_key(writer: &mut Writer, key: StructureRegionKey) {
    writer.u32(key.x);
    writer.u32(key.y);
    writer.u32(key.z);
}

fn write_picks(
    writer: &mut Writer,
    picks: &[StructurePickBlock],
) -> Result<(), StructureWireError> {
    writer.count(picks.len(), "pick count")?;
    for pick in picks {
        writer.u32(pick.x);
        writer.u32(pick.y);
        writer.u32(pick.z);
        writer.u32(pick.palette_index);
    }
    Ok(())
}

fn write_entities(
    writer: &mut Writer,
    entities: &[StructureEntityPreview],
) -> Result<(), StructureWireError> {
    writer.count(entities.len(), "entity count")?;
    for entity in entities {
        writer.string(&entity.identifier)?;
        for value in entity.position {
            writer.f32(value);
        }
        if let Some(rotation) = entity.rotation {
            writer.u8(1);
            writer.f32(rotation[0]);
            writer.f32(rotation[1]);
        } else {
            writer.u8(0);
        }
    }
    Ok(())
}

type Writer = crate::binary::BinaryWriter;

impl Writer {
    fn count(&mut self, value: usize, what: &'static str) -> Result<(), StructureWireError> {
        self.u32(u32::try_from(value).map_err(|_| StructureWireError::ValueTooLarge { what })?);
        Ok(())
    }

    fn string(&mut self, value: &str) -> Result<(), StructureWireError> {
        self.count(value.len(), "string bytes")?;
        self.bytes.extend_from_slice(value.as_bytes());
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{McStructureDocument, McStructureSession, McStructureSize};

    #[test]
    fn snapshot_and_patch_headers_are_versioned() {
        let document = McStructureDocument::create(
            McStructureSize { x: 1, y: 1, z: 1 },
            McStructureBlock::air(),
        )
        .unwrap();
        let mut session = McStructureSession::open(&document.to_bytes().unwrap()).unwrap();
        let snapshot = session.scene_snapshot();
        assert_eq!(
            &encode_structure_scene_snapshot(&snapshot).unwrap()[..4],
            SNAPSHOT_MAGIC
        );
        let patch = session.apply_edits_patch(&[]).unwrap();
        assert_eq!(
            &encode_structure_scene_patch(&patch).unwrap()[..4],
            PATCH_MAGIC
        );
    }

    #[test]
    fn palette_states_use_plain_json_values() {
        let mut states = crate::NbtCompound::new();
        states.insert("facing_direction".into(), crate::NbtTag::Int(5));
        states.insert("open_bit".into(), crate::NbtTag::Byte(1));
        let mut writer = Writer::default();
        write_palette(
            &mut writer,
            &[McStructureBlock {
                name: "minecraft:jigsaw".into(),
                states,
                version: 1,
            }],
        )
        .unwrap();
        let encoded = String::from_utf8_lossy(&writer.bytes);
        assert!(encoded.contains(r#"{"facing_direction":5,"open_bit":true}"#));
    }
}
