/** A retired read is expected control flow, distinct from an operational failure. */
export type OperationRetirement = 'cancelled' | 'superseded' | 'disposed'
const retiredErrors = new WeakSet<object>()
export class OperationRetiredError extends Error {
  name: string = 'AbortError'
  constructor(
    readonly retirement: OperationRetirement,
    message = 'Operation retired'
  ) {
    super(message)
  }
}
/** Several failures at once count only if each of them is a retirement. */
export function isOperationRetired(error: unknown): boolean {
  if (error instanceof AggregateError)
    return error.errors.length > 0 && error.errors.every(isOperationRetired)
  return (
    error instanceof OperationRetiredError ||
    (typeof error === 'object' && error !== null && retiredErrors.has(error))
  )
}
export type CapturedOperation = {
  readonly owner: object
  readonly generation: number
  readonly signal: AbortSignal
  readonly retirement: OperationRetirement | null
  isCurrent(): boolean
  assertCurrent(): void
  /** A read may abort cooperatively; late answers from an uncancellable read are rejected. */
  run<T>(read: () => T | Promise<T>): Promise<T>
  /** Admission is cancellable. Once invoked, a write completes with its real result/error. */
  runWrite<T>(write: () => T | Promise<T>): Promise<T>
  /** Own one consumer's subscription/lease. Releasing it never retires a sibling. */
  own(cleanup: () => void): () => void
  cancel(reason?: OperationRetirement): void
  dispose(): void
}

/** Ownership over ordinary promises/signals; it does not schedule or retry work. */
export function captureOwnedOperation(options: {
  owner: object
  generation: number
  isCurrent(): boolean
  signal?: AbortSignal
  staleError?: (retirement: OperationRetirement) => Error
  /** Retirement attempts every cleanup; failures are reported separately from read retirement. */
  onCleanupError?: (cause: unknown) => void
}): CapturedOperation {
  const abort = new AbortController()
  const signal = options.signal ? AbortSignal.any([options.signal, abort.signal]) : abort.signal
  const cleanups = new Set<() => void>()
  let reason: OperationRetirement | null = null
  let failure: Error | undefined
  function error(): Error {
    const cause = retirement() ?? 'superseded'
    failure ??= options.staleError?.(cause) ?? new OperationRetiredError(cause)
    retiredErrors.add(failure)
    return failure
  }
  function release() {
    const errors: unknown[] = []
    for (const cleanup of [...cleanups]) {
      try {
        cleanup()
      } catch (cause) {
        errors.push(cause)
      }
    }
    if (!errors.length) return
    const cause =
      errors.length === 1
        ? errors[0]
        : new AggregateError(errors, 'Could not release captured operation resources')
    if (options.onCleanupError) options.onCleanupError(cause)
    else console.error('Could not release captured operation resources', cause)
  }
  function retirement(): OperationRetirement | null {
    if (!reason && signal.aborted) {
      reason =
        signal.reason instanceof OperationRetiredError ? signal.reason.retirement : 'cancelled'
    }
    return reason
  }
  function cancel(next: OperationRetirement = 'cancelled') {
    if (retirement()) return
    reason = next
    abort.abort(error())
    release()
  }
  function isCurrent() {
    if (retirement()) return false
    if (!options.isCurrent()) cancel('superseded')
    return !retirement()
  }
  function assertCurrent() {
    if (!isCurrent()) throw error()
  }
  return {
    owner: options.owner,
    generation: options.generation,
    signal,
    get retirement() {
      isCurrent()
      return retirement()
    },
    isCurrent,
    assertCurrent,
    run<T>(read: () => T | Promise<T>): Promise<T> {
      return new Promise<T>((resolve, reject) => {
        const aborted = () => reject(error())
        try {
          assertCurrent()
          signal.addEventListener('abort', aborted, { once: true })
          Promise.resolve(read())
            .then(
              value => {
                try {
                  assertCurrent()
                  resolve(value)
                } catch (cause) {
                  reject(cause)
                }
              },
              cause => {
                try {
                  assertCurrent()
                  reject(cause)
                } catch (stale) {
                  reject(stale)
                }
              }
            )
            .finally(() => signal.removeEventListener('abort', aborted))
        } catch (cause) {
          signal.removeEventListener('abort', aborted)
          reject(cause)
        }
      })
    },
    async runWrite<T>(write: () => T | Promise<T>): Promise<T> {
      assertCurrent()
      return write()
    },
    own(cleanup) {
      let owned = true
      const stop = () => {
        if (!owned) return
        owned = false
        cleanups.delete(stop)
        if (!cleanups.size) signal.removeEventListener('abort', release)
        cleanup()
      }
      if (!isCurrent()) {
        stop()
        return stop
      }
      if (!cleanups.size) signal.addEventListener('abort', release, { once: true })
      cleanups.add(stop)
      return stop
    },
    cancel,
    dispose: () => cancel('disposed')
  }
}
