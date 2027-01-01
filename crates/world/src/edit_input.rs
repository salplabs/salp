//! Shared conversion for native and browser voxel-edit transport.

use crate::world_edit::WorldPaletteEntry;
use crate::WorldBlockEdit;
use salp_bedrock_formats::McStructureBlock;
use salp_bedrock_formats::NbtStateJsonError;
use salp_protocol::WorldBlockEditInput;

impl TryFrom<&WorldBlockEditInput> for WorldBlockEdit {
    type Error = NbtStateJsonError;

    fn try_from(input: &WorldBlockEditInput) -> Result<Self, Self::Error> {
        // Validate a supplied block even for erase. The old native serde codec
        // rejected malformed states before operation precedence was considered.
        let block = input
            .block
            .as_ref()
            .map(WorldPaletteEntry::try_from)
            .transpose()?;
        let mut edit = Self::new(input.x, input.y, input.z);
        edit.voxel_data = input.voxel_data.clone();
        if input.erase {
            return Ok(edit.erase());
        }
        Ok(match (block, input.palette_index) {
            (Some(block), _) => {
                edit.block = Some(block);
                edit
            }
            (None, Some(index)) => edit.with_index(index),
            (None, None) => edit,
        })
    }
}

impl TryFrom<&salp_protocol::BlockDefinition> for WorldPaletteEntry {
    type Error = NbtStateJsonError;

    fn try_from(input: &salp_protocol::BlockDefinition) -> Result<Self, Self::Error> {
        let block = McStructureBlock::try_from(input)?;
        if let Some(bytes) = &input.palette_nbt {
            use salp_bedrock_formats::{read_nbt, NbtTag, PaletteDecodeMode};
            let mut compound =
                read_nbt(bytes).map_err(|error| NbtStateJsonError::Json(error.to_string()))?;
            let original =
                McStructureBlock::from_palette_compound(&compound, PaletteDecodeMode::Lenient)
                    .map_err(|error| NbtStateJsonError::Json(error.to_string()))?;
            if original.name != block.name || original.version != block.version {
                return Err(NbtStateJsonError::Json(
                    "world palette entry does not match the block".into(),
                ));
            }
            // Rotations can change states without changing the rest of the entry.
            if salp_bedrock_formats::nbt_state_json::compound_to_json(&original.states)
                != salp_bedrock_formats::nbt_state_json::compound_to_json(&block.states)
            {
                compound.insert("states".into(), NbtTag::Compound(block.states));
            }
            return Ok(Self { compound });
        }
        Ok(Self::new(&block.name, block.version, block.states))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use salp_bedrock_formats::NbtTag;
    use serde_json::json;

    fn convert(value: serde_json::Value) -> Result<WorldBlockEdit, NbtStateJsonError> {
        let input: WorldBlockEditInput = serde_json::from_value(value)
            .map_err(|error| NbtStateJsonError::Json(error.to_string()))?;
        WorldBlockEdit::try_from(&input)
    }

    #[test]
    fn primitive_browser_states_use_the_native_state_codec() {
        let edit = convert(json!({"x": -3, "y": 8, "z": 5, "block": {
            "name": "minecraft:stone", "states": {"waterlogged_bit": false,
            "facing_direction": 2, "variant": "stone"}, "version": 18168865
        }}))
        .unwrap();
        let compound = edit.block.unwrap().compound;
        assert_eq!(compound.get("version"), Some(&NbtTag::Int(18168865)));
        let Some(NbtTag::Compound(states)) = compound.get("states") else {
            panic!("states")
        };
        assert_eq!(states.get("waterlogged_bit"), Some(&NbtTag::Byte(0)));
        assert_eq!(states.get("facing_direction"), Some(&NbtTag::Int(2)));
        assert_eq!(states.get("variant"), Some(&NbtTag::String("stone".into())));
    }

    #[test]
    fn precedence_defaults_and_numeric_bounds_are_preserved() {
        let mut payload = json!({"x": 0, "y": 1, "z": 2, "paletteIndex": 7,
            "block": {"name": "minecraft:stone"}});
        let full = convert(payload.clone()).unwrap();
        assert_eq!(full.palette_index, WorldBlockEdit::ANY);
        assert_eq!(
            full.block.unwrap().compound.get("version"),
            Some(&NbtTag::Int(0))
        );
        payload["erase"] = json!(true);
        let erased = convert(payload.clone()).unwrap();
        assert_eq!(
            erased.block.unwrap().compound.get("name"),
            Some(&NbtTag::String("minecraft:air".into()))
        );
        payload.as_object_mut().unwrap().remove("block");
        payload.as_object_mut().unwrap().remove("erase");
        assert_eq!(convert(payload.clone()).unwrap().palette_index, 7);
        payload["paletteIndex"] = json!(65536);
        assert!(convert(payload.clone()).is_err());
        payload["paletteIndex"] = json!(7);
        payload["x"] = json!(2147483648_i64);
        assert!(convert(payload).is_err());
    }

    #[test]
    fn malformed_states_are_rejected_even_when_erase_takes_precedence() {
        for states in [
            json!({"state": null}),
            json!({"state": [false, 2]}),
            json!([]),
        ] {
            assert!(convert(json!({"x": 0, "y": 0, "z": 0, "erase": true,
                "block": {"name": "minecraft:stone", "states": states}}))
            .is_err());
        }
    }
}
