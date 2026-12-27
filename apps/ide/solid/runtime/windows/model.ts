import { createEffect, onCleanup, type Accessor } from '@solidjs/signals'
import { untrack } from 'solid-js'
import type { WindowModel } from '../../windows/contracts'

/** A scoped subscription adapter; disposal never owns or destroys the source session. */
export function windowModel<S, C extends object>(
  snapshot: Accessor<S>,
  commands: C
): WindowModel<S, C> {
  const listeners = new Set<() => void>()
  createEffect(snapshot, () => {
    for (const listener of [...listeners]) listener()
  })
  onCleanup(() => listeners.clear())
  // Semantic commands snapshot canonical state even when a native effect invokes them.
  const port = Object.fromEntries(
    Object.entries(commands).map(([key, value]) => [
      key,
      typeof value === 'function'
        ? (...args: unknown[]) => untrack(() => Reflect.apply(value, commands, args))
        : value
    ])
  ) as C
  return {
    getSnapshot: () => untrack(snapshot),
    subscribe(listener) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    commands: port
  }
}
