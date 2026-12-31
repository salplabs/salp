import { afterEach, describe, expect, it, vi } from 'vite-plus/test'
import type { Request } from '@salplabs/protocol'

const runtime = vi.hoisted(() => ({
  native: false,
  requests: [] as Request[],
  answer: (_request: Request): unknown => ({ type: 'empty' })
}))
vi.mock('./runtimeKind', () => ({
  detectRuntimeKind: () => (runtime.native ? 'tauri' : 'browser')
}))
vi.mock('./tauriServiceTransport', () => ({
  tauriServiceRequest: async (request: Request) => {
    runtime.requests.push(request)
    return runtime.answer(request)
  }
}))
vi.mock('./languageOps', () => ({
  languageVanilla: async (request: Request) => {
    runtime.requests.push(request)
    return runtime.answer(request)
  }
}))

const {
  requestInstalledVanillaCatalog,
  downloadVanillaRelease,
  requestVanillaReleases,
  removeStorage,
  requestStorage,
  requestVanillaCatalog,
  requestVanillaFile,
  requestVanillaInstallArchive,
  requestVanillaStatus,
  vanillaQueries
} = await import('./vanilla')
const { requestFeatureGroup } = await import('./featureGroups')

const version = {
  edition: 'stable',
  version: '1.26.60.5',
  revision: '15701fa9c13923f12662984c32c124327e40e3d3'
} as const
const catalog = { version, files: [{ path: 'resource_pack/textures/blocks/stone.png', size: 3 }] }

afterEach(async () => {
  runtime.answer = () => ({ type: 'empty' })
  await removeStorage('vanilla:reset')
  runtime.native = false
  runtime.requests = []
})

describe('vanilla packs', () => {
  it('shares installed revision catalogs across file opening and parallel texture reads', async () => {
    runtime.answer = () => ({ type: 'catalog', ...catalog })
    const first = requestInstalledVanillaCatalog(version)
    expect(requestInstalledVanillaCatalog(version)).toBe(first)
    await first
    expect(requestInstalledVanillaCatalog(version)).toBe(first)
    expect(
      runtime.requests.filter(request => request.request.type === 'installedCatalog')
    ).toHaveLength(1)
  })
  it('installs a full ZIP using the binary protocol and invalidates resolved catalogs', async () => {
    runtime.answer = () => ({ type: 'catalog', ...catalog })
    await requestVanillaCatalog({ version: version.version })
    const contents = new Uint8Array([1, 2, 3])
    await expect(
      requestVanillaInstallArchive(`bedrock-samples-v${version.version}-full.zip`, contents)
    ).resolves.toEqual(catalog)
    expect(runtime.requests.at(-1)).toEqual({
      domain: 'vanilla',
      request: {
        type: 'installArchive',
        fileName: `bedrock-samples-v${version.version}-full.zip`,
        contents
      }
    })
    await requestVanillaCatalog({ version: version.version })
    expect(runtime.requests.filter(request => request.request.type === 'catalog')).toHaveLength(2)
  })

  it('resolves catalogs once per edition and version and retries failures', async () => {
    runtime.answer = () => ({ type: 'catalog', ...catalog })
    await expect(requestVanillaCatalog()).resolves.toEqual(catalog)
    await expect(requestVanillaCatalog({ edition: 'stable', version: null })).resolves.toEqual(
      catalog
    )
    expect(runtime.requests).toEqual([
      { domain: 'vanilla', request: { type: 'catalog', edition: 'stable', version: null } }
    ])

    runtime.answer = () => {
      throw new Error('offline')
    }
    await expect(
      requestVanillaCatalog({ edition: 'preview', version: '1.26.70.23' })
    ).rejects.toThrow('offline')
    runtime.answer = () => ({ type: 'catalog', ...catalog })
    await expect(
      requestVanillaCatalog({ edition: 'preview', version: ' 1.26.70.23 ' })
    ).resolves.toEqual(catalog)
    expect(runtime.requests.at(-1)).toEqual({
      domain: 'vanilla',
      request: { type: 'catalog', edition: 'preview', version: '1.26.70.23' }
    })
  })

  it('answers layered queries without a session, raw bytes and cache entries without wire tags', async () => {
    runtime.native = true
    const seedPath = `__vanilla__/stable/1.26.60.5/${version.revision}/behavior_pack/entities/bee.json`
    const group = {
      seedPath,
      seedIdentifier: 'minecraft:bee',
      members: []
    }
    const bytes = new Uint8Array([1, 2, 3])
    const entries = [
      {
        id: 'vanilla:x',
        area: 'vanilla',
        scope: 'device',
        label: 'Stable 1.26.60.5',
        bytes: 3,
        edition: 'stable',
        version: '1.26.60.5',
        rebuildable: true,
        inUse: false
      }
    ]
    runtime.answer = request => {
      if (request.domain === 'language')
        return { type: 'queryResult', result: { type: 'featureGroup', group } }
      if (request.domain === 'storage') return { type: 'entries', entries }
      if (request.domain !== 'vanilla') throw new Error('wrong domain')
      if (request.request.type === 'file') return { type: 'file', bytes }
      return { type: 'status', selected: version, maxArchiveBytes: 256 }
    }
    await expect(requestFeatureGroup(vanillaQueries, seedPath, version)).resolves.toEqual(group)
    await expect(
      requestVanillaFile(version, 'resource_pack/textures/blocks/stone.png')
    ).resolves.toBe(bytes)
    await expect(requestStorage('/projects/demo')).resolves.toEqual(entries)
    await expect(requestVanillaStatus({ version: ' 1.26.60.5 ' })).resolves.toEqual({
      selected: version,
      maxArchiveBytes: 256
    })
    expect(runtime.requests.map(request => request.request)).toEqual([
      {
        type: 'query',
        sessionId: null,
        query: { type: 'featureGroup', path: seedPath, vanilla: version }
      },
      { type: 'file', version, path: 'resource_pack/textures/blocks/stone.png' },
      { type: 'list', rootPath: '/projects/demo' },
      { type: 'status', edition: 'stable', version: '1.26.60.5' }
    ])
  })

  it('forgets resolved catalogs after removing a cache entry', async () => {
    runtime.answer = () => ({ type: 'catalog', ...catalog })
    await requestVanillaCatalog({ version: '1.26.60.5' })
    runtime.answer = () => ({ type: 'empty' })
    await removeStorage('vanilla:stable_1.26.60.5_15701fa9c13923f12662984c32c124327e40e3d3')
    runtime.answer = () => ({ type: 'catalog', ...catalog })
    await requestVanillaCatalog({ version: '1.26.60.5' })
    expect(runtime.requests.filter(request => request.request.type === 'catalog')).toHaveLength(2)
  })
})

it('installs only through the explicit download action', async () => {
  runtime.answer = request =>
    request.request.type === 'releases'
      ? {
          type: 'releases',
          releases: [
            {
              edition: version.edition,
              version: version.version,
              bytes: 3,
              downloadUrl: 'https://example.test/full.zip'
            }
          ]
        }
      : { type: 'catalog', ...catalog }
  const releases = await requestVanillaReleases()
  expect(releases[0]?.version).toBe(version.version)
  expect(runtime.requests.some(request => request.request.type === 'download')).toBe(false)
  const progress = vi.fn()
  await expect(downloadVanillaRelease(version.edition, version.version, progress)).resolves.toEqual(
    catalog
  )
  expect(runtime.requests.some(request => request.request.type === 'download')).toBe(true)
  expect(progress).toHaveBeenCalledWith(expect.objectContaining({ phase: 'resolving' }))
})
