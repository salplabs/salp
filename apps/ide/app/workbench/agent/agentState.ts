import { createMemo, untrack } from '@solidjs/signals'

/** Whether two lists, records or sets hold the same values. */
export function sameContents(before: unknown, next: unknown): boolean {
  if (before === next) return true
  if (!before || !next || typeof before !== 'object' || typeof next !== 'object') return false
  const kind = Object.getPrototypeOf(next)
  if (kind !== Object.getPrototypeOf(before)) return false
  if (next instanceof Set) {
    const known = before as Set<unknown>
    if (known.size !== next.size) return false
    for (const value of next) if (!known.has(value)) return false
    return true
  }
  if (kind !== Object.prototype && kind !== Array.prototype) return false
  const known = before as Record<string, unknown>
  const current = next as Record<string, unknown>
  let count = 0
  for (const key in current) {
    if (known[key] !== current[key] || !(key in known)) return false
    count += 1
  }
  for (const _key in known) count -= 1
  return count === 0
}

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
