import { describe, expect, it } from 'vite-plus/test'
import { ElementBoundsIndex } from './elementBoundsIndex'
import { compileBedrockGeometry } from '../core/geometryCompiler'

const description = { identifier: 'geometry.bounds', texture_width: 16, texture_height: 16 }
describe('ElementBoundsIndex', () => {
  it('excludes faceless origins and updates both inward and outward extrema exactly', () => {
    const source = {
      description,
      bones: [
        {
          name: 'body',
          cubes: [
            {
              origin: [10, 11, 12] as [number, number, number],
              size: [2, 3, 4] as [number, number, number],
              uv: [0, 0] as [number, number]
            },
            {
              origin: [0, 0, 0] as [number, number, number],
              size: [1, 1, 1] as [number, number, number],
              uv: {}
            },
            {
              origin: [20, 21, 22] as [number, number, number],
              size: [1, 1, 1] as [number, number, number],
              uv: [0, 0] as [number, number]
            }
          ]
        }
      ]
    }
    const compiled = compileBedrockGeometry(source)
    const index = new ElementBoundsIndex(compiled.elements)
    expect(index.bounds()).toEqual(compiled.bounds)
    for (const value of [30, 14, -10]) {
      source.bones[0]!.cubes[0]!.origin[0] = value
      const fresh = compileBedrockGeometry(source)
      compiled.elements.bounds.set(fresh.elements.bounds.subarray(0, 6), 0)
      index.update(0)
      expect(index.bounds()).toEqual(fresh.bounds)
    }
  })
  it('handles zero, one, and non-power-of-two element populations', () => {
    for (const count of [0, 1, 3, 7]) {
      const compiled = compileBedrockGeometry({
        description,
        bones: [
          {
            name: 'body',
            cubes: Array.from({ length: count }, (_, i) => ({
              origin: [i, i, i],
              size: [1, 1, 1],
              uv: {}
            }))
          }
        ]
      })
      const index = new ElementBoundsIndex(compiled.elements)
      expect(index.bounds()).toEqual(compiled.bounds)
    }
  })
  it('includes non-cube primitive bounds beside updated cubes', () => {
    const compiled = compileBedrockGeometry({
      description,
      bones: [
        {
          name: 'body',
          cubes: [{ origin: [1, 2, 3], size: [1, 1, 1], uv: [0, 0] }],
          poly_mesh: {
            positions: [
              [20, 21, 22],
              [25, 21, 22],
              [20, 28, 22]
            ],
            normals: [[0, 0, 1]],
            uvs: [
              [0, 0],
              [1, 0],
              [0, 1]
            ],
            polys: [
              [
                [0, 0, 0],
                [1, 0, 1],
                [2, 0, 2]
              ]
            ]
          }
        }
      ]
    })
    expect(compiled.diagnostics).toEqual([])
    const index = new ElementBoundsIndex(compiled.elements)
    expect(index.bounds()).toEqual(compiled.bounds)
    compiled.elements.bounds.set([0, 0, 0, 1, 1, 1], 0)
    index.update(0)
    expect(index.bounds()).toEqual({ min: [-25, 0, 0], max: [1, 28, 22] })
  })
})

it('bounds storage grows by blocks and replaces extrema across block boundaries', () => {
  const count = 50000
  const elements = {
    count,
    faceCount: new Uint32Array(count).fill(6),
    bounds: new Float64Array(count * 6)
  } as import('../core/types').CompiledElements
  const index = new ElementBoundsIndex(elements)
  expect(index['levels'].reduce((bytes, level) => bytes + level.byteLength, 0)).toBeLessThan(80000)
  for (const i of [0, 31, 32, 1023, 1024, count - 1]) {
    elements.bounds.set([-1, -2, -3, 4, 5, 6], i * 6)
    index.update(i)
    expect(index.bounds()).toEqual({ min: [-1, -2, -3], max: [4, 5, 6] })
    elements.bounds.fill(0, i * 6, i * 6 + 6)
    index.update(i)
    expect(index.bounds()).toEqual({ min: [0, 0, 0], max: [0, 0, 0] })
  }
})
