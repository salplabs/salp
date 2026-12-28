import type { ServerMessage } from '@salpland/lsp-client'
import type { LspRequestConnection } from './lspRequests'

type Request = { method: string; params: any }

/** A connection whose server gives every request the same answer. */
export function answeringConnection(
  result: unknown,
  onRequest?: (request: Request) => void
): LspRequestConnection {
  const answers = new Map<string, (message: ServerMessage) => void>()
  return {
    ready: Promise.resolve(),
    send(message) {
      const { id, method, params } = JSON.parse(message)
      onRequest?.({ method, params })
      queueMicrotask(() => answers.get(id)?.({ id, result }))
    },
    expectAnswer(id, handler) {
      answers.set(id, handler)
      return () => void answers.delete(id)
    },
    subscribe: () => () => {}
  }
}
