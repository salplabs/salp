//! Block-state orientation: Bedrock's direction encodings and how a block's
//! states change when a structure turns about Y or mirrors.
//!
//! One table answers both: each oriented state lists its values and where a
//! quarter turn or a mirror sends each one. Jigsaw assembly applies it here;
//! the IDE applies the same table, exported as
//! `packages/ide-runtime/src/generated/blockStates.json` (regenerate with
//! `SALP_REGENERATE=1 cargo test -p salp_world --test block_state_table`).

use std::sync::LazyLock;

use serde::Serialize;

use crate::{FaceDirection, McStructureBlock, NbtTag};

/// `facing_direction` values in code order: `FACING_DIRECTIONS[code]`.
pub const FACING_DIRECTIONS: [FaceDirection; 6] = [
    FaceDirection::Down,
    FaceDirection::Up,
    FaceDirection::North,
    FaceDirection::South,
    FaceDirection::West,
    FaceDirection::East,
];

/// The Bedrock `facing_direction` code of a direction.
pub fn facing_code(direction: FaceDirection) -> i32 {
    FACING_DIRECTIONS
        .iter()
        .position(|candidate| *candidate == direction)
        .expect("every direction has a facing code") as i32
}

/// The direction a `facing_direction` code names.
pub fn facing_from_code(code: i32) -> Option<FaceDirection> {
    usize::try_from(code)
        .ok()
        .and_then(|code| FACING_DIRECTIONS.get(code).copied())
}

/// The lowercase name a direction state stores (`north`, `up`, …).
pub fn direction_name(direction: FaceDirection) -> &'static str {
    match direction {
        FaceDirection::North => "north",
        FaceDirection::East => "east",
        FaceDirection::South => "south",
        FaceDirection::West => "west",
        FaceDirection::Up => "up",
        FaceDirection::Down => "down",
    }
}

pub fn direction_from_name(name: &str) -> Option<FaceDirection> {
    FACING_DIRECTIONS
        .into_iter()
        .find(|direction| direction_name(*direction) == name)
}

/// One structure transform about the Y axis, as seen from above.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum BlockTransform {
    /// A quarter turn clockwise: north becomes east.
    Rotate,
    /// Mirror along X: east and west swap.
    MirrorX,
    /// Mirror along Z: north and south swap.
    MirrorZ,
}

/// Where `transform` sends a direction; up and down stay.
pub fn transform_direction(direction: FaceDirection, transform: BlockTransform) -> FaceDirection {
    use FaceDirection::{East, North, South, West};
    match (transform, direction) {
        (BlockTransform::Rotate, North) => East,
        (BlockTransform::Rotate, East) => South,
        (BlockTransform::Rotate, South) => West,
        (BlockTransform::Rotate, West) => North,
        (BlockTransform::MirrorX, East) => West,
        (BlockTransform::MirrorX, West) => East,
        (BlockTransform::MirrorZ, North) => South,
        (BlockTransform::MirrorZ, South) => North,
        (_, direction) => direction,
    }
}

/// `direction` turned `quarter_turns` clockwise.
pub fn rotate_direction(direction: FaceDirection, quarter_turns: u8) -> FaceDirection {
    (0..quarter_turns % 4).fold(direction, |direction, _| {
        transform_direction(direction, BlockTransform::Rotate)
    })
}

/// A block-state value as stored: a name or an integer.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(untagged)]
pub enum StateValue {
    Int(i32),
    Name(&'static str),
}

/// A state another state's mapping depends on.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct StateCondition {
    pub state: &'static str,
    pub values: Vec<StateValue>,
}

/// How one oriented state transforms: `rotate[i]` (and each mirror) is the
/// index in `values` that `values[i]` becomes. State names omit the
/// `minecraft:` prefix, which matches either spelling.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StateMapping {
    pub state: &'static str,
    pub values: Vec<StateValue>,
    pub rotate: Vec<usize>,
    pub mirror_x: Vec<usize>,
    pub mirror_z: Vec<usize>,
    /// Only blocks whose name ends with this (`jigsaw`).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub block_suffix: Option<&'static str>,
    /// Only while another state holds one of these values.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub requires: Option<StateCondition>,
}

impl StateMapping {
    fn by(
        state: &'static str,
        values: Vec<StateValue>,
        to: impl Fn(usize, BlockTransform) -> usize,
    ) -> Self {
        let mapped = |transform| {
            (0..values.len())
                .map(|index| to(index, transform))
                .collect()
        };
        Self {
            state,
            rotate: mapped(BlockTransform::Rotate),
            mirror_x: mapped(BlockTransform::MirrorX),
            mirror_z: mapped(BlockTransform::MirrorZ),
            values,
            block_suffix: None,
            requires: None,
        }
    }

    /// A state whose values each name a direction.
    fn directions(state: &'static str, values: &[(StateValue, FaceDirection)]) -> Self {
        Self::by(
            state,
            values.iter().map(|(value, _)| value.clone()).collect(),
            |index, transform| {
                let target = transform_direction(values[index].1, transform);
                values
                    .iter()
                    .position(|(_, direction)| *direction == target)
                    .expect("direction states list a closed set")
            },
        )
    }

    fn named(state: &'static str, directions: &[FaceDirection]) -> Self {
        let values: Vec<_> = directions
            .iter()
            .map(|direction| (StateValue::Name(direction_name(*direction)), *direction))
            .collect();
        Self::directions(state, &values)
    }

    fn coded(state: &'static str, directions: &[FaceDirection]) -> Self {
        let values: Vec<_> = directions
            .iter()
            .enumerate()
            .map(|(code, direction)| (StateValue::Int(code as i32), *direction))
            .collect();
        Self::directions(state, &values)
    }

    fn target(&self, transform: BlockTransform) -> &[usize] {
        match transform {
            BlockTransform::Rotate => &self.rotate,
            BlockTransform::MirrorX => &self.mirror_x,
            BlockTransform::MirrorZ => &self.mirror_z,
        }
    }
}

/// The index of a stored value in `values`.
fn position(values: &[StateValue], value: &NbtTag) -> Option<usize> {
    values
        .iter()
        .position(|candidate| match (candidate, value) {
            (StateValue::Int(expected), NbtTag::Int(actual)) => expected == actual,
            (StateValue::Int(expected), NbtTag::Byte(actual)) => *expected == i32::from(*actual),
            (StateValue::Int(expected), NbtTag::Short(actual)) => *expected == i32::from(*actual),
            (StateValue::Name(expected), NbtTag::String(actual)) => expected == actual,
            _ => false,
        })
}

fn state_of<'a>(block: &'a McStructureBlock, state: &str) -> Option<&'a NbtTag> {
    block
        .states
        .get(state)
        .or_else(|| block.states.get(&format!("minecraft:{state}")))
}

/// Every oriented state Salp transforms.
pub fn state_mappings() -> &'static [StateMapping] {
    static MAPPINGS: LazyLock<Vec<StateMapping>> = LazyLock::new(|| {
        use FaceDirection::{East, North, South, West};
        let horizontal = [North, East, South, West];
        let sign = StateMapping::by(
            "ground_sign_direction",
            (0..16).map(StateValue::Int).collect(),
            // Sixteen steps clockwise from south; a quarter turn is four.
            |index, transform| match transform {
                BlockTransform::Rotate => (index + 4) % 16,
                BlockTransform::MirrorX => (16 - index) % 16,
                BlockTransform::MirrorZ => (24 - index) % 16,
            },
        );
        // Vertical jigsaws point their top along `rotation` (south, west,
        // north, east), which turns clockwise with the piece.
        let mut jigsaw = StateMapping::coded("rotation", &[South, West, North, East]);
        jigsaw.block_suffix = Some("jigsaw");
        jigsaw.requires = Some(StateCondition {
            state: "facing_direction",
            values: vec![StateValue::Int(0), StateValue::Int(1)],
        });
        vec![
            StateMapping::named("cardinal_direction", &horizontal),
            StateMapping::coded("facing_direction", &FACING_DIRECTIONS),
            StateMapping::named("facing_direction", &FACING_DIRECTIONS),
            StateMapping::named("block_face", &FACING_DIRECTIONS),
            StateMapping::named("torch_facing_direction", &horizontal),
            StateMapping::coded("weirdo_direction", &[East, West, South, North]),
            StateMapping::coded("direction", &[South, West, North, East]),
            sign,
            StateMapping::by(
                "pillar_axis",
                vec![
                    StateValue::Name("x"),
                    StateValue::Name("y"),
                    StateValue::Name("z"),
                ],
                |index, transform| match transform {
                    BlockTransform::Rotate => [2, 1, 0][index],
                    BlockTransform::MirrorX | BlockTransform::MirrorZ => index,
                },
            ),
            jigsaw,
        ]
    });
    &MAPPINGS
}

/// `block` with its oriented states transformed; other states stay as authored.
pub fn transform_block(mut block: McStructureBlock, transform: BlockTransform) -> McStructureBlock {
    let mut updates = Vec::new();
    for mapping in state_mappings() {
        if mapping
            .block_suffix
            .is_some_and(|suffix| !block.name.ends_with(suffix))
        {
            continue;
        }
        if mapping.requires.as_ref().is_some_and(|condition| {
            !state_of(&block, condition.state)
                .is_some_and(|value| position(&condition.values, value).is_some())
        }) {
            continue;
        }
        for key in [
            mapping.state.to_owned(),
            format!("minecraft:{}", mapping.state),
        ] {
            let Some(index) = block
                .states
                .get(&key)
                .and_then(|value| position(&mapping.values, value))
            else {
                continue;
            };
            let value = match &mapping.values[mapping.target(transform)[index]] {
                StateValue::Int(value) => match block.states.get(&key) {
                    Some(NbtTag::Byte(_)) => NbtTag::Byte(*value as i8),
                    Some(NbtTag::Short(_)) => NbtTag::Short(*value as i16),
                    _ => NbtTag::Int(*value),
                },
                StateValue::Name(name) => NbtTag::String((*name).to_owned()),
            };
            updates.push((key, value));
        }
    }
    // Conditions read the states as authored, before any changed.
    for (key, value) in updates {
        block.states.insert(key, value);
    }
    block
}

/// `block` turned `quarter_turns` clockwise.
pub fn rotate_block(block: McStructureBlock, quarter_turns: u8) -> McStructureBlock {
    (0..quarter_turns % 4).fold(block, |block, _| {
        transform_block(block, BlockTransform::Rotate)
    })
}

/// The table the IDE applies, as JSON.
pub fn block_state_table() -> serde_json::Value {
    serde_json::json!({
        "facingDirections": FACING_DIRECTIONS.map(direction_name),
        "states": state_mappings(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::NbtCompound;

    fn block(name: &str, states: &[(&str, NbtTag)]) -> McStructureBlock {
        let mut compound = NbtCompound::new();
        for (key, value) in states {
            compound.insert((*key).to_owned(), value.clone());
        }
        McStructureBlock {
            name: name.into(),
            states: compound,
            version: 0,
        }
    }

    fn state(block: &McStructureBlock, key: &str) -> NbtTag {
        block.states.get(key).cloned().unwrap()
    }

    #[test]
    fn facing_codes_round_trip_in_bedrock_order() {
        for (code, direction) in FACING_DIRECTIONS.into_iter().enumerate() {
            assert_eq!(facing_code(direction), code as i32);
            assert_eq!(facing_from_code(code as i32), Some(direction));
            assert_eq!(
                direction_from_name(direction_name(direction)),
                Some(direction)
            );
        }
        assert_eq!(facing_from_code(6), None);
        assert_eq!(facing_from_code(-1), None);
    }

    #[test]
    fn four_quarter_turns_and_double_mirrors_are_identity() {
        for mapping in state_mappings() {
            for index in 0..mapping.values.len() {
                let turned = (0..4).fold(index, |index, _| mapping.rotate[index]);
                assert_eq!(turned, index, "{} rotate", mapping.state);
                assert_eq!(mapping.mirror_x[mapping.mirror_x[index]], index);
                assert_eq!(mapping.mirror_z[mapping.mirror_z[index]], index);
            }
        }
    }

    #[test]
    fn every_oriented_state_turns_with_the_structure() {
        let stairs = block(
            "minecraft:oak_stairs",
            &[
                ("weirdo_direction", NbtTag::Int(0)),
                ("upside_down_bit", NbtTag::Byte(1)),
            ],
        );
        let turned = transform_block(stairs, BlockTransform::Rotate);
        // East turns to south; unrelated states stay.
        assert_eq!(state(&turned, "weirdo_direction"), NbtTag::Int(2));
        assert_eq!(state(&turned, "upside_down_bit"), NbtTag::Byte(1));
        let log = block(
            "minecraft:oak_log",
            &[("pillar_axis", NbtTag::String("x".into()))],
        );
        assert_eq!(
            state(&rotate_block(log, 1), "pillar_axis"),
            NbtTag::String("z".into())
        );
        let sign = block(
            "minecraft:standing_sign",
            &[("ground_sign_direction", NbtTag::Int(1))],
        );
        assert_eq!(
            state(&rotate_block(sign.clone(), 1), "ground_sign_direction"),
            NbtTag::Int(5)
        );
        assert_eq!(
            state(
                &transform_block(sign, BlockTransform::MirrorX),
                "ground_sign_direction"
            ),
            NbtTag::Int(15)
        );
        let torch = block(
            "minecraft:torch",
            &[("torch_facing_direction", NbtTag::String("west".into()))],
        );
        assert_eq!(
            state(&rotate_block(torch, 1), "torch_facing_direction"),
            NbtTag::String("north".into())
        );
        let observer = block(
            "minecraft:observer",
            &[
                ("minecraft:facing_direction", NbtTag::String("north".into())),
                (
                    "minecraft:cardinal_direction",
                    NbtTag::String("west".into()),
                ),
            ],
        );
        let mirrored = transform_block(observer, BlockTransform::MirrorZ);
        assert_eq!(
            state(&mirrored, "minecraft:facing_direction"),
            NbtTag::String("south".into())
        );
        assert_eq!(
            state(&mirrored, "minecraft:cardinal_direction"),
            NbtTag::String("west".into())
        );
        let bed = block("minecraft:bed", &[("direction", NbtTag::Int(0))]);
        assert_eq!(state(&rotate_block(bed, 1), "direction"), NbtTag::Int(1));
    }

    #[test]
    fn only_vertical_jigsaws_turn_their_rotation() {
        let jigsaw = |facing| {
            block(
                "minecraft:jigsaw",
                &[
                    ("facing_direction", NbtTag::Int(facing)),
                    ("rotation", NbtTag::Int(3)),
                ],
            )
        };
        let vertical = rotate_block(jigsaw(1), 1);
        assert_eq!(state(&vertical, "rotation"), NbtTag::Int(0));
        assert_eq!(state(&vertical, "facing_direction"), NbtTag::Int(1));
        let horizontal = rotate_block(jigsaw(2), 1);
        assert_eq!(state(&horizontal, "rotation"), NbtTag::Int(3));
        assert_eq!(state(&horizontal, "facing_direction"), NbtTag::Int(5));
        let mut other = jigsaw(1);
        other.name = "minecraft:stone".into();
        assert_eq!(state(&rotate_block(other, 1), "rotation"), NbtTag::Int(3));
    }
}
