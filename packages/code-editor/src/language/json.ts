import type { Language } from './language'
import { createTableLexer } from './table'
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

const QUOTE = 34
const ASTERISK = 42
const SLASH_CHAR = 47
const BACKSLASH = 92

const lexer = createTableLexer({
  classes: ['"', '/', '*', '\\', '\n'],
  // prettier-ignore
  next: [
    // CODE     SLASH          IN_STRING  ESCAPE     LINE_COMMENT  BLOCK_COMMENT  STAR
    [CODE,      CODE,          IN_STRING, IN_STRING, LINE_COMMENT, BLOCK_COMMENT, BLOCK_COMMENT],
    [IN_STRING, IN_STRING,     CODE,      IN_STRING, LINE_COMMENT, BLOCK_COMMENT, BLOCK_COMMENT], // "
    [SLASH,     LINE_COMMENT,  IN_STRING, IN_STRING, LINE_COMMENT, BLOCK_COMMENT, CODE],          // /
    [CODE,      BLOCK_COMMENT, IN_STRING, IN_STRING, LINE_COMMENT, STAR,          STAR],          // *
    [CODE,      CODE,          ESCAPE,    IN_STRING, LINE_COMMENT, BLOCK_COMMENT, BLOCK_COMMENT], // backslash
    // A string never crosses a line, so an unclosed one cannot recolor the rest of the file.
    [CODE,      CODE,          CODE,      CODE,      CODE,         BLOCK_COMMENT, BLOCK_COMMENT]  // newline
  ],
  lineCrossing: ['/*', '*/'],
  brackets: { states: [CODE], pairs: '{}[]' }
})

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
export const json: Language = {
  ...lexer,
  isBlockComment: state => state === BLOCK_COMMENT || state === STAR,
  name: 'JSON',
  lineComment: '//',
  blockComment: ['/*', '*/'],
  pairs: '{}[]""',
  tokenize
}

/** The state after `text`, for tests and callers without a text tree. */
export const jsonStateAfter = (text: string, state = CODE) =>
  json.advance(text, 0, text.length, state)
