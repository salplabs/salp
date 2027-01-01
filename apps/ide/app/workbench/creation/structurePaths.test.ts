import { describe, expect, it } from 'vitest'
import { isConfiguredBehaviorPackPath } from './structurePaths'

describe('configured behavior pack paths', () => {
  it('accepts files within the configured behavior pack', () => {
    expect(isConfiguredBehaviorPackPath('BP/worldgen/structures/village.json')).toBe(true)
    expect(isConfiguredBehaviorPackPath('BP', 'BP')).toBe(true)
  })

  it('rejects resource-pack and similarly-prefixed paths', () => {
    expect(isConfiguredBehaviorPackPath('RP/worldgen/structures/village.json')).toBe(false)
    expect(isConfiguredBehaviorPackPath('BP2/worldgen/structures/village.json')).toBe(false)
  })

  it('supports non-default behavior pack roots', () => {
    expect(
      isConfiguredBehaviorPackPath('packs/game/worldgen/structure_sets/village.json', 'packs/game')
    ).toBe(true)
    expect(
      isConfiguredBehaviorPackPath('BP/worldgen/structure_sets/village.json', 'packs/game')
    ).toBe(false)
  })
})
