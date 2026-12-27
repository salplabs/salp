/**
 * Opt-in AoS vs SoA comparative microbench for semantic-token decode + buildDecorations.
 *
 * Usage (from repository root):
 *   mkdir -p target/perf/editor-semantic
 *   BENCH_OUTPUT="$PWD/target/perf/editor-semantic/soa-paired.jsonl" \
 *   BENCH_PAIRS=1 BENCH_LINES=10000 \
 *     pnpm -C apps/ide exec vitest run --config scripts/editor-performance.vitest.ts \
 *     scripts/semantic-tokens-soa.bench.test.ts
 */
import { appendFileSync } from 'node:fs'
import { performance } from 'node:perf_hooks'
import { EditorState } from '@codemirror/state'
import { defaultHighlightStyle, syntaxHighlighting } from '@codemirror/language'
import { Decoration, type DecorationSet } from '@codemirror/view'
import { highlightingFor } from '@codemirror/language'
import { tags } from '@lezer/highlight'
import { RangeSetBuilder } from '@codemirror/state'
import { expect, it } from 'vitest'
import {
  buildDecorations,
  decodeAbsoluteSemanticTokens,
  type AbsoluteSemanticToken,
  type AbsoluteSemanticTokens,
  type SemanticLegend
} from '../app/workbench/lsp/lspSemanticHighlighting'

const TOKEN_STARTS = [0, 7, 11, 18, 22, 29, 33] as const
const DEFAULT_LEGEND: SemanticLegend = {
  tokenTypes: [
    'keyword',
    'namespace',
    'property',
    'function',
    'variable',
    'number',
    'string',
    'operator',
    'comment'
  ],
  tokenModifiers: ['declaration']
}

/** Packed LSP data for `lineCount` lines × 7 tokens (delta-encoded). */
function packedFixture(lineCount: number): number[] {
  const data: number[] = []
  for (let line = 0; line < lineCount; line++) {
    for (let index = 0; index < TOKEN_STARTS.length; index++) {
      const start = TOKEN_STARTS[index]!
      data.push(
        index === 0 ? (line === 0 ? 0 : 1) : 0,
        index === 0 ? start : start - TOKEN_STARTS[index - 1]!,
        1,
        0,
        0
      )
    }
  }
  return data
}

/** Baseline AoS path kept local so the bench does not depend on a checked-out file. */
function decodeTokenDataAoS(data: number[]) {
  const tokens: {
    deltaLine: number
    deltaStart: number
    length: number
    tokenType: number
    tokenModifiersBitset: number
  }[] = []
  for (let index = 0; index + 4 < data.length; index += 5) {
    tokens.push({
      deltaLine: data[index]!,
      deltaStart: data[index + 1]!,
      length: data[index + 2]!,
      tokenType: data[index + 3]!,
      tokenModifiersBitset: data[index + 4]!
    })
  }
  return tokens
}

function absoluteSemanticTokensAoS(data: number[]): AbsoluteSemanticToken[] {
  let line = 0
  let character = 0
  const tokens: AbsoluteSemanticToken[] = []
  for (const token of decodeTokenDataAoS(data)) {
    line += token.deltaLine
    character = token.deltaLine > 0 ? token.deltaStart : character + token.deltaStart
    tokens.push({
      line,
      start: character,
      length: token.length,
      tokenType: token.tokenType,
      modifiers: token.tokenModifiersBitset
    })
  }
  return tokens
}

function tagsForTokenType(type: string) {
  switch (type) {
    case 'keyword':
      return [tags.keyword]
    case 'namespace':
      return [tags.namespace]
    case 'property':
      return [tags.propertyName]
    case 'function':
    case 'method':
      return [tags.function(tags.variableName)]
    case 'variable':
    case 'parameter':
      return [tags.variableName]
    case 'number':
      return [tags.number]
    case 'string':
      return [tags.string]
    case 'operator':
      return [tags.operator]
    case 'comment':
      return [tags.comment]
    case 'type':
    case 'class':
    case 'interface':
      return [tags.typeName]
    case 'enumMember':
      return [tags.constant(tags.variableName)]
    default:
      return null
  }
}

/** Former production AoS buildDecorations (pre-SoA), for paired timing. */
function buildDecorationsAoS(
  tokens: readonly AbsoluteSemanticToken[],
  doc: EditorState['doc'],
  state: EditorState,
  legend: SemanticLegend = DEFAULT_LEGEND
): DecorationSet {
  const builder = new RangeSetBuilder<Decoration>()
  const marks: { from: number; to: number; decoration: Decoration }[] = []
  const declarationIndex = legend.tokenModifiers.indexOf('declaration')
  const declarationMask = declarationIndex < 0 ? 0 : 1 << declarationIndex
  const styles = legend.tokenTypes.map(type => {
    const tokenTags = tagsForTokenType(type)
    if (!tokenTags) return null
    const normal = highlightingFor(state, tokenTags)
    const declaration = declarationMask
      ? highlightingFor(
          state,
          tokenTags.map(tag => tags.standard(tag))
        )
      : normal
    const normalMark = normal ? Decoration.mark({ class: normal }) : null
    const declarationMark = declaration ? Decoration.mark({ class: declaration }) : null
    return { normal: normalMark, declaration: declarationMark }
  })

  for (const token of tokens) {
    const style = styles[token.tokenType]
    const decoration = token.modifiers & declarationMask ? style?.declaration : style?.normal
    if (!decoration) continue
    if (!Number.isInteger(token.line) || token.line < 0 || token.line >= doc.lines) continue
    const line = doc.line(token.line + 1)
    const from = line.from + token.start
    const to = from + token.length
    if (to <= from || token.start < 0 || to > line.to) continue
    marks.push({ from, to, decoration })
  }
  marks.sort((left, right) => left.from - right.from || left.to - right.to)
  for (const mark of marks) builder.add(mark.from, mark.to, mark.decoration)
  return builder.finish()
}

function countMarks(decorations: DecorationSet, doc: EditorState['doc']): number {
  let count = 0
  decorations.between(0, doc.length, () => {
    count++
  })
  return count
}

function measure(
  label: 'aos' | 'soa',
  run: () => { tokens: number; decorations: DecorationSet },
  doc: EditorState['doc']
) {
  const start = performance.now()
  const result = run()
  const elapsed = performance.now() - start
  return {
    variant: label,
    tokens: result.tokens,
    marks: countMarks(result.decorations, doc),
    totalMs: elapsed,
    p50Ms: elapsed
  }
}

it('compares AoS vs SoA decode and buildDecorations on a large packed fixture', () => {
  const output = process.env.BENCH_OUTPUT
  if (!output) throw new Error('Set BENCH_OUTPUT (see scripts/semantic-tokens-soa.bench.test.ts)')
  const lineCount = Number(process.env.BENCH_LINES ?? 10_000)
  const data = packedFixture(lineCount)
  const state = EditorState.create({
    doc: Array.from({ length: lineCount }, () => 'return 1 + return 2 + return 3 + return 4').join(
      '\n'
    ),
    extensions: syntaxHighlighting(defaultHighlightStyle, { fallback: true })
  })

  // Correctness before timing: both paths must agree on mark count.
  const aosTokens = absoluteSemanticTokensAoS(data)
  const soaTokens: AbsoluteSemanticTokens = decodeAbsoluteSemanticTokens(data)
  expect(soaTokens.length).toBe(aosTokens.length)
  expect(soaTokens.length).toBe(lineCount * TOKEN_STARTS.length)
  const aosDecorations = buildDecorationsAoS(aosTokens, state.doc, state)
  const soaDecorations = buildDecorations(soaTokens, state.doc, state)
  expect(countMarks(soaDecorations, state.doc)).toBe(countMarks(aosDecorations, state.doc))

  // Unrecorded warmup.
  measure(
    'aos',
    () => {
      const tokens = absoluteSemanticTokensAoS(data)
      return { tokens: tokens.length, decorations: buildDecorationsAoS(tokens, state.doc, state) }
    },
    state.doc
  )
  measure(
    'soa',
    () => {
      const tokens = decodeAbsoluteSemanticTokens(data)
      return { tokens: tokens.length, decorations: buildDecorations(tokens, state.doc, state) }
    },
    state.doc
  )

  const pairs = Number(process.env.BENCH_PAIRS ?? 5)
  for (let pair = 0; pair < pairs; pair++) {
    const ordered =
      pair % 2
        ? ([
            ['soa', 'soa'],
            ['aos', 'aos']
          ] as const)
        : ([
            ['aos', 'aos'],
            ['soa', 'soa']
          ] as const)
    for (const [variant] of ordered) {
      const result =
        variant === 'aos'
          ? measure(
              'aos',
              () => {
                const tokens = absoluteSemanticTokensAoS(data)
                return {
                  tokens: tokens.length,
                  decorations: buildDecorationsAoS(tokens, state.doc, state)
                }
              },
              state.doc
            )
          : measure(
              'soa',
              () => {
                const tokens = decodeAbsoluteSemanticTokens(data)
                return {
                  tokens: tokens.length,
                  decorations: buildDecorations(tokens, state.doc, state)
                }
              },
              state.doc
            )
      appendFileSync(
        output,
        JSON.stringify({
          pair,
          lineCount,
          tokensPerLine: TOKEN_STARTS.length,
          ...result
        }) + '\n'
      )
    }
  }
})
