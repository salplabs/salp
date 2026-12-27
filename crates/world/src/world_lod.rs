//! Coarse level-of-detail meshes for distant render regions.
//!
//! Distant terrain covers few pixels, yet meshing it block by block costs as
//! much as meshing the region under the camera. Level `n` merges `2ⁿ`-wide
//! cubes of blocks into one cell, meshes those cells with the ordinary greedy
//! mesher and scales the quads back up, so a region costs roughly `4ⁿ` times
//! fewer quads, sections and draw ranges. Only plain cubes survive the
//! reduction; plants, partial shapes and models disappear at a distance.

use std::collections::BTreeMap;

use salp_bedrock_formats::{
    mesh_dense_cells_unpicked, FaceDirection, QuadRect, QuadStorage, VoxelMeshGroup,
};

use crate::decoded_column::RowMasks;
use crate::section_visibility::ALL_FACES_CONNECTED;
use crate::world_region::{WorldRegionError, WorldRegionMesh, WorldRegionSource, REGION_BLOCKS};
use crate::DecodedBlockLayer;
use salp_protocol::WORLD_CHUNK_AXIS;

const CHUNK_AXIS: i32 = WORLD_CHUNK_AXIS as i32;
/// Coarsest supported level: 16-block cells, four per region side.
pub const MAX_WORLD_LOD: u8 = 4;
const AIR: u32 = u32::MAX;
/// Render classes of a coarse cell's blocks, as indices into its counts.
const SOLID: u8 = 0;
const CUTOUT: u8 = 1;
const BLEND: u8 = 2;
pub(crate) const NOT_CUBE: u8 = 3;
/// Rows per meshing window: the column mesher handles at most 62.
const WINDOW: i32 = 60;
/// Top of Bedrock's sea (water at `y = 62`). Coarse Y cells align to this
/// plane at every level so distant oceans meet full detail at the same height
/// and adjacent coarse levels nest without vertical seams.
const SEA_SURFACE: i32 = 63;

/// Bit 15 of a solid cell's count flags that at least one solid block at LOD 1
/// lies directly on the region boundary (coarse cell counts are at most 16³ = 4096).
const BORDER_SOLID_BIT: u16 = 1 << 15;

/// Structure-of-arrays accumulator for one render class across all coarse cells
/// in a region. Storing classes in separate flat arrays lets cutout and blended
/// buffers stay unallocated for pure-solid regions, and lets threshold checks
/// scan only the dense `u16` counts without touching `y` or `at`.
struct ClassTops {
    count: Vec<u16>,
    y: Vec<i32>,
    at: Vec<Top>,
}

impl ClassTops {
    fn new(cells: usize) -> Self {
        Self {
            count: vec![0; cells],
            y: vec![i32::MIN; cells],
            at: vec![Top::NONE; cells],
        }
    }

    #[inline]
    fn add(&mut self, cell: usize, rows: u16, columns: u16, slab_y: i32, at: Top) {
        self.count[cell] += columns * rows.count_ones() as u16;
        let y = slab_y + 15 - rows.leading_zeros() as i32;
        if y >= self.y[cell] {
            self.y[cell] = y;
            self.at[cell] = at;
        }
    }

    #[inline]
    fn add_solid(
        &mut self,
        cell: usize,
        rows: u16,
        columns: u16,
        slab_y: i32,
        at: Top,
        border: bool,
    ) {
        let added = columns * rows.count_ones() as u16;
        self.count[cell] = (self.count[cell] + added) | if border { BORDER_SOLID_BIT } else { 0 };
        let y = slab_y + 15 - rows.leading_zeros() as i32;
        if y >= self.y[cell] {
            self.y[cell] = y;
            self.at[cell] = at;
        }
    }
}

/// Where a coarse cell's top block of one class lies: owned column number
/// (a region owns 16), slab offset (at most `MAX_SUB_CHUNKS_PER_COLUMN`),
/// block x and z within the slab, and whether it comes from the secondary
/// layer.
#[derive(Clone, Copy, PartialEq, Eq)]
struct Top(u32);

impl Top {
    const NONE: Self = Self(u32::MAX);

    fn new(column: usize, offset: usize, x: usize, z: usize, secondary: bool) -> Self {
        debug_assert!(column < 1 << 15 && offset < 1 << 7);
        Self(
            (column as u32) << 16
                | (offset as u32) << 9
                | (x as u32) << 5
                | (z as u32) << 1
                | u32::from(secondary),
        )
    }

    fn parts(self) -> (usize, usize, usize, usize, bool) {
        let value = self.0;
        (
            (value >> 16) as usize,
            (value >> 9 & 0x7f) as usize,
            (value >> 5 & 15) as usize,
            (value >> 1 & 15) as usize,
            value & 1 != 0,
        )
    }
}

/// A layer with its cube masks, unless it holds no plain cubes.
fn with_cubes(
    layer: &Option<DecodedBlockLayer>,
    class: impl Fn(u32) -> u8,
) -> Option<(&DecodedBlockLayer, &RowMasks)> {
    let layer = layer.as_ref()?;
    let masks = layer.cube_masks(class);
    masks.any().then_some((layer, masks))
}

impl WorldRegionSource<'_> {
    /// The whole region at level `level` (`1..=`[`MAX_WORLD_LOD`]). A coarse
    /// cell is filled when at least a quarter of its blocks are plain cubes,
    /// and shows the highest of them, so surfaces keep their top material.
    /// Region borders are always closed so neighbors at other levels never
    /// leave cracks between them.
    pub fn mesh_lod(&self, level: u8) -> Result<WorldRegionMesh, WorldRegionError> {
        if level == 0 || level > MAX_WORLD_LOD {
            return Err(WorldRegionError::OutOfRange {
                region: i32::from(level),
            });
        }
        let scale = 1i32 << level;
        let side = (REGION_BLOCKS / scale) as usize;
        let (origin_x, origin_z) = (self.origin_x, self.origin_z);
        let owned: Vec<_> = self
            .columns
            .iter()
            .zip(&self.remaps)
            .filter(|(column, _)| {
                let x = column.x * CHUNK_AXIS - origin_x;
                let z = column.z * CHUNK_AXIS - origin_z;
                (0..REGION_BLOCKS).contains(&x) && (0..REGION_BLOCKS).contains(&z)
            })
            .collect();
        let mut low = i32::MAX;
        let mut high = i32::MIN;
        for (column, _) in &owned {
            for (offset, slab) in column.slabs.iter().enumerate() {
                if slab
                    .as_ref()
                    .is_some_and(|slab| slab.primary.is_some() || slab.secondary.is_some())
                {
                    let y = column.y_base + offset as i32 * CHUNK_AXIS;
                    low = low.min(y);
                    high = high.max(y + CHUNK_AXIS);
                }
            }
        }
        let empty = || WorldRegionMesh {
            region_x: self.region_x,
            region_z: self.region_z,
            palette: self.palette.clone(),
            rects: Vec::new(),
            crosses: Vec::new(),
            positions: Vec::new(),
            faces: Vec::new(),
            groups: Vec::new(),
            model_instances: Vec::new(),
            pick_columns: Vec::new(),
            bounds: None,
            visibility: ALL_FACES_CONNECTED,
        };
        if low >= high {
            return Ok(empty());
        }
        let min_y = (low - SEA_SURFACE).div_euclid(scale) * scale + SEA_SURFACE;
        let height = ((high - min_y) + scale - 1) / scale;
        let rows_per_column = height as usize;
        let cells = side * side * rows_per_column;
        // Render class of every palette entry: occluding, cut-out (leaves) or
        // blended (water, glass); anything else is not a plain cube.
        let classes: Vec<u8> = (0..self.palette.len() as u32)
            .map(|index| {
                if !self.prepared.is_plain_cube(index) {
                    NOT_CUBE
                } else if self.prepared.occludes(index) {
                    SOLID
                } else if self.prepared.is_translucent(index) {
                    BLEND
                } else {
                    CUTOUT
                }
            })
            .collect();
        // Per coarse cell and class: how many blocks, and the highest one as
        // its y plus where it lies (see `Top`), resolved to a block once at
        // the end instead of for every column that ties at a flat surface.
        // Stored as separate per-class arrays (SoA) so cutout/blend stay
        // unallocated for pure-solid regions; LOD 1 border-solid flags pack
        // into bit 15 of `solid.count`.
        let mut solid = ClassTops::new(cells);
        let mut cutout: Option<ClassTops> = None;
        let mut blend: Option<ClassTops> = None;
        let last_block = (REGION_BLOCKS - 1) as usize;
        let on_border = |block: usize| block == 0 || block == last_block;
        let cell_index = |cx: usize, cy: usize, cz: usize| (cx * side + cz) * rows_per_column + cy;
        let scale_blocks = scale as usize;
        // The coarse cells a slab's rows fall in, as (cell row, row bits).
        let mut segments: Vec<(usize, u16)> = Vec::with_capacity(CHUNK_AXIS as usize);
        for (column_number, (column, remap)) in owned.iter().enumerate() {
            let column_x = (column.x * CHUNK_AXIS - origin_x) as usize;
            let column_z = (column.z * CHUNK_AXIS - origin_z) as usize;
            for (offset, slab) in column.slabs.iter().enumerate() {
                let Some(slab) = slab.as_ref() else {
                    continue;
                };
                let class = |index: u32| match remap[index as usize] {
                    AIR => NOT_CUBE,
                    index => classes.get(index as usize).copied().unwrap_or(NOT_CUBE),
                };
                let primary = with_cubes(&slab.primary, class);
                let secondary = with_cubes(&slab.secondary, class);
                if primary.is_none() && secondary.is_none() {
                    continue;
                }
                let slab_y = column.y_base + offset as i32 * CHUNK_AXIS;
                segments.clear();
                let mut row = 0;
                while row < CHUNK_AXIS {
                    let cy = (slab_y + row - min_y) / scale;
                    let end = (min_y + (cy + 1) * scale - slab_y).min(CHUNK_AXIS);
                    segments.push((cy as usize, ((1u32 << end) - (1u32 << row)) as u16));
                    row = end;
                }
                let top = |x: usize, z: usize, secondary: bool| {
                    Top::new(column_number, offset, x, z, secondary)
                };
                // A uniform layer that every column shows (a uniform primary,
                // or a uniform secondary with no primary) adds the same rows
                // for each column: count each coarse cell's columns at once.
                let uniform = match (primary, secondary) {
                    (Some((_, RowMasks::Uniform(masks))), _) => Some((*masks, false)),
                    (None, Some((_, RowMasks::Uniform(masks)))) => Some((*masks, true)),
                    _ => None,
                };
                if let Some((masks, is_secondary)) = uniform {
                    if masks[usize::from(CUTOUT)] != 0 {
                        cutout.get_or_insert_with(|| ClassTops::new(cells));
                    }
                    if masks[usize::from(BLEND)] != 0 {
                        blend.get_or_insert_with(|| ClassTops::new(cells));
                    }
                    let mut x = 0;
                    while x < CHUNK_AXIS as usize {
                        let cx = (column_x + x) / scale_blocks;
                        let x_end = ((cx + 1) * scale_blocks - column_x).min(CHUNK_AXIS as usize);
                        let mut z = 0;
                        while z < CHUNK_AXIS as usize {
                            let cz = (column_z + z) / scale_blocks;
                            let z_end =
                                ((cz + 1) * scale_blocks - column_z).min(CHUNK_AXIS as usize);
                            let border = level == 1
                                && ((x..x_end).any(|x| on_border(column_x + x))
                                    || (z..z_end).any(|z| on_border(column_z + z)));
                            let columns = ((x_end - x) * (z_end - z)) as u16;
                            // The cell's last column in (x, z) order wins ties.
                            let at = top(x_end - 1, z_end - 1, is_secondary);
                            let cell_base = (cx * side + cz) * rows_per_column;
                            for &(cy, bits) in &segments {
                                let cell = cell_base + cy;
                                let solid_rows = masks[usize::from(SOLID)] & bits;
                                if solid_rows != 0 {
                                    solid.add_solid(cell, solid_rows, columns, slab_y, at, border);
                                }
                                let cutout_rows = masks[usize::from(CUTOUT)] & bits;
                                if cutout_rows != 0 {
                                    cutout.as_mut().unwrap().add(
                                        cell,
                                        cutout_rows,
                                        columns,
                                        slab_y,
                                        at,
                                    );
                                }
                                let blend_rows = masks[usize::from(BLEND)] & bits;
                                if blend_rows != 0 {
                                    blend
                                        .as_mut()
                                        .unwrap()
                                        .add(cell, blend_rows, columns, slab_y, at);
                                }
                            }
                            z = z_end;
                        }
                        x = x_end;
                    }
                    continue;
                }
                // Fast path: non-uniform primary layer with no secondary layer
                // and only solid cubes (the common terrain slab).
                if secondary.is_none() {
                    if let Some((_, RowMasks::Columns { columns, present })) = primary {
                        if *present == (1 << SOLID) {
                            let mut x0 = 0;
                            while x0 < CHUNK_AXIS as usize {
                                let cx = (column_x + x0) / scale_blocks;
                                let x_end =
                                    ((cx + 1) * scale_blocks - column_x).min(CHUNK_AXIS as usize);
                                let mut z0 = 0;
                                while z0 < CHUNK_AXIS as usize {
                                    let cz = (column_z + z0) / scale_blocks;
                                    let z_end = ((cz + 1) * scale_blocks - column_z)
                                        .min(CHUNK_AXIS as usize);
                                    let cell_base = (cx * side + cz) * rows_per_column;
                                    for x in x0..x_end {
                                        let bx_border = level == 1 && on_border(column_x + x);
                                        let row_cols = &columns[x * 16..x * 16 + 16];
                                        for (offset_z, col) in
                                            row_cols[z0..z_end].iter().enumerate()
                                        {
                                            let mask = col[0];
                                            if mask == 0 {
                                                continue;
                                            }
                                            let z = z0 + offset_z;
                                            let border = bx_border
                                                || (level == 1 && on_border(column_z + z));
                                            let at = top(x, z, false);
                                            for &(cy, bits) in &segments {
                                                let rows = mask & bits;
                                                if rows != 0 {
                                                    solid.add_solid(
                                                        cell_base + cy,
                                                        rows,
                                                        1,
                                                        slab_y,
                                                        at,
                                                        border,
                                                    );
                                                }
                                            }
                                        }
                                    }
                                    z0 = z_end;
                                }
                                x0 = x_end;
                            }
                            continue;
                        }
                    }
                }
                let present = primary.map_or(0, |(_, masks)| masks.present())
                    | secondary.map_or(0, |(_, masks)| masks.present());
                if present & (1 << CUTOUT) != 0 {
                    cutout.get_or_insert_with(|| ClassTops::new(cells));
                }
                if present & (1 << BLEND) != 0 {
                    blend.get_or_insert_with(|| ClassTops::new(cells));
                }
                for x in 0..CHUNK_AXIS as usize {
                    let bx = column_x + x;
                    let cx = bx / scale_blocks;
                    let bx_border = level == 1 && on_border(bx);
                    for z in 0..CHUNK_AXIS as usize {
                        let bz = column_z + z;
                        let cz = bz / scale_blocks;
                        let border = bx_border || (level == 1 && on_border(bz));
                        // One bit per row and class; secondary blocks (water
                        // around kelp, seagrass and waterlogged partial blocks)
                        // fill only rows the primary layer leaves empty, as at
                        // full detail.
                        let primary_masks = primary.map_or([0; 3], |(_, masks)| masks.at(x, z));
                        let primary_present =
                            primary_masks[0] | primary_masks[1] | primary_masks[2];
                        let secondary_masks = match secondary {
                            Some((_, masks)) if primary_present != u16::MAX => masks.at(x, z),
                            _ => [0; 3],
                        };
                        let empty_primary = !primary_present;
                        let m0 = primary_masks[0] | (secondary_masks[0] & empty_primary);
                        let m1 = primary_masks[1] | (secondary_masks[1] & empty_primary);
                        let m2 = primary_masks[2] | (secondary_masks[2] & empty_primary);
                        if m0 | m1 | m2 == 0 {
                            continue;
                        }
                        let cell_base = (cx * side + cz) * rows_per_column;
                        for &(cy, bits) in &segments {
                            // The top row of each class decides its layer:
                            // the primary where it has a block, else the
                            // secondary. Rows are resolved per class below.
                            let cell = cell_base + cy;
                            let r0 = m0 & bits;
                            if r0 != 0 {
                                let top_row = 15 - r0.leading_zeros();
                                let from_secondary = primary_present >> top_row & 1 == 0;
                                solid.add_solid(
                                    cell,
                                    r0,
                                    1,
                                    slab_y,
                                    top(x, z, from_secondary),
                                    border,
                                );
                            }
                            let r1 = m1 & bits;
                            if r1 != 0 {
                                let top_row = 15 - r1.leading_zeros();
                                let from_secondary = primary_present >> top_row & 1 == 0;
                                cutout.as_mut().unwrap().add(
                                    cell,
                                    r1,
                                    1,
                                    slab_y,
                                    top(x, z, from_secondary),
                                );
                            }
                            let r2 = m2 & bits;
                            if r2 != 0 {
                                let top_row = 15 - r2.leading_zeros();
                                let from_secondary = primary_present >> top_row & 1 == 0;
                                blend.as_mut().unwrap().add(
                                    cell,
                                    r2,
                                    1,
                                    slab_y,
                                    top(x, z, from_secondary),
                                );
                            }
                        }
                    }
                }
            }
        }
        // The block of each recorded top.
        let block_at = |at: Top, y: i32| -> u32 {
            if at == Top::NONE {
                return AIR;
            }
            let (column_number, offset, x, z, from_secondary) = at.parts();
            let (column, remap) = owned[column_number];
            let slab = column.slabs[offset].as_ref().expect("a top lies in a slab");
            let layer = if from_secondary {
                &slab.secondary
            } else {
                &slab.primary
            };
            let layer = layer.as_ref().expect("a top lies in a layer");
            let row = (y - column.y_base - offset as i32 * CHUNK_AXIS) as usize;
            remap[layer.palette_at(x, row, z) as usize]
        };
        let threshold = (scale * scale * scale / 4) as u16;
        let has_blend = blend.is_some();
        let mut grid: Vec<u32> = if cutout.is_none() && blend.is_none() {
            // Pure-solid region: scan only the dense `u16` counts and resolve
            // `block_at` only for cells that survive the threshold (or LOD 1
            // border closure).
            solid
                .count
                .iter()
                .enumerate()
                .map(|(cell, &raw)| {
                    if raw == 0 {
                        return AIR;
                    }
                    let count = raw & !BORDER_SOLID_BIT;
                    if count >= threshold || (raw & BORDER_SOLID_BIT) != 0 {
                        block_at(solid.at[cell], solid.y[cell])
                    } else {
                        AIR
                    }
                })
                .collect()
        } else {
            let cutout = cutout.as_ref();
            let blend = blend.as_ref();
            (0..cells)
                .map(|cell| {
                    let raw_solid = solid.count[cell];
                    let c0 = raw_solid & !BORDER_SOLID_BIT;
                    let c1 = cutout.map_or(0, |c| c.count[cell]);
                    let c2 = blend.map_or(0, |b| b.count[cell]);
                    if c0 | c1 | c2 == 0 {
                        return AIR;
                    }
                    let y0 = solid.y[cell];
                    let y1 = cutout.map_or(i32::MIN, |c| c.y[cell]);
                    let y2 = blend.map_or(i32::MIN, |b| b.y[cell]);
                    let winner = coarse_cell_winner([c0, c1, c2], [y0, y1, y2], threshold)
                        .or_else(|| ((raw_solid & BORDER_SOLID_BIT) != 0).then_some(0));
                    match winner {
                        Some(0) => block_at(solid.at[cell], y0),
                        Some(1) => {
                            let c = cutout.unwrap();
                            block_at(c.at[cell], y1)
                        }
                        Some(2) => {
                            let b = blend.unwrap();
                            block_at(b.at[cell], y2)
                        }
                        _ => AIR,
                    }
                })
                .collect()
        };
        if grid.iter().all(|&index| index == AIR) {
            return Ok(empty());
        }
        fill_enclosed_air(&mut grid, &classes, side, rows_per_column);
        let side_i = side as i32;
        // Mesher cells of a window: the grid plus a one-cell halo. Outside
        // the region, opaque cells read as air so borders close without
        // cracks; water and glass continue across the border so they never
        // show walls between regions.
        let mut cells =
            Vec::with_capacity((side + 2) * (side + 2) * (WINDOW.min(height) as usize + 2));
        let fill_window = |cells: &mut Vec<u32>, y0: i32, y1: i32| -> [usize; 3] {
            let rows = (y1 - y0 + 2) as usize;
            cells.clear();
            for x in -1..=side_i {
                let cx = x.clamp(0, side_i - 1);
                for z in -1..=side_i {
                    let cz = z.clamp(0, side_i - 1);
                    let inside = cx == x && cz == z;
                    if !inside && !has_blend {
                        cells.extend(std::iter::repeat_n(AIR, rows));
                        continue;
                    }
                    let column =
                        &grid[cell_index(cx as usize, 0, cz as usize)..][..rows_per_column];
                    if inside {
                        // Air is the mesher's empty cell, so inside rows copy as is.
                        let low = (y0 - 1).max(0) as usize;
                        let high = ((y1 + 1) as usize).min(rows_per_column);
                        let before = (low as i32 - (y0 - 1)) as usize;
                        cells.extend(std::iter::repeat_n(AIR, before));
                        cells.extend_from_slice(&column[low..high.max(low)]);
                        cells.extend(std::iter::repeat_n(
                            AIR,
                            rows - before - high.saturating_sub(low),
                        ));
                        continue;
                    }
                    cells.extend((y0 - 1..y1 + 1).map(|y| {
                        match column.get(usize::try_from(y).unwrap_or(usize::MAX)) {
                            Some(&index) if index != AIR && classes[index as usize] == BLEND => {
                                index
                            }
                            _ => AIR,
                        }
                    }));
                }
            }
            [side + 2, rows, side + 2]
        };
        // Group key `(class, palette, direction)` keeps the mesher's order:
        // opaque first, then by palette and face.
        let mut merged: BTreeMap<(u8, u32, u8), (u32, Vec<QuadRect>)> = BTreeMap::new();
        let mut y0 = 0;
        while y0 < height {
            let y1 = (y0 + WINDOW).min(height);
            let size = fill_window(&mut cells, y0, y1);
            let mesh =
                mesh_dense_cells_unpicked(&cells, &self.palette, &self.prepared, [0, y0, 0], size)
                    .map_err(|_| WorldRegionError::GeometryOverflow {
                        axis: "lod mesh",
                        ty: "i16",
                    })?;
            let mut rects = mesh.rects.iter();
            for group in &mesh.groups {
                if group.storage != QuadStorage::Rects {
                    continue;
                }
                let (normal_axis, u_axis, v_axis) = plane_axes(group.direction);
                let entry = merged
                    .entry((
                        group.material_class,
                        group.palette_index,
                        group.direction as u8,
                    ))
                    .or_insert_with(|| (group.color, Vec::new()));
                for rect in rects.by_ref().take(group.vertex_count as usize / 4) {
                    let axes = [normal_axis, u_axis, v_axis];
                    let mut origin = [0i16; 3];
                    for (slot, axis) in axes.into_iter().enumerate() {
                        // Window-relative sixteenths of a coarse cell → region-relative
                        // sixteenths of a block; Y is relative to world zero.
                        let base = if axis == 1 { y0 * 16 } else { 0 };
                        let offset = if axis == 1 { min_y * 16 } else { 0 };
                        let value = (i32::from(rect.origin[slot]) + base) * scale + offset;
                        origin[slot] = i16::try_from(value).map_err(|_| {
                            WorldRegionError::GeometryOverflow {
                                axis: "lod position",
                                ty: "i16",
                            }
                        })?;
                    }
                    let span = rect.span.map(|value| u32::from(value) * scale as u32);
                    let span = [0, 1].map(|index| u16::try_from(span[index]).unwrap_or(u16::MAX));
                    entry.1.push(QuadRect {
                        origin,
                        span,
                        light: rect.light,
                    });
                }
            }
            y0 = y1;
        }
        let mut mesh = empty();
        let mut first_vertex = 0;
        for ((material_class, palette_index, direction), (color, rects)) in merged {
            let vertex_count = rects.len() as u32 * 4;
            mesh.groups.push(VoxelMeshGroup {
                palette_index,
                direction: DIRECTIONS[usize::from(direction)],
                material_class,
                color,
                first_vertex,
                vertex_count,
                storage: QuadStorage::Rects,
            });
            first_vertex += vertex_count;
            mesh.rects.extend(rects);
        }
        Ok(mesh)
    }
}

/// Which class (`0 = solid`, `1 = cut-out`, `2 = blended`) a coarse cell shows,
/// or `None` for air, from its per-class counts and highest-block heights.
/// Water or glass on top of a cell wins when it fills at least half of what the
/// cell holds, so shallow seas stay water; otherwise occluding blocks win once
/// they fill a quarter of the cell, so sea floors and shores stay solid, and
/// leaves join them for canopies.
#[inline]
fn coarse_cell_winner(count: [u16; 3], y: [i32; 3], threshold: u16) -> Option<usize> {
    let opaque = count[0] + count[1];
    let (opaque_y, opaque_class) = if y[1] > y[0] { (y[1], 1) } else { (y[0], 0) };
    if opaque + count[2] < threshold {
        None
    } else if count[2] > 0 && count[2] >= opaque && y[2] > opaque_y {
        Some(2)
    } else if count[0] >= threshold {
        Some(0)
    } else if opaque >= threshold || count[2] < opaque {
        Some(opaque_class)
    } else {
        Some(2)
    }
}

/// Fill air the sky cannot reach with the nearest solid block of its column.
/// Distant caves are never seen, but their walls would cost most of a coarse
/// region's quads. Air, leaves and water pass the flood; solid cells stop it.
fn fill_enclosed_air(grid: &mut [u32], classes: &[u8], side: usize, height: usize) {
    let solid = |index: u32| index != AIR && classes[index as usize] == SOLID;
    // Open (non-solid) cells as vertical runs `[start, end)` per column; the
    // flood fill moves between runs, never cell by cell through open air.
    let columns = side * side;
    let mut runs: Vec<(u32, u32)> = Vec::new();
    let mut first_run = Vec::with_capacity(columns + 1);
    for column in 0..columns {
        first_run.push(runs.len());
        let cells = &grid[column * height..(column + 1) * height];
        let mut start = None;
        for (y, &index) in cells.iter().enumerate() {
            match (solid(index), start) {
                (false, None) => start = Some(y),
                (true, Some(open)) => {
                    runs.push((open as u32, y as u32));
                    start = None;
                }
                _ => {}
            }
        }
        if let Some(open) = start {
            runs.push((open as u32, height as u32));
        }
    }
    first_run.push(runs.len());
    // Runs reaching the top are open to the sky.
    let mut reached = vec![false; runs.len()];
    let mut stack = Vec::new();
    for column in 0..columns {
        if let Some(run) = (first_run[column]..first_run[column + 1]).last() {
            if runs[run].1 as usize == height {
                reached[run] = true;
                stack.push((column, run));
            }
        }
    }
    while let Some((column, run)) = stack.pop() {
        let (start, end) = runs[run];
        let (x, z) = (column / side, column % side);
        let neighbors = [
            (x > 0).then(|| column - side),
            (x + 1 < side).then(|| column + side),
            (z > 0).then(|| column - 1),
            (z + 1 < side).then(|| column + 1),
        ];
        for neighbor in neighbors.into_iter().flatten() {
            for other in first_run[neighbor]..first_run[neighbor + 1] {
                let (other_start, other_end) = runs[other];
                if other_start >= end {
                    break;
                }
                if other_end > start && !reached[other] {
                    reached[other] = true;
                    stack.push((neighbor, other));
                }
            }
        }
    }
    // Air in enclosed runs takes the solid just below it, or for a run at
    // the bottom, the first solid above it.
    for column in 0..columns {
        let base = column * height;
        for run in first_run[column]..first_run[column + 1] {
            if reached[run] {
                continue;
            }
            let (start, end) = (runs[run].0 as usize, runs[run].1 as usize);
            let fill = if start > 0 {
                grid[base + start - 1]
            } else {
                // An enclosed run ends below a solid cell.
                grid[base + end]
            };
            for cell in &mut grid[base + start..base + end] {
                if *cell == AIR {
                    *cell = fill;
                }
            }
        }
    }
}

const DIRECTIONS: [FaceDirection; 6] = [
    FaceDirection::West,
    FaceDirection::East,
    FaceDirection::Down,
    FaceDirection::Up,
    FaceDirection::North,
    FaceDirection::South,
];

/// `(normal, u, v)` axes of a face plane, as the mesher's `QuadRect`.
fn plane_axes(direction: FaceDirection) -> (usize, usize, usize) {
    match direction {
        FaceDirection::West | FaceDirection::East => (0, 1, 2),
        FaceDirection::Down | FaceDirection::Up => (1, 0, 2),
        FaceDirection::North | FaceDirection::South => (2, 0, 1),
    }
}
