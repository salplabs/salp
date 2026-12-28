import { noLexer, type Lexer } from '../text/lexer'
import type { TokenRuns } from './tokens'

export interface Language extends Lexer {
  readonly name: string
  readonly lineComment?: string
  readonly blockComment?: readonly [open: string, close: string]
  /** Brackets and quotes that are closed when they are typed, each followed by its closing one. */
  readonly pairs?: string
  /**
   * Adds the tokens in part of a line. `state` is the lexer state where the part starts, which can
   * be in the middle of a token. Returns the state at the start of the next line, provided that the
   * part goes to the end of its line.
   */
  tokenize(text: string, state: number, runs: TokenRuns): number
}

export const plainText: Language = {
  ...noLexer,
  name: 'Plain text',
  pairs: '(){}[]""',
  tokenize: () => 0
}
