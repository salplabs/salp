import { describe, expect, it } from 'vitest'
import { cullBlockGeometry, cullingRules } from './blockNeighbourhood'

const geometry = {
  description: { identifier: 'geometry.slab' },
  bones: [
    {
      name: 'slab',
      cubes: [
        {
          origin: [-8, 0, -8],
          size: [16, 8, 16],
          uv: { north: { uv: [0, 0] }, up: { uv: [0, 0] }, down: { uv: [0, 0] } }
        },
        { origin: [-8, 8, -8], size: [16, 8, 16], uv: [0, 0] }
      ]
    }
  ]
} as never
const rules = cullingRules({
  'minecraft:block_culling_rules': {
    description: { identifier: 'demo:slab' },
    rules: [
      { direction: 'down', geometry_part: { bone: 'slab', cube: 0, face: 'down' } },
      {
        direction: 'north',
        geometry_part: { bone: 'slab', cube: 0, face: 'north' },
        condition: 'same_block'
      },
      { direction: 'up', geometry_part: { bone: 'slab', cube: 1, face: 'up' } }
    ]
  }
})

describe('block neighbourhood culling', () => {
  it('drops faces against opaque neighbours, and against itself for same-block rules', () => {
    const faces = (result: { geometry: unknown }) =>
      Object.keys(
        (result.geometry as { bones: { cubes: { uv: object }[] }[] }).bones[0]!.cubes[0]!.uv
      )
    const stone = cullBlockGeometry(geometry, rules, { opaque: true, same: false })
    expect(faces(stone)).toEqual(['north', 'up'])
    expect(stone).toMatchObject({ culled: 1, skipped: 1 })
    const itself = cullBlockGeometry(geometry, rules, { opaque: false, same: true })
    expect(faces(itself)).toEqual(['up', 'down'])
    const glass = cullBlockGeometry(geometry, rules, { opaque: false, same: false })
    expect(glass.geometry).toBe(geometry)
    // The source is left as it was.
    expect(
      Object.keys((geometry as { bones: { cubes: { uv: object }[] }[] }).bones[0]!.cubes[0]!.uv)
    ).toHaveLength(3)
  })
})
