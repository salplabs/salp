import { decodeFrame, encodeFrame } from './support/frames.mjs'
import { PROTOCOL_VERSION as expectedProtocolVersion } from '../../protocol/src/generated/protocol.ts'
import { test } from 'vite-plus/test'
import dataUrl from '../generated/data/bedrock-data.js'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'

test('artifacts export one protocol version and dispatch through typed envelopes', async () => {
  const exportsByArtifact = Object.fromEntries(
    await Promise.all(
      ['workspace', 'world'].map(async kind => [
        kind,
        await import(`../generated/${kind}/salp_wasm_${kind}.js`)
      ])
    )
  )

  async function request(artifact, domain, request) {
    const bytes = await artifact.dispatch(encodeFrame({ domain, request }))
    return decodeFrame(bytes).response
  }

  const workspace = exportsByArtifact.workspace
  const world = exportsByArtifact.world

  for (const name of ['dispatch', 'registerProjectRoot', 'drainServiceEvents', 'protocolInfo']) {
    assert.equal(typeof workspace[name], 'function', `workspace artifact must export ${name}`)
    assert.equal(typeof world[name], 'function', `world artifact must export ${name}`)
  }
  assert.equal(
    workspace.WasmLanguageServer,
    undefined,
    'workspace artifact must not export WasmLanguageServer bindgen'
  )

  for (const [kind, artifact] of Object.entries(exportsByArtifact)) {
    const binary = await readFile(
      new URL(`../generated/${kind}/salp_wasm_${kind}_bg.wasm`, import.meta.url)
    )
    // Every call must be possible with just the compiled module and bindgen.
    // In particular, no table of placeholders may trigger a blocking request.
    const module = await WebAssembly.compile(binary)
    assert.deepEqual(
      [...new Set(WebAssembly.Module.imports(module).map(entry => entry.module))],
      [`./salp_wasm_${kind}_bg.js`]
    )
    await artifact.default({ module_or_path: module })
    assert.equal(
      typeof artifact.initializeBedrockData,
      'function',
      `${kind} must accept external data`
    )
    assert.throws(() => artifact.initializeBedrockData(new Uint8Array([1, 2, 3])))
    await assert.rejects(() => request(artifact, 'hub', { type: 'scaffoldCatalog' }))
    const bytes = await readFile(new URL(dataUrl))
    const corrupt = Uint8Array.from(bytes)
    corrupt[corrupt.length - 1] ^= 1
    await assert.rejects(artifact.initializeBedrockDataAsync(corrupt), /checksum mismatch/)
    await artifact.initializeBedrockDataAsync(bytes)
    assert.throws(() => artifact.initializeBedrockData(new Uint8Array([1, 2, 3])))
    const info = artifact.protocolInfo()
    assert.equal(
      info.protocolVersion,
      expectedProtocolVersion,
      `${kind} artifact protocol must match generated clients`
    )
    const capabilities = info.capabilities
    for (const capability of kind === 'workspace' ? ['build', 'language'] : [kind]) {
      assert.ok(capabilities.includes(capability), `${kind} must advertise ${capability}`)
    }
    // Workspace search is shared by every artifact since #673.
    assert.equal(capabilities.includes('search'), true, `${kind} must advertise search`)
    const dispatchedInfo = await request(artifact, 'project', { type: 'protocolInfo' })
    assert.deepEqual(
      dispatchedInfo,
      { type: 'protocolInfo', ...info },
      `${kind} bootstrap metadata must match service dispatch`
    )
    assert.equal(
      capabilities.includes('lint'),
      kind === 'workspace',
      `${kind} lint capability must match compiled features`
    )
    // Each artifact decodes only the domains it serves and names the others.
    for (const [domain, owner] of Object.entries({
      build: 'workspace',
      lint: 'workspace',
      world: 'world',
      vanilla: 'workspace',
      git: null,
      bds: null,
      debugger: null,
      contentLog: null
    })) {
      if (owner === kind) continue
      await assert.rejects(
        () => request(artifact, domain, { type: 'status' }),
        error =>
          /not compiled into this artifact|desktop host|not available on this host/.test(
            error.message
          ),
        `${kind} must reject the ${domain} domain as unsupported`
      )
    }
    for (const removed of [
      'WasmWorldSession',
      'searchDocumentsBytes',
      'build',
      'scaffoldProject',
      'scaffoldCatalog',
      'parseIdeProjectConfig',
      'discoverProjectFiles',
      'exportMcaddon',
      'importMcaddon',
      'salpVersion',
      'salpStatus',
      'salpCapabilities',
      'serviceProtocolVersion',
      // Binary payloads travel inside frames since #753.
      'putTransport',
      'takeTransport'
    ]) {
      assert.equal(
        artifact[removed],
        undefined,
        `${kind} must not retain obsolete export ${removed}`
      )
    }
  }

  const versionBytes = await workspace.dispatch(
    encodeFrame({
      domain: 'project',
      request: { type: 'version' }
    })
  )
  const version = decodeFrame(versionBytes)
  assert.equal(version.domain, 'project')
  assert.equal(version.response.type, 'version')

  const configBytes = await workspace.dispatch(
    encodeFrame({
      domain: 'project',
      request: {
        type: 'parseConfig',
        source: JSON.stringify({
          packs: { behaviorPack: 'BP' },
          experimentalGameplay: { holidayCreatorFeatures: false },
          authors: ['Salp', { name: 'Team' }]
        })
      }
    })
  )
  const configEnvelope = decodeFrame(configBytes)
  assert.equal(configEnvelope.domain, 'project')
  assert.deepEqual(
    configEnvelope.response.packs,
    { behaviorPack: 'BP' },
    'config packs must be ordinary objects'
  )
  assert.deepEqual(
    configEnvelope.response.experimentalGameplay,
    { holidayCreatorFeatures: false },
    'config flags must remain ordinary objects with false values'
  )
  console.log('Split WASM artifact exports expose dispatch and match their owning services.')
})
