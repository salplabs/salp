import { assertPhase, SerialQueue } from '@salplabs/task-queue'
import { flushResourceWork, hasPendingResourceWork, trackResourceWork } from './resourcePendingWork'

/** Lifetime phase; reservation stays a flag because it can overlap closing. */
type ResourcePhase = 'open' | 'closing' | 'disposed'

type ResourceLifecycleState = Readonly<{
  phase: ResourcePhase
  pendingEdits: number
  failed: boolean
}>

/** Shared admission and lifetime for editable resources; adapters own their content policy. */
export function createResourceLifecycle(options: {
  readonly?(): boolean
  revision(): number
  setError(error: string | null): void
  onStateChange?(state: ResourceLifecycleState): void
  onEditAdmission?(): void
  dispose(): void
  pending?(): Promise<unknown> | null
  flushPending?(): Promise<void>
}) {
  let phase: ResourcePhase = 'open'
  let pendingEdits = 0
  let failed = false
  const snapshotState = (): ResourceLifecycleState => ({
    phase,
    pendingEdits,
    failed
  })
  function publishState(): void {
    options.onStateChange?.(snapshotState())
  }
  function updateCounters(next: { pendingEdits?: number; failed?: boolean }): void {
    if (next.pendingEdits !== undefined) pendingEdits = next.pendingEdits
    if (next.failed !== undefined) failed = next.failed
    publishState()
  }
  function setPhase(next: ResourcePhase): void {
    phase = next
    publishState()
  }
  const mutations = new SerialQueue()
  const saves = new SerialQueue()
  const preparations = { flush: flushMutations }
  let closeTail: Promise<void> | null = null
  let reserved = false

  function enqueue<T>(
    operation: () => Promise<T>,
    rejected: T,
    edit = false,
    continuation = false
  ): Promise<T> {
    if (
      phase === 'disposed' ||
      (phase !== 'open' && !continuation) ||
      (edit && options.readonly?.())
    )
      return Promise.resolve(rejected)
    if (edit) {
      try {
        options.onEditAdmission?.()
      } catch (cause) {
        return Promise.reject(cause)
      }
      updateCounters({ pendingEdits: pendingEdits + 1 })
    }
    const task = mutations.enqueue(() =>
      phase === 'disposed' || (edit && options.readonly?.()) ? rejected : operation()
    )
    if (edit) {
      const release = () => {
        updateCounters({ pendingEdits: pendingEdits - 1 })
      }
      void task.then(release, release)
    }
    return task
  }

  function enqueueSave<T>(operation: () => Promise<T>, rejected: T): Promise<T> {
    if (phase !== 'open' || options.readonly?.()) return Promise.resolve(rejected)
    return saves.enqueue(() =>
      phase === 'disposed' || options.readonly?.() ? rejected : operation()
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
    let ready!: () => void
    let reject!: (cause: unknown) => void
    let release!: () => void
    const admitted = new Promise<void>((resolve, fail) => {
      ready = resolve
      reject = fail
    })
    const gate = new Promise<void>(resolve => {
      release = resolve
    })
    if (phase !== 'open') {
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
    const isCurrent = () => phase !== 'disposed' && current()
    if (!isCurrent()) return
    try {
      await operation(isCurrent)
      if (isCurrent()) {
        updateCounters({ failed: false })
        options.setError(null)
      }
    } catch (cause) {
      if (isCurrent()) {
        updateCounters({ failed: true })
        options.setError(cause instanceof Error ? cause.message : String(cause))
      }
      throw cause
    }
  }

  function prepare<T>(operation: () => T | Promise<T>): Promise<T> {
    return trackResourceWork(preparations, new Promise<T>(resolve => resolve(operation())))
  }

  async function flush(): Promise<void> {
    const results = await Promise.allSettled([flushResourceWork(preparations), saves.flush()])
    const failures = results
      .filter(result => result.status === 'rejected')
      .map(result => result.reason)
    if (failures.length === 1) throw failures[0]
    if (failures.length) throw new AggregateError(failures, 'Could not flush resource')
  }

  /** Settle accepted edits and parses without waiting for disk writes. */
  function flushEdits(): Promise<void> {
    return flushResourceWork(preparations)
  }

  async function flushMutations(): Promise<void> {
    while (mutations.pending || options.pending?.()) {
      if (mutations.pending) await mutations.pending
      await options.flushPending?.()
      const pending = options.pending?.()
      if (pending) await pending
    }
  }

  async function save(
    write: (isCurrent: () => boolean) => Promise<void>,
    markClean: () => void
  ): Promise<boolean> {
    if (phase !== 'open' || options.readonly?.()) return false
    const revision = options.revision()
    const isCurrent = () => phase === 'open' && revision === options.revision()
    await write(isCurrent)
    if (!isCurrent()) return false
    markClean()
    return true
  }

  function dispose() {
    if (phase === 'disposed') return
    setPhase('disposed')
    options.dispose()
  }

  function close(): Promise<void> {
    if (!closeTail) {
      if (phase === 'open') {
        assertPhase(phase, ['open'] as const, 'close')
        setPhase('closing')
      }
      closeTail = flush().finally(dispose)
    }
    return closeTail
  }

  return {
    get pendingEdits() {
      return pendingEdits
    },
    get failed() {
      return failed
    },
    set failed(value: boolean) {
      updateCounters({ failed: value })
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
    hasPendingWork: () =>
      Boolean(
        mutations.pending ||
        saves.pending ||
        options.pending?.() ||
        hasPendingResourceWork(preparations)
      ),
    isOpen: () => phase === 'open',
    isDisposed: () => phase === 'disposed',
    canAdmit: () => phase === 'open',
    enqueue,
    enqueueSave,
    holdSaves,
    reserve,
    prepare,
    publish,
    flush,
    flushEdits,
    flushMutations,
    save,
    close,
    dispose
  }
}
