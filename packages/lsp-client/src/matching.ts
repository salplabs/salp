/** No match. Every other score is above it. */
const NONE = -1
const EXACT_CASE = 1
const PREFIX = 3000
const WORD_START = 2000
const INSIDE = 1000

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
 * start of the name, also behind its namespace, then the start of a word, then any other part. At
 * last, the characters may be apart, if each continues the one before or starts a word.
 */
export function matchScore(name: string, lower: string, typed: string, typedLower: string): number {
  if (!typed) return 0
  if (typed.length > name.length) return NONE
  let best = NONE
  const namespace = lower.lastIndexOf(':') + 1
  for (let at = lower.indexOf(typedLower); at >= 0; at = lower.indexOf(typedLower, at + 1)) {
    const base = at === 0 || at === namespace ? PREFIX : startsWord(name, at) ? WORD_START : INSIDE
    const score = base - Math.min(at === namespace ? 0 : at, 500) - Math.min(name.length, 400)
    best = Math.max(best, score + (name.startsWith(typed, at) ? EXACT_CASE : 0))
    if (base === PREFIX) break
  }
  if (best >= 0 || lower.indexOf(typedLower[0]!) < 0) return best
  return scattered(name, lower, typedLower, null)
}

function scattered(name: string, lower: string, typed: string, found: number[] | null): number {
  let at = -1
  let gaps = 0
  for (let index = 0; index < typed.length; index++) {
    const code = typed.charCodeAt(index)
    let next = at + 1
    if (index === 0 || lower.charCodeAt(next) !== code) {
      next = lower.indexOf(typed[index]!, next)
      while (next >= 0 && !startsWord(name, next)) next = lower.indexOf(typed[index]!, next + 1)
      if (next < 0) return NONE
      gaps++
    }
    found?.push(next)
    at = next
  }
  return Math.max(0, 500 - gaps * 50 - Math.min(name.length, 100))
}

/** The offsets of the characters that matched, to show them. */
export function matchOffsets(name: string, typed: string): number[] {
  const lower = name.toLowerCase()
  const typedLower = typed.toLowerCase()
  if (!typed) return []
  let at = -1
  let best = NONE
  const namespace = lower.lastIndexOf(':') + 1
  for (
    let next = lower.indexOf(typedLower);
    next >= 0;
    next = lower.indexOf(typedLower, next + 1)
  ) {
    const rank = next === 0 || next === namespace ? 3 : startsWord(name, next) ? 2 : 1
    if (rank > best) [best, at] = [rank, next]
  }
  if (at >= 0) return Array.from(typed, (_, index) => at + index)
  const found: number[] = []
  return scattered(name, lower, typedLower, found) < 0 ? [] : found
}

/** Finds names while the user types. All arrays are made once per list. */
export class Matcher {
  /** The indices of the names that match, best first. Only `count` of them are valid. */
  readonly matches: Int32Array
  count = 0
  private readonly lower: string[]
  private readonly keys: Float64Array
  private readonly candidates: Int32Array
  private candidateCount: number
  private typed = ''

  /** Names that match equally well come in the order of `ranks`. */
  constructor(
    private readonly names: readonly string[],
    private readonly ranks: ArrayLike<number>,
    /** Names that are likely to be meant. They come first among similar ones. */
    private readonly preselected: number = -1
  ) {
    const { length } = names
    this.lower = names.map(name => name.toLowerCase())
    this.matches = new Int32Array(length)
    this.keys = new Float64Array(length)
    this.candidates = Int32Array.from(names, (_, index) => index)
    this.candidateCount = length
    this.filter('')
  }

  filter(typed: string): void {
    const { names, lower, ranks, keys, matches, candidates } = this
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
    for (let at = 0; at < count; at++) matches[at] = this.byRank[sorted[at]! % length]!
  }

  private inverse: Int32Array | undefined
  private get byRank(): Int32Array {
    if (this.inverse) return this.inverse
    const inverse = new Int32Array(this.names.length)
    for (let index = 0; index < inverse.length; index++) inverse[this.ranks[index]!] = index
    return (this.inverse = inverse)
  }
}
