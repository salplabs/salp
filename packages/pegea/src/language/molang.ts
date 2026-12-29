import { withContext } from './context'
import type { Language } from './language'
import { createTableLexer } from './table'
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
import { endOfNumber, endOfSpace, endOfWord, isDigit, isWordChar } from './words'

const CODE = 0
const SLASH = 1
const IN_STRING = 2
const IN_COMMENT = 3

const lexer = createTableLexer({
  classes: ["'", '/', '\n'],
  // prettier-ignore
  next: [
    // CODE     SLASH       IN_STRING  IN_COMMENT
    [CODE,      CODE,       IN_STRING, IN_COMMENT],
    [IN_STRING, IN_STRING,  CODE,      IN_COMMENT], // '
    [SLASH,     IN_COMMENT, IN_STRING, IN_COMMENT], // /
    [CODE,      CODE,       CODE,      CODE]        // newline
  ],
  lineCrossing: [],
  brackets: { states: [CODE, SLASH], pairs: '{}[]()' }
})

const NAMESPACES = new Set(
  'query q variable v temp t context c math geometry material texture array'.split(' ')
)
const KEYWORDS = new Set(['return', 'loop', 'for_each', 'break', 'continue', 'this'])
const DOT = 46
const OPERATORS = '=-+*/<>!?:&|'

function tokenize(text: string, state: number, runs: TokenRuns): number {
  const { length } = text
  let at = 0
  let isMember = false
  if (state === IN_COMMENT || (state === SLASH && text.charCodeAt(0) === 47)) {
    runs.add(0, length, COMMENT)
    return CODE
  }
  while (at < length) {
    const from = at
    const char = text.charCodeAt(at)
    if (char === 39 || (at === 0 && state === IN_STRING)) {
      const end = text.indexOf("'", char === 39 && state !== IN_STRING ? at + 1 : at)
      at = end < 0 ? length : end + 1
      state = CODE
      runs.add(from, at, STRING)
    } else if (isDigit(char)) {
      at = endOfNumber(text, at)
      runs.add(from, at, NUMBER)
    } else if (isWordChar(char)) {
      at = endOfWord(text, at)
      const word = text.slice(from, at).toLowerCase()
      // `math.sin(…)` reads as a call, `variable.x` as a member.
      if (isMember)
        runs.add(from, at, text.charCodeAt(endOfSpace(text, at)) === 40 ? FUNCTION : PROPERTY)
      else if (text.charCodeAt(at) === DOT && NAMESPACES.has(word)) runs.add(from, at, TYPE)
      else if (KEYWORDS.has(word)) runs.add(from, at, KEYWORD)
      else runs.add(from, at, word === 'true' || word === 'false' ? CONSTANT : NAME)
      isMember = text.charCodeAt(at) === DOT
      if (isMember) at++
      continue
    } else if (char === 47 && text.charCodeAt(at + 1) === 47) {
      at = length
      runs.add(from, at, COMMENT)
    } else {
      at++
      if (OPERATORS.includes(text[from]!)) runs.add(from, at, OPERATOR)
      if (char === 32) continue
    }
    isMember = false
  }
  return CODE
}

export const molang: Language = {
  ...lexer,
  name: 'Molang',
  lineComment: '//',
  pairs: "(){}[]''",
  tokenize: withContext(tokenize)
}
