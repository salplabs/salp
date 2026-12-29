/** What a run of characters is. `plain` has the color of punctuation. */
export const TOKEN_ROLES = [
  'plain',
  'property',
  'string',
  'number',
  'constant',
  'comment',
  'name',
  'type',
  'function',
  'keyword',
  'operator',
  'meta',
  'invalid',
  'bracket-0',
  'bracket-1',
  'bracket-2',
  'bracket-unmatched',
  'faded'
] as const
export type TokenRole = (typeof TOKEN_ROLES)[number]

export const PLAIN = 0
export const PROPERTY = 1
export const STRING = 2
export const NUMBER = 3
export const CONSTANT = 4
export const COMMENT = 5
export const NAME = 6
export const TYPE = 7
export const FUNCTION = 8
export const KEYWORD = 9
export const OPERATOR = 10
export const META = 11
export const INVALID = 12
/** The first of the colors that brackets take turns with. */
export const BRACKET = 13
export const BRACKET_COLORS = 3
export const BRACKET_UNMATCHED = 16
export const FADED = 17

const ROLE_BITS = 8
/** Added to the role of a run that starts behind a label. */
export const AFTER_LABEL = 128

/**
 * The runs that a piece of text consists of, without gaps. Each is one integer: where the run
 * ends, and its role in the lowest bits. Equal integers mean equal runs, so repainting a row only
 * has to compare numbers.
 */
export class TokenRuns {
  data = new Int32Array(24)
  length = 0
  private end = 0

  reset(): void {
    this.length = this.end = 0
  }

  /** Adds a token. Characters skipped since the last one become a plain run. */
  add(from: number, to: number, role: number): void {
    if (from > this.end) this.push(from, PLAIN)
    if (to > this.end) this.push(to, role)
  }

  /** Completes the runs up to the end of the text. */
  finish(length: number): void {
    if (length > this.end) this.push(length, PLAIN)
  }

  push(end: number, role: number): void {
    if (this.length === this.data.length) {
      const larger = new Int32Array(this.length * 2)
      larger.set(this.data)
      this.data = larger
    }
    this.data[this.length++] = (end << ROLE_BITS) | role
    this.end = end
  }

  /**
   * Makes spaces part of the token before them, or behind them at the start. Nobody sees their
   * color, and the DOM has fewer nodes then.
   */
  joinSpaces(text: string): void {
    const { data, length } = this
    let count = 0
    let start = 0
    for (let index = 0; index < length; index++) {
      const run = data[index]!
      const end = runEnd(run)
      if (runRole(run) === PLAIN && length > 1 && isSpace(text, start, end)) {
        // The run in front of it now ends here, and one behind it starts where this would have.
        if (count) data[count - 1] = (end << ROLE_BITS) | runRole(data[count - 1]!)
        else if (runRole(data[1]!) & AFTER_LABEL) data[count++] = run
      } else data[count++] = run
      start = end
    }
    this.length = count
  }

  /** Becomes a copy of other runs, keeping its own memory. */
  copy({ data, length }: TokenRuns): void {
    if (this.data.length < length)
      this.data = new Int32Array(Math.max(length, this.data.length * 2))
    for (let index = 0; index < length; index++) this.data[index] = data[index]!
    this.length = length
  }

  equals({ data, length }: TokenRuns): boolean {
    if (length !== this.length) return false
    for (let index = 0; index < length; index++) if (this.data[index] !== data[index]) return false
    return true
  }

  /**
   * Becomes other runs with some of their characters in new roles. Call it with sorted ranges, and
   * then {@link endOverlay}.
   */
  overlay(under: TokenRuns, from: number, to: number, role: number): void {
    from = Math.max(from, this.end)
    if (to <= from) return
    this.copyUntil(under, from)
    this.push(to, role)
  }

  endOverlay(under: TokenRuns): void {
    this.copyUntil(under, under.length ? runEnd(under.data[under.length - 1]!) : 0)
    this.next = 0
  }

  private next = 0
  private copyUntil({ data, length }: TokenRuns, position: number): void {
    while (this.next < length && this.end < position) {
      const run = data[this.next]!
      const end = runEnd(run)
      if (end > this.end) this.push(Math.min(end, position), runRole(run))
      if (end > position) return
      this.next++
    }
  }
}

function isSpace(text: string, from: number, to: number): boolean {
  while (from < to && text.charCodeAt(from) === 32) from++
  return from === to
}

export const runEnd = (run: number) => run >> ROLE_BITS
export const runRole = (run: number) => run & ((1 << ROLE_BITS) - 1)
