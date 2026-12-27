import { createSignal, runWithOwner } from '@solidjs/signals'

/** A project-selection test double with the production command/publication boundary. */
export function createTestProjectWorkspace<T>(initial: T) {
  let current = initial
  const [project, publish] = createSignal<T>(() => initial)
  const listeners = new Set<(previous: T, next: T) => void>()
  return {
    project,
    currentProject: () => current,
    snapshot: () => ({ project: current }),
    select(next: T | ((previous: T) => T)) {
      const previous = current
      current = typeof next === 'function' ? (next as (previous: T) => T)(current) : next
      runWithOwner(null, () => publish(() => current))
      if (previous !== current) for (const listener of [...listeners]) listener(previous, current)
    },
    subscribeProjectChange(listener: (previous: T, next: T) => void) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    }
  }
}
