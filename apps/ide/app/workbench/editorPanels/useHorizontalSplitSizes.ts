import { type Accessor, createEffect, createMemo, createSignal, untrack } from '@solidjs/signals'

import { browserStorage, readStored, writeStored } from '~/shared/persistentStorage'

/**
 * Percentage widths for N horizontal editor panes, persisted to browser storage. The panes'
 * resizable group reports layouts; resetting makes them equal.
 */
export function useHorizontalSplitSizes(options: {
  storageKey: string
  paneCount: Accessor<number>
  minPercent?: number
}) {
  const storage = browserStorage()
  const minPercent = options.minPercent ?? 15
  let currentSizes: number[] = loadOrEqual(untrack(options.paneCount))
  const [sizes, publish] = createSignal(currentSizes)
  function setSizes(next: number[]) {
    currentSizes = next
    publish(next)
  }

  function equalSizes(count: number): number[] {
    if (count <= 0) {
      return []
    }
    const each = 100 / count
    return Array.from({ length: count }, () => each)
  }

  function loadOrEqual(count: number): number[] {
    try {
      const raw = readStored(storage, options.storageKey)
      if (!raw) {
        return equalSizes(count)
      }
      const parsed = JSON.parse(raw) as unknown
      if (!Array.isArray(parsed) || parsed.length !== count) {
        return equalSizes(count)
      }
      const nums = parsed.map(value => Number(value))
      if (nums.some(value => !Number.isFinite(value) || value < minPercent)) {
        return equalSizes(count)
      }
      const sum = nums.reduce((acc, value) => acc + value, 0)
      if (sum <= 0) {
        return equalSizes(count)
      }
      return nums.map(value => (value / sum) * 100)
    } catch {
      return equalSizes(count)
    }
  }

  function persist() {
    writeStored(storage, options.storageKey, JSON.stringify(currentSizes))
  }

  createEffect(options.paneCount, count => {
    if (count === currentSizes.length) return
    setSizes(loadOrEqual(count))
    persist()
  })

  function reset() {
    setSizes(equalSizes(untrack(options.paneCount)))
    persist()
  }

  /** A layout from the panes' resizable group, in percent; only a committed one persists. */
  function setLayout(next: readonly number[], commit = false) {
    if (next.length !== currentSizes.length || next.some(value => !Number.isFinite(value))) return
    const sum = next.reduce((total, value) => total + value, 0)
    if (sum <= 0) return
    setSizes(next.map(value => (value / sum) * 100))
    if (commit) persist()
  }

  const sizeStyle = createMemo(() => sizes().map(percent => `${percent}%`))

  return {
    sizes,
    sizeStyle,
    minPercent,
    setLayout,
    reset
  }
}
