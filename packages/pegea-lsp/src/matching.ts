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
  found?: number[]
): number {
  if (!typed) return 0
  const length = Math.min(name.length, 200)
  const namespace = lower.lastIndexOf(':') + 1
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
    const size = Math.min(length, 100)
    let gaps = walk(name, lower, typedLower, 0, true, found)
    if (gaps) return WORDS - 50 * Math.min(gaps, 8) - size
    if (best < 0) {
      if (lower[0] === typedLower[0]) gaps = walk(name, lower, typedLower, 0, false, found)
      if (!gaps && namespace && lower[namespace] === typedLower[0])
        gaps = walk(name, lower, typedLower, namespace, false, found)
      return gaps ? ABBREVIATION - 20 * Math.min(gaps, 10) - size : NONE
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
  /** The indices of the names that match, best first. Only `count` of them are valid. */
  readonly matches: Int32Array
  count = 0
  private readonly lower: string[]
  /** The place of each name in `order`. */
  private readonly ranks: Int32Array
  private readonly keys: Float64Array
  private readonly candidates: Int32Array
  private candidateCount: number
  private typed = ''

  /** Names that match equally well come in this order of indices. Nothing matches before `filter`. */
  constructor(
    private readonly names: readonly string[],
    private readonly order: Int32Array,
    /** Names that are likely to be meant. They come first among similar ones. */
    private readonly preselected: number = -1
  ) {
    const { length } = names
    this.lower = names.map(name => name.toLowerCase())
    this.ranks = new Int32Array(length)
    for (let rank = 0; rank < length; rank++) this.ranks[order[rank]!] = rank
    this.matches = new Int32Array(length)
    this.keys = new Float64Array(length)
    this.candidates = order.slice()
    this.candidateCount = length
  }

  filter(typed: string): void {
    const { names, lower, order, ranks, keys, matches, candidates } = this
    const { length } = names
    // Whatever did not match before does not match with more characters either.
    if (!typed.startsWith(this.typed)) {
      for (let index = 0; index < length; index++) candidates[index] = index
      this.candidateCount = length
    }
    this.typed = typed
    const typedLower = typed.toLowerCase()
    let count = 0
    for (let at = 0; at < this.candidateCount; at++) {
      const index = candidates[at]!
      const score = matchScore(names[index]!, lower[index]!, typed, typedLower)
      if (score < 0) continue
      candidates[count] = index
      const boost = index === this.preselected ? 500 : 0
      // One number per match sorts without calling back: the best score first, then by rank.
      keys[count++] = (8192 - score - boost) * length + ranks[index]!
    }
    this.count = this.candidateCount = count
    const sorted = keys.subarray(0, count).sort()
    for (let at = 0; at < count; at++) matches[at] = order[sorted[at]! % length]!
  }
}
