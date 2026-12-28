import type { Language } from './language'
import { createTableLexer } from './table'
import {
  COMMENT,
  CONSTANT,
  KEYWORD,
  NUMBER,
  OPERATOR,
  PROPERTY,
  STRING,
  TYPE,
  type TokenRuns
} from './tokens'
import { endOfNumber, endOfSpace, endOfWord, isDigit, isSpace, isWordChar } from './words'

/** Before the first character of a line that is not a space. */
const START = 0
const CODE = 1
const IN_STRING = 2
const ESCAPE = 3
const IN_COMMENT = 4

const lexer = createTableLexer({
  classes: ['"', '#', '\\', ' \t', '\n'],
  // prettier-ignore
  next: [
    // START      CODE       IN_STRING  ESCAPE     IN_COMMENT
    [CODE,        CODE,      IN_STRING, IN_STRING, IN_COMMENT],
    [IN_STRING,   IN_STRING, CODE,      IN_STRING, IN_COMMENT], // "
    [IN_COMMENT,  CODE,      IN_STRING, IN_STRING, IN_COMMENT], // #
    [CODE,        CODE,      ESCAPE,    IN_STRING, IN_COMMENT], // backslash
    [START,       CODE,      IN_STRING, IN_STRING, IN_COMMENT], // space
    [START,       START,     START,     START,     START]       // newline
  ],
  lineCrossing: [],
  brackets: { states: [START, CODE], pairs: '{}[]' }
})

const QUOTE = 34

function endOfString(text: string, at: number): number {
  for (; at < text.length; at++) {
    const char = text.charCodeAt(at)
    if (char === 92) at++
    else if (char === QUOTE) return at + 1
  }
  return text.length
}

function tokenize(text: string, state: number, runs: TokenRuns): number {
  const { length } = text
  let at = 0
  // A command starts the line, and follows `run` in `execute`.
  let isCommand = state === START
  if (state === IN_STRING || state === ESCAPE) {
    at = endOfString(text, state === ESCAPE ? 1 : 0)
    runs.add(0, at, STRING)
  } else {
    if (state === START) at = endOfSpace(text, 0)
    if (state === IN_COMMENT || (state === START && text.charCodeAt(at) === 35)) {
      runs.add(at, length, COMMENT)
      return START
    }
  }
  while (at < length) {
    const from = at
    const char = text.charCodeAt(at)
    if (isSpace(char)) {
      at++
      continue
    }
    if (char === QUOTE) {
      at = endOfString(text, at + 1)
      // A key in JSON text.
      runs.add(from, at, text.charCodeAt(endOfSpace(text, at)) === 58 ? PROPERTY : STRING)
    } else if (char === 64) {
      at = endOfWord(text, at + 1)
      runs.add(from, at, TYPE)
    } else if (isDigit(char)) {
      at = endOfNumber(text, at)
      runs.add(from, at, NUMBER)
    } else if (isWordChar(char)) {
      at = endOfWord(text, at)
      if (isCommand) {
        runs.add(from, at, KEYWORD)
        isCommand = false
        continue
      }
      const word = text.slice(from, at)
      if (word === 'run') {
        runs.add(from, at, KEYWORD)
        isCommand = true
        continue
      }
      if (text.charCodeAt(at) === 61) runs.add(from, at, PROPERTY)
      else if (word === 'true' || word === 'false') runs.add(from, at, CONSTANT)
    } else {
      at++
      // Coordinates relative to the entity: `~`, `~-1` and `^2`.
      if (char === 126 || char === 94) runs.add(from, at, NUMBER)
      else if (char === 45 && isDigit(text.charCodeAt(at))) {
        at = endOfNumber(text, at)
        runs.add(from, at, NUMBER)
      } else if (char === 61 || char === 33 || char === 60 || char === 62)
        runs.add(from, at, OPERATOR)
      // Commands may start with a slash.
      if (char === 47) continue
    }
    isCommand = false
  }
  return START
}

export const mcfunction: Language = {
  ...lexer,
  name: 'Minecraft function',
  lineComment: '#',
  pairs: '{}[]""',
  tokenize
}
