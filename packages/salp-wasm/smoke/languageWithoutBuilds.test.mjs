import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { setTimeout as sleep } from 'node:timers/promises'
import { test } from 'vite-plus/test'
import { initializeBedrockData } from './support/bedrockData.mjs'
import { decodeFrame, encodeFrame, lspMessage, lspValue } from './support/frames.mjs'
import { memoryProject } from './support/memoryProject.mjs'

// The workspace engine links the build engine too. A background build of the
// unsaved text would run this script on the session's own thread, forever.
test('an endless unsaved script does not stop the language session', async () => {
  const { root, file } = memoryProject('endless')
  const write = async (path, text) =>
    void ((await file(path, true)).bytes = new TextEncoder().encode(text))
  await write(
    'config.json',
    JSON.stringify({
      name: 'endless',
      namespace: 'demo',
      targetVersion: '1.21.0',
      packs: { behaviorPack: 'BP' },
      salp: { build: { loaders: [{ name: 'generator', include: ['**/*.ts'] }] } }
    })
  )
  await write('BP/endless.ts', 'export default {}')

  const directory = new URL('../generated/workspace/', import.meta.url)
  const engine = await import(new URL('salp_wasm_workspace.js', directory))
  await engine.default({
    module_or_path: await readFile(new URL('salp_wasm_workspace_bg.wasm', directory))
  })
  await initializeBedrockData(engine)
  engine.registerProjectRoot('endless', root)
  const language = async request =>
    decodeFrame(await engine.dispatch(encodeFrame({ domain: 'language', request }))).response
  const { sessionId, rootUri } = await language({
    type: 'openSession',
    path: 'endless',
    rootUri: null
  })
  await language({ type: 'awaitWorkspaceSeed', sessionId })
  const send = async message => {
    const { messages } = await language({
      type: 'sendMessages',
      sessionId,
      messages: [lspMessage({ jsonrpc: '2.0', ...message })]
    })
    return messages.map(lspValue)
  }
  await send({ id: 1, method: 'initialize', params: { rootUri, capabilities: {} } })
  const uri = `${rootUri}/BP/endless.ts`
  const text = 'while (true) {}\nexport default {}'
  await send({
    method: 'textDocument/didOpen',
    params: { textDocument: { uri, languageId: 'typescript', version: 1, text } }
  })
  // Give a background build the chance to start before asking again.
  await sleep(1000)
  const replies = await send({
    id: 2,
    method: 'textDocument/hover',
    params: { textDocument: { uri }, position: { line: 1, character: 2 } }
  })
  assert.ok(replies.some(message => message.id === 2 && 'result' in message))
  await language({ type: 'disposeSession', sessionId })
})
