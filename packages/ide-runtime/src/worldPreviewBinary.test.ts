import { describe, expect, it } from 'vite-plus/test'
import { expandQuadRecords } from './sceneBinary'
import {
  decodeRegionPicks,
  decodeWorldChunkOutcomes,
  decodeWorldRegionOutcomes,
  toBinaryIpcPayload
} from './worldPreviewBinary'

describe('binary transport validation', () => {
  it('preserves valid byte containers', () => {
    const bytes = new Uint8Array([0, 127, 255])
    expect(toBinaryIpcPayload(bytes)).toBe(bytes)
    expect(toBinaryIpcPayload(bytes.buffer)).toEqual(bytes)
    expect(toBinaryIpcPayload([...bytes])).toEqual(bytes)
  })
  it.each([null, {}, [256], [-1], [0.5], ['1'], new Array(1)])(
    'rejects values that byte conversion would coerce: %j',
    value => {
      expect(() => toBinaryIpcPayload(value)).toThrow('invalid binary IPC payload')
    }
  )
})

function binaryWriter(bytes: number[]) {
  const u8 = (value: number) => bytes.push(value & 0xff)
  const u16 = (value: number) => {
    bytes.push(value & 0xff, (value >>> 8) & 0xff)
  }
  const u32 = (value: number) => {
    bytes.push(value & 0xff, (value >>> 8) & 0xff, (value >>> 16) & 0xff, (value >>> 24) & 0xff)
  }
  const i32 = (value: number) => u32(value >>> 0)
  const string = (value: string) => {
    const encoded = new TextEncoder().encode(value)
    u32(encoded.length)
    bytes.push(...encoded)
  }
  return { u8, u16, u32, i32, string }
}
function binaryPreview(): Uint8Array {
  const bytes: number[] = [0x53, 0x57, 0x50, 0x31]
  const { u8, u16, u32, i32, string } = binaryWriter(bytes)

  u32(1) // outcomes
  i32(-2)
  i32(3)
  u8(2) // preview
  i32(1) // nether
  i32(-64)
  u32(1) // layer count
  u32(16)
  u32(16)
  u32(16)
  u32(1) // palette
  string('minecraft:stone')
  i32(18168865)
  u32(0) // empty state compound
  u32(1) // quads
  u16(0)
  u16(0)
  u16(0)
  u16(16)
  u16(16)
  u32(0)
  u8(3) // up
  u32(3) // picks arrive in packed numeric lookup order
  u16(0)
  u16(0)
  u16(0)
  u32(0)
  u16(1)
  u16(2)
  u16(3)
  u32(0)
  u16(15)
  u16(15)
  u16(15)
  u32(0)
  return new Uint8Array(bytes)
}

function binaryRegion(sectionY?: number, lod?: number): Uint8Array {
  const bytes: number[] = [0x53, 0x57, 0x52, 0x39]
  const { u8, u16, u32, i32, string } = binaryWriter(bytes)
  const i16 = (value: number) => u16(value >>> 0)
  const align = (alignment: number) => {
    while (bytes.length % alignment !== 0) bytes.push(0)
  }
  u32(1)
  i32(-1)
  i32(2)
  u8(lod !== undefined ? 2 : sectionY === undefined ? 0 : 1)
  if (sectionY !== undefined) i32(sectionY)
  if (lod !== undefined) u8(lod)
  u8(2)
  u32(1)
  string('minecraft:stone')
  i32(18168865)
  u32(0)
  u8(1)
  ;[-64, -10, 128, -64, -10, 128].forEach(i32)
  u16(0b101) // visibility
  u32(1)
  u32(0)
  u8(3)
  u8(0)
  u8(0)
  u32(0x78797a)
  u32(1) // one quad stored as vertices
  u32(0)
  align(2) // no rectangles
  u32(0)
  align(2) // no crosses
  u32(4)
  align(2)
  ;[0, -10, 0, 16, -10, 0, 16, -10, 16, 0, -10, 16].forEach(i16)
  ;[219, 219, 219, 219].forEach(u8)
  u32(1)
  align(4)
  u32(0)
  u32(1) // one run: palette 0, one instance
  u32(1)
  align(2)
  i16(0)
  i16(-10)
  i16(0) // local region coords with signed world Y
  u8(1) // one-byte palette indices
  u32(1)
  i32(-4)
  i32(8)
  i32(-16)
  u32(1)
  u32(1)
  u8(0x80)
  u8(0x0c) // key 1536 as LEB128
  u8(0)
  return new Uint8Array(bytes)
}

describe('world preview binary transport', () => {
  it('decodes a compact preview without JSON-shaped transport data', () => {
    expect(decodeWorldChunkOutcomes(binaryPreview())).toEqual([
      {
        x: -2,
        z: 3,
        preview: {
          x: -2,
          z: 3,
          dimension: 'Nether',
          yBase: -64,
          layerCount: 1,
          palette: [{ name: 'minecraft:stone', version: 18168865, states: {} }],
          packedQuads: new Int32Array([0, 0, 0, 16, 16, 0, 3]),
          packedPickBlocks: new Uint32Array([0, 0, 0, 0, 1, 2, 3, 0, 15, 15, 15, 0]),
          size: { x: 16, y: 16, z: 16 }
        }
      }
    ])
  })

  it('rejects truncated or trailing data', () => {
    const bytes = binaryPreview()
    expect(() => decodeWorldChunkOutcomes(bytes.subarray(0, bytes.length - 1))).toThrow(/truncated/)
    const trailing = new Uint8Array(bytes.length + 1)
    trailing.set(bytes)
    expect(() => decodeWorldChunkOutcomes(trailing)).toThrow(/trailing/)
  })

  it('decodes GPU-ready region buffers and one shared picking payload', () => {
    const [outcome] = decodeWorldRegionOutcomes(binaryRegion())
    expect(outcome?.regionX).toBe(-1)
    expect(outcome?.regionZ).toBe(2)
    // The legacy vertex quad becomes one up-facing record in the mesher's winding.
    expect(outcome?.mesh?.quads).toHaveLength(4)
    const { positions, faces } = expandQuadRecords(outcome!.mesh!.quads)
    const corners = (values: Int16Array) =>
      Array.from({ length: 4 }, (_, vertex) => [...values.subarray(vertex * 3, vertex * 3 + 3)])
        .map(corner => corner.join(','))
        .sort()
    expect(corners(positions)).toEqual(
      corners(new Int16Array([0, -10, 0, 16, -10, 0, 16, -10, 16, 0, -10, 16]))
    )
    expect(faces).toEqual(new Uint8Array([219, 219, 219, 219]))
    expect(outcome?.mesh?.visibility).toBe(0b101)
    expect(outcome?.mesh?.modelInstances).toEqual({
      runs: Uint32Array.of(0, 1),
      cells: Int16Array.of(0, -10, 0)
    })
    expect(outcome?.mesh?.bounds).toEqual([-64, -10, 128, -64, -10, 128])
    expect(outcome?.mesh?.groups[0]).toMatchObject({
      paletteIndex: 0,
      direction: 'up',
      materialClass: 0,
      color: 0x78797a,
      firstQuad: 0,
      quadCount: 1
    })
    expect(outcome?.mesh?.pickColumns[0]?.packedPicks).toEqual(new Uint32Array([1536, 0]))
  })

  it('decodes delta-coded pick keys with wide palette indices', () => {
    // Matches `region_picks_are_delta_coded` in salp_world's world_wire tests.
    const picks = Uint8Array.of(0x05, 0x01, 0x82, 0x01, 0x03, 0x00, 0x01, 0x01, 0x2c, 0x01)
    expect(decodeRegionPicks(picks, 0, 3, 2, 4096, 301)).toEqual({
      picks: new Uint32Array([5, 3, 6, 257, 136, 300]),
      end: 10
    })
    expect(() => decodeRegionPicks(picks, 0, 3, 2, 4096, 300)).toThrow(/out of bounds/)
    expect(() => decodeRegionPicks(picks, 0, 3, 2, 136, 301)).toThrow(/out of bounds/)
    expect(() => decodeRegionPicks(Uint8Array.of(0x05, 0x00, 0, 0), 0, 2, 1, 4096, 1)).toThrow(
      /out of bounds/
    )
    expect(() => decodeRegionPicks(Uint8Array.of(0x85), 0, 1, 1, 4096, 1)).toThrow(/truncated/)
    // Matches the u32 case of the same Rust test: palettes past 65536 entries.
    const wide = Uint8Array.of(
      0x05,
      0x01,
      0x82,
      0x01,
      3,
      0,
      0,
      0,
      1,
      1,
      0,
      0,
      0x6f,
      0x11,
      0x01,
      0x00
    )
    expect(decodeRegionPicks(wide, 0, 3, 4, 4096, 70_000)).toEqual({
      picks: new Uint32Array([5, 3, 6, 257, 136, 69_999]),
      end: 16
    })
    expect(() => decodeRegionPicks(wide, 0, 3, 4, 4096, 69_999)).toThrow(/out of bounds/)
  })

  it('rejects malformed region lengths and stale trailing bytes', () => {
    const bytes = binaryRegion()
    expect(() => decodeWorldRegionOutcomes(bytes.subarray(0, bytes.length - 1))).toThrow(
      /truncated/
    )
    const trailing = new Uint8Array(bytes.length + 1)
    trailing.set(bytes)
    expect(() => decodeWorldRegionOutcomes(trailing)).toThrow(/trailing/)
    const invalidBounds = binaryRegion()
    invalidBounds[49] = 2
    expect(() => decodeWorldRegionOutcomes(invalidBounds)).toThrow(/bounds status/)
  })

  it('preserves negative vertical section coordinates and world-space Y', () => {
    const [outcome] = decodeWorldRegionOutcomes(binaryRegion(-1))
    expect(outcome?.sectionY).toBe(-1)
    expect(outcome?.mesh?.sectionY).toBe(-1)
    expect(expandQuadRecords(outcome!.mesh!.quads).positions[1]).toBe(-10)
    const invalid = binaryRegion()
    invalid[16] = 3
    expect(() => decodeWorldRegionOutcomes(invalid)).toThrow(/section status/)
  })

  it('decodes coarse levels of detail', () => {
    const [outcome] = decodeWorldRegionOutcomes(binaryRegion(undefined, 3))
    expect(outcome?.lod).toBe(3)
    expect(outcome?.sectionY).toBeUndefined()
    expect(outcome?.mesh?.lod).toBe(3)
  })

  it.each([1, 2, 3])('decodes region bytes at an unaligned container offset %i', offset => {
    const fixture = binaryRegion()
    const container = new Uint8Array(fixture.length + offset)
    container.set(fixture, offset)
    expect(decodeWorldRegionOutcomes(container.subarray(offset))).toEqual(
      decodeWorldRegionOutcomes(fixture)
    )
  })
})
