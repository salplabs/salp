// Run with Node after building the release workspace engine. No DOM or paint.
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { editorCommand, tokenAnswer } from '../src/lspBinary.ts'
import { LspSendQueue } from '../src/lspQueue.ts'
import { PROTOCOL_VERSION } from '../../protocol/src/generated/protocol.ts'
import { loadBuild } from '../../salp-wasm/smoke/support/bedrockData.mjs'
import { memoryProject } from '../../salp-wasm/smoke/support/memoryProject.mjs'
import { encodeFrame, decodeFrame } from '../../protocol/src/frame.ts'

const clock = () => performance.now() * 1000
const encoder = new TextEncoder()
const decoder = new TextDecoder()
const rpc = value => encoder.encode(JSON.stringify({ jsonrpc: '2.0', ...value }))
const engine = await loadBuild()
assert.equal(engine.protocolInfo().protocolVersion, PROTOCOL_VERSION)
const { root, file } = memoryProject('editor')
for (const path of [
  'config.json',
  'BP/entities/main.json',
  'BP/entities/base.json',
  'BP/entities/template.json'
]) {
  const bytes = await readFile(new URL('../../../fixtures/base/' + path, import.meta.url))
  ;(await file(path, true)).bytes = new Uint8Array(bytes)
}
engine.registerProjectRoot('editor', root)
const frame = request => encodeFrame({ domain: 'language', request })
const request = async body => decodeFrame(await engine.dispatch(frame(body))).response
const { sessionId, rootUri } = await request({ type: 'openSession', path: 'editor', rootUri: null })
try {
  await request({ type: 'awaitWorkspaceSeed', sessionId })
  const send = messages => ({ type: 'sendMessages', sessionId, messages })
  const uri = rootUri + '/BP/entities/main.json'
  const position = { line: 0, character: 7 }
  const range = { start: { line: 0, character: 0 }, end: { line: 100001, character: 0 } }
  const change = 'textDocument/didChange'
  const colors = 'textDocument/semanticTokens/range'
  const use = data => {
    let sum = 0
    for (let i = 0; i < data.length; i += 5)
      sum += data[i] + data[i + 1] + data[i + 2] + data[i + 3] + data[i + 4]
    return sum
  }
  await request(send([rpc({ id: 1, method: 'initialize', params: { rootUri, capabilities: {} } })]))
  for (const rows of [1, 100, 4000]) {
    const text = '[' + '{"a":"😀","b":1},\r\n'.repeat(rows) + '0]'
    await request(
      send([
        rpc({
          method: 'textDocument/didOpen',
          params: { textDocument: { uri, languageId: 'json', version: 1, text } }
        })
      ])
    )
    let expected
    for (let i = 0; i < 42; i++) {
      const packed = i % 4 === 0 || i % 4 === 3
      const version = i + 2
      const edit = { start: position, end: { line: 0, character: 7 + (i % 2) } }
      const insert = i % 2 ? '' : 'x'
      const id = 100 + i
      const { promise, resolve, reject } = Promise.withResolvers()
      let sent = 0,
        received = 0,
        queue = 0,
        execution = 0,
        transport = 0,
        admission,
        count = 0
      const q = new LspSendQueue(
        async messages => {
          const ready = clock()
          queue += ready - admission
          const bytes = frame(send(messages))
          const before = clock()
          const result = await engine.dispatch(bytes)
          const after = clock()
          const batch = decodeFrame(result).response
          sent += bytes.length
          received += result.length
          execution += after - before
          count++
          let answer
          for (const blob of batch.messages) {
            const value = blob[0] === 255 ? tokenAnswer(blob) : JSON.parse(decoder.decode(blob))
            if (value.id === id) answer = value.result.data
          }
          admission = clock()
          transport += before - ready + admission - after
          if (count === 2) resolve(answer)
        },
        { onFailure: reject }
      )
      const start = clock()
      const a = packed
        ? editorCommand(uri, edit, version, insert)
        : rpc({
            method: change,
            params: {
              textDocument: { uri, version },
              contentChanges: [{ range: edit, text: insert }]
            }
          })
      const b = packed
        ? editorCommand(uri, range, id)
        : rpc({ method: colors, id, params: { textDocument: { uri }, range } })
      admission = clock()
      transport += admission - start
      q.send(a, { method: change, uri })
      q.send(b, { method: colors, uri, id })
      const data = await promise
      const checksum = use(data)
      const elapsed = clock() - start
      assert.ok(data.length)
      if (!expected) expected = []
      expected[i % 2] ??= Array.from(data)
      assert.deepEqual(Array.from(data), expected[i % 2])
      console.log(
        JSON.stringify({
          rows,
          i,
          packed,
          count,
          sent,
          received,
          queue,
          transport,
          execution,
          elapsed,
          checksum
        })
      )
    }
    await request(
      send([rpc({ method: 'textDocument/didClose', params: { textDocument: { uri } } })])
    )
  }
} finally {
  await request({ type: 'disposeSession', sessionId })
}
