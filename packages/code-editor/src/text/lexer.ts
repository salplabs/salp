import { UNCHANGED, type Flow } from './flow'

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
   * Finds the brackets between two offsets, but not those in strings and comments. Writes how far
   * each is from the start to `found`, times two, plus one for those that close. Returns their
   * number.
   */
  readonly findBrackets?: BracketFinder
}

export type BracketFinder = (
  text: string,
  from: number,
  to: number,
  state: number,
  found: Uint16Array
) => number

/** For text that looks the same everywhere. */
export const noLexer: Lexer = {
  advance: (_text, _from, _to, state) => state,
  scan: () => UNCHANGED
}
