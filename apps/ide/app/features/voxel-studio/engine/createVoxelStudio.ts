import { createEffect } from '@solidjs/signals'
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
import {
  beginPointerDrag,
  beginStudioBusy,
  disposeStudio,
  endPointerDrag,
  finishStudioBusy,
  pointerIsDragging,
  studioIsBusy,
  studioIsDisposed,
  type PointerPhase,
  type StudioLifecyclePhase
} from './studioLifecycleState'
import { WORLD_CHUNK_AXIS } from '@salplabs/protocol'
import type { WorldBlockLibrary } from '@salplabs/ide-runtime/protocol'
import type { VoxelClipboardBinding } from '~/shared/voxelClipboardModel'
import { createMissingAssets } from '~/shared/preview/missingAssets'
import { createBlockTextureStore, type BlockTextureContext } from './blockTextures'
import { createBlockIconCache, type BlockIconCache } from './blockIcons'
import { createNavigation, type Navigation, type NavigationGesture } from './navigation'
import { type NavigationPreferences, createNavigationPreferences } from './navigationInput'
import { createOverlays, type Overlays, type StudioAnnotation } from './overlays'
import type { VoxelStudioSource } from './studioSource'
import { createRegionUploadQueue } from './regionUploadQueue'
import {
  boxSize,
  cloneBlock,
  hasVoxelContent,
  isAirBlock,
  sameBlock,
  shortBlockName,
  type Box,
  type CameraView,
  type Cell,
  type StudioBlock,
  type StudioToolId
} from './studioTypes'
import { loadVanillaModelCatalog } from '~/features/shared/vanillaModelCatalog'
import { createVoxelRenderer, type RendererStats, type VoxelRenderer } from './voxelRenderer'
import { rayAxisParameter, rayPlaneCell, raycastVoxels, type Ray } from './voxelRaycast'
import {
  ERASE_COLOR,
  placeTarget,
  type StudioTool,
  type ToolHost,
  type ToolPointer,
  type ToolPreview
} from '../tools/toolTypes'
import { createBrushTool, createLineTool, createPencilTool } from '../tools/drawTools'
import { createShapeTool } from '../tools/shapeTool'
import { createExtrudeTool, createFillTool, createPickTool } from '../tools/fillTools'
import { createSelectTool } from '../tools/selectTool'

import { controlsDialog } from '~/workbench/panels/controlsDialog'
import { showMessage } from '~/utils/showMessage'
import { studioState, HOTBAR_SIZE, type StudioHover, type StudioPlacement } from './studioState'

/**
 * Wires a document source to the shared renderer, navigation, tools and UI
 * state. Both the world and structure studios use this controller.
 */
export function createVoxelStudio(options: {
  source: VoxelStudioSource
  viewState: Record<string, unknown>
  textureContext: () => BlockTextureContext | null
  library: Accessor<WorldBlockLibrary | null>
  libraryReady: () => Promise<void> | null
  /**
   * Whether the block library has settled (loaded or failed). Regions wait
   * for it, so they draw once with their final materials rather than with
   * placeholders first. Defaults to always settled.
   */
  librarySettled?: Accessor<boolean>
  /** Bumps when block images or definitions change, reloading textures. */
  assetRevision?: Accessor<number>
  /** Extra atmosphere and grid behavior per document type. */
  world: boolean
  /** Active world view distance in blocks, used to scale horizon fog. */
  worldViewBlocks?: Accessor<number>
  /**
   * Read-only inspection. A primary click on a non-editable document is
   * offered here first; returning true consumes it.
   */
  navigationPrefs?: NavigationPreferences
  clipboard: VoxelClipboardBinding
  inspect?: {
    click: (pointer: ToolPointer) => boolean
    hover?: (pointer: ToolPointer | null) => void
  }
}) {
  const { source } = options
  const initialState = studioState(options.viewState)
  const [persisted, updatePersisted] = createStore(initialState)
  // Accepted region intent is captured by edits before the next UI publication.
  let selectedRegion = initialState.selection

  const [canvas, setCanvas] = createSignal<HTMLCanvasElement | null>(null)
  const [viewport, setViewport] = createSignal<HTMLElement | null>(null)
  const [ready, setReady] = createSignal(false)
  const [stats, setStats] = createSignal<RendererStats | null>(null)
  /** What the drawn blocks lack, until the pack files change. */
  const missing = createMissingAssets()
  const [hover, setHover] = createSignal<StudioHover>(null)
  const [hint, writeHint] = createSignal<string | null>(null)
  const [gesture, setGesture] = createSignal<NavigationGesture>(null)
  const [orientation, setOrientation] = createSignal({ yaw: -Math.PI / 4, pitch: -0.5 })
  const [touchInput, setTouchInput] = createSignal(false)
  const preferences = options.navigationPrefs ?? createNavigationPreferences()
  const navPrefs = preferences.state,
    updateNavigationPrefs = preferences.update
  const [view, writeView] = createSignal<CameraView>('perspective')
  const [speed, writeSpeed] = createSignal(18)
  const [busy, writeBusy] = createSignal(false)
  const [placement, setPlacement] = createSignal<StudioPlacement | null>(null)
  const [colorRevision, setColorRevision] = createSignal(0)
  const { hasClipboard } = options.clipboard

  const textures = createBlockTextureStore({
    context: options.textureContext,
    // Icons and textures are drawn again when the library changes, so they take it as it is now.
    library: () => untrack(options.library),
    libraryReady: options.libraryReady
  })
  const icons: BlockIconCache = createBlockIconCache(textures)

  let renderer: VoxelRenderer | null = null
  let navigation: Navigation | null = null
  let overlays: Overlays | null = null
  let detachSource: (() => void) | null = null
  let regionUploads: ReturnType<typeof createRegionUploadQueue> | null = null
  let lifecycle: StudioLifecyclePhase = 'ready'
  let pointerPhase: PointerPhase = 'idle'
  let dragPointer: number | null = null
  let lastPointer: PointerEvent | null = null
  function setBusy(next: boolean) {
    if (studioIsDisposed(lifecycle)) return
    lifecycle = next ? beginStudioBusy(lifecycle) : finishStudioBusy(lifecycle)
    writeBusy(studioIsBusy(lifecycle))
  }
  let hoverFrame: number | null = null
  let saveCameraTimer: ReturnType<typeof setTimeout> | null = null
  let lastUpdate = 0
  let lastSourcePosition: Cell | null = null
  /** Until then the camera is not worth keeping: the next pane of the tab has to frame the content. */
  let framed = false
  let preview: ToolPreview | null = null

  const snapshotState = () => ({ ...snapshot(persisted), selection: selectedRegion })
  const activeBlock = createMemo<StudioBlock | null>(
    () => persisted.hotbar.slots[persisted.hotbar.active] ?? null
  )
  const selectionSize = createMemo(() =>
    persisted.selection ? boxSize(persisted.selection) : null
  )
  const editable = createMemo(() => source.editable())

  // ---------------------------------------------------------------------------
  // Feedback
  // ---------------------------------------------------------------------------
  function notify(message: string, tone?: 'info' | 'error') {
    showMessage('voxel', message, tone)
  }

  function errorMessage(cause: unknown): string {
    return cause instanceof Error ? cause.message : String(cause)
  }

  // ---------------------------------------------------------------------------
  // Scene sampling
  // ---------------------------------------------------------------------------
  function workingPlane(ray: Ray): Cell | null {
    const current = navigation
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

  function pointAt(clientX: number, clientY: number): Cell | null {
    if (!renderer) return null
    const ray = renderer.screenRay(clientX, clientY)
    const hit = raycastVoxels(ray, source.isSolid, 1024)
    if (hit) {
      return {
        x: ray.origin.x + ray.direction.x * hit.distance,
        y: ray.origin.y + ray.direction.y * hit.distance,
        z: ray.origin.z + ray.direction.z * hit.distance
      }
    }
    const plane = rayPlaneCell(ray, 'y', source.planeY())
    return plane?.point ?? null
  }

  // ---------------------------------------------------------------------------
  // Editing
  // ---------------------------------------------------------------------------
  const edits = createVoxelEditQueue({
    source,
    persisted,
    snapshotState,
    updatePersisted,
    editable,
    setBusy,
    notify,
    updateHover
  })
  const { commit, undo, redo, jumpHistory, rememberRecent } = edits

  // ---------------------------------------------------------------------------
  // Tools
  // ---------------------------------------------------------------------------
  function setPreview(next: ToolPreview | null) {
    preview = next
    renderGhost()
  }

  function ghostColor(block: StudioBlock | null): number {
    if (!block) return ERASE_COLOR
    void colorRevision()
    return (
      icons.color(block, () => {
        setColorRevision(previous => previous + 1)
        renderGhost()
      }) ?? 0xd4d4d8
    )
  }

  function renderGhost() {
    if (!overlays) return
    const current = placement()
    if (current) {
      const includeAir = persisted.options.paste.includeAir
      const cells: Cell[] = []
      const colors: number[] = []
      let outside = 0
      for (const entry of current.clipboard.blocks) {
        if (isAirBlock(entry.block) && !includeAir && !hasVoxelContent(entry.voxelData)) continue
        const cell = {
          x: current.anchor.x + entry.dx,
          y: current.anchor.y + entry.dy,
          z: current.anchor.z + entry.dz
        }
        // Cells that cannot be written are shown red before the user commits.
        const editableCell = source.canEdit(cell)
        if (!editableCell) outside++
        cells.push(cell)
        colors.push(
          !editableCell ? ERASE_COLOR : isAirBlock(entry.block) ? 0x93c5fd : ghostColor(entry.block)
        )
      }
      writeHint(
        outside
          ? `${outside.toLocaleString()} blocks fall outside the editable area (red) · move or rotate the placement`
          : !current.follow
            ? 'Move with arrows / Page Up/Down or click a new spot · R rotate · Enter apply · Esc cancel'
            : 'Click to place · R rotate · Shift+X / Shift+Z mirror · arrows nudge · Enter apply · Esc cancel'
      )
      const size = current.clipboard.size
      overlays.setGhost(
        cells,
        colors,
        {
          min: { ...current.anchor },
          max: {
            x: current.anchor.x + size.x - 1,
            y: current.anchor.y + size.y - 1,
            z: current.anchor.z + size.z - 1
          }
        },
        0x38bdf8
      )
    } else if (preview) {
      overlays.setGhost(
        preview.cells,
        ghostColor(preview.block),
        preview.bounds ?? null,
        preview.block ? 0x4ade80 : ERASE_COLOR
      )
    } else {
      overlays.setGhost([], 0)
    }
    renderer?.requestRender()
  }

  function setSelection(box: Box | null) {
    selectedRegion = box ? { min: { ...box.min }, max: { ...box.max } } : null
    updatePersisted(draft => {
      draft.selection = selectedRegion
    })
  }

  function pickBlock(block: StudioBlock) {
    assignSlot(persisted.hotbar.active, block)
    notify(`Picked ${shortBlockName(block.name)}`)
    if (persisted.tool === 'pick') setTool('pencil')
  }

  const host: ToolHost = {
    options: () => persisted.options,
    activeBlock: () => activeBlock(),
    blockAt: cell => source.blockAt(cell),
    canEdit: cell => source.canEdit(cell),
    commit,
    setPreview,
    selection: () => selectedRegion,
    setSelection,
    handleAt: (x, y) => overlays?.handleAt(x, y) ?? null,
    setActiveHandle: face => overlays?.setActiveHandle(face),
    setHint: value => {
      writeHint(value)
    },
    notify,
    pickBlock,
    rayAxis: (ray, anchor, axis) => rayAxisParameter(ray, anchor, axis)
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

  // ---------------------------------------------------------------------------
  // Hotbar and blocks
  // ---------------------------------------------------------------------------
  function selectSlot(index: number) {
    updatePersisted(draft => {
      draft.hotbar.active = Math.max(0, Math.min(HOTBAR_SIZE - 1, index))
    })
  }

  function assignSlot(index: number, block: StudioBlock) {
    updatePersisted(draft => {
      draft.hotbar.slots[index] = cloneBlock(block)
    })
    rememberRecent(block)
    renderGhost()
  }

  /** Put a block in the active slot, or select the slot that already holds it. */
  function chooseBlock(block: StudioBlock) {
    const existing = persisted.hotbar.slots.findIndex(slot => slot && sameBlock(slot, block))
    if (existing >= 0) selectSlot(existing)
    else assignSlot(persisted.hotbar.active, block)
    rememberRecent(block)
    if (persisted.tool === 'select' || persisted.tool === 'pick') setTool('pencil')
  }

  // ---------------------------------------------------------------------------
  // Selection operations
  // ---------------------------------------------------------------------------
  const selection = createVoxelSelectionCommands({
    source,
    persisted,
    snapshotState,
    activeBlock,
    placement,
    setPlacement,
    writeHint,
    commit,
    notify,
    setSelection,
    clipboard: options.clipboard,
    tool: () => tool(),
    lastPointer: () => lastPointer,
    followPointer,
    targetCell: () => {
      const target = navigation?.snapshot().target ?? { x: 0, y: source.planeY(), z: 0 }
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
    nudgePlacement,
    commitPlacement,
    cancelPlacement
  } = selection

  function followPointer(
    event: { clientX: number; clientY: number; shiftKey: boolean },
    current = placement()
  ) {
    if (!current?.follow) return
    const pointer = sample(event)
    const target = pointer ? placeTarget(pointer) : null
    if (!target) return
    const size = current.clipboard.size
    const anchor = {
      x: target.x - Math.floor(size.x / 2),
      y: target.y,
      z: target.z - Math.floor(size.z / 2)
    }
    if (
      anchor.x === current.anchor.x &&
      anchor.y === current.anchor.y &&
      anchor.z === current.anchor.z
    )
      return
    setPlacement({ ...current, anchor })
  }

  // ---------------------------------------------------------------------------
  // Pointer input
  // ---------------------------------------------------------------------------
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
    if (placement() || gesture()) {
      overlays.setCursor(null, null)
    } else {
      if (!pointerIsDragging(pointerPhase)) tool().pointerMove?.(pointer, false)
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
    if (placement()) followPointer(event)
    if (!pointerIsDragging(pointerPhase)) scheduleHover()
  }

  function onCanvasPointerLeave() {
    if (pointerIsDragging(pointerPhase)) return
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
    pointerPhase = endPointerDrag(pointerPhase)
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
    if (pointerIsDragging(pointerPhase)) return
    viewport()?.focus({ preventScroll: true })
    lastPointer = event
    if (navigation?.pointerDown(event)) return
    if (event.button !== 0) return
    event.preventDefault()
    const currentPlacement = placement()
    if (currentPlacement) {
      if (!currentPlacement.follow) {
        // A locked placement follows the pointer again on click.
        const following = { ...currentPlacement, follow: true }
        setPlacement(following)
        followPointer(event, following)
        return
      }
      void commitPlacement(event.shiftKey)
      return
    }
    if (!editable() && options.inspect) {
      const pointer = sample(event)
      if (pointer && options.inspect.click(pointer)) {
        renderer?.requestRender()
        return
      }
    }
    if (!editable() && persisted.tool !== 'select' && persisted.tool !== 'pick') {
      notify(source.loading() ?? 'This document is read-only.', 'error')
      return
    }
    const pointer = sample(event)
    if (!pointer) return
    pointerPhase = beginPointerDrag(pointerPhase)
    dragPointer = event.pointerId
    window.addEventListener('pointermove', onWindowPointerMove)
    window.addEventListener('pointerup', onWindowPointerUp)
    window.addEventListener('pointercancel', onWindowPointerCancel)
    tool().pointerDown?.(pointer)
    renderer?.requestRender()
  }

  function onNavigationClick(button: 1 | 2, event: PointerEvent) {
    if (placement() && button === 2) {
      cancelPlacement()
      return
    }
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
    if (!navigation) return
    event.preventDefault()
    if (event.altKey && persisted.tool === 'brush') {
      adjustBrush(event.deltaY < 0 ? 1 : -1)
      return
    }
    navigation.wheel(event)
    scheduleHover()
  }

  // ---------------------------------------------------------------------------
  // Keyboard
  // ---------------------------------------------------------------------------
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
    if (placement()) {
      const step = event.shiftKey ? 8 : 1
      const nudges: Record<string, Cell> = {
        arrowleft: { x: -step, y: 0, z: 0 },
        arrowright: { x: step, y: 0, z: 0 },
        arrowup: { x: 0, y: 0, z: -step },
        arrowdown: { x: 0, y: 0, z: step },
        pageup: { x: 0, y: step, z: 0 },
        pagedown: { x: 0, y: -step, z: 0 }
      }
      const plain = !event.ctrlKey && !event.metaKey
      let handled = true
      if (key === 'escape') cancelPlacement()
      else if (key === 'enter') void commitPlacement()
      else if (key === 'r' && plain) transformPlacement('rotate')
      else if (key === 'x' && event.shiftKey && plain) transformPlacement('mirrorX')
      else if (key === 'z' && event.shiftKey && plain) transformPlacement('mirrorZ')
      else if (nudges[key]) nudgePlacement(nudges[key]!)
      else handled = false
      if (handled) {
        event.preventDefault()
        event.stopPropagation()
        return
      }
    }
    if (navigation?.keyDown(event)) {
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
      if (persisted.selection) {
        setSelection(null)
        event.preventDefault()
      }
      return
    }
    if (key === 'enter') {
      if (tool().confirm?.()) event.preventDefault()
      return
    }
    if ((key === 'delete' || key === 'backspace') && persisted.selection) {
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
    navigation?.keyUp(event)
  }

  function onBlur() {
    navigation?.blur()
  }

  // ---------------------------------------------------------------------------
  // Camera
  // ---------------------------------------------------------------------------
  const TOUCH_HINT_KEY = 'salp.voxelStudio.touchHintShown'
  function announceTouchInput() {
    setTouchInput(true)
    try {
      if (window.localStorage.getItem(TOUCH_HINT_KEY)) return
      window.localStorage.setItem(TOUCH_HINT_KEY, '1')
    } catch {
      return
    }
    notify(
      'Trackpad or Magic Mouse detected: scroll orbits, Shift+scroll pans, pinch or ⌘+scroll zooms. Change it under the mouse icon.'
    )
  }

  /** Navigation gizmo drags (orbit, pan, zoom) for devices without a middle button. */
  function beginNavDrag(kind: 'orbit' | 'pan' | 'zoom', event: PointerEvent) {
    navigation?.beginDrag(event, kind, (event.currentTarget as Element) ?? undefined, true)
  }

  function setSpeed(value: number) {
    navigation?.setSpeed(value)
  }

  function setView(next: CameraView) {
    if (!navigation) return
    navigation.setView(next)
    writeView(next)
    updateGrid()
    scheduleHover()
  }

  function frameAll(nextView?: CameraView) {
    const bounds = source.contentBounds() ?? (source.kind === 'structure' ? source.limits() : null)
    if (!navigation) return
    if (bounds) navigation.frameBox(bounds, nextView)
    else navigation.focus({ x: 0.5, y: source.planeY() + 1, z: 0.5 }, 24)
    updateGrid()
  }

  function frameSelection() {
    if (!navigation) return
    if (persisted.selection) navigation.frameBox(persisted.selection)
    else {
      const current = hover()
      if (current) navigation.frameBox({ min: current.cell, max: current.cell })
      else frameAll()
    }
  }

  function frameBox(box: Box) {
    navigation?.frameBox(box)
  }

  let annotations: readonly StudioAnnotation[] = []
  function setAnnotations(items: readonly StudioAnnotation[]) {
    annotations = items
    overlays?.setAnnotations(items)
    renderer?.requestRender()
  }

  function goTo(cell: Cell) {
    navigation?.focus({ x: cell.x + 0.5, y: cell.y + 0.5, z: cell.z + 0.5 }, 16)
  }

  function saveCamera() {
    if (saveCameraTimer) clearTimeout(saveCameraTimer)
    saveCameraTimer = setTimeout(() => {
      if (navigation && framed) {
        const camera = navigation.snapshot()
        updatePersisted(draft => {
          draft.camera = camera
        })
      }
    }, 400)
  }

  function worldAtmosphere() {
    if (!options.world) return { fogColor: 0x1f2329, fogNear: 2000, fogFar: 4000 }
    const viewBlocks = options.worldViewBlocks?.() ?? 384
    const fogFar = Math.max(220, viewBlocks - 16)
    const fogNear = Math.max(80, Math.round(fogFar * 0.42))
    return { fogColor: 0xb7cfe8, fogNear, fogFar }
  }

  function updateGrid() {
    if (!overlays) return
    if (!persisted.grid) {
      overlays.setGrid(null)
      return
    }
    if (source.kind === 'structure') {
      const limits = source.limits()
      overlays.setGrid({
        minX: limits.min.x,
        maxX: limits.max.x + 1,
        minZ: limits.min.z,
        maxZ: limits.max.z + 1,
        y: limits.min.y
      })
    } else {
      const target = navigation?.snapshot().target ?? { x: 0, y: 0, z: 0 }
      const cx = Math.floor(target.x / WORLD_CHUNK_AXIS) * WORLD_CHUNK_AXIS
      const cz = Math.floor(target.z / WORLD_CHUNK_AXIS) * WORLD_CHUNK_AXIS
      overlays.setGrid({
        minX: cx - 48,
        maxX: cx + 64,
        minZ: cz - 48,
        maxZ: cz + 64,
        y: source.planeY()
      })
    }
    renderer?.requestRender()
  }

  // ---------------------------------------------------------------------------
  // Lifecycle
  // ---------------------------------------------------------------------------
  function updateSourceCamera(now: number) {
    if (!navigation || !source.update) return
    const position = navigation.position
    if (
      lastSourcePosition &&
      position.x === lastSourcePosition.x &&
      position.y === lastSourcePosition.y &&
      position.z === lastSourcePosition.z
    )
      return
    lastUpdate = now
    lastSourcePosition = position
    source.update(position)
  }

  let wasMoving = false
  function onFrame(delta: number): boolean {
    const moving = navigation?.frame(delta) ?? false
    overlays?.beforeRender()
    const now = performance.now()
    // The on-demand renderer stops after navigation settles. Always admit its
    // final changed pose, even if the last moving update was less than 200ms ago.
    if (!moving || now - lastUpdate > 200) updateSourceCamera(now)
    if (wasMoving && !moving && !pointerIsDragging(pointerPhase)) scheduleHover()
    wasMoving = moving
    return moving
  }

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
    if (studioIsDisposed(lifecycle)) {
      renderer.dispose()
      return
    }
    overlays = createOverlays(renderer)
    overlays.setAnnotations(annotations)
    navigation = createNavigation({
      prefs: () => navPrefs,
      renderer,
      canvas: element,
      pointAt,
      onChange: () => {
        writeSpeed(navigation?.speed ?? speed())
        if (navigation) {
          const { yaw, pitch } = navigation
          if (orientation().yaw !== yaw || orientation().pitch !== pitch)
            setOrientation({ yaw, pitch })
          writeView(navigation.view)
          if (navigation.touchInput && !touchInput()) announceTouchInput()
        }
        saveCamera()
        renderer?.requestRender()
        if (!pointerIsDragging(pointerPhase) && !navigation?.moving) scheduleHover()
      },
      onGestureChange: value => {
        setGesture(value)
        if (!value) updateGrid()
      },
      onClick: onNavigationClick
    })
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
    if (navigation.restore(persisted.camera)) {
      framed = true
    }
    tryInitialFrame()
    // A restored stationary camera may render only once, before the periodic
    // streaming throttle permits an update. Admit its position explicitly.
    updateSourceCamera(performance.now())
    syncSelectionOverlay()
    updateGrid()
    if (source.kind === 'structure') overlays.setBounds(source.limits())
    setReady(true)
    renderer.requestRender()
  }

  function preventContextMenu(event: Event) {
    event.preventDefault()
  }

  function tryInitialFrame() {
    if (framed || !navigation || source.loading()) return
    framed = true
    frameAll()
  }

  function syncSelectionOverlay() {
    overlays?.setSelection(persisted.selection, { handles: persisted.tool === 'select' })
    renderer?.requestRender()
  }

  const cleanup: Array<() => void> = []

  if (source.historyGeneration) {
    createEffect(source.historyGeneration, () => {
      updatePersisted(draft => {
        draft.history = { entries: [], index: 0 }
      })
    })
  }

  createEffect(
    () => JSON.stringify(persisted.selection),
    () => untrack(syncSelectionOverlay),
    { defer: true }
  )
  createEffect(
    () => persisted.tool,
    tool =>
      untrack(() => {
        syncSelectionOverlay()
        if (tool !== 'brush' && hint()?.startsWith('Brush radius')) writeHint(null)
      }),
    { defer: true }
  )
  // The one place that redraws a placement, so it never shows the one before.
  createEffect(
    () => [placement(), persisted.options.paste.includeAir],
    () => untrack(renderGhost),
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
      icons.clear()
      missing.clear()
      renderer?.refreshMaterials()
      setColorRevision(previous => previous + 1)
    },
    { defer: true }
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
    lifecycle = disposeStudio(lifecycle)
    endDrag()
    if (navigation && framed) {
      const camera = navigation.snapshot()
      updatePersisted(draft => {
        draft.camera = camera
      })
    }
    if (hoverFrame !== null) cancelAnimationFrame(hoverFrame)
    if (saveCameraTimer) clearTimeout(saveCameraTimer)
    for (const run of cleanup.splice(0)) run()
    detachSource?.()
    regionUploads?.dispose()
    navigation?.dispose()
    overlays?.dispose()
    renderer?.dispose()
    icons.clear()
    textures.dispose()
    renderer = null
  })

  return {
    // refs
    orientation,
    touchInput,
    navPrefs,
    updateNavigationPrefs,
    beginNavDrag,
    setSpeed,
    setCanvas,
    viewport,
    setViewport,
    ready,
    /** For a view that nobody sees. The next frame takes the memory again. */
    rest: () => renderer?.rest(),
    heldBytes: () => renderer?.heldBytes() ?? 0,
    stats,
    missing: missing.list,
    hover,
    hint,
    gesture,
    view,
    speed,
    busy,
    placement,
    setPlacement,
    hasClipboard,
    persisted,
    updatePersisted,
    activeBlock,
    selectionSize,
    editable,
    icons,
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
      ...snapshotState(),
      ...(navigation && framed ? { camera: navigation.snapshot() } : {})
    }),
    jumpHistory,
    setView,
    frameAll,
    frameSelection,
    frameBox,
    setAnnotations,
    goTo,
    onWheel,
    onKeyDown,
    onKeyUp,
    onBlur,
    notify,
    selectAll: () => {
      if (source.kind === 'structure') setSelection(source.limits())
    }
  }
}

export type VoxelStudio = ReturnType<typeof createVoxelStudio>
