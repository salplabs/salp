import { createGenerationGate } from '@salpland/task-queue'
import { LspSendQueue } from './lspQueue'

export type LspMessageBatch = {
  messages: string[]
  pending: boolean
}

/** Claims an app-owned response; `message` is the shared parse of `value`. */
type LspRequestHandler = (value: string, message?: () => unknown) => boolean

function parseMessage(value: string): unknown {
  try {
    return JSON.parse(value)
  } catch {
    return undefined
  }
}

/** Slightly longer than the CodeMirror request timeout; Rust resets the
 * isolated session worker before this watchdog fires. */
export const LSP_TRANSPORT_TIMEOUT_MS = 16_000

/**
 * Subscriber fan-out, send queue and background-message delivery shared by
 * every host. Background results arrive through `awaitMessages`, a request
 * the host holds until it has messages; at most one is outstanding.
 */
export function createLspTransport(options: {
  isActive: () => boolean
  send: (messages: string[]) => Promise<LspMessageBatch | undefined>
  awaitMessages: () => Promise<LspMessageBatch>
  onFailure: (error: Error) => void
}) {
  const subscribers = new Set<(value: string) => void>()
  const requestSubscribers = new Set<LspRequestHandler>()
  /** Listen-loop generation; bump retires an in-flight awaitMessages drain. */
  const listenGate = createGenerationGate()
  let listening = false
  /** Work arrived while a listen loop was already running. */
  let wanted = false
  let listenTail = Promise.resolve()
  let failure: Error | null = null
  const fail = (error: unknown) => {
    failure = error instanceof Error ? error : new Error(String(error))
    options.onFailure(failure)
  }

  function listenIsLive(generation: number): boolean {
    return options.isActive() && listenGate.isCurrent(generation)
  }

  function deliver(responses: string[] | undefined): void {
    for (const response of responses ?? []) {
      let claimed = false
      // Request handlers match by id; parse once for all of them, and only
      // when one is waiting. The CodeMirror client parses its own copy.
      let parsed: { value: unknown } | undefined
      const message = () => (parsed ??= { value: parseMessage(response) }).value
      for (const handler of requestSubscribers) {
        claimed = handler(response, message) || claimed
      }
      if (claimed) continue
      for (const handler of subscribers) {
        handler(response)
      }
    }
  }

  /** Keep one `awaitMessages` request outstanding until no work is pending. */
  function startListen(): Promise<void> {
    if (!options.isActive()) return Promise.resolve()
    if (listening) {
      wanted = true
      return listenTail
    }
    listening = true
    wanted = false
    const generation = listenGate.generation
    listenTail = (async () => {
      try {
        let pending = true
        while (listenIsLive(generation) && (pending || wanted)) {
          wanted = false
          const batch = await options.awaitMessages()
          if (!listenIsLive(generation)) return
          deliver(batch.messages)
          pending = batch.pending
        }
      } catch (error) {
        if (listenIsLive(generation)) fail(error)
      } finally {
        if (listenGate.isCurrent(generation)) {
          listening = false
          wanted = false
        }
      }
    })()
    return listenTail
  }

  function applyBatch(batch: LspMessageBatch): void {
    deliver(batch.messages)
    if (batch.pending) startListen()
  }

  function stop(): void {
    listenGate.bump()
    listening = false
    wanted = false
  }

  const sendQueue = new LspSendQueue(
    async messages => {
      const batch = await options.send(messages)
      if (batch) applyBatch(batch)
    },
    {
      onResponse: response => deliver([response]),
      executionTimeoutMs: LSP_TRANSPORT_TIMEOUT_MS,
      onFailure: options.onFailure
    }
  )

  return {
    sendQueue,
    applyBatch,
    listen: startListen,
    stop,
    /** Wait for analysis completion AND delivery of the final notification batch.
     * A new edit admitted during the drain requires another complete pass. */
    async whenIdle() {
      const generation = listenGate.generation
      for (;;) {
        const revision = sendQueue.syncRevision
        await sendQueue.whenSynchronized()
        if (!listenIsLive(generation)) {
          throw new Error('The language connection changed while waiting for diagnostics.')
        }
        if (failure) throw failure
        await startListen()
        if (failure) throw failure
        if (!listenIsLive(generation)) {
          throw new Error('The language connection changed while waiting for diagnostics.')
        }
        if (revision === sendQueue.syncRevision) return
      }
    },
    clearSubscribers() {
      subscribers.clear()
      requestSubscribers.clear()
    },
    handlers: {
      subscribe: (handler: (value: string) => void) => void subscribers.add(handler),
      unsubscribe: (handler: (value: string) => void) => void subscribers.delete(handler),
      subscribeRequest: (handler: LspRequestHandler) => void requestSubscribers.add(handler),
      unsubscribeRequest: (handler: LspRequestHandler) => void requestSubscribers.delete(handler)
    }
  }
}
