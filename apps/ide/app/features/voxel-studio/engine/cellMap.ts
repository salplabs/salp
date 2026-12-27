import type { Cell } from './studioTypes'

const EMPTY = -1

/**
 * Insertion-ordered map keyed by integer block positions. Positions and values
 * sit in dense arrays, so lookups build no string keys; like `Map`, writing an
 * existing position keeps its place.
 */
export class CellMap<T> {
  /** Values in first-insertion order. */
  readonly values: T[] = []
  private coordinates = new Int32Array(3 * 16)
  /** Open-addressed value indices; the length is a power of two. */
  private slots = new Int32Array(32).fill(EMPTY)

  get size(): number {
    return this.values.length
  }

  get(cell: Cell): T | undefined {
    const index = this.slots[this.slotOf(cell.x, cell.y, cell.z)]!
    return index === EMPTY ? undefined : this.values[index]
  }

  set(cell: Cell, value: T): void {
    let slot = this.slotOf(cell.x, cell.y, cell.z)
    const existing = this.slots[slot]!
    if (existing !== EMPTY) {
      this.values[existing] = value
      return
    }
    const index = this.values.length
    if (index * 2 >= this.slots.length) {
      this.grow()
      slot = this.slotOf(cell.x, cell.y, cell.z)
    }
    this.coordinates[index * 3] = cell.x
    this.coordinates[index * 3 + 1] = cell.y
    this.coordinates[index * 3 + 2] = cell.z
    this.slots[slot] = index
    this.values.push(value)
  }

  /** The slot holding this position, or the free slot where it belongs. */
  private slotOf(x: number, y: number, z: number): number {
    const { slots, coordinates } = this
    const mask = slots.length - 1
    let hash = Math.imul(x, 0x9e3779b1) ^ Math.imul(y, 0x85ebca77) ^ Math.imul(z, 0xc2b2ae3d)
    hash = Math.imul(hash ^ (hash >>> 15), 0x7feb352d)
    let slot = (hash ^ (hash >>> 16)) & mask
    for (;;) {
      const index = slots[slot]!
      if (
        index === EMPTY ||
        (coordinates[index * 3] === x &&
          coordinates[index * 3 + 1] === y &&
          coordinates[index * 3 + 2] === z)
      )
        return slot
      slot = (slot + 1) & mask
    }
  }

  private grow(): void {
    const { coordinates } = this
    this.slots = new Int32Array(this.slots.length * 2).fill(EMPTY)
    this.coordinates = new Int32Array((this.slots.length / 2) * 3)
    this.coordinates.set(coordinates)
    for (let index = 0; index < this.values.length; index++) {
      const slot = this.slotOf(
        coordinates[index * 3]!,
        coordinates[index * 3 + 1]!,
        coordinates[index * 3 + 2]!
      )
      this.slots[slot] = index
    }
  }
}
