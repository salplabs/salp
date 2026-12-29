import { createMemo } from 'solid-js'
import type { ModelPreviewController } from './useModelRuntime'

/** The state a controller is in, and the conditions that lead out of it. */
export function createControllerInspection(
  exposed: () => ModelPreviewController['exposed'],
  current: () => string | null
) {
  return createMemo(
    () => {
      const id = current()
      const state = id ? (exposed().controllerStates()[id] ?? null) : null
      return { state, transitions: id && state ? exposed().controllerTransitions(id) : [] }
    },
    { equals: (before, after) => JSON.stringify(before) === JSON.stringify(after) }
  )
}
