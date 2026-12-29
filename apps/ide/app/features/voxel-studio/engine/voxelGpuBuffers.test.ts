import { expect, it } from 'vitest'
import { packBlockModel } from './voxelGpuBuffers'

it('packs shade with the slot and preserves RGBA bit patterns and signed bounds', () => {
  const colors = new Uint32Array([0xffffeeee, 0xffffffff, 0xff000001, 0xff00ffff])
  const indices = new Uint32Array([0, 1, 2, 2, 1, 3])
  const b = packBlockModel({
    positions: new Float32Array([-2, 5, 0, 1, -1, 0, 1, 2, -3, 4, 0, 1]),
    normals: new Float32Array([0, 1, 0, 0, -1, 0, 0, 0, -1, 1, 0, 0]),
    normalsNormalized: false,
    uvs: new Float32Array(8),
    colors: new Uint8Array(colors.buffer),
    slots: new Uint16Array([3, 5, 7, 65535]),
    modelUvs: new Uint8Array(4),
    indices,
    opaqueCount: 6,
    blendedCount: 0
  })
  expect(b.bounds).toEqual([-2, -1, -3, 4, 5, 1])
  expect(b.vertices.byteLength).toBe(4 * 28)
  expect(b.indices).toBe(indices)
  for (let i = 0; i < 4; i++) {
    expect(b.words[i * 7 + 5]).toBe(colors[i])
    expect(b.words[i * 7 + 6]! >>> 16).toBe(i)
  }
  expect(b.words[27]! & 65535).toBe(65535)
})
