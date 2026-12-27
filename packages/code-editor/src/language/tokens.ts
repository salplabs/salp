/** What a run of characters is. `plain` has the color of punctuation. */
export const TOKEN_ROLES = ['plain', 'property', 'string', 'number', 'constant', 'comment'] as const
export type TokenRole = (typeof TOKEN_ROLES)[number]

export const PLAIN = 0
export const PROPERTY = 1
export const STRING = 2
export const NUMBER = 3
export const CONSTANT = 4
export const COMMENT = 5

const ROLE_BITS = 3

/**
 * The runs that a piece of text consists of, without gaps. Each is one integer: where the run
 * ends, and its role in the lowest bits. Equal integers mean equal runs, so repainting a row only
 * has to compare numbers.
 */
export class TokenRuns {
  data = new Int32Array(64)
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

  private push(end: number, role: number): void {
    if (this.length === this.data.length) {
      const larger = new Int32Array(this.length * 2)
      larger.set(this.data)
      this.data = larger
    }
    this.data[this.length++] = (end << ROLE_BITS) | role
    this.end = end
  }

  /** Becomes a copy of other runs, keeping its own memory. */
  copy({ data, length }: TokenRuns): void {
    if (this.data.length < length) this.data = new Int32Array(data.length)
    for (let index = 0; index < length; index++) this.data[index] = data[index]!
    this.length = length
  }
}

export const runEnd = (run: number) => run >> ROLE_BITS
export const runRole = (run: number) => run & ((1 << ROLE_BITS) - 1)
