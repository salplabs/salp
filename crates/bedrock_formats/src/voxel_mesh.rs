//! Shared GPU mesher for structure and world previews.
//!
//! Cube faces are greedily merged only where their ambient occlusion is
//! constant along the merge axis, so merged quads interpolate the same
//! lighting a per-voxel mesh would. Non-cube blocks (plants, slabs, stairs,
//! fences, …) emit their own box or cross geometry and never hide neighbors.
//!
//! Vertex positions and texture coordinates are expressed in sixteenths of a
//! block so partial shapes fit the compact integer attributes. Hosts scale
//! meshes by `1 / 16` and divide texture coordinates by 16 before applying
//! `fract` to repeat block textures across merged quads.

use std::borrow::Cow;
use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};
use thiserror::Error;

use crate::binary::VoxelMeshBuffers;
use crate::block_shape::{
    block_shape, connects_to, palette_model_candidates, BlockShape, ShapeBox,
};
use crate::{FaceDirection, McStructureBlock};

/// Sub-block resolution of positions and texture coordinates.
pub const MESH_UNIT: i32 = 16;

#[derive(Debug, Error, Clone, Copy, PartialEq, Eq)]
pub enum VoxelMeshError {
    #[error("voxel mesh {what} exceeds the packed vertex range")]
    Overflow { what: &'static str },
    #[error("voxel mesh groups do not match their quad storage")]
    Storage,
}

/// One material range in a [`VoxelMesh`]. Ranges are ordered by material
/// class so opaque and blended geometry form two contiguous draw groups.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VoxelMeshGroup {
    pub palette_index: u32,
    /// Texture face. Crossed plants use the side (`north`) texture.
    pub direction: FaceDirection,
    pub material_class: u8,
    /// Untextured fallback RGB (`0xRRGGBB`).
    pub color: u32,
    /// First vertex of the rendered stream; a multiple of four because every
    /// quad owns four.
    pub first_vertex: u32,
    pub vertex_count: u32,
    /// Where the group's quads are stored.
    #[serde(default)]
    pub storage: QuadStorage,
}

/// The [`VoxelMesh`] array holding a group's quads, in group order.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum QuadStorage {
    /// Four vertices per quad in `positions` and `faces`.
    #[default]
    Vertices,
    /// One [`QuadRect`] per quad in `rects`.
    Rects,
    /// One crossed plant (four quads) per cell in `crosses`.
    Crosses,
}

/// A block whose model can replace its palette's fallback geometry.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VoxelModelInstance {
    /// Whole-block coordinates relative to the mesh origin.
    pub x: i32,
    pub y: i32,
    pub z: i32,
    pub palette_index: u32,
}

/// Directly uploadable quads: four vertices each, triangulated `0-1-2, 0-2-3`
/// so every mesh shares one index pattern. Normals, UVs and fallback colors
/// are derived; [`expand_voxel_mesh`] is the reference decoder.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VoxelMesh {
    /// Quads of [`QuadStorage::Rects`] groups, in group order.
    #[serde(default)]
    pub rects: Vec<QuadRect>,
    /// Minimum corners (block sixteenths) of the crossed plants of
    /// [`QuadStorage::Crosses`] groups, in group order.
    #[serde(default)]
    pub crosses: Vec<[i16; 3]>,
    /// Vertices of the other groups, in group order: XYZ in block sixteenths
    /// relative to the mesh origin.
    pub positions: Vec<i16>,
    /// One [`pack_vertex_face`] byte per vertex of `positions`.
    pub faces: Vec<u8>,
    pub groups: Vec<VoxelMeshGroup>,
    #[serde(default)]
    pub model_instances: Vec<VoxelModelInstance>,
}

impl VoxelMesh {
    /// Indices drawn with the shared `0-1-2, 0-2-3` quad pattern.
    pub fn index_count(&self) -> usize {
        (self.rects.len() * 4 + self.crosses.len() * 16 + self.faces.len()) / 4 * 6
    }

    pub fn is_empty(&self) -> bool {
        self.rects.is_empty()
            && self.crosses.is_empty()
            && self.positions.is_empty()
            && self.model_instances.is_empty()
    }

    pub fn estimated_bytes(&self) -> usize {
        self.rects.capacity() * std::mem::size_of::<QuadRect>()
            + self.crosses.capacity() * 6
            + self.positions.capacity() * 2
            + self.faces.capacity()
            + self.groups.capacity() * std::mem::size_of::<VoxelMeshGroup>()
            + self.model_instances.capacity() * std::mem::size_of::<VoxelModelInstance>()
    }

    /// The rendered vertex stream: [`voxel_mesh_vertices`].
    pub fn vertices(&self) -> Result<(Vec<i16>, Vec<u8>), VoxelMeshError> {
        voxel_mesh_vertices(self.into())
    }
}

/// An axis-aligned cube or box face stored as its rectangle (11 bytes instead
/// of four vertices). Along the group's [`plane_axes`], `origin` is the
/// `[plane, u, v]` of the minimum corner and `span` the `u`/`v` extents, all
/// in block sixteenths. `light` holds the corner lights of
/// `A(u0, v0) | B(u1, v0) << 2 | C(u1, v1) << 4 | D(u0, v1) << 6`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct QuadRect {
    pub origin: [i16; 3],
    pub span: [u16; 2],
    pub light: u8,
}

impl QuadRect {
    fn corners(self, direction: FaceDirection) -> MeshQuad {
        let (normal_axis, u_axis, v_axis) = plane_axes(direction);
        let [plane, u0, v0] = self.origin.map(i32::from);
        let (u1, v1) = (u0 + i32::from(self.span[0]), v0 + i32::from(self.span[1]));
        let mut corners = [[0; 3]; 4];
        for (index, (u, v)) in [(u0, v0), (u1, v0), (u1, v1), (u0, v1)]
            .into_iter()
            .enumerate()
        {
            corners[index][normal_axis] = plane;
            corners[index][u_axis] = u;
            corners[index][v_axis] = v;
        }
        oriented(direction, corners, unpack_light(self.light))
    }

    /// Append the four vertices this rectangle renders as, with the mesher's
    /// winding and diagonal split; `false` if a corner leaves the `i16` range.
    pub fn push_vertices(
        self,
        direction: FaceDirection,
        positions: &mut Vec<i16>,
        faces: &mut Vec<u8>,
    ) -> bool {
        let Some(quad) = PackedQuad::new(direction, &self.corners(direction)) else {
            return false;
        };
        positions.extend_from_slice(&quad.positions);
        faces.extend_from_slice(&quad.faces);
        true
    }
}

/// The four quads of a crossed plant whose block's minimum corner is `base`
/// (sixteenths): two diagonal planes, each wound both ways so it shows from
/// both sides.
fn cross_quads(base: [i32; 3]) -> [MeshQuad; 4] {
    let plane = |from: [i32; 2], to: [i32; 2]| {
        let a = [base[0] + from[0], base[1], base[2] + from[1]];
        let b = [base[0] + to[0], base[1], base[2] + to[1]];
        [
            a,
            b,
            [b[0], b[1] + MESH_UNIT, b[2]],
            [a[0], a[1] + MESH_UNIT, a[2]],
        ]
    };
    let quad = |corners| MeshQuad {
        corners,
        light: [3; 4],
        normal: FaceDirection::Up,
    };
    let [first, second] = [plane([0, 0], [16, 16]), plane([0, 16], [16, 0])];
    [
        quad(first),
        quad([first[1], first[0], first[3], first[2]]),
        quad(second),
        quad([second[1], second[0], second[3], second[2]]),
    ]
}

/// Crossed plants use the side (`north`) texture.
const CROSS_TEXTURE: FaceDirection = FaceDirection::North;

/// Append the vertices of the crossed plant at `base`; `false` if a corner
/// leaves the `i16` range.
fn push_cross_vertices(base: [i16; 3], positions: &mut Vec<i16>, faces: &mut Vec<u8>) -> bool {
    for quad in cross_quads(base.map(i32::from)) {
        let Some(packed) = PackedQuad::new(CROSS_TEXTURE, &quad) else {
            return false;
        };
        positions.extend_from_slice(&packed.positions);
        faces.extend_from_slice(&packed.faces);
    }
    true
}

/// Reference decoder for [`VoxelMesh`] storage, mirrored by renderers: the
/// vertices of every group in order, rectangles and crosses expanded in place.
pub fn voxel_mesh_vertices(
    mesh: VoxelMeshBuffers<'_>,
) -> Result<(Vec<i16>, Vec<u8>), VoxelMeshError> {
    let vertices = mesh.rects.len() * 4 + mesh.crosses.len() * 16 + mesh.faces.len();
    let (mut positions, mut faces) = (
        Vec::with_capacity(vertices * 3),
        Vec::with_capacity(vertices),
    );
    let overflow = VoxelMeshError::Overflow { what: "position" };
    let storage = VoxelMeshError::Storage;
    let (mut rect, mut cross, mut vertex) = (0, 0, 0);
    for group in mesh.groups {
        let count = group.vertex_count as usize;
        if !count.is_multiple_of(4) {
            return Err(storage);
        }
        match group.storage {
            QuadStorage::Rects => {
                let rects = mesh.rects.get(rect..rect + count / 4).ok_or(storage)?;
                for rect in rects {
                    if !rect.push_vertices(group.direction, &mut positions, &mut faces) {
                        return Err(overflow);
                    }
                }
                rect += count / 4;
            }
            QuadStorage::Crosses => {
                if !count.is_multiple_of(16) {
                    return Err(storage);
                }
                let crosses = mesh.crosses.get(cross..cross + count / 16).ok_or(storage)?;
                for &base in crosses {
                    if !push_cross_vertices(base, &mut positions, &mut faces) {
                        return Err(overflow);
                    }
                }
                cross += count / 16;
            }
            QuadStorage::Vertices => {
                let stored = mesh.positions.get(vertex * 3..(vertex + count) * 3);
                let stored_faces = mesh.faces.get(vertex..vertex + count);
                let (Some(stored), Some(stored_faces)) = (stored, stored_faces) else {
                    return Err(storage);
                };
                positions.extend_from_slice(stored);
                faces.extend_from_slice(stored_faces);
                vertex += count;
            }
        }
    }
    if rect != mesh.rects.len() || cross != mesh.crosses.len() || vertex != mesh.faces.len() {
        return Err(storage);
    }
    Ok((positions, faces))
}

/// Pack a vertex's texture face (bits 0–2), normal face (bits 3–5) and
/// ambient light `0..=3` (bits 6–7, 3 = unoccluded).
pub const fn pack_vertex_face(texture: FaceDirection, normal: FaceDirection, light: u8) -> u8 {
    texture as u8 | (normal as u8) << 3 | light << 6
}

/// Per-vertex attributes of a [`VoxelMesh`] as a renderer reconstructs them.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct ExpandedVoxelMesh {
    pub positions: Vec<i16>,
    /// Unit normals scaled by 127.
    pub normals: Vec<i8>,
    /// Texture coordinates in block sixteenths; textures repeat every 16.
    pub uvs: Vec<i32>,
    /// Fallback RGB and ambient light (255 = unoccluded).
    pub colors: Vec<u8>,
    pub indices: Vec<u32>,
}

/// Reference decoder for the compact quad format, mirrored by renderers.
pub fn expand_voxel_mesh(
    positions: &[i16],
    faces: &[u8],
    groups: &[VoxelMeshGroup],
) -> ExpandedVoxelMesh {
    let vertex_count = faces.len();
    let mut mesh = ExpandedVoxelMesh {
        positions: positions.to_vec(),
        normals: Vec::with_capacity(vertex_count * 3),
        uvs: Vec::with_capacity(vertex_count * 2),
        colors: vec![0; vertex_count * 4],
        indices: Vec::with_capacity(vertex_count / 4 * 6),
    };
    for (vertex, &face) in faces.iter().enumerate() {
        let position = [0, 1, 2].map(|axis| i32::from(positions[vertex * 3 + axis]));
        mesh.uvs
            .extend(project_uv(DIRECTIONS[usize::from(face & 7)], position));
        let normal = direction_offset(DIRECTIONS[usize::from((face >> 3) & 7)]);
        mesh.normals.extend(normal.map(|value| (value * 127) as i8));
        mesh.colors[vertex * 4 + 3] = (face >> 6) * 85;
    }
    for group in groups {
        let range = group.first_vertex as usize..(group.first_vertex + group.vertex_count) as usize;
        for vertex in range {
            mesh.colors[vertex * 4..vertex * 4 + 3]
                .copy_from_slice(&group.color.to_be_bytes()[1..]);
        }
    }
    for quad in 0..(vertex_count / 4) as u32 {
        let base = quad * 4;
        mesh.indices
            .extend([base, base + 1, base + 2, base, base + 2, base + 3]);
    }
    mesh
}

/// Palette lookup used for culling, ambient occlusion and connections.
pub trait VoxelLookup {
    /// Mesher palette index at a cell, or `None` for air and unknown cells.
    fn palette_at(&self, x: i32, y: i32, z: i32) -> Option<u32>;

    /// Fast path for occlusion queries when the lookup packs occlusion into its
    /// cell entry. Returning `None` falls back to [`Self::palette_at`] plus the
    /// prepared palette.
    #[inline]
    fn occludes_at(&self, _x: i32, _y: i32, _z: i32) -> Option<bool> {
        None
    }
}

impl<F: Fn(i32, i32, i32) -> Option<u32>> VoxelLookup for F {
    fn palette_at(&self, x: i32, y: i32, z: i32) -> Option<u32> {
        self(x, y, z)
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

fn direction_offset(direction: FaceDirection) -> [i32; 3] {
    match direction {
        FaceDirection::West => [-1, 0, 0],
        FaceDirection::East => [1, 0, 0],
        FaceDirection::Down => [0, -1, 0],
        FaceDirection::Up => [0, 1, 0],
        FaceDirection::North => [0, 0, -1],
        FaceDirection::South => [0, 0, 1],
    }
}

/// `(normal axis, u axis, v axis)` for a face plane.
fn plane_axes(direction: FaceDirection) -> (usize, usize, usize) {
    match direction {
        FaceDirection::West | FaceDirection::East => (0, 1, 2),
        FaceDirection::Down | FaceDirection::Up => (1, 0, 2),
        FaceDirection::North | FaceDirection::South => (2, 0, 1),
    }
}

fn is_positive(direction: FaceDirection) -> bool {
    matches!(
        direction,
        FaceDirection::East | FaceDirection::Up | FaceDirection::South
    )
}

/// Texture-space projection of a position for one face direction. The
/// texture's right edge follows the viewer's right and V follows +Y on sides.
fn project_uv(direction: FaceDirection, p: [i32; 3]) -> [i32; 2] {
    match direction {
        FaceDirection::West => [p[2], p[1]],
        FaceDirection::East => [-p[2], p[1]],
        FaceDirection::North => [-p[0], p[1]],
        FaceDirection::South => [p[0], p[1]],
        FaceDirection::Up => [p[0], -p[2]],
        FaceDirection::Down => [p[0], p[2]],
    }
}

/// Stable untextured fallback color shared with the browser renderer.
pub fn fallback_color(name: &str) -> u32 {
    let mut hash = 2_166_136_261u32;
    for byte in name.bytes() {
        hash = (hash ^ u32::from(byte)).wrapping_mul(16_777_619);
    }
    (hash & 0x00ff_ffff) | 0x0040_4040
}

#[derive(Debug, Clone, Copy)]
struct UnitFace {
    u: i32,
    v: i32,
    palette_index: u32,
    /// Ambient light (0 = darkest, 3 = unoccluded) per (u, v) corner:
    /// index `u_offset + 2 * v_offset`.
    light: [u8; 4],
}

#[derive(Debug, Clone, Copy)]
struct MeshQuad {
    corners: [[i32; 3]; 4],
    light: [u8; 4],
    normal: FaceDirection,
}

/// Widest slice range a direction keeps as a dense table. Wider (distant or
/// extreme) coordinates switch that direction to a sparse map.
const MAX_DENSE_PLANE_SPAN: usize = 1 << 16;

/// Cube faces of one direction, indexed by slice along the normal axis. The
/// table grows on demand, so callers need not declare their bounds.
#[derive(Default)]
struct FacePlanes {
    base: i32,
    planes: Vec<Vec<UnitFace>>,
    /// Replaces `planes` once the slice span exceeds [`MAX_DENSE_PLANE_SPAN`].
    sparse: Option<BTreeMap<i32, Vec<UnitFace>>>,
}

impl FacePlanes {
    fn is_empty(&self) -> bool {
        self.planes.iter().all(Vec::is_empty) && self.sparse.as_ref().is_none_or(BTreeMap::is_empty)
    }

    fn reserve(&mut self, min: i32, max: i32) {
        let span = i64::from(max) - i64::from(min);
        if self.planes.is_empty()
            && self.sparse.is_none()
            && span > 0
            && span <= MAX_DENSE_PLANE_SPAN as i64
        {
            self.base = min;
            self.planes.resize_with(span as usize, Vec::new);
        }
    }

    fn push(&mut self, slice: i32, face: UnitFace) {
        if let Some(sparse) = &mut self.sparse {
            sparse.entry(slice).or_default().push(face);
            return;
        }
        if self.planes.is_empty() {
            self.base = slice;
        }
        let len = self.planes.len();
        let offset = i64::from(slice) - i64::from(self.base);
        let span = if offset < 0 {
            len as i64 - offset
        } else {
            (offset + 1).max(len as i64)
        };
        if span > MAX_DENSE_PLANE_SPAN as i64 {
            let base = self.base;
            let sparse = std::mem::take(&mut self.planes)
                .into_iter()
                .enumerate()
                .filter(|(_, plane)| !plane.is_empty())
                .map(|(offset, plane)| (base + offset as i32, plane))
                .collect::<BTreeMap<_, _>>();
            self.sparse = Some(sparse);
            return self.push(slice, face);
        }
        if offset < 0 {
            // Grow downward geometrically so top-down insertion stays linear,
            // without exceeding the dense cap or wrapping below `i32::MIN`.
            let needed = (-offset) as usize;
            let headroom = (i64::from(slice) - i64::from(i32::MIN)) as usize;
            let grow = needed
                .max(len)
                .min(MAX_DENSE_PLANE_SPAN - len)
                .min(needed + headroom);
            self.planes
                .splice(0..0, std::iter::repeat_with(Vec::new).take(grow));
            self.base = (i64::from(self.base) - grow as i64) as i32;
        }
        let offset = (i64::from(slice) - i64::from(self.base)) as usize;
        if offset >= self.planes.len() {
            self.planes.resize_with(offset + 1, Vec::new);
        }
        self.planes[offset].push(face);
    }

    /// Non-empty planes in ascending slice order.
    fn iter(&self) -> impl Iterator<Item = (i32, &[UnitFace])> {
        let base = self.base;
        self.planes
            .iter()
            .enumerate()
            .map(move |(offset, plane)| (base + offset as i32, plane.as_slice()))
            .chain(
                self.sparse
                    .iter()
                    .flatten()
                    .map(|(slice, plane)| (*slice, plane.as_slice())),
            )
            .filter(|(_, plane)| !plane.is_empty())
    }
}

/// Largest palette index whose `index + 1` fits the packed 24-bit mask field.
const PACKED_PALETTE_MAX: u32 = (1 << 24) - 2;

/// One greedy-merge mask cell: palette index plus its four 2-bit corner
/// lights, with zero meaning "no face". Equal cells merge.
trait MaskCell: Copy + Eq {
    const EMPTY: Self;
    fn pack(palette_index: u32, light: [u8; 4]) -> Self;
    fn palette_index(self) -> u32;
    fn light(self) -> [u8; 4];
}

fn pack_light(light: [u8; 4]) -> u8 {
    light[0] | light[1] << 2 | light[2] << 4 | light[3] << 6
}

fn unpack_light(bits: u8) -> [u8; 4] {
    [bits & 3, (bits >> 2) & 3, (bits >> 4) & 3, bits >> 6]
}

/// Palette index + 1 in the low 24 bits, lights in the top 8 bits.
impl MaskCell for u32 {
    const EMPTY: Self = 0;
    fn pack(palette_index: u32, light: [u8; 4]) -> Self {
        (palette_index + 1) | u32::from(pack_light(light)) << 24
    }
    fn palette_index(self) -> u32 {
        (self & 0x00ff_ffff) - 1
    }
    fn light(self) -> [u8; 4] {
        unpack_light((self >> 24) as u8)
    }
}

/// Fallback for palettes beyond the 24-bit packed range.
impl MaskCell for u64 {
    const EMPTY: Self = 0;
    fn pack(palette_index: u32, light: [u8; 4]) -> Self {
        (u64::from(palette_index) + 1) | u64::from(pack_light(light)) << 40
    }
    fn palette_index(self) -> u32 {
        ((self & 0xff_ffff_ffff) - 1) as u32
    }
    fn light(self) -> [u8; 4] {
        unpack_light((self >> 40) as u8)
    }
}

/// Neighbor queries behind culling, ambient occlusion and connections.
trait CellSource {
    fn palette_at(&self, cell: [i32; 3]) -> Option<u32>;

    /// `true` only when occlusion is known without a palette lookup.
    fn known_occluder(&self, _cell: [i32; 3]) -> bool {
        false
    }

    /// `true` only when all six face neighbors are known to occlude.
    fn known_enclosed(&self, _cell: [i32; 3]) -> bool {
        false
    }

    fn occludes(&self, prepared: &PreparedVoxelPalette, cell: [i32; 3]) -> bool;

    /// Corner lights for a face whose front cell is `front`.
    fn ambient_light(
        &self,
        prepared: &PreparedVoxelPalette,
        front: [i32; 3],
        u_axis: usize,
        v_axis: usize,
    ) -> [u8; 4] {
        corner_light(|du, dv| {
            let mut cell = front;
            cell[u_axis] += du;
            cell[v_axis] += dv;
            self.occludes(prepared, cell)
        })
    }
}

/// The four corners of a face share eight neighbors of its front cell; each
/// is queried once.
fn corner_light(mut occludes: impl FnMut(i32, i32) -> bool) -> [u8; 4] {
    let mut grid = [[false; 3]; 3];
    for du in -1..=1 {
        for dv in -1..=1 {
            if du != 0 || dv != 0 {
                grid[(du + 1) as usize][(dv + 1) as usize] = occludes(du, dv);
            }
        }
    }
    let mut light = [3u8; 4];
    for (corner, value) in light.iter_mut().enumerate() {
        let su = if corner & 1 == 0 { 0 } else { 2 };
        let sv = if corner & 2 == 0 { 0 } else { 2 };
        let a = grid[su][1];
        let b = grid[1][sv];
        let c = grid[su][sv];
        let occlusion = if a && b {
            3
        } else {
            u8::from(a) + u8::from(b) + u8::from(c)
        };
        *value = 3 - occlusion;
    }
    light
}

/// Adapter for caller-provided lookups.
struct Lookup<'l, L>(&'l L);

impl<L: VoxelLookup> CellSource for Lookup<'_, L> {
    #[inline]
    fn palette_at(&self, cell: [i32; 3]) -> Option<u32> {
        self.0.palette_at(cell[0], cell[1], cell[2])
    }

    #[inline]
    fn occludes(&self, prepared: &PreparedVoxelPalette, cell: [i32; 3]) -> bool {
        if let Some(occludes) = self.0.occludes_at(cell[0], cell[1], cell[2]) {
            return occludes;
        }
        self.palette_at(cell)
            .is_some_and(|index| prepared.occludes(index))
    }
}

/// Sentinel for air or unknown cells in [`DenseCells`].
pub(crate) const NO_CELL: u32 = u32::MAX;

/// Rows `1..height - 1` of a column: cells whose Y neighbors are inside it.
pub fn interior_rows(height: usize) -> u64 {
    if height < 2 {
        0
    } else {
        (u64::MAX >> (64 - (height - 1))) & !1
    }
}

/// A dense region plus a one-cell halo, read from the caller's lookup once.
/// Culling and lighting then test an occlusion bitset instead of re-entering
/// the lookup for every neighbor of every face.
struct DenseCells<'l, L> {
    lookup: &'l L,
    /// Minimum halo cell.
    min: [i32; 3],
    size: [usize; 3],
    /// Flat-index step per axis: `[x][y][z]` or `[x][z][y]` order.
    strides: [usize; 3],
    cells: Cow<'l, [u32]>,
    occludes: Vec<u64>,
}

/// Lookup for cells outside a caller-built [`DenseVoxelVolume`]: empty.
struct Outside;

impl VoxelLookup for Outside {
    fn palette_at(&self, _x: i32, _y: i32, _z: i32) -> Option<u32> {
        None
    }
}

/// A caller-built dense volume in `[x][z][y]` column order (Y innermost, at
/// most 64 cells tall), `u32::MAX` for empty cells. Each `(x, z)` column also
/// keeps its occluders, cubes and model-candidate cubes as bit masks, so whole
/// columns cull and light with shifts instead of per-cell neighbor reads.
pub struct DenseVoxelVolume<'l> {
    cells: DenseCells<'l, Outside>,
    masks: ColumnMasks,
}

impl DenseVoxelVolume<'_> {
    /// Column index of local `(x, z)`.
    pub fn column(&self, x: usize, z: usize) -> usize {
        x * self.cells.size[2] + z
    }

    pub fn cubes(&self, column: usize) -> u64 {
        self.masks.cubes[column]
    }

    #[inline]
    pub fn present(&self, column: usize) -> u64 {
        self.masks.present(column)
    }

    #[inline]
    pub fn models(&self, column: usize) -> u64 {
        self.masks.models(column)
    }
}

/// Bit `y` of entry `x * depth + z` describes cell `(x, y, z)` of a
/// [`DenseVoxelVolume`]. Callers that fill a volume themselves accumulate
/// these while writing cells ([`VoxelMesher::classify_rows`]) instead of
/// rescanning the volume.
///
/// Three bit planes encode all six block classes: `occluders` (bit 0),
/// `cubes` (bit 1), and `extra` (bit 2: non-cube present cells OR
/// model-candidate cubes), so `present = cubes | extra` and
/// `model_cubes = cubes & extra`.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct ColumnMasks {
    /// Occluding cells.
    pub occluders: Vec<u64>,
    /// Cube shapes meshed by [`VoxelMesher::add_cubes_in_column`].
    pub cubes: Vec<u64>,
    /// Non-cube present cells (`!cubes & extra`) and model-candidate cubes
    /// (`cubes & extra`).
    pub extra: Vec<u64>,
}

impl ColumnMasks {
    /// Empty masks for `columns` columns.
    pub fn new(columns: usize) -> Self {
        Self {
            occluders: vec![0; columns],
            cubes: vec![0; columns],
            extra: vec![0; columns],
        }
    }

    /// Number of columns.
    #[inline]
    pub fn len(&self) -> usize {
        self.cubes.len()
    }

    /// Whether there are zero columns.
    #[inline]
    pub fn is_empty(&self) -> bool {
        self.cubes.is_empty()
    }

    /// Non-empty cells in `column`.
    #[inline]
    pub fn present(&self, column: usize) -> u64 {
        self.cubes[column] | self.extra[column]
    }

    /// Model-candidate cubes in `column`.
    #[inline]
    pub fn models(&self, column: usize) -> u64 {
        self.cubes[column] & self.extra[column]
    }

    /// Per cell, `first`'s class where `take_first` is set, else `second`'s.
    pub fn select(first: &Self, second: &Self, take_first: impl Fn(usize) -> u64) -> Self {
        let len = first.len();
        let mut masks = Self::new(len);
        for column in 0..len {
            let take = take_first(column);
            let pick = |a: &[u64], b: &[u64]| (a[column] & take) | (b[column] & !take);
            masks.occluders[column] = pick(&first.occluders, &second.occluders);
            masks.cubes[column] = pick(&first.cubes, &second.cubes);
            masks.extra[column] = pick(&first.extra, &second.extra);
        }
        masks
    }
}

impl<'l, L: VoxelLookup> DenseCells<'l, L> {
    fn new(lookup: &'l L, prepared: &PreparedVoxelPalette, min: [i32; 3], max: [i32; 3]) -> Self {
        let halo_min = min.map(|value| value - 1);
        let size = [0, 1, 2].map(|axis| (max[axis] - min[axis] + 2).max(0) as usize);
        let len = size[0] * size[1] * size[2];
        let mut cells = Vec::with_capacity(len);
        for x in halo_min[0]..halo_min[0] + size[0] as i32 {
            for y in halo_min[1]..halo_min[1] + size[1] as i32 {
                for z in halo_min[2]..halo_min[2] + size[2] as i32 {
                    cells.push(lookup.palette_at(x, y, z).unwrap_or(NO_CELL));
                }
            }
        }
        Self::from_cells(lookup, prepared, halo_min, size, Cow::Owned(cells))
    }

    /// `[x][z][y]` cells whose flat occlusion bitset is the concatenation
    /// of each column's `size[1]` low bits.
    fn from_columns(
        lookup: &'l L,
        min: [i32; 3],
        size: [usize; 3],
        cells: Cow<'l, [u32]>,
        columns: &[u64],
    ) -> Self {
        let height = size[1];
        debug_assert!(height <= 64);
        debug_assert_eq!(cells.len(), columns.len() * height);
        let mut occludes = vec![0u64; cells.len().div_ceil(64) + 1];
        for (column, &mask) in columns.iter().enumerate() {
            let start = column * height;
            let (word, bit) = (start / 64, start % 64);
            occludes[word] |= mask << bit;
            if bit != 0 {
                occludes[word + 1] |= mask >> (64 - bit);
            }
        }
        Self {
            lookup,
            min,
            size,
            strides: [size[2] * height, 1, height],
            cells,
            occludes,
        }
    }

    fn from_cells(
        lookup: &'l L,
        prepared: &PreparedVoxelPalette,
        min: [i32; 3],
        size: [usize; 3],
        cells: Cow<'l, [u32]>,
    ) -> Self {
        debug_assert_eq!(cells.len(), size[0] * size[1] * size[2]);
        let table = &prepared.occludes;
        let mut occludes = vec![0u64; cells.len().div_ceil(64)];
        for (word, chunk) in occludes.iter_mut().zip(cells.chunks(64)) {
            for (bit, &palette_index) in chunk.iter().enumerate() {
                // NO_CELL and unknown indices fall outside the table.
                let occluder = table.get(palette_index as usize).copied().unwrap_or(false);
                *word |= u64::from(occluder) << bit;
            }
        }
        Self {
            lookup,
            min,
            size,
            strides: [size[1] * size[2], size[2], 1],
            cells,
            occludes,
        }
    }

    fn local(&self, cell: [i32; 3]) -> Option<[usize; 3]> {
        let mut local = [0; 3];
        for axis in 0..3 {
            let offset = usize::try_from(cell[axis].checked_sub(self.min[axis])?).ok()?;
            if offset >= self.size[axis] {
                return None;
            }
            local[axis] = offset;
        }
        Some(local)
    }

    fn flat(&self, local: [usize; 3]) -> usize {
        local[0] * self.strides[0] + local[1] * self.strides[1] + local[2] * self.strides[2]
    }

    fn bit(&self, index: usize) -> bool {
        self.occludes[index / 64] & (1 << (index % 64)) != 0
    }

    /// Flat index of a cell whose 26 neighbors all lie inside the volume, so
    /// culling and lighting can step by strides without bounds checks.
    fn interior(&self, cell: [i32; 3]) -> Option<usize> {
        let local = self.local(cell)?;
        (0..3)
            .all(|axis| local[axis] >= 1 && local[axis] + 1 < self.size[axis])
            .then(|| self.flat(local))
    }

    fn strides(&self) -> [usize; 3] {
        self.strides
    }
}

impl<L: VoxelLookup> CellSource for DenseCells<'_, L> {
    fn palette_at(&self, cell: [i32; 3]) -> Option<u32> {
        match self.local(cell) {
            Some(local) => {
                let palette_index = self.cells[self.flat(local)];
                (palette_index != NO_CELL).then_some(palette_index)
            }
            None => self.lookup.palette_at(cell[0], cell[1], cell[2]),
        }
    }

    fn known_occluder(&self, cell: [i32; 3]) -> bool {
        self.local(cell)
            .is_some_and(|local| self.bit(self.flat(local)))
    }

    fn known_enclosed(&self, cell: [i32; 3]) -> bool {
        let Some(local) = self.local(cell) else {
            return false;
        };
        if (0..3).any(|axis| local[axis] == 0 || local[axis] + 1 >= self.size[axis]) {
            return false;
        }
        let base = self.flat(local);
        self.strides
            .iter()
            .all(|&stride| self.bit(base - stride) && self.bit(base + stride))
    }

    fn occludes(&self, prepared: &PreparedVoxelPalette, cell: [i32; 3]) -> bool {
        match self.local(cell) {
            Some(local) => self.bit(self.flat(local)),
            None => Lookup(self.lookup).occludes(prepared, cell),
        }
    }

    fn ambient_light(
        &self,
        prepared: &PreparedVoxelPalette,
        front: [i32; 3],
        u_axis: usize,
        v_axis: usize,
    ) -> [u8; 4] {
        let interior = self.local(front).filter(|local| {
            (1..self.size[u_axis].saturating_sub(1)).contains(&local[u_axis])
                && (1..self.size[v_axis].saturating_sub(1)).contains(&local[v_axis])
        });
        let Some(local) = interior else {
            return corner_light(|du, dv| {
                let mut cell = front;
                cell[u_axis] += du;
                cell[v_axis] += dv;
                self.occludes(prepared, cell)
            });
        };
        let base = self.flat(local);
        let (stride_u, stride_v) = (self.strides[u_axis], self.strides[v_axis]);
        corner_light(|du, dv| {
            let index = base
                .wrapping_add_signed(du as isize * stride_u as isize)
                .wrapping_add_signed(dv as isize * stride_v as isize);
            self.bit(index)
        })
    }
}

/// Immutable block classification shared by every layer and region of a scene.
/// Rebuild this value when existing palette entries change. Append-only editors
/// can classify just the new entries with [`Self::extend`].
#[derive(Debug, Clone)]
pub struct PreparedVoxelPalette {
    air: Vec<bool>,
    occludes: Vec<bool>,
    shapes: Vec<BlockShape>,
    translucent: Vec<bool>,
    model_candidates: Vec<bool>,
    /// [`OCCLUDER`], [`CUBE`], and [`EXTRA`] bits per entry, for column masks.
    cell_flags: Vec<u8>,
}

const OCCLUDER: u8 = 1;
const CUBE: u8 = 2;
/// Set for non-cube present blocks (`!CUBE & EXTRA`) and model-candidate cubes
/// (`CUBE & EXTRA`), so `present = CUBE | EXTRA` and `model_cube = CUBE & EXTRA`.
const EXTRA: u8 = 4;

/// What a cell contributes to [`ColumnMasks`]. Cells of one class are
/// interchangeable for the masks, so a run of them classifies at once.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct CellClass(u8);

impl CellClass {
    /// Bit 0: occluder, bit 1: cube, bit 2: extra (non-cube or model cube),
    /// as [`ColumnMasks`] records them.
    pub fn bits(self) -> u8 {
        self.0 & (OCCLUDER | CUBE | EXTRA)
    }
}

fn cell_flags(shape: BlockShape, model_candidate: bool) -> u8 {
    let is_cube = shape.is_cube();
    (u8::from(shape.occludes()) * OCCLUDER)
        | (u8::from(is_cube) * CUBE)
        | (u8::from(!is_cube || model_candidate) * EXTRA)
}

impl PreparedVoxelPalette {
    pub fn new(palette: &[McStructureBlock]) -> Self {
        let shapes = palette.iter().map(block_shape).collect::<Vec<_>>();
        let model_candidates = palette_model_candidates(palette, &shapes);
        let cell_flags = shapes
            .iter()
            .zip(&model_candidates)
            .map(|(shape, candidate)| cell_flags(*shape, *candidate))
            .collect();
        Self {
            air: palette
                .iter()
                .zip(&shapes)
                .map(|(block, shape)| block.is_air() || *shape == BlockShape::Air)
                .collect(),
            occludes: shapes.iter().map(|shape| shape.occludes()).collect(),
            shapes,
            translucent: palette
                .iter()
                .map(McStructureBlock::is_translucent)
                .collect(),
            cell_flags,
            model_candidates,
        }
    }

    /// Classification of the palette made of entries `indices` of this one,
    /// in that order; equal to [`Self::new`] over those blocks.
    pub fn gather(&self, indices: &[u32]) -> Self {
        fn pick<T: Copy>(values: &[T], indices: &[u32]) -> Vec<T> {
            indices
                .iter()
                .map(|&index| values[index as usize])
                .collect()
        }
        Self {
            air: pick(&self.air, indices),
            occludes: pick(&self.occludes, indices),
            shapes: pick(&self.shapes, indices),
            translucent: pick(&self.translucent, indices),
            model_candidates: pick(&self.model_candidates, indices),
            cell_flags: pick(&self.cell_flags, indices),
        }
    }

    /// Append the classification of further palette entries.
    pub fn append(&mut self, mut other: Self) {
        self.air.append(&mut other.air);
        self.occludes.append(&mut other.occludes);
        self.shapes.append(&mut other.shapes);
        self.translucent.append(&mut other.translucent);
        self.model_candidates.append(&mut other.model_candidates);
        self.cell_flags.append(&mut other.cell_flags);
    }

    /// Extend classification after appending to the same palette.
    pub fn extend(&mut self, palette: &[McStructureBlock]) {
        if palette.len() < self.shapes.len() {
            *self = Self::new(palette);
            return;
        }
        let appended = &palette[self.shapes.len()..];
        let shapes = appended.iter().map(block_shape).collect::<Vec<_>>();
        self.air.extend(
            appended
                .iter()
                .zip(&shapes)
                .map(|(block, shape)| block.is_air() || *shape == BlockShape::Air),
        );
        let candidates = palette_model_candidates(appended, &shapes);
        self.cell_flags.extend(
            shapes
                .iter()
                .zip(&candidates)
                .map(|(shape, candidate)| cell_flags(*shape, *candidate)),
        );
        self.model_candidates.extend(candidates);
        self.occludes
            .extend(shapes.iter().map(|shape| shape.occludes()));
        self.translucent
            .extend(appended.iter().map(McStructureBlock::is_translucent));
        self.shapes.extend(shapes);
    }

    pub fn is_air(&self, palette_index: u32) -> bool {
        self.air
            .get(palette_index as usize)
            .copied()
            .unwrap_or(false)
    }

    /// Whether the entry draws in the blended pass (water, glass, ice, …).
    pub fn is_translucent(&self, palette_index: u32) -> bool {
        self.translucent
            .get(palette_index as usize)
            .copied()
            .unwrap_or(false)
    }

    /// Whether the entry is an occluding cube; unknown indices do not occlude.
    pub fn occludes(&self, palette_index: u32) -> bool {
        self.occludes
            .get(palette_index as usize)
            .copied()
            .unwrap_or(false)
    }

    /// Whether the entry is a full cube drawn by the mesher itself (not an
    /// authored model candidate).
    pub fn is_plain_cube(&self, palette_index: u32) -> bool {
        self.cell_flags
            .get(palette_index as usize)
            .is_some_and(|flags| flags & (CUBE | EXTRA) == CUBE)
    }

    pub(crate) fn is_model_candidate(&self, index: u32) -> bool {
        self.model_candidates
            .get(index as usize)
            .copied()
            .unwrap_or(false)
    }

    pub(crate) fn shape(&self, palette_index: u32) -> BlockShape {
        self.shapes
            .get(palette_index as usize)
            .copied()
            .unwrap_or(BlockShape::Air)
    }
}

/// Pack `(material class, palette index, texture)` so the key orders like the
/// tuple: opaque groups first, then by palette and face.
fn quad_key(class: u8, palette_index: u32, texture: u8) -> u64 {
    u64::from(class) << 40 | u64::from(palette_index) << 8 | u64::from(texture)
}

/// Incremental mesher for one render region.
pub struct VoxelMesher<'a> {
    palette: &'a [McStructureBlock],
    prepared: Cow<'a, PreparedVoxelPalette>,
    /// Per direction, in [`DIRECTIONS`] order.
    faces: [FacePlanes; 6],
    /// Replaces `faces` while every face lies in the bounds given to
    /// [`Self::bound_faces`].
    dense: Option<Box<DensePlanes>>,
    /// The caller promised distinct palette indices name distinct blocks.
    deduplicated_palette: bool,
    max_face_palette: u32,
    /// [`quad_key`] per quad group slot, sorted once at emit time.
    quads: Vec<u64>,
    /// Quads in insertion order, tagged with their slot in `quads`; `emit`
    /// lays them out by group without a buffer per group.
    stored_rects: Vec<(u32, QuadRect)>,
    stored_crosses: Vec<(u32, [i16; 3])>,
    /// Slot in `quads` per `palette_index * 6 + texture`, or `u32::MAX`.
    quad_groups: Vec<u32>,
    /// A quad position left the `i16` range.
    overflow: bool,
    origin: [i32; 3],
    scratch: Vec<ShapeBox>,
    model_instances: Vec<VoxelModelInstance>,
}

impl<'a> VoxelMesher<'a> {
    /// `origin` is the region's minimum cell; output positions are relative.
    pub fn new(palette: &'a [McStructureBlock], origin: [i32; 3]) -> Self {
        Self::with_palette(
            palette,
            Cow::Owned(PreparedVoxelPalette::new(palette)),
            origin,
        )
    }

    /// Reuse classification for another region or layer of the same palette.
    pub fn with_prepared(
        palette: &'a [McStructureBlock],
        prepared: &'a PreparedVoxelPalette,
        origin: [i32; 3],
    ) -> Self {
        debug_assert_eq!(palette.len(), prepared.shapes.len());
        Self::with_palette(palette, Cow::Borrowed(prepared), origin)
    }

    fn with_palette(
        palette: &'a [McStructureBlock],
        prepared: Cow<'a, PreparedVoxelPalette>,
        origin: [i32; 3],
    ) -> Self {
        Self {
            prepared,
            palette,
            faces: Default::default(),
            dense: None,
            deduplicated_palette: false,
            max_face_palette: 0,
            quads: Vec::new(),
            stored_rects: Vec::new(),
            stored_crosses: Vec::new(),
            quad_groups: Vec::new(),
            overflow: false,
            origin,
            scratch: Vec::new(),
            model_instances: Vec::new(),
        }
    }

    pub fn shape(&self, palette_index: u32) -> BlockShape {
        self.prepared.shape(palette_index)
    }

    /// Promise that distinct palette indices name distinct blocks, so faces
    /// between different indices never compare block states.
    pub fn set_deduplicated_palette(&mut self) {
        self.deduplicated_palette = true;
    }

    /// Reserve capacity for at least `additional` more model instances.
    pub fn reserve_model_instances(&mut self, additional: usize) {
        self.model_instances.reserve(additional);
    }

    /// Retain candidates even if all of their fallback cube faces are hidden:
    /// authored geometry can extend beyond the unit cell.
    #[inline]
    pub fn add_model_instance(&mut self, cell: [i32; 3], palette_index: u32) -> bool {
        if !self.prepared.is_model_candidate(palette_index) {
            return false;
        }
        self.model_instances.push(VoxelModelInstance {
            x: cell[0] - self.origin[0],
            y: cell[1] - self.origin[1],
            z: cell[2] - self.origin[2],
            palette_index,
        });
        true
    }

    /// Whether the cube at `cell` shows its face toward `direction`.
    pub fn cube_face_visible(
        &self,
        lookup: &impl VoxelLookup,
        cell: [i32; 3],
        palette_index: u32,
        direction: FaceDirection,
    ) -> bool {
        self.face_visible_in(&Lookup(lookup), cell, palette_index, direction)
    }

    fn face_visible_in(
        &self,
        cells: &impl CellSource,
        cell: [i32; 3],
        palette_index: u32,
        direction: FaceDirection,
    ) -> bool {
        let offset = direction_offset(direction);
        let neighbor_cell = [
            cell[0] + offset[0],
            cell[1] + offset[1],
            cell[2] + offset[2],
        ];
        if cells.known_occluder(neighbor_cell) {
            return false;
        }
        let Some(neighbor) = cells.palette_at(neighbor_cell) else {
            return true;
        };
        let shape = self.shape(neighbor);
        if shape.occludes() {
            return false;
        }
        // Adjacent glass, water or ice of the same kind form one surface.
        !(shape.is_cube()
            && (neighbor == palette_index || self.same_block(neighbor, palette_index)))
    }

    #[inline]
    fn same_block(&self, left: u32, right: u32) -> bool {
        if self.deduplicated_palette {
            return false;
        }
        match (
            self.palette.get(left as usize),
            self.palette.get(right as usize),
        ) {
            (Some(left), Some(right)) => left == right,
            _ => false,
        }
    }

    /// Add one visible cube face, computing its ambient occlusion.
    pub fn add_cube_face(
        &mut self,
        lookup: &impl VoxelLookup,
        cell: [i32; 3],
        palette_index: u32,
        direction: FaceDirection,
    ) {
        self.add_cube_face_in(&Lookup(lookup), cell, palette_index, direction);
    }

    fn add_cube_face_in(
        &mut self,
        cells: &impl CellSource,
        cell: [i32; 3],
        palette_index: u32,
        direction: FaceDirection,
    ) {
        let (_, u_axis, v_axis) = plane_axes(direction);
        let offset = direction_offset(direction);
        let front = [
            cell[0] + offset[0],
            cell[1] + offset[1],
            cell[2] + offset[2],
        ];
        let light = cells.ambient_light(&self.prepared, front, u_axis, v_axis);
        self.push_face(direction, cell, palette_index, light);
    }

    /// Add every visible face of the cube at `cell`. Returns whether any face
    /// was visible (the block is pickable).
    pub fn add_cube(
        &mut self,
        lookup: &impl VoxelLookup,
        cell: [i32; 3],
        palette_index: u32,
    ) -> bool {
        self.add_cube_in(&Lookup(lookup), cell, palette_index)
    }

    fn add_cube_in(&mut self, cells: &impl CellSource, cell: [i32; 3], palette_index: u32) -> bool {
        if cells.known_enclosed(cell) {
            return false;
        }
        let mut visible = false;
        for direction in DIRECTIONS {
            if self.face_visible_in(cells, cell, palette_index, direction) {
                self.add_cube_face_in(cells, cell, palette_index, direction);
                visible = true;
            }
        }
        visible
    }

    /// Add any block, dispatching on its shape. Returns whether the block is
    /// visible (and therefore pickable).
    pub fn add_block(
        &mut self,
        lookup: &impl VoxelLookup,
        cell: [i32; 3],
        palette_index: u32,
    ) -> bool {
        self.add_block_in(&Lookup(lookup), cell, palette_index)
    }

    /// A dense `[x][z][y]` volume classified with this mesher's palette.
    /// `min` is the volume's first cell and `size` is `[x, y, z]` with
    /// `y <= 64`; cells outside it are empty.
    pub fn dense_volume<'l>(
        &self,
        cells: &'l [u32],
        min: [i32; 3],
        size: [usize; 3],
    ) -> DenseVoxelVolume<'l> {
        let height = size[1].max(1);
        let mut masks = ColumnMasks::new(size[0] * size[2]);
        for (column, cells) in cells.chunks_exact(height).enumerate() {
            self.classify_rows(&mut masks, column, 0, cells);
        }
        self.dense_volume_with_masks(cells, min, size, masks)
    }

    /// [`Self::dense_volume`] with masks the caller accumulated while
    /// filling `cells`.
    pub fn dense_volume_with_masks<'l>(
        &self,
        cells: &'l [u32],
        min: [i32; 3],
        size: [usize; 3],
        masks: ColumnMasks,
    ) -> DenseVoxelVolume<'l> {
        assert!(size[1] <= 64, "dense volume columns hold at most 64 cells");
        assert_eq!(cells.len(), size[0] * size[1] * size[2]);
        assert_eq!(masks.len(), size[0] * size[2]);
        DenseVoxelVolume {
            cells: DenseCells::from_columns(
                &Outside,
                min,
                size,
                Cow::Borrowed(cells),
                &masks.occluders,
            ),
            masks,
        }
    }

    /// Add the classes of `cells`, rows `first_row..` of `column`, to
    /// `masks`.
    #[inline]
    pub fn classify_rows(
        &self,
        masks: &mut ColumnMasks,
        column: usize,
        first_row: usize,
        cells: &[u32],
    ) {
        let table = &self.prepared.cell_flags;
        let (mut occluder, mut cube, mut extra) = (0u64, 0u64, 0u64);
        // Eight flag bytes per word; one multiply gathers each flag bit of
        // all eight into consecutive mask bits.
        let gather = |word: u64, bit: u32| {
            ((word >> bit) & 0x0101_0101_0101_0101).wrapping_mul(0x0102_0408_1020_4080) >> 56
        };
        for (chunk, cells) in cells.chunks(8).enumerate() {
            let mut word = 0u64;
            for (offset, &palette_index) in cells.iter().enumerate() {
                // NO_CELL and unknown indices fall outside the table.
                let flags = table.get(palette_index as usize).copied().unwrap_or(0);
                word |= u64::from(flags) << (offset * 8);
            }
            let shift = chunk * 8;
            occluder |= gather(word, 0) << shift;
            cube |= gather(word, 1) << shift;
            extra |= gather(word, 2) << shift;
        }
        masks.occluders[column] |= occluder << first_row;
        masks.cubes[column] |= cube << first_row;
        masks.extra[column] |= extra << first_row;
    }

    /// The column-mask class of a palette index; `u32::MAX` is empty.
    #[inline]
    pub fn cell_class(&self, palette_index: u32) -> CellClass {
        CellClass(
            self.prepared
                .cell_flags
                .get(palette_index as usize)
                .copied()
                .unwrap_or(0),
        )
    }

    /// Add `rows` of `column`, all of `class`, to `masks`.
    #[inline]
    pub fn classify_run(
        &self,
        masks: &mut ColumnMasks,
        column: usize,
        rows: u64,
        class: CellClass,
    ) {
        masks.occluders[column] |= rows * u64::from(class.0 & OCCLUDER);
        masks.cubes[column] |= rows * u64::from((class.0 & CUBE) >> 1);
        masks.extra[column] |= rows * u64::from((class.0 & EXTRA) >> 2);
    }

    /// [`Self::add_block`] with neighbors read from a dense volume.
    pub fn add_block_in_volume(
        &mut self,
        volume: &DenseVoxelVolume<'_>,
        cell: [i32; 3],
        palette_index: u32,
    ) -> bool {
        self.add_dense_block(&volume.cells, cell, palette_index)
    }

    /// Mesh the cubes `mask` (a subset of [`DenseVoxelVolume::cubes`]) of one
    /// column whose neighbors all lie inside the volume. Emits the same faces
    /// as [`Self::add_block_in_volume`] per cell, but culling and ambient
    /// occlusion run on whole columns of bits. Model instances are not
    /// recorded: callers add [`DenseVoxelVolume::models`] cells with
    /// [`Self::add_model_instance`]. Returns the cells with a visible face.
    pub fn add_cubes_in_column(
        &mut self,
        volume: &DenseVoxelVolume<'_>,
        column: usize,
        mask: u64,
    ) -> u64 {
        let cells = &volume.cells;
        let [width, height, depth] = cells.size;
        let (x, z) = (column / depth, column % depth);
        debug_assert!(x >= 1 && x + 1 < width && z >= 1 && z + 1 < depth);
        debug_assert_eq!(
            mask & !(volume.masks.cubes[column] & interior_rows(height)),
            0
        );
        let occluders = &volume.masks.occluders;
        // Occluders of the 3×3 column neighborhood, `[dx + 1][dz + 1]`.
        let near = [-1isize, 0, 1].map(|dx| {
            [-1isize, 0, 1]
                .map(|dz| occluders[(column as isize + dx * depth as isize + dz) as usize])
        });
        let column = ColumnCubes {
            near,
            mask,
            translucent: mask & !occluders[column],
            base: column * height,
            world: [
                cells.min[0] + x as i32,
                cells.min[1],
                cells.min[2] + z as i32,
            ],
        };
        // One call per direction, so each body specializes on constant axes.
        self.add_column_faces(cells, &column, FaceDirection::West)
            | self.add_column_faces(cells, &column, FaceDirection::East)
            | self.add_column_faces(cells, &column, FaceDirection::Down)
            | self.add_column_faces(cells, &column, FaceDirection::Up)
            | self.add_column_faces(cells, &column, FaceDirection::North)
            | self.add_column_faces(cells, &column, FaceDirection::South)
    }

    #[inline(always)]
    fn add_column_faces(
        &mut self,
        cells: &DenseCells<'_, Outside>,
        column: &ColumnCubes,
        direction: FaceDirection,
    ) -> u64 {
        let offset = direction_offset(direction);
        let mut faces = column.mask & !column.around(offset);
        let mut same = column.translucent & faces;
        if same != 0 {
            // Adjacent glass, water or ice of the same kind form one surface.
            let step = offset[0] as isize * cells.strides[0] as isize
                + offset[1] as isize
                + offset[2] as isize * cells.strides[2] as isize;
            while same != 0 {
                let y = same.trailing_zeros() as usize;
                same &= same - 1;
                let palette_index = cells.cells[column.base + y];
                let neighbor = cells.cells[(column.base + y).wrapping_add_signed(step)];
                // `palette_index` is a cube, so an equal neighbor is one too.
                if neighbor == palette_index
                    || (!self.deduplicated_palette
                        && neighbor != NO_CELL
                        && self.shape(neighbor).is_cube()
                        && self.same_block(neighbor, palette_index))
                {
                    faces &= !(1 << y);
                }
            }
        }
        let visible = faces;
        if faces == 0 {
            return 0;
        }
        let (_, u_axis, v_axis) = plane_axes(direction);
        let in_plane = |du: i32, dv: i32| {
            let mut neighbor = offset;
            neighbor[u_axis] += du;
            neighbor[v_axis] += dv;
            column.around(neighbor)
        };
        // Bit-sliced `corner_light`: two bit planes per corner hold
        // `3 - occlusion` for every row at once.
        let mut high = [0u64; 4];
        let mut low = [0u64; 4];
        let mut occluders = 0;
        for corner in 0..4 {
            let du = if corner & 1 == 0 { -1 } else { 1 };
            let dv = if corner & 2 == 0 { -1 } else { 1 };
            let (a, b, c) = (in_plane(du, 0), in_plane(0, dv), in_plane(du, dv));
            occluders |= a | b | c;
            let (both, either) = (a & b, a | b);
            high[corner] = !(both | (either & c));
            low[corner] = !(both | (either ^ c));
        }
        // Rows with no occluder around them are fully lit.
        let lit = occluders & faces == 0;
        let light_bits = |y: u32| -> u8 {
            if lit {
                return u8::MAX;
            }
            (0..4).fold(0, |bits, corner| {
                let light = (high[corner] >> y & 1) << 1 | (low[corner] >> y & 1);
                bits | (light as u8) << (2 * corner)
            })
        };
        let column_cells = &cells.cells[column.base..];
        if self.palette.len() <= PACKED_PALETTE_MAX as usize {
            if let Some(dense) = &mut self.dense {
                // One bounds check for the column instead of one per face.
                if dense.push_column(direction, column.world, faces, |y| {
                    (column_cells[y as usize] + 1) | u32::from(light_bits(y)) << 24
                }) {
                    return visible;
                }
            }
        }
        while faces != 0 {
            let y = faces.trailing_zeros();
            faces &= faces - 1;
            let palette_index = column_cells[y as usize];
            let cell = [column.world[0], column.world[1] + y as i32, column.world[2]];
            self.push_face(direction, cell, palette_index, unpack_light(light_bits(y)));
        }
        visible
    }

    /// [`Self::add_block_in`] with a stride-only path for interior cubes, the
    /// bulk of every dense region.
    fn add_dense_block<L: VoxelLookup>(
        &mut self,
        cells: &DenseCells<'_, L>,
        cell: [i32; 3],
        palette_index: u32,
    ) -> bool {
        if let (BlockShape::Cube { .. }, Some(flat)) =
            (self.shape(palette_index), cells.interior(cell))
        {
            let model_candidate = self.add_model_instance(cell, palette_index);
            return self.add_dense_cube(cells, cell, flat, palette_index) || model_candidate;
        }
        self.add_block_in(cells, cell, palette_index)
    }

    /// Same faces, order and lighting as [`Self::add_cube_in`] over the same
    /// volume; every neighbor is read from the occlusion bitset by stride.
    fn add_dense_cube<L: VoxelLookup>(
        &mut self,
        cells: &DenseCells<'_, L>,
        cell: [i32; 3],
        flat: usize,
        palette_index: u32,
    ) -> bool {
        let strides = cells.strides();
        if strides
            .iter()
            .all(|&stride| cells.bit(flat - stride) && cells.bit(flat + stride))
        {
            return false;
        }
        let mut visible = false;
        for direction in DIRECTIONS {
            let (normal_axis, u_axis, v_axis) = plane_axes(direction);
            let front = if is_positive(direction) {
                flat + strides[normal_axis]
            } else {
                flat - strides[normal_axis]
            };
            if cells.bit(front) {
                continue;
            }
            let neighbor = cells.cells[front];
            // Adjacent glass, water or ice of the same kind form one surface.
            // `palette_index` is a cube, so an equal neighbor is one too.
            if neighbor == palette_index
                || (!self.deduplicated_palette
                    && neighbor != NO_CELL
                    && self.shape(neighbor).is_cube()
                    && self.same_block(neighbor, palette_index))
            {
                continue;
            }
            let (stride_u, stride_v) = (strides[u_axis] as isize, strides[v_axis] as isize);
            let light = corner_light(|du, dv| {
                cells.bit(
                    front
                        .wrapping_add_signed(du as isize * stride_u)
                        .wrapping_add_signed(dv as isize * stride_v),
                )
            });
            self.push_face(direction, cell, palette_index, light);
            visible = true;
        }
        visible
    }

    fn add_block_in(
        &mut self,
        lookup: &impl CellSource,
        cell: [i32; 3],
        palette_index: u32,
    ) -> bool {
        let model_candidate = self.add_model_instance(cell, palette_index);
        let visible = match self.shape(palette_index) {
            BlockShape::Air => false,
            BlockShape::Cube { .. } => self.add_cube_in(lookup, cell, palette_index),
            BlockShape::Cross => {
                self.add_cross(cell, palette_index);
                true
            }
            BlockShape::Boxes(shape) => {
                let mut connects = [false; 4];
                if let Some(family) = shape.connect_family() {
                    for (index, offset) in [[0, 0, -1], [1, 0, 0], [0, 0, 1], [-1, 0, 0]]
                        .into_iter()
                        .enumerate()
                    {
                        connects[index] = lookup
                            .palette_at([cell[0] + offset[0], cell[1], cell[2] + offset[2]])
                            .is_some_and(|neighbor| connects_to(family, self.shape(neighbor)));
                    }
                }
                let mut boxes = std::mem::take(&mut self.scratch);
                boxes.clear();
                shape.boxes(connects, &mut boxes);
                for shape_box in &boxes {
                    self.add_box(lookup, cell, palette_index, *shape_box);
                }
                self.scratch = boxes;
                true
            }
        };
        visible || model_candidate
    }

    fn local(&self, cell: [i32; 3]) -> [i32; 3] {
        [
            (cell[0] - self.origin[0]) * MESH_UNIT,
            (cell[1] - self.origin[1]) * MESH_UNIT,
            (cell[2] - self.origin[2]) * MESH_UNIT,
        ]
    }

    /// Render pass class: `0` solid opaque (no alpha discard), `1` cutout
    /// (alpha-tested, e.g. leaves/plants/partial shapes), `2` blended.
    ///
    /// Only vanilla opaque cubes occlude (custom blocks never do), and those
    /// render opaque in Bedrock whatever their texture's alpha. Cutting holes
    /// into them would also expose the neighbor faces they culled, so the
    /// solid pass fills see-through texels instead of discarding them.
    fn material_class(&self, palette_index: u32) -> u8 {
        if self.prepared.is_translucent(palette_index) {
            2
        } else if self.prepared.occludes(palette_index) {
            0
        } else {
            1
        }
    }

    /// Push an axis-aligned face whose corners are `origin + [0 | span]`
    /// (relative sixteenths) along the direction's `u`/`v` axes.
    fn push_rect(
        &mut self,
        palette_index: u32,
        direction: FaceDirection,
        origin: [i32; 3],
        span: [i32; 2],
        light: u8,
    ) {
        let rect = (|| {
            let rect = QuadRect {
                origin: [
                    i16::try_from(origin[0]).ok()?,
                    i16::try_from(origin[1]).ok()?,
                    i16::try_from(origin[2]).ok()?,
                ],
                span: [u16::try_from(span[0]).ok()?, u16::try_from(span[1]).ok()?],
                light,
            };
            i16::try_from(origin[1] + span[0]).ok()?;
            i16::try_from(origin[2] + span[1]).ok()?;
            Some(rect)
        })();
        match rect {
            Some(rect) => self.push_stored(palette_index, direction, StoredQuad::Rect(rect)),
            None => self.overflow = true,
        }
    }

    fn push_stored(&mut self, palette_index: u32, texture: FaceDirection, quad: StoredQuad) {
        let group = palette_index as usize * 6 + texture as usize;
        if group >= self.quad_groups.len() {
            let len = (group + 1).max(self.palette.len() * 6);
            self.quad_groups.resize(len, u32::MAX);
        }
        let slot = match self.quad_groups[group] {
            u32::MAX => {
                let key = quad_key(
                    self.material_class(palette_index),
                    palette_index,
                    texture as u8,
                );
                self.quads.push(key);
                self.quad_groups[group] = self.quads.len() as u32 - 1;
                self.quads.len() as u32 - 1
            }
            slot => slot,
        };
        match quad {
            StoredQuad::Rect(rect) => self.stored_rects.push((slot, rect)),
            StoredQuad::Cross(base) => self.stored_crosses.push((slot, base)),
        }
    }

    /// Store cube faces of `min..max` (exclusive) densely: no per-face
    /// records, and merging skips empty cells by row bits. Call before adding
    /// faces; a face outside the bounds moves everything back to sparse
    /// planes.
    pub fn bound_faces(&mut self, min: [i32; 3], max: [i32; 3]) {
        if self.dense.is_none() && self.faces.iter().all(FacePlanes::is_empty) {
            self.dense = DensePlanes::take(min, max);
            if self.dense.is_none() {
                for (planes, direction) in self.faces.iter_mut().zip(DIRECTIONS) {
                    let (normal_axis, _, _) = plane_axes(direction);
                    planes.reserve(min[normal_axis], max[normal_axis]);
                }
            }
        }
    }

    #[inline(always)]
    fn push_face(
        &mut self,
        direction: FaceDirection,
        cell: [i32; 3],
        palette_index: u32,
        light: [u8; 4],
    ) {
        if let Some(dense) = &mut self.dense {
            if palette_index <= PACKED_PALETTE_MAX
                && dense.push(direction, cell, u32::pack(palette_index, light))
            {
                return;
            }
            self.spill();
        }
        let (normal_axis, u_axis, v_axis) = plane_axes(direction);
        self.max_face_palette = self.max_face_palette.max(palette_index);
        self.faces[direction as usize].push(
            cell[normal_axis],
            UnitFace {
                u: cell[u_axis],
                v: cell[v_axis],
                palette_index,
                light,
            },
        );
    }

    /// Move dense faces to the sparse planes.
    #[cold]
    fn spill(&mut self) {
        let Some(mut dense) = self.dense.take() else {
            return;
        };
        for direction in DIRECTIONS {
            let (normal_axis, u_axis, v_axis) = plane_axes(direction);
            let [slices, rows, columns] =
                [normal_axis, u_axis, v_axis].map(|axis| dense.size[axis]);
            let d = direction as usize;
            for slice in 0..slices {
                for u in 0..rows {
                    let row = slice * rows + u;
                    let mut bits = std::mem::take(&mut dense.rows[d][row]);
                    while bits != 0 {
                        let v = bits.trailing_zeros() as usize;
                        bits &= bits - 1;
                        let key = dense.keys[d][row * columns + v];
                        self.max_face_palette = self.max_face_palette.max(key.palette_index());
                        self.faces[d].push(
                            dense.min[normal_axis] + slice as i32,
                            UnitFace {
                                u: dense.min[u_axis] + u as i32,
                                v: dense.min[v_axis] + v as i32,
                                palette_index: key.palette_index(),
                                light: key.light(),
                            },
                        );
                    }
                }
            }
            dense.occupied[d].fill(0);
        }
        dense.give_back();
    }

    fn add_cross(&mut self, cell: [i32; 3], palette_index: u32) {
        // Corners reach one block past the minimum corner.
        let base = self.local(cell);
        match base.map(|value| {
            i16::try_from(value)
                .ok()
                .zip(i16::try_from(value + MESH_UNIT).ok())
        }) {
            [Some((x, _)), Some((y, _)), Some((z, _))] => {
                self.push_stored(palette_index, CROSS_TEXTURE, StoredQuad::Cross([x, y, z]))
            }
            _ => self.overflow = true,
        }
    }

    fn add_box(
        &mut self,
        lookup: &impl CellSource,
        cell: [i32; 3],
        palette_index: u32,
        shape_box: ShapeBox,
    ) {
        let base = self.local(cell);
        let min = [
            i32::from(shape_box[0]),
            i32::from(shape_box[1]),
            i32::from(shape_box[2]),
        ];
        let max = [
            i32::from(shape_box[3]),
            i32::from(shape_box[4]),
            i32::from(shape_box[5]),
        ];
        for direction in DIRECTIONS {
            let (normal_axis, u_axis, v_axis) = plane_axes(direction);
            let positive = is_positive(direction);
            let plane = if positive {
                max[normal_axis]
            } else {
                min[normal_axis]
            };
            let on_boundary = if positive { plane == 16 } else { plane == 0 };
            if on_boundary {
                let offset = direction_offset(direction);
                if lookup.occludes(
                    &self.prepared,
                    [
                        cell[0] + offset[0],
                        cell[1] + offset[1],
                        cell[2] + offset[2],
                    ],
                ) {
                    continue;
                }
            }
            self.push_rect(
                palette_index,
                direction,
                [
                    base[normal_axis] + plane,
                    base[u_axis] + min[u_axis],
                    base[v_axis] + min[v_axis],
                ],
                [max[u_axis] - min[u_axis], max[v_axis] - min[v_axis]],
                pack_light([3; 4]),
            );
        }
    }

    /// Merge cube faces and produce GPU buffers.
    pub fn finish(mut self) -> Result<VoxelMesh, VoxelMeshError> {
        if let Some(mut dense) = self.dense.take() {
            for direction in DIRECTIONS {
                self.merge_dense(direction, &mut dense);
            }
            dense.give_back();
        }
        let faces = std::mem::take(&mut self.faces);
        // Planes run in (direction, slice) order. The merge mask is all
        // empty again after each plane, so one buffer serves every plane.
        let packed = self.max_face_palette <= PACKED_PALETTE_MAX;
        let mut mask = Vec::<u32>::new();
        let mut wide_mask = Vec::<u64>::new();
        for (direction, planes) in DIRECTIONS.into_iter().zip(&faces) {
            for (fixed, plane) in planes.iter() {
                if packed {
                    self.merge_plane(direction, fixed, plane, &mut mask);
                } else {
                    self.merge_plane(direction, fixed, plane, &mut wide_mask);
                }
            }
        }
        self.emit()
    }

    fn merge_plane<C: MaskCell>(
        &mut self,
        direction: FaceDirection,
        fixed: i32,
        faces: &[UnitFace],
        mask: &mut Vec<C>,
    ) {
        let Some(first) = faces.first() else {
            return;
        };
        let (mut min_u, mut max_u, mut min_v, mut max_v) = (first.u, first.u, first.v, first.v);
        for face in faces {
            min_u = min_u.min(face.u);
            max_u = max_u.max(face.u);
            min_v = min_v.min(face.v);
            max_v = max_v.max(face.v);
        }
        let width = (max_u - min_u + 1) as usize;
        let height = (max_v - min_v + 1) as usize;
        let len = width * height;
        if mask.len() < len {
            mask.resize(len, C::EMPTY);
        }
        let mask = &mut mask[..len];
        for face in faces {
            mask[(face.u - min_u) as usize * height + (face.v - min_v) as usize] =
                C::pack(face.palette_index, face.light);
        }
        let (normal_axis, _, _) = plane_axes(direction);
        let plane =
            (fixed + i32::from(is_positive(direction)) - self.origin[normal_axis]) * MESH_UNIT;
        for u in 0..width {
            let row_start = u * height;
            let mut v = 0;
            while v < height {
                let key = mask[row_start + v];
                if key == C::EMPTY {
                    v += 1;
                    continue;
                }
                let light = key.light();
                // Lighting interpolates across a merged quad. Extend only
                // along axes where it is constant.
                let v_uniform = light[0] == light[2] && light[1] == light[3];
                let u_uniform = light[0] == light[1] && light[2] == light[3];
                let mut span_v = 1;
                if v_uniform {
                    while v + span_v < height && mask[row_start + v + span_v] == key {
                        span_v += 1;
                    }
                }
                let mut span_u = 1;
                if u_uniform {
                    'extend: while u + span_u < width {
                        let next_row = (u + span_u) * height + v;
                        for offset in 0..span_v {
                            if mask[next_row + offset] != key {
                                break 'extend;
                            }
                        }
                        span_u += 1;
                    }
                }
                if span_u == 1 && span_v == 1 {
                    mask[row_start + v] = C::EMPTY;
                } else {
                    for du in 0..span_u {
                        let clear_start = (u + du) * height + v;
                        mask[clear_start..clear_start + span_v].fill(C::EMPTY);
                    }
                }
                self.push_merged(
                    direction,
                    plane,
                    [min_u + u as i32, min_v + v as i32],
                    [span_u, span_v],
                    key,
                );
                v += span_v;
            }
        }
    }

    /// Emit one greedy quad starting at cell `(u, v)` of a plane.
    fn push_merged(
        &mut self,
        direction: FaceDirection,
        plane: i32,
        start: [i32; 2],
        span: [usize; 2],
        key: impl MaskCell,
    ) {
        let (_, u_axis, v_axis) = plane_axes(direction);
        let light = key.light();
        let u0 = (start[0] - self.origin[u_axis]) * MESH_UNIT;
        let v0 = (start[1] - self.origin[v_axis]) * MESH_UNIT;
        // Corner order A(0,0) B(1,0) C(1,1) D(0,1) → light indices 0,1,3,2.
        self.push_rect(
            key.palette_index(),
            direction,
            [plane, u0, v0],
            [span[0] as i32 * MESH_UNIT, span[1] as i32 * MESH_UNIT],
            pack_light([light[0], light[1], light[3], light[2]]),
        );
    }

    /// [`Self::merge_plane`] over dense planes: the same scan order and
    /// spans, visiting only occupied cells through the row bits.
    fn merge_dense(&mut self, direction: FaceDirection, planes: &mut DensePlanes) {
        let (normal_axis, u_axis, v_axis) = plane_axes(direction);
        let [slices, rows, columns] = [normal_axis, u_axis, v_axis].map(|axis| planes.size[axis]);
        let d = direction as usize;
        // Occupied rows in (slice, u) order, as a full scan would visit them.
        for word_index in 0..(slices * rows).div_ceil(64) {
            let mut word = std::mem::take(&mut planes.occupied[d][word_index]);
            while word != 0 {
                let row_index = word_index * 64 + word.trailing_zeros() as usize;
                word &= word - 1;
                let (slice, u) = (row_index / rows, row_index % rows);
                let fixed = planes.min[normal_axis] + slice as i32;
                let plane = (fixed + i32::from(is_positive(direction)) - self.origin[normal_axis])
                    * MESH_UNIT;
                let first_row = slice * rows;
                loop {
                    let bits = planes.rows[d][first_row + u];
                    if bits == 0 {
                        break;
                    }
                    let v = bits.trailing_zeros() as usize;
                    let keys = &planes.keys[d];
                    let key_at = |u: usize, v: usize| keys[(first_row + u) * columns + v];
                    let key = key_at(u, v);
                    // `merge_plane`'s questions on the packed light.
                    let light = key >> 24;
                    let v_uniform = (light ^ light >> 4) & 0b1111 == 0;
                    let u_uniform = (light ^ light >> 2) & 0b11_0011 == 0;
                    let mut span_v = 1;
                    if v_uniform {
                        while v + span_v < columns
                            && bits >> (v + span_v) & 1 != 0
                            && key_at(u, v + span_v) == key
                        {
                            span_v += 1;
                        }
                    }
                    let span_bits = (u64::MAX >> (64 - span_v)) << v;
                    let mut span_u = 1;
                    if u_uniform {
                        'extend: while u + span_u < rows {
                            if planes.rows[d][first_row + u + span_u] & span_bits != span_bits {
                                break;
                            }
                            for offset in 0..span_v {
                                if key_at(u + span_u, v + offset) != key {
                                    break 'extend;
                                }
                            }
                            span_u += 1;
                        }
                    }
                    for row in &mut planes.rows[d][first_row + u..first_row + u + span_u] {
                        *row &= !span_bits;
                    }
                    self.push_merged(
                        direction,
                        plane,
                        [planes.min[u_axis] + u as i32, planes.min[v_axis] + v as i32],
                        [span_u, span_v],
                        key,
                    );
                }
            }
        }
    }

    fn emit(self) -> Result<VoxelMesh, VoxelMeshError> {
        if self.overflow {
            return Err(VoxelMeshError::Overflow { what: "position" });
        }
        // Groups in key order; keys are unique per slot. Every quad keeps
        // its compact storage: a key holding both rectangles and crossed
        // plants becomes two groups (rectangles first), so renderers can
        // upload one record per quad without expanding vertices.
        let mut order: Vec<u32> = (0..self.quads.len() as u32).collect();
        order.sort_unstable_by_key(|&slot| self.quads[slot as usize]);
        // Counting sort by slot: each group's quads keep insertion order.
        fn by_group<T: Copy>(
            stored: &[(u32, T)],
            order: &[u32],
            slots: usize,
        ) -> (Vec<T>, Vec<u32>) {
            let mut counts = vec![0u32; slots];
            for &(slot, _) in stored {
                counts[slot as usize] += 1;
            }
            let mut starts = vec![0u32; slots];
            let mut next = 0;
            for &slot in order {
                starts[slot as usize] = next;
                next += counts[slot as usize];
            }
            let Some(&(_, any)) = stored.first() else {
                return (Vec::new(), counts);
            };
            let mut sorted = vec![any; stored.len()];
            for &(slot, quad) in stored {
                let start = &mut starts[slot as usize];
                sorted[*start as usize] = quad;
                *start += 1;
            }
            (sorted, counts)
        }
        let slots = self.quads.len();
        let (rects, rect_counts) = by_group(&self.stored_rects, &order, slots);
        let (crosses, cross_counts) = by_group(&self.stored_crosses, &order, slots);
        let mut mesh = VoxelMesh {
            rects,
            crosses,
            positions: Vec::new(),
            faces: Vec::new(),
            groups: Vec::new(),
            model_instances: self.model_instances,
        };
        let mut first_vertex = 0;
        for &slot in &order {
            let key = self.quads[slot as usize];
            let material_class = (key >> 40) as u8;
            let palette_index = (key >> 8) as u32;
            let direction = DIRECTIONS[(key & 0xff) as usize];
            let color = self
                .palette
                .get(palette_index as usize)
                .map_or(0x80_80_80, |block| fallback_color(&block.name));
            for (storage, vertex_count) in [
                (QuadStorage::Rects, rect_counts[slot as usize] * 4),
                (QuadStorage::Crosses, cross_counts[slot as usize] * 16),
            ] {
                if vertex_count == 0 {
                    continue;
                }
                mesh.groups.push(VoxelMeshGroup {
                    palette_index,
                    direction,
                    material_class,
                    color,
                    first_vertex,
                    vertex_count,
                    storage,
                });
                first_vertex += vertex_count;
            }
        }
        Ok(mesh)
    }
}

/// Order rectangle corners counter-clockwise as seen from outside.
fn oriented(direction: FaceDirection, corners: [[i32; 3]; 4], light: [u8; 4]) -> MeshQuad {
    let normal = direction;
    // A,B,C,D follow +u then +v. (u × v) points along +x, -y and +z for the
    // three plane families; flip the remaining directions.
    if matches!(
        direction,
        FaceDirection::East | FaceDirection::Down | FaceDirection::South
    ) {
        MeshQuad {
            corners,
            light,
            normal,
        }
    } else {
        MeshQuad {
            corners: [corners[0], corners[3], corners[2], corners[1]],
            light: [light[0], light[3], light[2], light[1]],
            normal,
        }
    }
}

/// A quad as the mesher keeps it until [`VoxelMesher::finish`].
#[derive(Debug, Clone, Copy)]
enum StoredQuad {
    Rect(QuadRect),
    /// A whole crossed plant: four quads.
    Cross([i16; 3]),
}

/// One quad in output form: four `i16` corners and their face bytes.
#[derive(Debug, Clone, Copy)]
struct PackedQuad {
    positions: [i16; 12],
    faces: [u8; 4],
}

impl PackedQuad {
    /// `None` when a corner leaves the `i16` range.
    fn new(texture: FaceDirection, quad: &MeshQuad) -> Option<Self> {
        // Every quad is drawn as 0-1-2, 0-2-3. Split along the brighter
        // diagonal to avoid anisotropic AO artifacts by starting at the
        // second corner.
        let light = quad.light;
        let first = usize::from(
            u16::from(light[0]) + u16::from(light[2]) > u16::from(light[1]) + u16::from(light[3]),
        );
        let mut packed = Self {
            positions: [0; 12],
            faces: [0; 4],
        };
        for index in 0..4 {
            let corner = (first + index) % 4;
            for axis in 0..3 {
                packed.positions[index * 3 + axis] =
                    i16::try_from(quad.corners[corner][axis]).ok()?;
            }
            packed.faces[index] = pack_vertex_face(texture, quad.normal, light[corner]);
        }
        Some(packed)
    }
}

/// One column of [`VoxelMesher::add_cubes_in_column`].
struct ColumnCubes {
    /// Occluders of the 3×3 column neighborhood, `[dx + 1][dz + 1]`.
    near: [[u64; 3]; 3],
    mask: u64,
    /// Non-occluding cubes in `mask`.
    translucent: u64,
    /// Flat index of row 0.
    base: usize,
    /// World cell of row 0.
    world: [i32; 3],
}

impl ColumnCubes {
    /// Occluders at `offset` from each row: bit `y` describes row
    /// `y + offset[1]` of the neighboring column.
    #[inline(always)]
    fn around(&self, offset: [i32; 3]) -> u64 {
        let bits = self.near[(offset[0] + 1) as usize][(offset[2] + 1) as usize];
        match offset[1] {
            1 => bits >> 1,
            -1 => bits << 1,
            _ => bits,
        }
    }
}

/// Cube faces of a bounded box. Per direction, one merge key per cell face
/// in `[slice][u][v]` order plus a bit per `(slice, u)` row marking occupied
/// `v` cells. Rows are authoritative, so keys are never cleared, and a merge
/// leaves every row empty for the next mesher on this thread.
#[derive(Default)]
struct DensePlanes {
    min: [i32; 3],
    size: [usize; 3],
    keys: [Vec<u32>; 6],
    rows: [Vec<u64>; 6],
    /// One bit per `(slice, u)` row that may hold faces, so merging skips
    /// the many empty rows; cleared by the merge.
    occupied: [Vec<u64>; 6],
}

/// Largest box, in cells, kept as dense planes (six 1 MiB key tables).
const MAX_DENSE_FACE_CELLS: usize = 1 << 18;
/// Largest dense planes kept for reuse per thread: one world render section
/// (64×32×64 cells, six 512 KiB key tables).
const MAX_RETAINED_FACE_CELLS: usize = 64 * 32 * 64;

thread_local! {
    static DENSE_PLANES: std::cell::RefCell<Option<Box<DensePlanes>>> =
        const { std::cell::RefCell::new(None) };
}

impl DensePlanes {
    /// Reuse this thread's buffers for `min..max`, or `None` when the box is
    /// empty, too large, or wider than 64 cells along a plane's `v` axis.
    fn take(min: [i32; 3], max: [i32; 3]) -> Option<Box<Self>> {
        let size = [0, 1, 2].map(|axis| {
            usize::try_from(i64::from(max[axis]) - i64::from(min[axis]))
                .ok()
                .filter(|&len| len > 0)
        });
        let size = [size[0]?, size[1]?, size[2]?];
        if DIRECTIONS
            .iter()
            .any(|&direction| size[plane_axes(direction).2] > 64)
            || size
                .iter()
                .try_fold(1usize, |cells, &len| cells.checked_mul(len))?
                > MAX_DENSE_FACE_CELLS
        {
            return None;
        }
        let mut planes = DENSE_PLANES
            .with(|cached| cached.borrow_mut().take())
            .unwrap_or_default();
        planes.min = min;
        planes.size = size;
        for direction in DIRECTIONS {
            let (normal_axis, u_axis, v_axis) = plane_axes(direction);
            let rows = size[normal_axis] * size[u_axis];
            let d = direction as usize;
            debug_assert!(planes.rows[d].iter().all(|&row| row == 0));
            debug_assert!(planes.occupied[d].iter().all(|&word| word == 0));
            if planes.rows[d].len() < rows {
                planes.rows[d].resize(rows, 0);
            }
            if planes.occupied[d].len() < rows.div_ceil(64) {
                planes.occupied[d].resize(rows.div_ceil(64), 0);
            }
            if planes.keys[d].len() < rows * size[v_axis] {
                planes.keys[d].resize(rows * size[v_axis], 0);
            }
        }
        Some(planes)
    }

    /// Return merged (empty) buffers for reuse on this thread. Reuse avoids
    /// faulting fresh pages in for every section; buffers grown past one world
    /// section are freed instead, so each thread retains at most about 3 MiB.
    fn give_back(self: Box<Self>) {
        let cells: usize = self.keys.iter().map(Vec::capacity).sum::<usize>() / 6;
        if cells <= MAX_RETAINED_FACE_CELLS {
            DENSE_PLANES.with(|cached| *cached.borrow_mut() = Some(self));
        }
    }

    /// Record a face, or `false` when `cell` lies outside the box.
    #[inline]
    fn push(&mut self, direction: FaceDirection, cell: [i32; 3], key: u32) -> bool {
        let mut local = [0usize; 3];
        for axis in 0..3 {
            let offset = cell[axis].wrapping_sub(self.min[axis]) as u32 as usize;
            if offset >= self.size[axis] {
                return false;
            }
            local[axis] = offset;
        }
        let (normal_axis, u_axis, v_axis) = plane_axes(direction);
        let row = local[normal_axis] * self.size[u_axis] + local[u_axis];
        let d = direction as usize;
        self.rows[d][row] |= 1 << local[v_axis];
        self.occupied[d][row / 64] |= 1 << (row % 64);
        self.keys[d][row * self.size[v_axis] + local[v_axis]] = key;
        true
    }

    /// Record the faces at rows `faces` (bit y is `world + (0, y, 0)`) of one
    /// column, as [`Self::push`] would face by face, with one bounds check.
    /// `false`, recording nothing, when a face lies outside the box.
    #[inline(always)]
    fn push_column(
        &mut self,
        direction: FaceDirection,
        world: [i32; 3],
        mut faces: u64,
        key_at: impl Fn(u32) -> u32,
    ) -> bool {
        if faces == 0 {
            return true;
        }
        let x = world[0].wrapping_sub(self.min[0]) as u32 as usize;
        let z = world[2].wrapping_sub(self.min[2]) as u32 as usize;
        let first = i64::from(world[1]) - i64::from(self.min[1]);
        let low = first + i64::from(faces.trailing_zeros());
        let high = first + i64::from(63 - faces.leading_zeros());
        if x >= self.size[0] || z >= self.size[2] || low < 0 || high >= self.size[1] as i64 {
            return false;
        }
        let first = first as isize;
        let d = direction as usize;
        let (normal_axis, u_axis, v_axis) = plane_axes(direction);
        if v_axis == 1 {
            // North/south: the column is one plane row along v.
            let row = z * self.size[u_axis] + x;
            let shifted = if first >= 0 {
                faces << first
            } else {
                faces >> -first
            };
            self.rows[d][row] |= shifted;
            self.occupied[d][row / 64] |= 1 << (row % 64);
            let keys = &mut self.keys[d][row * self.size[1]..(row + 1) * self.size[1]];
            while faces != 0 {
                let y = faces.trailing_zeros();
                faces &= faces - 1;
                keys[(y as isize + first) as usize] = key_at(y);
            }
            return true;
        }
        let local_v = [x, 0, z][v_axis];
        let size_u = self.size[u_axis];
        let size_v = self.size[v_axis];
        while faces != 0 {
            let y = faces.trailing_zeros();
            faces &= faces - 1;
            let local = [x, (y as isize + first) as usize, z];
            let row = local[normal_axis] * size_u + local[u_axis];
            self.rows[d][row] |= 1 << local_v;
            self.occupied[d][row / 64] |= 1 << (row % 64);
            self.keys[d][row * size_v + local_v] = key_at(y);
        }
        true
    }
}

/// Mesh every block in `min..max` (exclusive) from a dense lookup. The
/// lookup may reach one cell outside the range for culling and lighting.
/// `pick` receives each visible block.
pub fn mesh_dense_region(
    lookup: &impl VoxelLookup,
    palette: &[McStructureBlock],
    min: [i32; 3],
    max: [i32; 3],
    mut pick: impl FnMut([i32; 3], u32),
) -> Result<VoxelMesh, VoxelMeshError> {
    let prepared = &PreparedVoxelPalette::new(palette);
    let size =
        [0, 1, 2].map(|axis| (i64::from(max[axis]) - i64::from(min[axis]) + 2).max(0) as usize);
    if size[1] <= 64 && size.iter().all(|&len| len > 2) {
        return mesh_column_region(lookup, palette, prepared, min, size, pick);
    }
    let cells = DenseCells::new(lookup, prepared, min, max);
    let mut mesher = VoxelMesher::with_prepared(palette, prepared, min);
    mesher.bound_faces(min, max);
    for x in min[0]..max[0] {
        for y in min[1]..max[1] {
            for z in min[2]..max[2] {
                let Some(palette_index) = cells.palette_at([x, y, z]) else {
                    continue;
                };
                if mesher.add_dense_block(&cells, [x, y, z], palette_index) {
                    pick([x, y, z], palette_index);
                }
            }
        }
    }
    mesher.finish()
}

/// [`mesh_dense_region`] for regions at most 62 cells tall: the halo volume is
/// read once in column order, cubes are meshed a column at a time, and every
/// other block, then picking, follows in the same `x, y, z` order as the
/// per-cell path.
fn mesh_column_region(
    lookup: &impl VoxelLookup,
    palette: &[McStructureBlock],
    prepared: &PreparedVoxelPalette,
    min: [i32; 3],
    size: [usize; 3],
    pick: impl FnMut([i32; 3], u32),
) -> Result<VoxelMesh, VoxelMeshError> {
    let halo = min.map(|value| value - 1);
    let mut cells = Vec::with_capacity(size[0] * size[1] * size[2]);
    for x in 0..size[0] as i32 {
        for z in 0..size[2] as i32 {
            for y in 0..size[1] as i32 {
                cells.push(
                    lookup
                        .palette_at(halo[0] + x, halo[1] + y, halo[2] + z)
                        .unwrap_or(NO_CELL),
                );
            }
        }
    }
    mesh_dense_cells(&cells, palette, prepared, min, size, pick)
}

/// [`mesh_dense_region`] over cells already laid out: `cells` holds the region
/// `min..min + size - 2` plus a one-cell halo, in x, z, y order (y fastest),
/// with `u32::MAX` for air. `size[1]` is at most 64 and every size above 2.
pub fn mesh_dense_cells(
    cells: &[u32],
    palette: &[McStructureBlock],
    prepared: &PreparedVoxelPalette,
    min: [i32; 3],
    size: [usize; 3],
    pick: impl FnMut([i32; 3], u32),
) -> Result<VoxelMesh, VoxelMeshError> {
    dense_cells::<true>(cells, palette, prepared, min, size, pick)
}

/// [`mesh_dense_cells`] for callers that need no picks: visible plain cubes
/// then cost nothing after their column is meshed.
pub fn mesh_dense_cells_unpicked(
    cells: &[u32],
    palette: &[McStructureBlock],
    prepared: &PreparedVoxelPalette,
    min: [i32; 3],
    size: [usize; 3],
) -> Result<VoxelMesh, VoxelMeshError> {
    dense_cells::<false>(cells, palette, prepared, min, size, |_, _| {})
}

fn dense_cells<const PICKS: bool>(
    cells: &[u32],
    palette: &[McStructureBlock],
    prepared: &PreparedVoxelPalette,
    min: [i32; 3],
    size: [usize; 3],
    mut pick: impl FnMut([i32; 3], u32),
) -> Result<VoxelMesh, VoxelMeshError> {
    assert!(size[1] <= 64 && size.iter().all(|&len| len > 2));
    assert_eq!(cells.len(), size[0] * size[1] * size[2]);
    let halo = min.map(|value| value - 1);
    let mut mesher = VoxelMesher::with_prepared(palette, prepared, min);
    mesher.bound_faces(
        min,
        [0, 1, 2].map(|axis| halo[axis] + size[axis] as i32 - 1),
    );
    let volume = mesher.dense_volume(cells, halo, size);
    let rows = interior_rows(size[1]);
    let columns = size[0] * size[2];
    let (mut visible, mut slow) = (vec![0u64; columns], vec![0u64; columns]);
    let mut model_count = 0usize;
    for x in 1..size[0] - 1 {
        for z in 1..size[2] - 1 {
            let column = volume.column(x, z);
            let cubes = volume.cubes(column) & rows;
            let models = cubes & volume.models(column);
            model_count += models.count_ones() as usize;
            slow[column] = volume.present(column) & rows & !cubes;
            visible[column] = if cubes != 0 {
                mesher.add_cubes_in_column(&volume, column, cubes) | models
            } else {
                0
            };
        }
    }
    if model_count != 0 {
        mesher.reserve_model_instances(model_count);
    }
    for x in 1..size[0] - 1 {
        let first = volume.column(x, 1);
        // Without picks only cells meshed one by one and model candidates
        // need this pass.
        let used = (first..first + size[2] - 2).fold(0, |used, column| {
            used | slow[column]
                | if PICKS {
                    visible[column]
                } else {
                    visible[column] & volume.models(column)
                }
        });
        for y in 1..size[1] - 1 {
            if used & 1 << y == 0 {
                continue;
            }
            for z in 1..size[2] - 1 {
                let column = volume.column(x, z);
                let cell = [halo[0] + x as i32, halo[1] + y as i32, halo[2] + z as i32];
                let palette_index = cells[column * size[1] + y];
                let bit = 1u64 << y;
                if visible[column] & bit != 0 {
                    // Model-candidate cubes mesh with the column; their
                    // instances are kept even when every face is hidden.
                    if model_count != 0 && volume.models(column) & bit != 0 {
                        mesher.add_model_instance(cell, palette_index);
                    }
                    if PICKS {
                        pick(cell, palette_index);
                    }
                } else if slow[column] & bit != 0
                    && mesher.add_block_in_volume(&volume, cell, palette_index)
                {
                    pick(cell, palette_index);
                }
            }
        }
    }
    mesher.finish()
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The texture axes `project_uv` gives each face, checked in as the
    /// fixture the browser's one UV helper is tested against
    /// (`apps/ide/app/features/shared/blockUv.test.ts`).
    #[test]
    fn project_uv_fixture_matches_the_mesher() {
        let faces = [
            ("west", FaceDirection::West),
            ("east", FaceDirection::East),
            ("down", FaceDirection::Down),
            ("up", FaceDirection::Up),
            ("north", FaceDirection::North),
            ("south", FaceDirection::South),
        ];
        let units = [[1, 0, 0], [0, 1, 0], [0, 0, 1]];
        let mut table = serde_json::Map::new();
        for (name, face) in faces {
            let projected = units.map(|unit| project_uv(face, unit));
            table.insert(
                name.into(),
                serde_json::json!({
                    "u": projected.map(|uv| uv[0]),
                    "v": projected.map(|uv| uv[1]),
                }),
            );
        }
        let expected = serde_json::to_string_pretty(&table).unwrap() + "\n";
        assert_eq!(
            include_str!("../tests/fixtures/project_uv.json"),
            expected,
            "update crates/bedrock_formats/tests/fixtures/project_uv.json to this table"
        );
    }

    #[test]
    fn gathered_palettes_classify_as_new_ones() {
        let palette: Vec<_> = [
            "minecraft:stone",
            "minecraft:air",
            "minecraft:water",
            "minecraft:oak_leaves",
            "minecraft:short_grass",
            "minecraft:oak_door",
            "minecraft:glass",
        ]
        .map(block)
        .to_vec();
        let prepared = PreparedVoxelPalette::new(&palette);
        let picks = [6u32, 0, 0, 3, 5, 1, 2, 4];
        let picked: Vec<_> = picks
            .iter()
            .map(|&index| palette[index as usize].clone())
            .collect();
        let gathered = prepared.gather(&picks);
        let expected = PreparedVoxelPalette::new(&picked);
        assert_eq!(gathered.air, expected.air);
        assert_eq!(gathered.occludes, expected.occludes);
        assert_eq!(gathered.shapes, expected.shapes);
        assert_eq!(gathered.translucent, expected.translucent);
        assert_eq!(gathered.model_candidates, expected.model_candidates);
        assert_eq!(gathered.cell_flags, expected.cell_flags);
    }

    fn block(name: &str) -> McStructureBlock {
        McStructureBlock {
            name: name.into(),
            states: Default::default(),
            version: 0,
        }
    }

    fn dense(cells: &'static [([i32; 3], u32)]) -> impl Fn(i32, i32, i32) -> Option<u32> {
        move |x, y, z| {
            cells
                .iter()
                .find(|(cell, _)| *cell == [x, y, z])
                .map(|(_, palette)| *palette)
        }
    }

    #[test]
    fn single_cube_emits_six_lit_faces() {
        let palette = [block("minecraft:stone")];
        let lookup = dense(&[([0, 0, 0], 0)]);
        let mesh = mesh_dense_region(&lookup, &palette, [0, 0, 0], [1, 1, 1], |_, _| {}).unwrap();
        assert_eq!(mesh.index_count(), 36);
        let (positions, faces) = mesh.vertices().unwrap();
        assert!(faces.iter().all(|face| face >> 6 == 3));
        assert!(positions.iter().all(|value| *value == 0 || *value == 16));
    }

    #[test]
    fn flat_floor_merges_into_one_quad_per_side() {
        static CELLS: [([i32; 3], u32); 16] = {
            let mut cells = [([0, 0, 0], 0); 16];
            let mut index = 0;
            while index < 16 {
                cells[index] = ([(index % 4) as i32, 0, (index / 4) as i32], 0);
                index += 1;
            }
            cells
        };
        let palette = [block("minecraft:stone")];
        let lookup = dense(&CELLS);
        let mesh = mesh_dense_region(&lookup, &palette, [0, 0, 0], [4, 1, 4], |_, _| {}).unwrap();
        assert_eq!(mesh.index_count(), 6 * 6);
    }

    #[test]
    fn wall_darkens_the_adjacent_floor_corners() {
        let palette = [block("minecraft:stone")];
        let lookup = dense(&[([0, 0, 0], 0), ([1, 1, 0], 0)]);
        let mut mesher = VoxelMesher::new(&palette, [0, 0, 0]);
        mesher.add_cube_face(&lookup, [0, 0, 0], 0, FaceDirection::Up);
        let face = mesher.faces[FaceDirection::Up as usize]
            .iter()
            .next()
            .unwrap()
            .1[0];
        // Corners on the +x edge (u offset 1) touch the wall.
        assert_eq!(face.light[1], 2);
        assert_eq!(face.light[3], 2);
        assert_eq!(face.light[0], 3);
    }

    fn unit_face(u: i32) -> UnitFace {
        UnitFace {
            u,
            v: 0,
            palette_index: 0,
            light: [3; 4],
        }
    }

    fn plane_slices(planes: &FacePlanes) -> Vec<(i32, Vec<i32>)> {
        planes
            .iter()
            .map(|(slice, faces)| (slice, faces.iter().map(|face| face.u).collect()))
            .collect()
    }

    #[test]
    fn decreasing_slice_pushes_grow_the_table_geometrically() {
        let mut planes = FacePlanes::default();
        let mut growths = 0;
        for slice in (-1000..=1000).rev() {
            let before = planes.planes.len();
            planes.push(slice, unit_face(slice));
            if planes.planes.len() != before {
                growths += 1;
            }
        }
        assert!(planes.sparse.is_none());
        // Each prepend at least doubles the table.
        assert!(growths <= 16, "{growths} growths");
        assert!(planes.planes.len() <= 2 * 2001);
        let expected: Vec<_> = (-1000..=1000).map(|slice| (slice, vec![slice])).collect();
        assert_eq!(plane_slices(&planes), expected);
    }

    #[test]
    fn far_apart_slices_switch_to_a_sparse_table() {
        let mut planes = FacePlanes::default();
        planes.reserve(i32::MIN, i32::MAX);
        assert!(planes.planes.is_empty());
        for (slice, u) in [
            (5, 0),
            (3, 1),
            (i32::MAX, 2),
            (5, 3),
            (i32::MIN, 4),
            (-70_000, 5),
        ] {
            planes.push(slice, unit_face(u));
        }
        assert!(planes.sparse.is_some());
        assert!(planes.planes.is_empty());
        assert_eq!(
            plane_slices(&planes),
            [
                (i32::MIN, vec![4]),
                (-70_000, vec![5]),
                (3, vec![1]),
                (5, vec![0, 3]),
                (i32::MAX, vec![2]),
            ]
        );

        // Growing down near `i32::MIN` must not wrap the base.
        let mut low = FacePlanes::default();
        low.push(i32::MIN + 10, unit_face(0));
        low.push(i32::MIN + 2, unit_face(1));
        low.push(i32::MIN, unit_face(2));
        assert!(low.sparse.is_none());
        assert_eq!(
            plane_slices(&low),
            [
                (i32::MIN, vec![2]),
                (i32::MIN + 2, vec![1]),
                (i32::MIN + 10, vec![0])
            ]
        );
    }

    #[test]
    fn mask_cells_round_trip_palette_and_light() {
        for (palette_index, light) in [(0, [0, 1, 2, 3]), (PACKED_PALETTE_MAX, [3, 2, 1, 0])] {
            let packed = <u32 as MaskCell>::pack(palette_index, light);
            assert_ne!(packed, 0);
            assert_eq!(MaskCell::palette_index(packed), palette_index);
            assert_eq!(MaskCell::light(packed), light);
        }
        let wide = <u64 as MaskCell>::pack(u32::MAX, [3, 0, 3, 1]);
        assert_eq!(MaskCell::palette_index(wide), u32::MAX);
        assert_eq!(MaskCell::light(wide), [3, 0, 3, 1]);
    }

    #[test]
    fn palette_indices_beyond_the_packed_range_still_merge() {
        let palette = [block("minecraft:stone")];
        let air = |_: i32, _: i32, _: i32| None;
        let index = PACKED_PALETTE_MAX + 7;
        let mut mesher = VoxelMesher::new(&palette, [0, 0, 0]);
        mesher.add_cube_face(&air, [0, 0, 0], index, FaceDirection::Up);
        mesher.add_cube_face(&air, [1, 0, 0], index, FaceDirection::Up);
        let mesh = mesher.finish().unwrap();
        assert_eq!(mesh.index_count(), 6);
        assert_eq!(mesh.groups[0].palette_index, index);
    }

    #[test]
    fn plants_do_not_hide_the_block_below() {
        let palette = [block("minecraft:grass_block"), block("minecraft:poppy")];
        let lookup = dense(&[([0, 0, 0], 0), ([0, 1, 0], 1)]);
        let mesh = mesh_dense_region(&lookup, &palette, [0, 0, 0], [1, 2, 1], |_, _| {}).unwrap();
        // Six cube faces plus four crossed-plane windings.
        assert_eq!(mesh.index_count(), 6 * 6 + 4 * 6);
    }

    #[test]
    fn slabs_use_half_height_geometry() {
        let palette = [block("minecraft:oak_slab")];
        let lookup = dense(&[([0, 0, 0], 0)]);
        let mesh = mesh_dense_region(&lookup, &palette, [0, 0, 0], [1, 1, 1], |_, _| {}).unwrap();
        let max_y = mesh
            .vertices()
            .unwrap()
            .0
            .chunks(3)
            .map(|p| p[1])
            .max()
            .unwrap();
        assert_eq!(max_y, 8);
    }

    #[test]
    fn custom_models_keep_candidates_when_their_fallback_is_fully_hidden() {
        let palette = [block("demo:lantern"), block("minecraft:stone")];
        let lookup = |x: i32, y: i32, z: i32| Some(u32::from([x, y, z] != [0, 0, 0]));
        let mut picks = Vec::new();
        let mesh = mesh_dense_region(&lookup, &palette, [0, 0, 0], [1, 1, 1], |cell, index| {
            picks.push((cell, index))
        })
        .unwrap();
        assert!(mesh.index_count() == 0);
        assert!(!mesh.is_empty());
        assert_eq!(
            mesh.model_instances,
            [VoxelModelInstance {
                x: 0,
                y: 0,
                z: 0,
                palette_index: 0
            }]
        );
        assert_eq!(picks, [([0, 0, 0], 0)]);
    }

    #[test]
    fn special_models_use_local_block_units_without_hiding_neighbor_faces() {
        let palette = [
            block("minecraft:stone"),
            block("demo:oak_stairs"),
            block("minecraft:wooden_door"),
        ];
        let lookup = dense(&[([4, -2, 8], 0), ([5, -2, 8], 1), ([6, -2, 8], 2)]);
        let mesh = mesh_dense_region(&lookup, &palette, [4, -2, 8], [7, -1, 9], |_, _| {}).unwrap();
        assert_eq!(
            block_shape(&palette[1]),
            BlockShape::Cube { occludes: false }
        );
        assert!(mesh
            .groups
            .iter()
            .any(|group| group.palette_index == 0 && group.direction == FaceDirection::East));
        assert_eq!(
            mesh.model_instances,
            [
                VoxelModelInstance {
                    x: 1,
                    y: 0,
                    z: 0,
                    palette_index: 1
                },
                VoxelModelInstance {
                    x: 2,
                    y: 0,
                    z: 0,
                    palette_index: 2
                },
            ]
        );
    }

    #[test]
    fn column_cubes_match_the_per_cell_path() {
        let palette = [
            block("minecraft:stone"),
            block("minecraft:glass"),
            block("minecraft:water"),
            block("minecraft:short_grass"),
            block("minecraft:dirt"),
        ];
        let size = [7, 12, 6];
        let mut state = 0x2545_f491_4f6c_dd1du64;
        let cells: Vec<u32> = (0..size[0] * size[1] * size[2])
            .map(|_| {
                state ^= state << 13;
                state ^= state >> 7;
                state ^= state << 17;
                match state % 8 {
                    0..=2 => NO_CELL,
                    roll => (roll as u32 - 3).min(4),
                }
            })
            .collect();
        let min = [-3, 5, 10];
        let mesh = |columns: bool| {
            let mut mesher = VoxelMesher::new(&palette, min);
            let volume = mesher.dense_volume(&cells, min, size);
            let mut visible = Vec::new();
            for x in 1..size[0] - 1 {
                for z in 1..size[2] - 1 {
                    let column = volume.column(x, z);
                    let cubes = volume.cubes(column) & interior_rows(size[1]);
                    let mut shown = if columns {
                        mesher.add_cubes_in_column(&volume, column, cubes)
                    } else {
                        0
                    };
                    for y in 1..size[1] - 1 {
                        let palette_index = cells[column * size[1] + y];
                        let cell = [min[0] + x as i32, min[1] + y as i32, min[2] + z as i32];
                        if palette_index != NO_CELL
                            && (!columns || cubes & 1 << y == 0)
                            && mesher.add_block_in_volume(&volume, cell, palette_index)
                        {
                            shown |= 1 << y;
                        }
                    }
                    visible.push(shown);
                }
            }
            (mesher.finish().unwrap(), visible)
        };
        let (expected, expected_visible) = mesh(false);
        let (actual, actual_visible) = mesh(true);
        assert!(!expected.is_empty());
        assert_eq!(actual_visible, expected_visible);
        assert_eq!(actual, expected);
    }

    #[test]
    fn faces_outside_dense_bounds_fall_back_to_sparse_planes() {
        let palette = [block("minecraft:stone"), block("minecraft:glass")];
        let lookup = dense(&[
            ([0, 0, 0], 0),
            ([1, 0, 0], 0),
            ([1, 1, 0], 1),
            ([9, 0, 0], 0),
        ]);
        let mesh = |bounded: bool| {
            let mut mesher = VoxelMesher::new(&palette, [0, 0, 0]);
            if bounded {
                mesher.bound_faces([0, 0, 0], [4, 4, 4]);
                assert!(mesher.dense.is_some());
            }
            for (cell, palette_index) in [([0, 0, 0], 0), ([1, 0, 0], 0), ([1, 1, 0], 1)] {
                mesher.add_block(&lookup, cell, palette_index);
            }
            // Outside the bounds: every face moves to the sparse planes.
            mesher.add_block(&lookup, [9, 0, 0], 0);
            assert!(mesher.dense.is_none());
            mesher.finish().unwrap()
        };
        assert_eq!(mesh(true), mesh(false));
    }

    #[test]
    fn vertex_decoding_rejects_storage_that_disagrees_with_groups() {
        let palette = [block("minecraft:stone")];
        let lookup = dense(&[([0, 0, 0], 0)]);
        let mut mesh =
            mesh_dense_region(&lookup, &palette, [0, 0, 0], [1, 1, 1], |_, _| {}).unwrap();
        assert_eq!(mesh.vertices().unwrap().1.len(), 24);
        let mut short = mesh.clone();
        short.rects.pop();
        assert_eq!(short.vertices(), Err(VoxelMeshError::Storage));
        // A rectangle reaching past the i16 range cannot expand.
        mesh.rects[0].origin[1] = i16::MAX;
        mesh.rects[0].span[0] = 16;
        assert_eq!(
            mesh.vertices(),
            Err(VoxelMeshError::Overflow { what: "position" })
        );
    }
}
