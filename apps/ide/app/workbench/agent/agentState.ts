import { createMemo, untrack } from '@solidjs/signals'
import { sameContents } from '~/utils/publication'

/**
 * The session publishes one object with everything in it, many times a second while an agent
 * writes. This splits it, so a reader of one field runs only when that field changed.
 */
export function splitPublication<T extends object>(read: () => T): Readonly<T> {
  const state = {} as T
  for (const key of Object.keys(untrack(read)) as (keyof T)[]) {
    const value = createMemo(() => read()[key], { equals: sameContents })
    Object.defineProperty(state, key, { enumerable: true, get: value })
  }
  return state
}
