import { createSignal, runWithOwner } from '@solidjs/signals'
import type { OpenedProject } from '@salplabs/ide-runtime/protocol'
import type { createWorkspaceDocuments } from './workspace'

/**
 * A project-selection test double with the production command/publication boundary. `documents` get
 * the selected project, so that running work ends with it.
 */
export function createTestProjectWorkspace<T>(
  initial: T,
  documents?: Pick<ReturnType<typeof createWorkspaceDocuments>, 'startProject'>
) {
  const start = (project: T) => documents?.startProject(project as OpenedProject | null)
  start(initial)
  let current = initial
  const [project, publish] = createSignal<T>(() => initial, { equals: false })
  const listeners = new Set<(previous: T, next: T) => void>()
  return {
    project,
    projectNow: () => current,
    snapshot: () => ({ project: current }),
    select(next: T | ((previous: T) => T)) {
      const previous = current
      current = typeof next === 'function' ? (next as (previous: T) => T)(current) : next
      runWithOwner(null, () => publish(() => current))
      if (previous === current) return
      start(current)
      for (const listener of [...listeners]) listener(previous, current)
    },
    subscribeProjectChange(listener: (previous: T, next: T) => void) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    }
  }
}
