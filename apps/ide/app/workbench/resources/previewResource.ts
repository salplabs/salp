import {
  createMemo,
  createSignal,
  getOwner,
  onCleanup,
  runWithOwner,
  until
} from '@solidjs/signals'
import { createLifetime } from '~/runtime/owner'
import { heldWhileHidden } from '@salplabs/ui/view-shown'
import type {
  ReadonlyResource,
  PreviewResource,
  ReadonlyResourceOptions
} from './editorResourceTypes'
import { resourcePort } from './resourcePort'

/** Native read graph shared by byte viewers and generation-owned previews. */
function createValueOwner<T>(disposeValue?: (value: T) => void) {
  const lifetime = createLifetime()
  return lifetime.run(() => {
    const owner = getOwner()!
    let disposed = false,
      generation = 0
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
    type Request = {
      loader: (generation: number) => Promise<T>
      generation: number
      transport: AbortController
      waiter: AbortController
    }
    let active: Request | null = null
    const [request, setRequest] = createSignal<Request | null>(null)
    const loaded = createMemo(() => {
      const input = request()
      if (!input) return null
      onCleanup(() => input.transport.abort())
      return input.loader(input.generation).then(value => {
        if ((disposed || active !== input) && value !== draft.value) disposeValue?.(value)
        return { input, value }
      })
    })
    const cancel = () => {
      active?.transport.abort()
      active?.waiter.abort()
      active = null
    }
    const begin = () => {
      cancel()
      return ++generation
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
    async function run(loader: (generation: number) => Promise<T>): Promise<boolean> {
      if (disposed) return false
      const candidate = begin()
      const input: Request = {
        loader,
        generation: candidate,
        transport: new AbortController(),
        waiter: new AbortController()
      }
      active = input
      draft.loading = true
      draft.error = null
      publish()
      runWithOwner(null, () => setRequest(input))
      try {
        const answer = await runWithOwner(owner, () =>
          until(
            () => {
              if (request() !== input) return undefined
              const answer = loaded()
              return answer?.input === input ? answer : undefined
            },
            { signal: input.waiter.signal }
          )
        )
        return attach(answer.value, candidate)
      } catch (cause) {
        if (isCurrent(candidate)) {
          draft.error = cause instanceof Error ? cause.message : String(cause)
          publish()
        }
        return false
      } finally {
        if (isCurrent(candidate)) {
          active = null
          draft.loading = false
          publish()
        }
      }
    }
    const reset = () => {
      begin()
      const previous = draft.value
      draft.value = null
      draft.loading = false
      draft.error = null
      publish()
      if (previous !== null) disposeValue?.(previous)
    }
    const retire = () => {
      if (disposed) return
      reset()
      disposed = true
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
        retire()
        lifetime.dispose()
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
    load: (loader = options.loader) => state.run(loader),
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
    reload: state.run,
    close: async () => {
      state.dispose()
    },
    dispose: state.dispose
  }
}
