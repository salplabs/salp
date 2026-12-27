import { createEffect, createSignal, onCleanup, runWithOwner, untrack } from '@solidjs/signals'

/**
 * Plain protocol data only: no refs, reactive containers or session owners escape.
 * Copies everything, so keep it off streams: log entries are plain and frozen where
 * they are logged, and pass through as they are.
 */
export function outputData<T>(value: T): T {
  if (Array.isArray(value)) return value.map(outputData) as T
  if (value && typeof value === 'object')
    return Object.fromEntries(
      Object.entries(value).map(([key, entry]) => [key, outputData(entry)])
    ) as T
  return value
}
export function createOutputScope(
  owner: () => unknown,
  reportError: (cause: unknown) => void,
  currentOwner: () => unknown = owner
) {
  let version = 0,
    disposed = false,
    binding = untrack(currentOwner)
  const revision = createSignal(version)
  const synchronize = (next = untrack(currentOwner)) => {
    if (next !== binding) {
      binding = next
      version++
      runWithOwner(null, () => revision[1](version))
    }
  }
  createEffect(owner, () => synchronize())
  onCleanup(() => {
    disposed = true
  })
  const current = (ticket: number) => {
    synchronize()
    return !disposed && ticket === version
  }
  const run = (ticket: number, operation: () => unknown) => {
    if (!current(ticket)) return
    try {
      void Promise.resolve(untrack(operation)).catch(cause => {
        if (current(ticket)) reportError(cause)
      })
    } catch (cause) {
      if (current(ticket)) reportError(cause)
    }
  }
  return { revision, current, run }
}
export type OutputScope = ReturnType<typeof createOutputScope>
