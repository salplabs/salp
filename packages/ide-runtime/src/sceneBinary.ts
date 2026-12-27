import type { VoxelGpuMesh } from './worldPreview'

type ArrayView = Uint8Array | Int16Array | Uint16Array | Uint32Array

type ArrayViewConstructor<T extends ArrayView> = {
  new (buffer: ArrayBufferLike, byteOffset: number, length: number): T
  readonly BYTES_PER_ELEMENT: number
}

/** Little-endian cursor shared by the retained Structure and World scene formats. */
export abstract class SceneBinaryReader {
  protected readonly view: DataView
  protected offset = 0

  constructor(
    protected readonly bytes: Uint8Array,
    private readonly truncated: string,
    private readonly trailing: string,
    private readonly arrayTooLarge = truncated
  ) {
    this.view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  }

  abstract count(label: string): number

  array<T>(label: string, read: () => T): T[] {
    const values: T[] = []
    for (let index = 0, count = this.count(label); index < count; index++) values.push(read())
    return values
  }

  u8(): number {
    this.ensure(1)
    return this.view.getUint8(this.offset++)
  }

  i8(): number {
    this.ensure(1)
    return this.view.getInt8(this.offset++)
  }

  u16(): number {
    this.ensure(2)
    const value = this.view.getUint16(this.offset, true)
    this.offset += 2
    return value
  }

  i16(): number {
    this.ensure(2)
    const value = this.view.getInt16(this.offset, true)
    this.offset += 2
    return value
  }

  u32(): number {
    this.ensure(4)
    const value = this.view.getUint32(this.offset, true)
    this.offset += 4
    return value
  }

  i32(): number {
    this.ensure(4)
    const value = this.view.getInt32(this.offset, true)
    this.offset += 4
    return value
  }

  i64(): bigint {
    this.ensure(8)
    const value = this.view.getBigInt64(this.offset, true)
    this.offset += 8
    return value
  }

  f32(): number {
    this.ensure(4)
    const value = this.view.getFloat32(this.offset, true)
    this.offset += 4
    return value
  }

  f64(): number {
    this.ensure(8)
    const value = this.view.getFloat64(this.offset, true)
    this.offset += 8
    return value
  }

  u8Array(length: number): Uint8Array {
    return this.arrayView(Uint8Array, length)
  }
  i16Array(length: number): Int16Array {
    return this.arrayView(Int16Array, length)
  }
  u16Array(length: number): Uint16Array {
    return this.arrayView(Uint16Array, length)
  }
  u32Array(length: number): Uint32Array {
    return this.arrayView(Uint32Array, length)
  }

  align(alignment: number): void {
    const padding = (alignment - (this.offset % alignment)) % alignment
    this.ensure(padding)
    this.offset += padding
  }

  done(): void {
    if (this.offset !== this.bytes.byteLength) throw new Error(this.trailing)
  }

  protected ensure(length: number): void {
    if (
      !Number.isSafeInteger(length) ||
      length < 0 ||
      this.offset + length > this.bytes.byteLength
    ) {
      throw new Error(this.truncated)
    }
  }

  private arrayView<T extends ArrayView>(Type: ArrayViewConstructor<T>, length: number): T {
    this.align(Type.BYTES_PER_ELEMENT)
    const byteLength = length * Type.BYTES_PER_ELEMENT
    if (!Number.isSafeInteger(byteLength)) throw new Error(this.arrayTooLarge)
    this.ensure(byteLength)
    const start = this.offset
    this.offset += byteLength
    const byteOffset = this.bytes.byteOffset + start
    return byteOffset % Type.BYTES_PER_ELEMENT === 0
      ? new Type(this.bytes.buffer, byteOffset, length)
      : new Type(this.bytes.buffer.slice(byteOffset, byteOffset + byteLength), 0, length)
  }
}

const DIRECTIONS = ['west', 'east', 'down', 'up', 'north', 'south'] as const
/** `[normal, u, v]` axes per direction index; mirrors Rust `plane_axes`. */
const PLANE_AXES = [
  [0, 1, 2],
  [0, 1, 2],
  [1, 0, 2],
  [1, 0, 2],
  [2, 0, 1],
  [2, 0, 1]
] as const

/**
 * Write rectangle `rect` (five `i16`: plane, u, v, then unsigned u/v spans)
 * as quad `quad` of the vertex stream. Mirrors `QuadRect::push_vertices`:
 * corners A(u0,v0) B(u1,v0) C(u1,v1) D(u0,v1) wind counter-clockwise from
 * outside (East, Down and South keep A B C D, the rest use A D C B), and the
 * first corner moves so the quad splits along its brighter diagonal.
 */
function expandQuadRect(
  direction: number,
  rects: Int16Array,
  lights: Uint8Array,
  rect: number,
  positions: Int16Array,
  faces: Uint8Array,
  quad: number
): void {
  const axes = PLANE_AXES[direction]!
  const base = rect * 5
  const plane = rects[base]!
  const u0 = rects[base + 1]!
  const v0 = rects[base + 2]!
  const u1 = u0 + (rects[base + 3]! & 0xffff)
  const v1 = v0 + (rects[base + 4]! & 0xffff)
  const light = lights[rect]!
  // The same corners are diagonal in both windings.
  const first = (light & 3) + ((light >> 4) & 3) > ((light >> 2) & 3) + (light >> 6) ? 1 : 0
  const keep = direction === 1 || direction === 2 || direction === 5
  const face = direction | (direction << 3)
  for (let index = 0; index < 4; index++) {
    const corner = (first + index) & 3
    const side = corner === 1 || corner === 2
    const far = corner >= 2
    const out = (quad * 4 + index) * 3
    positions[out + axes[0]] = plane
    positions[out + axes[1]] = (keep ? side : far) ? u1 : u0
    positions[out + axes[2]] = (keep ? far : side) ? v1 : v0
    // Light bits of A, B, C, D sit at 0, 2, 4, 6.
    faces[quad * 4 + index] =
      face | (((light >> (keep ? corner * 2 : (8 - corner * 2) & 7)) & 3) << 6)
  }
}

/** North texture, up normal, unoccluded: every vertex of a crossed plant. */
const CROSS_FACE = 4 | (3 << 3) | (3 << 6)

/**
 * Write the crossed plant at `cross` (an `i16` XYZ block corner in
 * sixteenths) as quads `quad..quad + 4`. Mirrors Rust `cross_quads`: two
 * diagonal planes, each wound both ways.
 */
function expandCross(
  crosses: Int16Array,
  cross: number,
  positions: Int16Array,
  faces: Uint8Array,
  quad: number
): void {
  const x = crosses[cross * 3]!
  const y = crosses[cross * 3 + 1]!
  const z = crosses[cross * 3 + 2]!
  // Corners a, b, b + up, a + up, then the same plane from b: four quads.
  const write = (out: number, ax: number, az: number, bx: number, bz: number) => {
    positions[out] = ax
    positions[out + 1] = y
    positions[out + 2] = az
    positions[out + 3] = bx
    positions[out + 4] = y
    positions[out + 5] = bz
    positions[out + 6] = bx
    positions[out + 7] = y + 16
    positions[out + 8] = bz
    positions[out + 9] = ax
    positions[out + 10] = y + 16
    positions[out + 11] = az
  }
  const out = quad * 12
  write(out, x, z, x + 16, z + 16)
  write(out + 12, x + 16, z + 16, x, z)
  write(out + 24, x, z + 16, x + 16, z)
  write(out + 36, x + 16, z, x, z + 16)
  faces.fill(CROSS_FACE, quad * 4, quad * 4 + 16)
}

/** `u32` words per GPU quad record; see [`writeRectQuad`]. */
export const VOXEL_QUAD_WORDS = 4
/** Quad record kinds 8–11: the four quads of a crossed plant. */
export const VOXEL_CROSS_KIND = 8

/**
 * Write rectangle `rect` (five `i16`: plane, u, v, then unsigned u/v spans)
 * as GPU quad record `quad`, the layout the terrain shader expands:
 *
 * - word 0: plane | u << 16 (`i16` each, block sixteenths)
 * - word 1: v | material << 16 (the renderer fills the material)
 * - word 2: u span | v span << 16
 * - word 3: kind | corner lights << 8; kind is the face direction 0–5,
 *   or [`VOXEL_CROSS_KIND`] + 0–3 for crossed plants, whose origin is the
 *   block corner.
 *
 * [`expandQuadRecord`] is the CPU reference of the shader.
 */
export function writeRectQuad(
  out: Uint32Array,
  quad: number,
  direction: number,
  rects: Int16Array,
  lights: Uint8Array,
  rect: number
): void {
  const base = rect * 5
  const word = quad * VOXEL_QUAD_WORDS
  out[word] = (rects[base]! & 0xffff) | ((rects[base + 1]! & 0xffff) << 16)
  out[word + 1] = rects[base + 2]! & 0xffff
  out[word + 2] = (rects[base + 3]! & 0xffff) | ((rects[base + 4]! & 0xffff) << 16)
  out[word + 3] = direction | (lights[rect]! << 8)
}

/** Write the crossed plant at `cross` (an `i16` block corner) as quads `quad..quad + 4`. */
export function writeCrossQuads(
  out: Uint32Array,
  quad: number,
  crosses: Int16Array,
  cross: number
): void {
  const x = crosses[cross * 3]! & 0xffff
  const y = crosses[cross * 3 + 1]! & 0xffff
  const z = crosses[cross * 3 + 2]! & 0xffff
  for (let part = 0; part < 4; part++) {
    const word = (quad + part) * VOXEL_QUAD_WORDS
    out[word] = x | (y << 16)
    out[word + 1] = z
    out[word + 2] = 0
    // Crosses are unoccluded: light 3 at every corner.
    out[word + 3] = (VOXEL_CROSS_KIND + part) | (0xff << 8)
  }
}

const signed16 = (value: number) => (value << 16) >> 16

/**
 * CPU reference of the terrain shader: the four vertices (`i16` XYZ in
 * sixteenths and packed face bytes, as Rust's `voxel_mesh_vertices`) that GPU
 * quad record `quad` renders as.
 */
export function expandQuadRecord(
  quads: Uint32Array,
  quad: number,
  positions: Int16Array,
  faces: Uint8Array,
  vertex = quad * 4
): void {
  const word = quad * VOXEL_QUAD_WORDS
  const kind = quads[word + 3]! & 0xff
  if (kind >= VOXEL_CROSS_KIND) {
    const crosses = Int16Array.of(
      signed16(quads[word]!),
      signed16(quads[word]! >>> 16),
      signed16(quads[word + 1]!)
    )
    const scratchPositions = new Int16Array(48)
    const scratchFaces = new Uint8Array(16)
    expandCross(crosses, 0, scratchPositions, scratchFaces, 0)
    const part = kind - VOXEL_CROSS_KIND
    positions.set(scratchPositions.subarray(part * 12, part * 12 + 12), vertex * 3)
    faces.set(scratchFaces.subarray(part * 4, part * 4 + 4), vertex)
    return
  }
  const rects = Int16Array.of(
    signed16(quads[word]!),
    signed16(quads[word]! >>> 16),
    signed16(quads[word + 1]!),
    signed16(quads[word + 2]!),
    signed16(quads[word + 2]! >>> 16)
  )
  const lights = Uint8Array.of((quads[word + 3]! >>> 8) & 0xff)
  expandQuadRect(kind, rects, lights, 0, positions, faces, vertex / 4)
}

/** Every quad of `quads` as vertices, in order: [`expandQuadRecord`] for a whole mesh. */
export function expandQuadRecords(quads: Uint32Array): {
  positions: Int16Array
  faces: Uint8Array
} {
  const count = quads.length / VOXEL_QUAD_WORDS
  const positions = new Int16Array(count * 12)
  const faces = new Uint8Array(count * 4)
  for (let quad = 0; quad < count; quad++) expandQuadRecord(quads, quad, positions, faces)
  return { positions, faces }
}

/**
 * Recover the record of a quad stored as four vertices. Current meshers
 * store every quad as a rectangle or cross; this keeps older vertex groups
 * renderable.
 */
function writeVertexQuad(
  out: Uint32Array,
  quad: number,
  positions: Int16Array,
  faces: Uint8Array,
  vertex: number
): void {
  const texture = faces[vertex]! & 7
  const normal = (faces[vertex]! >> 3) & 7
  const at = (index: number, axis: number) => positions[(vertex + index) * 3 + axis]!
  if (texture === 4 && normal === 3 && at(0, 1) === at(1, 1) && at(0, 1) !== at(2, 1)) {
    // Crossed plant quad: identify which of the four from its first edge.
    const x = Math.min(at(0, 0), at(1, 0))
    const z = Math.min(at(0, 2), at(1, 2))
    const startX = at(0, 0) !== x
    const startZ = at(0, 2) !== z
    const part = !startX && !startZ ? 0 : startX && startZ ? 1 : !startX ? 2 : 3
    writeCrossQuads(out, quad, Int16Array.of(x, at(0, 1), z), 0)
    // `writeCrossQuads` wrote four records; keep only `part`, at `quad`.
    out[quad * VOXEL_QUAD_WORDS + 3] = (VOXEL_CROSS_KIND + part) | (0xff << 8)
    return
  }
  const axes = PLANE_AXES[normal] ?? PLANE_AXES[3]
  let u0 = Infinity,
    v0 = Infinity,
    u1 = -Infinity,
    v1 = -Infinity
  for (let index = 0; index < 4; index++) {
    u0 = Math.min(u0, at(index, axes[1]))
    u1 = Math.max(u1, at(index, axes[1]))
    v0 = Math.min(v0, at(index, axes[2]))
    v1 = Math.max(v1, at(index, axes[2]))
  }
  let light = 0
  for (let index = 0; index < 4; index++) {
    const far = at(index, axes[2]) === v1
    const side = at(index, axes[1]) === u1
    const corner = far ? (side ? 2 : 3) : side ? 1 : 0
    light |= ((faces[vertex + index]! >> 6) & 3) << (corner * 2)
  }
  const rect = Int16Array.of(at(0, axes[0]), u0, v0, u1 - u0, v1 - v0)
  writeRectQuad(out, quad, normal, rect, Uint8Array.of(light), 0)
}

/** Mirrors `binary::write_voxel_mesh`; each transport retains its diagnostics and palette policy. */
export function readVoxelGpuMesh(
  reader: SceneBinaryReader,
  labels: {
    context: string
    countPrefix: string
    lengths: string
    direction: (raw: number) => string
    group: string
    paletteLength?: number
  }
): VoxelGpuMesh {
  let quadCount = 0
  // `QuadStorage`: 0 vertices, 1 rectangles, 2 crossed plants.
  const stored: number[] = []
  const directions: number[] = []
  const groups = reader.array(`${labels.countPrefix} group count`, () => {
    const paletteIndex = reader.u32()
    const rawDirection = reader.u8()
    const direction = DIRECTIONS[rawDirection]
    if (!direction) throw new Error(labels.direction(rawDirection))
    const materialClass = reader.u8()
    if (materialClass > 2) throw new Error(`invalid ${labels.context} material class`)
    const storage = reader.u8()
    const color = reader.u32()
    const quads = reader.u32()
    if (
      storage > 2 ||
      (storage === 2 && quads % 4 !== 0) ||
      paletteIndex >= (labels.paletteLength ?? Infinity)
    )
      throw new Error(labels.group)
    const group = {
      paletteIndex,
      direction,
      materialClass: materialClass as 0 | 1 | 2,
      color,
      firstQuad: quadCount,
      quadCount: quads
    }
    quadCount += quads
    stored.push(storage)
    directions.push(rawDirection)
    return group
  })
  const rects = reader.i16Array(reader.count(`${labels.countPrefix} rectangle count`) * 5)
  const lights = reader.u8Array(rects.length / 5)
  const crosses = reader.i16Array(reader.count(`${labels.countPrefix} cross count`) * 3)
  const vertices = reader.count(`${labels.countPrefix} vertex count`)
  const storedPositions = reader.i16Array(vertices * 3)
  const storedFaces = reader.u8Array(vertices)
  if (lights.length + (crosses.length / 3) * 4 + vertices / 4 !== quadCount)
    throw new Error(labels.lengths)
  // One record per quad, in group order: the renderer uploads this directly.
  const quads = new Uint32Array(quadCount * VOXEL_QUAD_WORDS)
  let rect = 0
  let cross = 0
  let vertex = 0
  groups.forEach((group, index) => {
    const end = group.firstQuad + group.quadCount
    if (stored[index] === 1) {
      if (rect + group.quadCount > lights.length) throw new Error(labels.lengths)
      const direction = directions[index]!
      for (let quad = group.firstQuad; quad < end; quad++)
        writeRectQuad(quads, quad, direction, rects, lights, rect++)
    } else if (stored[index] === 2) {
      if (cross + group.quadCount / 4 > crosses.length / 3) throw new Error(labels.lengths)
      for (let quad = group.firstQuad; quad < end; quad += 4)
        writeCrossQuads(quads, quad, crosses, cross++)
    } else {
      if (vertex + group.quadCount * 4 > vertices) throw new Error(labels.lengths)
      for (let quad = group.firstQuad; quad < end; quad++, vertex += 4)
        writeVertexQuad(quads, quad, storedPositions, storedFaces, vertex)
    }
  })
  if (rect !== lights.length || cross !== crosses.length / 3 || vertex !== vertices) {
    throw new Error(labels.lengths)
  }
  const runs = reader.u32Array(reader.count(`${labels.countPrefix} model run count`) * 2)
  const cells = reader.i16Array(reader.count(`${labels.countPrefix} model instance count`) * 3)
  let instanceCount = 0
  for (let run = 0; run < runs.length; run += 2) {
    if (runs[run]! >= (labels.paletteLength ?? Infinity)) {
      throw new Error(`${labels.context} model instance exceeds its palette`)
    }
    instanceCount += runs[run + 1]!
  }
  if (instanceCount * 3 !== cells.length) throw new Error(labels.lengths)
  const modelInstances = { runs, cells }
  return { quads, groups, modelInstances }
}
