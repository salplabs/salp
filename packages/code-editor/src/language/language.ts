import type { BracketFinder } from '../text/brackets'
import { scanNothing, type FlowScanner } from '../text/flow'
import type { TokenRuns } from './tokens'

export interface Language {
  readonly name: string
  readonly lineComment?: string
  /** Maintains the lexer state in the text tree. */
  readonly scan: FlowScanner
  readonly findBrackets?: BracketFinder
  /**
   * Adds the tokens in part of a line. `state` is the lexer state where the part starts, which can
   * be in the middle of a token. Returns the state at the start of the next line, provided that the
   * part goes to the end of its line.
   */
  tokenize(text: string, state: number, runs: TokenRuns): number
}

export const plainText: Language = {
  name: 'Plain text',
  scan: scanNothing,
  tokenize: () => 0
}
