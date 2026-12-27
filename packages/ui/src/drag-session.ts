import { createSignal } from 'solid-js'
import { startDragCopy, type DragPoint } from './drag-copy'

/** Where the pointer is, and the element under it. */
export type DropPoint = DragPoint & { el: Element }
export type DropTarget<T, Hint = unknown> = {
  /**
   * What dropping `payload` here would do, or `undefined` when this target doesn't take it at this
   * point, so the target around it is asked instead.
   */
  over(payload: T, point: DropPoint): Hint | undefined
  drop(payload: T, hint: Hint, point: DropPoint): void
  /** The pointer moved to another target, or the drag ended. */
  leave?(): void
}
export type DragSession<T> = ReturnType<typeof createDragSession<T>>

const TARGET = Symbol('drop target')
type Bound<T> = Element & { [TARGET]?: DropTarget<T> }

/**
 * One in-page drag-and-drop protocol across independent surfaces, on ui-sdk's pointer drag: a copy
 * follows the pointer, scrollers near it scroll, Escape cancels, and the innermost bound target
 * that takes the payload where the pointer is gets the drop.
 */
export function createDragSession<T>() {
  const [active, setActive] = createSignal<T | null>(null)
  let current: DropTarget<T> | undefined
  const find = (payload: T, at: DragPoint) => {
    const hit = document.elementFromPoint(at.x, at.y)
    for (let el = hit as Bound<T> | null; el; el = el.parentElement as Bound<T> | null) {
      const target = el[TARGET]
      const hint = hit && target?.over(payload, { ...at, el: hit })
      if (target && hint !== undefined) return { target, hint, point: { ...at, el: hit! } }
    }
    return undefined
  }
  const settle = (next: typeof current) => {
    if (current && current !== next) current.leave?.()
    current = next
  }
  return {
    /** The payload being dragged, once the press has moved far enough to be a drag. */
    active,
    /** Makes an element a drop target until the returned cleanup runs. */
    bindTarget(el: Element, target: DropTarget<T, any>) {
      const bound = el as Bound<T>
      bound[TARGET] = target
      return () => {
        if (bound[TARGET] === target) delete bound[TARGET]
        if (current === target) settle(undefined)
      }
    },
    /** Follows a press on `source` as a drag of `payload`; `onEnd` runs after a drag that started. */
    start(
      down: PointerEvent,
      payload: T,
      options: { source: HTMLElement; onEnd?(dropped: boolean): void }
    ) {
      let started = false
      const end = (dropped: boolean) => {
        settle(undefined)
        if (!started) return
        setActive(null)
        options.onEnd?.(dropped)
      }
      return startDragCopy(down, {
        source: options.source,
        onStart: () => {
          started = true
          setActive(() => payload)
        },
        onMove: at => {
          const hit = find(payload, at)
          settle(hit?.target)
          return !!hit
        },
        onDrop: at => {
          const hit = find(payload, at)
          settle(undefined)
          hit?.target.drop(payload, hit.hint, hit.point)
          end(!!hit)
        },
        onCancel: () => end(false)
      })
    }
  }
}
