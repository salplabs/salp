import { describe, expect, it } from 'vitest'
import { ARENA_ROW_QUADS, createTerrainArena } from './terrainArena'

describe('terrain arena', () => {
  it('allocates first fit, coalesces released ranges and reuses them', () => {
    const pages: Array<[number, number]> = []
    const arena = createTerrainArena((page, rows) => pages.push([page, rows]))
    const a = arena.allocate(100)
    const b = arena.allocate(50)
    const c = arena.allocate(25)
    expect(pages).toEqual([[0, 64]])
    expect([a.start, b.start, c.start]).toEqual([0, 100, 150])
    arena.release(a)
    arena.release(c)
    expect(arena.pages[0]!.free).toEqual([0, 100, 150, 64 * ARENA_ROW_QUADS - 150])
    arena.release(b)
    // Everything coalesces back into one range.
    expect(arena.pages[0]!.free).toEqual([0, 64 * ARENA_ROW_QUADS])
    expect(arena.used()).toBe(0)
    expect(arena.allocate(120).start).toBe(0)
  })

  it('grows pages geometrically and gives oversized sections a page of their own', () => {
    const pages: number[] = []
    const arena = createTerrainArena((_page, rows) => pages.push(rows))
    arena.allocate(64 * ARENA_ROW_QUADS)
    arena.allocate(10)
    arena.allocate(5000 * ARENA_ROW_QUADS)
    expect(pages).toEqual([64, 128, 5000])
    expect(arena.capacity()).toBe((64 + 128 + 5000) * ARENA_ROW_QUADS)
    const range = arena.allocate(1)
    // The second page still has room.
    expect(range.page).toBe(1)
  })

  it('keeps free lists sorted under random churn', () => {
    const arena = createTerrainArena(() => {})
    const live: ReturnType<typeof arena.allocate>[] = []
    let seed = 7
    const random = () => (seed = (seed * 16807) % 2147483647) / 2147483647
    for (let step = 0; step < 2000; step++) {
      if (live.length && random() < 0.45) {
        const [range] = live.splice(Math.floor(random() * live.length), 1)
        arena.release(range!)
      } else live.push(arena.allocate(1 + Math.floor(random() * 3000)))
      for (const page of arena.pages) {
        for (let index = 2; index < page.free.length; index += 2)
          expect(page.free[index - 2]! + page.free[index - 1]!).toBeLessThan(page.free[index]!)
      }
    }
    // Live ranges never overlap.
    const sorted = [...live].sort((a, b) => a.page - b.page || a.start - b.start)
    for (let index = 1; index < sorted.length; index++) {
      const previous = sorted[index - 1]!
      const current = sorted[index]!
      if (previous.page === current.page)
        expect(previous.start + previous.count).toBeLessThanOrEqual(current.start)
    }
    expect(arena.used()).toBe(live.reduce((sum, range) => sum + range.count, 0))
  })

  it('releases empty secondary pages and reuses freed page slots', () => {
    const created: number[] = []
    const freed: number[] = []
    const arena = createTerrainArena(
      page => created.push(page),
      page => freed.push(page)
    )
    const first = arena.allocate(64 * ARENA_ROW_QUADS)
    const second = arena.allocate(10)
    expect(second.page).toBe(1)
    arena.release(second)
    expect(freed).toEqual([1])
    expect(arena.capacity()).toBe(64 * ARENA_ROW_QUADS)
    // Page 0 stays allocated as the baseline when emptied.
    arena.release(first)
    expect(freed).toEqual([1])
    // Allocating again beyond page 0 reuses slot 1 instead of growing unboundedly.
    arena.allocate(64 * ARENA_ROW_QUADS)
    const reused = arena.allocate(10)
    expect(reused.page).toBe(1)
    expect(created).toEqual([0, 1, 1])
  })
})
