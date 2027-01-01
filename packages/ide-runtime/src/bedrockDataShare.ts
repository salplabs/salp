import bedrockDataUrl from '@salplabs/salp-wasm/bedrock-data'
import {
  BEDROCK_ASSET_CACHE,
  canUseCacheStorage,
  deleteDurableAsset,
  deleteDurableCache,
  holdDurableAsset,
  loadDurableAsset
} from './durableAssetCache'

/**
 * In production, workers read the hashed catalog directly from Cache Storage.
 * A Web Lock coalesces misses across workers. Without those APIs, the page
 * still offers each worker a transferable copy from its own fetch. When the
 * storage does not keep the catalog, the page gets it from whoever fetched it.
 */
export const BEDROCK_DATA_MESSAGE = 'salp/bedrock-data' as const
export const BEDROCK_CACHE_NAME = BEDROCK_ASSET_CACHE
const BEDROCK_FETCH_LOCK = 'salp-bedrock-data-fetch'

/**
 * The bytes, whether the page is about to send them, or the `salp data dev` server
 * that has them.
 */
type BedrockDataMessage = {
  type: typeof BEDROCK_DATA_MESSAGE
} & ({ buffer: ArrayBuffer } | { delivery: 'coming' | 'failed' } | { server: string })

/** Set while `salp data dev` provides the data. Nothing is stored then. */
let dataServer: string | undefined

// The promise itself owns the result and identifies the current attempt.
let shared: Promise<Uint8Array> | undefined
/** Worker: ends the wait for the bytes that the page announced. */
let deliver: ((bytes: Uint8Array | Promise<Uint8Array>) => void) | undefined
let receiverInstalled = false
let storageFailed = false
let handover: BroadcastChannel | undefined

/** The URL carries the hash of the catalog, so another build in another tab does not listen. */
const openHandover = () => new BroadcastChannel(bedrockDataUrl)

function handOver(bytes: Uint8Array): void {
  storageFailed = true
  const channel = openHandover()
  channel.postMessage(bytes)
  channel.close()
}

function acceptHandover(): void {
  if (handover) return
  handover = openHandover()
  handover.onmessage = (event: MessageEvent<Uint8Array>) => {
    storageFailed = true
    provideSharedBedrockBytes(event.data)
  }
}

export function isBedrockDataMessage(data: unknown): data is BedrockDataMessage {
  return (
    !!data && typeof data === 'object' && (data as { type?: unknown }).type === BEDROCK_DATA_MESSAGE
  )
}

/** Load the data from `salp data dev`, in this page and the workers it starts. */
export function useBedrockDataServer(server: string | undefined): void {
  if (server === dataServer) return
  dataServer = server
  shared = undefined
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
  shared = Promise.resolve(bytes)
  deliver?.(bytes)
  deliver = undefined
}

/** Worker: whoever needs the bytes waits for the page instead of loading them again. */
function expectDelivery(): void {
  shared ??= new Promise(resolve => (deliver = resolve))
}

function giveUpDelivery(): void {
  if (!deliver) return
  const settle = deliver
  deliver = shared = undefined
  settle(loadSharedBedrockBytes())
}

async function fetchUnderLock(): Promise<Uint8Array> {
  if (dataServer) return fetchFromDataServer(dataServer)
  // Production web + Vitest stubs use Cache Storage. Vite development bypasses
  // stable asset keys after rebuilds; Tauri uses its native asset / HTTP cache.
  if (canUseCacheStorage()) {
    const { bytes, stored } = await loadDurableAsset({
      cacheName: BEDROCK_CACHE_NAME,
      url: bedrockDataUrl,
      lockName: BEDROCK_FETCH_LOCK,
      contentType: 'application/octet-stream'
    })
    if (!stored) handOver(bytes)
    return bytes
  }
  const run = async () => {
    const response = await fetch(bedrockDataUrl)
    if (!response.ok) {
      throw new Error(`Bedrock resource fetch failed (${response.status}): ${bedrockDataUrl}`)
    }
    return new Uint8Array(await response.arrayBuffer())
  }
  const locks = typeof navigator !== 'undefined' ? navigator.locks : undefined
  if (locks && typeof locks.request === 'function') {
    return locks.request(BEDROCK_FETCH_LOCK, run)
  }
  return run()
}

/** Share concurrent initialization. A delivery or reset supersedes an older read. */
export function loadSharedBedrockBytes(): Promise<Uint8Array> {
  if (shared) return shared
  const attempt: Promise<Uint8Array> = fetchUnderLock().then(
    bytes => {
      if (shared !== attempt) return loadSharedBedrockBytes()
      // The loader holds the bytes until Rust takes ownership. Later artifacts
      // can read the durable copy without pinning a second copy in every heap.
      if (workersShareStorage()) shared = undefined
      return bytes
    },
    error => {
      if (shared !== attempt) return loadSharedBedrockBytes()
      shared = undefined
      throw error
    }
  )
  shared = attempt
  return attempt
}

function workersShareStorage(): boolean {
  return (
    !dataServer &&
    !storageFailed &&
    canUseCacheStorage() &&
    typeof navigator !== 'undefined' &&
    !!navigator.locks?.request
  )
}

/** Drop memoized / cached bytes so the next load retries (e.g. bad checksum). */
export async function invalidateSharedBedrockBytes(): Promise<void> {
  shared = undefined
  if (!dataServer) await deleteDurableAsset(BEDROCK_CACHE_NAME, bedrockDataUrl)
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
  if (workersShareStorage()) {
    holdDurableAsset(bedrockDataUrl)
    acceptHandover()
    return
  }
  const post = (message: BedrockDataMessage, transfer: Transferable[] = []) =>
    worker.postMessage(message, transfer)
  // Now, so that it arrives before anything that makes the worker load the catalog.
  post({ type: BEDROCK_DATA_MESSAGE, delivery: 'coming' })
  void cloneBedrockBufferForTransfer()
    .then(buffer => post({ type: BEDROCK_DATA_MESSAGE, buffer }, [buffer]))
    // The worker then loads the catalog itself and reports its own error.
    .catch(() => post({ type: BEDROCK_DATA_MESSAGE, delivery: 'failed' }))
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
    else if ('buffer' in event.data) provideSharedBedrockBytes(new Uint8Array(event.data.buffer))
    else if (event.data.delivery === 'coming') expectDelivery()
    else giveUpDelivery()
  })
}

/** Clear in-memory memos (and optionally Cache Storage), e.g. between tests. */
export async function resetBedrockDataShare(options?: { clearCache?: boolean }): Promise<void> {
  shared = undefined
  deliver = undefined
  dataServer = undefined
  storageFailed = false
  handover?.close()
  handover = undefined
  if (options?.clearCache) {
    await deleteDurableCache(BEDROCK_CACHE_NAME)
  }
}
