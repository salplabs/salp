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
    if (at === data.length) {
      this.data = new Int32Array(at * 2)
      this.data.set(data)
    }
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
    if (this.length * FIELDS > this.data.length) {
      const larger = new Int32Array(this.length * 2 * FIELDS)
      larger.set(this.data)
      this.data = larger
    }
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
  private readonly oldIndex: Int32Array

  constructor(
    private readonly old: Int32Array,
    private readonly next: Int32Array,
    ids: number,
    private readonly hunks: Hunks,
    /** Added to all results. */
    private readonly oldStart = 0,
    private readonly newStart = 0
  ) {
    this.oldIndex = new Int32Array(ids)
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
    if (oldFrom === oldTo || newFrom === newTo) return this.add(oldFrom, oldTo, newFrom, newTo)
    const anchors = this.findAnchors(oldFrom, oldTo, newFrom, newTo)
    if (!anchors.length) return this.search(oldFrom, oldTo, newFrom, newTo)
    for (const at of anchors) {
      const oldAt = -this.oldIndex[next[at]!]! - 1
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

  private add(oldFrom: number, oldTo: number, newFrom: number, newTo: number): void {
    const { oldStart, newStart } = this
    this.hunks.add(oldFrom + oldStart, oldTo + oldStart, newFrom + newStart, newTo + newStart)
  }

  /** Elements that both sides have once, as far as their order is the same. Indices are new ones. */
  private findAnchors(oldFrom: number, oldTo: number, newFrom: number, newTo: number): number[] {
    const { old, next, oldIndex } = this
    for (let at = oldFrom; at < oldTo; at++) oldIndex[old[at]!] = 0
    for (let at = oldFrom; at < oldTo; at++) {
      const id = old[at]!
      // Zero is absent, a positive value is the one-based position, -1 repeats.
      oldIndex[id] = oldIndex[id] ? -1 : at + 1
    }
    // Only a unique match on *both* sides survives as a negative position.
    // An index from a parent range cannot name a position in this range
    // unless that id was reset by the first loop.
    for (let at = newFrom; at < newTo; at++) {
      const id = next[at]!
      const position = oldIndex[id]!
      oldIndex[id] = position > oldFrom && position <= oldTo ? -position : 0
    }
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
    const anchors: number[] = Array.from({ length: ends.length })
    for (let at = ends.at(-1) ?? -1, index = ends.length - 1; at >= 0; at = before[at]!)
      anchors[index--] = candidates[at]!
    return anchors
  }

  /** Finds the fewest edits, as described by Myers. */
  private search(oldFrom: number, oldTo: number, newFrom: number, newTo: number): void {
    const { old, next } = this
    const oldLength = oldTo - oldFrom
    const newLength = newTo - newFrom
    const most = Math.min(MOST_EDITS, oldLength + newLength)
    /** How far each diagonal gets, by number of edits. Row `d` starts at `d * d`. */
    const reached = new Int32Array((most + 1) ** 2)
    let edits = 0
    let isDone = false
    for (; edits <= most; edits++) {
      const row = edits * edits + edits
      const above = (edits - 1) * (edits - 1) + edits - 1
      for (let diagonal = -edits; diagonal <= edits; diagonal += 2) {
        let x = 0
        if (edits) {
          const isDown =
            diagonal === -edits ||
            (diagonal !== edits && reached[above + diagonal - 1]! < reached[above + diagonal + 1]!)
          x = isDown ? reached[above + diagonal + 1]! : reached[above + diagonal - 1]! + 1
        }
        let y = x - diagonal
        while (x < oldLength && y < newLength && old[oldFrom + x] === next[newFrom + y]) {
          x++
          y++
        }
        reached[row + diagonal] = x
        if (x >= oldLength && y >= newLength) {
          isDone = true
          break
        }
      }
      if (isDone) break
    }
    // So different that a list of all edits would help nobody.
    if (!isDone) return this.add(oldFrom, oldTo, newFrom, newTo)
    const steps: number[] = []
    let x = oldLength
    let y = newLength
    for (; edits > 0; edits--) {
      const diagonal = x - y
      const above = (edits - 1) * (edits - 1) + edits - 1
      const isDown =
        diagonal === -edits ||
        (diagonal !== edits && reached[above + diagonal - 1]! < reached[above + diagonal + 1]!)
      const before = isDown ? diagonal + 1 : diagonal - 1
      const fromX = reached[above + before]!
      const fromY = fromX - before
      steps.push(fromX, isDown ? fromX : fromX + 1, fromY, isDown ? fromY + 1 : fromY)
      x = fromX
      y = fromY
    }
    for (let at = steps.length - FIELDS; at >= 0; at -= FIELDS)
      this.add(
        oldFrom + steps[at]!,
        oldFrom + steps[at + 1]!,
        newFrom + steps[at + 2]!,
        newFrom + steps[at + 3]!
      )
  }
}
