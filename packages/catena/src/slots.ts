import { grown } from '@salpland/columns'

/** Slots that changed since they were last read. Adding one twice costs nothing. */
export class SlotSet {
  /** The first {@link count} entries are the slots. */
  list = new Int32Array(64)
  count = 0
  private marks = new Uint8Array(64)

  add(slot: number): void {
    if (slot >= this.marks.length) this.marks = grown(this.marks, slot + 1)
    if (this.marks[slot]) return
    this.marks[slot] = 1
    if (this.count === this.list.length) this.list = grown(this.list, this.count + 1)
    this.list[this.count++] = slot
  }

  has(slot: number): boolean {
    return !!this.marks[slot]
  }

  clear(): void {
    while (this.count) this.marks[this.list[--this.count]!] = 0
  }
}

/**
 * Hands out ranges of an array. Sizes are powers of two, and a range that is given back is the next
 * one of its size to be used again.
 */
export class Ranges {
  /** Everything from here on was never used. */
  end = 0
  private readonly free: number[][] = []

  static sizeFor(count: number): number {
    return 1 << (32 - Math.clz32(count - 1))
  }

  take(size: number): number {
    const range = this.free[Math.clz32(size)]?.pop()
    if (range !== undefined) return range
    this.end += size
    return this.end - size
  }

  release(start: number, size: number): void {
    ;(this.free[Math.clz32(size)] ??= []).push(start)
  }
}
