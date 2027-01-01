import { editorServices } from '../../../../test/editorServices'
import { savesText, savesWith } from '../../../../test/savedFiles'
import { rememberEditorPanels } from '~/workbench/editorPanels/editorPanelLayoutCache'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { fireEvent, render } from '@solidjs/testing-library'
import { screen } from '@testing-library/dom'
import { resolveGroupedPreviewAssets } from '../previewAssets'
import { ModelStudioView } from './ModelEditor'
import { createSignal, flush, Loading } from 'solid-js'
import { ViewShown } from '@salplabs/ui'
import { createEffect as observeEffect } from '@solidjs/signals'
import { createLifetime as createOwnerScope } from '~/shared/owner'
import { whenSettled as settledTick } from '~/shared/settled'
import {
  animationEvents,
  parseAnimationDocument,
  parseGeometryDocument
} from '@salplabs/editor-model'
import { acquireLinkedFiles } from '~/workbench/editor/linkedFiles'
import { EditorResourceRegistry } from '~/workbench/resources/editorResourceStore'
import {
  createDocumentResource,
  createProjectDocumentResource,
  createPreviewResource
} from '~/workbench/resources/editorResources'
import { acquireModelResource } from '../modelEditorResource'
import type { ModelPaneModel } from './contracts'
import { createPartActions } from './partActions'
import type { PartsSelection } from './partsSelection'
import { loadModelViewer } from '../loadModelViewer'
import { opens } from '~/workbench/studio/ui/opens.fixture'
import { useModelRuntime } from './useModelRuntime'
import { ModelViewport } from './ModelViewport'
import type { ViewerHandle } from '../runtime/preview/types'

const viewers: Array<{
  dispose: ReturnType<typeof vi.fn>
  updateGeometry: ReturnType<typeof vi.fn>
  loadAnimations: ReturnType<typeof vi.fn>
  onRender: () => void
  isShown: () => boolean
  requestRendering: ReturnType<typeof vi.fn>
  states: Record<string, string>
  viewport: unknown
}> = []
vi.mock('../loadModelViewer', () => ({
  loadModelViewer: vi.fn(async () => ({
    ModelEditorViewport: class {
      loadedModel = Promise.resolve()
      dispose = vi.fn()
      updateGeometry = vi.fn(() => true)
      clips: Record<string, unknown> = {}
      playingClip: string | null = null
      animationTime = 0
      loadAnimations = vi.fn((clips: Record<string, unknown>) => {
        this.clips = clips
      })
      onRender: () => void
      isShown: () => boolean
      states: Record<string, string> = {}
      constructor(
        _canvas: unknown,
        _model: unknown,
        _texture: unknown,
        options: { onRender: () => void; isShown: () => boolean }
      ) {
        this.onRender = options.onRender
        this.isShown = options.isShown
        viewers.push(this)
      }

      getModel() {
        return {
          bones: [],
          getBoneMap: () => new Map(),
          animator: { getEntityRuntime: () => ({ states: this.states, current: [] }) }
        }
      }

      viewport: unknown = null
      positionCamera() {
        this.viewport = 'framed'
      }
      getViewport() {
        return this.viewport
      }
      setViewport(viewport: unknown) {
        this.viewport = viewport
      }
      requestRendering = vi.fn()
      setSize() {}
      setEditing() {}
      setTransformEndListener() {}
      focusSelection() {}
      setCameraView() {}
      setTexture() {
        return Promise.resolve()
      }

      setModel() {
        return Promise.resolve()
      }

      playAnimation(id: string) {
        if (!(id in this.clips)) return false
        this.playingClip = id
        return true
      }

      pauseAnimation() {
        this.playingClip = null
      }
      seekAnimation(_id: string, time: number) {
        this.animationTime = time
        return true
      }

      listAnimationIds() {
        return Object.keys(this.clips)
      }

      getAnimationState() {
        if (this.playingClip) this.animationTime += 0.1
        return {
          id: this.playingClip,
          pausedIds: [],
          loop: false,
          length: 1,
          time: this.animationTime,
          playing: this.playingClip !== null,
          playingIds: this.playingClip ? [this.playingClip] : []
        }
      }
    }
  }))
}))
vi.mock('../previewAssets', () => ({
  resolvePreviewAssetsFromCache: async () => null,
  resolveGroupedPreviewAssets: vi.fn(async () => null)
}))
vi.mock('~/files/bedrockFileTypes', () => ({
  resolveBedrockFileType: async () => 'geometry',
  bedrockFileType: (path: string) => (path.startsWith('BP/blocks/') ? 'block' : 'geometry')
}))
const cleanups: Array<() => void> = []
beforeEach(() => {
  Object.defineProperty(HTMLElement.prototype, 'scrollTo', { configurable: true, value: vi.fn() })
  viewers.length = 0
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      disconnect() {}
    }
  )
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) =>
    setTimeout(() => callback(performance.now()), 0)
  )
  vi.stubGlobal('cancelAnimationFrame', clearTimeout)
})
afterEach(() => {
  cleanups
    .splice(0)
    .reverse()
    .forEach(dispose => dispose())
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})
const geometryPath = 'RP/models/test.geo.json',
  animationPath = 'RP/animations/test.animation.json'
const geometrySource = JSON.stringify({
  format_version: '1.12.0',
  'minecraft:geometry': [
    {
      description: { identifier: 'geometry.test', texture_width: 16, texture_height: 16 },
      bones: [
        {
          name: 'root',
          pivot: [0, 0, 0],
          cubes: [{ origin: [0, 0, 0], size: [1, 1, 1], uv: [0, 0] }],
          locators: { mouth: [0, 1, 0] }
        }
      ]
    }
  ]
})
const entityPath = 'RP/entity/test.entity.json'
const entitySource = JSON.stringify({
  format_version: '1.10.0',
  'minecraft:client_entity': {
    description: {
      identifier: 'demo:test',
      geometry: { default: 'geometry.test' },
      animations: { spin: 'animation.test' },
      particle_effects: { smoke: 'demo:smoke' }
    }
  }
})
const animationSource =
  '{"format_version":"1.8.0","animations":{"animation.test":{"animation_length":1,"bones":{"root":{"rotation":{"0":[0,0,0],"1":[0,20,0]}}}}}}'
const blockPath = 'BP/blocks/lamp.json'
const blockComponents = (materials: Record<string, unknown>) => ({
  'minecraft:geometry': 'geometry.test',
  'minecraft:material_instances': materials
})
const blockSource = (materials: Record<string, unknown>) =>
  JSON.stringify({
    'minecraft:block': {
      description: { identifier: 'demo:lamp' },
      components: blockComponents(materials)
    }
  })
async function openTimeline(api: NonNullable<ReturnType<typeof useModelRuntime>['api']>) {
  api.exposed.capabilities.model.setTool('animate')
  await vi.waitFor(() => {
    flush()
    expect(api.animationClips.animationDocument).toBeTruthy()
  })
}

/** Draw every face of the only cube with the material instance `name`. */
function nameFaces(api: NonNullable<ReturnType<typeof useModelRuntime>['api']>, name: string) {
  const current = api.document()!
  const face = { uv: [0, 0], uv_size: [8, 8], material_instance: name }
  api.setDocument({
    ...current,
    geometries: current.geometries.map(geometry => ({
      ...geometry,
      bones: geometry.bones.map(bone => ({
        ...bone,
        cubes: bone.cubes.map(cube => ({ ...cube, uv: { north: face, south: face } }))
      }))
    }))
  } as typeof current)
  flush()
}
async function fixture(
  full = false,
  options: {
    projectReads?: boolean
    dirtyTransitions?: string[][]
    entity?: string
    /** Opens this block, whose materials are these, instead of the geometry file. */
    block?: Record<string, unknown>
    /** What the project answers differently. */
    context?: Record<string, unknown>
    isViewerBroken?: boolean
    onStateChange?: NonNullable<ReturnType<ModelPaneModel['callbacks']>>['onStateChange']
    /** Whether the studio shows, or waits behind another tab. */
    isShown?: () => boolean
  } = {}
) {
  const extraAnimationPath = 'RP/animations/extra.animation.json'
  const registry = new EditorResourceRegistry(),
    disk = new Map([
      [geometryPath, geometrySource],
      [animationPath, animationSource],
      [extraAnimationPath, animationSource.replaceAll('animation.test', 'animation.extra')],
      ...(options.entity
        ? ([[entityPath, entitySource.replace('demo:test', options.entity)]] as const)
        : []),
      ...(options.block ? ([[blockPath, blockSource(options.block)]] as const) : [])
    ])
  cleanups.push(() => registry.clear())
  if (options.dirtyTransitions) {
    const observer = createOwnerScope(null)
    cleanups.push(observer.dispose)
    observer.run(() =>
      observeEffect(
        () =>
          registry
            .read()
            .filter(resource => resource.dirty.value)
            .map(resource => resource.identity),
        value => {
          options.dirtyTransitions!.push(value)
        }
      )
    )
  }
  const acquire = (path: string) =>
    registry.acquire(`document:${path}`, () => {
      const doc = options.projectReads
        ? createProjectDocumentResource({
            identity: `document:${path}`,
            file: { path },
            services: editorServices({
              publishOverlay: async () => {},
              saveText: savesText(async (path, source) => {
                disk.set(path, source)
              }),
              readExternalText: async path => {
                await new Promise(resolve => setTimeout(resolve, 0))
                return disk.get(path) ?? ''
              }
            })
          })
        : createDocumentResource({
            identity: `document:${path}`,
            file: { path },
            initialSource: disk.get(path) ?? '',
            onOverlay: async () => {},
            save: savesWith(text => disk.set(path, text))
          })
      return doc
    })
  const owner = acquireModelResource(geometryPath, animationPath, registry, acquire)
  cleanups.push(owner.release)
  const resource = owner.resource
  let openResource: typeof resource | undefined = resource
  await resource.load(
    {
      geometry: parseGeometryDocument(JSON.parse(geometrySource)),
      geometrySourceSnapshot: geometrySource,
      geometryPath,
      animation: await parseAnimationDocument(animationSource),
      animationSourceSnapshot: animationSource,
      animationPath,
      animationDirty: false,
      locks: {},
      selection: { geometry: 0, bone: 'root', cube: 0, locator: null, face: 'north' }
    },
    { publish: false }
  )
  const preview = createPreviewResource<ViewerHandle>('preview:model', value => value.dispose())
  cleanups.push(() => preview.dispose())
  let handle: Parameters<ModelPaneModel['commands']['connect']>[0] | undefined
  const viewState: Record<string, unknown> = {}
  const notFound = (path: string) =>
    Object.assign(new Error(`${path} was not found.`), { code: 'not-found' })
  registry.bindServices(
    editorServices({
      readExternalText: async path => {
        const text = disk.get(path)
        if (text === undefined) throw notFound(path)
        return text
      },
      saveText: savesText(async (path, source) => {
        disk.set(path, source)
      })
    })
  )
  const linked = acquireLinkedFiles({
    tab: { id: 'model' } as never,
    resources: registry
  })
  cleanups.push(linked.release)
  const files = linked.resource
  /** What a file reads as in the project: its unsaved text first. */
  const live = (path: string) =>
    files
      .opened()
      .find(document => document.sourcePaths?.includes(path))
      ?.snapshot().source || disk.get(path)
  const props = {
    files,
    path: options.block ? blockPath : geometryPath,
    previewResource: preview,
    seedIdentifier: null,
    context: {
      readBytes: async () => new Uint8Array(),
      requestModelAssets: async () => ({ seedIdentifiers: [], owners: [] }),
      readText: async (path: string) => {
        const text = live(path)
        if (text === undefined && options.entity) throw new DOMException(path, 'NotFoundError')
        return text ?? ''
      },
      parseJsonc: async (source: string) => JSON.parse(source),
      listFiles: async () => [...disk.keys()],
      requestLightningCacheData: async () => [],
      requestLightningFind: async () => [],
      requestLightningFindMultiple: async () => [],
      ...(options.entity
        ? {
            readBytes: async (path: string) => {
              const text = disk.get(path)
              if (text === undefined) throw new DOMException(path, 'NotFoundError')
              return new TextEncoder().encode(text)
            },
            writeText: async (path: string, text: string) => {
              disk.set(path, text)
            },
            requestFeatureVisual: async () => ({
              type: 'model' as const,
              owner: {
                path: entityPath,
                kind: 'clientEntity',
                geometries: [],
                texturePaths: [],
                animationIdentifiers: [],
                animationPaths: [],
                unresolvedAnimationIdentifiers: [],
                animationControllerPaths: [],
                renderControllerIdentifiers: [],
                renderControllerPaths: [],
                unresolvedRenderControllerIdentifiers: []
              }
            })
          }
        : {}),
      ...(options.block
        ? {
            writeText: async (path: string, text: string) => {
              disk.set(path, text)
            },
            requestTextureFiles: async (references: string[]) =>
              references.map(path => `RP/${path}.png`),
            requestWorldBlocks: async () => ({
              library: {
                blocks: {},
                textures: { lamp: 'textures/blocks/lamp' },
                diagnostics: [],
                blockModels: { 'demo:lamp': { components: blockComponents(options.block!) } },
                geometries: { 'geometry.test': JSON.parse(geometrySource) }
              },
              files: { blocks: {}, terrain: {}, geometries: {} }
            })
          }
        : {}),
      ...options.context
    },
    animationPath,
    initialTool: null,
    animateLaunchId: 0,
    footerHints: null
  } satisfies ReturnType<ModelPaneModel['props']>
  const [readonly, setReadonly] = createSignal(false)
  const model: ModelPaneModel = {
    kind: 'model-edit',
    props: () => ({ ...props, readonly: readonly() }),
    callbacks: () => ({ onStateChange: options.onStateChange }),
    commands: {
      isCurrent: () => true,
      resource: () => openResource,
      viewState: () => viewState,
      updateViewState: edit => edit(viewState),
      panelMemory: rememberEditorPanels({
        viewState,
        updateViewState: edit => edit(viewState),
        tab: { kind: 'model-edit', path: geometryPath }
      }),
      connect(value) {
        handle = value
        return () => {
          handle = undefined
        }
      }
    }
  }
  let runtime!: ReturnType<typeof useModelRuntime>,
    setups = 0
  function Probe() {
    if (++setups > 3) throw new Error('Model controller setup restarted')
    const studio = useModelRuntime(model)
    runtime = studio
    return (
      <Loading fallback={<span>Loading</span>}>
        {full ? (
          <ModelStudioView studio={studio} />
        ) : (
          <ModelViewport
            api={studio.api!}
            preview={studio.preview}
            scenario={{ open: () => false, setOpen: vi.fn() }}
          />
        )}
      </Loading>
    )
  }
  const mount = () => {
    const result = render(() => (
      <ViewShown value={options.isShown ?? (() => true)}>
        <Probe />
      </ViewShown>
    ))
    cleanups.push(result.unmount)
    return result
  }
  const result = mount()
  await vi.waitFor(async () => {
    flush()
    await settledTick()
    expect(runtime.api?.loading()).toBe(false)
    if (!options.isViewerBroken) expect(preview.current.value).toBeTruthy()
  })
  return {
    runtime: () => runtime,
    resource,
    disk,
    files,
    live,
    preview,
    result,
    viewState,
    mount,
    extraAnimationPath,
    setReadonly,
    setups: () => setups,
    closeResource: () => {
      openResource = undefined
    },
    handle: () => handle
  }
}
it('keeps the viewer and controller when editing becomes read-only', async () => {
  const f = await fixture(true)
  const runtime = f.runtime()
  const handle = f.handle()
  const viewer = f.preview.current.value
  const canvas = () => f.result.getByLabelText('Model viewport').querySelector('canvas')
  const original = canvas()
  expect(original).toBeTruthy()
  expect(handle).toBeDefined()
  f.setReadonly(true)
  await settledTick()
  expect(runtime.props.readonly).toBe(true)
  expect(f.runtime()).toBe(runtime)
  expect(f.handle()).toBe(handle)
  expect(f.preview.current.value).toBe(viewer)
  expect(canvas()).toBe(original)
  f.setReadonly(false)
  await settledTick()
  expect(canvas()).toBe(original)
  expect(f.preview.current.value).toBe(viewer)
  expect(f.setups()).toBe(1)
})
it('names a missing geometry and opens the model once a vanilla release brings it', async () => {
  const [revision, setRevision] = createSignal(0)
  const missing = [{ kind: 'geometry', name: 'geometry.test' }]
  vi.mocked(resolveGroupedPreviewAssets).mockResolvedValue({ geometries: [], missing } as never)
  cleanups.push(() => vi.mocked(resolveGroupedPreviewAssets).mockResolvedValue(null))
  const f = await fixture(true, { block: {}, context: { revision } })
  const api = f.runtime().api!
  await api.exposed.reload()
  // The fixture's own geometry; a file that names a missing one has none.
  api.setDocument(null)
  flush()
  expect(await f.result.findByText('Missing geometry: geometry.test')).toBeTruthy()

  vi.mocked(resolveGroupedPreviewAssets).mockResolvedValue({
    geometries: [{ geometryId: 'geometry.test', geometryPath, texturePaths: [] }]
  } as never)
  setRevision(1)
  await vi.waitFor(() => {
    flush()
    expect(api.missingAssets()).toEqual([])
    expect(api.missingGeometry()).toBe(false)
  })
})
it('owns one native viewer/controller and preserves canonical geometry gesture undo, redo, and save', async () => {
  const f = await fixture(),
    api = f.runtime().api!
  expect(f.setups()).toBe(1)
  expect(api.currentCube()).toBeTruthy()
  const commit = vi.spyOn(f.resource, 'commit')
  api.beginGesture()
  api.updateCubeVector('origin', 0, '2')
  api.updateCubeVector('origin', 0, '4')
  api.endGesture('Move cube')
  expect(api.currentCube()?.origin[0]).toBe(4)
  expect(commit).toHaveBeenCalledTimes(1)
  await f.resource.flush()
  flush()
  await settledTick()
  expect(f.resource.history.undoSize).toBe(1)
  expect(api.currentCube()?.origin[0]).toBe(4)
  await f.handle()!.undo!()
  flush()
  await settledTick()
  expect(api.currentCube()?.origin[0]).toBe(0)
  await f.handle()!.redo!()
  flush()
  await settledTick()
  expect(api.currentCube()?.origin[0]).toBe(4)
  await f.resource.save()
  expect(f.disk.get(geometryPath)).toContain('4')
  expect(f.resource.dirty.value).toBe(false)
  expect(f.setups()).toBe(1)
  expect(viewers.length).toBe(1)
})
it('stores and reports the view as it is after a command', async () => {
  const onStateChange = vi.fn()
  const f = await fixture(false, { onStateChange })
  const api = f.runtime().api!
  const last = () => onStateChange.mock.lastCall![0]
  const stored = () => f.viewState.modelView as Record<string, any>
  api.setSnap(!api.snap())
  await settledTick()
  expect(last().snap).toBe(api.snap())
  api.updateViewport({ grid: false })
  await settledTick()
  expect(last().viewport.grid).toBe(false)
  expect(stored().viewport.grid).toBe(false)
  api.setCameraView('top')
  await settledTick()
  expect(last().cameraView).toBe('top')
  expect(stored()).toMatchObject({ cameraView: 'top', viewport: { projection: 'orthographic' } })
  api.exposed.capabilities.model.hideSelection()
  await settledTick()
  expect(stored().hiddenBones).toEqual({ root: true })
})
it('keeps the live action selection when saving the timeline view', async () => {
  const f = await fixture()
  const api = f.runtime().api!
  f.viewState.modelView = { selectionKind: 'cube', selectionCount: 2, canPaste: true }
  api.setTimelineView('graph')
  await settledTick()
  expect(f.viewState.modelView).toMatchObject({
    timelineView: 'graph',
    selectionKind: 'cube',
    selectionCount: 2,
    canPaste: true
  })
})
it('keeps what it shows when the model is closed while a conflict is being resolved', async () => {
  const f = await fixture()
  const api = f.runtime().api!
  const shown = api.document()
  const resolving = api.resolveModelSourceConflict(true)
  f.closeResource()
  await resolving
  await settledTick()
  expect(api.document()).toBe(shown)
})
it('marks the model as unsaved until it is saved', async () => {
  const f = await fixture(true)
  const api = f.runtime().api!
  const mark = () => f.result.queryByLabelText('Unsaved changes')
  expect(mark()).toBeNull()
  api.beginGesture()
  api.updateCubeVector('origin', 0, '2')
  api.endGesture('Move cube')
  await vi.waitFor(() => {
    flush()
    expect(mark()).toBeTruthy()
  })
  await f.resource.save()
  flush()
  expect(mark()).toBeNull()
})
it('stands still and leaves the keyboard alone while it waits behind another tab', async () => {
  const [isShown, show] = createSignal(true)
  const f = await fixture(false, { isShown })
  const api = f.runtime().api!
  const viewer = viewers[0]!
  const press = () => {
    const event = new KeyboardEvent('keydown', { key: 'Backspace', cancelable: true })
    window.dispatchEvent(event)
    return event.defaultPrevented
  }
  show(false)
  flush()
  expect(viewer.isShown()).toBe(false)
  expect(press()).toBe(false)
  expect(api.currentCube()).toBeTruthy()
  viewer.requestRendering.mockClear()
  show(true)
  flush()
  expect(viewer.requestRendering).toHaveBeenCalledTimes(1)
  expect(press()).toBe(true)
})
it('takes keys from its own editor group, and without a focus if that group is the focused one', async () => {
  const f = await fixture(true)
  const group = f.result.container
  group.dataset.salpEditorGroup = 'left'
  const other = document.body.appendChild(document.createElement('div'))
  cleanups.push(() => other.remove())
  const isTaken = (target: Element) => {
    const event = new KeyboardEvent('keydown', {
      key: 'Backspace',
      bubbles: true,
      cancelable: true
    })
    target.dispatchEvent(event)
    return event.defaultPrevented
  }
  expect(isTaken(other)).toBe(false)
  expect(isTaken(document.body)).toBe(false)
  expect(isTaken(group)).toBe(true)
  group.dataset.focused = ''
  expect(isTaken(other)).toBe(false)
  expect(isTaken(document.body)).toBe(true)
})
it('reads no time from a hidden viewer, and goes on when it shows again', async () => {
  const [isShown, show] = createSignal(true)
  const f = await fixture(false, { isShown })
  const api = f.runtime().api!
  await openTimeline(api)
  await api.exposed.capabilities.model.toggleAnimatePlayback()
  await settledTick()
  const read = vi.spyOn(
    viewers[0] as unknown as { getAnimationState(): unknown },
    'getAnimationState'
  )
  await vi.waitFor(() => expect(read).toHaveBeenCalled())
  show(false)
  flush()
  read.mockClear()
  await new Promise(resolve => setTimeout(resolve, 250))
  expect(read).not.toHaveBeenCalled()
  show(true)
  flush()
  await vi.waitFor(() => expect(read).toHaveBeenCalled())
})
it('reads the running entity along with drawn frames, and never while the model stands still', async () => {
  const f = await fixture(),
    { exposed } = f.runtime().preview
  await new Promise(resolve => setTimeout(resolve, 200))
  const scope = createOwnerScope(null)
  cleanups.push(scope.dispose)
  const seen: Array<Record<string, string>> = []
  scope.run(() =>
    observeEffect(exposed.controllerStates, states => {
      seen.push(states)
    })
  )
  flush()
  const timer = vi.spyOn(globalThis, 'setInterval')
  viewers[0]!.states = { move: 'walking' }
  await new Promise(resolve => setTimeout(resolve, 200))
  expect(seen).toEqual([{}])
  for (let frame = 0; frame < 5; frame++) viewers[0]!.onRender()
  await vi.waitFor(() => expect(seen).toEqual([{}, { move: 'walking' }]))
  expect(timer).not.toHaveBeenCalled()
})
it('edits animation keys through shared history and preserves the resource across renderer remount', async () => {
  const f = await fixture(),
    api = f.runtime().api!
  await openTimeline(api)
  api.animationTimeline.onAnimateSelectPose({ bone: 'root', time: 0, channel: 'rotation' })
  api.animationTimeline.updateSelectedKeyframeSimpleAxis('rotation', 1, '35')
  await f.resource.flush()
  flush()
  await settledTick()
  expect(f.resource.history.undoSize).toBe(1)
  expect(f.resource.value.value?.animationDirty).toBe(true)
  await f.handle()!.undo!()
  flush()
  await settledTick()
  expect(f.resource.value.value?.animationSourceSnapshot).not.toContain('35')
  await f.handle()!.redo!()
  flush()
  await settledTick()
  expect(f.resource.value.value?.animationSourceSnapshot).toContain('35')
  const history = f.resource.history.undoSize
  f.result.unmount()
  expect(viewers[0]?.dispose).toHaveBeenCalledTimes(1)
  f.mount()
  await vi.waitFor(() => {
    flush()
    expect(f.runtime().api?.loading()).toBe(false)
    expect(f.preview.current.value).toBeTruthy()
  })
  expect(f.setups()).toBe(2)
  expect(viewers).toHaveLength(2)
  expect(f.resource.history.undoSize).toBe(history)
  expect(f.runtime().api?.animationClips.animationDocument).toBeTruthy()
})
it('mounts all native panels and edits a cube through the public shared inspector control', async () => {
  const f = await fixture(true)
  f.runtime().api!.modelPanelLayout.setOpen('inspector', true)
  flush()
  const input = f.result.getByRole('spinbutton', { name: 'Origin X' })
  fireEvent.focus(input)
  // Studio fields accept arithmetic and commit once on Enter.
  fireEvent.input(input, { target: { value: '3*2' } })
  fireEvent.keyDown(input, { key: 'Enter' })
  await f.resource.flush()
  flush()
  await settledTick()
  expect(f.resource.value.value?.geometry?.geometries[0]?.bones[0]?.cubes[0]?.origin[0]).toBe(6)
  expect(f.resource.history.undoSize).toBe(1)
  expect(f.result.getByRole('tree', { name: 'Model outliner' })).toBeTruthy()
  expect(f.setups()).toBe(1)
})

it('adds and removes the requested timeline event through canonical history before selection publication', async () => {
  const f = await fixture(),
    api = f.runtime().api!
  await openTimeline(api)
  api.animationTimeline.onAnimateAddEvent({ track: 'sound_effects', time: 0.75 })
  await f.resource.flush()
  flush()
  await settledTick()
  const events = () =>
    animationEvents(f.resource.snapshot().value!.animation!.animations['animation.test']!)
  expect(events()).toEqual([{ track: 'sound_effects', time: 0.75, value: { effect: '' } }])
  api.animationTimeline.onAnimateAddEvent({ track: 'timeline', time: 0.25 })
  await f.resource.flush()
  flush()
  await settledTick()
  expect(events()).toEqual([
    { track: 'timeline', time: 0.25, value: '' },
    { track: 'sound_effects', time: 0.75, value: { effect: '' } }
  ])
  // The other event remains selected when removing this marker by its menu.
  api.animationTimeline.onAnimateRemoveEvent({ track: 'sound_effects', time: 0.75 })
  await f.resource.flush()
  flush()
  await settledTick()
  expect(events()).toEqual([{ track: 'timeline', time: 0.25, value: '' }])
  expect(f.resource.history.undoSize).toBe(3)
  await f.handle()!.undo!()
  flush()
  await settledTick()
  expect(events()).toHaveLength(2)
  await f.handle()!.redo!()
  flush()
  await settledTick()
  expect(events()).toEqual([{ track: 'timeline', time: 0.25, value: '' }])
})

it('offers Model snap increments and shows preserved geometry warnings in the viewport', async () => {
  const f = await fixture(true),
    api = f.runtime().api!
  // Choosing a tool morphs the rail into that tool's options, including snapping.
  fireEvent.click(f.result.getByRole('button', { name: 'Move' }))
  flush()
  await settledTick()
  const increments = f.result.getByRole('button', { name: 'Snap increments' })
  increments.focus()
  fireEvent.keyDown(increments, { key: 'ArrowDown' })
  fireEvent.keyUp(increments, { key: 'ArrowDown' })
  flush()
  await vi.waitFor(() =>
    expect(screen.getByRole('menuitemcheckbox', { name: 'Move / scale: 1/2 px' })).toBeTruthy()
  )
  const halfPixel = screen.getByRole('menuitemcheckbox', { name: 'Move / scale: 1/2 px' })
  halfPixel.focus()
  fireEvent.keyDown(halfPixel, { key: ' ' })
  fireEvent.keyUp(halfPixel, { key: ' ' })
  await settledTick()
  flush()
  expect(api.viewport().snapStep).toBe(0.5)
  fireEvent.keyDown(screen.getByRole('menu'), { key: 'Escape' })
  flush()
  await settledTick()
  const current = api.document()!
  api.setDocument({
    ...current,
    diagnostics: ['Preserved unsupported fixture value'],
    geometries: current.geometries.map(geometry => ({
      ...geometry,
      bones: geometry.bones.map(bone => ({ ...bone, extras: { ...bone.extras, poly_mesh: {} } }))
    }))
  })
  flush()
  expect(f.result.getByText(/Legacy poly\/texture meshes are preserved/)).toBeTruthy()
  expect(f.result.getByText('Preserved unsupported fixture value')).toBeTruthy()
})

it('keeps the texture file of a block face when its cube is edited after a look', async () => {
  const f = await fixture(true, { block: { '*': { texture: 'lamp' }, glow: { texture: 'lamp' } } }),
    api = f.runtime().api!,
    exposed = f.runtime().preview.exposed
  await vi.waitFor(() => {
    flush()
    expect(exposed.terrainTextures()).toEqual({ lamp: 'textures/blocks/lamp' })
  })
  nameFaces(api, 'glow')
  api.setStudioFocus('look')
  flush()
  await settledTick()
  flush()
  // The material names the reference `textures/blocks/lamp`, which no file has.
  expect(api.texturePath()).toBe('RP/textures/blocks/lamp.png')
  expect(api.texturePaths()).toContain('RP/textures/blocks/lamp.png')
})

it('fits the texture into the UV map as soon as the map shows', async () => {
  for (const name of ['clientWidth', 'clientHeight'] as const)
    vi.spyOn(HTMLElement.prototype, name, 'get').mockReturnValue(162)
  const api = (await fixture(true, { block: { '*': { texture: 'lamp' } } })).runtime().api!
  api.setTexturePaths(['RP/textures/blocks/lamp.png'])
  api.setStudioFocus('look')
  flush()
  // 160 pixels for 16 texels.
  expect(api.uvPxPerTexel()).toBe(10)
})

it('warns about block materials only when the open block lacks them', async () => {
  const f = await fixture(true, { block: { '*': { texture: 'lamp' }, glow: { texture: 'lamp' } } }),
    api = f.runtime().api!
  await vi.waitFor(() => {
    flush()
    expect(f.runtime().preview.exposed.drawnMaterialInstances()).toEqual(['default', 'glow'])
  })
  nameFaces(api, 'glow')
  expect(f.result.queryByText(/Faces that use it|Material instances are/)).toBeNull()
  nameFaces(api, '*')
  expect(f.result.queryByText(/has no material named/)).toBeNull()
  nameFaces(api, 'shade')
  expect(f.result.getByText(/This block look has no material named “shade”/)).toBeTruthy()
})

it('keeps the options of a material open while they are changed', async () => {
  const f = await fixture(true, { block: { '*': { texture: 'lamp' } } })
  await vi.waitFor(() => {
    flush()
    fireEvent.click(f.result.getByRole('option', { name: 'Placed' }))
  })
  flush()
  fireEvent.click(await f.result.findByRole('button', { name: 'More options for material *' }))
  flush()
  fireEvent.click(f.result.getByRole('switch', { name: 'Ambient occlusion of material *' }))
  await vi.waitFor(() => {
    flush()
    expect(
      (f.runtime().preview.exposed.blockDocument() as ReturnType<typeof JSON.parse>)[
        'minecraft:block'
      ].components['minecraft:material_instances']['*'].ambient_occlusion
    ).toBe(false)
  })
  await settledTick()
  flush()
  expect(f.result.getByRole('switch', { name: 'Face dimming of material *' })).toBeTruthy()
})

it('points to the block when a geometry on its own names block materials', async () => {
  const f = await fixture(true)
  nameFaces(f.runtime().api!, 'glow')
  expect(f.result.getByText(/Faces use the block material “glow”/)).toBeTruthy()
})

it('edits event track and value through the native inspector commands', async () => {
  const f = await fixture(true),
    api = f.runtime().api!
  api.modelPanelLayout.setOpen('inspector', true)
  await openTimeline(api)
  api.animationTimeline.onAnimateAddEvent({ track: 'sound_effects', time: 0.75 })
  await f.resource.flush()
  flush()
  await settledTick()
  const track = screen.getByRole('combobox', { name: 'Track' })
  expect(track.textContent).toBe('sound_effects')
  fireEvent.keyDown(track, { key: 'ArrowDown' })
  await vi.waitFor(() =>
    expect(screen.getByRole('option', { name: 'particle_effects' })).toBeTruthy()
  )
  fireEvent.click(screen.getByRole('option', { name: 'particle_effects' }))
  flush()
  fireEvent.input(screen.getByRole('textbox', { name: 'Value (JSON or bare string)' }), {
    target: { value: '{"effect":"smoke"}' }
  })
  flush()
  expect(api.animationTimeline.eventDraftTrack).toBe('particle_effects')
  expect(api.animationTimeline.eventDraftValue).toBe('{"effect":"smoke"}')
  fireEvent.click(screen.getByRole('button', { name: 'Add / update event' }))
  await f.resource.flush()
  flush()
  expect(
    animationEvents(f.resource.snapshot().value!.animation!.animations['animation.test']!)
  ).toEqual([{ track: 'particle_effects', time: 0.75, value: { effect: 'smoke' } }])
})

it("picks an effect keyframe's effect from the entity's names and its locator from the geometry", async () => {
  const f = await fixture(true, { projectReads: true, entity: 'demo:test' }),
    api = f.runtime().api!
  await vi.waitFor(() => {
    flush()
    expect(f.runtime().preview.exposed.entityOwnerPath()).toBe(entityPath)
  })
  await openTimeline(api)
  api.animationTimeline.onAnimateAddEvent({ track: 'particle_effects', time: 0.5 })
  await f.resource.flush()
  flush()
  await settledTick()
  const effect = await screen.findByRole('combobox', { name: 'effect' })
  fireEvent.input(effect, { target: { value: 'sm' } })
  flush()
  fireEvent.click(await screen.findByRole('option', { name: 'smoke' }))
  flush()
  expect(JSON.parse(api.animationTimeline.eventDraftValue)).toMatchObject({ effect: 'smoke' })
  const locator = screen.getByRole('combobox', { name: 'locator' })
  fireEvent.input(locator, { target: { value: 'mo' } })
  flush()
  fireEvent.click(await screen.findByRole('option', { name: 'mouth' }))
  flush()
  expect(JSON.parse(api.animationTimeline.eventDraftValue)).toMatchObject({
    effect: 'smoke',
    locator: 'mouth'
  })
  // A name typed without Enter is saved by the form's own button.
  fireEvent.input(effect, { target: { value: 'demo:typed' } })
  flush()
  fireEvent.focusOut(effect, { relatedTarget: document.body })
  flush()
  fireEvent.click(screen.getByRole('button', { name: 'Add / update event' }))
  await f.resource.flush()
  flush()
  expect(
    animationEvents(f.resource.snapshot().value!.animation!.animations['animation.test']!)
  ).toContainEqual({
    track: 'particle_effects',
    time: 0.5,
    value: expect.objectContaining({ effect: 'demo:typed', locator: 'mouth' })
  })
})

it('closes the canonical clip options dialog after saving or cancelling', async () => {
  const f = await fixture(true),
    api = f.runtime().api!
  await openTimeline(api)
  api.animationClips.openClipOptions('animation.test')
  await vi.waitFor(() =>
    expect(screen.getByRole('dialog', { name: 'Animation clip options' })).toBeTruthy()
  )
  fireEvent.input(screen.getByRole('textbox', { name: 'Identifier' }), {
    target: { value: 'animation.renamed' }
  })
  flush()
  fireEvent.click(screen.getByRole('button', { name: 'Save clip options' }))
  await f.resource.flush()
  flush()
  await vi.waitFor(() =>
    expect(screen.queryByRole('dialog', { name: 'Animation clip options' })).toBeNull()
  )
  expect(f.resource.snapshot().value!.animation!.animations['animation.renamed']).toBeTruthy()
  api.animationClips.openClipOptions('animation.renamed')
  flush()
  await vi.waitFor(() =>
    expect(screen.getByRole('dialog', { name: 'Animation clip options' })).toBeTruthy()
  )
  fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
  flush()
  await vi.waitFor(() =>
    expect(screen.queryByRole('dialog', { name: 'Animation clip options' })).toBeNull()
  )
  expect(f.resource.history.undoSize).toBe(1)
})

it('edits relative_to JSON for a simple keyframe without converting its format', async () => {
  const f = await fixture(true),
    api = f.runtime().api!
  api.modelPanelLayout.setOpen('inspector', true)
  await openTimeline(api)
  api.animationTimeline.onAnimateSelectPose({ bone: 'root', time: 0, channel: 'rotation' })
  flush()
  await settledTick()
  const relativeTo = screen.getByRole('textbox', { name: 'Relative to (JSON)' })
  fireEvent.input(relativeTo, { target: { value: '{' } })
  flush()
  expect(f.resource.history.undoSize).toBe(0)
  fireEvent.input(relativeTo, { target: { value: '{"rotation":"entity"}' } })
  fireEvent.blur(relativeTo)
  await f.resource.flush()
  flush()
  expect(
    f.resource.snapshot().value!.animation!.animations['animation.test']!.bones.root?.extras
      ?.relative_to
  ).toEqual({ rotation: 'entity' })
  expect(api.animationTimeline.selectedKeyframeFormat).toBe('simple')
})

it('keeps both animation files clean through canonical source admission, file selection and playback', async () => {
  const dirtyTransitions: string[][] = []
  const f = await fixture(true, { projectReads: true, dirtyTransitions }),
    api = f.runtime().api!
  await settledTick()
  const before = new Map(f.disk)
  api.exposed.capabilities.model.setTool('animate')
  await vi.waitFor(() => {
    flush()
    expect(api.animationClips.animationIds).toContain('animation.test')
  })
  const selected = api.animationClips.selectAnimationFile(f.extraAnimationPath)
  await selected
  await f.resource.flush()
  await settledTick()
  await vi.waitFor(() => {
    flush()
    expect(api.animationClips.activeAnimationPath).toBe(f.extraAnimationPath)
    expect(api.animationClips.animationIds).toContain('animation.extra')
    expect(f.resource.snapshot().value?.animationPath).toBe(f.extraAnimationPath)
  })
  await api.animationPlayback.toggleClipPlaying('animation.extra')
  await settledTick()
  expect(api.animationPlayback.animatePlaying).toBe(true)
  await vi.waitFor(() => expect(api.animationTimeline.currentTime).toBeGreaterThan(0))
  api.animationPlayback.stopAnimationClip('animation.extra')
  await settledTick()
  await api.animationClips.selectAnimationFile(animationPath)
  await f.resource.flush()
  await settledTick()
  expect(api.animationClips.activeAnimationPath).toBe(animationPath)
  expect(api.animationClips.animationIds).toContain('animation.test')
  expect(f.resource.history.undoSize).toBe(0)
  expect(dirtyTransitions.flat()).toEqual([])
  expect(f.disk).toEqual(before)
})

it.each([
  [
    'the open animation file',
    'demo:test',
    'RP/animations/test.animation.json',
    'animation.test.idle_2'
  ],
  [
    'a new animation file',
    'demo:other',
    'RP/animations/other.animation.json',
    'animation.other.idle'
  ]
])(
  'adds an animation to %s and shows its clip in the timeline',
  async (_, identifier, path, id) => {
    const f = await fixture(true, { projectReads: true, entity: identifier }),
      api = f.runtime().api!,
      exposed = f.runtime().preview.exposed
    await vi.waitFor(() => {
      flush()
      expect(exposed.entityOwnerPath()).toBe(entityPath)
    })
    api.exposed.capabilities.model.setTool('animate')
    await vi.waitFor(() => {
      flush()
      expect(api.animationClips.animationIds).toContain('animation.test')
    })
    const notices: (string | null)[] = []
    const parts = createPartActions({
      api,
      preview: f.runtime().preview,
      selection: { tell: message => void notices.push(message) } as PartsSelection
    })
    const animationBefore = f.disk.get(animationPath)
    // Another file of the project already declares the open file's first choice.
    vi.spyOn(exposed, 'identifiersOf').mockResolvedValue(
      path === animationPath ? ['animation.test.idle'] : []
    )
    await parts.addPart('animation')
    await vi.waitFor(() => {
      flush()
      expect(api.animationClips.activeAnimationPath).toBe(path)
      expect(api.animationClips.animationIds).toContain(id)
      expect(api.animationClips.selectedAnimation).toBe(id)
    })
    // The entity names the clip by its short name.
    await vi.waitFor(() =>
      expect(
        JSON.parse(f.live(entityPath)!)['minecraft:client_entity'].description.animations
      ).toMatchObject({ [id.split('.').pop()!]: id })
    )
    // Only Save writes the entity.
    expect(f.disk.get(entityPath)).not.toContain(id)
    await f.files.save()
    expect(f.disk.get(entityPath)).toContain(id)
    if (path === animationPath) {
      // The open file gains the clip in the timeline, unsaved; nothing wrote it behind its back.
      expect(f.disk.get(animationPath)).toBe(animationBefore)
      expect(f.resource.snapshot().value?.animationDirty).toBe(true)
      // It loops, like one written into a new file.
      expect(api.animationClips.animationDocument?.animations[id]?.loop).toBe(true)
    } else expect(JSON.parse(f.disk.get(path)!).animations[id]).toBeTruthy()
    expect(notices.filter(Boolean)).toEqual([])
  }
)

it('adds a clip named after the entity to another open file', async () => {
  const f = await fixture(true, { projectReads: true, entity: 'demo:other' }),
    api = f.runtime().api!,
    exposed = f.runtime().preview.exposed
  await vi.waitFor(() => {
    flush()
    expect(exposed.entityOwnerPath()).toBe(entityPath)
  })
  api.exposed.capabilities.model.setTool('animate')
  await vi.waitFor(() => {
    flush()
    expect(api.animationClips.animationIds).toContain('animation.test')
  })
  const parts = createPartActions({
    api,
    preview: f.runtime().preview,
    selection: { tell: vi.fn() } as unknown as PartsSelection
  })
  expect(parts.clipItems().map(item => item.label)).toEqual(['Clip in test.animation.json'])
  vi.spyOn(exposed, 'identifiersOf').mockResolvedValue(['animation.other.idle'])
  await parts.addClip()
  flush()
  expect(api.animationClips.activeAnimationPath).toBe(animationPath)
  expect(api.animationClips.selectedAnimation).toBe('animation.other.idle_2')
  expect(
    JSON.parse(f.live(entityPath)!)['minecraft:client_entity'].description.animations
  ).toMatchObject({ idle_2: 'animation.other.idle_2' })
})

it.each(['collapse', 'unmount'] as const)(
  'renders the all-keys timeline and keeps a bone drag cancelled by %s out of source history',
  async action => {
    const f = await fixture(true),
      api = f.runtime().api!
    await openTimeline(api)
    const overview = f.result.container.querySelector('[data-track-id="overview"]')!
    expect(overview.querySelectorAll('button')).toHaveLength(2)
    const before = f.resource.snapshot().value!.animationSourceSnapshot
    const key = f.result.getByRole('button', { name: 'root · rotation · 0s — drag to retime' })
    const ruler = f.result.getByRole('slider', { name: 'Animation playhead' })
    vi.spyOn(ruler, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 400, 24))
    const pointer = (type: string, x: number) => {
      const event = new Event(type, { bubbles: true, cancelable: true })
      Object.assign(event, { button: 0, pointerId: 1, clientX: x, clientY: 0 })
      fireEvent(key, event)
      flush()
    }
    pointer('pointerdown', 0)
    pointer('pointermove', 200)
    if (action === 'collapse') fireEvent.click(f.result.getByRole('button', { name: /Bones/ }))
    else f.result.unmount()
    flush()
    pointer('pointerup', 200)
    await f.resource.flush()
    expect(f.resource.history.undoSize).toBe(0)
    expect(f.resource.snapshot().value!.animationSourceSnapshot).toBe(before)
    expect(f.resource.snapshot().value!.animationDirty).toBe(false)
  }
)

it('closes and brings back the dock with the inspector while on a clip or controller', async () => {
  const f = await fixture(true),
    layout = f.runtime().api!.modelPanelLayout,
    writeFocus = f.runtime().api!.setStudioFocus
  // Inspector starts closed; open it so collapsing can hide the dock with it.
  layout.setOpen('inspector', true)
  writeFocus('motion')
  flush()
  expect(layout.state.open.dock).toBe(true)
  layout.setCollapsed('inspector', true)
  flush()
  expect(layout.state.open.dock).toBe(false)
  layout.setOpen('inspector', true)
  flush()
  expect(layout.state.open.dock).toBe(true)
  // Off a clip, the dock has nothing to show and stays as it is.
  writeFocus('model')
  flush()
  layout.setOpen('inspector', false)
  layout.setOpen('inspector', true)
  flush()
  expect(layout.state.open.dock).toBe(false)
})

it.each([false, true])('shows the keys of a clip again unless closed: %s', async isClosed => {
  const f = await fixture(true)
  const { modelPanelLayout, setStudioFocus } = f.runtime().api!
  modelPanelLayout.setOpen('inspector', true)
  setStudioFocus('motion')
  flush()
  if (isClosed) modelPanelLayout.setCollapsed('inspector', true)
  flush()
  f.result.unmount()
  f.mount()
  await vi.waitFor(async () => {
    flush()
    await settledTick()
    expect(f.runtime().api?.loading()).toBe(false)
  })
  expect(f.runtime().api!.studioFocus()).toBe('motion')
  expect(f.runtime().api!.modelPanelLayout.state.open.dock).toBe(!isClosed)
})

it('discovers project tints when the model biome picker opens', async () => {
  const f = await fixture()
  f.disk.set(
    'RP/biomes_client.json',
    JSON.stringify({ biomes: { demo: { water_surface_color: '#123456' } } })
  )
  f.runtime().api!.setTexturePath('RP/textures/blocks/water_still.png')
  flush()
  const picker = await screen.findByRole('combobox', { name: 'Biome' })
  expect(
    f
      .runtime()
      .preview.visibleBiomeTints()
      .some(tint => tint.biomeId === 'demo')
  ).toBe(false)
  fireEvent.keyDown(picker, { key: 'ArrowDown' })
  flush()
  await vi.waitFor(() => {
    flush()
    expect(
      f
        .runtime()
        .preview.visibleBiomeTints()
        .find(tint => tint.biomeId === 'demo')
    ).toMatchObject({ colorHex: '#123456' })
  })
})

it('looks from the same place when its tab opens in another pane', async () => {
  const f = await fixture()
  expect(viewers.at(-1)!.viewport).toBe('framed')
  viewers.at(-1)!.viewport = 'orbited'
  f.result.unmount()
  const opened = viewers.length
  f.mount()
  await vi.waitFor(async () => {
    flush()
    await settledTick()
    expect(viewers.length).toBeGreaterThan(opened)
    expect(viewers.at(-1)!.viewport).toBe('orbited')
  })
})

const gone = () => Promise.reject(new Error('gone'))
it.each([
  ['an entity that cannot be read', { readText: gone, readBytes: gone }],
  ['an index that cannot answer', { requestFeatureVisual: gone, requestModelAssets: gone }],
  [
    'a project that is still indexed',
    { indexReady: () => false, requestFeatureVisual: () => new Promise(() => {}) }
  ]
])('opens with %s', async (_what, context) => {
  const f = await fixture(true, { entity: 'demo:test', context })
  await opens(() => f.result.queryByRole('status', { name: 'Loading Model Studio' }))
})

it('opens when the viewport cannot start', async () => {
  const load = vi.mocked(loadModelViewer)
  const working = load.getMockImplementation()!
  cleanups.push(() => load.mockImplementation(working))
  load.mockRejectedValue(new Error('no graphics card'))
  const f = await fixture(true, { entity: 'demo:test', isViewerBroken: true })
  await opens(() => f.result.queryByRole('status', { name: 'Loading Model Studio' }))
})

it('renames the requested outliner bone while another bone is selected', async () => {
  const f = await fixture()
  const api = f.runtime().api!
  const actions = api.outlinerModel().actions
  actions.addBone(false)
  await api.exposed.flush()
  await settledTick()
  const history = f.resource.history.undoSize
  const channels = () =>
    Object.keys(f.resource.snapshot().value!.animation!.animations['animation.test']!.bones)
  const other = api.currentBone()!.name
  expect(other).not.toBe('root')
  actions.rename({ kind: 'bone', bone: 'root' }, 'body')
  await api.exposed.flush()
  await settledTick()
  expect(api.bones().map(bone => bone.name)).toEqual(['body', other])
  expect(channels()).toEqual(['body'])
  expect(f.resource.history.undoSize).toBe(history + 1)
  expect(api.currentBone()?.name).toBe('body')
  await api.exposed.undo()
  await settledTick()
  expect(api.bones().map(bone => bone.name)).toEqual(['root', other])
  expect(channels()).toEqual(['root'])
  await api.exposed.redo()
  await settledTick()
  expect(api.currentBone()?.name).toBe('body')
  expect(channels()).toEqual(['body'])
})

it('renames the requested outliner locator while its bone is selected', async () => {
  const f = await fixture()
  const api = f.runtime().api!
  const actions = api.outlinerModel().actions
  const name = 'mouth'
  actions.setSelection([], { kind: 'bone', bone: 'root' })
  await settledTick()
  expect(api.selectedLocatorName()).toBeNull()
  actions.rename({ kind: 'locator', bone: 'root', name }, 'hand')
  await api.exposed.flush()
  await settledTick()
  expect(Object.keys(api.currentBone()!.locators!)).toEqual(['hand'])
  expect(api.selectedLocatorName()).toBe('hand')
})
