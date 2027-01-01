/** Text as numbers, which are much faster to read than the characters of a string. */
type Units = Uint8Array | Uint16Array

/**
 * Gives the same number to parts of texts that are the same, in a table without any objects. A slot
 * has the number plus one in its lower bits, and those of the hash that do not say which slot it is
 * in the others. So nearly all that differ are told apart without looking at anything else.
 */
export class Names {
  readonly #slots: Int32Array
  /** Where the first part with each number is. The high bit selects one of the two texts. */
  readonly #starts: Int32Array
  readonly #lengths: Int32Array
  readonly #sources: Units[] = []
  count = 0

  /** At most `most` parts can have a number. */
  constructor(most: number) {
    let size = 16
    while (size < most * 2) size *= 2
    this.#slots = new Int32Array(size)
    this.#starts = new Int32Array(most)
    this.#lengths = new Int32Array(most)
  }

  /** Has to be called before the parts of a text are named. */
  add(source: Units): void {
    this.#sources.push(source)
  }

  /** The number for a part of the text that was added last. */
  name(start: number, length: number, hash: number): number {
    const slots = this.#slots
    const starts = this.#starts
    const lengths = this.#lengths
    const sources = this.#sources
    const mask = slots.length - 1
    const source = sources.at(-1)!
    hash = Math.imul(hash ^ (hash >>> 15), 0x9e3779b1)
    const tag = hash & ~mask
    let slot = hash & mask
    for (let entry; (entry = slots[slot]!); slot = (slot + 1) & mask) {
      if ((entry & ~mask) !== tag) continue
      const id = (entry & mask) - 1
      if (lengths[id] !== length) continue
      const position = starts[id]!
      const other = sources[position >>> 31]!
      const from = position & 0x7fffffff
      let left = length
      while (left && other[from + left - 1] === source[start + left - 1]) left--
      if (!left) return id
    }
    const id = this.count++
    slots[slot] = tag | this.count
    starts[id] = start | ((sources.length - 1) << 31)
    lengths[id] = length
    return id
  }
}
