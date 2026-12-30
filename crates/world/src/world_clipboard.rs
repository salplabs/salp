//! Entity and block-entity records participating in transactional voxel edits.
use crate::world_edit::{GetRecord, WorldBlockEdit, WorldEditError};
use crate::{ChunkKey, ChunkKeyTag, Dimension};
use salp_bedrock_formats::{
    read_nbt, read_nbt_sequence, write_nbt, NbtCompound, NbtTag, VoxelCellData,
};
use salp_syntax::CollectSorted as _;
use std::collections::{BTreeMap, BTreeSet};

type Records = Vec<(Vec<u8>, Vec<u8>)>;

const ACTOR_NAMESPACE: i32 = 0x7fff_fffe;
const ACTOR_COUNTER_KEY: &[u8] = b"salp:clipboard_actor_counter";

fn unique_id(storage: [u8; 8]) -> i64 {
    (i64::from(-ACTOR_NAMESPACE) << 32)
        | i64::from(u32::from_be_bytes(storage[4..].try_into().unwrap()))
}

fn transform_key(data: &VoxelCellData) -> Option<[i32; 7]> {
    data.transform
        .map(|t| [t.xx, t.xz, t.zx, t.zz, t.x, t.y, t.z])
}

fn entity_id(entity: &NbtCompound) -> Option<i64> {
    match entity.get("UniqueID") {
        Some(NbtTag::Long(v)) => Some(*v),
        _ => None,
    }
}

/// Allocations belong to the entire transaction, including all chunk columns.
/// The prepass also lets riding/leash links refer to entities processed later.
pub(crate) struct ActorIdentities {
    initial_next: u32,
    next: u32,
    reserved: BTreeSet<[u8; 8]>,
    occupied_unique: BTreeSet<i64>,
    copied: BTreeMap<([i32; 7], i64), [u8; 8]>,
}

impl ActorIdentities {
    pub(crate) fn prepare(
        get: GetRecord<'_>,
        dimension: i32,
        edits: &[WorldBlockEdit],
    ) -> Result<Self, WorldEditError> {
        let next = match record(get, ACTOR_COUNTER_KEY)? {
            Some(bytes) => u32::from_le_bytes(
                bytes
                    .as_slice()
                    .try_into()
                    .map_err(|_| malformed("invalid clipboard actor counter"))?,
            ),
            None => 1,
        };
        let mut ids = Self {
            initial_next: next,
            next,
            reserved: BTreeSet::new(),
            occupied_unique: BTreeSet::new(),
            copied: BTreeMap::new(),
        };
        let columns: BTreeSet<_> = edits
            .iter()
            .filter(|e| {
                e.voxel_data
                    .as_ref()
                    .is_some_and(|v| !v.entities.is_empty())
            })
            .map(|e| (e.x.div_euclid(16), e.z.div_euclid(16)))
            .into_set();
        for (cx, cz) in columns {
            let column = read_column(get, dimension, cx, cz)?;
            ids.occupied_unique.extend(
                column
                    .legacy
                    .iter()
                    .chain(column.actors.iter().map(|(_, v)| v))
                    .filter_map(entity_id),
            );
        }
        for data in edits.iter().filter_map(|e| e.voxel_data.as_ref()) {
            for bytes in &data.entities {
                if let Some(id) = entity_id(&read_nbt(bytes).map_err(malformed)?) {
                    ids.occupied_unique.insert(id);
                }
            }
        }
        for edit in edits {
            let Some(data) = &edit.voxel_data else {
                continue;
            };
            if transform_key(data).is_none() {
                continue;
            }
            for bytes in &data.entities {
                let entity = read_nbt(bytes).map_err(malformed)?;
                if entity_id(&entity).is_some() {
                    ids.for_entity(get, data, &entity)?;
                }
            }
        }
        Ok(ids)
    }

    pub(crate) fn counter_record(&self) -> Option<(Vec<u8>, Vec<u8>)> {
        (self.next != self.initial_next)
            .then(|| (ACTOR_COUNTER_KEY.to_vec(), self.next.to_le_bytes().to_vec()))
    }

    fn allocate(&mut self, get: GetRecord<'_>) -> Result<[u8; 8], WorldEditError> {
        loop {
            let mut id = [0_u8; 8];
            id[..4].copy_from_slice(&ACTOR_NAMESPACE.to_be_bytes());
            id[4..].copy_from_slice(&self.next.to_be_bytes());
            self.next = self
                .next
                .checked_add(1)
                .ok_or_else(|| malformed("actor identity namespace exhausted"))?;
            let mut key = b"actorprefix".to_vec();
            key.extend_from_slice(&id);
            if !self.occupied_unique.contains(&unique_id(id))
                && self.reserved.insert(id)
                && record(get, &key)?.is_none()
            {
                return Ok(id);
            }
        }
    }

    fn for_entity(
        &mut self,
        get: GetRecord<'_>,
        data: &VoxelCellData,
        entity: &NbtCompound,
    ) -> Result<[u8; 8], WorldEditError> {
        let identity = transform_key(data).zip(entity_id(entity));
        if let Some(key) = identity {
            if let Some(id) = self.copied.get(&key) {
                return Ok(*id);
            }
        }
        let id = self.allocate(get)?;
        if let Some(key) = identity {
            self.copied.insert(key, id);
        }
        Ok(id)
    }

    fn remap_references(&self, data: &VoxelCellData, entity: &mut NbtCompound) {
        let Some(group) = transform_key(data) else {
            return;
        };
        fn visit(
            compound: &mut NbtCompound,
            group: [i32; 7],
            copied: &BTreeMap<([i32; 7], i64), [u8; 8]>,
        ) {
            for (key, value) in compound {
                if matches!(
                    key.as_str(),
                    "entityID"
                        | "EntityID"
                        | "entityId"
                        | "LeasherID"
                        | "OwnerNew"
                        | "OwnerID"
                        | "TargetID"
                        | "LoveCause"
                        | "TargetCaptainID"
                        | "LastHurtBy"
                ) {
                    if let NbtTag::Long(old) = value {
                        if let Some(id) = copied.get(&(group, *old)) {
                            *old = unique_id(*id);
                        }
                    }
                }
                match value {
                    NbtTag::Compound(v) => visit(v, group, copied),
                    NbtTag::List(v) => {
                        for child in &mut v.values {
                            if let NbtTag::Compound(v) = child {
                                visit(v, group, copied);
                            }
                        }
                    }
                    _ => {}
                }
            }
        }
        visit(entity, group, &self.copied);
    }
}

fn malformed(error: impl std::fmt::Display) -> WorldEditError {
    WorldEditError::SubChunkDecode {
        message: format!("voxel attachment: {error}"),
    }
}

fn record(get: GetRecord<'_>, key: &[u8]) -> Result<Option<Vec<u8>>, WorldEditError> {
    get(key).map_err(malformed)
}

fn chunk_key(cx: i32, cz: i32, dim: i32, tag: ChunkKeyTag) -> Result<Vec<u8>, WorldEditError> {
    ChunkKey::build(cx, cz, Dimension::from_raw(dim), tag, None).map_err(malformed)
}

fn digest_key(cx: i32, cz: i32, dim: i32) -> Vec<u8> {
    let mut key = b"digp".to_vec();
    key.extend_from_slice(&cx.to_le_bytes());
    key.extend_from_slice(&cz.to_le_bytes());
    if dim != 0 {
        key.extend_from_slice(&dim.to_le_bytes());
    }
    key
}

fn sequence(bytes: &[u8]) -> Result<Vec<NbtCompound>, WorldEditError> {
    let mut remaining = bytes;
    let mut values = Vec::new();
    while !remaining.is_empty() {
        let (mut next, used) = read_nbt_sequence(remaining, 1).map_err(malformed)?;
        values.append(&mut next);
        remaining = &remaining[used..];
    }
    Ok(values)
}

fn encode_sequence(values: &[NbtCompound]) -> Result<Vec<u8>, WorldEditError> {
    let mut bytes = Vec::new();
    for value in values {
        bytes.extend(write_nbt(value).map_err(malformed)?);
    }
    Ok(bytes)
}

fn block_cell(value: &NbtCompound) -> Option<[i32; 3]> {
    Some([
        value.get("x")?.as_i32_coerced()?,
        value.get("y")?.as_i32_coerced()?,
        value.get("z")?.as_i32_coerced()?,
    ])
}

struct ColumnData {
    blocks: Vec<NbtCompound>,
    legacy: Vec<NbtCompound>,
    actors: Vec<([u8; 8], NbtCompound)>,
    digest: Option<Vec<u8>>,
    legacy_storage: bool,
}

fn read_column(
    get: GetRecord<'_>,
    dim: i32,
    cx: i32,
    cz: i32,
) -> Result<ColumnData, WorldEditError> {
    let blocks = record(get, &chunk_key(cx, cz, dim, ChunkKeyTag::BlockEntity)?)?
        .map(|v| sequence(&v))
        .transpose()?
        .unwrap_or_default();
    let legacy_bytes = record(get, &chunk_key(cx, cz, dim, ChunkKeyTag::Entity)?)?;
    let legacy_storage = legacy_bytes.is_some();
    let legacy = legacy_bytes
        .map(|v| sequence(&v))
        .transpose()?
        .unwrap_or_default();
    let digest = record(get, &digest_key(cx, cz, dim))?;
    let mut actors = Vec::new();
    if let Some(digest) = &digest {
        if digest.len() % 8 != 0 {
            return Err(malformed(
                "actor digest is not a sequence of 8-byte storage keys",
            ));
        }
        for id in digest.as_chunks::<8>().0 {
            let mut key = b"actorprefix".to_vec();
            key.extend_from_slice(id);
            let bytes = record(get, &key)?
                .ok_or_else(|| malformed("actor digest references a missing actor"))?;
            actors.push((*id, read_nbt(&bytes).map_err(malformed)?));
        }
    }
    Ok(ColumnData {
        blocks,
        legacy,
        actors,
        digest,
        legacy_storage,
    })
}

pub(crate) fn read_box_data(
    get: GetRecord<'_>,
    dim: i32,
    min: [i32; 3],
    max: [i32; 3],
) -> Result<BTreeMap<u32, VoxelCellData>, WorldEditError> {
    let mut result: BTreeMap<u32, VoxelCellData> = BTreeMap::new();
    let size_y = (i64::from(max[1]) - i64::from(min[1]) + 1) as u32;
    let size_z = (i64::from(max[2]) - i64::from(min[2]) + 1) as u32;
    let offset = |cell: [i32; 3]| -> Option<u32> {
        if (0..3).any(|i| cell[i] < min[i] || cell[i] > max[i]) {
            return None;
        }
        Some(
            ((cell[0] - min[0]) as u32 * size_y + (cell[1] - min[1]) as u32) * size_z
                + (cell[2] - min[2]) as u32,
        )
    };
    for cx in min[0].div_euclid(16)..=max[0].div_euclid(16) {
        for cz in min[2].div_euclid(16)..=max[2].div_euclid(16) {
            let data = read_column(get, dim, cx, cz)?;
            for block in data.blocks {
                if let Some(index) = block_cell(&block).and_then(offset) {
                    let wrapped = NbtCompound::from_iter([(
                        "block_entity_data".into(),
                        NbtTag::Compound(block),
                    )]);
                    result.entry(index).or_default().position_data =
                        Some(write_nbt(&wrapped).map_err(malformed)?);
                }
            }
            for entity in data
                .legacy
                .into_iter()
                .chain(data.actors.into_iter().map(|(_, v)| v))
            {
                if let Some(index) =
                    salp_bedrock_formats::voxel_data::entity_cell(&entity).and_then(offset)
                {
                    result
                        .entry(index)
                        .or_default()
                        .entities
                        .push(write_nbt(&entity).map_err(malformed)?);
                }
            }
        }
    }
    Ok(result)
}

/// The attachments of each edited cell that has some, as bytes since a NaN is not
/// equal to itself.
fn attachments_by_cell(
    data: &ColumnData,
    edits: &BTreeMap<[i32; 3], &VoxelCellData>,
) -> Result<BTreeMap<[i32; 3], Vec<u8>>, WorldEditError> {
    let entity_cell = salp_bedrock_formats::voxel_data::entity_cell;
    let blocks = data.blocks.iter().map(|v| (block_cell(v), 0, None, v));
    let legacy = data.legacy.iter().map(|v| (entity_cell(v), 1, None, v));
    let actors = data
        .actors
        .iter()
        .map(|(id, v)| (entity_cell(v), 2, Some(id), v));
    let mut cells = BTreeMap::<_, Vec<u8>>::new();
    for (cell, kind, id, value) in blocks.chain(legacy).chain(actors) {
        let Some(cell) = cell.filter(|cell| edits.contains_key(cell)) else {
            continue;
        };
        let bytes = cells.entry(cell).or_default();
        bytes.push(kind);
        bytes.extend(id.into_iter().flatten());
        bytes.extend(write_nbt(value).map_err(malformed)?);
    }
    Ok(cells)
}

/// Rewrites just attachments for explicitly supplied cells. Preparation shares
/// the terrain transaction, so malformed NBT aborts before any database write.
/// Returns the records to write and the cells whose attachments change.
pub(crate) fn prepare_column(
    get: GetRecord<'_>,
    dim: i32,
    cx: i32,
    cz: i32,
    edits: &[&WorldBlockEdit],
    identities: &mut ActorIdentities,
) -> Result<(Records, BTreeSet<[i32; 3]>), WorldEditError> {
    let edits: BTreeMap<[i32; 3], &VoxelCellData> = edits
        .iter()
        .filter_map(|e| e.voxel_data.as_ref().map(|d| ([e.x, e.y, e.z], d)))
        .collect();
    if edits.is_empty() {
        return Ok((Vec::new(), BTreeSet::new()));
    }
    let mut data = read_column(get, dim, cx, cz)?;
    // Compared as bytes, as a NaN is not equal to itself.
    let encode_actors = |actors: &[([u8; 8], NbtCompound)]| {
        let mut bytes = Vec::new();
        for (id, actor) in actors {
            bytes.extend_from_slice(id);
            bytes.extend(write_nbt(actor).map_err(malformed)?);
        }
        Ok::<_, WorldEditError>(bytes)
    };
    let before_blocks = encode_sequence(&data.blocks)?;
    let before_legacy = encode_sequence(&data.legacy)?;
    let before_actors = encode_actors(&data.actors)?;
    let before = attachments_by_cell(&data, &edits)?;
    data.blocks
        .retain(|v| !block_cell(v).is_some_and(|cell| edits.contains_key(&cell)));
    data.legacy.retain(|v| {
        !salp_bedrock_formats::voxel_data::entity_cell(v)
            .is_some_and(|cell| edits.contains_key(&cell))
    });
    data.actors.retain(|(_, v)| {
        !salp_bedrock_formats::voxel_data::entity_cell(v)
            .is_some_and(|cell| edits.contains_key(&cell))
    });
    let mut records = Vec::new();
    // A separate namespace with collision probes avoids overwriting a live
    // actor or depending on wall-clock/randomness in native and WASM hosts.
    for (cell, payload) in &edits {
        let decoded =
            salp_bedrock_formats::voxel_data::decode(payload, *cell).map_err(malformed)?;
        if let Some(mut position) = decoded.position {
            let block = position
                .shift_remove("block_entity_data")
                .or_else(|| position.shift_remove("blockEntityData"));
            let block = block
                .and_then(|v| v.as_compound().cloned())
                .unwrap_or(position);
            data.blocks.push(block);
        }
        for mut entity in decoded.entities {
            if data.digest.is_none() && data.legacy_storage {
                // Legacy worlds retain their storage format.
                if payload.transform.is_some() {
                    let id = identities.for_entity(get, payload, &entity)?;
                    identities.remap_references(payload, &mut entity);
                    entity.insert("UniqueID".into(), NbtTag::Long(unique_id(id)));
                }
                data.legacy.push(entity);
                continue;
            }
            let original_key = if payload.transform.is_none() {
                entity
                    .get("internalComponents")
                    .and_then(NbtTag::as_compound)
                    .and_then(|v| v.get("EntityStorageKeyComponent"))
                    .and_then(NbtTag::as_compound)
                    .and_then(|v| v.get("StorageKey"))
                    .and_then(|v| match v {
                        NbtTag::String(s) => <[u8; 8]>::try_from(s.as_bytes()).ok(),
                        NbtTag::RawString(s) => <[u8; 8]>::try_from(s.as_slice()).ok(),
                        _ => None,
                    })
            } else {
                None
            };
            let assigned = if original_key.is_none() {
                Some(identities.for_entity(get, payload, &entity)?)
            } else {
                None
            };
            identities.remap_references(payload, &mut entity);
            let (id, key) = if let Some(id) = original_key {
                let mut key = b"actorprefix".to_vec();
                key.extend_from_slice(&id);
                if let Some(bytes) = record(get, &key)? {
                    let existing = read_nbt(&bytes).map_err(malformed)?;
                    if salp_bedrock_formats::voxel_data::entity_cell(&existing) != Some(*cell) {
                        return Err(malformed(
                            "restored actor identity belongs to a different cell",
                        ));
                    }
                }
                (id, key)
            } else {
                let id = assigned.unwrap();
                let mut key = b"actorprefix".to_vec();
                key.extend_from_slice(&id);
                (id, key)
            };
            let unique = unique_id(id);
            if original_key.is_none() {
                entity.insert("UniqueID".into(), NbtTag::Long(unique));
            }
            let components = entity
                .entry("internalComponents".into())
                .or_insert_with(|| NbtTag::Compound(NbtCompound::new()));
            let components = components
                .as_compound_mut()
                .ok_or_else(|| malformed("actor internalComponents must be a compound"))?;
            let storage = components
                .entry("EntityStorageKeyComponent".into())
                .or_insert_with(|| NbtTag::Compound(NbtCompound::new()));
            let storage = storage
                .as_compound_mut()
                .ok_or_else(|| malformed("actor storage component must be a compound"))?;
            let bytes = id.to_vec();
            storage.insert(
                "StorageKey".into(),
                match String::from_utf8(bytes) {
                    Ok(v) => NbtTag::String(v),
                    Err(v) => NbtTag::RawString(v.into_bytes()),
                },
            );
            records.push((key, write_nbt(&entity).map_err(malformed)?));
            data.actors.push((id, entity));
        }
    }
    let blocks = encode_sequence(&data.blocks)?;
    if blocks != before_blocks {
        records.push((chunk_key(cx, cz, dim, ChunkKeyTag::BlockEntity)?, blocks));
    }
    let legacy = encode_sequence(&data.legacy)?;
    if legacy != before_legacy {
        records.push((chunk_key(cx, cz, dim, ChunkKeyTag::Entity)?, legacy));
    }
    if encode_actors(&data.actors)? != before_actors {
        let digest = data
            .actors
            .iter()
            .flat_map(|(id, _)| id.iter().copied())
            .collect();
        records.push((digest_key(cx, cz, dim), digest));
    }
    let after = attachments_by_cell(&data, &edits)?;
    let changed: BTreeSet<_> = edits
        .into_keys()
        .filter(|cell| before.get(cell) != after.get(cell))
        .into_set();
    if changed.is_empty() {
        // The records hold the same attachments, at most in another order.
        records.clear();
    }
    Ok((records, changed))
}

#[cfg(test)]
mod tests {
    use super::*;
    use salp_bedrock_formats::{NbtList, NbtTagType, VoxelDataTransform};
    use std::cell::RefCell;

    fn actor(position: [f64; 3]) -> NbtCompound {
        NbtCompound::from_iter([
            ("identifier".into(), NbtTag::String("minecraft:pig".into())),
            ("UniqueID".into(), NbtTag::Long(i64::MAX - 11)),
            ("future_long".into(), NbtTag::Long(i64::MAX)),
            (
                "Pos".into(),
                NbtTag::List(NbtList {
                    element_type: NbtTagType::Double,
                    values: position.map(NbtTag::Double).to_vec(),
                }),
            ),
            (
                "Rotation".into(),
                NbtTag::List(NbtList {
                    element_type: NbtTagType::Float,
                    values: vec![NbtTag::Float(0.0), NbtTag::Float(0.0)],
                }),
            ),
        ])
    }

    fn stone_edit(x: i32, y: i32, z: i32, data: Option<VoxelCellData>) -> WorldBlockEdit {
        let mut edit =
            WorldBlockEdit::new(x, y, z).with_block("minecraft:chest", 1, NbtCompound::new());
        edit.voxel_data = data;
        edit
    }

    #[test]
    fn world_clipboard_roundtrip_preserves_modern_actor_nbt_and_container_inventory() {
        let records = RefCell::new(BTreeMap::<Vec<u8>, Vec<u8>>::new());
        let source = [-17, 64, 0];
        let block = NbtCompound::from_iter([
            ("id".into(), NbtTag::String("Chest".into())),
            ("x".into(), NbtTag::Int(source[0])),
            ("y".into(), NbtTag::Int(source[1])),
            ("z".into(), NbtTag::Int(source[2])),
            (
                "Items".into(),
                NbtTag::List(NbtList {
                    element_type: NbtTagType::Compound,
                    values: vec![NbtTag::Compound(NbtCompound::from_iter([
                        ("Name".into(), NbtTag::String("minecraft:diamond".into())),
                        ("Count".into(), NbtTag::Byte(64)),
                        ("future".into(), NbtTag::Long(i64::MAX)),
                    ]))],
                }),
            ),
            ("SignText".into(), NbtTag::String("§aKeep\nall text".into())),
        ]);
        let id = [0x80, 0, 0, 1, 0, 0, 0, 2];
        let mut entity = actor([-16.75, 64.5, 0.25]);
        entity.insert(
            "internalComponents".into(),
            NbtTag::Compound(NbtCompound::from_iter([(
                "EntityStorageKeyComponent".into(),
                NbtTag::Compound(NbtCompound::from_iter([(
                    "StorageKey".into(),
                    NbtTag::RawString(id.to_vec()),
                )])),
            )])),
        );
        records.borrow_mut().insert(
            chunk_key(-2, 0, 0, ChunkKeyTag::BlockEntity).unwrap(),
            encode_sequence(std::slice::from_ref(&block)).unwrap(),
        );
        records
            .borrow_mut()
            .insert(digest_key(-2, 0, 0), id.to_vec());
        let mut actor_key = b"actorprefix".to_vec();
        actor_key.extend_from_slice(&id);
        records
            .borrow_mut()
            .insert(actor_key.clone(), write_nbt(&entity).unwrap());
        let get = &mut |key: &[u8]| Ok(records.borrow().get(key).cloned());
        let put = &mut |batch: Vec<(Vec<u8>, Vec<u8>)>| {
            records.borrow_mut().extend(batch);
            Ok(())
        };
        crate::apply_edits_to_records(
            get,
            put,
            0,
            &[stone_edit(source[0], source[1], source[2], None)],
        )
        .unwrap();
        let copied = crate::read_blocks(get, 0, source, source).unwrap();
        assert_eq!(
            read_nbt(&copied.voxel_data[&0].entities[0]).unwrap(),
            entity
        );
        let mut payload = copied.voxel_data[&0].clone();
        payload.transform = Some(VoxelDataTransform {
            xx: 1,
            xz: 0,
            zx: 0,
            zz: 1,
            x: 49,
            y: 6,
            z: 16,
        });
        let summary =
            crate::apply_edits_to_records(get, put, 0, &[stone_edit(32, 70, 16, Some(payload))])
                .unwrap();
        assert_eq!(summary.voxels_changed, 1);
        assert_eq!(summary.sub_chunks_touched, 1);
        let pasted = crate::read_blocks(get, 0, [32, 70, 16], [32, 70, 16]).unwrap();
        let position = read_nbt(pasted.voxel_data[&0].position_data.as_ref().unwrap()).unwrap();
        let chest = position["block_entity_data"].as_compound().unwrap();
        assert_eq!(chest["Items"], block["Items"]);
        assert_eq!(chest["SignText"], block["SignText"]);
        assert_eq!(chest["x"], NbtTag::Int(32));
        let pig = read_nbt(&pasted.voxel_data[&0].entities[0]).unwrap();
        assert_eq!(pig["future_long"], NbtTag::Long(i64::MAX));
        assert_ne!(pig["UniqueID"], entity["UniqueID"]);
        assert_eq!(
            pig["Pos"].as_list().unwrap().values,
            [32.25, 70.5, 16.25].map(NbtTag::Double)
        );
        assert_eq!(
            record(get, &actor_key).unwrap().unwrap(),
            write_nbt(&entity).unwrap()
        );
        assert_eq!(record(get, &digest_key(2, 1, 0)).unwrap().unwrap().len(), 8);
        // A cell replacement clears both its block entity and actor digest.
        crate::apply_edits_to_records(
            get,
            put,
            0,
            &[stone_edit(32, 70, 16, Some(VoxelCellData::default()))],
        )
        .unwrap();
        assert!(crate::read_blocks(get, 0, [32, 70, 16], [32, 70, 16])
            .unwrap()
            .voxel_data
            .is_empty());
        // Undo carries original raw attachments without assigning a new identity.
        crate::apply_edits_to_records(
            get,
            put,
            0,
            &[stone_edit(32, 70, 16, Some(pasted.voxel_data[&0].clone()))],
        )
        .unwrap();
        assert_eq!(
            crate::read_blocks(get, 0, [32, 70, 16], [32, 70, 16])
                .unwrap()
                .voxel_data,
            pasted.voxel_data
        );
    }

    #[test]
    fn legacy_entities_and_negative_dimension_columns_are_preserved() {
        let records = RefCell::new(BTreeMap::<Vec<u8>, Vec<u8>>::new());
        let entity = actor([-0.25, 4.5, -16.75]);
        records.borrow_mut().insert(
            chunk_key(-1, -2, 1, ChunkKeyTag::Entity).unwrap(),
            encode_sequence(std::slice::from_ref(&entity)).unwrap(),
        );
        let get = &mut |key: &[u8]| Ok(records.borrow().get(key).cloned());
        let data = crate::read_blocks(get, 1, [-1, 4, -17], [-1, 4, -17]).unwrap();
        assert_eq!(read_nbt(&data.voxel_data[&0].entities[0]).unwrap(), entity);
        assert!(crate::read_blocks(get, 0, [-1, 4, -17], [-1, 4, -17])
            .unwrap()
            .voxel_data
            .is_empty());
    }

    #[test]
    fn copied_entities_across_columns_get_distinct_identities_and_keep_links() {
        let records = RefCell::new(BTreeMap::<Vec<u8>, Vec<u8>>::new());
        let mut rider = actor([0.25, 4.5, 0.25]);
        rider.insert("UniqueID".into(), NbtTag::Long(101));
        rider.insert(
            "LinksTag".into(),
            NbtTag::List(NbtList {
                element_type: NbtTagType::Compound,
                values: vec![NbtTag::Compound(NbtCompound::from_iter([(
                    "entityID".into(),
                    NbtTag::Long(202),
                )]))],
            }),
        );
        let mut mount = actor([16.25, 4.5, 0.25]);
        mount.insert("UniqueID".into(), NbtTag::Long(202));
        mount.insert("LeasherID".into(), NbtTag::Long(101));
        let transform = Some(VoxelDataTransform {
            xx: 1,
            xz: 0,
            zx: 0,
            zz: 1,
            x: 32,
            y: 0,
            z: 0,
        });
        let edits = [
            stone_edit(
                32,
                4,
                0,
                Some(VoxelCellData {
                    entities: vec![write_nbt(&rider).unwrap()],
                    transform,
                    ..Default::default()
                }),
            ),
            stone_edit(
                48,
                4,
                0,
                Some(VoxelCellData {
                    entities: vec![write_nbt(&mount).unwrap()],
                    transform,
                    ..Default::default()
                }),
            ),
        ];
        let get = &mut |key: &[u8]| Ok(records.borrow().get(key).cloned());
        let put = &mut |batch: Vec<(Vec<u8>, Vec<u8>)>| {
            records.borrow_mut().extend(batch);
            Ok(())
        };
        crate::apply_edits_to_records(get, put, 0, &edits).unwrap();
        let first = crate::read_blocks(get, 0, [32, 4, 0], [32, 4, 0]).unwrap();
        let second = crate::read_blocks(get, 0, [48, 4, 0], [48, 4, 0]).unwrap();
        let first = read_nbt(&first.voxel_data[&0].entities[0]).unwrap();
        let second = read_nbt(&second.voxel_data[&0].entities[0]).unwrap();
        assert_ne!(first["UniqueID"], second["UniqueID"]);
        assert_eq!(
            first["LinksTag"].as_list().unwrap().values[0]
                .as_compound()
                .unwrap()["entityID"],
            second["UniqueID"]
        );
        assert_eq!(second["LeasherID"], first["UniqueID"]);
    }

    #[test]
    fn malformed_attachment_rolls_back_terrain_and_all_other_records() {
        let records = RefCell::new(BTreeMap::<Vec<u8>, Vec<u8>>::new());
        let before = records.borrow().clone();
        let mut committed = false;
        let result = crate::apply_edits_to_records(
            &mut |key| Ok(records.borrow().get(key).cloned()),
            &mut |_| {
                committed = true;
                Ok(())
            },
            0,
            &[
                stone_edit(0, 0, 0, None),
                stone_edit(
                    1,
                    0,
                    0,
                    Some(VoxelCellData {
                        entities: vec![vec![255]],
                        ..Default::default()
                    }),
                ),
            ],
        );
        assert!(result.is_err());
        assert!(!committed);
        assert_eq!(*records.borrow(), before);
    }

    #[test]
    fn a_nan_does_not_count_as_a_change() {
        let mut entity = actor([5.5, 64.0, 5.5]);
        entity.insert("Speed".into(), NbtTag::Float(f32::NAN));
        let key = chunk_key(0, 0, 0, ChunkKeyTag::Entity).unwrap();
        let bytes = encode_sequence(&[entity]).unwrap();
        let get = &mut |wanted: &[u8]| Ok((wanted == key).then(|| bytes.clone()));
        let edit = stone_edit(1, 64, 1, Some(VoxelCellData::default()));
        let mut identities = ActorIdentities::prepare(get, 0, std::slice::from_ref(&edit)).unwrap();
        let (records, changed) = prepare_column(get, 0, 0, 0, &[&edit], &mut identities).unwrap();
        assert_eq!((records.len(), changed.len()), (0, 0));
    }

    #[test]
    fn only_cells_whose_attachments_differ_count_as_changed() {
        let records = RefCell::new(BTreeMap::<Vec<u8>, Vec<u8>>::new());
        let id = [0x80, 0, 0, 1, 0, 0, 0, 2];
        let mut pig = actor([1.5, 64.5, 1.5]);
        pig.insert(
            "internalComponents".into(),
            NbtTag::Compound(NbtCompound::from_iter([(
                "EntityStorageKeyComponent".into(),
                NbtTag::Compound(NbtCompound::from_iter([(
                    "StorageKey".into(),
                    NbtTag::RawString(id.to_vec()),
                )])),
            )])),
        );
        let chests = [2, 3].map(|x| {
            NbtCompound::from_iter([
                ("id".into(), NbtTag::String("Chest".into())),
                ("x".into(), NbtTag::Int(x)),
                ("y".into(), NbtTag::Int(64)),
                ("z".into(), NbtTag::Int(1)),
            ])
        });
        records.borrow_mut().extend([
            (
                chunk_key(0, 0, 0, ChunkKeyTag::BlockEntity).unwrap(),
                encode_sequence(&chests).unwrap(),
            ),
            (digest_key(0, 0, 0), id.to_vec()),
            (
                [b"actorprefix".as_slice(), &id].concat(),
                write_nbt(&pig).unwrap(),
            ),
        ]);
        let get = &mut |key: &[u8]| Ok(records.borrow().get(key).cloned());
        let put = &mut |batch: Vec<(Vec<u8>, Vec<u8>)>| {
            records.borrow_mut().extend(batch);
            Ok(())
        };
        let terrain = [1, 2, 3, 4].map(|x| stone_edit(x, 64, 1, None));
        crate::apply_edits_to_records(get, put, 0, &terrain).unwrap();
        let before = records.borrow().clone();

        // The pig and the first chest as they are.
        let data = crate::read_blocks(get, 0, [1, 64, 1], [2, 64, 1])
            .unwrap()
            .voxel_data;
        let restored = [
            stone_edit(1, 64, 1, Some(data[&0].clone())),
            stone_edit(2, 64, 1, Some(data[&1].clone())),
        ];
        let summary = crate::apply_edits_to_records(get, put, 0, &restored).unwrap();
        assert_eq!(summary.voxels_changed, 0);
        assert_eq!(*records.borrow(), before);
        let mut identities = ActorIdentities::prepare(get, 0, &restored).unwrap();
        let edits: Vec<_> = restored.iter().collect();
        let prepared = prepare_column(get, 0, 0, 0, &edits, &mut identities).unwrap();
        assert!(prepared.0.is_empty());

        // Only the second chest goes, as there is nothing in the last cell.
        let [pig_cell, chest_cell] = restored;
        let edits = [
            pig_cell,
            chest_cell,
            stone_edit(3, 64, 1, Some(VoxelCellData::default())),
            stone_edit(4, 64, 1, Some(VoxelCellData::default())),
        ];
        let summary = crate::apply_edits_to_records(get, put, 0, &edits).unwrap();
        assert_eq!(summary.voxels_changed, 1);
        assert_eq!(
            sequence(&records.borrow()[&chunk_key(0, 0, 0, ChunkKeyTag::BlockEntity).unwrap()])
                .unwrap(),
            chests[..1]
        );
        assert_eq!(records.borrow()[&digest_key(0, 0, 0)], id);
    }
}
