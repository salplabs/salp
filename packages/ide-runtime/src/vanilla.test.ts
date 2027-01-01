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
  statelessLanguageService: () => ({
    request: async (request: Request) => {
      runtime.requests.push(request)
      return runtime.answer(request)
    }
  })
}))

const {
  requestInstalledVanillaCatalog,
  downloadVanillaRelease,
  requestVanillaReleases,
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

afterEach(() => {
  runtime.answer = () => ({ type: 'empty' })
  runtime.native = false
  runtime.requests = []
})

describe('vanilla packs', () => {
  it('installs a full ZIP using the binary protocol', async () => {
    runtime.answer = () => ({ type: 'catalog', ...catalog })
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
  })

  it('lists the newest installed release each time, also when another window installed it', async () => {
    runtime.answer = () => ({ type: 'catalog', ...catalog })
    await expect(requestVanillaCatalog()).resolves.toEqual(catalog)
    const newer = { ...catalog, version: { ...version, version: '1.26.70.1', revision: 'newer' } }
    runtime.answer = () => ({ type: 'catalog', ...newer })
    await expect(requestVanillaCatalog()).resolves.toEqual(newer)
    // Removing it brings the one before back.
    runtime.answer = () => ({ type: 'catalog', ...catalog })
    await expect(requestVanillaCatalog()).resolves.toEqual(catalog)
  })

  it('says that an installed release is gone once it is', async () => {
    runtime.answer = () => ({ type: 'catalog', ...catalog })
    await requestInstalledVanillaCatalog(version)
    runtime.answer = () => {
      throw new Error('not installed')
    }
    await expect(requestInstalledVanillaCatalog(version)).rejects.toThrow('not installed')
  })

  it('asks for the edition and version it is given and passes failures on', async () => {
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
    await requestVanillaCatalog()
    expect(runtime.requests.map(request => request.request)).toEqual([
      { type: 'catalog', edition: 'preview', version: '1.26.70.23' },
      { type: 'catalog', edition: 'preview', version: '1.26.70.23' },
      { type: 'catalog', edition: 'stable', version: null }
    ])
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
