import { packFlow, stateAfter, type Flow } from '../text/flow'
import type { EmitToken, Language, TokenRole } from './language'

const CODE = 0
/** After a `/` that may start a comment. */
const SLASH = 1
const STRING = 2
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
  // CODE   SLASH          STRING  ESCAPE  LINE_COMMENT  BLOCK_COMMENT  STAR
  CODE,     CODE,          STRING, STRING, LINE_COMMENT, BLOCK_COMMENT, BLOCK_COMMENT, 0, // other
  STRING,   STRING,        CODE,   STRING, LINE_COMMENT, BLOCK_COMMENT, BLOCK_COMMENT, 0, // "
  SLASH,    LINE_COMMENT,  STRING, STRING, LINE_COMMENT, BLOCK_COMMENT, CODE,          0, // /
  CODE,     BLOCK_COMMENT, STRING, STRING, LINE_COMMENT, STAR,          STAR,          0, // *
  CODE,     CODE,          ESCAPE, STRING, LINE_COMMENT, BLOCK_COMMENT, BLOCK_COMMENT, 0, // backslash
  // A string never crosses a line, so an unclosed one cannot recolor the rest of the file.
  CODE,     CODE,          CODE,   CODE,   CODE,         BLOCK_COMMENT, BLOCK_COMMENT, 0  // newline
])

/** Runs the lexer from every state at once. States that meet are followed only once. */
function run(text: string, from: number, to: number, ends: number[]): void {
  let states = [...new Set(ends)]
  let origins = ends.map(state => states.indexOf(state))
  let previous = -1
  for (let at = from; at < to; at++) {
    const char = text.charCodeAt(at)
    const kind = char < 128 ? classes[char]! : OTHER
    // A second ordinary character in a row changes nothing.
    if (kind === OTHER && previous === OTHER) continue
    previous = kind
    let meets = false
    for (let index = 0; index < states.length; index++) {
      const next = NEXT_STATE[kind * 8 + states[index]!]!
      states[index] = next
      for (let other = 0; other < index; other++) meets ||= states[other] === next
    }
    if (meets) {
      const distinct = [...new Set(states)]
      origins = origins.map(origin => distinct.indexOf(states[origin]!))
      states = distinct
    }
  }
  for (let state = 0; state < ends.length; state++) ends[state] = states[origins[state]!]!
}

function scan(text: string): Flow {
  const ends = Array.from({ length: STATE_COUNT }, (_, state) => state)
  const firstBreak = text.indexOf('\n')
  // At a line start, the lexer is either in code or in a block comment. Only comment markers can
  // change which one, so all lines between the first and the last can be skipped without them.
  if (firstBreak !== -1 && !text.includes('/*') && !text.includes('*/')) {
    run(text, 0, firstBreak + 1, ends)
    run(text, text.lastIndexOf('\n') + 1, text.length, ends)
  } else run(text, 0, text.length, ends)
  return packFlow(ends)
}

const WORD = /[-+.\w]+/y
const NUMBER = /^[-+]?(?:\d|\.\d)/
const AFTER_KEY = /[ \t]*:/y

function endOfString(text: string, from: number): number {
  for (let at = from; at < text.length; at++) {
    const char = text.charCodeAt(at)
    if (char === BACKSLASH) at++
    else if (char === QUOTE) return at + 1
  }
  return text.length
}

function tokenize(text: string, state: number, emit: EmitToken): void {
  let at = 0
  const finish = (to: number, role: TokenRole) => {
    if (to > at) emit(at, to, role)
    at = to
  }
  const finishString = (contentFrom: number) => {
    const end = endOfString(text, contentFrom)
    AFTER_KEY.lastIndex = end
    finish(end, AFTER_KEY.test(text) ? 'property' : 'string')
  }
  const finishBlockComment = (contentFrom: number) => {
    const end = text.indexOf('*/', contentFrom)
    finish(end === -1 ? text.length : end + 2, 'comment')
  }

  const first = text.charCodeAt(0)
  if (state === STRING) finishString(0)
  else if (state === ESCAPE) finishString(1)
  else if (state === LINE_COMMENT || (state === SLASH && first === SLASH_CHAR))
    return finish(text.length, 'comment')
  else if (state === STAR && first === SLASH_CHAR) finish(1, 'comment')
  else if (state === BLOCK_COMMENT || state === STAR || (state === SLASH && first === ASTERISK))
    finishBlockComment(0)

  while (at < text.length) {
    const char = text.charCodeAt(at)
    if (char === QUOTE) finishString(at + 1)
    else if (char === SLASH_CHAR && text.charCodeAt(at + 1) === SLASH_CHAR)
      return finish(text.length, 'comment')
    else if (char === SLASH_CHAR && text.charCodeAt(at + 1) === ASTERISK) finishBlockComment(at + 2)
    else {
      WORD.lastIndex = at
      const word = WORD.exec(text)?.[0]
      if (word) finish(at + word.length, NUMBER.test(word) ? 'number' : 'constant')
      else at++
    }
  }
}

/** JSON with comments, as Minecraft reads it. */
export const json: Language = { name: 'JSON', lineComment: '//', scan, tokenize }

/** The state after `text`, for tests and callers without a text tree. */
export const jsonStateAfter = (text: string, state = CODE) => stateAfter(scan(text), state)
