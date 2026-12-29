import { grown } from '@salpland/columns'

/** Slots that changed since they were last read. Adding one twice costs nothing. */
export class SlotSet {
  /** The first {@link count} entries are the slots. */
  list = new Int32Array(64)
  count = 0
  #marks = new Uint8Array(64)

  add(slot: number): void {
    if (slot >= this.#marks.length) this.#marks = grown(this.#marks, slot + 1)
    if (this.#marks[slot]) return
    this.#marks[slot] = 1
    if (this.count === this.list.length) this.list = grown(this.list, this.count + 1)
    this.list[this.count++] = slot
  }

  has(slot: number): boolean {
    return this.#marks[slot] === 1
  }

  clear(): void {
    while (this.count) this.#marks[this.list[--this.count]!] = 0
  }
}

/**
 * Small cards pay for exactly their rows. Larger ranges grow geometrically, so a long card
 * does not move on every insertion. Returned ranges are reused by size.
 */
export class Ranges {
  /** Everything from here on was never used. */
  end = 0
  readonly #free: number[][] = []

  static sizeFor(count: number): number {
    return count <= 8 ? count : 1 << (32 - Math.clz32(count - 1))
  }

  take(size: number): number {
    const range = this.#free[size]?.pop()
    if (range !== undefined) return range
    this.end += size
    return this.end - size
  }

  release(start: number, size: number): void {
    ;(this.#free[size] ??= []).push(start)
  }
}
