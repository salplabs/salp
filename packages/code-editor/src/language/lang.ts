import type { Language } from './language'
import { createTableLexer } from './table'
import { COMMENT, OPERATOR, PROPERTY, STRING, type TokenRuns } from './tokens'
import { endOfSpace } from './words'

/** Before the first character of a line that is not a space. */
const START = 0
const SLASH = 1
const KEY = 2
const VALUE = 3
/** After a tab in a value, which starts a comment if a `#` follows. */
const TAB = 4
const IN_COMMENT = 5

const lexer = createTableLexer({
  classes: ['/', '#', '=', ' ', '\t', '\n'],
  // prettier-ignore
  next: [
    // START     SLASH       KEY    VALUE  TAB         IN_COMMENT
    [KEY,        KEY,        KEY,   VALUE, VALUE,      IN_COMMENT],
    [SLASH,      IN_COMMENT, KEY,   VALUE, VALUE,      IN_COMMENT], // /
    [IN_COMMENT, KEY,        KEY,   VALUE, IN_COMMENT, IN_COMMENT], // #
    [VALUE,      VALUE,      VALUE, VALUE, VALUE,      IN_COMMENT], // =
    [START,      KEY,        KEY,   VALUE, VALUE,      IN_COMMENT], // space
    [START,      KEY,        KEY,   TAB,   TAB,        IN_COMMENT], // tab
    [START,      START,      START, START, START,      START]       // newline
  ],
  lineCrossing: []
})

function tokenize(text: string, state: number, runs: TokenRuns): number {
  let at = 0
  if (state <= KEY) {
    if (state === START) at = endOfSpace(text, 0)
    const rest = state === SLASH ? 1 : 2
    const isSlashes = text.startsWith(rest === 1 ? '/' : '//', at)
    if (state !== KEY && ((state === START && text.charCodeAt(at) === 35) || isSlashes))
      state = IN_COMMENT
    else {
      const equals = text.indexOf('=', at)
      const end = equals < 0 ? text.length : equals
      runs.add(at, end, PROPERTY)
      if (equals >= 0) runs.add(end, end + 1, OPERATOR)
      at = Math.min(text.length, end + 1)
      state = VALUE
    }
  }
  if (state === VALUE || state === TAB) {
    const isComment = state === TAB && text.charCodeAt(0) === 35
    const comment = isComment ? 0 : text.indexOf('\t#', at)
    runs.add(at, comment < 0 ? text.length : comment, STRING)
    if (comment < 0) return START
    at = comment
  }
  runs.add(at, text.length, COMMENT)
  return START
}

/** Bedrock's translations: a key, an equals sign and the text. */
export const lang: Language = { ...lexer, name: 'Language file', lineComment: '#', tokenize }
