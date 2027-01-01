import { LspSendQueue } from './lspQueue'

/** Slightly longer than the timeout of an editor request; Rust resets the
 * isolated session worker before this watchdog fires. */
export const LSP_TRANSPORT_TIMEOUT_MS = 16_000

/**
 * Notices a host that stopped answering. Starting work costs a clock read: the timer runs on past
 * finished work and only then looks whether anything has been waiting for too long.
 */
export class Watchdog {
  #timer: ReturnType<typeof setTimeout> | undefined
  /** Since when the host owes an answer to sent messages and to the listener, or Infinity. */
  #sending = Infinity
  #listening = Infinity

  constructor(private readonly onStall: (error: Error) => void) {}

  /** The host has just been asked, or has just answered while it still owes something. */
  sending(isBusy: boolean): void {
    this.#sending = isBusy ? this.#now() : Infinity
  }

  listening(isBusy: boolean): void {
    this.#listening = isBusy ? this.#now() : Infinity
  }

  stop(): void {
    clearTimeout(this.#timer)
    this.#timer = undefined
    this.#sending = this.#listening = Infinity
  }

  #now(): number {
    this.#timer ??= setTimeout(this.#check, LSP_TRANSPORT_TIMEOUT_MS)
    return performance.now()
  }

  readonly #check = (): void => {
    this.#timer = undefined
    const { onStall } = this
    const since = Math.min(this.#sending, this.#listening)
    if (since === Infinity) return
    const left = since + LSP_TRANSPORT_TIMEOUT_MS - performance.now()
    if (left > 0) this.#timer = setTimeout(this.#check, left)
    else {
      const what = since === this.#sending ? 'sendMessages' : 'awaitMessages'
      this.stop()
      onStall(new Error(`LSP transport stalled for ${LSP_TRANSPORT_TIMEOUT_MS}ms (${what})`))
    }
  }
}

/**
 * Drives one language session: sends what editors say, and keeps one `awaitMessages` request
 * outstanding while background work is pending. It runs next to the service: in the worker on the
 * web, and on the page for the desktop host.
 */
export class LspPump<M, B extends { readonly pending: boolean }> {
  readonly queue: LspSendQueue<M, B | undefined>
  #isListening = false
  /** Work arrived while a listen loop was already running. */
  #isWanted = false
  #isStopped = false
  #listened: Promise<void> = Promise.resolve()

  constructor(
    private readonly options: {
      send: (messages: M[]) => Promise<B | undefined>
      awaitMessages: () => Promise<B>
      /** Gets what the host says, and undefined if messages are done without an answer. */
      onBatch: (batch: B | undefined) => void
      onFailure: (error: Error) => void
      watchdog?: Watchdog
    }
  ) {
    const { watchdog } = options
    this.queue = new LspSendQueue<M, B | undefined>(
      async messages => {
        watchdog?.sending(true)
        const batch = await options.send(messages)
        watchdog?.sending(false)
        return batch
      },
      {
        onSettled: batch => {
          if (this.#isStopped) return
          options.onBatch(batch)
          if (batch?.pending) void this.listen()
        },
        onFailure: error => this.#fail(error)
      }
    )
  }

  /** Whether the host is asked again for more messages. */
  get isListening(): boolean {
    return this.#isListening
  }

  /** Asks for messages until no work is pending. Overlapping calls share the loop. */
  listen(): Promise<void> {
    if (this.#isStopped) return Promise.resolve()
    this.#isWanted = true
    if (!this.#isListening) {
      this.#isListening = true
      this.#listened = this.#listen()
    }
    return this.#listened
  }

  stop(error: Error): void {
    if (this.#isStopped) return
    this.#isStopped = true
    this.#isListening = false
    this.options.watchdog?.stop()
    this.queue.fail(error)
  }

  async #listen(): Promise<void> {
    const { watchdog } = this.options
    try {
      for (let isPending = true; isPending;) {
        this.#isWanted = false
        watchdog?.listening(true)
        const batch = await this.options.awaitMessages()
        if (this.#isStopped) return
        isPending = this.#isListening = batch.pending || this.#isWanted
        if (!isPending) watchdog?.listening(false)
        this.options.onBatch(batch)
      }
    } catch (error) {
      this.#fail(error)
    }
  }

  #fail(cause: unknown): void {
    if (this.#isStopped) return
    const error = cause instanceof Error ? cause : new Error(String(cause))
    this.stop(error)
    this.options.onFailure(error)
  }
}
