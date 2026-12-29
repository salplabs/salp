import { noLexer, type Lexer } from '../text/lexer'
import type { Replacement, SelectionRange } from '../model/selection'
import type { Text } from '../text/text'
import type { TokenRuns } from './tokens'

/** Location of the rendered substring in its logical line and document. */
export interface LinePart {
  readonly start: number
  readonly length: number
  readonly from: number
}

export interface Language extends Lexer {
  /** Number of finite states, including the initial state zero. */
  readonly stateCount?: number
  readonly name: string
  readonly lineComment?: string
  readonly blockComment?: readonly [open: string, close: string]
  isBlockComment?(state: number): boolean
  /** Brackets and quotes that are closed when they are typed, each followed by its closing one. */
  readonly pairs?: string
  /** What one level of indentation is, if the language does not leave that to the project. */
  readonly indentUnit?: string
  /**
   * What Enter does at a caret or selection, or null for the usual new line. `isSmart` is false when
   * the user asks for nothing but a new line, with Shift.
   */
  newline?(text: Text, range: SelectionRange, unit: string, isSmart: boolean): Replacement | null
  /**
   * Adds the tokens in part of a line. `state` is the lexer state where the part starts, which can
   * be in the middle of a token. Returns the state at the start of the next line, provided that the
   * part goes to the end of its line.
   */
  tokenize(text: string, state: number, runs: TokenRuns, document?: Text, part?: LinePart): number
}

export const plainText: Language = {
  ...noLexer,
  name: 'Plain text',
  pairs: '(){}[]""',
  tokenize: () => 0
}
