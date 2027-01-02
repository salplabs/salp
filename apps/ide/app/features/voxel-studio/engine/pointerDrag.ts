/** Follow one pointer beyond the canvas until release or cancellation. */
export function createPointerDrag(
  move: (event: PointerEvent) => void,
  up: (event: PointerEvent) => void,
  cancel: () => void
) {
  let id: number | null = null
  let capture: Element | null = null

  function onMove(event: PointerEvent) {
    if (event.pointerId === id) move(event)
  }
  function onUp(event: PointerEvent) {
    if (event.pointerId === id) up(event)
  }
  function onCancel(event: PointerEvent) {
    if (event.pointerId === id) cancel()
  }

  function start(event: PointerEvent, element?: Element) {
    id = event.pointerId
    if (element) {
      try {
        element.setPointerCapture(id)
        capture = element
      } catch {
        // Window listeners still handle a pointer that cannot be captured.
      }
    }
    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', onUp)
    window.addEventListener('pointercancel', onCancel)
  }

  function end() {
    if (id === null) return
    window.removeEventListener('pointermove', onMove)
    window.removeEventListener('pointerup', onUp)
    window.removeEventListener('pointercancel', onCancel)
    try {
      capture?.releasePointerCapture(id)
    } catch {
      // The pointer may already be released.
    }
    capture = null
    id = null
  }
  return {
    start,
    end,
    get id() {
      return id
    }
  }
}
