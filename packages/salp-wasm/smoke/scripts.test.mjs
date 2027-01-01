import { decodeFrame, encodeFrame } from './support/frames.mjs'
import { test } from 'vite-plus/test'
// Exercise compiled synchronous plugin/generator modules through the build service.
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { access, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import AdmZip from 'adm-zip'
import { loadBuild } from './support/bedrockData.mjs'
import { memoryProject } from './support/memoryProject.mjs'

/**
 * The test guests, built offline and locked in a shared target directory with only
 * the author's toolchain environment. `null` skips the case where cargo or
 * the wasm32 target is missing.
 */
async function rustGuest(packageArgs, artifact) {
  const root = fileURLToPath(new URL('../../../', import.meta.url))
  const env = Object.fromEntries(
    ['PATH', 'HOME', 'RUSTUP_HOME', 'CARGO_HOME']
      .filter(name => process.env[name] !== undefined)
      .map(name => [name, process.env[name]])
  )
  const run = promisify(execFile)
  try {
    const { stdout } = await run('rustc', ['--print', 'sysroot'], { cwd: root, env })
    await access(join(stdout.trim(), 'lib/rustlib/wasm32-unknown-unknown'))
  } catch {
    console.warn('skipping the Rust guest case: no cargo or wasm32-unknown-unknown target')
    return null
  }
  const target = join(root, 'target/tmp/guests')
  await run(
    'cargo',
    [
      'build',
      '--release',
      '--quiet',
      '--offline',
      '--locked',
      ...packageArgs,
      '--target',
      'wasm32-unknown-unknown',
      '--target-dir',
      target
    ],
    { cwd: root, env }
  )
  return readFile(join(target, 'wasm32-unknown-unknown/release', artifact))
}

test('the build artifact runs plugin and generator modules', async () => {
  // Compile the guest while the other cases run.
  const guest = rustGuest(
    ['--manifest-path', 'crates/extension_host/tests/guests/shout/Cargo.toml'],
    'shout_guest.wasm'
  )
  const yamlManifest = await readFile(
    new URL('../../../extensions/yaml/manifest.json', import.meta.url),
    'utf8'
  )
  const yamlPath = JSON.parse(yamlManifest).contributes.languages[0].path
  const yamlGuest = rustGuest(['-p', 'salp_extension_yaml', '--features', 'guest'], yamlPath)
  let publishedWrites = 0
  const { root, file } = memoryProject('script-fixture', () => publishedWrites++)
  for (const [path, source] of Object.entries({
    'config.json': JSON.stringify({
      name: 'script-smoke',
      packs: { behaviorPack: 'BP' },
      salp: {
        build: {
          loaders: [
            { name: 'virtual', include: ['**/*.src'] },
            { name: 'generator', include: ['**/*.gen.ts'] },
            { name: 'json', include: ['**/*.json'] }
          ]
        }
      }
    }),
    'salp/extensions/fixture/manifest.json': JSON.stringify({
      id: 'fixture',
      name: 'Fixture',
      version: '1.0.0',
      contributes: {
        loaders: [{ name: 'virtual', path: './loader.ts' }],
        ui: { path: 'extension.ts' }
      }
    }),
    'salp/extensions/fixture/loader.ts': `
    import { createVirtualFile } from '@salp/build';
    import { parse } from '@salp/json';
    import { resolve_relative } from '@salp/path';
    import { shared } from './shared';
    const originalGlobals = globalThis.__salp_virtual;
    const value: number = parse('7');
    export function load(path, source) {
      if (originalGlobals !== globalThis.__salp_virtual) throw new Error('host helpers reinitialized');
      if (source === 'first') createVirtualFile('./from-loader.json', '{"sibling":true}');
      return { value, lexical: eval('value'), path: resolve_relative(path, './sibling.json'), shared };
    }`,
    'salp/extensions/fixture/shared.ts': 'export const shared: number = 11;',
    'BP/first.src': 'first',
    'BP/second.src': 'second',
    'BP/saved.json': '{"saved":true}',
    // Release exports allocate versions from authored pack manifests.
    'BP/manifest.json': JSON.stringify({
      format_version: 2,
      header: { name: 'Fixture', uuid: '5f1c3c3e-6c0e-4b6e-9d61-1b9f4c2c8a01', version: [1, 0, 0] },
      modules: [{ type: 'data', uuid: '0d1e7a8b-2f3c-4d5e-8f90-a1b2c3d4e5f6', version: [1, 0, 0] }]
    }),
    'BP/generated.gen.ts': `
    import { Collection as Files } from '@salp/generator-scripts';
    import * as json from '@salp/json';
    import { resolve_relative } from '@salp/path';
    const files = new Files();
    files.add(resolve_relative('BP/input.json', './generated.json'), { generated: json.parse('13') });
    export default files;`
  }))
    (await file(path, true)).bytes = new TextEncoder().encode(source)

  const build = await loadBuild()
  build.registerProjectRoot('script-fixture', root)
  async function request(request, expected) {
    const bytes = await build.dispatch(encodeFrame({ domain: 'build', request }))
    const result = decodeFrame(bytes)
    assert.equal(result.response.type, expected, JSON.stringify(result))
    return result.response
  }
  // Every case gets a fresh pipeline/session and independent publication
  // target, and leaves the files it wrote or created as they were.
  async function fixture(name, replacements, check, options = {}) {
    const originals = []
    let sessionId
    const target = 'out-' + name
    try {
      for (const [path, source] of Object.entries(replacements)) {
        const existed = await file(path).then(
          () => true,
          () => false
        )
        const handle = await file(path, true)
        originals.push([path, handle, existed ? handle.bytes : null])
        handle.bytes = typeof source === 'string' ? new TextEncoder().encode(source) : source
      }
      sessionId = (
        await request(
          {
            type: 'openSession',
            path: 'script-fixture',
            options: { mode: 'production', targets: [target], noCache: true, ...options }
          },
          'sessionOpened'
        )
      ).sessionId
      await check(sessionId, target)
    } finally {
      if (sessionId) await request({ type: 'disposeSession', sessionId }, 'empty')
      for (const [path, handle, bytes] of originals) {
        if (bytes !== null) {
          handle.bytes = bytes
          continue
        }
        const parts = path.split('/')
        let directory = root
        for (const name of parts.slice(0, -1)) directory = await directory.getDirectoryHandle(name)
        await directory.removeEntry(parts.at(-1))
      }
    }
  }
  const json = async path => JSON.parse(await (await (await file(path)).getFile()).text())
  const loaderPath = 'salp/extensions/fixture/loader.ts'
  const generatorPath = 'BP/generated.gen.ts'
  try {
    const yamlInput = {
      'BP/precision.yml': '# @import(\n#   ./saved.json\n# )\nlarge: 9007199254740993\n',
      'config.json': JSON.stringify({
        name: 'yaml-smoke',
        packs: { behaviorPack: 'BP' },
        salp: {
          build: {
            loaders: [
              { name: 'json', include: ['**/*.json'] },
              { name: 'yaml', include: ['**/*.yml'] }
            ]
          }
        }
      })
    }
    const buildYaml = async (sessionId, target) => {
      await request({ type: 'buildSession', sessionId }, 'stats')
      return (await (await file(target + '/BP/precision.yml.json')).getFile()).text()
    }
    let linkedOutput
    await fixture('linked-yaml', yamlInput, async (sessionId, target) => {
      linkedOutput = await buildYaml(sessionId, target)
      assert.match(linkedOutput, /"large":\s*9007199254740993/)
      assert.equal(JSON.parse(linkedOutput).saved, true)
    })
    const yamlBytes = await yamlGuest
    if (yamlBytes !== null) {
      await fixture(
        'guest-yaml',
        {
          ...yamlInput,
          'salp/extensions/yaml/manifest.json': yamlManifest,
          [`salp/extensions/yaml/${yamlPath}`]: yamlBytes
        },
        async (sessionId, target) => assert.equal(await buildYaml(sessionId, target), linkedOutput)
      )
    }
    await fixture('globals', {}, async (sessionId, target) => {
      await request({ type: 'buildSession', sessionId }, 'stats')
      for (const name of ['first', 'second']) {
        assert.deepEqual(await json(target + '/BP/' + name + '.src'), {
          value: 7,
          lexical: 7,
          path: 'BP/sibling.json',
          shared: 11
        })
      }
      assert.deepEqual(await json(target + '/BP/generated.json'), { generated: 13 })
      assert.deepEqual(await json(target + '/BP/from-loader.json'), { sibling: true })
    })
    await fixture(
      'fresh-imports',
      {
        'BP/counter.ts': 'let count = 0; export function next() { return ++count; }',
        [generatorPath]: "import { next } from './counter'; export default { count: next() };"
      },
      async (sessionId, target) => {
        for (const full of [false, true]) {
          await request({ type: 'buildSession', sessionId, full }, 'stats')
          assert.deepEqual(await json(target + '/BP/generated.gen.ts.json'), { count: 1 })
        }
      },
      { savedOnly: true }
    )
    await fixture(
      'nonfunction-then',
      {
        [loaderPath]: 'export function load() { return { value: 7, then: 0 }; }',
        [generatorPath]: 'export default { generated: 13, then: null };'
      },
      async (sessionId, target) => {
        await request({ type: 'buildSession', sessionId }, 'stats')
        assert.deepEqual(await json(target + '/BP/first.src'), { value: 7, then: 0 })
        assert.deepEqual(await json(target + '/BP/generated.gen.ts.json'), {
          generated: 13,
          then: null
        })
      }
    )
    for (const [name, path, source] of [
      [
        'promise-hook',
        loaderPath,
        'export function load() { return Promise.resolve({ value: 7 }); }'
      ],
      ['promise-generator', generatorPath, 'export default Promise.resolve({ generated: 13 });']
    ]) {
      await fixture(name, { [path]: source }, async sessionId => {
        const before = publishedWrites
        await assert.rejects(request({ type: 'buildSession', sessionId }, 'stats'), error => {
          assert.equal(error.code, 'invalid-input')
          assert.match(error.message, /JavaScript hooks must be synchronous/)
          return true
        })
        assert.equal(publishedWrites, before, name + ' must fail before publishing output files')
      })
    }
    await fixture(
      'saved-export',
      {},
      async (sessionId, target) => {
        await request(
          {
            type: 'applyChanges',
            sessionId,
            changes: [
              { path: 'BP/saved.json', kind: 'overlay', source: '{"draft":true}' },
              { path: 'config.json', kind: 'overlay', source: '{invalid draft' }
            ]
          },
          'sourceDelta'
        )
        await request({ type: 'buildSession', sessionId }, 'stats')
        assert.deepEqual(
          await json(target + '/BP/saved.json'),
          { saved: true },
          'compilation excludes editor drafts'
        )

        // Fresh archive builds use saved sources, regardless of configured targets
        // or stale output, without disturbing the retained plugin session.
        const configHandle = await file('config.json')
        const savedHandle = await file('BP/saved.json')
        const loaderHandle = await file(loaderPath)
        const originals = [configHandle.bytes, savedHandle.bytes, loaderHandle.bytes]
        try {
          ;(await file(target + '/BP/stale.json', true)).bytes = new TextEncoder().encode(
            '{"stale":true}'
          )
          const config = JSON.parse(await (await configHandle.getFile()).text())
          config.salp.profiles = { release: { target: 'custom-output' } }
          configHandle.bytes = new TextEncoder().encode(JSON.stringify(config))
          savedHandle.bytes = new TextEncoder().encode('{"saved":2}')
          ;(await file('BP/texture.png', true)).bytes = new Uint8Array([137, 80, 78, 71])
          const exported = await request(
            { type: 'export', path: 'script-fixture', mode: 'production' },
            'exported'
          )
          assert.equal(exported.exports.length, 1)
          assert.equal(exported.exports[0].archives.length, 1)
          const archiveBytes = exported.exports[0].archives[0].bytes
          assert.ok(archiveBytes?.byteLength, 'export returns the archive as a frame blob')
          const zip = new AdmZip(Buffer.from(archiveBytes))
          assert.deepEqual(
            JSON.parse(zip.readAsText('BP/saved.json')),
            { saved: 2 },
            'export rebuilds current saved files'
          )
          assert.equal(zip.getEntry('BP/stale.json'), null, 'stale output is excluded')
          assert.deepEqual(
            [...zip.readFile('BP/texture.png')],
            [137, 80, 78, 71],
            'saved binary bytes are included'
          )
          // The browser keeps the version history between exports.
          const onChannel = {
            type: 'export',
            path: 'script-fixture',
            mode: 'production',
            channel: 'test'
          }
          const first = await request(onChannel, 'exported')
          const again = await request(
            { ...onChannel, exportLedger: first.exportLedger },
            'exported'
          )
          assert.deepEqual(again.exports[0].version, first.exports[0].version)
          assert.equal(again.exportLedger, first.exportLedger)
          savedHandle.bytes = new TextEncoder().encode('{"saved":3}')
          const next = await request({ ...onChannel, exportLedger: again.exportLedger }, 'exported')
          assert.equal(next.exports[0].version[2], first.exports[0].version[2] + 1)
          savedHandle.bytes = new TextEncoder().encode('{"saved":2}')
          assert.equal(
            root.children.has('custom-output'),
            false,
            'archive builds do not publish configured output targets'
          )
          assert.deepEqual(
            await json(target + '/BP/saved.json'),
            { saved: true },
            'export leaves the existing build untouched'
          )
          await request({ type: 'buildSession', sessionId }, 'stats')
          assert.deepEqual(
            await json(target + '/BP/saved.json'),
            { saved: 2 },
            'the retained plugin host remains usable after export'
          )

          loaderHandle.bytes = new TextEncoder().encode(
            'export function load() { return Promise.resolve({ async: true }); }'
          )
          const before = publishedWrites
          await assert.rejects(
            () =>
              request({ type: 'export', path: 'script-fixture', mode: 'production' }, 'exported'),
            error => {
              assert.equal(error.code, 'invalid-input')
              assert.match(error.message, /JavaScript hooks must be synchronous/)
              return true
            },
            'archive builds continue to reject asynchronous hooks'
          )
          assert.equal(publishedWrites, before, 'a failed archive build must not publish files')
        } finally {
          ;[configHandle.bytes, savedHandle.bytes, loaderHandle.bytes] = originals
        }
      },
      { savedOnly: true }
    )
    for (const [path, source] of Object.entries({
      'BP/import-root.json': '/** @import(./shared/base.json) */\n{}',
      'BP/shared/base.json': '/** @import(./leaf.json) */\n{}',
      'BP/shared/leaf.json': '{"savedDependency":true}'
    }))
      (await file(path, true)).bytes = new TextEncoder().encode(source)
    await fixture(
      'dependency-graph',
      {},
      async sessionId => {
        const before = publishedWrites
        const cold = await request({ type: 'dependencyGraph', sessionId }, 'dependencyGraph')
        assert.equal(cold.built, false)
        assert.equal(cold.current, false)
        assert.deepEqual(cold.nodes, [])
        assert.equal(publishedWrites, before, 'reading dependencies must never build or publish')
        await request({ type: 'buildSession', sessionId }, 'stats')
        const graph = await request({ type: 'dependencyGraph', sessionId }, 'dependencyGraph')
        assert.equal(graph.built, true)
        assert.equal(graph.current, true)
        assert.deepEqual(graph.nodes.find(node => node.path === 'BP/import-root.json').imports, [
          'BP/shared/base.json'
        ])
        assert.deepEqual(graph.nodes.find(node => node.path === 'BP/shared/base.json').imports, [
          'BP/shared/leaf.json'
        ])
        await request(
          {
            type: 'applyChanges',
            sessionId,
            changes: [{ path: 'BP/import-root.json', kind: 'overlay', source: 'invalid draft' }]
          },
          'sourceDelta'
        )
        assert.equal(
          (await request({ type: 'dependencyGraph', sessionId }, 'dependencyGraph')).current,
          true,
          'drafts do not invalidate the saved build graph'
        )
        const handle = await file('BP/import-root.json')
        const original = handle.bytes
        try {
          handle.bytes = new TextEncoder().encode('{invalid saved')
          await request(
            { type: 'applyChanges', sessionId, changes: ['BP/import-root.json'] },
            'sourceDelta'
          )
          const stale = await request({ type: 'dependencyGraph', sessionId }, 'dependencyGraph')
          assert.equal(stale.built, true)
          assert.equal(stale.current, false)
          assert.deepEqual(stale.nodes, [], 'saved changes hide outdated imports')
          await assert.rejects(() => request({ type: 'buildSession', sessionId }, 'stats'))
          assert.equal(
            (await request({ type: 'dependencyGraph', sessionId }, 'dependencyGraph')).current,
            false,
            'failed builds do not restore outdated imports'
          )
        } finally {
          handle.bytes = original
        }
      },
      { savedOnly: true }
    )
    // The guest is shared with the parity cases below.
    const guestBytes = await guest
    if (guestBytes !== null) {
      ;(await file('salp/extensions/fixture/shout.wasm', true)).bytes = guestBytes
    }
    await (guestBytes === null ? async () => {} : fixture)(
      'wasm-guest',
      {
        'BP/wasm.encoded': 'read dependency',
        'BP/wasm-base.json': '{"value":7}',
        'BP/included.txt': 'hello 🌱',
        'BP/excluded.txt': 'the finalizer must not read this',
        'BP/notes.txt': 'clean on disk',
        'BP/outside.json': '{"private":true}',
        'config.json': JSON.stringify({
          name: 'wasm-guest',
          packs: { behaviorPack: 'BP' },
          salp: {
            build: {
              loaders: [
                {
                  name: 'lines',
                  include: ['**/*.encoded'],
                  options: { transformers: ['@shout(./wasm-base.json)'] }
                },
                { name: 'json', include: ['**/*.json'] }
              ],
              finalizers: [{ name: 'index' }]
            }
          }
        }),
        'salp/extensions/fixture/manifest.json': JSON.stringify({
          id: 'fixture',
          name: 'Rust fixture',
          version: '1',
          contributes: {
            loaders: [{ name: 'lines', path: 'shout.wasm', encode: true }],
            transformers: [{ name: 'shout', path: 'shout.wasm', formats: ['lines'] }],
            finalizers: [{ name: 'index', path: 'shout.wasm', files: ['included.txt'] }],
            rules: [{ name: 'no-todo', path: 'shout.wasm', files: ['BP/notes.txt'] }]
          }
        })
      },
      async (sessionId, target) => {
        const output = async path => (await file(target + '/BP/' + path)).bytes
        const buildNow = () => request({ type: 'buildSession', sessionId }, 'stats')
        const edit = async (path, source) => {
          ;(await file(path)).bytes = new TextEncoder().encode(source)
          await request({ type: 'applyChanges', sessionId, changes: [path] }, 'sourceDelta')
          return buildNow()
        }

        assert.equal((await buildNow()).profile.finalizeCount, 1)
        assert.deepEqual(
          [...(await output('wasm.packbin'))],
          [255, 2, ...new TextEncoder().encode('{"value":7}')]
        )
        assert.equal(new TextDecoder().decode(await output('index.txt')), 'hello 🌱')
        await assert.rejects(() => output('wasm-base.json'), { name: 'NotFoundError' })

        assert.equal((await edit('BP/excluded.txt', 'changed')).profile.finalizeCount, 0)
        assert.equal((await edit('BP/wasm-base.json', '{"value":8}')).profile.finalizeCount, 0)
        assert.equal(
          new TextDecoder().decode((await output('wasm.packbin')).slice(2)),
          '{"value":8}'
        )
        assert.equal((await edit('BP/included.txt', 'updated 🌱')).profile.finalizeCount, 1)
        assert.equal(new TextDecoder().decode(await output('index.txt')), 'updated 🌱')

        // The IDE Problems panel requests lint diagnostics for unsaved editor text.
        const path = 'BP/notes.txt'
        const lint = async text => {
          const { response } = decodeFrame(
            await build.dispatch(
              encodeFrame({
                domain: 'lint',
                request: {
                  type: 'run',
                  rootPath: 'script-fixture',
                  categories: ['plugin'],
                  overlays: [{ path, text }]
                }
              })
            )
          )
          assert.equal(response.type, 'report', JSON.stringify(response))
          return response.diagnostics
        }
        const source = 'é😀 TODO here'
        const diagnostics = await lint(source)
        assert.equal(diagnostics.length, 1, JSON.stringify(diagnostics))
        const [finding] = diagnostics
        assert.equal(finding.rule, 'fixture/no-todo')
        const range = {
          start: { line: 0, character: 4, offset: 7 },
          end: { line: 0, character: 8, offset: 11 }
        }
        assert.deepEqual(finding.range, range)
        assert.equal(finding.fixes[0].safe, true)
        assert.deepEqual(finding.fixes[0].edits, [{ path, range, newText: 'DONE' }])
        assert.deepEqual(await lint('é😀 DONE here'), [])
      },
      { timings: true, savedOnly: true }
    )

    const parityScript = 'salp/extensions/fixture/parity.js'
    ;(await file(parityScript, true)).bytes = await readFile(
      new URL('../../../crates/std/tests/build_import/fixtures/hook-parity.js', import.meta.url)
    )
    for (const [path, bytes] of Object.entries({
      'BP/plain.stage': new TextEncoder().encode('text:'),
      'BP/encoded.stage': Uint8Array.of(0, 128, 255),
      'BP/hidden.stage': Uint8Array.of(255, 0)
    })) {
      ;(await file(path, true)).bytes = bytes
    }
    const input = await file('BP/input.txt', true)
    for (const [hook, encode] of [
      ['parity.js', false],
      ...(guestBytes === null ? [] : [['shout.wasm', true]])
    ]) {
      input.bytes = new TextEncoder().encode('one')
      await fixture(
        hook,
        {
          'config.json': JSON.stringify({
            name: 'hook-parity',
            packs: { behaviorPack: 'BP' },
            salp: { build: { loaders: [{ name: 'parity', include: ['**/*.stage'] }] } }
          }),
          'salp/extensions/fixture/manifest.json': JSON.stringify({
            id: 'fixture',
            name: 'Hook parity',
            version: '1',
            contributes: {
              loaders: [{ name: 'parity', path: hook, encode }],
              transformers: [{ name: 'mix', path: hook, formats: ['parity'] }]
            }
          })
        },
        async (sessionId, target) => {
          const output = async path => (await file(target + '/BP/' + path)).bytes
          async function checkOutputs(dependency) {
            assert.equal(
              new TextDecoder().decode(await output('plain.stage')),
              'text:' + dependency
            )
            assert.deepEqual(
              [...(await output('encoded.stage'))],
              [255, 2, 0, 128, 255, ...new TextEncoder().encode(dependency)]
            )
            await assert.rejects(() => output('hidden.stage'), { name: 'NotFoundError' })
            await assert.rejects(() => output('input.txt'), { name: 'NotFoundError' })
          }
          await request({ type: 'buildSession', sessionId }, 'stats')
          await checkOutputs('one')
          input.bytes = new TextEncoder().encode('two')
          await request(
            { type: 'applyChanges', sessionId, changes: ['BP/input.txt'] },
            'sourceDelta'
          )
          await request({ type: 'buildSession', sessionId }, 'stats')
          await checkOutputs('two')
        },
        { savedOnly: true }
      )
    }
  } finally {
    build.unregisterProjectRoot('script-fixture')
  }
  console.log(
    'WASM scripts: virtual imports, lexical eval, retained helpers, Collection, synchronous objects, Promise rejection, saved-only compilation, fresh archive export and authoritative build dependencies passed.'
  )
})
