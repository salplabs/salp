import type { Lexer } from '../text/lexer'
import { BLOCK_SIZE } from '../text/reading'
import { bytes, readBytes } from './bytes'
import type { Language } from './language'
import {
  COMMENT,
  CONSTANT,
  FUNCTION,
  KEYWORD,
  NAME,
  NUMBER,
  OPERATOR,
  PROPERTY,
  STRING,
  TYPE,
  type TokenRuns
} from './tokens'
import { endOfNumber, endOfSpace, endOfWord, isDigit, isSpace, isWordChar } from './words'

/** In code where a `/` starts a regular expression, and where it divides. */
const OPERAND = 0
const VALUE = 1
/** After a `/` in either of them. */
const SLASH = 2
const DIVISION = 3
const LINE_COMMENT = 4
const BLOCK_COMMENT = 5
const STAR = 6
const SINGLE = 7
const SINGLE_ESCAPE = 8
const DOUBLE = 9
const DOUBLE_ESCAPE = 10
const TEMPLATE = 11
const TEMPLATE_ESCAPE = 12
/** After a `$` that may start code in a template string. */
const DOLLAR = 13
const REGEX = 14
/** Between brackets in a regular expression. Both have a mode for escapes behind them, as well. */
const REGEX_CLASS = 16
const MODES = 18

/**
 * A state is a mode, plus the number of the nesting it is in, times 32. Template strings hold code
 * that can hold template strings, to any depth. A nesting is a stack: the one around it, and
 * whether a brace or a `${` opened it. There are only as many as a file has different ones.
 */
const MODE_BITS = 5
const MODE_MASK = (1 << MODE_BITS) - 1
const outer: number[] = [0]
const isTemplateCode: boolean[] = [false]
/** The nestings directly inside another one, two for each: in a brace, and in a `${`. */
const inner: number[] = [0, 0]

function enter(nesting: number, isTemplate: boolean): number {
  const key = nesting * 2 + +isTemplate
  if (!inner[key]) {
    inner[key] = outer.length
    outer.push(nesting)
    isTemplateCode.push(isTemplate)
    inner.push(0, 0)
  }
  return inner[key]!
}

const WORD = 0
const SPACE = 1
const SYMBOL = 2
const BACKSLASH = 3
const NEWLINE = 4
const CLOSER = 5
const SLASH_CHAR = 47
const OPEN_BRACE = 123
const CLOSE_BRACE = 125

const classes = new Uint8Array(128).fill(SYMBOL)
for (let char = 0; char < 128; char++) if (isWordChar(char)) classes[char] = WORD
classes[32] = classes[9] = SPACE
classes[92] = BACKSLASH
classes[10] = NEWLINE
classes[41] = classes[93] = CLOSER

/** The mode after each character in each mode. Braces also change the nesting. */
const next = new Uint8Array(MODES * 128)
for (let mode = 0; mode < MODES; mode++)
  for (let char = 0; char < 128; char++)
    next[mode * 128 + char] = nextMode(mode, classes[char]!, String.fromCharCode(char))

function nextMode(mode: number, kind: number, char: string): number {
  switch (mode) {
    case SLASH:
    case DIVISION:
      if (char === '/') return LINE_COMMENT
      if (char === '*') return BLOCK_COMMENT
      if (mode === SLASH && kind !== NEWLINE) return nextMode(REGEX, kind, char)
      return nextMode(OPERAND, kind, char)
    case OPERAND:
    case VALUE:
      if (kind === SPACE || kind === NEWLINE) return mode
      if (kind === WORD || kind === CLOSER) return VALUE
      if (char === '/') return mode === VALUE ? DIVISION : SLASH
      return char === "'" ? SINGLE : char === '"' ? DOUBLE : char === '`' ? TEMPLATE : OPERAND
    case LINE_COMMENT:
      return kind === NEWLINE ? OPERAND : mode
    case BLOCK_COMMENT:
    case STAR:
      return char === '*' ? STAR : char === '/' && mode === STAR ? OPERAND : BLOCK_COMMENT
    case SINGLE:
    case DOUBLE:
      // A string never crosses a line, so an unclosed one cannot recolor the rest of the file.
      if (kind === NEWLINE || char === (mode === SINGLE ? "'" : '"')) return VALUE
      return kind === BACKSLASH ? mode + 1 : mode
    case SINGLE_ESCAPE:
    case DOUBLE_ESCAPE:
    case TEMPLATE_ESCAPE:
      return mode - 1
    case TEMPLATE:
    case DOLLAR:
      return char === '`'
        ? VALUE
        : char === '$'
          ? DOLLAR
          : kind === BACKSLASH
            ? TEMPLATE_ESCAPE
            : TEMPLATE
    case REGEX:
    case REGEX_CLASS:
      if (kind === NEWLINE) return VALUE
      if (kind === BACKSLASH) return mode + 1
      if (char === '[') return REGEX_CLASS
      if (char === ']') return REGEX
      return char === '/' && mode === REGEX ? VALUE : mode
    default:
      return kind === NEWLINE ? VALUE : mode - 1
  }
}

function step(state: number, char: number): number {
  const mode = state & MODE_MASK
  if (mode === DOLLAR && char === OPEN_BRACE)
    return (enter(state >> MODE_BITS, true) << MODE_BITS) | OPERAND
  if (state > MODE_MASK && mode <= DIVISION && mode !== SLASH) {
    const nesting = state >> MODE_BITS
    if (char === OPEN_BRACE) return (enter(nesting, false) << MODE_BITS) | OPERAND
    if (char === CLOSE_BRACE)
      return (outer[nesting]! << MODE_BITS) | (isTemplateCode[nesting] ? TEMPLATE : OPERAND)
  }
  return (state & ~MODE_MASK) | next[mode * 128 + (char < 128 ? char : 97)]!
}

/** Words that are followed by an operand, although they look like one. */
const BEFORE_OPERAND = new Set(
  'await case delete do else in instanceof new of return throw typeof void yield'.split(' ')
)
const LONGEST_BEFORE_OPERAND = 'instanceof'.length

/** Whether a `/` at `at` follows a word like `return`. */
function isAfterKeyword(text: string, from: number, at: number): boolean {
  let end = at
  while (end > from && isSpace(text.charCodeAt(end - 1))) end--
  let start = end
  while (
    start > from &&
    end - start <= LONGEST_BEFORE_OPERAND &&
    isWordChar(text.charCodeAt(start - 1))
  )
    start--
  return end - start <= LONGEST_BEFORE_OPERAND && BEFORE_OPERAND.has(text.slice(start, end))
}

const slashAfter = (state: number, text: string, from: number, at: number): number =>
  (state & MODE_MASK) === VALUE && isAfterKeyword(text, from, at)
    ? (state & ~MODE_MASK) | SLASH
    : step(state, SLASH_CHAR)

/** Whether a character leaves the state alone, for every mode without a nesting. */
const isStill = new Uint8Array(MODES * 128)
for (let index = 0; index < isStill.length; index++) isStill[index] = +(next[index] === index >> 7)
for (const mode of [OPERAND, VALUE])
  isStill[mode * 128 + OPEN_BRACE] = isStill[mode * 128 + CLOSE_BRACE] = 0

/** The same, but brackets are never still. Reading them is what everything waits for. */
const isQuiet = isStill.map(
  (still, index) => +(still && !'()[]{}'.includes(String.fromCharCode(index & 127)))
)

const lexer: Lexer = {
  advance(text, from, to, state) {
    let base = (state & MODE_MASK) * 128
    for (let at = from; at < to; at++) {
      const char = text.charCodeAt(at)
      if (isStill[base + (char < 128 ? char : 97)]) continue
      state = char === SLASH_CHAR ? slashAfter(state, text, from, at) : step(state, char)
      base = (state & MODE_MASK) * 128
    }
    return state
  },
  findBrackets(text, from, to, state, found, first = from) {
    const codes = bytes
    let base = (state & MODE_MASK) * 128
    for (let start = from; start < to; start += BLOCK_SIZE) {
      const length = readBytes(text, start, Math.min(to, start + BLOCK_SIZE))
      for (let at = 0; at < length; at++) {
        const byte = codes[at]!
        const char = byte < 128 ? byte : 97
        if (isQuiet[base + char]) continue
        const mode = state & MODE_MASK
        const isOpener = char === OPEN_BRACE || char === 40 || char === 91
        if (
          (isOpener || char === CLOSE_BRACE || char === 41 || char === 93) &&
          (mode <= VALUE || mode === DIVISION || (mode === DOLLAR && char === OPEN_BRACE))
        )
          found.add(start - from + at, +!isOpener)
        state = char === SLASH_CHAR ? slashAfter(state, text, first, start + at) : step(state, char)
        base = (state & MODE_MASK) * 128
      }
    }
    return state
  }
}

const KEYWORDS = new Set(
  (
    'abstract as asserts async await break case catch class const continue debugger declare default ' +
    'delete do else enum export extends finally for from function get if implements import in infer ' +
    'instanceof interface is keyof let namespace new of out override private protected public ' +
    'readonly return satisfies set static super switch this throw try type typeof unique using var ' +
    'void while with yield'
  ).split(' ')
)
const CONSTANTS = new Set(['true', 'false', 'null', 'undefined', 'NaN', 'Infinity'])
/** Names of the language only where something follows them on the same line that is no operator. */
const CONTEXTUAL = new Set(
  (
    'abstract as asserts async declare from get infer is keyof namespace of out override readonly ' +
    'satisfies set type unique using'
  ).split(' ')
)
const TYPES = new Set('any bigint boolean never number object string symbol unknown'.split(' '))

const isQuote = (char: number): boolean => char === 34 || char === 39 || char === 96

const DECLARES = /\b(?:const|let|var) $/

function roleOfWord(text: string, from: number, end: number): number {
  const word = text.slice(from, end)
  const follows = endOfSpace(text, end)
  const after = text.charCodeAt(follows)
  const before = text.charCodeAt(from - 1)
  const isMember = before === 46 && text.charCodeAt(from - 2) !== 46
  if (!isMember) {
    if (CONSTANTS.has(word)) return CONSTANT
    if (KEYWORDS.has(word) && after !== 58) {
      if (!CONTEXTUAL.has(word)) return KEYWORD
      // `type Name` and `from 'file'`, but not `type = 1` or `type.name`.
      if (
        isWordChar(after) ||
        isQuote(after) ||
        after === OPEN_BRACE ||
        after === 91 ||
        after === 42
      )
        return KEYWORD
    }
  }
  if (after === 40) return FUNCTION
  if (isMember) return PROPERTY
  const first = text.charCodeAt(from)
  if (first >= 65 && first <= 90 && word !== word.toUpperCase()) return TYPE
  if (after === 58 || (after === 63 && text.charCodeAt(follows + 1) === 58))
    // The type of a variable or first parameter follows its name in the same way.
    return before === 40 || DECLARES.test(text.slice(Math.max(0, from - 6), from)) ? NAME : PROPERTY
  return TYPES.has(word) && before !== 40 ? TYPE : NAME
}

const isOperator = (char: number): boolean =>
  char === 61 || // =
  char === 43 ||
  char === 45 ||
  char === 42 ||
  char === 47 ||
  char === 33 || // !
  char === 60 ||
  char === 62 ||
  char === 38 || // &
  char === 124 || // |
  char === 63 || // ?
  char === 37 ||
  char === 94 ||
  char === 126

const roleOfMode = (mode: number): number =>
  mode === LINE_COMMENT || mode === BLOCK_COMMENT || mode === STAR ? COMMENT : STRING

function tokenize(text: string, state: number, runs: TokenRuns): number {
  const { length } = text
  let at = 0
  while (at < length) {
    const char = text.charCodeAt(at)
    const mode = state & MODE_MASK
    const from = at
    if (mode <= VALUE) {
      if (isWordChar(char)) {
        const isNumber = isDigit(char)
        at = isNumber ? endOfNumber(text, at) : endOfWord(text, at)
        const role = isNumber ? NUMBER : roleOfWord(text, from, at)
        if (role) runs.add(from, at, role)
        state = (state & ~MODE_MASK) | VALUE
        continue
      }
      state = char === SLASH_CHAR ? slashAfter(state, text, 0, at) : step(state, char)
      at++
      const entered = state & MODE_MASK
      // A closing brace can lead back into a template string, which then starts behind it.
      if (entered <= VALUE || char === CLOSE_BRACE) {
        if (isOperator(char)) runs.add(from, at, OPERATOR)
        continue
      }
      if (entered === SLASH || entered === DIVISION) {
        const after = at < length ? step(state, text.charCodeAt(at)) & MODE_MASK : -1
        const isToken = after === LINE_COMMENT || after === BLOCK_COMMENT
        if (!isToken && (entered === DIVISION || after < 0)) {
          runs.add(from, at, OPERATOR)
          // Whatever follows is not part of the operator.
          if (entered === DIVISION && at < length) state = (state & ~MODE_MASK) | OPERAND
          continue
        }
      }
    } else if (mode === DIVISION || mode === SLASH) {
      const after = step(state, char) & MODE_MASK
      if (
        after <= VALUE ||
        (mode === DIVISION && after !== LINE_COMMENT && after !== BLOCK_COMMENT)
      ) {
        state = (state & ~MODE_MASK) | OPERAND
        continue
      }
    }
    // The rest of a string, comment or regular expression, up to where code goes on.
    let role = -1
    while (at < length) {
      state = step(state, text.charCodeAt(at++))
      const now = state & MODE_MASK
      if (role < 0 && now > DIVISION) role = roleOfMode(now)
      if (now <= VALUE) break
    }
    if (role < 0) role = roleOfMode(state & MODE_MASK || mode)
    // The `${` belongs to the code.
    const opensCode = text.charCodeAt(at - 1) === OPEN_BRACE && (state & MODE_MASK) === OPERAND
    if (opensCode && state > MODE_MASK && isTemplateCode[state >> MODE_BITS] && at - from >= 2) {
      runs.add(from, at - 2, STRING)
      continue
    }
    if ((state & MODE_MASK) === VALUE && role === STRING && text.charCodeAt(at - 1) === SLASH_CHAR)
      at = endOfWord(text, at)
    runs.add(from, at, role)
  }
  return step(state, 10)
}

export const javascript: Language = {
  ...lexer,
  isBlockComment: state => {
    const mode = state & MODE_MASK
    return mode === BLOCK_COMMENT || mode === STAR
  },
  name: 'JavaScript',
  lineComment: '//',
  blockComment: ['/*', '*/'],
  pairs: '(){}[]""\'\'``',
  tokenize
}
