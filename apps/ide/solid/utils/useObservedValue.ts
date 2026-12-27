import { createEffect } from 'solid-js'

/** Metadata refreshes must not replace an unfinished field draft. */
export function useObservedValue<T>(
  source: () => T,
  reset: (value: T) => void,
  equal: (previous: T, next: T) => boolean = Object.is
) {
  let initialized = false
  let previous: T
  createEffect(source, next => {
    if (initialized && equal(previous, next)) return
    previous = next
    initialized = true
    reset(next)
  })
}
