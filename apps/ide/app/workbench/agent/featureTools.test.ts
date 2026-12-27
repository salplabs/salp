import { expect, it } from 'vitest'
import { vanillaResourcePath } from '@salpland/ide-runtime/vanilla-resource'
import { describeFeatureBases } from './featureTools'

const version = { edition: 'stable' as const, version: '1.26.60.5', revision: 'a'.repeat(40) }
const list = { kind: 'entity', offset: 0, limit: 10 }

it('lists older vanilla versions as resource paths in the base release', () => {
  const text = describeFeatureBases(
    [
      {
        kind: 'entity',
        source: 'vanilla',
        path: 'behavior_pack/entities/pig.json',
        identifier: 'minecraft:pig',
        displayName: 'Pig',
        folder: 'entities',
        variants: [
          { path: 'behavior_pack/entities/pig.json', identifier: 'minecraft:pig' },
          { path: 'behavior_pack/entities/pig_v1.json', identifier: 'minecraft:pig' }
        ],
        openPath: vanillaResourcePath(version, 'behavior_pack/entities/pig.json')
      }
    ],
    { ...list, source: 'vanilla' }
  )
  expect(text).toContain(
    `${vanillaResourcePath(version, 'behavior_pack/entities/pig.json')} — Pig (minecraft:pig); older versions: ${vanillaResourcePath(version, 'behavior_pack/entities/pig_v1.json')}\n`
  )
})

it('keeps project paths for project bases', () => {
  const text = describeFeatureBases(
    [
      {
        kind: 'entity',
        source: 'project',
        path: 'BP/entities/pig.json',
        identifier: 'demo:pig',
        displayName: 'Pig',
        folder: 'entities',
        variants: [
          { path: 'BP/entities/pig.json', identifier: 'demo:pig' },
          { path: 'BP/entities/old/pig.json', identifier: 'demo:pig' }
        ]
      }
    ],
    { ...list, source: 'project' }
  )
  expect(text).toContain(
    'BP/entities/pig.json — Pig (demo:pig); older versions: BP/entities/old/pig.json\n'
  )
})
