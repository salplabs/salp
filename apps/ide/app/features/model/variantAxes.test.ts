import { describe, expect, it } from 'vitest'
import { variantAxes, variantCells } from './variantAxes'

const entity = {
  definition: {
    description: { scripts: { animate: [{ walk: 'query.is_moving' }] } },
    controllers: {},
    renderControllers: {
      'controller.render.critter': {
        arrays: { textures: { 'Array.coats': ['Texture.a', 'Texture.b', 'Texture.c'] } },
        textures: ['Array.coats[query.variant]'],
        part_visibility: [{ saddle: 'query.is_saddled' }]
      }
    }
  },
  clips: {},
  hiddenBones: () => [],
  material: null,
  texture: null
} as never

describe('variant grids', () => {
  it('takes rows from an indexed skins array and columns from a yes/no query', () => {
    const axes = variantAxes(entity)
    expect(axes).toEqual({
      rows: { query: 'variant', values: [0, 1, 2] },
      columns: { query: 'is_saddled', values: [0, 1] }
    })
    const cells = variantCells(axes, { modified_move_speed: 0 })
    expect(cells).toHaveLength(3)
    expect(cells[2]![1]).toEqual({ modified_move_speed: 0, variant: 2, is_saddled: 1 })
  })

  it('has no axes for an entity without variants', () => {
    expect(variantAxes(null)).toEqual({ rows: null, columns: null })
  })
})
