import {
  consumeDurableAssetResponse,
  holdDurableAsset,
  shouldUseDurableAssetCache,
  WASM_ASSET_CACHE
} from './durableAssetCache'

/**
 * One compiled workspace engine for every worker that runs it.
 *
 * The page starts to compile the module with the first worker that will run it, or
 * before, and keeps it, so the build and language workers only instantiate it.
 * Each worker asks over its own port. A worker without a port, or whose page
 * could not compile the module, loads the engine itself.
 */

const WASM_SHARE_MESSAGE = 'salp/wasm-share'

type WasmShareMessage = { type: typeof WASM_SHARE_MESSAGE; port: MessagePort }

let compiled: Promise<WebAssembly.Module> | undefined
let pagePort: MessagePort | undefined
let markOffered!: () => void

/** Worker: resolves once the page offered its engine, before any request arrives. */
export const workspaceModuleOffered = new Promise<void>(resolve => {
  // The page evaluates this before it can show an error, and the browsers the build
  // targets are older than `Promise.withResolvers`.
  markOffered = resolve
})

// The web build ships one gzip file. Feed decompressed chunks straight to
// the compiler while Cache Storage keeps only the compressed response.
export function wasmResponse(url: string, response: Response): Response {
  if (!url.endsWith('.wasm.gz')) return response
  if (!response.ok || !response.body)
    throw new Error(`WASM fetch failed (${response.status}): ${url}`)
  return new Response(response.body.pipeThrough(new DecompressionStream('gzip')), {
    headers: { 'Content-Type': 'application/wasm' }
  })
}

async function compileWorkspaceModule(): Promise<WebAssembly.Module> {
  const { workspaceWasmUrl: url, worldWasmUrl } = await import('@salplabs/salp-wasm/wasm-urls')
  if (!shouldUseDurableAssetCache())
    return WebAssembly.compileStreaming(wasmResponse(url, await fetch(url)))
  holdDurableAsset(url)
  holdDurableAsset(worldWasmUrl)
  let module: WebAssembly.Module | undefined
  await consumeDurableAssetResponse({
    consume: async response => {
      module = await WebAssembly.compileStreaming(wasmResponse(url, response))
    },
    cacheName: WASM_ASSET_CACHE,
    url,
    lockName: wasmFetchLock('workspace')
  })
  return module!
}

/** Lock that keeps the page and the workers from downloading an engine twice. */
export function wasmFetchLock(kind: string): string {
  return `salp-wasm-${kind}-fetch`
}

/** Page: download and compile the engine, or join the attempt that is already under way. */
export function sharedWorkspaceModule(): Promise<WebAssembly.Module> {
  if (compiled) return compiled
  const attempt = compileWorkspaceModule()
  compiled = attempt
  void attempt.catch(() => {
    if (compiled === attempt) compiled = undefined
  })
  return attempt
}

/** Page: let a newly spawned worker ask for the compiled workspace engine. */
export function shareWorkspaceWasmWithWorker(worker: Worker): void {
  // Without waiting for the worker's own script. A failure is reported once the worker asks.
  void sharedWorkspaceModule().catch(() => undefined)
  const { port1, port2 } = new MessageChannel()
  port1.onmessage = () => {
    void sharedWorkspaceModule()
      .then(module => port1.postMessage(module))
      // The worker then loads the engine itself and reports its own error.
      .catch(() => port1.postMessage(null))
      .finally(() => port1.close())
  }
  worker.postMessage({ type: WASM_SHARE_MESSAGE, port: port2 } satisfies WasmShareMessage, [port2])
}

/**
 * Worker: accept the page's port. Runs before the worker assigns
 * `self.onmessage`, so stopping the event keeps it out of that handler.
 */
export function installWasmShareReceiver(scope: EventTarget): void {
  scope.addEventListener('message', event => {
    const data = (event as MessageEvent<WasmShareMessage | undefined>).data
    if (data?.type !== WASM_SHARE_MESSAGE) return
    event.stopImmediatePropagation()
    pagePort = data.port
    markOffered()
  })
}

/** Worker: the page's compiled engine, or `null` to load it here. */
export function requestWorkspaceModule(): Promise<WebAssembly.Module | null> {
  const port = pagePort
  // A retry after a failed load must not ask for the same module again.
  pagePort = undefined
  if (!port) return Promise.resolve(null)
  return new Promise(resolve => {
    port.onmessage = ({ data: module }: MessageEvent<WebAssembly.Module | null>) => {
      port.close()
      resolve(module)
    }
    port.onmessageerror = () => {
      port.close()
      resolve(null)
    }
    port.postMessage(null)
  })
}
