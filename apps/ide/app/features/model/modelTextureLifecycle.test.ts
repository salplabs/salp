// @vitest-environment jsdom
import { AssetChangeBus } from '@salplabs/asset-source'
import { replaceJsoncValue, type Jsonc } from '@salplabs/json-source'
import { WorkspaceSources } from '@salplabs/ide-core/workspace'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createSignal, createStore, markRaw } from '@solidjs/signals'
import { whenSettled as settledTick } from '~/shared/settled'
import { flushPromises, mountOwner } from '../../../test/owner'
import { PreviewAssetStore } from '~/workbench/preview/assetStore'
import { linkedFilesFixture } from '~/workbench/editor/linkedFilesTestFixtures'
import { createPreviewResource } from '~/workbench/resources/editorResources'
import { resolveBuiltinBlockPreviewAssets, resolveGroupedPreviewAssets } from './previewAssets'
import type { ModelPreviewPanelInput, ViewerHandle } from './runtime/preview/types'
import { useModelPreviewPanel } from './runtime/useModelPreviewPanel'
import { modelStateRuntime } from './modelStateRuntime.fixture'

let viewerReady: Promise<void> = Promise.resolve()
const viewers: Array<{
  texture: string
  options: {
    onLost: () => void
    materialContext?: { defaultTintMethod?: string; textures?: Record<string, string> }
  }
  updateGeometry: ReturnType<typeof vi.fn>
  setTexture: ReturnType<typeof vi.fn>
  setModel: ReturnType<typeof vi.fn>
  dispose: ReturnType<typeof vi.fn>
  setEntityState: ReturnType<typeof vi.fn>
  setColorMode: ReturnType<typeof vi.fn>
  viewport: string
}> = []
vi.mock('./loadModelViewer', () => ({
  loadModelViewer: async () => ({
    ModelEditorViewport: class {
      updateGeometry = vi.fn(() => true)
      loadedModel = viewerReady
      dispose = vi.fn()
      setEntityState = vi.fn()
      setColorMode = vi.fn()
      setTexture = vi.fn(async (url: string) => {
        this.texture = url
      })
      setModel = vi.fn(async (_geometry: unknown, url: string, _materials?: unknown) => {
        this.texture = url
      })
      constructor(
        _canvas: unknown,
        geometry: { description: { identifier: string } },
        public texture: string,
        public options: {
          onLost: () => void
          materialContext?: { defaultTintMethod?: string; textures?: Record<string, string> }
        }
      ) {
        this.framed = `framed ${geometry.description.identifier}`
        viewers.push(this)
      }
      framed: string
      viewport = ''
      positionCamera() {
        this.viewport = this.framed
      }
      getViewport() {
        return this.viewport
      }
      setViewport(viewport: string) {
        this.viewport = viewport
      }
      requestRendering() {}
      setSize() {}
      setEditing() {}
      setTransformEndListener() {}
    }
  })
}))
vi.mock('./previewAssets', () => ({
  resolveBuiltinBlockPreviewAssets: vi.fn(),
  resolveGroupedPreviewAssets: vi.fn()
}))
vi.mock('~/files/bedrockFileTypes', () => ({
  resolveBedrockFileType: async () => 'geometry',
  bedrockFileType: (path: string) =>
    path.startsWith('RP/entity/')
      ? 'clientEntity'
      : path.startsWith('BP/blocks/')
        ? 'block'
        : 'geometry'
}))
const cleanups: Array<() => void> = []
beforeEach(() => {
  viewers.length = 0
  vi.mocked(resolveBuiltinBlockPreviewAssets).mockReset().mockResolvedValue(null)
  vi.mocked(resolveGroupedPreviewAssets).mockReset().mockResolvedValue(null)
  viewerReady = Promise.resolve()
  let sequence = 0
  vi.stubGlobal(
    'URL',
    class extends URL {
      static createObjectURL = vi.fn(() => `blob:texture-${++sequence}`)
      static revokeObjectURL = vi.fn()
    }
  )
  vi.stubGlobal(
    'Image',
    class {
      naturalWidth = 16
      naturalHeight = 16
      onload?: () => void
      onerror?: () => void
      set src(_value: string) {
        queueMicrotask(() => this.onload?.())
      }
    }
  )
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      disconnect() {}
    }
  )
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) =>
    setTimeout(() => callback(0), 0)
  )
  vi.stubGlobal('cancelAnimationFrame', clearTimeout)
})
afterEach(() => {
  cleanups
    .splice(0)
    .reverse()
    .forEach(cleanup => cleanup())
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})
function fixture(
  grouped = false,
  options: {
    path?: string
    geometryIds?: string[]
    textureOverride?: string
    files?: ModelPreviewPanelInput['files']
    context?: Partial<ModelPreviewPanelInput['context']>
    allowEmptyModel?: boolean
    viewState?: Record<string, unknown>
  } = {}
) {
  const geometry = {
    description: { identifier: 'geometry.test', texture_width: 16, texture_height: 16 },
    bones: [{ name: 'root', cubes: [{ origin: [0, 0, 0], size: [1, 1, 1], uv: [0, 0] }] }]
  }
  const geometrySource = JSON.stringify({
    format_version: '1.12.0',
    'minecraft:geometry': options.geometryIds?.map(identifier => ({
      ...geometry,
      description: { ...geometry.description, identifier }
    })) ?? [geometry]
  })
  const reads = new Map<string, ReturnType<typeof Promise.withResolvers<Uint8Array>>>()
  const readBytes = vi.fn((path: string) => {
    const read = Promise.withResolvers<Uint8Array>()
    reads.set(path, read)
    return read.promise
  })
  const changes = new AssetChangeBus()
  const store = new PreviewAssetStore({
    subscribeAssetChanges: listener => changes.subscribe(listener),
    sources: new WorkspaceSources(),
    readBytes,
    // Blocks come from the project, as the store reads the same files as the context.
    readText: async path =>
      (path.startsWith('BP/') && (await options.context?.readText?.(path))) || geometrySource,
    parseJsonc: async source => JSON.parse(source)
  })
  const preview = createPreviewResource<ViewerHandle>('preview:test', viewer => viewer.dispose())
  const [props, setProps] = createStore<ModelPreviewPanelInput>({
    path: options.path ?? 'RP/models/test.geo.json',
    previewResource: markRaw(preview),
    files: options.files,
    context: markRaw({
      assetStore: store,
      parseJsonc: async source => JSON.parse(source),
      ...options.context
    } as NonNullable<ModelPreviewPanelInput['context']>),
    textureOverride: options.textureOverride ?? null,
    allowEmptyModel: options.allowEmptyModel,
    geometryOverride: grouped ? undefined : (geometry as ModelPreviewPanelInput['geometryOverride'])
  })
  let api!: ReturnType<typeof useModelPreviewPanel>
  const callbacks = { onTextureLoaded: vi.fn(), onSelectionChange: vi.fn() }
  const wrapper = mountOwner(() => {
    api = useModelPreviewPanel(props, callbacks, modelStateRuntime(options.viewState))
  })
  const host = document.createElement('div')
  api.attachCanvasHost(host)
  cleanups.push(() => {
    wrapper.unmount()
    preview.dispose()
    store.dispose()
  })
  return { props, setProps, preview, api, host, readBytes, reads, ...callbacks, wrapper, changes }
}

async function renameFixture(grouped = false) {
  const path = 'RP/entity/test.json'
  const controller = 'RP/animation_controllers/test.json'
  const id = 'controller.animation.test.move'
  const entity = JSON.stringify({
    'minecraft:client_entity': {
      description: {
        identifier: 'demo:test',
        animations: { walk: 'animation.test.walk', move: id },
        particle_effects: { smoke: 'demo:smoke' },
        scripts: { animate: ['move'] }
      }
    }
  })
  const movement = JSON.stringify({
    animation_controllers: {
      [id]: {
        states: { default: { animations: ['walk'], particle_effects: [{ effect: 'smoke' }] } }
      }
    }
  })
  const project = linkedFilesFixture({ [path]: entity, [controller]: movement })
  cleanups.push(project.release)
  let ready = true
  let failed = false
  let revision = 1
  let reconnect = false
  const { api } = fixture(grouped, {
    path,
    files: project.files,
    context: {
      readText: project.live,
      writeText: vi.fn(),
      indexReady: () => ready,
      revision: () => revision,
      requestModelAssets: async () => ({ seedIdentifiers: [], owners: [] }),
      requestLightningFind: async ({ matches }) => {
        if (reconnect && matches.includes(id)) {
          revision++
          return []
        }
        if (failed && matches.includes(id)) throw new Error('Controller lookup failed')
        return ready && matches.includes(id) ? [controller] : []
      },
      requestLightningFindMultiple: async () => (ready ? [path] : []),
      requestRenamePlan: async () => {
        throw new Error(
          ready
            ? 'Rename was rejected by language semantics.'
            : 'Project language analysis is not ready'
        )
      }
    }
  })
  await vi.waitFor(() => expect(api.exposed.entity()?.definition?.controllers[id]).toBeDefined())
  return {
    api,
    project,
    path,
    controller,
    entity,
    movement,
    reconnectDuringLookup: () => {
      reconnect = true
    },
    failLookup: () => {
      failed = true
    },
    disconnect: () => {
      ready = false
    }
  }
}

it('refuses to rename only the entity when the project index disconnects after loading its controller', async () => {
  const { api, project, path, controller, entity, movement, disconnect } = await renameFixture()
  disconnect()
  const reason = await api.exposed.renameShortName('animation', 'walk', 'stroll')
  expect([await project.live(path), await project.live(controller)]).toEqual([entity, movement])
  expect(reason).toBeTruthy()
})

it('refuses effect renames when controller lookups lose the project index', async () => {
  const { api, project, path, controller, entity, movement, disconnect } = await renameFixture()
  disconnect()
  const reason = await api.exposed.renameShortName('particle', 'smoke', 'puff')
  expect([await project.live(path), await project.live(controller)]).toEqual([entity, movement])
  expect(reason).toBeTruthy()
})

it('leaves both files alone if a controller lookup fails during a rename', async () => {
  const { api, project, path, controller, entity, movement, failLookup } = await renameFixture()
  failLookup()
  const reason = await api.exposed.renameShortName('particle', 'smoke', 'puff')
  expect([await project.live(path), await project.live(controller)]).toEqual([entity, movement])
  expect(reason).toBeTruthy()
})

it.each([
  ['particle', 'smoke', 'puff'],
  ['animation', 'walk', 'move.arms']
] as const)(
  'rejects a %s rename if the index reconnects during the controller lookup',
  async (kind, from, to) => {
    const { api, project, path, controller, entity, movement, reconnectDuringLookup } =
      await renameFixture()
    reconnectDuringLookup()
    const reason = await api.exposed.renameShortName(kind, from, to)
    expect([await project.live(path), await project.live(controller)]).toEqual([entity, movement])
    expect(reason).toBeTruthy()
  }
)

it('renames an unshared animation to a dotted name with the index available', async () => {
  const { api, project, path, controller } = await renameFixture()
  expect(await api.exposed.renameShortName('animation', 'walk', 'move.arms')).toBeNull()
  expect(await project.live(path)).toContain('"move.arms"')
  expect(await project.live(controller)).toContain('"move.arms"')
})

it('runs the entity in the viewer as soon as it is read', async () => {
  vi.mocked(resolveGroupedPreviewAssets).mockResolvedValue({
    geometries: [
      { geometryId: 'geometry.test', geometryPath: 'RP/models/test.geo.json', texturePaths: [] }
    ]
  } as never)
  const { api } = await renameFixture(true)
  expect(viewers.at(-1)!.setEntityState).toHaveBeenLastCalledWith(api.exposed.entity())
})

it('draws in the color mode of the new theme', async () => {
  const f = fixture()
  await vi.waitFor(() => expect(f.preview.snapshot().value).toBeTruthy())
  const { classList } = document.documentElement
  cleanups.push(() => classList.remove('dark'))
  classList.add('dark')
  await flushPromises()
  expect(viewers.at(-1)!.setColorMode).toHaveBeenLastCalledWith('dark')
})

describe('model texture lifecycle', () => {
  it('patches a linked geometry draft without waiting for the index or recreating the viewer', async () => {
    const bus = new AssetChangeBus()
    const path = 'RP/models/test.geo.json'
    vi.mocked(resolveGroupedPreviewAssets).mockResolvedValueOnce({
      geometries: [{ geometryId: 'geometry.test', geometryPath: path, texturePaths: [] }]
    } as never)
    const f = fixture(true, {
      path: 'RP/models/linked.geo.json',
      context: { subscribeAssetChanges: listener => bus.subscribe(listener) }
    })
    await vi.waitFor(() => expect(f.api.exposed.isReady()).toBe(true))
    const instance = viewers[0]!
    const source = JSON.stringify({
      'minecraft:geometry': [
        {
          description: { identifier: 'geometry.test', texture_width: 16, texture_height: 16 },
          bones: [{ name: 'root', cubes: [{ origin: [0, 0, 0], size: [1, 1, 1], uv: [1, 0] }] }]
        }
      ]
    })
    bus.emit({ path, kind: 'unknown', revision: 1, content: '{' })
    bus.emit({ path, kind: 'unknown', revision: 2, content: source })
    await vi.waitFor(() =>
      expect(instance.updateGeometry).toHaveBeenCalledWith(expect.anything(), [
        { kind: 'cube-uv', bone: 'root', cube: 0 }
      ])
    )
    expect(instance.dispose).not.toHaveBeenCalled()
  })

  it('hands out no effects once it is closed, as nobody would dispose them', async () => {
    const f = fixture()
    await vi.waitFor(() => expect(f.api.exposed.isReady()).toBe(true))
    expect(f.api.exposed.getEffects()).not.toBeNull()
    f.wrapper.unmount()
    expect(f.api.exposed.getEffects()).toBeNull()
  })

  it('frames a model that is found after its overlays, and keeps its camera from then on', async () => {
    const found = {
      geometries: [
        { geometryId: 'geometry.test', geometryPath: 'RP/models/test.geo.json', texturePaths: [] }
      ]
    } as never
    const options = { allowEmptyModel: true, viewState: {} }
    const f = fixture(true, options)
    await vi.waitFor(() => expect(f.api.exposed.isReady()).toBe(true))
    expect(viewers.at(-1)!.viewport).toBe('framed geometry.server-entity-overlay')
    viewers.at(-1)!.viewport = 'overlays'

    vi.mocked(resolveGroupedPreviewAssets).mockResolvedValueOnce(found)
    await f.api.exposed.reload()
    expect(viewers.at(-1)!.viewport).toBe('framed geometry.test')
    viewers.at(-1)!.viewport = 'left here'
    f.wrapper.unmount()

    // The next pane also has to wait for the index.
    const next = fixture(true, options)
    await vi.waitFor(() => expect(next.api.exposed.isReady()).toBe(true))
    expect(viewers.at(-1)!.viewport).toBe('framed geometry.server-entity-overlay')
    vi.mocked(resolveGroupedPreviewAssets).mockResolvedValueOnce(found)
    await next.api.exposed.reload()
    expect(viewers.at(-1)!.viewport).toBe('left here')
  })

  it.each([true, false])(
    'keeps loading until the index can answer, then shows the model (overlays: %s)',
    async allowEmptyModel => {
      const [revision, setRevision] = createSignal(0)
      const [indexReady, setIndexReady] = createSignal(false)
      const f = fixture(true, { allowEmptyModel, context: { revision, indexReady } })
      await vi.waitFor(() => expect(resolveGroupedPreviewAssets).toHaveBeenCalled())
      await flushPromises()
      expect(f.api.loading()).toBe(true)
      expect(f.api.error()).toBeNull()

      vi.mocked(resolveGroupedPreviewAssets).mockResolvedValueOnce({
        geometries: [
          { geometryId: 'geometry.test', geometryPath: 'RP/models/test.geo.json', texturePaths: [] }
        ]
      } as never)
      setIndexReady(true)
      setRevision(1)
      await vi.waitFor(() => expect(f.api.loading()).toBe(false))
      expect(viewers.at(-1)!.viewport).toBe('framed geometry.test')
    }
  )

  it('says why a preview shows only its overlays', async () => {
    const f = fixture(true, { allowEmptyModel: true })
    await vi.waitFor(() => expect(f.api.loading()).toBe(false))
    expect(f.api.undrawnReason()).toBe('No geometry found for this file.')

    vi.mocked(resolveGroupedPreviewAssets).mockRejectedValueOnce(new Error('Lookup failed'))
    await f.api.exposed.reload()
    expect(f.api.undrawnReason()).toBe('Lookup failed')
  })

  it.each([true, false])(
    'reports what is missing until a reload finds it (overlays: %s)',
    async allowEmptyModel => {
      vi.mocked(resolveGroupedPreviewAssets).mockResolvedValueOnce({
        geometries: [],
        missing: [{ kind: 'geometry', name: 'geometry.test' }]
      } as never)
      const [revision, setRevision] = createSignal(0)
      const f = fixture(true, { allowEmptyModel, context: { revision } })
      await vi.waitFor(() => expect(f.api.loading()).toBe(false))
      expect(f.api.missingAssets()).toEqual([{ kind: 'geometry', name: 'geometry.test' }])
      expect(f.api.undrawnReason()).toBeNull()
      expect(f.api.error()).toBeNull()

      // Installing a vanilla release advances the revision.
      vi.mocked(resolveGroupedPreviewAssets).mockResolvedValueOnce({
        geometries: [
          { geometryId: 'geometry.test', geometryPath: 'RP/models/test.geo.json', texturePaths: [] }
        ]
      } as never)
      setRevision(1)
      await vi.waitFor(() => expect(f.api.missingAssets()).toEqual([]))
      await vi.waitFor(() => expect(viewers.at(-1)?.viewport).toBe('framed geometry.test'))
    }
  )

  it('names a texture that is missing, until a vanilla release brings it', async () => {
    const [revision, setRevision] = createSignal(0)
    const f = fixture(false, {
      textureOverride: 'RP/textures/entity/pig.png',
      context: { revision }
    })
    let image: Uint8Array | null = null
    f.readBytes.mockImplementation(async () => {
      if (!image) throw Object.assign(new Error('Missing'), { code: 'not-found' })
      return image
    })
    await vi.waitFor(() => expect(f.api.loading()).toBe(false))
    expect(f.api.missingAssets()).toEqual([{ kind: 'texture', name: 'textures/entity/pig' }])
    // The model is drawn all the same.
    expect(viewers).toHaveLength(1)

    image = new Uint8Array([1])
    setRevision(1)
    await vi.waitFor(() => expect(f.api.missingAssets()).toEqual([]))
    expect(viewers).toHaveLength(1)
  })

  it('reports nothing for a complete model, nor while the index is still read', async () => {
    const complete = fixture(false, { textureOverride: 'RP/textures/entity/pig.png' })
    complete.readBytes.mockResolvedValue(new Uint8Array([1]))
    await vi.waitFor(() => expect(complete.api.loading()).toBe(false))
    expect(complete.api.missingAssets()).toEqual([])

    const [indexReady, setIndexReady] = createSignal(false)
    const [revision, setRevision] = createSignal(0)
    const early = fixture(false, {
      textureOverride: 'RP/textures/entity/pig.png',
      context: { indexReady, revision }
    })
    early.readBytes.mockRejectedValue(new Error('Missing'))
    await vi.waitFor(() => expect(viewers).toHaveLength(2))
    await new Promise(resolve => setTimeout(resolve, 50))
    expect(early.api.missingAssets()).toEqual([])
    setIndexReady(true)
    setRevision(1)
    await vi.waitFor(() =>
      expect(early.api.missingAssets()).toEqual([{ kind: 'texture', name: 'textures/entity/pig' }])
    )
  })

  it('keeps loading without a project and loads once it is there', async () => {
    const f = fixture(true, { allowEmptyModel: true })
    await vi.waitFor(() => expect(f.api.loading()).toBe(false))
    const context = f.props.context
    f.setProps(props => {
      props.context = null as never
    })
    await vi.waitFor(() => expect(f.api.loading()).toBe(true))
    await new Promise(resolve => setTimeout(resolve, 50))
    expect(f.api.loading()).toBe(true)
    f.setProps(props => {
      props.context = context
    })
    await vi.waitFor(() => expect(f.api.loading()).toBe(false))
  })

  it('says why an edited model cannot be drawn, also while the index is still read', async () => {
    viewerReady = Promise.reject(new Error('No 3D graphics'))
    const f = fixture(false, { context: { indexReady: () => false } })
    await vi.waitFor(() => expect(f.api.loading()).toBe(false))
    expect(f.api.error()).toBe('No 3D graphics')
    expect(viewers[0]!.dispose).toHaveBeenCalledOnce()
  })

  it('disposes the viewer if setup fails before attachment', async () => {
    const ready = Promise.withResolvers<void>()
    viewerReady = ready.promise
    const f = fixture()
    await vi.waitFor(() => expect(viewers).toHaveLength(1))
    const viewer = viewers[0]!
    viewer.setColorMode.mockImplementationOnce(() => {
      throw new Error('Invalid color mode')
    })
    ready.resolve()
    await vi.waitFor(() => expect(f.api.error()).toBe('Invalid color mode'))
    expect(f.preview.snapshot().value).toBeNull()
    expect(viewer.dispose).toHaveBeenCalledOnce()
  })

  it('stops loading when the project cannot be indexed', async () => {
    const [indexError, setIndexError] = createSignal<string | null>(null)
    const f = fixture(true, {
      allowEmptyModel: true,
      context: { indexReady: () => false, indexError }
    })
    await vi.waitFor(() => expect(resolveGroupedPreviewAssets).toHaveBeenCalled())
    await flushPromises()
    expect(f.api.loading()).toBe(true)
    setIndexError('Project indexing failed: scan failed')
    await vi.waitFor(() => expect(f.api.loading()).toBe(false))
    expect(viewers.at(-1)!.viewport).toBe('framed geometry.server-entity-overlay')
  })

  it('retires the stale viewer when a refresh no longer finds geometry', async () => {
    const [revision, setRevision] = createSignal(0)
    vi.mocked(resolveGroupedPreviewAssets).mockResolvedValueOnce({
      geometries: [
        { geometryId: 'geometry.test', geometryPath: 'RP/models/test.geo.json', texturePaths: [] }
      ]
    } as never)
    const f = fixture(true, { context: { revision } })
    await vi.waitFor(() => expect(f.api.exposed.isReady()).toBe(true))
    setRevision(1)
    await vi.waitFor(() => expect(f.api.error()).toMatch(/No geometry/))
    expect(f.api.exposed.isReady()).toBe(false)
    expect(viewers[0]!.dispose).toHaveBeenCalledOnce()
  })

  it('retires the stale viewer when setModel rejects a refresh', async () => {
    const [revision, setRevision] = createSignal(0)
    vi.mocked(resolveGroupedPreviewAssets).mockResolvedValue({
      geometries: [
        { geometryId: 'geometry.test', geometryPath: 'RP/models/test.geo.json', texturePaths: [] }
      ]
    } as never)
    const f = fixture(true, { context: { revision } })
    await vi.waitFor(() => expect(f.api.exposed.isReady()).toBe(true))
    viewers[0]!.setModel.mockRejectedValueOnce(new Error('Invalid model'))
    setRevision(1)
    await vi.waitFor(() => expect(f.api.error()).toBe('Invalid model'))
    expect(f.api.exposed.isReady()).toBe(false)
    expect(viewers[0]!.dispose).toHaveBeenCalledOnce()
  })

  it('still reports device loss after switching geometry on the same viewer', async () => {
    const geometryIds = ['geometry.a', 'geometry.b']
    vi.mocked(resolveGroupedPreviewAssets).mockResolvedValue({
      geometries: geometryIds.map(geometryId => ({
        geometryId,
        geometryPath: 'RP/models/test.geo.json',
        texturePaths: []
      }))
    } as never)
    const f = fixture(true, { geometryIds })
    await vi.waitFor(() => expect(f.api.exposed.isReady()).toBe(true))
    await f.api.exposed.selectGeometry('geometry.b')
    expect(viewers).toHaveLength(1)
    viewers[0]!.options.onLost()
    await flushPromises()
    expect(f.api.error()).toMatch(/graphics card/)
  })

  it('keeps an explicit geometry choice while its index lookup is pending', async () => {
    const [revision, setRevision] = createSignal(0)
    const geometryIds = ['geometry.a', 'geometry.b']
    const grouped = {
      geometries: geometryIds.map(geometryId => ({
        geometryId,
        geometryPath: 'RP/models/test.geo.json',
        texturePaths: []
      }))
    } as never
    const pending = Promise.withResolvers<Awaited<ReturnType<typeof resolveGroupedPreviewAssets>>>()
    vi.mocked(resolveGroupedPreviewAssets).mockResolvedValue(grouped)
    const f = fixture(true, { geometryIds, context: { revision } })
    await vi.waitFor(() => expect(f.api.exposed.isReady()).toBe(true))
    vi.mocked(resolveGroupedPreviewAssets).mockReturnValueOnce(pending.promise)
    const choosing = f.api.exposed.selectGeometry('geometry.b')
    await vi.waitFor(() => expect(resolveGroupedPreviewAssets).toHaveBeenCalledTimes(2))
    setRevision(1)
    await vi.waitFor(() => expect(resolveGroupedPreviewAssets).toHaveBeenCalledTimes(3))
    pending.resolve(grouped)
    await choosing
    await vi.waitFor(() => expect(f.api.exposed.isReady()).toBe(true))
    expect(viewers[0]!.setModel.mock.calls.at(-1)?.[0]).toMatchObject({
      description: { identifier: 'geometry.b' }
    })
  })

  it('does not let the previous texture subscription supersede the new geometry', async () => {
    const geometryIds = ['geometry.a', 'geometry.b']
    const paths = ['RP/textures/entity/a.png', 'RP/textures/entity/b.png']
    vi.mocked(resolveGroupedPreviewAssets).mockResolvedValue({
      geometries: geometryIds.map((geometryId, i) => ({
        geometryId,
        geometryPath: 'RP/models/test.geo.json',
        texturePaths: [paths[i]]
      }))
    } as never)
    const f = fixture(true, { geometryIds })
    await vi.waitFor(() => expect(f.reads.has(paths[0]!)).toBe(true))
    f.reads.get(paths[0]!)!.resolve(new Uint8Array([1]))
    await vi.waitFor(() => expect(f.api.exposed.isReady()).toBe(true))
    const choosing = f.api.exposed.selectGeometry('geometry.b')
    await vi.waitFor(() => expect(f.reads.has(paths[1]!)).toBe(true))
    f.readBytes.mockImplementation(async () => new Uint8Array([3]))
    f.changes.emit({ path: paths[0]!, kind: 'texture', revision: 2 })
    f.reads.get(paths[1]!)!.resolve(new Uint8Array([2]))
    await choosing
    await flushPromises()
    expect(viewers[0]!.setModel.mock.calls.at(-1)?.[0]).toMatchObject({
      description: { identifier: 'geometry.b' }
    })
    expect(f.onTextureLoaded.mock.calls.at(-1)?.[0]).toMatchObject({ path: paths[1] })
  })

  it('keeps a texture chosen while the index query is still running', async () => {
    const [revision, setRevision] = createSignal(0)
    const paths = ['RP/textures/entity/a.png', 'RP/textures/entity/b.png']
    const grouped = {
      geometries: [
        {
          geometryId: 'geometry.test',
          geometryPath: 'RP/models/test.geo.json',
          texturePaths: paths
        }
      ]
    } as never
    const pending = Promise.withResolvers<Awaited<ReturnType<typeof resolveGroupedPreviewAssets>>>()
    vi.mocked(resolveGroupedPreviewAssets)
      .mockResolvedValueOnce(grouped)
      .mockReturnValueOnce(pending.promise)
    const f = fixture(true, { context: { revision } })
    f.readBytes.mockImplementation(async () => new Uint8Array([1]))
    await vi.waitFor(() => expect(f.api.exposed.isReady()).toBe(true))
    setRevision(1)
    await vi.waitFor(() => expect(resolveGroupedPreviewAssets).toHaveBeenCalledTimes(2))
    f.api.exposed.selectTexture(paths[1]!)
    await settledTick()
    pending.resolve(grouped)
    await vi.waitFor(() => expect(f.api.loading()).toBe(false))
    expect(f.onSelectionChange.mock.calls.at(-1)?.[0]).toMatchObject({ selectedTexture: paths[1] })
  })

  it('keeps the alternate texture of a built-in block on refresh', async () => {
    const [revision, setRevision] = createSignal(0)
    const paths = ['RP/textures/blocks/a.png', 'RP/textures/blocks/b.png']
    vi.mocked(resolveBuiltinBlockPreviewAssets).mockResolvedValue({
      geometry: { description: { identifier: 'minecraft:geometry.full_block' }, bones: [] },
      texturePaths: paths
    })
    const f = fixture(true, {
      path: 'BP/blocks/lamp.json',
      context: { revision, readText: async () => '{}' }
    })
    f.readBytes.mockImplementation(async () => new Uint8Array([1]))
    await vi.waitFor(() => expect(f.api.exposed.isReady()).toBe(true))
    f.api.exposed.selectTexture(paths[1]!)
    await vi.waitFor(() => expect(viewers[0]!.texture).toBe('blob:texture-2'))
    f.onSelectionChange.mockClear()
    setRevision(1)
    await vi.waitFor(() => expect(resolveBuiltinBlockPreviewAssets).toHaveBeenCalledTimes(2))
    await vi.waitFor(() => expect(f.api.loading()).toBe(false))
    expect(f.onSelectionChange.mock.calls.at(-1)?.[0]).toMatchObject({ selectedTexture: paths[1] })
  })

  it('keeps the live texture, geometry and viewer when the project index refreshes', async () => {
    const [revision, setRevision] = createSignal(0)
    const paths = ['RP/textures/entity/first.png', 'RP/textures/entity/second.png']
    const entry = {
      geometryId: 'geometry.test',
      geometryPath: 'RP/models/test.geo.json',
      texturePaths: paths
    }
    vi.mocked(resolveGroupedPreviewAssets).mockResolvedValue({ geometries: [entry] } as never)
    const f = fixture(true, {
      geometryIds: ['geometry.test', 'geometry.new'],
      context: { revision }
    })
    await vi.waitFor(() => expect(f.reads.has(paths[0]!)).toBe(true))
    f.reads.get(paths[0]!)!.resolve(new Uint8Array([1]))
    await vi.waitFor(() => expect(f.api.exposed.isReady()).toBe(true))
    f.api.exposed.selectTexture(paths[1]!)
    await vi.waitFor(() => expect(f.reads.has(paths[1]!)).toBe(true))
    f.reads.get(paths[1]!)!.resolve(new Uint8Array([2]))
    await vi.waitFor(() => expect(viewers[0]!.texture).toBe('blob:texture-2'))
    vi.mocked(resolveGroupedPreviewAssets).mockResolvedValue({
      geometries: [{ ...entry, geometryId: 'geometry.new' }, entry]
    } as never)
    f.readBytes.mockImplementation(async () => new Uint8Array([3]))
    f.onSelectionChange.mockClear()
    setRevision(1)
    await vi.waitFor(() => expect(resolveGroupedPreviewAssets).toHaveBeenCalledTimes(2))
    await vi.waitFor(() => expect(f.api.loading()).toBe(false))
    expect(f.onSelectionChange.mock.calls.at(-1)?.[0]).toMatchObject({
      selectedGeometry: 'geometry.test',
      selectedTexture: paths[1]
    })
    expect(viewers).toHaveLength(1)
    expect(viewers[0]!.dispose).not.toHaveBeenCalled()
  })

  it('loads the newly chosen linked texture into an initially untextured grouped preview', async () => {
    const path = 'RP/textures/entity/test.png'
    vi.mocked(resolveGroupedPreviewAssets).mockResolvedValue({
      geometries: [
        {
          geometryId: 'geometry.test',
          geometryPath: 'RP/models/test.geo.json',
          texturePaths: [path]
        }
      ]
    } as never)
    const f = fixture(true)
    await vi.waitFor(() => expect(f.reads.has(path)).toBe(true))
    f.reads.get(path)!.resolve(new Uint8Array([1, 2, 3]))
    await vi.waitFor(() => expect(viewers[0]?.texture).toBe('blob:texture-1'))
    await settledTick()
    expect(f.onSelectionChange).toHaveBeenCalledWith(
      expect.objectContaining({ textures: [path], selectedTexture: path })
    )
    expect(f.onTextureLoaded).toHaveBeenCalledWith({ path, url: 'blob:texture-1' })
  })

  it('applies a linked texture discovered while the initial viewer is still loading', async () => {
    const ready = Promise.withResolvers<undefined>()
    viewerReady = ready.promise
    const f = fixture()
    await vi.waitFor(() => expect(viewers).toHaveLength(1))
    expect(f.preview.current.value).toBeNull()
    f.setProps(draft => {
      draft.textureOverride = 'RP/textures/entity/test.png'
    })
    await settledTick()
    ready.resolve(undefined)
    await vi.waitFor(() => expect(f.readBytes).toHaveBeenCalledWith('RP/textures/entity/test.png'))
    f.reads.get('RP/textures/entity/test.png')!.resolve(new Uint8Array([1, 2, 3]))
    await vi.waitFor(() => expect(viewers[0]!.texture).toBe('blob:texture-1'))
    expect(viewers).toHaveLength(1)
    expect(f.onTextureLoaded).toHaveBeenCalledWith({
      path: 'RP/textures/entity/test.png',
      url: 'blob:texture-1'
    })
  })

  it('rebinds material textures that arrive while the initial model is loading', async () => {
    const ready = Promise.withResolvers<undefined>()
    viewerReady = ready.promise
    const f = fixture()
    await vi.waitFor(() => expect(viewers).toHaveLength(1))
    f.setProps(draft => {
      draft.attachableContext = {
        identifier: 'demo:test',
        materials: { default: 'entity_alphatest' },
        materialTexturePaths: { default: 'RP/textures/entity/test.png' }
      }
    })
    await settledTick()
    ready.resolve(undefined)
    await vi.waitFor(() => expect(f.readBytes).toHaveBeenCalledWith('RP/textures/entity/test.png'))
    f.reads.get('RP/textures/entity/test.png')!.resolve(new Uint8Array([1, 2, 3]))
    await vi.waitFor(() =>
      expect(viewers[0]!.setModel).toHaveBeenCalledWith(expect.anything(), expect.any(String), {
        materials: { default: 'entity_alphatest' },
        textures: { default: 'blob:texture-1' }
      })
    )
    expect(viewers).toHaveLength(1)
  })

  it('keeps the newest selected texture when an older byte read finishes late', async () => {
    const f = fixture()
    await vi.waitFor(() => expect(f.preview.current.value).not.toBeNull())
    f.setProps(draft => {
      draft.textureOverride = 'RP/textures/entity/old.png'
    })
    await vi.waitFor(() => expect(f.reads.has('RP/textures/entity/old.png')).toBe(true))
    f.setProps(draft => {
      draft.textureOverride = 'RP/textures/entity/new.png'
    })
    await vi.waitFor(() => expect(f.reads.has('RP/textures/entity/new.png')).toBe(true))
    f.reads.get('RP/textures/entity/new.png')!.resolve(new Uint8Array([2]))
    await vi.waitFor(() => expect(viewers[0]!.texture).toBe('blob:texture-1'))
    f.reads.get('RP/textures/entity/old.png')!.resolve(new Uint8Array([1]))
    await flushPromises()
    expect(viewers[0]!.texture).toBe('blob:texture-1')
    const applications = [
      ...viewers[0]!.setTexture.mock.calls.map(call => call[0]),
      ...viewers[0]!.setModel.mock.calls.map(call => call[1])
    ]
    expect(applications.filter(url => url === 'blob:texture-1')).toHaveLength(1)
    expect(applications).not.toContain('blob:texture-2')
    expect(f.onTextureLoaded.mock.calls).toEqual([
      [{ path: 'RP/textures/entity/new.png', url: 'blob:texture-1' }]
    ])
  })

  it('keeps an explicitly cleared selection when its previous texture finishes loading', async () => {
    const f = fixture()
    await vi.waitFor(() => expect(f.preview.current.value).not.toBeNull())
    const fallback = viewers[0]!.texture
    f.setProps(draft => {
      draft.textureOverride = 'RP/textures/entity/cleared.png'
    })
    await vi.waitFor(() => expect(f.reads.has('RP/textures/entity/cleared.png')).toBe(true))
    f.setProps(draft => {
      draft.textureOverride = null
    })
    await settledTick()
    f.reads.get('RP/textures/entity/cleared.png')!.resolve(new Uint8Array([4]))
    await flushPromises()
    expect(viewers[0]!.texture).toBe(fallback)
    expect(f.onSelectionChange).toHaveBeenCalledWith(
      expect.objectContaining({ textures: [], selectedTexture: null })
    )
    expect(f.onTextureLoaded.mock.calls).toEqual([])
  })

  it('rejects late texture publication after the pane is disposed', async () => {
    const f = fixture()
    await vi.waitFor(() => expect(f.preview.current.value).not.toBeNull())
    f.setProps(draft => {
      draft.textureOverride = 'RP/textures/entity/late.png'
    })
    await vi.waitFor(() => expect(f.reads.has('RP/textures/entity/late.png')).toBe(true))
    f.wrapper.unmount()
    f.reads.get('RP/textures/entity/late.png')!.resolve(new Uint8Array([3]))
    await flushPromises()
    expect(viewers).toHaveLength(1)
    expect(viewers[0]!.dispose).toHaveBeenCalledOnce()
    expect(viewers[0]!.setTexture).not.toHaveBeenCalled()
    expect(f.onTextureLoaded.mock.calls).toEqual([])
  })

  async function lampFixture() {
    const block = {
      components: {
        'minecraft:geometry': 'geometry.test',
        'minecraft:material_instances': {
          '*': { texture: 'lamp' },
          glow: { texture: 'lamp', face_dimming: false }
        }
      }
    }
    const f = fixture(false, {
      path: 'BP/blocks/lamp.json',
      context: {
        readText: async () =>
          JSON.stringify({
            'minecraft:block': { description: { identifier: 'demo:lamp' }, ...block }
          }),
        requestWorldBlocks: async () => ({
          library: {
            blocks: {},
            textures: { lamp: 'textures/blocks/lamp' },
            diagnostics: [],
            blockModels: { 'demo:lamp': block },
            geometries: {
              'geometry.test': {
                'minecraft:geometry': [{ description: { identifier: 'geometry.test' }, bones: [] }]
              }
            }
          },
          files: { blocks: {}, terrain: {}, geometries: {} }
        }),
        requestTextureFiles: async references => references.map(path => `RP/${path}.png`)
      }
    })
    const file = 'RP/textures/blocks/lamp.png'
    await vi.waitFor(() => expect(f.reads.has(file)).toBe(true))
    f.reads.get(file)!.resolve(new Uint8Array([1, 2, 3]))
    await vi.waitFor(() =>
      expect(viewers[0]!.setModel).toHaveBeenLastCalledWith(
        expect.anything(),
        expect.any(String),
        expect.objectContaining({
          textures: { default: 'blob:texture-1', glow: 'blob:texture-1' },
          unshaded: ['glow']
        })
      )
    )
    return { f, file }
  }

  it('redraws neighbours after opening the biome picker', async () => {
    const { f, file } = await lampFixture()
    f.readBytes.mockImplementation(async () => new Uint8Array([2]))
    f.setProps(draft => {
      draft.textureOverride = file
    })
    await vi.waitFor(() => expect(f.api.showBiomeTintControls()).toBe(true))
    await f.api.exposed.setBlockStateValues({})
    const viewer = viewers[0]!
    let passes: unknown[] = []
    Object.assign(viewer, {
      setGeometryPasses: (next: unknown[]) => {
        passes = next
      }
    })
    viewer.setModel.mockImplementation(async () => {
      passes = []
    })
    await f.api.exposed.setNeighbourhood('stone')
    expect(passes).toHaveLength(26)
    viewer.setModel.mockClear()
    f.api.setBiomeTintOpen(true)
    await vi.waitFor(() => expect(viewer.setModel).toHaveBeenCalled())
    await flushPromises()
    expect(passes).toHaveLength(26)
  })

  it('draws no neighbours that load after Alone was picked', async () => {
    const { f } = await lampFixture()
    const stone = Promise.withResolvers<Uint8Array>()
    const stonePath = 'RP/textures/blocks/stone.png'
    f.readBytes.mockImplementation(async path =>
      path === stonePath ? stone.promise : new Uint8Array([1])
    )
    await f.api.exposed.setBlockStateValues({})
    const setGeometryPasses = vi.fn()
    Object.assign(viewers[0]!, { setGeometryPasses })
    const shown = f.api.exposed.setNeighbourhood('stone')
    await vi.waitFor(() => expect(f.readBytes).toHaveBeenCalledWith(stonePath))
    await f.api.exposed.setNeighbourhood('none')
    stone.resolve(new Uint8Array([2]))
    await shown
    expect(setGeometryPasses).toHaveBeenLastCalledWith([])
  })

  it('draws a block with its own materials from the moment it opens', async () => {
    const { f, file } = await lampFixture()
    expect(f.api.exposed.drawnMaterialInstances()).toEqual(['default', 'glow'])
    // The library names a pack reference; the UV map needs the project file.
    expect(f.api.exposed.terrainTextures()).toEqual({ lamp: 'textures/blocks/lamp' })
    expect(f.api.exposed.terrainTextureFile('lamp')).toBe(file)
    expect(f.api.exposed.terrainTextureFile('textures/lamp')).toBe(file)
    // Another file does not keep the block's materials.
    f.setProps(draft => {
      draft.path = 'RP/models/test.geo.json'
    })
    await settledTick()
    expect(f.api.exposed.drawnMaterialInstances()).toEqual([])
    expect(f.api.exposed.blockDocument()).toBeNull()
  })

  it('names the block that shows an opened geometry for as long as it does', async () => {
    const [revision, setRevision] = createSignal(0)
    let owners = [{ kind: 'block', path: 'BP/blocks/lamp.json' }]
    const f = fixture(false, {
      context: {
        revision,
        requestModelAssets: (async () => ({ owners })) as never,
        readText: async () => '{"minecraft:block":{"description":{"identifier":"demo:lamp"}}}'
      }
    })
    await vi.waitFor(() =>
      expect(f.api.exposed.geometryBlock()).toEqual({
        path: 'BP/blocks/lamp.json',
        identifier: 'demo:lamp'
      })
    )
    owners = []
    setRevision(1)
    await vi.waitFor(() => expect(f.api.exposed.geometryBlock()).toBeNull())
  })
})

it.each([true, false])(
  'never commits a stroke to another project with identical pixels and path (first dab hit %s)',
  async hit => {
    const path = 'RP/textures/entity/test.png'
    function project() {
      const texture = {
        ensureLoaded: vi.fn(async () => true),
        snapshot: () => ({
          value: { imageData: { width: 16, height: 16, data: new Uint8ClampedArray(1024) } }
        }),
        transactionEntries: () => [],
        commit: vi.fn(async () => true)
      }
      const files = {
        opened: () => [],
        isReadonly: () => false,
        link: () => texture
      } as unknown as ModelPreviewPanelInput['files']
      return { files, texture }
    }
    const a = project()
    const b = project()
    const f = fixture(false, { files: a.files, context: { writeText: async () => {} } })
    await vi.waitFor(() => expect(f.api.exposed.isReady()).toBe(true))
    f.setProps(draft => {
      draft.textureOverride = path
    })
    await vi.waitFor(() => expect(f.reads.has(path)).toBe(true))
    f.reads.get(path)!.resolve(new Uint8Array([1]))
    await vi.waitFor(() => expect(f.api.exposed.canPaint()).toBe(true))
    const show = vi.fn()
    Object.assign(viewers[0]!, {
      texelAt: vi
        .fn(() => ({ texel: [0, 0] }) as unknown)
        .mockReturnValueOnce(hit ? { texel: [0, 0] } : null),
      getModel: () => ({ setTextureImage: show })
    })
    f.api.exposed.setBrush({ color: [255, 0, 0, 255], size: 1 })
    await settledTick()
    const canvas = f.host.querySelector('canvas')!
    f.api.onViewportPointerDown({
      button: 0,
      target: canvas,
      preventDefault() {},
      stopPropagation() {}
    } as unknown as PointerEvent)
    if (hit) await vi.waitFor(() => expect(show).toHaveBeenCalledOnce())
    f.setProps(draft => {
      draft.files = b.files
      if (hit) draft.context = markRaw({ ...draft.context! })
    })
    await settledTick()
    window.dispatchEvent(new Event('pointermove'))
    window.dispatchEvent(new Event('pointerup'))
    await flushPromises()
    expect(b.texture.commit).not.toHaveBeenCalled()
  }
)

it.each([false, true])(
  'saves a stroke as one undo step unless the texture changed since (changed %s)',
  async isChanged => {
    const path = 'RP/textures/entity/test.png'
    let pixels = new Uint8ClampedArray(1024)
    const texture = {
      ensureLoaded: async () => true,
      snapshot: () => ({ value: { imageData: { width: 16, height: 16, data: pixels } } }),
      transactionEntries: () => [],
      commit: vi.fn(async (value: { imageData: ImageData }) => {
        pixels = value.imageData.data as typeof pixels
        return true
      })
    }
    const files = {
      opened: () => [],
      isReadonly: () => false,
      link: () => texture
    } as unknown as ModelPreviewPanelInput['files']
    const f = fixture(false, { files, context: { writeText: async () => {} } })
    await vi.waitFor(() => expect(f.api.exposed.isReady()).toBe(true))
    f.setProps(draft => {
      draft.textureOverride = path
    })
    await vi.waitFor(() => expect(f.reads.has(path)).toBe(true))
    f.reads.get(path)!.resolve(new Uint8Array([1]))
    await vi.waitFor(() => expect(f.api.exposed.canPaint()).toBe(true))
    const show = vi.fn()
    Object.assign(viewers[0]!, {
      texelAt: () => ({ texel: [2, 0] }),
      getModel: () => ({ setTextureImage: show })
    })
    f.api.exposed.setBrush({ color: [255, 0, 0, 255], size: 1 })
    await settledTick()
    f.api.onViewportPointerDown({
      button: 0,
      target: f.host.querySelector('canvas')!,
      preventDefault() {},
      stopPropagation() {}
    } as unknown as PointerEvent)
    await vi.waitFor(() => expect(show).toHaveBeenCalledOnce())
    if (isChanged) pixels = new Uint8ClampedArray(1024).fill(7)
    window.dispatchEvent(new Event('pointerup'))
    if (isChanged) {
      await vi.waitFor(() => expect(f.api.exposed.fileEditNotice()).toContain('changed since'))
      expect(texture.commit).not.toHaveBeenCalled()
      expect(pixels[8]).toBe(7)
    } else {
      await vi.waitFor(() => expect(texture.commit).toHaveBeenCalledOnce())
      expect([...pixels.slice(4, 16)]).toEqual([0, 0, 0, 0, 255, 0, 0, 255, 0, 0, 0, 0])
    }
  }
)

it('draws an edited entity again, and again after undo and redo', async () => {
  const { api, project, path, entity } = await renameFixture()
  const rename = (file: Jsonc) =>
    replaceJsoncValue(file, '/minecraft:client_entity/description/identifier', 'demo:other')
  const identifier = () =>
    (api.exposed.entity()?.definition?.description as { identifier?: string } | undefined)
      ?.identifier

  expect(await api.exposed.editEntity(rename)).toBeNull()
  expect(await project.live(path)).toContain('demo:other')
  await vi.waitFor(() => expect(identifier()).toBe('demo:other'))

  await api.exposed.undoFileEdit()
  expect(await project.live(path)).toBe(entity)
  await vi.waitFor(() => expect(identifier()).toBe('demo:test'))

  await api.exposed.redoFileEdit()
  expect(await project.live(path)).toContain('demo:other')
  await vi.waitFor(() => expect(identifier()).toBe('demo:other'))
  expect(api.exposed.fileEditNotice()).toBeNull()
})

it('draws the player who wears an attachable as soon as they are loaded', async () => {
  const f = fixture(false, {
    context: {
      requestTextureFiles: async () => ['RP/textures/entity/steve.png'],
      requestLightningFind: async () => ['RP/models/humanoid.geo.json']
    },
    geometryIds: ['geometry.humanoid.custom']
  })
  await vi.waitFor(() => expect(f.api.exposed.isReady()).toBe(true))
  f.readBytes.mockImplementation(async () => new Uint8Array([1]))
  const setGeometryPasses = vi.fn()
  Object.assign(viewers[0]!, { setGeometryPasses })
  await f.api.exposed.setWearerShown(true)
  await settledTick()
  expect(f.api.exposed.wearerShown()).toBe(true)
  expect(setGeometryPasses).toHaveBeenLastCalledWith([
    expect.objectContaining({ controller: '#wearer' })
  ])
  await f.api.exposed.setWearerShown(false)
  expect(setGeometryPasses).toHaveBeenLastCalledWith([])
})

it('shows no wearer that is switched off while it loads', async () => {
  const skin = Promise.withResolvers<string[]>()
  const f = fixture(false, {
    context: {
      requestTextureFiles: () => skin.promise,
      requestLightningFind: async () => ['RP/models/humanoid.geo.json']
    },
    geometryIds: ['geometry.humanoid.custom']
  })
  await vi.waitFor(() => expect(f.api.exposed.isReady()).toBe(true))
  f.readBytes.mockImplementation(async () => new Uint8Array([1]))
  const setGeometryPasses = vi.fn()
  Object.assign(viewers[0]!, { setGeometryPasses })
  const shown = f.api.exposed.setWearerShown(true)
  await f.api.exposed.setWearerShown(false)
  skin.resolve(['RP/textures/entity/steve.png'])
  await shown
  await settledTick()
  expect(f.api.exposed.wearerShown()).toBe(false)
  expect(setGeometryPasses).toHaveBeenLastCalledWith([])
})

it('keeps the chosen geometry and the camera for the next time the file opens', async () => {
  vi.mocked(resolveGroupedPreviewAssets).mockResolvedValue({
    geometries: ['geometry.a', 'geometry.b'].map(geometryId => ({
      geometryId,
      geometryPath: 'RP/models/test.geo.json',
      texturePaths: []
    }))
  } as never)
  const viewState: Record<string, unknown> = {}
  const options = { geometryIds: ['geometry.a', 'geometry.b'], viewState }
  const first = fixture(true, options)
  await vi.waitFor(() => expect(first.api.exposed.isReady()).toBe(true))
  await first.api.exposed.selectGeometry('geometry.b')
  viewers[0]!.viewport = 'turned'
  first.wrapper.unmount()

  const second = fixture(true, options)
  await vi.waitFor(() => expect(second.api.exposed.isReady()).toBe(true))
  await flushPromises()
  expect(second.onSelectionChange).toHaveBeenLastCalledWith(
    expect.objectContaining({ selectedGeometry: 'geometry.b' })
  )
  expect(viewers.at(-1)!.viewport).toBe('turned')
})

it.each(['explicit', 'fallback'])(
  'retires the viewer when a textured %s geometry switch fails',
  async mode => {
    const [revision, setRevision] = createSignal(0)
    const geometryIds = ['geometry.a', 'geometry.b']
    const paths = ['RP/textures/entity/a.png', 'RP/textures/entity/b.png']
    const geometries = geometryIds.map((geometryId, i) => ({
      geometryId,
      geometryPath: 'RP/models/test.geo.json',
      texturePaths: [paths[i]]
    }))
    vi.mocked(resolveGroupedPreviewAssets).mockResolvedValue({ geometries } as never)
    const f = fixture(true, { geometryIds, context: { revision } })
    await vi.waitFor(() => expect(f.reads.has(paths[0]!)).toBe(true))
    f.reads.get(paths[0]!)!.resolve(new Uint8Array([1]))
    await vi.waitFor(() => expect(f.api.exposed.isReady()).toBe(true))
    viewers[0]!.setModel.mockRejectedValue(new Error('Invalid model'))
    if (mode === 'explicit') void f.api.exposed.selectGeometry('geometry.b')
    else {
      vi.mocked(resolveGroupedPreviewAssets).mockResolvedValue({
        geometries: geometries.slice(1)
      } as never)
      setRevision(1)
    }
    await vi.waitFor(() => expect(f.reads.has(paths[1]!)).toBe(true))
    f.reads.get(paths[1]!)!.resolve(new Uint8Array([2]))
    await vi.waitFor(() => expect(viewers[0]!.setModel).toHaveBeenCalled())
    await flushPromises()
    expect(f.api.error()).toBe('Invalid model')
    expect(f.api.exposed.isReady()).toBe(false)
    expect(viewers[0]!.dispose).toHaveBeenCalledOnce()
  }
)

it.each([false, true])(
  'builds the water material with the discovered tint method (refresh %s)',
  async refresh => {
    const [revision, setRevision] = createSignal(0)
    const water = 'RP/textures/blocks/water_still.png'
    const first = refresh ? 'RP/textures/blocks/grass.png' : water
    const group = (path: string) =>
      ({
        geometries: [
          {
            geometryId: 'geometry.test',
            geometryPath: 'RP/models/test.geo.json',
            texturePaths: [path]
          }
        ]
      }) as never
    vi.mocked(resolveGroupedPreviewAssets)
      .mockResolvedValueOnce(group(first))
      .mockResolvedValue(group(water))
    const f = fixture(true, { context: { revision } })
    await vi.waitFor(() => expect(f.reads.has(first)).toBe(true))
    f.reads.get(first)!.resolve(new Uint8Array([1]))
    await vi.waitFor(() => expect(f.api.exposed.isReady()).toBe(true))
    if (refresh) {
      setRevision(1)
      await vi.waitFor(() => expect(f.reads.has(water)).toBe(true))
      f.reads.get(water)!.resolve(new Uint8Array([2]))
      await vi.waitFor(() => expect(f.api.exposed.isReady()).toBe(true))
    }
    await vi.waitFor(() => expect(f.api.inferredBiomeTintCategory()).toBe('water'))
    const viewer = viewers[0]!
    const material = viewer.setModel.mock.calls.at(-1)?.[2] ?? viewer.options.materialContext
    expect(material?.defaultTintMethod).toBe('water')
  }
)

it.each(['water_still', 'custom'])(
  'refreshes initial %s tints after the index changes during load',
  async name => {
    const [revision, setRevision] = createSignal(0)
    const textureOverride = 'RP/textures/blocks/' + name + '.png'
    const first = Promise.withResolvers<{
      atlasKeys: { key: string; texture: string }[]
      usages: []
    }>()
    const requestBiomeTints = vi
      .fn()
      .mockReturnValueOnce(first.promise)
      .mockResolvedValue({ atlasKeys: [{ key: 'water', texture: textureOverride }], usages: [] })
    const f = fixture(false, { textureOverride, context: { revision, requestBiomeTints } })
    await vi.waitFor(() => expect(requestBiomeTints).toHaveBeenCalledWith(textureOverride))
    setRevision(1)
    await settledTick()
    first.resolve({ atlasKeys: [{ key: 'grass', texture: textureOverride }], usages: [] })
    f.reads.get(textureOverride)!.resolve(new Uint8Array([1]))
    await vi.waitFor(() => expect(f.api.exposed.isReady()).toBe(true))
    await vi.waitFor(() => expect(f.api.inferredBiomeTintCategory()).toBe('water'))
    expect(f.api.biomeTintLoading()).toBe(false)
  }
)

it('keeps the selected project color in an open picker after a grouped index refresh', async () => {
  const [revision, setRevision] = createSignal(0)
  const water = 'RP/textures/blocks/water_still.png'
  vi.mocked(resolveGroupedPreviewAssets).mockResolvedValue({
    geometries: [
      {
        geometryId: 'geometry.test',
        geometryPath: 'RP/models/test.geo.json',
        texturePaths: [water]
      }
    ]
  } as never)
  const f = fixture(true, {
    context: {
      revision,
      listFiles: async () => ['RP/biomes_client.json'],
      readText: async () => JSON.stringify({ biomes: { demo: { water_surface_color: '#123456' } } })
    }
  })
  await vi.waitFor(() => expect(f.reads.has(water)).toBe(true))
  f.reads.get(water)!.resolve(new Uint8Array([1]))
  f.readBytes.mockImplementation(async () => new Uint8Array([1]))
  await vi.waitFor(() => expect(f.api.exposed.isReady()).toBe(true))
  f.api.setBiomeTintOpen(true)
  const projectTint = () => f.api.visibleBiomeTints().find(tint => tint.biomeId === 'demo')
  await vi.waitFor(() => expect(projectTint()).toBeDefined())
  const id = projectTint()!.id
  f.api.selectedBiomeTintId[1](id)
  f.api.biomeTintEnabled[1](true)
  await settledTick()
  setRevision(1)
  await vi.waitFor(() => expect(resolveGroupedPreviewAssets).toHaveBeenCalledTimes(2))
  await vi.waitFor(() => expect(f.api.exposed.isReady()).toBe(true))
  expect(f.api.selectedBiomeTintId[0]()).toBe(id)
  expect(f.api.biomeTintEnabled[0]()).toBe(true)
})

it('uses the current tint if the index changes after discovery but before the texture loads', async () => {
  const [revision, setRevision] = createSignal(0)
  const textureOverride = 'RP/textures/blocks/custom.png'
  const f = fixture(false, {
    textureOverride,
    context: {
      revision,
      requestBiomeTints: async texture => ({
        atlasKeys: [{ key: revision() ? 'water' : 'grass', texture }],
        usages: []
      })
    }
  })
  await vi.waitFor(() => expect(f.api.inferredBiomeTintCategory()).toBe('grass'))
  setRevision(1)
  await settledTick()
  f.reads.get(textureOverride)!.resolve(new Uint8Array([1]))
  await vi.waitFor(() => expect(f.api.exposed.isReady()).toBe(true))
  await vi.waitFor(() => expect(f.api.inferredBiomeTintCategory()).toBe('water'))
})

it('observes changed pixels while the initial tint request is pending', async () => {
  const textureOverride = 'RP/textures/blocks/custom.png'
  const first = Promise.withResolvers<{ atlasKeys: []; usages: [] }>()
  const f = fixture(false, { textureOverride, context: { requestBiomeTints: () => first.promise } })
  await vi.waitFor(() => expect(f.reads.has(textureOverride)).toBe(true))
  f.reads.get(textureOverride)!.resolve(new Uint8Array([1]))
  await vi.waitFor(() => expect(URL.createObjectURL).toHaveBeenCalledOnce())
  await flushPromises()
  f.readBytes.mockImplementation(async () => new Uint8Array([2]))
  f.changes.emit({ path: textureOverride, kind: 'texture', revision: 2 })
  first.resolve({ atlasKeys: [], usages: [] })
  await vi.waitFor(() => expect(f.api.exposed.isReady()).toBe(true))
  await vi.waitFor(() => expect(viewers[0]!.texture).toBe('blob:texture-2'))
})

it.each(['tint', 'pixels'])('keeps the latest %s during a pending material lookup', async kind => {
  const [revision, setRevision] = createSignal(0)
  const textureOverride = 'RP/textures/blocks/custom.png'
  const catalog = Promise.withResolvers<[]>()
  const requestMaterials = vi.fn(() => catalog.promise)
  const f = fixture(false, {
    textureOverride,
    context: {
      revision,
      requestMaterials,
      requestBiomeTints: async texture => ({
        atlasKeys: [{ key: revision() ? 'water' : 'grass', texture }],
        usages: []
      })
    }
  })
  f.readBytes.mockImplementation(async () => new Uint8Array([1]))
  await vi.waitFor(() => expect(requestMaterials).toHaveBeenCalledOnce())
  if (kind === 'tint') {
    setRevision(1)
    await settledTick()
  } else {
    f.readBytes.mockImplementation(async () => new Uint8Array([2]))
    f.changes.emit({ path: textureOverride, kind: 'texture', revision: 2 })
  }
  catalog.resolve([])
  await vi.waitFor(() => expect(f.api.exposed.isReady()).toBe(true))
  if (kind === 'tint')
    await vi.waitFor(() => expect(f.api.inferredBiomeTintCategory()).toBe('water'))
  else await vi.waitFor(() => expect(viewers[0]!.texture).toBe('blob:texture-2'))
})

it('keeps a texture chosen during first viewer setup when the index refreshes', async () => {
  const ready = Promise.withResolvers<undefined>()
  viewerReady = ready.promise
  const [revision, setRevision] = createSignal(0)
  const paths = ['RP/textures/entity/a.png', 'RP/textures/entity/b.png']
  vi.mocked(resolveGroupedPreviewAssets).mockResolvedValue({
    geometries: [
      { geometryId: 'geometry.test', geometryPath: 'RP/models/test.geo.json', texturePaths: paths }
    ]
  } as never)
  const f = fixture(true, { context: { revision } })
  f.readBytes.mockImplementation(async () => new Uint8Array([1]))
  await vi.waitFor(() => expect(viewers).toHaveLength(1))
  f.api.exposed.selectTexture(paths[1]!)
  await settledTick()
  setRevision(1)
  await vi.waitFor(() => expect(resolveGroupedPreviewAssets).toHaveBeenCalledTimes(2))
  ready.resolve(undefined)
  await vi.waitFor(() => expect(f.api.exposed.isReady()).toBe(true))
  expect(f.onSelectionChange.mock.calls.at(-1)?.[0]).toMatchObject({ selectedTexture: paths[1] })
})

it('ignores a previous texture change during a texture selection', async () => {
  const paths = ['RP/textures/entity/a.png', 'RP/textures/entity/b.png']
  vi.mocked(resolveGroupedPreviewAssets).mockResolvedValue({
    geometries: [
      { geometryId: 'geometry.test', geometryPath: 'RP/models/test.geo.json', texturePaths: paths }
    ]
  } as never)
  const f = fixture(true)
  await vi.waitFor(() => expect(f.reads.has(paths[0]!)).toBe(true))
  f.reads.get(paths[0]!)!.resolve(new Uint8Array([1]))
  await vi.waitFor(() => expect(f.api.exposed.isReady()).toBe(true))
  f.api.exposed.selectTexture(paths[1]!)
  await vi.waitFor(() => expect(f.reads.has(paths[1]!)).toBe(true))
  f.readBytes.mockImplementation(async () => new Uint8Array([3]))
  f.changes.emit({ path: paths[0]!, kind: 'texture', revision: 2 })
  await flushPromises()
  f.reads.get(paths[1]!)!.resolve(new Uint8Array([2]))
  await flushPromises()
  await settledTick()
  await vi.waitFor(() =>
    expect(f.onTextureLoaded.mock.calls.at(-1)?.[0]).toMatchObject({ path: paths[1] })
  )
})

it('refreshes a material and base texture together during catalog loading', async () => {
  const path = 'RP/textures/blocks/lamp.png'
  const catalog = Promise.withResolvers<[]>()
  const requestMaterials = vi.fn(() => catalog.promise)
  vi.mocked(resolveGroupedPreviewAssets).mockResolvedValue({
    geometries: [
      {
        geometryId: 'geometry.test',
        geometryPath: 'RP/models/test.geo.json',
        texturePaths: [path],
        attachableContext: {
          materials: { default: 'entity_alphatest' },
          materialTexturePaths: { default: path }
        }
      }
    ]
  } as never)
  const f = fixture(true, { context: { requestMaterials } })
  f.readBytes.mockImplementation(async () => new Uint8Array([1]))
  await vi.waitFor(() => expect(requestMaterials).toHaveBeenCalledOnce())
  f.readBytes.mockImplementation(async () => new Uint8Array([2]))
  f.changes.emit({ path, kind: 'texture', revision: 2 })
  catalog.resolve([])
  await vi.waitFor(() => expect(f.api.exposed.isReady()).toBe(true))
  const viewer = viewers[0]!
  expect(viewer.texture).toBe('blob:texture-2')
  expect(viewer.options.materialContext).toMatchObject({ textures: { default: viewer.texture } })
})

it('keeps new pixels when the picker opens during a grouped material refresh', async () => {
  const [revision, setRevision] = createSignal(0)
  const path = 'RP/textures/blocks/water.png'
  const catalog = Promise.withResolvers<[]>()
  const requestMaterials = vi.fn().mockResolvedValueOnce([]).mockReturnValue(catalog.promise)
  vi.mocked(resolveGroupedPreviewAssets).mockResolvedValue({
    geometries: [
      { geometryId: 'geometry.test', geometryPath: 'RP/models/test.geo.json', texturePaths: [path] }
    ]
  } as never)
  const f = fixture(true, { context: { revision, requestMaterials } })
  f.readBytes.mockImplementation(async () => new Uint8Array([1]))
  await vi.waitFor(() => expect(f.api.exposed.isReady()).toBe(true))
  setRevision(1)
  await vi.waitFor(() => expect(requestMaterials).toHaveBeenCalledTimes(2))
  f.api.setBiomeTintOpen(true)
  await settledTick()
  await flushPromises()
  f.readBytes.mockImplementation(async () => new Uint8Array([2]))
  f.changes.emit({ path, kind: 'texture', revision: 2 })
  catalog.resolve([])
  await vi.waitFor(() => expect(f.api.exposed.isReady()).toBe(true))
  await vi.waitFor(() => expect(viewers[0]!.texture).toBe('blob:texture-2'))
})

it('refreshes separate material textures after initial publication', async () => {
  const path = 'RP/textures/entity/base.png'
  const glow = 'RP/textures/entity/glow.png'
  vi.mocked(resolveGroupedPreviewAssets).mockResolvedValue({
    geometries: [
      {
        geometryId: 'geometry.test',
        geometryPath: 'RP/models/test.geo.json',
        texturePaths: [path],
        attachableContext: {
          materials: { default: 'entity_alphatest' },
          materialTexturePaths: { glow }
        }
      }
    ]
  } as never)
  const f = fixture(true)
  f.readBytes.mockImplementation(async () => new Uint8Array([1]))
  await vi.waitFor(() => expect(f.api.exposed.isReady()).toBe(true))
  const viewer = viewers[0]!
  viewer.setModel.mockClear()
  f.readBytes.mockImplementation(async () => new Uint8Array([2]))
  f.changes.emit({ path: glow, kind: 'texture', revision: 2 })
  await vi.waitFor(() => expect(viewer.setModel).toHaveBeenCalled())
  const updated = viewer.setModel.mock.calls.at(-1)?.[2]?.textures?.glow
  expect(updated).toBeTruthy()
  expect(updated).not.toBe(viewer.options.materialContext?.textures?.glow)
})

it('retires a new viewer when reapplying changed pixels fails during startup', async () => {
  const path = 'RP/textures/entity/base.png'
  const ready = Promise.withResolvers<undefined>()
  viewerReady = ready.promise
  vi.mocked(resolveGroupedPreviewAssets).mockResolvedValue({
    geometries: [
      { geometryId: 'geometry.test', geometryPath: 'RP/models/test.geo.json', texturePaths: [path] }
    ]
  } as never)
  const f = fixture(true)
  f.readBytes.mockImplementation(async () => new Uint8Array([1]))
  await vi.waitFor(() => expect(viewers).toHaveLength(1))
  const viewer = viewers[0]!
  viewer.setModel.mockRejectedValueOnce(new Error('Invalid model'))
  f.readBytes.mockImplementation(async () => new Uint8Array([2]))
  f.changes.emit({ path, kind: 'texture', revision: 2 })
  ready.resolve(undefined)
  await vi.waitFor(() => expect(f.api.error()).toBe('Invalid model'))
  expect(f.api.exposed.isReady()).toBe(false)
  expect(viewer.dispose).toHaveBeenCalledOnce()
})

it('knows its entity once the load that runs has read it, not one it replaced', async () => {
  const path = 'RP/entity/test.json'
  const reads: Array<(source: string) => void> = []
  const readText = () => new Promise<string>(resolve => reads.push(resolve))
  const f = fixture(true, {
    path,
    allowEmptyModel: true,
    context: { readText, requestModelAssets: async () => ({ owners: [] }) as never }
  })
  await vi.waitFor(() => expect(reads).toHaveLength(1))
  void f.api.exposed.reload()
  await vi.waitFor(() => expect(reads).toHaveLength(2))
  reads[0]!('{}')
  await flushPromises()
  expect(f.api.exposed.entityResolved()).toBe(false)
  reads[1]!('{}')
  await vi.waitFor(() => expect(f.api.exposed.entityResolved()).toBe(true))
})

it('releases a loading viewer on unmount even before its model settles', async () => {
  const ready = Promise.withResolvers<void>()
  viewerReady = ready.promise
  const f = fixture()
  await vi.waitFor(() => expect(viewers).toHaveLength(1))
  const viewer = viewers[0]!
  f.wrapper.unmount()
  expect(viewer.dispose).toHaveBeenCalledOnce()
  ready.resolve()
  await flushPromises()
  expect(viewer.dispose).toHaveBeenCalledOnce()
  expect(f.preview.snapshot().value).toBeNull()
})
