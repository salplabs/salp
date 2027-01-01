import { createModelLocks } from './runtime/modelLocks'
import { whenSettled } from '~/runtime/settled'
import { createSignal as createCell, createSignal as createShallowCell } from '@solidjs/signals'
import { createLifetime as createOwnerScope } from '~/runtime/owner'
import { beforeEach, expect, it, vi } from 'vitest'
import {
  geometryIndexOf,
  useModelEditSession,
  type ModelEditSessionOptions
} from './runtime/useModelEditSession'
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
  const document = createShallowCell<GeometryDocument | null>(null)
  const loading = createCell(true)
  const texturePath = createCell<string | null>(null)
  const texturePaths = createCell<string[]>([])
  const syncPreviewGeometry = vi.fn()
  const preloadAnimationData = vi.fn(async () => {})
  const lockedElements = createCell<Record<string, boolean>>({})
  const scope = createOwnerScope()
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
      loading,
      modelResource: () => undefined,
      activeGeometryPath: createCell(null),
      connectedAnimationPaths: createCell([]),
      selectedAnimation: createCell(null),
      animationDocument: createCell(null),
      activeAnimationPath: createCell(null),
      animationIds: createCell([]),
      animateStatus: createCell(null),
      texturePath,
      texturePaths,
      lockedElements,
      sidePanel: () => 'none',
      captureSelection: () => ({
        geometry: 0,
        bone: null,
        cube: null,
        locator: null,
        face: 'north'
      }),
      restoreSelection: vi.fn(),
      seedSelectionFromGeometry: vi.fn(),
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
    document,
    loading,
    texturePath,
    texturePaths,
    syncPreviewGeometry,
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
  expect(document[0]()?.geometries).toHaveLength(1)
  expect(loading[0]()).toBe(false)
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
  expect(document[0]()?.geometries).toHaveLength(1)
  session.dispose()
  finish({ animationPaths: ['old.animation.json'] } as never)
  await initialization
  expect(preloadAnimationData).not.toHaveBeenCalled()
  expect(session.connectedAnimationPaths[0]()).toEqual([])
  scope.dispose()
})

it.each(['RP/entity/test.json', 'RP/attachables/test.json', 'BP/blocks/test.json'])(
  'keeps %s loading during indexing, then offers to set up its missing geometry',
  async path => {
    const indexReady = createCell(false)
    const { session, document, loading, scope } = setup(path, { indexReady: indexReady[0] })
    await session.loadDocument()
    expect(loading[0]()).toBe(true)
    expect(session.status[0]()).toBe('Waiting for project indexing…')
    expect(session.error[0]()).toBeNull()
    expect(resolveGroupedPreviewAssets).not.toHaveBeenCalled()
    vi.mocked(resolveGroupedPreviewAssets).mockResolvedValue(null)
    indexReady[1](true)
    // An entity that draws nothing is a model to set up, not a failure.
    await vi.waitFor(() => expect(session.missingGeometry[0]()).toBe(true))
    expect(session.error[0]()).toBeNull()
    expect(loading[0]()).toBe(false)
    expect(document[0]()).toBeNull()
    // The geometry the studio just made loads before the index lists it.
    await session.useGeometry('RP/models/entity/test.geo.json', 'geometry.test')
    expect(session.missingGeometry[0]()).toBe(false)
    expect(session.activeGeometryPath[0]()).toBe('RP/models/entity/test.geo.json')
    expect(document[0]()?.geometries[0]?.description.identifier).toBe('geometry.test')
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
  expect(session.missingGeometry[0]()).toBe(true)
  expect(session.missingAssets[0]()).toEqual([
    { kind: 'geometry', name: 'geometry.skeleton.stray' }
  ])

  vi.mocked(resolveGroupedPreviewAssets).mockResolvedValue(null)
  await session.loadDocument()
  expect(session.missingAssets[0]()).toEqual([])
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
  expect(session.selectedSeedGeometryId[0]()).toBe('geometry.second')
  expect(session.activeGeometryPath[0]()).toBe('RP/models/second.geo.json')
  scope.dispose()
})

it('shows a retryable linked-asset failure while retaining editable geometry', async () => {
  vi.mocked(resolvePreviewAssetsFromCache).mockRejectedValueOnce(new Error('transport failed'))
  const { session, document, loading, scope } = setup()
  await session.loadDocument()
  expect(session.assetError[0]()).toContain('transport failed')
  expect(session.error[0]()).toBeNull()
  expect(loading[0]()).toBe(false)
  const geometry = document[0]()
  vi.mocked(resolvePreviewAssetsFromCache).mockResolvedValue({
    texturePaths: ['RP/textures/test.png']
  } as never)
  await session.resolveTexturesForActiveGeometry()
  expect(session.assetError[0]()).toBeNull()
  expect(document[0]()).toBe(geometry)
  scope.dispose()
})

it('automatically resolves a valid entity seed after the index finishes', async () => {
  const indexReady = createCell(false)
  const { session, document, loading, scope } = setup('RP/entity/test.json', {
    indexReady: indexReady[0]
  })
  await session.loadDocument()
  vi.mocked(resolveGroupedPreviewAssets).mockResolvedValue({
    geometries: [
      { geometryId: 'geometry.test', geometryPath: 'RP/models/test.geo.json', texturePaths: [] }
    ]
  } as never)
  indexReady[1](true)
  await vi.waitFor(() => expect(document[0]()?.geometries).toHaveLength(1))
  expect(loading[0]()).toBe(false)
  expect(session.error[0]()).toBeNull()
  scope.dispose()
})

it.each([
  'Project indexing failed: scan failed',
  'Language service is disconnected.',
  'Connection failed. Reconnecting…'
])('stops the loading screen for %s and resumes after recovery', async failure => {
  const indexReady = createCell(false)
  const indexError = createCell<string | null>(null)
  const { session, document, loading, scope } = setup('RP/entity/test.json', {
    indexReady: indexReady[0],
    indexError: indexError[0]
  })
  await session.loadDocument()
  expect(loading[0]()).toBe(true)
  indexError[1](failure)
  await vi.waitFor(() => expect(session.error[0]()).toBe(failure))
  expect(loading[0]()).toBe(false)
  vi.mocked(resolveGroupedPreviewAssets).mockResolvedValue({
    geometries: [
      { geometryId: 'geometry.test', geometryPath: 'RP/models/test.geo.json', texturePaths: [] }
    ]
  } as never)
  indexError[1](null)
  indexReady[1](true)
  await vi.waitFor(() => expect(document[0]()?.geometries).toHaveLength(1))
  expect(session.error[0]()).toBeNull()
  expect(loading[0]()).toBe(false)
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
    expect(loading[0]()).toBe(false)
    expect(session.error[0]()).toContain('scan failed')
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
      expect(f.texturePaths[0]()).toEqual([texture])
      expect(f.texturePath[0]()).toBe(texture)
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
    expect(f.texturePath[0]()).toBe(a)
    let finish!: (assets: never) => void
    vi.mocked(resolvePreviewAssetsFromCache).mockReturnValueOnce(
      new Promise(resolve => {
        finish = resolve
      })
    )
    const retry = f.session.resolveTexturesForActiveGeometry()
    f.texturePath[1](b)
    await whenSettled()
    finish({ texturePaths: [a, b] } as never)
    await retry
    await whenSettled()
    expect(f.texturePaths[0]()).toEqual([a, b])
    expect(f.texturePath[0]()).toBe(b)
  } finally {
    f.scope.dispose()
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
  const { session, lockedElements, scope } = setup()
  try {
    await session.loadDocument()
    const locks = createModelLocks({
      bones: () => [],
      lockedElements,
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
