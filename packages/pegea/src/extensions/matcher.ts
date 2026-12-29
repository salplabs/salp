import type { MarkBuffer } from '../marks/markSet'
import type { Text } from '../text/text'

/** Characters that are searched at a time, in well under a millisecond. */
export const WINDOW = 1 << 16
/** What a pattern can see in front of where it starts, and how far a match can reach over lines. */
const LOOK_BEHIND = 1024
export const LOOK_AHEAD = 4096
/** A match in a line that is longer than this can be cut off. */
const LONGEST_REST = 1 << 16

export interface SearchQuery {
  readonly text: string
  readonly replacement?: string
  readonly preserveCase?: boolean
  readonly matchesCase?: boolean
  readonly wholeWord?: boolean
  /** Keep matches inside the selections captured when search opened. */
  readonly inSelection?: boolean
  readonly isRegex?: boolean
}

const ESCAPES: Record<string, string> = { n: '\n', r: '\r', t: '\t', '\\': '\\' }
/** A single-line input can only show line breaks and tabs as escapes. */
const unescape = (text: string) => text.replace(/\\([nrt\\])/g, (_, char: string) => ESCAPES[char]!)
export const escapeForSearch = (text: string) =>
  text.replace(/[\\\n\r\t]/g, char =>
    char === '\n' ? '\\n' : char === '\r' ? '\\r' : char === '\t' ? '\\t' : '\\\\'
  )

const WORD = /[\p{L}\p{N}\p{M}_]/u
const isInsideWord = (text: string, at: number) =>
  at > 0 && at < text.length && WORD.test(text[at - 1]!) && WORD.test(text[at]!)

/** Finds the places of a query in a text. */
export class Matcher {
  /** Whether an edit in one line can change matches in others. */
  readonly spansLines: boolean
  readonly error: string | undefined
  private readonly pattern: RegExp | undefined
  /** Length of every match, or -1 if they differ. */
  private readonly length: number = -1
  private readonly preserve: boolean
  private readonly replacement: string
  private readonly wholeWord: boolean
  private readonly isRegex: boolean

  constructor(
    query: SearchQuery,
    private readonly scopes?: readonly { from: number; to: number }[]
  ) {
    const { text, replacement = '', matchesCase, wholeWord = false, isRegex = false } = query
    this.preserve = !!query.preserveCase
    this.wholeWord = wholeWord
    this.isRegex = isRegex
    this.replacement = unescape(replacement)
    const literal = unescape(text)
    this.spansLines = isRegex ? /\\[nsWDSx]|\[\^|\\u|\\p/i.test(text) : literal.includes('\n')
    if (!text) return
    if (!isRegex) this.length = literal.length
    const source = isRegex ? text : literal.replace(/[\\^$.*+?()[\]{}|/]/g, '\\$&')
    const flags = matchesCase ? 'gm' : 'gim'
    try {
      this.pattern = new RegExp(source, `${flags}u`)
    } catch {
      try {
        // Needless escapes like \" are only allowed without `u`.
        this.pattern = new RegExp(source, flags)
      } catch (error) {
        this.error = error instanceof Error ? error.message : String(error)
      }
    }
  }

  get isEmpty(): boolean {
    return !this.pattern
  }

  /**
   * Adds the matches that start in part of the text, and what each would be replaced with if
   * `inserts` is given. Returns where to go on, which is behind the last match. `to` can be behind
   * the end of the text, to include an empty match there.
   */
  find(text: Text, from: number, to: number, found: MarkBuffer, inserts?: string[]): number {
    const { scopes } = this
    if (!scopes) return this.scan(text, from, to, found, inserts, text.length)
    let low = 0,
      high = scopes.length
    while (low < high) {
      const mid = (low + high) >>> 1
      if (scopes[mid]!.to < from) low = mid + 1
      else high = mid
    }
    let next = from
    for (; low < scopes.length; low++) {
      const scope = scopes[low]!
      if (scope.from >= to) return scope.from
      // An empty match on a common boundary belongs to the range on its right.
      const end = scope.to + Number(scopes[low + 1]?.from !== scope.to)
      next = this.scan(
        text,
        Math.max(next, scope.from),
        Math.min(end, to),
        found,
        inserts,
        scope.to
      )
      if (scope.to >= to) return Math.max(next, to)
    }
    return Math.max(to, next, text.length + 1)
  }

  private scan(
    text: Text,
    from: number,
    to: number,
    found: MarkBuffer,
    inserts: string[] | undefined,
    limit: number
  ): number {
    const { pattern, length } = this
    if (!pattern) return to
    let at = from
    while (at < to && at <= text.length) {
      const stop = Math.min(to, at + WINDOW)
      const start = Math.max(text.lineStart(text.lineAt(at)), at - LOOK_BEHIND)
      const far = Math.min(text.length, stop + (this.spansLines ? LOOK_AHEAD : 0))
      const end = Math.min(text.lineEnd(text.lineAt(far)), far + LONGEST_REST)
      const part = text.slice(start, Math.max(at, end))
      // Unicode regexps rewind a lastIndex inside a surrogate pair. That
      // would revisit the previous window's final match (even a lookahead).
      const offset = at - start
      pattern.lastIndex =
        pattern.unicode && part.codePointAt(offset - 1)! > 0xffff ? offset + 1 : offset
      at = stop
      while (true) {
        let matchFrom: number
        let matchTo: number
        let match: RegExpExecArray | null = null
        // Without groups and varying lengths, there is no need for an array per match.
        if (length >= 0) {
          if (!pattern.test(part)) break
          matchTo = pattern.lastIndex
          matchFrom = matchTo - length
        } else {
          match = pattern.exec(part)
          if (!match) break
          matchFrom = match.index
          matchTo = matchFrom + match[0].length
        }
        if (start + matchFrom >= stop) break
        if (matchTo === matchFrom)
          pattern.lastIndex = matchTo + (part.codePointAt(matchTo)! > 0xffff ? 2 : 1)
        if (this.wholeWord && (isInsideWord(part, matchFrom) || isInsideWord(part, matchTo)))
          continue
        if (start + matchTo > limit) continue
        found.push(start + matchFrom, start + matchTo, 0)
        if (inserts) {
          const replacement = match && this.isRegex ? this.expand(match) : this.replacement
          inserts.push(
            this.preserve ? preserve(part.slice(matchFrom, matchTo), replacement) : replacement
          )
        }
        if (start + matchTo > at) at = start + matchTo
        if (matchFrom >= part.length) break
      }
    }
    return at
  }

  private expand(match: RegExpExecArray): string {
    return this.replacement.replace(
      /\$(?:([$&])|(\d\d?)|<([^>]+)>)/g,
      (all, sign?: string, group?: string, name?: string) => {
        if (sign) return sign === '$' ? '$' : match[0]
        if (name) return match.groups?.[name] ?? ''
        const index = Number(group)
        return index > 0 && index < match.length ? (match[index] ?? '') : all
      }
    )
  }
}

function preserve(source: string, value: string) {
  const lower = source.toLowerCase(),
    upper = source.toUpperCase()
  if (lower === upper) return value
  if (source === upper) return value.toUpperCase()
  if (source === lower) return value.toLowerCase()
  if (/^\p{Lu}[^\p{Lu}]*$/u.test(source)) return value.replace(/^./u, c => c.toUpperCase())
  return value
}
