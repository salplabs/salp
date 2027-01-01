import { describe, expect, it } from 'vite-plus/test'
import { SceneBinaryReader, readVoxelGpuMesh } from './sceneBinary'
import { expandQuadRecords } from './voxelQuads'

class FixtureReader extends SceneBinaryReader {
  constructor(bytes: Uint8Array) {
    super(bytes, 'truncated', 'trailing')
  }
  count(): number {
    return this.u32()
  }
}

// Shared with `binary::tests::rectangles_expand_to_the_rendered_vertices`:
// stone faces stored as rectangles in every direction with mixed corner
// lights, and a crossed plant stored as its corner.
const FIXTURE =
  '0700000000000000000001ebd8fa000200000000000000010001ebd8fa000300000000000000020001ebd8fa00020000' +
  '0000000000030001ebd8fa000300000000000000040001ebd8fa000200000000000000050001ebd8fa00030000000100' +
  '000004000265c6de00040000000f00000000000000000000100020000000100000001000100010000000100010001000' +
  '100010000000100010002000000000001000100000000000000010002000000010000000100010001000000010001000' +
  '100010001000000010001000200000000000100010000000000000001000200000001000000010001000100000001000' +
  '100010001000100000001000100020000000000010001000fffffabefffffffabefffffffabeff010000000010001000' +
  '000000000000010000000000010000000100000001000000010001000000'
const POSITIONS = [
  0, 0, 0, 0, 0, 32, 0, 16, 32, 0, 16, 0, 0, 16, 0, 0, 16, 16, 0, 32, 16, 0, 32, 0, 16, 0, 16, 16,
  16, 16, 16, 16, 32, 16, 0, 32, 16, 16, 0, 16, 32, 0, 16, 32, 16, 16, 16, 16, 32, 0, 0, 32, 16, 0,
  32, 16, 16, 32, 0, 16, 0, 0, 0, 16, 0, 0, 16, 0, 32, 0, 0, 32, 16, 0, 0, 32, 0, 0, 32, 0, 16, 16,
  0, 16, 0, 16, 16, 0, 16, 32, 16, 16, 32, 16, 16, 16, 16, 16, 0, 16, 16, 16, 32, 16, 16, 32, 16, 0,
  0, 32, 0, 0, 32, 16, 16, 32, 16, 16, 32, 0, 0, 0, 0, 0, 32, 0, 16, 32, 0, 16, 0, 0, 16, 0, 0, 16,
  16, 0, 32, 16, 0, 32, 0, 0, 0, 16, 16, 16, 16, 16, 16, 32, 16, 0, 32, 16, 16, 0, 16, 32, 0, 16,
  32, 16, 16, 16, 16, 16, 0, 0, 32, 16, 0, 32, 16, 16, 32, 0, 16, 32, 16, 16, 0, 32, 16, 16, 32, 32,
  16, 16, 32, 0, 32, 16, 16, 16, 16, 0, 16, 32, 0, 32, 32, 16, 16, 16, 16, 32, 16, 0, 32, 32, 0, 16,
  32, 16, 32, 16, 0, 16, 16, 16, 16, 32, 16, 32, 32, 0
]
const FACES = [
  192, 192, 192, 192, 192, 192, 192, 192, 137, 137, 201, 201, 137, 201, 201, 137, 201, 201, 201,
  201, 210, 210, 210, 210, 210, 210, 210, 210, 155, 219, 219, 155, 155, 155, 219, 219, 219, 219,
  219, 219, 228, 228, 228, 228, 228, 228, 228, 228, 173, 173, 237, 237, 173, 237, 237, 173, 237,
  237, 237, 237, 220, 220, 220, 220, 220, 220, 220, 220, 220, 220, 220, 220, 220, 220, 220, 220
]

const LABELS = {
  context: 'fixture',
  countPrefix: 'fixture',
  lengths: 'lengths',
  direction: (raw: number) => `direction ${raw}`,
  group: 'group'
}

function bytes(hex: string): Uint8Array {
  return Uint8Array.from(hex.match(/../g)!, pair => Number.parseInt(pair, 16))
}

describe('voxel mesh transport', () => {
  it('expands rectangles to the vertices Rust renders', () => {
    const reader = new FixtureReader(bytes(FIXTURE))
    const mesh = readVoxelGpuMesh(reader, LABELS)
    reader.done()
    // One record per quad; the shader's CPU reference reproduces Rust's vertices.
    const { positions, faces } = expandQuadRecords(mesh.quads)
    expect(Array.from(positions)).toEqual(POSITIONS)
    expect(Array.from(faces)).toEqual(FACES)
    expect(mesh.groups.map(group => group.firstQuad)).toEqual(
      mesh.groups.map((_, index) =>
        mesh.groups.slice(0, index).reduce((sum, group) => sum + group.quadCount, 0)
      )
    )
  })

  it('rejects rectangle counts that disagree with the groups', () => {
    const data = bytes(FIXTURE)
    // The first group's quad count follows its palette, direction, class, flag and color.
    data[4 + 11] = (data[4 + 11]! + 1) & 0xff
    expect(() => readVoxelGpuMesh(new FixtureReader(data), LABELS)).toThrow('lengths')
  })

  it('rejects vertex groups', () => {
    const data = new Uint8Array(68)
    data[0] = 1 // one group
    data[15] = 1 // one quad
    data[28] = 4 // four vertices
    expect(() => readVoxelGpuMesh(new FixtureReader(data), LABELS)).toThrow('group')
  })
})
