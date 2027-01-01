import { SerialQueue } from '@salplabs/task-queue'
import { flushResourceWork, hasRunningWorkNow, trackResourceWork } from './resourcePendingWork'

/** Lifetime phase; reservation stays a flag because it can overlap closing. */
type ResourcePhase = 'open' | 'closing' | 'disposed'

export type ResourceLifecycle = ReturnType<typeof createResourceLifecycle>

/** Shared admission and lifetime for editable resources; adapters own their content policy. */
export function createResourceLifecycle(options: {
  readonly?(): boolean
  setError(error: string | null): void
  onStateChange?(state: { readonly failed: boolean }): void
  onEditAdmission?(): void
  dispose(): void
  pending?(): Promise<unknown> | null
  flushPending?(): Promise<void>
}) {
  // A save waits for the edits it writes. New edits can continue during the disk write.
  const mutations = new SerialQueue()
  const saves = new SerialQueue()
  const state = {
    phase: 'open' as ResourcePhase,
    pendingEdits: 0,
    failed: false,
    flush: flushMutations,
    hasPendingWork: () => Boolean(mutations.pending || saves.pending || options.pending?.())
  }
  function setFailed(value: boolean): void {
    state.failed = value
    options.onStateChange?.(state)
  }
  let closeTail: Promise<void> | null = null
  let reserved = false

  function enqueue<T>(
    operation: () => Promise<T>,
    rejected: T,
    edit = false,
    continuation = false
  ): Promise<T> {
    if (
      state.phase === 'disposed' ||
      (state.phase !== 'open' && !continuation) ||
      (edit && options.readonly?.())
    )
      return Promise.resolve(rejected)
    if (edit) {
      try {
        options.onEditAdmission?.()
      } catch (cause) {
        return Promise.reject(cause)
      }
      state.pendingEdits++
      options.onStateChange?.(state)
    }
    const task = mutations.enqueue(() =>
      state.phase === 'disposed' || (edit && options.readonly?.()) ? rejected : operation()
    )
    if (edit) {
      const release = () => {
        state.pendingEdits--
        options.onStateChange?.(state)
      }
      void task.then(release, release)
    }
    return task
  }

  function enqueueSave<T>(operation: () => Promise<T>, rejected: T): Promise<T> {
    if (state.phase !== 'open' || options.readonly?.()) return Promise.resolve(rejected)
    return saves.enqueue(() =>
      state.phase === 'disposed' || options.readonly?.() ? rejected : operation()
    )
  }

  /** Waits for the accepted saves, then keeps later ones waiting until the returned function runs. */
  function holdSaves(): Promise<() => void> {
    return new Promise(resolve => {
      void saves.enqueue(() => new Promise<void>(release => resolve(release)))
    })
  }

  /** A batch reserves the same queue as direct edits, then stages all peers synchronously. */
  function reserve(before?: () => Promise<void>) {
    const { promise: admitted, resolve: ready, reject } = Promise.withResolvers<void>()
    const { promise: gate, resolve: release } = Promise.withResolvers<void>()
    if (state.phase !== 'open') {
      ready()
    } else {
      void enqueue(async () => {
        await before?.()
        reserved = true
        ready()
        try {
          await gate
        } finally {
          reserved = false
        }
      }, undefined).then(ready, reject)
    }
    return { ready: admitted, release }
  }

  async function publish(
    operation: (isCurrent: () => boolean) => void | Promise<void>,
    current: () => boolean = () => true
  ): Promise<void> {
    const isCurrent = () => state.phase !== 'disposed' && current()
    if (!isCurrent()) return
    try {
      await operation(isCurrent)
      if (isCurrent()) {
        setFailed(false)
        options.setError(null)
      }
    } catch (cause) {
      if (isCurrent()) {
        setFailed(true)
        options.setError(cause instanceof Error ? cause.message : String(cause))
      }
      throw cause
    }
  }

  function prepare<T>(operation: () => T | Promise<T>): Promise<T> {
    return trackResourceWork(state, new Promise<T>(resolve => resolve(operation())))
  }

  async function flush(): Promise<void> {
    const results = await Promise.allSettled([flushEdits(), saves.flush()])
    const failures = results
      .filter(result => result.status === 'rejected')
      .map(result => result.reason)
    if (failures.length === 1) throw failures[0]
    if (failures.length) throw new AggregateError(failures, 'Could not flush resource')
  }

  /** Settle accepted edits and parses without waiting for disk writes. */
  function flushEdits(): Promise<void> {
    return flushResourceWork(state)
  }

  async function flushMutations(): Promise<void> {
    while (mutations.pending || options.pending?.()) {
      if (mutations.pending) await mutations.pending
      await options.flushPending?.()
      const pending = options.pending?.()
      if (pending) await pending
    }
  }

  function dispose() {
    if (state.phase === 'disposed') return
    state.phase = 'disposed'
    options.onStateChange?.(state)
    options.dispose()
  }

  function close(): Promise<void> {
    if (!closeTail) {
      if (state.phase === 'open') {
        state.phase = 'closing'
        options.onStateChange?.(state)
      }
      closeTail = flush().finally(dispose)
    }
    return closeTail
  }

  return {
    get pendingEdits() {
      return state.pendingEdits
    },
    get failed() {
      return state.failed
    },
    set failed(value: boolean) {
      setFailed(value)
    },
    get reserved() {
      return reserved
    },
    get pendingMutation() {
      return Boolean(mutations.pending)
    },
    get pendingSave() {
      return Boolean(saves.pending)
    },
    hasPendingWork: () => hasRunningWorkNow(state),
    isOpen: () => state.phase === 'open',
    isDisposed: () => state.phase === 'disposed',
    canAdmit: () => state.phase === 'open',
    isReadonly: () => options.readonly?.() === true,
    enqueue,
    enqueueSave,
    holdSaves,
    reserve,
    prepare,
    publish,
    flush,
    flushEdits,
    flushMutations,
    close,
    dispose
  }
}
