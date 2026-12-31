import { gzipSync } from 'node:zlib'
import { afterEach, beforeEach, expect, it, vi } from 'vite-plus/test'

const MAIN = 'https://example.test/assets/salp_wasm_workspace_bg.wasm'
const WORLD = vi.hoisted(() => 'https://example.test/assets/salp_wasm_world_bg.wasm')
vi.mock('@salplabs/salp-wasm/wasm-urls', () => ({
  workspaceWasmUrl: 'https://example.test/assets/salp_wasm_workspace_bg.wasm',
  worldWasmUrl: WORLD
}))
const EMPTY_WASM = new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0])
const wasmResponse = () =>
  new Response(EMPTY_WASM, { headers: { 'Content-Type': 'application/wasm' } })

beforeEach(() => vi.resetModules())
afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

/** A worker heap of its own, joined to the page by the message it was posted. */
async function spawn(page: typeof import('./wasmModuleShare')) {
  vi.resetModules()
  const worker = await import('./wasmModuleShare')
  const scope = new EventTarget()
  worker.installWasmShareReceiver(scope)
  const handler = vi.fn()
  scope.addEventListener('message', handler)
  page.shareWorkspaceWasmWithWorker({
    postMessage: (data: unknown) => scope.dispatchEvent(new MessageEvent('message', { data }))
  } as unknown as Worker)
  expect(handler).not.toHaveBeenCalled()
  return worker
}

it('loads in a browser without Promise.withResolvers', async () => {
  vi.spyOn(Promise, 'withResolvers').mockImplementation(() => {
    throw new TypeError('Promise.withResolvers is not a function')
  })
  const worker = await import('./wasmModuleShare')
  const scope = new EventTarget()
  worker.installWasmShareReceiver(scope)
  const { port1 } = new MessageChannel()
  scope.dispatchEvent(
    new MessageEvent('message', { data: { type: 'salp/wasm-share', port: port1 } })
  )
  await worker.workspaceModuleOffered
  port1.close()
})

it('compiles once, before a worker asks, for workers that start at different times', async () => {
  const fetchMock = vi.fn(async () => wasmResponse())
  vi.stubGlobal('fetch', fetchMock)
  const page = await import('./wasmModuleShare')
  const first = await spawn(page)
  await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledOnce())
  expect(await first.requestWorkspaceModule()).toBeInstanceOf(WebAssembly.Module)
  const second = await spawn(page)
  expect(await second.requestWorkspaceModule()).toBeInstanceOf(WebAssembly.Module)
  expect(fetchMock).toHaveBeenCalledOnce()
})

it('lets a worker load the engine itself after a failure, then compiles for the next one', async () => {
  vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new TypeError('offline')))
  const page = await import('./wasmModuleShare')
  const failed = await spawn(page)
  expect(await failed.requestWorkspaceModule()).toBeNull()
  // Its retry does not ask the page again.
  expect(await failed.requestWorkspaceModule()).toBeNull()
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => wasmResponse())
  )
  const next = await spawn(page)
  expect(await next.requestWorkspaceModule()).toBeInstanceOf(WebAssembly.Module)
})

it('answers at once in a worker the page did not equip', async () => {
  const worker = await import('./wasmModuleShare')
  expect(await worker.requestWorkspaceModule()).toBeNull()
})

it('shares one complete module between concurrent workers with no follow-up fetch', async () => {
  const slow = Promise.withResolvers<Response>()
  const fetchMock = vi.fn(() => slow.promise)
  vi.stubGlobal('fetch', fetchMock)
  const page = await import('./wasmModuleShare')
  const first = await spawn(page)
  const second = await spawn(page)
  const both = Promise.all([first.requestWorkspaceModule(), second.requestWorkspaceModule()])
  await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledOnce())
  slow.resolve(wasmResponse())
  for (const module of await both) expect(module).toBeInstanceOf(WebAssembly.Module)
  expect(fetchMock).toHaveBeenCalledExactlyOnceWith(MAIN)
})

it('allows a new worker to retry after an invalid module', async () => {
  let isBroken = true
  const fetchMock = vi.fn(async () =>
    isBroken
      ? new Response('broken', { headers: { 'Content-Type': 'application/wasm' } })
      : wasmResponse()
  )
  vi.stubGlobal('fetch', fetchMock)
  const page = await import('./wasmModuleShare')
  expect(await (await spawn(page)).requestWorkspaceModule()).toBeNull()
  isBroken = false
  const failures = fetchMock.mock.calls.length
  expect(await (await spawn(page)).requestWorkspaceModule()).toBeInstanceOf(WebAssembly.Module)
  expect(fetchMock).toHaveBeenCalledTimes(failures + 1)
})

it('compiles a gzip workspace stream from the web build and keeps the compressed bytes offline', async () => {
  const url = MAIN + '.gz'
  vi.doMock('@salplabs/salp-wasm/wasm-urls', () => ({ workspaceWasmUrl: url, worldWasmUrl: WORLD }))
  const { installLockQueue, installMemoryCaches } = await import('./test/cacheStorage')
  const cache = await import('./durableAssetCache')
  installMemoryCaches('withDelete')
  const held = installLockQueue()
  cache.setDurableAssetCacheTestOverride(true)
  const bytes = new Uint8Array(gzipSync(EMPTY_WASM))
  const fetchMock = vi.fn(async () => new Response(bytes))
  vi.stubGlobal('fetch', fetchMock)
  try {
    const page = await import('./wasmModuleShare')
    expect(await (await spawn(page)).requestWorkspaceModule()).toBeInstanceOf(WebAssembly.Module)
    await vi.waitFor(async () => {
      expect(await cache.matchDurableAsset(cache.WASM_ASSET_CACHE, url)).toEqual(bytes)
    })
    // An update in another tab leaves both engines of this release alone.
    expect(held).toEqual([`salp-asset:${url}`, `salp-asset:${WORLD}`])
    const reopened = await import('./wasmModuleShare')
    const nextCache = await import('./durableAssetCache')
    nextCache.setDurableAssetCacheTestOverride(true)
    expect(await (await spawn(reopened)).requestWorkspaceModule()).toBeInstanceOf(
      WebAssembly.Module
    )
    expect(fetchMock).toHaveBeenCalledOnce()
  } finally {
    vi.doUnmock('@salplabs/salp-wasm/wasm-urls')
    cache.setDurableAssetCacheTestOverride(undefined)
  }
})
