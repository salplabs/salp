import { createMemo } from 'solid-js'

/** Elements are added in steps, so resizing a list doesn't change the pool with every row. */
const STEP = 4
/** The slot of the one row that stays mounted outside the window. */
const PINNED = -1

export type RowPool = {
  /** One entry per mounted row element. An entry keeps its element while the list scrolls. */
  slots(): readonly number[]
  /** The row that a slot shows now, or -1 while it shows none. */
  rowAt(slot: number): number
}

/**
 * A fixed set of row elements for a scrolling list of any length. Every row has its own slot,
 * `row % size`, so scrolling by one row hands one element new data and leaves the others alone.
 */
export function createRowPool(options: {
  count(): number
  rowHeight(): number
  scrollTop(): number
  viewportHeight(): number
  /** Rows kept ready above and below the visible ones. */
  overscan(): number
  /** A row that must stay mounted wherever the list scrolls, such as the active one, or -1. */
  pinned(): number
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
  const mounted = createMemo(() => Math.min(size(), options.count()))
  const slots = createMemo(() => {
    const all: number[] = []
    for (let slot = 0; slot < mounted(); slot++) all.push(slot)
    all.push(PINNED)
    return all
  })
  return {
    slots,
    rowAt(slot) {
      const start = first()
      const count = options.count()
      if (slot === PINNED) {
        const row = options.pinned()
        return row < count && (row < start || row >= start + size()) ? row : -1
      }
      const row = start + ((slot - (start % size()) + size()) % size())
      return row < count ? row : -1
    }
  }
}
