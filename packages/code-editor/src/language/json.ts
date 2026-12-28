import { packFlow, stateAfter, type Flow } from '../text/flow'
import type { Language } from './language'
import { COMMENT, CONSTANT, NUMBER, PROPERTY, STRING, type TokenRuns } from './tokens'

const CODE = 0
/** After a `/` that may start a comment. */
const SLASH = 1
const IN_STRING = 2
const ESCAPE = 3
const LINE_COMMENT = 4
const BLOCK_COMMENT = 5
/** After a `*` that may end a block comment. */
const STAR = 6
const STATE_COUNT = 7

const NEWLINE = 10
const QUOTE = 34
const ASTERISK = 42
const SLASH_CHAR = 47
const BACKSLASH = 92

/** The characters that matter to the lexer; it treats all others alike. */
const OTHER = 0
const classes = new Uint8Array(128)
classes[QUOTE] = 1
classes[SLASH_CHAR] = 2
classes[ASTERISK] = 3
classes[BACKSLASH] = 4
classes[NEWLINE] = 5

/** The next state for each class, with one row of eight states per class. */
// prettier-ignore
const NEXT_STATE = new Uint8Array([
  // CODE   SLASH          IN_STRING  ESCAPE  LINE_COMMENT  BLOCK_COMMENT  STAR
  CODE,     CODE,          IN_STRING, IN_STRING, LINE_COMMENT, BLOCK_COMMENT, BLOCK_COMMENT, 0, // other
  IN_STRING,   IN_STRING,        CODE,   IN_STRING, LINE_COMMENT, BLOCK_COMMENT, BLOCK_COMMENT, 0, // "
  SLASH,    LINE_COMMENT,  IN_STRING, IN_STRING, LINE_COMMENT, BLOCK_COMMENT, CODE,          0, // /
  CODE,     BLOCK_COMMENT, IN_STRING, IN_STRING, LINE_COMMENT, STAR,          STAR,          0, // *
  CODE,     CODE,          ESCAPE, IN_STRING, LINE_COMMENT, BLOCK_COMMENT, BLOCK_COMMENT, 0, // backslash
  // A string never crosses a line, so an unclosed one cannot recolor the rest of the file.
  CODE,     CODE,          CODE,   CODE,   CODE,         BLOCK_COMMENT, BLOCK_COMMENT, 0  // newline
])

/** Where the lexer is now for each state it could have started in. Reused by every scan. */
const ends = new Uint8Array(STATE_COUNT)
/** The distinct values of `ends`, and for each start state which of them it is at. */
const states = new Uint8Array(STATE_COUNT)
const origins = new Uint8Array(STATE_COUNT)

/** Finds the distinct states among `ends`. States that met are followed only once. */
function gatherStates(): number {
  let count = 0
  for (let start = 0; start < STATE_COUNT; start++) {
    const state = ends[start]!
    let index = 0
    while (index < count && states[index] !== state) index++
    if (index === count) states[count++] = state
    origins[start] = index
  }
  return count
}

/** Runs the lexer over a part of the text, for every start state at once. */
function run(text: string, from: number, to: number): void {
  let count = gatherStates()
  let previous = -1
  for (let at = from; at < to; at++) {
    const char = text.charCodeAt(at)
    const kind = char < 128 ? classes[char]! : OTHER
    // A second ordinary character in a row changes nothing.
    if (kind === OTHER && previous === OTHER) continue
    previous = kind
    let meets = false
    for (let index = 0; index < count; index++) {
      const next = NEXT_STATE[kind * 8 + states[index]!]!
      states[index] = next
      for (let other = 0; other < index; other++) if (states[other] === next) meets = true
    }
    if (meets) {
      for (let start = 0; start < STATE_COUNT; start++) ends[start] = states[origins[start]!]!
      count = gatherStates()
    }
  }
  for (let start = 0; start < STATE_COUNT; start++) ends[start] = states[origins[start]!]!
}

function scan(text: string): Flow {
  for (let state = 0; state < STATE_COUNT; state++) ends[state] = state
  const firstBreak = text.indexOf('\n')
  // At a line start, the lexer is either in code or in a block comment. Only comment markers can
  // change which one, so all lines between the first and the last can be skipped without them.
  if (firstBreak !== -1 && !text.includes('/*') && !text.includes('*/')) {
    run(text, 0, firstBreak + 1)
    run(text, text.lastIndexOf('\n') + 1, text.length)
  } else run(text, 0, text.length)
  return packFlow(ends)
}

/** What a character in code can start: nothing, a string, a comment or a bracket. */
const starts = new Uint8Array(128)
starts[QUOTE] = starts[SLASH_CHAR] = 1
starts[123] = starts[91] = 2
starts[125] = starts[93] = 3

function findBrackets(
  text: string,
  from: number,
  to: number,
  state: number,
  found: Uint16Array
): number {
  let count = 0
  let at = from
  while (at < to) {
    if (state === IN_STRING) {
      let char = 0
      while (at < to && (char = text.charCodeAt(at)) !== QUOTE) {
        if (char === NEWLINE || char === BACKSLASH) break
        at++
      }
      if (at < to) state = char === BACKSLASH ? ESCAPE : CODE
    } else if (state === CODE) {
      let start = 0
      while (at < to) {
        const char = text.charCodeAt(at)
        if (char < 128 && (start = starts[char]!)) break
        at++
      }
      if (start > 1) found[count++] = ((at - from) << 1) | (start & 1)
      else if (start) state = text.charCodeAt(at) === QUOTE ? IN_STRING : SLASH
    } else {
      const char = text.charCodeAt(at)
      state = NEXT_STATE[(char < 128 ? classes[char]! : OTHER) * 8 + state]!
    }
    at++
  }
  return count
}

const COLON = 58
/** Characters of numbers, `true`, `false`, `null` and words that are not valid JSON. */
const isWord = (char: number) =>
  (char >= 48 && char <= 57) ||
  (char >= 97 && char <= 122) ||
  (char >= 65 && char <= 90) ||
  char === 45 ||
  char === 43 ||
  char === 46 ||
  char === 95

const isDigit = (char: number) => char >= 48 && char <= 57

function isKey(text: string, end: number): boolean {
  let char = text.charCodeAt(end)
  while (char === 32 || char === 9) char = text.charCodeAt(++end)
  return char === COLON
}

function endOfString(text: string, from: number): number {
  for (let at = from; at < text.length; at++) {
    const char = text.charCodeAt(at)
    if (char === BACKSLASH) at++
    else if (char === QUOTE) return at + 1
  }
  return text.length
}

function tokenize(text: string, state: number, runs: TokenRuns): number {
  let at = 0
  let nextLine = CODE
  const finish = (to: number, role: number) => {
    runs.add(at, to, role)
    at = to
  }
  const finishString = (contentFrom: number) => {
    const end = endOfString(text, contentFrom)
    finish(end, isKey(text, end) ? PROPERTY : STRING)
  }
  const finishBlockComment = (contentFrom: number) => {
    const end = text.indexOf('*/', contentFrom)
    if (end === -1) nextLine = BLOCK_COMMENT
    finish(end === -1 ? text.length : end + 2, COMMENT)
  }

  const first = text.charCodeAt(0)
  if (state === IN_STRING) finishString(0)
  else if (state === ESCAPE) finishString(1)
  else if (state === LINE_COMMENT || (state === SLASH && first === SLASH_CHAR))
    finish(text.length, COMMENT)
  else if (state === STAR && first === SLASH_CHAR) finish(1, COMMENT)
  else if (state === BLOCK_COMMENT || state === STAR || (state === SLASH && first === ASTERISK))
    finishBlockComment(0)

  while (at < text.length) {
    const char = text.charCodeAt(at)
    if (char === QUOTE) finishString(at + 1)
    else if (char === SLASH_CHAR && text.charCodeAt(at + 1) === SLASH_CHAR)
      finish(text.length, COMMENT)
    else if (char === SLASH_CHAR && text.charCodeAt(at + 1) === ASTERISK) finishBlockComment(at + 2)
    else if (isWord(char)) {
      let end = at + 1
      while (end < text.length && isWord(text.charCodeAt(end))) end++
      const isNumber = isDigit(char) || (char < 48 && isDigit(text.charCodeAt(at + 1)))
      finish(end, isNumber ? NUMBER : CONSTANT)
    } else at++
  }
  return nextLine
}

/** JSON with comments, as Minecraft reads it. */
export const json: Language = { name: 'JSON', lineComment: '//', scan, findBrackets, tokenize }

/** The state after `text`, for tests and callers without a text tree. */
export const jsonStateAfter = (text: string, state = CODE) => stateAfter(scan(text), state)
