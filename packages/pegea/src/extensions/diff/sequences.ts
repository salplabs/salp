import { empty, grow } from '../../buffers'
/** Numbers per hunk: what it replaces in the old sequence, and what with in the new one. */
export const FIELDS = 4

/** Edits that a search may need between two lines that are certain, before it gives up. */
const MOST_EDITS = 512

/** Hunks as `[oldFrom, oldTo, newFrom, newTo]`, one behind the other. */
export class Hunks {
  data = new Int32Array(16 * FIELDS)
  length = 0

  add(oldFrom: number, oldTo: number, newFrom: number, newTo: number): void {
    const { data, length } = this
    const last = (length - 1) * FIELDS
    // Hunks without anything between them are one.
    if (length && data[last + 1] === oldFrom && data[last + 3] === newFrom) {
      data[last + 1] = oldTo
      data[last + 3] = newTo
      return
    }
    const at = length * FIELDS
    if (at === data.length) this.data = grow(data)
    this.data[at] = oldFrom
    this.data[at + 1] = oldTo
    this.data[at + 2] = newFrom
    this.data[at + 3] = newTo
    this.length++
  }

  /** Adds some hunks of others, with the new lines of each moved. They must not touch the last. */
  append({ data }: Hunks, first: number, end: number, shift: number): void {
    const count = end - first
    if (count <= 0) return
    const at = this.length * FIELDS
    this.length += count
    if (this.length * FIELDS > this.data.length)
      this.data = grow(this.data, this.length * 2 * FIELDS)
    const own = this.data
    own.set(data.subarray(first * FIELDS, end * FIELDS), at)
    if (!shift) return
    for (let next = at + 2; next < this.length * FIELDS; next += FIELDS) {
      own[next]! += shift
      own[next + 1]! += shift
    }
  }

  /** Index of the first hunk whose new lines end at or after a line. */
  indexFrom(line: number): number {
    const { data } = this
    let low = 0
    let high = this.length
    while (low < high) {
      const middle = (low + high) >> 1
      if (data[middle * FIELDS + 3]! < line) low = middle + 1
      else high = middle
    }
    return low
  }

  clear(): void {
    this.length = 0
  }
}

/**
 * Compares two sequences of numbers below `ids`. First it aligns the elements that both have only
 * once, which is fast and reads well. What is between those is compared edit by edit.
 */
export class SequenceDiff {
  #reached = empty
  readonly #oldIndex: Int32Array

  constructor(
    private readonly old: Int32Array,
    private readonly next: Int32Array,
    ids: number,
    private readonly hunks: Hunks,
    /** Added to all results. */
    private readonly oldStart = 0,
    private readonly newStart = 0
  ) {
    this.#oldIndex = new Int32Array(ids)
  }

  compare(oldFrom: number, oldTo: number, newFrom: number, newTo: number): void {
    const { old, next } = this
    while (oldFrom < oldTo && newFrom < newTo && old[oldFrom] === next[newFrom]) {
      oldFrom++
      newFrom++
    }
    while (oldFrom < oldTo && newFrom < newTo && old[oldTo - 1] === next[newTo - 1]) {
      oldTo--
      newTo--
    }
    if (oldFrom === oldTo && newFrom === newTo) return
    if (oldFrom === oldTo || newFrom === newTo) return this.#add(oldFrom, oldTo, newFrom, newTo)
    const anchors = this.#findAnchors(oldFrom, oldTo, newFrom, newTo)
    if (!anchors) return this.#add(oldFrom, oldTo, newFrom, newTo)
    if (!anchors.length) return this.#search(oldFrom, oldTo, newFrom, newTo)
    for (const at of anchors) {
      const oldAt = -this.#oldIndex[next[at]!]! - 1
      // The one before may have taken in this one already.
      if (oldAt < oldFrom || at < newFrom) continue
      this.compare(oldFrom, oldAt, newFrom, at)
      oldFrom = oldAt
      newFrom = at
      while (oldFrom < oldTo && newFrom < newTo && old[oldFrom] === next[newFrom]) {
        oldFrom++
        newFrom++
      }
    }
    // Comparing the parts has changed the counts, but those are found anew every time.
    this.compare(oldFrom, oldTo, newFrom, newTo)
  }

  #add(oldFrom: number, oldTo: number, newFrom: number, newTo: number): void {
    const { oldStart, newStart } = this
    this.hunks.add(oldFrom + oldStart, oldTo + oldStart, newFrom + newStart, newTo + newStart)
  }

  /** Elements that both sides have once, as far as their order is the same. Returns new indices, or undefined if there is no match at all. */
  #findAnchors(
    oldFrom: number,
    oldTo: number,
    newFrom: number,
    newTo: number
  ): number[] | undefined {
    const { old, next } = this
    const oldIndex = this.#oldIndex
    // Only IDs in next are looked up. A parent anchor is unique and outside both ranges.
    for (let at = newFrom; at < newTo; at++) oldIndex[next[at]!] = 0
    for (let at = oldFrom; at < oldTo; at++) {
      const id = old[at]!
      // Zero is absent, a positive value is the one-based position, -1 repeats.
      oldIndex[id] = oldIndex[id] ? -1 : at + 1
    }
    let shared = false
    // Only a unique match on *both* sides survives as a negative position.
    for (let at = newFrom; at < newTo; at++) {
      const id = next[at]!
      const position = oldIndex[id]!
      if (position) shared = true
      oldIndex[id] = position > 0 ? -position : 0
    }
    if (!shared) return
    /** By length of the longest increasing row: the last element of the one that ends lowest. */
    const ends: number[] = []
    const candidates: number[] = []
    const before: number[] = []
    for (let at = newFrom; at < newTo; at++) {
      const id = next[at]!
      if (oldIndex[id]! >= 0) continue
      const index = oldIndex[id]!
      let low = 0
      let high = ends.length
      while (low < high) {
        const middle = (low + high) >> 1
        if (oldIndex[next[candidates[ends[middle]!]!]!]! > index) low = middle + 1
        else high = middle
      }
      before.push(low ? ends[low - 1]! : -1)
      ends[low] = candidates.length
      candidates.push(at)
    }
    // The tails are no longer needed. Reuse their slots for the chosen anchors.
    for (let at = ends.at(-1)!, index = ends.length - 1; index >= 0; at = before[at]!)
      ends[index--] = candidates[at]!
    return ends
  }

  /** Finds the fewest edits, as described by Myers. */
  #search(oldFrom: number, oldTo: number, newFrom: number, newTo: number): void {
    const { old, next } = this
    const oldLength = oldTo - oldFrom
    const newLength = newTo - newFrom
    // Row d has d + 1 entries. Column k follows diagonal 2k - d.
    // compare trimmed the common prefix, so row zero always stays at zero.
    // Sibling searches overwrite all other rows before reading them.
    let reached = this.#reached
    let row = 1
    let edits = 1
    search: for (; edits <= MOST_EDITS; edits++) {
      // Start with rows 0–7, then roughly double the edit distance.
      // At least one match exists, so n inputs need at most n - 2 edits
      // and (n - 1) * n / 2 slots. Also bound growth by the edit limit
      // when an earlier short range set an uneven starting capacity.
      if (row + edits >= reached.length)
        this.#reached = reached = grow(
          reached,
          Math.min(
            4 * reached.length || 36,
            Math.min(oldLength + newLength, MOST_EDITS + 2) ** 2 / 2
          )
        )
      for (let k = 0; k <= edits; k++) {
        const above = row - edits + k
        let x = down(reached, above, k, edits) ? reached[above]! : reached[above - 1]! + 1
        let y = x - (2 * k - edits)
        while (x < oldLength && y < newLength && old[oldFrom + x] === next[newFrom + y]) {
          x++
          y++
        }
        reached[row + k] = x
        if (x >= oldLength && y >= newLength) break search
      }
      row += edits + 1
    }
    // So different that a list of all edits would help nobody.
    if (edits > MOST_EDITS) return this.#add(oldFrom, oldTo, newFrom, newTo)
    const steps: number[] = []
    let k = (oldLength - newLength + edits) / 2
    for (; edits > 0; edits--) {
      row -= edits
      const isDown = down(reached, row + k, k, edits)
      if (!isDown) k--
      const x = reached[row + k]!
      const y = x - (2 * k - edits + 1)
      // Store fields backwards so popping restores both hunk and field order.
      steps.push(
        newFrom + y + Number(isDown),
        newFrom + y,
        oldFrom + x + Number(!isDown),
        oldFrom + x
      )
    }
    while (steps.length) this.#add(steps.pop()!, steps.pop()!, steps.pop()!, steps.pop()!)
  }
}

function down(reached: Int32Array, above: number, k: number, edits: number) {
  return !k || (k !== edits && reached[above - 1]! < reached[above]!)
}
