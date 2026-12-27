import { appendFileSync } from 'node:fs'
import { performance } from 'node:perf_hooks'
import { EditorState } from '@codemirror/state'
import { defaultHighlightStyle, syntaxHighlighting } from '@codemirror/language'
import { expect, it } from 'vitest'
import * as current from '../app/workbench/lsp/lspSemanticHighlighting'
import type {
  AbsoluteSemanticToken,
  AbsoluteSemanticTokens,
  LspRange
} from '../app/workbench/lsp/lspSemanticHighlighting'

type TokenCache = AbsoluteSemanticToken[] | AbsoluteSemanticTokens
type Cache = {
  tokens: TokenCache
  covers(range: LspRange): boolean
  merge(tokens: TokenCache, range: LspRange): void
}
type Implementation = typeof current & {
  SemanticTokenRangeCache?: new () => Cache
  emptyAbsoluteSemanticTokens?: () => AbsoluteSemanticTokens
  absoluteSemanticTokensFrom?: (tokens: readonly AbsoluteSemanticToken[]) => AbsoluteSemanticTokens
}

function isSoA(tokens: TokenCache): tokens is AbsoluteSemanticTokens {
  return !Array.isArray(tokens) && 'lines' in tokens
}

function tokenCount(tokens: TokenCache): number {
  return tokens.length
}

function toImplementationTokens(
  implementation: Implementation,
  tokens: AbsoluteSemanticToken[]
): TokenCache {
  if (implementation.absoluteSemanticTokensFrom) {
    return implementation.absoluteSemanticTokensFrom(tokens)
  }
  return tokens
}

function emptyCache(implementation: Implementation): TokenCache {
  return implementation.emptyAbsoluteSemanticTokens
    ? implementation.emptyAbsoluteSemanticTokens()
    : []
}

function run(implementation: Implementation) {
  const state = EditorState.create({
    doc: Array.from({ length: 100_000 }, () => 'return 1 + return 2 + return 3 + return 4').join(
      '\n'
    ),
    extensions: syntaxHighlighting(defaultHighlightStyle, { fallback: true })
  })
  let cache: TokenCache = emptyCache(implementation)
  let covered: LspRange | null = null
  const bounded = implementation.SemanticTokenRangeCache
    ? new implementation.SemanticTokenRangeCache()
    : null
  let requests = 0,
    peakTokens = 0,
    checksum = 0
  const times: number[] = []
  const empty = emptyCache(implementation)
  let decorations = implementation.buildDecorations(
    empty as AbsoluteSemanticTokens,
    state.doc,
    state
  )
  // Explore far-apart regions, with small forward/back scrolls around each stop.
  const stops = Array.from({ length: 100 }, (_, index) => 100 + index * 990)
  const views = [...stops, ...stops.slice().reverse()].flatMap(line => [line, line + 65, line])
  for (const line of views) {
    const visible = { start: { line, character: 0 }, end: { line: line + 29, character: 40 } }
    const range = {
      start: { line: line - 40, character: 0 },
      end: { line: line + 69, character: 40 }
    }
    const start = performance.now()
    const hit = bounded
      ? bounded.covers(visible)
      : covered != null &&
        covered.start.line <= visible.start.line &&
        covered.end.line >= visible.end.line
    if (!hit) {
      requests++
      const fetchedAoS: AbsoluteSemanticToken[] = []
      for (let tokenLine = range.start.line; tokenLine <= range.end.line; tokenLine++) {
        for (const tokenStart of [0, 7, 11, 18, 22, 29, 33]) {
          fetchedAoS.push({
            line: tokenLine,
            start: tokenStart,
            length: 1,
            tokenType: 0,
            modifiers: 0
          })
        }
      }
      const fetched = toImplementationTokens(implementation, fetchedAoS)
      if (bounded) {
        bounded.merge(fetched, range)
        cache = bounded.tokens
      } else {
        cache = implementation.mergeRangeIntoCache(
          cache as AbsoluteSemanticTokens,
          fetched as AbsoluteSemanticTokens,
          range
        )
        covered = range
      }
      decorations = implementation.buildDecorations(
        cache as AbsoluteSemanticTokens,
        state.doc,
        state
      )
      peakTokens = Math.max(peakTokens, tokenCount(cache))
    }
    times.push(performance.now() - start)
    let visibleTokens = 0
    decorations.between(
      state.doc.line(line + 1).from,
      state.doc.line(line + 30).to,
      () => visibleTokens++
    )
    expect(visibleTokens).toBe(30 * 7)
    checksum += visibleTokens
  }
  const sorted = times.slice().sort((a, b) => a - b)
  return {
    totalMs: times.reduce((a, b) => a + b, 0),
    p50Ms: sorted[Math.floor(sorted.length * 0.5)],
    p95Ms: sorted[Math.floor(sorted.length * 0.95)],
    requests,
    peakTokens,
    checksum,
    samples: times,
    layout: isSoA(cache) ? 'soa' : 'aos'
  }
}

it('measures production range merge and decoration work while exploring a 100k-line document', async () => {
  const baselinePath = process.env.SEMANTIC_BASELINE
  const output = process.env.BENCH_OUTPUT
  if (!baselinePath || !output)
    throw new Error('Set SEMANTIC_BASELINE and BENCH_OUTPUT (see performance notes)')
  const baseline = (await import(/* @vite-ignore */ baselinePath)) as Implementation
  // Alternate order after one unrecorded warmup per implementation.
  run(baseline)
  run(current)
  for (let pair = 0; pair < Number(process.env.BENCH_PAIRS ?? 5); pair++) {
    const ordered =
      pair % 2
        ? ([
            ['candidate', current],
            ['baseline', baseline]
          ] as const)
        : ([
            ['baseline', baseline],
            ['candidate', current]
          ] as const)
    for (const [variant, implementation] of ordered) {
      const result = run(implementation)
      appendFileSync(output, JSON.stringify({ pair, variant, ...result }) + '\n')
    }
  }
})
