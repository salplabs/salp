import { createMemo } from 'solid-js'

/** Where a row stands in the hierarchy, as a screen reader says it. */
export type TreePlace = {
  /** From 1 for the outermost rows. */
  readonly level: number
  /** The row that contains this one, or -1. */
  readonly parent: number
  /** From 1, among the rows with the same parent. */
  readonly position: number
  /** How many rows have the same parent, with this one. */
  readonly siblings: number
}

/**
 * The visible rows of a tree by their number, from 0 at the top. A tree asks only for the rows
 * that it shows, so a list of tens of thousands can work them out then instead of holding an
 * object for each. Make a new one whenever anything about the rows changes. Shorter lists are
 * simpler as an array, which {@link arrayRows} turns into this.
 */
export type TreeRows<T> = {
  readonly length: number
  /** The item of a row, or undefined if there is no such row. */
  at(row: number): T | undefined
  /** The row whose item has this key now, or -1. */
  rowOf(key: string): number
  placeOf(row: number): TreePlace
}

/** The rows of an array whose items only name their level. */
export function arrayRows<T>(
  items: readonly T[],
  keyOf: (item: T) => string,
  levelOf?: (item: T) => number | undefined
): TreeRows<T> {
  const rows = createMemo(() => new Map(items.map((item, row) => [keyOf(item), row])))
  const places = createMemo(() => readPlaces(items, levelOf))
  return {
    get length() {
      return items.length
    },
    at: row => items[row],
    rowOf: key => rows().get(key) ?? -1,
    placeOf(row) {
      const { levels, parents, positions, counts } = places()
      const parent = parents[row]!
      return {
        level: levels[row]!,
        parent,
        position: positions[row]!,
        siblings: counts[parent + 1]!
      }
    }
  }
}

function readPlaces<T>(items: readonly T[], levelOf?: (item: T) => number | undefined) {
  const count = items.length
  const levels = new Uint16Array(count)
  const parents = new Int32Array(count)
  const positions = new Int32Array(count)
  /** How many rows a parent has; those without one count at 0, those of row `n` at `n + 1`. */
  const counts = new Int32Array(count + 1)
  const path: number[] = []
  for (let row = 0; row < count; row++) {
    const level = Math.min(path.length + 1, Math.max(1, levelOf?.(items[row]!) ?? 1))
    const parent = level > 1 ? path[level - 2]! : -1
    path.length = level - 1
    path.push(row)
    levels[row] = level
    parents[row] = parent
    positions[row] = ++counts[parent + 1]!
  }
  return { levels, parents, positions, counts }
}
