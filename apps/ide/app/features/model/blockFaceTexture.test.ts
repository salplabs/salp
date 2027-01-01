import { expect, it } from 'vitest'
import { blockFaceTexture, activeBlockMaterials } from './blockFaceTexture'

const lantern = {
  format_version: '1.26.0',
  'minecraft:block': {
    description: { identifier: 'demo:lantern' },
    components: {
      'minecraft:material_instances': {
        '*': { texture: 'lantern' },
        up: { texture: 'lantern_top' },
        north: '*',
        glow: { texture: 'lantern_glow' }
      }
    },
    permutations: [
      {
        condition: 'lit',
        components: { 'minecraft:material_instances': { '*': { texture: 'lantern_lit' } } }
      }
    ]
  }
}

it("finds a face's texture through its instance, its side, and *", () => {
  const materials = activeBlockMaterials(lantern, 'placed', () => false)
  expect(blockFaceTexture(materials, 'up', null)).toBe('lantern_top')
  expect(blockFaceTexture(materials, 'north', null)).toBe('lantern')
  expect(blockFaceTexture(materials, 'east', null)).toBe('lantern')
  expect(blockFaceTexture(materials, 'east', 'glow')).toBe('lantern_glow')
})

it('takes the materials of a permutation that holds, and the placed look for an item', () => {
  const lit = activeBlockMaterials(lantern, 'placed', condition => condition === 'lit')
  expect(blockFaceTexture(lit, 'up', null)).toBe('lantern_lit')
  expect(
    blockFaceTexture(
      activeBlockMaterials(lantern, 'item', () => false),
      'up',
      null
    )
  ).toBe('lantern_top')
})
