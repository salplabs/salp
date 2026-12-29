import { STATES, packFlow, type Flow } from '../text/flow'
import type { Lexer } from '../text/lexer'
import { BLOCK_SIZE, setSum, type BracketList } from '../text/reading'

/**
 * Tables have an entry for each byte. The bytes of characters that take several are all of class 0,
 * so they do the same as `OTHER`, which stands for all characters that have no entry.
 */
const CODES = 256
const OTHER = 128

/** A block of text as UTF-8, whose bytes are much faster to read than the characters of a string. */
const bytes = new Uint8Array(BLOCK_SIZE * 3)
const encoder = new TextEncoder()

export interface TableOptions {
  /** The characters of each class but the first, which has all others. They have to be ASCII. */
  readonly classes: readonly string[]
  /**
   * The next state for each class, one row per class, starting with the first. A second character of
   * class 0 in a row must not change anything.
   */
  readonly next: readonly (readonly number[])[]
  /**
   * One- or two-character delimiters. Every transition which changes the
   * destination of the next newline must finish one of these. Newlines
   * themselves leave line-start states unchanged.
   */
  readonly lineCrossing: readonly string[]
  /** States in which brackets count, and which ones. */
  readonly brackets?: { readonly states: readonly number[]; readonly pairs: string }
}

/** Creates a lexer from a table of states, of which there are at most nine. */
export function createTableLexer({
  classes: characters,
  next: rows,
  lineCrossing,
  brackets
}: TableOptions): Lexer {
  const stateCount = rows[0]!.length
  if (stateCount > STATES) throw new RangeError('At most nine lexer states')
  const classes = new Uint8Array(CODES)
  characters.forEach((members, index) => {
    for (let at = 0; at < members.length; at++) classes[members.charCodeAt(at)] = index + 1
  })

  // Zero skips a character. Otherwise the upper bits encode the destination row,
  // the low bits 1 for a transition alone, 2 for an opener or 3 for a closer.
  const changes = new Uint16Array(CODES)
  const events = new Uint8Array(stateCount * CODES)
  for (let state = 0; state < stateCount; state++) {
    const base = state * CODES
    for (let code = 0; code < CODES; code++) {
      const after = rows[classes[code]!]![state]!
      if (after !== state) {
        changes[code]! |= 1 << state
        events[base + code] = after * 4 + 1
      }
    }
    if (brackets?.states.includes(state))
      for (let at = 0; at < brackets.pairs.length; at++) {
        const code = brackets.pairs.charCodeAt(at)
        events[base + code] = rows[classes[code]!]![state]! * 4 + 2 + (at & 1)
      }
  }

  function findBrackets(
    text: string,
    from: number,
    to: number,
    state: number,
    found?: BracketList
  ): number {
    let base = state * CODES
    for (let at = from; at < to; at++) {
      const char = text.charCodeAt(at)
      const place = base + (char < CODES ? char : OTHER)
      const event = events[place]!
      // Most characters change nothing, so this branch is easy to predict.
      if (event === 0) continue
      if (event & 2) found?.add(at - from, event & 1)
      base = (event >> 2) * CODES
    }
    return base / CODES
  }

  function sumBrackets(block: string, state: number): number {
    const { written } = encoder.encodeInto(block, bytes)
    let base = state * CODES
    let rise = 0
    let lowest = 0
    for (let at = 0; at < written; at++) {
      const place = base + bytes[at]!
      const event = events[place]!
      if (event === 0) continue
      base = (event >> 2) * CODES
      if ((event & 3) === 2) rise++
      else if ((event & 3) === 3 && --rise < lowest) lowest = rise
    }
    setSum(rise, lowest)
    return base / CODES
  }

  /** Where the lexer is now for each state it could have started in. Reused by every scan. */
  const ends = new Uint8Array(stateCount)
  const newline = rows[classes[10]!]!
  const next = new Uint8Array(rows.length * STATES)
  rows.forEach((row, i) => next.set(row, i * STATES))
  const resets = newline.every(state => state === newline[0])
  const positions = new Int32Array(lineCrossing.length)
  // One bit per reachable state. A character can be skipped for every path
  // together when none of those states has a transition on it.
  function run(text: string, from: number, to: number): void {
    let active = -1
    for (let at = from; at < to; at++) {
      const code = text.charCodeAt(at)
      const c = code < CODES ? code : OTHER
      if (!(active & changes[c]!)) continue
      const row = classes[c]! * STATES
      active = 0
      for (let i = 0; i < stateCount; i++) {
        const end = next[row + ends[i]!]!
        ends[i] = end
        active |= 1 << end
      }
      if (!(active & (active - 1))) {
        ends.fill(findBrackets(text, at + 1, to, ends[0]!))
        return
      }
    }
  }

  // If every path returns to its starting state, exact repetitions of
  // this span have the same effect as an empty span. The equality checks
  // are bounded by the size of the span just read, including on a miss.
  function span(text: string, start: number, end: number, limit: number): number {
    const width = end - start
    const before = width >= BLOCK_SIZE && end + width <= limit ? packFlow(ends) : -1
    run(text, start, end)
    if (before >= 0 && before === packFlow(ends)) {
      const part = text.slice(start, end)
      while (end + width <= limit && text.slice(end, end + width) === part) end += width
    }
    return end
  }

  function scan(text: string): Flow {
    const first = text.indexOf('\n') + 1
    const last = first && text.lastIndexOf('\n') + 1
    for (let i = 0; i < stateCount; i++) ends[i] = i
    if (last && resets) ends.set(newline)
    else if (last) {
      let from = 0
      positions.fill(-1)
      while (from < last) {
        // Keep the next occurrence of each marker, including absence, so that
        // many starts with no terminator cannot cause quadratic searches.
        let at = last
        for (let i = 0; i < positions.length; i++) {
          if (positions[i]! < from) {
            const found = text.indexOf(lineCrossing[i]!, from)
            positions[i] = found < 0 ? last : found
          }
          at = Math.min(at, positions[i]!)
        }
        // The first character can complete a delimiter from the previous chunk.
        // On marker-free lines everything else preserves its newline destination.
        if (!from && at >= first) {
          run(text, 0, 1)
          run(text, first - 1, first)
        }
        if (at === last) break
        const start = text.lastIndexOf('\n', at) + 1
        // Read dense clusters in one pass, always stopping at a line boundary.
        from =
          text.indexOf(
            '\n',
            from && at - from < 128 ? Math.min(last - 1, at + BLOCK_SIZE - 1) : at
          ) + 1
        from = span(text, start, from, last)
      }
    }
    let tail = last
    if (text.length - last >= BLOCK_SIZE * 3) {
      // After the first period, transient states have often converged.
      const period = text
        .slice(last, last + BLOCK_SIZE * 2)
        .indexOf(text.slice(last, last + 32), BLOCK_SIZE)
      if (period > 0) {
        run(text, last, last + period)
        tail = span(text, last + period, Math.min(last + period * 2, text.length), text.length)
      }
    }
    run(text, tail, text.length)
    return packFlow(ends)
  }

  const lexer = {
    advance: (text: string, from: number, to: number, state: number) =>
      findBrackets(text, from, to, state),
    scan
  }
  return brackets ? { ...lexer, findBrackets, sumBrackets } : lexer
}
