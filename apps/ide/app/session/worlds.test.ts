import { flush } from '@solidjs/signals'
import { expect, it, vi } from 'vitest'
import { listConfiguredWorlds, type WorldEntry } from '@salplabs/ide-runtime/browser/shell'
import { trackLifetimes } from '../../test/lifetimes'
import { createWorldDiscovery } from './worlds'

vi.mock('@salplabs/ide-runtime/browser/shell', () => ({ listConfiguredWorlds: vi.fn() }))
vi.mock('@salplabs/ide-runtime/desktop', () => ({
  listNativeWorlds: async () => {
    throw new Error('Minecraft is unavailable')
  }
}))
vi.mock('~/utils/projectOperation', () => ({
  captureProjectOperation: () => ({ isCurrent: () => true, fs: {} })
}))

const lifetime = trackLifetimes()
function discovery(runtimeKind: 'web' | 'tauri') {
  vi.mocked(listConfiguredWorlds).mockClear()
  const project = { locationKey: 'demo' }
  const options = {
    workspace: {
      currentProject: () => project,
      project: () => project,
      runtimeKind: () => runtimeKind,
      snapshot: () => ({ runtimeKind })
    },
    documents: { activationRevision: () => 1 },
    allowed: () => false
  } as unknown as Parameters<typeof createWorldDiscovery>[0]
  return lifetime().run(() => createWorldDiscovery(options))
}

it('keeps the configured worlds without reading them twice when Minecraft fails', async () => {
  const worlds = discovery('tauri')
  const world = { name: 'Local', path: 'worlds/Local' }
  vi.mocked(listConfiguredWorlds).mockResolvedValueOnce([world])
  await worlds.refresh()
  flush()
  expect(worlds.status()).toBe('failed')
  expect(worlds.targets()).toEqual([{ ...world, location: 'project' }])
  expect(listConfiguredWorlds).toHaveBeenCalledOnce()
})

it('starts on demand and keeps the newest world list when an older search fails', async () => {
  const worlds = discovery('web')
  flush()
  worlds.onAppMenuOpen('File')
  expect(listConfiguredWorlds).not.toHaveBeenCalled()
  let reject!: (reason: Error) => void
  const older = new Promise<WorldEntry[]>((_, fail) => {
    reject = fail
  })
  const world = { name: 'New', path: 'worlds/New' }
  vi.mocked(listConfiguredWorlds).mockReturnValueOnce(older).mockResolvedValueOnce([world])
  const first = worlds.refresh()
  worlds.onAppMenuOpen('Build')
  await vi.waitFor(() => expect(worlds.status()).toBe('ready'))
  reject(new Error('Previous search failed'))
  await first
  flush()
  expect(worlds.status()).toBe('ready')
  expect(worlds.targets()).toEqual([{ ...world, location: 'project' }])
})
