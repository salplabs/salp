//! Sparse decoded storage retained for world GPU meshing. No geometry or picks
//! are constructed until a render region actually needs them.

use std::collections::{BTreeMap, HashMap};

use crate::chunk_preview::{ChunkPreviewError, RawChunkRecord, MAX_SUB_CHUNKS_PER_COLUMN};
use crate::subchunk::SubChunkView;
use crate::Dimension;
use salp_bedrock_formats::{McStructureBlock, NbtSequence, PaletteDecodeMode};

/// A sub-chunk storage layer in Bedrock's XZY order. Uniform layers retain one
/// index instead of allocating 4096 copies. Palette IDs address the column.
#[derive(Debug, Clone)]
pub struct DecodedBlockLayer {
    indices: DecodedBlockIndices,
    palette: Vec<u32>,
    /// Built by the first reader that needs them; every later mesh, level
    /// and region reuses them, since both depend only on the blocks.
    /// Plain-cube render classes (solid, cut-out, blended) for coarse levels.
    cubes: std::sync::OnceLock<RowMasks>,
    /// Mesher cell flags (occluder, cube, extra) for column masks.
    cells: std::sync::OnceLock<RowMasks>,
}

/// Three row masks per column of a layer: bit `y` of mask `k` is set when
/// row `y` holds a block with property `k`. Meshes and coarse levels read
/// these instead of classifying every block of every layer again.
#[derive(Debug, Clone)]
pub(crate) enum RowMasks {
    /// Every column has these masks.
    Uniform([u16; 3]),
    /// Indexed by `x * 16 + z`, with `present` bit `k` set when any column has
    /// a non-zero mask for property `k`.
    Columns {
        columns: Box<[[u16; 3]]>,
        present: u8,
    },
}

#[derive(Debug, Clone)]
enum DecodedBlockIndices {
    Uniform(u8),
    Byte(Box<[u8]>),
}

impl DecodedBlockLayer {
    /// Column-level palette IDs, indexed by this layer's storage indices.
    pub fn palette(&self) -> &[u32] {
        &self.palette
    }

    /// Column palette index when this storage layer has one value throughout.
    pub(crate) fn uniform_index(&self) -> Option<u32> {
        match self.indices {
            DecodedBlockIndices::Uniform(index) => Some(self.palette[usize::from(index)]),
            DecodedBlockIndices::Byte(_) => None,
        }
    }

    /// Write rows `y` of column `(x, z)` to `out`, mapping each storage
    /// index through `table` (one entry per [`Self::palette`] entry).
    /// Returns the value of a uniform layer.
    #[inline]
    pub fn copy_rows(
        &self,
        x: usize,
        z: usize,
        y: std::ops::Range<usize>,
        table: &[u32],
        out: &mut [u32],
    ) -> Option<u32> {
        let start = x * 256 + z * 16;
        let rows = start + y.start..start + y.end;
        match &self.indices {
            DecodedBlockIndices::Uniform(index) => {
                let value = table[usize::from(*index)];
                out.fill(value);
                return Some(value);
            }
            DecodedBlockIndices::Byte(indices) => {
                for (cell, &index) in out.iter_mut().zip(&indices[rows]) {
                    *cell = table[usize::from(index)];
                }
            }
        }
        None
    }

    /// The layer's plain-cube class masks; `class` gives the cube class
    /// (below 3, or none) of a [`Self::palette`] value (a column palette
    /// index).
    pub(crate) fn cube_masks(&self, class: impl Fn(u32) -> u8) -> &RowMasks {
        self.cubes.get_or_init(|| {
            self.row_masks(|index| match class(index) {
                class @ 0..=2 => 1 << class,
                _ => 0,
            })
        })
    }

    /// The layer's cell flag masks; `flags` gives the three flag bits
    /// (occluder, cube, extra) of a [`Self::palette`] value.
    pub(crate) fn cell_masks(&self, flags: impl Fn(u32) -> u8) -> &RowMasks {
        self.cells.get_or_init(|| self.row_masks(flags))
    }

    fn row_masks(&self, bits: impl Fn(u32) -> u8) -> RowMasks {
        let mut entries: Vec<u8> = self.palette.iter().map(|&index| bits(index) & 7).collect();
        let spread = |bits: u8| [0, 1, 2].map(|k| u16::from(bits >> k & 1) * u16::MAX);
        match &self.indices {
            DecodedBlockIndices::Uniform(index) => {
                RowMasks::Uniform(spread(entries[usize::from(*index)]))
            }
            _ if entries.iter().all(|&bits| bits == 0) => RowMasks::Uniform([0; 3]),
            DecodedBlockIndices::Byte(indices) => {
                // Byte indices address at most 256 entries.
                entries.resize(256, 0);
                let entries: &[u8; 256] = entries[..256].try_into().unwrap();
                let mut columns = vec![[0u16; 3]; 256].into_boxed_slice();
                let mut present = 0u8;
                for (masks, rows) in columns.iter_mut().zip(indices.as_chunks::<16>().0) {
                    let mut row_bits = [0u8; 16];
                    for (slot, &index) in row_bits.iter_mut().zip(rows) {
                        *slot = entries[usize::from(index)];
                    }
                    // Eight rows per word; one multiply gathers each property
                    // bit of all eight into consecutive mask bits.
                    let low = u64::from_le_bytes(row_bits[..8].try_into().unwrap());
                    let high = u64::from_le_bytes(row_bits[8..].try_into().unwrap());
                    let gather = |word: u64, k: u32| {
                        ((word >> k) & 0x0101_0101_0101_0101).wrapping_mul(0x0102_0408_1020_4080)
                            >> 56
                    };
                    let m = [0, 1, 2].map(|k| (gather(low, k) | gather(high, k) << 8) as u16);
                    if m[0] != 0 {
                        present |= 1;
                    }
                    if m[1] != 0 {
                        present |= 2;
                    }
                    if m[2] != 0 {
                        present |= 4;
                    }
                    *masks = m;
                }
                if present == 0 {
                    RowMasks::Uniform([0; 3])
                } else {
                    RowMasks::Columns { columns, present }
                }
            }
        }
    }

    /// The storage index at `(x, y, z)`, which addresses [`Self::palette`].
    #[inline]
    pub fn storage_index(&self, x: usize, y: usize, z: usize) -> usize {
        let offset = x * 256 + z * 16 + y;
        usize::from(match &self.indices {
            DecodedBlockIndices::Uniform(index) => *index,
            DecodedBlockIndices::Byte(indices) => indices[offset],
        })
    }

    #[inline]
    pub fn palette_at(&self, x: usize, y: usize, z: usize) -> u32 {
        let offset = x * 256 + z * 16 + y;
        let index = match &self.indices {
            DecodedBlockIndices::Uniform(index) => *index,
            DecodedBlockIndices::Byte(indices) => indices[offset],
        };
        self.palette[usize::from(index)]
    }

    fn estimated_bytes(&self) -> usize {
        self.palette.capacity() * 4
            + match &self.indices {
                DecodedBlockIndices::Uniform(_) => 0,
                // Includes room for both row masks, built on first use, so
                // the size does not change after a cache counted it.
                DecodedBlockIndices::Byte(indices) => {
                    indices.len() + 2 * 256 * std::mem::size_of::<[u16; 3]>()
                }
            }
    }
}

#[derive(Debug, Clone)]
pub struct DecodedChunkSlab {
    pub primary: Option<DecodedBlockLayer>,
    pub secondary: Option<DecodedBlockLayer>,
}

/// Column metadata plus sparse 16³ slabs. Missing sub-chunks remain empty slots;
/// vertically distant records never allocate voxel arrays for the gap.
#[derive(Debug, Clone)]
pub struct DecodedChunkColumn {
    pub x: i32,
    pub z: i32,
    pub dimension: Dimension,
    pub y_base: i32,
    pub layer_count: u32,
    /// Process-wide block ids; [`Self::block`] reads one.
    pub palette: Vec<u32>,
    pub slabs: Vec<Option<DecodedChunkSlab>>,
}

impl DecodedChunkColumn {
    /// The block at column palette index `index`.
    pub fn block(&self, index: u32) -> McStructureBlock {
        crate::block_registry::blocks()
            .block(self.palette[index as usize])
            .clone()
    }

    pub fn estimated_bytes(&self) -> usize {
        std::mem::size_of_val(self)
            + self.palette.capacity() * 4
            + self.slabs.capacity() * std::mem::size_of::<Option<DecodedChunkSlab>>()
            + self
                .slabs
                .iter()
                .flatten()
                .flat_map(|slab| [&slab.primary, &slab.secondary])
                .flatten()
                .map(DecodedBlockLayer::estimated_bytes)
                .sum::<usize>()
    }
}

/// Block ids of a batch's palette entries. Bedrock repeats the same block
/// states in every column and sub-chunk, byte for byte, so each distinct entry
/// is parsed once per batch. Keep one per decoding thread for the length of a
/// batch; ids are process-wide, so nothing a later batch reads depends on it.
#[derive(Default)]
pub struct PaletteTable {
    /// Entry NBT bytes → block id.
    by_bytes: HashMap<Box<[u8]>, u32>,
    /// Per block id, its index in the column being decoded or `u32::MAX`
    /// (reset through `touched` after each column).
    in_column: Vec<u32>,
    touched: Vec<u32>,
}

impl PaletteTable {
    pub fn new() -> Self {
        Self::default()
    }

    /// The block id of palette entry `index` of `palette`.
    fn entry(&mut self, palette: &NbtSequence<'_>, index: usize) -> u32 {
        let bytes = palette.root_bytes(index);
        if let Some(&id) = self.by_bytes.get(bytes) {
            return id;
        }
        let entry = palette.parse_root(index);
        let block = McStructureBlock::from_palette_node(entry.root(), PaletteDecodeMode::Lenient)
            .unwrap_or_else(|_| McStructureBlock::air());
        let id = crate::block_registry::intern(block);
        if id as usize >= self.in_column.len() {
            self.in_column.resize(id as usize + 1, u32::MAX);
        }
        self.by_bytes.insert(bytes.into(), id);
        id
    }
}

/// Decode a column without the legacy greedy-quads/picks intermediate. Newer
/// repeated Y records win; version-9 signed heights override the record key.
pub fn decode_chunk_column(
    x: i32,
    z: i32,
    dimension: Dimension,
    records: &[RawChunkRecord],
) -> Result<DecodedChunkColumn, ChunkPreviewError> {
    decode_chunk_column_with(&mut PaletteTable::new(), x, z, dimension, records)
}

/// [`decode_chunk_column`] sharing parsed palette entries with the other
/// columns of a batch through `table`. The result does not depend on what
/// `table` already holds.
pub fn decode_chunk_column_with(
    table: &mut PaletteTable,
    x: i32,
    z: i32,
    dimension: Dimension,
    records: &[RawChunkRecord],
) -> Result<DecodedChunkColumn, ChunkPreviewError> {
    let mut by_y = BTreeMap::new();
    for record in records {
        if (record.key.x, record.key.z, record.key.dimension) != (x, z, dimension) {
            return Err(ChunkPreviewError::Decode {
                message: format!(
                    "record for chunk {},{} does not belong in column {x},{z}",
                    record.key.x, record.key.z
                ),
            });
        }
        let sub_chunk = SubChunkView::decode(&record.payload, 2)?;
        let y = sub_chunk
            .signed_y
            .or(record.key.sub_chunk_index)
            .ok_or_else(|| ChunkPreviewError::Decode {
                message: "sub-chunk record without a Y index".into(),
            })?;
        by_y.insert(y, sub_chunk);
    }
    let (&y_low, _) = by_y
        .first_key_value()
        .ok_or_else(|| ChunkPreviewError::Decode {
            message: "chunk has no sub-chunk records".into(),
        })?;
    let span = usize::try_from(i32::from(*by_y.last_key_value().unwrap().0) - i32::from(y_low) + 1)
        .unwrap();
    if span > MAX_SUB_CHUNKS_PER_COLUMN {
        return Err(ChunkPreviewError::Decode { message: format!("chunk spans {span} sub-chunk layers which exceeds the supported {MAX_SUB_CHUNKS_PER_COLUMN}") });
    }
    let mut palette = Vec::<u32>::new();
    let mut slabs = vec![None; span];
    let mut pending = Vec::with_capacity(by_y.len());
    for (y, chunk) in by_y {
        let mut layers = Vec::with_capacity(2);
        for layer in chunk.layers {
            let mut remap = Vec::with_capacity(layer.palette.len());
            for entry in 0..layer.palette.len() {
                let block = table.entry(&layer.palette, entry);
                let slot = &mut table.in_column[block as usize];
                if *slot == u32::MAX {
                    *slot = palette.len() as u32;
                    table.touched.push(block);
                    palette.push(block);
                }
                remap.push(*slot);
            }
            layers.push((layer.indices, remap));
        }
        pending.push(((i32::from(y) - i32::from(y_low)) as usize, layers));
    }
    for block in table.touched.drain(..) {
        table.in_column[block as usize] = u32::MAX;
    }
    let blocks = crate::block_registry::blocks();
    let air: Vec<bool> = palette.iter().map(|&id| blocks.is_air(id)).collect();
    drop(blocks);
    for (slot, layers) in pending {
        let mut layers = layers
            .into_iter()
            .map(|(indices, remap)| decoded_layer(indices, remap, &air));
        slabs[slot] = Some(DecodedChunkSlab {
            primary: layers.next().flatten(),
            secondary: layers.next().flatten(),
        });
    }
    Ok(DecodedChunkColumn {
        x,
        z,
        dimension,
        y_base: i32::from(y_low) * 16,
        layer_count: span as u32,
        palette,
        slabs,
    })
}

/// A layer of storage `indices` (empty: all 0) whose palette maps to column
/// IDs through `remap`, or `None` when it holds only air (`air` per column
/// palette entry).
fn decoded_layer(indices: Vec<u8>, remap: Vec<u32>, air: &[bool]) -> Option<DecodedBlockLayer> {
    let mut is_air = [false; 256];
    for (slot, &index) in is_air.iter_mut().zip(&remap) {
        *slot = air[index as usize];
    }
    let first = indices.first().copied().unwrap_or(0);
    let indices = if indices.iter().all(|&index| index == first) {
        if is_air[usize::from(first)] {
            return None;
        }
        DecodedBlockIndices::Uniform(first)
    } else if is_air.iter().take(remap.len()).any(|&air| air)
        && indices.iter().all(|&index| is_air[usize::from(index)])
    {
        return None;
    } else {
        DecodedBlockIndices::Byte(indices.into_boxed_slice())
    };
    Some(DecodedBlockLayer {
        indices,
        palette: remap,
        cubes: std::sync::OnceLock::new(),
        cells: std::sync::OnceLock::new(),
    })
}

impl RowMasks {
    /// The masks of column `(x, z)`.
    #[inline]
    pub(crate) fn at(&self, x: usize, z: usize) -> [u16; 3] {
        match self {
            Self::Uniform(masks) => *masks,
            Self::Columns { columns, .. } => columns[x * 16 + z],
        }
    }

    /// Bitmask of properties `0..3` that appear in at least one column.
    #[inline]
    pub(crate) fn present(&self) -> u8 {
        match self {
            Self::Uniform(masks) => {
                u8::from(masks[0] != 0)
                    | (u8::from(masks[1] != 0) << 1)
                    | (u8::from(masks[2] != 0) << 2)
            }
            Self::Columns { present, .. } => *present,
        }
    }

    /// Whether any row of any column has a property set.
    pub(crate) fn any(&self) -> bool {
        !matches!(self, Self::Uniform([0, 0, 0]))
    }
}
