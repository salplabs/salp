import type { CompiledBounds, CompiledElements } from '../core/types'

// A leaf block covers 32 adjacent elements. A drag rereads at most 32
// records per level, including the compiler's existing leaf bounds.
const width = 32
export class ElementBoundsIndex {
  private readonly levels: Float64Array[] = []

  constructor(private readonly elements: CompiledElements) {
    let count = elements.count
    do {
      count = Math.max(1, Math.ceil(count / width))
      const level = this.levels.push(new Float64Array(count * 6)) - 1
      for (let i = 0; i < count; i++) this.merge(level, i)
    } while (count > 1)
  }

  update(element: number) {
    for (let level = 0; level < this.levels.length; level++) {
      element = Math.floor(element / width)
      this.merge(level, element)
    }
  }

  /** Local geometry edits already mutate the compiled columns. Update
   * the two bounds vectors in the same live geometry, even at an extremum. */
  bounds(out: CompiledBounds = { min: [0, 0, 0], max: [0, 0, 0] }): CompiledBounds {
    const v = this.levels[this.levels.length - 1]!
    const valid = Number.isFinite(v[0])
    for (let i = 0; i < 3; i++) {
      out.min[i] = valid ? v[i]! : 0
      out.max[i] = valid ? v[3 + i]! : 0
    }
    return out
  }

  private merge(level: number, node: number) {
    const source = level ? this.levels[level - 1]! : this.elements.bounds
    const end = Math.min((node + 1) * width, level ? source.length / 6 : this.elements.count)
    const target = this.levels[level]!
    let x = Infinity,
      y = Infinity,
      z = Infinity,
      a = -Infinity,
      b = -Infinity,
      c = -Infinity
    for (let i = node * width; i < end; i++) {
      if (!level && !this.elements.faceCount[i]) continue
      const j = i * 6
      x = Math.min(x, source[j]!)
      y = Math.min(y, source[j + 1]!)
      z = Math.min(z, source[j + 2]!)
      a = Math.max(a, source[j + 3]!)
      b = Math.max(b, source[j + 4]!)
      c = Math.max(c, source[j + 5]!)
    }
    const offset = node * 6
    target[offset] = x
    target[offset + 1] = y
    target[offset + 2] = z
    target[offset + 3] = a
    target[offset + 4] = b
    target[offset + 5] = c
  }
}
