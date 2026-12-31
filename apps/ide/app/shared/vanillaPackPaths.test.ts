import { describe, expect, it } from 'vitest'
import { vanillaResourcePath } from '@salplabs/ide-runtime/vanilla-resource'
import {
  canonicalVanillaPath,
  packFolder,
  projectPackRelativePath,
  vanillaProjectPath
} from './vanillaPackPaths'

describe('projectPackRelativePath', () => {
  it('strips the root of the pack holding the path', () => {
    const roots = { behaviorPack: 'BP/', resourcePack: 'RP' }
    expect(projectPackRelativePath('BP/loot_tables/a.json', roots)).toBe('loot_tables/a.json')
    expect(projectPackRelativePath('RP/textures/x.png', roots)).toBe('textures/x.png')
    expect(projectPackRelativePath('other/x.png', roots)).toBeNull()
  })

  it('prefers a pack folder over a pack at the project root, whatever their order', () => {
    expect(
      projectPackRelativePath('RP/textures/x.png', { behaviorPack: '', resourcePack: 'RP' })
    ).toBe('textures/x.png')
    expect(
      projectPackRelativePath('packs/RP/textures/x.png', {
        behaviorPack: 'packs',
        resourcePack: 'packs/RP'
      })
    ).toBe('textures/x.png')
    expect(
      projectPackRelativePath('loot_tables/a.json', { behaviorPack: '', resourcePack: 'RP' })
    ).toBe('loot_tables/a.json')
  })
})

const version = { edition: 'stable' as const, version: '1.26.60.5', revision: 'a'.repeat(40) }
const roots = { behaviorPack: 'packs/BP', resourcePack: 'packs/RP' }

it('maps pack roots without confusing sibling paths or virtual revisions', () => {
  expect(canonicalVanillaPath('packs/BP/entities/bee.json', roots)).toBe(
    'behavior_pack/entities/bee.json'
  )
  expect(canonicalVanillaPath('packs/BP2/entities/bee.json', roots)).toBeNull()
  expect(canonicalVanillaPath('RP/entity/bee.json', { behaviorPack: '', resourcePack: 'RP' })).toBe(
    'resource_pack/entity/bee.json'
  )
  expect(
    canonicalVanillaPath(vanillaResourcePath(version, 'resource_pack/entity/bee.json'), roots)
  ).toBe('resource_pack/entity/bee.json')
  // An unconfigured pack sits at its default folder, as the index places it.
  expect(canonicalVanillaPath('RP/entity/bee.json', { behaviorPack: 'packs/BP' })).toBe(
    'resource_pack/entity/bee.json'
  )
  expect(canonicalVanillaPath('BP/entities/bee.json', {})).toBe('behavior_pack/entities/bee.json')
})

it('reads unconfigured packs at their default folder but never copies into one', () => {
  expect(packFolder('resourcePack', { behaviorPack: 'BP' })).toBe('RP')
  expect(packFolder('resourcePack', { resourcePack: '/packs/RP/' })).toBe('packs/RP')
  expect(packFolder('resourcePack', { resourcePack: '' })).toBe('')
  expect(vanillaProjectPath('resource_pack/entity/bee.json', roots)).toBe(
    'packs/RP/entity/bee.json'
  )
  expect(vanillaProjectPath('resource_pack/entity/bee.json', { behaviorPack: 'BP' })).toBeNull()
})
