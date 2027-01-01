import { createVoxelGhost } from './voxelGhost'
import { needsEditableSource, type StudioToolId } from '../studioToolList'
import { createEffect, getContext } from '@solidjs/signals'
import { ViewShown } from '@salplabs/ui/view-shown'
import type { Accessor } from '@solidjs/signals'
import {
  createSignal,
  createMemo,
  createStore,
  onCleanup,
  untrack,
  snapshot
} from '@solidjs/signals'
import { createVoxelSelectionCommands } from './voxelSelectionCommands'
import { createVoxelEditQueue } from './voxelEditQueue'
import { Cell as StateCell } from '~/shared/cell'
import { createStudioCamera } from './studioCamera'
import type { WorldBlockLibrary } from '@salplabs/ide-runtime/protocol'
import type { VoxelClipboardStore } from '~/workbench/editor/voxelClipboardModel'
import { createMissingAssets } from '~/workbench/preview/missingAssets'
import { createBlockTextureStore, type BlockTextureContext } from './blockTextures'
import { createBlockIconCache, type BlockIconCache } from './blockIcons'
import { createOverlays, type Overlays, type StudioAnnotation } from './overlays'
import type { VoxelStudioSource } from './studioSource'
import { createRegionUploadQueue } from './regionUploadQueue'
import { boxSize, isAirBlock, type Box, type CameraView, type Cell } from './studioTypes'
import { loadVanillaModelCatalog } from '~/features/shared/vanillaModelCatalog'
import { createVoxelRenderer, type RendererStats, type VoxelRenderer } from './voxelRenderer'
import { rayAxisParameter, rayPlaneCell, raycastVoxels, type Ray } from './voxelRaycast'
import { type StudioTool, type ToolHost, type ToolPointer } from '../tools/toolTypes'
import { createBrushTool, createLineTool, createPencilTool } from '../tools/drawTools'
import { createShapeTool } from '../tools/shapeTool'
import { createExtrudeTool, createFillTool, createPickTool } from '../tools/fillTools'
import { createSelectTool } from '../tools/selectTool'

import { controlsDialog } from '~/workbench/editorPanels/controlsDialog'
import { showMessage } from '~/shell/notifications/showMessage'
import { studioState, createStudioHotbar, type StudioHover } from './studioState'

/**
 * Wires a document source to the shared renderer, navigation, tools and UI
 * state. Both the world and structure studios use this controller.
 */
export function createVoxelStudio(options: {
  source: VoxelStudioSource
  viewState: Record<string, unknown>
  textureContext: () => BlockTextureContext | null
  library: Accessor<WorldBlockLibrary | null>
  /**
   * Whether the block library has settled (loaded or failed). Regions wait
   * for it, so they draw once with their final materials rather than with
   * placeholders first. Defaults to always settled.
   */
  librarySettled?: Accessor<boolean>
  /** Bumps when block images or definitions change, reloading textures. */
  assetRevision?: Accessor<number>
  /** Active world view distance in blocks, used to scale horizon fog. */
  worldViewBlocks?: Accessor<number>
  clipboard: VoxelClipboardStore
  /**
   * Read-only inspection. A primary click on a non-editable document is
   * offered here first; returning true consumes it.
   */
  inspect?: {
    click: (pointer: ToolPointer) => boolean
    hover?: (pointer: ToolPointer | null) => void
  }
}) {
  const { source } = options
  const { selection: initialSelection, ...initialState } = studioState(options.viewState)
  const [persisted, updatePersisted] = createStore(initialState)
  const region = new StateCell(initialSelection)
  const selectedRegion = () => region.value

  const [canvas, setCanvas] = createSignal<HTMLCanvasElement | null>(null)
  const [viewport, setViewport] = createSignal<HTMLElement | null>(null)
  const [ready, setReady] = createSignal(false)
  const [stats, setStats] = createSignal<RendererStats | null>(null)
  /** What the drawn blocks lack, until the pack files change. */
  const missing = createMissingAssets()
  const [hover, setHover] = createSignal<StudioHover>(null)
  const [hint, writeHint] = createSignal<string | null>(null)
  const [busy, writeBusy] = createSignal(false)
  const { hasClipboard } = options.clipboard

  const textures = createBlockTextureStore({
    context: options.textureContext,
    // Icons and textures are drawn again when the library changes, so they take it as it is now.
    library: () => untrack(options.library)
  })
  const icons: BlockIconCache = createBlockIconCache(textures)
  const [iconRevision, setIconRevision] = createSignal(0)

  let renderer: VoxelRenderer | null = null
  let overlays: Overlays | null = null
  let detachSource: (() => void) | null = null
  let regionUploads: ReturnType<typeof createRegionUploadQueue> | null = null
  let disposed = false
  let dragPointer: number | null = null
  let lastPointer: PointerEvent | null = null
  function setBusy(next: boolean) {
    if (!disposed) writeBusy(next)
  }
  let hoverFrame: number | null = null
  const camera = createStudioCamera({
    source,
    persisted,
    updatePersisted,
    notify,
    scheduleHover,
    dragging: () => dragPointer !== null
  })
  const { onFrame, updateGrid, tryInitialFrame } = camera
  const { gesture, setView, frameAll } = camera.controls

  const selectionSize = createMemo(() => (region.value ? boxSize(region.value) : null))
  const editable = source.editable

  function notify(message: string, tone?: 'info' | 'error') {
    showMessage('voxel', message, tone)
  }

  function errorMessage(cause: unknown): string {
    return cause instanceof Error ? cause.message : String(cause)
  }

  function workingPlane(ray: Ray): Cell | null {
    const current = camera.navigation
    if (current && current.view !== 'perspective') {
      const axis = current.view === 'top' ? 'y' : current.view === 'front' ? 'z' : 'x'
      if (axis === 'y') return rayPlaneCell(ray, 'y', source.planeY())?.cell ?? null
      const target = current.snapshot().target
      const value = Math.floor(target[axis])
      const hit = rayPlaneCell(ray, axis, ray.direction[axis] < 0 ? value + 1 : value)
      if (!hit) return null
      hit.cell[axis] = value
      return hit.cell
    }
    return rayPlaneCell(ray, 'y', source.planeY())?.cell ?? null
  }

  function sample(event: {
    clientX: number
    clientY: number
    shiftKey: boolean
    button?: number
    detail?: number
  }): ToolPointer | null {
    if (!renderer) return null
    const ray = renderer.screenRay(event.clientX, event.clientY)
    const hit = raycastVoxels(ray, source.isSolid, 1024)
    const plane = hit ? null : workingPlane(ray)
    const navigation = camera.navigation
    return {
      clientX: event.clientX,
      clientY: event.clientY,
      shift: event.shiftKey,
      primary: (event.button ?? 0) === 0,
      clicks: event.detail ?? 1,
      ray,
      hit,
      plane,
      planeAxis:
        !navigation || navigation.view === 'perspective' || navigation.view === 'top'
          ? 'y'
          : navigation.view === 'front'
            ? 'z'
            : 'x'
    }
  }

  const { activeBlock, rememberRecent, selectSlot, pickBlock, chooseBlock } = createStudioHotbar({
    persisted,
    updatePersisted,
    setTool,
    notify,
    redraw: () => renderGhost()
  })
  const edits = createVoxelEditQueue({
    rememberRecent,
    source,
    persisted,
    updatePersisted,
    setBusy,
    notify,
    updateHover
  })
  const { commit, undo, redo, jumpHistory } = edits

  function setSelection(box: Box | null) {
    region.set(box ? { min: { ...box.min }, max: { ...box.max } } : null)
  }

  const host: ToolHost = {
    options: () => persisted.options,
    activeBlock,
    blockAt: source.blockAt,
    canEdit: source.canEdit,
    commit,
    setPreview: next => setPreview(next),
    selection: () => region.now,
    setSelection,
    handleAt: (x, y) => overlays?.handleAt(x, y) ?? null,
    setActiveHandle: face => overlays?.setActiveHandle(face),
    setHint: value => {
      writeHint(value)
    },
    notify,
    pickBlock,
    rayAxis: rayAxisParameter
  }

  const tools: Record<StudioToolId, StudioTool> = {
    select: createSelectTool(host),
    pencil: createPencilTool(host),
    brush: createBrushTool(host),
    line: createLineTool(host),
    shape: createShapeTool(host),
    fill: createFillTool(host),
    extrude: createExtrudeTool(host),
    pick: createPickTool(host)
  }
  const tool = createMemo(() => tools[persisted.tool])

  function setTool(id: StudioToolId) {
    if (persisted.tool === id) return
    tool().deactivate?.()
    tool().cancel?.()
    writeHint(null)
    updatePersisted(draft => {
      draft.tool = id
    })
    updateHover()
  }

  const selection = createVoxelSelectionCommands({
    source,
    host,
    clipboard: options.clipboard,
    tool,
    lastPointer: () => lastPointer,
    pointerAnchor(event, size) {
      if (!renderer) return null
      const ray = renderer.screenRay(event.clientX, event.clientY)
      const anchor = raycastVoxels(ray, source.isSolid, 1024)?.adjacent ?? workingPlane(ray)
      if (!anchor) return null
      anchor.x -= Math.floor(size.x / 2)
      anchor.z -= Math.floor(size.z / 2)
      return anchor
    },
    targetCell: () => {
      const target = camera.navigation?.snapshot().target ?? { x: 0, y: source.planeY(), z: 0 }
      return { x: Math.floor(target.x), y: Math.floor(target.y), z: Math.floor(target.z) }
    }
  })
  const {
    selectionOps,
    copySelection,
    cutSelection,
    pasteClipboard,
    moveSelection,
    duplicateSelection,
    transformPlacement,
    placement,
    placementClick,
    followPointer,
    placementKey,
    commitPlacement,
    cancelPlacement
  } = selection
  const { renderGhost, setPreview } = createVoxelGhost({
    placement,
    includeAir: () => persisted.options.paste.includeAir,
    icons,
    overlays: () => overlays,
    canEdit: source.canEdit,
    writeHint,
    requestRender: () => renderer?.requestRender()
  })

  function updateHover() {
    if (!lastPointer || !renderer || !overlays) {
      overlays?.setCursor(null, null)
      return
    }
    const pointer = sample(lastPointer)
    if (!pointer) return
    if (!editable()) options.inspect?.hover?.(pointer)
    const hitCell = pointer.hit?.cell ?? null
    setHover(
      hitCell
        ? { cell: hitCell, face: pointer.hit!.face, block: source.blockAt(hitCell) }
        : pointer.plane
          ? { cell: pointer.plane, face: null, block: null }
          : null
    )
    if (selection.placingNow() || gesture()) {
      overlays.setCursor(null, null)
    } else {
      if (dragPointer === null) tool().pointerMove?.(pointer, false)
      const cursor = tool().cursor?.(pointer) ?? null
      overlays.setCursor(cursor?.box ?? null, cursor?.face ?? null, cursor?.color)
    }
    renderer.requestRender()
  }

  function scheduleHover() {
    if (hoverFrame !== null) return
    hoverFrame = requestAnimationFrame(() => {
      hoverFrame = null
      updateHover()
    })
  }

  function onCanvasPointerMove(event: PointerEvent) {
    if (dragPointer !== null && event.pointerId !== dragPointer) return
    lastPointer = event
    followPointer(event)
    if (dragPointer === null) scheduleHover()
  }

  function onCanvasPointerLeave() {
    if (dragPointer !== null) return
    lastPointer = null
    setHover(null)
    options.inspect?.hover?.(null)
    overlays?.setCursor(null, null)
    renderer?.requestRender()
  }

  function onWindowPointerMove(event: PointerEvent) {
    if (event.pointerId !== dragPointer) return
    // Releasing primary while another button is held sends a move, not an up.
    if (event.buttons && !(event.buttons & 1)) return onWindowPointerUp(event)
    lastPointer = event
    const pointer = sample(event)
    if (!pointer) return
    tool().pointerMove?.(pointer, true)
    const cursor = tool().cursor?.(pointer) ?? null
    overlays?.setCursor(cursor?.box ?? null, cursor?.face ?? null, cursor?.color)
    renderer?.requestRender()
  }

  function endDrag() {
    dragPointer = null
    window.removeEventListener('pointermove', onWindowPointerMove)
    window.removeEventListener('pointerup', onWindowPointerUp)
    window.removeEventListener('pointercancel', onWindowPointerCancel)
  }

  function onWindowPointerCancel(event: PointerEvent) {
    if (event.pointerId !== dragPointer) return
    endDrag()
    tool().cancel?.()
    onCanvasPointerLeave()
  }

  function onWindowPointerUp(event: PointerEvent) {
    if (event.pointerId !== dragPointer || event.buttons & 1) return
    endDrag()
    const pointer = sample(event)
    if (pointer) tool().pointerUp?.(pointer)
    updateHover()
  }

  function onCanvasPointerDown(event: PointerEvent) {
    if (dragPointer !== null) return
    viewport()?.focus({ preventScroll: true })
    lastPointer = event
    if (camera.navigation?.pointerDown(event)) return
    if (event.button !== 0) return
    event.preventDefault()
    if (placementClick(event)) return
    if (!editable() && options.inspect) {
      const pointer = sample(event)
      if (pointer && options.inspect.click(pointer)) {
        renderer?.requestRender()
        return
      }
    }
    if (!editable() && needsEditableSource(persisted.tool)) {
      notify(source.loading() ?? 'This document is read-only.', 'error')
      return
    }
    const pointer = sample(event)
    if (!pointer) return
    dragPointer = event.pointerId
    window.addEventListener('pointermove', onWindowPointerMove)
    window.addEventListener('pointerup', onWindowPointerUp)
    window.addEventListener('pointercancel', onWindowPointerCancel)
    tool().pointerDown?.(pointer)
    renderer?.requestRender()
  }

  function onNavigationClick(button: 1 | 2, event: PointerEvent) {
    if (button === 2 && cancelPlacement()) return
    const pointer = sample(event)
    if (!pointer) return
    if (button === 1) {
      // Middle click picks a block, as in Minecraft.
      const block = pointer.hit ? source.blockAt(pointer.hit.cell) : null
      if (block && !isAirBlock(block)) pickBlock(block)
      return
    }
    if (!editable()) return
    tool().secondaryClick?.(pointer)
  }

  function onWheel(event: WheelEvent) {
    const navigation = camera.navigation
    if (!navigation) return
    event.preventDefault()
    if (event.altKey && persisted.tool === 'brush') {
      adjustBrush(event.deltaY < 0 ? 1 : -1)
      return
    }
    navigation.wheel(event)
    scheduleHover()
  }

  function adjustBrush(delta: number) {
    updatePersisted(draft => {
      const brush = draft.options.brush
      brush.radius = Math.max(0, Math.min(16, brush.radius + delta))
      writeHint(`Brush radius ${brush.radius}`)
    })
    updateHover()
  }

  function onKeyDown(event: KeyboardEvent) {
    // Viewport chrome claims its own keys first, e.g. Escape closing the tool rail's options.
    if (event.defaultPrevented) return
    const target = event.target as HTMLElement | null
    if (
      target &&
      target !== viewport() &&
      target.closest('input, textarea, select, [contenteditable="true"]')
    )
      return
    const key = event.key.toLowerCase()
    if (placementKey(event, key)) return
    if (camera.navigation?.keyDown(event)) {
      renderer?.requestRender()
      return
    }
    const modifier = event.ctrlKey || event.metaKey
    if (modifier && !event.altKey) {
      if (key === 'f') {
        event.preventDefault()
        void selectionOps.fill()
      } else if (key === 'd') {
        event.preventDefault()
        void duplicateSelection()
      }
      return
    }
    if (event.altKey) return
    if (tool().keyDown?.(event)) {
      event.preventDefault()
      return
    }
    if (key === 'escape') {
      if (tool().cancel?.()) return event.preventDefault()
      if (region.now) {
        setSelection(null)
        event.preventDefault()
      }
      return
    }
    if (key === 'enter') {
      if (tool().confirm?.()) event.preventDefault()
      return
    }
    if ((key === 'delete' || key === 'backspace') && region.now) {
      event.preventDefault()
      void selectionOps.clear()
      return
    }
    if (/^[1-9]$/.test(event.key)) {
      selectSlot(Number(event.key) - 1)
      event.preventDefault()
      return
    }
    if (event.key === '[' || event.key === ']') {
      adjustBrush(event.key === ']' ? 1 : -1)
      event.preventDefault()
      return
    }
    if (event.key === '?' || (event.shiftKey && event.code === 'Slash')) {
      controlsDialog.toggle()
      event.preventDefault()
      return
    }
    const views: Record<string, CameraView> = {
      Numpad7: 'top',
      Numpad1: 'front',
      Numpad3: 'side',
      Numpad5: 'perspective'
    }
    if (views[event.code]) {
      setView(views[event.code]!)
      event.preventDefault()
    }
    // Tool letters, F and H are local editor actions with rebindable keys.
  }

  function onKeyUp(event: KeyboardEvent) {
    camera.navigation?.keyUp(event)
  }

  function onBlur() {
    camera.navigation?.blur()
  }

  function frameSelection() {
    const navigation = camera.navigation
    if (!navigation) return
    if (region.now) navigation.frameBox(region.now)
    else {
      const current = hover()
      if (current) navigation.frameBox({ min: current.cell, max: current.cell })
      else frameAll()
    }
  }

  let annotations: readonly StudioAnnotation[] = []
  function setAnnotations(items: readonly StudioAnnotation[]) {
    annotations = items
    overlays?.setAnnotations(items)
    renderer?.requestRender()
  }

  function worldAtmosphere() {
    if (source.kind !== 'world') return { fogColor: 0x1f2329, fogNear: 2000, fogFar: 4000 }
    const viewBlocks = options.worldViewBlocks?.() ?? 384
    const fogFar = Math.max(220, viewBlocks - 16)
    const fogNear = Math.max(80, Math.round(fogFar * 0.42))
    return { fogColor: 0xb7cfe8, fogNear, fogFar }
  }

  const isShown = getContext(ViewShown)
  createEffect(isShown, shown => {
    if (shown) renderer?.requestRender()
  })

  async function mount() {
    const element = canvas()
    if (!element) return
    // Vanilla block geometry is served by the language service; without it
    // special blocks render as plain cubes, so a failure is non-fatal.
    await loadVanillaModelCatalog().catch(cause =>
      notify(`Could not load vanilla block models: ${errorMessage(cause)}`, 'error')
    )
    renderer = await createVoxelRenderer({
      canvas: element,
      isShown,
      textures,
      library: () => options.library(),
      onFrame,
      onStats: value => {
        setStats(value)
      },
      onMissing: (asset, id) => missing.report(String(id), asset ? [asset] : []),
      onLost: () =>
        notify(
          'The graphics card stopped responding. Close and reopen this file to see it.',
          'error'
        )
    })
    if (disposed) {
      renderer.dispose()
      return
    }
    overlays = createOverlays(renderer)
    overlays.setAnnotations(annotations)
    camera.connect(element, renderer, overlays, onNavigationClick)
    renderer.setAtmosphere(worldAtmosphere())
    const librarySettled = options.librarySettled
    regionUploads = createRegionUploadQueue(
      {
        set: upload => renderer?.setRegion(upload),
        remove: (key, options) => renderer?.removeRegion(key, options),
        clear: () => renderer?.clearRegions()
      },
      librarySettled ? { held: () => !untrack(librarySettled) } : {}
    )
    detachSource = source.attach(regionUploads)
    const resizeObserver = new ResizeObserver(() => {
      const rect = element.getBoundingClientRect()
      renderer?.resize(rect.width, rect.height)
    })
    resizeObserver.observe(element)
    const rect = element.getBoundingClientRect()
    renderer.resize(rect.width, rect.height)
    cleanup.push(() => resizeObserver.disconnect())
    element.addEventListener('pointerdown', onCanvasPointerDown)
    element.addEventListener('pointermove', onCanvasPointerMove)
    element.addEventListener('pointerleave', onCanvasPointerLeave)
    element.addEventListener('contextmenu', preventContextMenu)
    cleanup.push(() => {
      element.removeEventListener('pointerdown', onCanvasPointerDown)
      element.removeEventListener('pointermove', onCanvasPointerMove)
      element.removeEventListener('pointerleave', onCanvasPointerLeave)
      element.removeEventListener('contextmenu', preventContextMenu)
    })
    camera.restore()
    syncSelectionOverlay()
    updateGrid()
    if (source.kind === 'structure') overlays.setBounds(source.limits())
    setReady(true)
    renderer.requestRender()
  }

  function preventContextMenu(event: Event) {
    event.preventDefault()
  }

  function syncSelectionOverlay() {
    overlays?.setSelection(region.value, { handles: persisted.tool === 'select' })
    renderer?.requestRender()
  }

  const cleanup: Array<() => void> = []

  createEffect(selectedRegion, () => untrack(syncSelectionOverlay), { defer: true })
  createEffect(
    () => persisted.tool,
    tool =>
      untrack(() => {
        syncSelectionOverlay()
        if (tool !== 'brush' && hint()?.startsWith('Brush radius')) writeHint(null)
      }),
    { defer: true }
  )
  createEffect(
    () => persisted.grid,
    () => untrack(updateGrid),
    { defer: true }
  )
  createEffect(
    () => [source.loading(), source.revision()],
    () =>
      untrack(() => {
        tryInitialFrame()
        if (source.kind === 'structure') {
          overlays?.setBounds(source.limits())
          updateGrid()
        }
      }),
    { defer: true }
  )
  if (options.librarySettled) {
    createEffect(options.librarySettled, settled => {
      if (settled) regionUploads?.resume()
    })
  }
  createEffect(
    () => [options.library(), options.assetRevision?.()],
    () => {
      textures.clear()
      missing.clear()
      renderer?.refreshMaterials()
    },
    { defer: true }
  )

  // A row that got a fallback icon before the catalog settled needs to retry.
  createEffect(
    () => [options.library(), options.librarySettled?.(), options.assetRevision?.()],
    () => {
      icons.clear()
      setIconRevision(value => value + 1)
    }
  )

  if (options.worldViewBlocks) {
    createEffect(
      options.worldViewBlocks,
      () => {
        renderer?.setAtmosphere(worldAtmosphere())
      },
      { defer: true }
    )
  }

  createEffect(
    () => ({ canvas: canvas(), viewport: viewport() }),
    ({ canvas, viewport }) => {
      if (canvas && viewport)
        void untrack(mount).catch(cause =>
          notify(`Could not start the 3D viewport: ${errorMessage(cause)}`, 'error')
        )
    }
  )

  onCleanup(() => {
    disposed = true
    endDrag()
    camera.save()
    if (hoverFrame !== null) cancelAnimationFrame(hoverFrame)
    for (const run of cleanup.splice(0)) run()
    detachSource?.()
    regionUploads?.dispose()
    camera.navigation?.dispose()
    overlays?.dispose()
    renderer?.dispose()
    icons.clear()
    textures.dispose()
    renderer = null
  })

  return {
    camera: camera.controls,
    setCanvas,
    viewport,
    setViewport,
    ready,
    park: () => renderer?.park() ?? 0,
    stats,
    missing: missing.list,
    hover,
    hint,
    busy,
    placement,
    hasClipboard,
    persisted,
    updatePersisted,
    activeBlock,
    selectedRegion,
    selectionSize,
    editable,
    icons,
    iconRevision,
    textures,
    // actions
    setTool,
    selectSlot,
    chooseBlock,
    setSelection,
    selectionOps,
    copySelection,
    cutSelection,
    pasteClipboard,
    moveSelection,
    duplicateSelection,
    transformPlacement,
    commitPlacement,
    cancelPlacement,
    undo,
    redo,
    flush: edits.flush,
    persistTransientState: () => ({
      ...snapshot(persisted),
      selection: region.now,
      ...camera.transientState()
    }),
    jumpHistory,
    frameSelection,
    setAnnotations,
    onWheel,
    onKeyDown,
    onKeyUp,
    onBlur,
    selectAll: () => {
      if (source.kind === 'structure') setSelection(source.limits())
    }
  }
}

export type VoxelStudio = ReturnType<typeof createVoxelStudio>
