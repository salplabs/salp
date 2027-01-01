import { createRoot, createSignal, flush } from '@solidjs/signals'
import { describe, expect, it, vi } from 'vitest'
import type { VanillaPacksState } from '~/vanillaPacks'
import { createVanillaSettings, type VanillaSettingsSource } from './vanillaSettings'

vi.mock('@salplabs/ide-runtime/browser', () => ({
  requestVanillaCatalog: vi.fn(),
  requestVanillaFile: vi.fn(),
  requestStorage: vi.fn(),
  removeStorage: vi.fn(),
  requestVanillaInstallArchive: vi.fn(),
  requestVanillaReleases: vi.fn(),
  requestVanillaStatus: vi.fn(),
  requestInstalledVanillaCatalog: vi.fn(),
  downloadVanillaRelease: vi.fn(),
  detectRuntimeKind: vi.fn(() => 'browser')
}))

const storageDefaults = {
  backend: 'files',
  inUse: false,
  rebuildable: true,
  removable: true
} as const
const serverEntry = {
  ...storageDefaults,
  areaLabel: 'Server',
  id: 'b',
  label: 'Server',
  bytes: 20,
  area: 'bds',
  scope: 'device'
} as const
const version = { edition: 'stable' as const, version: '1.21.50', revision: 'r1' }
const settle = async () => {
  await new Promise(resolve => setTimeout(resolve, 0))
  flush()
}

function harness(source: Partial<VanillaSettingsSource> = {}, rootPath?: string) {
  const full: VanillaSettingsSource = {
    storage: vi.fn<VanillaSettingsSource['storage']>(async () => [
      {
        ...storageDefaults,
        areaLabel: 'Vanilla packs',
        id: 'a',
        label: 'Vanilla packs 1.21.50',
        bytes: 10,
        area: 'vanilla',
        scope: 'device'
      },
      serverEntry
    ]),
    remove: vi.fn(async () => {}),
    releases: vi.fn(async () => []),
    ...source
  }
  const [state, setState] = createSignal<VanillaPacksState>({
    status: { kind: 'missing' },
    install: { kind: 'idle' }
  })
  const packs = {
    state,
    canDownload: () => true,
    ensure: vi.fn(async () => state().status),
    refresh: vi.fn(async () => state().status),
    request: vi.fn(async () => 'cancelled' as const)
  }
  let dispose!: () => void
  const settings = createRoot(release => {
    dispose = release
    return createVanillaSettings(full, packs, () => rootPath)
  })
  return { settings, source: full, packs, setState, dispose }
}

describe('vanilla settings runtime', () => {
  it('shows the shared packs state and installs only through the shared request', async () => {
    const test = harness()
    flush()
    expect(test.settings.packs.state().status).toEqual({ kind: 'missing' })
    test.settings.packs.request()
    expect(test.packs.request).toHaveBeenCalledOnce()
    test.setState({
      status: { kind: 'missing' },
      install: { kind: 'running', progress: { phase: 'download', completed: 1, total: 2 } }
    })
    flush()
    expect(test.settings.packs.state().install).toMatchObject({ kind: 'running' })
    test.dispose()
  })

  it('lists the new download once an install finishes', async () => {
    const test = harness()
    test.settings.loadStorage()
    await settle()
    expect(test.source.storage).toHaveBeenCalledOnce()
    test.setState({ status: { kind: 'installed', version }, install: { kind: 'idle' } })
    await settle()
    expect(test.source.storage).toHaveBeenCalledTimes(2)
    test.dispose()
  })

  it('removes a cache entry, checks the packs again and reports failures', async () => {
    const remove = vi
      .fn()
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error('In use'))
    const test = harness({ remove })
    test.settings.loadStorage()
    await settle()
    expect(test.settings.storage().entries.map(entry => entry.id)).toEqual(['a', 'b'])
    vi.mocked(test.source.storage).mockResolvedValueOnce([serverEntry])
    test.settings.removeStorage('a')
    flush()
    expect(test.settings.storage().removing).toEqual(['a'])
    test.settings.removeStorage('a')
    await settle()
    await settle()
    expect(remove).toHaveBeenCalledTimes(1)
    expect(test.packs.refresh).toHaveBeenCalledOnce()
    expect(test.settings.storage()).toMatchObject({ removing: [], error: null })
    expect(test.settings.storage().entries.map(entry => entry.id)).toEqual(['b'])
    test.settings.removeStorage('b')
    await settle()
    expect(test.settings.storage()).toMatchObject({ removing: [], error: 'In use' })
    test.dispose()
  })

  it('lists and removes project entries with the open project root', async () => {
    const remove = vi.fn(async () => {})
    const storage = vi.fn<VanillaSettingsSource['storage']>(async () => [
      {
        id: 'project-cache:build',
        label: 'Build cache',
        bytes: 5,
        ...storageDefaults,
        areaLabel: 'Build cache',
        area: 'projectCache',
        scope: 'project'
      },
      {
        id: 'script-types:npm',
        label: 'Other npm packages',
        bytes: 5,
        ...storageDefaults,
        areaLabel: 'Script types',
        area: 'scriptTypes',
        scope: 'device'
      }
    ])
    const test = harness({ storage, remove }, '/projects/demo')
    test.settings.loadStorage()
    await settle()
    expect(storage).toHaveBeenCalledWith('/projects/demo', undefined)
    expect(test.settings.storage().projectListed).toBe(true)
    test.settings.removeStorage('project-cache:build')
    await settle()
    test.settings.removeStorage('script-types:npm')
    await settle()
    expect(remove.mock.calls).toEqual([
      ['project-cache:build', '/projects/demo'],
      ['script-types:npm', undefined]
    ])
    // Only removing vanilla packs checks the installed release again.
    expect(test.packs.refresh).not.toHaveBeenCalled()
    test.dispose()
  })

  it('sizes only the areas a page asks for, and its reloads keep asking for them', async () => {
    const test = harness({}, '/projects/demo')
    test.settings.loadStorage(['vanilla'])
    await settle()
    expect(test.source.storage).toHaveBeenLastCalledWith('/projects/demo', ['vanilla'])
    expect(test.settings.storage().projectListed).toBe(false)
    test.settings.removeStorage('a')
    await settle()
    expect(test.source.storage).toHaveBeenLastCalledWith('/projects/demo', ['vanilla'])
    test.settings.loadStorage()
    await settle()
    expect(test.source.storage).toHaveBeenLastCalledWith('/projects/demo', undefined)
    test.dispose()
  })
})
