import { createPointerDrag } from './pointerDrag'
import type { NavigationGesture } from './navigation'

const CLICK_SLOP = 4

/** Distinguish clicks from camera gestures and keep their origin until release. */
export function createNavigationPointer(options: {
  canvas: HTMLCanvasElement
  onGestureChange?: (gesture: NavigationGesture) => void
  onClick?: (button: 1 | 2, event: PointerEvent) => void
  start(kind: NavigationGesture, x: number, y: number): void
  move(gesture: NavigationGesture, dx: number, dy: number, x: number, y: number): void
  ended(): void
}) {
  const { canvas } = options
  let gesture: NavigationGesture = null
  const drag = createPointerDrag(onPointerMove, endPointer, endPointer)
  let click: 1 | 2 | null = null
  let startX = 0
  let startY = 0
  let lastX = 0
  let lastY = 0
  function setGesture(next: NavigationGesture) {
    if (gesture === next) return
    gesture = next
    options.onGestureChange?.(next)
  }

  function onPointerMove(event: PointerEvent) {
    const deltaX = event.clientX - lastX
    const deltaY = event.clientY - lastY
    lastX = event.clientX
    lastY = event.clientY
    if (click) {
      if (Math.hypot(event.clientX - startX, event.clientY - startY) <= CLICK_SLOP) return
      if (click === 2) setGesture('look')
      click = null
    }
    options.move(gesture, deltaX, deltaY, startX, startY)
  }

  function endPointer(event?: PointerEvent) {
    const released = click
    drag.end()
    click = null
    setGesture(null)
    options.ended()
    if (released && event) options.onClick?.(released, event)
  }

  function pointerDown(event: PointerEvent, gizmo?: 'orbit' | 'pan' | 'zoom'): boolean {
    if (drag.id !== null) return true
    let kind: Exclude<NavigationGesture, 'look'>
    if (gizmo) kind = gizmo
    else if (event.button === 0 && event.altKey) {
      kind = event.metaKey || event.ctrlKey ? 'zoom' : event.shiftKey ? 'pan' : 'orbit'
    } else if (event.button === 1 || event.button === 2) {
      click = event.button
      kind = click === 2 ? null : event.shiftKey ? 'pan' : 'orbit'
    } else return false

    startX = lastX = event.clientX
    startY = lastY = event.clientY
    if (kind) {
      const rect = gizmo ? canvas.getBoundingClientRect() : null
      const x = rect ? rect.left + rect.width / 2 : startX
      const y = rect ? rect.top + rect.height / 2 : startY
      if (kind === 'zoom') {
        startX = x
        startY = y
      }
      options.start(kind, x, y)
    }
    setGesture(kind)
    const element = gizmo && event.currentTarget instanceof Element ? event.currentTarget : canvas
    drag.start(event, element)
    event.preventDefault()
    return true
  }

  function looking(): boolean {
    return gesture === 'look'
  }

  return { pointerDown, looking, cancel: () => endPointer() }
}
