//! Region meshing, face visibility, and voxel picking.

use std::cell::RefCell;
use std::ops::Range;

use super::*;
use crate::block_shape::{block_shape, has_model_geometry, BlockShape};
use crate::voxel_mesh::{mesh_dense_cells, PreparedVoxelPalette, NO_CELL};

// Bit-pack cube/occlusion flags into the upper bits of each palette index so
// every face test runs on a single u32 without chasing `palette` or `shapes`
// arrays on every neighbor lookup.
//   bit 31: occludes (full opaque cube)
//   bit 30: is_cube (opaque or transparent cube)
//   bits 0..30: palette index (0u32 == non-cube / air / empty)
const PACKED_OCCLUDES: u32 = 1 << 31;
const PACKED_CUBE: u32 = 1 << 30;
const PACKED_PALETTE_MASK: u32 = PACKED_CUBE - 1;
const MAX_RETAINED_SCRATCH_VOXELS: usize = 262_144;

#[derive(Default)]
struct MeshScratch {
    model_candidates: Vec<bool>,
    palette_packed: Vec<u32>,
    packed: Vec<u32>,
    // Bitplane fast path (sz <= 64):
    quads: Vec<StructureQuad>,
    cube_bits: Vec<u64>,
    opaque_bits: Vec<u64>,
    picked_bits: Vec<u64>,
    picked_y: Vec<bool>,
    x_all_opaque: Vec<u64>,
    y_all_opaque: Vec<u64>,
    x_any_cube: Vec<u64>,
    y_any_cube: Vec<u64>,
    row_bits: Vec<u64>,
    north_col_bits: Vec<u64>,
    south_col_bits: Vec<u64>,
    // Scalar fallback path (sz > 64):
    picked: Vec<bool>,
    opaque_x: Vec<usize>,
    opaque_y: Vec<usize>,
    opaque_z: Vec<usize>,
    cube_x: Vec<bool>,
    cube_y: Vec<bool>,
    cube_z: Vec<bool>,
    mask: Vec<i32>,
}

impl MeshScratch {
    fn maybe_shrink(&mut self, total_voxels: usize) {
        if total_voxels > MAX_RETAINED_SCRATCH_VOXELS {
            *self = Self::default();
        }
    }
}

thread_local! {
    static MESH_SCRATCH: RefCell<MeshScratch> = RefCell::new(MeshScratch::default());
}

#[inline(always)]
fn packed_face_exposed(cell: u32, neighbor: u32, palette: &[McStructureBlock]) -> bool {
    if (neighbor & PACKED_OCCLUDES) != 0 {
        return false;
    }
    if neighbor == 0 {
        return true;
    }
    let current_idx = (cell & PACKED_PALETTE_MASK) as usize;
    let neighbor_idx = (neighbor & PACKED_PALETTE_MASK) as usize;
    if current_idx == neighbor_idx {
        return false;
    }
    palette[current_idx] != palette[neighbor_idx]
}

#[inline]
fn bitset_trailing_ones(words: &[u64], start: usize) -> usize {
    let mut word_idx = start >> 6;
    let bit = start & 63;
    let first = words[word_idx] >> bit;
    let first_ones = first.trailing_ones() as usize;
    if first_ones < 64 - bit {
        return first_ones;
    }
    let mut total = first_ones;
    word_idx += 1;
    while word_idx < words.len() {
        let ones = words[word_idx].trailing_ones() as usize;
        total += ones;
        if ones < 64 {
            break;
        }
        word_idx += 1;
    }
    total
}

#[inline]
fn bitset_all_set(words: &[u64], start: usize, len: usize) -> bool {
    let mut word_idx = start >> 6;
    let mut bit = start & 63;
    let mut remaining = len;
    while remaining > 0 {
        let take = remaining.min(64 - bit);
        let mask = if take == 64 {
            u64::MAX
        } else {
            ((1u64 << take) - 1) << bit
        };
        if (words[word_idx] & mask) != mask {
            return false;
        }
        remaining -= take;
        word_idx += 1;
        bit = 0;
    }
    true
}

#[inline]
fn bitset_clear_range(words: &mut [u64], start: usize, len: usize) {
    let mut word_idx = start >> 6;
    let mut bit = start & 63;
    let mut remaining = len;
    while remaining > 0 {
        let take = remaining.min(64 - bit);
        let mask = if take == 64 {
            u64::MAX
        } else {
            ((1u64 << take) - 1) << bit
        };
        words[word_idx] &= !mask;
        remaining -= take;
        word_idx += 1;
        bit = 0;
    }
}

#[inline]
#[allow(clippy::too_many_arguments)]
fn greedy_merge_bitmask_z(
    row_bits: &mut [u64],
    packed: &[u32],
    base: usize,
    u_stride: usize,
    u_start: usize,
    u_end: usize,
    direction: FaceDirection,
    fixed: u32,
    quads: &mut Vec<StructureQuad>,
) {
    // Bitmask greedy merging over Z-rows (`v = z <= 64`): jumps directly to
    // exposed bits with `trailing_zeros`, rejects non-matching rows in one
    // bitwise check, and clears merged rectangles with `&= !span_mask` instead
    // of calling `memset` on a dense `i32` mask.
    for u in u_start..=u_end {
        while row_bits[u] != 0 {
            let v = row_bits[u].trailing_zeros() as usize;
            let row_start = base + u * u_stride;
            let row_packed = &packed[row_start..];
            let cell = row_packed[v];
            let max_h = (row_bits[u] >> v).trailing_ones() as usize;
            let mut height = 1usize;
            while height < max_h && row_packed[v + height] == cell {
                height += 1;
            }
            let span_mask = if height == 64 {
                u64::MAX
            } else {
                ((1u64 << height) - 1) << v
            };
            let mut width = 1usize;
            if height == 1 {
                let mut next_idx = row_start + u_stride + v;
                while u + width <= u_end {
                    if (row_bits[u + width] & span_mask) == 0 || packed[next_idx] != cell {
                        break;
                    }
                    width += 1;
                    next_idx += u_stride;
                }
            } else {
                let mut next_idx = row_start + u_stride + v;
                'extend_width: while u + width <= u_end {
                    if (row_bits[u + width] & span_mask) != span_mask {
                        break;
                    }
                    for &next_cell in &packed[next_idx..next_idx + height] {
                        if next_cell != cell {
                            break 'extend_width;
                        }
                    }
                    width += 1;
                    next_idx += u_stride;
                }
            }
            for bits in &mut row_bits[u..u + width] {
                *bits &= !span_mask;
            }
            let (x, y, z) = face_plane_coordinates(direction, fixed, u as u32, v as u32);
            quads.push(StructureQuad {
                x,
                y,
                z,
                width: width as u32,
                height: height as u32,
                palette_index: cell & PACKED_PALETTE_MASK,
                direction,
            });
        }
    }
}

#[inline]
#[allow(clippy::too_many_arguments)]
fn greedy_merge_bitmask_ns(
    slice_bits: &mut [u64],
    words_y: usize,
    packed: &[u32],
    stride_x: usize,
    stride_y: usize,
    min_x: usize,
    max_x: usize,
    direction: FaceDirection,
    z: usize,
    quads: &mut Vec<StructureQuad>,
) {
    if words_y == 1 {
        for x in min_x..=max_x {
            while slice_bits[x] != 0 {
                let y = slice_bits[x].trailing_zeros() as usize;
                let x_base = x * stride_x + z;
                let cell = packed[x_base + y * stride_y];
                let max_h = (slice_bits[x] >> y).trailing_ones() as usize;
                let mut height = 1usize;
                while height < max_h && packed[x_base + (y + height) * stride_y] == cell {
                    height += 1;
                }
                let span_mask = if height == 64 {
                    u64::MAX
                } else {
                    ((1u64 << height) - 1) << y
                };
                let mut width = 1usize;
                'extend_width: while x + width <= max_x {
                    if (slice_bits[x + width] & span_mask) != span_mask {
                        break;
                    }
                    let next_x_base = (x + width) * stride_x + z;
                    for dy in 0..height {
                        if packed[next_x_base + (y + dy) * stride_y] != cell {
                            break 'extend_width;
                        }
                    }
                    width += 1;
                }
                for bits in &mut slice_bits[x..x + width] {
                    *bits &= !span_mask;
                }
                quads.push(StructureQuad {
                    x: x as u32,
                    y: y as u32,
                    z: z as u32,
                    width: width as u32,
                    height: height as u32,
                    palette_index: cell & PACKED_PALETTE_MASK,
                    direction,
                });
            }
        }
        return;
    }

    for x in min_x..=max_x {
        let col_off = x * words_y;
        for w in 0..words_y {
            while slice_bits[col_off + w] != 0 {
                let bit = slice_bits[col_off + w].trailing_zeros() as usize;
                let y = (w << 6) + bit;
                let x_base = x * stride_x + z;
                let cell = packed[x_base + y * stride_y];
                let max_h = bitset_trailing_ones(&slice_bits[col_off..col_off + words_y], y);
                let mut height = 1usize;
                while height < max_h && packed[x_base + (y + height) * stride_y] == cell {
                    height += 1;
                }
                let mut width = 1usize;
                'extend_width: while x + width <= max_x {
                    let next_col_off = (x + width) * words_y;
                    if !bitset_all_set(&slice_bits[next_col_off..next_col_off + words_y], y, height)
                    {
                        break;
                    }
                    let next_x_base = (x + width) * stride_x + z;
                    for dy in 0..height {
                        if packed[next_x_base + (y + dy) * stride_y] != cell {
                            break 'extend_width;
                        }
                    }
                    width += 1;
                }
                for dx in 0..width {
                    let clear_off = (x + dx) * words_y;
                    bitset_clear_range(&mut slice_bits[clear_off..clear_off + words_y], y, height);
                }
                quads.push(StructureQuad {
                    x: x as u32,
                    y: y as u32,
                    z: z as u32,
                    width: width as u32,
                    height: height as u32,
                    palette_index: cell & PACKED_PALETTE_MASK,
                    direction,
                });
            }
        }
    }
}

#[derive(Debug, Clone, Copy)]
struct StructureRegionBounds {
    min_x: u32,
    min_y: u32,
    min_z: u32,
    max_x: u32,
    max_y: u32,
    max_z: u32,
}

impl StructureRegionBounds {
    fn for_key(size: McStructureSize, key: StructureRegionKey) -> Self {
        let min_x = key.x * STRUCTURE_RENDER_REGION_AXIS;
        let min_y = key.y * STRUCTURE_RENDER_REGION_AXIS;
        let min_z = key.z * STRUCTURE_RENDER_REGION_AXIS;
        Self {
            min_x,
            min_y,
            min_z,
            max_x: (min_x + STRUCTURE_RENDER_REGION_AXIS).min(size.x),
            max_y: (min_y + STRUCTURE_RENDER_REGION_AXIS).min(size.y),
            max_z: (min_z + STRUCTURE_RENDER_REGION_AXIS).min(size.z),
        }
    }
}

pub(super) fn all_structure_region_keys(size: McStructureSize) -> Vec<StructureRegionKey> {
    let axis = STRUCTURE_RENDER_REGION_AXIS;
    let x_count = size.x.div_ceil(axis);
    let y_count = size.y.div_ceil(axis);
    let z_count = size.z.div_ceil(axis);
    let mut keys = Vec::with_capacity((x_count * y_count * z_count) as usize);
    for x in 0..x_count {
        for y in 0..y_count {
            for z in 0..z_count {
                keys.push(StructureRegionKey { x, y, z });
            }
        }
    }
    keys
}

impl McStructureDocument {
    #[cfg(test)]
    pub(super) fn region_preview(&self, key: StructureRegionKey) -> StructureRegionScene {
        self.region_preview_with_palette(key, &PreparedVoxelPalette::new(&self.palette))
    }

    pub(super) fn region_preview_with_palette(
        &self,
        key: StructureRegionKey,
        prepared: &PreparedVoxelPalette,
    ) -> StructureRegionScene {
        let bounds = StructureRegionBounds::for_key(self.size, key);
        let min = [bounds.min_x, bounds.min_y, bounds.min_z];
        let max = [bounds.max_x, bounds.max_y, bounds.max_z];
        // What each palette index shows: itself, or nothing for air.
        let shown: Vec<u32> = (0..self.palette.len() as u32)
            .map(|index| {
                if prepared.is_air(index) {
                    NO_CELL
                } else {
                    index
                }
            })
            .collect();
        // -1 and indices behind the palette show nothing.
        let show = |index: i32| shown.get(index as u32 as usize).copied().unwrap_or(NO_CELL);
        let mesh_layer = |block_at: &dyn Fn(Range<usize>, &mut [u32])| {
            let mut picks = Vec::new();
            let (cells, size) = self.region_cells(min, max, block_at);
            let mesh = mesh_dense_cells(
                &cells,
                &self.palette,
                prepared,
                min.map(|value| value as i32),
                size,
                |cell, palette_index| {
                    picks.push(StructurePickBlock {
                        x: cell[0] as u32,
                        y: cell[1] as u32,
                        z: cell[2] as u32,
                        palette_index,
                    });
                },
            )
            .unwrap_or_default();
            (mesh, picks)
        };
        let (mesh, pick_blocks) = mesh_layer(&|row, out| {
            let layers = self.primary[row.clone()].iter().zip(&self.secondary[row]);
            for (out, (&primary, &secondary)) in out.iter_mut().zip(layers) {
                *out = show(if primary >= 0 { primary } else { secondary });
            }
        });
        // Most structures have no secondary blocks. Inspect contiguous Z rows
        // before entering the mesher, avoiding another full culling/lighting
        // traversal and scratch allocation for a genuinely empty layer.
        let has_secondary = (min[0]..max[0]).any(|x| {
            (min[1]..max[1]).any(|y| {
                let start = ((x * self.size.y + y) * self.size.z + min[2]) as usize;
                self.secondary[start..start + (max[2] - min[2]) as usize]
                    .iter()
                    .any(|&index| show(index) != NO_CELL)
            })
        });
        let (secondary_mesh, secondary_pick_blocks) = if has_secondary {
            mesh_layer(&|row, out| {
                for (out, &index) in out.iter_mut().zip(&self.secondary[row]) {
                    *out = show(index);
                }
            })
        } else {
            Default::default()
        };
        StructureRegionScene {
            key,
            mesh,
            secondary_mesh,
            pick_blocks,
            secondary_pick_blocks,
        }
    }

    /// The cells `min..max` and those one step around them, as
    /// [`mesh_dense_cells`] takes them, and the size of that box. `read`
    /// writes what a row of cells along z shows.
    fn region_cells(
        &self,
        min: [u32; 3],
        max: [u32; 3],
        read: &dyn Fn(Range<usize>, &mut [u32]),
    ) -> (Vec<u32>, [usize; 3]) {
        let McStructureSize { x, y, z } = self.size;
        let limit = [x, y, z];
        let size = [0, 1, 2].map(|axis| (max[axis] - min[axis]) as usize + 2);
        let mut cells = vec![NO_CELL; size[0] * size[1] * size[2]];
        // The structure's part of the box; nothing is around the structure.
        let [xs, ys, zs] =
            [0, 1, 2].map(|axis| min[axis].saturating_sub(1)..(max[axis] + 1).min(limit[axis]));
        let mut row = [NO_CELL; STRUCTURE_RENDER_REGION_AXIS as usize + 2];
        let row = &mut row[..zs.len()];
        for x in xs {
            let slab = (x + 1 - min[0]) as usize * size[2] + (zs.start + 1 - min[2]) as usize;
            for y in ys.clone() {
                let start = ((x * self.size.y + y) * self.size.z + zs.start) as usize;
                read(start..start + row.len(), row);
                let first = slab * size[1] + (y + 1 - min[1]) as usize;
                for (cell, &shown) in cells[first..].iter_mut().step_by(size[1]).zip(&*row) {
                    *cell = shown;
                }
            }
        }
        (cells, size)
    }
}

fn blocks_show_interface(
    palette: &[McStructureBlock],
    shapes: &[BlockShape],
    current_index: i32,
    neighbor_index: i32,
) -> bool {
    let Some((neighbor, shape)) = usize::try_from(neighbor_index)
        .ok()
        .and_then(|index| Some((palette.get(index)?, *shapes.get(index)?)))
    else {
        return true;
    };
    if shape.occludes() {
        return false;
    }
    if !shape.is_cube() {
        return true;
    }
    // Most neighbors already share one palette index. Avoid comparing their
    // authored state maps in the transparent-cube hot path.
    if current_index == neighbor_index {
        return false;
    }
    // Adjacent identical glass, water or ice form one surface.
    usize::try_from(current_index)
        .ok()
        .and_then(|index| palette.get(index))
        .is_none_or(|current| current != neighbor)
}

pub(crate) fn compact_quads(
    block_indices: &[i32],
    size: McStructureSize,
    palette: &[McStructureBlock],
) -> Vec<StructureQuad> {
    compact_quads_internal(block_indices, size, palette, false, None).0
}

/// Build greedy quads and the unique visible voxels in one surface traversal.
/// World previews use both results, so keeping the pick collection in this
/// pass avoids rescanning every voxel after meshing has already established
/// which faces are exposed.
pub fn compact_quads_with_picks(
    block_indices: &[i32],
    size: McStructureSize,
    palette: &[McStructureBlock],
) -> (Vec<StructureQuad>, Vec<StructurePickBlock>) {
    compact_quads_internal(block_indices, size, palette, true, None)
}

impl PreparedVoxelPalette {
    /// Mesh a preview layer using the classification of the same ordered palette.
    pub fn compact_quads_with_picks(
        &self,
        block_indices: &[i32],
        size: McStructureSize,
        palette: &[McStructureBlock],
    ) -> (Vec<StructureQuad>, Vec<StructurePickBlock>) {
        compact_quads_internal(block_indices, size, palette, true, Some(self))
    }
}

pub(super) fn compact_quads_internal(
    block_indices: &[i32],
    size: McStructureSize,
    palette: &[McStructureBlock],
    collect_picks: bool,
    prepared: Option<&PreparedVoxelPalette>,
) -> (Vec<StructureQuad>, Vec<StructurePickBlock>) {
    let mut quads = Vec::new();
    let mut pick_blocks = Vec::new();
    // Uniform layers need no masks or per-palette scratch. This includes
    // custom cubes and non-cube models: their instances remain pickable even
    // where the fallback has no visible faces.
    let uniform = block_indices
        .first()
        .copied()
        .filter(|first| block_indices.iter().all(|index| index == first));
    if let Some(uniform) = uniform {
        let Some(block) = usize::try_from(uniform)
            .ok()
            .and_then(|index| palette.get(index))
        else {
            return (quads, pick_blocks);
        };
        if block.is_air() {
            return (quads, pick_blocks);
        }
        let palette_index = uniform as u32;
        let shape = prepared.map_or_else(|| block_shape(block), |p| p.shape(palette_index));
        if shape.is_cube() {
            quads.extend([
                StructureQuad {
                    x: 0,
                    y: 0,
                    z: 0,
                    width: size.y,
                    height: size.z,
                    palette_index,
                    direction: FaceDirection::West,
                },
                StructureQuad {
                    x: size.x - 1,
                    y: 0,
                    z: 0,
                    width: size.y,
                    height: size.z,
                    palette_index,
                    direction: FaceDirection::East,
                },
                StructureQuad {
                    x: 0,
                    y: 0,
                    z: 0,
                    width: size.x,
                    height: size.z,
                    palette_index,
                    direction: FaceDirection::Down,
                },
                StructureQuad {
                    x: 0,
                    y: size.y - 1,
                    z: 0,
                    width: size.x,
                    height: size.z,
                    palette_index,
                    direction: FaceDirection::Up,
                },
                StructureQuad {
                    x: 0,
                    y: 0,
                    z: 0,
                    width: size.x,
                    height: size.y,
                    palette_index,
                    direction: FaceDirection::North,
                },
                StructureQuad {
                    x: 0,
                    y: 0,
                    z: size.z - 1,
                    width: size.x,
                    height: size.y,
                    palette_index,
                    direction: FaceDirection::South,
                },
            ]);
        }
        if collect_picks && shape != BlockShape::Air {
            let all_cells = prepared.map_or_else(
                || has_model_geometry(block, shape),
                |p| p.is_model_candidate(palette_index),
            );
            let interior = size.x.saturating_sub(2) as usize
                * size.y.saturating_sub(2) as usize
                * size.z.saturating_sub(2) as usize;
            pick_blocks.reserve(if all_cells {
                block_indices.len()
            } else {
                block_indices.len().saturating_sub(interior)
            });
            for y in 0..size.y {
                for z in 0..size.z {
                    if all_cells || y == 0 || y + 1 == size.y || z == 0 || z + 1 == size.z {
                        for x in 0..size.x {
                            pick_blocks.push(StructurePickBlock {
                                x,
                                y,
                                z,
                                palette_index,
                            });
                        }
                    } else {
                        // Keep Y/Z/X picking order while skipping interior X
                        // cells instead of testing every voxel in a solid layer.
                        pick_blocks.push(StructurePickBlock {
                            x: 0,
                            y,
                            z,
                            palette_index,
                        });
                        if size.x > 1 {
                            pick_blocks.push(StructurePickBlock {
                                x: size.x - 1,
                                y,
                                z,
                                palette_index,
                            });
                        }
                    }
                }
            }
        }
        return (quads, pick_blocks);
    }
    let sx = size.x as usize;
    let sy = size.y as usize;
    let sz = size.z as usize;
    let total_voxels = sx.saturating_mul(sy).saturating_mul(sz);
    if total_voxels == 0 || block_indices.len() < total_voxels {
        return (quads, pick_blocks);
    }

    // Palette indices must not collide with the flag bits. Real palettes are
    // orders of magnitude smaller, so this guard never fires in practice.
    assert!(palette.len() <= PACKED_PALETTE_MASK as usize);

    let run = |scratch: &mut MeshScratch| {
        if sz <= 64 {
            compact_quads_bitplane(
                block_indices,
                sx,
                sy,
                sz,
                total_voxels,
                palette,
                collect_picks,
                prepared,
                scratch,
            )
        } else {
            compact_quads_scalar(
                block_indices,
                sx,
                sy,
                sz,
                total_voxels,
                palette,
                collect_picks,
                prepared,
                scratch,
            )
        }
    };

    MESH_SCRATCH.with(|cell| match cell.try_borrow_mut() {
        Ok(mut scratch) => {
            let result = run(&mut scratch);
            scratch.maybe_shrink(total_voxels);
            result
        }
        Err(_) => {
            let mut scratch = MeshScratch::default();
            run(&mut scratch)
        }
    })
}

fn prepare_palette_scratch(
    palette: &[McStructureBlock],
    collect_picks: bool,
    prepared: Option<&PreparedVoxelPalette>,
    scratch: &mut MeshScratch,
) -> (bool, bool) {
    scratch.palette_packed.clear();
    scratch.model_candidates.clear();
    let mut any_transparent_cube = false;
    let mut any_model = false;
    for (index, block) in palette.iter().enumerate() {
        let index = index as u32;
        let shape = prepared.map_or_else(|| block_shape(block), |p| p.shape(index));
        scratch.palette_packed.push(if shape.occludes() {
            PACKED_OCCLUDES | PACKED_CUBE | index
        } else if shape.is_cube() {
            any_transparent_cube = true;
            PACKED_CUBE | index
        } else {
            0
        });
        if collect_picks {
            let model = prepared.map_or_else(
                || has_model_geometry(block, shape),
                |p| p.is_model_candidate(index),
            );
            any_model |= model;
            scratch.model_candidates.push(model);
        }
    }
    (any_transparent_cube, any_model)
}

#[allow(clippy::too_many_arguments)]
fn compact_quads_bitplane(
    block_indices: &[i32],
    sx: usize,
    sy: usize,
    sz: usize,
    total_voxels: usize,
    palette: &[McStructureBlock],
    collect_picks: bool,
    prepared: Option<&PreparedVoxelPalette>,
    scratch: &mut MeshScratch,
) -> (Vec<StructureQuad>, Vec<StructurePickBlock>) {
    let (any_transparent_cube, any_model) =
        prepare_palette_scratch(palette, collect_picks, prepared, scratch);

    let full_row_mask = if sz == 64 { u64::MAX } else { (1u64 << sz) - 1 };
    let row_count = sx * sy;

    scratch.packed.clear();
    scratch.packed.resize(total_voxels, 0);
    scratch.cube_bits.clear();
    scratch.cube_bits.resize(row_count, 0);
    scratch.opaque_bits.clear();
    scratch.opaque_bits.resize(row_count, 0);
    scratch.x_all_opaque.clear();
    scratch.x_all_opaque.resize(sx, full_row_mask);
    scratch.y_all_opaque.clear();
    scratch.y_all_opaque.resize(sy, full_row_mask);
    scratch.x_any_cube.clear();
    scratch.x_any_cube.resize(sx, 0);
    scratch.y_any_cube.clear();
    scratch.y_any_cube.resize(sy, 0);
    if collect_picks {
        scratch.picked_bits.clear();
        scratch.picked_bits.resize(row_count, 0);
        scratch.picked_y.clear();
        scratch.picked_y.resize(sy, false);
    }

    let palette_packed = &scratch.palette_packed;
    let model_candidates = &scratch.model_candidates;
    let packed = &mut scratch.packed;
    let cube_bits = &mut scratch.cube_bits;
    let opaque_bits = &mut scratch.opaque_bits;
    let picked_bits = &mut scratch.picked_bits;
    let picked_y = &mut scratch.picked_y;
    let x_all_opaque = &mut scratch.x_all_opaque;
    let y_all_opaque = &mut scratch.y_all_opaque;
    let x_any_cube = &mut scratch.x_any_cube;
    let y_any_cube = &mut scratch.y_any_cube;

    let mut min_x = sx;
    let mut max_x = 0usize;
    let mut min_y = sy;
    let mut max_y = 0usize;

    // Single contiguous stride-1 pre-pass: pack u32 voxel cells, build 64-bit
    // cube/opaque Z-bitplanes per (x, y) row, and mark non-cube model picks.
    for x in 0..sx {
        let mut x_opaque = full_row_mask;
        let mut x_cube = 0u64;
        let x_row_base = x * sy;
        for y in 0..sy {
            let row = x_row_base + y;
            let base = row * sz;
            let raw_row = &block_indices[base..base + sz];
            let packed_row = &mut packed[base..base + sz];
            let mut row_cube = 0u64;
            let mut row_opaque = 0u64;
            // Terrain often spans a whole 16-block row. A uniform row
            // contributes either every Z bit or none to each mask.
            if sz == 16 && raw_row == [raw_row[0]; 16] {
                let index = raw_row[0] as usize;
                let cell = palette_packed.get(index).copied().unwrap_or(0);
                packed_row.fill(cell);
                if cell & PACKED_CUBE != 0 {
                    row_cube = full_row_mask;
                }
                if cell & PACKED_OCCLUDES != 0 {
                    row_opaque = full_row_mask;
                }
                if any_model && model_candidates.get(index) == Some(&true) {
                    picked_bits[row] = full_row_mask;
                    picked_y[y] = true;
                }
            } else if any_model {
                let mut row_model_picks = 0u64;
                for z in 0..sz {
                    let raw = raw_row[z];
                    let cell = if raw >= 0 {
                        let p = raw as usize;
                        if model_candidates[p] {
                            row_model_picks |= 1u64 << z;
                        }
                        palette_packed[p]
                    } else {
                        0
                    };
                    packed_row[z] = cell;
                    row_cube |= u64::from((cell >> 30) & 1) << z;
                    row_opaque |= u64::from(cell >> 31) << z;
                }
                if row_model_picks != 0 {
                    picked_bits[row] = row_model_picks;
                    picked_y[y] = true;
                }
            } else {
                for z in 0..sz {
                    let raw = raw_row[z];
                    let cell = if raw >= 0 {
                        palette_packed[raw as usize]
                    } else {
                        0
                    };
                    packed_row[z] = cell;
                    row_cube |= u64::from((cell >> 30) & 1) << z;
                    row_opaque |= u64::from(cell >> 31) << z;
                }
            }
            cube_bits[row] = row_cube;
            opaque_bits[row] = row_opaque;
            x_opaque &= row_opaque;
            y_all_opaque[y] &= row_opaque;
            if row_cube != 0 {
                x_cube |= row_cube;
                y_any_cube[y] |= row_cube;
                if y < min_y {
                    min_y = y;
                }
                if y > max_y {
                    max_y = y;
                }
            }
        }
        x_all_opaque[x] = x_opaque;
        x_any_cube[x] = x_cube;
        if x_cube != 0 {
            if x < min_x {
                min_x = x;
            }
            max_x = x;
        }
    }

    scratch.quads.clear();
    let quads = &mut scratch.quads;

    if min_x <= max_x {
        let stride_x = sy * sz;
        let stride_y = sz;
        let max_u_len = sx.max(sy);
        scratch.row_bits.clear();
        scratch.row_bits.resize(max_u_len, 0);
        let row_bits = &mut scratch.row_bits;

        // West and East: fixed = x, u = y, v = z (1-instruction Z-row culling).
        for direction in [FaceDirection::West, FaceDirection::East] {
            let is_west = direction == FaceDirection::West;
            for (x, &has_cube) in x_any_cube.iter().enumerate().take(max_x + 1).skip(min_x) {
                if has_cube == 0 {
                    continue;
                }
                let boundary = if is_west { x == 0 } else { x + 1 == sx };
                if !boundary {
                    let nbr_x = if is_west { x - 1 } else { x + 1 };
                    if x_all_opaque[nbr_x] == full_row_mask {
                        continue;
                    }
                }
                let x_row_base = x * sy;
                let nbr_row_base = if boundary {
                    0
                } else if is_west {
                    (x - 1) * sy
                } else {
                    (x + 1) * sy
                };
                let mut u_start = sy;
                let mut u_end = 0usize;
                for y in min_y..=max_y {
                    let row = x_row_base + y;
                    let c = cube_bits[row];
                    if c == 0 {
                        continue;
                    }
                    let exposed = if boundary {
                        c
                    } else {
                        let nbr_row = nbr_row_base + y;
                        let mut exp = c & !opaque_bits[nbr_row];
                        if any_transparent_cube {
                            let mut trans = exp & cube_bits[nbr_row];
                            if trans != 0 {
                                let base = row * sz;
                                let nbr_base = nbr_row * sz;
                                while trans != 0 {
                                    let z = trans.trailing_zeros() as usize;
                                    trans &= trans - 1;
                                    if !packed_face_exposed(
                                        packed[base + z],
                                        packed[nbr_base + z],
                                        palette,
                                    ) {
                                        exp &= !(1u64 << z);
                                    }
                                }
                            }
                        }
                        exp
                    };
                    if exposed != 0 {
                        row_bits[y] = exposed;
                        if collect_picks {
                            picked_bits[row] |= exposed;
                            picked_y[y] = true;
                        }
                        if y < u_start {
                            u_start = y;
                        }
                        u_end = y;
                    }
                }
                if u_start <= u_end {
                    greedy_merge_bitmask_z(
                        row_bits,
                        packed,
                        x * stride_x,
                        stride_y,
                        u_start,
                        u_end,
                        direction,
                        x as u32,
                        quads,
                    );
                }
            }
        }

        // Down and Up: fixed = y, u = x, v = z (1-instruction Z-row culling).
        for direction in [FaceDirection::Down, FaceDirection::Up] {
            let is_down = direction == FaceDirection::Down;
            for y in min_y..=max_y {
                if y_any_cube[y] == 0 {
                    continue;
                }
                let boundary = if is_down { y == 0 } else { y + 1 == sy };
                if !boundary {
                    let nbr_y = if is_down { y - 1 } else { y + 1 };
                    if y_all_opaque[nbr_y] == full_row_mask {
                        continue;
                    }
                }
                let nbr_y = if boundary {
                    0
                } else if is_down {
                    y - 1
                } else {
                    y + 1
                };
                let mut u_start = sx;
                let mut u_end = 0usize;
                for (x, row_slot) in row_bits.iter_mut().enumerate().take(max_x + 1).skip(min_x) {
                    let row = x * sy + y;
                    let c = cube_bits[row];
                    if c == 0 {
                        continue;
                    }
                    let exposed = if boundary {
                        c
                    } else {
                        let nbr_row = x * sy + nbr_y;
                        let mut exp = c & !opaque_bits[nbr_row];
                        if any_transparent_cube {
                            let mut trans = exp & cube_bits[nbr_row];
                            if trans != 0 {
                                let base = row * sz;
                                let nbr_base = nbr_row * sz;
                                while trans != 0 {
                                    let z = trans.trailing_zeros() as usize;
                                    trans &= trans - 1;
                                    if !packed_face_exposed(
                                        packed[base + z],
                                        packed[nbr_base + z],
                                        palette,
                                    ) {
                                        exp &= !(1u64 << z);
                                    }
                                }
                            }
                        }
                        exp
                    };
                    if exposed != 0 {
                        *row_slot = exposed;
                        if collect_picks {
                            picked_bits[row] |= exposed;
                        }
                        if x < u_start {
                            u_start = x;
                        }
                        u_end = x;
                    }
                }
                if u_start <= u_end {
                    if collect_picks {
                        picked_y[y] = true;
                    }
                    greedy_merge_bitmask_z(
                        row_bits,
                        packed,
                        y * stride_y,
                        stride_x,
                        u_start,
                        u_end,
                        direction,
                        y as u32,
                        quads,
                    );
                }
            }
        }

        // North and South: fixed = z, u = x, v = y.
        // Compute both directions in a single pass over the bitplanes using
        // bit-shifts (`o << 1`, `o >> 1`) instead of strided 3D volume walks.
        let words_y = sy.div_ceil(64);
        let z_stride = sx * words_y;
        let ns_len = sz * z_stride;
        scratch.north_col_bits.clear();
        scratch.north_col_bits.resize(ns_len, 0);
        scratch.south_col_bits.clear();
        scratch.south_col_bits.resize(ns_len, 0);
        let north_col_bits = &mut scratch.north_col_bits;
        let south_col_bits = &mut scratch.south_col_bits;

        let mut z_has_north = 0u64;
        let mut z_has_south = 0u64;
        for (x, &has_cube) in x_any_cube.iter().enumerate().take(max_x + 1).skip(min_x) {
            if has_cube == 0 {
                continue;
            }
            let x_row_base = x * sy;
            let x_col_base = x * words_y;
            for (y, &y_has_cube) in y_any_cube.iter().enumerate().take(max_y + 1).skip(min_y) {
                if y_has_cube == 0 {
                    continue;
                }
                let row = x_row_base + y;
                let c = cube_bits[row];
                if c == 0 {
                    continue;
                }
                let o = opaque_bits[row];
                let mut north = c & !(o << 1);
                let mut south = c & !(o >> 1);
                if any_transparent_cube {
                    let mut trans_n = north & (c << 1);
                    if trans_n != 0 {
                        let base = row * sz;
                        while trans_n != 0 {
                            let z = trans_n.trailing_zeros() as usize;
                            trans_n &= trans_n - 1;
                            if !packed_face_exposed(packed[base + z], packed[base + z - 1], palette)
                            {
                                north &= !(1u64 << z);
                            }
                        }
                    }
                    let mut trans_s = south & (c >> 1);
                    if trans_s != 0 {
                        let base = row * sz;
                        while trans_s != 0 {
                            let z = trans_s.trailing_zeros() as usize;
                            trans_s &= trans_s - 1;
                            if !packed_face_exposed(packed[base + z], packed[base + z + 1], palette)
                            {
                                south &= !(1u64 << z);
                            }
                        }
                    }
                }
                let ns = north | south;
                if ns == 0 {
                    continue;
                }
                if collect_picks {
                    picked_bits[row] |= ns;
                    picked_y[y] = true;
                }
                let y_word = y >> 6;
                let y_bit = 1u64 << (y & 63);
                let x_off = x_col_base + y_word;
                if north != 0 {
                    z_has_north |= north;
                    let mut bits = north;
                    while bits != 0 {
                        let z = bits.trailing_zeros() as usize;
                        bits &= bits - 1;
                        north_col_bits[z * z_stride + x_off] |= y_bit;
                    }
                }
                if south != 0 {
                    z_has_south |= south;
                    let mut bits = south;
                    while bits != 0 {
                        let z = bits.trailing_zeros() as usize;
                        bits &= bits - 1;
                        south_col_bits[z * z_stride + x_off] |= y_bit;
                    }
                }
            }
        }

        let mut nz = z_has_north;
        while nz != 0 {
            let z = nz.trailing_zeros() as usize;
            nz &= nz - 1;
            let slice_bits = &mut north_col_bits[z * z_stride..(z + 1) * z_stride];
            greedy_merge_bitmask_ns(
                slice_bits,
                words_y,
                packed,
                stride_x,
                stride_y,
                min_x,
                max_x,
                FaceDirection::North,
                z,
                quads,
            );
        }
        let mut sz_mask = z_has_south;
        while sz_mask != 0 {
            let z = sz_mask.trailing_zeros() as usize;
            sz_mask &= sz_mask - 1;
            let slice_bits = &mut south_col_bits[z * z_stride..(z + 1) * z_stride];
            greedy_merge_bitmask_ns(
                slice_bits,
                words_y,
                packed,
                stride_x,
                stride_y,
                min_x,
                max_x,
                FaceDirection::South,
                z,
                quads,
            );
        }
    }

    let mut pick_blocks = Vec::new();
    if collect_picks {
        let mut pick_count = 0usize;
        for (y, &has_pick) in picked_y.iter().enumerate() {
            if !has_pick {
                continue;
            }
            for x in 0..sx {
                pick_count += picked_bits[x * sy + y].count_ones() as usize;
            }
        }
        pick_blocks.reserve(pick_count);
        let stride_x = sy * sz;
        let stride_y = sz;
        // Emit numeric ((y * z_len + z) * x_len + x) lookup order directly,
        // skipping both empty Y-slices and empty Z-rows via bitmask OR.
        for (y, &has_pick) in picked_y.iter().enumerate() {
            if !has_pick {
                continue;
            }
            let mut y_z_mask = 0u64;
            for x in 0..sx {
                y_z_mask |= picked_bits[x * sy + y];
            }
            let y_base = y * stride_y;
            while y_z_mask != 0 {
                let z = y_z_mask.trailing_zeros() as usize;
                y_z_mask &= y_z_mask - 1;
                let z_bit = 1u64 << z;
                let yz_base = y_base + z;
                for x in 0..sx {
                    if (picked_bits[x * sy + y] & z_bit) == 0 {
                        continue;
                    }
                    let palette_index = block_indices[x * stride_x + yz_base];
                    if palette_index >= 0 {
                        pick_blocks.push(StructurePickBlock {
                            x: x as u32,
                            y: y as u32,
                            z: z as u32,
                            palette_index: palette_index as u32,
                        });
                    }
                }
            }
        }
    }

    // Copy once into an exact-sized Vec so retained ChunkPreviews waste zero
    // capacity while the hot meshing loop never reallocates.
    (scratch.quads.clone(), pick_blocks)
}

#[allow(clippy::too_many_arguments)]
fn compact_quads_scalar(
    block_indices: &[i32],
    sx: usize,
    sy: usize,
    sz: usize,
    total_voxels: usize,
    palette: &[McStructureBlock],
    collect_picks: bool,
    prepared: Option<&PreparedVoxelPalette>,
    scratch: &mut MeshScratch,
) -> (Vec<StructureQuad>, Vec<StructurePickBlock>) {
    let (_any_transparent_cube, any_model) =
        prepare_palette_scratch(palette, collect_picks, prepared, scratch);

    let mut quads = Vec::new();
    let mut pick_blocks = Vec::new();

    if collect_picks {
        scratch.picked.clear();
        scratch.picked.resize(total_voxels, false);
        scratch.picked_y.clear();
        scratch.picked_y.resize(sy, false);
    }

    // Single contiguous stride-1 pre-pass: pack cube cells, mark model picks,
    // compute tight cube bounds, and count opaque cubes per slice so completely
    // empty or fully occluded slices skip face scanning and greedy merging.
    scratch.packed.clear();
    scratch.packed.reserve(total_voxels);
    scratch.opaque_x.clear();
    scratch.opaque_x.resize(sx, 0);
    scratch.opaque_y.clear();
    scratch.opaque_y.resize(sy, 0);
    scratch.opaque_z.clear();
    scratch.opaque_z.resize(sz, 0);
    scratch.cube_x.clear();
    scratch.cube_x.resize(sx, false);
    scratch.cube_y.clear();
    scratch.cube_y.resize(sy, false);
    scratch.cube_z.clear();
    scratch.cube_z.resize(sz, false);

    let palette_packed = &scratch.palette_packed;
    let model_candidates = &scratch.model_candidates;
    let packed = &mut scratch.packed;
    let opaque_x = &mut scratch.opaque_x;
    let opaque_y = &mut scratch.opaque_y;
    let opaque_z = &mut scratch.opaque_z;
    let cube_x = &mut scratch.cube_x;
    let cube_y = &mut scratch.cube_y;
    let cube_z = &mut scratch.cube_z;
    let picked = &mut scratch.picked;
    let picked_y = &mut scratch.picked_y;

    let mut min_x = sx;
    let mut max_x = 0usize;
    let mut min_y = sy;
    let mut max_y = 0usize;
    let mut min_z = sz;
    let mut max_z = 0usize;

    let mut index = 0usize;
    for x in 0..sx {
        let mut x_opaque = 0usize;
        let mut x_has_cube = false;
        for y in 0..sy {
            let mut row_opaque = 0usize;
            let mut row_has_cube = false;
            let mut row_min_z = sz;
            let mut row_max_z = 0usize;
            for z in 0..sz {
                let raw = block_indices[index];
                let cell = if raw >= 0 {
                    let p = raw as usize;
                    if any_model && model_candidates[p] {
                        picked[index] = true;
                        picked_y[y] = true;
                    }
                    palette_packed[p]
                } else {
                    0
                };
                packed.push(cell);
                if cell != 0 {
                    let is_opaque = (cell >> 31) as usize;
                    row_opaque += is_opaque;
                    opaque_z[z] += is_opaque;
                    cube_z[z] = true;
                    row_has_cube = true;
                    if z < row_min_z {
                        row_min_z = z;
                    }
                    row_max_z = z;
                }
                index += 1;
            }
            if row_has_cube {
                x_has_cube = true;
                cube_y[y] = true;
                if y < min_y {
                    min_y = y;
                }
                if y > max_y {
                    max_y = y;
                }
                if row_min_z < min_z {
                    min_z = row_min_z;
                }
                if row_max_z > max_z {
                    max_z = row_max_z;
                }
            }
            opaque_y[y] += row_opaque;
            x_opaque += row_opaque;
        }
        if x_has_cube {
            cube_x[x] = true;
            if x < min_x {
                min_x = x;
            }
            max_x = x;
        }
        opaque_x[x] = x_opaque;
    }

    #[inline]
    #[allow(clippy::too_many_arguments)]
    fn greedy_merge_slice(
        mask: &mut [i32],
        v_len: usize,
        u_start: usize,
        u_end: usize,
        v_start: usize,
        v_end: usize,
        direction: FaceDirection,
        fixed: u32,
        quads: &mut Vec<StructureQuad>,
    ) {
        for u in u_start..=u_end {
            let row_offset = u * v_len;
            for v in v_start..=v_end {
                let palette_index = mask[row_offset + v];
                if palette_index < 0 {
                    continue;
                }
                let mut height = 1usize;
                while v + height <= v_end && mask[row_offset + v + height] == palette_index {
                    height += 1;
                }
                let mut width = 1usize;
                'extend_width: while u + width <= u_end {
                    let next_row = (u + width) * v_len + v;
                    for offset in 0..height {
                        if mask[next_row + offset] != palette_index {
                            break 'extend_width;
                        }
                    }
                    width += 1;
                }
                for u_offset in 0..width {
                    let clear_row = (u + u_offset) * v_len + v;
                    mask[clear_row..clear_row + height].fill(-1);
                }
                let (x, y, z) = face_plane_coordinates(direction, fixed, u as u32, v as u32);
                quads.push(StructureQuad {
                    x,
                    y,
                    z,
                    width: width as u32,
                    height: height as u32,
                    palette_index: palette_index as u32,
                    direction,
                });
            }
        }
    }

    if min_x <= max_x {
        let stride_x = sy * sz;
        let stride_y = sz;
        let yz_area = stride_x;
        let xz_area = sx * sz;
        let xy_area = sx * sy;
        let max_mask_len = (sy * sz).max(sx * sz).max(sx * sy);
        scratch.mask.clear();
        scratch.mask.resize(max_mask_len, -1);
        let mask = &mut scratch.mask;

        // West and East: fixed = x, u = y, v = z (contiguous stride-1 rows).
        for direction in [FaceDirection::West, FaceDirection::East] {
            let is_west = direction == FaceDirection::West;
            for (x, &has_cube) in cube_x.iter().enumerate().take(max_x + 1).skip(min_x) {
                if !has_cube {
                    continue;
                }
                let boundary = if is_west { x == 0 } else { x + 1 == sx };
                if !boundary {
                    let nbr_x = if is_west { x - 1 } else { x + 1 };
                    if opaque_x[nbr_x] == yz_area {
                        continue;
                    }
                }
                let mut u_start = sy;
                let mut u_end = 0usize;
                let mut v_start = sz;
                let mut v_end = 0usize;
                let x_base = x * stride_x;
                for y in min_y..=max_y {
                    if !cube_y[y] {
                        continue;
                    }
                    let row_base = x_base + y * stride_y;
                    let mask_row = y * sz;
                    let row = &packed[row_base + min_z..row_base + max_z + 1];
                    let mut row_exposed = false;
                    if boundary {
                        for (dz, &cell) in row.iter().enumerate() {
                            if cell == 0 {
                                continue;
                            }
                            let z = min_z + dz;
                            mask[mask_row + z] = (cell & PACKED_PALETTE_MASK) as i32;
                            if collect_picks {
                                picked[row_base + z] = true;
                            }
                            row_exposed = true;
                            if z < v_start {
                                v_start = z;
                            }
                            if z > v_end {
                                v_end = z;
                            }
                        }
                    } else {
                        let nbr_base = if is_west {
                            row_base - stride_x
                        } else {
                            row_base + stride_x
                        };
                        let nbr_row = &packed[nbr_base + min_z..nbr_base + max_z + 1];
                        for (dz, (&cell, &nbr)) in row.iter().zip(nbr_row.iter()).enumerate() {
                            if cell == 0 || !packed_face_exposed(cell, nbr, palette) {
                                continue;
                            }
                            let z = min_z + dz;
                            mask[mask_row + z] = (cell & PACKED_PALETTE_MASK) as i32;
                            if collect_picks {
                                picked[row_base + z] = true;
                            }
                            row_exposed = true;
                            if z < v_start {
                                v_start = z;
                            }
                            if z > v_end {
                                v_end = z;
                            }
                        }
                    }
                    if row_exposed {
                        if collect_picks {
                            picked_y[y] = true;
                        }
                        if y < u_start {
                            u_start = y;
                        }
                        u_end = y;
                    }
                }
                if u_start <= u_end {
                    greedy_merge_slice(
                        mask, sz, u_start, u_end, v_start, v_end, direction, x as u32, &mut quads,
                    );
                }
            }
        }

        // Down and Up: fixed = y, u = x, v = z (contiguous stride-1 rows).
        for direction in [FaceDirection::Down, FaceDirection::Up] {
            let is_down = direction == FaceDirection::Down;
            for y in min_y..=max_y {
                if !cube_y[y] {
                    continue;
                }
                let boundary = if is_down { y == 0 } else { y + 1 == sy };
                if !boundary {
                    let nbr_y = if is_down { y - 1 } else { y + 1 };
                    if opaque_y[nbr_y] == xz_area {
                        continue;
                    }
                }
                let mut u_start = sx;
                let mut u_end = 0usize;
                let mut v_start = sz;
                let mut v_end = 0usize;
                let y_offset = y * stride_y;
                for (x, &has_cube) in cube_x.iter().enumerate().take(max_x + 1).skip(min_x) {
                    if !has_cube {
                        continue;
                    }
                    let row_base = x * stride_x + y_offset;
                    let mask_row = x * sz;
                    let row = &packed[row_base + min_z..row_base + max_z + 1];
                    let mut row_exposed = false;
                    if boundary {
                        for (dz, &cell) in row.iter().enumerate() {
                            if cell == 0 {
                                continue;
                            }
                            let z = min_z + dz;
                            mask[mask_row + z] = (cell & PACKED_PALETTE_MASK) as i32;
                            if collect_picks {
                                picked[row_base + z] = true;
                            }
                            row_exposed = true;
                            if z < v_start {
                                v_start = z;
                            }
                            if z > v_end {
                                v_end = z;
                            }
                        }
                    } else {
                        let nbr_base = if is_down {
                            row_base - stride_y
                        } else {
                            row_base + stride_y
                        };
                        let nbr_row = &packed[nbr_base + min_z..nbr_base + max_z + 1];
                        for (dz, (&cell, &nbr)) in row.iter().zip(nbr_row.iter()).enumerate() {
                            if cell == 0 || !packed_face_exposed(cell, nbr, palette) {
                                continue;
                            }
                            let z = min_z + dz;
                            mask[mask_row + z] = (cell & PACKED_PALETTE_MASK) as i32;
                            if collect_picks {
                                picked[row_base + z] = true;
                            }
                            row_exposed = true;
                            if z < v_start {
                                v_start = z;
                            }
                            if z > v_end {
                                v_end = z;
                            }
                        }
                    }
                    if row_exposed {
                        if x < u_start {
                            u_start = x;
                        }
                        u_end = x;
                    }
                }
                if u_start <= u_end {
                    if collect_picks {
                        picked_y[y] = true;
                    }
                    greedy_merge_slice(
                        mask, sz, u_start, u_end, v_start, v_end, direction, y as u32, &mut quads,
                    );
                }
            }
        }

        // North and South: fixed = z, u = x, v = y (neighbor is adjacent at ±1).
        for direction in [FaceDirection::North, FaceDirection::South] {
            let is_north = direction == FaceDirection::North;
            for (z, &has_cube) in cube_z.iter().enumerate().take(max_z + 1).skip(min_z) {
                if !has_cube {
                    continue;
                }
                let boundary = if is_north { z == 0 } else { z + 1 == sz };
                if !boundary {
                    let nbr_z = if is_north { z - 1 } else { z + 1 };
                    if opaque_z[nbr_z] == xy_area {
                        continue;
                    }
                }
                let mut u_start = sx;
                let mut u_end = 0usize;
                let mut v_start = sy;
                let mut v_end = 0usize;
                for (x, &has_cube) in cube_x.iter().enumerate().take(max_x + 1).skip(min_x) {
                    if !has_cube {
                        continue;
                    }
                    let x_base = x * stride_x + z;
                    let mask_row = x * sy;
                    let mut col_exposed = false;
                    if boundary {
                        for y in min_y..=max_y {
                            if !cube_y[y] {
                                continue;
                            }
                            let idx = x_base + y * stride_y;
                            let cell = packed[idx];
                            if cell == 0 {
                                continue;
                            }
                            mask[mask_row + y] = (cell & PACKED_PALETTE_MASK) as i32;
                            if collect_picks {
                                picked[idx] = true;
                                picked_y[y] = true;
                            }
                            col_exposed = true;
                            if y < v_start {
                                v_start = y;
                            }
                            if y > v_end {
                                v_end = y;
                            }
                        }
                    } else {
                        for y in min_y..=max_y {
                            if !cube_y[y] {
                                continue;
                            }
                            let idx = x_base + y * stride_y;
                            let cell = packed[idx];
                            if cell == 0 {
                                continue;
                            }
                            let nbr = if is_north {
                                packed[idx - 1]
                            } else {
                                packed[idx + 1]
                            };
                            if !packed_face_exposed(cell, nbr, palette) {
                                continue;
                            }
                            mask[mask_row + y] = (cell & PACKED_PALETTE_MASK) as i32;
                            if collect_picks {
                                picked[idx] = true;
                                picked_y[y] = true;
                            }
                            col_exposed = true;
                            if y < v_start {
                                v_start = y;
                            }
                            if y > v_end {
                                v_end = y;
                            }
                        }
                    }
                    if col_exposed {
                        if x < u_start {
                            u_start = x;
                        }
                        u_end = x;
                    }
                }
                if u_start <= u_end {
                    greedy_merge_slice(
                        mask, sy, u_start, u_end, v_start, v_end, direction, z as u32, &mut quads,
                    );
                }
            }
        }
    }

    if collect_picks {
        let stride_x = sy * sz;
        let stride_y = sz;
        for (y, &has_pick) in picked_y.iter().enumerate() {
            if !has_pick {
                continue;
            }
            let y_base = y * stride_y;
            for z in 0..sz {
                let yz_base = y_base + z;
                for x in 0..sx {
                    let idx = x * stride_x + yz_base;
                    if !picked[idx] {
                        continue;
                    }
                    let palette_index = block_indices[idx];
                    if palette_index >= 0 {
                        pick_blocks.push(StructurePickBlock {
                            x: x as u32,
                            y: y as u32,
                            z: z as u32,
                            palette_index: palette_index as u32,
                        });
                    }
                }
            }
        }
    }

    (quads, pick_blocks)
}

fn face_plane_coordinates(direction: FaceDirection, fixed: u32, u: u32, v: u32) -> (u32, u32, u32) {
    match direction {
        FaceDirection::West | FaceDirection::East => (fixed, u, v),
        FaceDirection::Down | FaceDirection::Up => (u, fixed, v),
        FaceDirection::North | FaceDirection::South => (u, v, fixed),
    }
}

/// Whether the voxel at `(x, y, z)` shows a face toward `direction` given
/// the ZYX index array and its palette. Shared by the structure preview and
/// the chunk-column preview pick builders.
pub(crate) fn palette_shapes(palette: &[McStructureBlock]) -> Vec<BlockShape> {
    palette.iter().map(block_shape).collect()
}

pub(crate) fn face_is_exposed_with(
    block_indices: &[i32],
    size: McStructureSize,
    palette: &[McStructureBlock],
    shapes: &[BlockShape],
    (x, y, z): (u32, u32, u32),
    direction: FaceDirection,
) -> bool {
    let neighbor = neighbor(block_indices, size, x, y, z, direction);
    let current_index = block_indices[size.index(x, y, z).unwrap_or(0)];
    neighbor.is_none_or(|neighbor_index| {
        blocks_show_interface(palette, shapes, current_index, neighbor_index)
    })
}

pub(super) fn neighbor(
    block_indices: &[i32],
    size: McStructureSize,
    x: u32,
    y: u32,
    z: u32,
    direction: FaceDirection,
) -> Option<i32> {
    let (x, y, z) = match direction {
        FaceDirection::West if x > 0 => (x - 1, y, z),
        FaceDirection::East if x + 1 < size.x => (x + 1, y, z),
        FaceDirection::Down if y > 0 => (x, y - 1, z),
        FaceDirection::Up if y + 1 < size.y => (x, y + 1, z),
        FaceDirection::North if z > 0 => (x, y, z - 1),
        FaceDirection::South if z + 1 < size.z => (x, y, z + 1),
        _ => return None,
    };
    let index = ((x * size.y + y) * size.z + z) as usize;
    block_indices
        .get(index)
        .copied()
        .filter(|index| *index >= 0)
}

pub(super) fn first_layer(primary: i32, secondary: i32) -> Option<i32> {
    (primary >= 0)
        .then_some(primary)
        .or_else(|| (secondary >= 0).then_some(secondary))
}

#[cfg(test)]
mod bitplane_tests {
    use super::*;

    fn block(name: &str) -> McStructureBlock {
        McStructureBlock {
            name: name.into(),
            states: Default::default(),
            version: 0,
        }
    }

    #[test]
    fn prepared_preview_matches_scalar_for_uniform_rows_and_models() {
        let palette = [
            "minecraft:stone",
            "minecraft:glass",
            "minecraft:torch",
            "demo:custom",
            "minecraft:water",
            "minecraft:air",
        ]
        .map(block);
        let prepared = PreparedVoxelPalette::new(&palette);
        for z in [16, 65] {
            let size = McStructureSize { x: 4, y: 8, z };
            let indices: Vec<_> = (0..32)
                .flat_map(|row| std::iter::repeat_n(row % 7 - 1, z as usize))
                .collect();
            let expected = compact_quads_scalar(
                &indices,
                4,
                8,
                z as usize,
                indices.len(),
                &palette,
                true,
                None,
                &mut MeshScratch::default(),
            );
            assert_eq!(
                prepared.compact_quads_with_picks(&indices, size, &palette),
                expected
            );
        }
    }

    #[test]
    fn bitplane_mesher_matches_scalar_across_materials_and_heights() {
        let palette = vec![
            block("minecraft:air"),
            block("minecraft:stone"),
            block("minecraft:dirt"),
            block("minecraft:glass"),
            block("minecraft:glass"), // duplicate transparent block identity
            block("minecraft:water"),
            block("minecraft:torch"), // non-cube model
        ];
        // Wide X, exact two-word and ragged multi-word heights, and solid or
        // layered fills that exercise full 64-bit spans and occluded-slice skips.
        let sizes = [
            (16usize, 16usize, 16usize),
            (8, 72, 16),
            (4, 5, 64),
            (70, 3, 8),
            (3, 128, 64),
            (2, 130, 5),
        ];
        for ((sx, sy, sz), pattern) in sizes
            .into_iter()
            .flat_map(|size| ["hash", "solid", "layered"].map(|pattern| (size, pattern)))
        {
            let total = sx * sy * sz;
            let mut indices = vec![-1i32; total];
            for x in 0..sx {
                for y in 0..sy {
                    for z in 0..sz {
                        let hash = match pattern {
                            "solid" => 2,
                            "layered" if y < sy / 2 => 2,
                            "layered" if y == sy / 2 => 5,
                            "layered" => 0,
                            _ => (x * 73 + y * 137 + z * 199) % 11,
                        };
                        let value = match hash {
                            0 | 1 => 0, // air
                            2 | 3 => 1, // stone
                            4 => 2,     // dirt
                            5 => 3,     // glass A
                            6 => 4,     // glass B (equal to A)
                            7 => 5,     // water
                            8 => 6,     // torch
                            _ => -1,    // empty
                        };
                        indices[(x * sy + y) * sz + z] = value;
                    }
                }
            }
            for collect_picks in [false, true] {
                let mut bitplane_scratch = MeshScratch::default();
                let mut scalar_scratch = MeshScratch::default();
                let bitplane = compact_quads_bitplane(
                    &indices,
                    sx,
                    sy,
                    sz,
                    total,
                    &palette,
                    collect_picks,
                    None,
                    &mut bitplane_scratch,
                );
                let scalar = compact_quads_scalar(
                    &indices,
                    sx,
                    sy,
                    sz,
                    total,
                    &palette,
                    collect_picks,
                    None,
                    &mut scalar_scratch,
                );
                assert_eq!(
                    bitplane.0, scalar.0,
                    "quads mismatch for {pattern} {sx}x{sy}x{sz} picks={collect_picks}"
                );
                assert_eq!(
                    bitplane.1, scalar.1,
                    "picks mismatch for {pattern} {sx}x{sy}x{sz} picks={collect_picks}"
                );
            }
        }
    }
}
