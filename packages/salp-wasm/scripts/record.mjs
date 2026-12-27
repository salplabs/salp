/**
 * Run an ordinary editing and build session on an instrumented engine and write
 * the functions it used: `node record.mjs <engine directory> <name> <profile> <copies>`.
 * `copies` repeats some project files, because trees and sorts take other paths
 * once a project outgrows their smallest form.
 *
 * Whatever this session leaves out loads later, on first use. Extend it when a
 * common action starts needing the deferred module.
 */
import { readFile, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'
import minecraft from '../../../crates/bedrock/bedrock_data/minecraftVersions.json' with { type: 'json' }
import dataUrl from '../generated/data/bedrock-data.js'
import { decodeFrame, encodeFrame, lspMessage, lspValue } from '../smoke/support/frames.mjs'
import { memoryProject } from '../smoke/support/memoryProject.mjs'

const [directory, name, output, copies] = process.argv.slice(2)
const J = JSON.stringify
const files = {
  'config.json': J({
    name: 'w',
    namespace: 'demo',
    targetVersion: minecraft.stable,
    packs: { behaviorPack: 'BP', resourcePack: 'RP' },
    salp: {
      build: {
        loaders: [
          { name: 'json', include: ['**/*.json'] },
          { name: 'generator', include: ['**/*.gen.ts'] }
        ]
      }
    }
  }),
  'BP/manifest.json': J({
    format_version: 2,
    header: {
      name: 'F',
      uuid: '5f1c3c3e-6c0e-4b6e-9d61-1b9f4c2c8a01',
      version: [1, 0, 0],
      min_engine_version: [1, 21, 0]
    },
    modules: [
      { type: 'data', uuid: '0d1e7a8b-2f3c-4d5e-8f90-a1b2c3d4e5f6', version: [1, 0, 0] },
      {
        type: 'script',
        language: 'javascript',
        entry: 'scripts/main.js',
        uuid: '0d1e7a8b-2f3c-4d5e-8f90-a1b2c3d4e5f7',
        version: [1, 0, 0]
      }
    ],
    dependencies: [{ module_name: '@minecraft/server', version: '1.13.0' }]
  }),
  'RP/manifest.json': J({
    format_version: 2,
    header: { name: 'R', uuid: '5f1c3c3e-6c0e-4b6e-9d61-1b9f4c2c8a02', version: [1, 0, 0] },
    modules: [
      { type: 'resources', uuid: '0d1e7a8b-2f3c-4d5e-8f90-a1b2c3d4e5f8', version: [1, 0, 0] }
    ]
  }),
  'BP/entities/a.json': JSON.stringify(
    {
      format_version: '1.21.0',
      'minecraft:entity': {
        description: {
          identifier: 'demo:a',
          is_spawnable: true,
          is_summonable: true,
          properties: { 'demo:p': { type: 'int', range: [0, 5], default: 1 } },
          scripts: { animate: ['walk'] },
          animations: { walk: 'animation.demo.walk' }
        },
        component_groups: { 'demo:big': { 'minecraft:scale': { value: 2 } } },
        components: {
          'minecraft:health': { value: 20, max: 20 },
          'minecraft:type_family': { family: ['mob', 'a'] },
          'minecraft:loot': { table: 'loot_tables/a.json' }
        },
        events: { 'demo:grow': { add: { component_groups: ['demo:big'] } } }
      }
    },
    null,
    2
  ),
  // Misspelled on purpose: unknown fields get suggestions.
  'BP/entities/typo.json': J({
    format_version: '1.21.0',
    'minecraft:entity': {
      description: { identifier: 'demo:typo', is_spawnabel: true },
      components: { 'minecraft:healt': { value: 20 }, 'minecraft:physics': { has_colision: 1 } }
    }
  }),
  'BP/items/i.json': JSON.stringify(
    {
      format_version: '1.21.0',
      'minecraft:item': {
        description: { identifier: 'demo:i', menu_category: { category: 'items' } },
        components: { 'minecraft:icon': 'demo_i', 'minecraft:max_stack_size': 16 }
      }
    },
    null,
    2
  ),
  'BP/blocks/b.json': JSON.stringify(
    {
      format_version: '1.21.0',
      'minecraft:block': {
        description: { identifier: 'demo:b', states: { 'demo:s': [0, 1, 2] } },
        components: { 'minecraft:light_emission': 5 },
        permutations: [
          { condition: "q.block_state('demo:s') == 1", components: { 'minecraft:friction': 0.5 } }
        ]
      }
    },
    null,
    2
  ),
  'BP/loot_tables/a.json': J({
    pools: [{ rolls: 1, entries: [{ type: 'item', name: 'demo:i', weight: 1 }] }]
  }),
  'BP/recipes/r.json': J({
    format_version: '1.21.0',
    'minecraft:recipe_shaped': {
      description: { identifier: 'demo:r' },
      tags: ['crafting_table'],
      pattern: ['##', '##'],
      key: { '#': { item: 'demo:i' } },
      unlock: { context: 'AlwaysUnlocked' },
      result: { item: 'demo:b' }
    }
  }),
  'BP/functions/f.mcfunction':
    '# comment\nexecute as @e[type=demo:a,r=5] at @s run setblock ~ ~1 ~ demo:b ["demo:s"=1]\nsummon demo:a ~ ~ ~\nscoreboard players add @a score 1\ngive @p demo:i 3\nbad command here\n',
  'BP/scripts/main.js':
    "import { world, system } from '@minecraft/server'\nimport { helper } from './util'\nsystem.runInterval(() => { for (const p of world.getAllPlayers()) p.sendMessage(helper(p.name)) }, 20)\n",
  'BP/scripts/util.ts':
    "export interface Opt { a: number; b?: string }\nexport function helper(name: string, o: Opt = { a: 1 }): string { return `hi ${name} ${o.a}` }\nexport class K<T extends object> { constructor(private v: T) {}\n  get(): T { return this.v } }\nconst n: number = 'x'\nexport const arr = [1, 2, 3].map(x => x * 2).filter(Boolean)\n",
  'BP/x.gen.ts': 'export default { generated: 1 + 2, list: [1, 2].map(x => x * 3) }',
  'RP/entity/a.entity.json': JSON.stringify(
    {
      format_version: '1.10.0',
      'minecraft:client_entity': {
        description: {
          identifier: 'demo:a',
          materials: { default: 'entity_alphatest' },
          textures: { default: 'textures/entity/a' },
          geometry: { default: 'geometry.a' },
          animations: { walk: 'animation.demo.walk' },
          scripts: {
            pre_animation: ['v.x = math.sin(q.life_time * 90);'],
            animate: [{ walk: 'q.modified_move_speed > 0.1' }]
          },
          render_controllers: ['controller.render.a']
        }
      }
    },
    null,
    2
  ),
  'RP/animations/a.json': JSON.stringify(
    {
      format_version: '1.8.0',
      animations: {
        'animation.demo.walk': {
          loop: true,
          bones: { body: { rotation: ['math.sin(q.life_time) * v.x', 0, 0] } }
        }
      }
    },
    null,
    2
  ),
  'RP/render_controllers/a.json': JSON.stringify(
    {
      format_version: '1.8.0',
      render_controllers: {
        'controller.render.a': {
          geometry: 'Geometry.default',
          materials: [{ '*': 'Material.default' }],
          textures: ['Texture.default']
        }
      }
    },
    null,
    2
  ),
  'RP/models/entity/a.geo.json': J({
    format_version: '1.12.0',
    'minecraft:geometry': [
      {
        description: { identifier: 'geometry.a', texture_width: 64, texture_height: 64 },
        bones: [
          {
            name: 'body',
            pivot: [0, 0, 0],
            cubes: [{ origin: [0, 0, 0], size: [1, 1, 1], uv: [0, 0] }]
          }
        ]
      }
    ]
  }),
  'RP/particles/p.json': J({
    format_version: '1.10.0',
    particle_effect: {
      description: {
        identifier: 'demo:p',
        basic_render_parameters: {
          material: 'particles_alpha',
          texture: 'textures/particle/particles'
        }
      },
      components: {
        'minecraft:emitter_rate_steady': { spawn_rate: 'v.rate * 2', max_particles: 50 }
      }
    }
  }),
  'RP/texts/en_US.lang': 'item.demo:i=Item\nentity.demo:a.name=A\ntile.demo:b.name=B\n',
  'RP/textures/item_texture.json': J({
    resource_pack_name: 'r',
    texture_name: 'atlas.items',
    texture_data: { demo_i: { textures: 'textures/items/i' } }
  })
}

const { root, file } = memoryProject('recording')
// The engine keeps its caches in the origin's private file system.
const origin = new globalThis.FileSystemDirectoryHandle('origin')
Object.defineProperty(navigator, 'storage', { value: { getDirectory: async () => origin } })
// Browsers finish concurrent reads in any order.
const { getFile } = globalThis.FileSystemFileHandle.prototype
let reads = 0
globalThis.FileSystemFileHandle.prototype.getFile = async function () {
  await sleep((reads++ * 7) % 4)
  return getFile.call(this)
}
const encoder = new TextEncoder()
const variants = {}
for (let index = 0; index < Number(copies); index++) {
  const variant = source => source.replaceAll('demo:a', `demo:v${index}`)
  variants[`BP/entities/v${index}.json`] = variant(files['BP/entities/a.json'])
  variants[`RP/entity/v${index}.entity.json`] = variant(files['RP/entity/a.entity.json'])
  variants[`BP/functions/v${index}.mcfunction`] = variant(files['BP/functions/f.mcfunction'])
}
for (const [path, source] of Object.entries({ ...files, ...variants }))
  (await file(path, true)).bytes = encoder.encode(source)

const engine = await import(pathToFileURL(resolve(directory, `${name}.js`)).href)
const wasm = await engine.default({
  module_or_path: await readFile(join(directory, `${name}_bg.wasm`))
})
// The IDE's workers use this entry point, not the synchronous one.
await engine.initializeBedrockDataAsync(await readFile(new URL(dataUrl)))
engine.protocolInfo()
engine.registerProjectRoot('other', origin)
engine.registerProjectRoot('recording', root)

async function call(domain, request) {
  return decodeFrame(await engine.dispatch(encodeFrame({ domain, request }))).response
}
/** Requests that an edit may overtake. Other errors mean the protocol changed. */
const attempt = (domain, request) =>
  call(domain, request).catch(error => {
    if (!/cancelled|changed/.test(error.message)) throw error
  })

const rootPath = 'recording'
await call('project', { type: 'version' })
await call('project', { type: 'capabilities' })
await call('project', { type: 'protocolInfo' })
await call('project', { type: 'parseConfig', source: files['config.json'] })
await call('language', { type: 'parseJsonc', source: '{ "unfinished": ' }).catch(() => undefined)
await call('fs', { type: 'discoverFiles', rootPath })
await call('fs', { type: 'listEntries', rootPath, path: 'BP' })
await call('fs', { type: 'readText', rootPath, path: 'BP/entities/a.json' })
await call('fs', { type: 'readBytes', rootPath, path: 'BP/entities/a.json' })
await call('fs', { type: 'pathExists', rootPath, path: 'BP/missing.json' })
await call('fs', { type: 'writeText', rootPath, path: 'BP/note.txt', content: 'demo' })
await call('fs', { type: 'removePath', rootPath, path: 'BP/note.txt' })

await call('storage', { type: 'list', rootPath })
await call('vanilla', { type: 'status', channel: 'stable', version: null })
await call('draft', { type: 'list', rootPath })
await call('language', { type: 'featureView' })
await call('language', { type: 'vanillaBlockModels' })
await call('language', { type: 'parseJsonc', source: `// comment\n${files['BP/items/i.json']}` })
await call('language', {
  type: 'classifyFiles',
  files: Object.entries(files).map(([path, source]) => ({ path, source }))
})

const { sessionId, rootUri } = await call('language', {
  type: 'openSession',
  path: rootPath,
  rootUri: 'file:///salp/workspace/recording'
})
// The editor starts using the session while it is still indexing.
const seeded = call('language', { type: 'awaitWorkspaceSeed', sessionId })
let listening
/** Like the editor, wait for background diagnostics while work is pending. */
function listen() {
  listening ??= (async () => {
    while ((await attempt('language', { type: 'awaitMessages', sessionId }))?.pending);
    listening = undefined
  })()
}
let nextId = 0
async function send(method, params, notification = false) {
  const id = notification ? undefined : ++nextId
  const { messages, pending } = await call('language', {
    type: 'sendMessages',
    sessionId,
    messages: [lspMessage({ jsonrpc: '2.0', id, method, params })]
  })
  if (pending) listen()
  return messages.map(lspValue).find(message => id !== undefined && message.id === id)?.result
}
await send('initialize', {
  rootUri,
  initializationOptions: { workspaceDiagnostics: true },
  capabilities: {
    window: { workDoneProgress: true },
    textDocument: { completion: { completionItem: { snippetSupport: true } }, semanticTokens: {} }
  }
})
await send('initialized', {}, true)
await seeded
listen()

const languages = { mcfunction: 'mcfunction', lang: 'lang', ts: 'typescript', js: 'javascript' }
for (const [path, text] of Object.entries(files)) {
  const uri = `${rootUri}/${path}`
  const textDocument = { uri }
  const lines = text.split('\n')
  const range = {
    start: { line: 0, character: 0 },
    end: { line: lines.length - 1, character: lines.at(-1).length }
  }
  const languageId = languages[path.split('.').at(-1)] ?? 'json'
  await send('textDocument/didOpen', { textDocument: { uri, languageId, version: 1, text } }, true)
  for (const feature of [
    'documentSymbol',
    'foldingRange',
    'documentLink',
    'documentColor',
    'semanticTokens/full'
  ])
    await send(`textDocument/${feature}`, { textDocument })
  await send('textDocument/semanticTokens/range', { textDocument, range })
  await send('textDocument/inlayHint', { textDocument, range })
  await send('textDocument/codeAction', { textDocument, range, context: { diagnostics: [] } })
  await send('textDocument/formatting', {
    textDocument,
    options: { tabSize: 2, insertSpaces: true }
  })
  await attempt('language', {
    type: 'query',
    sessionId,
    query: { type: 'jsonEditorModels', uri, pointers: [''], recursive: true }
  })
  let version = 1
  const change = contentChange =>
    send(
      'textDocument/didChange',
      { textDocument: { uri, version: ++version }, contentChanges: [contentChange] },
      true
    )
  const typed = ['"', 'mi', '.', '\n', '{', 'x = ']
  // Positions spread over the document by stepping with large primes.
  for (let step = 0; step < 24; step++) {
    const line = (step * 7919) % lines.length
    const position = { line, character: (step * 104729) % (lines[line].length + 1) }
    const at = { textDocument, position }
    const completion = { ...at, context: { triggerKind: 1 } }
    for (const feature of ['hover', 'definition', 'prepareRename', 'signatureHelp'])
      await send(`textDocument/${feature}`, at)
    await send('textDocument/completion', completion)
    await send('textDocument/references', { ...at, context: { includeDeclaration: true } })
    await send('textDocument/rename', { ...at, newName: 'demo:renamed' })
    await change({ range: { start: position, end: position }, text: typed[step % typed.length] })
    await send('textDocument/completion', completion)
    await change({ text })
  }
  await send('textDocument/didSave', { textDocument, text }, true)
}
await send('workspace/symbol', { query: 'demo' })
for (const query of [
  { type: 'projectRevision' },
  { type: 'featureGroups' },
  { type: 'featureGroup', path: 'BP/entities/a.json' },
  { type: 'featureVisual', path: 'BP/entities/a.json' },
  { type: 'fileReferences', path: 'BP/entities/a.json' },
  { type: 'modelAssets', path: 'RP/models/entity/a.geo.json' },
  { type: 'jsonTransformers', uri: `${rootUri}/BP/entities/a.json` },
  { type: 'unusedFiles' },
  { type: 'materials' },
  { type: 'translationFiles' }
])
  await attempt('language', { type: 'query', sessionId, query })
const saved = { path: 'BP/items/i.json', source: files['BP/items/i.json'], revision: null }
await call('language', { type: 'applyWorkspaceFileChange', sessionId, change: saved })
await call('language', {
  type: 'applyWorkspaceFileChanges',
  sessionId,
  changes: [saved, { path: 'BP/recipes/r.json', source: null, revision: null }]
})
// Edits after the background sweep make it look again.
for (const [path, text] of Object.entries(files).slice(0, 8)) {
  await send(
    'textDocument/didChange',
    {
      textDocument: { uri: `${rootUri}/${path}`, version: 1000 },
      contentChanges: [{ text: text.replaceAll('demo:', 'demo:other_') }]
    },
    true
  )
  await sleep(200)
  await send('textDocument/didClose', { textDocument: { uri: `${rootUri}/${path}` } }, true)
  await attempt('language', { type: 'query', sessionId, query: { type: 'unusedFiles' } })
}
await sleep(1500)

const query = {
  pattern: 'demo',
  caseSensitive: false,
  wholeWord: false,
  regex: false,
  includeGlobs: ['**/*.json'],
  excludeGlobs: []
}
await call('search', { type: 'search', rootPath, overlays: [], query })
await call('search', {
  type: 'search',
  rootPath,
  overlays: [],
  query: { ...query, pattern: 'demo:\\w+', regex: true }
})
const search = await call('search', { type: 'openSession', rootPath })
for (const supersedeGeneration of [1, 2])
  await call('search', {
    type: 'searchSession',
    sessionId: search.sessionId,
    supersede: true,
    supersedeGeneration,
    overlays: [{ path: 'BP/items/i.json', source: files['BP/items/i.json'] }],
    query,
    liveRevision: 1
  })
await call('search', { type: 'closeSession', sessionId: search.sessionId })
const overlays = [{ path: 'BP/items/i.json', text: files['BP/items/i.json'] }]
await call('lint', { type: 'run', rootPath })
await call('lint', { type: 'run', rootPath, categories: ['project', 'plugin'], overlays })

for (const mode of ['debug', 'production']) {
  const build = await call('build', { type: 'openSession', path: rootPath, options: { mode } })
  await call('build', { type: 'buildSession', sessionId: build.sessionId })
  await call('build', {
    type: 'applyChanges',
    sessionId: build.sessionId,
    changes: [
      { path: 'BP/loot_tables/a.json', kind: 'overlay', source: '{"pools":[]}' },
      { path: 'BP/items/i.json', kind: 'upsert' },
      { path: 'BP/blocks/removed.json', kind: 'remove' }
    ]
  })
  const { permit } = await call('build', { type: 'prepareSession', sessionId: build.sessionId })
  await call('build', { type: 'commitSession', sessionId: build.sessionId, permit })
  // A file comes and goes between builds.
  for (const type of ['writeText', 'removePath']) {
    const path = `BP/loot_tables/${mode}.json`
    await call('fs', { type, rootPath, path, content: '{"pools":[]}' })
    await call('build', {
      type: 'applyChanges',
      sessionId: build.sessionId,
      changes: [{ path, kind: type === 'writeText' ? 'upsert' : 'remove' }]
    })
    await call('build', { type: 'buildSession', sessionId: build.sessionId })
  }
  await call('build', { type: 'disposeSession', sessionId: build.sessionId })
}
await call('build', { type: 'export', path: rootPath, mode: 'production' })
await call('language', { type: 'disposeSession', sessionId })
await listening
engine.unregisterProjectRoot('recording')

const at = wasm.memory.buffer.byteLength
const pages = 64
wasm.memory.grow(pages)
const size = wasm.__write_profile(at, pages * 65536)
if (size > pages * 65536) throw new Error(`The profile needs ${size} bytes`)
await writeFile(output, new Uint8Array(wasm.memory.buffer, at, size))
// Timers of the language session would keep the process alive.
process.exit(0)
