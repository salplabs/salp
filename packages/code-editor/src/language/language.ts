import { scanNothing, type FlowScanner } from '../text/flow'
import type { TokenRuns } from './tokens'

export interface Language {
  readonly name: string
  readonly lineComment?: string
  /** Maintains the lexer state in the text tree. */
  readonly scan: FlowScanner
  /**
   * Adds the tokens in part of a line. `state` is the lexer state where the part starts, which can
   * be in the middle of a token.
   */
  tokenize(text: string, state: number, runs: TokenRuns): void
}

export const plainText: Language = {
  name: 'Plain text',
  scan: scanNothing,
  tokenize() {}
}
