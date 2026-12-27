//! Protocol input conversion for structure-owned types.

use crate::nbt_state_json::{object_to_compound, NbtStateJsonError};
use crate::McStructureBlock;
use salp_protocol::BlockDefinition;

impl TryFrom<&BlockDefinition> for McStructureBlock {
    type Error = NbtStateJsonError;

    fn try_from(block: &BlockDefinition) -> Result<Self, Self::Error> {
        Ok(Self {
            name: block.name.clone(),
            states: object_to_compound(&block.states)?,
            version: block.version,
        })
    }
}

impl TryFrom<&salp_protocol::StructureEditInput> for crate::StructureEdit {
    type Error = NbtStateJsonError;

    fn try_from(input: &salp_protocol::StructureEditInput) -> Result<Self, Self::Error> {
        Ok(Self {
            x: input.x,
            y: input.y,
            z: input.z,
            palette_index: input.palette_index,
            layer: input.layer,
            voxel_data: input.voxel_data.clone(),
            block: input
                .block
                .as_ref()
                .map(McStructureBlock::try_from)
                .transpose()?,
        })
    }
}
