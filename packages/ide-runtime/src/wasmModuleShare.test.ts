import { afterEach, beforeEach, expect, it, vi } from 'vite-plus/test'

const MAIN = 'https://example.test/assets/salp_wasm_workspace_bg.wasm'
const DEFERRED = 'https://example.test/assets/salp_wasm_workspace_deferred.wasm'
const urls = vi.hoisted(() => ({ deferred: null as string | null }))
vi.mock('@salplabs/salp-wasm/wasm-urls', () => ({
  workspaceWasmUrl: 'https://example.test/assets/salp_wasm_workspace_bg.wasm',
  get deferredWasmUrl() {
    return urls.deferred
  }
}))
const EMPTY_WASM = new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0])
const wasmResponse = () =>
  new Response(EMPTY_WASM, { headers: { 'Content-Type': 'application/wasm' } })

beforeEach(() => vi.resetModules())
afterEach(() => {
  urls.deferred = null
  vi.useRealTimers()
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

it('compiles once, only when asked, for workers that start at different times', async () => {
  const fetchMock = vi.fn(async () => wasmResponse())
  vi.stubGlobal('fetch', fetchMock)
  const page = await import('./wasmModuleShare')
  const first = await spawn(page)
  expect(fetchMock).not.toHaveBeenCalled()
  expect((await first.requestWorkspaceModule())?.module).toBeInstanceOf(WebAssembly.Module)
  const second = await spawn(page)
  expect((await second.requestWorkspaceModule())?.module).toBeInstanceOf(WebAssembly.Module)
  expect(fetchMock).toHaveBeenCalledOnce()
})

it('lets a worker load the engine itself after a failure, then compiles for the next one', async () => {
  vi.stubGlobal('fetch', vi.fn().mockRejectedValueOnce(new TypeError('offline')))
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
  expect((await next.requestWorkspaceModule())?.module).toBeInstanceOf(WebAssembly.Module)
})

it('answers at once in a worker the page did not equip', async () => {
  const worker = await import('./wasmModuleShare')
  expect(await worker.requestWorkspaceModule()).toBeNull()
})

it('hands every worker the deferred functions after the engine, downloaded once', async () => {
  urls.deferred = DEFERRED
  const slow = Promise.withResolvers<Response>()
  const fetchMock = vi.fn((url: string) =>
    url === DEFERRED ? slow.promise : Promise.resolve(wasmResponse())
  )
  vi.stubGlobal('fetch', fetchMock)
  const page = await import('./wasmModuleShare')
  // The engine arrives while its deferred functions are still loading.
  const first = await (await spawn(page)).requestWorkspaceModule()
  const second = await (await spawn(page)).requestWorkspaceModule()
  slow.resolve(wasmResponse())
  expect(await first!.deferred).toBeInstanceOf(WebAssembly.Module)
  expect(await second!.deferred).toBeInstanceOf(WebAssembly.Module)
  expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([MAIN, DEFERRED])
})

it('tries the deferred functions again after a failed download', async () => {
  vi.useFakeTimers()
  urls.deferred = DEFERRED
  const fetchMock = vi
    .fn(async () => wasmResponse())
    .mockRejectedValueOnce(new TypeError('offline'))
  vi.stubGlobal('fetch', fetchMock)
  const { loadDeferredModule } = await import('./wasmModuleShare')
  const loading = loadDeferredModule()
  await vi.waitFor(() => expect(vi.getTimerCount()).toBe(1))
  await vi.advanceTimersByTimeAsync(2_000)
  expect(await loading).toBeInstanceOf(WebAssembly.Module)
  expect(fetchMock).toHaveBeenCalledTimes(2)
})
