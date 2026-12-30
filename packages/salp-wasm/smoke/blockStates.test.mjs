import assert from 'node:assert/strict'
import { setTimeout as sleep } from 'node:timers/promises'
import { test } from 'vite-plus/test'
import { loadBuild } from './support/bedrockData.mjs'
import { decodeFrame, encodeFrame, lspMessage, lspValue } from './support/frames.mjs'
import { memoryProject } from './support/memoryProject.mjs'

test('the workspace bundle uses the preceding block and live project overrides', async () => {
  const engine = await loadBuild()
  const path = 'block-states'
  const { root, file } = memoryProject(path)
  const config = await file('config.json', true)
  config.bytes = new TextEncoder().encode(
    JSON.stringify({ name: path, targetVersion: '1.26.60', packs: { behaviorPack: 'BP' } })
  )
  const language = async request =>
    decodeFrame(await engine.dispatch(encodeFrame({ domain: 'language', request }))).response
  engine.registerProjectRoot(path, root)
  const { sessionId, rootUri } = await language({ type: 'openSession', path, rootUri: null })
  try {
    await language({ type: 'awaitWorkspaceSeed', sessionId })
    const send = async (method, params, id) => {
      const result = await language({
        type: 'sendMessages',
        sessionId,
        messages: [lspMessage({ jsonrpc: '2.0', method, params, id })]
      })
      return result.messages.map(lspValue)
    }
    await send('initialize', { rootUri, capabilities: {} }, 1)
    const uri = rootUri + '/BP/functions/states.mcfunction'
    const text = [
      'setblock ~ ~ ~ oak_log[',
      'setblock ~ ~ ~ minecraft:acacia_button [',
      'setblock ~ ~ ~ acacia_button["button_pressed_bit"=',
      'setblock ~ ~ ~ air[',
      'setblock ~ ~ ~ "oak_log" ["demo:on"='
    ]
    await send('textDocument/didOpen', {
      textDocument: { uri, languageId: 'mcfunction', version: 1, text: text.join('\n') }
    })
    async function labels(line) {
      const id = line + 2
      const replies = await send(
        'textDocument/completion',
        {
          textDocument: { uri },
          position: { line, character: text[line].length }
        },
        id
      )
      const result = replies.find(reply => reply.id === id)?.result
      assert.ok(result, JSON.stringify(replies))
      return (result.items ?? result).map(item => item.label)
    }
    assert.deepEqual(await labels(0), ['pillar_axis'])
    assert.deepEqual((await labels(1)).sort(), ['button_pressed_bit', 'facing_direction'])
    assert.deepEqual((await labels(2)).sort(), ['false', 'true'])
    assert.deepEqual(await labels(3), [])
    // Cross-file edits enter the project index on the diagnostic tick.
    async function commitEdits() {
      for (let attempt = 0; attempt < 100; attempt++) {
        const batch = await language({ type: 'pollDiagnostics', sessionId, force: true })
        if (!batch.pending) return
        await sleep(20)
      }
      assert.fail('Project edits did not settle')
    }
    const block = rootUri + '/BP/blocks/override.json'
    const override = values =>
      JSON.stringify({
        'minecraft:block': {
          description: { identifier: 'minecraft:oak_log', states: { 'demo:on': values } }
        }
      })
    await send('textDocument/didOpen', {
      textDocument: {
        uri: block,
        languageId: 'json',
        version: 1,
        text: override([true, false])
      }
    })
    await commitEdits()
    assert.deepEqual(await labels(0), ['demo:on'])
    assert.deepEqual((await labels(4)).sort(), ['false', 'true'])
    await send('textDocument/didChange', {
      textDocument: { uri: block, version: 2 },
      contentChanges: [{ text: override([false]) }]
    })
    await commitEdits()
    assert.deepEqual(await labels(4), ['false'])
    await send('textDocument/didClose', { textDocument: { uri: block } })
    await commitEdits()
    assert.deepEqual(await labels(0), ['pillar_axis'])
  } finally {
    await language({ type: 'disposeSession', sessionId })
    engine.unregisterProjectRoot(path)
  }
})
