import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test'
import { installLockQueue, installMemoryCaches } from './test/cacheStorage'
import {
  BEDROCK_ASSET_CACHE,
  canUseCacheStorage,
  consumeDurableAssetResponse,
  deleteDurableAsset,
  deleteDurableCache,
  holdDurableAsset,
  loadDurableAsset,
  putDurableAsset,
  setDurableAssetCacheTestOverride,
  shouldUseDurableAssetCache,
  WASM_ASSET_CACHE
} from './durableAssetCache'
import { resetRuntimeKindForTests } from './runtimeKind'

/** Arbitrary payload sizes; the cache never inspects the bytes. */
const BEDROCK_BYTES = 2048
const WORKSPACE_WASM_BYTES = 4096

const BEDROCK_URL = 'https://example.test/assets/salp-bedrock-0.1.0.bin'
const WORKSPACE_WASM_URL = 'https://example.test/assets/salp_wasm_workspace_bg.wasm'

function gate() {
  let resolve!: () => void
  const promise = new Promise<void>(done => {
    resolve = done
  })
  return { promise, resolve }
}

function mockAssetFetch(routes: Record<string, { bytes: number; latencyMs?: number }>) {
  const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input)
    const route = routes[url]
    if (!route) return new Response(null, { status: 404 })
    if (route.latencyMs) await new Promise(resolve => setTimeout(resolve, route.latencyMs))
    const payload = new Uint8Array(route.bytes)
    payload[0] = 0x00
    return new Response(payload, {
      status: 200,
      headers: {
        'Content-Type': url.endsWith('.wasm') ? 'application/wasm' : 'application/octet-stream'
      }
    })
  })
  vi.stubGlobal('fetch', fetchMock)
  return fetchMock
}

describe('durableAssetCache', () => {
  beforeEach(() => {
    installMemoryCaches()
    installLockQueue()
    setDurableAssetCacheTestOverride(true)
  })
  afterEach(async () => {
    await deleteDurableCache(BEDROCK_ASSET_CACHE)
    await deleteDurableCache(WASM_ASSET_CACHE)
    setDurableAssetCacheTestOverride(undefined)
    resetRuntimeKindForTests()
    vi.unstubAllEnvs()
    vi.unstubAllGlobals()
  })

  it('reports durable cache enabled under the test override', () => {
    expect(shouldUseDurableAssetCache()).toBe(true)
    setDurableAssetCacheTestOverride(false)
    expect(shouldUseDurableAssetCache()).toBe(false)
  })

  it.each([true, false])(
    'uses durable browser caches only outside Vite development (DEV=%s)',
    development => {
      setDurableAssetCacheTestOverride(undefined)
      vi.stubEnv('VITEST', '')
      vi.stubEnv('NODE_ENV', development ? 'development' : 'production')
      vi.stubEnv('DEV', development)
      expect(canUseCacheStorage()).toBe(!development)
      expect(shouldUseDurableAssetCache()).toBe(!development)
    }
  )

  it('keeps the explicit durable-cache test override authoritative in Vite development', () => {
    vi.stubEnv('VITEST', '')
    vi.stubEnv('NODE_ENV', 'development')
    vi.stubEnv('DEV', true)
    expect(shouldUseDurableAssetCache()).toBe(true)
    setDurableAssetCacheTestOverride(false)
    expect(shouldUseDurableAssetCache()).toBe(false)
  })

  it('cache-first loads Bedrock and WASM URLs once', async () => {
    const fetchMock = mockAssetFetch({
      [BEDROCK_URL]: { bytes: BEDROCK_BYTES },
      [WORKSPACE_WASM_URL]: { bytes: WORKSPACE_WASM_BYTES }
    })

    const bedrock = await loadDurableAsset({
      cacheName: BEDROCK_ASSET_CACHE,
      url: BEDROCK_URL,
      lockName: 'bedrock'
    })
    const wasm = await loadDurableAsset({
      cacheName: WASM_ASSET_CACHE,
      url: WORKSPACE_WASM_URL,
      lockName: 'wasm-build',
      contentType: 'application/wasm'
    })
    expect(bedrock.fromCache).toBe(false)
    expect(wasm.fromCache).toBe(false)
    expect(bedrock.bytes.byteLength).toBe(BEDROCK_BYTES)
    expect(wasm.bytes.byteLength).toBe(WORKSPACE_WASM_BYTES)
    expect(fetchMock).toHaveBeenCalledTimes(2)

    const bedrock2 = await loadDurableAsset({
      cacheName: BEDROCK_ASSET_CACHE,
      url: BEDROCK_URL,
      lockName: 'bedrock'
    })
    const wasm2 = await loadDurableAsset({
      cacheName: WASM_ASSET_CACHE,
      url: WORKSPACE_WASM_URL,
      lockName: 'wasm-build',
      contentType: 'application/wasm'
    })
    expect(bedrock2.fromCache).toBe(true)
    expect(wasm2.fromCache).toBe(true)
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it('returns a compiled module before persistence but keeps other fetches under the lock', async () => {
    const fetch = mockAssetFetch({ [WORKSPACE_WASM_URL]: { bytes: WORKSPACE_WASM_BYTES } })
    const write = gate()
    const cache = await caches.open(WASM_ASSET_CACHE)
    const put = cache.put.bind(cache)
    vi.spyOn(cache, 'put').mockImplementation(async (key, response) => {
      await write.promise
      await put(key, response)
    })
    vi.spyOn(caches, 'open').mockResolvedValue(cache)
    const load = () =>
      consumeDurableAssetResponse({
        url: WORKSPACE_WASM_URL,
        cacheName: WASM_ASSET_CACHE,
        lockName: 'build',
        async consume(response) {
          expect((await response.arrayBuffer()).byteLength).toBe(WORKSPACE_WASM_BYTES)
        }
      })
    await load()
    expect(cache.put).toHaveBeenCalledOnce()
    const next = load()
    write.resolve()
    await next
    expect(fetch).toHaveBeenCalledOnce()
  })

  it('finishes persistence before a worker can return its first result and exit', async () => {
    mockAssetFetch({ [WORKSPACE_WASM_URL]: { bytes: WORKSPACE_WASM_BYTES } })
    const write = gate()
    const consumed = gate()
    const cache = await caches.open(WASM_ASSET_CACHE)
    vi.spyOn(cache, 'put').mockReturnValue(write.promise)
    vi.spyOn(caches, 'open').mockResolvedValue(cache)
    const ready = vi.fn()
    const result = consumeDurableAssetResponse({
      url: WORKSPACE_WASM_URL,
      cacheName: WASM_ASSET_CACHE,
      waitForPersistence: true,
      async consume(response) {
        await response.arrayBuffer()
        consumed.resolve()
      }
    }).then(ready)
    await consumed.promise
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(ready).not.toHaveBeenCalled()
    write.resolve()
    await result
    expect(ready).toHaveBeenCalledOnce()
  })

  it.each(['throw', 'reject'])('waits for persistence on compile failure (%s)', async mode => {
    mockAssetFetch({ [WORKSPACE_WASM_URL]: { bytes: WORKSPACE_WASM_BYTES } })
    const write = gate()
    const started = gate()
    const cache = await caches.open(WASM_ASSET_CACHE)
    vi.spyOn(cache, 'put').mockReturnValue(write.promise)
    vi.spyOn(caches, 'open').mockResolvedValue(cache)
    const failed = vi.fn()
    const result = consumeDurableAssetResponse({
      url: WORKSPACE_WASM_URL,
      cacheName: WASM_ASSET_CACHE,
      lockName: 'build',
      consume(response) {
        started.resolve()
        if (mode === 'throw') throw new Error('bad module')
        return response.arrayBuffer().then(() => {
          throw new Error('bad module')
        })
      }
    }).catch(failed)
    await started.promise
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(cache.put).toHaveBeenCalledOnce()
    expect(failed).not.toHaveBeenCalled()
    write.resolve()
    await result
    expect(failed).toHaveBeenCalledWith(new Error('bad module'))
  })

  it('deletes a single poisoned URL and forceNetwork skips the stale hit', async () => {
    const fetchMock = mockAssetFetch({
      [WORKSPACE_WASM_URL]: { bytes: WORKSPACE_WASM_BYTES }
    })
    const poisoned = new Uint8Array([0xde, 0xad])
    await putDurableAsset(WASM_ASSET_CACHE, WORKSPACE_WASM_URL, poisoned, 'application/wasm')

    const hit = await loadDurableAsset({
      cacheName: WASM_ASSET_CACHE,
      url: WORKSPACE_WASM_URL,
      contentType: 'application/wasm'
    })
    expect(hit.fromCache).toBe(true)
    expect(hit.bytes.byteLength).toBe(2)

    await deleteDurableAsset(WASM_ASSET_CACHE, WORKSPACE_WASM_URL)
    const fresh = await loadDurableAsset({
      cacheName: WASM_ASSET_CACHE,
      url: WORKSPACE_WASM_URL,
      contentType: 'application/wasm',
      forceNetwork: true
    })
    expect(fresh.fromCache).toBe(false)
    expect(fresh.bytes.byteLength).toBe(WORKSPACE_WASM_BYTES)
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it.each([{}, { serviceWorker: { controller: {} } }])(
    'keeps one durable owner in workers and pages (%j)',
    async navigator => {
      vi.stubGlobal('navigator', navigator)
      const fetch = mockAssetFetch({
        [BEDROCK_URL]: { bytes: BEDROCK_BYTES },
        [WORKSPACE_WASM_URL]: { bytes: WORKSPACE_WASM_BYTES }
      })
      await loadDurableAsset({ cacheName: BEDROCK_ASSET_CACHE, url: BEDROCK_URL })
      await consumeDurableAssetResponse({
        cacheName: WASM_ASSET_CACHE,
        url: WORKSPACE_WASM_URL,
        async consume(response) {
          expect((await response.arrayBuffer()).byteLength).toBe(WORKSPACE_WASM_BYTES)
        }
      })
      expect(fetch).toHaveBeenCalledWith(BEDROCK_URL, { cache: 'no-store' })
      expect(fetch).toHaveBeenCalledWith(WORKSPACE_WASM_URL, { cache: 'no-store' })
      await vi.waitFor(async () => {
        for (const [name, url] of [
          [BEDROCK_ASSET_CACHE, BEDROCK_URL],
          [WASM_ASSET_CACHE, WORKSPACE_WASM_URL]
        ] as const) {
          expect(await (await caches.open(name)).match(url)).toBeDefined()
        }
      })
    }
  )

  it('evicts the oldest Bedrock catalog when a newer release is cached', async () => {
    const stores = installMemoryCaches()
    const oldUrl = 'https://example.test/assets/salp-bedrock-0.1.0.bin'
    const newUrl = 'https://example.test/assets/salp-bedrock-0.2.0.bin'
    await putDurableAsset(BEDROCK_ASSET_CACHE, oldUrl, new Uint8Array([1]))
    await putDurableAsset(BEDROCK_ASSET_CACHE, newUrl, new Uint8Array([2]))
    expect([...stores.get(BEDROCK_ASSET_CACHE)!.keys()]).toEqual([newUrl])
  })

  it('keeps what an open page uses until that page is gone', async () => {
    const stores = installMemoryCaches()
    const held = installLockQueue()
    const url = (release: number) => `https://example.test/assets/salp-bedrock-0.${release}.0.bin`
    const release = (n: number) => putDurableAsset(BEDROCK_ASSET_CACHE, url(n), new Uint8Array([n]))
    const kept = () => [...stores.get(BEDROCK_ASSET_CACHE)!.keys()]
    holdDurableAsset(url(1))
    holdDurableAsset(url(1))
    expect(held).toHaveLength(1)
    await release(1)
    await release(2)
    await release(3)
    expect(kept()).toEqual([url(1), url(3)])

    held.length = 0
    await release(4)
    expect(kept()).toEqual([url(4)])
  })

  it('keeps every WASM file of a release and evicts the previous release', async () => {
    const stores = installMemoryCaches()
    const url = (release: string, name: string) =>
      `https://example.test/assets/${name}-${release}.wasm`
    for (const name of ['workspace', 'deferred', 'world']) {
      await putDurableAsset(WASM_ASSET_CACHE, url('a1', name), new Uint8Array([1]))
    }
    for (const name of ['workspace', 'world']) {
      await putDurableAsset(WASM_ASSET_CACHE, url('b2', name), new Uint8Array([2]))
    }
    expect([...stores.get(WASM_ASSET_CACHE)!.keys()]).toEqual(
      ['workspace', 'world'].map(name => url('b2', name))
    )
  })
})
