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
export type { Language } from '../language/language'
export type { Lexer } from '../text/lexer'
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
export { readLine } from '../language/readLine'
export { withContext }

type Trigger = (text: string, at: number, runs: TokenRuns) => number
interface LanguageSpec extends LexerSpec {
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
  // A length modulo 32 can reject a lookup. The map resolves collisions.
  let lengths = 0
  const normalize = (text: string) => (caseInsensitive ? text.toLowerCase() : text)
  function add(list: string | undefined, role: number) {
    if (list)
      for (const word of list.trim().split(/\s+/)) {
        lengths |= 1 << word.length
        words.set(normalize(word), role)
      }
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
  // Classify once. Only comments and a partial token at the left edge need more context.
  const TRIGGER = 255
  const actions = new Uint8Array(128)
  for (const op of operators) actions[op.charCodeAt(0)] = OPERATOR
  for (let c = 0; c < actions.length; c++) {
    if (numbers && isDigit(c)) actions[c] = NUMBER
    else if (isWordChar(c)) actions[c] = NAME
    if (handlers[c]) actions[c] = TRIGGER
    if (quotes[c]) actions[c] = STRING
    if (c === single || (c === 47 && slash > 0) || (c === 45 && dash > 0)) actions[c] = COMMENT
  }

  function tokenize(text: string, state: number, runs: TokenRuns) {
    const length = text.length
    if (!length) return newline[state]!
    const first = text.charCodeAt(0)
    let at = 0
    // Resolve a delimiter that straddles the left edge once, outside the hot loop.
    if (
      state === comment ||
      (state === slash && first === 47 && line === '//') ||
      (state === dash && first === 45)
    ) {
      runs.add(0, length, COMMENT)
      return 0
    }
    if (state === inside || state === star || (state === slash && first === 42 && block)) {
      if (state === star && first === 47) at = 1
      else {
        const end = text.indexOf('*/', state === slash ? 1 : 0)
        if (end < 0) {
          runs.add(0, length, COMMENT)
          return inside
        }
        at = end + 2
      }
      runs.add(0, at, COMMENT)
    }
    let quote = escaped[state] || (closing[state] ? state : 0)
    while (at < length) {
      const from = at
      const c = text.charCodeAt(at)
      const action = c >= 128 ? NAME : actions[c]
      if (quote || action === STRING) {
        const kind = quote || quotes[c]!
        if (!quote || escaped[state]) at++
        quote = 0
        const delimiter = closing[kind]!
        let closed = false
        while (at < length) {
          const code = text.charCodeAt(at++)
          if (code === delimiter) {
            closed = true
            break
          }
          if (code === 92 && escapes[kind] && at < length) at++
        }
        runs.add(
          from,
          at,
          closed && propertyStrings && text.charCodeAt(endOfSpace(text, at)) === 58
            ? PROPERTY
            : STRING
        )
        if (!closed) return newline[kind]!
      } else if (action === NUMBER) {
        at = endOfNumber(text, at)
        runs.add(from, at, NUMBER)
      } else if (action === NAME) {
        at = endOfWord(text, at)
        const role =
          wordRole?.(text, from, at, text.charCodeAt(from - 1), text.charCodeAt(at)) ||
          (at - from <= 64 &&
            lengths & (1 << (at - from)) &&
            words.get(normalize(text.slice(from, at)))) ||
          NAME
        runs.add(from, at, role)
      } else if (!action) at++
      else if (
        action === COMMENT &&
        (c === single ||
          (line === '//' && c === 47 && text.charCodeAt(at + 1) === 47) ||
          (line === '--' && c === 45 && text.charCodeAt(at + 1) === 45))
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
      } else if (action === TRIGGER || (action === COMMENT && handlers[c])) {
        at = handlers[c]!(text, at, runs)
        if (!Number.isInteger(at) || at <= from || at > length)
          throw new RangeError('Trigger must advance within this line')
      } else {
        at++
        if (action === OPERATOR || operators.includes(text[from]!)) runs.add(from, at, OPERATOR)
      }
    }
    return 0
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
