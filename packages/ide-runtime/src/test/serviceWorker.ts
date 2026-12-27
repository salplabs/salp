import { afterEach, beforeEach, expect, vi } from 'vite-plus/test'
import type { ServiceWorkerRequest } from '../workerServiceTransport'

export function serviceWorker(load: () => Promise<unknown>) {
  const scope = { onmessage: (_: MessageEvent) => {}, postMessage: vi.fn() }
  let nextId = 1
  beforeEach(async () => {
    vi.resetModules()
    vi.clearAllMocks()
    nextId = 1
    vi.stubGlobal('self', scope)
    await load()
  })
  afterEach(() => vi.unstubAllGlobals())
  async function call(body: ServiceWorkerRequest) {
    const id = nextId++
    scope.onmessage({ data: { ...body, id } } as MessageEvent)
    await vi.waitFor(() =>
      expect(scope.postMessage.mock.calls.some(([reply]) => reply.id === id)).toBe(true)
    )
    return scope.postMessage.mock.calls.find(([reply]) => reply.id === id)!
  }
  return { scope, call }
}
