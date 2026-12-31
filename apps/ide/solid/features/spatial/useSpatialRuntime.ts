import {
  createEffect,
  createMemo,
  createSignal,
  createStore,
  deep as storeSnapshot,
  onCleanup,
  onSettled,
  untrack,
  useContext,
  snapshot as commandSnapshot
} from 'solid-js'
import { ViewShown } from '@salpland/ui'
import { type EditorPanelCommands } from '@salpland/ui/editor-panel-model'
import { createEditorPanelLayout } from '../../../app/workbench/panels/createEditorPanelLayout'
import {
  jigsawPanelDescriptors,
  VOXEL_STUDIO_PANEL_DESCRIPTORS
} from '../../../app/features/voxel-studio/studioPanels'
import { createVoxelStudio } from '../../../app/features/voxel-studio/engine/createVoxelStudio'
import { createStructureStudioSource } from '../../../app/features/voxel-studio/adapters/structureStudioSourceModel'
import { createWorldStudioSource } from '../../../app/features/voxel-studio/adapters/worldStudioSourceModel'
import { createVoxelClipboardBinding } from '../../../app/shared/voxelClipboardModel'
import { loadWorldBlockLibrary } from '../../../app/features/shared/worldBlocks'
import { vanillaPacks } from '../../../app/shared/vanillaPacks'
import { previewReleaseRevision } from '../../../app/shared/preview/previewReleaseRevision'
import { jsonEquals } from '@salpland/json-source/jsonEquals'
import type { StructureResource } from '../../../app/features/structure/structureResource'
import type { WorldPreviewResource } from '../../../app/features/world/worldResource'
import type { WorldBlockLibrary, WorldDimension } from '@salpland/ide-runtime/protocol'
import type { EditorPaneHandle } from '../../../app/workbench/editor/editorRegistry'
import { createJigsawRuntime } from './jigsaw/createJigsawRuntime'
import type { SpatialPaneModel } from './contracts'

/** Files a block library or block texture is read from. */
const BLOCK_ASSET =
  /(?:^|\/)(?:textures\/.+\.(?:png|tga|jpe?g)|textures\/terrain_texture\.jsonc?|blocks\.jsonc?|blocks\/.+\.jsonc?|models\/.+\.jsonc?)$/i

export function useSpatialRuntime(model: SpatialPaneModel) {
  // Construction samples initial canonical/layout values. Only the explicit
  // memo/effect graph may subscribe; a component must never recreate this owner
  // in response to its own mount notification or asynchronous catalog completion.
  return untrack(() => createSpatialRuntime(model))
}
function createSpatialRuntime(model: SpatialPaneModel) {
  const [snapshot, setSnapshot] = createSignal(model.getSnapshot(), { equals: false })
  const props = new Proxy({} as ReturnType<typeof model.getSnapshot>, {
    get(_target, key) {
      return Reflect.get(snapshot(), key)
    }
  })
  const kind = untrack(() => props.kind)
  const isJigsaw = kind === 'structure' && !/\.mcstructure$/i.test(untrack(() => props.path))
  // Source admission depends on canonical owner identity, not status/revision
  // packets emitted by that owner's own asynchronous summary read.
  const resource = createMemo(() => snapshot().resource)
  const saved = untrack(() => model.getSnapshot().viewState)
  // Hydrate plain values before allocating reactive presentation state.
  const viewState: Record<string, unknown> = { ...saved }
  const [preferences, setPreferences] = createStore({
    dimension: (saved.dimension as WorldDimension | undefined) ?? 'overworld',
    layer: saved.selectedLayer === 'secondary' ? ('secondary' as const) : ('primary' as const)
  })
  const dimension = createMemo(() => preferences.dimension)
  const layer = createMemo(() => preferences.layer)
  const selectDimension = (value: WorldDimension) =>
    setPreferences(draft => {
      draft.dimension = value
    })
  const selectLayer = (value: 'primary' | 'secondary') =>
    setPreferences(draft => {
      draft.layer = value
    })
  const restored = saved.panelLayout ?? model.commands.panelCache?.load()
  const [defined, setDefined] = createSignal(true)
  const descriptors = createMemo(() =>
    isJigsaw ? jigsawPanelDescriptors(defined()) : VOXEL_STUDIO_PANEL_DESCRIPTORS
  )
  const layout = createEditorPanelLayout(
    descriptors,
    restored as never,
    {
      cache: model.commands.panelCache,
      onChange: panelLayout => model.commands.persist({ panelLayout })
    },
    restored as never
  )
  // Seed the async graph before construction reads it. Initial async memos are
  // loading, not pending: isPending alone cannot supply their first value.
  // A block texture or definition appearing (saved, or as an unsaved buffer)
  // replaces what the library and textures fell back to, so reload both.
  const [assetRevision, setAssetRevision] = createSignal(0)
  createEffect(
    () => props.context?.assetStore,
    store => {
      if (!store) return
      let timer: ReturnType<typeof setTimeout> | undefined
      const stop = store.subscribeAsset(
        [],
        change => {
          if (!BLOCK_ASSET.test(change.path)) return
          clearTimeout(timer)
          timer = setTimeout(() => setAssetRevision(revision => revision + 1), 150)
        },
        { match: path => BLOCK_ASSET.test(path) }
      )
      return () => {
        clearTimeout(timer)
        stop()
      }
    }
  )
  const catalogContext = createMemo(() => props.context)
  type CatalogState = { library: WorldBlockLibrary | null; error: string | null }
  const emptyCatalog: CatalogState = { library: null, error: null }
  const catalog = createMemo<CatalogState>(
    async () => {
      const context = catalogContext()
      assetRevision()
      // Vanilla supplies most block definitions: a release switch or install
      // reloads them, also without a project context.
      previewReleaseRevision()
      // Before the project index is ready, world blocks answer from vanilla
      // alone. Wait for it, so the world draws once with the project's packs
      // instead of vanilla first; an index that cannot answer falls back.
      const index = context && 'indexReady' in context ? context : null
      if (index?.indexReady && !index.indexReady() && !index.indexError?.()) return emptyCatalog
      context?.revision?.()
      try {
        return { library: (await loadWorldBlockLibrary(context)).library, error: null }
      } catch (error) {
        return { ...emptyCatalog, error: error instanceof Error ? error.message : String(error) }
      }
    },
    { loadingValue: emptyCatalog }
  )
  // Index revisions bump on every project edit; keep the library (and the
  // textures and materials built from it) unless its contents changed.
  const library = createMemo(() => catalog().library, { equals: jsonEquals })
  const librarySettled = createMemo(() => catalog() !== emptyCatalog)
  const source =
    kind === 'world'
      ? createWorldStudioSource({
          resource: () => resource() as WorldPreviewResource | undefined,
          dimension,
          renderDistance: () => props.worldRenderDistance,
          farDistance: () => props.worldFarDistance ?? 0,
          readonly: () => !!props.readonly
        })
      : createStructureStudioSource({
          resource: () => resource() as StructureResource | undefined,
          layer,
          editable: () => props.mode === 'edit' && !props.readonly && !isJigsaw
        })
  const clipboard = createVoxelClipboardBinding(model.commands.clipboard)
  const jigsaw = isJigsaw
    ? createJigsawRuntime({
        props,
        resource: () => resource() as StructureResource | undefined,
        viewState,
        layout,
        model
      })
    : null
  if (jigsaw) {
    createEffect(
      () => !jigsaw.editor.undefinedKind(),
      value => {
        setDefined(value)
      }
    )
    createEffect(descriptors, () => untrack(layout.refreshDescriptors), { defer: true })
  }
  const worldViewBlocks = createMemo(
    () => Math.max(props.worldRenderDistance, props.worldFarDistance ?? 0) * 16
  )
  const studio = untrack(() =>
    createVoxelStudio({
      source,
      viewState,
      textureContext: () => props.context,
      library,
      libraryReady: () => null,
      librarySettled,
      // Textures cache by reference (`textures/blocks/stone`); another
      // release answers them with other images even when the library matches.
      assetRevision: () => assetRevision() + previewReleaseRevision(),
      world: kind === 'world',
      ...(kind === 'world' ? { worldViewBlocks } : {}),
      clipboard,
      inspect: jigsaw?.inspect
    })
  )
  jigsaw?.attach(studio)
  createEffect(useContext(ViewShown), isShown => {
    if (!isShown) studio.rest()
  })
  const [iconRevision, setIconRevision] = createSignal(0)
  // Icon promises can resolve to a fallback before the catalog is available.
  // Publish invalidation after clearing so stable rows retry against fresh data. An edit elsewhere in
  // the project reads the catalog again without changing it, and then the icons stay.
  createEffect(
    () => [library(), librarySettled(), assetRevision(), previewReleaseRevision()],
    () => {
      studio.icons.clear()
      setIconRevision(value => value + 1)
    }
  )
  const focus = () => studio.viewport[0]()?.focus({ preventScroll: true })
  /** A jigsaw's own resource only reads its assembly again; `discard` also drops its files' edits. */
  const revert = async (discard = true) => {
    const admitted = resource()
    if (!current() || !admitted) return false
    await studio.flush()
    if (!current() || admitted !== resource()) return false
    if (jigsaw && discard) {
      await jigsaw.editor.flush()
      await props.files?.revert()
      if (!current() || admitted !== resource()) return false
    }
    const result = await admitted.revert()
    if (current() && admitted === resource() && 'reset' in source) await source.reset()
    return result
  }
  const handle: EditorPaneHandle = {
    panels: layout,
    undo: () => (jigsaw ? jigsaw.editor.undo() : studio.undo()),
    redo: () => (jigsaw ? jigsaw.editor.redo() : studio.redo()),
    canUndo: () => (jigsaw ? jigsaw.editor.canUndo() : source.canUndo()),
    canRedo: () => (jigsaw ? jigsaw.editor.canRedo() : source.canRedo()),
    copySelection: () => studio.copySelection(),
    cutSelection: () => studio.cutSelection(),
    pasteClipboard: () => studio.pasteClipboard(),
    canCopySelection: () => !!studio.persisted.selection,
    canCutSelection: () => studio.editable() && !!studio.persisted.selection,
    canPasteClipboard: () => studio.editable() && studio.hasClipboard(),
    selectAll: () => studio.selectAll(),
    focusEditor: focus,
    flush: async () => {
      const admitted = resource()
      await studio.flush()
      await admitted?.flush?.()
      await jigsaw?.editor.flush()
      if (jigsaw) await props.files?.flush()
    },
    hasPendingEdits: () => studio.busy[0]() || !!jigsaw?.editor.busy[0](),
    revert: () => revert(),
    reload: async () => {
      await revert(!jigsaw)
    },
    capabilities: {
      voxel: {
        tool: () => studio.persisted.tool,
        setTool: tool => studio.setTool(tool),
        view: () => studio.view[0](),
        setView: view => studio.setView(view),
        editable: () => studio.editable(),
        grid: () => studio.persisted.grid,
        toggleGrid: () => {
          studio.updatePersisted(draft => {
            draft.grid = !studio.persisted.grid
          })
        },
        frame: () => studio.frameAll(),
        frameSelection: () => studio.frameSelection(),
        openBlocks: () => layout.activate(isJigsaw ? 'parts' : 'blocks'),
        layer: () => layer(),
        selectLayer: value => {
          selectLayer(value)
        },
        focusViewport: focus
      }
    }
  }
  let disposed = false
  const current = () => !disposed && model.commands.isCurrent()
  const guard = <T extends object>(target: T): T =>
    new Proxy(target, {
      get(owner, key) {
        const value = Reflect.get(owner, key)
        return typeof value === 'function'
          ? (...args: unknown[]) =>
              current() ? untrack(() => Reflect.apply(value, owner, args)) : undefined
          : value
      }
    })
  const persistTransientState = () => {
    if (disposed) return
    const state = studio.persistTransientState()
    const prefs = commandSnapshot(preferences)
    model.commands.persist({
      dimension: prefs.dimension,
      selectedLayer: prefs.layer,
      studio: state,
      jigsaw: jigsaw ? commandSnapshot(jigsaw.view) : undefined
    })
  }
  const guardedHandle = {
    ...guard(handle),
    capabilities: { voxel: guard(handle.capabilities!.voxel!) },
    panels: guard(layout),
    persistTransientState,
    beforeClose: persistTransientState
  }
  createEffect(
    () => ({
      dimension: preferences.dimension,
      selectedLayer: preferences.layer,
      studio: storeSnapshot(studio.persisted),
      jigsaw: jigsaw ? storeSnapshot(jigsaw.view) : undefined
    }),
    state => {
      model.commands.persist(state)
    }
  )
  onCleanup(() => source.dispose?.())
  onSettled(() => {
    const release = model.subscribe(() => setSnapshot(model.getSnapshot()))
    const disconnect = model.commands.connect(guardedHandle, layout)
    return () => {
      persistTransientState()
      disposed = true
      disconnect()
      release()
    }
  })
  const panels: EditorPanelCommands = {
    activate: layout.activate,
    toggle: layout.toggle,
    setOpen: layout.setOpen,
    setCollapsed: layout.setCollapsed,
    setSize: layout.setSize,
    resetSize: layout.resetSize,
    resizeEnd: layout.notifyResizeEnd
  }
  /** Whether the panels know what they list. A project that is still being indexed doesn't hold them. */
  const isReady = () => {
    if (source.error()) return true
    const context = props.context
    const isIndexing = !!context && 'indexReady' in context && context.indexReady?.() === false
    if (!librarySettled() && !isIndexing) return false
    // A structure's blocks can stream in for a while; its size and palette come first.
    return kind === 'structure'
      ? !!(resource() as StructureResource | undefined)?.value.value
      : !source.loading()
  }
  return {
    props,
    isReady,
    selectDimension,
    selectLayer,
    kind,
    isJigsaw,
    resource,
    source,
    studio,
    dimension,
    layer,
    catalog,
    library,
    /** The shared vanilla packs state, for the "no vanilla packs" notice. */
    vanilla: {
      state: vanillaPacks.state,
      canDownload: vanillaPacks.canDownload,
      request: () => void vanillaPacks.request(),
      refresh: () => void vanillaPacks.refresh()
    },
    iconRevision,
    jigsaw,
    layout,
    panels,
    openPath: model.commands.openPath,
    openSource: model.commands.openSource,
    panelSnapshot: () => ({
      descriptors: descriptors(),
      state: storeSnapshot(layout.state)
    }),
    focus,
    attach: (viewport: HTMLElement, canvas: HTMLCanvasElement) => {
      studio.viewport[1](viewport)
      studio.canvas[1](canvas)
    },
    revert: () => revert()
  }
}
export type SpatialRuntime = ReturnType<typeof useSpatialRuntime>
