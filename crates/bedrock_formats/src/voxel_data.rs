//! Opaque NBT attachments shared by world and structure clipboards.

use crate::nbt::{read_nbt, NbtCompound, NbtError, NbtList, NbtTag};
pub use salp_protocol::{VoxelCellData, VoxelDataTransform};

const IDENTITY: VoxelDataTransform = VoxelDataTransform {
    xx: 1,
    xz: 0,
    zx: 0,
    zz: 1,
    x: 0,
    y: 0,
    z: 0,
};
const POSITION_KEYS: [&str; 3] = ["Pos", "pos", "Position"];

pub struct DecodedCellData {
    pub position: Option<NbtCompound>,
    pub entities: Vec<NbtCompound>,
}

pub fn decode(data: &VoxelCellData, cell: [i32; 3]) -> Result<DecodedCellData, NbtError> {
    let t = data.transform.unwrap_or(IDENTITY);
    // Only orthogonal quarter turns and mirrors are valid clipboard transforms.
    if [t.xx, t.xz, t.zx, t.zz]
        .iter()
        .any(|v| !(-1..=1).contains(v))
        || t.xx * t.xx + t.xz * t.xz != 1
        || t.zx * t.zx + t.zz * t.zz != 1
        || t.xx * t.zx + t.xz * t.zz != 0
    {
        return Err(NbtError::EncodeTooLarge);
    }
    let mut position = data.position_data.as_deref().map(read_nbt).transpose()?;
    if let Some(position) = &mut position {
        let block = if position.contains_key("block_entity_data") {
            position
                .get_mut("block_entity_data")
                .and_then(NbtTag::as_compound_mut)
        } else if position.contains_key("blockEntityData") {
            position
                .get_mut("blockEntityData")
                .and_then(NbtTag::as_compound_mut)
        } else if position.contains_key("id") || position.contains_key("x") {
            Some(position)
        } else {
            None
        };
        if let Some(block) = block {
            transform_integer_position(block, ["pairx", "pairy", "pairz"], t)?;
            for (key, value) in ["x", "y", "z"].into_iter().zip(cell) {
                block.insert(key.into(), NbtTag::Int(value));
            }
        }
    }
    let entities = data
        .entities
        .iter()
        .map(|bytes| {
            let mut entity = read_nbt(bytes)?;
            if t != IDENTITY {
                transform_entity(&mut entity, t)?;
            }
            // Entities must remain anchored in the edited cell. Otherwise the
            // operation could modify a different chunk without loading its digest.
            if entity_cell(&entity) != Some(cell) {
                return Err(NbtError::EncodeTooLarge);
            }
            Ok(entity)
        })
        .collect::<Result<_, _>>()?;
    Ok(DecodedCellData { position, entities })
}

#[cfg(test)]
thread_local! {
    pub(crate) static ENTITY_READS: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
}

pub fn entity_cell(entity: &NbtCompound) -> Option<[i32; 3]> {
    #[cfg(test)]
    ENTITY_READS.set(ENTITY_READS.get() + 1);
    let (_, position) = entity_position(entity)?;
    if position.values.len() < 3 {
        return None;
    }
    let mut cell = [0; 3];
    for (target, value) in cell.iter_mut().zip(&position.values) {
        let number = number(value)?;
        if !number.is_finite()
            || number.floor() < i32::MIN as f64
            || number.floor() > i32::MAX as f64
        {
            return None;
        }
        *target = number.floor() as i32;
    }
    Some(cell)
}

fn entity_position(entity: &NbtCompound) -> Option<(&'static str, &NbtList)> {
    POSITION_KEYS
        .into_iter()
        .find_map(|key| Some((key, entity.get(key)?.as_list()?)))
}

fn number(value: &NbtTag) -> Option<f64> {
    Some(match value {
        NbtTag::Byte(v) => f64::from(*v),
        NbtTag::Short(v) => f64::from(*v),
        NbtTag::Int(v) => f64::from(*v),
        NbtTag::Long(v) => *v as f64,
        NbtTag::Float(v) => f64::from(*v),
        NbtTag::Double(v) => *v,
        _ => return None,
    })
}

fn set_number(tag: &mut NbtTag, value: f64) {
    *tag = match tag {
        NbtTag::Double(_) => NbtTag::Double(value),
        NbtTag::Float(_) => NbtTag::Float(value as f32),
        NbtTag::Long(_) => NbtTag::Long(value as i64),
        NbtTag::Short(_) => NbtTag::Short(value as i16),
        NbtTag::Byte(_) => NbtTag::Byte(value as i8),
        _ => NbtTag::Int(value as i32),
    };
}

fn transform_integer_position(
    entity: &mut NbtCompound,
    keys: [&str; 3],
    t: VoxelDataTransform,
) -> Result<(), NbtError> {
    let Some(x) = entity.get(keys[0]).and_then(NbtTag::as_i32_coerced) else {
        return Ok(());
    };
    let Some(z) = entity.get(keys[2]).and_then(NbtTag::as_i32_coerced) else {
        return Ok(());
    };
    let x2 = i64::from(t.xx) * i64::from(x) + i64::from(t.xz) * i64::from(z) + i64::from(t.x);
    let z2 = i64::from(t.zx) * i64::from(x) + i64::from(t.zz) * i64::from(z) + i64::from(t.z);
    entity.insert(
        keys[0].into(),
        NbtTag::Int(i32::try_from(x2).map_err(|_| NbtError::EncodeTooLarge)?),
    );
    entity.insert(
        keys[2].into(),
        NbtTag::Int(i32::try_from(z2).map_err(|_| NbtError::EncodeTooLarge)?),
    );
    if let Some(y) = entity.get_mut(keys[1]) {
        if let Some(value) = y.as_i32_coerced() {
            *y = NbtTag::Int(value.checked_add(t.y).ok_or(NbtError::EncodeTooLarge)?);
        }
    }
    Ok(())
}

fn transform_entity(entity: &mut NbtCompound, t: VoxelDataTransform) -> Result<(), NbtError> {
    let anchor = entity_position(entity).map(|(key, _)| key);
    for key in POSITION_KEYS.into_iter().chain(["Motion"]) {
        let Some(list) = entity.get_mut(key).and_then(NbtTag::as_list_mut) else {
            continue;
        };
        if list.values.len() < 3 {
            continue;
        }
        let Some([x, y, z]) = list.values[..3]
            .iter()
            .map(number)
            .collect::<Option<Vec<_>>>()
            .and_then(|v| <Vec<f64> as TryInto<[f64; 3]>>::try_into(v).ok())
        else {
            continue;
        };
        let motion = key == "Motion";
        // Determine the anchor from the source cell before the fractional
        // transform can round a position onto a boundary.
        let target_cell = (anchor == Some(key)).then(|| {
            let [x, y, z] = [x.floor(), y.floor(), z.floor()];
            [
                f64::from(t.xx) * x + f64::from(t.xz) * z + f64::from(t.x),
                y + f64::from(t.y),
                f64::from(t.zx) * x + f64::from(t.zz) * z + f64::from(t.z),
            ]
        });
        // An entity exactly on an integer coordinate is anchored to that
        // block. Keep the anchor in its transformed cell under reflection,
        // rather than moving it across the cell's excluded upper boundary.
        let boundary_x =
            !motion && ((t.xx == -1 && x.fract() == 0.0) || (t.xz == -1 && z.fract() == 0.0));
        let boundary_z =
            !motion && ((t.zx == -1 && x.fract() == 0.0) || (t.zz == -1 && z.fract() == 0.0));
        let [x, y, z] = if motion {
            [x, y, z]
        } else {
            [x - 0.5, y, z - 0.5]
        };
        let values = [
            f64::from(t.xx) * x
                + f64::from(t.xz) * z
                + if motion { 0.0 } else { f64::from(t.x) + 0.5 }
                - if boundary_x { 1.0 } else { 0.0 },
            y + if motion { 0.0 } else { f64::from(t.y) },
            f64::from(t.zx) * x
                + f64::from(t.zz) * z
                + if motion { 0.0 } else { f64::from(t.z) + 0.5 }
                - if boundary_z { 1.0 } else { 0.0 },
        ];
        for (axis, (tag, value)) in list.values.iter_mut().zip(values).enumerate() {
            set_number(tag, value);
            if let (Some(target_cell), NbtTag::Float(rounded)) = (target_cell, tag) {
                let rounded_cell = f64::from(*rounded).floor();
                let cell = target_cell[axis];
                if rounded_cell != cell {
                    let adjacent = if rounded_cell > cell {
                        rounded.next_down()
                    } else {
                        rounded.next_up()
                    };
                    if f64::from(adjacent).floor() != cell {
                        return Err(NbtError::EncodeTooLarge);
                    }
                    *rounded = adjacent;
                }
            }
        }
    }
    for key in ["Rotation", "rotation"] {
        if let Some(yaw) = entity
            .get_mut(key)
            .and_then(NbtTag::as_list_mut)
            .and_then(|v| v.values.first_mut())
        {
            if let Some(value) = number(yaw) {
                let radians = value.to_radians();
                let (x, z) = (-radians.sin(), radians.cos());
                let x2 = f64::from(t.xx) * x + f64::from(t.xz) * z;
                let z2 = f64::from(t.zx) * x + f64::from(t.zz) * z;
                set_number(yaw, (-x2).atan2(z2).to_degrees());
            }
        }
    }
    for keys in [
        ["TileX", "TileY", "TileZ"],
        ["HomePosX", "HomePosY", "HomePosZ"],
    ] {
        transform_integer_position(entity, keys, t)?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{write_nbt, NbtTagType};

    #[test]
    fn paste_keeps_float_positions_just_inside_the_destination_cell() {
        let original = NbtCompound::from_iter([(
            "Pos".into(),
            NbtTag::List(NbtList {
                element_type: NbtTagType::Float,
                values: vec![
                    NbtTag::Float(1.0_f32.next_down()),
                    NbtTag::Float(0.0),
                    NbtTag::Float(0.0),
                ],
            }),
        )]);
        let payload = VoxelCellData {
            entities: vec![write_nbt(&original).unwrap()],
            transform: Some(VoxelDataTransform { x: 2, ..IDENTITY }),
            ..Default::default()
        };
        let pasted = decode(&payload, [2, 0, 0]).unwrap();
        assert_eq!(
            pasted.entities[0]["Pos"].as_list().unwrap().values[0],
            NbtTag::Float(3.0_f32.next_down())
        );
        assert!(decode(&payload, [3, 0, 0]).is_err());

        // Beyond the last consecutive f32 integer, neither neighboring
        // float can safely stand in for the omitted cell.
        let far = VoxelCellData {
            transform: Some(VoxelDataTransform {
                x: 16_777_217,
                ..IDENTITY
            }),
            ..payload
        };
        assert!(decode(&far, [16_777_216, 0, 0]).is_err());
        assert!(decode(&far, [16_777_218, 0, 0]).is_err());

        let mut on_boundary = original;
        on_boundary
            .get_mut("Pos")
            .unwrap()
            .as_list_mut()
            .unwrap()
            .values[0] = NbtTag::Float(0.0);
        let far = VoxelCellData {
            entities: vec![write_nbt(&on_boundary).unwrap()],
            ..far
        };
        assert!(decode(&far, [16_777_216, 0, 0]).is_err());
    }

    #[test]
    fn mirror_keeps_a_float_anchor_when_the_intermediate_reaches_the_cell_edge() {
        let entity = NbtCompound::from_iter([(
            "Pos".into(),
            NbtTag::List(NbtList {
                element_type: NbtTagType::Float,
                values: vec![
                    NbtTag::Float(2.0_f32.powi(-55)),
                    NbtTag::Float(0.0),
                    NbtTag::Float(0.0),
                ],
            }),
        )]);
        let payload = VoxelCellData {
            entities: vec![write_nbt(&entity).unwrap()],
            transform: Some(VoxelDataTransform { xx: -1, ..IDENTITY }),
            ..Default::default()
        };
        let pasted = decode(&payload, [0, 0, 0]).unwrap();
        assert_eq!(
            pasted.entities[0]["Pos"].as_list().unwrap().values[0],
            NbtTag::Float(1.0_f32.next_down())
        );
        assert!(decode(&payload, [1, 0, 0]).is_err());
    }

    #[test]
    fn mirror_keeps_integer_entity_anchors_and_is_reversible() {
        let original = NbtCompound::from_iter([(
            "Pos".into(),
            NbtTag::List(NbtList {
                element_type: NbtTagType::Double,
                values: vec![
                    NbtTag::Double(0.0),
                    NbtTag::Double(0.0),
                    NbtTag::Double(0.0),
                ],
            }),
        )]);
        let transform = VoxelDataTransform {
            xx: -1,
            x: 2,
            ..IDENTITY
        };
        let payload = VoxelCellData {
            entities: vec![write_nbt(&original).unwrap()],
            transform: Some(transform),
            ..Default::default()
        };
        let mirrored = decode(&payload, [2, 0, 0]).unwrap();
        assert_eq!(
            mirrored.entities[0]["Pos"].as_list().unwrap().values[0],
            NbtTag::Double(2.0)
        );
        let payload = VoxelCellData {
            entities: vec![write_nbt(&mirrored.entities[0]).unwrap()],
            transform: Some(transform),
            ..Default::default()
        };
        assert_eq!(decode(&payload, [0, 0, 0]).unwrap().entities[0], original);
    }
}
