/** What a message means for those that wait beside it. */
export const LANE = {
  /** Changes what the server knows. Queries outside of the queue wait for it. */
  sync: 1,
  /**
   * Nobody waits for the answer. Whoever asks again cancels the older one: here, it could as well
   * be of another editor that shows the same file.
   */
  background: 2,
  cancel: 4
} as const

const LANES: Readonly<Record<string, number | undefined>> = {
  initialize: LANE.sync,
  initialized: LANE.sync,
  shutdown: LANE.sync,
  exit: LANE.sync,
  'textDocument/didOpen': LANE.sync,
  'textDocument/didChange': LANE.sync,
  'textDocument/didClose': LANE.sync,
  'textDocument/didSave': LANE.sync,
  'workspace/didChangeConfiguration': LANE.sync,
  'workspace/didChangeWatchedFiles': LANE.sync,
  'textDocument/semanticTokens/full': LANE.background,
  'textDocument/semanticTokens/full/delta': LANE.background,
  'textDocument/semanticTokens/range': LANE.background,
  'textDocument/documentLink': LANE.background,
  'textDocument/foldingRange': LANE.background,
  'textDocument/inlayHint': LANE.background,
  'textDocument/documentColor': LANE.background,
  '$/cancelRequest': LANE.cancel
}

export const laneOf = (method: string): number => LANES[method] ?? 0

/** Lets readers wait until the server knows every edit that was made before they asked. */
export class SyncBarrier {
  /** Messages that change what the server knows, and how many of them it has. */
  admitted = 0
  delivered = 0
  #failure: Error | null = null
  #waiters: { seq: number; resolve: () => void; reject: (error: Error) => void }[] = []

  /** Resolves once everything admitted so far has been delivered. */
  wait(): Promise<void> {
    if (this.#failure) return Promise.reject(this.#failure)
    const seq = this.admitted
    if (this.delivered >= seq) return Promise.resolve()
    return new Promise((resolve, reject) => this.#waiters.push({ seq, resolve, reject }))
  }

  /** Waiters queue in the order of what they wait for. */
  reach(delivered: number): void {
    this.delivered = delivered
    while (this.#waiters.length && this.#waiters[0]!.seq <= delivered)
      this.#waiters.shift()!.resolve()
  }

  fail(error: Error): void {
    this.#failure ??= error
    for (const waiter of this.#waiters.splice(0)) waiter.reject(error)
  }
}

type LspSendQueueOptions<R> = {
  /** Called when messages have left the queue, with what the host answered if it got them. */
  onSettled?: (result: R | undefined) => void
  /** Called once after the queue becomes unusable. */
  onFailure?: (error: Error) => void
}

interface Queued<M> {
  readonly message: M
  readonly lane: number
  readonly id: number | string | undefined
}

/**
 * Sends LSP messages in order, except that background requests let everything else pass.
 *
 * Messages that are waiting go to `execute` together, so a completion does not pay one call for
 * the edit and another for the request. Background requests go one at a time, so a slow one cannot
 * hold back the answers to others.
 */
export class LspSendQueue<M = string, R = void> {
  readonly barrier = new SyncBarrier()
  /** Messages the host has answered, or never has to see. */
  settled = 0
  #foreground: Queued<M>[] = []
  readonly #background: Queued<M>[] = []
  #isRunning = false
  #isScheduled = false
  #failure: Error | null = null

  constructor(
    private readonly execute: (messages: M[]) => Promise<R>,
    private readonly options: LspSendQueueOptions<R> = {}
  ) {}

  /** `id` is of the request that the message makes or cancels. */
  send(message: M, lane: number, id?: number | string): void {
    if (this.#failure) return
    // The host has never seen a request that still waits, so nothing has to be sent.
    if (
      lane & LANE.cancel &&
      (this.#drop(this.#background, id) || this.#drop(this.#foreground, id))
    )
      return
    if (lane & LANE.sync) this.barrier.admitted++
    const queue = lane & LANE.background ? this.#background : this.#foreground
    queue.push({ message, lane, id })
    if (this.#isRunning || this.#isScheduled) return
    this.#isScheduled = true
    queueMicrotask(this.#drain)
  }

  fail(cause: unknown): void {
    if (this.#failure) return
    const failure = (this.#failure = cause instanceof Error ? cause : new Error(String(cause)))
    this.#foreground = []
    this.#background.length = 0
    this.barrier.fail(failure)
    this.options.onFailure?.(failure)
  }

  /** Whoever cancels a request has stopped to wait for its answer, so there is none. */
  #drop(queue: Queued<M>[], id: number | string | undefined): boolean {
    const index = queue.findIndex(queued => queued.id === id && !(queued.lane & LANE.cancel))
    if (index < 0) return false
    queue.splice(index, 1)
    this.settled += 2
    this.options.onSettled?.(undefined)
    return true
  }

  readonly #drain = async (): Promise<void> => {
    this.#isScheduled = false
    this.#isRunning = true
    try {
      while (!this.#failure) {
        const isForeground = this.#foreground.length > 0
        if (!isForeground && !this.#background.length) break
        const batch = isForeground ? this.#foreground : [this.#background.shift()!]
        if (isForeground) this.#foreground = []
        const result = await this.execute(batch.map(({ message }) => message))
        if (this.#failure) return
        let { delivered } = this.barrier
        for (const { lane } of batch) if (lane & LANE.sync) delivered++
        this.settled += batch.length
        this.barrier.delivered = delivered
        this.options.onSettled?.(result)
        this.barrier.reach(delivered)
      }
    } catch (error) {
      this.fail(error)
    } finally {
      this.#isRunning = false
    }
  }
}
