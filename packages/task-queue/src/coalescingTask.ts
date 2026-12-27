type Waiter<T> = { resolve(value: T): void; reject(error: unknown): void }

/** One running operation and one pending operation shared by all later callers. */
export class CoalescingTask<T> {
  private pending: Waiter<T>[] = []
  private running: Promise<void> | null = null
  private closed = false

  constructor(private readonly execute: () => Promise<T>) {}

  request(): Promise<T> {
    if (this.closed) return Promise.reject(new Error('Task is closed'))
    const result = new Promise<T>((resolve, reject) => this.pending.push({ resolve, reject }))
    this.start()
    return result
  }

  private start(): void {
    if (!this.running) {
      this.running = Promise.resolve()
        .then(() => this.drain())
        .finally(() => {
          this.running = null
          if (!this.closed && this.pending.length > 0) this.start()
        })
    }
  }

  cancelPending(): void {
    const pending = this.pending.splice(0)
    for (const waiter of pending) waiter.reject(new Error('Task cancelled'))
  }

  /** Active work retains its owner until it settles; pending callers are released. */
  async close(): Promise<void> {
    this.closed = true
    this.cancelPending()
    await this.running
  }

  private async drain(): Promise<void> {
    while (!this.closed && this.pending.length > 0) {
      const waiters = this.pending.splice(0)
      try {
        const value = await this.execute()
        for (const waiter of waiters) waiter.resolve(value)
      } catch (error) {
        for (const waiter of waiters) waiter.reject(error)
      }
    }
  }
}
