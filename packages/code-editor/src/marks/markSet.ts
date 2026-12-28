import { mapPosition, type Changes } from '../model/changes'

/** Marks per chunk. An edit rewrites the marks of one chunk and moves the others as a whole. */
const CHUNK = 256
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

/**
 * Ranges that move along with the text: diagnostics, semantic tokens, search results and so on.
 * Each has a number that its owner gives a meaning.
 *
 * All marks lie in one array, sorted by where they start. They count from the start of their
 * chunk, so an edit in front of a chunk changes a single number for all of its marks.
 */
export class MarkSet {
  private marks: Int32Array<ArrayBuffer> = new Int32Array(0)
  private chunks = 0
  /** By chunk: where it starts in the text, where its marks end at most, and how many it has. */
  private base = new Int32Array(0)
  private reach = new Int32Array(0)
  private counts = new Int32Array(0)
  private total = 0
  private readonly grows: boolean
  /** Changes whenever marks were set, moved or removed. */
  version = 0

  constructor({ grows = false }: MarkOptions = {}) {
    this.grows = grows
  }

  get length(): number {
    return this.total
  }

  /** Replaces all marks. They have to be sorted by their start. */
  set(from: ArrayLike<number>, to: ArrayLike<number>, value: ArrayLike<number>): void {
    const { length } = from
    this.version++
    this.total = length
    this.chunks = Math.ceil(length / CHUNK)
    if (this.marks.length < length * FIELDS) this.marks = new Int32Array(length * FIELDS)
    if (this.base.length < this.chunks) {
      this.base = new Int32Array(this.chunks)
      this.reach = new Int32Array(this.chunks)
      this.counts = new Int32Array(this.chunks)
    }
    const { marks } = this
    for (let chunk = 0, index = 0; chunk < this.chunks; chunk++) {
      const base = from[index]!
      const end = Math.min(length, index + CHUNK)
      this.base[chunk] = base
      this.counts[chunk] = end - index
      let reach = 0
      for (let at = index * FIELDS; index < end; index++, at += FIELDS) {
        const markEnd = to[index]! - base
        marks[at] = from[index]! - base
        marks[at + 1] = markEnd
        marks[at + 2] = value[index]!
        if (markEnd > reach) reach = markEnd
      }
      this.reach[chunk] = reach
    }
  }

  clear(): void {
    if (!this.total) return
    this.version++
    this.total = this.chunks = 0
  }

  /**
   * Replaces the marks that start in part of the text, for answers about that part only. The new
   * ones have to be sorted and start in it as well.
   */
  replace(from: number, to: number, marks: MarkBuffer): void {
    const kept = new MarkBuffer()
    let isInserted = false
    const insert = () => {
      isInserted = true
      for (let index = 0; index < marks.length; index++)
        kept.push(marks.from[index]!, marks.to[index]!, marks.value[index]!)
    }
    for (let chunk = 0; chunk < this.chunks; chunk++) {
      const base = this.base[chunk]!
      let at = chunk * CHUNK * FIELDS
      for (const end = at + this.counts[chunk]! * FIELDS; at < end; at += FIELDS) {
        const start = base + this.marks[at]!
        if (start >= from && start < to) continue
        if (start >= to && !isInserted) insert()
        kept.push(start, base + this.marks[at + 1]!, this.marks[at + 2]!)
      }
    }
    if (!isInserted) insert()
    const { length } = kept
    this.set(
      kept.from.subarray(0, length),
      kept.to.subarray(0, length),
      kept.value.subarray(0, length)
    )
  }

  /** Moves the marks along with the text. Marks whose text was deleted disappear. */
  apply(changes: Changes): void {
    if (!this.total || !changes.length) return
    this.version++
    const { base, reach } = this
    let shift = 0
    let next = 0
    for (let chunk = 0; chunk < this.chunks; chunk++) {
      const start = base[chunk]!
      // Changes that end in front of the chunk only move it.
      while (next < changes.length && changes[next]!.to < start) {
        const { from, to, insert } = changes[next++]!
        shift += insert.length - (to - from)
      }
      if (next < changes.length && changes[next]!.from <= start + reach[chunk]!)
        this.rewrite(chunk, changes, next, shift)
      else base[chunk] = start + shift
    }
  }

  /** Adds the marks that overlap or touch part of the text to a buffer. */
  collect(from: number, to: number, found: MarkBuffer): void {
    const { base, reach, counts, marks } = this
    for (let chunk = 0; chunk < this.chunks; chunk++) {
      const start = base[chunk]!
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
    let found: { from: number; to: number; value: number } | null = null
    for (let chunk = 0; chunk < this.chunks; chunk++) {
      const start = this.base[chunk]!
      if (direction < 0 && start >= position) break
      const following = chunk + 1 < this.chunks ? this.base[chunk + 1]! : Infinity
      if (following < position) continue
      let at = chunk * CHUNK * FIELDS
      for (const end = at + this.counts[chunk]! * FIELDS; at < end; at += FIELDS) {
        const from = start + this.marks[at]!
        if (direction > 0 ? from < position : from >= position) continue
        found = { from, to: start + this.marks[at + 1]!, value: this.marks[at + 2]! }
        if (direction > 0) return found
      }
    }
    return found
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
    // An empty chunk still has to be in order.
    base[chunk] = newBase < 0 ? mapPosition(oldBase, near, 1) + shift : newBase
  }
}

/** Whether a position lies within deleted text. */
function isDeleted(position: number, changes: Changes): boolean {
  for (const { from, to } of changes) if (from < position && position < to) return true
  return false
}
