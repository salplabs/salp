import { describe, expect, it } from 'vite-plus/test'
import { decodeStructureScenePatch, decodeStructureSceneSnapshot } from './structureSceneBinary'
import { expandQuadRecords } from './sceneBinary'

class Bytes {
  values: number[] = []
  u8(value: number) {
    this.values.push(value & 0xff)
  }
  u16(value: number) {
    this.values.push(value & 0xff, (value >>> 8) & 0xff)
  }
  u32(value: number) {
    this.values.push(
      value & 0xff,
      (value >>> 8) & 0xff,
      (value >>> 16) & 0xff,
      (value >>> 24) & 0xff
    )
  }
  i32(value: number) {
    this.u32(value >>> 0)
  }
  f32(value: number) {
    const bytes = new Uint8Array(new Float32Array([value]).buffer)
    this.values.push(...bytes)
  }
  u64(value: number) {
    this.u32(value)
    this.u32(0)
  }
  string(value: string) {
    const bytes = new TextEncoder().encode(value)
    this.u32(bytes.length)
    this.values.push(...bytes)
  }
  align(alignment: number) {
    while (this.values.length % alignment !== 0) this.u8(0)
  }
  finish() {
    return Uint8Array.from(this.values)
  }
}

function mesh(out: Bytes, withQuad: boolean) {
  const vertices = withQuad ? 4 : 0
  out.u32(withQuad ? 1 : 0)
  if (withQuad) {
    // One quad stored as vertices rather than as a rectangle.
    out.u32(0)
    out.u8(3)
    out.u8(0)
    out.u8(0)
    out.u32(0x0a141e)
    out.u32(1)
  }
  out.u32(0)
  out.align(2) // no rectangles
  out.u32(0)
  out.align(2) // no crosses
  out.u32(vertices)
  out.align(2)
  // A 16×16 square at y = 16.
  const square = [0, 16, 0, 16, 16, 0, 16, 16, 16, 0, 16, 16]
  for (let index = 0; index < vertices * 3; index++) out.u16(square[index]!)
  // Up texture, up normal, unoccluded.
  for (let index = 0; index < vertices; index++) out.u8(3 | (3 << 3) | (3 << 6))
  out.u32(1)
  out.align(4)
  out.u32(0)
  out.u32(1) // one run: palette 0, one instance
  out.u32(1)
  out.align(2)
  out.u16(0)
  out.u16(-4 & 0xffff)
  out.u16(2)
}

function snapshotFixture(withEntity = false, withRegion = false): Uint8Array {
  const out = new Bytes()
  for (const byte of [0x56, 0x53, 0x53, 0x37]) out.u8(byte)
  out.u64(3)
  out.u32(1)
  out.u32(1)
  out.u32(1)
  out.u32(1)
  out.string('minecraft:air')
  out.i32(1)
  out.string('{}')
  out.u8(2)
  out.u32(1)
  out.align(2)
  out.u16(0)
  out.u8(1)
  out.u32(1)
  out.u8(0)
  out.u32(withRegion ? 1 : 0)
  if (withRegion) {
    out.u32(0)
    out.u32(0)
    out.u32(0)
    mesh(out, true)
    mesh(out, false)
    out.align(4)
    out.u32(1)
    out.u32(0)
    out.u32(0)
    out.u32(0)
    out.u32(0)
    out.u32(0)
  }
  if (!withEntity) out.u32(0)
  if (withEntity) {
    out.u32(1)
    out.string('minecraft:cow')
    out.f32(1.5)
    out.f32(2.5)
    out.f32(3.5)
    out.u8(1)
    out.f32(90)
    out.f32(0)
  }
  return out.finish()
}

describe('structure scene binary', () => {
  it('decodes metadata patches and rejects invalid metadata flags', () => {
    const out = new Bytes()
    for (const byte of [0x56, 0x53, 0x50, 0x38]) out.u8(byte)
    out.u64(4)
    out.u8(0)
    out.u32(0)
    out.u32(0)
    out.u32(0)
    out.u32(0)
    out.u8(1)
    out.u32(1)
    out.u8(1)
    out.u32(1)
    out.string('minecraft:cow')
    out.f32(1)
    out.f32(2)
    out.f32(3)
    out.u8(0)
    const patch = decodeStructureScenePatch(out.finish())
    expect(patch).toMatchObject({
      generation: 4,
      paletteTruncate: 1,
      entities: [{ identifier: 'minecraft:cow', position: [1, 2, 3] }],
      regions: []
    })
    expect(patch.voxels.index).toEqual(new Uint32Array())
    expect(patch.voxels.primary).toEqual(new Int32Array())
    expect(patch.voxels.secondary).toEqual(new Int32Array())
    const invalid = out.finish()
    invalid[29] = 2
    expect(() => decodeStructureScenePatch(invalid)).toThrow(/truncate flag/)
  })
  it('decodes adaptive palette buffers without JSON voxel arrays', () => {
    const snapshot = decodeStructureSceneSnapshot(snapshotFixture())
    expect(snapshot.generation).toBe(3)
    expect(snapshot.primary.kind).toBe('u16')
    expect(snapshot.primary.data).toEqual(new Uint16Array([0]))
    expect(snapshot.palette[0]?.name).toBe('minecraft:air')
  })

  it('decodes entity instances in the versioned retained-scene format', () => {
    const snapshot = decodeStructureSceneSnapshot(snapshotFixture(true))
    expect(snapshot.entities).toEqual([
      {
        identifier: 'minecraft:cow',
        position: [1.5, 2.5, 3.5],
        rotation: [90, 0]
      }
    ])
  })

  it('decodes GPU-ready region meshes', () => {
    const snapshot = decodeStructureSceneSnapshot(snapshotFixture(false, true))
    const region = snapshot.regions[0]!
    const expanded = expandQuadRecords(region.mesh.quads)
    expect(expanded.positions).toHaveLength(12)
    expect(expanded.faces).toEqual(new Uint8Array(4).fill(219))
    expect(region.mesh.groups[0]).toMatchObject({
      direction: 'up',
      color: 0x0a141e,
      firstQuad: 0,
      quadCount: 1
    })
    expect(region.secondaryMesh.quads).toHaveLength(0)
    expect(region.secondaryMesh.modelInstances).toEqual({
      runs: Uint32Array.of(0, 1),
      cells: Int16Array.of(0, -4, 2)
    })
    expect(region.pickBlocks).toEqual([{ x: 0, y: 0, z: 0, paletteIndex: 0 }])
  })

  it('decodes dense voxel runs into packed SoA columns', () => {
    const out = new Bytes()
    for (const byte of [0x56, 0x53, 0x50, 0x38]) out.u8(byte)
    out.u64(1)
    out.u8(0)
    out.u32(0) // palette append
    out.u32(1) // one run
    out.u32(10)
    out.u32(3) // start 10, length 3
    out.i32(1)
    out.i32(-1)
    out.i32(2)
    out.i32(-1)
    out.i32(3)
    out.i32(4)
    out.u32(0)
    out.u32(0) // regions, removed
    out.u8(0)
    out.u8(0) // truncate / entities flags
    const patch = decodeStructureScenePatch(out.finish())
    expect(patch.voxels.index).toEqual(new Uint32Array([10, 11, 12]))
    expect(patch.voxels.primary).toEqual(new Int32Array([1, 2, 3]))
    expect(patch.voxels.secondary).toEqual(new Int32Array([-1, -1, 4]))
  })

  it('rejects malformed lengths, headers, and trailing bytes', () => {
    const fixture = snapshotFixture()
    expect(() => decodeStructureSceneSnapshot(fixture.subarray(0, fixture.length - 1))).toThrow(
      /truncated/
    )
    expect(() => decodeStructureSceneSnapshot(Uint8Array.of(0, 1, 2, 3))).toThrow(/header/)
    const trailing = new Uint8Array(fixture.length + 1)
    trailing.set(fixture)
    expect(() => decodeStructureSceneSnapshot(trailing)).toThrow(/trailing/)
    expect(() => decodeStructureScenePatch(Uint8Array.of(0x56, 0x53, 0x50, 0x38))).toThrow(
      /truncated/
    )
  })

  it.each([1, 2, 3])('decodes scene bytes at an unaligned container offset %i', offset => {
    const fixture = snapshotFixture(false, true)
    const container = new Uint8Array(fixture.length + offset)
    container.set(fixture, offset)
    expect(decodeStructureSceneSnapshot(container.subarray(offset))).toEqual(
      decodeStructureSceneSnapshot(fixture)
    )
  })
})
