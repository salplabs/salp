import { decodeFrame, encodeFrame, lspMessage, lspValue } from './support/frames.mjs'
import { test } from 'vite-plus/test'
// Exercise the actual wasm32-unknown-unknown script checker, not a native mock.
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { File } from 'node:buffer'
import { pathToFileURL } from 'node:url'
import { initializeBedrockData } from './support/bedrockData.mjs'

test.skipIf(process.env.SALP_TYPESCRIPT_NPM_SMOKE !== '1')(
  'the workspace artifact acquires declarations from npm (SALP_TYPESCRIPT_NPM_SMOKE=1)',
  async () => {
    const script = "import { world } from '@minecraft/server';\nworld.sendMessage(123);\nworld."
    const selectedVersion = '1.18.0'
    const files = new Map([
      ['config.json', '{"name":"typescript","packs":{"behaviorPack":"BP"}}'],
      [
        'BP/manifest.json',
        JSON.stringify({
          format_version: 2,
          header: {
            name: 'TypeScript smoke',
            description: '',
            uuid: 'a9c051fa-cc4c-4ede-bc2e-c5d2b37dfe53',
            version: [1, 0, 0],
            min_engine_version: [1, 21, 90]
          },
          modules: [
            {
              type: 'script',
              language: 'javascript',
              entry: 'scripts/main.ts',
              uuid: 'eef94b97-30f8-4c73-a164-b56d4b395a72',
              version: [1, 0, 0]
            }
          ],
          dependencies: [{ module_name: '@minecraft/server', version: selectedVersion }]
        })
      ],
      ['BP/scripts/main.ts', script]
    ])
    const missing = () => Object.assign(new Error('missing'), { name: 'NotFoundError' })
    const projectStorage = { files, directories: new Set(['']) }
    const cacheStorage = { files: new Map(), directories: new Set(['']) }
    const projectBefore = new Map(files)
    class Directory {
      kind = 'directory'
      constructor(path = '', storage = projectStorage) {
        this.path = path
        this.storage = storage
        this.name = path.split('/').at(-1) || 'typescript'
      }
      async getFileHandle(name, options = {}) {
        const path = this.path ? `${this.path}/${name}` : name
        if (!this.storage.files.has(path)) {
          if (!options.create) throw missing()
          this.storage.files.set(path, new Uint8Array())
        }
        return new FileHandle(path, this.storage)
      }
      async getDirectoryHandle(name, options = {}) {
        const path = this.path ? `${this.path}/${name}` : name
        if (
          !this.storage.directories.has(path) &&
          ![...this.storage.files.keys()].some(file => file.startsWith(`${path}/`))
        ) {
          if (!options.create) throw missing()
          this.storage.directories.add(path)
        }
        return new Directory(path, this.storage)
      }
      async removeEntry(name, options = {}) {
        const path = this.path ? `${this.path}/${name}` : name
        if (this.storage.files.delete(path)) return
        if (!options.recursive) throw missing()
        for (const file of this.storage.files.keys())
          if (file.startsWith(`${path}/`)) this.storage.files.delete(file)
        for (const directory of this.storage.directories)
          if (directory === path || directory.startsWith(`${path}/`))
            this.storage.directories.delete(directory)
      }
      async *entries() {
        const prefix = this.path ? `${this.path}/` : ''
        const children = new Map()
        for (const file of this.storage.files.keys()) {
          if (!file.startsWith(prefix)) continue
          const remaining = file.slice(prefix.length)
          const name = remaining.split('/')[0]
          children.set(
            name,
            remaining.includes('/')
              ? new Directory(`${prefix}${name}`, this.storage)
              : new FileHandle(file, this.storage)
          )
        }
        yield* children
      }
    }
    class FileHandle {
      kind = 'file'
      constructor(path, storage = projectStorage) {
        this.path = path
        this.storage = storage
        this.name = path.split('/').at(-1)
      }
      async getFile() {
        return new File([this.storage.files.get(this.path)], this.name)
      }
      async createWritable() {
        return new Writable(this)
      }
    }
    class Writable {
      bytes = new Uint8Array()
      constructor(file) {
        this.file = file
      }
      async write(value) {
        this.bytes = new Uint8Array(value).slice()
      }
      async close() {
        this.file.storage.files.set(this.file.path, this.bytes)
      }
      async abort() {}
    }
    globalThis.FileSystemDirectoryHandle = Directory
    globalThis.FileSystemFileHandle = FileHandle
    globalThis.FileSystemWritableFileStream = Writable

    // Rust uses standard Fetch and OPFS directly. Node supplies Fetch; these
    // filesystem handles supply the standard navigator.storage surface only.
    // No declarations or custom acquisition callbacks are injected into WASM.
    const fetched = []
    const standardFetch = globalThis.fetch.bind(globalThis)
    globalThis.fetch = async (request, options) => {
      const url = typeof request === 'string' ? request : request.url
      if (new URL(url).hostname === 'registry.npmjs.org') fetched.push(url)
      return standardFetch(request, options)
    }
    if (!globalThis.navigator)
      Object.defineProperty(globalThis, 'navigator', { value: {}, configurable: true })
    Object.defineProperty(globalThis.navigator, 'storage', {
      configurable: true,
      value: { getDirectory: async () => new Directory('', cacheStorage) }
    })
    const directory = process.env.SALP_TYPESCRIPT_WASM_DIR
      ? pathToFileURL(`${process.env.SALP_TYPESCRIPT_WASM_DIR}/`)
      : new URL('../generated/workspace/', import.meta.url)
    const module = await import(new URL('salp_wasm_workspace.js', directory))
    await module.default({
      module_or_path: await readFile(new URL('salp_wasm_workspace_bg.wasm', directory))
    })
    await initializeBedrockData(module)
    module.registerProjectRoot('typescript-smoke', new Directory())
    async function language(request) {
      const bytes = await module.dispatch(encodeFrame({ domain: 'language', request }))
      const result = decodeFrame(bytes)
      assert.equal(result.domain, 'language', JSON.stringify(result))
      return result.response
    }
    const opened = await language({
      type: 'openSession',
      path: 'typescript-smoke',
      rootUri: 'file:///workspace'
    })
    const sessionId = opened.sessionId
    await language({ type: 'awaitWorkspaceSeed', sessionId })
    assert.ok(fetched.length > 0, 'Rust workspace seed did not fetch npm declarations')
    assert.ok(
      cacheStorage.files.size > 0,
      'Downloaded package/version declarations were not cached in OPFS'
    )
    async function messages(...messages) {
      const result = await language({
        type: 'sendMessages',
        sessionId,
        messages: messages.map(message => lspMessage({ jsonrpc: '2.0', ...message }))
      })
      return result.messages.map(message => lspValue(message))
    }
    await messages({ id: 1, method: 'initialize', params: { capabilities: {} } })
    const scriptUri = 'file:///workspace/BP/scripts/main.ts'
    const openedMessages = await messages({
      method: 'textDocument/didOpen',
      params: {
        textDocument: { uri: scriptUri, languageId: 'typescript', version: 1, text: script }
      }
    })
    const replies = await messages({
      id: 2,
      method: 'textDocument/completion',
      params: { textDocument: { uri: scriptUri }, position: { line: 2, character: 6 } }
    })
    const completion = replies.find(reply => reply.id === 2)
    assert.equal(completion?.error, undefined, JSON.stringify(completion))
    assert.ok(
      completion?.result?.items?.some(item => item.label === 'sendMessage'),
      JSON.stringify(completion)
    )
    const navigation = (
      await messages({
        id: 3,
        method: 'textDocument/definition',
        params: { textDocument: { uri: scriptUri }, position: { line: 1, character: 9 } }
      })
    ).find(reply => reply.id === 3)
    assert.equal(navigation?.error, undefined, JSON.stringify(navigation))
    const target = navigation?.result?.[0]?.targetUri ?? navigation?.result?.[0]?.uri
    assert.ok(
      target?.includes('salp/.local/types/') &&
        decodeURIComponent(target).includes('/node_modules/@minecraft/server/'),
      JSON.stringify(navigation)
    )
    const declarationPath = decodeURIComponent(new URL(target).pathname.slice('/workspace/'.length))
    const declaration = await language({
      type: 'query',
      sessionId,
      query: { type: 'typeScriptSource', path: declarationPath }
    })
    assert.equal(declaration.result.type, 'typeScriptSource')
    assert.ok(declaration.result.source.includes('export class World'))
    const packageMarker = 'node_modules/@minecraft/server/'
    const packageRoot = declarationPath.slice(
      0,
      declarationPath.lastIndexOf(packageMarker) + packageMarker.length
    )
    const packageSource = await language({
      type: 'query',
      sessionId,
      query: { type: 'typeScriptSource', path: `${packageRoot}package.json` }
    })
    assert.equal(JSON.parse(packageSource.result.source).version, selectedVersion)
    let diagnostics = [...openedMessages, ...replies].flatMap(reply =>
      reply.method === 'textDocument/publishDiagnostics' ? reply.params.diagnostics : []
    )
    for (
      let attempt = 0;
      attempt < 20 && !diagnostics.some(diagnostic => diagnostic.code === 2345);
      attempt++
    ) {
      const polled = await language({ type: 'pollDiagnostics', sessionId, force: true })
      diagnostics.push(
        ...polled.messages.flatMap(message => {
          const value = lspValue(message)
          return value.method === 'textDocument/publishDiagnostics' ? value.params.diagnostics : []
        })
      )
    }
    assert.ok(
      diagnostics.some(diagnostic => diagnostic.code === 2345),
      JSON.stringify(diagnostics)
    )
    await language({ type: 'disposeSession', sessionId })
    const coldFetches = fetched.length
    const coldCache = new Map([...cacheStorage.files].map(([path, bytes]) => [path, bytes.slice()]))
    const warm = await language({
      type: 'openSession',
      path: 'typescript-smoke',
      rootUri: 'file:///workspace'
    })
    await language({ type: 'awaitWorkspaceSeed', sessionId: warm.sessionId })
    assert.equal(
      fetched.length,
      coldFetches,
      'Warm workspace refetched cached package/version declarations'
    )
    assert.deepEqual(
      cacheStorage.files,
      coldCache,
      'Warm workspace changed immutable cached declarations'
    )
    assert.deepEqual(files, projectBefore, 'Type acquisition modified project files')
    await language({ type: 'disposeSession', sessionId: warm.sessionId })
    console.log(
      `WASM TypeScript: npm ${selectedVersion} acquisition/cache, Script API completion, navigation and diagnostics passed (${coldFetches} cold fetches, ${coldCache.size} OPFS files)`
    )
  }
)
