import type * as Three from '@salplabs/scene'
import type { VoxelRenderer } from './voxelRenderer'
import { boxSize, type Box, type CameraView, type Cell } from './studioTypes'
import {
  createWheelClassifier,
  readNavigationPrefs,
  wheelPixels,
  type NavigationPrefs
} from './navigationInputModel'

export type CameraSnapshot = {
  view: CameraView
  position: Cell
  yaw: number
  pitch: number
  target: Cell
  /** Orthographic half height in blocks. */
  zoom: number
  speed: number
}

export type NavigationGesture = 'look' | 'orbit' | 'pan' | 'zoom' | null

type Pose = { position: Cell; yaw: number; pitch: number; target: Cell; zoom: number }

const LOOK_SENSITIVITY = 0.0028
const ORBIT_SENSITIVITY = 0.0065
const CLICK_SLOP = 4
/** Plan-view camera distance from its target along the view axis. */
const PLAN_DISTANCE = 400
const MIN_SPEED = 2
const MAX_SPEED = 400
const TRANSITION_SECONDS = 0.28
const PITCH_LIMIT = Math.PI / 2 - 0.01
const FLY_KEYS = new Set([
  'KeyW',
  'KeyA',
  'KeyS',
  'KeyD',
  'KeyQ',
  'KeyE',
  'Space',
  'ShiftLeft',
  'ShiftRight'
])

const PLAN_ANGLES: Record<Exclude<CameraView, 'perspective'>, { yaw: number; pitch: number }> = {
  top: { yaw: 0, pitch: -Math.PI / 2 + 1e-4 },
  front: { yaw: 0, pitch: 0 },
  side: { yaw: Math.PI / 2, pitch: 0 }
}

function lerp(a: number, b: number, t: number) {
  return a + (b - a) * t
}

/** Shortest-path angle interpolation. */
function lerpAngle(a: number, b: number, t: number) {
  let delta = (b - a) % (Math.PI * 2)
  if (delta > Math.PI) delta -= Math.PI * 2
  if (delta < -Math.PI) delta += Math.PI * 2
  return a + delta * t
}

function ease(t: number) {
  return 1 - (1 - t) ** 3
}

/**
 * Camera navigation shared by both studios. It works with a three-button
 * mouse, a trackpad, a Magic Mouse and a one-button mouse:
 *
 * - Right drag: look around; WASD/E/Q fly (Shift descends) and the wheel sets speed.
 * - Middle drag or Alt+left drag: orbit the point under the pointer, or the
 *   framed box until the camera moves elsewhere.
 *   Shift+middle or Alt+Shift+left drag: pan. Alt+Cmd/Ctrl+left drag: zoom.
 * - Wheel: zoom to the pointer. Touch surfaces scroll to orbit (configurable),
 *   Shift pans, and pinch or Cmd/Ctrl+scroll zooms.
 * A right or middle click without movement is reported to the active tool.
 */
export function createNavigation(options: {
  renderer: VoxelRenderer
  canvas: HTMLCanvasElement
  /** World point under the pointer, used as orbit pivot and zoom focus. */
  pointAt: (clientX: number, clientY: number) => Cell | null
  onChange: () => void
  onGestureChange?: (gesture: NavigationGesture) => void
  onClick?: (button: 1 | 2, event: PointerEvent) => void
  prefs?: () => NavigationPrefs
}) {
  const { renderer, canvas } = options
  const prefs = options.prefs ?? readNavigationPrefs
  const three = renderer.three
  const classifier = createWheelClassifier(prefs)
  let view: CameraView = 'perspective'
  let yaw = -Math.PI / 4
  let pitch = -0.5
  let target: Cell = { x: 0, y: 0, z: 0 }
  let speed = 18
  let zoom = 16
  const pressed = new Set<string>()
  const velocity = new three.Vector3()
  let gesture: NavigationGesture = null
  let pointerId: number | null = null
  let button = -1
  let startX = 0
  let startY = 0
  let lastX = 0
  let lastY = 0
  let moved = false
  let pivot: Cell = target
  /**
   * Center of the last framed box, until the camera moves elsewhere. The ray
   * through the middle of a framed scene can miss every block or stop at its
   * near side, so orbiting does not look there.
   */
  let framed: Cell | null = null
  let transition: { from: Pose; to: Pose; elapsed: number; endView: CameraView } | null = null
  let pendingZoom: { amount: number; clientX: number; clientY: number } | null = null
  /** Perspective pose kept while a plan view is open, restored on return. */
  let perspectivePose: Pose | null = null

  const perspective = renderer.perspective
  const orthographic = renderer.orthographic

  function camera(): Three.PerspectiveCamera | Three.OrthographicCamera {
    return renderer.camera
  }

  function forwardFor(yawValue: number, pitchValue: number): Three.Vector3 {
    return new three.Vector3(0, 0, -1).applyEuler(new three.Euler(pitchValue, yawValue, 0, 'YXZ'))
  }

  function forward(): Three.Vector3 {
    return forwardFor(yaw, pitch)
  }

  function pose(): Pose {
    const position = perspective.position
    return {
      position: { x: position.x, y: position.y, z: position.z },
      yaw,
      pitch,
      target: { ...target },
      zoom
    }
  }

  function applyPose(next: Pose) {
    perspective.position.set(next.position.x, next.position.y, next.position.z)
    yaw = next.yaw
    pitch = next.pitch
    target = { ...next.target }
    zoom = next.zoom
  }

  function sync() {
    for (const object of [perspective, orthographic]) {
      object.rotation.order = 'YXZ'
      object.rotation.set(pitch, yaw, 0)
    }
    perspective.updateMatrixWorld()
    if (view !== 'perspective') {
      orthographic.position.copy(perspective.position)
      const aspect = renderer.size.width / Math.max(1, renderer.size.height)
      orthographic.top = zoom
      orthographic.bottom = -zoom
      orthographic.left = -zoom * aspect
      orthographic.right = zoom * aspect
      orthographic.updateProjectionMatrix()
      orthographic.updateMatrixWorld()
    }
    options.onChange()
  }

  function setGesture(next: NavigationGesture) {
    if (gesture === next) return
    gesture = next
    options.onGestureChange?.(next)
  }

  function anglesToward(from: Cell, point: Cell): { yaw: number; pitch: number } | null {
    const direction = new three.Vector3(point.x - from.x, point.y - from.y, point.z - from.z)
    if (direction.lengthSq() < 1e-6) return null
    direction.normalize()
    return {
      yaw: Math.atan2(-direction.x, -direction.z),
      pitch: Math.asin(Math.max(-1, Math.min(1, direction.y)))
    }
  }

  /** Distance at which the perspective camera shows `halfHeight` blocks. */
  function perspectiveDistance(halfHeight: number) {
    return halfHeight / Math.tan((perspective.fov * Math.PI) / 360)
  }

  /** Animate to a pose, or jump when smoothing is off. */
  function animateTo(to: Pose, endView: CameraView = view) {
    pendingZoom = null
    if (!prefs().smooth) {
      applyPose(to)
      finishView(endView)
      sync()
      return
    }
    // Interpolate in perspective; plan projections switch on at the end.
    if (view !== 'perspective') {
      view = 'perspective'
      renderer.setOrthographic(false)
      const from = pose()
      const back = forward().multiplyScalar(-perspectiveDistance(zoom))
      from.position = { x: target.x + back.x, y: target.y + back.y, z: target.z + back.z }
      applyPose(from)
    }
    transition = { from: pose(), to, elapsed: 0, endView }
    sync()
  }

  function finishView(endView: CameraView) {
    view = endView
    renderer.setOrthographic(endView !== 'perspective')
    if (endView !== 'perspective') {
      const back = forward().multiplyScalar(-PLAN_DISTANCE)
      perspective.position.set(target.x + back.x, target.y + back.y, target.z + back.z)
    }
  }

  function stepTransition(delta: number): boolean {
    if (!transition) return false
    transition.elapsed += delta
    const t = ease(Math.min(1, transition.elapsed / TRANSITION_SECONDS))
    const { from, to } = transition
    applyPose({
      position: {
        x: lerp(from.position.x, to.position.x, t),
        y: lerp(from.position.y, to.position.y, t),
        z: lerp(from.position.z, to.position.z, t)
      },
      yaw: lerpAngle(from.yaw, to.yaw, t),
      pitch: lerp(from.pitch, to.pitch, t),
      target: {
        x: lerp(from.target.x, to.target.x, t),
        y: lerp(from.target.y, to.target.y, t),
        z: lerp(from.target.z, to.target.z, t)
      },
      zoom: lerp(from.zoom, to.zoom, t)
    })
    if (transition.elapsed >= TRANSITION_SECONDS) {
      applyPose(to)
      finishView(transition.endView)
      transition = null
    }
    sync()
    return true
  }

  function cancelTransition() {
    if (!transition) return
    finishView(view)
    transition = null
  }

  function setView(next: CameraView) {
    cancelTransition()
    if (next === view) return
    if (next === 'perspective') {
      const restored = perspectivePose
      perspectivePose = null
      if (restored) {
        // Carry over panning done in the plan view.
        animateTo(
          {
            ...restored,
            position: {
              x: restored.position.x + target.x - restored.target.x,
              y: restored.position.y + target.y - restored.target.y,
              z: restored.position.z + target.z - restored.target.z
            },
            target: { ...target }
          },
          'perspective'
        )
      } else {
        const back = forward().multiplyScalar(-perspectiveDistance(zoom))
        animateTo(
          {
            ...pose(),
            position: { x: target.x + back.x, y: target.y + back.y, z: target.z + back.z }
          },
          'perspective'
        )
      }
      return
    }
    if (view === 'perspective') perspectivePose = pose()
    const angles = PLAN_ANGLES[next]
    // Keep the visible size: the plan zoom matches the current distance.
    const distance = Math.max(
      4,
      Math.hypot(
        perspective.position.x - target.x,
        perspective.position.y - target.y,
        perspective.position.z - target.z
      )
    )
    const nextZoom =
      view === 'perspective'
        ? Math.max(3, distance * Math.tan((perspective.fov * Math.PI) / 360))
        : zoom
    const back = forwardFor(angles.yaw, angles.pitch).multiplyScalar(-perspectiveDistance(nextZoom))
    animateTo(
      {
        position: { x: target.x + back.x, y: target.y + back.y, z: target.z + back.z },
        yaw: angles.yaw,
        pitch: angles.pitch,
        target: { ...target },
        zoom: nextZoom
      },
      next
    )
  }

  /** Fit a box in view, keeping the current direction. */
  function frameBox(box: Box, nextView: CameraView = view) {
    cancelTransition()
    const size = boxSize(box)
    const center = {
      x: (box.min.x + box.max.x + 1) / 2,
      y: (box.min.y + box.max.y + 1) / 2,
      z: (box.min.z + box.max.z + 1) / 2
    }
    framed = center
    const radius = Math.max(2, Math.hypot(size.x, size.y, size.z) / 2)
    const endView = nextView
    const angles =
      endView === 'perspective'
        ? view === 'perspective'
          ? { yaw, pitch }
          : (perspectivePose ?? { yaw: -Math.PI / 4, pitch: -0.5 })
        : PLAN_ANGLES[endView]
    if (endView === 'perspective') perspectivePose = null
    else if (view === 'perspective') perspectivePose = pose()
    const fov = (perspective.fov * Math.PI) / 180
    const aspect = renderer.size.width / Math.max(1, renderer.size.height)
    const fit =
      (radius / Math.sin(Math.min(fov, 2 * Math.atan(Math.tan(fov / 2) * aspect)) / 2)) * 1.05
    const nextZoom = Math.max(4, radius * 1.15)
    const distance = endView === 'perspective' ? fit : perspectiveDistance(nextZoom)
    const back = forwardFor(angles.yaw, angles.pitch).multiplyScalar(-distance)
    if (endView === 'perspective') speed = Math.max(MIN_SPEED, Math.min(MAX_SPEED, fit * 0.6))
    animateTo(
      {
        position: { x: center.x + back.x, y: center.y + back.y, z: center.z + back.z },
        yaw: angles.yaw,
        pitch: angles.pitch,
        target: center,
        zoom: nextZoom
      },
      endView
    )
  }

  /** Point the camera at `point` from `distance` along the current direction. */
  function focus(point: Cell, distance = 12) {
    cancelTransition()
    framed = null
    const back = forward().multiplyScalar(
      view === 'perspective' ? -distance : -perspectiveDistance(zoom)
    )
    animateTo(
      {
        ...pose(),
        position: { x: point.x + back.x, y: point.y + back.y, z: point.z + back.z },
        target: { ...point }
      },
      view
    )
  }

  /** What a drag or scroll that starts here turns around, or moves with. */
  function pivotAt(kind: NavigationGesture, clientX: number, clientY: number): Cell {
    return (kind === 'orbit' && framed) || (options.pointAt(clientX, clientY) ?? target)
  }

  function orbit(deltaX: number, deltaY: number) {
    cancelTransition()
    if (view !== 'perspective') {
      // Leaving a plan view by orbiting keeps the visible size.
      const back = forward().multiplyScalar(-perspectiveDistance(zoom))
      perspective.position.set(target.x + back.x, target.y + back.y, target.z + back.z)
      view = 'perspective'
      perspectivePose = null
      renderer.setOrthographic(false)
    }
    const invert = prefs().invertOrbit ? -1 : 1
    const sensitivity = ORBIT_SENSITIVITY * prefs().sensitivity * invert
    const x = perspective.position.x - pivot.x,
      y = perspective.position.y - pivot.y,
      z = perspective.position.z - pivot.z
    const length = Math.sqrt(x * x + y * y + z * z)
    const theta = Math.atan2(x, z) - deltaX * sensitivity
    const polar = length ? Math.acos(Math.max(-1, Math.min(1, y / length))) : 0
    const phi = Math.max(0.02, Math.min(Math.PI - 0.02, polar - deltaY * sensitivity))
    const radius = Math.max(0.5, length)
    const r = radius * Math.sin(phi)
    perspective.position.set(
      pivot.x + r * Math.sin(theta),
      pivot.y + radius * Math.cos(phi),
      pivot.z + r * Math.cos(theta)
    )
    const angles = anglesToward(perspective.position, pivot)
    if (angles) {
      yaw = angles.yaw
      pitch = angles.pitch
    }
    target = { ...pivot }
  }

  function pan(deltaX: number, deltaY: number) {
    cancelTransition()
    framed = null
    const current = camera()
    const unitsPerPixel =
      view === 'perspective'
        ? (2 *
            Math.max(
              1,
              perspective.position.distanceTo(new three.Vector3(pivot.x, pivot.y, pivot.z))
            ) *
            Math.tan((perspective.fov * Math.PI) / 360)) /
          Math.max(1, renderer.size.height)
        : (2 * zoom) / Math.max(1, renderer.size.height)
    const offset = new three.Vector3(
      -deltaX * unitsPerPixel,
      deltaY * unitsPerPixel,
      0
    ).applyQuaternion(current.quaternion)
    perspective.position.add(offset)
    target = { x: target.x + offset.x, y: target.y + offset.y, z: target.z + offset.z }
    pivot = { x: pivot.x + offset.x, y: pivot.y + offset.y, z: pivot.z + offset.z }
  }

  /** Zoom toward a screen point; positive amounts move closer. */
  function zoomAt(clientX: number, clientY: number, amount: number) {
    // Moving closer singles out the point under the pointer.
    if (amount > 0) framed = null
    if (view === 'perspective') {
      const focusPoint = options.pointAt(clientX, clientY)
      const ray = renderer.screenRay(clientX, clientY)
      const distance = focusPoint
        ? Math.hypot(
            focusPoint.x - perspective.position.x,
            focusPoint.y - perspective.position.y,
            focusPoint.z - perspective.position.z
          )
        : Math.max(
            speed * 2,
            Math.hypot(
              target.x - perspective.position.x,
              target.y - perspective.position.y,
              target.z - perspective.position.z
            )
          )
      // Move a fraction of the distance so zoom slows down near surfaces and
      // never passes through the point under the pointer.
      const step = Math.min(distance * 0.85, distance * (1 - Math.exp(-amount * 0.0018)))
      perspective.position.addScaledVector(
        new three.Vector3(ray.direction.x, ray.direction.y, ray.direction.z),
        step
      )
      if (focusPoint) target = focusPoint
    } else {
      const before = renderer.screenRay(clientX, clientY).origin
      zoom = Math.max(1.5, Math.min(2000, zoom * Math.exp(-amount * 0.0015)))
      sync()
      const after = renderer.screenRay(clientX, clientY).origin
      perspective.position.x += before.x - after.x
      perspective.position.y += before.y - after.y
      perspective.position.z += before.z - after.z
    }
    sync()
  }

  function onPointerMove(event: PointerEvent) {
    if (event.pointerId !== pointerId) return
    const deltaX = event.clientX - lastX
    const deltaY = event.clientY - lastY
    lastX = event.clientX
    lastY = event.clientY
    if (!moved && Math.hypot(event.clientX - startX, event.clientY - startY) > CLICK_SLOP) {
      moved = true
      if (button === 2) setGesture('look')
    }
    if (!moved) return
    if (gesture === 'look') {
      cancelTransition()
      if (view !== 'perspective') setView('perspective')
      framed = null
      const sensitivity = LOOK_SENSITIVITY * prefs().sensitivity
      yaw -= deltaX * sensitivity
      pitch = Math.max(-PITCH_LIMIT, Math.min(PITCH_LIMIT, pitch - deltaY * sensitivity))
      sync()
    } else if (gesture === 'orbit') {
      orbit(deltaX, deltaY)
      sync()
    } else if (gesture === 'pan') {
      pan(deltaX, deltaY)
      sync()
    } else if (gesture === 'zoom') {
      zoomAt(startX, startY, -deltaY * 6)
    }
  }

  function endPointer(event: PointerEvent) {
    if (event.pointerId !== pointerId) return
    window.removeEventListener('pointermove', onPointerMove)
    window.removeEventListener('pointerup', endPointer)
    window.removeEventListener('pointercancel', endPointer)
    try {
      canvas.releasePointerCapture(event.pointerId)
    } catch {
      // The pointer may already be released.
    }
    const wasClick = !moved && event.type === 'pointerup'
    const released = button
    pointerId = null
    button = -1
    setGesture(null)
    // Shift only flies down while looking; release it with the gesture.
    pressed.delete('ShiftLeft')
    pressed.delete('ShiftRight')
    if (wasClick && (released === 1 || released === 2)) options.onClick?.(released, event)
  }

  /** Begin a drag gesture from any element (viewport or navigation gizmo). */
  function beginDrag(
    event: PointerEvent,
    kind: Exclude<NavigationGesture, null | 'look'>,
    element: Element = canvas,
    center = false
  ) {
    if (pointerId !== null) return
    pointerId = event.pointerId
    button = event.button
    startX = lastX = event.clientX
    startY = lastY = event.clientY
    moved = true
    const rect = canvas.getBoundingClientRect()
    const anchorX = center ? rect.left + rect.width / 2 : event.clientX
    const anchorY = center ? rect.top + rect.height / 2 : event.clientY
    if (kind === 'zoom') {
      startX = anchorX
      startY = anchorY
    }
    pivot = pivotAt(kind, anchorX, anchorY)
    setGesture(kind)
    try {
      element.setPointerCapture(event.pointerId)
    } catch {
      // Synthetic events cannot be captured.
    }
    window.addEventListener('pointermove', onPointerMove)
    window.addEventListener('pointerup', endPointer)
    window.addEventListener('pointercancel', endPointer)
    event.preventDefault()
  }

  /** Returns true when navigation takes the pointer. */
  function pointerDown(event: PointerEvent): boolean {
    if (pointerId !== null) return true
    if (event.button === 0 && event.altKey) {
      // One-button navigation: Alt orbits, Alt+Shift pans, Alt+Cmd/Ctrl zooms.
      beginDrag(event, event.metaKey || event.ctrlKey ? 'zoom' : event.shiftKey ? 'pan' : 'orbit')
      return true
    }
    if (event.button !== 1 && event.button !== 2) return false
    pointerId = event.pointerId
    button = event.button
    startX = lastX = event.clientX
    startY = lastY = event.clientY
    moved = false
    if (event.button === 2) {
      setGesture(null)
    } else {
      const kind = event.shiftKey ? 'pan' : 'orbit'
      pivot = pivotAt(kind, event.clientX, event.clientY)
      setGesture(kind)
    }
    canvas.setPointerCapture(event.pointerId)
    window.addEventListener('pointermove', onPointerMove)
    window.addEventListener('pointerup', endPointer)
    window.addEventListener('pointercancel', endPointer)
    event.preventDefault()
    return true
  }

  function looking(): boolean {
    return gesture === 'look'
  }

  function keyDown(event: KeyboardEvent): boolean {
    if (event.metaKey || event.ctrlKey || event.altKey) return false
    if (!FLY_KEYS.has(event.code)) return false
    // Shift descends only while looking; otherwise it is a tool modifier.
    if ((event.code === 'ShiftLeft' || event.code === 'ShiftRight') && !looking()) return false
    cancelTransition()
    pressed.add(event.code)
    event.preventDefault()
    options.onChange()
    return true
  }

  function keyUp(event: KeyboardEvent) {
    pressed.delete(event.code)
    options.onChange()
  }

  function wheel(event: WheelEvent): boolean {
    const pixels = wheelPixels(event)
    if (looking()) {
      speed = Math.max(MIN_SPEED, Math.min(MAX_SPEED, speed * Math.exp(-pixels.y * 0.002)))
      options.onChange()
      return true
    }
    cancelTransition()
    const { intent, device, started } = classifier.classify(event)
    if (intent === 'zoom') {
      // Pinch reports small deltas; scale them so pinching feels direct.
      const amount = -pixels.y * (event.ctrlKey ? 5 : 1)
      const smooth = prefs().smooth && device === 'wheel' && !event.ctrlKey
      if (smooth) {
        // Notched wheels jump; spread each notch over a few frames.
        pendingZoom = {
          amount: (pendingZoom?.amount ?? 0) + amount,
          clientX: event.clientX,
          clientY: event.clientY
        }
        options.onChange()
      } else {
        zoomAt(event.clientX, event.clientY, amount)
      }
      return true
    }
    if (started) pivot = pivotAt(intent, event.clientX, event.clientY)
    // The view follows the fingers, as it follows a drag.
    if (intent === 'pan') pan(-pixels.x, -pixels.y)
    else orbit(-pixels.x * 0.6, -pixels.y * 0.6)
    sync()
    return true
  }

  /** Advance animation and key movement; returns true while still moving. */
  function frame(deltaSeconds: number): boolean {
    let active = stepTransition(deltaSeconds)
    if (pendingZoom && deltaSeconds > 0) {
      const portion = 1 - Math.exp(-deltaSeconds * 18)
      const amount =
        Math.abs(pendingZoom.amount) < 1 ? pendingZoom.amount : pendingZoom.amount * portion
      zoomAt(pendingZoom.clientX, pendingZoom.clientY, amount)
      pendingZoom.amount -= amount
      if (Math.abs(pendingZoom.amount) < 0.5) pendingZoom = null
      active = true
    }
    const x = Number(pressed.has('KeyD')) - Number(pressed.has('KeyA'))
    const z = Number(pressed.has('KeyW')) - Number(pressed.has('KeyS'))
    const y =
      Number(pressed.has('KeyE') || pressed.has('Space')) -
      Number(pressed.has('KeyQ') || pressed.has('ShiftLeft') || pressed.has('ShiftRight'))
    const desired = new three.Vector3()
    const moveSpeed = view === 'perspective' ? speed : zoom * 1.5
    if (x || y || z) {
      framed = null
      if (view === 'perspective') {
        // Move horizontally like Minecraft creative flight.
        const length = Math.hypot(x, z) || 1
        desired.set(
          (-Math.sin(yaw) * z + Math.cos(yaw) * x) / length,
          y,
          (-Math.cos(yaw) * z - Math.sin(yaw) * x) / length
        )
      } else {
        desired.set(x, z, 0).applyQuaternion(orthographic.quaternion)
      }
      desired.multiplyScalar(moveSpeed)
    }
    if (deltaSeconds > 0 && (desired.lengthSq() > 0 || velocity.lengthSq() > 1e-4)) {
      // Ease in and out instead of starting and stopping instantly.
      const response = 1 - Math.exp(-deltaSeconds * (desired.lengthSq() > 0 ? 10 : 14))
      velocity.lerp(desired, response)
      if (desired.lengthSq() === 0 && velocity.length() < moveSpeed * 0.02) velocity.set(0, 0, 0)
      const step = velocity.clone().multiplyScalar(deltaSeconds)
      perspective.position.add(step)
      if (view !== 'perspective')
        target = { x: target.x + step.x, y: target.y + step.y, z: target.z + step.z }
      sync()
      active = true
    }
    return active || pressed.size > 0
  }

  function snapshot(): CameraSnapshot {
    const settled = transition ? transition.to : pose()
    return {
      view: transition?.endView ?? view,
      position: { ...settled.position },
      yaw: settled.yaw,
      pitch: settled.pitch,
      target: { ...settled.target },
      zoom: settled.zoom,
      speed
    }
  }

  function restore(value: Partial<CameraSnapshot> | null | undefined): boolean {
    if (!value?.position || !Number.isFinite(value.position.x)) return false
    framed = null
    applyPose({
      position: { ...value.position },
      yaw: Number(value.yaw) || 0,
      pitch: Number(value.pitch) || 0,
      target: value.target ? { ...value.target } : target,
      zoom: Number(value.zoom) || zoom
    })
    speed = Math.max(MIN_SPEED, Math.min(MAX_SPEED, Number(value.speed) || speed))
    view = value.view ?? 'perspective'
    renderer.setOrthographic(view !== 'perspective')
    sync()
    return true
  }

  function setSpeed(value: number) {
    speed = Math.max(MIN_SPEED, Math.min(MAX_SPEED, value))
    options.onChange()
  }

  function blur() {
    pressed.clear()
  }

  function dispose() {
    window.removeEventListener('pointermove', onPointerMove)
    window.removeEventListener('pointerup', endPointer)
    window.removeEventListener('pointercancel', endPointer)
  }

  sync()

  return {
    pointerDown,
    beginDrag,
    keyDown,
    keyUp,
    wheel,
    frame,
    setView,
    frameBox,
    focus,
    snapshot,
    restore,
    setSpeed,
    blur,
    dispose,
    get view() {
      return transition?.endView ?? view
    },
    get speed() {
      return speed
    },
    get yaw() {
      return yaw
    },
    get pitch() {
      return pitch
    },
    get touchInput() {
      return classifier.touchDetected || prefs().device === 'touch'
    },
    get position(): Cell {
      return { x: perspective.position.x, y: perspective.position.y, z: perspective.position.z }
    },
    get moving() {
      return pressed.size > 0 || !!transition || !!pendingZoom || velocity.lengthSq() > 1e-4
    }
  }
}

export type Navigation = ReturnType<typeof createNavigation>
