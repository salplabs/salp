import { describe, expect, it, vi } from 'vite-plus/test'
vi.mock('./parseJsonc', () => ({ parseJsonc: async (source: string) => JSON.parse(source) }))
import type { ProjectFileSystem } from './contracts'
import { HostFailure } from './protocol'
import {
  DEFAULT_WORLD_GLOB,
  worldDirectoryFromConfigValue,
  configuredWorldDirectories,
  deleteConfiguredWorld,
  deleteInstalledWorld,
  executeNativeWorldSync,
  listConfiguredWorlds,
  listNativeMinecraftWorlds,
  listNativeWorlds,
  loadNativeWorldIcon,
  planNativeWorldSync
} from './worldSync'

// vitest runs in Node by default, so `detectRuntimeKind()` reports `web`
// (no `window`), exercising the same guard a real browser build would hit.
describe('worldSync web stubs', () => {
  it('normalizes configured world globs to their creation roots', () => {
    expect(worldDirectoryFromConfigValue(DEFAULT_WORLD_GLOB)).toBe('worlds')
    expect(worldDirectoryFromConfigValue('./maps/*')).toBe('maps')
    expect(worldDirectoryFromConfigValue('../outside/*')).toBeNull()
  })

  it('falls back to worlds when the optional configuration is absent', async () => {
    const project = {
      readText: async () => {
        throw new DOMException('config.json is absent', 'NotFoundError')
      }
    } as unknown as ProjectFileSystem

    await expect(configuredWorldDirectories(project)).resolves.toEqual(['worlds'])
  })

  const plan = {
    direction: 'pull',
    worldName: 'demo',
    source: '/tmp/minecraftWorlds/demo',
    destination: '/tmp/project/worlds/demo',
    destinationExists: true,
    backup: false
  } as const
  it.each([
    ['listNativeMinecraftWorlds', () => listNativeMinecraftWorlds()],
    ['listNativeWorlds', () => listNativeWorlds('/tmp/project')],
    ['planNativeWorldSync', () => planNativeWorldSync('/tmp/project', { direction: 'push' })],
    ['executeNativeWorldSync', () => executeNativeWorldSync('/tmp/project', plan)],
    [
      'deleteConfiguredWorld',
      () => deleteConfiguredWorld('/tmp/project', '/tmp/project/worlds/demo')
    ],
    ['deleteInstalledWorld', () => deleteInstalledWorld('/tmp/minecraftWorlds/demo')],
    ['loadNativeWorldIcon', () => loadNativeWorldIcon('/tmp/project', '/tmp/project/worlds/demo')]
  ] as const)('%s rejects outside the desktop app', async (_name, call) => {
    await expect(call()).rejects.toThrow(/desktop app/)
  })

  it('lists the conventional worlds folder in a browser project without config', async () => {
    const project = {
      readText: async () => {
        throw new DOMException('config.json is absent', 'NotFoundError')
      },
      list: async (path = '') =>
        path === 'worlds' ? [{ kind: 'directory', name: 'demo', path: 'worlds/demo' }] : []
    } as unknown as ProjectFileSystem

    await expect(listConfiguredWorlds(project)).resolves.toEqual([
      { name: 'demo', path: 'worlds/demo' }
    ])
  })

  it('can preserve a parse failure when classifying files under possible world roots', async () => {
    const project = { readText: async () => '{' } as unknown as ProjectFileSystem
    await expect(configuredWorldDirectories(project)).resolves.toEqual(['worlds'])
    await expect(configuredWorldDirectories(project, 'throw')).rejects.toThrow()
  })

  it('preserves denied configuration reads instead of choosing fallback world roots', async () => {
    const project = {
      readText: async () => {
        throw new DOMException('permission revoked', 'NotAllowedError')
      }
    } as unknown as ProjectFileSystem
    await expect(configuredWorldDirectories(project)).rejects.toMatchObject({
      code: 'permission-denied',
      paths: ['config.json']
    })
  })

  it('preserves configured-root listing failures instead of reporting no worlds', async () => {
    const project = {
      readText: async () => {
        throw new HostFailure({
          code: 'not-found',
          message: 'absent',
          paths: ['config.json'],
          causes: []
        })
      },
      list: async () => {
        throw new DOMException('permission revoked', 'NotAllowedError')
      }
    } as unknown as ProjectFileSystem
    await expect(listConfiguredWorlds(project)).rejects.toMatchObject({
      code: 'permission-denied',
      paths: ['worlds']
    })
  })

  it('treats a missing optional world root as an empty listing', async () => {
    const project = {
      readText: async () => {
        throw new DOMException('absent', 'NotFoundError')
      },
      list: async () => {
        throw new DOMException('absent', 'NotFoundError')
      }
    } as unknown as ProjectFileSystem
    await expect(listConfiguredWorlds(project)).resolves.toEqual([])
  })

  it('starts every configured-root listing before any resolves and keeps sorted merge order', async () => {
    const roots = ['maps', 'worlds', 'extra']
    const resolvers = new Map<
      string,
      (entries: { kind: 'directory'; name: string; path: string }[]) => void
    >()
    let started = 0
    const project = {
      readText: async () => JSON.stringify({ worlds: roots.map(root => `${root}/*`) }),
      list: async (path = '') => {
        started += 1
        return new Promise<{ kind: 'directory'; name: string; path: string }[]>(resolve => {
          resolvers.set(path, resolve)
        })
      }
    } as unknown as ProjectFileSystem
    const pending = listConfiguredWorlds(project)
    await vi.waitFor(() => expect(started).toBe(roots.length))
    for (const root of [...roots].reverse()) {
      resolvers.get(root)!([
        { kind: 'directory', name: `${root}-world`, path: `${root}/${root}-world` }
      ])
    }
    await expect(pending).resolves.toEqual([
      { name: 'extra-world', path: 'extra/extra-world' },
      { name: 'maps-world', path: 'maps/maps-world' },
      { name: 'worlds-world', path: 'worlds/worlds-world' }
    ])
  })
})
