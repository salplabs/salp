//! Process-wide ids for distinct block states.
//!
//! Every decoded column names its blocks by id, so regions gather their
//! palettes and mesher classification through flat arrays instead of hashing
//! and comparing block names and states per column.

use std::collections::HashMap;
use std::sync::{OnceLock, RwLock, RwLockReadGuard};

use salp_bedrock_formats::{McStructureBlock, PreparedVoxelPalette};

/// Distinct blocks in first-seen order. Equal blocks share one id, so ids
/// compare like the blocks they name.
///
/// Entries are never removed, by design: ids live in decoded columns and
/// cached regions, so evicting one would invalidate them. Growth is bounded
/// by the distinct block states the process decodes; worlds share the
/// vanilla states and repeat the same few custom ones, so this stays at a few
/// tens of thousands of entries (a few MB, plus a `u32` per entry in each
/// meshing thread's region index) even across many opened worlds.
pub(crate) struct BlockRegistry {
    blocks: Vec<McStructureBlock>,
    by_name: HashMap<String, Vec<u32>>,
    air: Vec<bool>,
    prepared: PreparedVoxelPalette,
}

impl BlockRegistry {
    pub(crate) fn len(&self) -> usize {
        self.blocks.len()
    }

    pub(crate) fn block(&self, id: u32) -> &McStructureBlock {
        &self.blocks[id as usize]
    }

    /// Whether the block is air ([`McStructureBlock::is_air`]).
    pub(crate) fn is_air(&self, id: u32) -> bool {
        self.air[id as usize]
    }

    /// Mesher classification of every block, indexed by id.
    pub(crate) fn prepared(&self) -> &PreparedVoxelPalette {
        &self.prepared
    }

    fn find(&self, block: &McStructureBlock) -> Option<u32> {
        self.by_name
            .get(&block.name)?
            .iter()
            .copied()
            .find(|&id| self.blocks[id as usize] == *block)
    }
}

fn registry() -> &'static RwLock<BlockRegistry> {
    static REGISTRY: OnceLock<RwLock<BlockRegistry>> = OnceLock::new();
    REGISTRY.get_or_init(|| {
        RwLock::new(BlockRegistry {
            blocks: Vec::new(),
            by_name: HashMap::new(),
            air: Vec::new(),
            prepared: PreparedVoxelPalette::new(&[]),
        })
    })
}

/// Read access to every registered block.
pub(crate) fn blocks() -> RwLockReadGuard<'static, BlockRegistry> {
    registry()
        .read()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

/// The id of `block`, registering it when new.
pub(crate) fn intern(block: McStructureBlock) -> u32 {
    if let Some(id) = blocks().find(&block) {
        return id;
    }
    let mut registry = registry()
        .write()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    if let Some(id) = registry.find(&block) {
        return id;
    }
    // Classify before changing anything, so a panic there cannot leave the
    // parallel arrays at different lengths for later readers.
    let prepared = PreparedVoxelPalette::new(std::slice::from_ref(&block));
    let air = block.is_air();
    let id = registry.blocks.len() as u32;
    registry.prepared.append(prepared);
    registry.air.push(air);
    registry
        .by_name
        .entry(block.name.clone())
        .or_default()
        .push(id);
    registry.blocks.push(block);
    id
}
