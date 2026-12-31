import bedrockDataUrl from '@salplabs/salp-wasm/bedrock-data'
import {
  BEDROCK_ASSET_CACHE,
  canUseCacheStorage,
  deleteDurableCache,
  loadDurableAsset,
  matchDurableAsset
} from './durableAssetCache'

/**
 * Cross-worker Bedrock catalog bytes (~6.6MB).
 *
 * Dedicated workers each get their own module heap, so a per-worker
 * `fetch()` would download the catalog twice on build+LSP open. This module
 * coordinates a single network fetch via Cache Storage + Web Locks, and the
 * main thread can also push a transferable copy into each worker.
 *
 * Durable Cache Storage (`salp-bedrock-data-v1`) also survives page reloads;
 * see `durableAssetCache` and the PWA SW preserve list.
 *
 * WASM initialization stays worker-only; this path only moves bytes.
 */

export const BEDROCK_DATA_MESSAGE = 'salp/bedrock-data' as const
export const BEDROCK_CACHE_NAME = BEDROCK_ASSET_CACHE
const BEDROCK_FETCH_LOCK = 'salp-bedrock-data-fetch'

/** The bytes, or the `salp data dev` server that has them. */
type BedrockDataMessage = {
  type: typeof BEDROCK_DATA_MESSAGE
} & ({ buffer: ArrayBuffer } | { server: string })

/** Set while `salp data dev` provides the data. Nothing is stored then. */
let dataServer: string | undefined

let memoryBytes: Uint8Array | undefined
let memoryPromise: Promise<Uint8Array> | undefined
/**
 * Load state machine: `loadSharedBedrockBytes()` memoizes one in-flight attempt
 * (`memoryPromise`) that settles into `memoryBytes`. `shareGeneration` is bumped
 * by provide / invalidate / reset; an attempt that started under an older
 * generation was superseded, so it must neither overwrite provided bytes nor
 * clear them from its `.catch`.
 */
let shareGeneration = 0
let receiverInstalled = false

export function isBedrockDataMessage(data: unknown): data is BedrockDataMessage {
  return (
    !!data && typeof data === 'object' && (data as { type?: unknown }).type === BEDROCK_DATA_MESSAGE
  )
}

/** Load the data from `salp data dev`, in this page and the workers it starts. */
export function useBedrockDataServer(server: string | undefined): void {
  if (server === dataServer) return
  shareGeneration += 1
  dataServer = server
  memoryBytes = undefined
  memoryPromise = undefined
}

async function fetchFromDataServer(server: string): Promise<Uint8Array> {
  const response = await fetch(`${server}/data.bin`, { cache: 'no-store' }).catch(() => undefined)
  if (!response?.ok) {
    throw new Error(`No data at ${server}. Start \`salp data dev\`, then reload the page.`)
  }
  return new Uint8Array(await response.arrayBuffer())
}

/** Inject bytes from a transferable main-thread delivery (or tests). */
export function provideSharedBedrockBytes(bytes: Uint8Array): void {
  shareGeneration += 1
  memoryBytes = bytes
  memoryPromise = Promise.resolve(bytes)
}

async function networkOrCacheFetch(): Promise<Uint8Array> {
  if (dataServer) return fetchFromDataServer(dataServer)
  // Production web + Vitest stubs use Cache Storage. Vite development bypasses
  // stable asset keys after rebuilds; Tauri uses its native asset / HTTP cache.
  if (canUseCacheStorage()) {
    const { bytes } = await loadDurableAsset({
      cacheName: BEDROCK_CACHE_NAME,
      url: bedrockDataUrl,
      lockName: BEDROCK_FETCH_LOCK,
      contentType: 'application/octet-stream'
    })
    return bytes
  }
  const response = await fetch(bedrockDataUrl)
  if (!response.ok) {
    throw new Error(`Bedrock resource fetch failed (${response.status}): ${bedrockDataUrl}`)
  }
  return new Uint8Array(await response.arrayBuffer())
}

async function fetchUnderLock(): Promise<Uint8Array> {
  // loadDurableAsset already locks when Cache Storage is active; keep a
  // lock around the plain-fetch fallback for concurrent callers.
  if (canUseCacheStorage()) {
    return networkOrCacheFetch()
  }
  const run = () => networkOrCacheFetch()
  const locks = typeof navigator !== 'undefined' ? navigator.locks : undefined
  if (locks && typeof locks.request === 'function') {
    return locks.request(BEDROCK_FETCH_LOCK, run)
  }
  return run()
}

/**
 * Resolve Bedrock catalog bytes once per browsing context.
 * Prefer memory → Cache Storage → coordinated network fetch.
 */
export function loadSharedBedrockBytes(): Promise<Uint8Array> {
  if (memoryBytes) return Promise.resolve(memoryBytes)
  if (memoryPromise) return memoryPromise
  const startedAt = shareGeneration
  const attempt = (async () => {
    try {
      if (!dataServer && canUseCacheStorage()) {
        const cached = await matchDurableAsset(BEDROCK_CACHE_NAME, bedrockDataUrl)
        if (cached) {
          if (shareGeneration !== startedAt) {
            // provide / invalidate won while we were reading Cache Storage
            return memoryBytes ?? loadSharedBedrockBytes()
          }
          memoryBytes = cached
          return cached
        }
      }
      const bytes = await fetchUnderLock()
      if (shareGeneration !== startedAt) {
        return memoryBytes ?? loadSharedBedrockBytes()
      }
      memoryBytes = bytes
      return bytes
    } catch (error) {
      if (shareGeneration !== startedAt) {
        // Ignore late failure once provide/invalidate superseded this attempt.
        return memoryBytes ?? loadSharedBedrockBytes()
      }
      throw error
    }
  })()
  memoryPromise = attempt
  void attempt.catch(() => {
    // Only clear when this attempt still owns the slot and provide/invalidate
    // did not bump the generation (would leave provided bytes intact).
    if (memoryPromise === attempt && shareGeneration === startedAt) {
      memoryPromise = undefined
      memoryBytes = undefined
    }
  })
  return attempt
}

/** Drop memoized / cached bytes so the next load retries (e.g. bad checksum). */
export async function invalidateSharedBedrockBytes(): Promise<void> {
  shareGeneration += 1
  memoryBytes = undefined
  memoryPromise = undefined
  if (!dataServer) await deleteDurableCache(BEDROCK_CACHE_NAME)
}

/** ArrayBuffer copy safe to transfer to one worker without emptying the share. */
export async function cloneBedrockBufferForTransfer(): Promise<ArrayBuffer> {
  const bytes = await loadSharedBedrockBytes()
  // TypedArray.slice owns an exact-sized buffer, including when the shared
  // bytes are a view into a larger buffer. Transfer that single copy directly.
  return bytes.slice().buffer
}

/** Main thread: name the `salp data dev` server, if any, before a worker's first request. */
export function nameDataServer(worker: Worker): void {
  if (!dataServer) return
  worker.postMessage({
    type: BEDROCK_DATA_MESSAGE,
    server: dataServer
  } satisfies BedrockDataMessage)
}

/** Main thread: push a transferable catalog copy into a newly spawned worker. */
export function deliverBedrockDataToWorker(worker: Worker): void {
  if (dataServer) return nameDataServer(worker)
  void cloneBedrockBufferForTransfer()
    .then(buffer => {
      try {
        worker.postMessage({ type: BEDROCK_DATA_MESSAGE, buffer } satisfies BedrockDataMessage, [
          buffer
        ])
      } catch {
        // Terminated or non-cloneable worker — it can still use Cache Storage.
      }
    })
    .catch(() => {
      // Worker falls back to loadSharedBedrockBytes() on demand.
    })
}

/**
 * Workers: accept main-thread deliveries via `addEventListener` so callers can
 * keep assigning `self.onmessage`. Those handlers still see the same event —
 * every worker `onmessage` must early-return on `isBedrockDataMessage`.
 */
export function installWorkerBedrockDataReceiver(): void {
  if (receiverInstalled) return
  if (typeof self === 'undefined') return
  const workerScope = (
    globalThis as typeof globalThis & {
      DedicatedWorkerGlobalScope?: new () => EventTarget
    }
  ).DedicatedWorkerGlobalScope
  if (!workerScope || !(self instanceof workerScope)) return
  receiverInstalled = true
  self.addEventListener('message', (event: MessageEvent) => {
    if (!isBedrockDataMessage(event.data)) return
    if ('server' in event.data) useBedrockDataServer(event.data.server)
    else provideSharedBedrockBytes(new Uint8Array(event.data.buffer))
  })
}

/** Clear in-memory memos (and optionally Cache Storage), e.g. between tests. */
export async function resetBedrockDataShare(options?: { clearCache?: boolean }): Promise<void> {
  shareGeneration += 1
  dataServer = undefined
  memoryBytes = undefined
  memoryPromise = undefined
  if (options?.clearCache) {
    await deleteDurableCache(BEDROCK_CACHE_NAME)
  }
}
