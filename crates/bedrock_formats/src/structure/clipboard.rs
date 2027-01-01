//! Read and replace per-cell NBT without passing it through renderer JSON.
use super::*;
use crate::VoxelCellData;
use std::collections::BTreeMap;
use std::fmt::NumBuffer;

/// Where `cell` is among the blocks of the box of `size` at `min`.
fn offset_in(cell: [u32; 3], min: [u32; 3], size: [u32; 3]) -> u32 {
    let [x, y, z] = [cell[0] - min[0], cell[1] - min[1], cell[2] - min[2]];
    (x * size[1] + y) * size[2] + z
}

/// Only canonical keys in the original volume belong to blocks.
pub(super) fn position_cell(name: &str, size: McStructureSize) -> Option<[u32; 3]> {
    let index = name.parse::<u32>().ok()?;
    if index.format_into(&mut NumBuffer::new()) != name {
        return None;
    }
    let (rest, z) = (index / size.z, index % size.z);
    let cell = [rest / size.y, rest % size.y, z];
    (cell[0] < size.x).then_some(cell)
}

impl McStructureDocument {
    /// The data of single blocks, by their index as text.
    pub(super) fn position_data(&self) -> Option<&NbtCompound> {
        ["palette", "default", "block_position_data"]
            .iter()
            .try_fold(self.root.get("structure")?.as_compound()?, |tag, name| {
                tag.get(*name)?.as_compound()
            })
    }

    /// The entries of [`position_data`](Self::position_data) from `min` to
    /// `max`, by their offset in that box of `size`, in order.
    fn position_data_in(
        &self,
        min: [u32; 3],
        max: [u32; 3],
        size: [u32; 3],
    ) -> Vec<(u32, &NbtCompound)> {
        let Some(positions) = self.position_data() else {
            return Vec::new();
        };
        let mut buffer = NumBuffer::new();
        let mut found = Vec::new();
        if positions.len() < size.iter().product::<u32>() as usize {
            for (name, tag) in positions {
                let (Some(cell), Some(position)) =
                    (position_cell(name, self.size), tag.as_compound())
                else {
                    continue;
                };
                if (0..3).all(|axis| (min[axis]..=max[axis]).contains(&cell[axis])) {
                    found.push((offset_in(cell, min, size), position));
                }
            }
            found.sort_unstable_by_key(|(offset, _)| *offset);
        } else {
            for x in min[0]..=max[0] {
                for y in min[1]..=max[1] {
                    let row = (x * self.size.y + y) * self.size.z;
                    for z in min[2]..=max[2] {
                        let tag = positions.get((row + z).format_into(&mut buffer));
                        if let Some(position) = tag.and_then(NbtTag::as_compound) {
                            found.push((offset_in([x, y, z], min, size), position));
                        }
                    }
                }
            }
        }
        found
    }

    pub(super) fn changes_metadata(&self, edits: &[StructureEdit]) -> bool {
        let positions = self.position_data().filter(|data| !data.is_empty());
        let mut buffer = NumBuffer::new();
        edits.iter().any(|edit| {
            if edit.voxel_data.is_some() {
                return true;
            }
            let Some(positions) = positions else {
                return false;
            };
            let Ok(index) = self.size.index(edit.x, edit.y, edit.z) else {
                return false;
            };
            edit.layer == StructureLayer::Primary
                && positions.contains_key(index.format_into(&mut buffer))
                && edit.changes_block(&self.palette, self.primary[index])
        })
    }

    pub fn read_blocks(
        &self,
        min: [u32; 3],
        max: [u32; 3],
        layer: StructureLayer,
    ) -> Result<StructureBlockRead, StructureError> {
        self.size.index(min[0], min[1], min[2])?;
        self.size.index(max[0], max[1], max[2])?;
        if min.iter().zip(max).any(|(a, b)| *a > b) {
            return Err(StructureError::InvalidDimensions);
        }
        let size = [
            max[0] - min[0] + 1,
            max[1] - min[1] + 1,
            max[2] - min[2] + 1,
        ];
        if size.iter().map(|v| u64::from(*v)).product::<u64>() > MAX_STRUCTURE_READ_VOLUME as u64 {
            return Err(StructureError::BlockCountTooLarge);
        }
        let mut palette = Vec::with_capacity(self.palette.len() + 1);
        palette.extend_from_slice(&self.palette);
        let air = palette.len() as u32;
        palette.push(McStructureBlock::air());
        let block = |index: i32| u32::try_from(index).unwrap_or(air);
        let mut indices = Vec::with_capacity(size.iter().product::<u32>() as usize);
        for x in min[0]..=max[0] {
            for y in min[1]..=max[1] {
                let row = self.size.index(x, y, min[2])?..self.size.index(x, y, max[2])? + 1;
                let secondary = &self.secondary[row.clone()];
                match layer {
                    StructureLayer::Primary => {
                        let layers = self.primary[row].iter().zip(secondary);
                        indices.extend(layers.map(|(primary, secondary)| {
                            block(if *primary < 0 { *secondary } else { *primary })
                        }));
                    }
                    StructureLayer::Secondary => {
                        indices.extend(secondary.iter().map(|index| block(*index)));
                    }
                }
            }
        }
        let mut result = StructureBlockRead {
            palette,
            indices,
            voxel_data: BTreeMap::new(),
        };
        if layer == StructureLayer::Primary {
            for (offset, position) in self.position_data_in(min, max, size) {
                let data = VoxelCellData {
                    position_data: Some(write_nbt(position)?),
                    ..Default::default()
                };
                result.voxel_data.insert(offset, data);
            }
            for entity in &self.entities.values {
                let Some(entity) = entity.as_compound() else {
                    continue;
                };
                let Some(cell) = crate::voxel_data::entity_cell(entity) else {
                    continue;
                };
                if cell
                    .iter()
                    .zip(min)
                    .any(|(a, b)| i64::from(*a) < i64::from(b))
                    || cell
                        .iter()
                        .zip(max)
                        .any(|(a, b)| i64::from(*a) > i64::from(b))
                {
                    continue;
                }
                let offset = offset_in(cell.map(|v| v as u32), min, size);
                result
                    .voxel_data
                    .entry(offset)
                    .or_default()
                    .entities
                    .push(write_nbt(entity)?);
            }
        }
        Ok(result)
    }
}

impl StructureEdit {
    pub(super) fn changes_block(&self, palette: &[McStructureBlock], previous: i32) -> bool {
        let old = palette.get(previous as usize);
        let new = self
            .block
            .as_ref()
            .or_else(|| palette.get(self.palette_index as usize));
        old.map(|v| &v.name) != new.map(|v| &v.name)
    }

    pub(super) fn apply_clipboard_data(
        &self,
        positions: &mut NbtCompound,
        entities: &mut NbtList,
        index: usize,
        mut data: Option<crate::voxel_data::DecodedCellData>,
    ) {
        if let Some(position) = data.as_mut().and_then(|data| data.position.take()) {
            positions.insert(index.to_string(), NbtTag::Compound(position));
        } else {
            positions.shift_remove(index.format_into(&mut NumBuffer::new()));
        }
        let Some(data) = data else { return };
        if !data.entities.is_empty() {
            entities.element_type = NbtTagType::Compound;
        }
        entities
            .values
            .extend(data.entities.into_iter().map(NbtTag::Compound));
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::VoxelDataTransform;

    #[test]
    fn a_paste_visits_each_existing_entity_once_and_keeps_only_the_last_replacement() {
        let mut document = McStructureDocument::create(
            McStructureSize { x: 128, y: 1, z: 1 },
            McStructureBlock::air(),
        )
        .unwrap();
        let actor = |x: i32, id| {
            NbtCompound::from_iter([
                ("UniqueID".into(), NbtTag::Long(id)),
                (
                    "Pos".into(),
                    NbtTag::List(NbtList {
                        element_type: NbtTagType::Int,
                        values: vec![NbtTag::Int(x), NbtTag::Int(0), NbtTag::Int(0)],
                    }),
                ),
            ])
        };
        document.entities.element_type = NbtTagType::Compound;
        document.entities.values = (0..128)
            .map(|x| NbtTag::Compound(actor(x, i64::from(x))))
            .collect();
        let mut edits: Vec<_> = (0..64)
            .map(|x| StructureEdit {
                x,
                y: 0,
                z: 0,
                layer: StructureLayer::Primary,
                palette_index: 0,
                block: None,
                voxel_data: Some(VoxelCellData::default()),
            })
            .collect();
        let replace = |id| StructureEdit {
            voxel_data: Some(VoxelCellData {
                entities: vec![write_nbt(&actor(0, id)).unwrap()],
                ..Default::default()
            }),
            ..edits[0].clone()
        };
        let replacements = [replace(300), replace(301)];
        edits.extend(replacements);
        crate::voxel_data::ENTITY_READS.set(0);
        document.apply_edits(&edits).unwrap();
        assert_eq!(document.entities.values.len(), 65);
        assert_eq!(document.entities.values[0], NbtTag::Compound(actor(64, 64)));
        assert_eq!(
            document.entities.values[64],
            NbtTag::Compound(actor(0, 301))
        );
        // Two incoming entities are validated, then the original list is filtered.
        assert_eq!(crate::voxel_data::ENTITY_READS.get(), 130);
    }

    #[test]
    fn attachment_history_publishes_local_regions_and_restores_palette_bytes() {
        let document = McStructureDocument::create(
            McStructureSize {
                x: 64,
                y: 64,
                z: 64,
            },
            McStructureBlock::air(),
        )
        .unwrap();
        let original = document.to_bytes().unwrap();
        let mut session = McStructureSession::open(&original).unwrap();
        let patch = session
            .apply_edits_patch(&[StructureEdit {
                x: 8,
                y: 8,
                z: 8,
                palette_index: -1,
                layer: StructureLayer::Primary,
                block: Some(McStructureBlock {
                    name: "demo:chest".into(),
                    states: Default::default(),
                    version: 1,
                }),
                voxel_data: Some(VoxelCellData {
                    position_data: Some(
                        write_nbt(&NbtCompound::from_iter([(
                            "future_data".into(),
                            NbtTag::Long(i64::MAX),
                        )]))
                        .unwrap(),
                    ),
                    ..Default::default()
                }),
            }])
            .unwrap();
        assert!(patch.reset.is_none());
        assert_eq!(patch.regions.len(), 1);
        assert_eq!(patch.voxels.len(), 1);
        assert!(patch.entities.is_some());
        let saved = session.write().unwrap();
        let undo = session.undo_patch().unwrap();
        assert!(undo.reset.is_none());
        assert_eq!(undo.palette_truncate, Some(1));
        assert_eq!(session.write().unwrap(), original);
        let redo = session.redo_patch().unwrap().unwrap();
        assert_eq!(redo.palette_append.len(), 1);
        assert_eq!(session.write().unwrap(), saved);
    }

    #[test]
    fn clipboard_history_preserves_buried_custom_model_instances() {
        let block = |name: &str| McStructureBlock {
            name: name.into(),
            states: Default::default(),
            version: 1,
        };
        let custom = block("demo:container");
        let mut document = McStructureDocument::create(
            McStructureSize { x: 3, y: 3, z: 3 },
            block("minecraft:stone"),
        )
        .unwrap();
        document.set_block(1, 1, 1, custom.clone()).unwrap();
        let mut session = McStructureSession::open(&document.to_bytes().unwrap()).unwrap();
        let assert_model = |regions: &[StructureRegionScene]| {
            let region = &regions[0];
            assert_eq!(region.mesh.model_instances.len(), 1);
            let instance = region.mesh.model_instances[0];
            assert_eq!([instance.x, instance.y, instance.z], [1, 1, 1]);
            assert!(region
                .pick_blocks
                .iter()
                .any(|pick| [pick.x, pick.y, pick.z] == [1, 1, 1]));
            assert!(!region
                .mesh
                .groups
                .iter()
                .any(|group| group.palette_index == instance.palette_index));
        };
        assert_model(&session.scene_snapshot().regions);
        let position = NbtCompound::from_iter([("future_data".into(), NbtTag::Long(i64::MAX))]);
        let payload = VoxelCellData {
            position_data: Some(write_nbt(&position).unwrap()),
            ..Default::default()
        };
        let patch = session
            .apply_edits_patch(&[StructureEdit {
                x: 1,
                y: 1,
                z: 1,
                palette_index: -1,
                layer: StructureLayer::Primary,
                block: Some(custom),
                voxel_data: Some(payload.clone()),
            }])
            .unwrap();
        assert!(patch.reset.is_none());
        assert_model(&patch.regions);
        assert_eq!(
            session
                .read_blocks([1, 1, 1], [1, 1, 1], StructureLayer::Primary)
                .unwrap()
                .voxel_data[&0],
            payload
        );
        assert_model(&session.undo_patch().unwrap().regions);
        assert!(session
            .read_blocks([1, 1, 1], [1, 1, 1], StructureLayer::Primary)
            .unwrap()
            .voxel_data
            .is_empty());
        assert_model(&session.redo_patch().unwrap().unwrap().regions);
        assert_eq!(
            session
                .read_blocks([1, 1, 1], [1, 1, 1], StructureLayer::Primary)
                .unwrap()
                .voxel_data[&0],
            payload
        );
    }

    #[test]
    fn rotated_clipboard_preserves_inventory_signs_entities_and_history() {
        let mut document = McStructureDocument::create(
            McStructureSize { x: 4, y: 2, z: 4 },
            McStructureBlock::air(),
        )
        .unwrap();
        let entity = NbtCompound::from_iter([
            (
                "identifier".into(),
                NbtTag::String("minecraft:armor_stand".into()),
            ),
            (
                "Pos".into(),
                NbtTag::List(NbtList {
                    element_type: NbtTagType::Double,
                    values: vec![
                        NbtTag::Double(0.25),
                        NbtTag::Double(0.5),
                        NbtTag::Double(0.75),
                    ],
                }),
            ),
            (
                "Rotation".into(),
                NbtTag::List(NbtList {
                    element_type: NbtTagType::Float,
                    values: vec![NbtTag::Float(0.0), NbtTag::Float(15.0)],
                }),
            ),
            ("future_actor_id".into(), NbtTag::Long(i64::MAX - 7)),
        ]);
        let block_entity = NbtCompound::from_iter([
            ("id".into(), NbtTag::String("Chest".into())),
            ("x".into(), NbtTag::Int(0)),
            ("y".into(), NbtTag::Int(0)),
            ("z".into(), NbtTag::Int(0)),
            ("pairx".into(), NbtTag::Int(1)),
            ("pairz".into(), NbtTag::Int(0)),
            (
                "Items".into(),
                NbtTag::List(NbtList {
                    element_type: NbtTagType::Compound,
                    values: vec![NbtTag::Compound(NbtCompound::from_iter([
                        ("Name".into(), NbtTag::String("minecraft:diamond".into())),
                        ("Count".into(), NbtTag::Byte(64)),
                        ("custom".into(), NbtTag::Long(i64::MAX)),
                    ]))],
                }),
            ),
            (
                "FrontText".into(),
                NbtTag::Compound(NbtCompound::from_iter([(
                    "Text".into(),
                    NbtTag::String("line 1\n§aline 2".into()),
                )])),
            ),
        ]);
        let position = NbtCompound::from_iter([
            (
                "block_entity_data".into(),
                NbtTag::Compound(block_entity.clone()),
            ),
            (
                "future_position_tag".into(),
                NbtTag::ByteArray(vec![-128, -1, 0, 127]),
            ),
        ]);
        let initial = VoxelCellData {
            position_data: Some(write_nbt(&position).unwrap()),
            entities: vec![write_nbt(&entity).unwrap()],
            ..Default::default()
        };
        document
            .apply_edits(&[StructureEdit {
                x: 0,
                y: 0,
                z: 0,
                palette_index: -1,
                layer: StructureLayer::Primary,
                block: Some(McStructureBlock {
                    name: "minecraft:chest".into(),
                    states: IndexMap::new(),
                    version: 1,
                }),
                voxel_data: Some(initial),
            }])
            .unwrap();
        let bytes = document.to_bytes().unwrap();
        let mut session = McStructureSession::open(&bytes).unwrap();
        let copied = session
            .read_blocks([0, 0, 0], [1, 0, 1], StructureLayer::Primary)
            .unwrap();
        let mut payload = copied.voxel_data[&0].clone();
        payload.transform = Some(VoxelDataTransform {
            xx: 0,
            xz: -1,
            zx: 1,
            zz: 0,
            x: 3,
            y: 1,
            z: 2,
        });
        session
            .apply_edits_patch(&[StructureEdit {
                x: 3,
                y: 1,
                z: 2,
                palette_index: -1,
                layer: StructureLayer::Primary,
                block: Some(McStructureBlock {
                    name: "minecraft:chest".into(),
                    states: IndexMap::new(),
                    version: 1,
                }),
                voxel_data: Some(payload),
            }])
            .unwrap();
        let pasted = session
            .read_blocks([3, 1, 2], [3, 1, 2], StructureLayer::Primary)
            .unwrap();
        let decoded = read_nbt(pasted.voxel_data[&0].position_data.as_ref().unwrap()).unwrap();
        assert_eq!(
            decoded.get("future_position_tag"),
            position.get("future_position_tag")
        );
        let chest = decoded["block_entity_data"].as_compound().unwrap();
        assert_eq!(chest.get("Items"), block_entity.get("Items"));
        assert_eq!(chest.get("FrontText"), block_entity.get("FrontText"));
        assert_eq!(chest.get("x"), Some(&NbtTag::Int(3)));
        assert_eq!(chest.get("pairx"), Some(&NbtTag::Int(3)));
        assert_eq!(chest.get("pairz"), Some(&NbtTag::Int(3)));
        let actor = read_nbt(&pasted.voxel_data[&0].entities[0]).unwrap();
        assert_eq!(actor.get("future_actor_id"), entity.get("future_actor_id"));
        assert_eq!(
            actor["Pos"].as_list().unwrap().values,
            vec![
                NbtTag::Double(3.25),
                NbtTag::Double(1.5),
                NbtTag::Double(2.25)
            ]
        );
        assert_eq!(
            actor["Rotation"].as_list().unwrap().values,
            vec![NbtTag::Float(90.0), NbtTag::Float(15.0)]
        );
        let saved = session.write().unwrap();
        assert!(session.undo_patch().is_some());
        assert_eq!(session.write().unwrap(), bytes);
        assert!(session.redo_patch().unwrap().is_some());
        assert_eq!(session.write().unwrap(), saved);
        let reopened = McStructureSession::open(&saved).unwrap();
        assert_eq!(
            reopened
                .read_blocks([3, 1, 2], [3, 1, 2], StructureLayer::Primary)
                .unwrap()
                .voxel_data,
            pasted.voxel_data
        );
        // Ordinary painting clears the replaced block's data and keeps its
        // resident entity; a single undo restores the exact previous file.
        session
            .apply_edits_patch(&[StructureEdit {
                x: 0,
                y: 0,
                z: 0,
                palette_index: -1,
                layer: StructureLayer::Primary,
                block: Some(McStructureBlock {
                    name: "minecraft:stone".into(),
                    states: IndexMap::new(),
                    version: 1,
                }),
                voxel_data: None,
            }])
            .unwrap();
        let replaced = session
            .read_blocks([0, 0, 0], [0, 0, 0], StructureLayer::Primary)
            .unwrap();
        assert!(replaced.voxel_data[&0].position_data.is_none());
        assert_eq!(replaced.voxel_data[&0].entities.len(), 1);
        session.undo_patch().unwrap();
        assert_eq!(session.write().unwrap(), saved);
    }

    #[test]
    fn the_last_paste_in_a_batch_keeps_its_position_data() {
        let mut document = McStructureDocument::create(
            McStructureSize { x: 1, y: 1, z: 1 },
            McStructureBlock::air(),
        )
        .unwrap();
        let edit = |name: &str, value: Option<i32>| StructureEdit {
            x: 0,
            y: 0,
            z: 0,
            layer: StructureLayer::Primary,
            palette_index: -1,
            block: Some(McStructureBlock {
                name: name.into(),
                states: Default::default(),
                version: 1,
            }),
            voxel_data: value.map(|v| VoxelCellData {
                position_data: Some(
                    write_nbt(&NbtCompound::from_iter([("marker".into(), NbtTag::Int(v))]))
                        .unwrap(),
                ),
                ..Default::default()
            }),
        };
        document
            .apply_edits(&[edit("minecraft:chest", Some(1))])
            .unwrap();
        let paste = edit("minecraft:chest", Some(2));
        let expected = paste.voxel_data.clone().unwrap();
        document
            .apply_edits(&[edit("minecraft:stone", None), paste])
            .unwrap();
        let saved = McStructureSession::open(&document.to_bytes().unwrap()).unwrap();
        let read = saved
            .read_blocks([0; 3], [0; 3], StructureLayer::Primary)
            .unwrap();
        assert_eq!(read.voxel_data.get(&0), Some(&expected));
    }

    #[test]
    fn resizing_does_not_assign_stray_position_data_to_blocks() {
        let mut document = McStructureDocument::create(
            McStructureSize { x: 2, y: 1, z: 1 },
            McStructureBlock::air(),
        )
        .unwrap();
        let positions = child_compound(
            child_compound(
                child_compound(child_compound(&mut document.root, "structure"), "palette"),
                "default",
            ),
            "block_position_data",
        );
        for name in ["1", "01", "2"] {
            let data = NbtCompound::from_iter([("name".into(), NbtTag::String(name.into()))]);
            positions.insert(name.into(), NbtTag::Compound(data));
        }
        let mut session = McStructureSession::open(&document.to_bytes().unwrap()).unwrap();
        let before = session
            .read_blocks([0; 3], [1, 0, 0], StructureLayer::Primary)
            .unwrap();
        assert_eq!(before.voxel_data.len(), 1);
        session
            .resize_snapshot(McStructureSize { x: 3, y: 1, z: 1 })
            .unwrap();
        let resized = McStructureSession::open(&session.write().unwrap()).unwrap();
        let after = resized
            .read_blocks([0; 3], [2, 0, 0], StructureLayer::Primary)
            .unwrap();
        assert_eq!(after.voxel_data, before.voxel_data);
    }

    #[test]
    fn a_box_reads_as_its_single_blocks_do() {
        let size = McStructureSize { x: 3, y: 4, z: 5 };
        let mut document = McStructureDocument::create(size, McStructureBlock::air()).unwrap();
        for index in 0..60 {
            document.primary[index] = index as i32 % 3 - 1;
            document.secondary[index] = index as i32 % 2 - 1;
        }
        document.palette.push(McStructureBlock::air());
        let positions = child_compound(
            child_compound(
                child_compound(child_compound(&mut document.root, "structure"), "palette"),
                "default",
            ),
            "block_position_data",
        );
        // Out of order, and names no block has.
        let names = [
            "59",
            "7",
            "0",
            "33",
            "007",
            "+8",
            "-1",
            "60",
            "4294967303",
            "x",
        ];
        for name in names {
            let data = NbtCompound::from_iter([("name".into(), NbtTag::String(name.into()))]);
            positions.insert(name.into(), NbtTag::Compound(data));
        }
        positions.insert("9".into(), NbtTag::Int(1));
        for layer in [StructureLayer::Primary, StructureLayer::Secondary] {
            for (min, max) in [([0, 0, 0], [2, 3, 4]), ([0, 1, 1], [1, 2, 3])] {
                let read = document.read_blocks(min, max, layer).unwrap();
                let mut offset = 0;
                for x in min[0]..=max[0] {
                    for y in min[1]..=max[1] {
                        for z in min[2]..=max[2] {
                            let one = document.read_blocks([x, y, z], [x, y, z], layer).unwrap();
                            assert_eq!(read.indices[offset as usize], one.indices[0]);
                            assert_eq!(read.voxel_data.get(&offset), one.voxel_data.get(&0));
                            offset += 1;
                        }
                    }
                }
                assert_eq!(read.indices.len(), offset as usize);
            }
        }
        let all = document
            .read_blocks([0, 0, 0], [2, 3, 4], StructureLayer::Primary)
            .unwrap();
        assert!(all.voxel_data.keys().eq(&[0, 7, 33, 59]));
        // The first layer over the second, and then air.
        assert_eq!(all.indices[..6], [2, 0, 1, 0, 0, 1]);
    }

    #[test]
    fn malformed_attachment_aborts_the_whole_structure_batch() {
        let document = McStructureDocument::create(
            McStructureSize { x: 2, y: 1, z: 1 },
            McStructureBlock::air(),
        )
        .unwrap();
        let bytes = document.to_bytes().unwrap();
        let mut session = McStructureSession::open(&bytes).unwrap();
        let edit = |x, data| StructureEdit {
            x,
            y: 0,
            z: 0,
            palette_index: -1,
            layer: StructureLayer::Primary,
            block: Some(McStructureBlock {
                name: "minecraft:stone".into(),
                states: IndexMap::new(),
                version: 1,
            }),
            voxel_data: data,
        };
        assert!(session
            .apply_edits_patch(&[
                edit(0, None),
                edit(
                    1,
                    Some(VoxelCellData {
                        position_data: Some(vec![255]),
                        ..Default::default()
                    })
                )
            ])
            .is_err());
        assert_eq!(session.write().unwrap(), bytes);
        assert!(session.undo_patch().is_none());
    }
}
