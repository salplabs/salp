import { describe, expect, it } from 'vitest'
import { expandedGroupPointers } from './jsonSchemaModel'

describe('Visual Editor schema prefetch', () => {
  const value = {
    'minecraft:entity': {
      description: { identifier: 'demo:mob' },
      components: { 'minecraft:health': { value: 20 } },
      events: { 'demo:go': { add: { component_groups: ['a'] } } }
    },
    format_version: '1.21.0'
  }

  it('lists every group shown expanded by default in one batch', () => {
    expect(expandedGroupPointers(value, { expanded: [], collapsed: [] }, 2)).toEqual([
      '/minecraft:entity',
      '/minecraft:entity/description',
      '/minecraft:entity/components',
      '/minecraft:entity/events'
    ])
  })

  it('follows explicit expansion and collapse state', () => {
    expect(
      expandedGroupPointers(
        value,
        {
          expanded: ['/minecraft:entity/components/minecraft:health'],
          collapsed: ['/minecraft:entity/events']
        },
        2
      )
    ).toEqual([
      '/minecraft:entity',
      '/minecraft:entity/description',
      '/minecraft:entity/components',
      '/minecraft:entity/components/minecraft:health'
    ])
  })
})
