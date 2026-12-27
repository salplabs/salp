import { untrack } from 'solid-js'
import { bindDrag, bindDragPreview, createAutoScroll, type DragPreview } from '@ui-sdk/core'

export type DragPoint = { x: number; y: number }
export type DragCopyOptions = {
  /** The element whose copy follows the pointer, like the row a handle belongs to. */
  source: HTMLElement
  /** The press moved far enough to be a drag, just before the copy appears. */
  onStart?(): void
  /** The pointer moved, or the page scrolled under it. Return `false` when nothing would take a drop there. */
  onMove(point: DragPoint): boolean | void
  onDrop(point: DragPoint): void
  /** The press ended without a drop: it never moved, Escape canceled it, or the browser took it over. */
  onCancel?(): void
}

/**
 * Drags a copy of an element from a press, through ui-sdk: a few pixels keep a click a click, the
 * copy gets `data-over` while it's over a valid target, scrollers near the pointer scroll, and
 * Escape cancels. Returns a function that ends it early, as canceled.
 */
export function startDragCopy(down: PointerEvent, options: DragCopyOptions) {
  const handle = down.currentTarget as HTMLElement
  const from = { x: down.clientX, y: down.clientY }
  let preview: DragPreview | undefined
  let last = from
  let done = false
  const report = () =>
    untrack(() => {
      const over = options.onMove(last) !== false
      preview?.el.toggleAttribute('data-over', over)
    })
  const scroll = createAutoScroll({
    edge: 40,
    speed: 12,
    ignore: () => preview?.el,
    onScroll: report
  })
  const finish = (point: DragPoint, canceled: boolean) => {
    // Ending it early after the press already ended changes nothing.
    if (done) return
    done = true
    scroll.stop()
    const started = !!preview
    preview?.remove()
    preview = undefined
    // The release after a drag still clicks whatever is under it, so that click is dropped.
    if (started) {
      const swallow = (event: MouseEvent) => event.stopPropagation()
      handle.ownerDocument.addEventListener('click', swallow, { capture: true, once: true })
      setTimeout(() => handle.ownerDocument.removeEventListener('click', swallow, true))
    }
    untrack(() => (started && !canceled ? options.onDrop(point) : options.onCancel?.()))
  }
  const stop = bindDrag(handle, down, {
    threshold: 4,
    cancelOnEscape: true,
    onStart: () => {
      untrack(() => options.onStart?.())
      preview = bindDragPreview(options.source, from)
    },
    onMove: sample => {
      last = { x: sample.x, y: sample.y }
      preview?.move(sample.x, sample.y)
      scroll.update(sample.x, sample.y)
      report()
    },
    onEnd: (end, canceled) => finish({ x: end.clientX, y: end.clientY }, canceled)
  })
  return () => {
    stop()
    finish(last, true)
  }
}
