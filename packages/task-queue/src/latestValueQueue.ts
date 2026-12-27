export type LatestValueQueue<T> = {
  push(value: T): Promise<void>
  flush(): Promise<void>
  dispose(): void
  readonly idle: boolean
}

/**
 * Serializes asynchronous consumers while replacing work that has not started
 * with the newest value. This is useful for editor overlays where intermediate
 * keystrokes do not need independent project-session mutations.
 */
export function createLatestValueQueue<T>(
  consume: (value: T) => void | Promise<void>
): LatestValueQueue<T> {
  let latest: T | undefined
  let hasLatest = false
  let running: Promise<void> | null = null
  let disposed = false

  function start(): Promise<void> {
    if (disposed) return Promise.resolve()
    if (!running) {
      // Defer synchronous bursts, but release ownership in the same microtask
      // that observes an empty queue. A separate finally on drain() leaves a
      // gap in which a push can attach to completed work and never be consumed.
      running = Promise.resolve().then(async () => {
        try {
          while (!disposed && hasLatest) {
            const next = latest as T
            latest = undefined
            hasLatest = false
            await consume(next)
          }
        } catch (error) {
          latest = undefined
          hasLatest = false
          throw error
        } finally {
          running = null
        }
      })
    }
    return running
  }

  return {
    push(value) {
      if (disposed) return Promise.resolve()
      latest = value
      hasLatest = true
      return start()
    },
    async flush() {
      while (running) await running
    },
    dispose() {
      disposed = true
      latest = undefined
      hasLatest = false
    },
    get idle() {
      return running === null && !hasLatest
    }
  }
}
