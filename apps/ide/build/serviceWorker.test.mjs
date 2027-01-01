import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'vite-plus/test'
import { runInNewContext } from 'node:vm'

const source = readFileSync(new URL('../public/sw.js', import.meta.url), 'utf8')
const origin = 'https://salp.test'
function worker() {
  const handlers = new Map(),
    stored = new Map(),
    warnings = [],
    fetched = [],
    writes = [],
    opens = []
  const options = {}
  const key = request => (typeof request === 'string' ? new URL(request, origin).href : request.url)
  const cache = {
    async put(request, response) {
      writes.push({ request, response })
      if (options.put) return options.put(request, response)
      stored.set(
        key(request),
        new Response(await response.arrayBuffer(), {
          status: response.status,
          headers: response.headers
        })
      )
    }
  }
  const caches = {
    open(name) {
      opens.push(name)
      return options.open ? options.open(name) : Promise.resolve(cache)
    },
    async match(request) {
      if (options.match) return options.match(request)
      return stored.get(key(request))?.clone()
    }
  }
  const fetch = async (request, init) => {
    fetched.push({ request, init })
    if (!options.fetch) throw new Error('A network stub is required')
    return options.fetch(request, init)
  }
  runInNewContext(source, {
    URL,
    caches,
    fetch,
    console: { warn: (...args) => warnings.push(args) },
    self: {
      location: new URL('/', origin),
      addEventListener: (name, handler) => handlers.set(name, handler)
    }
  })
  function dispatch(path, { destination, mode, method = 'GET', cache } = {}) {
    const request = new Request(new URL(path, origin), { method, cache })
    if (destination) Object.defineProperty(request, 'destination', { value: destination })
    if (mode) Object.defineProperty(request, 'mode', { value: mode })
    const pending = []
    let response,
      responds = 0
    handlers.get('fetch')({
      request,
      waitUntil: promise => pending.push(promise),
      respondWith: promise => {
        response = promise
        responds++
      }
    })
    return {
      request,
      pending,
      get response() {
        return response
      },
      get responds() {
        return responds
      },
      done: () => Promise.all(pending)
    }
  }
  return { options, dispatch, stored, warnings, fetched, writes, opens, cache }
}
const branches = [
  { name: 'manifest URL', path: '/manifest.webmanifest' },
  { name: 'manifest destination', path: '/metadata.json', destination: 'manifest' },
  { name: 'navigation', path: '/', mode: 'navigate' },
  { name: 'hashed WASM', path: '/assets/salp_wasm_build-AbC12.wasm' },
  { name: 'hashed catalog', path: '/assets/salp-bedrock-AbC12.bin' },
  { name: 'ordinary asset', path: '/assets/client-AbC12.js' }
]

for (const branch of branches) {
  test(
    `${branch.name}: a pending write extends lifetime without delaying or consuming the network response`,
    { timeout: 2000 },
    async () => {
      const scope = worker(),
        gate = Promise.withResolvers()
      const network = new Response('hé😀 network body')
      scope.options.fetch = () => network
      scope.options.put = async (request, copy) => {
        await gate.promise
        scope.stored.set(request.url, new Response(await copy.arrayBuffer()))
      }
      const event = scope.dispatch(branch.path, branch)
      const response = await event.response
      assert.equal(response, network)
      assert.equal(response.bodyUsed, false)
      assert.equal(event.pending.length, 1)
      let completed = false
      const done = event.done().then(() => {
        completed = true
      })
      assert.equal(await response.text(), 'hé😀 network body')
      assert.equal(completed, false)
      gate.resolve()
      await done
      assert.equal(scope.writes.length, 1)
      assert.notEqual(scope.writes[0].response, network)
      assert.equal(await scope.stored.get(event.request.url).text(), 'hé😀 network body')
      assert.deepEqual(scope.opens, ['salp-ide-v2'])
      assert.deepEqual(scope.warnings, [])
    }
  )
  test(`${branch.name}: rejected cache writes are observed separately and preserve a successful fetch`, async () => {
    const scope = worker(),
      failure = new DOMException('Body failed while storing', 'NetworkError')
    const network = new Response('network success')
    scope.options.fetch = () => network
    scope.options.put = () => Promise.reject(failure)
    const event = scope.dispatch(branch.path, branch)
    const response = await event.response
    await event.done()
    assert.equal(response, network)
    assert.equal(await response.text(), 'network success')
    assert.equal(scope.fetched.length, 1)
    assert.equal(scope.warnings.length, 1)
    assert.equal(scope.warnings[0][1], event.request.url)
    assert.equal(scope.warnings[0][2], failure)
  })
  test(`${branch.name}: rejected cache open is isolated from network/offline fallback`, async () => {
    const scope = worker(),
      failure = new DOMException('No space', 'QuotaExceededError')
    scope.options.fetch = () => new Response('live')
    scope.options.open = () => Promise.reject(failure)
    scope.stored.set(new URL(branch.path, origin).href, new Response('stale'))
    // Cache-first branches need a miss; network-first branches may have a hit.
    if (branch.name !== 'navigation' && !branch.name.startsWith('manifest')) scope.stored.clear()
    const event = scope.dispatch(branch.path, branch)
    assert.equal(await (await event.response).text(), 'live')
    await event.done()
    assert.equal(event.pending.length, 1)
    assert.equal(scope.writes.length, 0)
    assert.equal(scope.warnings[0][2], failure)
  })
}

test(
  'a pending cache open is also lifetime-tracked before the network body is consumed',
  { timeout: 2000 },
  async () => {
    const scope = worker(),
      gate = Promise.withResolvers(),
      network = new Response('body kept for both consumers')
    scope.options.fetch = () => network
    scope.options.open = () => gate.promise
    const event = scope.dispatch('/assets/client-AbC12.js')
    assert.equal(await event.response, network)
    assert.equal(event.pending.length, 1)
    assert.equal(scope.writes.length, 0)
    assert.equal(await network.text(), 'body kept for both consumers')
    gate.resolve(scope.cache)
    await event.done()
    assert.equal(await scope.stored.get(event.request.url).text(), 'body kept for both consumers')
  }
)

test('cache cloning and synchronous cache-open failures remain opportunistic', async () => {
  for (const operation of ['clone', 'open']) {
    const scope = worker(),
      failure = new Error(operation),
      response = new Response('live')
    scope.options.fetch = () => response
    if (operation === 'clone')
      response.clone = () => {
        throw failure
      }
    else
      scope.options.open = () => {
        throw failure
      }
    const event = scope.dispatch('/', { mode: 'navigate' })
    assert.equal(await event.response, response)
    await event.done()
    assert.equal(await response.text(), 'live')
    assert.equal(scope.warnings[0][2], failure)
  }
})

test.each(['/manifest.webmanifest', '/licenses/notices.json'])(
  'revalidates %s and keeps the last successful version offline',
  async request => {
    const scope = worker()
    scope.stored.set(origin + request, new Response('previous build'))
    scope.options.fetch = () => new Response('current build')
    let event = scope.dispatch(request)
    assert.equal(await (await event.response).text(), 'current build')
    await event.done()
    assert.equal(scope.fetched[0].init.cache, 'no-cache')
    scope.options.fetch = () => new Response('server error', { status: 503 })
    event = scope.dispatch(request)
    assert.equal((await event.response).status, 503)
    assert.equal(event.pending.length, 0)
    assert.equal(
      await scope.stored
        .get(origin + request)
        .clone()
        .text(),
      'current build'
    )
    scope.options.fetch = () => Promise.reject(new Error('offline'))
    event = scope.dispatch(request)
    assert.equal(await (await event.response).text(), 'current build')
  }
)

test('cache-first branches return hits without network or population and do not admit non-OK responses', async () => {
  for (const branch of branches.filter(
    branch => branch.name !== 'navigation' && !branch.name.startsWith('manifest')
  )) {
    const scope = worker()
    scope.stored.set(origin + branch.path, new Response('cached'))
    let event = scope.dispatch(branch.path, branch)
    assert.equal(await (await event.response).text(), 'cached')
    assert.equal(scope.fetched.length, 0)
    assert.equal(event.pending.length, 0)
    scope.stored.clear()
    scope.options.fetch = () => new Response('server error', { status: 503 })
    event = scope.dispatch(branch.path, branch)
    assert.equal((await event.response).status, 503)
    assert.equal(event.pending.length, 0)
    assert.equal(scope.writes.length, 0)
  }
})

test('navigation preserves network status and its request then / offline fallback order', async () => {
  const scope = worker(),
    failure = new Error('offline')
  for (const path of ['/', '/project']) {
    scope.options.fetch = () => new Response('shell for ' + path)
    const success = scope.dispatch(path, { mode: 'navigate' })
    await success.response
    await success.done()
    scope.options.fetch = () => new Response('unavailable', { status: 503 })
    const outage = scope.dispatch(path, { mode: 'navigate' })
    assert.equal((await outage.response).status, 503)
    await outage.done()
    scope.options.fetch = () => Promise.reject(failure)
    const offline = scope.dispatch(path, { mode: 'navigate' })
    assert.equal(await (await offline.response).text(), 'shell for ' + path)
  }
  let event = scope.dispatch('/other', { mode: 'navigate' })
  assert.equal(await (await event.response).text(), 'shell for /')
  scope.stored.clear()
  event = scope.dispatch('/other', { mode: 'navigate' })
  assert.equal(await event.response, undefined)
})

test('actual fetch rejections preserve identity when no existing fallback succeeds', async () => {
  for (const branch of branches.filter(branch => branch.name !== 'navigation')) {
    const scope = worker(),
      failure = new Error('fetch failed')
    scope.options.fetch = () => Promise.reject(failure)
    const event = scope.dispatch(branch.path, branch)
    await assert.rejects(event.response, error => error === failure)
    assert.equal(event.pending.length, 0)
    assert.equal(scope.warnings.length, 0)
  }
})

test('a failed response stream still fails its consumer while cache-body failure is reported separately', async () => {
  const scope = worker(),
    failure = new Error('network body failed')
  const response = new Response(
    new ReadableStream({
      start(controller) {
        controller.error(failure)
      }
    })
  )
  scope.options.fetch = () => response
  const event = scope.dispatch('/assets/client-AbC12.js')
  assert.equal(await event.response, response)
  await assert.rejects(response.text(), error => error === failure)
  await event.done()
  assert.equal(scope.warnings.length, 1)
  assert.equal(scope.warnings[0][2], failure)
})

test('existing cache-match failures still reject rather than becoming network successes', async () => {
  const scope = worker(),
    failure = new Error('cache match failed')
  scope.options.match = () => Promise.reject(failure)
  const event = scope.dispatch('/assets/client-AbC12.js')
  await assert.rejects(event.response, error => error === failure)
  assert.equal(scope.fetched.length, 0)
  assert.equal(event.pending.length, 0)
})

test('cross-origin and non-GET requests remain outside the service worker handler', () => {
  const scope = worker()
  for (const [path, options] of [
    ['https://other.test/file.js', {}],
    ['/api', { method: 'POST' }]
  ]) {
    const event = scope.dispatch(path, options)
    assert.equal(event.responds, 0)
    assert.equal(event.pending.length, 0)
  }
  assert.equal(scope.fetched.length, 0)
})

test.each([
  '/assets/salp_wasm_workspace_bg-AbC12.wasm.gz',
  '/assets/salp_wasm_workspace_bg-AbC12.wasm',
  '/assets/salp-bedrock-AbC12.bin'
])(
  'runtime-owned %s avoids duplicate writes and can still recover older offline assets',
  async path => {
    const scope = worker()
    scope.stored.set(origin + path, new Response('previous'))
    scope.options.fetch = () => new Response('fresh')
    const request = () => scope.dispatch(path, { cache: 'no-store' })
    const first = request()
    assert.equal(await (await first.response).text(), 'fresh')
    assert.equal(first.pending.length, 0)
    assert.equal(scope.writes.length, 0)
    const offline = new Error('offline')
    scope.options.fetch = () => Promise.reject(offline)
    assert.equal(await (await request().response).text(), 'previous')
    scope.stored.clear()
    await assert.rejects(request().response, error => error === offline)
  }
)
