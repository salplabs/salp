import type { MessageInfo, ServerMessage } from '@salpland/lsp-client'

type LspSendQueueOptions = {
  /** Gets the answers to requests that were cancelled before they reached the host. */
  onResponse: (response: ServerMessage) => void
  /** Stop accepting work when one host IPC call never settles. */
  executionTimeoutMs?: number
  /** Called once after the queue becomes unusable. */
  onFailure?: (error: Error) => void
}

type QueuedMessage = { readonly message: string; readonly info: MessageInfo }

/** Messages that change what the server knows. Queries outside of the queue wait for them. */
const SYNCHRONIZING = new Set([
  'initialize',
  'initialized',
  'shutdown',
  'exit',
  'textDocument/didOpen',
  'textDocument/didChange',
  'textDocument/didClose',
  'textDocument/didSave',
  'workspace/didChangeConfiguration',
  'workspace/didChangeWatchedFiles'
])

/** Requests nobody waits for. A newer one of the same kind about a file replaces an older one. */
const BACKGROUND = new Map([
  ['textDocument/semanticTokens/full', 'semanticTokens'],
  ['textDocument/semanticTokens/full/delta', 'semanticTokens'],
  ['textDocument/semanticTokens/range', 'semanticTokens'],
  ['textDocument/documentLink', 'documentLink'],
  ['textDocument/foldingRange', 'foldingRange'],
  ['textDocument/inlayHint', 'inlayHint'],
  ['textDocument/documentColor', 'documentColor']
])

const CANCEL = '$/cancelRequest'

/**
 * Sends LSP messages in order, except that background requests let everything else pass.
 *
 * Messages that are waiting go to `execute` together, so a completion does not pay one call for
 * the edit and another for the request. Background requests go one at a time, so a slow one cannot
 * hold back the answers to others.
 */
export class LspSendQueue {
  private foreground: QueuedMessage[] = []
  private readonly background: QueuedMessage[] = []
  private isRunning = false
  private isScheduled = false
  private failure: Error | null = null
  private admittedSyncs = 0
  private deliveredSyncs = 0
  private waiters: { seq: number; resolve: () => void; reject: (error: Error) => void }[] = []

  constructor(
    private readonly execute: (messages: string[]) => Promise<void>,
    private readonly options: LspSendQueueOptions
  ) {}

  send(message: string, info: MessageInfo): void {
    if (this.failure) return
    const { method } = info
    const kind = BACKGROUND.get(method)
    if (method === CANCEL) {
      // The host has never seen a request that still waits, so nothing has to be sent.
      const isRequest = (queued: QueuedMessage) =>
        queued.info.id === info.id && queued.info.method !== CANCEL
      if (this.cancelQueued(this.background, isRequest)) return
      if (this.cancelQueued(this.foreground, isRequest)) return
    } else if (kind && info.uri) {
      this.cancelQueued(
        this.background,
        queued => queued.info.uri === info.uri && BACKGROUND.get(queued.info.method) === kind
      )
    }
    if (SYNCHRONIZING.has(method)) this.admittedSyncs++
    ;(kind ? this.background : this.foreground).push({ message, info })
    this.schedule()
  }

  /**
   * Resolve once every document-sync message queued so far has reached the
   * host. Requests that bypass the queue (typed queries) wait on this so they
   * never read text older than an edit the editor already sent.
   */
  whenSynchronized(): Promise<void> {
    if (this.failure) return Promise.reject(this.failure)
    const seq = this.admittedSyncs
    if (this.deliveredSyncs >= seq) return Promise.resolve()
    return new Promise((resolve, reject) => this.waiters.push({ seq, resolve, reject }))
  }

  /** Revision of document synchronization admitted to this queue. */
  get syncRevision(): number {
    return this.admittedSyncs
  }

  /** How many messages wait, without those that are on their way. */
  get queuedCount(): number {
    return this.foreground.length + this.background.length
  }

  private cancelQueued(
    queue: QueuedMessage[],
    matches: (queued: QueuedMessage) => boolean
  ): boolean {
    const index = queue.findIndex(matches)
    if (index < 0) return false
    const [{ info }] = queue.splice(index, 1) as [QueuedMessage]
    this.options.onResponse({
      id: info.id,
      error: { code: -32800, message: 'Request cancelled before dispatch' }
    })
    return true
  }

  private schedule(): void {
    if (this.isRunning || this.isScheduled) return
    this.isScheduled = true
    queueMicrotask(() => {
      this.isScheduled = false
      void this.drain()
    })
  }

  private async drain(): Promise<void> {
    if (this.isRunning) return
    this.isRunning = true
    try {
      while (!this.failure && this.queuedCount) {
        const isForeground = this.foreground.length > 0
        const batch = isForeground ? this.foreground : [this.background.shift()!]
        if (isForeground) this.foreground = []
        await this.executeWithTimeout(batch.map(({ message }) => message))
        if (isForeground) this.delivered(batch)
      }
    } catch (error) {
      this.fail(error)
    } finally {
      this.isRunning = false
    }
  }

  private delivered(batch: readonly QueuedMessage[]): void {
    for (const { info } of batch) if (SYNCHRONIZING.has(info.method)) this.deliveredSyncs++
    if (!this.waiters.length) return
    const { waiters } = this
    this.waiters = waiters.filter(({ seq }) => seq > this.deliveredSyncs)
    for (const { seq, resolve } of waiters) if (seq <= this.deliveredSyncs) resolve()
  }

  private async executeWithTimeout(messages: string[]): Promise<void> {
    const { executionTimeoutMs } = this.options
    if (!executionTimeoutMs) return this.execute(messages)
    const { promise: stalled, reject } = Promise.withResolvers<never>()
    const timer = setTimeout(
      () => reject(new Error(`LSP transport stalled for ${executionTimeoutMs}ms`)),
      executionTimeoutMs
    )
    try {
      await Promise.race([this.execute(messages), stalled])
    } finally {
      clearTimeout(timer)
    }
  }

  private fail(cause: unknown): void {
    if (this.failure) return
    this.failure = cause instanceof Error ? cause : new Error(String(cause))
    this.foreground = []
    this.background.length = 0
    for (const waiter of this.waiters.splice(0)) waiter.reject(this.failure)
    this.options.onFailure?.(this.failure)
  }
}
