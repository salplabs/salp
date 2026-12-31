import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test'
import { installLockQueue, installMemoryCaches } from './test/cacheStorage'
import bedrockDataUrl from '@salplabs/salp-wasm/bedrock-data'
import {
  BEDROCK_CACHE_NAME,
  BEDROCK_DATA_MESSAGE,
  cloneBedrockBufferForTransfer,
  deliverBedrockDataToWorker,
  invalidateSharedBedrockBytes,
  loadSharedBedrockBytes,
  provideSharedBedrockBytes,
  resetBedrockDataShare
} from './bedrockDataShare'

/** Arbitrary payload size; the share logic never inspects the bytes. */
const BEDROCK_BYTES = 4096

function mockBedrockFetch(bytes = BEDROCK_BYTES, latencyMs = 0) {
  const payload = new Uint8Array(bytes)
  payload[0] = 0x53 // S
  payload[1] = 0x41 // A
  const fetchMock = vi.fn(async () => {
    if (latencyMs) await new Promise(resolve => setTimeout(resolve, latencyMs))
    return new Response(payload, { status: 200 })
  })
  vi.stubGlobal('fetch', fetchMock)
  return { fetchMock, payload }
}

describe('bedrockDataShare', () => {
  beforeEach(async () => {
    installMemoryCaches('basic')
    installLockQueue()
    await resetBedrockDataShare({ clearCache: true })
  })
  afterEach(async () => {
    await resetBedrockDataShare({ clearCache: true })
    vi.unstubAllEnvs()
    vi.unstubAllGlobals()
  })

  it('fetches the catalog once and serves later workers from Cache Storage', async () => {
    const { fetchMock } = mockBedrockFetch()
    const first = await loadSharedBedrockBytes()
    expect(first.byteLength).toBe(BEDROCK_BYTES)
    expect(fetchMock).toHaveBeenCalledTimes(1)

    // Simulate a second dedicated worker heap: drop in-memory memo, keep Cache Storage.
    await resetBedrockDataShare()

    const second = await loadSharedBedrockBytes()
    expect(second.byteLength).toBe(BEDROCK_BYTES)
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('bypasses an old catalog at a stable Vite development URL without deleting production cache entries', async () => {
    const cache = await caches.open(BEDROCK_CACHE_NAME)
    const stale = new Uint8Array([1, 2])
    await cache.put(bedrockDataUrl, new Response(stale))
    const open = vi.spyOn(caches, 'open')
    const { fetchMock, payload } = mockBedrockFetch()
    vi.stubEnv('VITEST', '')
    vi.stubEnv('NODE_ENV', 'development')
    vi.stubEnv('DEV', true)

    expect(await loadSharedBedrockBytes()).toEqual(payload)
    await resetBedrockDataShare()
    expect(await loadSharedBedrockBytes()).toEqual(payload)
    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(open).not.toHaveBeenCalled()
    expect(new Uint8Array(await (await cache.match(bedrockDataUrl))!.arrayBuffer())).toEqual(stale)
  })

  it('keeps the versioned catalog cache authoritative in production across worker heaps', async () => {
    const cache = await caches.open(BEDROCK_CACHE_NAME)
    const cached = new Uint8Array([3, 4, 5])
    await cache.put(bedrockDataUrl, new Response(cached))
    const { fetchMock } = mockBedrockFetch()
    vi.stubEnv('VITEST', '')
    vi.stubEnv('NODE_ENV', 'production')
    vi.stubEnv('DEV', false)

    expect(await loadSharedBedrockBytes()).toEqual(cached)
    await resetBedrockDataShare()
    expect(await loadSharedBedrockBytes()).toEqual(cached)
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('coordinates concurrent build+language loads under one network fetch', async () => {
    const { fetchMock } = mockBedrockFetch(BEDROCK_BYTES, 25)
    const a = loadSharedBedrockBytes()
    const sameHeap = loadSharedBedrockBytes()
    expect(sameHeap).toBe(a)
    await a
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('accepts transferable main-thread delivery without a worker fetch', async () => {
    const { fetchMock } = mockBedrockFetch()
    const buffer = await cloneBedrockBufferForTransfer()
    expect(fetchMock).toHaveBeenCalledTimes(1)
    await resetBedrockDataShare({ clearCache: true })
    provideSharedBedrockBytes(new Uint8Array(buffer))
    const bytes = await loadSharedBedrockBytes()
    expect(bytes.byteLength).toBe(BEDROCK_BYTES)
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('leaves coordinated storage reads to the worker and releases the JS copy after load', async () => {
    const { fetchMock } = mockBedrockFetch()
    const worker = { postMessage: vi.fn() }
    deliverBedrockDataToWorker(worker as unknown as Worker)
    const first = await loadSharedBedrockBytes()
    const next = await loadSharedBedrockBytes()
    expect(next).not.toBe(first)
    expect(next).toEqual(first)
    expect(worker.postMessage).not.toHaveBeenCalled()
    expect(fetchMock).toHaveBeenCalledOnce()
  })

  it('hands the catalog to later workers when Cache Storage could not keep it', async () => {
    const { fetchMock, payload } = mockBedrockFetch()
    const cache = await caches.open(BEDROCK_CACHE_NAME)
    vi.spyOn(cache, 'put').mockRejectedValue(new Error('QuotaExceededError'))
    vi.spyOn(caches, 'open').mockResolvedValue(cache)
    const worker = { postMessage: vi.fn() }
    deliverBedrockDataToWorker(worker as unknown as Worker)
    expect(worker.postMessage).not.toHaveBeenCalled()

    // The first worker has its own heap and tells the page.
    vi.resetModules()
    const firstWorker = await import('./bedrockDataShare')
    expect(await firstWorker.loadSharedBedrockBytes()).toEqual(payload)
    expect(await firstWorker.loadSharedBedrockBytes()).toEqual(payload)

    await vi.waitFor(() => {
      deliverBedrockDataToWorker(worker as unknown as Worker)
      expect(worker.postMessage).toHaveBeenCalled()
    })
    const delivered = await vi.waitFor(() => {
      const message = worker.postMessage.mock.calls.map(([data]) => data).find(data => data.buffer)
      expect(message).toBeDefined()
      return message
    })
    expect(new Uint8Array(delivered.buffer)).toEqual(payload)
    expect(fetchMock).toHaveBeenCalledOnce()
  })

  it('delivers a transferable copy to a newly spawned worker without Web Locks', async () => {
    vi.stubGlobal('navigator', {})
    mockBedrockFetch()
    const posts: Array<{ message: unknown; transfer?: Transferable[] }> = []
    const worker = {
      postMessage(message: unknown, transfer?: Transferable[]) {
        posts.push({ message, transfer })
      }
    } as unknown as Worker
    deliverBedrockDataToWorker(worker)
    await vi.waitFor(() => expect(posts).toHaveLength(2))
    expect(posts[1]!.message).toMatchObject({ type: BEDROCK_DATA_MESSAGE })
    expect(posts[1]!.transfer).toHaveLength(1)
    expect(posts[1]!.transfer![0]).toBeInstanceOf(ArrayBuffer)
    expect((posts[1]!.transfer![0] as ArrayBuffer).byteLength).toBe(BEDROCK_BYTES)
  })

  it.each([
    { page: 'has the catalog', isOffline: false },
    { page: 'fails to load it', isOffline: true }
  ])('lets a worker wait for the page, which $page', async ({ isOffline }) => {
    vi.stubGlobal('navigator', {})
    const { fetchMock, payload } = mockBedrockFetch()
    if (isOffline) fetchMock.mockRejectedValueOnce(new TypeError('offline'))
    class Scope extends EventTarget {}
    const scope = new Scope()
    vi.stubGlobal('DedicatedWorkerGlobalScope', Scope)
    vi.stubGlobal('self', scope)
    vi.resetModules()
    const worker = await import('./bedrockDataShare')
    worker.installWorkerBedrockDataReceiver()
    deliverBedrockDataToWorker({
      postMessage: (data: unknown) => scope.dispatchEvent(new MessageEvent('message', { data }))
    } as unknown as Worker)

    // The engine asks at once, long before the page has the bytes.
    expect(await worker.loadSharedBedrockBytes()).toEqual(payload)
    // One download, or the page's failed one and then the worker's own.
    expect(fetchMock).toHaveBeenCalledTimes(isOffline ? 2 : 1)
  })

  it('transfers only the shared byte range while preserving bytes for later workers', async () => {
    const backing = new Uint8Array([99, 1, 2, 3, 88])
    const shared = backing.subarray(1, 4)
    provideSharedBedrockBytes(shared)

    const buffer = await cloneBedrockBufferForTransfer()
    const received = structuredClone(buffer, { transfer: [buffer] })
    expect(buffer.byteLength).toBe(0)
    expect(new Uint8Array(received)).toEqual(new Uint8Array([1, 2, 3]))
    expect(await loadSharedBedrockBytes()).toBe(shared)
    expect(backing).toEqual(new Uint8Array([99, 1, 2, 3, 88]))

    const nextWorker = await cloneBedrockBufferForTransfer()
    expect(new Uint8Array(nextWorker)).toEqual(new Uint8Array([1, 2, 3]))
  })

  it('invalidates cached bytes after a rejected catalog so the next load refetches', async () => {
    installMemoryCaches('withDelete')
    const { fetchMock } = mockBedrockFetch()
    await loadSharedBedrockBytes()
    await invalidateSharedBedrockBytes()
    await loadSharedBedrockBytes()
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it('throws away only its own catalog when that is damaged', async () => {
    const stores = installMemoryCaches()
    mockBedrockFetch()
    const other = 'https://example.test/assets/salp-bedrock-0.0.9.bin'
    await (await caches.open(BEDROCK_CACHE_NAME)).put(other, new Response('other release'))
    await invalidateSharedBedrockBytes()
    expect([...stores.get(BEDROCK_CACHE_NAME)!.keys()]).toEqual([other])
  })

  it('holds the catalog for as long as the page is open', async () => {
    const held = installLockQueue()
    vi.resetModules()
    const page = await import('./bedrockDataShare')
    page.deliverBedrockDataToWorker({ postMessage: vi.fn() } as unknown as Worker)
    expect(held).toEqual([expect.stringContaining(bedrockDataUrl)])
  })

  it('does not let a late in-flight fetch overwrite provideSharedBedrockBytes', async () => {
    const { fetchMock } = mockBedrockFetch(BEDROCK_BYTES, 40)
    const provided = new Uint8Array(64)
    provided[0] = 0x50 // P — distinct from network payload marker
    provided[1] = 0x52 // R

    const inflight = loadSharedBedrockBytes()
    // provide wins while the network attempt is still pending
    provideSharedBedrockBytes(provided)
    const fromProvide = await loadSharedBedrockBytes()
    expect(fromProvide).toBe(provided)
    expect(fromProvide[0]).toBe(0x50)

    const late = await inflight
    expect(late).toBe(provided)
    expect(late.byteLength).toBe(64)
    // Network may still complete, but memory must stay on the provided copy.
    expect(fetchMock).toHaveBeenCalled()
    expect((await loadSharedBedrockBytes()).byteLength).toBe(64)
  })

  it('does not clear provided bytes when a superseded load attempt rejects', async () => {
    let rejectFetch!: (error: Error) => void
    const fetchMock = vi.fn(
      () =>
        new Promise<Response>((_resolve, reject) => {
          rejectFetch = reject
        })
    )
    vi.stubGlobal('fetch', fetchMock)

    const inflight = loadSharedBedrockBytes()
    // Let the attempt pass the empty-cache read and park on fetch.
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1))

    const provided = new Uint8Array([9, 8, 7])
    provideSharedBedrockBytes(provided)
    expect(await loadSharedBedrockBytes()).toBe(provided)

    rejectFetch(new Error('network blew up'))
    // Superseded attempt resolves to provided bytes instead of rejecting.
    await expect(inflight).resolves.toBe(provided)

    // Stale .catch must not wipe the provide'd memo.
    expect(await loadSharedBedrockBytes()).toBe(provided)
  })
})
