import { describe, expect, it } from 'vite-plus/test'
import { compileBedrockGeometry } from './geometryCompiler'
import { compileBedrockGeometryAsync, compiledTransfers } from './compileAsync'
import type { IGeoSchema } from '../Schema/Model'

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
