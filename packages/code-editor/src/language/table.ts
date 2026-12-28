import { packFlow, type Flow } from '../text/flow'
import type { Lexer } from '../text/lexer'
import { BLOCK_SIZE, setSum, type BracketList } from '../text/reading'

const STATES = 8
/** Characters above this one all belong to class 0. */
const KNOWN_CHARS = 128

/** A block of text as UTF-8, whose bytes are much faster to read than the characters of a string. */
const bytes = new Uint8Array(BLOCK_SIZE * 3)
const encoder = new TextEncoder()

export interface TableOptions {
  /** The characters of each class but the first, which has all other characters. */
  readonly classes: readonly string[]
  /**
   * The next state for each class, one row per class, starting with the first. A second character of
   * class 0 in a row must not change anything.
   */
  readonly next: readonly (readonly number[])[]
  /**
   * Only text with one of these can make a line start in another state than the line before it.
   * Others are skipped, which makes large files open fast.
   */
  readonly lineCrossing: readonly string[]
  /** States in which brackets count, and which ones. */
  readonly brackets?: { readonly states: readonly number[]; readonly pairs: string }
}

/** Creates a lexer from a table of states, of which there are at most eight. */
export function createTableLexer({
  classes: characters,
  next: rows,
  lineCrossing,
  brackets
}: TableOptions): Lexer {
  const stateCount = rows[0]!.length
  const classes = new Uint8Array(KNOWN_CHARS)
  characters.forEach((members, index) => {
    for (let at = 0; at < members.length; at++) classes[members.charCodeAt(at)] = index + 1
  })
  const next = new Uint8Array(rows.length * STATES)
  rows.forEach((row, kind) => next.set(row, kind * STATES))
  /** For each state and character: 0 if nothing happens, 1 for a new state, or 2 and 3 for brackets. */
  const events = new Uint8Array(STATES * KNOWN_CHARS)
  for (let state = 0; state < stateCount; state++) {
    for (let char = 0; char < KNOWN_CHARS; char++)
      if (next[classes[char]! * STATES + state] !== state) events[state * KNOWN_CHARS + char] = 1
    if (brackets?.states.includes(state))
      for (let at = 0; at < brackets.pairs.length; at++)
        events[state * KNOWN_CHARS + brackets.pairs.charCodeAt(at)] = 2 + (at & 1)
  }

  /** Whether a character of class 0 changes each state. */
  const otherEvents = new Uint8Array(STATES)
  for (let state = 0; state < stateCount; state++) otherEvents[state] = +(next[state] !== state)

  function advance(text: string, from: number, to: number, state: number): number {
    let base = state * KNOWN_CHARS
    for (let at = from; at < to; at++) {
      const char = text.charCodeAt(at)
      // Most characters change nothing, so this branch is easy to predict.
      if ((char < KNOWN_CHARS ? events[base + char]! : otherEvents[state]!) === 0) continue
      state = next[(char < KNOWN_CHARS ? classes[char]! : 0) * STATES + state]!
      base = state * KNOWN_CHARS
    }
    return state
  }

  /** Where the lexer is now for each state it could have started in. Reused by every scan. */
  const ends = new Uint8Array(stateCount)
  /** The distinct values of `ends`, and for each start state which of them it is at. */
  const states = new Uint8Array(stateCount)
  const origins = new Uint8Array(stateCount)

  /** Finds the distinct states among `ends`. States that met are followed only once. */
  function gatherStates(): number {
    let count = 0
    for (let start = 0; start < stateCount; start++) {
      const state = ends[start]!
      let index = 0
      while (index < count && states[index] !== state) index++
      if (index === count) states[count++] = state
      origins[start] = index
    }
    return count
  }

  /** Runs the lexer over a part of the text, for every start state at once. */
  function run(text: string, from: number, to: number): void {
    let count = gatherStates()
    let previous = -1
    for (let at = from; at < to; at++) {
      const char = text.charCodeAt(at)
      const kind = char < KNOWN_CHARS ? classes[char]! : 0
      if (kind === 0 && previous === 0) continue
      previous = kind
      let meets = false
      for (let index = 0; index < count; index++) {
        const state = next[kind * STATES + states[index]!]!
        states[index] = state
        for (let other = 0; other < index; other++) if (states[other] === state) meets = true
      }
      if (meets) {
        for (let start = 0; start < stateCount; start++) ends[start] = states[origins[start]!]!
        count = gatherStates()
      }
    }
    for (let start = 0; start < stateCount; start++) ends[start] = states[origins[start]!]!
  }

  function scan(text: string): Flow {
    for (let state = 0; state < stateCount; state++) ends[state] = state
    const firstBreak = text.indexOf('\n')
    if (firstBreak !== -1 && !lineCrossing.some(marker => text.includes(marker))) {
      run(text, 0, firstBreak + 1)
      run(text, text.lastIndexOf('\n') + 1, text.length)
    } else run(text, 0, text.length)
    return packFlow(ends)
  }

  function findBrackets(
    text: string,
    from: number,
    to: number,
    state: number,
    found: BracketList
  ): number {
    let base = state * KNOWN_CHARS
    for (let at = from; at < to; at++) {
      const char = text.charCodeAt(at)
      const event = char < KNOWN_CHARS ? events[base + char]! : otherEvents[state]!
      if (event === 0) continue
      if (event > 1) found.add(at - from, event & 1)
      state = next[(char < KNOWN_CHARS ? classes[char]! : 0) * STATES + state]!
      base = state * KNOWN_CHARS
    }
    return state
  }

  /**
   * The new state and the event of each byte in each state. Bytes of characters that take several are
   * all of class 0, so they do the same as the character.
   */
  const byteStates = new Uint8Array(STATES * 256)
  const byteEvents = new Uint8Array(STATES * 256)
  if (brackets)
    for (let state = 0; state < stateCount; state++)
      for (let byte = 0; byte < 256; byte++) {
        const isKnown = byte < KNOWN_CHARS
        const at = state * 256 + byte
        byteStates[at] = next[(isKnown ? classes[byte]! : 0) * STATES + state]!
        byteEvents[at] = isKnown ? events[state * KNOWN_CHARS + byte]! : otherEvents[state]!
      }

  function sumBrackets(block: string, state: number): number {
    const { written } = encoder.encodeInto(block, bytes)
    let base = state * 256
    let rise = 0
    let lowest = 0
    for (let at = 0; at < written; at++) {
      const place = base + bytes[at]!
      const event = byteEvents[place]!
      if (event === 0) continue
      base = byteStates[place]! * 256
      if (event === 2) rise++
      else if (event === 3 && --rise < lowest) lowest = rise
    }
    setSum(rise, lowest)
    return base >> 8
  }

  return brackets ? { advance, scan, findBrackets, sumBrackets } : { advance, scan }
}
