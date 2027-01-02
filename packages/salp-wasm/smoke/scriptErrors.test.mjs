// A failing script reports its own error, where it threw, on every build.
import assert from 'node:assert/strict'
import { test } from 'vite-plus/test'
import { loadBuild } from './support/bedrockData.mjs'
import { decodeFrame, encodeFrame } from './support/frames.mjs'
import { memoryProject } from './support/memoryProject.mjs'

test('script failures keep their message and location across builds', async () => {
  const { root, file } = memoryProject('script-errors')
  const store = memoryProject('extensions')
  const loader = 'salp/extensions/fixture/loader.ts'
  const write = async (path, source) =>
    ((await file(path, true)).bytes = new TextEncoder().encode(source))
  await write(
    'config.json',
    JSON.stringify({
      name: 'script-errors',
      packs: { behaviorPack: 'BP' },
      salp: { build: { loaders: [{ name: 'virtual', include: ['**/*.src'] }] } }
    })
  )
  await write(
    'salp/extensions/fixture/manifest.json',
    JSON.stringify({
      id: 'fixture',
      name: 'Fixture',
      version: '1.0.0',
      contributes: { loaders: [{ name: 'virtual', path: './loader.ts' }] }
    })
  )
  await write('BP/first.src', 'first')
  // The user allowed the extension of this project.
  await write('salp/.local/project-id', 'known')
  ;(await store.file('index.json', true)).bytes = new TextEncoder().encode(
    JSON.stringify({ projects: { known: { local: { fixture: true } } } })
  )

  const build = await loadBuild()
  build.setExtensionStore(store.root)
  build.registerProjectRoot('script-errors', root)
  const request = async request =>
    decodeFrame(await build.dispatch(encodeFrame({ domain: 'build', request })))
  for (const source of [
    "export function load() {\n  const s = '日本語'; throw new Error('Missing texture foo');\n}",
    "export function load() {\n  throw new Error('10:20:30 Missing texture foo');\n}",
    "export function load() {\n  return { toJSON() { throw new Error('Missing texture foo') } };\n}",
    "throw new TypeError('Missing texture foo');\nexport function load() { return {}; }"
  ]) {
    await write(loader, source)
    const { response } = await request({
      type: 'openSession',
      path: 'script-errors',
      options: { mode: 'production', noCache: true }
    })
    for (let run = 0; run < 2; run++) {
      await assert.rejects(
        request({ type: 'buildSession', sessionId: response.sessionId }),
        error => {
          assert.match(error.message, /Error: (10:20:30 )?Missing texture foo\n/)
          const { source, labels } = error.diagnostic
          assert.equal(source.name, loader)
          assert.match(
            Buffer.from(source.text).subarray(labels[0].offset).toString(),
            /^new \w*Error\('(10:20:30 )?Missing texture foo'\)/
          )
          return true
        }
      )
    }
    await request({ type: 'disposeSession', sessionId: response.sessionId })
  }
})
