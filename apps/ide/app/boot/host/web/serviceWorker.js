/* global VERSION, FILES */
/**
 * Runs the web app from a complete stored version.
 *
 * `build/webVersion.ts` puts `VERSION` and `FILES` (path to integrity) in front of this script, so
 * every release is a new worker. Installing it downloads what changed in the background. It then
 * serves the next page that opens. Open pages keep their version: the names of their files contain
 * a hash, and the files stay until no page holds the lock of that version.
 */

const VERSION_CACHE = 'salp-version-'
/** What the HTML of a version locks while its page is open. */
const VERSION_LOCK = 'salp-version:'
/** Files with a hash in their name, shared by all versions. */
const ASSET_CACHE = 'salp-assets'
const ASSET_PATH = '/assets/'
/** Entry of a version's cache that lists its files. */
const FILE_LIST = '/__files.json'

/**
 * The runtime loads and stores these itself, see `durableAssetCache.ts` in ide-runtime. Its caches
 * and locks are used here too, so that nothing is downloaded or stored twice.
 */
const ENGINES = [
  {
    pattern: /\/salp-bedrock-[\w.-]+\.bin$/,
    cacheName: 'salp-bedrock-data-v1',
    lock: 'salp-bedrock-data-fetch'
  },
  {
    pattern: /\/salp_wasm_workspace_[\w.-]+\.wasm(?:\.gz)?$/,
    cacheName: 'salp-wasm-artifacts-v1',
    lock: 'salp-wasm-workspace-fetch'
  },
  {
    pattern: /\/salp_wasm_world_[\w.-]+\.wasm$/,
    cacheName: 'salp-wasm-artifacts-v1',
    lock: 'salp-wasm-world-fetch'
  }
]
const engineOf = path => ENGINES.find(engine => engine.pattern.test(path))

function cacheNameOf(path) {
  if (!path.startsWith(ASSET_PATH)) return VERSION_CACHE + VERSION
  return engineOf(path)?.cacheName ?? ASSET_CACHE
}

const stored = path => caches.match(path, { cacheName: cacheNameOf(path), ignoreVary: true })

async function download(path) {
  const integrity = FILES[path]
  const response = await fetch(path, {
    cache: path.startsWith(ASSET_PATH) ? 'default' : 'no-cache',
    priority: 'low',
    ...(integrity && { integrity })
  })
  if (!response.ok || response.redirected)
    throw new Error(`Could not download ${path} (${response.status})`)
  // The host may add to the HTML, so that has no integrity. It names its version instead.
  if (!integrity && !(await response.clone().text()).includes(VERSION))
    throw new Error(`${path} belongs to another version`)
  return response
}

async function store(path) {
  if (await stored(path)) return
  const response = await download(path)
  const cache = await caches.open(cacheNameOf(path))
  await cache.put(path, response)
}

/** An interrupted installation continues with the assets that are missing. */
async function install() {
  const paths = Object.keys(FILES)
  const engines = paths.filter(engineOf)
  const assets = paths.filter(path => path.startsWith(ASSET_PATH) && !engineOf(path))
  // A few at a time, to leave the connection to the open page.
  const queue = assets.values()
  await Promise.all(
    Array.from({ length: 6 }, async () => {
      for (const path of queue) await store(path)
    })
  )
  // A page that is loading an engine has its lock, and stores it.
  for (const path of engines) await navigator.locks.request(engineOf(path).lock, () => store(path))
  // Create the cache of the version once nothing else can fail. Until then a cleanup has nothing
  // to remove, and leaves the assets.
  const own = await Promise.all(
    paths
      .filter(path => !path.startsWith(ASSET_PATH))
      .map(async path => [path, await download(path)])
  )
  const cache = await caches.open(VERSION_CACHE + VERSION)
  await cache.put(FILE_LIST, new Response(JSON.stringify(paths)))
  await Promise.all(own.map(([path, response]) => cache.put(path, response)))
}

/** Remove the versions that no page uses, and the files that only they had. */
async function clean() {
  // A newer version may be counting on files that this one doesn't know.
  if (self.registration.installing || self.registration.waiting) return
  const { held } = await navigator.locks.query()
  const versions = new Set([VERSION])
  for (const { name } of held)
    if (name.startsWith(VERSION_LOCK)) versions.add(name.slice(VERSION_LOCK.length))
  const shared = [ASSET_CACHE, ...ENGINES.map(engine => engine.cacheName)]
  const keep = new Set([...shared, ...[...versions].map(version => VERSION_CACHE + version)])
  const names = await caches.keys()
  const unused = names.filter(name => !keep.has(name))
  if (!unused.length) return

  const needed = new Set()
  for (const version of versions) {
    const list = await caches.match(FILE_LIST, { cacheName: VERSION_CACHE + version })
    for (const path of list ? await list.json() : []) needed.add(path)
  }
  for (const name of new Set(shared)) {
    if (!names.includes(name)) continue
    const cache = await caches.open(name)
    for (const request of await cache.keys())
      if (!needed.has(new URL(request.url).pathname)) await cache.delete(request)
  }
  // Last, so that an interrupted cleanup runs again.
  await Promise.all(unused.map(name => caches.delete(name)))
}

const STORE_LOCK = 'salp-version-store'

self.addEventListener('install', event => {
  event.waitUntil(
    // Open pages don't depend on this worker's version, so there is no reason to wait for them.
    navigator.locks.request(STORE_LOCK, install).then(() => self.skipWaiting())
  )
})

self.addEventListener('activate', event => event.waitUntil(self.clients.claim()))

/** Each page sends this once it has started. The page it replaced has released its version then. */
self.addEventListener('message', event => {
  if (event.data !== 'salp/clean') return
  event.waitUntil(
    navigator.locks.request(STORE_LOCK, { ifAvailable: true }, lock => lock && clean())
  )
})

/** What to answer with from storage; nothing for what the app doesn't consist of. */
function storedPath(request) {
  const url = new URL(request.url)
  // The runtime asks for its engines with `no-store` after looking into its own cache.
  if (request.method !== 'GET' || url.origin !== self.location.origin) return
  if (request.cache === 'no-store') return
  const path = url.pathname
  if (Object.hasOwn(FILES, path) || path.startsWith(ASSET_PATH)) return path
  // Other addresses without an extension are places in the app. `/__` belongs to the host.
  if (request.mode === 'navigate' && !path.startsWith('/__') && !/\.[^/]*$/.test(path)) return '/'
}

self.addEventListener('fetch', event => {
  const path = storedPath(event.request)
  if (!path) return
  event.respondWith(
    stored(path)
      .catch(() => undefined)
      // The browser can clear the storage at any time.
      .then(response => response ?? fetch(event.request))
  )
})
