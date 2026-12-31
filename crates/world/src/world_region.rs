//! GPU-ready 4×4 world render regions with a one-column halo.

use std::collections::HashMap;

use thiserror::Error;

use crate::ChunkPreview;
use salp_bedrock_formats::{
    binary::VoxelMeshBuffers, interior_rows, ColumnMasks, FaceDirection, McStructureBlock,
    PreparedVoxelPalette, QuadRect, StructurePickBlock, VoxelMeshGroup, VoxelMesher,
    VoxelModelInstance,
};
use salp_protocol::WORLD_CHUNK_AXIS;

pub use salp_protocol::{WORLD_RENDER_REGION_AXIS, WORLD_RENDER_SECTION_HEIGHT};

const CHUNK_AXIS: i32 = WORLD_CHUNK_AXIS as i32;
const CHUNK_LAST: i32 = CHUNK_AXIS - 1;
pub(crate) const REGION_BLOCKS: i32 = WORLD_RENDER_REGION_AXIS * CHUNK_AXIS;

/// Invalid world render-region coordinates.
#[derive(Debug, Error, Clone, PartialEq, Eq)]
pub enum WorldRegionError {
    #[error("world render region coordinate {region} exceeds the block coordinate range")]
    OutOfRange { region: i32 },
    #[error("world region {axis} exceeds {ty}")]
    GeometryOverflow {
        axis: &'static str,
        ty: &'static str,
    },
    #[error("world region {kind} palette index is invalid")]
    InvalidPaletteIndex { kind: &'static str },
    #[error("world region has more than one column at {x}, {z}")]
    DuplicateColumn { x: i32, z: i32 },
}

/// Chunk columns covering a render region and its one-column halo.
/// Reject coordinates whose absolute block positions cannot fit the mesh format.
pub fn world_region_chunk_range(
    region: i32,
) -> Result<std::ops::RangeInclusive<i32>, WorldRegionError> {
    let invalid = || WorldRegionError::OutOfRange { region };
    let first = region
        .checked_mul(WORLD_RENDER_REGION_AXIS)
        .ok_or_else(invalid)?;
    let origin = first.checked_mul(CHUNK_AXIS).ok_or_else(invalid)?;
    origin.checked_sub(CHUNK_AXIS).ok_or_else(invalid)?;
    origin
        .checked_add(WORLD_RENDER_REGION_AXIS * CHUNK_AXIS + (CHUNK_AXIS - 1))
        .ok_or_else(invalid)?;
    Ok((first - 1)..=(first + WORLD_RENDER_REGION_AXIS))
}

/// Render regions whose mesh depends on the given chunk columns: the owning
/// region plus every neighbor (including diagonals) whose one-column halo
/// covers the column, because culling, lighting and connections read it.
pub(crate) fn world_regions_for_columns(
    columns: impl IntoIterator<Item = (i32, i32)>,
) -> std::collections::BTreeSet<(i32, i32)> {
    let mut regions = std::collections::BTreeSet::new();
    let offsets = |local: i32| -> &'static [i32] {
        if local == 0 {
            &[-1, 0]
        } else if local == WORLD_RENDER_REGION_AXIS - 1 {
            &[0, 1]
        } else {
            &[0]
        }
    };
    for (chunk_x, chunk_z) in columns {
        let region_x = chunk_x.div_euclid(WORLD_RENDER_REGION_AXIS);
        let region_z = chunk_z.div_euclid(WORLD_RENDER_REGION_AXIS);
        for dx in offsets(chunk_x.rem_euclid(WORLD_RENDER_REGION_AXIS)) {
            for dz in offsets(chunk_z.rem_euclid(WORLD_RENDER_REGION_AXIS)) {
                regions.insert((region_x + dx, region_z + dz));
            }
        }
    }
    regions
}

/// Square occupancy window, including both edges, without signed subtraction overflow.
pub fn world_region_in_radius(region: [i32; 2], center: [i32; 2], radius: u32) -> bool {
    region[0].abs_diff(center[0]) <= radius && region[1].abs_diff(center[1]) <= radius
}

/// One material range of a region mesh.
pub type WorldRegionGroup = VoxelMeshGroup;

#[derive(Debug, Clone)]
pub struct WorldRegionPickColumn {
    pub x: i32,
    pub z: i32,
    pub y_base: i32,
    pub layer_count: u32,
    pub picks: Vec<StructurePickBlock>,
}

#[derive(Debug, Clone)]
pub struct WorldRegionMesh {
    pub region_x: i32,
    pub region_z: i32,
    pub palette: Vec<McStructureBlock>,
    /// Quad storage; see [`salp_bedrock_formats::VoxelMesh`].
    pub rects: Vec<QuadRect>,
    pub crosses: Vec<[i16; 3]>,
    pub positions: Vec<i16>,
    pub faces: Vec<u8>,
    pub groups: Vec<WorldRegionGroup>,
    pub model_instances: Vec<VoxelModelInstance>,
    pub pick_columns: Vec<WorldRegionPickColumn>,
    pub bounds: Option<[i32; 6]>,
    /// Face-pair connectivity for occlusion culling
    /// ([`crate::section_visibility`]); every pair for whole regions.
    pub visibility: u16,
}

/// Which part of a horizontal render region a mesh covers.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub enum WorldRegionPart {
    /// Every occupied row.
    Whole,
    /// One [`WORLD_RENDER_SECTION_HEIGHT`]-row section.
    Section(i32),
    /// The whole region at a coarse level of detail (`1..=MAX_WORLD_LOD`).
    Lod(u8),
}

impl WorldRegionMesh {
    /// The mesh arrays as the wire encoder and vertex decoder read them.
    pub fn buffers(&self) -> VoxelMeshBuffers<'_> {
        VoxelMeshBuffers {
            rects: &self.rects,
            crosses: &self.crosses,
            positions: &self.positions,
            faces: &self.faces,
            groups: &self.groups,
            model_instances: &self.model_instances,
        }
    }

    /// Approximate retained heap size used by byte-budgeted preview caches.
    pub fn estimated_bytes(&self) -> usize {
        let palette_bytes = self
            .palette
            .iter()
            .map(|block| block.name.len() + std::mem::size_of_val(block))
            .sum::<usize>();
        let pick_bytes = self
            .pick_columns
            .iter()
            .map(|column| {
                std::mem::size_of_val(column)
                    + column.picks.capacity() * std::mem::size_of::<StructurePickBlock>()
            })
            .sum::<usize>();
        std::mem::size_of_val(self)
            + palette_bytes
            + self.rects.capacity() * std::mem::size_of::<QuadRect>()
            + self.crosses.capacity() * 6
            + self.positions.capacity() * std::mem::size_of::<i16>()
            + self.faces.capacity()
            + self.groups.capacity() * std::mem::size_of::<WorldRegionGroup>()
            + self.model_instances.capacity() * std::mem::size_of::<VoxelModelInstance>()
            + self.pick_columns.capacity() * std::mem::size_of::<WorldRegionPickColumn>()
            + pick_bytes
    }
}

fn intern_palette(
    palette: &mut Vec<McStructureBlock>,
    by_name: &mut HashMap<String, Vec<u32>>,
    block: &McStructureBlock,
) -> u32 {
    if let Some(indices) = by_name.get(&block.name) {
        if let Some(index) = indices
            .iter()
            .copied()
            .find(|index| palette[*index as usize] == *block)
        {
            return index;
        }
    }
    let index = palette.len() as u32;
    palette.push(block.clone());
    by_name.entry(block.name.clone()).or_default().push(index);
    index
}

/// [`WorldRegionSource::mesh_in_y`]'s volume buffers, kept per thread so each
/// section reuses them instead of allocating and zeroing about 2 MiB.
#[derive(Default)]
struct VolumeScratch {
    primary: Vec<u32>,
    secondary: Vec<u32>,
    primary_cells: Vec<u32>,
    secondary_cells: Vec<u32>,
}

thread_local! {
    static VOLUME_SCRATCH: std::cell::RefCell<VolumeScratch> =
        std::cell::RefCell::new(VolumeScratch::default());
}

/// Horizontal side of the chunk neighborhood (4×4 owned region + 1-chunk halo).
const HALO_CHUNK_AXIS: usize = (WORLD_RENDER_REGION_AXIS + 2) as usize;
/// Horizontal side in blocks of the region plus its 1-block neighbor halo.
const HALO_BLOCK_AXIS: usize = (REGION_BLOCKS + 2) as usize;
/// Maximum Y span kept as a dense flat voxel array in [`build_world_region_mesh`].
const MAX_DENSE_GRID_Y_SPAN: usize = 2048;
/// Bit 31 of a packed cell entry marks an occluding block so ambient occlusion
/// reads a single array word without touching the prepared palette.
const CELL_OCCLUDER_BIT: u32 = 1 << 31;
const CELL_INDEX_MASK: u32 = !CELL_OCCLUDER_BIT;

#[inline]
fn pack_region_cell(palette_index: u32, occludes: bool) -> u32 {
    debug_assert!(palette_index < CELL_INDEX_MASK);
    (palette_index + 1) | if occludes { CELL_OCCLUDER_BIT } else { 0 }
}

/// Flat `[y][z][x]` voxel grid over the `66 × y_span × 66` region-plus-halo box.
struct DenseRegionGrid {
    min_x: i32,
    min_y: i32,
    min_z: i32,
    size_y: usize,
    cells: Vec<u32>,
}

impl DenseRegionGrid {
    fn new(min_x: i32, min_y: i32, min_z: i32, size_y: usize) -> Self {
        Self {
            min_x,
            min_y,
            min_z,
            size_y,
            cells: vec![0; size_y * HALO_BLOCK_AXIS * HALO_BLOCK_AXIS],
        }
    }

    #[inline]
    fn offset(&self, x: i32, y: i32, z: i32) -> Option<usize> {
        let lx = x.wrapping_sub(self.min_x) as u32 as usize;
        let ly = y.wrapping_sub(self.min_y) as u32 as usize;
        let lz = z.wrapping_sub(self.min_z) as u32 as usize;
        if lx < HALO_BLOCK_AXIS && ly < self.size_y && lz < HALO_BLOCK_AXIS {
            Some((ly * HALO_BLOCK_AXIS + lz) * HALO_BLOCK_AXIS + lx)
        } else {
            None
        }
    }

    #[inline]
    fn set(&mut self, x: i32, y: i32, z: i32, packed: u32) {
        if let Some(index) = self.offset(x, y, z) {
            self.cells[index] = packed;
        }
    }
}

/// Packed region cells: `0` for air or unknown cells, otherwise the region
/// palette index plus one with [`CELL_OCCLUDER_BIT`] set for occluders.
trait PackedRegionCells {
    fn packed_at(&self, x: i32, y: i32, z: i32) -> u32;
}

impl PackedRegionCells for DenseRegionGrid {
    #[inline]
    fn packed_at(&self, x: i32, y: i32, z: i32) -> u32 {
        self.offset(x, y, z).map_or(0, |index| self.cells[index])
    }
}

impl PackedRegionCells for HashMap<(i32, i32, i32), u32> {
    #[inline]
    fn packed_at(&self, x: i32, y: i32, z: i32) -> u32 {
        self.get(&(x, y, z)).copied().unwrap_or(0)
    }
}

struct PackedLookup<C>(C);

impl<C: PackedRegionCells> salp_bedrock_formats::VoxelLookup for PackedLookup<C> {
    #[inline]
    fn palette_at(&self, x: i32, y: i32, z: i32) -> Option<u32> {
        let encoded = self.0.packed_at(x, y, z) & CELL_INDEX_MASK;
        (encoded != 0).then(|| encoded - 1)
    }

    #[inline]
    fn occludes_at(&self, x: i32, y: i32, z: i32) -> Option<bool> {
        Some(self.0.packed_at(x, y, z) & CELL_OCCLUDER_BIT != 0)
    }
}

/// One chunk column of the region neighborhood with its palette remapped into
/// the shared region palette.
struct RegionColumn<'p> {
    preview: &'p ChunkPreview,
    remap: Vec<u32>,
}

impl RegionColumn<'_> {
    /// Picks inside the `[min_x, min_z, max_x, max_z]` block box as world cells
    /// with region palette indices. Pick indices must already be validated.
    fn cells_in(&self, bounds: [i32; 4]) -> impl Iterator<Item = ([i32; 3], u32)> + '_ {
        let base_x = self.preview.x * CHUNK_AXIS;
        let base_z = self.preview.z * CHUNK_AXIS;
        self.preview.pick_blocks.iter().filter_map(move |pick| {
            let x = base_x + pick.x as i32;
            let z = base_z + pick.z as i32;
            ((bounds[0]..=bounds[2]).contains(&x) && (bounds[1]..=bounds[3]).contains(&z)).then(
                || {
                    (
                        [x, self.preview.y_base + pick.y as i32, z],
                        self.remap[pick.palette_index as usize],
                    )
                },
            )
        })
    }
}

fn mesh_region_previews(
    mesher: &mut VoxelMesher<'_>,
    lookup: &impl salp_bedrock_formats::VoxelLookup,
    owned: &[RegionColumn<'_>],
) -> Result<(Vec<WorldRegionPickColumn>, Option<[i32; 6]>), WorldRegionError> {
    let mut pick_columns = Vec::with_capacity(owned.len());
    let mut bounds: Option<[i32; 6]> = None;
    for RegionColumn { preview, remap } in owned {
        let base_x = preview.x * CHUNK_AXIS;
        let base_z = preview.z * CHUNK_AXIS;
        let mut picks = Vec::with_capacity(preview.pick_blocks.len());
        for pick in &preview.pick_blocks {
            let palette_index = remap[pick.palette_index as usize];
            picks.push(StructurePickBlock {
                palette_index,
                ..*pick
            });
            let world_x = base_x + pick.x as i32;
            let world_y = preview.y_base + pick.y as i32;
            let world_z = base_z + pick.z as i32;
            if !mesher.shape(palette_index).is_cube() {
                mesher.add_block(lookup, [world_x, world_y, world_z], palette_index);
            } else {
                mesher.add_model_instance([world_x, world_y, world_z], palette_index);
            }
            match &mut bounds {
                Some(value) => {
                    value[0] = value[0].min(world_x);
                    value[1] = value[1].min(world_y);
                    value[2] = value[2].min(world_z);
                    value[3] = value[3].max(world_x);
                    value[4] = value[4].max(world_y);
                    value[5] = value[5].max(world_z);
                }
                None => bounds = Some([world_x, world_y, world_z, world_x, world_y, world_z]),
            }
        }
        pick_columns.push(WorldRegionPickColumn {
            x: preview.x,
            z: preview.z,
            y_base: preview.y_base,
            layer_count: preview.layer_count,
            picks,
        });

        // Column quads already cull faces inside the chunk. Expand them into
        // unit faces so lighting is computed per voxel, and re-check faces on
        // the column border against the halo.
        for quad in &preview.quads {
            let palette_index = *remap
                .get(quad.palette_index as usize)
                .ok_or(WorldRegionError::InvalidPaletteIndex { kind: "quad" })?;
            let direction = quad.direction;
            let (span_x, span_y, span_z) = match direction {
                FaceDirection::West | FaceDirection::East => (1, quad.width, quad.height),
                FaceDirection::Down | FaceDirection::Up => (quad.width, 1, quad.height),
                FaceDirection::North | FaceDirection::South => (quad.width, quad.height, 1),
            };
            for dx in 0..span_x {
                for dy in 0..span_y {
                    for dz in 0..span_z {
                        let local_x = (quad.x + dx) as i32;
                        let local_z = (quad.z + dz) as i32;
                        let cell = [
                            base_x + local_x,
                            preview.y_base + (quad.y + dy) as i32,
                            base_z + local_z,
                        ];
                        let border = matches!(direction, FaceDirection::West) && local_x == 0
                            || matches!(direction, FaceDirection::East) && local_x == CHUNK_LAST
                            || matches!(direction, FaceDirection::North) && local_z == 0
                            || matches!(direction, FaceDirection::South) && local_z == CHUNK_LAST;
                        if border
                            && !mesher.cube_face_visible(lookup, cell, palette_index, direction)
                        {
                            continue;
                        }
                        mesher.add_cube_face(lookup, cell, palette_index, direction);
                    }
                }
            }
        }
    }
    Ok((pick_columns, bounds))
}

/// Build one complete render region. `previews` may include the one-column
/// halo; only columns owned by the requested region contribute geometry and
/// picks, while halo columns inform culling, lighting and connections.
pub fn build_world_region_mesh(
    region_x: i32,
    region_z: i32,
    previews: &[&ChunkPreview],
) -> Result<WorldRegionMesh, WorldRegionError> {
    let range_x = world_region_chunk_range(region_x)?;
    let range_z = world_region_chunk_range(region_z)?;
    let halo_min_chunk_x = *range_x.start();
    let halo_min_chunk_z = *range_z.start();
    let min_chunk_x = halo_min_chunk_x + 1;
    let min_chunk_z = halo_min_chunk_z + 1;
    let max_chunk_x = range_x.end() - 1;
    let max_chunk_z = range_z.end() - 1;
    let origin_x = min_chunk_x * CHUNK_AXIS;
    let origin_z = min_chunk_z * CHUNK_AXIS;
    let halo_box = [
        origin_x - 1,
        origin_z - 1,
        origin_x + REGION_BLOCKS,
        origin_z + REGION_BLOCKS,
    ];
    let owns = |preview: &ChunkPreview| {
        (min_chunk_x..=max_chunk_x).contains(&preview.x)
            && (min_chunk_z..=max_chunk_z).contains(&preview.z)
    };
    // The first preview per column wins; columns outside the halo are ignored.
    let mut slots: [Option<&ChunkPreview>; HALO_CHUNK_AXIS * HALO_CHUNK_AXIS] =
        [None; HALO_CHUNK_AXIS * HALO_CHUNK_AXIS];
    let mut halo_previews = Vec::new();
    for &preview in previews {
        let (Ok(dx), Ok(dz)) = (
            usize::try_from(i64::from(preview.x) - i64::from(halo_min_chunk_x)),
            usize::try_from(i64::from(preview.z) - i64::from(halo_min_chunk_z)),
        ) else {
            continue;
        };
        if dx >= HALO_CHUNK_AXIS || dz >= HALO_CHUNK_AXIS {
            continue;
        }
        let slot = &mut slots[dx * HALO_CHUNK_AXIS + dz];
        if slot.is_none() {
            *slot = Some(preview);
            if !owns(preview) {
                halo_previews.push(preview);
            }
        }
    }
    // Owned columns intern first, in `(x, z)` order, so their palette order is
    // stable; halo columns share the palette so neighbors compare across borders.
    let mut palette = Vec::new();
    let mut palette_by_name = HashMap::new();
    let mut column = |preview| RegionColumn {
        preview,
        remap: preview
            .palette
            .iter()
            .map(|block| intern_palette(&mut palette, &mut palette_by_name, block))
            .collect(),
    };
    let mut columns: Vec<RegionColumn<'_>> = slots
        .iter()
        .flatten()
        .filter(|preview| owns(preview))
        .map(|&preview| column(preview))
        .collect();
    let owned_count = columns.len();
    columns.extend(halo_previews.into_iter().map(column));
    for column in &columns {
        if column
            .preview
            .pick_blocks
            .iter()
            .any(|pick| pick.palette_index as usize >= column.remap.len())
        {
            return Err(WorldRegionError::InvalidPaletteIndex { kind: "pick" });
        }
    }
    let prepared = PreparedVoxelPalette::new(&palette);

    // Exposed blocks suffice for border culling, ambient occlusion and
    // connections: every block adjacent to an air cell is exposed in its own
    // column preview. Cells inside the one-block halo box live in a flat
    // `[y][z][x]` array over their occupied Y span, or a map for huge spans.
    let halo_cells = || columns.iter().flat_map(|column| column.cells_in(halo_box));
    let packed = |palette_index| pack_region_cell(palette_index, prepared.occludes(palette_index));
    let mut min_y = i32::MAX;
    let mut max_y = i32::MIN;
    let mut cell_count = 0usize;
    for ([_, y, _], _) in halo_cells() {
        min_y = min_y.min(y);
        max_y = max_y.max(y);
        cell_count += 1;
    }
    let y_span = if cell_count == 0 {
        Some(0)
    } else {
        usize::try_from(i64::from(max_y) - i64::from(min_y) + 1)
            .ok()
            .filter(|&span| span <= MAX_DENSE_GRID_Y_SPAN)
    };
    let owned = &columns[..owned_count];
    let mut mesher = VoxelMesher::with_prepared(&palette, &prepared, [origin_x, 0, origin_z]);
    let (pick_columns, bounds) = if let Some(size_y) = y_span {
        let mut grid = DenseRegionGrid::new(halo_box[0], min_y, halo_box[1], size_y);
        for ([x, y, z], palette_index) in halo_cells() {
            grid.set(x, y, z, packed(palette_index));
        }
        mesh_region_previews(&mut mesher, &PackedLookup(grid), owned)?
    } else {
        let mut cells = HashMap::with_capacity(cell_count);
        cells.extend(
            halo_cells().map(|([x, y, z], palette_index)| ((x, y, z), packed(palette_index))),
        );
        mesh_region_previews(&mut mesher, &PackedLookup(cells), owned)?
    };
    let mesh = mesher
        .finish()
        .map_err(|_| WorldRegionError::GeometryOverflow {
            axis: "mesh",
            ty: "i16",
        })?;

    Ok(WorldRegionMesh {
        region_x,
        region_z,
        palette,
        rects: mesh.rects,
        crosses: mesh.crosses,
        positions: mesh.positions,
        faces: mesh.faces,
        groups: mesh.groups,
        model_instances: mesh.model_instances,
        pick_columns,
        bounds,
        visibility: crate::section_visibility::ALL_FACES_CONNECTED,
    })
}

pub fn build_world_region_section_from_columns(
    region_x: i32,
    section_y: i32,
    region_z: i32,
    columns: &[&crate::DecodedChunkColumn],
) -> Result<WorldRegionMesh, WorldRegionError> {
    WorldRegionSource::new(region_x, region_z, columns)?.mesh_section(section_y)
}

/// Occupied sections owned by one horizontal region; halo data never creates
/// additional output sections.
pub fn world_region_sections_from_columns(
    region_x: i32,
    region_z: i32,
    columns: &[&crate::DecodedChunkColumn],
) -> std::collections::BTreeSet<i32> {
    columns
        .iter()
        .filter(|column| {
            column.x.div_euclid(WORLD_RENDER_REGION_AXIS) == region_x
                && column.z.div_euclid(WORLD_RENDER_REGION_AXIS) == region_z
        })
        .flat_map(|column| {
            column
                .slabs
                .iter()
                .enumerate()
                .filter_map(move |(offset, slab)| {
                    slab.as_ref()
                        .filter(|slab| slab.primary.is_some() || slab.secondary.is_some())
                        .map(|_| {
                            (column.y_base + offset as i32 * CHUNK_AXIS)
                                .div_euclid(WORLD_RENDER_SECTION_HEIGHT)
                        })
                })
        })
        .collect()
}

/// Mesh sections affected by a cell's one-voxel lighting, connection and
/// culling neighborhood. Interior edits touch exactly one region×section block.
pub fn world_sections_for_cells(
    cells: impl IntoIterator<Item = [i32; 3]>,
) -> std::collections::BTreeSet<(i32, i32, i32)> {
    let mut sections = std::collections::BTreeSet::new();
    for [x, y, z] in cells {
        let x_range = x.saturating_sub(1).div_euclid(REGION_BLOCKS)
            ..=x.saturating_add(1).div_euclid(REGION_BLOCKS);
        let y_range = y.saturating_sub(1).div_euclid(WORLD_RENDER_SECTION_HEIGHT)
            ..=y.saturating_add(1).div_euclid(WORLD_RENDER_SECTION_HEIGHT);
        let z_range = z.saturating_sub(1).div_euclid(REGION_BLOCKS)
            ..=z.saturating_add(1).div_euclid(REGION_BLOCKS);
        for region_x in x_range {
            for section_y in y_range.clone() {
                for region_z in z_range.clone() {
                    sections.insert((region_x, section_y, region_z));
                }
            }
        }
    }
    sections
}

/// Mesh decoded storage directly into final lit greedy GPU geometry. Only the
/// requested region's 6×6 column window is read, even in a multi-region batch.
/// Scratch lookups cover a one-voxel halo and are reused across occupied slabs.
pub fn build_world_region_mesh_from_columns(
    region_x: i32,
    region_z: i32,
    columns: &[&crate::DecodedChunkColumn],
) -> Result<WorldRegionMesh, WorldRegionError> {
    build_world_region_mesh_from_columns_in_y(region_x, region_z, columns, i32::MIN..i32::MAX)
}

/// Restrict emitted cells to an exclusive Y range while retaining neighboring
/// slab data for lighting and culling. Positions remain relative to world Y 0.
pub(crate) fn build_world_region_mesh_from_columns_in_y(
    region_x: i32,
    region_z: i32,
    columns: &[&crate::DecodedChunkColumn],
    y_range: std::ops::Range<i32>,
) -> Result<WorldRegionMesh, WorldRegionError> {
    WorldRegionSource::new(region_x, region_z, columns)?.mesh_in_y(y_range)
}

const SIDE: usize = (REGION_BLOCKS + 2) as usize;
const SECTION: i32 = WORLD_RENDER_SECTION_HEIGHT;
const HEIGHT: usize = SECTION as usize + 2;
const AIR: u32 = u32::MAX;

/// One render region's columns (its 4×4 chunks plus their halo) with the
/// merged palette and block classification, prepared once and shared by
/// every section built from them.
pub struct WorldRegionSource<'a> {
    pub(crate) region_x: i32,
    pub(crate) region_z: i32,
    pub(crate) origin_x: i32,
    pub(crate) origin_z: i32,
    /// Owned columns first, then by coordinate.
    pub(crate) columns: Vec<&'a crate::DecodedChunkColumn>,
    /// Per column, its palette IDs in `palette`; air is `u32::MAX`.
    pub(crate) remaps: Vec<Vec<u32>>,
    pub(crate) palette: Vec<McStructureBlock>,
    pub(crate) prepared: PreparedVoxelPalette,
}

impl<'a> WorldRegionSource<'a> {
    /// Select the region's columns from `columns`, which may hold a whole
    /// batch of regions.
    pub fn new(
        region_x: i32,
        region_z: i32,
        columns: &[&'a crate::DecodedChunkColumn],
    ) -> Result<Self, WorldRegionError> {
        let range_x = world_region_chunk_range(region_x)?;
        let range_z = world_region_chunk_range(region_z)?;
        let origin_x = (range_x.start() + 1) * CHUNK_AXIS;
        let origin_z = (range_z.start() + 1) * CHUNK_AXIS;
        let mut columns: Vec<_> = columns
            .iter()
            .copied()
            .filter(|column| range_x.contains(&column.x) && range_z.contains(&column.z))
            .collect();
        // Owned palettes first and all coordinates sorted: batch shape and map
        // insertion order cannot change palette IDs or wire output.
        columns.sort_by_key(|column| {
            (
                !(column.x * CHUNK_AXIS >= origin_x
                    && column.x * CHUNK_AXIS < origin_x + (WORLD_RENDER_REGION_AXIS * CHUNK_AXIS)
                    && column.z * CHUNK_AXIS >= origin_z
                    && column.z * CHUNK_AXIS < origin_z + (WORLD_RENDER_REGION_AXIS * CHUNK_AXIS)),
                column.x,
                column.z,
            )
        });
        // Both would fill and pick the same cells.
        if let Some([column, _]) = columns
            .array_windows()
            .find(|[a, b]| (a.x, a.z) == (b.x, b.z))
        {
            return Err(WorldRegionError::DuplicateColumn {
                x: column.x,
                z: column.z,
            });
        }
        // Blocks in first-use order: region palette index per block id, in a
        // per-thread table sized to the registry and reset after use.
        thread_local! {
            static REGION_INDEX: std::cell::RefCell<Vec<u32>> =
                const { std::cell::RefCell::new(Vec::new()) };
        }
        let blocks = crate::block_registry::blocks();
        let mut region_index = REGION_INDEX.with(|table| std::mem::take(&mut *table.borrow_mut()));
        if region_index.len() < blocks.len() {
            region_index.resize(blocks.len(), u32::MAX);
        }
        let mut ids = Vec::new();
        let remaps: Vec<Vec<u32>> = columns
            .iter()
            .map(|column| {
                column
                    .palette
                    .iter()
                    .map(|&id| {
                        let slot = &mut region_index[id as usize];
                        if *slot == u32::MAX {
                            *slot = ids.len() as u32;
                            ids.push(id);
                        }
                        if blocks.is_air(id) {
                            AIR
                        } else {
                            *slot
                        }
                    })
                    .collect()
            })
            .collect();
        for &id in &ids {
            region_index[id as usize] = u32::MAX;
        }
        REGION_INDEX.with(|table| *table.borrow_mut() = region_index);
        let palette = ids.iter().map(|&id| blocks.block(id).clone()).collect();
        let prepared = blocks.prepared().gather(&ids);
        drop(blocks);
        Ok(Self {
            region_x,
            region_z,
            origin_x,
            origin_z,
            columns,
            remaps,
            palette,
            prepared,
        })
    }

    /// [`build_world_region_section_from_columns`] for this region.
    pub fn mesh_section(&self, section_y: i32) -> Result<WorldRegionMesh, WorldRegionError> {
        let min = section_y
            .checked_mul(WORLD_RENDER_SECTION_HEIGHT)
            .ok_or(WorldRegionError::OutOfRange { region: section_y })?;
        let max = min
            .checked_add(WORLD_RENDER_SECTION_HEIGHT)
            .ok_or(WorldRegionError::OutOfRange { region: section_y })?;
        self.mesh_in_y(min..max)
    }

    /// [`build_world_region_mesh_from_columns_in_y`] for this region.
    pub(crate) fn mesh_in_y(
        &self,
        y_range: std::ops::Range<i32>,
    ) -> Result<WorldRegionMesh, WorldRegionError> {
        let Self {
            region_x,
            region_z,
            origin_x,
            origin_z,
            ref columns,
            ref remaps,
            ref palette,
            ref prepared,
        } = *self;
        let mut mesher = VoxelMesher::with_prepared(palette, prepared, [origin_x, 0, origin_z]);
        // Region palettes intern equal blocks to one index.
        mesher.set_deduplicated_palette();
        // Sections are small enough for dense face planes; wider Y ranges stay
        // sparse.
        if i64::from(y_range.end) - i64::from(y_range.start) <= i64::from(SECTION) {
            mesher.bound_faces(
                [origin_x, y_range.start, origin_z],
                [
                    origin_x + REGION_BLOCKS,
                    y_range.end,
                    origin_z + REGION_BLOCKS,
                ],
            );
        }
        let mut pick_columns = Vec::new();
        let mut pick_ids = Vec::new();
        let mut occupied_slabs = std::collections::BTreeSet::new();
        for column in columns {
            if column.x * CHUNK_AXIS < origin_x
                || column.x * CHUNK_AXIS >= origin_x + (WORLD_RENDER_REGION_AXIS * CHUNK_AXIS)
                || column.z * CHUNK_AXIS < origin_z
                || column.z * CHUNK_AXIS >= origin_z + (WORLD_RENDER_REGION_AXIS * CHUNK_AXIS)
            {
                pick_ids.push(None);
                continue;
            }
            pick_ids.push(Some(pick_columns.len()));
            pick_columns.push(WorldRegionPickColumn {
                x: column.x,
                z: column.z,
                y_base: column.y_base,
                layer_count: column.layer_count,
                picks: Vec::new(),
            });
            for (offset, slab) in column.slabs.iter().enumerate() {
                let slab_y = column.y_base + offset as i32 * CHUNK_AXIS;
                if slab
                    .as_ref()
                    .is_some_and(|slab| slab.primary.is_some() || slab.secondary.is_some())
                    && slab_y < y_range.end
                    && slab_y + CHUNK_AXIS > y_range.start
                {
                    occupied_slabs.insert(slab_y);
                }
            }
        }
        // Mesh one render section (32 rows) at a time: its slabs plus a
        // one-cell halo fill a single `[x][z][y]` volume whose columns fit u64
        // bit masks, so plain cubes cull and light a column at a time.
        let windows: std::collections::BTreeSet<i32> = occupied_slabs
            .iter()
            .map(|slab_y| slab_y.div_euclid(SECTION) * SECTION)
            .collect();
        let scratch_len = if windows.is_empty() {
            0
        } else {
            SIDE * SIDE * HEIGHT
        };
        // Volume buffers come from this thread's previous mesh: every window
        // clears what it reads, so only their length needs setting here.
        let VolumeScratch {
            mut primary,
            mut secondary,
            mut primary_cells,
            mut secondary_cells,
        } = VOLUME_SCRATCH.with(|scratch| std::mem::take(&mut *scratch.borrow_mut()));
        if primary.len() != scratch_len {
            primary.clear();
            primary.resize(scratch_len, AIR);
        }
        let mut table = Vec::new();
        let mut visible = vec![0u64; SIDE * SIDE];
        let mut slow = vec![0u64; SIDE * SIDE];
        let mut flat_row_cells = [0u8; 16 * 256];
        let volume_size = [SIDE, HEIGHT, SIDE];
        let mut bounds: Option<[i32; 6]> = None;
        // Exactly one section: its connectivity drives occlusion culling.
        // Empty sections and wider ranges connect every face.
        let single_section = i64::from(y_range.end) - i64::from(y_range.start)
            == i64::from(SECTION)
            && y_range.start.rem_euclid(SECTION) == 0;
        let mut visibility = crate::section_visibility::ALL_FACES_CONNECTED;
        for window_y in windows {
            let halo_y = window_y - 1;
            primary.fill(AIR);
            let mut has_secondary = false;
            // Column masks accumulate while cells are written: uniform layers
            // classify once per run and empty space costs nothing.
            let mut primary_masks = ColumnMasks::new(SIDE * SIDE);
            let mut secondary_masks = ColumnMasks::new(SIDE * SIDE);
            for (column, remap) in columns.iter().zip(remaps) {
                let x_offset = column.x * CHUNK_AXIS - origin_x + 1;
                let z_offset = column.z * CHUNK_AXIS - origin_z + 1;
                let x_min = 0.max(-x_offset) as usize;
                let x_max = CHUNK_AXIS.min(SIDE as i32 - x_offset) as usize;
                let z_min = 0.max(-z_offset) as usize;
                let z_max = CHUNK_AXIS.min(SIDE as i32 - z_offset) as usize;
                for (offset, slab) in column.slabs.iter().enumerate() {
                    let Some(slab) = slab else {
                        continue;
                    };
                    let slab_y = column.y_base + offset as i32 * CHUNK_AXIS;
                    let low = slab_y.max(halo_y);
                    let high = (slab_y + CHUNK_AXIS).min(halo_y + HEIGHT as i32);
                    if low >= high {
                        continue;
                    }
                    let rows = (low - slab_y) as usize..(high - slab_y) as usize;
                    let target_y = (low - halo_y) as usize;
                    let row_bits = (u64::MAX >> (64 - rows.len())) << target_y;
                    for (layer, is_secondary) in [(&slab.primary, false), (&slab.secondary, true)] {
                        let Some(layer) = layer else {
                            continue;
                        };
                        table.clear();
                        table.extend(layer.palette().iter().map(|&index| remap[index as usize]));
                        // Worlds keep emptied secondary layers around; they hold only air.
                        if table.iter().all(|&index| index == AIR) {
                            continue;
                        }
                        // Layers of one class (solid ground) need no per-cell masks.
                        let first_class = mesher.cell_class(table[0]);
                        let layer_class = table[1..]
                            .iter()
                            .all(|&index| mesher.cell_class(index) == first_class)
                            .then_some(first_class);
                        // Mixed layers read their per-column flags, built once per
                        // layer, instead of classifying every cell again.
                        let cell_masks = layer_class.is_none().then(|| {
                            layer.cell_masks(|index| match remap[index as usize] {
                                AIR => 0,
                                index => mesher.cell_class(index).bits(),
                            })
                        });
                        let row_mask = (1u64 << rows.len()) - 1;
                        let (target, masks) = if is_secondary {
                            if !has_secondary {
                                has_secondary = true;
                                // Allocated by the first secondary layer only.
                                if secondary.len() == scratch_len {
                                    secondary.fill(AIR);
                                } else {
                                    secondary.clear();
                                    secondary.resize(scratch_len, AIR);
                                }
                            }
                            (&mut secondary, &mut secondary_masks)
                        } else {
                            (&mut primary, &mut primary_masks)
                        };
                        for x in x_min..x_max {
                            for z in z_min..z_max {
                                let volume_column = (x as i32 + x_offset) as usize * SIDE
                                    + (z as i32 + z_offset) as usize;
                                let start = volume_column * HEIGHT + target_y;
                                let cells = &mut target[start..start + rows.len()];
                                let uniform = layer.copy_rows(x, z, rows.clone(), &table, cells);
                                match layer_class.or(uniform.map(|value| mesher.cell_class(value)))
                                {
                                    Some(class) => {
                                        mesher.classify_run(masks, volume_column, row_bits, class)
                                    }
                                    None => {
                                        let flags = cell_masks
                                            .expect("mixed layers have cell masks")
                                            .at(x, z);
                                        let take = |mask: u16| {
                                            (u64::from(mask) >> rows.start & row_mask) << target_y
                                        };
                                        masks.occluders[volume_column] |= take(flags[0]);
                                        masks.cubes[volume_column] |= take(flags[1]);
                                        masks.extra[volume_column] |= take(flags[2]);
                                    }
                                }
                            }
                        }
                    }
                }
            }
            if single_section && window_y == y_range.start {
                // Interior rows 1..=SECTION of the halo volume; only primary
                // occluders block the view.
                let occluders = &primary_masks.occluders;
                visibility = crate::section_visibility::section_visibility(
                    REGION_BLOCKS as usize,
                    SECTION as usize,
                    REGION_BLOCKS as usize,
                    |x, z| occluders[(x + 1) * SIDE + z + 1] >> 1,
                );
            }
            // Effective layers: the primary view shows the secondary where the
            // primary is empty, the secondary view keeps an occluding primary in
            // front of it.
            let volume_min = [origin_x - 1, halo_y, origin_z - 1];
            let (primary_volume, secondary_volume) = if has_secondary {
                // Both views equal the primary layer except in columns with a
                // secondary block, so only those cells are patched.
                let p = &primary_masks;
                let s = &secondary_masks;
                primary_cells.clone_from(&primary);
                secondary_cells.clone_from(&primary);
                for column in 0..s.len() {
                    let layered = s.present(column);
                    if layered == 0 {
                        continue;
                    }
                    let p_present = p.present(column);
                    let start = column * HEIGHT;
                    let mut shows_secondary = layered & !p_present;
                    while shows_secondary != 0 {
                        let row = shows_secondary.trailing_zeros() as usize;
                        shows_secondary &= shows_secondary - 1;
                        primary_cells[start + row] = secondary[start + row];
                    }
                    let mut behind = layered & !(p_present & p.occluders[column]);
                    while behind != 0 {
                        let row = behind.trailing_zeros() as usize;
                        behind &= behind - 1;
                        secondary_cells[start + row] = secondary[start + row];
                    }
                }
                let primary_view = ColumnMasks::select(p, s, |column| p.present(column));
                let secondary_view = ColumnMasks::select(p, s, |column| {
                    p.present(column) & (!s.present(column) | p.occluders[column])
                });
                (
                    mesher.dense_volume_with_masks(
                        &primary_cells,
                        volume_min,
                        volume_size,
                        primary_view,
                    ),
                    Some(mesher.dense_volume_with_masks(
                        &secondary_cells,
                        volume_min,
                        volume_size,
                        secondary_view,
                    )),
                )
            } else {
                (
                    mesher.dense_volume_with_masks(
                        &primary,
                        volume_min,
                        volume_size,
                        primary_masks,
                    ),
                    None,
                )
            };
            let emitted_rows = interior_rows(HEIGHT)
                & (0..HEIGHT as i32)
                    .filter(|row| y_range.contains(&(halo_y + row)))
                    .fold(0u64, |rows, row| rows | 1 << row);
            // Cubes (including model-candidate cubes) without a secondary
            // block cull and light per column; every other block takes the
            // per-cell path below, in cell order. Model-candidate cubes still
            // record their model instances and pickability in cell order below.
            let mut total_fast_models = 0usize;
            for x in 1..SIDE - 1 {
                for z in 1..SIDE - 1 {
                    let column = x * SIDE + z;
                    let present = primary_volume.present(column) & emitted_rows;
                    let mut fast = primary_volume.cubes(column) & present;
                    if has_secondary {
                        fast &= !secondary_masks.present(column);
                    }
                    let models = fast & primary_volume.models(column);
                    total_fast_models += models.count_ones() as usize;
                    slow[column] = present & !fast;
                    visible[column] = if fast == 0 {
                        0
                    } else {
                        mesher.add_cubes_in_column(&primary_volume, column, fast) | models
                    };
                }
            }
            if total_fast_models != 0 {
                mesher.reserve_model_instances(total_fast_models);
            }
            let window_slabs = [window_y, window_y + CHUNK_AXIS];
            for slab_y in window_slabs {
                if slab_y >= y_range.end || slab_y + CHUNK_AXIS <= y_range.start {
                    continue;
                }
                for (column, pick_id) in columns.iter().zip(&pick_ids) {
                    let Some(pick_id) = *pick_id else {
                        continue;
                    };
                    let x_base = (column.x * CHUNK_AXIS - origin_x + 1) as usize;
                    let z_base = (column.z * CHUNK_AXIS - origin_z + 1) as usize;
                    let row_low = (y_range.start.max(slab_y) - halo_y).max(0);
                    let row_high =
                        (y_range.end.min(slab_y + CHUNK_AXIS) - halo_y).min(HEIGHT as i32);
                    if row_low >= row_high {
                        continue;
                    }
                    let slab_rows = (u64::MAX >> (64 - (row_high - row_low))) << row_low;
                    let base_row = row_low as usize;
                    let mut row_lens = [0u16; 16];
                    // Candidate cells per row, in the (z, x) order picks keep:
                    // one pass over the chunk's columns instead of every cell
                    // of every row.
                    let mut rows = 0u64;
                    for z in 0..CHUNK_AXIS as u8 {
                        for x in 0..CHUNK_AXIS as u8 {
                            let volume_column =
                                (x_base + usize::from(x)) * SIDE + z_base + usize::from(z);
                            let mut bits =
                                (visible[volume_column] | slow[volume_column]) & slab_rows;
                            if bits == 0 {
                                continue;
                            }
                            rows |= bits;
                            let xz = (z << 4) | x;
                            while bits != 0 {
                                let row = bits.trailing_zeros() as usize;
                                bits &= bits - 1;
                                let local_row = row - base_row;
                                let len = row_lens[local_row] as usize;
                                flat_row_cells[local_row * 256 + len] = xz;
                                row_lens[local_row] = (len + 1) as u16;
                            }
                        }
                    }
                    while rows != 0 {
                        let row = rows.trailing_zeros() as usize;
                        rows &= rows - 1;
                        let y = halo_y + row as i32;
                        let local_row = row - base_row;
                        let len = row_lens[local_row] as usize;
                        let row_slice = &flat_row_cells[local_row * 256..local_row * 256 + len];
                        for &xz in row_slice {
                            let (x, z) = (i32::from(xz & 0x0f), i32::from(xz >> 4));
                            {
                                let volume_column =
                                    (x_base + x as usize) * SIDE + z_base + z as usize;
                                let bit = 1u64 << row;
                                let scratch = volume_column * HEIGHT + row;
                                let cell =
                                    [column.x * CHUNK_AXIS + x, y, column.z * CHUNK_AXIS + z];
                                let palette_index = if visible[volume_column] & bit != 0 {
                                    let p = primary[scratch];
                                    if total_fast_models != 0
                                        && primary_volume.models(volume_column) & bit != 0
                                    {
                                        mesher.add_model_instance(cell, p);
                                    }
                                    p
                                } else if slow[volume_column] & bit != 0 {
                                    let p = primary[scratch];
                                    let s = if has_secondary {
                                        secondary[scratch]
                                    } else {
                                        AIR
                                    };
                                    let mut pick = None;
                                    if p != AIR
                                        && mesher.add_block_in_volume(&primary_volume, cell, p)
                                    {
                                        pick = Some(p);
                                    }
                                    if let (Some(volume), true) = (&secondary_volume, s != AIR) {
                                        let visible = if p != AIR && prepared.occludes(p) {
                                            // Authored secondary models can extend beyond
                                            // the opaque primary's cell, just like primary models.
                                            mesher.add_model_instance(cell, s)
                                        } else {
                                            mesher.add_block_in_volume(volume, cell, s)
                                        };
                                        if visible && pick.is_none() {
                                            pick = Some(if p == AIR { s } else { p });
                                        }
                                    }
                                    let Some(palette_index) = pick else {
                                        continue;
                                    };
                                    palette_index
                                } else {
                                    continue;
                                };
                                pick_columns[pick_id].picks.push(StructurePickBlock {
                                    x: x as u32,
                                    y: (y - column.y_base) as u32,
                                    z: z as u32,
                                    palette_index,
                                });
                                match &mut bounds {
                                    Some(value) => {
                                        for axis in 0..3 {
                                            value[axis] = value[axis].min(cell[axis]);
                                            value[axis + 3] = value[axis + 3].max(cell[axis]);
                                        }
                                    }
                                    None => {
                                        bounds = Some([
                                            cell[0], cell[1], cell[2], cell[0], cell[1], cell[2],
                                        ])
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }
        VOLUME_SCRATCH.with(|scratch| {
            *scratch.borrow_mut() = VolumeScratch {
                primary,
                secondary,
                primary_cells,
                secondary_cells,
            }
        });
        let mesh = mesher
            .finish()
            .map_err(|_| WorldRegionError::GeometryOverflow {
                axis: "mesh",
                ty: "i16",
            })?;
        Ok(WorldRegionMesh {
            region_x,
            region_z,
            palette: palette.clone(),
            rects: mesh.rects,
            crosses: mesh.crosses,
            positions: mesh.positions,
            faces: mesh.faces,
            groups: mesh.groups,
            model_instances: mesh.model_instances,
            pick_columns,
            bounds,
            visibility,
        })
    }

    /// One part of this region: a section, the whole column range or a
    /// coarse level of detail.
    pub fn mesh_part(&self, part: WorldRegionPart) -> Result<WorldRegionMesh, WorldRegionError> {
        match part {
            WorldRegionPart::Whole => self.mesh_in_y(i32::MIN..i32::MAX),
            WorldRegionPart::Section(y) => self.mesh_section(y),
            WorldRegionPart::Lod(level) => self.mesh_lod(level),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::Dimension;
    use salp_bedrock_formats::{McStructureSize, StructureQuad};

    fn stone_column(x: i32, quad: Option<StructureQuad>, pick_x: u32) -> ChunkPreview {
        ChunkPreview {
            x,
            z: 0,
            dimension: Dimension::Overworld,
            y_base: 0,
            layer_count: 1,
            palette: vec![McStructureBlock {
                name: "minecraft:stone".into(),
                states: Default::default(),
                version: 0,
            }],
            quads: quad.into_iter().collect(),
            pick_blocks: vec![StructurePickBlock {
                x: pick_x,
                y: 0,
                z: 0,
                palette_index: 0,
            }],
            size: McStructureSize {
                x: 16,
                y: 16,
                z: 16,
            },
        }
    }

    #[test]
    fn unrenderable_region_coordinates_return_errors_instead_of_overflowing() {
        for (x, z) in [(i32::MAX, 0), (i32::MIN, 0), (0, i32::MAX), (0, i32::MIN)] {
            assert!(build_world_region_mesh(x, z, &[]).is_err());
        }
    }

    #[test]
    fn region_chunk_ranges_include_the_halo_and_check_block_limits() {
        assert_eq!(world_region_chunk_range(0).unwrap(), -1..=4);
        assert_eq!(world_region_chunk_range(-1).unwrap(), -5..=0);
        assert_eq!(world_region_chunk_range(1).unwrap(), 3..=8);
        for region in [-33_554_431, 33_554_430] {
            let range = world_region_chunk_range(region).unwrap();
            assert!(range.start().checked_mul(CHUNK_AXIS).is_some());
            assert!(range
                .end()
                .checked_mul(CHUNK_AXIS)
                .unwrap()
                .checked_add(CHUNK_LAST)
                .is_some());
            assert!(build_world_region_mesh(region, region, &[]).is_ok());
        }
        for region in [-33_554_432, 33_554_431, i32::MIN, i32::MAX] {
            assert!(world_region_chunk_range(region).is_err());
        }
    }

    #[test]
    fn occupancy_windows_handle_both_integer_extremes() {
        assert!(world_region_in_radius([0, 0], [0, 0], 0));
        assert!(world_region_in_radius([-16, 16], [0, 0], 16));
        assert!(!world_region_in_radius([-17, 0], [0, 0], 16));
        assert!(!world_region_in_radius([0, 17], [0, 0], 16));
        for edge in [i32::MIN, i32::MAX] {
            assert!(!world_region_in_radius([0, 0], [edge, edge], 16));
            assert!(world_region_in_radius([edge, edge], [edge, edge], 0));
        }
        assert!(!world_region_in_radius([i32::MIN, 0], [i32::MAX, 0], 16));
        assert!(!world_region_in_radius([i32::MAX, 0], [i32::MIN, 0], 16));
    }

    #[test]
    fn corner_columns_dirty_diagonal_regions() {
        let regions = world_regions_for_columns([(0, 0)]);
        assert_eq!(
            regions.into_iter().collect::<Vec<_>>(),
            vec![(-1, -1), (-1, 0), (0, -1), (0, 0)]
        );
        assert_eq!(world_regions_for_columns([(1, 2)]).len(), 1);
    }

    #[test]
    fn empty_region_is_valid() {
        let mesh = build_world_region_mesh(0, 0, &[]).unwrap();
        assert!(salp_bedrock_formats::voxel_mesh_vertices(mesh.buffers())
            .unwrap()
            .1
            .is_empty());
        assert!(mesh.pick_columns.is_empty());
    }

    #[test]
    fn one_column_emits_gpu_buffers() {
        let preview = stone_column(
            0,
            Some(StructureQuad {
                x: 0,
                y: 0,
                z: 0,
                width: 1,
                height: 1,
                palette_index: 0,
                direction: FaceDirection::Up,
            }),
            0,
        );
        let mesh = build_world_region_mesh(0, 0, &[&preview]).unwrap();
        let (positions, faces) = salp_bedrock_formats::voxel_mesh_vertices(mesh.buffers()).unwrap();
        assert_eq!(positions.len(), 12);
        assert_eq!(faces.len(), 4);
        assert_eq!(mesh.pick_columns[0].picks.len(), 1);
    }

    #[test]
    fn halo_column_culls_the_owned_region_border() {
        let owned = stone_column(
            3,
            Some(StructureQuad {
                x: CHUNK_LAST as u32,
                y: 0,
                z: 0,
                width: 1,
                height: 1,
                palette_index: 0,
                direction: FaceDirection::East,
            }),
            CHUNK_LAST as u32,
        );
        let halo = stone_column(4, None, 0);
        let mesh = build_world_region_mesh(0, 0, &[&owned, &halo]).unwrap();
        assert!(salp_bedrock_formats::voxel_mesh_vertices(mesh.buffers())
            .unwrap()
            .1
            .is_empty());
        assert_eq!(mesh.pick_columns.len(), 1);
        assert_eq!(mesh.pick_columns[0].x, 3);
    }

    fn east_border_column(x: i32, z: i32) -> ChunkPreview {
        let mut preview = stone_column(
            x,
            Some(StructureQuad {
                x: CHUNK_LAST as u32,
                y: 0,
                z: 0,
                width: 1,
                height: 1,
                palette_index: 0,
                direction: FaceDirection::East,
            }),
            CHUNK_LAST as u32,
        );
        preview.z = z;
        preview
    }

    #[test]
    fn negative_regions_cull_against_the_halo_in_dense_and_sparse_grids() {
        let owned = east_border_column(-1, -1);
        let mut halo = stone_column(0, None, 0);
        halo.z = -1;
        let mut far = stone_column(0, None, 0);
        far.y_base = 1_000_000;
        let dense = build_world_region_mesh(-1, -1, &[&owned, &halo]).unwrap();
        let sparse = build_world_region_mesh(-1, -1, &[&far, &owned, &halo]).unwrap();
        let open = build_world_region_mesh(-1, -1, &[&owned]).unwrap();
        let face_count = |mesh: &WorldRegionMesh| {
            salp_bedrock_formats::voxel_mesh_vertices(mesh.buffers())
                .unwrap()
                .1
                .len()
        };
        assert_eq!(face_count(&open), 4);
        for mesh in [&dense, &sparse] {
            assert_eq!(face_count(mesh), 0);
            assert_eq!(mesh.pick_columns.len(), 1);
            assert_eq!(mesh.pick_columns[0].x, -1);
        }
    }

    #[test]
    fn duplicate_previews_mesh_one_column() {
        let owned = east_border_column(3, 0);
        let single = build_world_region_mesh(0, 0, &[&owned]).unwrap();
        let mut renamed = owned.clone();
        renamed.palette[0].name = "minecraft:glass".into();
        let doubled = build_world_region_mesh(0, 0, &[&owned, &renamed, &owned]).unwrap();
        assert_eq!(doubled.palette, single.palette);
        assert_eq!(doubled.rects, single.rects);
        assert_eq!(doubled.faces, single.faces);
        assert_eq!(doubled.pick_columns.len(), 1);
    }

    #[test]
    fn invalid_pick_indices_error_for_owned_and_halo_columns() {
        for x in [0, 4] {
            let mut preview = stone_column(x, None, 0);
            preview.pick_blocks[0].palette_index = 1;
            assert_eq!(
                build_world_region_mesh(0, 0, &[&preview]).unwrap_err(),
                WorldRegionError::InvalidPaletteIndex { kind: "pick" }
            );
        }
    }
}

#[cfg(test)]
mod direct_tests {
    use super::*;
    use crate::{
        build_chunk_preview, decode_chunk_column, BlockLayer, ChunkKey, ChunkKeyTag, Dimension,
        RawChunkRecord, SubChunk,
    };
    use salp_bedrock_formats::{NbtCompound, NbtTag};

    fn record(
        x: i32,
        z: i32,
        y: i8,
        primary: Vec<u16>,
        secondary: Option<Vec<u16>>,
    ) -> RawChunkRecord {
        let names = [
            "minecraft:air",
            "minecraft:stone",
            "minecraft:glass",
            "minecraft:oak_fence",
            "example:authored",
            "minecraft:water",
        ];
        let palette = || {
            names
                .iter()
                .map(|name| {
                    NbtCompound::from_iter([
                        ("name".into(), NbtTag::String((*name).into())),
                        ("states".into(), NbtTag::Compound(NbtCompound::new())),
                        ("version".into(), NbtTag::Int(1)),
                    ])
                })
                .collect()
        };
        let mut layers = vec![BlockLayer {
            indices: primary,
            palette: palette(),
        }];
        if let Some(indices) = secondary {
            layers.push(BlockLayer {
                indices,
                palette: palette(),
            });
        }
        let key = ChunkKey::build(
            x,
            z,
            Dimension::Overworld,
            ChunkKeyTag::SubChunkPrefix,
            Some(y),
        )
        .unwrap();
        RawChunkRecord {
            key: ChunkKey::parse(&key).unwrap(),
            payload: SubChunk {
                version: 9,
                signed_y: Some(y),
                layers,
            }
            .encode()
            .unwrap(),
        }
    }

    fn assert_mesh(left: &WorldRegionMesh, right: &salp_bedrock_formats::VoxelMesh) {
        assert_eq!(left.rects, right.rects);
        assert_eq!(left.crosses, right.crosses);
        assert_eq!(left.positions, right.positions);
        assert_eq!(left.faces, right.faces);
        assert_eq!(left.groups, right.groups);
        let mut left_models: Vec<_> = left
            .model_instances
            .iter()
            .map(|m| (m.x, m.y, m.z, m.palette_index))
            .collect();
        let mut right_models: Vec<_> = right
            .model_instances
            .iter()
            .map(|m| (m.x, m.y, m.z, m.palette_index))
            .collect();
        left_models.sort_unstable();
        right_models.sort_unstable();
        assert_eq!(left_models, right_models);
    }

    #[test]
    fn direct_dense_halo_matches_coordinate_reference_with_gaps_water_and_pack_models() {
        let mut source = Vec::new();
        for x in [-5, -4] {
            let mut records = Vec::new();
            for y in [-1, 1] {
                let mut primary = vec![0; 4096];
                let mut secondary = vec![0; 4096];
                for vx in 0..16 {
                    for vz in 0..16 {
                        for vy in 0..16 {
                            let i = vx * 256 + vz * 16 + vy;
                            let noise = (vx * 13 + vz * 7 + vy * 3 + (x + 5) as usize * 11) % 17;
                            primary[i] = match noise {
                                0..=3 => 1,
                                4 => 2,
                                5 => 3,
                                6 => 4,
                                _ => 0,
                            };
                            if noise == 5 || noise == 8 {
                                secondary[i] = 5;
                            }
                        }
                    }
                }
                records.push(record(x, -1, y, primary, Some(secondary)));
            }
            source.push(decode_chunk_column(x, -1, Dimension::Overworld, &records).unwrap());
        }
        let columns: Vec<_> = source.iter().collect();
        let actual = build_world_region_mesh_from_columns(-1, -1, &columns).unwrap();
        let mut cells = HashMap::new();
        for column in &columns {
            for (offset, slab) in column.slabs.iter().enumerate() {
                let Some(slab) = slab else { continue };
                for x in 0..16 {
                    for y in 0..16 {
                        for z in 0..16 {
                            let map = |layer: &Option<crate::DecodedBlockLayer>| {
                                layer
                                    .as_ref()
                                    .map(|layer| column.block(layer.palette_at(x, y, z)))
                                    .filter(|block| !block.is_air())
                                    .map(|block| {
                                        actual
                                            .palette
                                            .iter()
                                            .position(|candidate| *candidate == block)
                                            .unwrap() as u32
                                    })
                            };
                            cells.insert(
                                (
                                    column.x * 16 + x as i32,
                                    column.y_base + offset as i32 * 16 + y as i32,
                                    column.z * 16 + z as i32,
                                ),
                                (map(&slab.primary), map(&slab.secondary)),
                            );
                        }
                    }
                }
            }
        }
        let primary = |x, y, z| cells.get(&(x, y, z)).and_then(|&(p, s)| p.or(s));
        let mut mesher = VoxelMesher::new(&actual.palette, [-64, 0, -64]);
        let occludes: Vec<_> = (0..actual.palette.len())
            .map(|i| mesher.shape(i as u32).occludes())
            .collect();
        let secondary = |x, y, z| {
            cells.get(&(x, y, z)).and_then(|&(p, s)| {
                if p.is_some_and(|p| occludes[p as usize]) {
                    p
                } else {
                    s.or(p)
                }
            })
        };
        for slab_y in [-16, 16] {
            for y in slab_y..slab_y + 16 {
                for z in -16..0 {
                    for x in -64..-48 {
                        if let Some(&(p, s)) = cells.get(&(x, y, z)) {
                            if let Some(p) = p {
                                mesher.add_block(&primary, [x, y, z], p);
                            }
                            if let Some(s) = s.filter(|_| p.is_none_or(|p| !occludes[p as usize])) {
                                mesher.add_block(&secondary, [x, y, z], s);
                            }
                        }
                    }
                }
            }
        }
        assert_mesh(&actual, &mesher.finish().unwrap());
        assert_eq!(source[0].slabs.len(), 3);
        assert!(source[0].slabs[1].is_none());
        assert!(!actual.model_instances.is_empty());
        assert!(actual.pick_columns.iter().all(|column| column.x == -4));
        assert!(actual.pick_columns[0]
            .picks
            .iter()
            .all(|pick| pick.y < 16 || pick.y >= 32));
    }

    #[test]
    fn direct_surface_matches_legacy_geometry_and_ignores_other_batch_regions() {
        let mut indices = vec![0; 4096];
        for x in 0..16 {
            for z in 0..16 {
                indices[x * 256 + z * 16] = 1;
            }
        }
        let raw = vec![record(0, 0, 0, indices, None)];
        let decoded = decode_chunk_column(0, 0, Dimension::Overworld, &raw).unwrap();
        let legacy = build_chunk_preview(0, 0, Dimension::Overworld, &raw).unwrap();
        let old = build_world_region_mesh(0, 0, &[&legacy]).unwrap();
        let actual = build_world_region_mesh_from_columns(0, 0, &[&decoded]).unwrap();
        assert_eq!(actual.rects, old.rects);
        assert_eq!(actual.crosses, old.crosses);
        assert_eq!(actual.positions, old.positions);
        assert_eq!(actual.faces, old.faces);
        let far = decode_chunk_column(
            i32::MAX,
            i32::MAX,
            Dimension::Overworld,
            &[record(i32::MAX, i32::MAX, 0, vec![4; 4096], None)],
        )
        .unwrap();
        let batched = build_world_region_mesh_from_columns(0, 0, &[&far, &decoded]).unwrap();
        assert_eq!(actual.palette, batched.palette);
        assert_eq!(actual.rects, batched.rects);
        assert_eq!(actual.crosses, batched.crosses);
        assert_eq!(actual.positions, batched.positions);
        assert_eq!(actual.model_instances, batched.model_instances);
    }

    #[test]
    fn hidden_authored_models_and_secondary_surfaces_keep_primary_picks() {
        let mut primary = vec![1; 4096];
        primary[8 * 256 + 8 * 16 + 8] = 4;
        let column = decode_chunk_column(
            0,
            0,
            Dimension::Overworld,
            &[record(0, 0, 0, primary, None)],
        )
        .unwrap();
        let mesh = build_world_region_mesh_from_columns(0, 0, &[&column]).unwrap();
        assert!(mesh
            .model_instances
            .iter()
            .any(|instance| [instance.x, instance.y, instance.z] == [8, 8, 8]));
        let mut secondary = vec![0; 4096];
        secondary[8 * 256 + 8 * 16 + 8] = 5;
        let column = decode_chunk_column(
            0,
            0,
            Dimension::Overworld,
            &[record(0, 0, 0, vec![2; 4096], Some(secondary))],
        )
        .unwrap();
        let mesh = build_world_region_mesh_from_columns(0, 0, &[&column]).unwrap();
        let pick = mesh.pick_columns[0]
            .picks
            .iter()
            .find(|pick| [pick.x, pick.y, pick.z] == [8, 8, 8])
            .expect("secondary fluid surface keeps the primary interaction target");
        assert_eq!(
            mesh.palette[pick.palette_index as usize].name,
            "minecraft:glass"
        );
    }

    #[test]
    fn section_mesh_reads_vertical_halo_and_deletes_empty_sections() {
        let raw = vec![
            record(0, 0, 1, vec![1; 4096], None),
            record(0, 0, 2, vec![1; 4096], None),
        ];
        let column = decode_chunk_column(0, 0, Dimension::Overworld, &raw).unwrap();
        let mesh = build_world_region_section_from_columns(0, 0, 0, &[&column]).unwrap();
        assert!(!mesh
            .groups
            .iter()
            .any(|group| group.direction == FaceDirection::Up));
        let (positions, _) = salp_bedrock_formats::voxel_mesh_vertices(mesh.buffers()).unwrap();
        assert!(positions
            .as_chunks::<3>()
            .0
            .iter()
            .all(|position| position[1] <= 32 * 16));
        let empty = build_world_region_section_from_columns(0, -1, 0, &[&column]).unwrap();
        assert!(salp_bedrock_formats::voxel_mesh_vertices(empty.buffers())
            .unwrap()
            .1
            .is_empty());
        assert!(empty.model_instances.is_empty());
        assert_eq!(
            world_region_sections_from_columns(0, 0, &[&column]),
            std::collections::BTreeSet::from([0, 1])
        );
    }

    #[test]
    fn a_region_refuses_two_columns_at_the_same_place() {
        let [low, high] = [0, 1].map(|y| solid_region(&[y], || vec![1; 4096]).remove(0));
        assert_eq!(
            WorldRegionSource::new(0, 0, &[&low, &high]).err(),
            Some(WorldRegionError::DuplicateColumn { x: 0, z: 0 })
        );
        assert!(WorldRegionSource::new(0, 0, &[&low]).is_ok());
    }

    /// Solid stone across a full 4×4 region of columns at sub-chunks `ys`.
    fn solid_region(ys: &[i8], indices: impl Fn() -> Vec<u16>) -> Vec<crate::DecodedChunkColumn> {
        (0..WORLD_RENDER_REGION_AXIS)
            .flat_map(|x| (0..WORLD_RENDER_REGION_AXIS).map(move |z| (x, z)))
            .map(|(x, z)| {
                decode_chunk_column(
                    x,
                    z,
                    Dimension::Overworld,
                    &ys.iter()
                        .map(|&y| record(x, z, y, indices(), None))
                        .collect::<Vec<_>>(),
                )
                .unwrap()
            })
            .collect()
    }

    #[test]
    fn solid_sections_hide_every_face_and_empty_ones_connect_them() {
        use crate::section_visibility::{face_pair_bit, ALL_FACES_CONNECTED};
        // Sub-chunks 0 and 1 fill section 0 completely.
        let columns = solid_region(&[0, 1], || vec![1; 4096]);
        let refs: Vec<_> = columns.iter().collect();
        let source = WorldRegionSource::new(0, 0, &refs).unwrap();
        assert_eq!(source.mesh_section(0).unwrap().visibility, 0);
        assert_eq!(
            source.mesh_section(3).unwrap().visibility,
            ALL_FACES_CONNECTED
        );
        assert_eq!(
            source.mesh_part(WorldRegionPart::Whole).unwrap().visibility,
            ALL_FACES_CONNECTED
        );
        // A one-block floor in the lower sub-chunk splits top from bottom.
        let mut floor = vec![0u16; 4096];
        for x in 0..16 {
            for z in 0..16 {
                floor[x * 256 + z * 16 + 4] = 1;
            }
        }
        let columns = solid_region(&[0], || floor.clone());
        let refs: Vec<_> = columns.iter().collect();
        let mask = WorldRegionSource::new(0, 0, &refs)
            .unwrap()
            .mesh_section(0)
            .unwrap()
            .visibility;
        assert_eq!(mask & (1 << face_pair_bit(2, 3)), 0);
        assert_ne!(mask & (1 << face_pair_bit(0, 1)), 0);
    }

    #[test]
    fn coarse_levels_keep_the_surface_with_fewer_quads() {
        // A stone floor four blocks thick, with a glass top layer, and a
        // one-block plant layer that coarse levels drop.
        let mut layer = vec![0u16; 4096];
        for x in 0..16 {
            for z in 0..16 {
                for y in 0..4 {
                    layer[x * 256 + z * 16 + y] = 1;
                }
                layer[x * 256 + z * 16 + 4] = 3;
                if (x + z) % 3 == 0 {
                    layer[x * 256 + z * 16 + 3] = 2;
                }
            }
        }
        let columns = solid_region(&[0], || layer.clone());
        let refs: Vec<_> = columns.iter().collect();
        let source = WorldRegionSource::new(0, 0, &refs).unwrap();
        let full = source.mesh_part(WorldRegionPart::Whole).unwrap();
        for level in 1..=crate::MAX_WORLD_LOD {
            let coarse = source.mesh_part(WorldRegionPart::Lod(level)).unwrap();
            assert!(coarse.crosses.is_empty() && coarse.model_instances.is_empty());
            assert!(coarse.pick_columns.is_empty());
            assert!(!coarse.rects.is_empty(), "level {level} keeps the floor");
            assert!(coarse.rects.len() <= full.rects.len());
            let (positions, _) =
                salp_bedrock_formats::voxel_mesh_vertices(coarse.buffers()).unwrap();
            let scale = 16i16 << level;
            for position in positions.as_chunks::<3>().0 {
                assert!((0..=64 * 16).contains(&position[0]));
                assert!((0..=64 * 16).contains(&position[2]));
                assert_eq!(position[0] % scale, 0, "x on the level {level} grid");
                assert_eq!(position[2] % scale, 0, "z on the level {level} grid");
            }
            let top = coarse
                .groups
                .iter()
                .find(|group| group.direction == FaceDirection::Up)
                .expect("an up face");
            let name = &coarse.palette[top.palette_index as usize].name;
            assert!(name == "minecraft:stone" || name == "minecraft:glass");
        }
        assert!(source.mesh_part(WorldRegionPart::Lod(0)).is_err());
        assert!(source
            .mesh_part(WorldRegionPart::Lod(crate::MAX_WORLD_LOD + 1))
            .is_err());
    }

    #[test]
    fn coarse_water_keeps_the_sea_floor_and_shows_no_border_walls() {
        // Stone up to row 6, water above it to row 16, in every column.
        let mut layer = vec![0u16; 4096];
        for x in 0..16 {
            for z in 0..16 {
                for y in 0..16 {
                    layer[x * 256 + z * 16 + y] = if y < 6 { 1 } else { 5 };
                }
            }
        }
        let columns = solid_region(&[0], || layer.clone());
        let refs: Vec<_> = columns.iter().collect();
        let source = WorldRegionSource::new(0, 0, &refs).unwrap();
        for level in 1..=crate::MAX_WORLD_LOD {
            let coarse = source.mesh_part(WorldRegionPart::Lod(level)).unwrap();
            let named = |direction: FaceDirection, name: &str| {
                coarse.groups.iter().any(|group| {
                    group.direction == direction
                        && coarse.palette[group.palette_index as usize].name == name
                })
            };
            assert!(named(FaceDirection::Up, "minecraft:water"), "level {level}");
            if level <= 2 {
                // Cells up to four blocks tall resolve the floor at row 6.
                assert!(named(FaceDirection::Up, "minecraft:stone"), "level {level}");
            }
            for direction in [
                FaceDirection::West,
                FaceDirection::East,
                FaceDirection::North,
                FaceDirection::South,
            ] {
                assert!(
                    !named(direction, "minecraft:water"),
                    "no water walls at level {level}"
                );
            }
        }
    }

    #[test]
    fn coarse_ocean_surface_aligns_with_sea_level_across_every_lod() {
        // Stone floor below y = 48, water from y = 48..=62 (surface at y = 63).
        let stone = vec![1u16; 4096];
        let mut top_slab = vec![0u16; 4096];
        for x in 0..16 {
            for z in 0..16 {
                for y in 0..15 {
                    top_slab[x * 256 + z * 16 + y] = 5;
                }
            }
        }
        let columns: Vec<_> = (0..WORLD_RENDER_REGION_AXIS)
            .flat_map(|x| (0..WORLD_RENDER_REGION_AXIS).map(move |z| (x, z)))
            .map(|(x, z)| {
                decode_chunk_column(
                    x,
                    z,
                    Dimension::Overworld,
                    &[
                        record(x, z, 0, stone.clone(), None),
                        record(x, z, 1, stone.clone(), None),
                        record(x, z, 2, stone.clone(), None),
                        record(x, z, 3, top_slab.clone(), None),
                    ],
                )
                .unwrap()
            })
            .collect();
        let refs: Vec<_> = columns.iter().collect();
        let source = WorldRegionSource::new(0, 0, &refs).unwrap();
        let check_water_top = |mesh: &WorldRegionMesh, label: &str| {
            let mut found = false;
            for group in &mesh.groups {
                if group.direction != FaceDirection::Up
                    || mesh.palette[group.palette_index as usize].name != "minecraft:water"
                {
                    continue;
                }
                let start = group.first_vertex as usize / 4;
                let count = group.vertex_count as usize / 4;
                for rect in &mesh.rects[start..start + count] {
                    assert_eq!(rect.origin[0], 63 * 16, "{label} water surface at y=63");
                    found = true;
                }
            }
            assert!(found, "{label} should emit water top faces");
        };
        check_water_top(&source.mesh_part(WorldRegionPart::Whole).unwrap(), "LOD 0");
        for level in 1..=crate::MAX_WORLD_LOD {
            let coarse = source.mesh_part(WorldRegionPart::Lod(level)).unwrap();
            check_water_top(&coarse, &format!("LOD {level}"));
        }
    }

    #[test]
    fn coarse_ocean_keeps_waterlogged_secondary_water_without_surface_holes() {
        // Primary layer holds waterlogged fences (non-cube, ignored by LOD) up
        // to y = 62; secondary layer holds water.
        let mut primary = vec![0u16; 4096];
        let mut secondary = vec![0u16; 4096];
        for x in 0..16 {
            for z in 0..16 {
                for y in 0..15 {
                    primary[x * 256 + z * 16 + y] = 3;
                    secondary[x * 256 + z * 16 + y] = 5;
                }
            }
        }
        let columns: Vec<_> = (0..WORLD_RENDER_REGION_AXIS)
            .flat_map(|x| (0..WORLD_RENDER_REGION_AXIS).map(move |z| (x, z)))
            .map(|(x, z)| {
                decode_chunk_column(
                    x,
                    z,
                    Dimension::Overworld,
                    &[record(x, z, 3, primary.clone(), Some(secondary.clone()))],
                )
                .unwrap()
            })
            .collect();
        let refs: Vec<_> = columns.iter().collect();
        let source = WorldRegionSource::new(0, 0, &refs).unwrap();
        let coarse = source.mesh_part(WorldRegionPart::Lod(1)).unwrap();
        let mut water_area = 0u64;
        for group in &coarse.groups {
            if coarse.palette[group.palette_index as usize].name != "minecraft:water" {
                continue;
            }
            assert!(
                !matches!(
                    group.direction,
                    FaceDirection::West
                        | FaceDirection::East
                        | FaceDirection::North
                        | FaceDirection::South
                ),
                "solid waterlogged sea should not punch side-wall holes"
            );
            if group.direction != FaceDirection::Up {
                continue;
            }
            let start = group.first_vertex as usize / 4;
            let count = group.vertex_count as usize / 4;
            for rect in &coarse.rects[start..start + count] {
                assert_eq!(rect.origin[0], 63 * 16);
                water_area += u64::from(rect.span[0]) * u64::from(rect.span[1]);
            }
        }
        assert_eq!(water_area, 64 * 16 * 64 * 16);
    }

    #[test]
    fn coarse_lod_1_closes_sparse_solid_border_step() {
        // Flat stone up to y = 64 plus a single stone block at (0, 65, 0) on
        // the west border, below the normal LOD 1 threshold of 2 blocks.
        let stone = vec![1u16; 4096];
        let mut border_step = vec![0u16; 4096];
        for x in 0..16 {
            for z in 0..16 {
                border_step[x * 256 + z * 16] = 1;
            }
        }
        let mut corner_step = border_step.clone();
        corner_step[1] = 1; // (x=0, y=65, z=0) in sub-chunk y=4 (y_base=64)
        let columns: Vec<_> = (0..WORLD_RENDER_REGION_AXIS)
            .flat_map(|x| (0..WORLD_RENDER_REGION_AXIS).map(move |z| (x, z)))
            .map(|(x, z)| {
                let top = if x == 0 && z == 0 {
                    corner_step.clone()
                } else {
                    border_step.clone()
                };
                decode_chunk_column(
                    x,
                    z,
                    Dimension::Overworld,
                    &[
                        record(x, z, 3, stone.clone(), None),
                        record(x, z, 4, top, None),
                    ],
                )
                .unwrap()
            })
            .collect();
        let refs: Vec<_> = columns.iter().collect();
        let source = WorldRegionSource::new(0, 0, &refs).unwrap();
        let coarse = source.mesh_part(WorldRegionPart::Lod(1)).unwrap();
        let max_y = coarse
            .groups
            .iter()
            .filter(|group| group.direction == FaceDirection::Up)
            .flat_map(|group| {
                let start = group.first_vertex as usize / 4;
                let count = group.vertex_count as usize / 4;
                coarse.rects[start..start + count]
                    .iter()
                    .map(|rect| rect.origin[0])
            })
            .max()
            .expect("stone top face");
        // Border cell [65, 67) stays solid instead of dropping to air and
        // leaving a crack against a neighboring LOD 0 region.
        assert_eq!(max_y, 67 * 16);
    }

    #[test]
    fn coarse_levels_fill_caves_the_sky_cannot_reach() {
        let solid = vec![1u16; 4096];
        let mut hollow = solid.clone();
        for x in 4..12 {
            for z in 4..12 {
                for y in 4..12 {
                    hollow[x * 256 + z * 16 + y] = 0;
                }
            }
        }
        let quads = |layer: &Vec<u16>| {
            let columns = solid_region(&[0], || layer.clone());
            let refs: Vec<_> = columns.iter().collect();
            let source = WorldRegionSource::new(0, 0, &refs).unwrap();
            let mesh = source.mesh_part(WorldRegionPart::Lod(1)).unwrap();
            mesh.rects.len()
        };
        assert_eq!(quads(&hollow), quads(&solid));
    }

    #[test]
    fn coarse_level_of_an_empty_region_is_empty() {
        let source = WorldRegionSource::new(0, 0, &[]).unwrap();
        let mesh = source.mesh_part(WorldRegionPart::Lod(2)).unwrap();
        assert!(mesh.groups.is_empty() && mesh.rects.is_empty());
    }

    #[test]
    fn precise_edit_footprint_handles_negative_edges_and_integer_limits() {
        assert_eq!(
            world_sections_for_cells([[12, 12, 12]]),
            std::collections::BTreeSet::from([(0, 0, 0)])
        );
        let edges = world_sections_for_cells([[0, 0, 0]]);
        assert_eq!(edges.len(), 8);
        assert!(edges.contains(&(-1, -1, -1)));
        assert_eq!(
            world_sections_for_cells([[-2, -2, -2]]),
            std::collections::BTreeSet::from([(-1, -1, -1)])
        );
        assert!(!world_sections_for_cells([
            [i32::MIN, i32::MIN, i32::MIN],
            [i32::MAX, i32::MAX, i32::MAX]
        ])
        .is_empty());
    }
}
