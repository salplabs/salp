import { afterEach, expect, it, vi } from 'vite-plus/test'

afterEach(() => vi.unstubAllGlobals())
it('settles failed decode work and creates a fresh decoder without accepting stale events', async () => {
  vi.resetModules()
  const workers: DecoderWorker[] = []
  class DecoderWorker {
    onmessage?: (event: MessageEvent) => void
    onmessageerror?: (event: MessageEvent) => void
    onerror?: (event: ErrorEvent) => void
    terminate = vi.fn()
    request?: { id: number; bytes: Uint8Array }
    constructor() {
      workers.push(this)
    }
    postMessage(request: { id: number; bytes: Uint8Array }) {
      this.request = request
    }
  }
  vi.stubGlobal('Worker', DecoderWorker)
  const { decodeWorldChunkOutcomesAsync } = await import('./worldPreviewDecoder')
  const first = decodeWorldChunkOutcomesAsync(new Uint8Array(0))
  const rejected = expect(first).rejects.toThrow('decoded')
  workers[0]!.onmessageerror?.({} as MessageEvent)
  await rejected
  const second = decodeWorldChunkOutcomesAsync(new Uint8Array(0))
  workers[0]!.onerror?.({ message: 'late' } as ErrorEvent)
  workers[1]!.onmessage?.({
    data: { id: workers[1]!.request!.id, ok: true, result: [] }
  } as MessageEvent)
  await expect(second).resolves.toEqual([])
  expect(workers[0]!.terminate).toHaveBeenCalledOnce()
  expect(workers[1]!.terminate).not.toHaveBeenCalled()
})
