import { createMemo, createSignal, onCleanup, runWithOwner } from '@solidjs/signals'
import { untilAborted } from '@salplabs/task-queue'
import { createLifetime } from '~/shared/owner'
import { heldWhileHidden } from '@salplabs/ui/view-shown'
import type {
  ReadonlyResource,
  PreviewResource,
  ReadonlyResourceOptions
} from './editorResourceTypes'
import { resourcePort } from './resourcePort'

// A pane can switch resources while a load still holds its generation.
let nextGeneration = 0

function createValueOwner<T>(disposeValue?: (value: T) => void) {
  const lifetime = createLifetime()
  return lifetime.run(() => {
    let disposed = false,
      generation = ++nextGeneration
    const draft = {
      value: null as T | null,
      loading: false,
      error: null as string | null,
      revision: 0,
      dirty: false
    }
    const [read, setPublication] = createSignal({ ...draft })
    const snapshot = () => ({ ...draft })
    const publish = () => {
      const value = snapshot()
      runWithOwner(null, () => setPublication(value))
    }
    let active: AbortController | undefined
    const advance = (controller?: AbortController) => {
      const candidate = ++nextGeneration
      generation = candidate
      const previous = active
      active = controller
      previous?.abort()
      return candidate
    }
    const begin = () => {
      if (disposed) return generation
      const candidate = advance()
      if (!active && draft.loading) {
        draft.loading = false
        publish()
      }
      return candidate
    }
    const isCurrent = (candidate: number) => !disposed && candidate === generation
    const attach = (value: T, candidate: number) => {
      if (!isCurrent(candidate)) {
        if (value !== draft.value) disposeValue?.(value)
        return false
      }
      const previous = draft.value
      draft.value = value
      draft.revision++
      publish()
      if (previous !== null && previous !== value) disposeValue?.(previous)
      return true
    }
    async function run(loader: (generation: number, signal: AbortSignal) => Promise<T>) {
      if (disposed) return false
      const controller = new AbortController()
      const candidate = advance(controller)
      if (!isCurrent(candidate)) return false
      draft.loading = true
      draft.error = null
      publish()
      try {
        const work = runWithOwner(null, () => loader(candidate, controller.signal))
        // Even a loader that ignores cancellation must hand back its late value for disposal.
        return await untilAborted(
          work.then(value => attach(value, candidate)),
          controller.signal
        )
      } catch (cause) {
        if (isCurrent(candidate))
          draft.error = cause instanceof Error ? cause.message : String(cause)
        return false
      } finally {
        if (isCurrent(candidate)) {
          active = undefined
          draft.loading = false
          publish()
        }
      }
    }
    const reset = () => {
      const candidate = advance()
      if (candidate !== generation) return
      const previous = draft.value
      draft.value = null
      draft.loading = false
      draft.error = null
      publish()
      if (previous !== null) disposeValue?.(previous)
    }
    const retire = () => {
      if (disposed) return
      disposed = true
      reset()
    }
    onCleanup(retire)
    const port = <K extends keyof typeof draft>(key: K) =>
      lifetime.run(() => resourcePort(createMemo(() => read()[key])))
    return {
      read: heldWhileHidden(read),
      snapshot,
      port,
      run,
      begin,
      generation: () => generation,
      isCurrent,
      attach,
      reset,
      dispose: () => {
        try {
          retire()
        } finally {
          lifetime.dispose()
        }
      }
    }
  })
}

export function createReadonlyResource<T>(
  options: ReadonlyResourceOptions<T>
): ReadonlyResource<T> {
  const state = createValueOwner(options.disposeValue)
  const resource = {
    kind: 'readonly' as const,
    identity: options.identity,
    read: state.read,
    snapshot: state.snapshot,
    revision: state.port('revision'),
    value: state.port('value'),
    loading: state.port('loading'),
    error: state.port('error'),
    dirty: state.port('dirty'),
    load: (loader = options.loader) => state.run((_, signal) => loader(signal)),
    dispose: state.dispose
  }
  void resource.load()
  return resource
}

export function createPreviewResource<T>(
  identity: string,
  disposeValue: (value: T) => void
): PreviewResource<T> {
  const state = createValueOwner(disposeValue)
  const current = state.port('value')
  return {
    kind: 'preview',
    identity,
    read: state.read,
    snapshot: state.snapshot,
    revision: state.port('revision'),
    value: current,
    current,
    loading: state.port('loading'),
    error: state.port('error'),
    dirty: state.port('dirty'),
    begin: state.begin,
    generation: state.generation,
    isCurrent: state.isCurrent,
    attach: state.attach,
    reset: state.reset,
    run: state.run,
    close: async () => {
      state.dispose()
    },
    dispose: state.dispose
  }
}
