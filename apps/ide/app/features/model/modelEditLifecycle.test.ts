import { WorkspaceMove } from '@salplabs/ide-core/workspace'
import { savesWith } from '../../../test/savedFiles'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import {
  createMemo as createDerived,
  createStore as createShallowMutable,
  createSignal as createCell,
  createSignal as createShallowCell
} from '@solidjs/signals'
import { createLifetime as createOwnerScope } from '~/shared/owner'
import { whenSettled as settledTick } from '~/shared/settled'
import type { Text } from '@salplabs/pegea/document'
import type { DraftSource } from '@salplabs/ide-runtime/protocol'
import {
  boneToValue,
  cloneAnimationDocument,
  parseAnimationDocument,
  parseAnimationValue,
  parseGeometryDocument,
  type AnimationDocument,
  type GeometryDocument
} from '@salplabs/editor-model'
import { animationEditorDataPath } from '~/workbench/editor/studioFiles'
import { EditorResourceRegistry } from '~/workbench/resources/editorResourceStore'
import {
  createDocumentResource,
  type DocumentResource
} from '~/workbench/resources/editorResources'
import { acquireModelResource, type ModelResource } from './modelEditorResource'
import type { ModelEditSessionProps } from './runtime/session/types'
import { useModelEditSession } from './runtime/session/useModelEditSession'
import { useModelAnimationBinding } from './runtime/animation/useModelAnimationBinding'
import { resolveGroupedPreviewAssets, resolvePreviewAssetsFromCache } from './previewAssets'
import type { ModelAnimationBindingOptions } from './modelAnimationBindingTypes'
import type { ModelPreviewContext } from '~/workbench/preview/previewContext'

vi.mock('@salplabs/editor-model', { spy: true })
vi.mock('~/files/bedrockFileTypes', () => ({
  resolveBedrockFileType: async () => 'geometry',
  bedrockFileType: (path: string) => (path.includes('/entity/') ? 'clientEntity' : 'geometry')
}))
vi.mock('./previewAssets', () => ({
  resolvePreviewAssetsFromCache: vi.fn(),
  resolveGroupedPreviewAssets: vi.fn()
}))

const geometryPath = 'RP/models/test.geo.json'
const animationPath = 'RP/animations/test.animation.json'
const geometryJson = {
  format_version: '1.12.0',
  'minecraft:geometry': [
    {
      description: { identifier: 'geometry.test', texture_width: 16, texture_height: 16 },
      bones: [{ name: 'root', cubes: [{ origin: [0, 0, 0], size: [1, 1, 1], uv: [0, 0] }] }]
    }
  ]
}
const authored = `\n// retain authored comments and spacing\n${JSON.stringify(geometryJson, null, 4)}\n`
const animationSource = '{"format_version":"1.8.0","animations":{"animation.test":{"bones":{}}}}'
const selection = { geometry: 0, bone: 'root', cube: 0, locator: null, face: 'north' as const }
const scopes: ReturnType<typeof createOwnerScope>[] = []

beforeEach(() => vi.mocked(resolvePreviewAssetsFromCache).mockReset().mockResolvedValue(null))
afterEach(() => {
  for (const scope of scopes.splice(0)) scope.dispose()
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

async function setup(
  options: {
    overlay?: (path: string, source: string, dirty: boolean) => Promise<void>
    /** Read files in place, as the app does. Otherwise tests get each text as one string. */
    inPlace?: boolean
    save?: (source: string) => Promise<void>
    animationSource?: string
    texts?: Record<string, string>
    readonly?: () => boolean
  } = {}
) {
  const store = new EditorResourceRegistry()
  const texts: Record<string, string> = {
    [geometryPath]: authored,
    [animationPath]: options.animationSource ?? animationSource,
    ...options.texts
  }
  const overlay = vi.fn(options.overlay ?? (async () => {}))
  const publish = (path: string, source: DraftSource, dirty: boolean) =>
    options.inPlace ? undefined : overlay(path, source.toString(), dirty)
  const acquireDocument = (path: string) =>
    store.acquire(`document:${path}`, () =>
      createDocumentResource({
        identity: `document:${path}`,
        file: store.file(path),
        initialSource: texts[path] ?? '',
        readonly: options.readonly,
        onOverlay: ({ source, dirty }) => publish(path, source, dirty),
        save: savesWith(text => options.save?.(text))
      })
    )
  const handle = acquireModelResource(geometryPath, null, store, acquireDocument, publish)
  await handle.resource.load(
    {
      geometry: parseGeometryDocument(geometryJson)!,
      geometrySourceSnapshot: authored,
      geometryPath,
      animation: null,
      animationSourceSnapshot: null,
      animationPath: null,
      animationDirty: false,
      locks: {},
      selection
    },
    { publish: false }
  )
  const [modelResource, setModelResource] = createShallowCell<ModelResource | undefined>(
    handle.resource
  )
  const [props, setProps] = createShallowMutable<ModelEditSessionProps>({
    path: geometryPath,
    context: {
      readText: async path => texts[path],
      parseJsonc: async source => JSON.parse(source.replace(/^\s*\/\/.*$/gm, ''))
    } as ModelPreviewContext
  })
  const [document, setDocument] = createShallowCell<GeometryDocument | null>(null)
  const [animationDocument, setAnimationDocument] = createShallowCell<AnimationDocument | null>(
    null
  )
  const [activeAnimationPath, setActiveAnimationPath] = createCell<string | null>(null)
  const [selectedAnimation, setSelectedAnimation] = createCell<string | null>(null)
  const [animateStatus, setAnimateStatus] = createCell<string | null>(null)
  const [connectedAnimationPaths, setConnectedAnimationPaths] = createCell<string[]>([])
  const [loading, setLoading] = createCell(false)
  const [sidePanel, setSidePanel] = createCell<'none' | 'texture' | 'animate'>('none')
  const [lockedElements, setLockedElements] = createCell<Record<string, boolean>>({})
  const applyPreviewChange = vi.fn()
  const emitError = vi.fn()
  const persistViewState = vi.fn()
  const scope = createOwnerScope()
  scopes.push(scope)
  let binding: ReturnType<typeof useModelAnimationBinding> | undefined
  const [activeGeometryPath, setActiveGeometryPath] = createCell<string | null>(geometryPath)
  const [texturePath, setTexturePath] = createCell<string | null>(null)
  const [texturePaths, setTexturePaths] = createCell<string[]>([])
  const session = scope.run(() =>
    useModelEditSession({
      props,
      document,
      setDocument,
      loading,
      setLoading,
      modelResource,
      animationDocument,
      setAnimationDocument,
      activeAnimationPath,
      setActiveAnimationPath,
      selectedAnimation,
      setSelectedAnimation,
      setAnimateStatus,
      connectedAnimationPaths,
      setConnectedAnimationPaths,
      sidePanel,
      activeGeometryPath,
      setActiveGeometryPath,
      texturePath,
      setTexturePath,
      texturePaths,
      setTexturePaths,
      lockedElements,
      setLockedElements,
      captureSelection: () => selection,
      restoreSelection: selection => selection.geometry,
      clearOutlinerVisibility: vi.fn(),
      stopAnimateTransport: vi.fn(),
      syncPreviewGeometry: vi.fn(),
      reloadPreview: vi.fn(),
      reloadViewerAnimations: vi.fn(async () => {}),
      emitState: vi.fn(),
      emitError,
      maybeApplyInitialAnimateMode: vi.fn(),
      preloadAnimationData: vi.fn(async () => {}),
      applyPreviewChange,
      persistViewState,
      invalidateAnimationRequests: () => binding?.invalidateRequests(),
      getAnimatePlaying: () => false,
      getActiveGeometryIdentifier: () => document()?.geometries[0]?.description.identifier
    })
  )!
  const activeGeometry = createDerived(() => document()?.geometries[0] ?? null)
  const createBinding = (
    preview: ReturnType<ModelAnimationBindingOptions['getPreviewPanel']> = null
  ) => {
    const [tool, writeTool] =
      createCell<import('./runtime/modelViewSettings').ModelEditTool>('select')
    const [selectedBoneName, setSelectedBoneName] = createCell<string | null>('root')
    binding = scope.run(() =>
      useModelAnimationBinding({
        props,
        document,
        modelResource,
        loading,
        sidePanel,
        openMotion: () => setSidePanel('animate'),
        connectedAnimationPaths,
        setConnectedAnimationPaths,
        animationDocument,
        setAnimationDocument,
        activeAnimationPath,
        setActiveAnimationPath,
        selectedAnimation,
        setSelectedAnimation,
        animateStatus,
        setAnimateStatus,
        initialTime: 0,
        tool,
        writeTool,
        bones: createDerived(() => activeGeometry()?.bones ?? []),
        activeGeometry,
        selectedBoneName,
        currentElementLocked: () => false,
        selectBoneByName: vi.fn(),
        persistModelEditLayout: vi.fn(),
        emitState: vi.fn(),
        getPreviewPanel: () => preview,
        isElementLocked: () => false,
        selectKeyBone: setSelectedBoneName,
        selectPosedBone: setSelectedBoneName,
        selectedBoneNameNow: selectedBoneName,
        applyAnimationEdit: session.applyAnimationEdit,
        bindAnimationSource: session.bindAnimationSource,
        readAnimationSource: session.readAnimationSource,
        undo: session.undo,
        redo: session.redo
      })
    )!
    return binding
  }
  const setSize = (value: number) =>
    session.mutate(() => {
      document()!.geometries[0]!.bones[0]!.cubes[0]!.size[0] = value
    })
  const size = () => document()!.geometries[0]!.bones[0]!.cubes[0]!.size[0]
  return {
    store,
    session,
    modelResource,
    resource: handle.resource,
    lockedElements,
    setLockedElements,
    document,
    setDocument,
    props,
    setProps,
    overlay,
    setSize,
    size,
    animationDocument,
    setAnimationDocument,
    connectedAnimationPaths,
    setConnectedAnimationPaths,
    createBinding,
    acquireDocument,
    setModelResource,
    applyPreviewChange,
    emitError,
    persistViewState,
    scope
  }
}

it('leaves authored JSONC untouched through mount, flush and ordinary teardown', async () => {
  const h = await setup()
  await h.session.flush()
  h.session.dispose()
  await h.resource.flush()
  expect(h.resource.value.value?.geometrySourceSnapshot).toBe(authored)
  expect(h.resource.history.undoSize).toBe(0)
  expect(h.overlay).not.toHaveBeenCalled()
})

it('captures pending locks for undo and redo without adding a view-only history step', async () => {
  const h = await setup()
  h.session.mutateMetadata(() => h.setLockedElements({ root: true }), 'Toggle lock')
  h.setSize(2)
  await h.session.flush()
  expect(h.resource.snapshot().value?.locks).toEqual({ root: true })
  expect(h.resource.history.undoSize).toBe(1)
  await h.session.undo()
  expect(h.lockedElements()).toEqual({ root: true })
  expect(h.size()).toBe(1)
  await h.session.redo()
  expect(h.lockedElements()).toEqual({ root: true })
  expect(h.size()).toBe(2)
})

it('undoes nothing in a model that was replaced while its last edit was being written', async () => {
  const h = await setup()
  h.setSize(2)
  await h.session.flush()
  const undone = h.session.undo()
  h.setModelResource(undefined)
  await undone
  expect(h.resource.history.undoSize).toBe(1)
  expect(h.size()).toBe(2)
})

it('coalesces live gesture publication into one canonical history transition', async () => {
  vi.useFakeTimers()
  const h = await setup()
  h.session.beginGesture('Resize UV')
  h.setSize(2)
  h.setSize(3)
  h.session.publish(true)
  expect(h.session.hasPendingEdits()).toBe(true)
  expect(h.resource.history.undoSize).toBe(0)
  await vi.advanceTimersByTimeAsync(700)
  expect(h.overlay).toHaveBeenCalledWith(
    geometryPath,
    authored.replace(/("size": \[\s*)1/, (_, prefix) => prefix + h.size()),
    true
  )
  expect(h.resource.history.undoSize).toBe(0)
  h.session.endGesture()
  await h.session.flush()
  expect(h.resource.history.undoSize).toBe(1)
  expect(h.resource.history.peek('undo')?.label).toBe('Resize UV')
  expect(h.session.hasPendingEdits()).toBe(false)
  expect(h.applyPreviewChange).toHaveBeenCalledTimes(2)
  await h.session.undo()
  expect(h.size()).toBe(1)
  expect(h.resource.value.value?.geometrySourceSnapshot).toBe(authored)
  await h.session.redo()
  expect(h.size()).toBe(3)
})

it('accepts a held gesture before save and starts a new segment for subsequent pointer moves', async () => {
  const saved: number[] = []
  const h = await setup({
    save: async source => {
      saved.push(
        parseGeometryDocument(JSON.parse(source.replace(/^\s*\/\/.*$/gm, '')))!.geometries[0]!
          .bones[0]!.cubes[0]!.size[0]!
      )
    }
  })
  h.session.beginGesture('Move UV')
  h.setSize(2)
  await h.session.flush()
  await h.resource.save()
  expect(saved).toEqual([2])
  expect(h.resource.dirty.value).toBe(false)
  h.session.endGesture('Move UV')
  expect(h.resource.dirty.value).toBe(false)
  h.session.beginGesture('Move UV')
  h.setSize(3)
  h.session.endGesture()
  await h.session.flush()
  expect(h.resource.history.undoSize).toBe(2)
  await h.session.undo()
  expect(h.size()).toBe(2)
  expect(h.resource.dirty.value).toBe(false)
})

it('restores the exact clean source when a live-published gesture returns to its starting value', async () => {
  vi.useFakeTimers()
  const h = await setup()
  h.session.beginGesture('Resize UV')
  h.setSize(2)
  h.session.publish(true)
  await vi.advanceTimersByTimeAsync(700)
  h.setSize(1)
  h.session.endGesture()
  await h.session.flush()
  expect(h.resource.history.undoSize).toBe(0)
  expect(h.resource.sourceDocument(geometryPath)?.source.value).toBe(authored)
  expect(h.resource.sourceDocument(geometryPath)?.dirty.value).toBe(false)
  expect(h.resource.dirty.value).toBe(false)
})

it('keeps inspector scrubs coalesced after a save accepts their current segment', async () => {
  const h = await setup({ save: async () => {} })
  h.session.beginGesture('Resize cube')
  h.setSize(2)
  await h.session.flush()
  await h.resource.save()
  h.setSize(3)
  h.setSize(4)
  expect(h.resource.history.undoSize).toBe(1)
  expect(h.session.hasPendingEdits()).toBe(true)
  h.session.endGesture('Resize cube')
  await h.session.flush()
  expect(h.resource.history.undoSize).toBe(2)
  await h.session.undo()
  expect(h.size()).toBe(2)
  expect(h.resource.dirty.value).toBe(false)
})

it('awaits source publication before allowing the save boundary to finish', async () => {
  let finish!: () => void
  const publication = new Promise<void>(resolve => {
    finish = resolve
  })
  const h = await setup({ overlay: async () => publication })
  h.setSize(2)
  expect(h.session.hasPendingEdits()).toBe(true)
  let flushed = false
  const flushing = h.session.flush().then(() => {
    flushed = true
  })
  await settledTick()
  expect(flushed).toBe(false)
  finish()
  await flushing
  expect(flushed).toBe(true)
})

it('keeps the latest local geometry and combined history while an older publication is blocked', async () => {
  let finish!: () => void
  const publication = new Promise<void>(resolve => {
    finish = resolve
  })
  const h = await setup({ overlay: async () => publication })
  h.setSize(2)
  h.setSize(3)
  const animation = await parseAnimationDocument(animationSource)
  const binding = h.session.bindAnimationSource(animation, animationPath, animationSource)
  expect(h.size()).toBe(3)
  finish()
  await binding
  await h.session.flush()
  expect(h.size()).toBe(3)
  expect(h.resource.value.value?.geometrySourceSnapshot).toBe(
    authored.replace(/("size": \[\s*)1/, (_, prefix) => prefix + h.size())
  )
  expect(h.resource.history.undoSize).toBe(2)
  await h.session.undo()
  expect(h.size()).toBe(2)
})

it('keeps an unsaved edit while another geometry of the entity is shown', async () => {
  const otherPath = 'RP/models/other.geo.json'
  const other = structuredClone(geometryJson)
  other['minecraft:geometry'].unshift(structuredClone(other['minecraft:geometry'][0]!))
  other['minecraft:geometry'][1]!.description.identifier = 'geometry.other'
  vi.mocked(resolveGroupedPreviewAssets).mockResolvedValue({
    geometries: [
      { geometryId: 'geometry.test', geometryPath, texturePaths: [] },
      { geometryId: 'geometry.other', geometryPath: otherPath, texturePaths: [] }
    ]
  } as never)
  // The project reads a file as the editors have it, saved or not.
  const live = new Map([
    [geometryPath, authored],
    [otherPath, JSON.stringify(other)]
  ])
  const h = await setup({
    texts: Object.fromEntries(live),
    overlay: async (path, text) => void live.set(path, text)
  })
  h.setProps(draft => {
    draft.path = 'RP/entity/test.json'
    draft.context = { ...draft.context!, readText: async path => live.get(path)! }
  })
  await settledTick()
  await h.session.loadDocument()
  const source = h.acquireDocument(geometryPath)
  h.session.beginGesture('Resize cube')
  h.setSize(2)
  await h.session.switchSeedGeometry('geometry.other')
  await settledTick()
  expect(h.resource.snapshot().value?.selection).toMatchObject({
    geometry: 1,
    bone: null,
    cube: null
  })
  expect(h.document()?.geometries[1]?.description.identifier).toBe('geometry.other')
  expect(h.size()).toBe(1)
  expect(source.resource.dirty.value).toBe(true)
  expect(source.resource.snapshot().source).toBe(authored.replace(/("size": \[\s*)1/, '$12'))
  await h.session.switchSeedGeometry('geometry.test')
  await settledTick()
  expect(h.size()).toBe(2)
  source.release()
})

it('keeps an animation edit made while the file of the animation is opened again', async () => {
  const h = await setup()
  const open = async () =>
    h.session.bindAnimationSource(
      await parseAnimationDocument(animationSource),
      animationPath,
      animationSource
    )
  await open()
  await settledTick()
  const edited = cloneAnimationDocument(h.animationDocument()!)
  edited.animations['animation.test']!.loop = true
  const again = open()
  await Promise.resolve()
  h.session.applyAnimationEdit(edited)
  await again
  await h.session.flush()
  await settledTick()
  expect(h.animationDocument()?.animations['animation.test']?.loop).toBe(true)
  expect(h.resource.snapshot().value?.animation?.animations['animation.test']?.loop).toBe(true)
})

it('keeps geometry and animation edits on one chronological resource history', async () => {
  const h = await setup()
  const animation = await parseAnimationDocument(animationSource)
  await h.session.bindAnimationSource(animation, animationPath, animationSource)
  expect(h.resource.value.value?.geometrySourceSnapshot).toBe(authored)
  h.setSize(2)
  const next = cloneAnimationDocument(animation)
  next.animations['animation.test']!.loop = true
  h.session.applyAnimationEdit(next)
  await h.session.flush()
  expect(h.resource.history.undoSize).toBe(2)
  await h.session.undo()
  expect(h.size()).toBe(2)
  expect(h.animationDocument()?.animations['animation.test']?.loop).not.toBe(true)
  await h.session.undo()
  expect(h.size()).toBe(1)
  expect(h.resource.value.value?.geometrySourceSnapshot).toBe(authored)
})

it('binds the unsaved canonical animation source instead of rereading stale storage', async () => {
  const h = await setup()
  const source = h.acquireDocument(animationPath)
  const edited = animationSource.replace('"bones":{}', '"loop":true,"bones":{}')
  await source.resource.commit(edited, { allowInvalid: true })
  h.setConnectedAnimationPaths([animationPath])
  const binding = h.createBinding()
  await binding.preload([animationPath])
  await h.session.flush()
  expect(h.animationDocument()?.animations['animation.test']?.loop).toBe(true)
  expect(h.resource.value.value?.animationSourceSnapshot).toBe(edited)
  expect(h.resource.value.value?.geometrySourceSnapshot).toBe(authored)
  source.release()
})

it('does not resurrect discarded gesture state during close or delayed teardown', async () => {
  vi.useFakeTimers()
  const h = await setup()
  const initial = h.resource.value.value!
  h.session.beginGesture()
  h.setSize(8)
  h.session.publish(true)
  h.session.beforeClose()
  await h.resource.load(initial)
  h.session.dispose()
  await vi.advanceTimersByTimeAsync(1000)
  await h.resource.flush()
  expect(h.resource.value.value?.geometrySourceSnapshot).toBe(authored)
  expect(h.resource.history.undoSize).toBe(0)
  expect(h.overlay.mock.calls.some(([, source]) => source.includes('8,'))).toBe(false)
  h.setSize(10)
  expect(h.size()).toBe(1)
})

it('accepts an ordinary pane teardown gesture into the retained resource', async () => {
  const h = await setup()
  h.session.beginGesture('Move model')
  h.setSize(4)
  h.session.dispose()
  await h.resource.flush()
  expect(h.resource.history.undoSize).toBe(1)
  expect(h.resource.value.value?.geometry!.geometries[0]!.bones[0]!.cubes[0]!.size[0]).toBe(4)
})

it('surfaces publication failure at the save boundary without losing the accepted history', async () => {
  const h = await setup({
    overlay: async () => {
      throw new Error('publication failed')
    }
  })
  h.setSize(2)
  await expect(h.session.flush()).rejects.toThrow('publication failed')
  expect(h.resource.history.undoSize).toBe(1)
  expect(h.resource.dirty.value).toBe(true)
  expect(h.size()).toBe(2)
  expect(h.resource.sourceDocument(geometryPath)?.snapshot().source).toBe(
    authored.replace(/("size": \[\s*)1/, (_, prefix) => prefix + h.size())
  )
})

it('recovers from a rejected edit once the newer queued edit publishes successfully', async () => {
  let rejectFirst!: (cause: Error) => void
  const first = new Promise<void>((_resolve, reject) => {
    rejectFirst = reject
  })
  let publications = 0
  const h = await setup({
    overlay: async () => {
      if (++publications === 1) await first
    }
  })
  h.setSize(2)
  h.setSize(3)
  const flushing = h.session.flush()
  const recovered = expect(flushing).resolves.toBeUndefined()
  rejectFirst(new Error('first edit failed'))
  await recovered
  expect(h.resource.error.value).toBeNull()
  expect(h.resource.value.value?.geometrySourceSnapshot).toBe(
    authored.replace(/("size": \[\s*)1/, (_, prefix) => prefix + h.size())
  )
  await expect(h.session.flush()).resolves.toBeUndefined()
})

it('recovers when a rejected live preview is followed by a successful return to baseline', async () => {
  vi.useFakeTimers()
  let publications = 0
  const h = await setup({
    overlay: async () => {
      if (++publications === 1) throw new Error('preview failed')
    }
  })
  h.session.beginGesture('Resize UV')
  h.setSize(2)
  h.session.publish(true)
  await vi.advanceTimersByTimeAsync(700)
  expect(h.resource.error.value).toBe('preview failed')
  h.setSize(1)
  h.session.endGesture()
  await expect(h.session.flush()).resolves.toBeUndefined()
  expect(h.resource.error.value).toBeNull()
  expect(h.resource.dirty.value).toBe(false)
  expect(h.resource.history.undoSize).toBe(0)
  expect(h.resource.sourceDocument(geometryPath)?.source.value).toBe(authored)
})

it('retains a newer publication failure after an older edit succeeds', async () => {
  let finishFirst!: () => void
  const first = new Promise<void>(resolve => {
    finishFirst = resolve
  })
  let publications = 0
  const h = await setup({
    overlay: async () => {
      if (++publications === 1) await first
      else throw new Error('latest edit failed')
    }
  })
  h.setSize(2)
  h.setSize(3)
  const failed = expect(h.session.flush()).rejects.toThrow('latest edit failed')
  finishFirst()
  await failed
  expect(h.resource.error.value).toBe('latest edit failed')
  await expect(h.session.flush()).rejects.toThrow('latest edit failed')
})

it('does not treat a metadata-only commit as acknowledgement of failed source publication', async () => {
  const h = await setup({
    overlay: async () => {
      throw new Error('source publication failed')
    }
  })
  h.setSize(2)
  await expect(h.session.flush()).rejects.toThrow('source publication failed')
  h.session.mutateMetadata(() => {}, 'Refresh selection')
  await expect(h.session.flush()).rejects.toThrow('source publication failed')
  expect(h.overlay).toHaveBeenCalledTimes(1)
  expect(h.resource.error.value).toBe('source publication failed')
})

it('ignores late publication outcomes from a revoked same-resource source owner', async () => {
  let rejectFirst!: (cause: Error) => void
  const first = new Promise<void>((_resolve, reject) => {
    rejectFirst = reject
  })
  const h = await setup({ overlay: async () => first })
  h.setSize(2)
  h.setProps(draft => {
    draft.path = 'RP/models/another.geo.json'
  })
  await settledTick()
  const failed = expect(h.resource.flush()).rejects.toThrow('old owner failed')
  rejectFirst(new Error('old owner failed'))
  await failed
  await expect(h.session.flush()).resolves.toBeUndefined()
  expect(h.emitError).not.toHaveBeenCalled()
})

it('drops late animation-path candidates when the pane source owner changes', async () => {
  const h = await setup()
  h.setProps(draft => {
    draft.path = 'RP/entity/old.json'
  })
  await settledTick()
  const binding = h.createBinding()
  let finish!: (assets: never) => void
  vi.mocked(resolvePreviewAssetsFromCache).mockImplementationOnce(
    () =>
      new Promise(resolve => {
        finish = resolve
      })
  )
  const preload = binding.preload()
  h.setProps(draft => {
    draft.path = 'RP/entity/new.json'
  })
  await settledTick()
  h.setConnectedAnimationPaths(['new.animation.json'])
  finish({ animationPaths: ['old.animation.json'] } as never)
  await preload
  expect(h.connectedAnimationPaths()).toEqual(['new.animation.json'])
  expect(h.animationDocument()).toBeNull()
})

it('shares timeline commands and playback state while only persistent edits enter history', async () => {
  vi.stubGlobal('requestAnimationFrame', () => 1)
  vi.stubGlobal('cancelAnimationFrame', () => {})
  const source =
    '{"animations":{"animation.test":{"animation_length":1,"bones":{"root":{"position":{"0":[0,0,0],"1":[1,0,0]}}}}}}'
  const h = await setup({ animationSource: source })
  await h.session.bindAnimationSource(await parseAnimationDocument(source), animationPath, source)
  const binding = h.createBinding()
  binding.clips.onAnimateClipChange('animation.test')
  await settledTick()
  binding.timeline.onAnimateFocusKeyframe(0)
  binding.timeline.onAnimateSelectKeyframeChannel('position')
  await settledTick()
  expect(binding.timeline.selectedKeyframeFormat).toBe('simple')
  binding.timeline.updateSelectedKeyframeSimpleAxis(
    binding.timeline.selectedKeyframeChannel,
    0,
    '7'
  )
  await h.session.flush()
  expect(binding.timeline.selectedKeyframeSideDetail?.components).toEqual([7, 0, 0])
  expect(h.resource.history.undoSize).toBe(1)

  binding.playback.setAnimatePlaybackSpeed(2)
  binding.playback.setOnionEnabled(true)
  binding.playback.setOnionOpacity(0.3)
  binding.timeline.onAnimateSeek(0.5)
  await settledTick()
  expect(binding.timeline.currentTime).toBe(0.5)
  expect(binding.playback.timelinePlayhead).toBe(0.5)
  expect(h.resource.history.undoSize).toBe(1)
  await binding.undo()
  expect(binding.timeline.selectedKeyframeSideDetail?.components).toEqual([0, 0, 0])
  expect(h.resource.dirty.value).toBe(false)
})

function animationPickerViewer() {
  let ids: string[] = []
  const viewer = {
    loadAnimations: vi.fn((clips: Record<string, unknown>) => {
      ids = Object.keys(clips)
    }),
    listAnimationIds: () => ids,
    stopAnimation: vi.fn(() => true),
    selectAnimation: vi.fn(() => true),
    seekAnimation: vi.fn(() => true),
    playAnimation: vi.fn(() => true)
  }
  return { viewer, panel: { getViewer: () => viewer, isReady: () => true } }
}
const secondAnimationPath = 'RP/animations/second.animation.json'
const thirdAnimationPath = 'RP/animations/third.animation.json'
const clipSource = (...ids: string[]) =>
  JSON.stringify({
    format_version: '1.8.0',
    animations: Object.fromEntries(ids.map(id => [id, { animation_length: 2, bones: {} }]))
  })
async function pickerFixture(firstSource = animationSource) {
  const h = await setup({
    animationSource: firstSource,
    texts: {
      [secondAnimationPath]: clipSource('animation.second'),
      [thirdAnimationPath]: clipSource('animation.third')
    }
  })
  await h.session.bindAnimationSource(
    await parseAnimationDocument(firstSource),
    animationPath,
    firstSource
  )
  h.setProps(draft => {
    draft.context = {
      ...draft.context!,
      requestLightningFind: async () => [],
      requestLightningFindMultiple: async () => [],
      requestLightningCacheData: async () => ({})
    }
  })
  h.setConnectedAnimationPaths([animationPath, secondAnimationPath, thirdAnimationPath])
  await settledTick()
  const { viewer, panel } = animationPickerViewer()
  const binding = h.createBinding(panel)
  return { ...h, binding, viewer }
}

it('loads the newly selected animation file into the retained Model viewer without editing geometry/history', async () => {
  const h = await pickerFixture()
  try {
    await h.binding.clips.selectAnimationFile(secondAnimationPath)
    await h.session.flush()
    await settledTick()
    expect(h.viewer.loadAnimations).toHaveBeenLastCalledWith(
      expect.objectContaining({ 'animation.second': expect.anything() })
    )
    expect(Object.keys(h.animationDocument()!.animations)).toEqual(['animation.second'])
    expect(h.resource.snapshot().value?.animationPath).toBe(secondAnimationPath)
    expect(h.resource.snapshot().value?.geometrySourceSnapshot).toBe(authored)
    expect(h.resource.history.undoSize).toBe(0)
  } finally {
    h.scope.dispose()
    h.store.clear()
  }
})

it('admits the latest rapid animation-file selection and refuses a retired picker request', async () => {
  const h = await pickerFixture()
  try {
    const second = h.binding.clips.selectAnimationFile(secondAnimationPath)
    const third = h.binding.clips.selectAnimationFile(thirdAnimationPath)
    await Promise.all([second, third])
    await h.session.flush()
    await settledTick()
    expect(h.viewer.loadAnimations).toHaveBeenLastCalledWith(
      expect.objectContaining({ 'animation.third': expect.anything() })
    )
    expect(
      h.viewer.loadAnimations.mock.calls.every(([clips]) => !('animation.second' in clips))
    ).toBe(true)
    expect(h.resource.snapshot().value?.animationPath).toBe(thirdAnimationPath)
    h.viewer.loadAnimations.mockClear()
    const retired = h.binding.clips.selectAnimationFile(secondAnimationPath)
    h.scope.dispose()
    await retired
    expect(h.viewer.loadAnimations).not.toHaveBeenCalled()
    expect(h.resource.snapshot().value?.animationPath).toBe(thirdAnimationPath)
  } finally {
    h.scope.dispose()
    h.store.clear()
  }
})

it('deletes the active clip, chooses a remaining accepted clip and length, and restores the edit through canonical undo', async () => {
  const source = JSON.stringify({
    animations: {
      'animation.first': { animation_length: 2, bones: {} },
      'animation.second': { animation_length: 4, bones: {} }
    }
  })
  const h = await pickerFixture(source)
  try {
    h.binding.clips.onAnimateClipChange('animation.first')
    await settledTick()
    expect(() => h.binding.clips.deleteAnimationClip()).not.toThrow()
    await h.session.flush()
    await settledTick()
    expect(Object.keys(h.animationDocument()!.animations)).toEqual(['animation.second'])
    expect(h.binding.clips.selectedAnimation).toBe('animation.second')
    expect(h.binding.clock.animateLength()).toBe(4)
    expect(h.resource.history.undoSize).toBe(1)
    await h.binding.undo()
    await h.session.flush()
    await settledTick()
    expect(Object.keys(h.animationDocument()!.animations)).toEqual([
      'animation.first',
      'animation.second'
    ])
  } finally {
    h.scope.dispose()
    h.store.clear()
  }
})

it.each(['declined', 'rejected'] as const)(
  'restores the canonical clip document after an unadmitted %s edit without a value publication',
  async outcome => {
    const h = await pickerFixture(clipSource('animation.first'))
    try {
      h.binding.clips.onAnimateClipChange('animation.first')
      await settledTick()
      const commit = vi.spyOn(h.resource, 'commit')
      if (outcome === 'declined') commit.mockResolvedValue(false)
      else commit.mockRejectedValue(new Error('command was not admitted'))
      h.binding.clips.deleteAnimationClip()
      if (outcome === 'rejected')
        await expect(h.session.flush()).rejects.toThrow('command was not admitted')
      else await h.session.flush()
      await settledTick()
      expect(Object.keys(h.animationDocument()!.animations)).toEqual(['animation.first'])
      expect(h.resource.history.undoSize).toBe(0)
    } finally {
      h.scope.dispose()
      h.store.clear()
    }
  }
)

it('restarts a completed clip from the accepted zero playhead before asking the viewer to play', async () => {
  vi.stubGlobal('requestAnimationFrame', () => 1)
  vi.stubGlobal('cancelAnimationFrame', () => {})
  const source = clipSource('animation.first')
  const h = await pickerFixture(source)
  try {
    h.binding.clips.onAnimateClipChange('animation.first')
    h.binding.clock.setAnimateTime(2)
    h.viewer.loadAnimations({ 'animation.first': {} })
    await settledTick()
    h.viewer.seekAnimation.mockClear()
    await h.binding.toggleSelected()
    expect(h.viewer.seekAnimation.mock.calls[0]).toEqual(['animation.first', 0])
    expect(h.viewer.playAnimation).toHaveBeenCalledWith('animation.first', { exclusive: false })
    await settledTick()
    expect(h.binding.clock.animateTime()).toBe(0)
  } finally {
    h.scope.dispose()
    h.store.clear()
  }
})

it.each([true, false])(
  'keeps the first clip when a second play request returns %s',
  async played => {
    const h = await pickerFixture(clipSource('walk', 'look'))
    try {
      h.viewer.loadAnimations({ walk: {}, look: {} })
      h.viewer.playAnimation.mockReturnValueOnce(true).mockReturnValueOnce(played)
      h.binding.playback.toggleClipPlaying('walk')
      h.binding.playback.toggleClipPlaying('look')
      await vi.waitFor(() => expect(h.viewer.playAnimation).toHaveBeenCalledTimes(2))
      await settledTick()
      expect(h.binding.playback.playingAnimationIds).toEqual(played ? ['walk', 'look'] : ['walk'])
    } finally {
      h.binding.transport.stopAnimateTransport()
      h.scope.dispose()
      h.store.clear()
    }
  }
)

it('pauses and resumes the clip whose button was pressed, also if another one is selected', async () => {
  const h = await pickerFixture(clipSource('animation.first', 'animation.second'))
  const { clips, playback, transport } = h.binding
  const pauseAnimation = vi.fn()
  Object.assign(h.viewer, { pauseAnimation })
  try {
    clips.onAnimateClipChange('animation.first')
    transport.includeClip('animation.first')
    transport.includeClip('animation.second')
    await settledTick()

    playback.toggleClipPlaying('animation.second')
    await settledTick()
    expect(pauseAnimation.mock.calls).toEqual([['animation.second']])
    expect(playback.isClipPaused('animation.second')).toBe(true)
    expect(playback.isClipPaused('animation.first')).toBe(false)
    expect(clips.selectedAnimation).toBe('animation.second')

    clips.onAnimateClipChange('animation.first')
    await settledTick()
    h.viewer.playAnimation.mockClear()
    playback.toggleClipPlaying('animation.second')
    await settledTick()
    expect(h.viewer.playAnimation.mock.calls).toEqual([['animation.second', { exclusive: false }]])
    expect(playback.isClipPaused('animation.second')).toBe(false)
  } finally {
    h.scope.dispose()
    h.store.clear()
  }
})

it('writes only the changed coordinate and replays its exact bytes', async () => {
  const source = authored
    .replaceAll('\n', '\r\n')
    .replace(/("size": \[\s*)1,\s*1,/, '$11e0, 1.000,')
  const h = await setup({ texts: { [geometryPath]: source } })
  const geometry = h.resource.sourceDocument(geometryPath)!
  const spans: number[] = []
  const stop = geometry.document.subscribe(({ changes }) =>
    spans.push(...changes.map(c => c.to - c.from))
  )
  h.session.beginGesture()
  h.setSize(2)
  h.setSize(4)
  h.session.endGesture()
  await h.session.flush()
  expect(spans).toEqual([3])
  expect(h.resource.history.undoSize).toBe(1)
  expect(h.resource.history.peek('undo')!.rewrites.size).toBe(0)
  expect(geometry.snapshot().source).toBe(source.replace('1e0', '4'))
  await h.session.undo()
  expect(geometry.snapshot().source).toBe(source)
  await h.session.redo()
  expect(geometry.snapshot().source).toBe(source.replace('1e0', '4'))
  stop()
})

it('retires a gesture when the code editor changes the file', async () => {
  const h = await setup()
  h.session.beginGesture()
  h.setSize(5)
  const geometry = h.resource.sourceDocument(geometryPath)!
  const external = authored.replace(/("size": \[\s*)1/, '$19')
  await geometry.commit(external)
  await h.resource.flush()
  await settledTick()
  h.session.endGesture()
  await h.session.flush()
  expect(h.size()).toBe(9)
  expect(geometry.snapshot().source).toBe(external)
  expect(h.resource.history.undoSize).toBe(1)
})

it.each(['{"minecraft:geometry":[]}', '{ /* gone */ }', '', '{"minecraft:geometry":'])(
  'does not write a model back that its file no longer has: %s',
  async source => {
    const h = await setup()
    const geometry = h.resource.sourceDocument(geometryPath)!
    await geometry.commit(source, { allowInvalid: true })
    await h.resource.flush()
    h.setSize(5)
    await h.session.flush()
    expect(geometry.snapshot().source).toBe(source)
    expect(h.size()).toBe(1)
    expect(h.emitError).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('no model'))
    await geometry.undo()
    await h.resource.flush()
    h.setSize(6)
    await h.session.flush()
    expect(geometry.snapshot().source).toBe(authored.replace(/("size": \[\s*)1/, '$16'))
  }
)

it('still has no model in its file after an animation was connected', async () => {
  const h = await setup()
  const geometry = h.resource.sourceDocument(geometryPath)!
  await geometry.commit('{}', { allowInvalid: true })
  await h.resource.flush()
  const animation = await parseAnimationDocument(animationSource)
  await h.session.bindAnimationSource(animation, 'RP/animations/b.json', animationSource)
  h.setSize(5)
  await h.session.flush()
  expect(geometry.snapshot().source).toBe('{}')
  expect(h.emitError).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('no model'))
  h.store.moveFiles(new WorkspaceMove(geometryPath, 'RP/models/moved.geo.json'))
  h.setSize(6)
  await h.session.flush()
  expect(geometry.snapshot().source).toBe('{}')
})

it('recovers the canonical projection after admission was refused', async () => {
  let locked = true
  const h = await setup({ readonly: () => locked })
  h.setSize(7)
  await h.session.flush()
  await settledTick()
  expect(h.size()).toBe(1)
  expect(h.resource.history.undoSize).toBe(0)
  locked = false
  h.setSize(3)
  await h.session.flush()
  expect(h.size()).toBe(3)
  expect(h.resource.history.undoSize).toBe(1)
})

it('preserves animation JSONC when a key moves or changes', async () => {
  const source =
    '// header\r\n{"animations":{"walk":{"animation_length":2,"bones":{"root":{"rotation":{"0.0":[1,2.0,3],"1":[3,4,5]}}}}}}'
  const h = await setup({ animationSource: source })
  const doc = await parseAnimationDocument(source.split('\n')[1]!)
  await h.session.bindAnimationSource(doc, animationPath, source)
  const { setBoneKeyframeChannelValue, moveKeyframe } = await import('@salplabs/editor-model')
  const walk = setBoneKeyframeChannelValue(doc.animations.walk!, 'root', 0, 'rotation', [6, 2, 3])
  h.session.applyAnimationEdit({ ...doc, animations: { walk } })
  await h.session.flush()
  const child = h.resource.sourceDocument(animationPath)!
  expect(child.snapshot().source).toBe(source.replace('[1,', '[6,'))
  const moved = moveKeyframe(walk, 1, 1.5, ['root'])
  h.session.applyAnimationEdit({ ...doc, animations: { walk: moved } })
  await h.session.flush()
  expect(child.snapshot().source).toBe(source.replace('[1,', '[6,').replace('"1":', '"1.5":'))
  await h.session.undo()
  await h.session.undo()
  expect(child.snapshot().source).toBe(source)
})

/** What an action does with a model and its file. Unlike its time, this is the same on a busy computer. */
async function workOf(file: DocumentResource, action: () => unknown) {
  const slice = vi.spyOn(Object.getPrototypeOf(file.document.text) as Text, 'slice')
  const written = vi.mocked(boneToValue)
  const parsed = [vi.mocked(parseGeometryDocument), vi.mocked(parseAnimationValue)]
  for (const spy of [written, ...parsed]) spy.mockClear()
  await action()
  const work = {
    charactersRead: slice.mock.results.reduce((sum, { value }) => sum + value.length, 0),
    bonesWritten: written.mock.calls.length,
    parsed: parsed.reduce((sum, spy) => sum + spy.mock.calls.length, 0)
  }
  slice.mockRestore()
  return work
}
const noWork = { charactersRead: 0, bonesWritten: 0, parsed: 0 }

it.each([100, 2000])('edits one of %i bones without work for the others', async count => {
  const [geometry] = geometryJson['minecraft:geometry']
  const cubes = Array(4).fill(geometry!.bones[0]!.cubes[0])
  const bones = Array.from({ length: count }, (_, i) => ({ name: 'b' + i, cubes }))
  const data = { ...geometryJson, 'minecraft:geometry': [{ ...geometry, bones }] }
  const source = JSON.stringify(data, null, 2)
  const h = await setup({ texts: { [geometryPath]: source }, inPlace: true })
  await h.resource.load({
    ...h.resource.snapshot().value!,
    geometry: parseGeometryDocument(data),
    geometrySourceSnapshot: source
  })
  await settledTick()
  const file = h.resource.sourceDocument(geometryPath)!
  const others = () => h.resource.snapshot().value!.geometry!.geometries[0]!.bones.slice(1)
  const before = others()
  const expectOneBone = (work: typeof noWork) => {
    // The old size and the brackets around it.
    expect(work.charactersRead).toBeLessThan(20)
    // The bone as it was and as it is now.
    expect(work.bonesWritten).toBeLessThanOrEqual(2)
    expect(work.parsed).toBe(0)
    expect(others().every((bone, i) => bone === before[i])).toBe(true)
  }
  const edit = async () => {
    h.setSize(h.size()! + 1)
    await h.session.flush()
  }
  // The first edit reads the structure of the file.
  await edit()
  expectOneBone(await workOf(file, edit))
  expect(h.resource.history.undoSize).toBe(2)
  expectOneBone(await workOf(file, () => h.session.undo()))
  expect(h.size()).toBe(2)

  // Dragging only touches the file once it ends.
  expect(await workOf(file, () => h.session.beginGesture())).toEqual(noWork)
  expect(await workOf(file, () => h.setSize(5))).toEqual(noWork)
  const release = async () => {
    h.session.endGesture()
    await h.session.flush()
  }
  expectOneBone(await workOf(file, release))
  expect(h.resource.history.undoSize).toBe(2)
  h.session.beginGesture()
  expect(await workOf(file, release)).toEqual(noWork)
  h.store.clear()
})

it('edits one key of a large animation without work for the others', async () => {
  const { setBoneKeyframeChannelValue } = await import('@salplabs/editor-model')
  const rotation = Object.fromEntries(Array.from({ length: 60 }, (_, time) => [time, [1, 2, 3]]))
  const bones = Object.fromEntries(Array.from({ length: 300 }, (_, i) => ['b' + i, { rotation }]))
  const source = JSON.stringify({ animations: { walk: { bones } } }, null, 2)
  const h = await setup({ animationSource: source, inPlace: true })
  await h.session.bindAnimationSource(await parseAnimationDocument(source), animationPath, source)
  const walk = () => h.resource.snapshot().value!.animation!.animations.walk!
  const edit = async (value: number) => {
    const edited = setBoneKeyframeChannelValue(walk(), 'b123', 12, 'rotation', [value, 2, 3])
    h.session.applyAnimationEdit({ ...h.animationDocument()!, animations: { walk: edited } })
    await h.session.flush()
  }
  // The first edit reads the structure of the file.
  await edit(8)
  const before = walk().bones
  const work = await workOf(h.resource.sourceDocument(animationPath)!, () => edit(9))
  expect(h.resource.history.undoSize).toBe(2)
  // The old number and what is around it.
  expect(work.charactersRead).toBeLessThan(20)
  expect(work.parsed).toBe(0)
  const changed = Object.keys(before).filter(name => walk().bones[name] !== before[name])
  expect(changed).toEqual(['b123'])
})

it('stages baked keys and authored curves together without touching neighboring bones', async () => {
  const { setGraphInterpolation, restoreAnimationEditorData, animationDocumentValue } =
    await import('@salplabs/editor-model')
  const source =
    '{"animations":{"walk":{"bones":{"arm":{"position":{"0":[0,0,0],"1":[1,1,1]}},"leg":{"position":{"0":[1,2,3],"1":[4,5,6]}},"opaque": 1.00}}}}'
  const h = await setup({ animationSource: source })
  const doc = await parseAnimationDocument(source)
  await h.session.bindAnimationSource(doc, animationPath, source)
  const file = h.resource.sourceDocument(animationPath)!
  const sidecar = h.resource.sourceDocument(animationEditorDataPath(animationPath))!
  const edits = [
    ['arm', 'bezier'],
    ['leg', 'bezier'],
    ['arm', 'linear']
  ] as const
  for (const [bone, mode] of edits) {
    const walk = setGraphInterpolation(
      h.animationDocument()!.animations.walk!,
      bone,
      'position',
      0,
      mode
    ).clip
    const next = { ...doc, editorDataPresent: true, animations: { walk } }
    h.session.applyAnimationEdit(next)
    await h.session.flush()
    expect(file.snapshot().source).toContain('"opaque": 1.00')
    const native = await parseAnimationDocument(file.snapshot().source)
    const restored = restoreAnimationEditorData(native, sidecar.snapshot().source)
    expect(animationDocumentValue(restored, { bake: false })).toEqual(
      animationDocumentValue(next, { bake: false })
    )
    expect(restored.animations.walk!.bones.leg!.editorBezier).toEqual(walk.bones.leg!.editorBezier)
  }
  expect(h.resource.history.undoSize).toBe(3)
  for (let i = 0; i < 3; i++) await h.session.undo()
  expect(file.snapshot().source).toBe(source)
  expect(sidecar.snapshot().source).toBe('')
})

it.each([['walk'], ['walk', 'look']].map(ids => ({ ids })))(
  'stops polling immediately only when posing removes the last clip from $ids',
  async ({ ids }) => {
    const h = await pickerFixture(clipSource(...ids))
    h.binding.clips.onAnimateClipChange('walk')
    for (const id of ids) h.binding.transport.includeClip(id)
    await settledTick()
    vi.useFakeTimers()
    try {
      h.viewer.stopAnimation.mockClear()
      h.binding.transport.startAnimateTransport()
      const timers = vi.getTimerCount()
      h.binding.applyViewportPose('body', 'move')
      expect(h.viewer.stopAnimation).toHaveBeenCalledExactlyOnceWith('walk')
      expect(vi.getTimerCount()).toBe(timers - (ids.length === 1 ? 1 : 0))
      await settledTick()
      expect(h.binding.playback.playingAnimationIds).toEqual(ids.slice(1))
    } finally {
      h.binding.transport.stopAnimateTransport()
      vi.useRealTimers()
      h.scope.dispose()
      h.store.clear()
    }
  }
)

it('lists clips when the animation source is bound before the panel opens', async () => {
  const h = await pickerFixture(clipSource('walk', 'run'))
  try {
    expect(h.binding.clips.animationIds).toEqual(['walk', 'run'])
    const ids = h.binding.clips.animationIds
    h.binding.replaceClip('walk', { bones: {}, loop: true })
    await settledTick()
    expect(h.binding.clips.animationIds).toBe(ids)
  } finally {
    h.scope.dispose()
    h.store.clear()
  }
})
