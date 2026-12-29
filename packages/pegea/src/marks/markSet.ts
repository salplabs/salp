import { mapPosition, type Changes } from '../model/changes'

/** Marks per chunk. An edit rewrites the marks of one chunk and moves the others as a whole. */
const CHUNK = 256
/** Marks per chunk where more are to come. */
const ROOMY = 192
/** Numbers per mark: start and end, both relative to the chunk, and the value. */
const FIELDS = 3

export interface MarkOptions {
  /** Whether text typed directly behind a mark becomes part of it. */
  readonly grows?: boolean
}

/** Marks that a query found, in arrays that are reused by the next one. */
export class MarkBuffer {
  from = new Int32Array(256)
  to = new Int32Array(256)
  value = new Int32Array(256)
  length = 0

  push(from: number, to: number, value: number): void {
    const at = this.length++
    if (at === this.from.length) {
      this.from = enlarged(this.from)
      this.to = enlarged(this.to)
      this.value = enlarged(this.value)
    }
    this.from[at] = from
    this.to[at] = to
    this.value[at] = value
  }

  clear(): void {
    this.length = 0
  }
}

function enlarged(array: Int32Array<ArrayBuffer>): Int32Array<ArrayBuffer> {
  const larger = new Int32Array(Math.max(16, array.length * 2))
  larger.set(array)
  return larger
}

/** What {@link MarkSet.replace} puts together. */
const merged = new MarkBuffer()

/**
 * Ranges that move along with the text: diagnostics, semantic tokens, search results and so on.
 * Each has a number that its owner gives a meaning.
 *
 * All marks lie in one array, sorted by where they start. They count from the start of their
 * chunk, and all chunks behind the last edit share one shift. So an edit only touches the marks
 * around it, and the chunks between it and the edit before.
 */
export class MarkSet {
  /** @internal */
  marks: Int32Array<ArrayBuffer> = new Int32Array(0)
  private chunks = 0
  /**
   * By chunk: where it starts in the text, where its marks end at most, and how many it has.
   * Chunks from `shiftedFrom` on start `shift` further on.
   */
  private base = new Int32Array(0)
  private reach = new Int32Array(0)
  /** @internal */
  counts = new Int32Array(0)
  private shiftedFrom = 0
  private shift = 0
  /** At least as long as the longest reach, to find the first chunk that gets to a position. */
  private longestReach = 0
  private total = 0
  private readonly grows: boolean
  /** Changes when the marks were set, but not when they moved with the text. */
  version = 0
  /** Called when the version changes. Editors that show the marks draw them again. */
  readonly listeners: (() => void)[] = []

  constructor({ grows = false }: MarkOptions = {}) {
    this.grows = grows
  }

  get length(): number {
    return this.total
  }

  private changed(): void {
    this.version++
    for (let index = 0; index < this.listeners.length; index++) this.listeners[index]!()
  }

  /** Replaces all marks. They have to be sorted by their start. */
  set(from: ArrayLike<number>, to: ArrayLike<number>, value: ArrayLike<number>): void {
    this.fill(from, to, value, from.length, CHUNK)
  }

  /** Leaves room in each chunk, if marks are about to be added here and there. */
  private fill(
    from: ArrayLike<number>,
    to: ArrayLike<number>,
    value: ArrayLike<number>,
    length: number,
    perChunk: number
  ): void {
    this.changed()
    this.total = length
    this.chunks = Math.ceil(length / perChunk)
    this.shiftedFrom = this.chunks
    this.shift = this.longestReach = 0
    const size = this.chunks * CHUNK * FIELDS
    // Without room to grow, the last chunk needs no more than what it has.
    const needed = perChunk === CHUNK ? length * FIELDS : size
    if (this.marks.length < needed) this.marks = new Int32Array(needed)
    if (this.base.length < this.chunks) {
      this.base = new Int32Array(this.chunks)
      this.reach = new Int32Array(this.chunks)
      this.counts = new Int32Array(this.chunks)
    }
    for (let chunk = 0; chunk < this.chunks; chunk++) {
      const first = chunk * perChunk
      this.write(chunk, from, to, value, first, Math.min(length, first + perChunk))
    }
  }

  private write(
    chunk: number,
    from: ArrayLike<number>,
    to: ArrayLike<number>,
    value: ArrayLike<number>,
    first: number,
    end: number
  ): void {
    const { marks } = this
    const base = from[first]!
    let reach = 0
    for (let index = first, at = chunk * CHUNK * FIELDS; index < end; index++, at += FIELDS) {
      const markEnd = to[index]! - base
      marks[at] = from[index]! - base
      marks[at + 1] = markEnd
      marks[at + 2] = value[index]!
      if (markEnd > reach) reach = markEnd
    }
    this.base[chunk] = base
    this.counts[chunk] = end - first
    this.reach[chunk] = reach
    if (reach > this.longestReach) this.longestReach = reach
  }

  clear(): void {
    if (!this.total) return
    this.changed()
    this.total = this.chunks = 0
  }

  /**
   * Replaces the marks that start in part of the text, for answers about that part only. The new
   * ones have to be sorted and start in it as well. As long as they fit, only the chunks there are
   * written again.
   */
  replace(from: number, to: number, marks: MarkBuffer): void {
    if (!this.chunks) return this.fill(marks.from, marks.to, marks.value, marks.length, ROOMY)
    const first = Math.max(0, this.chunkFrom(from) - 1)
    const end = Math.max(first + 1, this.chunkFrom(to))
    this.merge(first, end, from, to, marks)
    const { length } = merged
    if (length > (end - first) * CHUNK) {
      this.merge(0, this.chunks, from, to, marks)
      return this.fill(merged.from, merged.to, merged.value, merged.length, ROOMY)
    }
    this.changed()
    this.moveShift(end)
    const size = this.chunks * CHUNK * FIELDS
    if (this.marks.length < size) {
      const larger = new Int32Array(size)
      larger.set(this.marks)
      this.marks = larger
    }
    const perChunk = Math.ceil(length / (end - first))
    for (let chunk = first, index = 0; chunk < end; chunk++) {
      const next = Math.min(length, index + perChunk)
      this.total += next - index - this.counts[chunk]!
      if (next > index) this.write(chunk, merged.from, merged.to, merged.value, index, next)
      else {
        this.counts[chunk] = this.reach[chunk] = 0
        // An empty chunk still has to be in order.
        if (length) this.base[chunk] = merged.from[length - 1]!
      }
      index = next
    }
  }

  /** Collects the marks of some chunks, with those in part of the text replaced by others. */
  private merge(first: number, end: number, from: number, to: number, marks: MarkBuffer): void {
    merged.clear()
    let isInserted = false
    const insert = () => {
      isInserted = true
      for (let index = 0; index < marks.length; index++)
        merged.push(marks.from[index]!, marks.to[index]!, marks.value[index]!)
    }
    for (let chunk = first; chunk < end; chunk++) {
      const base = this.startOf(chunk)
      let at = chunk * CHUNK * FIELDS
      for (const last = at + this.counts[chunk]! * FIELDS; at < last; at += FIELDS) {
        const start = base + this.marks[at]!
        if (start >= from && start < to) continue
        if (start >= to && !isInserted) insert()
        merged.push(start, base + this.marks[at + 1]!, this.marks[at + 2]!)
      }
    }
    if (!isInserted) insert()
  }

  /** Moves the marks along with the text. Marks whose text was deleted disappear. */
  apply(changes: Changes): void {
    if (!this.total || !changes.length) return
    const { base, reach } = this
    let chunk = this.chunkFrom(changes[0]!.from - this.longestReach)
    this.moveShift(chunk)
    let shift = 0
    let next = 0
    for (; chunk < this.chunks; chunk++) {
      const start = this.startOf(chunk)
      // Changes that end in front of the chunk only move it.
      while (next < changes.length && changes[next]!.to < start) {
        const { from, to, insert } = changes[next++]!
        shift += insert.length - (to - from)
      }
      if (next === changes.length) break
      base[chunk] = start
      this.shiftedFrom = chunk + 1
      if (changes[next]!.from <= start + reach[chunk]!) this.rewrite(chunk, changes, next, shift)
      else base[chunk] = start + shift
    }
    this.shift += shift
  }

  /** Adds the marks that overlap or touch part of the text to a buffer. */
  collect(from: number, to: number, found: MarkBuffer): void {
    const { reach, counts, marks } = this
    for (let chunk = this.chunkFrom(from - this.longestReach); chunk < this.chunks; chunk++) {
      const start = this.startOf(chunk)
      if (start > to) return
      if (start + reach[chunk]! < from) continue
      let at = chunk * CHUNK * FIELDS
      for (const end = at + counts[chunk]! * FIELDS; at < end; at += FIELDS) {
        const markStart = start + marks[at]!
        if (markStart > to) return
        const markEnd = start + marks[at + 1]!
        if (markEnd >= from) found.push(markStart, markEnd, marks[at + 2]!)
      }
    }
  }

  /** The first mark that starts at or after a position, or the last one before it. */
  nearest(position: number, direction: -1 | 1): { from: number; to: number; value: number } | null {
    // The mark is in the last chunk that starts before the position, or next to it.
    let chunk = Math.max(0, this.chunkFrom(position) - 1)
    for (; chunk >= 0 && chunk < this.chunks; chunk += direction) {
      const start = this.startOf(chunk)
      const count = this.counts[chunk]!
      for (let step = 0; step < count; step++) {
        const at = (chunk * CHUNK + (direction > 0 ? step : count - 1 - step)) * FIELDS
        const from = start + this.marks[at]!
        if (direction > 0 ? from >= position : from < position)
          return { from, to: start + this.marks[at + 1]!, value: this.marks[at + 2]! }
      }
    }
    return null
  }

  /** @internal */
  startOf(chunk: number): number {
    return this.base[chunk]! + (chunk < this.shiftedFrom ? 0 : this.shift)
  }

  /** @internal The first chunk that starts at or after a position. */
  chunkFrom(position: number): number {
    let low = 0
    let high = this.chunks
    while (low < high) {
      const middle = (low + high) >> 1
      if (this.startOf(middle) < position) low = middle + 1
      else high = middle
    }
    return low
  }

  private moveShift(to: number): void {
    const { base, shift, shiftedFrom } = this
    for (let chunk = shiftedFrom; chunk < to; chunk++) base[chunk]! += shift
    for (let chunk = to; chunk < shiftedFrom; chunk++) base[chunk]! -= shift
    this.shiftedFrom = to
  }

  private rewrite(chunk: number, changes: Changes, first: number, shift: number): void {
    const { marks, base } = this
    const oldBase = base[chunk]!
    // Only the changes that reach the chunk matter, but there may be many.
    const last = oldBase + this.reach[chunk]!
    let end = first
    while (end < changes.length && changes[end]!.from <= last) end++
    const near = first === 0 && end === changes.length ? changes : changes.slice(first, end)
    const begin = chunk * CHUNK * FIELDS
    const count = this.counts[chunk]!
    const endSide = this.grows ? 1 : -1
    let newBase = -1
    let reach = 0
    let kept = begin
    for (let at = begin; at < begin + count * FIELDS; at += FIELDS) {
      const from = oldBase + marks[at]!
      const to = oldBase + marks[at + 1]!
      const start = mapPosition(from, near, 1) + shift
      const stop = to === from ? start : mapPosition(to, near, endSide) + shift
      if (stop <= start && (to > from || isDeleted(from, near))) continue
      if (newBase < 0) newBase = start
      marks[kept] = start - newBase
      marks[kept + 1] = stop - newBase
      marks[kept + 2] = marks[at + 2]!
      if (stop - newBase > reach) reach = stop - newBase
      kept += FIELDS
    }
    const left = (kept - begin) / FIELDS
    this.total += left - count
    this.counts[chunk] = left
    this.reach[chunk] = reach
    if (reach > this.longestReach) this.longestReach = reach
    // An empty chunk still has to be in order.
    base[chunk] = newBase < 0 ? mapPosition(oldBase, near, 1) + shift : newBase
  }
}

/** Whether a position lies within deleted text. */
function isDeleted(position: number, changes: Changes): boolean {
  for (let index = 0; index < changes.length; index++)
    if (changes[index]!.from < position && position < changes[index]!.to) return true
  return false
}

/** How many marks start before a position. Not a method, so that only those who count load it. */
export function countBefore(set: MarkSet, position: number): number {
  const last = set.chunkFrom(position) - 1
  if (last < 0) return 0
  let count = 0
  for (let chunk = 0; chunk < last; chunk++) count += set.counts[chunk]!
  const base = set.startOf(last)
  let at = last * CHUNK * FIELDS
  for (const end = at + set.counts[last]! * FIELDS; at < end; at += FIELDS) {
    if (base + set.marks[at]! >= position) break
    count++
  }
  return count
}
