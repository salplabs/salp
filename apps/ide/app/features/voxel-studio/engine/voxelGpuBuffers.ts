import type { BakedVoxelModel } from './voxelModelGeometry'

export const BLOCK_WORDS = 7
export type BlockBounds = [number, number, number, number, number, number]
/** Retain only the backend's layout once a model has been compiled. Raw
 * RGBA can be a NaN as float, so copy interleaved vertices through words. */
export function packBlockModel(b: BakedVoxelModel) {
  const vertices = new Float32Array(b.slots.length * BLOCK_WORDS)
  const words = new Uint32Array(vertices.buffer)
  const colors = new Uint32Array(b.colors.buffer, b.colors.byteOffset, b.slots.length)
  const bounds: BlockBounds = [Infinity, Infinity, Infinity, -Infinity, -Infinity, -Infinity]
  for (let i = 0, v = 0; i < b.slots.length; i++, v += BLOCK_WORDS) {
    const x = b.positions[i * 3]!,
      y = b.positions[i * 3 + 1]!,
      z = b.positions[i * 3 + 2]!
    vertices[v] = x
    vertices[v + 1] = y
    vertices[v + 2] = z
    bounds[0] = Math.min(bounds[0], x)
    bounds[1] = Math.min(bounds[1], y)
    bounds[2] = Math.min(bounds[2], z)
    bounds[3] = Math.max(bounds[3], x)
    bounds[4] = Math.max(bounds[4], y)
    bounds[5] = Math.max(bounds[5], z)
    vertices[v + 3] = b.uvs[i * 2]!
    vertices[v + 4] = b.uvs[i * 2 + 1]!
    words[v + 5] = colors[i]!
    const ny = b.normals[i * 3 + 1]!
    words[v + 6] =
      b.slots[i]! |
      ((ny > 0.5 ? 0 : ny < -0.5 ? 1 : Math.abs(b.normals[i * 3 + 2]!) > 0.5 ? 2 : 3) << 16)
  }
  return {
    vertices,
    words,
    bounds,
    indices: b.indices,
    opaqueCount: b.opaqueCount,
    blendedCount: b.blendedCount
  }
}
