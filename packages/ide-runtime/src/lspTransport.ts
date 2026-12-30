import type { MessageInfo, ServerMessage } from '@salpland/pegea-lsp'
import { createGenerationGate } from '@salpland/task-queue'
import { LspSendQueue } from './lspQueue'

export type LspMessageBatch = {
  messages: (string | ServerMessage)[]
  pending: boolean
}

type MessageHandler = (message: ServerMessage) => void

function parseMessage(value: string): ServerMessage | null {
  try {
    return JSON.parse(value) as ServerMessage | null
  } catch {
    console.warn('[salp-lsp] Received a message that is not JSON')
    return null
  }
}

/** Slightly longer than the timeout of an editor request; Rust resets the
 * isolated session worker before this watchdog fires. */
export const LSP_TRANSPORT_TIMEOUT_MS = 16_000

/**
 * Subscriber fan-out, send queue and background-message delivery shared by
 * every host. Background results arrive through `awaitMessages`, a request
 * the host holds until it has messages; at most one is outstanding.
 */
export function createLspTransport(options: {
  isActive: () => boolean
  send: (messages: (string | Uint8Array)[]) => Promise<LspMessageBatch | undefined>
  awaitMessages: () => Promise<LspMessageBatch>
  onFailure: (error: Error) => void
}) {
  const subscribers = new Set<MessageHandler>()
  /** What a prewarmed server said before the editors were there to listen. */
  let early: ServerMessage[] | null = []
  /** Requests of the app that did not come from the client of the editors, by id. */
  const answers = new Map<string, MessageHandler>()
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

  function deliver(message: ServerMessage): void {
    if (typeof message.id === 'string' && message.method === undefined) {
      const answer = answers.get(message.id)
      if (answer) {
        answers.delete(message.id)
        answer(message)
        return
      }
    }
    if (early) early.push(message)
    else for (const handler of subscribers) handler(message)
  }

  /** Every message is parsed once, here, for everyone who listens. */
  function deliverAll(messages: readonly (string | ServerMessage)[]): void {
    for (const text of messages) {
      const message = typeof text === 'string' ? parseMessage(text) : text
      if (message) deliver(message)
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
          deliverAll(batch.messages)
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
    deliverAll(batch.messages)
    if (batch.pending) startListen()
  }

  function stop(): void {
    listenGate.bump()
    listening = false
    wanted = false
  }

  const sendQueue = new LspSendQueue<string | Uint8Array>(
    async messages => {
      const batch = await options.send(messages)
      if (batch) applyBatch(batch)
    },
    {
      onResponse: deliver,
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
      early = null
      answers.clear()
    },
    handlers: {
      send: (message: string, info: MessageInfo) => sendQueue.send(message, info),
      subscribe(handler: MessageHandler) {
        subscribers.add(handler)
        const missed = early
        early = null
        if (missed) for (const message of missed) handler(message)
        return () => void subscribers.delete(handler)
      },
      expectAnswer(id: string, handler: MessageHandler) {
        answers.set(id, handler)
        return () => void answers.delete(id)
      }
    }
  }
}
