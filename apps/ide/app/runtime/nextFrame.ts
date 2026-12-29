import { createEffect, createSignal, untrack, type Accessor } from '@solidjs/signals'

/**
 * Follows a value in the frame after the one that shows it. Use it for what is next to the thing
 * that the user looks at, so that this comes first. Of several changes in a row, only the last
 * one arrives.
 */
export function inNextFrame<T>(source: Accessor<T>): Accessor<T> {
  if (typeof requestAnimationFrame !== 'function') return source
  const [value, setValue] = createSignal<T>(untrack(source) as Exclude<T, Function>)
  createEffect(source, next => {
    let timer: ReturnType<typeof setTimeout> | undefined
    // The callback still belongs to the first frame. A task that it starts comes after it.
    const frame = requestAnimationFrame(() => {
      timer = setTimeout(() => setValue(() => next))
    })
    return () => {
      cancelAnimationFrame(frame)
      clearTimeout(timer)
    }
  })
  return value
}
