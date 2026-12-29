import { withContext } from './context'
import type { Language } from './language'
import { createTableLexer } from './table'
import { COMMENT, KEYWORD, NUMBER, PROPERTY, STRING, type TokenRuns } from './tokens'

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

/** Behind the comment whose content starts at `from`, or -1 if it goes on in the next line. */
function endOfComment(text: string, from: number): number {
  const end = text.indexOf('*/', from)
  return end === -1 ? -1 : end + 2
}

function tokenize(text: string, state: number, runs: TokenRuns): number {
  const { length } = text
  let at = 0
  // What the text starts in the middle of.
  if (state !== CODE) {
    const first = text.charCodeAt(0)
    if (state === IN_STRING || state === ESCAPE) {
      at = endOfString(text, state === ESCAPE ? 1 : 0)
      runs.add(0, at, isKey(text, at) ? PROPERTY : STRING)
    } else if (state === LINE_COMMENT || (state === SLASH && first === SLASH_CHAR)) {
      at = length
      runs.add(0, at, COMMENT)
    } else if (state !== SLASH || first === ASTERISK) {
      // A star completing an opener cannot also start the closing delimiter.
      const end =
        state === STAR && first === SLASH_CHAR ? 1 : endOfComment(text, state === SLASH ? 1 : 0)
      at = end < 0 ? length : end
      runs.add(0, at, COMMENT)
      if (end < 0) return BLOCK_COMMENT
    }
  }
  while (at < length) {
    const char = text.charCodeAt(at)
    let to: number
    let role: number
    if (char === QUOTE) {
      to = endOfString(text, at + 1)
      role = isKey(text, to) ? PROPERTY : STRING
    } else if (isWord(char)) {
      to = at + 1
      while (to < length && isWord(text.charCodeAt(to))) to++
      role = isDigit(char) || (char < 48 && isDigit(text.charCodeAt(at + 1))) ? NUMBER : KEYWORD
    } else if (char === SLASH_CHAR && text.charCodeAt(at + 1) === SLASH_CHAR) {
      to = length
      role = COMMENT
    } else if (char === SLASH_CHAR && text.charCodeAt(at + 1) === ASTERISK) {
      to = endOfComment(text, at + 2)
      role = COMMENT
      if (to < 0) {
        runs.add(at, length, COMMENT)
        return BLOCK_COMMENT
      }
    } else {
      at++
      continue
    }
    runs.add(at, to, role)
    at = to
  }
  return CODE
}

/** JSON with comments, as Minecraft reads it. */
export const json: Language = {
  ...lexer,
  isBlockComment: state => state === BLOCK_COMMENT || state === STAR,
  name: 'JSON',
  lineComment: '//',
  blockComment: ['/*', '*/'],
  pairs: '{}[]""',
  tokenize: withContext(tokenize)
}

/** The state after `text`, for tests and callers without a text tree. */
export const jsonStateAfter = (text: string, state = CODE) =>
  json.advance(text, 0, text.length, state)
