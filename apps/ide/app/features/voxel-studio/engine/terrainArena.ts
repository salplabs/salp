/**
 * Quad storage for the terrain renderer: pages of fixed capacity, each with a
 * sorted free list of `[start, length]` ranges. A section's quads occupy one
 * contiguous range of one page, so a page draws all of its sections with one
 * multi-draw call and an edit rewrites only that range.
 */

/** Quads per row of a page texture (one RGBA32UI texel each). */
import { PAGE_WIDTH as ARENA_ROW_QUADS } from '@salplabs/pyrosome/world'
export { ARENA_ROW_QUADS }
const FIRST_PAGE_ROWS = 64
// 8 MB pages keep the shared index buffer (24 bytes per quad of the largest
// page) small; more pages only add one draw call each.
const MAX_PAGE_ROWS = 256

export type ArenaRange = { page: number; start: number; count: number }

type ArenaPage = {
  /** Capacity in quads; a multiple of [`ARENA_ROW_QUADS`]. */
  capacity: number
  /** Free ranges sorted by start, as `[start, length]` pairs. */
  free: number[]
  used: number
}

/**
 * `onPage` creates GPU storage for a new page; optional `onReleasePage` frees
 * GPU storage when a secondary page (`page > 0`) becomes completely empty.
 * Pages grow geometrically from 2 MB up to 8 MB; a larger section gets a page
 * of its own size.
 */
export function createTerrainArena(
  onPage: (page: number, rows: number) => void,
  onReleasePage?: (page: number) => void
) {
  const pages: ArenaPage[] = []
  let nextRows = FIRST_PAGE_ROWS

  function addPage(quads: number): number {
    const rows = Math.max(nextRows, Math.ceil(quads / ARENA_ROW_QUADS))
    nextRows = Math.min(MAX_PAGE_ROWS, nextRows * 2)
    const capacity = rows * ARENA_ROW_QUADS
    const reusable = pages.findIndex(page => page.capacity === 0)
    const index = reusable >= 0 ? reusable : pages.length
    pages[index] = { capacity, free: [0, capacity], used: 0 }
    onPage(index, rows)
    return index
  }

  function takeFrom(page: number, count: number): number {
    const entry = pages[page]!
    if (entry.capacity === 0) return -1
    const { free } = entry
    // First fit keeps low addresses dense, which keeps draws coherent.
    for (let index = 0; index < free.length; index += 2) {
      const length = free[index + 1]!
      if (length < count) continue
      const start = free[index]!
      if (length === count) free.splice(index, 2)
      else {
        free[index] = start + count
        free[index + 1] = length - count
      }
      entry.used += count
      return start
    }
    return -1
  }

  /** A range of `count > 0` quads. */
  function allocate(count: number): ArenaRange {
    for (let page = 0; page < pages.length; page++) {
      const start = takeFrom(page, count)
      if (start >= 0) return { page, start, count }
    }
    const page = addPage(count)
    return { page, start: takeFrom(page, count), count }
  }

  function release(range: ArenaRange) {
    const entry = pages[range.page]
    if (!entry || entry.capacity === 0 || range.count <= 0) return
    const { free } = entry
    entry.used -= range.count
    // Free empty overflow pages so peak GPU memory shrinks after flying far.
    if (entry.used === 0 && range.page > 0 && onReleasePage) {
      entry.capacity = 0
      free.length = 0
      onReleasePage(range.page)
      return
    }
    // Binary search for the first free range after `range.start`.
    let low = 0
    let high = free.length / 2
    while (low < high) {
      const middle = (low + high) >> 1
      if (free[middle * 2]! < range.start) low = middle + 1
      else high = middle
    }
    let index = low * 2
    let start = range.start
    let length = range.count
    // Coalesce with the previous and next free ranges.
    if (index > 0 && free[index - 2]! + free[index - 1]! === start) {
      index -= 2
      start = free[index]!
      length += free[index + 1]!
      free.splice(index, 2)
    }
    if (index < free.length && start + length === free[index]!) {
      length += free[index + 1]!
      free.splice(index, 2)
    }
    free.splice(index, 0, start, length)
  }

  return {
    pages: pages as readonly ArenaPage[],
    allocate,
    release,
    /** Quads currently allocated across pages. */
    used: () => pages.reduce((sum, page) => sum + page.used, 0),
    capacity: () => pages.reduce((sum, page) => sum + page.capacity, 0)
  }
}
