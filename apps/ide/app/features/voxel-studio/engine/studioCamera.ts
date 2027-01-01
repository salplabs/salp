import { createSignal, type StoreSetter } from '@solidjs/signals'
import { WORLD_CHUNK_AXIS } from '@salplabs/protocol'
import { createNavigation, type Navigation, type NavigationGesture } from './navigation'
import { createNavigationPreferences } from './navigationInput'
import type { Overlays } from './overlays'
import type { VoxelRenderer } from './voxelRenderer'
import type { VoxelStudioSource } from './studioSource'
import type { StudioPersistedState } from './studioState'
import type { Box, CameraView, Cell } from './studioTypes'
import { raycastVoxels, rayPlaneCell } from './voxelRaycast'

export function createStudioCamera(options: {
  source: Pick<
    VoxelStudioSource,
    'kind' | 'contentBounds' | 'limits' | 'loading' | 'planeY' | 'isSolid' | 'update'
  >
  persisted: Pick<StudioPersistedState, 'camera' | 'grid'>
  updatePersisted: StoreSetter<Omit<StudioPersistedState, 'selection'>>
  notify(message: string): void
  scheduleHover(): void
  dragging(): boolean
}) {
  const { source, persisted, updatePersisted, notify, scheduleHover } = options
  let navigation: Navigation | null = null
  let overlays: Overlays | null = null
  let requestRender: (() => void) | undefined
  const [gesture, setGesture] = createSignal<NavigationGesture>(null)
  const [orientation, setOrientation] = createSignal({ yaw: -Math.PI / 4, pitch: -0.5 })
  const [touchInput, setTouchInput] = createSignal(false)
  const preferences = createNavigationPreferences()
  const navPrefs = preferences.state,
    updateNavigationPrefs = preferences.update
  const [view, writeView] = createSignal<CameraView>('perspective')
  const [speed, writeSpeed] = createSignal(18)
  let saveCameraTimer: ReturnType<typeof setTimeout> | null = null
  let lastUpdate = 0
  let lastSourcePosition: Cell | null = null
  /** Until then the camera is not worth keeping: the next pane of the tab has to frame the content. */
  let framed = false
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

  function frameBox(box: Box) {
    navigation?.frameBox(box)
  }

  function goTo(cell: Cell) {
    navigation?.focus({ x: cell.x + 0.5, y: cell.y + 0.5, z: cell.z + 0.5 }, 16)
  }

  function saveCamera() {
    if (saveCameraTimer) clearTimeout(saveCameraTimer)
    saveCameraTimer = setTimeout(save, 400)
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
    requestRender?.()
  }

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
    if (wasMoving && !moving && !options.dragging()) scheduleHover()
    wasMoving = moving
    return moving
  }

  function connect(
    element: HTMLCanvasElement,
    renderer: VoxelRenderer,
    scene: Overlays,
    onNavigationClick: (button: 1 | 2, event: PointerEvent) => void
  ) {
    overlays = scene
    requestRender = renderer.requestRender
    function pointAt(clientX: number, clientY: number): Cell | null {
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
        renderer.requestRender()
        if (!options.dragging() && !navigation?.moving) scheduleHover()
      },
      onGestureChange: value => {
        setGesture(value)
        if (!value) updateGrid()
      },
      onClick: onNavigationClick
    })
  }
  function restore() {
    if (!navigation) return
    if (navigation.restore(persisted.camera)) {
      framed = true
    }
    tryInitialFrame()
    // A restored stationary camera may render only once, before the periodic
    // streaming throttle permits an update. Admit its position explicitly.
    updateSourceCamera(performance.now())
  }
  function tryInitialFrame() {
    if (framed || !navigation || source.loading()) return
    framed = true
    frameAll()
  }

  function save() {
    if (navigation && framed) {
      const camera = navigation.snapshot()
      updatePersisted(draft => {
        draft.camera = camera
      })
    }

    if (saveCameraTimer) clearTimeout(saveCameraTimer)
  }
  return {
    get navigation() {
      return navigation
    },
    connect,
    restore,
    save,
    transientState: () => (navigation && framed ? { camera: navigation.snapshot() } : {}),
    controls: {
      grid: () => persisted.grid,
      setGrid(value: boolean) {
        updatePersisted(draft => {
          draft.grid = value
        })
      },
      gesture,
      orientation,
      touchInput,
      navPrefs,
      updateNavigationPrefs,
      beginNavDrag,
      setSpeed,
      view,
      speed,
      frameBox,
      goTo,
      setView,
      frameAll
    },
    onFrame,
    updateGrid,
    tryInitialFrame
  }
}

export type StudioCamera = ReturnType<typeof createStudioCamera>['controls']
