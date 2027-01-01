import { decodeFrame, encodeFrame, lspMessage, lspValue } from './support/frames.mjs'
import { PROTOCOL_VERSION as protocolVersion } from '../../protocol/src/generated/protocol.ts'
import { test } from 'vite-plus/test'
import { initializeBedrockData } from './support/bedrockData.mjs'
import assert from 'node:assert/strict'
import { File } from 'node:buffer'
import { readFile } from 'node:fs/promises'

test('closing a workspace during the language scan leaves no hung waiters', async () => {
  class TestFileHandle {
    constructor(name, file) {
      this.kind = 'file'
      this.name = name
      this.file = file
    }

    async getFile() {
      return this.file
    }
  }

  class TestDirectoryHandle {
    constructor() {
      this.kind = 'directory'
      this.name = 'empty'
      this.config = new TestFileHandle(
        'config.json',
        new File(['{"name":"empty","packs":{}}'], 'config.json', {
          type: 'application/json'
        })
      )
    }

    async getFileHandle(name) {
      if (name === 'config.json') return this.config
      throw notFound()
    }

    async getDirectoryHandle() {
      throw notFound()
    }

    entries() {
      return { next: async () => ({ done: true }) }
    }
  }

  function notFound() {
    const error = new Error('missing')
    error.name = 'NotFoundError'
    return error
  }

  globalThis.FileSystemFileHandle = TestFileHandle
  globalThis.FileSystemDirectoryHandle = TestDirectoryHandle

  const generated = new URL('../generated/workspace/', import.meta.url)
  const {
    default: init,
    dispatch,
    registerProjectRoot,
    protocolInfo
  } = await import(new URL('salp_wasm_workspace.js', generated))
  const moduleBytes = await readFile(new URL('salp_wasm_workspace_bg.wasm', generated))
  await init({ module_or_path: moduleBytes })
  await initializeBedrockData(await import(new URL('salp_wasm_workspace.js', generated)))

  assert.deepEqual(protocolInfo(), {
    protocolVersion,
    capabilities: ['binary-overlays', 'search', 'build', 'language', 'lint', 'vanilla', 'knowledge']
  })
  const capabilities = decodeFrame(
    await dispatch(encodeFrame({ domain: 'project', request: { type: 'capabilities' } }))
  ).response
  assert.equal(capabilities.build, true)
  assert.equal(capabilities.session, true)
  assert.equal(capabilities.fileSystemAccessRequired, true)
  assert.deepEqual(capabilities.modes, ['debug', 'production'])

  const handle = new TestDirectoryHandle()
  const rootPath = 'browser-lsp-reentrancy'
  registerProjectRoot(rootPath, handle)

  async function language(request) {
    const bytes = await dispatch(
      encodeFrame({
        domain: 'language',
        request
      })
    )
    return decodeFrame(bytes)
  }

  const opened = await language({
    type: 'openSession',
    path: rootPath,
    rootUri: 'file:///salp/workspace/empty'
  })
  assert.equal(opened.domain, 'language')
  assert.equal(opened.response.type, 'sessionOpened')
  assert.equal(opened.response.rootUri, 'file:///salp/workspace/empty')
  const sessionId = opened.response.sessionId

  const seed = language({ type: 'awaitWorkspaceSeed', sessionId })

  const replies = await language({
    type: 'sendMessages',
    sessionId,
    messages: [
      lspMessage({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { capabilities: {} }
      })
    ]
  })
  assert.equal(replies.response.type, 'messages')
  assert.equal(replies.response.messages.length, 2)
  const [initialized, languages] = replies.response.messages.map(lspValue)
  assert.equal(initialized.id, 1)
  assert.equal(languages.method, 'salp/languages')

  // Closing a workspace during the scan must not trip the service actor or
  // leave the seed waiter hanging after dispose.
  await language({ type: 'disposeSession', sessionId })
  await seed

  // Exercise bounded model jobs through the compiled cooperative WASM host.
  const modelOpened = await language({
    type: 'openSession',
    path: rootPath,
    rootUri: 'file:///salp/workspace/models'
  })
  assert.equal(modelOpened.response.type, 'sessionOpened')
  const modelSessionId = modelOpened.response.sessionId
  // As the app does: the scan also loads languages, and that cancels running model queries.
  await language({ type: 'awaitWorkspaceSeed', sessionId: modelSessionId })
  try {
    const uri = 'file:///salp/workspace/models/BP/entities/demo.json'
    const source = JSON.stringify({
      format_version: '1.21.0',
      'minecraft:entity': {
        description: { identifier: 'demo:entity' },
        components: { 'minecraft:health': { value: 20 } }
      }
    })
    await language({
      type: 'setWorkspaceSnapshot',
      sessionId: modelSessionId,
      snapshot: {
        rootUri: 'file:///salp/workspace/models',
        configSource: '{"name":"models","packs":{"behaviorPack":"BP"},"targetVersion":"1.21.0"}',
        files: [{ path: 'BP/entities/demo.json', source }],
        revision: 1
      }
    })
    await language({
      type: 'sendMessages',
      sessionId: modelSessionId,
      messages: [
        lspMessage({
          jsonrpc: '2.0',
          method: 'textDocument/didOpen',
          params: { textDocument: { uri, languageId: 'json', version: 1, text: source } }
        })
      ]
    })
    const answer = await language({
      type: 'query',
      sessionId: modelSessionId,
      query: {
        type: 'jsonEditorModels',
        uri,
        recursive: true,
        skipValidation: true,
        pointers: ['/minecraft:entity/components', '/minecraft:entity/components/minecraft:health']
      }
    })
    assert.equal(answer.response.type, 'queryResult')
    const result = answer.response.result
    assert.equal(result.type, 'jsonEditorModels')
    assert.equal(result.models.length, 2)
    assert.equal(result.models[0].truncated, true)
    assert.ok(result.models[0].properties.some(property => property.name === 'minecraft:health'))
    assert.ok(result.models[1].properties.some(property => property.name === 'value'))
    assert.ok(new TextEncoder().encode(JSON.stringify(result.models)).length <= 4 * 1024 * 1024)
    console.log(
      'WASM editor models: bounded recursive catalog, focused metadata and pointer order passed'
    )
  } finally {
    await language({ type: 'disposeSession', sessionId: modelSessionId })
  }

  // Unsaved scratch drafts must resolve the real loot-table catalog, including
  // conditional fields and diagnostics, through the same scratch path as the UI.
  const lootOpened = await language({
    type: 'openSession',
    path: rootPath,
    rootUri: 'file:///salp/workspace/loot'
  })
  assert.equal(lootOpened.response.type, 'sessionOpened')
  const lootSessionId = lootOpened.response.sessionId
  await language({ type: 'awaitWorkspaceSeed', sessionId: lootSessionId })
  try {
    const uri = 'file:///salp/workspace/loot/__salp_agent_schema__/draft/BP/loot_tables/draft.json'
    const table = {
      pools: [
        {
          rolls: 1,
          conditions: [{ condition: 'random_chance', chance: 0.5 }],
          entries: [
            {
              type: 'item',
              name: 'minecraft:stone',
              weight: 1,
              functions: [{ function: 'set_count', count: { min: 1, max: 3 } }]
            }
          ]
        }
      ]
    }
    await language({
      type: 'setWorkspaceSnapshot',
      sessionId: lootSessionId,
      snapshot: {
        rootUri: 'file:///salp/workspace/loot',
        configSource: '{"name":"loot","packs":{"behaviorPack":"BP"},"targetVersion":"1.21.0"}',
        files: [],
        revision: 1
      }
    })
    const send = async (method, params) =>
      language({
        type: 'sendMessages',
        sessionId: lootSessionId,
        messages: [
          lspMessage({
            jsonrpc: '2.0',
            method,
            params,
            ...(method === 'initialize' ? { id: 1 } : {})
          })
        ]
      })
    await send('initialize', { capabilities: {} })
    await send('textDocument/didOpen', {
      textDocument: { uri, languageId: 'json', version: 1, text: JSON.stringify(table) }
    })
    const models = async pointers => {
      const answer = await language({
        type: 'query',
        sessionId: lootSessionId,
        query: { type: 'jsonEditorModels', uri, pointers, recursive: false }
      })
      assert.equal(answer.response.type, 'queryResult')
      assert.equal(answer.response.result.type, 'jsonEditorModels')
      return answer.response.result.models
    }
    const [root, pool, entry, condition, fn, count] = await models([
      '',
      '/pools/0',
      '/pools/0/entries/0',
      '/pools/0/conditions/0',
      '/pools/0/entries/0/functions/0',
      '/pools/0/entries/0/functions/0/count'
    ])
    assert.equal(root.fileType, 'lootTable')
    assert.equal(root.valid, true)
    assert.deepEqual(root.diagnostics, [])
    const property = (model, name) => {
      const result = model.properties.find(property => property.name === name)
      assert.ok(result, `${model.pointer} exposes catalog field ${name}`)
      return result
    }
    const values = property => property.value_options.map(option => option.value)
    // Vanilla ships deliberately empty `{}` loot tables, so `pools` is optional.
    assert.notEqual(property(root, 'pools').required, true)
    property(pool, 'conditions')
    property(entry, 'functions')
    property(entry, 'name')
    assert.ok(values(property(condition, 'condition')).includes('random_chance'))
    assert.deepEqual(property(condition, 'chance').types, ['number'])
    assert.ok(values(property(fn, 'function')).includes('set_count'))
    property(fn, 'count')
    assert.deepEqual(property(count, 'min').types, ['number'])
    assert.deepEqual(property(count, 'max').types, ['number'])
    table.pools[0].rolls = 'invalid'
    table.pools[0].conditions[0].chance = 'invalid'
    table.pools[0].entries[0].functions[0].count.min = 'invalid'
    await send('textDocument/didChange', {
      textDocument: { uri, version: 2 },
      contentChanges: [{ text: JSON.stringify(table) }]
    })
    const [invalid] = await models([''])
    assert.equal(invalid.valid, true, 'schema errors do not make the document invalid JSON')
    for (const pointer of [
      '/pools/0/rolls',
      '/pools/0/conditions/0/chance',
      '/pools/0/entries/0/functions/0/count/min'
    ])
      assert.ok(
        invalid.diagnostics.some(diagnostic => diagnostic.pointer === pointer),
        JSON.stringify(invalid.diagnostics)
      )
    table.pools[0].rolls = 2
    table.pools[0].conditions[0].chance = 0.75
    table.pools[0].entries[0].functions[0].count.min = 2
    await send('textDocument/didChange', {
      textDocument: { uri, version: 3 },
      contentChanges: [{ text: JSON.stringify(table) }]
    })
    assert.deepEqual((await models(['']))[0].diagnostics, [])
    await send('textDocument/didClose', { textDocument: { uri } })
    assert.deepEqual(
      await models(['']),
      [null],
      'closed scratch draft must leave no schema document'
    )
    console.log(
      'WASM loot draft: real catalog conditions/functions, source updates, diagnostics and scratch disposal passed'
    )
  } finally {
    await language({ type: 'disposeSession', sessionId: lootSessionId })
  }

  // Feature browsing must use the same native graph in the workspace artifact.
  const featureOpened = await language({
    type: 'openSession',
    path: rootPath,
    rootUri: 'file:///salp/workspace/features'
  })
  assert.equal(featureOpened.response.type, 'sessionOpened')
  const featureSessionId = featureOpened.response.sessionId
  await language({ type: 'awaitWorkspaceSeed', sessionId: featureSessionId })
  try {
    const entity = identifier =>
      JSON.stringify({
        format_version: '1.21.0',
        'minecraft:entity': { description: { identifier }, components: {} }
      })
    const client = (identifier, texture = 'textures/entity/shared') =>
      JSON.stringify({
        format_version: '1.10.0',
        'minecraft:client_entity': {
          description: {
            identifier,
            geometry: { default: 'geometry.shared' },
            textures: { default: texture }
          }
        }
      })
    const files = [
      { path: 'BP/entities/first.json', source: entity('demo:first') },
      { path: 'BP/entities/second.json', source: entity('demo:second') },
      { path: 'RP/entity/first.entity.json', source: client('demo:first') },
      { path: 'RP/entity/second.entity.json', source: client('demo:second') },
      {
        path: 'RP/models/entity/shared.geo.json',
        source: JSON.stringify({
          format_version: '1.12.0',
          'minecraft:geometry': [{ description: { identifier: 'geometry.shared' }, bones: [] }]
        })
      },
      { path: 'RP/textures/entity/shared.png', source: '' },
      { path: 'RP/textures/entity/changed.png', source: '' }
    ]
    const snapshot = revision => ({
      rootUri: 'file:///salp/workspace/features',
      configSource:
        '{"name":"features","packs":{"behaviorPack":"BP","resourcePack":"RP"},"targetVersion":"1.21.0"}',
      files,
      revision
    })
    const groups = async () => {
      const reply = await language({
        type: 'query',
        sessionId: featureSessionId,
        query: { type: 'featureGroups' }
      })
      assert.equal(reply.response.type, 'queryResult')
      assert.equal(reply.response.result.type, 'featureGroups')
      return reply.response.result.groups
    }
    await language({
      type: 'setWorkspaceSnapshot',
      sessionId: featureSessionId,
      snapshot: snapshot(1)
    })
    const initial = await groups()
    for (const identifier of ['demo:first', 'demo:second']) {
      const group = initial.find(group => group.seedIdentifier === identifier)
      assert.ok(group, 'native overview contains ' + identifier)
      assert.ok(group.members.some(member => member.path === 'RP/models/entity/shared.geo.json'))
      assert.ok(
        group.members.some(member => member.path === 'RP/textures/entity/shared.png'),
        'shared assets belong to each referencing group'
      )
    }
    assert.equal(
      initial.filter(group => group.seedPath?.startsWith('RP/entity/')).length,
      0,
      'client definitions stay in their behavior feature'
    )
    files[2].source = client('demo:first', 'textures/entity/changed')
    await language({
      type: 'setWorkspaceSnapshot',
      sessionId: featureSessionId,
      snapshot: snapshot(2)
    })
    const refreshed = (await groups()).find(group => group.seedIdentifier === 'demo:first')
    assert.ok(refreshed.members.some(member => member.path === 'RP/textures/entity/changed.png'))
    assert.ok(
      !refreshed.members.some(member => member.path === 'RP/textures/entity/shared.png'),
      'overview invalidates after a source change'
    )
    console.log(
      'WASM feature groups: native overview, shared assets and incremental source updates passed'
    )
  } finally {
    await language({ type: 'disposeSession', sessionId: featureSessionId })
  }
})
