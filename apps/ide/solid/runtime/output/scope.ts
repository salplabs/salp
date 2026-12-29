import { createEffect, createSignal, onCleanup, runWithOwner, untrack } from '@solidjs/signals'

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
