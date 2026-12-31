import type { MessageInfo, ServerMessage } from '@salplabs/pegea-lsp'
import type { LspMessageBatch } from './lspBinary'
import type { ConnectLink } from './lspLink'

type MessageHandler = (message: ServerMessage) => void

function parseMessage(value: string): ServerMessage | null {
  try {
    return JSON.parse(value) as ServerMessage | null
  } catch {
    console.warn('[salp-lsp] Received a message that is not JSON')
    return null
  }
}

/** Hands what the server says to everyone who listens. Every host shares it. */
export function createLspTransport(connect: ConnectLink, onFailure: (error: Error) => void) {
  const subscribers = new Set<MessageHandler>()
  /** What a prewarmed server said before the editors were there to listen. */
  let early: ServerMessage[] | null = []
  /** Requests of the app that did not come from the client of the editors, by id. */
  const answers = new Map<string, MessageHandler>()
  let failure: Error | null = null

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
  function deliverAll({ messages }: LspMessageBatch): void {
    for (const text of messages) {
      const message = typeof text === 'string' ? parseMessage(text) : text
      if (message) deliver(message)
    }
  }

  const link = connect({
    onBatch: deliverAll,
    onFailure(error) {
      failure = error
      onFailure(error)
    }
  })

  return {
    link,
    applyBatch(batch: LspMessageBatch): void {
      deliverAll(batch)
      if (batch.pending) void link.listen()
    },
    /** `error` is for those who still wait for the server. */
    stop(error: Error): void {
      failure ??= error
      link.stop(error)
    },
    /** Wait for analysis completion AND delivery of the final notification batch.
     * A new edit admitted during the drain requires another complete pass. */
    async whenIdle() {
      let admitted: number
      do {
        admitted = link.barrier.admitted
        await link.barrier.wait()
        await link.listen()
        if (failure) throw failure
      } while (admitted !== link.barrier.admitted)
    },
    clearSubscribers() {
      subscribers.clear()
      early = null
      answers.clear()
    },
    handlers: {
      send: (message: string, info: MessageInfo) => link.send(message, info),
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
