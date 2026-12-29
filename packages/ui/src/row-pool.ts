import { createMemo } from 'solid-js'

/** Elements are added in steps, so resizing a list doesn't change the pool with every row. */
const STEP = 4

export type RowPool = {
  /** One entry per row element. An entry keeps its element for as long as the list exists. */
  slots(): readonly number[]
  /** The row that a slot shows now, or -1 while its element has to hide. */
  rowAt(slot: number): number
  /** The rows that have an element now, by slot, and -1 for the others. Don't change it. */
  shown(): Int32Array
}

/**
 * A fixed set of row elements for a scrolling list of any length. A row keeps its element while it
 * is in view, and rows that come into view take the elements of those that left. So scrolling by
 * one row hands one element new data and leaves the others alone. Elements that a shorter list
 * doesn't need stay for the next longer one.
 */
export function createRowPool(options: {
  count(): number
  rowHeight(): number
  scrollTop(): number
  viewportHeight(): number
  /** Rows kept ready above and below the visible ones. */
  overscan(): number
  /** A row that must keep its element wherever the list scrolls, such as the active one, or -1. */
  pinned(): number
  /** Identifies rows whose position changes, so that a moved row keeps its element too. */
  keys?: {
    keyOf(row: number): string
    /** The row that has the key now, if any. */
    rowOf(key: string): number | undefined
  }
}): RowPool {
  const size = createMemo(() => {
    const visible = Math.ceil(options.viewportHeight() / options.rowHeight()) + 1
    return Math.ceil((visible + options.overscan() * 2) / STEP) * STEP
  })
  const first = createMemo(() =>
    Math.max(
      0,
      Math.min(
        options.count() - size(),
        Math.floor(options.scrollTop() / options.rowHeight()) - options.overscan()
      )
    )
  )
  /** The pinned row while the window doesn't show it, or -1. */
  const outside = createMemo(() => {
    const row = options.pinned()
    return row < options.count() && (row < first() || row >= first() + size()) ? row : -1
  })
  /** What each slot showed last, also while it is hidden. */
  const last: (string | number)[] = []
  const rowOf = (key: string | number) =>
    typeof key === 'number' ? key : (options.keys!.rowOf(key) ?? -1)
  const shown = createMemo<Int32Array>((before = new Int32Array(0)) => {
    const start = first()
    const end = Math.min(options.count(), start + size())
    const extra = outside()
    const next = new Int32Array(Math.max(before.length, end - start + (extra < 0 ? 0 : 1))).fill(-1)
    const placed = new Uint8Array(end - start + 1)
    const place = (row: number) => (row === extra ? end : row) - start
    for (let slot = 0; slot < last.length; slot++) {
      const row = rowOf(last[slot]!)
      if (row < 0 || ((row < start || row >= end) && row !== extra) || placed[place(row)]) continue
      placed[place(row)] = 1
      next[slot] = row
    }
    let free = 0
    for (let index = 0; index <= end - start; index++) {
      const row = index === end - start ? extra : start + index
      if (row < 0 || placed[index]) continue
      while (next[free]! >= 0) free++
      next[free] = row
      last[free] = options.keys ? options.keys.keyOf(row) : row
    }
    return next.length === before.length && next.every((row, slot) => row === before[slot])
      ? before
      : next
  })
  const slots = createMemo<readonly number[]>(before =>
    before?.length === shown().length ? before : Array.from(shown(), (_, slot) => slot)
  )
  return { slots, rowAt: slot => shown()[slot] ?? -1, shown }
}
