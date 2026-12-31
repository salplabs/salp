import type { Replacement, SelectionRange } from '../model/selection'
import { rangeFrom, rangeTo } from '../model/selection'
import { noLexer } from '../text/lexer'
import type { Text } from '../text/text'
import type { Language } from './language'

/** How Enter works in a language whose blocks are lines with the same indentation, like YAML. */
export interface BlockIndentation {
  /** Spaces per level. */
  readonly width: number
  /** What a line ends with if the ones below belong to it. */
  readonly increaseAfter?: readonly string[]
  readonly onEnter?: {
    /** What the items of a list start with. */
    readonly continuePrefix: string
    /** What starts a text whose lines are not code, and what can follow it. */
    readonly literalBlockMarkers?: readonly string[]
    readonly literalBlockModifiers?: string
    readonly literalIndentDigits?: boolean
    readonly multilineQuotes?: readonly ('single' | 'double')[]
    /** Pairs of brackets, like `[]`. */
    readonly flowBrackets?: readonly string[]
    readonly valuePrefixes?: readonly string[]
  }
}

export interface BlockLanguageOptions {
  readonly name: string
  readonly lineComment?: string
  readonly indentation?: BlockIndentation
}

/** Enter reads at most this much of the text above it. */
const FARTHEST = 100_000
const MOST_LINES_BELOW = 1000
const spaceAtStart = (line: string): string => /^\s*/.exec(line)![0]

interface Context {
  /** Where the brackets are that are still open. */
  readonly openers: number[]
  readonly isInString: boolean
  readonly isInLiteral: boolean
  /** Where the comment of the last line starts, or -1. */
  readonly commentAt: number
  /** Set if the last line starts a literal text. */
  readonly literalHeader: { readonly column: number; readonly width: number } | undefined
}

/** A language that the application knows little about. Its colors come from a language server. */
export function createBlockLanguage(options: BlockLanguageOptions): Language {
  const { name, lineComment, indentation } = options
  const isBlock = indentation && indentation.width >= 1 && indentation.width <= 16
  return {
    ...noLexer,
    name,
    lineComment,
    pairs: '(){}[]""',
    indentUnit: isBlock ? ' '.repeat(indentation.width) : undefined,
    newline: isBlock ? new BlockNewline(indentation, lineComment).insert : undefined,
    tokenize: () => 0
  }
}

class BlockNewline {
  readonly #unit: string
  readonly #rule: NonNullable<BlockIndentation['onEnter']>
  readonly #increaseAfter: readonly string[]
  readonly #openers: string
  readonly #closers: string

  constructor(
    { width, increaseAfter = [], onEnter = { continuePrefix: '' } }: BlockIndentation,
    private readonly lineComment: string | undefined
  ) {
    this.#unit = ' '.repeat(width)
    this.#rule = onEnter
    this.#increaseAfter = increaseAfter
    const { flowBrackets = ['{}', '[]', '()'] } = onEnter
    this.#openers = flowBrackets.map(pair => pair[0]).join('')
    this.#closers = flowBrackets.map(pair => pair[1]).join('')
  }

  readonly insert = (
    text: Text,
    range: SelectionRange,
    _unit: string,
    isSmart: boolean
  ): Replacement => {
    const from = rangeFrom(range)
    const continued = isSmart && from === rangeTo(range) && this.#continueItem(text, from)
    if (continued) return continued
    const line = text.line(text.lineAt(from))
    const before = text.slice(line.from, from)
    const start = before.trim() ? from : line.from
    const end = text.lineEnd(text.lineAt(rangeTo(range)))
    const after = text.slice(rangeTo(range), end)
    const to = rangeTo(range) + spaceAtStart(after).length
    const indent = this.#indentAt(text, start)
    const closing = this.#closers.indexOf(text.slice(to, Math.min(text.length, to + 1)) || '\n')
    if (closing >= 0) {
      const { openers, isInString, isInLiteral } = this.#read(text, to)
      const opener = openers.at(-1)
      if (opener !== undefined && !isInString && !isInLiteral) {
        const outer = this.#indentOf(text, opener)
        const isBetween =
          text.slice(opener, opener + 1) === this.#openers[closing] &&
          !text.slice(opener + 1, Math.max(opener + 1, start)).trim()
        return isBetween
          ? { from: start, to, insert: `\n${indent}\n${outer}`, caret: indent.length + 1 }
          : { from: start, to, insert: `\n${outer}` }
      }
    }
    return { from: start, to, insert: `\n${indent}` }
  }

  #indentOf(text: Text, position: number): string {
    const { from, to } = text.line(text.lineAt(position))
    return spaceAtStart(text.slice(from, to)).replaceAll('\t', this.#unit)
  }

  #increases(code: string): boolean {
    return this.#increaseAfter.some(suffix => code.endsWith(suffix))
  }

  #isComment(content: string): boolean {
    return !!this.lineComment && content.startsWith(this.lineComment)
  }

  #indentAt(text: Text, position: number): string {
    const { openers, commentAt, isInLiteral, isInString, literalHeader } = this.#read(
      text,
      position
    )
    const line = text.line(text.lineAt(position))
    const opener = openers.at(-1)
    if (opener !== undefined) {
      const nested = this.#indentOf(text, opener) + this.#unit
      let number = line.number
      let above = text.slice(line.from, position)
      while (!above.trim() && number > 0) {
        const { from, to } = text.line(--number)
        above = text.slice(from, to)
      }
      const from = text.lineStart(number)
      if (opener >= from) return nested
      const indent = spaceAtStart(above)
      let start = indent.length
      while (start < above.length && this.#closers.includes(above[start]!)) start++
      const isSibling = this.#read(text, from + start).openers.length === openers.length
      return isSibling ? indent : nested
    }
    if (literalHeader && !text.slice(position, line.to).trim()) {
      const { column, width } = literalHeader
      return ' '.repeat(column) + (width < 0 ? this.#unit : ' '.repeat(width))
    }
    const before = text.slice(line.from, position)
    const code = commentAt < 0 ? before : text.slice(line.from, commentAt)
    const isIncreased =
      !isInString && !isInLiteral && !this.#isComment(code.trim()) && this.#increases(code.trim())
    const indent = spaceAtStart(before)
    if (!isIncreased) return indent
    return this.#rule.continuePrefix && !indent.includes('\t')
      ? ' '.repeat(this.#valueColumn(code)) + this.#unit
      : indent + this.#unit
  }

  /** The column where a value begins, behind the starts of items. */
  #valueColumn(line: string): number {
    const { continuePrefix } = this.#rule
    let column = 0
    while (line[column] === ' ') column++
    while (continuePrefix && line.startsWith(continuePrefix, column)) {
      column += continuePrefix.length
      while (line[column] === ' ') column++
    }
    return column
  }

  /** Starts another item behind the last one, or ends the list in an item without anything. */
  #continueItem(text: Text, position: number): Replacement | null {
    const { continuePrefix: prefix } = this.#rule
    const marker = prefix.trimEnd()
    const line = text.line(text.lineAt(position))
    if (!marker || position !== line.to) return null
    const content = text.slice(line.from, line.to)
    const indent = spaceAtStart(content)
    const body = content.slice(indent.length)
    const isEmpty = body.trimEnd() === marker
    if (indent.includes('\t') || (!isEmpty && !body.startsWith(prefix))) return null
    const end = this.#read(text, line.to)
    if (end.openers.length || end.isInString || end.isInLiteral || end.literalHeader) return null
    const start = this.#read(text, line.from)
    if (start.isInString || start.openers.length) return null
    const codeEnd = end.commentAt < 0 ? content.length : end.commentAt - line.from
    const code = content.slice(indent.length, codeEnd).trimEnd()
    if (this.#increases(code)) return null

    // What the item has already belongs to it, so its children stay below it.
    const lastBelow = Math.min(text.lines, line.number + MOST_LINES_BELOW)
    for (let number = line.number + 1; number < lastBelow; number++) {
      const { from, to } = text.line(number)
      const below = text.slice(from, to)
      if (!below.trim() || this.#isComment(below.trim())) continue
      const inner = spaceAtStart(below)
      if (inner.length > indent.length)
        return { from: line.to, to: line.to, insert: `\n${inner.replaceAll('\t', this.#unit)}` }
      break
    }
    if (isEmpty)
      return { from: line.from, to: line.to, insert: this.#outerIndent(text, line, indent) }
    const item = code.slice(prefix.length).trimStart()
    if (!item || item === marker || item.startsWith(prefix)) return null
    return { from: line.to, to: line.to, insert: `\n${indent}${prefix}` }
  }

  /** The indentation of what a list is in. */
  #outerIndent(
    text: Text,
    { number, from: end }: { number: number; from: number },
    indent: string
  ) {
    while (--number >= 0 && end - text.lineStart(number) < FARTHEST) {
      const { from, to } = text.line(number)
      const above = text.slice(from, to)
      const width = spaceAtStart(above).length
      if (!above.trim() || this.#isComment(above.trim()) || width > indent.length) continue
      const { openers, isInString, isInLiteral, commentAt } = this.#read(text, to)
      if (openers.length || isInString || isInLiteral) continue
      const parent = text.slice(from, commentAt < 0 ? to : commentAt).trimEnd()
      if (this.#increases(parent))
        return ' '.repeat(Math.min(indent.length, this.#valueColumn(parent)))
      if (width < indent.length) return spaceAtStart(above)
    }
    return ''
  }

  /** Goes through the text up to a position. This only happens when Enter is pressed. */
  #read(text: Text, position: number): Context {
    const { lineComment } = this
    const rule = this.#rule
    const increaseAfter = this.#increaseAfter
    const { continuePrefix, multilineQuotes = [], valuePrefixes = [] } = rule
    const { literalBlockMarkers = [] } = rule
    const openers: number[] = []
    let quote = ''
    let isEscaped = false
    /** Lines with at least this indentation are literal, or -1. */
    let literalIndent = -1
    let infersIndent = false
    let isInLiteral = false
    let commentAt = -1
    let literalHeader: Context['literalHeader']
    let from = position > FARTHEST ? text.lineStart(text.lineAt(position - FARTHEST)) : 0
    const source = text.slice(from, position)
    // Whether anything else follows in the last line decides about its indentation.
    const lines = source.split('\n')
    for (let number = 0; number < lines.length; number++) {
      const line = lines[number]!
      const indent = spaceAtStart(line).length
      const isBlank = indent === line.length
      commentAt = -1
      literalHeader = undefined
      isInLiteral = literalIndent >= 0 && (isBlank || indent >= literalIndent)
      if (!isInLiteral) literalIndent = -1
      else if (infersIndent && !isBlank) {
        literalIndent = indent
        infersIndent = false
      }
      let nextLiteral = -1
      let isValue = !quote
      let isBehindQuote = false
      let isMapping = false
      let blockColumn = indent
      let itemColumn = -1
      for (let at = 0; at < line.length && !isInLiteral; at++) {
        const char = line[at]!
        if (quote) {
          if (isEscaped) isEscaped = false
          else if (char === '\\' && quote === '"') isEscaped = true
          else if (char !== quote) continue
          else if (quote === "'" && line[at + 1] === "'") at++
          else {
            quote = ''
            isBehindQuote = true
          }
        } else if (
          isValue &&
          (char === '"' || (char === "'" && multilineQuotes.includes('single')))
        ) {
          quote = char
          isValue = false
        } else if (
          lineComment &&
          line.startsWith(lineComment, at) &&
          (!at || /\s/.test(line[at - 1]!))
        ) {
          commentAt = from + at
          break
        } else if (isValue && this.#openers.includes(char)) {
          openers.push(from + at)
          isBehindQuote = false
        } else if (openers.length && this.#closers.includes(char)) {
          openers.pop()
          isValue = isBehindQuote = false
        } else if (/\S/.test(char)) {
          const separator = increaseAfter.find(suffix => {
            const next = line[at + suffix.length]
            return (
              line.startsWith(suffix, at) &&
              (!next || /\s/.test(next) || (openers.length > 0 && isBehindQuote))
            )
          })
          isBehindQuote = false
          if (separator || (openers.length && char === ',')) {
            isValue = true
            isMapping = !!separator
            if (separator) at += separator.length - 1
            continue
          }
          if (!isValue) continue
          if (
            !openers.length &&
            !isMapping &&
            continuePrefix &&
            line.startsWith(continuePrefix, at)
          ) {
            itemColumn = at
            at += continuePrefix.length - 1
            blockColumn = at + 1
            while (line[blockColumn] === ' ') blockColumn++
            continue
          }
          if (valuePrefixes.some(prefix => line.startsWith(prefix, at))) {
            while (at + 1 < line.length && !/\s/.test(line[at + 1]!)) at++
            continue
          }
          const word = /^\S+/.exec(line.slice(at))![0]
          const rest = line.slice(at + word.length).trimStart()
          if (
            !openers.length &&
            literalBlockMarkers.length &&
            this.#isLiteralHeader(word) &&
            (!rest || this.#isComment(rest))
          ) {
            const isInline = isMapping || itemColumn >= 0
            const column = isMapping ? blockColumn : itemColumn >= 0 ? itemColumn : indent
            const digit = rule.literalIndentDigits ? /[1-9]/.exec(word)?.[0] : undefined
            const width = digit ? Number(digit) : -1
            const base = isInline ? column : Math.max(0, column - 1)
            literalHeader = { column: digit ? base : column, width }
            nextLiteral = digit ? base + width : column + Number(isInline)
          }
          isValue = false
        }
      }
      if (number === lines.length - 1) break
      if (nextLiteral >= 0) {
        literalIndent = nextLiteral
        infersIndent = literalHeader!.width < 0
      }
      // A quote that nobody closed ends with its line, unless the language says otherwise.
      if (isEscaped) isEscaped = false
      else if (quote === '"' && !multilineQuotes.includes('double')) quote = ''
      from += line.length + 1
    }
    return { openers, isInString: !!quote, isInLiteral, commentAt, literalHeader }
  }

  #isLiteralHeader(word: string): boolean {
    const { literalBlockMarkers = [], literalBlockModifiers = '' } = this.#rule
    return literalBlockMarkers.some(
      marker =>
        word.startsWith(marker) &&
        [...word.slice(marker.length)].every(char => literalBlockModifiers.includes(char))
    )
  }
}
