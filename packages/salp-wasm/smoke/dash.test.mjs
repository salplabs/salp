import { test } from 'vite-plus/test'
import assert from 'node:assert/strict'
import dash from '../../../crates/dash/js/main'
import { decodeFrame, encodeFrame } from './support/frames.mjs'
import { loadBuild } from './support/bedrockData.mjs'
import { allowScripts, memoryProject } from './support/memoryProject.mjs'

const component = health => `export default defineComponent(({ name, template }) => {
  name('demo:health')
  template((_, { create }) =>
    create({ 'minecraft:health': { value: ${health} } }, 'minecraft:entity/components'))
})`

test('the build artifact compiles bridge. projects with the registered Dash program', async () => {
  const { root, file } = memoryProject('dash-fixture')
  const write = async (path, source) => {
    ;(await file(path, true)).bytes = new TextEncoder().encode(source)
  }
  const files = {
    'config.json': JSON.stringify({
      name: 'dash-smoke',
      namespace: 'demo',
      packs: { behaviorPack: './BP' },
      compiler: { plugins: ['generatorScripts', 'typeScript', 'customEntityComponents', 'shout'] }
    }),
    'BP/manifest.json': JSON.stringify({
      format_version: 2,
      header: { name: 'Fixture', uuid: '5f1c3c3e-6c0e-4b6e-9d61-1b9f4c2c8a01', version: [1, 0, 0] },
      modules: [{ type: 'data', uuid: '0d1e7a8b-2f3c-4d5e-8f90-a1b2c3d4e5f6', version: [1, 0, 0] }]
    }),
    'BP/components/entity/health.js': component(5),
    'BP/entities/pig.json': JSON.stringify({
      'minecraft:entity': {
        description: { identifier: 'demo:pig' },
        components: { 'demo:health': {} }
      }
    }),
    'BP/entities/cow.ts': `const identifier: string = 'demo:cow'
      export default { 'minecraft:entity': { description: { identifier } } }`,
    'BP/scripts/main.ts': 'export const value: number = 1',
    'BP/notes.txt': 'quiet',
    '.bridge/extensions/shout/manifest.json': JSON.stringify({
      id: 'shout',
      name: 'Shout',
      version: '1.0.0',
      compiler: { plugins: { shout: 'shout.js' } }
    }),
    '.bridge/extensions/shout/shout.js': `export default () => ({
      read: (path, handle) =>
        path.endsWith('.txt') && handle ? handle.getFile().then(file => file.text()) : undefined,
      transform: (path, content) => (path.endsWith('.txt') ? content.toUpperCase() : undefined)
    })`
  }
  for (const [path, source] of Object.entries(files)) await write(path, source)

  const build = await loadBuild()
  await allowScripts(build, { root, file })
  build.registerProjectRoot('dash-fixture', root)
  const request = async (request, expected) => {
    const result = decodeFrame(await build.dispatch(encodeFrame({ domain: 'build', request })))
    assert.equal(result.response.type, expected, JSON.stringify(result))
    return result.response
  }
  const output = async path => (await (await file(`out/BP/${path}`)).getFile()).text()
  const health = async () =>
    JSON.parse(await output('entities/pig.json'))['minecraft:entity'].components

  let runs = 0
  globalThis.__salpPrograms = { dash: (...run) => (runs++, dash(...run)) }
  try {
    const { sessionId } = await request(
      { type: 'openSession', path: 'dash-fixture', options: { targets: ['out'], noCache: true } },
      'sessionOpened'
    )
    await request({ type: 'buildSession', sessionId }, 'stats')
    assert.deepEqual(await health(), { 'minecraft:health': { value: 5 } })
    assert.match(await output('entities/cow.json'), /demo:cow/)
    assert.doesNotMatch(await output('scripts/main.js'), /number/)
    assert.equal(await output('notes.txt'), 'QUIET')

    await write('BP/components/entity/health.js', component(6))
    await request(
      {
        type: 'applyChanges',
        sessionId,
        changes: [{ path: 'BP/components/entity/health.js', kind: 'upsert' }]
      },
      'sourceDelta'
    )
    await request({ type: 'buildSession', sessionId }, 'stats')
    assert.deepEqual(await health(), { 'minecraft:health': { value: 6 } })
    assert.equal(runs, 2)
    await request({ type: 'disposeSession', sessionId }, 'empty')

    // The IDE's watch builds: full once, then only what it reports.
    const saved = await request(
      {
        type: 'openSession',
        path: 'dash-fixture',
        options: { targets: ['out'], savedOnly: true }
      },
      'sessionOpened'
    )
    const watchBuild = () =>
      request({ type: 'buildSession', sessionId: saved.sessionId, tracked: true }, 'stats')
    await watchBuild()
    assert.equal(runs, 3)
    await write('BP/textures/new.png', 'pixels')
    await request(
      {
        type: 'applyChanges',
        sessionId: saved.sessionId,
        changes: [
          { path: 'BP/textures/new.png', kind: 'upsert' },
          { path: 'BP/textures/gone', kind: 'rescan' }
        ]
      },
      'sourceDelta'
    )
    await watchBuild()
    assert.equal(await output('textures/new.png'), 'pixels')
    // Nothing else was reported, so nothing else is read.
    await write('BP/notes.txt', 'loud')
    assert.equal((await watchBuild()).filesWritten, 0)
    assert.equal(await output('notes.txt'), 'QUIET')
    await request({ type: 'disposeSession', sessionId: saved.sessionId }, 'empty')
  } finally {
    delete globalThis.__salpPrograms
  }
})
