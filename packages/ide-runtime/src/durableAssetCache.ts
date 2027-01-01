/**
 * Durable Cache Storage for large hashed IDE assets (Bedrock catalog + WASM engines).
 *
 * Survives page reloads within the same origin. Coordinates with the PWA service
 * worker (`apps/ide/public/sw.js`), which must preserve these cache names on
 * activate. In-session Bedrock sharing / transferable delivery stays in
 * `bedrockDataShare`; this module only persists URL → bytes.
 *
 * WASM caching is disabled under Vitest and Tauri (desktop relies on HTTP /
 * app-resource cache). Vite development assets have stable URLs across rebuilds,
 * so neither WASM nor the catalog may persist bytes there.
 */

import { detectRuntimeKind } from './runtimeKind'

export const BEDROCK_ASSET_CACHE = 'salp-bedrock-data-v1'
export const WASM_ASSET_CACHE = 'salp-wasm-artifacts-v1'

/**
 * Entries kept per cache. Keys are content-hashed or versioned URLs, so a new
 * release adds new keys and would otherwise leave the old ~MBs behind forever.
 * After each write the oldest entries beyond this limit are evicted
 * (`Cache#keys` is insertion ordered), except those that an open page holds.
 * Bedrock holds one catalog; the WASM cache holds the workspace and world engines.
 */
const MAX_ENTRIES: Record<string, number> = {
  [BEDROCK_ASSET_CACHE]: 1,
  [WASM_ASSET_CACHE]: 2
}

/** Cache name prefixes the PWA SW must never delete on activate. */
export const DURABLE_ASSET_CACHE_PREFIXES = ['salp-bedrock-', 'salp-wasm-'] as const

let testOverride: boolean | undefined

declare global {
  interface ImportMetaEnv {
    DEV: boolean
  }
  interface ImportMeta {
    readonly env: ImportMetaEnv
  }
}

function isTestHarness(): boolean {
  const env = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process
    ?.env
  return !!(env?.VITEST || env?.NODE_ENV === 'test' || env?.SALP_SKIP_DURABLE_ASSET_CACHE === '1')
}

function isViteDevelopment(): boolean {
  // This package also runs in plain Node and workers without Vite's client types.
  return typeof import.meta.env !== 'undefined' && import.meta.env.DEV === true && !isTestHarness()
}

/** Tauri shell / workers — prefer native asset protocol + HTTP cache only. */
function isTauriLikeRuntime(): boolean {
  return detectRuntimeKind() === 'tauri'
}

/**
 * Bedrock share uses Cache Storage whenever it exists (including Vitest stubs),
 * except on Tauri where the asset protocol / HTTP cache is enough, and Vite
 * development where generated asset URLs are not content-hashed.
 */
export function canUseCacheStorage(): boolean {
  if (isTauriLikeRuntime() || isViteDevelopment()) return false
  return typeof caches !== 'undefined'
}

/** Test helper — force durable cache on/off (undefined restores auto detection). */
export function setDurableAssetCacheTestOverride(value: boolean | undefined): void {
  testOverride = value
}

export function shouldUseDurableAssetCache(): boolean {
  if (testOverride !== undefined) return testOverride
  if (isTestHarness()) return false
  return canUseCacheStorage()
}

export async function matchDurableAsset(
  cacheName: string,
  url: string
): Promise<Uint8Array<ArrayBuffer> | undefined> {
  if (typeof caches === 'undefined') return undefined
  try {
    const cache = await caches.open(cacheName)
    const hit = await cache.match(url)
    if (!hit) return undefined
    return new Uint8Array(await hit.arrayBuffer())
  } catch {
    return undefined
  }
}

/** Returns whether the cache keeps the bytes. */
export async function putDurableAsset(
  cacheName: string,
  url: string,
  bytes: Uint8Array,
  contentType = 'application/octet-stream'
): Promise<boolean> {
  if (typeof caches === 'undefined') return false
  let stored = false
  try {
    const cache = await caches.open(cacheName)
    // Response snapshots just the view's byte range. A separate slice would
    // copy it twice. Shared buffers need a private copy for the Fetch API.
    const body =
      bytes.buffer instanceof ArrayBuffer
        ? new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength)
        : bytes.slice()
    await cache.put(
      url,
      new Response(body, {
        headers: {
          'Content-Type': contentType,
          'Cache-Control': 'public, max-age=31536000, immutable'
        }
      })
    )
    stored = true
    await evictOldestEntries(cache, cacheName)
  } catch {
    // Best-effort; callers still hold the bytes.
  }
  return stored
}

const held = new Set<string>()

const holdLock = (url: string) =>
  `salp-asset:${new URL(url, (globalThis as { location?: Location }).location?.href).href}`

/**
 * Keep an asset while this page is open, stored already or not. A tab with a newer
 * release would evict it otherwise, and a worker that starts again offline needs it.
 */
export function holdDurableAsset(url: string): void {
  if (held.has(url) || typeof navigator === 'undefined' || !navigator.locks?.request) return
  held.add(url)
  // The browser releases the lock with the page.
  void navigator.locks
    .request(holdLock(url), { mode: 'shared' }, () => new Promise<never>(() => {}))
    .catch(() => held.delete(url))
}

async function evictOldestEntries(cache: Cache, cacheName: string): Promise<void> {
  const limit = MAX_ENTRIES[cacheName]
  if (limit === undefined) return
  const keys = await cache.keys()
  const surplus = keys.slice(0, Math.max(0, keys.length - limit))
  if (!surplus.length) return
  const locks = typeof navigator === 'undefined' ? undefined : await navigator.locks?.query?.()
  const inUse = new Set(locks?.held?.map(lock => lock.name))
  await Promise.all(
    surplus.filter(key => !inUse.has(holdLock(key.url))).map(key => cache.delete(key))
  )
}

export async function deleteDurableCache(cacheName: string): Promise<void> {
  if (typeof caches === 'undefined') return
  try {
    await caches.delete(cacheName)
  } catch {}
}

/** Remove one URL from a durable cache (e.g. poisoned WASM bytes). */
export async function deleteDurableAsset(cacheName: string, url: string): Promise<void> {
  if (typeof caches === 'undefined') return
  try {
    const cache = await caches.open(cacheName)
    await cache.delete(url)
  } catch {}
}

// The runtime owns persistence. Avoid additional HTTP and service worker
// shell copies, including in workers without navigator.serviceWorker.
function fetchForStorage(url: string): Promise<Response> {
  return fetch(url, { cache: 'no-store' })
}

type LoadDurableAssetResult = {
  bytes: Uint8Array<ArrayBuffer>
  fromCache: boolean
  /** False when others cannot read the bytes from the cache. */
  stored: boolean
}

/**
 * Cache-first load of a content-hashed asset URL.
 * Optional Web Lock prevents stampedes across workers in one browsing context.
 * Pass `forceNetwork: true` after deleting a poisoned entry to skip Cache Storage.
 */
export async function loadDurableAsset(options: {
  cacheName: string
  url: string
  lockName?: string
  contentType?: string
  /** Skip cache match and refetch (used after compile/instantiate failure). */
  forceNetwork?: boolean
}): Promise<LoadDurableAssetResult> {
  const { cacheName, url, lockName, contentType, forceNetwork } = options

  const fromCache = async (): Promise<LoadDurableAssetResult | undefined> => {
    const cached = await matchDurableAsset(cacheName, url)
    if (cached) {
      return { bytes: cached, fromCache: true, stored: true }
    }
    return undefined
  }

  const fromNetwork = async (): Promise<LoadDurableAssetResult> => {
    const response = await fetchForStorage(url)
    if (!response.ok) {
      throw new Error(`Durable asset fetch failed (${response.status}): ${url}`)
    }
    const bytes = new Uint8Array(await response.arrayBuffer())
    const stored = await putDurableAsset(cacheName, url, bytes, contentType)
    return { bytes, fromCache: false, stored }
  }

  const run = async (): Promise<LoadDurableAssetResult> => {
    if (!forceNetwork) {
      const hit = await fromCache()
      if (hit) return hit
    }
    return fromNetwork()
  }

  if (lockName) {
    const locks = typeof navigator !== 'undefined' ? navigator.locks : undefined
    if (locks && typeof locks.request === 'function') {
      return locks.request(lockName, run)
    }
  }
  return run()
}

/** Start streaming compilation at headers, while the cache fills under the
 * fetch lock. A failed compile must wait for the write before evicting it. */
export async function consumeDurableAssetResponse(options: {
  /** A worker can be terminated as soon as its first request completes. */
  waitForPersistence?: boolean
  consume: (response: Response) => Promise<void>
  cacheName: string
  url: string
  lockName?: string
  contentType?: string
  forceNetwork?: boolean
}): Promise<void> {
  const { cacheName, url, lockName, contentType = 'application/wasm', forceNetwork } = options

  const ensureContentType = (response: Response): Response => {
    if (response.headers.get('content-type')?.includes(contentType)) return response
    const headers = new Headers(response.headers)
    headers.set('Content-Type', contentType)
    return new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers
    })
  }

  // Keep the lock only through persistence, even if compilation takes longer.
  const run = async (deliver: (result: Promise<void>) => void): Promise<void> => {
    if (!forceNetwork && typeof caches !== 'undefined') {
      const hit = await caches
        .open(cacheName)
        .then(cache => cache.match(url))
        .catch(() => undefined)
      if (hit) {
        deliver(options.consume(ensureContentType(hit)))
        return
      }
    }
    const response = await fetchForStorage(url)
    if (!response.ok) {
      throw new Error(`Durable asset fetch failed (${response.status}): ${url}`)
    }
    const typed = ensureContentType(response)
    const persist = async () => {
      if (typeof caches === 'undefined') return
      try {
        const clone = typed.clone()
        const cache = await caches.open(cacheName)
        await cache.put(url, clone)
        await evictOldestEntries(cache, cacheName)
      } catch {
        // Best-effort cache write; streaming compilation still proceeds.
      }
    }
    const writing = persist()
    const consumed = Promise.resolve().then(() => options.consume(typed))
    deliver(
      options.waitForPersistence
        ? consumed.finally(() => writing)
        : consumed.catch(async error => {
            // A retry must not race a late cache.put of the rejected bytes.
            await writing
            throw error
          })
    )
    await writing
  }

  return new Promise<void>((resolve, reject) => {
    const locks = typeof navigator !== 'undefined' ? navigator.locks : undefined
    const fetchAsset = () => run(resolve)
    const loading = lockName && locks?.request ? locks.request(lockName, fetchAsset) : fetchAsset()
    void loading.catch(reject)
  })
}
