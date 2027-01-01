//! Transactional block edits against a world's LevelDB database (M4).
//!
//! Edits arrive as world-space `(x, y, z)` writes grouped by chunk column.
//! Each affected sub-chunk is decoded once, its primary layer palette is
//! extended with any new block identifiers, the voxels are patched, and the
//! record is re-encoded. The whole batch is then committed at once, see
//! [`crate::db_files`]. Records that fail validation abort the entire batch
//! before anything is written, so unsupported chunks are never half-updated.

use crate::error::WorldError;
use crate::keys::ChunkKeyTag;
use crate::subchunk::{SubChunk, SubChunkError, SUBCHUNK_AXIS};
#[cfg(not(target_arch = "wasm32"))]
use crate::world_db::WorldDb;
use salp_bedrock_formats::nbt::NbtCompound;
use std::collections::{BTreeMap, HashMap};

/// Highest Y coordinate accepted for edit targets; Bedrock worlds span far
/// more than one column of sub-chunks but unbounded input must be rejected.
const MAX_BLOCK_Y: i32 = (i8::MAX as i32 + 1) * SUBCHUNK_AXIS as i32 - 1;
const MIN_BLOCK_Y: i32 = (i8::MIN as i32) * SUBCHUNK_AXIS as i32;

/// One pending voxel change in world coordinates.
#[derive(Debug, Clone, PartialEq)]
pub struct WorldBlockEdit {
    pub x: i32,
    pub y: i32,
    pub z: i32,
    /// Palette index into the sub-chunk's existing palette, or [`Self::ANY`]
    /// with `block` set to intern a new entry.
    pub palette_index: u16,
    pub block: Option<WorldPaletteEntry>,
    pub voxel_data: Option<salp_bedrock_formats::VoxelCellData>,
}

impl WorldBlockEdit {
    /// Palette sentinel meaning "intern `block` into the palette first".
    pub const ANY: u16 = u16::MAX;

    pub fn new(x: i32, y: i32, z: i32) -> Self {
        Self {
            x,
            y,
            z,
            palette_index: Self::ANY,
            block: None,
            voxel_data: None,
        }
    }

    /// Place an existing palette entry without touching the palette.
    #[must_use]
    pub fn with_index(mut self, palette_index: u16) -> Self {
        self.palette_index = palette_index;
        self
    }

    /// Place (or replace) this block definition, interning it if needed.
    ///
    /// An entry already holding the same `name`/`version`/`states` reuses its
    /// palette slot; otherwise the compound is appended.
    #[must_use]
    pub fn with_block(mut self, name: &str, version: i32, states: NbtCompound) -> Self {
        self.palette_index = Self::ANY;
        self.block = Some(WorldPaletteEntry::new(name, version, states));
        self
    }

    /// Erase the voxel by placing air.
    #[must_use]
    pub fn erase(self) -> Self {
        self.with_block(
            "minecraft:air",
            salp_bedrock_formats::CURRENT_STRUCTURE_FORMAT_VERSION,
            NbtCompound::new(),
        )
    }
}

/// A full palette entry as stored in sub-chunk NBT (unknown tags preserved).
#[derive(Debug, Clone, PartialEq)]
pub struct WorldPaletteEntry {
    pub compound: NbtCompound,
}

impl WorldPaletteEntry {
    pub(crate) fn new(name: &str, version: i32, states: NbtCompound) -> Self {
        let mut compound = NbtCompound::new();
        compound.insert(
            "name".into(),
            salp_bedrock_formats::nbt::NbtTag::String(name.into()),
        );
        compound.insert(
            "states".into(),
            salp_bedrock_formats::nbt::NbtTag::Compound(states),
        );
        compound.insert(
            "version".into(),
            salp_bedrock_formats::nbt::NbtTag::Int(version),
        );
        Self { compound }
    }
}

/// Outcome summary returned after a committed batch.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WorldEditSummary {
    /// Distinct sub-chunk records rewritten.
    pub sub_chunks_touched: usize,
    /// Number of voxel positions changed (deduped per position).
    pub voxels_changed: usize,
}

impl From<WorldEditSummary> for salp_protocol::WorldEditSummary {
    fn from(summary: WorldEditSummary) -> Self {
        Self {
            sub_chunks_touched: summary.sub_chunks_touched,
            voxels_changed: summary.voxels_changed,
        }
    }
}

impl From<salp_protocol::WorldEditSummary> for WorldEditSummary {
    fn from(summary: salp_protocol::WorldEditSummary) -> Self {
        Self {
            sub_chunks_touched: summary.sub_chunks_touched,
            voxels_changed: summary.voxels_changed,
        }
    }
}

/// Record read/write failures surfaced by edit-engine callbacks.
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
#[error("{0}")]
pub struct WorldEditRecordError(pub String);

impl From<crate::error::WorldError> for WorldEditRecordError {
    fn from(error: crate::error::WorldError) -> Self {
        Self(error.to_string())
    }
}

/// Errors raised while preparing or committing a world edit batch.
#[derive(Debug, Clone, PartialEq, thiserror::Error)]
pub enum WorldEditError {
    #[error("edit at ({x}, {y}, {z}) is outside the supported world volume")]
    CoordinateOutOfRange { x: i32, y: i32, z: i32 },
    #[error("palette index {index} does not exist in the targeted sub-chunk")]
    PaletteIndexOutOfRange { index: u16 },
    #[error("targeted sub-chunk could not be decoded: {message}")]
    SubChunkDecode { message: String },
    #[error("re-encoded sub-chunk failed validation: {message}")]
    SubChunkEncode { message: String },
    #[error("the world database failed: {message}")]
    Recovery { message: String },
}

impl From<SubChunkError> for WorldEditError {
    fn from(error: SubChunkError) -> Self {
        match error {
            SubChunkError::PaletteIndexOutOfRange { index } => Self::PaletteIndexOutOfRange {
                index: index as u16,
            },
            other => Self::SubChunkDecode {
                message: other.to_string(),
            },
        }
    }
}

/// Preserve caller errors from edit preparation without guessing an I/O phase.
/// Recovery is also used for reads and snapshot writes, so it does not imply
/// a failed rollback or a source-world commit.
impl From<WorldEditError> for salp_protocol::HostError {
    fn from(error: WorldEditError) -> Self {
        use salp_protocol::{ErrorCode, HostError};
        let message = error.to_string();
        let code = match &error {
            WorldEditError::CoordinateOutOfRange { .. }
            | WorldEditError::PaletteIndexOutOfRange { .. } => ErrorCode::InvalidInput,
            WorldEditError::SubChunkDecode { .. }
            | WorldEditError::SubChunkEncode { .. }
            | WorldEditError::Recovery { .. } => ErrorCode::Internal,
        };
        let causes = match error {
            WorldEditError::SubChunkDecode { message }
            | WorldEditError::SubChunkEncode { message }
            | WorldEditError::Recovery { message } => vec![message],
            _ => Vec::new(),
        };
        HostError::new(code, message).with_causes(causes)
    }
}

impl From<WorldEditError> for WorldError {
    fn from(error: WorldEditError) -> Self {
        WorldError::Io {
            path: std::path::PathBuf::from("world-edit"),
            message: error.to_string(),
        }
    }
}

/// A prepared, validated batch: re-encoded payloads keyed by raw LevelDB key.
struct PreparedBatch {
    records: Vec<(Vec<u8>, Vec<u8>)>,
    summary: WorldEditSummary,
}

/// Record source used by the edit engine's prepare phase.
pub type GetRecord<'a> =
    &'a mut dyn FnMut(&[u8]) -> std::result::Result<Option<Vec<u8>>, WorldEditRecordError>;

/// Group edits by chunk column, resolve palettes, decode + patch + re-encode
/// each affected sub-chunk. Fails before writing anything on any error.
///
/// `get_record` abstracts over the record source: the desktop engine reads
/// through its owner thread, the web snapshot reads through an in-memory
/// LevelDB instance.
fn prepare_edits(
    get_record: GetRecord<'_>,
    dimension_raw: i32,
    edits: &[WorldBlockEdit],
) -> std::result::Result<PreparedBatch, WorldEditError> {
    // Keep the common single-cell path in a separately compiled body so its
    // palette loop contains neither interner setup nor a per-edit mode branch.
    if edits.len() <= 4 {
        prepare_edits_with_interning::<false>(get_record, dimension_raw, edits)
    } else {
        prepare_edits_with_interning::<true>(get_record, dimension_raw, edits)
    }
}

fn prepare_edits_with_interning<const INTERN_BATCHES: bool>(
    get_record: GetRecord<'_>,
    dimension_raw: i32,
    edits: &[WorldBlockEdit],
) -> std::result::Result<PreparedBatch, WorldEditError> {
    // Group by column preserving order; BTreeMap keeps key construction
    // deterministic across runs.
    let mut by_column: BTreeMap<(i32, i32), Vec<&WorldBlockEdit>> = BTreeMap::new();
    for edit in edits {
        if !(MIN_BLOCK_Y..=MAX_BLOCK_Y).contains(&edit.y) {
            return Err(WorldEditError::CoordinateOutOfRange {
                x: edit.x,
                y: edit.y,
                z: edit.z,
            });
        }
        by_column
            .entry((floor_div(edit.x, 16), floor_div(edit.z, 16)))
            .or_default()
            .push(edit);
    }

    let mut identities =
        crate::world_clipboard::ActorIdentities::prepare(get_record, dimension_raw, edits)?;
    let mut records = Vec::new();
    let mut voxels_changed = 0;
    let mut sub_chunks_touched = 0;
    for ((cx, cz), column_edits) in by_column {
        let (attachment_records, changed_attachments) = crate::world_clipboard::prepare_column(
            get_record,
            dimension_raw,
            cx,
            cz,
            &column_edits,
            &mut identities,
        )?;
        records.extend(attachment_records);
        // Group this column's edits by sub-chunk Y.
        let mut by_y: BTreeMap<i8, Vec<&WorldBlockEdit>> = BTreeMap::new();
        for edit in column_edits {
            let sy = floor_div(edit.y, SUBCHUNK_AXIS as i32);
            by_y.entry(sy as i8).or_default().push(edit);
        }

        for (sy, sy_edits) in by_y {
            let key = crate::keys::ChunkKey::build(
                cx,
                cz,
                crate::keys::Dimension::from_raw(dimension_raw),
                ChunkKeyTag::SubChunkPrefix,
                Some(sy),
            )
            .map_err(|error| WorldEditError::SubChunkEncode {
                message: error.to_string(),
            })?;
            let existing = get_record(&key).map_err(|error| WorldEditError::Recovery {
                message: format!("reading sub-chunk {cx},{sy},{cz} failed: {}", error.0),
            })?;

            let mut sub = match existing {
                Some(bytes) => {
                    crate::subchunk::check_height(&bytes, sy)?;
                    SubChunk::decode(&bytes, 2)?
                }
                // Missing columns materialize as fresh all-air records so a
                // build above ground level still works.
                None => SubChunk {
                    version: 9,
                    signed_y: Some(sy),
                    layers: vec![crate::subchunk::BlockLayer {
                        indices: vec![0u16; crate::subchunk::SUBCHUNK_VOLUME],
                        palette: vec![air_palette_entry()],
                    }],
                },
            };
            if sub.layers.is_empty() {
                return Err(WorldEditError::SubChunkDecode {
                    message: "record carries no layers".into(),
                });
            }

            let mut changed = false;
            // One bit for every voxel, as an edit may change one again.
            let mut changed_voxels = [0u16; 256];
            // A paint burst usually repeats a handful of blocks thousands of
            // times. Index serialized identities lazily, once per sub-chunk,
            // while keeping the allocation-free lookup setup for tiny edits.
            let mut interner =
                (INTERN_BATCHES && sy_edits.len() > 4).then(PaletteInterner::default);
            let mut secondary = None;
            for edit in sy_edits {
                let lx = mod_floor(edit.x, 16) as usize;
                let ly = mod_floor(edit.y, SUBCHUNK_AXIS as i32) as usize;
                let lz = mod_floor(edit.z, 16) as usize;
                let palette_index = match (&edit.block, edit.palette_index) {
                    (Some(entry), _) => match &mut interner {
                        Some(interner) => interner.intern(&mut sub.layers[0], &entry.compound)?,
                        None => intern_block(&mut sub.layers[0], &entry.compound)?,
                    },
                    (None, WorldBlockEdit::ANY) => {
                        return Err(WorldEditError::PaletteIndexOutOfRange {
                            index: WorldBlockEdit::ANY,
                        });
                    }
                    (None, index) => {
                        let layer = &sub.layers[0];
                        if index as usize >= layer.palette.len() {
                            return Err(WorldEditError::PaletteIndexOutOfRange { index });
                        }
                        index
                    }
                };
                if let Some(data) = &edit.voxel_data {
                    let index = interner
                        .as_ref()
                        .map(|_| secondary.get_or_insert_with(PaletteInterner::default));
                    if set_secondary(
                        &mut sub,
                        lx * 256 + lz * 16 + ly,
                        data.secondary_block.as_deref(),
                        index,
                    )? {
                        changed = true;
                        changed_voxels[lx * 16 + lz] |= 1 << ly;
                    }
                }
                let current = sub.primary_index(lx, ly, lz);
                if current != Some(palette_index) {
                    sub.set_xyz(lx, ly, lz, palette_index)
                        .map_err(WorldEditError::from)?;
                    changed = true;
                    changed_voxels[lx * 16 + lz] |= 1 << ly;
                } else if changed_attachments.contains(&[edit.x, edit.y, edit.z]) {
                    changed_voxels[lx * 16 + lz] |= 1 << ly;
                }
            }
            voxels_changed += changed_voxels
                .iter()
                .map(|column| column.count_ones() as usize)
                .sum::<usize>();

            if changed {
                let payload = sub
                    .encode()
                    .map_err(|error| WorldEditError::SubChunkEncode {
                        message: error.to_string(),
                    })?;
                records.push((key, payload));
                sub_chunks_touched += 1;
            }
        }
    }
    if let Some(record) = identities.counter_record() {
        records.push(record);
    }
    Ok(PreparedBatch {
        records,
        summary: WorldEditSummary {
            sub_chunks_touched,
            voxels_changed,
        },
    })
}

fn set_secondary(
    sub: &mut SubChunk,
    position: usize,
    block: Option<&salp_protocol::BlockDefinition>,
    interner: Option<&mut PaletteInterner<'_>>,
) -> Result<bool, WorldEditError> {
    use salp_bedrock_formats::NbtTag;
    if sub.layers.len() == 1 {
        if block.is_none() {
            return Ok(false);
        }
        sub.layers.push(crate::BlockLayer {
            indices: vec![0; crate::subchunk::SUBCHUNK_VOLUME],
            palette: vec![air_palette_entry()],
        });
        // The oldest format has room for one layer only.
        if sub.version == 1 {
            sub.version = 8;
        }
    }
    let layer = &mut sub.layers[1];
    let index = if let Some(block) = block {
        let entry =
            WorldPaletteEntry::try_from(block).map_err(|error| WorldEditError::SubChunkEncode {
                message: error.to_string(),
            })?;
        match interner {
            Some(interner) => interner.find_or_append(layer, &entry.compound)?,
            None => intern_block(layer, &entry.compound)?,
        }
    } else if let Some(index) = layer.palette.iter().position(
        |entry| matches!(entry.get("name"), Some(NbtTag::String(name)) if name == "minecraft:air"),
    ) {
        index as u16
    } else {
        intern_block(layer, &air_palette_entry())?
    };
    Ok(std::mem::replace(&mut layer.indices[position], index) != index)
}

pub use salp_protocol::WorldBlockReadResult as WorldBlockRead;

fn read_palette_entry(entry: &NbtCompound, bytes: &[u8]) -> salp_protocol::BlockDefinition {
    use salp_bedrock_formats::{nbt_state_json, McStructureBlock, PaletteDecodeMode};

    let block = McStructureBlock::from_palette_compound(entry, PaletteDecodeMode::Lenient)
        .unwrap_or_else(|_| McStructureBlock::air());
    let serde_json::Value::Object(states) = nbt_state_json::compound_to_json(&block.states) else {
        unreachable!()
    };
    let mut definition = salp_protocol::BlockDefinition {
        name: block.name,
        states,
        version: block.version,
        palette_nbt: None,
    };
    // Omit the bytes only when the ordinary edit codec recreates this exact entry.
    let canonical = McStructureBlock::try_from(&definition).is_ok_and(|block| {
        let canonical = WorldPaletteEntry::new(&block.name, block.version, block.states);
        same_bytes(&canonical.compound, entry)
    });
    if !canonical {
        definition.palette_nbt = Some(bytes.to_vec());
    }
    definition
}

/// Largest box [`read_blocks`] accepts.
pub(crate) const MAX_BLOCK_READ_VOLUME: usize = 2_000_000;

/// Read the blocks of an inclusive box, including blocks hidden inside
/// terrain that previews omit. Missing sub-chunks read as air.
pub fn read_blocks(
    get_record: GetRecord<'_>,
    dimension_raw: i32,
    min: [i32; 3],
    max: [i32; 3],
) -> std::result::Result<WorldBlockRead, WorldEditError> {
    let size = [
        i64::from(max[0]) - i64::from(min[0]) + 1,
        i64::from(max[1]) - i64::from(min[1]) + 1,
        i64::from(max[2]) - i64::from(min[2]) + 1,
    ];
    let volume = size
        .iter()
        .try_fold(1_i64, |volume, &value| volume.checked_mul(value));
    if size.iter().any(|value| *value <= 0)
        || volume.is_none_or(|volume| volume > MAX_BLOCK_READ_VOLUME as i64)
    {
        return Err(WorldEditError::CoordinateOutOfRange {
            x: max[0],
            y: max[1],
            z: max[2],
        });
    }
    let [size_x, size_y, size_z] = size.map(|value| value as usize);
    let air = salp_bedrock_formats::McStructureBlock::air();
    let mut palette = vec![salp_protocol::BlockDefinition {
        name: air.name,
        states: Default::default(),
        version: air.version,
        palette_nbt: None,
    }];
    let mut interned: std::collections::HashMap<Vec<u8>, u32> = std::collections::HashMap::new();
    let mut indices = vec![0u32; size_x * size_y * size_z];
    let mut secondary_indices = Vec::new();
    let min_y = min[1].max(MIN_BLOCK_Y);
    let max_y = max[1].min(MAX_BLOCK_Y);
    for cx in floor_div(min[0], 16)..=floor_div(max[0], 16) {
        for cz in floor_div(min[2], 16)..=floor_div(max[2], 16) {
            if min_y > max_y {
                continue;
            }
            for sy in
                floor_div(min_y, SUBCHUNK_AXIS as i32)..=floor_div(max_y, SUBCHUNK_AXIS as i32)
            {
                let key = crate::keys::ChunkKey::build(
                    cx,
                    cz,
                    crate::keys::Dimension::from_raw(dimension_raw),
                    ChunkKeyTag::SubChunkPrefix,
                    Some(sy as i8),
                )
                .map_err(|error| WorldEditError::SubChunkDecode {
                    message: error.to_string(),
                })?;
                let Some(bytes) = get_record(&key).map_err(|error| WorldEditError::Recovery {
                    message: format!("reading sub-chunk {cx},{sy},{cz} failed: {}", error.0),
                })?
                else {
                    continue;
                };
                crate::subchunk::check_height(&bytes, sy as i8)?;
                let sub = SubChunk::decode(&bytes, 2)?;
                for (depth, layer) in sub.layers.iter().enumerate() {
                    let output = if depth == 0 {
                        &mut indices
                    } else {
                        if secondary_indices.is_empty() {
                            secondary_indices.resize(indices.len(), 0);
                        }
                        &mut secondary_indices
                    };
                    let mut remap: Vec<Option<u32>> = vec![None; layer.palette.len()];
                    for x in (cx * 16).max(min[0])..=(cx * 16 + 15).min(max[0]) {
                        for z in (cz * 16).max(min[2])..=(cz * 16 + 15).min(max[2]) {
                            let base_y = sy * SUBCHUNK_AXIS as i32;
                            for y in
                                base_y.max(min_y)..=(base_y + SUBCHUNK_AXIS as i32 - 1).min(max_y)
                            {
                                let position = (x & 15) * 256 + (z & 15) * 16 + (y & 15);
                                let local = layer.indices[position as usize] as usize;
                                let Some(entry) = layer.palette.get(local) else {
                                    continue;
                                };
                                let index = match remap[local] {
                                    Some(index) => index,
                                    None => {
                                        let encoded = salp_bedrock_formats::nbt::write_nbt(entry)
                                            .map_err(|error| {
                                            WorldEditError::SubChunkDecode {
                                                message: error.to_string(),
                                            }
                                        })?;
                                        let index =
                                            *interned.entry(encoded).or_insert_with_key(|bytes| {
                                                let block = read_palette_entry(entry, bytes);
                                                palette.push(block);
                                                (palette.len() - 1) as u32
                                            });
                                        remap[local] = Some(index);
                                        index
                                    }
                                };
                                let offset = (((x - min[0]) as usize * size_y)
                                    + (y - min[1]) as usize)
                                    * size_z
                                    + (z - min[2]) as usize;
                                output[offset] = index;
                            }
                        }
                    }
                }
            }
        }
    }
    let voxel_data = crate::world_clipboard::read_box_data(get_record, dimension_raw, min, max)?;
    Ok(WorldBlockRead {
        palette,
        indices,
        secondary_indices,
        voxel_data,
    })
}

/// Find or append entries in one layer's palette.
///
/// Equality compares the serialized NBT form so unknown extra tags keep two
/// visually identical entries distinct, matching Bedrock's own behaviour.
#[derive(Default)]
struct PaletteInterner<'e> {
    by_bytes: HashMap<Vec<u8>, u16>,
    indexed: usize,
    /// Borrow recent brush entries so alternating materials need no per-voxel
    /// serialization. The byte map still resolves all other compounds.
    recent: [Option<(&'e NbtCompound, u16)>; 4],
}

/// Whether two entries certainly have the same bytes. Maps compare without
/// the order of their members, and the zeros of floats have two forms.
fn same_bytes(a: &NbtCompound, b: &NbtCompound) -> bool {
    use salp_bedrock_formats::nbt::NbtTag::{Byte, Compound, Int, String};
    a.len() == b.len()
        && a.iter().zip(b).all(|((a_name, a), (b_name, b))| {
            a_name == b_name
                && match (a, b) {
                    (Compound(a), Compound(b)) => same_bytes(a, b),
                    (String(a), String(b)) => a == b,
                    (Int(a), Int(b)) => a == b,
                    (Byte(a), Byte(b)) => a == b,
                    _ => false,
                }
        })
}

#[cfg(test)]
thread_local! {
    static CANDIDATE_ENCODINGS: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
}

fn encode_candidate(entry: &NbtCompound) -> Result<Vec<u8>, WorldEditError> {
    #[cfg(test)]
    CANDIDATE_ENCODINGS.set(CANDIDATE_ENCODINGS.get() + 1);
    salp_bedrock_formats::nbt::write_nbt(entry).map_err(|error| WorldEditError::SubChunkEncode {
        message: format!("existing palette entry failed to serialize: {error}"),
    })
}

impl<'e> PaletteInterner<'e> {
    fn intern(
        &mut self,
        layer: &mut crate::BlockLayer,
        compound: &'e NbtCompound,
    ) -> std::result::Result<u16, WorldEditError> {
        for &(candidate, index) in self.recent.iter().flatten() {
            if same_bytes(candidate, compound) {
                return Ok(index);
            }
        }
        let index = self.find_or_append(layer, compound)?;
        self.recent.rotate_right(1);
        self.recent[0] = Some((compound, index));
        Ok(index)
    }

    fn find_or_append(
        &mut self,
        layer: &mut crate::BlockLayer,
        compound: &NbtCompound,
    ) -> std::result::Result<u16, WorldEditError> {
        let wanted = salp_bedrock_formats::nbt::write_nbt(compound).map_err(|error| {
            WorldEditError::SubChunkEncode {
                message: format!("palette entry failed to serialize: {error}"),
            }
        })?;
        if let Some(&index) = self.by_bytes.get(&wanted) {
            return Ok(index);
        }
        while self.indexed < layer.palette.len() {
            let index = self.indexed;
            let candidate = encode_candidate(&layer.palette[index])?;
            self.indexed += 1;
            let matches = candidate == wanted;
            // Duplicate byte-identical entries retain the original first-match
            // behavior, including unknown tags and compound insertion order.
            let first = *self.by_bytes.entry(candidate).or_insert(index as u16);
            if matches {
                return Ok(first);
            }
        }
        if layer.palette.len() >= 256 {
            return Err(WorldEditError::SubChunkEncode {
                message: "block palette is full".into(),
            });
        }
        let index = layer.palette.len() as u16;
        layer.palette.push(compound.clone());
        self.indexed += 1;
        self.by_bytes.insert(wanted, index);
        Ok(index)
    }
}

fn intern_block(
    layer: &mut crate::BlockLayer,
    compound: &NbtCompound,
) -> std::result::Result<u16, WorldEditError> {
    if let Some(index) = layer
        .palette
        .iter()
        .position(|entry| same_bytes(entry, compound))
    {
        return Ok(index as u16);
    }
    let wanted = salp_bedrock_formats::nbt::write_nbt(compound).map_err(|error| {
        WorldEditError::SubChunkEncode {
            message: format!("palette entry failed to serialize: {error}"),
        }
    })?;
    for (index, entry) in layer.palette.iter().enumerate() {
        let candidate = encode_candidate(entry)?;
        if candidate == wanted {
            return Ok(index as u16);
        }
    }
    if layer.palette.len() >= 256 {
        return Err(WorldEditError::SubChunkEncode {
            message: "block palette is full".into(),
        });
    }
    layer.palette.push(compound.clone());
    Ok((layer.palette.len() - 1) as u16)
}

fn air_palette_entry() -> NbtCompound {
    let mut compound = NbtCompound::new();
    compound.insert(
        "name".into(),
        salp_bedrock_formats::nbt::NbtTag::String("minecraft:air".into()),
    );
    compound.insert(
        "states".into(),
        salp_bedrock_formats::nbt::NbtTag::Compound(NbtCompound::new()),
    );
    compound.insert(
        "version".into(),
        salp_bedrock_formats::nbt::NbtTag::Int(
            salp_bedrock_formats::CURRENT_STRUCTURE_FORMAT_VERSION,
        ),
    );
    compound
}

fn floor_div(value: i32, divisor: i32) -> i32 {
    value.div_euclid(divisor)
}

fn mod_floor(value: i32, divisor: i32) -> i32 {
    value.rem_euclid(divisor)
}

#[cfg(not(target_arch = "wasm32"))]
impl WorldDb {
    /// Apply a batch of voxel edits transactionally.
    ///
    /// The batch is fully validated and encoded before any byte reaches the
    /// database.
    pub fn apply_edits(
        &mut self,
        dimension_raw: i32,
        edits: &[WorldBlockEdit],
    ) -> std::result::Result<WorldEditSummary, WorldEditError> {
        let batch = prepare_edits(
            &mut |key| self.get_for_edit(key).map_err(WorldEditRecordError::from),
            dimension_raw,
            edits,
        )?;
        self.commit_staged_records(&batch.records)
            .map_err(|error| WorldEditError::Recovery {
                message: error.to_string(),
            })?;
        Ok(batch.summary)
    }
}

/// Record sink used by the edit engine's commit phase.
pub type PutRecords<'a> =
    &'a mut dyn FnMut(Vec<(Vec<u8>, Vec<u8>)>) -> std::result::Result<(), WorldEditRecordError>;

/// Apply a validated edit batch to any key/value record source.
///
/// The web snapshot uses this with an in-memory LevelDB; the semantics match
/// [`WorldDb::apply_edits`] (all-or-nothing prepare, then commit).
pub fn apply_edits_to_records(
    get_record: GetRecord<'_>,
    put_records: PutRecords<'_>,
    dimension_raw: i32,
    edits: &[WorldBlockEdit],
) -> std::result::Result<WorldEditSummary, WorldEditError> {
    let batch = prepare_edits(get_record, dimension_raw, edits)?;
    put_records(batch.records).map_err(|error| WorldEditError::Recovery {
        message: format!("applying snapshot batch failed: {error}"),
    })?;
    Ok(batch.summary)
}

#[cfg(test)]
mod read_tests {
    use super::*;

    #[test]
    fn rejects_an_overflowing_volume_before_reading_any_blocks() {
        let result = read_blocks(
            &mut |_| panic!("oversized selection reached the database"),
            0,
            [i32::MIN, 0, i32::MIN],
            [i32::MAX, 0, i32::MAX],
        );
        assert!(matches!(
            result,
            Err(WorldEditError::CoordinateOutOfRange { .. })
        ));
    }

    #[test]
    fn reads_blocks_written_by_an_edit_batch() {
        let mut records: std::collections::HashMap<Vec<u8>, Vec<u8>> = Default::default();
        let edits =
            [WorldBlockEdit::new(3, 70, -2).with_block("minecraft:stone", 1, NbtCompound::new())];
        let batch = prepare_edits(&mut |key| Ok(records.get(key).cloned()), 0, &edits).unwrap();
        records.extend(batch.records);
        let read = read_blocks(
            &mut |key| Ok(records.get(key).cloned()),
            0,
            [2, 70, -2],
            [3, 70, -2],
        )
        .unwrap();
        assert_eq!(read.indices.len(), 2);
        assert_eq!(read.palette[read.indices[0] as usize].name, "minecraft:air");
        assert_eq!(
            read.palette[read.indices[1] as usize].name,
            "minecraft:stone"
        );
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::{Path, PathBuf};

    #[test]
    fn full_secondary_palettes_are_indexed_once_per_subchunk() {
        let palette: Vec<_> = (0..256)
            .map(|value| {
                let mut entry =
                    WorldPaletteEntry::new("minecraft:water", 1, NbtCompound::new()).compound;
                entry.insert("val".into(), NbtTag::Short(value));
                entry
            })
            .collect();
        let wanted = &palette[255];
        let block = read_palette_entry(wanted, &salp_bedrock_formats::write_nbt(wanted).unwrap());
        let bytes = SubChunk {
            version: 9,
            signed_y: Some(0),
            layers: vec![
                crate::BlockLayer {
                    indices: vec![0; SUBCHUNK_VOLUME],
                    palette: vec![air_palette_entry()],
                },
                crate::BlockLayer {
                    indices: vec![0; SUBCHUNK_VOLUME],
                    palette,
                },
            ],
        }
        .encode()
        .unwrap();
        let edits: Vec<_> = (0..65_536)
            .map(|i| {
                let mut edit = WorldBlockEdit::new(i / 256, i % 16, i / 16 % 16).with_index(0);
                edit.voxel_data = Some(salp_protocol::VoxelCellData {
                    secondary_block: Some(Box::new(block.clone())),
                    ..Default::default()
                });
                edit
            })
            .collect();
        CANDIDATE_ENCODINGS.set(0);
        let batch = prepare_edits(
            &mut |key| {
                let is_subchunk = crate::ChunkKey::parse(key)
                    .is_ok_and(|key| key.tag == ChunkKeyTag::SubChunkPrefix);
                Ok(is_subchunk.then(|| bytes.clone()))
            },
            0,
            &edits,
        )
        .unwrap();
        assert_eq!(batch.summary.voxels_changed, edits.len());
        assert_eq!(batch.summary.sub_chunks_touched, 16);
        assert_eq!(CANDIDATE_ENCODINGS.get(), 16 * 256);
        for (_, bytes) in batch.records {
            let sub = SubChunk::decode(&bytes, 2).unwrap();
            assert!(sub.layers[1].indices.iter().all(|index| *index == 255));
        }
    }

    #[test]
    fn water_can_be_added_to_a_record_of_the_oldest_format() {
        let bytes = SubChunk {
            version: 1,
            signed_y: None,
            layers: vec![crate::BlockLayer {
                indices: vec![0; SUBCHUNK_VOLUME],
                palette: vec![air_palette_entry()],
            }],
        }
        .encode()
        .unwrap();
        let water = WorldPaletteEntry::new("minecraft:water", 1, NbtCompound::new()).compound;
        let water = read_palette_entry(&water, &salp_bedrock_formats::write_nbt(&water).unwrap());
        let mut edit = WorldBlockEdit::new(0, 0, 0).with_index(0);
        edit.voxel_data = Some(salp_protocol::VoxelCellData {
            secondary_block: Some(Box::new(water)),
            ..Default::default()
        });
        let batch = prepare_edits(
            &mut |key| {
                let is_subchunk = crate::ChunkKey::parse(key)
                    .is_ok_and(|key| key.tag == ChunkKeyTag::SubChunkPrefix);
                Ok(is_subchunk.then(|| bytes.clone()))
            },
            0,
            &[edit],
        )
        .unwrap();
        let sub = SubChunk::decode(&batch.records[0].1, 2).unwrap();
        assert_eq!((sub.version, sub.layers.len()), (8, 2));
        assert_eq!(sub.layers[1].indices[..2], [1, 0]);
    }

    #[test]
    fn compiled_palette_policies_preserve_record_bytes_across_batch_boundary() {
        for count in [0, 1, 4, 5, 64] {
            let edits: Vec<_> = (0..count)
                .map(|i| {
                    WorldBlockEdit::new(i % 16, i / 16, 0).with_block(
                        "minecraft:stone",
                        1,
                        NbtCompound::new(),
                    )
                })
                .collect();
            let linear =
                prepare_edits_with_interning::<false>(&mut |_| Ok(None), 0, &edits).unwrap();
            let indexed =
                prepare_edits_with_interning::<true>(&mut |_| Ok(None), 0, &edits).unwrap();
            let selected = prepare_edits(&mut |_| Ok(None), 0, &edits).unwrap();
            assert_eq!(linear.records, indexed.records);
            assert_eq!(linear.records, selected.records);
            assert_eq!(linear.summary, indexed.summary);
            assert_eq!(linear.summary, selected.summary);
        }
    }

    #[test]
    fn alternating_brush_matches_linear_edits_across_columns_and_layers() {
        let mut edits = Vec::new();
        for i in 0..512 {
            let edit = WorldBlockEdit::new(i % 32 - 16, i / 16 - 16, -1);
            edits.push(edit.clone().with_block(
                "minecraft:stone",
                1,
                NbtCompound::from_iter([("variant".into(), NbtTag::Int(i % 3))]),
            ));
            if i % 5 == 0 {
                edits.push(edit.with_index(0));
            }
        }
        let linear = prepare_edits_with_interning::<false>(&mut |_| Ok(None), 0, &edits).unwrap();
        let actual = prepare_edits(&mut |_| Ok(None), 0, &edits).unwrap();
        assert_eq!(actual.records, linear.records);
        assert_eq!(actual.summary, linear.summary);
        assert_eq!(actual.summary.sub_chunks_touched, 4);
        assert_eq!(actual.summary.voxels_changed, 512);
    }

    #[test]
    fn batch_palette_interning_preserves_serialized_identity_and_first_match() {
        let entry = |value| {
            NbtCompound::from_iter([
                (
                    "name".into(),
                    salp_bedrock_formats::NbtTag::String("demo:block".into()),
                ),
                ("future".into(), salp_bedrock_formats::NbtTag::Long(value)),
            ])
        };
        let first = entry(7);
        let reversed = first
            .iter()
            .rev()
            .map(|(k, v)| (k.clone(), v.clone()))
            .collect();
        let mut reference = SubChunk {
            version: 9,
            signed_y: Some(0),
            layers: vec![crate::BlockLayer {
                indices: vec![0; 4096],
                palette: vec![first.clone(), first.clone(), entry(i64::MAX)],
            }],
        };
        let mut candidate = reference.clone();
        let edits = [
            entry(i64::MAX),
            first.clone(),
            first.clone(),
            reversed,
            entry(-9),
            first,
        ];
        let many: Vec<_> = (0..300).map(entry).collect();
        let mut interner = PaletteInterner::default();
        for wanted in &edits {
            assert_eq!(
                interner.intern(&mut candidate.layers[0], wanted).unwrap(),
                intern_block(&mut reference.layers[0], wanted).unwrap(),
            );
            assert_eq!(candidate.encode().unwrap(), reference.encode().unwrap());
        }
        for wanted in &many {
            assert_eq!(
                interner.intern(&mut candidate.layers[0], wanted),
                intern_block(&mut reference.layers[0], wanted),
            );
        }
        assert_eq!(candidate.encode().unwrap(), reference.encode().unwrap());
    }
    use crate::subchunk::SUBCHUNK_VOLUME;
    use salp_bedrock_formats::nbt::NbtTag;
    use std::hash::{Hash, Hasher};

    fn unique_temp(label: &str) -> PathBuf {
        static COUNTER: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
        let n = COUNTER.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        std::env::temp_dir().join(format!("salp-{label}-{}-{n}", std::process::id()))
    }

    #[test]
    fn coordinate_bounds_reject_extremes() {
        let mut edit = WorldBlockEdit::new(0, MIN_BLOCK_Y - 1, 0).erase();
        assert!(matches!(
            prepare_edits_bounds_check(&edit),
            Err(WorldEditError::CoordinateOutOfRange { .. })
        ));
        edit = WorldBlockEdit::new(0, MAX_BLOCK_Y + 1, 0).erase();
        assert!(matches!(
            prepare_edits_bounds_check(&edit),
            Err(WorldEditError::CoordinateOutOfRange { .. })
        ));
    }

    /// Bounds-only variant mirroring prepare_edits' first check, usable
    /// without a live database.
    fn prepare_edits_bounds_check(
        edit: &WorldBlockEdit,
    ) -> std::result::Result<(), WorldEditError> {
        if !(MIN_BLOCK_Y..=MAX_BLOCK_Y).contains(&edit.y) {
            return Err(WorldEditError::CoordinateOutOfRange {
                x: edit.x,
                y: edit.y,
                z: edit.z,
            });
        }
        Ok(())
    }

    #[test]
    fn with_block_builds_canonical_palette_compounds() {
        let mut states = NbtCompound::new();
        states.insert("lit".into(), NbtTag::Byte(1));
        let edit =
            WorldBlockEdit::new(1, 2, 3).with_block("minecraft:redstone_lamp", 18_168_865, states);
        let entry = edit.block.unwrap();
        assert_eq!(
            entry.compound.get("name"),
            Some(&NbtTag::String("minecraft:redstone_lamp".into()))
        );
        assert_eq!(
            entry
                .compound
                .get("states")
                .and_then(NbtTag::as_compound)
                .unwrap()
                .get("lit"),
            Some(&NbtTag::Byte(1))
        );
    }

    #[test]
    fn record_engine_matches_browser_create_and_erase_semantics() {
        let records = std::cell::RefCell::new(std::collections::HashMap::<Vec<u8>, Vec<u8>>::new());
        let target = WorldBlockEdit::new(50, -5, -56).with_block(
            "minecraft:glowstone",
            18_168_865,
            NbtCompound::new(),
        );
        let summary = apply_edits_to_records(
            &mut |key| Ok(records.borrow().get(key).cloned()),
            &mut |batch| {
                let mut records = records.borrow_mut();
                for (key, value) in batch {
                    records.insert(key, value);
                }
                Ok(())
            },
            0,
            &[target],
        )
        .unwrap();
        assert_eq!(summary.voxels_changed, 1);

        let key = crate::keys::ChunkKey::build(
            3,
            -4,
            crate::keys::Dimension::Overworld,
            ChunkKeyTag::SubChunkPrefix,
            Some(-1),
        )
        .unwrap();
        let created = SubChunk::decode(&records.borrow().get(&key).unwrap().clone(), 2).unwrap();
        assert_eq!(created.primary_index(2, 11, 8), Some(1));

        let summary = apply_edits_to_records(
            &mut |key| Ok(records.borrow().get(key).cloned()),
            &mut |batch| {
                let mut records = records.borrow_mut();
                for (key, value) in batch {
                    records.insert(key, value);
                }
                Ok(())
            },
            0,
            &[WorldBlockEdit::new(50, -5, -56).erase()],
        )
        .unwrap();
        assert_eq!(summary.voxels_changed, 1);
        let erased = SubChunk::decode(&records.borrow().get(&key).unwrap().clone(), 2).unwrap();
        let index = erased.primary_index(2, 11, 8).unwrap();
        assert_eq!(
            erased.layers[0].palette[index as usize].get("name"),
            Some(&NbtTag::String("minecraft:air".into()))
        );
    }

    /// Seed one sub-chunk record (all stone, v9 at Y=-1) into a fresh LevelDB
    /// world fixture and return its `db` directory.
    fn seed_world(dir: &Path) -> PathBuf {
        let db_dir = dir.join("db");
        std::fs::create_dir_all(&db_dir).unwrap();
        let mut db = WorldDb::open(&db_dir).unwrap();
        let key = crate::keys::ChunkKey::build(
            3,
            -4,
            crate::keys::Dimension::Overworld,
            ChunkKeyTag::SubChunkPrefix,
            Some(-1),
        )
        .unwrap();
        let sub = SubChunk {
            version: 9,
            signed_y: Some(-1),
            layers: vec![crate::subchunk::BlockLayer {
                indices: vec![0u16; SUBCHUNK_VOLUME],
                palette: vec![{
                    let mut compound = NbtCompound::new();
                    compound.insert("name".into(), NbtTag::String("minecraft:stone".into()));
                    compound.insert("states".into(), NbtTag::Compound(NbtCompound::new()));
                    compound.insert("version".into(), NbtTag::Int(18_168_865));
                    compound
                }],
            }],
        };
        let payload = sub.encode().unwrap();
        db.commit_staged_records(&[(key, payload)]).unwrap();
        drop(db);
        db_dir
    }

    fn source_hashes(db_dir: &Path) -> BTreeMap<String, u64> {
        let mut hashes = BTreeMap::new();
        for entry in std::fs::read_dir(db_dir).unwrap().flatten() {
            let path = entry.path();
            if !path.is_file() || entry.file_name() == "LOCK" {
                continue;
            }
            let mut hasher = std::collections::hash_map::DefaultHasher::new();
            std::fs::read(&path).unwrap().hash(&mut hasher);
            hashes.insert(
                entry.file_name().to_string_lossy().into_owned(),
                hasher.finish(),
            );
        }
        hashes
    }

    #[test]
    fn preview_and_staged_revert_leave_source_files_unchanged_until_explicit_save() {
        let temp = unique_temp("world-staged-safety");
        let _ = std::fs::remove_dir_all(&temp);
        let db_dir = seed_world(&temp);
        let before_open = source_hashes(&db_dir);
        let key = crate::keys::ChunkKey::build(
            3,
            -4,
            crate::keys::Dimension::Overworld,
            ChunkKeyTag::SubChunkPrefix,
            Some(-1),
        )
        .unwrap();
        let original_record;
        let staged_record;

        {
            let cache = crate::WorldSnapshotCache::default();
            let db = crate::world_db::WorldDbSnapshot::open(&db_dir, &cache).unwrap();
            original_record = db.get(&key).unwrap().unwrap();

            // Exercise the same index/read/mesh path as an opened preview.
            let records = db
                .load_sub_chunk_records(&[(3, -4)], crate::keys::Dimension::Overworld)
                .unwrap();
            let raw: Vec<_> = records[&(3, -4)]
                .iter()
                .map(|(raw_key, payload)| crate::chunk_preview::RawChunkRecord {
                    key: crate::keys::ChunkKey::parse(raw_key).unwrap(),
                    payload: payload.clone(),
                })
                .collect();
            crate::chunk_preview::build_chunk_preview(
                3,
                -4,
                crate::keys::Dimension::Overworld,
                &raw,
            )
            .unwrap();

            let mut staged = Vec::new();
            apply_edits_to_records(
                &mut |raw_key| db.get(raw_key).map_err(WorldEditRecordError::from),
                &mut |records| {
                    staged = records;
                    Ok(())
                },
                0,
                &[WorldBlockEdit::new(50, -5, -56).with_block(
                    "minecraft:glowstone",
                    18_168_865,
                    NbtCompound::new(),
                )],
            )
            .unwrap();
            assert_eq!(staged.len(), 1);
            staged_record = staged[0].1.clone();

            // Staging and reverting are memory-only: LevelDB still returns
            // the exact original record and no source file changes.
            assert_eq!(
                db.get(&key).unwrap().as_deref(),
                Some(original_record.as_slice())
            );
            assert_eq!(source_hashes(&db_dir), before_open);
            staged.clear();
            assert_eq!(source_hashes(&db_dir), before_open);
        }
        assert_eq!(source_hashes(&db_dir), before_open);

        // Only the explicit Save boundary is allowed to mutate the source.
        let mut db = WorldDb::open(&db_dir).unwrap();
        db.commit_staged_records(&[(key.clone(), staged_record.clone())])
            .unwrap();
        assert_eq!(
            db.get(&key).unwrap().as_deref(),
            Some(staged_record.as_slice())
        );
        drop(db);
        assert_ne!(source_hashes(&db_dir), before_open);
        let _ = std::fs::remove_dir_all(&temp);
    }

    #[test]
    fn undo_preserves_legacy_wool_and_unknown_tags_after_another_edit_and_save() {
        let temp = tempfile::tempdir().unwrap();
        let db_dir = seed_world(temp.path());
        let key = crate::ChunkKey::build(
            3,
            -4,
            crate::Dimension::Overworld,
            ChunkKeyTag::SubChunkPrefix,
            Some(-1),
        )
        .unwrap();
        let wool = NbtCompound::from_iter([
            ("name".into(), NbtTag::String("minecraft:wool".into())),
            ("val".into(), NbtTag::Short(14)),
            ("custom".into(), NbtTag::Long(i64::MAX)),
        ]);
        let mut db = WorldDb::open(&db_dir).unwrap();
        let mut sub = SubChunk::decode(&db.get(&key).unwrap().unwrap(), 2).unwrap();
        sub.layers[0].palette[0] = wool.clone();
        db.commit_staged_records(&[(key.clone(), sub.encode().unwrap())])
            .unwrap();

        let pos = [50, -5, -56];
        let before = read_blocks(&mut |key| Ok(db.get(key)?), 0, pos, pos).unwrap();
        let undo: salp_protocol::WorldBlockEditInput = serde_json::from_value(serde_json::json!({
            "x": 50, "y": -5, "z": -56, "block": before.palette[before.indices[0] as usize]
        }))
        .unwrap();
        let paint =
            WorldBlockEdit::new(50, -5, -56).with_block("minecraft:stone", 1, NbtCompound::new());
        db.apply_edits(0, &[paint]).unwrap();
        db.apply_edits(0, &[WorldBlockEdit::try_from(&undo).unwrap()])
            .unwrap();
        db.apply_edits(0, &[WorldBlockEdit::new(51, -5, -56).erase()])
            .unwrap();
        drop(db);

        let db = WorldDb::open(&db_dir).unwrap();
        let saved = SubChunk::decode(&db.get(&key).unwrap().unwrap(), 2).unwrap();
        let index = saved.primary_index(2, 11, 8).unwrap();
        assert_eq!(saved.layers[0].palette[index as usize], wool);
    }

    #[test]
    fn moves_the_water_layer_across_columns_and_restores_it_on_undo() {
        let mut records = HashMap::new();
        let fence =
            WorldBlockEdit::new(15, 0, 0).with_block("minecraft:oak_fence", 1, NbtCompound::new());
        let water =
            WorldBlockEdit::new(15, 0, 0).with_block("minecraft:water", 1, NbtCompound::new());
        let wet = SubChunk {
            version: 9,
            signed_y: Some(0),
            layers: [fence, water]
                .into_iter()
                .map(|edit| crate::BlockLayer {
                    indices: vec![0; SUBCHUNK_VOLUME],
                    palette: vec![edit.block.unwrap().compound],
                })
                .collect(),
        };
        let key = crate::ChunkKey::build(
            0,
            0,
            crate::Dimension::Overworld,
            ChunkKeyTag::SubChunkPrefix,
            Some(0),
        )
        .unwrap();
        records.insert(key.clone(), wet.encode().unwrap());
        let paint =
            WorldBlockEdit::new(14, 0, 0).with_block("minecraft:stone", 1, NbtCompound::new());
        let painted = prepare_edits(&mut |key| Ok(records.get(key).cloned()), 0, &[paint]).unwrap();
        records.extend(painted.records);
        let after = SubChunk::decode(&records[&key], 2).unwrap();
        assert_eq!(after.layers[1], wet.layers[1]);
        let src = [15, 0, 0];
        let before = read_blocks(&mut |key| Ok(records.get(key).cloned()), 0, src, src).unwrap();
        let wire = serde_json::to_value(&before).unwrap();
        let secondary = wire["secondaryIndices"][0].as_u64().unwrap() as usize;
        let move_cell = |from, to| {
            let input: salp_protocol::WorldBlockEditInput =
                serde_json::from_value(serde_json::json!({
                    "x": to, "y": 0, "z": 0, "block": before.palette[before.indices[0] as usize],
                    "voxelData": { "secondaryBlock": before.palette[secondary] }
                }))
                .unwrap();
            let mut clear = WorldBlockEdit::new(from, 0, 0).erase();
            clear.voxel_data = Some(Default::default());
            [clear, WorldBlockEdit::try_from(&input).unwrap()]
        };
        for (from, to) in [(15, 16), (16, 15)] {
            let batch = prepare_edits(
                &mut |key| Ok(records.get(key).cloned()),
                0,
                &move_cell(from, to),
            )
            .unwrap();
            assert_eq!(batch.summary.voxels_changed, 2);
            records.extend(batch.records);
            for (x, expected) in [(from, "minecraft:air"), (to, "minecraft:water")] {
                let read = read_blocks(
                    &mut |key| Ok(records.get(key).cloned()),
                    0,
                    [x, 0, 0],
                    [x, 0, 0],
                )
                .unwrap();
                let wire = serde_json::to_value(&read).unwrap();
                let index = wire["secondaryIndices"][0].as_u64().unwrap_or_default() as usize;
                assert_eq!(read.palette[index].name, expected);
                assert_eq!(
                    read.palette[read.indices[0] as usize].name,
                    if x == from {
                        "minecraft:air"
                    } else {
                        "minecraft:oak_fence"
                    }
                );
            }
        }
    }

    #[test]
    fn refuses_a_column_with_key_zero_and_header_minus_one_at_either_height() {
        let temp = tempfile::tempdir().unwrap();
        let db_dir = seed_world(temp.path());
        let key = crate::ChunkKey::build(
            0,
            0,
            crate::Dimension::Overworld,
            ChunkKeyTag::SubChunkPrefix,
            Some(0),
        )
        .unwrap();
        let payload = SubChunk {
            version: 9,
            signed_y: Some(-1),
            layers: vec![crate::BlockLayer {
                indices: vec![0; SUBCHUNK_VOLUME],
                palette: vec![air_palette_entry()],
            }],
        }
        .encode()
        .unwrap();
        let mut db = WorldDb::open(&db_dir).unwrap();
        db.commit_staged_records(&[(key.clone(), payload.clone())])
            .unwrap();
        drop(db);
        let mut db = WorldDb::open(&db_dir).unwrap();
        for y in [0, -16, 16] {
            let paint =
                WorldBlockEdit::new(0, y, 0).with_block("minecraft:stone", 1, NbtCompound::new());
            assert!(db.apply_edits(0, &[paint]).is_err(), "edited at {y}");
        }
        let record = crate::RawChunkRecord {
            key: crate::ChunkKey::parse(&key).unwrap(),
            payload: payload.clone(),
        };
        assert!(crate::decode_chunk_column(0, 0, crate::Dimension::Overworld, &[record]).is_err());
        let get = &mut |k: &[u8]| Ok((k == key).then(|| payload.clone()));
        assert!(read_blocks(get, 0, [0; 3], [0; 3]).is_err());
        assert!(prepare_edits(get, 0, &[WorldBlockEdit::new(0, 0, 0).erase()]).is_err());
        assert_eq!(db.get(&key).unwrap(), Some(payload));
        db.apply_edits(0, &[WorldBlockEdit::new(50, -5, -56).erase()])
            .unwrap();
    }

    #[test]
    fn apply_edits_writes_through_and_persists() {
        let temp = unique_temp("world-edit");
        let _ = std::fs::remove_dir_all(&temp);
        let db_dir = seed_world(&temp);

        // Edit through a fresh handle; the edit targets the seeded column
        // (x=50 -> col 3, y=-5 -> sy -1, z=-56 -> col -4).
        {
            let mut db = WorldDb::open(&db_dir).unwrap();
            let summary = db
                .apply_edits(
                    0,
                    &[WorldBlockEdit::new(50, -5, -56).with_block(
                        "minecraft:glowstone",
                        18_168_865,
                        NbtCompound::new(),
                    )],
                )
                .unwrap();
            assert_eq!(summary.sub_chunks_touched, 1);
            assert_eq!(summary.voxels_changed, 1);
        }

        // Re-open and verify the change persisted with palette intact.
        let db = WorldDb::open(&db_dir).unwrap();
        let key = crate::keys::ChunkKey::build(
            3,
            -4,
            crate::keys::Dimension::Overworld,
            ChunkKeyTag::SubChunkPrefix,
            Some(-1),
        )
        .unwrap();
        let bytes = db.get(&key).unwrap().unwrap();
        let sub = SubChunk::decode(&bytes, 2).unwrap();
        assert_eq!(sub.signed_y, Some(-1));
        let layer = &sub.layers[0];
        assert_eq!(layer.palette.len(), 2);
        let lx = 50usize.rem_euclid(16);
        let lz = (-56i32).rem_euclid(16) as usize;
        let ly = 11usize;
        assert_eq!(sub.primary_index(lx, ly, lz), Some(1));
        assert_eq!(
            layer.palette[1].get("name"),
            Some(&NbtTag::String("minecraft:glowstone".into()))
        );
        drop(db);
        let _ = std::fs::remove_dir_all(&temp);
    }

    #[test]
    fn an_edit_that_adds_a_sub_chunk_adds_it_to_the_index() {
        let directory = tempfile::tempdir().unwrap();
        let mut db = WorldDb::open(directory.path()).unwrap();
        let edits = [WorldBlockEdit::new(50, -5, -56).with_block(
            "minecraft:stone",
            18_168_865,
            NbtCompound::new(),
        )];
        db.apply_edits(0, &edits).unwrap();
        let dimension = crate::keys::Dimension::Overworld;
        assert!(db.has_sub_chunk_column(dimension, 3, -4));
        let records = db.load_sub_chunk_records(&[(3, -4)], dimension).unwrap();
        assert_eq!(records[&(3, -4)].len(), 1);
    }

    #[test]
    fn erase_replaces_a_voxel_with_air_and_persists() {
        let temp = unique_temp("world-erase");
        let _ = std::fs::remove_dir_all(&temp);
        let db_dir = seed_world(&temp);
        let key = crate::keys::ChunkKey::build(
            3,
            -4,
            crate::keys::Dimension::Overworld,
            ChunkKeyTag::SubChunkPrefix,
            Some(-1),
        )
        .unwrap();

        let mut db = WorldDb::open(&db_dir).unwrap();
        let summary = db
            .apply_edits(0, &[WorldBlockEdit::new(50, -5, -56).erase()])
            .unwrap();
        assert_eq!(summary.sub_chunks_touched, 1);
        assert_eq!(summary.voxels_changed, 1);
        drop(db);

        let db = WorldDb::open(&db_dir).unwrap();
        let bytes = db.get(&key).unwrap().unwrap();
        let sub = SubChunk::decode(&bytes, 2).unwrap();
        let index = sub
            .primary_index(50usize.rem_euclid(16), 11, (-56i32).rem_euclid(16) as usize)
            .unwrap();
        assert_eq!(
            sub.layers[0].palette[index as usize].get("name"),
            Some(&NbtTag::String("minecraft:air".into()))
        );
        drop(db);
        let _ = std::fs::remove_dir_all(&temp);
    }

    #[test]
    fn edits_across_chunk_and_subchunk_boundaries_group_correctly() {
        let temp = unique_temp("boundaries");
        let _ = std::fs::remove_dir_all(&temp);
        let db_dir = seed_world(&temp);

        let mut db = WorldDb::open(&db_dir).unwrap();
        // Three voxels: a real change in the seeded record (col 3,-4, sy -1
        // via y=-1), a no-op writing the same value that already exists, and
        // a fresh-column edit that materializes as air first.
        let edits = [
            WorldBlockEdit::new(50, -1, -56).with_block(
                "minecraft:glowstone",
                18_168_865,
                NbtCompound::new(),
            ),
            WorldBlockEdit::new(49, -1, -56).with_index(0),
            WorldBlockEdit::new(-1, 40, 17).with_block(
                "minecraft:diamond_block",
                18_168_865,
                NbtCompound::new(),
            ),
        ];
        let summary = db.apply_edits(0, &edits).unwrap();
        // The no-op must not count as a change.
        assert_eq!(summary.voxels_changed, 2);
        // Column (3,-4) Y=-1 exists; column (-1,1) Y=2 is created fresh.
        assert_eq!(summary.sub_chunks_touched, 2);

        let key_new = crate::keys::ChunkKey::build(
            -1,
            1,
            crate::keys::Dimension::Overworld,
            ChunkKeyTag::SubChunkPrefix,
            Some(2),
        )
        .unwrap();
        let bytes = db.get(&key_new).unwrap().unwrap();
        let sub = SubChunk::decode(&bytes, 2).unwrap();
        assert_eq!(sub.version, 9);
        assert_eq!(sub.primary_index(15, 8, 1), Some(1));
        drop(db);
        let _ = std::fs::remove_dir_all(&temp);
    }
}

#[cfg(test)]
mod host_error_tests {
    use super::WorldEditError;
    use salp_protocol::{ErrorCode, HostError};

    #[test]
    fn caller_edit_errors_reach_the_wire_as_invalid_input() {
        for error in [
            WorldEditError::CoordinateOutOfRange {
                x: 2,
                y: i32::MAX,
                z: -3,
            },
            WorldEditError::PaletteIndexOutOfRange { index: 65535 },
        ] {
            let detail = error.to_string();
            let projected = HostError::from(error);
            assert_eq!(projected.code, ErrorCode::InvalidInput);
            let wire = serde_json::to_value(projected).unwrap();
            assert_eq!(wire["code"], "invalid-input");
            assert_eq!(wire["message"], detail);
        }
    }

    #[test]
    fn read_or_snapshot_recovery_error_does_not_claim_a_failed_rollback() {
        let projected = HostError::from(WorldEditError::Recovery {
            message: "reading sub-chunk failed".into(),
        });
        assert_eq!(projected.code, ErrorCode::Internal);
        assert_eq!(projected.causes, ["reading sub-chunk failed"]);
    }
}
