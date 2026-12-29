import { NONE } from '@salpland/json-source/tape'
import type { FormSchema } from './formSchema'

/** A value of the file. */
export const FIELD = 0
/** A setting that the file doesn't have. */
export const ABSENT = 1
/** Something that is wrong with the row above. */
export const PROBLEM = 2

/** The visible lines of a form, as one array per property. A long file has tens of thousands. */
export class Rows {
  count = 0
  kind = new Uint8Array(64)
  /** The value of a field, the owner of an absent setting, or the value that has a problem. */
  entry = new Int32Array(64)
  depth = new Uint8Array(64)
  /** The row of the group around it, or {@link NONE}. */
  parent = new Int32Array(64)
  /** Its place among its siblings, the place of an absent setting in the schema, or the number of the problem. */
  detail = new Int32Array(64)
  /** What the value itself has to look like, if anybody knows. */
  readonly schema: (FormSchema | null)[] = []

  clear(): void {
    this.count = 0
    this.schema.length = 0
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
    if (row === this.kind.length) this.grow()
    this.kind[row] = kind
    this.entry[row] = entry
    this.depth[row] = depth
    this.parent[row] = parent
    this.detail[row] = detail
    this.schema.push(schema)
    return row
  }

  private grow(): void {
    const length = this.kind.length * 2
    for (const name of ['kind', 'depth'] as const) {
      const column = new Uint8Array(length)
      column.set(this[name])
      this[name] = column
    }
    for (const name of ['entry', 'parent', 'detail'] as const) {
      const column = new Int32Array(length)
      column.set(this[name])
      this[name] = column
    }
  }

  /** The row of a value. Fields are in the order of the file, but not everything between them is. */
  of(entry: number): number {
    const { kind, count } = this
    for (let row = 0; row < count; row++)
      if (this.entry[row] === entry && kind[row] === FIELD) return row
    return NONE
  }
}
