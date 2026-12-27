import { describe, expect, it } from 'vitest'
import { transformBuilderBlock } from './voxelBuilderTransforms'

const block = { name: 'minecraft:stone', states: {}, version: 1 }
describe('builder preview transforms', () => {
  it('transforms cardinal, numeric facing, stair, sign and pillar states without changing other state', () => {
    const original = {
      ...block,
      states: {
        'minecraft:cardinal_direction': 'north',
        facing_direction: 5,
        pillar_axis: 'x',
        weirdo_direction: 0,
        ground_sign_direction: 0,
        custom: 'north',
        powered_bit: true
      }
    }
    const rotated = transformBuilderBlock(original, 'rotate')
    expect(rotated.states).toEqual({
      'minecraft:cardinal_direction': 'east',
      facing_direction: 3,
      pillar_axis: 'z',
      weirdo_direction: 2,
      ground_sign_direction: 4,
      custom: 'north',
      powered_bit: true
    })
    expect(original.states.facing_direction).toBe(5)
    expect(
      transformBuilderBlock(
        { ...block, states: { facing_direction: 1, pillar_axis: 'y' } },
        'rotate'
      ).states
    ).toEqual({ facing_direction: 1, pillar_axis: 'y' })
  })
})
