import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { test, vi } from 'vite-plus/test'
import { memoryProject } from './support/memoryProject.mjs'

test('the browser-host worker opens and builds an in-memory project with the packaged module', async () => {
  const { root, file } = memoryProject('example-project')
  const write = async (path, source) => {
    ;(await file(path, true)).bytes = new TextEncoder().encode(source)
  }
  await write(
    'config.json',
    JSON.stringify({
      name: 'browser-host',
      packs: { behaviorPack: 'BP' }
    })
  )
  await write(
    'BP/manifest.json',
    JSON.stringify({
      format_version: 2,
      header: {
        name: 'Fixture',
        description: 'Fixture',
        uuid: '5f1c3c3e-6c0e-4b6e-9d61-1b9f4c2c8a01',
        version: [1, 0, 0],
        min_engine_version: [1, 21, 0]
      },
      modules: [{ type: 'data', uuid: '0d1e7a8b-2f3c-4d5e-8f90-a1b2c3d4e5f6', version: [1, 0, 0] }]
    })
  )
  const worker = Object.assign(Object.create(globalThis), { postMessage: vi.fn() })
  vi.stubGlobal('self', worker)
  vi.stubGlobal(
    'fetch',
    async url =>
      new Response(await readFile(new URL(url)), {
        headers: {
          'Content-Type': String(url).endsWith('.wasm')
            ? 'application/wasm'
            : 'application/octet-stream'
        }
      })
  )
  try {
    await import('../../../examples/browser-host/worker.js')
    await worker.onmessage({ data: { root } })
    const [result] = worker.postMessage.mock.calls[0]
    assert.equal(result.error, undefined)
    assert.equal(result.stats.type, 'stats')
    assert.ok(result.info.protocolVersion)
  } finally {
    vi.unstubAllGlobals()
  }
})
