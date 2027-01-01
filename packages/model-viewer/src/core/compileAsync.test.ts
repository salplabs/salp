import { describe, expect, it } from 'vite-plus/test'
import { packBoxes } from './boxTransfer'
import { compileBedrockGeometry, compileTables } from './geometryCompiler'
import { compileBedrockGeometryAsync, compiledTransfers } from './compileAsync'
import type { IGeoSchema } from '../schema/model'

const geometry: IGeoSchema = {
  description: { identifier: 'geometry.worker', texture_width: 64, texture_height: 64 },
  bones: [
    {
      name: 'root',
      pivot: [0, 0, 0],
      locators: { hand: [1, 2, 3] },
      cubes: Array.from({ length: 40 }, (_, index) => ({
        origin: [index, 0, 0],
        size: [1, 2, 1],
        uv: [index % 8, 0]
      }))
    },
    { name: 'child', parent: 'root', pivot: [0, 4, 0], rotation: [10, 0, 0], cubes: [] }
  ]
}

describe('compiling off the main thread', () => {
  it('moves every table across a worker boundary intact', () => {
    const compiled = compileBedrockGeometry(geometry)
    const transfers = compiledTransfers(compiled)
    expect(transfers.length).toBeGreaterThan(5)
    const moved = structuredClone(compiled, { transfer: transfers })
    expect(moved).toEqual(compileBedrockGeometry(geometry))
  })

  it('compiles inline without workers or below the threshold', async () => {
    expect(await compileBedrockGeometryAsync(geometry, 1)).toEqual(compileBedrockGeometry(geometry))
    expect(await compileBedrockGeometryAsync(geometry)).toEqual(compileBedrockGeometry(geometry))
  })
})

it('transfers mixed box and custom geometry without rounding or changing source order', () => {
  const plain = geometry.bones![0]!
  const source: IGeoSchema = {
    ...geometry,
    bones: [
      plain,
      {
        name: 'custom',
        cubes: [
          plain.cubes![0]!,
          { origin: [0, 0, 0], size: [3, 3, 3], uv: { north: { uv: [0, 0] } } }
        ]
      },
      {
        name: 'last',
        parent: 'root',
        mirror: true,
        inflate: 0.03,
        cubes: [{ origin: [-0.1, 7, 5], size: [0.2, 1.3, 1], uv: [3.25, 4.125] }]
      }
    ]
  }
  const expected = compileBedrockGeometry(source)
  const packed = packBoxes(source, 43)!
  expect([...packed.boxes.counts]).toEqual([40, 0, 1])
  const moved = structuredClone(packed, {
    transfer: [packed.boxes.counts.buffer, packed.boxes.values.buffer]
  })
  expect(compileTables(moved.geometry, {}, moved.boxes)).toEqual(expected)
  expect(compileBedrockGeometry(source)).toEqual(expected)
})

it('preserves inherited and explicitly overridden box mirrors across a mixed transfer', () => {
  const box = geometry.bones![0]!.cubes![0]!
  const source: IGeoSchema = {
    bones: [
      {
        name: 'mixed',
        cubes: [
          { ...box, mirror: true },
          { ...box, rotation: [0, 20, 0] }
        ]
      },
      { name: 'plain', cubes: [box, { ...box, mirror: true }] },
      { name: 'inherited', mirror: true, cubes: [{ ...box, mirror: false }, box] }
    ]
  }
  const packed = packBoxes(source, 6)!
  expect([...packed.boxes.counts]).toEqual([0, 2, 2])
  expect([...packed.boxes.mirrors.subarray(0, 4)]).toEqual([0, 2, 1, 0])
  const moved = structuredClone(packed, {
    transfer: [packed.boxes.counts.buffer, packed.boxes.values.buffer]
  })
  expect(packed.boxes.mirrors.byteLength).toBe(0)
  expect(compileTables(moved.geometry, {}, moved.boxes)).toEqual(compileBedrockGeometry(source))
})
