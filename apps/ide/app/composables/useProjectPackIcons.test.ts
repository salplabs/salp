import { createEffect, createSignal } from '@solidjs/signals'
import { whenSettled as settled } from '~/runtime/settled'
import { expect, it, vi } from 'vitest'
import { createLifetime } from '~/runtime/owner'
import type { AssetChangeBus } from '@salplabs/asset-source'
import type { ProjectFileSystem } from '@salplabs/ide-runtime/protocol'
import { opfsEntry } from '../../test/projectCatalog'
import { useProjectPackIcons } from './useProjectPackIcons'

const ports = vi.hoisted(() => ({
  read: vi.fn(),
  store: vi.fn(),
  load: vi.fn(async () => new Map())
}))
vi.mock('../utils/projectPackIcon', () => ({ readProjectPackIcon: ports.read }))
vi.mock('../utils/packIconCache', () => ({
  loadPackIconCache: ports.load,
  storePackIcon: ports.store,
  deletePackIcons: vi.fn(),
  packIconToCacheEntry: async (bytes: Uint8Array) => ({
    dataUrl: `icon:${bytes[0]}`,
    pixelated: true,
    updatedAt: 1
  })
}))
const entry = (id: string) => ({ ...opfsEntry(id), locationKey: id })

it('publishes a background icon discovery batch once and retains unchanged icon identities', async () => {
  ports.store.mockReset()
  const first = Promise.withResolvers<Uint8Array>(),
    second = Promise.withResolvers<Uint8Array>()
  ports.read.mockImplementation((fs: { id: string }) =>
    fs.id === 'first' ? first.promise : second.promise
  )
  const scope = createLifetime()
  const seen: Record<string, unknown>[] = []
  const f = scope.run(() => {
    const [projects, setProjects] = createSignal([entry('first'), entry('second')])
    const icons = useProjectPackIcons({
      projects,
      catalogBusy: () => false,
      current: () => null,
      assetChanges: { subscribe: () => () => {} } as unknown as AssetChangeBus,
      fileSystem: async project => ({ id: project.id }) as unknown as ProjectFileSystem
    })
    createEffect(icons, value => {
      seen.push(value)
    })
    return { icons, setProjects }
  })
  await settled()
  await Promise.resolve()
  first.resolve(new Uint8Array([1]))
  await settled()
  expect(seen).toHaveLength(1)
  second.resolve(new Uint8Array([2]))
  await vi.waitFor(() => expect(seen).toHaveLength(2))
  expect(Object.keys(f.icons())).toEqual(['first', 'second'])
  const original = f.icons().first
  f.setProjects([entry('first'), entry('second')])
  await settled()
  expect(f.icons().first).toBe(original)
  expect(seen).toHaveLength(2)
  scope.dispose()
})

it('drops late icon reads after their owner closes', async () => {
  ports.store.mockReset()
  const icon = Promise.withResolvers<Uint8Array>()
  ports.read.mockReturnValue(icon.promise)
  const scope = createLifetime()
  scope.run(() =>
    useProjectPackIcons({
      projects: () => [entry('late')],
      catalogBusy: () => false,
      current: () => null,
      assetChanges: { subscribe: () => () => {} } as unknown as AssetChangeBus,
      fileSystem: async () => ({}) as ProjectFileSystem
    })
  )
  await settled()
  scope.dispose()
  icon.resolve(new Uint8Array([1]))
  await Promise.resolve()
  await Promise.resolve()
  expect(ports.store).not.toHaveBeenCalled()
})
