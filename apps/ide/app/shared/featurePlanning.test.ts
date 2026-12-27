import { describe, expect, it } from 'vitest'
import {
  featureBaseOf,
  featureKindPlural,
  featureKinds,
  filterFeatureBases
} from './featurePlanning'

describe('feature bases', () => {
  it('lists the kinds with duplicate rules and no single-file kind', () => {
    const ids = featureKinds().map(kind => kind.id)
    expect(ids).toEqual(
      expect.arrayContaining(['entity', 'block', 'item', 'attachable', 'particle'])
    )
    expect(ids).not.toContain('other')
    expect(featureKindPlural({ label: 'Entity' })).toBe('entities')
    expect(featureKindPlural({ label: 'Block' })).toBe('blocks')
  })

  it('matches every word against name, identifier and every version’s path', () => {
    const villager = featureBaseOf('entity', 'vanilla', {
      path: 'behavior_pack/entities/villager_v2.json',
      identifier: 'minecraft:villager_v2',
      displayName: 'Villager',
      folder: 'entities',
      variants: [
        { path: 'behavior_pack/entities/villager_v2.json', identifier: 'minecraft:villager_v2' },
        { path: 'behavior_pack/entities/villager.json', identifier: 'minecraft:villager' }
      ]
    })
    expect(filterFeatureBases([villager], 'villager')).toEqual([villager])
    expect(filterFeatureBases([villager], 'minecraft:villager_v2')).toEqual([villager])
    expect(filterFeatureBases([villager], 'entities/villager.json')).toEqual([villager])
    expect(filterFeatureBases([villager], 'villager pig')).toEqual([])
  })
})
