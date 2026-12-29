import { expect, it } from 'vite-plus/test'
import { compileBedrockGeometry } from '../../model-viewer/lib/core/geometryCompiler'
import { corners, masks } from '../src/entityUniforms'
import { uploadRows } from '../src/program'

it('reconstructs every compiler corner and triangle in order from opposite endpoints', () => {
  const axes = masks.split(',').map(Number)
  for (const size of [
    [2, 3, 7],
    [-2, 3, -7],
    [0, 2, 1]
  ] as const) {
    const { indices, positions, normals } = compileBedrockGeometry({
      description: { identifier: 'geometry.box', texture_width: 16, texture_height: 16 },
      bones: [
        { name: 'a', cubes: [{ origin: [3, 4, 5], size: [...size], uv: [0, 0], inflate: 0.125 }] }
      ]
    })
    expect(corners).toEqual(indices)
    for (let v = 0; v < 24; v++) {
      for (let axis = 0; axis < 3; axis++) {
        const endpoint = (axes[axis]! >> v) & 1 ? 12 : 6
        expect(positions[v * 3 + axis]).toBe(positions[endpoint + axis])
        expect(normals[v * 3 + axis]).toBe(v >> 3 === axis ? ((v >> 2) & 1) * 2 - 1 : 0)
      }
    }
  }
})
it('uses element offsets for a subrange across both edges of a data texture', () => {
  const writes: number[][] = []
  const gl = {
    RED: 1,
    texSubImage2D(...args: number[]) {
      writes.push([...args.slice(2, 6), args[9]!])
    }
  } as unknown as WebGL2RenderingContext
  uploadRows(gl, new Uint32Array(40), 4, 2, 0, 3, 13, 3)
  expect(writes).toEqual([
    [3, 0, 1, 1, 0],
    [0, 1, 4, 2, 4],
    [0, 3, 1, 1, 36]
  ])
  writes.length = 0
  uploadRows(gl, new Uint8Array(13), 4, gl.RED, 0, 3, 13)
  expect(writes).toEqual([
    [3, 0, 1, 1, 3],
    [0, 1, 4, 2, 4],
    [0, 3, 1, 1, 12]
  ])
})
