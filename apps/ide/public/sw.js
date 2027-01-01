const CACHE_NAME = 'salp-ide-v2'
/** Must stay in sync with `DURABLE_ASSET_CACHE_PREFIXES` in ide-runtime durableAssetCache. */
const DURABLE_CACHE_PREFIXES = ['salp-bedrock-', 'salp-wasm-']

function isPreservedCache(key) {
  if (key === CACHE_NAME) return true
  return DURABLE_CACHE_PREFIXES.some(prefix => key.startsWith(prefix))
}

function isHashedSalpAsset(url) {
  const path = url.pathname
  // Only content-hashed Salp artifacts — never bare `.wasm` (third-party / unhashed).
  return /salp-bedrock-[\w.-]+\.bin$/.test(path) || /salp_wasm_[\w.-]+\.wasm(?:\.gz)?$/.test(path)
}

/** Cache population is opportunistic, but must outlive the response handler. */
function cacheNetworkResponse(event, request, response) {
  let write
  try {
    // Clone before returning the original response to its consumer.
    const copy = response.clone()
    write = caches.open(CACHE_NAME).then(cache => cache.put(request, copy))
  } catch (error) {
    write = Promise.reject(error)
  }
  event.waitUntil(
    write.catch(error => {
      console.warn('Salp could not cache a network response', request.url, error)
    })
  )
}

self.addEventListener('install', () => {
  self.skipWaiting()
})

self.addEventListener('activate', event => {
  event.waitUntil(
    caches
      .keys()
      .then(keys =>
        Promise.all(keys.filter(key => !isPreservedCache(key)).map(key => caches.delete(key)))
      )
  )
  self.clients.claim()
})

self.addEventListener('fetch', event => {
  const request = event.request

  if (request.method !== 'GET' || new URL(request.url).origin !== self.location.origin) {
    return
  }

  const url = new URL(request.url)

  // File handlers and bundled licenses change between builds at stable URLs.
  // Revalidate online and retain the latest successful version for offline use.
  if (
    request.destination === 'manifest' ||
    url.pathname === '/manifest.webmanifest' ||
    url.pathname === '/licenses/notices.json'
  ) {
    event.respondWith(
      fetch(request, { cache: 'no-cache' })
        .then(response => {
          if (response.ok) {
            cacheNetworkResponse(event, request, response)
          }
          return response
        })
        .catch(error => caches.match(request).then(cached => cached || Promise.reject(error)))
    )
    return
  }

  // Let navigations update normally, but keep the last working shell for
  // offline launches. Hashed Vite assets use cache-first semantics.
  if (request.mode === 'navigate') {
    event.respondWith(
      fetch(request)
        .then(response => {
          if (response.ok) cacheNetworkResponse(event, request, response)
          return response
        })
        .catch(() => caches.match(request).then(cached => cached || caches.match('/')))
    )
    return
  }

  // The runtime stores these in its bounded caches. Avoid a second full
  // copy in the shell cache and bypass any bad shell entry on retry.
  // An older installation may still have its only offline copy there.
  if (request.cache === 'no-store' && isHashedSalpAsset(url)) {
    event.respondWith(
      fetch(request).catch(error =>
        caches.match(request).then(cached => cached || Promise.reject(error))
      )
    )
    return
  }

  event.respondWith(
    caches.match(request).then(
      cached =>
        cached ||
        fetch(request).then(response => {
          if (response.ok) {
            cacheNetworkResponse(event, request, response)
          }
          return response
        })
    )
  )
})
