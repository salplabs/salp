import { describe, expect, it } from 'vitest'
import {
  flowComponentCategory,
  flowComponentCategoryLabel,
  flowLibraryMatch,
  groupFlowComponents
} from '@salpland/editor-flow'

describe('Flow component library', () => {
  it('classifies component families by their Bedrock name', () => {
    expect(flowComponentCategory('minecraft:navigation.walk')).toBe('navigation')
    expect(flowComponentCategory('minecraft:behavior.random_stroll')).toBe('behavior')
    expect(flowComponentCategory('minecraft:health')).toBe('components')
    expect(flowComponentCategoryLabel('navigation')).toBe('Navigation')
  })

  it('supports substring and fuzzy search', () => {
    expect(flowLibraryMatch('minecraft:behavior.random_stroll', 'random')).toBe(true)
    expect(flowLibraryMatch('minecraft:behavior.random_stroll', 'brs')).toBe(true)
    expect(flowLibraryMatch('minecraft:behavior.random_stroll', 'navigation')).toBe(false)
  })

  it('groups entries in stable category order', () => {
    const groups = groupFlowComponents([
      ['minecraft:health', {}],
      ['minecraft:behavior.random_stroll', {}],
      ['minecraft:navigation.walk', {}]
    ])

    expect(groups.map(group => group.id)).toEqual(['navigation', 'behavior', 'components'])
    expect(groups.map(group => group.entries[0]?.[0])).toEqual([
      'minecraft:navigation.walk',
      'minecraft:behavior.random_stroll',
      'minecraft:health'
    ])
  })
})
