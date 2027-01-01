import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { runInNewContext } from 'node:vm'
import { afterEach, test } from 'vite-plus/test'
import { webVersion } from './webVersion.ts'

const origin = 'https://salp.test'
const root = join(import.meta.dirname, '..')
const temporary = []
afterEach(() => {
  for (const dir of temporary.splice(0)) rmSync(dir, { recursive: true })
})

/** Build a version of the app from its files, as the web build does. */
function build(files) {
  const dir = mkdtempSync(join(tmpdir(), 'salp-version-'))
  temporary.push(dir)
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true })
    writeFileSync(join(dir, path), text)
  }
  webVersion({ root }).writeBundle.handler.call({ error: assert.fail }, { dir })
  const read = path => readFileSync(join(dir, path), 'utf8')
  const script = read('sw.js')
  return { read, script, version: script.match(/VERSION = '(\w+)'/)[1] }
}

const version = (name, more = {}) =>
  build({
    'index.html': `<html><head></head>${name}</html>`,
    'style.css': `style ${name}`,
    '.vite/manifest.json': '{}',
    'solid/index.html': 'development page',
    [`assets/app-${name}.js`]: `app ${name}`,
    'assets/shared-1.js': 'shared',
    [`assets/salp_wasm_workspace_bg-${name}.wasm.gz`]: `engine ${name}`,
    ...more
  })

/** One browser profile: its stores and locks outlive a version's worker. */
function browser() {
  const stores = new Map()
  const held = new Set()
  const fetched = []
  const state = { host: undefined, offline: false, broken: undefined }
  const keyOf = request => new URL(typeof request === 'string' ? request : request.url, origin).href
  const open = async name => {
    if (!stores.has(name)) stores.set(name, new Map())
    const entries = stores.get(name)
    return {
      put: async (request, response) => void entries.set(keyOf(request), await response.text()),
      keys: async () => [...entries.keys()].map(url => ({ url })),
      delete: async request => entries.delete(keyOf(request))
    }
  }
  const caches = {
    open,
    keys: async () => [...stores.keys()],
    delete: async name => stores.delete(name),
    match: async (request, { cacheName }) => {
      const text = stores.get(cacheName)?.get(keyOf(request))
      return text === undefined ? undefined : new Response(text)
    }
  }
  const navigator = {
    locks: {
      request: async (_name, options, run = options) => run({}),
      query: async () => ({ held: [...held].map(name => ({ name })) })
    }
  }
  const fetch = async request => {
    const path = new URL(keyOf(request)).pathname
    fetched.push(path)
    if (state.offline || path === state.broken) throw new TypeError('Failed to fetch')
    return new Response(state.host.read(path === '/' ? 'index.html' : path.slice(1)))
  }
  function start(build) {
    const handlers = new Map()
    const registration = {}
    runInNewContext(build.script, {
      URL,
      Response,
      caches,
      navigator,
      fetch,
      self: {
        registration,
        location: new URL(origin),
        clients: { claim: async () => {} },
        skipWaiting: async () => {},
        addEventListener: (name, handler) => handlers.set(name, handler)
      }
    })
    const run = async (name, event = {}) => {
      const pending = []
      handlers.get(name)({ ...event, waitUntil: promise => pending.push(promise) })
      await Promise.all(pending)
    }
    return {
      registration,
      install: () => run('install'),
      clean: () => run('message', { data: 'salp/clean' }),
      /** The answer, or undefined when the browser handles the request. */
      async get(path, { mode, cache, method = 'GET' } = {}) {
        let response
        const request = { url: new URL(path, origin).href, mode, cache, method }
        handlers.get('fetch')({ request, respondWith: promise => (response = promise) })
        return response && (await response).text()
      }
    }
  }
  return { start, state, stores, held, fetched }
}

async function installed(profile, build) {
  profile.state.host = build
  const worker = profile.start(build)
  await worker.install()
  return worker
}

test('a version works offline as soon as it is installed', async () => {
  const profile = browser()
  const one = version('one')
  const worker = await installed(profile, one)
  profile.state.offline = true
  profile.fetched.length = 0
  for (const path of ['/', '/project', '/?file=a.json'])
    assert.equal(await worker.get(path, { mode: 'navigate' }), one.read('index.html'))
  assert.equal(await worker.get('/style.css'), 'style one')
  assert.equal(await worker.get('/assets/app-one.js'), 'app one')
  assert.deepEqual(profile.fetched, [])
  assert.match(one.read('index.html'), new RegExp(`'salp-version:${one.version}'`))
})

test('a new version downloads only what changed and opens next', async () => {
  const profile = browser()
  const one = version('one')
  const two = version('two')
  const first = await installed(profile, one)
  profile.state.host = two
  // The page stays on its version although the host has the next one.
  assert.equal(await first.get('/', { mode: 'navigate' }), one.read('index.html'))
  assert.equal(await first.get('/style.css'), 'style one')
  profile.fetched.length = 0
  const second = await installed(profile, two)
  assert.deepEqual(profile.fetched.sort(), [
    '/',
    '/assets/app-two.js',
    '/assets/salp_wasm_workspace_bg-two.wasm.gz',
    '/style.css'
  ])
  assert.equal(await second.get('/', { mode: 'navigate' }), two.read('index.html'))
  assert.equal(await second.get('/style.css'), 'style two')
})

test('the files of a version stay until its last page closes', async () => {
  const profile = browser()
  const one = version('one')
  const two = version('two')
  await installed(profile, one)
  profile.held.add(`salp-version:${one.version}`)
  const worker = await installed(profile, two)
  await worker.clean()
  profile.state.offline = true
  assert.equal(await worker.get('/assets/app-one.js'), 'app one')
  assert.equal(profile.stores.get('salp-wasm-artifacts-v1').size, 2)

  profile.held.clear()
  await worker.clean()
  await assert.rejects(worker.get('/assets/app-one.js'))
  assert.equal(await worker.get('/assets/app-two.js'), 'app two')
  assert.equal(await worker.get('/assets/shared-1.js'), 'shared')
  assert.deepEqual([...profile.stores.keys()].sort(), [
    'salp-assets',
    `salp-version-${two.version}`,
    'salp-wasm-artifacts-v1'
  ])
  assert.deepEqual([...profile.stores.get('salp-wasm-artifacts-v1').values()], ['engine two'])
})

test('an interrupted installation keeps the version and continues later', async () => {
  const profile = browser()
  const one = version('one')
  const two = version('two')
  const first = await installed(profile, one)
  profile.state.host = two
  profile.state.broken = '/style.css'
  await assert.rejects(profile.start(two).install())
  await first.clean()
  assert.equal(await first.get('/', { mode: 'navigate' }), one.read('index.html'))
  profile.state.broken = undefined
  profile.fetched.length = 0
  const second = await installed(profile, two)
  assert.equal(profile.fetched.includes('/assets/app-two.js'), false)
  assert.equal(await second.get('/style.css'), 'style two')
})

test('a version is not installed with the page of another one', async () => {
  const profile = browser()
  const worker = profile.start(version('one'))
  profile.state.host = version('two', { 'assets/app-one.js': 'app one' })
  profile.state.host.read = (
    read => path =>
      path === 'index.html' ? read(path) : 'file'
  )(profile.state.host.read)
  await assert.rejects(worker.install(), /belongs to another version/)
})

test('the version in use removes nothing while the next one installs', async () => {
  const profile = browser()
  await installed(profile, version('one'))
  const worker = await installed(profile, version('two'))
  const before = [...profile.stores.keys()]
  worker.registration.installing = {}
  await worker.clean()
  assert.deepEqual([...profile.stores.keys()], before)
})

test('a cleanup also removes the caches of the previous service worker', async () => {
  const profile = browser()
  profile.stores.set('salp-ide-v2', new Map())
  const worker = await installed(profile, version('one'))
  await worker.clean()
  assert.equal(profile.stores.has('salp-ide-v2'), false)
})

test('files that the browser removed come from the network', async () => {
  const profile = browser()
  const worker = await installed(profile, version('one'))
  profile.stores.clear()
  assert.equal(await worker.get('/style.css'), 'style one')
})

test('the browser handles requests that are not for a file of the app', async () => {
  const worker = await installed(browser(), version('one'))
  for (const [path, options] of [
    ['https://other.test/file.js', {}],
    ['/project', {}],
    ['/style.css', { method: 'POST' }],
    ['/assets/salp_wasm_workspace_bg-one.wasm.gz', { cache: 'no-store' }],
    ['/__void/status', { mode: 'navigate' }],
    ['/sw.js', { mode: 'navigate' }]
  ])
    assert.equal(await worker.get(path, options), undefined, path)
})
