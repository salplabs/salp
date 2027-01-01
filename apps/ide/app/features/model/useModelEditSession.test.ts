import { createModelLocks } from './runtime/edit/locks'
import { whenSettled } from '~/runtime/settled'
import { createSignal as createCell, createSignal as createShallowCell } from '@solidjs/signals'
import { createLifetime as createOwnerScope } from '~/runtime/owner'
import { beforeEach, expect, it, vi } from 'vitest'
import { geometryIndexOf } from './runtime/session/geometrySource'
import type { ModelEditSessionOptions } from './runtime/session/types'
import { useModelEditSession } from './runtime/session/useModelEditSession'
import type { GeometryDocument } from '@salplabs/editor-model'
import { resolvePreviewAssetsFromCache, resolveGroupedPreviewAssets } from './previewAssets'

vi.mock('~/utils/bedrockFileTypes', () => ({
  resolveBedrockFileType: async () => 'geometry',
  bedrockFileType: (path: string) =>
    path.includes('/attachables/')
      ? 'attachable'
      : path.includes('/entity/')
        ? 'clientEntity'
        : path.includes('/blocks/')
          ? 'block'
          : 'geometry'
}))
vi.mock('./previewAssets', () => ({
  resolvePreviewAssetsFromCache: vi.fn(),
  resolveGroupedPreviewAssets: vi.fn()
}))

beforeEach(() => {
  vi.mocked(resolvePreviewAssetsFromCache).mockReset().mockResolvedValue(null)
  vi.mocked(resolveGroupedPreviewAssets).mockReset()
})

function setup(path = 'RP/models/test.geo.json', context: Record<string, unknown> = {}) {
  const source = JSON.stringify({
    format_version: '1.12.0',
    'minecraft:geometry': [
      {
        description: { identifier: 'geometry.test', texture_width: 16, texture_height: 16 },
        bones: [{ name: 'root', cubes: [{ origin: [0, 0, 0], size: [1, 1, 1], uv: [0, 0] }] }]
      }
    ]
  })
  const [document, setDocument] = createShallowCell<GeometryDocument | null>(null)
  const [loading, setLoading] = createCell(true)
  const [texturePath, setTexturePath] = createCell<string | null>(null)
  const [texturePaths, setTexturePaths] = createCell<string[]>([])
  const syncPreviewGeometry = vi.fn()
  const seedSelectionFromGeometry = vi.fn()
  const preloadAnimationData = vi.fn(async () => {})
  const [lockedElements, setLockedElements] = createCell<Record<string, boolean>>({})
  const scope = createOwnerScope()
  const [activeGeometryPath, setActiveGeometryPath] = createCell(null)
  const [connectedAnimationPaths, setConnectedAnimationPaths] = createCell([])
  const [selectedAnimation, setSelectedAnimation] = createCell(null)
  const [animationDocument, setAnimationDocument] = createCell(null)
  const [activeAnimationPath, setActiveAnimationPath] = createCell(null)
  const [, setAnimationIds] = createCell([])
  const [, setAnimateStatus] = createCell(null)
  const session = scope.run(() =>
    useModelEditSession({
      props: {
        path,
        context: {
          readText: async () => source,
          parseJsonc: async (text: string) => JSON.parse(text),
          ...context
        }
      },
      document,
      setDocument,
      loading,
      setLoading,
      modelResource: () => undefined,
      activeGeometryPath,
      setActiveGeometryPath,
      connectedAnimationPaths,
      setConnectedAnimationPaths,
      selectedAnimation,
      setSelectedAnimation,
      animationDocument,
      setAnimationDocument,
      activeAnimationPath,
      setActiveAnimationPath,
      setAnimationIds,
      setAnimateStatus,
      texturePath,
      setTexturePath,
      texturePaths,
      setTexturePaths,
      lockedElements,
      setLockedElements,
      sidePanel: () => 'none',
      captureSelection: () => ({
        geometry: 0,
        bone: null,
        cube: null,
        locator: null,
        face: 'north'
      }),
      restoreSelection: vi.fn(),
      seedSelectionFromGeometry,
      applyPreviewChange: vi.fn(),
      persistViewState: vi.fn(),
      preloadAnimationData,
      reloadPreview: vi.fn(),
      reloadViewerAnimations: vi.fn(async () => {}),
      getAnimatePlaying: () => false,
      clearOutlinerVisibility: vi.fn(),
      stopAnimateTransport: vi.fn(),
      syncPreviewGeometry,
      emitState: vi.fn(),
      emitError: vi.fn(),
      maybeApplyInitialAnimateMode: vi.fn(),
      invalidateAnimationRequests: vi.fn(),
      getActiveGeometryIdentifier: () => 'geometry.test'
    } as unknown as ModelEditSessionOptions)
  )!
  return {
    session,
    lockedElements,
    setLockedElements,
    document,
    loading,
    texturePath,
    setTexturePath,
    texturePaths,
    setTexturePaths,
    syncPreviewGeometry,
    seedSelectionFromGeometry,
    preloadAnimationData,
    scope
  }
}

it('makes local geometry editable before linked assets finish resolving', async () => {
  let finish!: (assets: null) => void
  vi.mocked(resolvePreviewAssetsFromCache).mockReturnValue(
    new Promise(resolve => {
      finish = resolve
    })
  )
  const { session, document, loading, syncPreviewGeometry, scope } = setup()
  let completed = false
  const load = session.loadDocument().then(() => {
    completed = true
  })
  await vi.waitFor(() => expect(resolvePreviewAssetsFromCache).toHaveBeenCalled())
  expect(completed).toBe(false)
  expect(document()?.geometries).toHaveLength(1)
  expect(loading()).toBe(false)
  expect(syncPreviewGeometry).toHaveBeenCalled()
  finish(null)
  await load
  scope.dispose()
})

it('does not restart animation preloading after disposal while initial asset discovery is pending', async () => {
  let finish!: (assets: never) => void
  vi.mocked(resolvePreviewAssetsFromCache).mockReturnValue(
    new Promise(resolve => {
      finish = resolve
    })
  )
  const { session, document, preloadAnimationData, scope } = setup()
  const initialization = session.initDocument()
  await vi.waitFor(() => expect(resolvePreviewAssetsFromCache).toHaveBeenCalled())
  expect(document()?.geometries).toHaveLength(1)
  session.dispose()
  finish({ animationPaths: ['old.animation.json'] } as never)
  await initialization
  expect(preloadAnimationData).not.toHaveBeenCalled()
  expect(session.connectedAnimationPaths()).toEqual([])
  scope.dispose()
})

it.each(['RP/entity/test.json', 'RP/attachables/test.json', 'BP/blocks/test.json'])(
  'keeps %s loading during indexing, then offers to set up its missing geometry',
  async path => {
    const [indexReady, setIndexReady] = createCell(false)
    const { session, document, loading, scope } = setup(path, { indexReady })
    await session.loadDocument()
    expect(loading()).toBe(true)
    expect(session.status()).toBe('Waiting for project indexing…')
    expect(session.error()).toBeNull()
    expect(resolveGroupedPreviewAssets).not.toHaveBeenCalled()
    vi.mocked(resolveGroupedPreviewAssets).mockResolvedValue(null)
    setIndexReady(true)
    // An entity that draws nothing is a model to set up, not a failure.
    await vi.waitFor(() => expect(session.missingGeometry()).toBe(true))
    expect(session.error()).toBeNull()
    expect(loading()).toBe(false)
    expect(document()).toBeNull()
    // The geometry the studio just made loads before the index lists it.
    await session.useGeometry('RP/models/entity/test.geo.json', 'geometry.test')
    expect(session.missingGeometry()).toBe(false)
    expect(session.activeGeometryPath()).toBe('RP/models/entity/test.geo.json')
    expect(document()?.geometries[0]?.description.identifier).toBe('geometry.test')
    scope.dispose()
  }
)

it('tells a geometry that is missing from an entity that names none', async () => {
  vi.mocked(resolveGroupedPreviewAssets).mockResolvedValue({
    geometries: [],
    missing: [{ kind: 'geometry', name: 'geometry.skeleton.stray' }]
  } as never)
  const { session, scope } = setup('RP/entity/jungle_skeleton.entity.json')
  await session.loadDocument()
  expect(session.missingGeometry()).toBe(true)
  expect(session.missingAssets()).toEqual([{ kind: 'geometry', name: 'geometry.skeleton.stray' }])

  vi.mocked(resolveGroupedPreviewAssets).mockResolvedValue(null)
  await session.loadDocument()
  expect(session.missingAssets()).toEqual([])
  scope.dispose()
})

it('honors the warm feature-group geometry preference without gating the tab opener', async () => {
  vi.mocked(resolveGroupedPreviewAssets).mockResolvedValue({
    geometries: [
      { geometryId: 'geometry.first', geometryPath: 'RP/models/first.geo.json', texturePaths: [] },
      { geometryId: 'geometry.second', geometryPath: 'RP/models/second.geo.json', texturePaths: [] }
    ]
  } as never)
  const requestFeatureGroup = vi.fn(async () => ({ seedIdentifier: 'geometry.second' }))
  const { session, scope } = setup('RP/entity/test.json', {
    indexReady: () => true,
    requestFeatureGroup
  })
  await session.loadDocument()
  expect(requestFeatureGroup).toHaveBeenCalledWith('RP/entity/test.json')
  expect(session.selectedSeedGeometryId()).toBe('geometry.second')
  expect(session.activeGeometryPath()).toBe('RP/models/second.geo.json')
  scope.dispose()
})

it('shows a retryable linked-asset failure while retaining editable geometry', async () => {
  vi.mocked(resolvePreviewAssetsFromCache).mockRejectedValueOnce(new Error('transport failed'))
  const { session, document, loading, scope } = setup()
  await session.loadDocument()
  expect(session.assetError()).toContain('transport failed')
  expect(session.error()).toBeNull()
  expect(loading()).toBe(false)
  const geometry = document()
  vi.mocked(resolvePreviewAssetsFromCache).mockResolvedValue({
    texturePaths: ['RP/textures/test.png']
  } as never)
  await session.resolveTexturesForActiveGeometry()
  expect(session.assetError()).toBeNull()
  expect(document()).toBe(geometry)
  scope.dispose()
})

it('automatically resolves a valid entity seed after the index finishes', async () => {
  const [indexReady, setIndexReady] = createCell(false)
  const { session, document, loading, scope } = setup('RP/entity/test.json', {
    indexReady
  })
  await session.loadDocument()
  vi.mocked(resolveGroupedPreviewAssets).mockResolvedValue({
    geometries: [
      { geometryId: 'geometry.test', geometryPath: 'RP/models/test.geo.json', texturePaths: [] }
    ]
  } as never)
  setIndexReady(true)
  await vi.waitFor(() => expect(document()?.geometries).toHaveLength(1))
  expect(loading()).toBe(false)
  expect(session.error()).toBeNull()
  scope.dispose()
})

it.each([
  'Project indexing failed: scan failed',
  'Language service is disconnected.',
  'Connection failed. Reconnecting…'
])('stops the loading screen for %s and resumes after recovery', async failure => {
  const [indexReady, setIndexReady] = createCell(false)
  const [indexError, setIndexError] = createCell<string | null>(null)
  const { session, document, loading, scope } = setup('RP/entity/test.json', {
    indexReady,
    indexError
  })
  await session.loadDocument()
  expect(loading()).toBe(true)
  setIndexError(failure)
  await vi.waitFor(() => expect(session.error()).toBe(failure))
  expect(loading()).toBe(false)
  vi.mocked(resolveGroupedPreviewAssets).mockResolvedValue({
    geometries: [
      { geometryId: 'geometry.test', geometryPath: 'RP/models/test.geo.json', texturePaths: [] }
    ]
  } as never)
  setIndexError(null)
  setIndexReady(true)
  await vi.waitFor(() => expect(document()?.geometries).toHaveLength(1))
  expect(session.error()).toBeNull()
  expect(loading()).toBe(false)
  scope.dispose()
})

it.each(['RP/attachables/test.json', 'BP/blocks/test.json'])(
  'shows an already-failed index immediately for %s',
  async path => {
    const { session, loading, scope } = setup(path, {
      indexReady: () => false,
      indexError: () => 'Project indexing failed: scan failed'
    })
    await session.loadDocument()
    expect(loading()).toBe(false)
    expect(session.error()).toContain('scan failed')
    scope.dispose()
  }
)

it.each(['RP/entity/test.json', 'RP/models/test.geo.json'])(
  'selects the accepted linked PNG when %s finishes initial discovery',
  async path => {
    const texture = 'RP/textures/entity/test.png'
    vi.mocked(resolveGroupedPreviewAssets).mockResolvedValue({
      geometries: [
        {
          geometryId: 'geometry.test',
          geometryPath: 'RP/models/test.geo.json',
          texturePaths: [texture]
        }
      ]
    } as never)
    vi.mocked(resolvePreviewAssetsFromCache).mockResolvedValue({ texturePaths: [texture] } as never)
    const f = setup(path)
    try {
      await f.session.loadDocument()
      await whenSettled()
      expect(f.texturePaths()).toEqual([texture])
      expect(f.texturePath()).toBe(texture)
    } finally {
      f.scope.dispose()
    }
  }
)

it('selects newly discovered texture candidates and preserves a selection changed while a retry is pending', async () => {
  const a = 'RP/textures/entity/a.png'
  const b = 'RP/textures/entity/b.png'
  const f = setup()
  try {
    await f.session.loadDocument()
    vi.mocked(resolvePreviewAssetsFromCache).mockResolvedValueOnce({
      texturePaths: [a, b]
    } as never)
    await f.session.resolveTexturesForActiveGeometry()
    await whenSettled()
    expect(f.texturePath()).toBe(a)
    let finish!: (assets: never) => void
    vi.mocked(resolvePreviewAssetsFromCache).mockReturnValueOnce(
      new Promise(resolve => {
        finish = resolve
      })
    )
    const retry = f.session.resolveTexturesForActiveGeometry()
    f.setTexturePath(b)
    await whenSettled()
    finish({ texturePaths: [a, b] } as never)
    await retry
    await whenSettled()
    expect(f.texturePaths()).toEqual([a, b])
    expect(f.texturePath()).toBe(b)
  } finally {
    f.scope.dispose()
  }
})

/** A file with two geometries, of which an entity draws one or both. */
const twoGeometries = JSON.stringify({
  format_version: '1.12.0',
  'minecraft:geometry': ['first', 'second'].map(name => ({
    description: { identifier: `geometry.${name}`, texture_width: 16, texture_height: 16 },
    bones: [{ name }]
  }))
})
const geometriesOf = (...names: string[]) =>
  ({
    geometries: names.map(name => ({
      geometryId: `geometry.${name}`,
      geometryPath: `RP/models/${name}.geo.json`,
      texturePaths: []
    }))
  }) as never

it('edits the geometry that the entity draws if its file has several', async () => {
  vi.mocked(resolveGroupedPreviewAssets).mockResolvedValue(geometriesOf('second'))
  const f = setup('RP/entity/test.json', {
    indexReady: () => true,
    readText: async () => twoGeometries
  })
  await f.session.loadDocument()
  expect(f.seedSelectionFromGeometry).toHaveBeenCalledExactlyOnceWith(1, 2)
  f.scope.dispose()
})

it('waits for a slow file when it switches to another geometry, and reads it once', async () => {
  vi.useFakeTimers()
  try {
    vi.mocked(resolveGroupedPreviewAssets).mockResolvedValue(geometriesOf('first', 'second'))
    const readText = vi.fn(async (path: string) => {
      if (path.includes('second')) await new Promise(resolve => setTimeout(resolve, 10_000))
      return twoGeometries
    })
    const f = setup('RP/entity/test.json', { indexReady: () => true, readText })
    await f.session.loadDocument()
    readText.mockClear()
    const switching = f.session.switchSeedGeometry('geometry.second')
    await vi.advanceTimersByTimeAsync(10_000)
    await switching
    expect(f.session.error()).toBeNull()
    expect(f.session.selectedSeedGeometryId()).toBe('geometry.second')
    expect(readText).toHaveBeenCalledExactlyOnceWith('RP/models/second.geo.json')
    f.scope.dispose()
  } finally {
    vi.useRealTimers()
  }
})

it("opens an entity or block on the geometry it draws, not the file's first", () => {
  const document = {
    geometries: [
      { description: { identifier: 'geometry.lantern' } },
      { description: { identifier: 'geometry.demo_mob:geometry.base' } }
    ]
  }
  expect(geometryIndexOf(document, 'geometry.demo_mob')).toBe(1)
  expect(geometryIndexOf(document, 'geometry.missing')).toBe(0)
  expect(geometryIndexOf(document, null)).toBe(0)
})

it('keeps a bone locked after the metadata edit settles', async () => {
  const { session, lockedElements, setLockedElements, scope } = setup()
  try {
    await session.loadDocument()
    const locks = createModelLocks({
      bones: () => [],
      lockedElements,
      setLockedElements,
      mutateMetadata: session.mutateMetadata,
      persistModelViewState: vi.fn(),
      emitState: vi.fn()
    })
    locks.toggleElementLock('root')
    await whenSettled()
    expect(locks.isElementLocked('root')).toBe(true)
  } finally {
    scope.dispose()
  }
})
