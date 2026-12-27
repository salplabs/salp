import type { CompiledBounds, CompiledElements, CompiledFaces } from '../core/types'

/** Exact aggregate of authored element bounds; empty leaves contribute nothing. */
export class ElementBoundsIndex {
  private readonly base: number
  private readonly values: Float64Array
  private readonly present: Uint8Array

  constructor(
    private readonly elements: CompiledElements,
    faces: CompiledFaces
  ) {
    let base = 1
    while (base < elements.count) base *= 2
    this.base = base
    // Only internal nodes need new storage; leaves already live on elements.
    this.values = new Float64Array(base * 6)
    this.present = new Uint8Array(elements.count)
    for (let face = 0; face < faces.count; face++)
      if (faces.indexCount[face]! > 0) this.present[faces.element[face]!] = 1
    for (let node = base - 1; node >= 1; node--) this.merge(node)
  }

  update(element: number): void {
    for (let node = (this.base + element) >> 1; node >= 1; node >>= 1) this.merge(node)
  }

  bounds(): CompiledBounds {
    const min: [number, number, number] = [this.read(1, 0), this.read(1, 1), this.read(1, 2)]
    if (!Number.isFinite(min[0])) return { min: [0, 0, 0], max: [0, 0, 0] }
    return { min, max: [this.read(1, 3), this.read(1, 4), this.read(1, 5)] }
  }

  private read(node: number, axis: number): number {
    if (node < this.base) return this.values[node * 6 + axis]!
    const element = node - this.base
    if (!this.present[element]) return axis < 3 ? Infinity : -Infinity
    return this.elements.bounds[element * 6 + axis]!
  }

  private merge(node: number): void {
    for (let axis = 0; axis < 6; axis++) {
      const left = this.read(node * 2, axis)
      const right = this.read(node * 2 + 1, axis)
      this.values[node * 6 + axis] = axis < 3 ? Math.min(left, right) : Math.max(left, right)
    }
  }
}
