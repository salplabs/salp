import type { GeometryEntry } from '@salplabs/editor-model'
import { expect, it } from 'vitest'
import { geometryChanges } from './geometryChanges'

it('separates local edits from structural changes in fresh JSON snapshots', () => {
  const bone = {
    name: 'hand',
    locators: { tip: [1, 2, 3] },
    cubes: [{ size: [2, 2, 2], uv: [1, 2] }]
  } satisfies NonNullable<GeometryEntry['bones']>[number]
  const before = { bones: [bone] }
  const after = structuredClone(before)
  expect(geometryChanges(before, after)).toEqual([])
  after.bones[0]!.locators.tip[0] = 4
  expect(geometryChanges(before, after)).toEqual([
    { kind: 'locator', bone: 'hand', locator: 'tip' }
  ])
  after.bones[0]!.cubes[0]!.uv[0] = 3
  expect(geometryChanges(before, after)).toEqual([{ kind: 'topology' }])
  after.bones[0]!.locators.tip[0] = 1
  expect(geometryChanges(before, after)).toEqual([{ kind: 'cube-uv', bone: 'hand', cube: 0 }])
  after.bones[0]!.cubes[0]!.size[0] = 7
  expect(geometryChanges(before, after)).toEqual([{ kind: 'cube-geometry', bone: 'hand', cube: 0 }])
  expect(geometryChanges({ bones: [bone, bone] }, { bones: [bone, after.bones[0]!] })).toEqual([
    { kind: 'topology' }
  ])
})
