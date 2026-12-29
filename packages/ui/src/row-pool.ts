import { createMemo } from 'solid-js'

/** Elements are added in steps, so resizing a list doesn't change the pool with every row. */
const STEP = 4
/** The slot of the one row that stays mounted outside the window. */
const PINNED = -1

export type RowPool = {
  /** One entry per row element. An entry keeps its element for as long as the list exists. */
  slots(): readonly number[]
  /** The row that a slot shows now, or -1 while its element has to hide. */
  rowAt(slot: number): number
}

/**
 * A fixed set of row elements for a scrolling list of any length. Every row has its own slot,
 * `row % size`, so scrolling by one row hands one element new data and leaves the others alone.
 * Elements that a shorter list doesn't need stay for the next longer one.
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
  /** The pinned row while the window doesn't show it, or -1. */
  const outside = createMemo(() => {
    const row = options.pinned()
    return row < options.count() && (row < first() || row >= first() + size()) ? row : -1
  })
  const slots = createMemo<readonly number[]>((before = []) => {
    const isPinned = before[0] === PINNED
    const mounted = before.length - (isPinned ? 1 : 0)
    const needed = Math.max(mounted, Math.min(size(), options.count()))
    if (needed === mounted && (isPinned || outside() < 0)) return before
    const all: number[] = isPinned || outside() >= 0 ? [PINNED] : []
    for (let slot = 0; slot < needed; slot++) all.push(slot)
    return all
  })
  return {
    slots,
    rowAt(slot) {
      if (slot === PINNED) return outside()
      if (slot >= size()) return -1
      const start = first()
      const row = start + ((slot - (start % size()) + size()) % size())
      return row < options.count() ? row : -1
    }
  }
}
