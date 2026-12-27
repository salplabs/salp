import { WORLD_CHUNK_AXIS } from '@salpland/protocol'
import { SceneBinaryReader, readVoxelGpuMesh } from './sceneBinary'
import type { McStructureBlock } from './contracts'
import type {
  WorldChunkOutcome,
  WorldDimensionWire,
  WorldChunkPreview,
  WorldRegionOutcome,
  WorldRegionPickColumn
} from './worldPreview'

type BinaryIpcPayload = ArrayBuffer | Uint8Array | number[]

const MAGIC = [0x53, 0x57, 0x50, 0x31] // SWP1
const REGION_MAGIC = [0x53, 0x57, 0x52, 0x39] // SWR9: sections, coarse levels and section visibility
const MAX_COLLECTION_ITEMS = 16 * 1024 * 1024
const MAX_REGION_PICK_ITEMS = 4 * 1024 * 1024
const MAX_STRING_BYTES = 4 * 1024 * 1024
const TEXT_DECODER = new TextDecoder('utf-8', { fatal: true })

export function toBinaryIpcPayload(value: unknown): Uint8Array {
  if (value instanceof Uint8Array) return value
  if (value instanceof ArrayBuffer) return new Uint8Array(value)
  if (!Array.isArray(value)) {
    throw new Error('invalid binary IPC payload: expected bytes')
  }
  for (const byte of value) {
    if (!Number.isInteger(byte) || byte < 0 || byte > 255) {
      throw new Error('invalid binary IPC payload: expected bytes')
    }
  }
  return Uint8Array.from(value)
}

/**
 * Delta-coded LEB128 cell keys followed by palette indices of `width` bytes,
 * as `[key, palette]` pairs. Mirrors `write_region_mesh` in `salp_world`.
 */
export function decodeRegionPicks(
  bytes: Uint8Array,
  start: number,
  count: number,
  width: 1 | 2 | 4,
  keyLimit: number,
  paletteLength: number
): { picks: Uint32Array; end: number } {
  const picks = new Uint32Array(count * 2)
  const end = bytes.length
  let offset = start
  let key = 0
  for (let index = 0; index < count; index++) {
    if (offset >= end) throw new Error('truncated world preview binary data')
    let delta = bytes[offset++]!
    if (delta & 0x80) {
      delta &= 0x7f
      let shift = 7
      let byte: number
      do {
        if (offset >= end || shift > 28) throw new Error('truncated world preview binary data')
        byte = bytes[offset++]!
        delta += (byte & 0x7f) * 2 ** shift
        shift += 7
      } while (byte & 0x80)
    }
    // The first delta is the key itself; later ones must advance.
    if (index > 0 && delta === 0) throw new Error('world region pick tuple is out of bounds')
    key = index === 0 ? delta : key + delta
    picks[index * 2] = key
  }
  // Keys only grow, so the last one bounds them all.
  if (count && key >= keyLimit) throw new Error('world region pick tuple is out of bounds')
  if (offset + count * width > end) throw new Error('truncated world preview binary data')
  for (let index = 0; index < count; index++) {
    const palette =
      width === 1
        ? bytes[offset]!
        : width === 2
          ? bytes[offset]! | (bytes[offset + 1]! << 8)
          : (bytes[offset]! |
              (bytes[offset + 1]! << 8) |
              (bytes[offset + 2]! << 16) |
              (bytes[offset + 3]! << 24)) >>>
            0
    offset += width
    if (palette >= paletteLength) throw new Error('world region pick tuple is out of bounds')
    picks[index * 2 + 1] = palette
  }
  return { picks, end: offset }
}

export function decodeWorldChunkOutcomes(value: BinaryIpcPayload): WorldChunkOutcome[] {
  const reader = new Reader(toBinaryIpcPayload(value))
  for (const expected of MAGIC) {
    if (reader.u8() !== expected) throw new Error('invalid world preview binary header')
  }
  const count = reader.count('outcome count')
  const outcomes: WorldChunkOutcome[] = []
  for (let index = 0; index < count; index++) {
    const x = reader.i32()
    const z = reader.i32()
    const status = reader.u8()
    if (status === 1) {
      outcomes.push({ x, z, error: reader.string() })
      continue
    }
    if (status !== 2) throw new Error(`invalid world preview outcome status ${status}`)
    outcomes.push({ x, z, preview: readPreview(reader, x, z) })
  }
  reader.done()
  return outcomes
}

export function decodeWorldRegionOutcomes(value: BinaryIpcPayload): WorldRegionOutcome[] {
  const reader = new Reader(toBinaryIpcPayload(value))
  for (const expected of REGION_MAGIC) {
    if (reader.u8() !== expected) throw new Error('invalid world region binary header')
  }
  const outcomes: WorldRegionOutcome[] = []
  for (let index = 0, count = reader.count('region outcome count'); index < count; index++) {
    const regionX = reader.i32()
    const regionZ = reader.i32()
    // Region part: 0 every row, 1 one section, 2 a coarse level of detail.
    const sectionStatus = reader.u8()
    if (sectionStatus > 2) throw new Error('invalid world region section status')
    const sectionY = sectionStatus === 1 ? reader.i32() : undefined
    const lod = sectionStatus === 2 ? reader.u8() : undefined
    const status = reader.u8()
    if (status === 1) {
      outcomes.push({ regionX, regionZ, sectionY, lod, error: reader.string() })
      continue
    }
    if (status !== 2) throw new Error(`invalid world region outcome status ${status}`)
    const palette: McStructureBlock[] = []
    for (
      let paletteIndex = 0, paletteCount = reader.count('region palette count');
      paletteIndex < paletteCount;
      paletteIndex++
    ) {
      palette.push({ name: reader.string(), version: reader.i32(), states: reader.compound() })
    }
    const boundsStatus = reader.u8()
    if (boundsStatus > 1) throw new Error('invalid world region bounds status')
    const bounds =
      boundsStatus === 1
        ? ([reader.i32(), reader.i32(), reader.i32(), reader.i32(), reader.i32(), reader.i32()] as [
            number,
            number,
            number,
            number,
            number,
            number
          ])
        : null
    const visibility = reader.u16()
    const mesh = readVoxelGpuMesh(reader, {
      context: 'world region',
      countPrefix: 'region',
      lengths: 'invalid world region GPU buffer lengths',
      direction: () => 'invalid world region group direction',
      group: 'world region group exceeds its GPU buffers',
      paletteLength: palette.length
    })
    const pickWidth = reader.u8()
    if (pickWidth !== 1 && pickWidth !== 2 && pickWidth !== 4)
      throw new Error('invalid world region pick width')
    const pickColumns: WorldRegionPickColumn[] = []
    for (
      let columnIndex = 0, columnCount = reader.count('region pick column count');
      columnIndex < columnCount;
      columnIndex++
    ) {
      const x = reader.i32()
      const z = reader.i32()
      const yBase = reader.i32()
      const layerCount = reader.u32()
      if (layerCount > 1024) throw new Error('world region pick column is too tall')
      const pickCount = reader.count('region pick count')
      if (pickCount > MAX_REGION_PICK_ITEMS) throw new Error('world region pick count is too large')
      const packedPicks = reader.picks(
        pickCount,
        pickWidth,
        layerCount * WORLD_CHUNK_AXIS ** 3,
        palette.length
      )
      pickColumns.push({ x, z, yBase, layerCount, packedPicks })
    }
    outcomes.push({
      regionX,
      regionZ,
      sectionY,
      lod,
      mesh: {
        regionX,
        regionZ,
        sectionY,
        lod,
        palette,
        ...mesh,
        pickColumns,
        bounds,
        visibility
      }
    })
  }
  reader.done()
  return outcomes
}

function readPreview(reader: Reader, x: number, z: number): WorldChunkPreview {
  const dimension = dimensionFromRaw(reader.i32())
  const yBase = reader.i32()
  const layerCount = reader.u32()
  const size = { x: reader.u32(), y: reader.u32(), z: reader.u32() }
  const palette: McStructureBlock[] = []
  for (let index = 0, count = reader.count('palette count'); index < count; index++) {
    palette.push({
      name: reader.string(),
      version: reader.i32(),
      states: reader.compound()
    })
  }
  const quadCount = reader.count('quad count')
  const packedQuads = new Int32Array(quadCount * 7)
  for (let index = 0; index < quadCount; index++) {
    const offset = index * 7
    packedQuads[offset] = reader.u16()
    packedQuads[offset + 1] = reader.u16()
    packedQuads[offset + 2] = reader.u16()
    packedQuads[offset + 3] = reader.u16()
    packedQuads[offset + 4] = reader.u16()
    packedQuads[offset + 5] = reader.u32()
    const direction = reader.u8()
    if (direction > 5) throw new Error(`invalid world preview face direction ${direction}`)
    packedQuads[offset + 6] = direction
  }
  const pickCount = reader.count('pick count')
  const packedPickBlocks = new Uint32Array(pickCount * 4)
  for (let index = 0; index < pickCount; index++) {
    const offset = index * 4
    packedPickBlocks[offset] = reader.u16()
    packedPickBlocks[offset + 1] = reader.u16()
    packedPickBlocks[offset + 2] = reader.u16()
    packedPickBlocks[offset + 3] = reader.u32()
  }
  return {
    x,
    z,
    dimension,
    yBase,
    layerCount,
    palette,
    packedQuads,
    packedPickBlocks,
    size
  }
}

function dimensionFromRaw(raw: number): WorldDimensionWire {
  if (raw === 0) return 'Overworld'
  if (raw === 1) return 'Nether'
  if (raw === 2) return 'TheEnd'
  return { Custom: raw }
}

function readTag(reader: Reader, type: number): unknown {
  switch (type) {
    case 1: {
      const value = reader.i8()
      return value === 0 || value === 1 ? value === 1 : value
    }
    case 2:
      return reader.i16()
    case 3:
      return reader.i32()
    case 4:
      return Number(reader.i64())
    case 5:
      return reader.f32()
    case 6:
      return reader.f64()
    case 7:
      return reader.array('array count', () => reader.i8())
    case 8:
      return reader.string()
    case 9: {
      const elementType = reader.u8()
      return reader.array('array count', () => readTag(reader, elementType))
    }
    case 10:
      return reader.compound()
    case 11:
      return reader.array('array count', () => reader.i32())
    case 12:
      return reader.array('array count', () => Number(reader.i64()))
    default:
      throw new Error(`invalid world preview NBT tag ${type}`)
  }
}

class Reader extends SceneBinaryReader {
  constructor(bytes: Uint8Array) {
    super(
      bytes,
      'truncated world preview binary data',
      'trailing world preview binary data',
      'world preview typed array is too large'
    )
  }

  picks(count: number, width: 1 | 2 | 4, keyLimit: number, paletteLength: number): Uint32Array {
    const { picks, end } = decodeRegionPicks(
      this.bytes,
      this.offset,
      count,
      width,
      keyLimit,
      paletteLength
    )
    this.offset = end
    return picks
  }

  string(): string {
    const length = this.u32()
    if (length > MAX_STRING_BYTES) throw new Error('world preview string is too large')
    const bytes = this.u8Array(length)
    try {
      return TEXT_DECODER.decode(bytes)
    } catch {
      throw new Error('world preview string is not valid UTF-8')
    }
  }

  compound(): Record<string, unknown> {
    const value: Record<string, unknown> = {}
    const count = this.count('compound count')
    for (let index = 0; index < count; index++) {
      value[this.string()] = readTag(this, this.u8())
    }
    return value
  }

  count(what: string): number {
    const count = this.u32()
    if (count > MAX_COLLECTION_ITEMS) throw new Error(`world preview ${what} is too large`)
    return count
  }
}
