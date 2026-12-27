import { expect, it, vi } from 'vite-plus/test'
import { createWorkerRpc } from './workerRpc'
import { HostFailure, isCancellation } from './protocol'

function transport() {
  return {
    onmessage: undefined as ((event: MessageEvent) => void) | undefined,
    onerror: undefined as ((event: ErrorEvent) => void) | undefined,
    onmessageerror: undefined as ((event: MessageEvent) => void) | undefined,
    terminate: vi.fn(),
    postMessage: vi.fn()
  }
}
it('removes failed sends while preserving subsequent replies and transfer lists', async () => {
  const worker = transport()
  const rpc = createWorkerRpc(worker as unknown as Worker, 'test worker')
  worker.postMessage.mockImplementationOnce(() => {
    throw new DOMException('cannot clone', 'DataCloneError')
  })
  await expect(rpc.request({ type: 'bad' })).rejects.toThrow('cannot clone')
  const buffer = new ArrayBuffer(4)
  const result = rpc.request({ type: 'good', buffer }, [buffer])
  const request = worker.postMessage.mock.calls.at(-1)![0]
  expect(worker.postMessage.mock.calls.at(-1)![1]).toEqual([buffer])
  worker.onmessage?.({ data: { id: request.id, ok: true, result: 9 } } as MessageEvent)
  await expect(result).resolves.toBe(9)
  rpc.dispose()
})

it('settles all work on malformed responses, ignores late events and releases once', async () => {
  const worker = transport()
  const onFailure = vi.fn()
  const rpc = createWorkerRpc(worker as unknown as Worker, 'test worker', onFailure)
  const first = rpc.request({ type: 'a' })
  const second = rpc.request({ type: 'b' })
  const rejected = Promise.all([
    expect(first).rejects.toThrow('invalid response'),
    expect(second).rejects.toThrow('invalid response')
  ])
  worker.onmessage?.({ data: {} } as MessageEvent)
  await rejected
  worker.onerror?.({ message: 'late error' } as ErrorEvent)
  rpc.dispose()
  expect(worker.terminate).toHaveBeenCalledOnce()
  expect(onFailure).toHaveBeenCalledOnce()
})

it('fails pending work with a reported panic before the trap', async () => {
  const worker = transport()
  const onFailure = vi.fn()
  const rpc = createWorkerRpc(worker as unknown as Worker, 'test worker', onFailure)
  const pending = rpc.request({ type: 'a' })
  worker.onmessage?.({
    data: { type: 'salp:panic', message: 'panicked at src/lib.rs:1:1:\nboom' }
  } as MessageEvent)
  await expect(pending).rejects.toThrow('test worker panicked: panicked at src/lib.rs:1:1:\nboom')
  worker.onerror?.({ message: 'Uncaught RuntimeError: unreachable' } as ErrorEvent)
  expect(worker.terminate).toHaveBeenCalledOnce()
  expect(onFailure).toHaveBeenCalledOnce()
})

it('treats only the tagged report as a panic', async () => {
  const worker = transport()
  const rpc = createWorkerRpc(worker as unknown as Worker, 'test worker')
  const pending = rpc.request({ type: 'a' })
  const { id } = worker.postMessage.mock.calls.at(-1)![0]
  worker.onmessage?.({ data: { id, ok: true, result: { panic: 'a field' } } } as MessageEvent)
  await expect(pending).resolves.toEqual({ panic: 'a field' })
  expect(rpc.closed).toBe(false)
  rpc.dispose()
})

it('preserves typed cancellation and recognizes local DOM cancellation', () => {
  expect(
    isCancellation(
      new HostFailure({ code: 'cancelled', message: 'obsolete', paths: ['world'], causes: [] })
    )
  ).toBe(true)
  expect(isCancellation(new DOMException('obsolete', 'AbortError'))).toBe(true)
  expect(isCancellation(new Error('other failure'))).toBe(false)
})
