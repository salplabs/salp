import { NONE } from '@salpland/json-source/tape'
import type { FormSchema } from './formSchema'

/** A value of the file. */
export const FIELD = 0
/** A setting that the file doesn't have. */
export const ABSENT = 1
/** Something that is wrong with the row above. */
export const PROBLEM = 2

/** An authored comment. Negative detail on a field is the complement of an inline comment index. */
export const COMMENT = 3

const COLUMNS = ['kind', 'entry', 'depth', 'parent', 'detail'] as const

/** The visible lines of a form, as one array per property. A long file has tens of thousands. */
export class Rows {
  count = 0
  kind = new Uint8Array(64)
  /** The value of a field, the owner of an absent setting, or the value that has a problem. */
  entry = new Int32Array(64)
  depth = new Uint16Array(64)
  /** The row of the group around it, or {@link NONE}. */
  parent = new Int32Array(64)
  /** Its place among its siblings, the place of an absent setting in the schema, or the number of the problem. */
  detail = new Int32Array(64)
  /** What the value itself has to look like, if anybody knows. May be longer than there are rows. */
  readonly schema: (FormSchema | null)[] = []

  clear(): void {
    this.count = 0
  }

  add(
    kind: number,
    entry: number,
    depth: number,
    parent: number,
    detail: number,
    schema: FormSchema | null
  ): number {
    const row = this.count++
    if (row === this.kind.length) this.reserve(row + 1)
    this.kind[row] = kind
    this.entry[row] = entry
    this.depth[row] = depth
    this.parent[row] = parent
    this.detail[row] = detail
    this.schema[row] = schema
    return row
  }

  reserve(count: number): void {
    if (count <= this.kind.length) return
    const length = Math.max(count + (count >> 3), this.kind.length * 2)
    this.kind = grownTo(this.kind, new Uint8Array(length))
    this.depth = grownTo(this.depth, new Uint16Array(length))
    for (const name of ['entry', 'parent', 'detail'] as const)
      this[name] = grownTo(this[name], new Int32Array(length))
  }

  /** Puts all rows of `from` in the place of those from `first` to `end`. */
  splice(first: number, end: number, from: Rows): void {
    const { count, schema } = this
    const next = first + from.count
    const grown = next - end
    this.reserve(count + grown)
    if (grown) {
      for (const name of COLUMNS) this[name].copyWithin(next, end, count)
      if (grown > 0) for (let row = count - 1; row >= end; row--) schema[row + grown] = schema[row]!
      else for (let row = end; row < count; row++) schema[row + grown] = schema[row]!
      const { parent } = this
      for (let row = next; row < count + grown; row++)
        if (parent[row]! >= end) parent[row]! += grown
    }
    for (const name of COLUMNS) this[name].set(from[name].subarray(0, from.count), first)
    for (let row = 0; row < from.count; row++) schema[first + row] = from.schema[row]!
    this.count = count + grown
  }

  /** The first row behind a row and everything that is listed in it. */
  after(row: number): number {
    const { depth, kind, count } = this
    const level = depth[row]!
    let next = row + 1
    while (next < count && (depth[next]! > level || kind[next] === PROBLEM)) next++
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

function grownTo<T extends Uint8Array | Uint16Array | Int32Array>(column: T, grown: T): T {
  grown.set(column)
  return grown
}
