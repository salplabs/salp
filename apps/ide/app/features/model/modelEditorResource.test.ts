import { describe, expect, it, vi } from 'vitest'
import {
  acquireModelResource,
  snapshotModelResourceState,
  commitModelResourceTransition,
  createModelResourceState,
  geometrySourceSnapshotForCapture,
  type ModelResourceState
} from './modelEditorResource'
import {
  EditorResourceRegistry,
  type EditorResourceHandle
} from '~/workbench/resources/editorResourceStore'
import {
  createDocumentResource,
  type DocumentResource
} from '~/workbench/resources/editorResources'
import type { GeometryDocument } from '@salplabs/editor-model'

function state(
  geometrySourceSnapshot: string,
  animationSourceSnapshot: string
): ModelResourceState {
  return {
    geometry: null,
    geometrySourceSnapshot,
    geometryPath: 'RP/models/cow.geo.json',
    animation: null,
    animationSourceSnapshot,
    animationPath: 'RP/animations/cow.animation.json',
    animationDirty: true,
    locks: {},
    selection: {
      geometry: 0,
      bone: null,
      cube: null,
      locator: null,
      face: 'north'
    }
  }
}

function documentFactory(
  store: EditorResourceRegistry,
  initial: Record<string, string> = {},
  overlay?: (path: string, source: string, dirty: boolean) => void
): (path: string) => EditorResourceHandle<DocumentResource<unknown>> {
  return path =>
    store.acquire(`document:text:${path}`, () =>
      createDocumentResource({
        identity: `document:text:${path}`,
        initialSource: initial[path] ?? '',
        parse: async source => source,
        sourcePath: path,
        onOverlay: ({ source, dirty }) => overlay?.(path, source.toString(), dirty),
        revert: async () => initial[path] ?? ''
      })
    ) as EditorResourceHandle<DocumentResource<unknown>>
}

function emptyModelState(authored: string) {
  return createModelResourceState({
    geometry: { formatVersion: '1.21.0', geometries: [], extras: {}, legacy: false },
    geometrySourceSnapshot: authored,
    geometryPath: 'RP/models/cow.geo.json',
    animation: null,
    animationSourceSnapshot: null,
    animationPath: null,
    animationDirty: false,
    locks: {},
    selection: { geometry: 0, bone: null, cube: null, locator: null, face: 'north' }
  })
}

describe('Model Studio resource', () => {
  it('retains the authored geometry source as the initial snapshot', () => {
    const authored = '{\n  // keep this comment\n  "minecraft:geometry": []\n}\n'
    const created = emptyModelState(authored)

    expect(created.geometrySourceSnapshot).toBe(authored)
  })

  it('uses the authored snapshot for non-visual state captures', () => {
    const authored = '{\n  // keep this comment\n  "minecraft:geometry": []\n}\n'
    const normalized = '{\n  "format_version": "1.21.0",\n  "minecraft:geometry": []\n}\n'
    const geometry = { formatVersion: '1.21.0', geometries: [], extras: {}, legacy: false }

    expect(
      geometrySourceSnapshotForCapture(geometry, {
        geometrySourceSnapshot: authored
      })
    ).toBe(authored)
    expect(geometrySourceSnapshotForCapture(geometry, null)).toBe(normalized)
    expect(
      geometrySourceSnapshotForCapture(
        geometry,
        {
          geometrySourceSnapshot: authored
        },
        'explicit'
      )
    ).toBe('explicit')
  })

  it('loads a clean authored model without rewriting its linked source or publishing an overlay', async () => {
    const authored = '{\n  // keep this comment\n  "minecraft:geometry": []\n}\n'
    const overlays: Array<{ path: string; source: string; dirty: boolean }> = []
    const store = new EditorResourceRegistry()
    const factory = documentFactory(store, { 'RP/models/cow.geo.json': authored })
    const geometry = factory('RP/models/cow.geo.json')
    const handle = acquireModelResource(
      'RP/models/cow.geo.json',
      null,
      store,
      factory,
      (path, source, dirty) => {
        overlays.push({ path, source: source.toString(), dirty })
      }
    )
    const initial = emptyModelState(authored)
    handle.resource.bindSources({
      geometryPath: 'RP/models/cow.geo.json',
      animationPath: null,
      parseGeometry: async source => ({ source }) as never,
      parseAnimation: async () => null
    })

    expect(await handle.resource.load(initial, { publish: false })).toBe(true)
    await handle.resource.flush()

    expect(geometry.resource.source.value).toBe(authored)
    expect(geometry.resource.dirty.value).toBe(false)
    expect(handle.resource.dirty.value).toBe(false)
    expect(overlays).toEqual([])
    geometry.release()
    handle.release()
  })

  it('keeps authored geometry formatting clean across metadata-only transitions', async () => {
    const authored = '{\n  // keep this comment\n  "minecraft:geometry": []\n}\n'
    const store = new EditorResourceRegistry()
    const factory = documentFactory(store, { 'RP/models/cow.geo.json': authored })
    const geometry = factory('RP/models/cow.geo.json')
    const handle = acquireModelResource('RP/models/cow.geo.json', null, store, factory)
    const initial = emptyModelState(authored)
    await handle.resource.load(initial, { publish: false })

    await handle.resource.commit(
      {
        ...initial,
        animation: { animations: { 'animation.idle': { bones: {} } } } as never,
        animationSourceSnapshot: '{\n  "animations": { "animation.idle": {} }\n}\n',
        animationPath: 'RP/animations/cow.animation.json',
        // A metadata-only transition must retain the authored geometry source;
        // replacing it with this value would look like an implicit formatting edit.
        geometrySourceSnapshot: authored
      },
      { addHistory: false, label: 'Bind animation source' }
    )

    expect(handle.resource.dirty.value).toBe(false)
    expect(handle.resource.value.value?.geometrySourceSnapshot).toBe(authored)
    expect(geometry.resource.source.value).toBe(authored)
    expect(geometry.resource.dirty.value).toBe(false)

    geometry.release()
    handle.release()
  })

  it('hydrates a clean linked animation without dirtying the model', async () => {
    const store = new EditorResourceRegistry()
    const factory = documentFactory(store, {
      'RP/models/cow.geo.json': 'geometry 1',
      'RP/animations/cow.animation.json': 'animation 1'
    })
    const geometry = factory('RP/models/cow.geo.json')
    const animation = factory('RP/animations/cow.animation.json')
    await geometry.resource.flush()
    await animation.resource.flush()
    const overlays: Array<{ path: string; source: string; dirty: boolean }> = []

    const handle = acquireModelResource(
      'RP/models/cow.geo.json',
      'RP/animations/cow.animation.json',
      store,
      factory,
      (path, source, dirty) => {
        overlays.push({ path, source: source.toString(), dirty })
      }
    )
    await handle.resource.load(
      {
        ...state('geometry 1', 'animation 1'),
        geometry: { source: 'geometry 1' } as never,
        animation: null,
        animationSourceSnapshot: null,
        animationDirty: false
      },
      { publish: false }
    )
    handle.resource.bindSources({
      geometryPath: 'RP/models/cow.geo.json',
      animationPath: 'RP/animations/cow.animation.json',
      parseGeometry: async source => ({ source }) as never,
      parseAnimation: async source => ({ source }) as never
    })

    await handle.resource.flush()

    expect(handle.resource.value.value?.animation).toEqual({ source: 'animation 1' })
    expect(handle.resource.value.value?.animationSourceSnapshot).toBe('animation 1')
    expect(handle.resource.dirty.value).toBe(false)
    expect(animation.resource.dirty.value).toBe(false)
    expect(overlays).toEqual([])

    geometry.release()
    animation.release()
    handle.release()
  })

  it('restores geometry, animation, locks, and selection atomically', async () => {
    const store = new EditorResourceRegistry()
    const handle = acquireModelResource(
      'RP/models/cow.geo.json',
      'RP/animations/cow.animation.json',
      store,
      documentFactory(store),
      undefined
    )
    const before = {
      ...state('geometry 1', 'animation 1'),
      geometry: {
        formatVersion: '1.12.0',
        legacy: false,
        extras: {},
        geometries: [{ description: { identifier: 'geometry.cow' }, bones: [] }]
      } as never,
      animation: { animations: { 'animation.idle': { bones: {} } } } as never,
      animationDirty: false,
      locks: { cow: false },
      selection: { geometry: 0, bone: 'root', cube: 0, locator: null, face: 'north' as const }
    }
    const after = {
      ...before,
      geometrySourceSnapshot: 'geometry 2',
      animationSourceSnapshot: 'animation 2',
      animationDirty: true,
      locks: { cow: true, root: true },
      selection: { geometry: 0, bone: 'leg', cube: 1, locator: 'hand', face: 'up' as const }
    }

    await handle.resource.load(before)
    await handle.resource.commit(after, { label: 'Atomic model edit' })
    expect(handle.resource.value.value).toMatchObject({
      geometrySourceSnapshot: after.geometrySourceSnapshot,
      animationSourceSnapshot: after.animationSourceSnapshot,
      locks: after.locks,
      selection: after.selection
    })
    expect(handle.resource.dirty.value).toBe(true)

    await handle.resource.undo()
    expect(handle.resource.value.value).toMatchObject({
      geometrySourceSnapshot: before.geometrySourceSnapshot,
      animationSourceSnapshot: before.animationSourceSnapshot,
      locks: before.locks,
      selection: before.selection
    })
    expect(handle.resource.dirty.value).toBe(false)
    await handle.resource.redo()
    expect(handle.resource.value.value).toEqual(after)
    expect(handle.resource.dirty.value).toBe(true)
    handle.release()
  })

  it('records the live pre-edit selection instead of a stale resource selection', async () => {
    const store = new EditorResourceRegistry()
    const handle = acquireModelResource(
      'RP/models/cow.geo.json',
      null,
      store,
      documentFactory(store)
    )
    const initial = {
      ...state('geometry 1', ''),
      animationPath: null,
      animationSourceSnapshot: null,
      animationDirty: false,
      selection: { geometry: 0, bone: 'stale', cube: 0, locator: null, face: 'north' as const }
    }
    const before = {
      ...initial,
      selection: { geometry: 0, bone: 'hull', cube: 5, locator: null, face: 'south' as const }
    }
    const after = {
      ...before,
      geometrySourceSnapshot: 'geometry 2',
      selection: { geometry: 0, bone: 'sail', cube: 2, locator: null, face: 'east' as const }
    }

    await handle.resource.load(initial, { publish: false })
    await commitModelResourceTransition(handle.resource, before, after, 'Edit selected cube')

    await handle.resource.undo()
    expect(handle.resource.value.value?.selection).toEqual(before.selection)
    await handle.resource.redo()
    expect(handle.resource.value.value?.selection).toEqual(after.selection)
    handle.release()
  })

  it('keeps open source documents synchronized with composite commits', async () => {
    const store = new EditorResourceRegistry()
    const factory = documentFactory(store, {
      'RP/models/cow.geo.json': 'geometry 1',
      'RP/animations/cow.animation.json': 'animation 1'
    })
    const geometry = factory('RP/models/cow.geo.json')
    const animation = factory('RP/animations/cow.animation.json')
    const publishOverlay = vi.fn()
    const handle = acquireModelResource(
      'RP/models/cow.geo.json',
      'RP/animations/cow.animation.json',
      store,
      factory,
      publishOverlay
    )

    await handle.resource.load(state('geometry 1', 'animation 1'))
    handle.resource.bindSources({
      geometryPath: 'RP/models/cow.geo.json',
      animationPath: 'RP/animations/cow.animation.json',
      parseGeometry: async source => ({ source }) as never,
      parseAnimation: async source => ({ source }) as never
    })
    await handle.resource.commit(state('geometry 2', 'animation 2'))

    await vi.waitFor(() => expect(geometry.resource.source.value).toBe('geometry 2'))
    await vi.waitFor(() => expect(animation.resource.source.value).toBe('animation 2'))
    expect(geometry.resource.dirty.value).toBe(true)
    expect(animation.resource.dirty.value).toBe(true)
    expect(geometry.resource.history.peekUndo()?.transaction).toBe(
      animation.resource.history.peekUndo()?.transaction
    )

    await handle.resource.undo()
    await handle.resource.flush()
    expect(geometry.resource.dirty.value).toBe(false)
    expect(animation.resource.dirty.value).toBe(false)
    expect(geometry.resource.history.canUndo).toBe(false)
    expect(geometry.resource.history.canRedo).toBe(true)

    await handle.resource.redo()
    await handle.resource.flush()
    expect(geometry.resource.source.value).toBe('geometry 2')
    expect(geometry.resource.history.undoSize).toBe(1)
    expect(geometry.resource.history.redoSize).toBe(0)

    geometry.release()
    animation.release()
    handle.release()
  })

  it('moves composite history when linked text undo and redo reach matching states', async () => {
    const store = new EditorResourceRegistry()
    const factory = documentFactory(store, { 'RP/models/cow.geo.json': 'geometry 1' })
    const geometry = factory('RP/models/cow.geo.json')
    const handle = acquireModelResource('RP/models/cow.geo.json', null, store, factory)
    const initial = {
      ...state('geometry 1', 'animation 1'),
      geometry: { source: 'geometry 1' } as never,
      animation: null,
      animationPath: null,
      animationSourceSnapshot: null,
      animationDirty: false
    }
    await handle.resource.load(initial, { publish: false })
    handle.resource.bindSources({
      geometryPath: 'RP/models/cow.geo.json',
      animationPath: null,
      parseGeometry: async source => ({ source }) as never,
      parseAnimation: async () => null
    })

    await geometry.resource.commit('geometry 2')
    await vi.waitFor(() =>
      expect(handle.resource.value.value?.geometrySourceSnapshot).toBe('geometry 2')
    )
    expect(handle.resource.dirty.value).toBe(true)

    await geometry.resource.undo()
    await vi.waitFor(() =>
      expect(handle.resource.value.value?.geometrySourceSnapshot).toBe('geometry 1')
    )
    expect(handle.resource.dirty.value).toBe(false)
    expect(handle.resource.history.canRedo).toBe(true)

    await geometry.resource.redo()
    await vi.waitFor(() =>
      expect(handle.resource.value.value?.geometrySourceSnapshot).toBe('geometry 2')
    )
    expect(handle.resource.dirty.value).toBe(true)
    expect(handle.resource.history.undoSize).toBe(1)

    geometry.release()
    handle.release()
  })

  it('marks linked source documents clean when the composite is reverted', async () => {
    const store = new EditorResourceRegistry()
    const factory = documentFactory(store, {
      'RP/models/cow.geo.json': 'geometry 1',
      'RP/animations/cow.animation.json': 'animation 1'
    })
    const geometry = factory('RP/models/cow.geo.json')
    const animation = factory('RP/animations/cow.animation.json')
    const clean = state('geometry 1', 'animation 1')
    const handle = acquireModelResource(
      'RP/models/cow.geo.json',
      'RP/animations/cow.animation.json',
      store,
      factory,
      undefined
    )

    await handle.resource.load(clean)
    handle.resource.bindSources({
      geometryPath: 'RP/models/cow.geo.json',
      animationPath: 'RP/animations/cow.animation.json',
      parseGeometry: async source => ({ source }) as never,
      parseAnimation: async source => ({ source }) as never
    })
    await geometry.resource.commit('geometry edited')
    await animation.resource.commit('animation edited')
    expect(geometry.resource.dirty.value).toBe(true)
    expect(animation.resource.dirty.value).toBe(true)

    expect(await handle.resource.revert()).toBe(true)
    await handle.resource.flush()
    expect(geometry.resource.source.value).toBe('geometry 1')
    expect(animation.resource.source.value).toBe('animation 1')
    expect(geometry.resource.dirty.value).toBe(false)
    expect(animation.resource.dirty.value).toBe(false)

    geometry.release()
    animation.release()
    handle.release()
  })

  it('does not dirty the model for view-only lock and selection changes', async () => {
    const store = new EditorResourceRegistry()
    const handle = acquireModelResource(
      'RP/models/cow.geo.json',
      null,
      store,
      documentFactory(store)
    )
    const initial = {
      ...state('geometry 1', 'animation 1'),
      animationPath: null,
      animationSourceSnapshot: null,
      animationDirty: false
    }
    await handle.resource.load(initial)
    await handle.resource.commit({
      ...initial,
      locks: { root: true },
      selection: { ...initial.selection, bone: 'root' }
    })

    expect(handle.resource.value.value?.locks).toEqual({ root: true })
    expect(handle.resource.value.value?.selection.bone).toBe('root')
    expect(handle.resource.dirty.value).toBe(false)
    expect(handle.resource.history.undoSize).toBe(0)
    handle.release()
  })

  it('propagates code editor document commits through reactive dependencies', async () => {
    const store = new EditorResourceRegistry()
    const factory = documentFactory(store, { 'RP/models/cow.geo.json': 'geometry 1' })
    const document = factory('RP/models/cow.geo.json')
    const handle = acquireModelResource('RP/models/cow.geo.json', null, store, factory)
    const initial = {
      ...state('geometry 1', 'animation 1'),
      geometry: { source: 'geometry 1' } as never,
      animation: null,
      animationPath: null,
      animationSourceSnapshot: null,
      animationDirty: false
    }
    await handle.resource.load(initial)
    handle.resource.bindSources({
      geometryPath: 'RP/models/cow.geo.json',
      animationPath: null,
      parseGeometry: async source => ({ source }) as never,
      parseAnimation: async () => null
    })

    await document.resource.commit('geometry 2')

    await vi.waitFor(() =>
      expect(handle.resource.value.value?.geometrySourceSnapshot).toBe('geometry 2')
    )
    expect(handle.resource.conflict.value).toBe(false)
    expect(handle.resource.value.value?.geometry).toEqual({ source: 'geometry 2' })

    document.release()
    handle.release()
  })

  it('does not turn local model projection commits into external conflicts', async () => {
    const store = new EditorResourceRegistry()
    const factory = documentFactory(store, { 'RP/models/cow.geo.json': 'geometry 1' })
    const document = factory('RP/models/cow.geo.json')
    const handle = acquireModelResource('RP/models/cow.geo.json', null, store, factory)
    const initial = {
      ...state('geometry 1', 'animation 1'),
      animationPath: null,
      animationSourceSnapshot: null,
      geometry: { source: 'geometry 1' } as never,
      animation: null,
      animationDirty: false
    }
    await handle.resource.load(initial)
    handle.resource.bindSources({
      geometryPath: 'RP/models/cow.geo.json',
      animationPath: null,
      parseGeometry: async source => ({ source }) as never,
      parseAnimation: async () => null
    })

    await handle.resource.commit({
      ...initial,
      geometrySourceSnapshot: 'geometry 2',
      geometry: { source: 'geometry 2' } as never
    })

    await vi.waitFor(() => expect(document.resource.source.value).toBe('geometry 2'))
    expect(handle.resource.conflict.value).toBe(false)
    expect(handle.resource.value.value?.geometrySourceSnapshot).toBe('geometry 2')
    document.release()
    handle.release()
  })

  it('ignores a source projection that finishes after the binding changes', async () => {
    const store = new EditorResourceRegistry()
    const factory = documentFactory(store, {
      'RP/models/old.geo.json': 'old 1',
      'RP/models/new.geo.json': 'new 1'
    })
    const oldDocument = factory('RP/models/old.geo.json')
    const handle = acquireModelResource('RP/models/old.geo.json', null, store, factory)
    await handle.resource.load({
      ...state('old 1', 'animation 1'),
      animation: null,
      animationPath: null,
      animationSourceSnapshot: null,
      geometry: { source: 'old 1' } as never,
      animationDirty: false
    })

    let resolveOldParse: ((value: GeometryDocument | null) => void) | undefined
    handle.resource.bindSources({
      geometryPath: 'RP/models/old.geo.json',
      animationPath: null,
      parseGeometry: async source =>
        await new Promise<GeometryDocument | null>(resolve => {
          resolveOldParse = resolve
          void source
        }),
      parseAnimation: async () => null
    })
    await oldDocument.resource.commit('old 2')
    await vi.waitFor(() => expect(resolveOldParse).toBeTypeOf('function'))

    handle.resource.bindSources({
      geometryPath: 'RP/models/new.geo.json',
      animationPath: null,
      parseGeometry: async source => ({ source }) as never,
      parseAnimation: async () => null
    })
    await vi.waitFor(() =>
      expect(handle.resource.value.value?.geometrySourceSnapshot).toBe('new 1')
    )

    resolveOldParse?.({ source: 'stale old projection' } as never)
    await Promise.resolve()
    await Promise.resolve()
    expect(handle.resource.value.value?.geometrySourceSnapshot).toBe('new 1')

    oldDocument.release()
    handle.release()
  })
})

it('shares immutable documents across resource snapshots', () => {
  const input = {
    ...state('source', ''),
    geometry: {
      formatVersion: '1.12.0',
      geometries: [],
      extras: { nested: { value: 1 } },
      legacy: false
    }
  }
  const snapshot = snapshotModelResourceState(input)
  const shared = snapshotModelResourceState(snapshot)
  expect(shared.geometry).toBe(snapshot.geometry)
  expect(shared.selection).not.toBe(snapshot.selection)
  expect(Object.isFrozen(snapshot.geometry!.extras.nested)).toBe(true)
  input.geometry.extras.nested.value = 2
  expect(snapshot.geometry!.extras.nested).toEqual({ value: 1 })
})

it('stops preview publication between linked paths when its Model owner is disposed', async () => {
  const store = new EditorResourceRegistry()
  let finish!: () => void
  const overlay = vi.fn(
    () =>
      new Promise<void>(resolve => {
        finish = resolve
      })
  )
  const handle = acquireModelResource(
    'RP/models/cow.geo.json',
    null,
    store,
    documentFactory(store),
    overlay
  )
  const publishing = handle.resource.publish(state('geometry', 'animation'))
  expect(overlay).toHaveBeenCalledOnce()
  handle.resource.dispose()
  finish()
  await publishing
  expect(overlay).toHaveBeenCalledOnce()
  expect(handle.resource.value.value).toBeNull()
  store.clear()
})

it.each(['load', 'commit'] as const)(
  'does not restore a disposed Model projection after %s waits for a member',
  async operation => {
    const store = new EditorResourceRegistry()
    const factory = documentFactory(store)
    const handle = acquireModelResource('RP/models/cow.geo.json', null, store, factory)
    const document = factory('RP/models/cow.geo.json')
    await document.resource.flush()
    let finish!: () => void
    vi.spyOn(document.resource, 'flush').mockImplementationOnce(
      () =>
        new Promise<void>(resolve => {
          finish = resolve
        })
    )
    const updating = handle.resource[operation](state('geometry', 'animation'))
    expect(finish).toBeTypeOf('function')
    handle.resource.dispose()
    finish()
    expect(await updating).toBe(false)
    expect(handle.resource.value.value).toBeNull()
    document.release()
    store.clear()
  }
)
