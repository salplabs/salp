//! Little-endian primitives shared by the world and structure wire formats.

#[derive(Default)]
pub struct BinaryWriter {
    pub bytes: Vec<u8>,
}

impl BinaryWriter {
    pub fn align(&mut self, alignment: usize) {
        let padding = (alignment - self.bytes.len() % alignment) % alignment;
        self.bytes.resize(self.bytes.len() + padding, 0);
    }

    pub fn u8(&mut self, value: u8) {
        self.bytes.push(value);
    }

    pub fn i8(&mut self, value: i8) {
        self.bytes.push(value as u8);
    }

    pub fn u16(&mut self, value: u16) {
        self.bytes.extend_from_slice(&value.to_le_bytes());
    }

    pub fn i16(&mut self, value: i16) {
        self.bytes.extend_from_slice(&value.to_le_bytes());
    }

    pub fn i32(&mut self, value: i32) {
        self.bytes.extend_from_slice(&value.to_le_bytes());
    }

    pub fn i64(&mut self, value: i64) {
        self.bytes.extend_from_slice(&value.to_le_bytes());
    }

    pub fn u32(&mut self, value: u32) {
        self.bytes.extend_from_slice(&value.to_le_bytes());
    }

    pub fn u64(&mut self, value: u64) {
        self.bytes.extend_from_slice(&value.to_le_bytes());
    }

    pub fn f32(&mut self, value: f32) {
        self.bytes.extend_from_slice(&value.to_le_bytes());
    }

    pub fn f64(&mut self, value: f64) {
        self.bytes.extend_from_slice(&value.to_le_bytes());
    }
}

/// Count prefix for wire lists. Both wire formats reject lists that do not
/// fit a `u32`.
pub fn wire_count(value: usize) -> Option<u32> {
    u32::try_from(value).ok()
}

/// Borrowed GPU buffers shared by structure and world region wire formats.
pub struct VoxelMeshBuffers<'a> {
    pub rects: &'a [crate::QuadRect],
    pub crosses: &'a [[i16; 3]],
    pub positions: &'a [i16],
    pub faces: &'a [u8],
    pub groups: &'a [crate::VoxelMeshGroup],
    pub model_instances: &'a [crate::VoxelModelInstance],
}

impl<'a> From<&'a crate::VoxelMesh> for VoxelMeshBuffers<'a> {
    fn from(mesh: &'a crate::VoxelMesh) -> Self {
        Self {
            rects: &mesh.rects,
            crosses: &mesh.crosses,
            positions: &mesh.positions,
            faces: &mesh.faces,
            groups: &mesh.groups,
            model_instances: &mesh.model_instances,
        }
    }
}

/// Shared GPU-mesh layout used by world regions (`SWR9`) and structure
/// regions (`VSS7`/`VSP8`): material groups with their quad counts and
/// [`crate::QuadStorage`], the rectangles (`i16` origins, `u16` spans, `u8`
/// lights), the crossed plants' `i16` corners, then the other groups'
/// vertices (`i16` positions in block sixteenths and one packed face byte
/// each). Groups tile the rendered vertex stream in order. See
/// [`crate::VoxelMesh`].
pub fn write_voxel_mesh(
    writer: &mut BinaryWriter,
    mesh: VoxelMeshBuffers<'_>,
) -> Result<(), &'static str> {
    write_voxel_mesh_with_layout(writer, mesh).map(drop)
}

/// Positions before the first two-byte and four-byte padding in the mesh.
/// Once the output is aligned, subsequent fields of that alignment (or
/// smaller) have the same padding as in the original buffer.
#[derive(Debug, PartialEq, Eq)]
pub struct VoxelMeshLayout {
    rects: usize,
    runs: usize,
}

impl VoxelMeshLayout {
    /// Append the full buffer containing this mesh, including its prefix and
    /// suffix. The destination may have a different alignment.
    pub fn append(&self, writer: &mut BinaryWriter, bytes: &[u8]) {
        writer.bytes.extend_from_slice(&bytes[..self.rects]);
        writer.align(2);
        writer
            .bytes
            .extend_from_slice(&bytes[self.rects.next_multiple_of(2)..self.runs]);
        writer.align(4);
        writer
            .bytes
            .extend_from_slice(&bytes[self.runs.next_multiple_of(4)..]);
    }
}

/// Write the normal wire representation and remember where a cached copy
/// needs to be realigned when it is inserted into another response.
pub fn write_voxel_mesh_with_layout(
    writer: &mut BinaryWriter,
    mesh: VoxelMeshBuffers<'_>,
) -> Result<VoxelMeshLayout, &'static str> {
    let count = |writer: &mut BinaryWriter, len: usize, what: &'static str| {
        writer.u32(wire_count(len).ok_or(what)?);
        Ok::<(), &'static str>(())
    };
    let (mut rendered, mut rects, mut crosses, mut vertices) = (0u32, 0usize, 0usize, 0usize);
    for group in mesh.groups {
        if group.first_vertex != rendered || !group.vertex_count.is_multiple_of(4) {
            return Err("mesh groups do not tile the vertex stream");
        }
        rendered += group.vertex_count;
        let count = group.vertex_count as usize;
        match group.storage {
            crate::QuadStorage::Rects => rects += count / 4,
            crate::QuadStorage::Crosses if count.is_multiple_of(16) => crosses += count / 16,
            crate::QuadStorage::Crosses => return Err("mesh cross groups hold whole crosses"),
            crate::QuadStorage::Vertices => vertices += count,
        }
    }
    if rects != mesh.rects.len()
        || crosses != mesh.crosses.len()
        || vertices != mesh.faces.len()
        || vertices * 3 != mesh.positions.len()
    {
        return Err("mesh groups do not match their storage");
    }
    count(writer, mesh.groups.len(), "mesh group count")?;
    for group in mesh.groups {
        writer.u32(group.palette_index);
        writer.u8(group.direction as u8);
        writer.u8(group.material_class);
        writer.u8(group.storage as u8);
        writer.u32(group.color);
        writer.u32(group.vertex_count / 4);
    }
    count(writer, mesh.rects.len(), "mesh rectangle count")?;
    let rects = writer.bytes.len();
    writer.align(2);
    writer
        .bytes
        .reserve(mesh.rects.len() * 11 + mesh.positions.len() * 2 + mesh.faces.len() + 8);
    for rect in mesh.rects {
        for value in rect.origin {
            writer.bytes.extend_from_slice(&value.to_le_bytes());
        }
        for value in rect.span {
            writer.bytes.extend_from_slice(&value.to_le_bytes());
        }
    }
    writer
        .bytes
        .extend(mesh.rects.iter().map(|rect| rect.light));
    count(writer, mesh.crosses.len(), "mesh cross count")?;
    writer.align(2);
    for value in mesh.crosses.iter().flatten() {
        writer.bytes.extend_from_slice(&value.to_le_bytes());
    }
    count(writer, mesh.faces.len(), "mesh vertex count")?;
    writer.align(2);
    for value in mesh.positions {
        writer.bytes.extend_from_slice(&value.to_le_bytes());
    }
    writer.bytes.extend_from_slice(mesh.faces);
    let runs = write_model_instances(writer, mesh.model_instances)?;
    Ok(VoxelMeshLayout { rects, runs })
}

/// Instance indices stably sorted by palette entry. Palette indices are small
/// and dense, so a counting sort replaces the comparison sort when they fit.
fn palette_order(instances: &[crate::VoxelModelInstance]) -> Vec<usize> {
    let Some(max) = instances
        .iter()
        .map(|instance| instance.palette_index)
        .max()
    else {
        return Vec::new();
    };
    let buckets = max as usize + 1;
    if buckets > instances.len().max(1 << 16) {
        let mut order: Vec<_> = (0..instances.len()).collect();
        order.sort_by_key(|&index| instances[index].palette_index);
        return order;
    }
    let mut starts = vec![0usize; buckets + 1];
    for instance in instances {
        starts[instance.palette_index as usize + 1] += 1;
    }
    for bucket in 0..buckets {
        starts[bucket + 1] += starts[bucket];
    }
    let mut order = vec![0; instances.len()];
    for (index, instance) in instances.iter().enumerate() {
        let slot = &mut starts[instance.palette_index as usize];
        order[*slot] = index;
        *slot += 1;
    }
    order
}

/// Model instances grouped by palette entry: `[palette, count]` runs, then one
/// `i16` XYZ cell per instance in run order. Renderers batch per model, so the
/// runs are their draw batches.
fn write_model_instances(
    writer: &mut BinaryWriter,
    instances: &[crate::VoxelModelInstance],
) -> Result<usize, &'static str> {
    // Stable: instances of one entry keep their cell order.
    let order = palette_order(instances);
    let mut runs = Vec::new();
    for &index in &order {
        let palette = instances[index].palette_index;
        match runs.last_mut() {
            Some((last, count)) if *last == palette => *count += 1,
            _ => runs.push((palette, 1u32)),
        }
    }
    writer.u32(wire_count(runs.len()).ok_or("mesh model run count")?);
    let before_runs = writer.bytes.len();
    writer.align(4);
    for (palette, count) in runs {
        writer.u32(palette);
        writer.u32(count);
    }
    writer.u32(wire_count(instances.len()).ok_or("mesh model instance count")?);
    writer.align(2);
    for index in order {
        let instance = instances[index];
        for value in [instance.x, instance.y, instance.z] {
            writer.i16(i16::try_from(value).map_err(|_| "mesh model instance coordinate")?);
        }
    }
    Ok(before_runs)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::VoxelModelInstance;

    fn check_relocation(mesh: &crate::VoxelMesh) {
        for prefix in 0..4 {
            let mut original = BinaryWriter {
                bytes: vec![1; prefix],
            };
            let layout = write_voxel_mesh_with_layout(&mut original, mesh.into()).unwrap();
            original.u8(42);
            for offset in 0..4 {
                let mut expected = BinaryWriter {
                    bytes: vec![2; offset],
                };
                let mut appended = BinaryWriter {
                    bytes: expected.bytes.clone(),
                };
                expected.bytes.extend_from_slice(&original.bytes[..prefix]);
                write_voxel_mesh(&mut expected, mesh.into()).unwrap();
                expected.u8(42);
                layout.append(&mut appended, &original.bytes);
                assert_eq!(appended.bytes, expected.bytes);
            }
        }
    }

    #[test]
    fn palette_order_is_a_stable_sort_for_dense_and_sparse_palettes() {
        for spread in [3u32, 7, 1 << 20] {
            let instances: Vec<_> = (0..500u32)
                .map(|i| VoxelModelInstance {
                    x: i as i32,
                    y: 0,
                    z: 0,
                    palette_index: (i * 7919 % 13) * spread,
                })
                .collect();
            let mut expected: Vec<_> = (0..instances.len()).collect();
            expected.sort_by_key(|&index| instances[index].palette_index);
            assert_eq!(palette_order(&instances), expected, "spread {spread}");
        }
        assert!(palette_order(&[]).is_empty());
    }

    #[test]
    fn model_only_mesh_preserves_signed_block_coordinates_on_the_wire() {
        let instance = |x, y, z, palette_index| VoxelModelInstance {
            x,
            y,
            z,
            palette_index,
        };
        let mesh = crate::VoxelMesh {
            model_instances: vec![
                instance(2, -64, 3, 9),
                instance(0, 1, 0, 4),
                instance(5, 6, 7, 9),
            ],
            ..Default::default()
        };
        let mut writer = BinaryWriter::default();
        check_relocation(&mesh);
        write_voxel_mesh(&mut writer, (&mesh).into()).unwrap();
        // Four empty group/quad arrays, two runs, then aligned cells.
        let mut expected = vec![0; 16];
        for value in [2u32, 4, 1, 9, 2, 3] {
            expected.extend_from_slice(&value.to_le_bytes());
        }
        for value in [0i16, 1, 0, 2, -64, 3, 5, 6, 7] {
            expected.extend_from_slice(&value.to_le_bytes());
        }
        assert_eq!(writer.bytes, expected);
    }

    /// Shared with `sceneBinary.test.ts`: rectangles in every direction with
    /// mixed corner lights, plus a crossed plant stored as its corner.
    #[test]
    fn rectangles_expand_to_the_rendered_vertices() {
        let block = |name: &str| crate::McStructureBlock {
            name: name.into(),
            states: Default::default(),
            version: 1,
        };
        let palette = [block("minecraft:stone"), block("minecraft:short_grass")];
        let cells = [[0, 0, 0], [1, 0, 0], [0, 1, 0], [0, 0, 1]];
        let lookup = |x, y, z| {
            if cells.contains(&[x, y, z]) {
                Some(0)
            } else {
                ([x, y, z] == [1, 1, 0]).then_some(1)
            }
        };
        let mut mesher = crate::VoxelMesher::new(&palette, [0, 0, 0]);
        for cell in cells {
            mesher.add_block(&lookup, cell, 0);
        }
        mesher.add_block(&lookup, [1, 1, 0], 1);
        let mesh = mesher.finish().unwrap();
        assert!(mesh
            .groups
            .iter()
            .any(|group| group.storage == crate::QuadStorage::Rects));
        assert!(mesh
            .groups
            .iter()
            .any(|group| group.storage == crate::QuadStorage::Crosses));
        let mut writer = BinaryWriter::default();
        check_relocation(&mesh);
        write_voxel_mesh(&mut writer, (&mesh).into()).unwrap();
        let hex: String = writer
            .bytes
            .iter()
            .map(|byte| format!("{byte:02x}"))
            .collect();
        let (positions, faces) = mesh.vertices().unwrap();
        assert_eq!(hex, RECT_FIXTURE_HEX);
        assert_eq!(positions, RECT_FIXTURE_POSITIONS);
        assert_eq!(faces, RECT_FIXTURE_FACES);
    }

    const RECT_FIXTURE_HEX: &str = "\
        0700000000000000000001ebd8fa000200000000000000010001ebd8fa0003000000000000000200\
        01ebd8fa000200000000000000030001ebd8fa000300000000000000040001ebd8fa000200000000\
        000000050001ebd8fa00030000000100000004010265c6de00040000000f00000000000000000000\
        10002000000010000000100010001000000010001000100010001000000010001000200000000000\
        10001000000000000000100020000000100000001000100010000000100010001000100010000000\
        10001000200000000000100010000000000000001000200000001000000010001000100000001000\
        100010001000100000001000100020000000000010001000fffffabefffffffabefffffffabeff01\
        0000000010001000000000000000010000000000010000000100000001000000010001000000";
    #[rustfmt::skip]
    const RECT_FIXTURE_POSITIONS: [i16; 228] = [
        0, 0, 0, 0, 0, 32, 0, 16, 32, 0, 16, 0, 0, 16, 0, 0, 16, 16, 0, 32, 16, 0, 32,
        0, 16, 0, 16, 16, 16, 16, 16, 16, 32, 16, 0, 32, 16, 16, 0, 16, 32, 0, 16, 32,
        16, 16, 16, 16, 32, 0, 0, 32, 16, 0, 32, 16, 16, 32, 0, 16, 0, 0, 0, 16, 0, 0,
        16, 0, 32, 0, 0, 32, 16, 0, 0, 32, 0, 0, 32, 0, 16, 16, 0, 16, 0, 16, 16, 0, 16,
        32, 16, 16, 32, 16, 16, 16, 16, 16, 0, 16, 16, 16, 32, 16, 16, 32, 16, 0, 0, 32,
        0, 0, 32, 16, 16, 32, 16, 16, 32, 0, 0, 0, 0, 0, 32, 0, 16, 32, 0, 16, 0, 0, 16,
        0, 0, 16, 16, 0, 32, 16, 0, 32, 0, 0, 0, 16, 16, 16, 16, 16, 16, 32, 16, 0, 32,
        16, 16, 0, 16, 32, 0, 16, 32, 16, 16, 16, 16, 16, 0, 0, 32, 16, 0, 32, 16, 16,
        32, 0, 16, 32, 16, 16, 0, 32, 16, 16, 32, 32, 16, 16, 32, 0, 32, 16, 16, 16, 16,
        0, 16, 32, 0, 32, 32, 16, 16, 16, 16, 32, 16, 0, 32, 32, 0, 16, 32, 16, 32, 16,
        0, 16, 16, 16, 16, 32, 16, 32, 32, 0,
    ];
    #[rustfmt::skip]
    const RECT_FIXTURE_FACES: [u8; 76] = [
        192, 192, 192, 192, 192, 192, 192, 192, 137, 137, 201, 201, 137, 201, 201, 137,
        201, 201, 201, 201, 210, 210, 210, 210, 210, 210, 210, 210, 155, 219, 219, 155,
        155, 155, 219, 219, 219, 219, 219, 219, 228, 228, 228, 228, 228, 228, 228, 228,
        173, 173, 237, 237, 173, 237, 237, 173, 237, 237, 237, 237, 220, 220, 220, 220,
        220, 220, 220, 220, 220, 220, 220, 220, 220, 220, 220, 220,
    ];
}
