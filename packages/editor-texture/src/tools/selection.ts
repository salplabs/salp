import { selectionMask, type PixelRect } from '../pixelRegion'

export type SelectionMode = 'replace' | 'add' | 'subtract'

/**
 * A pixel selection as a byte per pixel. Painting, fills and moves only touch
 * pixels inside it. Immutable: every operation returns a new selection.
 */
export class Selection {
  private constructor(
    readonly width: number,
    readonly height: number,
    readonly mask: Uint8Array,
    /** Smallest rectangle holding every selected pixel. */
    readonly bounds: PixelRect
  ) {}

  static fromMask(width: number, height: number, mask: Uint8Array): Selection | null {
    let minX = width
    let minY = height
    let maxX = -1
    let maxY = -1
    for (let y = 0; y < height; y++) {
      const row = y * width
      for (let x = 0; x < width; x++) {
        if (!mask[row + x]) continue
        if (x < minX) minX = x
        if (x > maxX) maxX = x
        if (y < minY) minY = y
        if (y > maxY) maxY = y
      }
    }
    if (maxX < 0) return null
    return new Selection(width, height, mask, {
      x: minX,
      y: minY,
      width: maxX - minX + 1,
      height: maxY - minY + 1
    })
  }

  static rect(width: number, height: number, rect: PixelRect): Selection | null {
    return Selection.fromMask(width, height, selectionMask(width, height, [rect]))
  }

  static all(width: number, height: number): Selection {
    return Selection.rect(width, height, { x: 0, y: 0, width, height })!
  }

  contains(x: number, y: number): boolean {
    if (x < 0 || y < 0 || x >= this.width || y >= this.height) return false
    return this.mask[y * this.width + x] === 1
  }

  invert(): Selection | null {
    const mask = new Uint8Array(this.mask.length)
    for (let index = 0; index < mask.length; index++) mask[index] = this.mask[index] ? 0 : 1
    return Selection.fromMask(this.width, this.height, mask)
  }

  /** This selection shifted by `dx`,`dy`; pixels leaving the canvas drop out. */
  translate(dx: number, dy: number): Selection | null {
    const mask = new Uint8Array(this.mask.length)
    const { x, y, width, height } = this.bounds
    for (let row = y; row < y + height; row++) {
      const ty = row + dy
      if (ty < 0 || ty >= this.height) continue
      for (let column = x; column < x + width; column++) {
        const tx = column + dx
        if (tx < 0 || tx >= this.width || !this.mask[row * this.width + column]) continue
        mask[ty * this.width + tx] = 1
      }
    }
    return Selection.fromMask(this.width, this.height, mask)
  }

  /**
   * Edges between selected and unselected pixels as segments `[x1, y1, x2, y2]`,
   * for drawing marching ants. Each covers a whole straight run of edges.
   */
  outline(): Int32Array {
    const segments: number[] = []
    const { mask, width: stride, height: rows } = this
    const { x: left, y: top, width, height } = this.bounds
    const right = left + width
    const bottom = top + height
    /** Where the vertical run on each grid line started, or -1. */
    const open = new Int32Array(width + 1).fill(-1)
    // One line past the bounds on both axes closes the runs that reach them.
    for (let y = top; y <= bottom; y++) {
      const row = y * stride
      const above = row - stride
      const inRow = y < rows
      let start = -1
      for (let x = left; x <= right; x++) {
        const inColumn = x < stride
        const here = inRow && inColumn ? mask[row + x]! : 0
        const up = y > 0 && inColumn ? mask[above + x]! : 0
        const before = inRow && x > 0 ? mask[row + x - 1]! : 0
        if (here !== up) {
          if (start < 0) start = x
        } else if (start >= 0) {
          segments.push(start, y, x, y)
          start = -1
        }
        const line = x - left
        if (here !== before) {
          if (open[line]! < 0) open[line] = y
        } else if (open[line]! >= 0) {
          segments.push(x, open[line]!, x, y)
          open[line] = -1
        }
      }
    }
    return Int32Array.from(segments)
  }
}

/** Combine `next` into `current` the way marquee modifiers do (Shift adds, Alt subtracts). */
export function combineSelection(
  current: Selection | null,
  next: Selection | null,
  mode: SelectionMode
): Selection | null {
  if (mode === 'replace' || !current) return mode === 'subtract' ? current : next
  if (!next) return current
  const mask = new Uint8Array(current.mask)
  for (let index = 0; index < mask.length; index++) {
    if (!next.mask[index]) continue
    mask[index] = mode === 'add' ? 1 : 0
  }
  return Selection.fromMask(current.width, current.height, mask)
}
