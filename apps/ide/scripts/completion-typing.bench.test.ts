// @vitest-environment jsdom
import { appendFileSync } from 'node:fs'
import { performance } from 'node:perf_hooks'
import { EditorState, Transaction } from '@codemirror/state'
import { EditorView } from '@codemirror/view'
import { history, isolateHistory, undo } from '@codemirror/commands'
import { acceptCompletion, currentCompletions, startCompletion } from '@codemirror/autocomplete'
import { expect, it, vi } from 'vitest'
import * as current from '../../../packages/codemirror-lsp-client/src/index'

type Implementation = typeof current
Object.defineProperty(Range.prototype, 'getClientRects', { configurable: true, value: () => [] })

async function session(implementation: Implementation, json: boolean, count: number) {
  const initial = json ? '{""}\n' : '\n'
  const at = json ? 2 : 0
  const items = Array.from({ length: count }, (_, index) => {
    const suffix = `animation_component_${String(index).padStart(5, '0')}`
    const label = json ? `minecraft:${suffix}` : suffix
    return {
      label,
      insertTextFormat: index % 2 ? 1 : 2,
      textEdit: {
        range: {
          start: { line: 0, character: json ? 1 : 0 },
          end: { line: 0, character: json ? 3 : 0 }
        },
        newText: json ? `"${label}": \${1:value}` : `${label}(\${1:value})`
      },
      additionalTextEdits:
        index % 2
          ? [
              {
                range: { start: { line: 1, character: 0 }, end: { line: 1, character: 0 } },
                newText: '// import'
              }
            ]
          : []
    }
  })
  const request = vi.fn().mockResolvedValue({ items, isIncomplete: false })
  const plugin = {
    uri: json ? 'file:///pack/test.json' : 'file:///pack/test.ts',
    languageID: json ? 'json' : 'typescript',
    client: {
      hasCapability: () => true,
      sync() {},
      request,
      cancelRequest() {},
      serverCapabilities: { completionProvider: {} }
    },
    toPosition: (position: number) => ({ line: 0, character: position }),
    reportError() {}
  } as unknown as current.LSPPlugin
  const spy = vi.spyOn(implementation.LSPPlugin, 'get').mockReturnValue(plugin)
  const parent = document.createElement('div')
  document.body.append(parent)
  const view = new EditorView({
    parent,
    state: EditorState.create({
      doc: initial,
      selection: { anchor: at },
      extensions: [history(), implementation.createSalpLspCompletion(() => json)]
    })
  })
  const samples: number[] = []
  let checksum = 0
  const optionIdentities = new Set<object>()
  const applyIdentities = new Set<unknown>()
  try {
    startCompletion(view)
    await vi.waitFor(() => expect(currentCompletions(view.state)).toHaveLength(count))
    const prefix = 'animation_comp'
    const operations = [...prefix].map(insert => ({ insert, remove: 0 }))
    operations.push(...Array.from({ length: 7 }, () => ({ insert: '', remove: 1 })))
    operations.push(...[...prefix.slice(-7)].map(insert => ({ insert, remove: 0 })))
    for (const operation of operations) {
      const cursor = view.state.selection.main.head
      const start = performance.now()
      view.dispatch({
        changes: { from: cursor - operation.remove, to: cursor, insert: operation.insert },
        selection: { anchor: cursor - operation.remove + operation.insert.length },
        annotations: Transaction.userEvent.of(operation.remove ? 'delete.backward' : 'input.type')
      })
      samples.push(performance.now() - start)
      const options = currentCompletions(view.state)
      expect(options).toHaveLength(count)
      expect(options[0]?.displayLabel).toBe(items[0]!.label)
      for (const option of options) {
        optionIdentities.add(option)
        applyIdentities.add(option.apply)
      }
      checksum += options.length
    }
    expect(request).toHaveBeenCalledTimes(1)
    const beforeAcceptance = view.state.doc.toString()
    view.dispatch({ annotations: isolateHistory.of('after') })
    expect(acceptCompletion(view)).toBe(true)
    expect(view.state.doc.toString()).toContain(
      `${json ? '"minecraft:' : ''}animation_component_00000${json ? '": value' : '(value)'}`
    )
    expect(undo(view)).toBe(true)
    expect(view.state.doc.toString()).toBe(beforeAcceptance)
    return {
      samples,
      checksum,
      requests: request.mock.calls.length,
      optionObjects: optionIdentities.size,
      applyHandlers: applyIdentities.size
    }
  } finally {
    view.destroy()
    parent.remove()
    spy.mockRestore()
  }
}

it('measures real CodeMirror typing, deletion, and retyping with complete LSP lists', async () => {
  const baselinePath = process.env.COMPLETION_BASELINE,
    output = process.env.BENCH_OUTPUT
  if (!baselinePath || !output)
    throw new Error('Set COMPLETION_BASELINE and BENCH_OUTPUT (see performance notes)')
  const baseline = (await import(/* @vite-ignore */ baselinePath)) as Implementation
  for (const [fixture, json, count] of [
    ['json512', true, 512],
    ['typescript4096', false, 4096]
  ] as const) {
    await session(baseline, json, count)
    await session(current, json, count)
    for (let pair = 0; pair < 7; pair++) {
      const variants =
        pair % 2
          ? ([
              ['candidate', current],
              ['baseline', baseline]
            ] as const)
          : ([
              ['baseline', baseline],
              ['candidate', current]
            ] as const)
      const runs = {
        baseline: {
          samples: [] as number[],
          checksum: 0,
          requests: 0,
          optionObjects: 0,
          applyHandlers: 0
        },
        candidate: {
          samples: [] as number[],
          checksum: 0,
          requests: 0,
          optionObjects: 0,
          applyHandlers: 0
        }
      }
      // Interleave individual sessions to reduce sensitivity to changing host load.
      for (let repeat = 0; repeat < 5; repeat++) {
        for (const [variant, implementation] of variants) {
          const result = await session(implementation, json, count)
          const run = runs[variant]
          run.samples.push(...result.samples)
          run.checksum += result.checksum
          run.requests += result.requests
          run.optionObjects += result.optionObjects
          run.applyHandlers += result.applyHandlers
        }
      }
      for (const [variant] of variants) {
        const run = runs[variant]
        const sorted = run.samples.slice().sort((a, b) => a - b)
        appendFileSync(
          output,
          JSON.stringify({
            fixture,
            pair,
            variant,
            totalMs: run.samples.reduce((a, b) => a + b, 0),
            p50Ms: sorted[Math.floor(sorted.length * 0.5)],
            p95Ms: sorted[Math.floor(sorted.length * 0.95)],
            ...run
          }) + '\n'
        )
      }
    }
  }
}, 120_000)
