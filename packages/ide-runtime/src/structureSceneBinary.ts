import type {
  AdaptiveVoxelBuffer,
  McStructureBlock,
  McStructureEntityPreview,
  McStructurePickBlock,
  StructureRegionKey,
  StructureRegionPreview,
  StructureScenePatch,
  StructureSceneSnapshot,
  StructureVoxelChanges
} from './contracts'
import { EMPTY_STRUCTURE_VOXEL_CHANGES } from './contracts'
import { SceneBinaryReader, readVoxelGpuMesh } from './sceneBinary'
import { toBinaryIpcPayload } from './worldPreviewBinary'

// Version 5 carries GPU-ready region meshes plus shared block-model instances.
const SNAPSHOT_MAGIC = [0x56, 0x53, 0x53, 0x37] // VSS7
const PATCH_MAGIC = [0x56, 0x53, 0x50, 0x38] // VSP8: metadata-only publication
const MAX_ITEMS = 16 * 1024 * 1024
const MAX_BYTES = 512 * 1024 * 1024
const TEXT_DECODER = new TextDecoder('utf-8', { fatal: true })
const MESH_LABELS = {
  context: 'structure region',
  countPrefix: 'mesh',
  lengths: 'invalid structure region mesh buffer lengths',
  direction: (raw: number) => `invalid structure face direction ${raw}`,
  group: 'structure region group exceeds its buffers'
}

export function decodeStructureSceneSnapshot(value: unknown): StructureSceneSnapshot {
  const reader = new Reader(toBinaryIpcPayload(value))
  reader.magic(SNAPSHOT_MAGIC, 'structure snapshot')
  const snapshot = readSnapshot(reader)
  reader.done()
  return snapshot
}

export function decodeStructureScenePatch(value: unknown): StructureScenePatch {
  const reader = new Reader(toBinaryIpcPayload(value))
  reader.magic(PATCH_MAGIC, 'structure patch')
  const generation = reader.u64()
  const resetFlag = reader.u8()
  if (resetFlag > 1) throw new Error(`invalid structure patch reset flag ${resetFlag}`)
  const reset = resetFlag === 1 ? readSnapshot(reader) : undefined
  const paletteAppend = readPalette(reader)
  const voxels = readVoxelChanges(reader)
  const regions = readRegions(reader)
  const removedRegions = reader.array('removed region count', () => readRegionKey(reader))
  const truncateFlag = reader.u8()
  if (truncateFlag > 1) throw new Error(`invalid structure palette truncate flag ${truncateFlag}`)
  const paletteTruncate = truncateFlag === 1 ? reader.count('palette truncate count') : undefined
  const entitiesFlag = reader.u8()
  if (entitiesFlag > 1) throw new Error(`invalid structure entity patch flag ${entitiesFlag}`)
  const entities = entitiesFlag === 1 ? readEntities(reader) : undefined
  reader.done()
  return {
    generation,
    reset,
    paletteAppend,
    paletteTruncate,
    entities,
    voxels,
    regions,
    removedRegions
  }
}

function readVoxelChanges(reader: Reader): StructureVoxelChanges {
  const runs = reader.count('voxel run count')
  if (runs === 0) return EMPTY_STRUCTURE_VOXEL_CHANGES
  // Count voxels first so columns allocate once; voxel payloads are skipped then rewound.
  const mark = reader.position()
  let total = 0
  for (let run = 0; run < runs; run++) {
    reader.u32()
    const length = reader.count('voxel run length')
    total += length
    if (total > MAX_ITEMS) throw new Error('voxel run count exceeds safety limit')
    reader.skip(length * 8)
  }
  reader.rewind(mark)
  const index = new Uint32Array(total)
  const primary = new Int32Array(total)
  const secondary = new Int32Array(total)
  let cursor = 0
  for (let run = 0; run < runs; run++) {
    const start = reader.u32()
    const length = reader.count('voxel run length')
    if (start + length > 0x1_0000_0000)
      throw new Error('structure voxel run exceeds u32 index range')
    for (let offset = 0; offset < length; offset++) {
      index[cursor] = start + offset
      primary[cursor] = reader.i32()
      secondary[cursor] = reader.i32()
      cursor++
    }
  }
  return { index, primary, secondary }
}

function readSnapshot(reader: Reader): StructureSceneSnapshot {
  return {
    generation: reader.u64(),
    size: { x: reader.u32(), y: reader.u32(), z: reader.u32() },
    palette: readPalette(reader),
    primary: readVoxels(reader),
    secondary: readVoxels(reader),
    regions: readRegions(reader),
    entities: readEntities(reader)
  }
}

function readPalette(reader: Reader): McStructureBlock[] {
  return reader.array('palette count', () => {
    const name = reader.string()
    const version = reader.i32()
    const states = JSON.parse(reader.string()) as unknown
    if (!states || typeof states !== 'object' || Array.isArray(states)) {
      throw new Error('structure block states must be an object')
    }
    return { name, version, states: states as Record<string, unknown> }
  })
}

function readVoxels(reader: Reader): AdaptiveVoxelBuffer {
  const width = reader.u8()
  const count = reader.count('voxel count')
  if (width === 1) return { kind: 'u8', data: reader.u8Array(count) }
  if (width === 2) return { kind: 'u16', data: reader.u16Array(count) }
  if (width === 4) return { kind: 'u32', data: reader.u32Array(count) }
  throw new Error(`invalid adaptive voxel width ${width}`)
}

function readRegions(reader: Reader): StructureRegionPreview[] {
  return reader.array('region count', () => {
    const key = readRegionKey(reader)
    const mesh = readVoxelGpuMesh(reader, MESH_LABELS)
    const secondaryMesh = readVoxelGpuMesh(reader, MESH_LABELS)
    reader.align(4)
    return {
      key,
      mesh,
      secondaryMesh,
      pickBlocks: readPicks(reader),
      secondaryPickBlocks: readPicks(reader)
    }
  })
}

function readRegionKey(reader: Reader): StructureRegionKey {
  return { x: reader.u32(), y: reader.u32(), z: reader.u32() }
}

function readPicks(reader: Reader): McStructurePickBlock[] {
  return reader.array('pick count', () => ({
    x: reader.u32(),
    y: reader.u32(),
    z: reader.u32(),
    paletteIndex: reader.u32()
  }))
}

function readEntities(reader: Reader): McStructureEntityPreview[] {
  return reader.array('entity count', () => {
    const identifier = reader.string()
    const position: [number, number, number] = [reader.f32(), reader.f32(), reader.f32()]
    const hasRotation = reader.u8()
    if (hasRotation > 1) throw new Error(`invalid structure entity rotation flag ${hasRotation}`)
    const rotation =
      hasRotation === 1 ? ([reader.f32(), reader.f32()] as [number, number]) : undefined
    return { identifier, position, rotation }
  })
}

class Reader extends SceneBinaryReader {
  constructor(bytes: Uint8Array) {
    super(bytes, 'structure scene binary is truncated', 'structure scene binary has trailing bytes')
  }

  position(): number {
    return this.offset
  }

  rewind(to: number): void {
    if (!Number.isSafeInteger(to) || to < 0 || to > this.bytes.byteLength) {
      throw new Error('structure scene binary is truncated')
    }
    this.offset = to
  }

  skip(byteCount: number): void {
    this.ensure(byteCount)
    this.offset += byteCount
  }

  magic(expected: number[], label: string) {
    for (const byte of expected) {
      if (this.u8() !== byte) throw new Error(`invalid ${label} binary header`)
    }
  }

  u64(): number {
    this.ensure(8)
    const value = this.view.getBigUint64(this.offset, true)
    this.offset += 8
    if (value > BigInt(Number.MAX_SAFE_INTEGER))
      throw new Error('structure generation exceeds safe integer range')
    return Number(value)
  }

  count(label: string): number {
    const count = this.u32()
    if (count > MAX_ITEMS) throw new Error(`${label} exceeds safety limit`)
    return count
  }

  string(): string {
    const length = this.count('string byte count')
    if (length > MAX_BYTES) throw new Error('structure string exceeds safety limit')
    return TEXT_DECODER.decode(this.u8Array(length))
  }
}
