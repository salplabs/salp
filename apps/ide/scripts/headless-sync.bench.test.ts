import { appendFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { performance } from 'node:perf_hooks'
import { Text } from '@codemirror/state'
import { expect, it, vi } from 'vitest'
import * as workspaceModule from '../app/workbench/lsp/ideLspWorkspace'
import * as documentModule from '../app/workbench/lsp/headlessLspDocument'

type Implementation = { workspace: typeof workspaceModule; document: typeof documentModule }
type Mode = 'unchanged' | 'edit' | 'resource-echo'
const originalFactory = Text.of.bind(Text)

async function session(
  implementation: Implementation,
  sources: string[],
  mode: Mode,
  iterations: number,
  verify: boolean
) {
  let receive: ((message: string) => void) | undefined
  const messages: unknown[] = []
  const counters = { opened: 0, changed: 0, closed: 0, wireCharacters: 0 }
  const { client, workspace } = implementation.workspace.createIdeLspClient({
    rootUri: 'file:///pack',
    toProjectPath: uri => uri,
    toFileUri: path => path,
    transport: {
      subscribe(handler) {
        receive = handler
      },
      unsubscribe() {
        receive = undefined
      },
      send(message) {
        const prefix = message.slice(0, 160)
        if (prefix.includes('"method":"initialize"')) {
          const request = JSON.parse(message)
          queueMicrotask(() =>
            receive?.(
              JSON.stringify({
                jsonrpc: '2.0',
                id: request.id,
                result: { capabilities: { textDocumentSync: 2 } }
              })
            )
          )
          return
        }
        if (prefix.includes('"method":"textDocument/didOpen"')) counters.opened++
        else if (prefix.includes('"method":"textDocument/didChange"')) counters.changed++
        else if (prefix.includes('"method":"textDocument/didClose"')) counters.closed++
        counters.wireCharacters += message.length
        if (verify) messages.push(JSON.parse(message))
      }
    }
  })
  await client.initializing
  const uri = 'file:///pack/entity.json'
  let state = implementation.document.syncHeadlessLspDocument(
    { workspace: null, uri: null },
    workspace,
    uri,
    'entity.json',
    sources[0]!
  )
  await Promise.resolve()
  let constructions = 0
  const factory = verify
    ? vi.spyOn(Text, 'of').mockImplementation(function (lines) {
        constructions++
        return originalFactory(lines)
      })
    : null
  const samples: number[] = []
  let latest = sources[0]!
  try {
    for (let index = 0; index < iterations; index++) {
      latest = mode === 'unchanged' ? sources[0]! : sources[(index + 1) % sources.length]!
      const start = performance.now()
      if (mode === 'resource-echo') workspace.updateDetachedFile(uri, latest)
      state = implementation.document.syncHeadlessLspDocument(
        state,
        workspace,
        uri,
        'entity.json',
        latest
      )
      // LSPClient serializes queued notifications in a promise continuation.
      await Promise.resolve()
      samples.push(performance.now() - start)
    }
    factory?.mockRestore()
    const final = workspace.getFile(uri)!
    const text = final.doc.toString(),
      version = final.version
    state = implementation.document.closeHeadlessLspDocument(state)
    await Promise.resolve()
    const output = { text, version, messages, ...counters, constructions }
    if (verify) {
      expect(output.text).toBe(latest)
      expect(output.changed).toBe(mode === 'unchanged' ? 0 : iterations)
      expect(output.opened).toBe(1)
      expect(output.closed).toBe(1)
    }
    return { samples, output }
  } finally {
    factory?.mockRestore()
    implementation.document.closeHeadlessLspDocument(state)
    client.disconnect()
  }
}

it('measures production headless document synchronization and JSON-RPC serialization', async () => {
  const directory = process.env.HEADLESS_BASELINE,
    output = process.env.BENCH_OUTPUT
  if (!directory || !output) throw new Error('Set HEADLESS_BASELINE and BENCH_OUTPUT')
  const baseline: Implementation = {
    workspace: await import(/* @vite-ignore */ `${directory}/ideLspWorkspace.ts`),
    document: await import(/* @vite-ignore */ `${directory}/headlessLspDocument.ts`)
  }
  const candidate: Implementation = { workspace: workspaceModule, document: documentModule }
  const row = '  "pack:asset_😀_0123456789abcdef",\n'
  for (const bytes of [1_000, 100_000, 1_000_000, 5_000_000]) {
    const source = `{\n"counter":0,\n"padding":[\n${row.repeat(Math.floor(bytes / row.length))}"tail"]\n}`
    const sources = [
      source,
      source.replace('"counter":0', '"counter":1'),
      source.replace('"counter":0', '"counter":2')
    ]
    for (const mode of ['unchanged', 'edit', 'resource-echo'] as const) {
      const before = await session(baseline, sources, mode, 3, true)
      const after = await session(candidate, sources, mode, 3, true)
      expect(after.output).toEqual({ ...before.output, constructions: after.output.constructions })
      appendFileSync(
        output,
        JSON.stringify({
          kind: 'parity',
          codeUnits: source.length,
          utf8Bytes: Buffer.byteLength(source),
          mode,
          baselineConstructions: before.output.constructions,
          candidateConstructions: after.output.constructions,
          opened: after.output.opened,
          changed: after.output.changed,
          version: after.output.version,
          outputDigest: createHash('sha256')
            .update(JSON.stringify({ ...after.output, constructions: undefined }))
            .digest('hex')
        }) + '\n'
      )
      const iterations = bytes < 100_000 ? 100 : 20
      await session(baseline, sources, mode, iterations, false)
      await session(candidate, sources, mode, iterations, false)
      for (let pair = 0; pair < 7; pair++) {
        const variants =
          pair % 2
            ? ([
                ['candidate', candidate],
                ['baseline', baseline]
              ] as const)
            : ([
                ['baseline', baseline],
                ['candidate', candidate]
              ] as const)
        for (const [variant, implementation] of variants) {
          const run = await session(implementation, sources, mode, iterations, false)
          const sorted = run.samples.slice().sort((a, b) => a - b)
          appendFileSync(
            output,
            JSON.stringify({
              kind: 'timing',
              codeUnits: source.length,
              utf8Bytes: Buffer.byteLength(source),
              mode,
              pair,
              variant,
              iterations,
              totalMs: run.samples.reduce((a, b) => a + b, 0),
              p50Ms: sorted[Math.floor(sorted.length * 0.5)],
              p95Ms: sorted[Math.floor(sorted.length * 0.95)],
              opened: run.output.opened,
              changed: run.output.changed,
              version: run.output.version,
              wireCharacters: run.output.wireCharacters,
              samples: run.samples
            }) + '\n'
          )
        }
      }
    }
  }
})
