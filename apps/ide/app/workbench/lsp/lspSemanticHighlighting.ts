import { highlightingFor } from '@codemirror/language'
import { isTransientLspError, LSPPlugin } from '@salpland/codemirror-lsp'
import { createGenerationGate, type GenerationGate } from '@salpland/task-queue'
import { RangeSetBuilder, StateEffect, StateField, type Extension } from '@codemirror/state'
import { tags, type Tag } from '@lezer/highlight'
import {
  Decoration,
  type DecorationSet,
  EditorView,
  ViewPlugin,
  type ViewUpdate
} from '@codemirror/view'

const DEFAULT_TOKEN_TYPES = [
  'keyword',
  'namespace',
  'property',
  'function',
  'variable',
  'number',
  'string',
  'operator',
  'comment'
] as const

export type SemanticLegend = {
  tokenTypes: readonly string[]
  tokenModifiers: readonly string[]
}

const DEFAULT_LEGEND: SemanticLegend = {
  tokenTypes: DEFAULT_TOKEN_TYPES,
  tokenModifiers: ['declaration']
}

type TagPair = { readonly normal: readonly Tag[]; readonly declaration: readonly Tag[] }

function tagPair(tag: Tag): TagPair {
  return { normal: [tag], declaration: [tags.standard(tag)] }
}

// A Map, not an object literal: server-defined token type names such as
// `constructor` must not resolve to Object.prototype members.
const TOKEN_TAG_PAIRS: ReadonlyMap<string, TagPair> = new Map([
  ['keyword', tagPair(tags.keyword)],
  ['namespace', tagPair(tags.namespace)],
  ['property', tagPair(tags.propertyName)],
  ['function', tagPair(tags.function(tags.variableName))],
  ['method', tagPair(tags.function(tags.variableName))],
  ['variable', tagPair(tags.variableName)],
  ['parameter', tagPair(tags.variableName)],
  ['number', tagPair(tags.number)],
  ['string', tagPair(tags.string)],
  ['operator', tagPair(tags.operator)],
  ['comment', tagPair(tags.comment)],
  ['type', tagPair(tags.typeName)],
  ['class', tagPair(tags.typeName)],
  ['interface', tagPair(tags.typeName)],
  ['enumMember', tagPair(tags.constant(tags.variableName))]
])

const VIEWPORT_PADDING_LINES = 40
const DOC_CHANGE_DEBOUNCE_MS = 450
const OPEN_IDLE_DEBOUNCE_MS = 650
const SCROLL_DEBOUNCE_MS = 100

export type LspPosition = { line: number; character: number }
export type LspRange = { start: LspPosition; end: LspPosition }

export type AbsoluteSemanticToken = {
  line: number
  start: number
  length: number
  tokenType: number
  modifiers: number
}

/** Column-oriented absolute semantic tokens (SoA). */
export type AbsoluteSemanticTokens = {
  lines: Uint32Array
  starts: Uint32Array
  lengths: Uint32Array
  types: Uint16Array
  modifiers: Uint32Array
  length: number
}

const setSemanticDecorations = StateEffect.define<DecorationSet>()
/** Notify the semantic-token plugin that generated highlight classes changed. */
export const salpSemanticThemeChanged = StateEffect.define<undefined>()

const semanticDecorations = StateField.define<DecorationSet>({
  create() {
    return Decoration.none
  },
  update(value, tr) {
    for (const effect of tr.effects) {
      if (effect.is(setSemanticDecorations)) {
        return effect.value
      }
    }
    return value.map(tr.changes)
  },
  provide: field => EditorView.decorations.from(field)
})

/** Empty SoA token buffer. */
export function emptyAbsoluteSemanticTokens(): AbsoluteSemanticTokens {
  return {
    lines: new Uint32Array(0),
    starts: new Uint32Array(0),
    lengths: new Uint32Array(0),
    types: new Uint16Array(0),
    modifiers: new Uint32Array(0),
    length: 0
  }
}

/** Build SoA columns from absolute token objects (tests and fixtures). */
export function absoluteSemanticTokensFrom(
  tokens: readonly AbsoluteSemanticToken[]
): AbsoluteSemanticTokens {
  const n = tokens.length
  const lines = new Uint32Array(n)
  const starts = new Uint32Array(n)
  const lengths = new Uint32Array(n)
  const types = new Uint16Array(n)
  const modifiers = new Uint32Array(n)
  for (let index = 0; index < n; index++) {
    const token = tokens[index]!
    lines[index] = token.line
    starts[index] = token.start
    lengths[index] = token.length
    types[index] = token.tokenType
    modifiers[index] = token.modifiers
  }
  return { lines, starts, lengths, types, modifiers, length: n }
}

/** Materialize absolute token objects from SoA columns. */
export function materializeAbsoluteSemanticTokens(
  tokens: AbsoluteSemanticTokens
): AbsoluteSemanticToken[] {
  const result: AbsoluteSemanticToken[] = Array.from({ length: tokens.length })
  for (let index = 0; index < tokens.length; index++) {
    result[index] = {
      line: tokens.lines[index]!,
      start: tokens.starts[index]!,
      length: tokens.lengths[index]!,
      tokenType: tokens.types[index]!,
      modifiers: tokens.modifiers[index]!
    }
  }
  return result
}

function allocateAbsoluteSemanticTokens(capacity: number): AbsoluteSemanticTokens {
  return {
    lines: new Uint32Array(capacity),
    starts: new Uint32Array(capacity),
    lengths: new Uint32Array(capacity),
    types: new Uint16Array(capacity),
    modifiers: new Uint32Array(capacity),
    length: capacity
  }
}

function copyToken(
  source: AbsoluteSemanticTokens,
  sourceIndex: number,
  target: AbsoluteSemanticTokens,
  targetIndex: number
) {
  target.lines[targetIndex] = source.lines[sourceIndex]!
  target.starts[targetIndex] = source.starts[sourceIndex]!
  target.lengths[targetIndex] = source.lengths[sourceIndex]!
  target.types[targetIndex] = source.types[sourceIndex]!
  target.modifiers[targetIndex] = source.modifiers[sourceIndex]!
}

function sortAbsoluteSemanticTokens(tokens: AbsoluteSemanticTokens): AbsoluteSemanticTokens {
  const n = tokens.length
  if (n <= 1) return tokens
  const order = new Uint32Array(n)
  for (let index = 0; index < n; index++) order[index] = index
  const { lines, starts } = tokens
  order.sort((left, right) => lines[left]! - lines[right]! || starts[left]! - starts[right]!)
  const sorted = allocateAbsoluteSemanticTokens(n)
  for (let index = 0; index < n; index++) {
    copyToken(tokens, order[index]!, sorted, index)
  }
  return sorted
}

function filterTokensByLineRange(
  tokens: AbsoluteSemanticTokens,
  fromLine: number,
  toLine: number
): AbsoluteSemanticTokens {
  let count = 0
  for (let index = 0; index < tokens.length; index++) {
    const line = tokens.lines[index]!
    if (line >= fromLine && line <= toLine) count++
  }
  if (count === tokens.length) return tokens
  if (count === 0) return emptyAbsoluteSemanticTokens()
  const filtered = allocateAbsoluteSemanticTokens(count)
  let out = 0
  for (let index = 0; index < tokens.length; index++) {
    const line = tokens.lines[index]!
    if (line >= fromLine && line <= toLine) {
      copyToken(tokens, index, filtered, out++)
    }
  }
  return filtered
}

/**
 * Expand packed LSP semantic-token `data` directly into absolute SoA columns.
 * Avoids intermediate delta or absolute object materialization.
 */
export function decodeAbsoluteSemanticTokens(data: number[]): AbsoluteSemanticTokens {
  const capacity = Math.floor(data.length / 5)
  if (capacity === 0) return emptyAbsoluteSemanticTokens()
  const tokens = allocateAbsoluteSemanticTokens(capacity)
  let line = 0
  let character = 0
  let count = 0
  for (let index = 0; index + 4 < data.length; index += 5) {
    const deltaLine = data[index]!
    const deltaStart = data[index + 1]!
    line += deltaLine
    character = deltaLine > 0 ? deltaStart : character + deltaStart
    tokens.lines[count] = line
    tokens.starts[count] = character
    tokens.lengths[count] = data[index + 2]!
    tokens.types[count] = data[index + 3]!
    tokens.modifiers[count] = data[index + 4]!
    count++
  }
  tokens.length = count
  return tokens
}

function lowerBoundLine(lines: Uint32Array, length: number, target: number): number {
  let lo = 0
  let hi = length
  while (lo < hi) {
    const mid = (lo + hi) >>> 1
    if (lines[mid]! < target) lo = mid + 1
    else hi = mid
  }
  return lo
}

function upperBoundLine(lines: Uint32Array, length: number, target: number): number {
  let lo = 0
  let hi = length
  while (lo < hi) {
    const mid = (lo + hi) >>> 1
    if (lines[mid]! <= target) lo = mid + 1
    else hi = mid
  }
  return lo
}

/** Build CodeMirror decorations from absolute semantic tokens (SoA). */
export function buildDecorations(
  tokens: AbsoluteSemanticTokens,
  doc: EditorView['state']['doc'],
  state: EditorView['state'],
  legend: SemanticLegend = DEFAULT_LEGEND
): DecorationSet {
  const n = tokens.length
  const docLines = doc.lines
  if (n === 0 || docLines === 0) return Decoration.none

  const declarationIndex = legend.tokenModifiers.indexOf('declaration')
  const declarationMask = declarationIndex < 0 ? 0 : 1 << declarationIndex
  // Resolve highlight classes lazily per encountered token type so unused
  // legend entries avoid `highlightingFor` work on every scroll.
  const tokenTypes = legend.tokenTypes
  const resolvedNormal: (Decoration | null | undefined)[] = new Array(tokenTypes.length)
  const resolvedDecl: (Decoration | null | undefined)[] = new Array(tokenTypes.length)

  const { lines, starts, lengths, types, modifiers } = tokens
  const builder = new RangeSetBuilder<Decoration>()
  let marks: { from: number; to: number; decoration: Decoration }[] | null = null
  let lastFrom = -1
  let lastTo = -1

  // Sequential line cursor: one O(log N) `doc.line()` jump on init or large
  // jumps, then O(1) amortized `iterLines` stepping for contiguous lines.
  let lineNumber = -1
  let lineFrom = 0
  let lineTo = 0
  let lineIter: ReturnType<typeof doc.iterLines> | null = null
  let iterLine = -1
  let iterFrom = 0

  const seekLine = (targetLine: number) => {
    const delta = targetLine - lineNumber
    if (lineIter && delta > 0 && delta <= 64) {
      while (iterLine < targetLine && !lineIter.done) {
        iterFrom += lineIter.value.length + 1
        iterLine++
        lineIter.next()
      }
      if (iterLine === targetLine && !lineIter.done) {
        lineNumber = targetLine
        lineFrom = iterFrom
        lineTo = iterFrom + lineIter.value.length
        return
      }
    }
    const line = doc.line(targetLine + 1)
    lineNumber = targetLine
    lineFrom = line.from
    lineTo = line.to
    lineIter = doc.iterLines(targetLine + 1)
    lineIter.next()
    iterLine = targetLine
    iterFrom = line.from
  }

  for (let index = 0; index < n; index++) {
    const typeIdx = types[index]!
    const isDecl = (modifiers[index]! & declarationMask) !== 0
    let decoration = isDecl ? resolvedDecl[typeIdx] : resolvedNormal[typeIdx]
    if (decoration === undefined) {
      const typeName = tokenTypes[typeIdx]
      const pair = typeName !== undefined ? TOKEN_TAG_PAIRS.get(typeName) : undefined
      if (!pair) {
        resolvedNormal[typeIdx] = null
        resolvedDecl[typeIdx] = null
        decoration = null
      } else if (isDecl) {
        const cls = highlightingFor(state, pair.declaration)
        decoration = cls ? Decoration.mark({ class: cls }) : null
        resolvedDecl[typeIdx] = decoration
      } else {
        const cls = highlightingFor(state, pair.normal)
        decoration = cls ? Decoration.mark({ class: cls }) : null
        resolvedNormal[typeIdx] = decoration
      }
    }
    if (!decoration) continue
    // Columns are unsigned, so a negative position wraps past any bound.
    const tokenLine = lines[index]!
    if (tokenLine >= docLines) continue
    if (tokenLine !== lineNumber) seekLine(tokenLine)
    const from = lineFrom + starts[index]!
    const to = from + lengths[index]!
    if (to <= from || to > lineTo) continue
    if (marks === null) {
      if (from < lastFrom || (from === lastFrom && to < lastTo)) {
        // Rare unordered input: materialize previously added marks and sort all.
        marks = []
        builder.finish().between(0, doc.length, (mFrom, mTo, value) => {
          marks!.push({ from: mFrom, to: mTo, decoration: value })
        })
        marks.push({ from, to, decoration })
      } else {
        builder.add(from, to, decoration)
        lastFrom = from
        lastTo = to
      }
    } else {
      marks.push({ from, to, decoration })
    }
  }

  if (marks !== null) {
    marks.sort((left, right) => left.from - right.from || left.to - right.to)
    const sortedBuilder = new RangeSetBuilder<Decoration>()
    for (let i = 0; i < marks.length; i++) {
      const mark = marks[i]!
      sortedBuilder.add(mark.from, mark.to, mark.decoration)
    }
    return sortedBuilder.finish()
  }
  return builder.finish()
}

/** Visible document range with line padding for semantic token requests. */
function visibleRangeWithPadding(
  view: EditorView,
  paddingLines = VIEWPORT_PADDING_LINES
): LspRange {
  const ranges = view.visibleRanges
  const doc = view.state.doc
  if (ranges.length === 0 || doc.lines === 0) {
    return {
      start: { line: 0, character: 0 },
      end: { line: 0, character: 0 }
    }
  }
  const fromLine = Math.max(1, doc.lineAt(ranges[0]!.from).number - paddingLines)
  const toLine = Math.min(
    doc.lines,
    doc.lineAt(ranges[ranges.length - 1]!.to).number + paddingLines
  )
  const endLine = doc.line(toLine)
  return {
    start: { line: fromLine - 1, character: 0 },
    end: { line: toLine - 1, character: endLine.length }
  }
}

function lineSpan(range: LspRange): { fromLine: number; toLine: number } {
  return { fromLine: range.start.line, toLine: range.end.line }
}

/** Whether tokens are sorted by line, then start, then length. */
function tokensAreOrdered(tokens: AbsoluteSemanticTokens): boolean {
  const { lines, starts, lengths } = tokens
  for (let index = 1; index < tokens.length; index++) {
    const line = lines[index]!
    const previous = lines[index - 1]!
    if (line !== previous) {
      if (line < previous) return false
      continue
    }
    const start = starts[index]!
    const previousStart = starts[index - 1]!
    if (
      start < previousStart ||
      (start === previousStart && lengths[index]! < lengths[index - 1]!)
    ) {
      return false
    }
  }
  return true
}

/** Merge a fetched range into the cached token set, replacing overlaps. */
export function mergeRangeIntoCache(
  cache: AbsoluteSemanticTokens,
  fetched: AbsoluteSemanticTokens,
  range: LspRange
): AbsoluteSemanticTokens {
  const span = lineSpan(range)
  // Range responses are normally sorted and contained in the requested lines.
  // Copy the three ordered spans directly via binary search instead of scanning linearly.
  if (
    tokensAreOrdered(cache) &&
    tokensAreOrdered(fetched) &&
    (fetched.length === 0 ||
      (fetched.lines[0]! >= span.fromLine && fetched.lines[fetched.length - 1]! <= span.toLine))
  ) {
    const before = lowerBoundLine(cache.lines, cache.length, span.fromLine)
    const after = upperBoundLine(cache.lines, cache.length, span.toLine)
    if (before === 0 && after === cache.length) return fetched
    if (before === after && fetched.length === 0) return cache
    const merged = allocateAbsoluteSemanticTokens(before + fetched.length + cache.length - after)
    const tailOffset = before + fetched.length
    merged.lines.set(cache.lines.subarray(0, before))
    merged.lines.set(fetched.lines.subarray(0, fetched.length), before)
    merged.lines.set(cache.lines.subarray(after, cache.length), tailOffset)
    merged.starts.set(cache.starts.subarray(0, before))
    merged.starts.set(fetched.starts.subarray(0, fetched.length), before)
    merged.starts.set(cache.starts.subarray(after, cache.length), tailOffset)
    merged.lengths.set(cache.lengths.subarray(0, before))
    merged.lengths.set(fetched.lengths.subarray(0, fetched.length), before)
    merged.lengths.set(cache.lengths.subarray(after, cache.length), tailOffset)
    merged.types.set(cache.types.subarray(0, before))
    merged.types.set(fetched.types.subarray(0, fetched.length), before)
    merged.types.set(cache.types.subarray(after, cache.length), tailOffset)
    merged.modifiers.set(cache.modifiers.subarray(0, before))
    merged.modifiers.set(fetched.modifiers.subarray(0, fetched.length), before)
    merged.modifiers.set(cache.modifiers.subarray(after, cache.length), tailOffset)
    return merged
  }
  let retained = 0
  for (let index = 0; index < cache.length; index++) {
    const line = cache.lines[index]!
    if (line < span.fromLine || line > span.toLine) retained++
  }
  const n = retained + fetched.length
  if (n === 0) return emptyAbsoluteSemanticTokens()
  const merged = allocateAbsoluteSemanticTokens(n)
  let out = 0
  for (let index = 0; index < cache.length; index++) {
    const line = cache.lines[index]!
    if (line < span.fromLine || line > span.toLine) {
      copyToken(cache, index, merged, out++)
    }
  }
  for (let index = 0; index < fetched.length; index++) {
    copyToken(fetched, index, merged, out++)
  }
  return sortAbsoluteSemanticTokens(merged)
}

/** Nearby range results, including empty spans, with bounded scroll history. */
export class SemanticTokenRangeCache {
  tokens: AbsoluteSemanticTokens = emptyAbsoluteSemanticTokens()
  private coverage: { fromLine: number; toLine: number }[] = []

  clear() {
    this.tokens = emptyAbsoluteSemanticTokens()
    this.coverage = []
  }

  covers(range: LspRange): boolean {
    return this.coverage.some(
      span => span.fromLine <= range.start.line && span.toLine >= range.end.line
    )
  }

  merge(fetched: AbsoluteSemanticTokens, range: LspRange) {
    const span = lineSpan(range)
    // Keep one request-height on either side. Work depends on the nearby
    // viewport, rather than on every region visited since the last edit.
    const padding = span.toLine - span.fromLine + 1
    const fromLine = Math.max(0, span.fromLine - padding)
    const toLine = span.toLine + padding
    const cache = this.tokens
    if (
      tokensAreOrdered(fetched) &&
      (fetched.length === 0 ||
        (fetched.lines[0]! >= span.fromLine && fetched.lines[fetched.length - 1]! <= span.toLine))
    ) {
      // Single-pass bounded splice: clip to [fromLine, toLine] and replace
      // [span.fromLine, span.toLine] in one allocation instead of merge + filter.
      const keepStart = lowerBoundLine(cache.lines, cache.length, fromLine)
      const replaceStart = lowerBoundLine(cache.lines, cache.length, span.fromLine)
      const replaceEnd = upperBoundLine(cache.lines, cache.length, span.toLine)
      const keepEnd = upperBoundLine(cache.lines, cache.length, toLine)
      const prefixLen = Math.max(0, replaceStart - keepStart)
      const suffixLen = Math.max(0, keepEnd - replaceEnd)
      const total = prefixLen + fetched.length + suffixLen
      if (total === 0) {
        this.tokens = emptyAbsoluteSemanticTokens()
      } else if (prefixLen === 0 && suffixLen === 0) {
        this.tokens = fetched
      } else {
        const merged = allocateAbsoluteSemanticTokens(total)
        const suffixOut = prefixLen + fetched.length
        if (prefixLen > 0) {
          merged.lines.set(cache.lines.subarray(keepStart, replaceStart))
          merged.starts.set(cache.starts.subarray(keepStart, replaceStart))
          merged.lengths.set(cache.lengths.subarray(keepStart, replaceStart))
          merged.types.set(cache.types.subarray(keepStart, replaceStart))
          merged.modifiers.set(cache.modifiers.subarray(keepStart, replaceStart))
        }
        if (fetched.length > 0) {
          merged.lines.set(fetched.lines.subarray(0, fetched.length), prefixLen)
          merged.starts.set(fetched.starts.subarray(0, fetched.length), prefixLen)
          merged.lengths.set(fetched.lengths.subarray(0, fetched.length), prefixLen)
          merged.types.set(fetched.types.subarray(0, fetched.length), prefixLen)
          merged.modifiers.set(fetched.modifiers.subarray(0, fetched.length), prefixLen)
        }
        if (suffixLen > 0) {
          merged.lines.set(cache.lines.subarray(replaceEnd, keepEnd), suffixOut)
          merged.starts.set(cache.starts.subarray(replaceEnd, keepEnd), suffixOut)
          merged.lengths.set(cache.lengths.subarray(replaceEnd, keepEnd), suffixOut)
          merged.types.set(cache.types.subarray(replaceEnd, keepEnd), suffixOut)
          merged.modifiers.set(cache.modifiers.subarray(replaceEnd, keepEnd), suffixOut)
        }
        this.tokens = merged
      }
    } else {
      this.tokens = filterTokensByLineRange(
        mergeRangeIntoCache(cache, fetched, range),
        fromLine,
        toLine
      )
    }
    const coverage = [...this.coverage, span]
      .map(item => ({
        fromLine: Math.max(item.fromLine, fromLine),
        toLine: Math.min(item.toLine, toLine)
      }))
      .filter(item => item.fromLine <= item.toLine)
      .sort((left, right) => left.fromLine - right.fromLine)
    this.coverage = []
    for (const item of coverage) {
      const previous = this.coverage.at(-1)
      if (previous && item.fromLine <= previous.toLine + 1) {
        previous.toLine = Math.max(previous.toLine, item.toLine)
      } else {
        this.coverage.push(item)
      }
    }
  }
}

function shouldDropResponse(gate: GenerationGate, token: number): boolean {
  return !gate.isCurrent(token)
}

type SemanticTokenEdit = {
  start: number
  deleteCount: number
  data?: number[]
}

/** Apply LSP semantic-token edits to a flat `data` array in one linear pass. */
export function applySemanticTokenEdits(
  data: number[],
  edits: readonly SemanticTokenEdit[]
): number[] {
  const result: number[] = []
  const copy = (source: readonly number[], from: number, to: number) => {
    for (let index = from; index < to; index++) result.push(source[index]!)
  }
  let cursor = 0
  // All edit offsets address the previous result, not the partially edited one.
  for (const edit of [...edits].sort((a, b) => a.start - b.start)) {
    const start = Math.min(edit.start, data.length)
    copy(data, cursor, start)
    if (edit.data) copy(edit.data, 0, edit.data.length)
    cursor = Math.max(cursor, start + edit.deleteCount)
  }
  copy(data, cursor, data.length)
  return result
}

type SemanticTokensFullResult = { resultId?: string; data: number[] }
type SemanticTokensDeltaResult = {
  resultId?: string
  edits: SemanticTokenEdit[]
}

function semanticHighlightPlugin(documentUri: string) {
  return ViewPlugin.fromClass(
    class {
      private cache: AbsoluteSemanticTokens = emptyAbsoluteSemanticTokens()
      private rangeCache = new SemanticTokenRangeCache()
      private fullTokenCache: { resultId: string | null; data: number[] } = {
        resultId: null,
        data: []
      }

      private readonly requestGate = createGenerationGate()
      private docChangeTimer: ReturnType<typeof setTimeout> | null = null
      private scrollTimer: ReturnType<typeof setTimeout> | null = null
      private inFlight: { cancel: () => void } | null = null
      private fullCoverage = false
      private connection: Promise<null> | null = null
      private documentPlugin: LSPPlugin | null = null
      private themeRefreshQueued = false
      private destroyed = false
      private legend: SemanticLegend = DEFAULT_LEGEND

      constructor(private readonly view: EditorView) {
        void this.scheduleRefresh('open')
      }

      update(update: ViewUpdate) {
        if (
          update.transactions.some(transaction =>
            transaction.effects.some(effect => effect.is(salpSemanticThemeChanged))
          )
        ) {
          this.queueThemeRefresh()
        }
        if (!update.docChanged && !update.viewportChanged) {
          return
        }
        if (update.docChanged) {
          this.cache = emptyAbsoluteSemanticTokens()
          this.rangeCache.clear()
          this.fullCoverage = false
          this.inFlight?.cancel()
          this.requestGate.bump()
          this.scheduleRefresh('change')
          return
        }
        if (update.viewportChanged) {
          this.scheduleRefresh('scroll')
        }
      }

      destroy() {
        this.destroyed = true
        this.requestGate.dispose()
        this.clearTimers()
        this.inFlight?.cancel()
      }

      private queueThemeRefresh() {
        if (this.themeRefreshQueued) {
          return
        }
        this.themeRefreshQueued = true
        queueMicrotask(() => {
          this.themeRefreshQueued = false
          if (this.destroyed) {
            return
          }
          const decorations = buildDecorations(
            this.cache,
            this.view.state.doc,
            this.view.state,
            this.legend
          )
          this.view.dispatch({ effects: setSemanticDecorations.of(decorations) })
        })
      }

      private clearTimers() {
        if (this.docChangeTimer !== null) {
          clearTimeout(this.docChangeTimer)
          this.docChangeTimer = null
        }
        if (this.scrollTimer !== null) {
          clearTimeout(this.scrollTimer)
          this.scrollTimer = null
        }
      }

      private scheduleRefresh(reason: 'open' | 'change' | 'scroll') {
        const delay =
          reason === 'open'
            ? OPEN_IDLE_DEBOUNCE_MS
            : reason === 'scroll'
              ? SCROLL_DEBOUNCE_MS
              : DOC_CHANGE_DEBOUNCE_MS
        if (reason === 'scroll') {
          // Editing already scheduled a refresh for the latest viewport.
          if (this.docChangeTimer !== null) return
          if (this.scrollTimer !== null) {
            clearTimeout(this.scrollTimer)
          }
          this.scrollTimer = setTimeout(() => {
            this.scrollTimer = null
            void this.refresh()
          }, delay)
          return
        }
        if (this.scrollTimer !== null) {
          clearTimeout(this.scrollTimer)
          this.scrollTimer = null
        }
        if (this.docChangeTimer !== null) {
          clearTimeout(this.docChangeTimer)
        }
        this.docChangeTimer = setTimeout(() => {
          this.docChangeTimer = null
          void this.refresh()
        }, delay)
      }

      private async refresh() {
        const plugin = LSPPlugin.get(this.view)
        if (!plugin || this.destroyed) {
          return
        }
        if (this.connection !== plugin.client.initializing || this.documentPlugin !== plugin) {
          this.cache = emptyAbsoluteSemanticTokens()
          this.fullTokenCache = { resultId: null, data: [] }
          this.rangeCache.clear()
          this.fullCoverage = false
          this.connection = plugin.client.initializing
          this.documentPlugin = plugin
        }
        const token = this.requestGate.generation
        const range = visibleRangeWithPadding(this.view)
        const visibleRange = visibleRangeWithPadding(this.view, 0)
        if (this.fullCoverage || this.rangeCache.covers(visibleRange)) return
        this.inFlight?.cancel()
        let cancelRequested = false
        let activeRequest: object | null = null
        const cancel = () => {
          cancelRequested = true
          if (activeRequest) {
            plugin.client.cancelRequest(activeRequest)
          }
        }
        const flight = (this.inFlight = { cancel })
        const connection = plugin.client.initializing
        const isCurrent = () =>
          !cancelRequested &&
          !this.destroyed &&
          !shouldDropResponse(this.requestGate, token) &&
          LSPPlugin.get(this.view) === plugin &&
          plugin.client.initializing === connection

        try {
          await plugin.client.initializing
          if (!isCurrent()) return
          const provider = plugin.client.serverCapabilities?.semanticTokensProvider
          const options = provider && typeof provider === 'object' ? provider : null
          if (!options || (!options.range && !options.full)) return
          if (options?.legend) {
            this.legend = {
              tokenTypes: options.legend.tokenTypes,
              tokenModifiers: options.legend.tokenModifiers
            }
          }
          plugin.client.sync()
          const onParams = (params: object) => {
            activeRequest = params
          }
          let data: number[] | null
          if (options.range) {
            data = await this.requestRange(plugin, range, onParams)
          } else {
            const result = await this.requestFull(
              plugin,
              typeof options.full === 'object' && !!options.full.delta,
              onParams
            )
            if (!isCurrent()) return
            this.fullTokenCache = result
            data = result.data
          }
          if (!isCurrent()) return
          const fetched = decodeAbsoluteSemanticTokens(data ?? [])
          if (options.range) {
            const visible = visibleRangeWithPadding(this.view, 0)
            // A return to cached coverage can leave a distant request in
            // flight. Its late response must not evict the current viewport.
            if (range.start.line > visible.start.line || range.end.line < visible.end.line) return
            this.rangeCache.merge(fetched, range)
            this.cache = this.rangeCache.tokens
          } else {
            this.cache = fetched
            this.fullCoverage = true
          }
          const decorations = buildDecorations(
            this.cache,
            this.view.state.doc,
            this.view.state,
            this.legend
          )
          this.view.dispatch({ effects: setSemanticDecorations.of(decorations) })
        } catch (error) {
          if (isCurrent() && !isTransientLspError(error)) {
            console.warn('[salp-lsp] semantic highlighting failed', error)
          }
        } finally {
          if (this.inFlight === flight) {
            this.inFlight = null
          }
        }
      }

      private async requestRange(
        plugin: NonNullable<ReturnType<typeof LSPPlugin.get>>,
        range: LspRange,
        onParams: (params: object) => void
      ): Promise<number[] | null> {
        const params = {
          textDocument: { uri: documentUri },
          range
        }
        onParams(params)
        const result = await plugin.client.request<
          { textDocument: { uri: string }; range: LspRange },
          { data?: number[] }
        >('textDocument/semanticTokens/range', params)
        return result?.data ?? null
      }

      private async requestFull(
        plugin: NonNullable<ReturnType<typeof LSPPlugin.get>>,
        supportsDelta: boolean,
        onParams: (params: object) => void
      ): Promise<{ resultId: string | null; data: number[] }> {
        if (supportsDelta && this.fullTokenCache.resultId) {
          const previous = this.fullTokenCache
          const params = {
            textDocument: { uri: documentUri },
            previousResultId: this.fullTokenCache.resultId
          }
          onParams(params)
          const delta = await plugin.client.request<
            { textDocument: { uri: string }; previousResultId: string },
            SemanticTokensDeltaResult | SemanticTokensFullResult
          >('textDocument/semanticTokens/full/delta', params)
          if (delta && 'edits' in delta && Array.isArray(delta.edits)) {
            const data = applySemanticTokenEdits(previous.data, delta.edits)
            return {
              resultId: delta.resultId ?? null,
              data
            }
          }
          if (delta && 'data' in delta && Array.isArray(delta.data)) {
            return {
              resultId: delta.resultId ?? null,
              data: delta.data
            }
          }
          return { resultId: null, data: [] }
        }
        const params = { textDocument: { uri: documentUri } }
        onParams(params)
        const result = await plugin.client.request<
          { textDocument: { uri: string } },
          SemanticTokensFullResult
        >('textDocument/semanticTokens/full', params)
        const data = result?.data ?? []
        return {
          resultId: result?.resultId ?? null,
          data
        }
      }
    }
  )
}

/** LSP semantic token highlighting for Salp documents (viewport-scoped range requests). */
export function salpSemanticHighlighting(documentUri: string): Extension {
  return [semanticDecorations, semanticHighlightPlugin(documentUri)]
}
