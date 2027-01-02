function pendingBatch<T>() {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((accept, fail) => {
    resolve = accept
    reject = fail
  })
  return { promise, resolve, reject }
}

/** One running operation and one pending operation shared by all later callers. */
export class CoalescingTask<T> {
  private pending: ReturnType<typeof pendingBatch<T>> | null = null
  private running: Promise<void> | null = null
  private closed = false

  constructor(private readonly execute: () => Promise<T>) {}

  request(): Promise<T> {
    if (this.closed) return Promise.reject(new Error('Task is closed'))
    this.pending ??= pendingBatch<T>()
    this.running ??= Promise.resolve().then(async () => {
      while (this.pending) {
        const batch = this.pending
        this.pending = null
        try {
          batch.resolve(await this.execute())
        } catch (error) {
          batch.reject(error)
        }
      }
      this.running = null
    })
    return this.pending.promise
  }

  cancelPending(): void {
    this.pending?.reject(new Error('Task cancelled'))
    this.pending = null
  }

  /** Active work retains its owner until it settles. Pending callers are released. */
  async close(): Promise<void> {
    this.closed = true
    this.cancelPending()
    await this.running
  }
}
