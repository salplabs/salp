import { vi } from 'vitest'
import { salpDrag, type SalpDragPayload } from '../drag'

const frame = () => new Promise(resolve => requestAnimationFrame(resolve))

/**
 * Drags `payload` from `source` onto `target` through the workbench drag session, as a pointer
 * would: jsdom has no layout, so the element under the pointer is `target`.
 */
export async function dragOnto(
  payload: SalpDragPayload,
  target: Element,
  options: { x?: number; y?: number; source?: HTMLElement; release?: boolean } = {}
) {
  const source = options.source ?? document.body.appendChild(document.createElement('div'))
  const x = options.x ?? 40
  const y = options.y ?? 10
  const at = { clientX: x, clientY: y, pointerId: 1, button: 0, buttons: 1, isPrimary: true }
  const fromPoint = vi.spyOn(document, 'elementFromPoint').mockReturnValue(target)
  try {
    source.addEventListener('pointerdown', event => salpDrag.start(event, payload, { source }), {
      once: true
    })
    source.dispatchEvent(
      new PointerEvent('pointerdown', { ...at, clientX: x - 30, bubbles: true, cancelable: true })
    )
    document.dispatchEvent(new PointerEvent('pointermove', { ...at, bubbles: true }))
    await frame()
    await frame()
    if (options.release === false) return
    document.dispatchEvent(new PointerEvent('pointerup', { ...at, buttons: 0, bubbles: true }))
    await frame()
  } finally {
    fromPoint.mockRestore()
    if (!options.source) source.remove()
  }
}
