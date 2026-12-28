import { UNCHANGED, type Flow } from './flow'
import type { BracketList } from './reading'

/**
 * Reads text from left to right and remembers one integer, its state. The text tree knows that
 * state for any position. A lexer may be asked to stop and continue anywhere, even inside a token.
 */
export interface Lexer {
  /** The state after a part of `text` that starts in `state`. */
  advance(text: string, from: number, to: number, state: number): number
  /**
   * What `advance` does for all states at once, for lexers with at most eight. Then even the last
   * line of a huge file follows an edit at no cost. Without it, an edit that changes the state of
   * what follows makes the text up to the lines on screen be read again.
   */
  readonly scan?: (text: string) => Flow
  /**
   * Does what `advance` does, and adds the brackets on the way to `found`, but not those in strings
   * and comments. `first` is where the text starts that a lexer may look back at.
   */
  readonly findBrackets?: BracketFinder
  /**
   * Does what `findBrackets` does for a block of text, but only calls `setSum`. Files are read with
   * it in the background, so it should be fast.
   */
  readonly sumBrackets?: (block: string, state: number) => number
}

export type BracketFinder = (
  text: string,
  from: number,
  to: number,
  state: number,
  found: BracketList,
  first?: number
) => number

/** For text that looks the same everywhere. */
export const noLexer: Lexer = {
  advance: (_text, _from, _to, state) => state,
  scan: () => UNCHANGED
}
