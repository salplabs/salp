/**
 * One cold load and one reopen with the same compiled modules. Run in fresh
 * processes for distributions, alternating release directories between runs.
 * node packages/salp-wasm/bench/engine.mjs [generated-directory] [file-count]
 */
import assert from 'node:assert/strict'
import { readFile, readdir } from 'node:fs/promises'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads'
import { decodeFrame, encodeFrame } from '../smoke/support/frames.mjs'
import { memoryProject } from '../smoke/support/memoryProject.mjs'

const root = process.argv[2]
  ? pathToFileURL(resolve(process.argv[2]) + '/')
  : new URL('../generated/', import.meta.url)
const files = Number(process.argv[3] ?? 8192)
const now = () => performance.now()

async function session({ workspace, primary, deferred, catalog, count }) {
  const started = now()
  const engine = await import(workspace)
  const { memory } = await engine.default({ module_or_path: primary })
  const instance = now()
  if (deferred) engine.provideDeferredModule(deferred)
  await engine.initializeBedrockDataAsync(catalog)
  const ready = now()
  const initialBytes = memory.buffer.byteLength
  const rootPath = 'fixture'
  const { root, file } = memoryProject(rootPath)
  engine.registerProjectRoot(rootPath, root)
  const call = async request =>
    decodeFrame(
      await engine.dispatch(encodeFrame({ domain: 'fs', request: { rootPath, ...request } }))
    ).response
  const save = content => call({ type: 'writeText', path: 'note.txt', content })
  const first = now()
  await save('initial')
  const firstWrite = now() - first
  const populate = now()
  for (let i = 0; i < count; ++i) await file('textures/' + i + '.png', true)
  const { entries } = await call({ type: 'listEntries', path: 'textures' })
  assert.equal(entries.length, count)
  const listed = now()
  const cpu = process.threadCpuUsage()
  for (let i = 0; i < 500; ++i) await save(String(i))
  const writeCpu = process.threadCpuUsage(cpu)
  const writes = now() - listed
  assert.equal((await call({ type: 'readText', path: 'note.txt' })).contents, '499')
  const peakBytes = memory.buffer.byteLength
  engine.unregisterProjectRoot(rootPath)
  return {
    instantiate: instance - started,
    data: ready - instance,
    initialBytes,
    firstWrite,
    populateAndList: listed - populate,
    writes,
    writeCpuMs: (writeCpu.user + writeCpu.system) / 1000,
    peakBytes,
    unregisteredBytes: memory.buffer.byteLength
  }
}

if (isMainThread) {
  const workspace = new URL('workspace/salp_wasm_workspace.js', root).href
  const dir = new URL('workspace/', root)
  const later = (await readdir(dir)).find(
    name => name.includes('_deferred-') && name.endsWith('.wasm')
  )
  const started = now()
  const compile = async url => WebAssembly.compile(await readFile(url))
  const [primary, deferred, catalog] = await Promise.all([
    compile(new URL('salp_wasm_workspace_bg.wasm', dir)),
    later && compile(new URL(later, dir)),
    import(new URL('data/bedrock-data.js', root)).then(({ default: url }) => readFile(new URL(url)))
  ])
  const compileAndRead = now() - started
  const run = async () => {
    const start = now()
    const worker = new Worker(new URL(import.meta.url), {
      workerData: { workspace, primary, deferred, catalog, count: files }
    })
    try {
      const result = await new Promise((resolve, reject) => {
        worker.once('message', resolve)
        worker.once('error', reject)
      })
      return { ...result, elapsed: now() - start }
    } finally {
      await worker.terminate()
    }
  }
  console.log(JSON.stringify({ files, compileAndRead, cold: await run(), reopen: await run() }))
} else {
  parentPort.postMessage(await session(workerData))
}
