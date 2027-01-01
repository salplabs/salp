const COLUMNS = ['kind', 'start', 'length', 'size', 'parent', 'keyBack', 'key'] as const

export class Columns {
  kind: Uint8Array<ArrayBuffer>
  start: Int32Array<ArrayBuffer>
  length: Int32Array<ArrayBuffer>
  /** Entries up to the next sibling, itself included. */
  size: Int32Array<ArrayBuffer>
  /** The container around it, or {@link NONE}. */
  parent: Int32Array<ArrayBuffer>
  /** From the start of the key to the start of the value, or 0 without a key. */
  keyBack: Int32Array<ArrayBuffer>
  key: Int32Array<ArrayBuffer>
  count = 0

  constructor(room: number) {
    this.kind = new Uint8Array(room)
    this.start = new Int32Array(room)
    this.length = new Int32Array(room)
    this.size = new Int32Array(room)
    this.parent = new Int32Array(room)
    this.keyBack = new Int32Array(room)
    this.key = new Int32Array(room)
  }

  reserve(count: number): void {
    if (count <= this.kind.length) return
    // Half as much again, because what is not used is the largest part of a file in memory.
    this.resize(Math.max(count, this.kind.length + (this.kind.length >> 1)))
  }

  /** Lets go of most of the room that a guess was wrong about. */
  trim(): void {
    const { count } = this
    if (this.kind.length > count + (count >> 3) + 64) this.resize(count + (count >> 4))
  }

  private resize(length: number): void {
    for (const name of COLUMNS) {
      const column = new (this[name].constructor as typeof Int32Array)(length)
      column.set(this[name].subarray(0, length))
      this[name] = column as Int32Array<ArrayBuffer> & Uint8Array<ArrayBuffer>
    }
  }

  push(kind: number, start: number, keyBack: number, key: number, parent: number): number {
    const at = this.count++
    if (at === this.kind.length) this.reserve(this.count)
    this.kind[at] = kind
    this.start[at] = start
    this.parent[at] = parent
    this.keyBack[at] = keyBack
    this.key[at] = key
    return at
  }

  /** Puts all entries of `from` in the place of those from `first` to `end`. */
  splice(first: number, end: number, from: Columns): void {
    const { count } = this
    const next = first + from.count
    this.reserve(count + next - end)
    for (const name of COLUMNS) {
      const column = this[name]
      if (next !== end) column.copyWithin(next, end, count)
      const source = from[name]
      // Faster than a view of the source for the few entries of a typical edit.
      if (from.count < 256) for (let at = 0; at < from.count; at++) column[first + at] = source[at]!
      else column.set(source.subarray(0, from.count), first)
    }
    this.count = count + next - end
  }
}
