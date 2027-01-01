const abortError = (signal: AbortSignal) =>
  signal.reason ?? new DOMException('The work was no longer needed.', 'AbortError')

export type ConcurrencySlots = {
  /** Wait for a slot; resolves to its release. Rejects once `signal` aborts while waiting. */
  acquire(signal: AbortSignal): Promise<() => void>
  /** Run `work` in a slot, releasing it when the work settles. */
  run<T>(work: () => Promise<T>, signal: AbortSignal): Promise<T>
  running(): number
  waiting(): number
}

/**
 * At most `concurrency` holders at once. Waiters start newest first by
 * default (the cards on screen now beat those scrolled past), or in arrival
 * order with `order: 'oldest'`. A finished holder hands its slot straight to
 * the next waiter, and a waiter that aborts after being handed one passes it
 * on, so no waiter is left behind.
 */
export function createSlots(
  concurrency: number,
  options: { order?: 'newest' | 'oldest' } = {}
): ConcurrencySlots {
  let running = 0
  const waiting: Array<() => void> = []
  const next = options.order === 'oldest' ? () => waiting.shift() : () => waiting.pop()
  function release() {
    const start = next()
    if (start) start()
    else running--
  }
  async function acquire(signal: AbortSignal): Promise<() => void> {
    signal.throwIfAborted()
    if (running < concurrency) running++
    else
      await new Promise<void>((resolve, reject) => {
        const start = () => {
          signal.removeEventListener('abort', cancel)
          resolve()
        }
        const cancel = () => {
          const index = waiting.indexOf(start)
          if (index < 0) return
          waiting.splice(index, 1)
          reject(abortError(signal))
        }
        signal.addEventListener('abort', cancel, { once: true })
        waiting.push(start)
      })
    // Handed a slot, but no longer wanted: pass it on.
    if (signal.aborted) {
      release()
      throw abortError(signal)
    }
    let released = false
    return () => {
      if (released) return
      released = true
      release()
    }
  }
  async function run<T>(work: () => Promise<T>, signal: AbortSignal): Promise<T> {
    const done = await acquire(signal)
    try {
      return await work()
    } finally {
      done()
    }
  }
  return { acquire, run, running: () => running, waiting: () => waiting.length }
}
