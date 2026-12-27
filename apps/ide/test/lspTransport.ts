import type { Transport } from '@salpland/codemirror-lsp'
import { afterEach, beforeEach, vi } from 'vitest'

type Message = { id?: number; method: string; params: Record<string, unknown> }

export class FeatureTransport implements Transport {
  listener?: (message: string) => void
  messages: Message[] = []
  subscribe(listener: (message: string) => void) {
    this.listener = listener
  }
  unsubscribe() {
    this.listener = undefined
  }
  send(message: string) {
    this.messages.push(JSON.parse(message))
  }
  reply(request: Message, result: unknown) {
    this.listener?.(JSON.stringify({ jsonrpc: '2.0', id: request.id, result }))
  }

  requests(method: string) {
    return this.messages.filter(message => message.method === method)
  }
}

export function useLspTimers() {
  const cleanup: Array<() => void> = []
  beforeEach(() => vi.useFakeTimers())
  afterEach(() => {
    for (const dispose of cleanup.splice(0).reverse()) dispose()
    vi.useRealTimers()
  })
  return cleanup
}
