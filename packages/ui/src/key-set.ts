import { createProjection } from '@solidjs/signals'

export type KeySet = Readonly<Record<string, true | undefined>>

/**
 * A set whose keys are looked up one by one: `selected[id]`. A change only reaches the readers of
 * the keys that come or go, so of a thousand rows only two notice another selection.
 */
export function createKeySet(read: () => Iterable<string>): KeySet {
  // Without a prototype: a file may be called `toString`.
  const none: Record<string, true> = Object.create(null)
  return createProjection<Record<string, true>>(draft => {
    const keys = new Set(read())
    for (const key in draft) if (!keys.has(key)) delete draft[key]
    for (const key of keys) draft[key] = true
  }, none)
}
