import {
  consumeDurableAssetResponse,
  deleteDurableAsset,
  shouldUseDurableAssetCache,
  WASM_ASSET_CACHE
} from './durableAssetCache'

/**
 * One compiled workspace engine for every worker that runs it.
 *
 * The page compiles the module when the first worker asks and keeps it, so the
 * build and language workers only instantiate it, however far apart they start.
 * Each worker asks over its own port. A worker without a port, or whose page
 * could not compile the module, loads the engine itself.
 *
 * Release engines leave out the functions that sessions rarely run
 * (`packages/salp-wasm/scripts/split.mjs`). The page loads those right after the
 * main engine and keeps them too: until a worker has them, calling one blocks it
 * on a synchronous request.
 */

const WASM_SHARE_MESSAGE = 'salp/wasm-share'

type WasmShareMessage = { type: typeof WASM_SHARE_MESSAGE; port: MessagePort }

/** What a worker gets from the page. `deferred` is `null` when there is nothing to hand over. */
export type SharedEngine = {
  module: WebAssembly.Module
  deferred: Promise<WebAssembly.Module | null>
}

let compiled: Promise<WebAssembly.Module> | undefined
let deferred: Promise<WebAssembly.Module | null> | undefined
let pagePort: MessagePort | undefined

async function compileWorkspaceModule(): Promise<WebAssembly.Module> {
  const { workspaceWasmUrl } = await import('@salplabs/salp-wasm/wasm-urls')
  return compileAsset(workspaceWasmUrl, 'workspace')
}

async function compileAsset(url: string, kind: string): Promise<WebAssembly.Module> {
  if (!shouldUseDurableAssetCache()) return WebAssembly.compileStreaming(fetch(url))
  let module: WebAssembly.Module | undefined
  await consumeDurableAssetResponse({
    consume: async response => {
      module = await WebAssembly.compileStreaming(response)
    },
    cacheName: WASM_ASSET_CACHE,
    url,
    lockName: wasmFetchLock(kind)
  })
  return module!
}

/** Lock that keeps the page and the workers from downloading an engine twice. */
export function wasmFetchLock(kind: string): string {
  return `salp-wasm-${kind}-fetch`
}

function sharedWorkspaceModule(): Promise<WebAssembly.Module> {
  if (compiled) return compiled
  const attempt = compileWorkspaceModule()
  compiled = attempt
  void attempt.catch(() => {
    if (compiled === attempt) compiled = undefined
  })
  return attempt
}

/** Waits before each further attempt; a session outlives a short network failure. */
const DEFERRED_RETRIES_MS = [2_000, 10_000, 60_000]

/** The deferred functions, compiled once per page or worker; `null` without them. */
export function loadDeferredModule(): Promise<WebAssembly.Module | null> {
  if (deferred) return deferred
  const attempt = compileDeferredModule()
  deferred = attempt
  void attempt.catch(() => {
    if (deferred === attempt) deferred = undefined
  })
  return attempt
}

async function compileDeferredModule(): Promise<WebAssembly.Module | null> {
  const { deferredWasmUrl: url } = await import('@salplabs/salp-wasm/wasm-urls')
  if (!url) return null
  for (const delay of DEFERRED_RETRIES_MS) {
    try {
      return await compileAsset(url, 'workspace-deferred')
    } catch {
      // Do not keep bytes that failed to compile.
      await deleteDurableAsset(WASM_ASSET_CACHE, url)
      await new Promise(resolve => setTimeout(resolve, delay))
    }
  }
  return compileAsset(url, 'workspace-deferred')
}

/** Page: let a newly spawned worker ask for the compiled workspace engine. */
export function shareWorkspaceWasmWithWorker(worker: Worker): void {
  const { port1, port2 } = new MessageChannel()
  port1.onmessage = () => {
    void sharedWorkspaceModule()
      .then(async module => {
        port1.postMessage(module)
        // A worker keeps working without these.
        port1.postMessage(await loadDeferredModule().catch(() => null))
      })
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
  })
}

/** Worker: the page's compiled engine, or `null` to load it here. */
export function requestWorkspaceModule(): Promise<SharedEngine | null> {
  const port = pagePort
  // A retry after a failed load must not ask for the same module again.
  pagePort = undefined
  if (!port) return Promise.resolve(null)
  return new Promise(resolve => {
    port.onmessage = ({ data: module }: MessageEvent<WebAssembly.Module | null>) => {
      if (!module) {
        port.close()
        resolve(null)
        return
      }
      const deferred = new Promise<WebAssembly.Module | null>(provide => {
        port.onmessage = (event: MessageEvent<WebAssembly.Module | null>) => {
          port.close()
          provide(event.data)
        }
      })
      resolve({ module, deferred })
    }
    port.onmessageerror = () => {
      port.close()
      resolve(null)
    }
    port.postMessage(null)
  })
}
