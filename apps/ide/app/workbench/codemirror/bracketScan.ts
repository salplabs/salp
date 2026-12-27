import { Facet, StateField, type EditorState, type Text } from '@codemirror/state'

const OPENERS = '{[('
const CLOSERS = '}])'
const CHECKPOINT_LINES = 64
const MAX_SHIFTED_OPENERS = 4096

type OpenBracket = { position: number; previous: OpenBracket | null }
type Mode = 'code' | 'string' | 'singleString' | 'blockComment' | 'lineComment'
type BracketSyntax = {
  lineComment?: string | undefined
  multilineQuotes?: readonly ('single' | 'double')[] | undefined
  literalBlockMarkers?: readonly string[] | undefined
  literalBlockModifiers?: string | undefined
  literalIndentDigits?: boolean | undefined
  flowBrackets?: readonly string[] | undefined
  valuePrefixes?: readonly string[] | undefined
  continuePrefix: string
  openingSuffixes?: readonly string[] | undefined
}
type BracketContext = {
  openers: number[]
  inString: boolean
  inLiteral: boolean
  commentAt: number | undefined
  literalHeader: { column: number; width: number | undefined } | undefined
}

/**
 * Reports each bracket a scan passes at or after `from`. `partner` is the
 * opener a closer pops, or null for a closer with nothing open.
 */
type BracketVisitor = {
  from: number
  visit(position: number, depth: number, opening: boolean, partner: number | null): void
}

export const bracketSyntax = Facet.define<BracketSyntax, BracketSyntax | undefined>({
  combine: values => values[0]
})
type Checkpoint = {
  from: number
  line: number
  stack: OpenBracket | null
  mode: Mode
  escaped: boolean
  literalIndent?: number | undefined
  inferLiteralIndent?: boolean | undefined
}

function isLiteralHeader(word: string, syntax: BracketSyntax): boolean {
  return (
    syntax.literalBlockMarkers?.some(
      marker =>
        word.startsWith(marker) &&
        [...word.slice(marker.length)].every(ch => syntax.literalBlockModifiers?.includes(ch))
    ) ?? false
  )
}

/** The column where a value begins after any compact block prefixes. */
export function blockValueColumn(line: string, prefix: string): number {
  let column = 0
  while (line.charAt(column) === ' ') column++
  while (prefix && line.startsWith(prefix, column)) {
    column += prefix.length
    while (line.charAt(column) === ' ') column++
  }
  return column
}

type UnchangedSuffix = {
  checkpoints: readonly Checkpoint[]
  first: number
  end: number
  offset: number
}

function canSkipSuffix(suffix: UnchangedSuffix, index: number, pos: number): boolean {
  // Rejoining copies the retained tail. A nearby lookup should not pay for
  // checkpoints far beyond its requested position.
  const lookahead = index + Math.max(2, Math.floor((suffix.end - index) / 2))
  return lookahead < suffix.end && suffix.checkpoints[lookahead]!.from + suffix.offset <= pos
}

function stacksAgree(left: OpenBracket | null, right: OpenBracket | null): boolean {
  // Shared ancestors give a cheap equality check. Bound the walk when an
  // edit leaves independently built deep stacks with a distant mismatch.
  for (let remaining = CHECKPOINT_LINES; left !== right; remaining--) {
    if (!remaining || !left || !right || left.position !== right.position) return false
    left = left.previous
    right = right.previous
  }
  return true
}

// Text is immutable. A cache can be shared by views/queries for that exact
// document, while old documents and their checkpoints remain collectible.
const caches = new WeakMap<Text, BracketScan>()

class BracketScan {
  constructor(
    readonly checkpoints: Checkpoint[] = [
      {
        from: 0,
        line: 1,
        stack: null,
        mode: 'code',
        escaped: false
      }
    ],
    private suffix?: UnchangedSuffix,
    readonly syntax?: BracketSyntax
  ) {}

  checkpointBefore(position: number): number {
    let from = 0,
      to = this.checkpoints.length
    while (from < to) {
      const middle = (from + to) >>> 1
      if (this.checkpoints[middle]!.from <= position) from = middle + 1
      else to = middle
    }
    return from - 1
  }

  private rejoin(suffix: UnchangedSuffix, index: number, line: number) {
    this.suffix = undefined
    const join = suffix.checkpoints[index]!
    const lineOffset = line - join.line
    // Shift only openers from the unchanged suffix. Earlier openers already
    // have identical positions, as verified by the convergence check.
    const shifted = new Map<OpenBracket, OpenBracket>()
    for (; index < suffix.end; index++) {
      const point = suffix.checkpoints[index]!
      const from = point.from + suffix.offset
      if (from <= this.checkpoints.at(-1)!.from) continue
      if (!suffix.offset && !lineOffset) {
        this.checkpoints.push(point)
        continue
      }
      let stack = point.stack
      if (suffix.offset && stack && stack.position >= join.from) {
        const pending: OpenBracket[] = []
        let opener: OpenBracket | null = stack
        while (opener && opener.position >= join.from && !shifted.has(opener)) {
          // Dense unclosed stacks are cheaper to rescan after this point.
          if (pending.length + shifted.size === MAX_SHIFTED_OPENERS) return
          pending.push(opener)
          opener = opener.previous
        }
        stack = opener && (shifted.get(opener) ?? opener)
        for (let depth = pending.length - 1; depth >= 0; depth--) {
          const old = pending[depth]!
          stack = { position: old.position + suffix.offset, previous: stack }
          shifted.set(old, stack)
        }
      }
      this.checkpoints.push({ ...point, from, line: point.line + lineOffset, stack })
    }
  }

  context(doc: Text, position: number, visitor?: BracketVisitor): BracketContext {
    const pos = Math.min(position, doc.length)
    const start = visitor ? Math.min(visitor.from, pos) : pos
    // Bring checkpoints up to the range with the rejoining scan first; the
    // visiting pass then covers only the lines from its checkpoint to `pos`.
    if (visitor && start > this.checkpoints.at(-1)!.from) this.context(doc, start)
    let {
      from,
      line: lineNumber,
      stack,
      mode,
      escaped,
      literalIndent,
      inferLiteralIndent
    } = this.checkpoints[this.checkpointBefore(start)]!
    let inLiteral = false
    let commentAt: number | undefined
    let literalHeader: BracketContext['literalHeader']
    const syntax = this.syntax
    const pairs = syntax?.flowBrackets
    const retained = this.suffix
    // A rejoin restarts the scan, which would report brackets twice.
    const suffix =
      !visitor &&
      retained &&
      pos > this.checkpoints.at(-1)!.from &&
      canSkipSuffix(retained, retained.first, pos)
        ? retained
        : undefined
    let suffixIndex = suffix?.first ?? 0
    let depth = 0
    if (visitor) for (let opener = stack; opener; opener = opener.previous) depth++
    for (const line of doc.iterLines(lineNumber)) {
      if (suffix) {
        while (
          suffixIndex < suffix.end &&
          suffix.checkpoints[suffixIndex]!.from + suffix.offset < from
        )
          suffixIndex++
        const candidate = suffixIndex < suffix.end ? suffix.checkpoints[suffixIndex] : undefined
        if (
          candidate &&
          candidate.from + suffix.offset === from &&
          candidate.mode === mode &&
          candidate.escaped === escaped &&
          candidate.literalIndent === literalIndent &&
          candidate.inferLiteralIndent === inferLiteralIndent &&
          canSkipSuffix(suffix, suffixIndex, pos) &&
          stacksAgree(candidate.stack, stack)
        ) {
          this.rejoin(suffix, suffixIndex, lineNumber)
          return this.context(doc, pos)
        }
      }
      const limit = Math.min(line.length, pos - from)
      const indent = this.syntax?.literalBlockMarkers?.length
        ? line.length - line.trimStart().length
        : 0
      inLiteral = literalIndent !== undefined && (indent >= literalIndent || indent === line.length)
      commentAt = undefined
      literalHeader = undefined
      let literalMinimum: number | undefined
      if (!inLiteral) {
        literalIndent = undefined
        inferLiteralIndent = undefined
      } else if (inferLiteralIndent && indent !== line.length) {
        literalIndent = indent
        inferLiteralIndent = false
      }
      let valueStart = mode === 'code'
      let afterQuote = false
      let mappingValue = false
      let blockColumn = indent
      let itemColumn: number | undefined
      for (let index = 0; !inLiteral && index < limit; index++) {
        const ch = line[index]!
        const next = index + 1 < limit ? line[index + 1] : undefined
        if (
          visitor &&
          !stack &&
          mode === 'code' &&
          from + index >= visitor.from &&
          (pairs ? pairs.some(pair => pair[1] === ch) : CLOSERS.includes(ch))
        )
          visitor.visit(from + index, 0, false, null)
        if (mode === 'string') {
          if (escaped) escaped = false
          else if (ch === '\\') escaped = true
          else if (ch === '"') {
            mode = 'code'
            afterQuote = true
          }
        } else if (mode === 'singleString') {
          if (ch === "'" && next === "'") index++
          else if (ch === "'") {
            mode = 'code'
            afterQuote = true
          }
        } else if (mode === 'blockComment') {
          if (ch === '*' && next === '/') {
            mode = 'code'
            index++
          }
        } else if (mode === 'lineComment') {
          break
        } else if (ch === '"' && (!syntax || valueStart)) {
          mode = 'string'
          valueStart = false
        } else if (ch === "'" && syntax?.multilineQuotes?.includes('single') && valueStart) {
          mode = 'singleString'
          valueStart = false
        } else if (
          this.syntax?.lineComment &&
          line.startsWith(this.syntax.lineComment, index) &&
          (index === 0 || /\s/.test(line[index - 1]!))
        ) {
          mode = 'lineComment'
          commentAt = from + index
          break
        } else if (!syntax && ch === '/' && (next === '/' || next === '*')) {
          mode = next === '/' ? 'lineComment' : 'blockComment'
          index++
        } else if (
          (pairs ? pairs.some(pair => pair[0] === ch) : OPENERS.includes(ch)) &&
          (!syntax || valueStart)
        ) {
          if (visitor) {
            if (from + index >= visitor.from) visitor.visit(from + index, depth, true, null)
            depth++
          }
          stack = { position: from + index, previous: stack }
          valueStart = true
          afterQuote = false
        } else if (stack && (pairs ? pairs.some(pair => pair[1] === ch) : CLOSERS.includes(ch))) {
          if (visitor) {
            depth--
            if (from + index >= visitor.from)
              visitor.visit(from + index, depth, false, stack.position)
          }
          stack = stack.previous
          valueStart = false
          afterQuote = false
        } else if (syntax && !/\s/.test(ch)) {
          const separator = syntax.openingSuffixes?.find(suffix => {
            const following = line.charAt(index + suffix.length)
            return (
              line.startsWith(suffix, index) &&
              (!following || /\s/.test(following) || (stack && afterQuote))
            )
          })
          afterQuote = false
          if (separator || (stack && ch === ',')) {
            valueStart = true
            mappingValue = !!separator
            if (separator) index += separator.length - 1
            continue
          }
          if (
            valueStart &&
            !stack &&
            !mappingValue &&
            syntax.continuePrefix &&
            line.startsWith(syntax.continuePrefix, index)
          ) {
            itemColumn = index
            index += syntax.continuePrefix.length - 1
            blockColumn = index + 1
            while (line[blockColumn] === ' ') blockColumn++
            continue
          }
          if (valueStart && syntax.valuePrefixes?.some(prefix => line.startsWith(prefix, index))) {
            while (index + 1 < limit && !/\s/.test(line[index + 1]!)) index++
            continue
          }
          if (
            valueStart &&
            !stack &&
            syntax.literalBlockMarkers?.some(marker => line.startsWith(marker, index))
          ) {
            const word = /^\S+/.exec(line.slice(index, limit))?.[0]
            const rest = word && line.slice(index + word.length, limit).trimStart()
            if (
              word &&
              isLiteralHeader(word, syntax) &&
              (!rest || (syntax.lineComment && rest.startsWith(syntax.lineComment)))
            ) {
              const inline = mappingValue || itemColumn !== undefined
              const column = mappingValue ? blockColumn : (itemColumn ?? indent)
              const digit = syntax.literalIndentDigits && /[1-9]/.exec(word)?.[0]
              const width = digit ? Number(digit) : undefined
              const base = inline ? column : Math.max(0, column - 1)
              literalHeader = { column: width === undefined ? column : base, width }
              literalMinimum = width === undefined ? column + (inline ? 1 : 0) : base + width
            }
          }
          valueStart = false
        }
      }
      if (from + line.length >= pos) break
      if (literalMinimum !== undefined) {
        literalIndent = literalMinimum
        inferLiteralIndent = literalHeader?.width === undefined
      }
      // An unescaped physical newline ends a malformed string, matching the
      // indentation scanner even while the user is in the middle of typing it.
      if (mode === 'lineComment') mode = 'code'
      else if (mode === 'string') {
        if (escaped) escaped = false
        else if (!this.syntax?.multilineQuotes?.includes('double')) mode = 'code'
      }
      from += line.length + 1
      lineNumber++
      if ((lineNumber - 1) % CHECKPOINT_LINES === 0 && from > this.checkpoints.at(-1)!.from) {
        // Persistent stacks share their prefixes, including for deeply nested
        // files. Copying the full stack per checkpoint would be quadratic.
        this.checkpoints.push({
          from,
          line: lineNumber,
          stack,
          mode,
          escaped,
          literalIndent,
          inferLiteralIndent
        })
      }
    }
    if (suffix && pos >= suffix.checkpoints[suffix.end - 1]!.from + suffix.offset)
      this.suffix = undefined
    const result: number[] = []
    for (let bracket = stack; bracket; bracket = bracket.previous) result.push(bracket.position)
    return {
      openers: result.reverse(),
      inString: mode === 'string' || mode === 'singleString',
      inLiteral,
      commentAt,
      literalHeader
    }
  }
}

function cacheFor(doc: Text): BracketScan {
  let cache = caches.get(doc)
  if (!cache) caches.set(doc, (cache = new BracketScan()))
  return cache
}

/** Carry the unchanged prefix and conditionally rejoin the unchanged suffix. */
export const bracketScanState = StateField.define<BracketScan>({
  create: state => {
    const syntax = state.facet(bracketSyntax)
    return syntax ? new BracketScan(undefined, undefined, syntax) : cacheFor(state.doc)
  },
  update(cache, transaction) {
    const syntax = transaction.state.facet(bracketSyntax)
    if (cache.syntax !== syntax) {
      return syntax ? new BracketScan(undefined, undefined, syntax) : cacheFor(transaction.newDoc)
    }
    if (!transaction.docChanged) return cache
    const existing = syntax ? undefined : caches.get(transaction.newDoc)
    if (existing) return existing
    let firstChange = transaction.startState.doc.length
    let oldEnd = 0
    let newEnd = 0
    transaction.changes.iterChangedRanges((from, to, _newFrom, newTo) => {
      firstChange = Math.min(firstChange, from)
      oldEnd = to
      newEnd = newTo
    })
    const firstSuffix = cache.checkpointBefore(oldEnd - 1) + 1
    const end = cache.checkpoints.length
    const suffix =
      firstSuffix + 2 < end
        ? { checkpoints: cache.checkpoints, first: firstSuffix, end, offset: newEnd - oldEnd }
        : undefined
    const next = new BracketScan(
      cache.checkpoints.slice(0, cache.checkpointBefore(firstChange) + 1),
      suffix,
      syntax
    )
    if (!syntax) caches.set(transaction.newDoc, next)
    return next
  }
})

/** Positions of open brackets before `pos`, ignoring double-quoted strings and comments. */
export function openBrackets(doc: Text, pos: number): number[] {
  return cacheFor(doc).context(doc, pos).openers
}

/**
 * Brackets in `[from, to)` with their depth, outside strings and comments.
 * Uses the state's incremental scan when present, so after the first pass the
 * cost is the range plus at most one checkpoint interval before it.
 */
export function visitBrackets(
  state: EditorState,
  from: number,
  to: number,
  visit: BracketVisitor['visit']
): void {
  const scan = state.field(bracketScanState, false) ?? cacheFor(state.doc)
  scan.context(state.doc, to, { from, visit })
}

export function bracketContext(state: EditorState, pos: number): BracketContext {
  return (state.field(bracketScanState, false) ?? cacheFor(state.doc)).context(state.doc, pos)
}
