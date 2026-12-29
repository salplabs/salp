import { createRoot, createSignal, flush } from 'solid-js'
import { expect, it } from 'vite-plus/test'
import { createRowPool } from './row-pool'

function fixture(count: number) {
  return createRoot(dispose => {
    const [length, setLength] = createSignal(count)
    const [scrollTop, setScrollTop] = createSignal(0)
    const [pinned, setPinned] = createSignal(-1)
    const pool = createRowPool({
      count: length,
      rowHeight: () => 10,
      scrollTop,
      viewportHeight: () => 100,
      overscan: () => 2,
      pinned
    })
    const set = (change: () => void) => {
      change()
      flush()
    }
    return {
      dispose,
      slots: () => pool.slots(),
      shown: () => pool.slots().map(slot => pool.rowAt(slot)),
      rows: () =>
        pool
          .slots()
          .map(slot => pool.rowAt(slot))
          .filter(row => row >= 0)
          .sort((a, b) => a - b),
      scroll: (top: number) => set(() => setScrollTop(top)),
      resize: (next: number) => set(() => setLength(next)),
      pin: (row: number) => set(() => setPinned(row))
    }
  })
}
const range = (from: number, to: number) =>
  Array.from({ length: to - from }, (_, index) => from + index)

it('covers the viewport and the rows around it, whatever the length', () => {
  const pool = fixture(100_000)
  expect(pool.rows()).toEqual(range(0, 16))
  pool.scroll(5000)
  expect(pool.rows()).toEqual(range(498, 514))
  pool.scroll(1e9)
  expect(pool.rows()).toEqual(range(99_984, 100_000))
  pool.dispose()
})

it('gives one slot new data when the list scrolls by one row', () => {
  const pool = fixture(1000)
  pool.scroll(500)
  const before = pool.shown()
  pool.scroll(510)
  const after = pool.shown()
  expect(after.filter((row, slot) => row !== before[slot])).toEqual([64])
  pool.dispose()
})

it('keeps the pinned row wherever the list scrolls, and shows it once', () => {
  const pool = fixture(1000)
  pool.pin(3)
  expect(pool.rows()).toEqual(range(0, 16))
  pool.scroll(5000)
  expect(pool.rows()).toEqual([3, ...range(498, 514)])
  pool.resize(2)
  expect(pool.rows()).toEqual([0, 1])
  pool.resize(0)
  expect(pool.rows()).toEqual([])
  pool.dispose()
})

it('keeps the elements of a list that got shorter for the next longer one', () => {
  const pool = fixture(1000)
  const slots = pool.slots()
  pool.resize(3)
  expect(pool.rows()).toEqual([0, 1, 2])
  expect(pool.slots()).toBe(slots)
  pool.resize(1000)
  expect(pool.slots()).toBe(slots)
  pool.dispose()
})
