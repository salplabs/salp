import { grown } from '@salplabs/columns'
import { NONE } from '@salplabs/json-source/tape'
import type { Shape } from './shapes'

/** A value of the file. */
export const FIELD = 0
/** A setting that the file doesn't have. */
export const ABSENT = 1
/** Something that is wrong with the outermost group, which has no row of its own. */
export const PROBLEM = 2

/** An authored comment. Negative detail on a field is the complement of an inline comment index. */
export const COMMENT = 3

const COLUMNS = ['kind', 'entry', 'depth', 'parent', 'detail'] as const

/** The visible lines of a form, as one array per property. A long file has tens of thousands. */
export class Rows {
  /** Parent indices refer to the full list even while building part of it. */
  offset = 0
  count = 0
  kind = new Uint8Array(64)
  /** The value of a field, the owner of an absent setting, or the group that has a problem. */
  entry = new Int32Array(64)
  depth = new Uint16Array(64)
  /** The row of the group around it, or {@link NONE}. */
  parent = new Int32Array(64)
  /** Its place among its siblings, the place of an absent setting in the schema, or the number of the problem. */
  detail = new Int32Array(64)
  /** What the value itself has to look like, if anybody knows. Empty behind the last row. */
  readonly shape: (Shape | null)[] = []

  clear(offset = 0): void {
    this.offset = offset
    this.count = 0
  }

  add(
    kind: number,
    entry: number,
    depth: number,
    parent: number,
    detail: number,
    shape: Shape | null
  ): number {
    const row = this.count++
    if (row === this.kind.length) this.reserve(row + 1)
    this.kind[row] = kind
    this.entry[row] = entry
    this.depth[row] = depth
    this.parent[row] = parent
    this.detail[row] = detail
    this.shape[row] = shape
    return row
  }

  reserve(count: number): void {
    if (count <= this.kind.length) return
    count += count >> 3
    this.kind = grown(this.kind, count)
    this.depth = grown(this.depth, count)
    for (const name of ['entry', 'parent', 'detail'] as const) this[name] = grown(this[name], count)
  }

  /**
   * Lets go of the shapes of rows that are gone, if there were `before` rows. Their places stay,
   * because an array that got shorter is allocated again for the next rows.
   */
  release(before: number): void {
    this.shape.fill(null, this.count, before)
  }

  /** Replaces a range and returns the first row after it. */
  splice(from: Rows, end: number): number {
    const first = from.offset
    const { count, shape } = this
    const next = first + from.count
    const grown = next - end
    this.reserve(count + grown)
    if (grown) {
      for (const name of COLUMNS) this[name].copyWithin(next, end, count)
      if (grown > 0) for (let row = count - 1; row >= end; row--) shape[row + grown] = shape[row]!
      else for (let row = end; row < count; row++) shape[row + grown] = shape[row]!
      const { parent } = this
      for (let row = next; row < count + grown; row++)
        if (parent[row]! >= end) parent[row]! += grown
    }
    for (const name of COLUMNS) this[name].set(from[name].subarray(0, from.count), first)
    for (let row = 0; row < from.count; row++) shape[first + row] = from.shape[row]!
    this.count = count + grown
    this.release(count)
    from.shape.fill(null, 0, from.count)
    return next
  }

  /** The first row behind a row and everything that is listed in it. */
  after(row: number): number {
    const { depth, count } = this
    const level = depth[row]!
    let next = row + 1
    while (next < count && depth[next]! > level) next++
    return next
  }

  /** The row of a value, or {@link NONE}. Fields are in the order of the file. */
  of(entry: number): number {
    const { kind } = this
    let low = 0
    let high = this.count
    while (low < high) {
      const middle = (low + high) >> 1
      let row = middle
      while (row >= low && kind[row] !== FIELD) row--
      if (row < low) low = middle + 1
      else if (this.entry[row] === entry) return row
      else if (this.entry[row]! < entry) low = middle + 1
      else high = row
    }
    return NONE
  }
}
