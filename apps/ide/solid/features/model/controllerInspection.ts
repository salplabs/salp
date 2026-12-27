import { createMemo, createSignal, onCleanup } from 'solid-js'
import type { ModelPreviewController } from './useModelRuntime'

/** Transition conditions change without a state change or a signal from the runtime. */
export function createControllerInspection(
  exposed: () => ModelPreviewController['exposed'],
  current: () => string | null
) {
  const [tick, advance] = createSignal(0)
  const poll = setInterval(() => advance(value => value + 1), 150)
  onCleanup(() => clearInterval(poll))
  return createMemo(
    () => {
      tick()
      const id = current()
      const state = id ? (exposed().controllerStates()[id] ?? null) : null
      return { state, transitions: id && state ? exposed().controllerTransitions(id) : [] }
    },
    { equals: (before, after) => JSON.stringify(before) === JSON.stringify(after) }
  )
}
