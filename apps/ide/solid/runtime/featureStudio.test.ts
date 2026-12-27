import { expect, it, vi } from 'vitest'
import { trackLifetimes } from '../../test/lifetimes'
import { vanillaPacks } from '~/shared/vanillaPacks'
import type { FeatureStudioDependencies } from './serviceContracts'
import { useNativeFeatureStudio } from './featureStudio'

const version = { edition: 'stable' as const, version: '1.26.60.5', revision: 'a'.repeat(40) }
vi.mock('~/shared/vanillaPacks', () => ({
  vanillaPacks: {
    state: () => ({ status: { kind: 'installed', version }, install: { kind: 'idle' } }),
    canDownload: () => false,
    ensure: vi.fn(async () => ({ kind: 'installed', version })),
    installedCatalog: vi.fn()
  }
}))

const newLifetime = trackLifetimes()

it('classifies vanilla resources as the project files they map to', async () => {
  vi.mocked(vanillaPacks.installedCatalog).mockResolvedValue({
    version,
    files: [
      { path: 'behavior_pack/loot_tables/chest.json', size: 1 },
      { path: 'resource_pack/textures/stone.png', size: 1 },
      { path: 'other/loot_tables/stray.json', size: 1 }
    ]
  } as never)
  const fileType = vi.fn((path: string) =>
    path.includes('loot_tables/') ? 'loot_table' : path.endsWith('.png') ? 'texture' : null
  )
  const page = {
    library: { workspace: { project: () => null } },
    featureStudio: {
      onOpen: () => () => {},
      creating: false,
      openFile: vi.fn(),
      studio: { kinds: () => [], namespace: () => 'demo', thumbnailRevision: () => 0 },
      created: vi.fn(),
      indexRevision: () => 0,
      listFiles: async () => [],
      fileType,
      project: () => null,
      // The project has no resource pack, and its behavior pack is its root.
      packRoots: () => ({ behaviorPack: '' })
    }
  } as unknown as FeatureStudioDependencies
  const scope = newLifetime()
  const model = scope.run(() => useNativeFeatureStudio(page))!
  const signal = new AbortController().signal
  await expect(model.commands.resources!('loot_table', signal)).resolves.toEqual([
    { value: 'loot_tables/chest.json', source: 'vanilla' }
  ])
  expect(fileType).toHaveBeenCalledWith('loot_tables/chest.json')
  await expect(model.commands.resources!('texture', signal)).resolves.toEqual([])
})
