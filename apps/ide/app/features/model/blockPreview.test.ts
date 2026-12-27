import { describe, expect, it } from 'vitest'
import {
  blockPreviewContext,
  blockStates,
  defaultBlockStateValues,
  plainsTint
} from './blockPreview'

describe('block previews', () => {
  it('reads declared states: value lists and integer ranges', () => {
    const declared = blockStates({
      'minecraft:block': {
        description: {
          identifier: 'demo:lamp',
          states: {
            'demo:lit': [false, true],
            'demo:color': ['red', 'blue'],
            'demo:level': { values: { min: 0, max: 3 } },
            'demo:bad': {}
          }
        }
      }
    })
    expect(declared).toEqual({
      identifier: 'demo:lamp',
      states: [
        { name: 'demo:lit', values: [false, true] },
        { name: 'demo:color', values: ['red', 'blue'] },
        { name: 'demo:level', values: [0, 1, 2, 3] }
      ]
    })
    expect(defaultBlockStateValues(declared.states)).toEqual({
      'demo:lit': false,
      'demo:color': 'red',
      'demo:level': 0
    })
    expect(blockStates(null)).toEqual({ identifier: null, states: [] })
  })

  it('maps material instances to entity materials and texture files', () => {
    const context = blockPreviewContext(
      'demo:lamp',
      {
        geometry: { bones: [] },
        materials: {
          '*': { texture: 'textures/blocks/lamp', renderMethod: 'opaque' },
          glass: {
            texture: 'textures/blocks/glass',
            renderMethod: 'blend',
            tintMethod: 'grass',
            unshaded: true
          }
        }
      } as never,
      { 'textures/blocks/lamp': 'RP/textures/blocks/lamp.png', 'textures/blocks/glass': null }
    )
    expect(context.materials).toEqual({ default: 'entity', glass: 'entity_alphablend' })
    expect(context.materialTexturePaths).toEqual({ default: 'RP/textures/blocks/lamp.png' })
    expect(context.materialTintMethods).toEqual({ glass: 'grass' })
    expect(context.unshadedMaterials).toEqual(['glass'])
  })

  it('tints as the plains do until a biome is picked', () => {
    expect(plainsTint('grass')).toHaveLength(3)
    expect(plainsTint('grass')).not.toEqual(plainsTint('birch_foliage'))
    expect(plainsTint('Default_Foliage')).toEqual(plainsTint('default_foliage'))
  })
})
