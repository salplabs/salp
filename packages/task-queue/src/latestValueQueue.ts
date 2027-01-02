export type LatestValueQueue<T> = {
  push(value: T): Promise<void>
  flush(): Promise<void>
  dispose(): void
  readonly idle: boolean
}

const empty = Symbol()

/**
 * Each push shares the drain promise. Only the newest waiting value runs, also after a failure. The
 * last run decides the result.
 */
export function createLatestValueQueue<T>(
  consume: (value: T) => void | Promise<void>
): LatestValueQueue<T> {
  let latest: T | typeof empty = empty
  let running: Promise<void> | null = null
  let disposed = false

  return {
    push(value) {
      if (disposed) return Promise.resolve()
      latest = value
      return (running ??= Promise.resolve().then(async () => {
        let failure: { error: unknown } | undefined
        while (latest !== empty) {
          const next = latest
          latest = empty
          failure = undefined
          try {
            await consume(next)
          } catch (error) {
            failure = { error }
          }
        }
        // A push in the next microtask must start a fresh drain, even after failure.
        running = null
        if (failure) throw failure.error
      }))
    },
    async flush() {
      while (running) await running
    },
    dispose() {
      disposed = true
      latest = empty
    },
    get idle() {
      return running === null
    }
  }
}
