import { afterEach, beforeEach, expect, it, vi } from 'vite-plus/test'
import { isBedrockDataMessage } from './bedrockDataShare'
import { openWebWorldSession } from './webAdapter'
import { encodeFrame, MAX_WORLD_EDITS_PER_REQUEST } from '@salplabs/protocol'

class WorldWorker {
  static instance: WorldWorker
  onmessage?: (event: MessageEvent) => void
  onerror?: (event: ErrorEvent) => void
  onmessageerror?: (event: MessageEvent) => void
  terminate = vi.fn()
  /** Frame calls carry their operation type beside the transferred frame. */
  requests: Array<{ id: number; type: string }> = []
  hold = false
  constructor() {
    WorldWorker.instance = this
  }
  postMessage(request: { id: number; type: string }) {
    if (isBedrockDataMessage(request)) return
    this.requests.push(request)
    if (!this.hold)
      queueMicrotask(() =>
        this.reply(request.id, {
          domain: 'world',
          response:
            request.type === 'openSession'
              ? { type: 'sessionOpened', sessionId: 'world-1', name: 'world', metadata: {} }
              : { type: 'empty' }
        })
      )
  }
  reply(id: number, response: unknown) {
    this.onmessage?.({
      data: { id, ok: true, result: encodeFrame(response).buffer }
    } as MessageEvent)
  }
}
const root = {} as FileSystemDirectoryHandle
beforeEach(() => vi.stubGlobal('Worker', WorldWorker))
afterEach(() => vi.unstubAllGlobals())

it('rejects oversized edit batches with invalid-input before posting to the worker', async () => {
  const session = await openWebWorldSession(root, 'world')
  const edits = Array.from({ length: MAX_WORLD_EDITS_PER_REQUEST + 1 }, () => ({
    x: 0,
    y: 0,
    z: 0,
    erase: true
  }))
  await expect(session.applyEdits(edits)).rejects.toMatchObject({ code: 'invalid-input' })
  expect(WorldWorker.instance.requests.some(request => request.type === 'applyEdits')).toBe(false)
  await session.close()
})

it('preserves host error codes, paths and causes', async () => {
  const session = await openWebWorldSession(root, 'world')
  const worker = WorldWorker.instance
  worker.hold = true
  const save = session.save()
  const failure = {
    code: 'commit-failed',
    message: 'disk failed',
    paths: ['world/db'],
    causes: ['denied']
  }
  worker.onmessage?.({
    data: { id: worker.requests.at(-1)!.id, ok: false, error: failure }
  } as MessageEvent)
  await expect(save).rejects.toMatchObject(failure)
})

it('settles work after decoding fails even if termination throws', async () => {
  const session = await openWebWorldSession(root, 'world')
  const worker = WorldWorker.instance
  worker.hold = true
  worker.terminate.mockImplementation(() => {
    throw new Error('termination failed')
  })
  const save = session.save()
  const rejected = expect(save).rejects.toBeInstanceOf(AggregateError)
  expect(() => worker.onmessageerror?.({} as MessageEvent)).not.toThrow()
  await rejected
  await expect(session.save()).rejects.toBeInstanceOf(AggregateError)
  expect(worker.terminate).toHaveBeenCalledOnce()
})

it('returns one close promise and rejects calls admitted after close starts', async () => {
  const session = await openWebWorldSession(root, 'world')
  const worker = WorldWorker.instance
  worker.hold = true
  const close = session.close()
  expect(session.close()).toBe(close)
  await expect(session.save()).rejects.toMatchObject({ code: 'closed' })
  await vi.waitFor(() => expect(worker.requests.at(-1)?.type).toBe('closeSession'))
  worker.reply(worker.requests.at(-1)!.id, { domain: 'world', response: { type: 'empty' } })
  await close
  expect(worker.requests.filter(request => request.type === 'closeSession')).toHaveLength(1)
  expect(worker.terminate).toHaveBeenCalledOnce()
})

it('preserves host close failure alongside termination failure', async () => {
  const session = await openWebWorldSession(root, 'world')
  const worker = WorldWorker.instance
  worker.hold = true
  worker.terminate.mockImplementation(() => {
    throw new Error('termination failed')
  })
  const close = session.close()
  const rejected = expect(close).rejects.toMatchObject({
    errors: [expect.objectContaining({ message: 'host close failed' }), expect.any(AggregateError)]
  })
  await vi.waitFor(() => expect(worker.requests.at(-1)?.type).toBe('closeSession'))
  worker.onmessage?.({
    data: {
      id: worker.requests.at(-1)!.id,
      ok: false,
      error: {
        code: 'internal',
        message: 'host close failed',
        paths: [],
        causes: []
      }
    }
  } as MessageEvent)
  await rejected
})
