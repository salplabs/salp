import { ExternalTokenizer } from '@lezer/lr'
import { BlockComment, LineComment } from './jsoncParser.terms'

const slash = '/'.charCodeAt(0)
const star = '*'.charCodeAt(0)
const lineFeed = '\n'.charCodeAt(0)
const carriageReturn = '\r'.charCodeAt(0)

/**
 * JSONC comments are skipped by the grammar. Scanning them externally lets
 * block comments run across lines and consume an unterminated comment through
 * EOF without allowing comment contents to be tokenized as JSON.
 */
export const comments = new ExternalTokenizer(input => {
  if (input.next !== slash) return

  const next = input.peek(1)
  if (next === slash) {
    input.advance(2)
    while (input.next !== -1 && input.next !== lineFeed && input.next !== carriageReturn) {
      input.advance()
    }
    input.acceptToken(LineComment)
    return
  }

  if (next !== star) return

  input.advance(2)
  while (input.next !== -1) {
    if (input.next === star && input.peek(1) === slash) {
      input.advance(2)
      break
    }
    input.advance()
  }
  input.acceptToken(BlockComment)
})
