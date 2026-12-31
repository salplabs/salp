/**
 * Which names suggestions have for typed text, and which of them come first. The server has the
 * same rules in `crates/json/src/fuzzy.rs`, and `fuzzy_cases.json` there tests both.
 */

/** No match. Every other score is above it. */
const NONE = -1
const PREFIX = 4000
const WORD_START = 3000
const WORDS = 2000
const INSIDE = 1000
const ABBREVIATION = 400

const isUpper = (code: number) => code >= 65 && code <= 90
const isLetterOrDigit = (code: number) =>
  (code >= 97 && code <= 122) || isUpper(code) || (code >= 48 && code <= 57) || code > 127

/** Whether a word starts here: `addRider`, `add_rider` and `minecraft:rider` have one at the r. */
function startsWord(name: string, at: number): boolean {
  if (at === 0) return true
  const before = name.charCodeAt(at - 1)
  const code = name.charCodeAt(at)
  return isLetterOrDigit(code) && (!isLetterOrDigit(before) || (isUpper(code) && !isUpper(before)))
}

/**
 * How well something typed fits a name, or -1. `lower` is the name in lower case. The best is the
 * start of the name, also behind its namespace, then the start of a word, then characters that each
 * continue the one before or start a word, and then any other part of the name. Last come
 * abbreviations, whose first letter starts the name or the part behind its namespace.
 *
 * Whatever finds a name still does so without its last character, so typing on only narrows a list.
 * `found` gets the offsets of the characters.
 */
export function matchScore(
  name: string,
  lower: string,
  typed: string,
  typedLower: string,
  found?: number[],
  namespace = lower.lastIndexOf(':') + 1
): number {
  if (!typed) return 0
  const length = Math.min(name.length, 200)
  let best = NONE
  let bestAt = 0
  for (let at = lower.indexOf(typedLower); at >= 0; at = lower.indexOf(typedLower, at + 1)) {
    const isPrefix = at === 0 || at === namespace
    const base = isPrefix
      ? PREFIX
      : (startsWord(name, at) ? WORD_START : INSIDE) - Math.min(at, 400)
    const score = base - length + (name.startsWith(typed, at) ? 1 : 0)
    if (score > best) {
      best = score
      bestAt = at
    }
    if (isPrefix) break
  }
  if (best < WORDS && typed.length > 1) {
    let gaps = walk(name, lower, typedLower, 0, true, found)
    if (gaps) return WORDS - 50 * Math.min(gaps, 8) - Math.min(length, 100)
    if (best < 0) {
      if (lower[0] === typedLower[0]) gaps = walk(name, lower, typedLower, 0, false, found)
      if (!gaps && namespace && lower[namespace] === typedLower[0])
        gaps = walk(name, lower, typedLower, namespace, false, found)
      return gaps ? ABBREVIATION - 20 * Math.min(gaps, 10) - Math.min(length, 100) : NONE
    }
  }
  if (found && best >= 0)
    for (let index = 0; index < typed.length; index++) found[index] = bestAt + index
  return best
}

/**
 * Finds the characters in order and returns how often one is not right behind the one before, or 0
 * if some are missing. With `words`, those have to start a word.
 */
function walk(
  name: string,
  lower: string,
  typed: string,
  next: number,
  words: boolean,
  found?: number[]
): number {
  let gaps = 0
  for (let index = 0; index < typed.length; index++) {
    if (!index || lower.charCodeAt(next) !== typed.charCodeAt(index)) {
      const character = typed[index]!
      next = lower.indexOf(character, next)
      while (words && next >= 0 && !startsWord(name, next))
        next = lower.indexOf(character, next + 1)
      if (next < 0) return 0
      gaps++
    }
    if (found) found[index] = next
    next++
  }
  return gaps
}

/** The offsets of the characters that matched, to show them. */
export function matchOffsets(name: string, typed: string): number[] {
  const found: number[] = []
  return matchScore(name, name.toLowerCase(), typed, typed.toLowerCase(), found) < 0 ? [] : found
}

/** Finds names while the user types. All arrays are made once per list. */
export class Matcher {
  count = 0
  readonly #lower: string[]
  /** Where each name starts behind its namespace. */
  readonly #starts: number[]
  readonly #keys: Uint32Array | Float64Array
  #typed?: string

  constructor(
    private readonly names: readonly string[],
    private readonly order: Int32Array,
    private readonly preselected?: number
  ) {
    this.#lower = names.map(name => name.toLowerCase())
    this.#starts = this.#lower.map(name => name.lastIndexOf(':') + 1)
    // The largest key is 8192 * length + length - 1. Preserve exact
    // server order even for lists beyond the 32-bit packing limit.
    this.#keys = new (names.length <= 0x100000000 / 8193 ? Uint32Array : Float64Array)(names.length)
  }

  /** Only decode the entries that the popup actually shows. */
  at(row: number): number {
    return this.order[this.#keys[row]! % this.names.length]!
  }

  /** The name of the first row, if there is one. */
  get best(): string {
    return this.names[this.at(0)]!
  }

  filter(typed: string): void {
    if (typed === this.#typed) return
    const { names, order } = this
    const lower = this.#lower
    const starts = this.#starts
    const keys = this.#keys
    const { length } = names
    // Each key already carries its rank. Narrow the sorted prefix in place:
    // the write cursor never passes the candidate we're reading.
    const narrow = this.#typed !== undefined && typed.startsWith(this.#typed)
    const end = narrow ? this.count : length
    this.#typed = typed
    const typedLower = typed.toLowerCase()
    let count = 0
    for (let at = 0; at < end; at++) {
      const rank = narrow ? keys[at]! % length : at
      const index = order[rank]!
      const score = matchScore(
        names[index]!,
        lower[index]!,
        typed,
        typedLower,
        undefined,
        starts[index]
      )
      if (score < 0) continue
      const boost = index === this.preselected ? 500 : 0
      keys[count++] = (8192 - score - boost) * length + rank
    }
    this.count = count
    keys.subarray(0, count).sort()
  }
}
