import { grown } from '@salplabs/columns'

// Tags live in the length column so moving a suffix only touches starts.
export const TRAILING = 1 << 31
export const MULTILINE = 1 << 30
const empty = new Int32Array(0)

/** Sorted, disjoint JSONC tokens. A single shared offset moves the whole suffix while typing.
 * Crossing the split materializes only the offsets between the previous edit and this one. */
export class CommentRanges {
  private starts = empty
  private lengths = empty
  private split = 0
  private shift = 0
  count = 0

  start(i: number): number {
    return this.starts[i]! + (i >= this.split ? this.shift : 0)
  }

  end(i: number): number {
    return this.start(i) + (this.lengths[i]! & ~(TRAILING | MULTILINE))
  }

  trailing(i: number): boolean {
    return this.lengths[i]! < 0
  }

  multiline(i: number): boolean {
    return !!(this.lengths[i]! & MULTILINE)
  }

  lowerBound(position: number): number {
    let low = 0
    let high = this.count
    while (low < high) {
      const mid = (low + high) >>> 1
      if (this.start(mid) < position) low = mid + 1
      else high = mid
    }
    return low
  }

  private reserve(count: number): void {
    if (count <= this.starts.length) return
    const n = Math.max(8, count, this.starts.length * 2)
    this.starts = grown(this.starts, n)
    this.lengths = grown(this.lengths, n)
  }

  take(source: CommentRanges): void {
    this.starts = source.starts
    this.lengths = source.lengths
    this.count = source.count
    this.split = this.shift = 0
    source.starts = source.lengths = empty
    source.count = 0
  }

  push(from: number, to: number, tag: number): void {
    this.reserve(this.count + 1)
    this.starts[this.count] = from
    this.lengths[this.count++] = (to - from) | tag
  }

  private move(split: number): void {
    const { starts, shift } = this
    if (shift) {
      for (let i = this.split; i < split; i++) starts[i]! += shift
      for (let i = split; i < this.split; i++) starts[i]! -= shift
    }
    this.split = split
  }

  /** Scalar edits never intersect a comment. Positions supplied in new document coordinates. */
  growAfter(position: number, delta: number): void {
    if (!this.count || !delta) return
    this.move(this.lowerBound(position))
    this.shift += delta
  }

  /** Follow an edit that broke the text. Whatever repairs it reads everything in between again,
   * so of comments in there only what is in front of it has to stay. */
  shiftAround(from: number, to: number, delta: number): void {
    const end = this.lowerBound(to)
    this.move(end)
    this.shift += delta
    for (let i = end - 1; i >= 0 && this.end(i) > from; i--) {
      this.starts[i] = Math.min(this.starts[i]!, from)
      this.lengths[i] = from - this.starts[i]!
    }
  }

  /** Commit a successful reparse. Failed attempts only ever wrote into the scratch buffer. */
  splice(from: number, to: number, delta: number, fresh: CommentRanges): boolean {
    const first = this.lowerBound(from)
    const end = this.lowerBound(to)
    this.move(first)
    this.shift += delta
    const next = first + fresh.count
    if (next !== end) {
      this.reserve(this.count + next - end)
      this.starts.copyWithin(next, end, this.count)
      this.lengths.copyWithin(next, end, this.count)
      this.count += next - end
    }
    for (let i = 0; i < fresh.count; i++) {
      this.starts[first + i] = fresh.starts[i]!
      this.lengths[first + i] = fresh.lengths[i]!
    }
    this.split = next
    return first !== end || fresh.count !== 0
  }
}
