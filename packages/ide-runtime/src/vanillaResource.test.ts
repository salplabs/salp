import { expect, it } from 'vite-plus/test'
import { parseVanillaResourcePath, vanillaResourcePath } from './vanillaResource'

it('keeps vanilla revisions distinct and refuses unsafe resource paths', () => {
  const version = { edition: 'stable' as const, version: '1.26.60.5', revision: 'a'.repeat(40) }
  const path = vanillaResourcePath(version, 'resource_pack/models/entity/bee.geo.json')
  expect(parseVanillaResourcePath(path)).toEqual({
    version,
    path: 'resource_pack/models/entity/bee.geo.json'
  })
  expect(
    vanillaResourcePath(
      { ...version, revision: 'b'.repeat(40) },
      'resource_pack/models/entity/bee.geo.json'
    )
  ).not.toBe(path)
  for (const file of [
    'resource_pack/../escape',
    'resource_pack/a\\b',
    'resource_pack//x',
    'resource_pack/./x',
    'other/x'
  ]) {
    expect(() => vanillaResourcePath(version, file)).toThrow()
  }
  expect(parseVanillaResourcePath(path.replace('stable', 'unknown'))).toBeNull()
})
