/**
 * Every distinct string once, as a small number. Comparing two labels or names compares numbers,
 * and whatever is known about a name lives in an array instead of a map.
 */
export class Strings {
  private readonly ids = new Map<string, number>([['', 0]])
  private readonly texts = ['']

  get size(): number {
    return this.texts.length
  }

  id(text: string): number {
    let id = this.ids.get(text)
    if (id === undefined) {
      id = this.texts.length
      this.ids.set(text, id)
      this.texts.push(text)
    }
    return id
  }

  /** The number of a text, or -1 if nothing had this text so far. */
  find(text: string): number {
    return this.ids.get(text) ?? -1
  }

  text(id: number): string {
    return this.texts[id]!
  }
}

type Column =
  | Int32Array<ArrayBuffer>
  | Uint32Array<ArrayBuffer>
  | Float32Array<ArrayBuffer>
  | Uint16Array<ArrayBuffer>
  | Uint8Array<ArrayBuffer>

/** A copy of a column with room for `size` entries. Doubles, so that growing is rare. */
export function grown<T extends Column>(column: T, size: number, fill = 0): T {
  const length = Math.max(size, column.length * 2)
  const next = new (column.constructor as new (length: number) => T)(length)
  next.set(column)
  if (fill) next.fill(fill, column.length)
  return next
}
