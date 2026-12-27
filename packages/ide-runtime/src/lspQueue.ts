type LspMessagePriority = 'sync' | 'interactive' | 'background'

type LspSendQueueOptions = {
  /** Deliver terminal responses for work cancelled before it reaches the host. */
  onResponse: (response: string) => void
  /** Stop accepting work when one host IPC call never settles. */
  executionTimeoutMs?: number
  /** Called once after the queue becomes unusable. */
  onFailure?: (error: Error) => void
}

type QueuedMessage = {
  message: string
  priority: LspMessagePriority
  /** Order of document-sync messages, for `whenSynchronized`. */
  syncSeq?: number
  requestId?: string
  uri?: string
  backgroundKey?: string
}

type ParsedLspMessage = {
  method?: unknown
  id?: unknown
  params?: {
    id?: unknown
    textDocument?: { uri?: unknown }
  }
}

function requestKey(value: unknown): string | undefined {
  if (typeof value === 'string' || typeof value === 'number') {
    return JSON.stringify(value)
  }
  return undefined
}

function parseLspMessage(message: string): ParsedLspMessage | null {
  try {
    return JSON.parse(message) as ParsedLspMessage
  } catch {
    return null
  }
}

export function lspMessagePriority(
  message: string,
  parsed?: ParsedLspMessage | null
): LspMessagePriority {
  const value = parsed === undefined ? parseLspMessage(message) : parsed
  if (!value) return 'interactive'
  const method = typeof value.method === 'string' ? value.method : ''
  if (
    method === 'initialize' ||
    method === 'initialized' ||
    method === 'shutdown' ||
    method === 'exit' ||
    method === 'textDocument/didOpen' ||
    method === 'textDocument/didChange' ||
    method === 'textDocument/didClose' ||
    method === 'textDocument/didSave' ||
    method === 'workspace/didChangeConfiguration' ||
    method === 'workspace/didChangeWatchedFiles'
  ) {
    return 'sync'
  }
  if (isBackgroundMethod(method)) {
    return 'background'
  }
  return 'interactive'
}

function messageRequestId(parsed: ParsedLspMessage | null): string | undefined {
  if (!parsed) return undefined
  if (parsed.method === '$/cancelRequest') {
    return requestKey(parsed.params?.id)
  }
  // Replies to server-initiated requests have a separate ID namespace and
  // must never be mistaken for cancellable client requests.
  return typeof parsed.method === 'string' ? requestKey(parsed.id) : undefined
}

function messageUri(parsed: ParsedLspMessage | null): string | undefined {
  const uri = parsed?.params?.textDocument?.uri
  return typeof uri === 'string' ? uri : undefined
}

function isBackgroundMethod(method: string): boolean {
  return (
    method === 'textDocument/semanticTokens/full' ||
    method === 'textDocument/semanticTokens/full/delta' ||
    method === 'textDocument/semanticTokens/range' ||
    method === 'textDocument/documentLink' ||
    method === 'textDocument/foldingRange' ||
    method === 'textDocument/inlayHint' ||
    method === 'textDocument/documentColor'
  )
}

function backgroundKey(parsed: ParsedLspMessage | null): string | undefined {
  const method = typeof parsed?.method === 'string' ? parsed.method : undefined
  if (!method) return undefined
  return method.startsWith('textDocument/semanticTokens/') ? 'semanticTokens' : method
}

function isCancelRequest(parsed: ParsedLspMessage | null): boolean {
  return parsed?.method === '$/cancelRequest'
}

/**
 * Serialize LSP messages while allowing interactive work to pass queued
 * background requests. Document-sync messages remain ordered with one
 * another and therefore form the barrier before a request for the new text.
 *
 * Synchronization and interactive messages are handed to `execute` together,
 * which keeps completion from paying one IPC hop for didChange and another
 * for the request. Background requests run separately, one at a time, so a
 * slow folding/link/token pass cannot delay delivery of foreground responses.
 * New messages arriving mid-drain join the next priority-selected batch.
 */
export class LspSendQueue {
  private readonly pending: QueuedMessage[] = []
  private running = false
  private drainScheduled = false
  private failed = false
  private failure: Error | null = null
  private lastSyncSeq = 0
  private deliveredSyncSeq = 0
  private syncWaiters: Array<{ seq: number; resolve: () => void; reject: (error: Error) => void }> =
    []

  constructor(
    private readonly execute: (messages: string[]) => Promise<void>,
    private readonly options: LspSendQueueOptions
  ) {}

  send(message: string): void {
    if (this.failed) return
    const parsed = parseLspMessage(message)
    const priority = lspMessagePriority(message, parsed)
    const requestId = messageRequestId(parsed)
    if (isCancelRequest(parsed) && requestId) {
      // The host has never seen queued work, so cancellation can complete
      // locally without consuming an IPC call or a server analysis pass.
      if (this.cancelQueued(queued => queued.requestId === requestId)) return
    } else if (priority === 'background') {
      this.supersedeBackground(messageUri(parsed), backgroundKey(parsed), requestId)
    }
    this.pending.push({
      message,
      priority,
      syncSeq: priority === 'sync' ? ++this.lastSyncSeq : undefined,
      requestId: isCancelRequest(parsed) ? undefined : requestId,
      uri: messageUri(parsed),
      backgroundKey: priority === 'background' ? backgroundKey(parsed) : undefined
    })
    this.scheduleDrain()
  }

  /**
   * Resolve once every document-sync message queued so far has reached the
   * host. Requests that bypass the queue (typed queries) wait on this so they
   * never read text older than an edit the editor already sent.
   */
  whenSynchronized(): Promise<void> {
    if (this.failure) return Promise.reject(this.failure)
    const seq = this.lastSyncSeq
    if (this.deliveredSyncSeq >= seq) return Promise.resolve()
    return new Promise((resolve, reject) => this.syncWaiters.push({ seq, resolve, reject }))
  }

  /** Revision of document synchronization admitted to this queue. */
  get syncRevision(): number {
    return this.lastSyncSeq
  }

  get pendingCount(): number {
    return this.failed ? 0 : this.pending.length + Number(this.running)
  }

  /** Test hook: number of messages waiting, excluding any in-flight batch. */
  get queuedCount(): number {
    return this.pending.length
  }

  private cancelQueued(matches: (queued: QueuedMessage) => boolean): boolean {
    const cancelled: QueuedMessage[] = []
    for (let index = this.pending.length - 1; index >= 0; index--) {
      const queued = this.pending[index]!
      if (queued.requestId !== undefined && matches(queued)) {
        this.pending.splice(index, 1)
        cancelled.push(queued)
      }
    }
    for (const queued of cancelled) {
      this.options.onResponse(
        JSON.stringify({
          jsonrpc: '2.0',
          id: JSON.parse(queued.requestId!),
          error: { code: -32800, message: 'Request cancelled before dispatch' }
        })
      )
    }
    return cancelled.length > 0
  }

  private supersedeBackground(
    uri: string | undefined,
    key: string | undefined,
    requestId: string | undefined
  ): void {
    if (!uri || !key || !requestId) return
    this.cancelQueued(
      queued =>
        queued.priority === 'background' && queued.uri === uri && queued.backgroundKey === key
    )
  }

  private nextBatch(): QueuedMessage[] {
    // Preserve the causal order of synchronization and interactive messages.
    // Only background requests may move behind foreground work. This means a
    // didChange queued before completion remains its barrier, while a later
    // didChange can never be pulled ahead of an already-issued request.
    const foreground = this.pending.filter(({ priority }) => priority !== 'background')
    if (foreground.length > 0) {
      const background = this.pending.filter(({ priority }) => priority === 'background')
      this.pending.length = 0
      this.pending.push(...background)
      return foreground
    }
    const background = this.pending.shift()
    return background ? [background] : []
  }

  private scheduleDrain(): void {
    if (this.running || this.drainScheduled) return
    this.drainScheduled = true
    queueMicrotask(() => {
      this.drainScheduled = false
      void this.drain()
    })
  }

  private async drain(): Promise<void> {
    if (this.running || this.failed) return
    this.running = true
    try {
      while (!this.failed && this.pending.length > 0) {
        const queued = this.nextBatch()
        if (queued.length === 0) break
        await this.executeWithTimeout(queued.map(({ message }) => message))
        this.markDelivered(queued)
      }
    } catch (error) {
      this.fail(error)
    } finally {
      this.running = false
      if (!this.failed && this.pending.length > 0) this.scheduleDrain()
    }
  }

  private markDelivered(batch: QueuedMessage[]): void {
    for (const { syncSeq } of batch) {
      if (syncSeq !== undefined) this.deliveredSyncSeq = Math.max(this.deliveredSyncSeq, syncSeq)
    }
    const ready = this.syncWaiters.filter(waiter => waiter.seq <= this.deliveredSyncSeq)
    this.syncWaiters = this.syncWaiters.filter(waiter => waiter.seq > this.deliveredSyncSeq)
    for (const waiter of ready) waiter.resolve()
  }

  private async executeWithTimeout(messages: string[]): Promise<void> {
    const timeoutMs = this.options.executionTimeoutMs
    if (timeoutMs === undefined || timeoutMs <= 0) {
      await this.execute(messages)
      return
    }
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      await Promise.race([
        this.execute(messages),
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(
            () => reject(new Error(`LSP transport stalled for ${timeoutMs}ms`)),
            timeoutMs
          )
        })
      ])
    } finally {
      if (timer !== undefined) clearTimeout(timer)
    }
  }

  private fail(error: unknown): void {
    if (this.failed) return
    this.failed = true
    this.pending.length = 0
    const normalized = error instanceof Error ? error : new Error(String(error))
    this.failure = normalized
    for (const waiter of this.syncWaiters.splice(0)) waiter.reject(normalized)
    this.options.onFailure?.(normalized)
  }
}
