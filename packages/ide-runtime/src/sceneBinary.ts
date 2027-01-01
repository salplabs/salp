import type { VoxelGpuMesh } from './worldPreview'
import { VOXEL_QUAD_WORDS, writeCrossQuads, writeRectQuad, writeVertexQuad } from './voxelQuads'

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
