import { withContext } from '../language/context'
import type { Language } from '../language/language'
import {
  COMMENT,
  CONSTANT,
  KEYWORD,
  NAME,
  NUMBER,
  OPERATOR,
  PROPERTY,
  STRING,
  TYPE,
  type TokenRuns
} from '../language/tokens'
import { endOfNumber, endOfSpace, endOfWord, isDigit, isWordChar } from '../language/words'
import { validateLexer, type LexerSpec } from './spec'
import { structure } from './structure'

export { validateLexer, type LexerSpec }
export type { Language, LinePart } from '../language/language'
export type { Lexer, BracketFinder } from '../text/lexer'
export { BracketList } from '../text/reading'
export { endOfNumber, endOfSpace, endOfWord, isDigit, isWordChar, isSpace } from '../language/words'
export {
  PLAIN,
  COMMENT,
  CONSTANT,
  KEYWORD,
  NAME,
  NUMBER,
  OPERATOR,
  PROPERTY,
  STRING,
  TYPE,
  FUNCTION,
  INVALID,
  META,
  TokenRuns,
  runEnd,
  runRole,
  TOKEN_ROLES
} from '../language/tokens'
export { withContext }

type Trigger = (text: string, at: number, runs: TokenRuns) => number
export interface LanguageSpec extends LexerSpec {
  readonly name: string
  readonly wordRole?: (
    text: string,
    from: number,
    to: number,
    before: number,
    after: number
  ) => number
  readonly triggers?: Readonly<Record<string, Trigger>>
}

/** Entry for untrusted JSON. Reject hooks before destructuring. */
export function manifestLanguage(name: string, spec: unknown): Language {
  validateLexer(spec)
  return compile(name, spec)
}

/** Application code may supply trusted callbacks as well as data. */
export function defineLanguage({ name, wordRole, triggers, ...spec }: LanguageSpec): Language {
  validateLexer(spec)
  return compile(name, spec, wordRole, triggers)
}

function compile(
  name: string,
  spec: LexerSpec,
  wordRole?: LanguageSpec['wordRole'],
  triggers?: LanguageSpec['triggers']
): Language {
  const {
    lexer,
    count,
    slash,
    dash,
    comment,
    inside,
    star,
    single,
    quotes,
    closing,
    escapes,
    escaped,
    newline
  } = structure(spec)
  const {
    comments,
    brackets = '',
    operators = '',
    numbers,
    caseInsensitive,
    propertyStrings
  } = spec
  const words = new Map<string, number>()
  const normalize = (text: string) => (caseInsensitive ? text.toLowerCase() : text)
  function add(list: string | undefined, role: number) {
    if (list) for (const word of list.trim().split(/\s+/)) words.set(normalize(word), role)
  }
  add(spec.types, TYPE)
  add(spec.constants, CONSTANT)
  add(spec.keywords, KEYWORD)
  const handlers: (Trigger | undefined)[] = []
  for (const [char, hook] of Object.entries(triggers ?? {})) {
    if (char.length !== 1 || char.charCodeAt(0) > 127 || typeof hook !== 'function')
      throw new TypeError('Expected an ASCII trigger and a function')
    handlers[char.charCodeAt(0)] = hook
  }
  const line = comments?.line
  const block = comments?.block
  const ops = new Uint8Array(128)
  for (const op of operators) ops[op.charCodeAt(0)] = 1

  function tokenize(text: string, state: number, runs: TokenRuns) {
    const length = text.length
    let at = 0
    while (at < length) {
      const from = at
      const c = text.charCodeAt(at)
      const quote = escaped[state] || (closing[state] ? state : quotes[c])
      if (
        state === comment ||
        (state === slash && c === 47 && line === '//') ||
        (state === dash && c === 45)
      ) {
        runs.add(at, length, COMMENT)
        return 0
      }
      if (state === inside || state === star || (state === slash && c === 42 && block)) {
        const end =
          state === star && c === 47 ? 1 : text.indexOf('*/', at + (state === slash ? 1 : 0))
        if (end < 0) {
          runs.add(at, length, COMMENT)
          return inside
        }
        at = state === star && c === 47 ? 1 : end + 2
        runs.add(from, at, COMMENT)
      } else if (quote) {
        if (!closing[state]) at++
        const delimiter = closing[quote]!
        let closed = false
        while (at < length) {
          const code = text.charCodeAt(at++)
          if (code === delimiter) {
            closed = true
            break
          }
          if (code === 92 && escapes[quote] && at < length) at++
        }
        runs.add(
          from,
          at,
          closed && propertyStrings && text.charCodeAt(endOfSpace(text, at)) === 58
            ? PROPERTY
            : STRING
        )
        if (!closed) return newline[quote]!
      } else if (
        c === single ||
        (line === '//' && c === 47 && text.charCodeAt(at + 1) === 47) ||
        (line === '--' && c === 45 && text.charCodeAt(at + 1) === 45)
      ) {
        runs.add(at, length, COMMENT)
        return 0
      } else if (block && c === 47 && text.charCodeAt(at + 1) === 42) {
        const end = text.indexOf('*/', at + 2)
        if (end < 0) {
          runs.add(at, length, COMMENT)
          return inside
        }
        at = end + 2
        runs.add(from, at, COMMENT)
      } else if (handlers[c]) {
        at = handlers[c]!(text, at, runs)
        if (!Number.isInteger(at) || at <= from || at > length)
          throw new RangeError('Trigger must advance within this line')
      } else if (numbers && isDigit(c)) {
        at = endOfNumber(text, at)
        runs.add(from, at, NUMBER)
      } else if (isWordChar(c)) {
        at = endOfWord(text, at)
        const role =
          wordRole?.(text, from, at, text.charCodeAt(from - 1), text.charCodeAt(at)) ||
          (at - from <= 64 && words.get(normalize(text.slice(from, at)))) ||
          NAME
        runs.add(from, at, role)
      } else {
        at++
        if (ops[c]) runs.add(from, at, OPERATOR)
      }
      state = 0
    }
    return newline[state]!
  }
  return {
    ...lexer,
    name,
    stateCount: count,
    lineComment: line,
    blockComment: block,
    isBlockComment: (state: number) => state === inside || state === star,
    pairs: spec.pairs ?? brackets + (spec.strings ?? []).map(s => s.quote + s.quote).join(''),
    tokenize: withContext(tokenize)
  }
}
