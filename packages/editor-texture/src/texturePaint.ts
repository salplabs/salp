import type { Rgba } from './color'

export type PaintShape = 'line' | 'rectangle' | 'ellipse'

export type PaintPoint = { x: number; y: number }

/** Paint one pixel with source-over compositing. Fully opaque strokes replace. */
export function paintPixel(
  data: ImageData,
  x: number,
  y: number,
  rgba: Rgba,
  lockAlpha = false
): boolean {
  if (x < 0 || y < 0 || x >= data.width || y >= data.height) return false
  const index = (y * data.width + x) * 4
  const destA = data.data[index + 3]! / 255
  if (lockAlpha && destA <= 0) return false
  const srcA = rgba[3] / 255
  if (srcA <= 0) return false
  const destR = data.data[index]!
  const destG = data.data[index + 1]!
  const destB = data.data[index + 2]!
  let nextR: number
  let nextG: number
  let nextB: number
  let nextA: number
  if (lockAlpha) {
    nextR = Math.round(rgba[0] * srcA + destR * (1 - srcA))
    nextG = Math.round(rgba[1] * srcA + destG * (1 - srcA))
    nextB = Math.round(rgba[2] * srcA + destB * (1 - srcA))
    nextA = data.data[index + 3]!
  } else if (srcA >= 1) {
    nextR = rgba[0]
    nextG = rgba[1]
    nextB = rgba[2]
    nextA = 255
  } else {
    const outA = srcA + destA * (1 - srcA)
    nextA = Math.round(outA * 255)
    const weight = outA > 0 ? 1 / outA : 0
    nextR = Math.round((rgba[0] * srcA + destR * destA * (1 - srcA)) * weight)
    nextG = Math.round((rgba[1] * srcA + destG * destA * (1 - srcA)) * weight)
    nextB = Math.round((rgba[2] * srcA + destB * destA * (1 - srcA)) * weight)
  }
  const changed =
    nextR !== destR || nextG !== destG || nextB !== destB || nextA !== data.data[index + 3]!
  data.data[index] = nextR
  data.data[index + 1] = nextG
  data.data[index + 2] = nextB
  data.data[index + 3] = nextA
  return changed
}

export type FloodFillOptions = {
  /** Composite onto existing alpha instead of replacing transparent texels. */
  lockAlpha?: boolean
  /** Restrict the editable area, e.g. to the active flipbook frame. */
  canPaint?: (x: number, y: number) => boolean
  /** Fill only the connected region (default) or every matching texel. */
  contiguous?: boolean
  /** Maximum per-channel difference (0–255) still treated as the same color. */
  tolerance?: number
  /** Apply a checkerboard to writes without interrupting region traversal. */
  dither?: boolean
}

/**
 * Mark texels matching the color at (x, y). Contiguous matching walks
 * 4-connected neighbors with a scanline stack; global matching compares
 * every texel. Returns null when the seed is outside the image.
 */
function matchColorRegion(
  data: ImageData,
  x: number,
  y: number,
  options: Pick<FloodFillOptions, 'canPaint' | 'contiguous' | 'tolerance'>,
  coverage?: Uint32Array
): Uint8Array | null {
  const { width, height } = data
  if (x < 0 || y < 0 || x >= width || y >= height) return null
  const canPaint = options.canPaint
  if (canPaint && !canPaint(x, y)) return null
  const pixels = data.data
  const seed = (y * width + x) * 4
  const r = pixels[seed]!
  const g = pixels[seed + 1]!
  const b = pixels[seed + 2]!
  const a = pixels[seed + 3]!
  const tolerance = Math.max(0, Math.min(255, Math.round(options.tolerance ?? 0)))
  const matches = (index: number) => {
    const offset = index * 4
    if (tolerance === 0) {
      return (
        pixels[offset] === r &&
        pixels[offset + 1] === g &&
        pixels[offset + 2] === b &&
        pixels[offset + 3] === a
      )
    }
    return (
      Math.abs(pixels[offset]! - r) <= tolerance &&
      Math.abs(pixels[offset + 1]! - g) <= tolerance &&
      Math.abs(pixels[offset + 2]! - b) <= tolerance &&
      Math.abs(pixels[offset + 3]! - a) <= tolerance
    )
  }
  const editable = (index: number) =>
    !canPaint || canPaint(index % width, Math.floor(index / width))
  const mask = new Uint8Array(width * height)

  if (options.contiguous === false) {
    for (let index = 0; index < mask.length; index++) {
      if (matches(index) && editable(index)) mask[index] = 1
    }
    return mask
  }

  // Scanline fill: each popped seed expands to a full horizontal run, then
  // pushes at most one seed per run above and below.
  const stack: number[] = [y * width + x]
  const fillable = (index: number) => !mask[index] && matches(index) && editable(index)
  while (stack.length > 0) {
    const index = stack.pop()!
    if (!fillable(index)) continue
    const row = Math.floor(index / width)
    const rowStart = row * width
    let left = index
    while (left > rowStart && fillable(left - 1)) left--
    let right = index
    while (right < rowStart + width - 1 && fillable(right + 1)) right++
    mask.fill(1, left, right + 1)
    if (coverage) {
      // Store indices plus one: zero denotes a row with no matching run.
      const offset = row * 2
      if (!coverage[offset] || left + 1 < coverage[offset]!) coverage[offset] = left + 1
      if (right + 1 > coverage[offset + 1]!) coverage[offset + 1] = right + 1
    }
    for (const neighborRow of [row - 1, row + 1]) {
      if (neighborRow < 0 || neighborRow >= height) continue
      const offset = (neighborRow - row) * width
      let inRun = false
      for (let i = left; i <= right; i++) {
        const neighbor = i + offset
        if (fillable(neighbor)) {
          if (!inRun) {
            stack.push(neighbor)
            inRun = true
          }
        } else {
          inRun = false
        }
      }
    }
  }
  return mask
}

/**
 * Flood-fill a region. Returns the dirty bounds, or null when nothing was
 * painted. The legacy positional `lockAlpha`/`canPaint` signature is kept.
 */
export function floodFill(
  data: ImageData,
  x: number,
  y: number,
  rgba: Rgba,
  lockAlphaOrOptions: boolean | FloodFillOptions = false,
  canPaint?: (x: number, y: number) => boolean
): { x: number; y: number; width: number; height: number } | null {
  const options: FloodFillOptions =
    typeof lockAlphaOrOptions === 'boolean'
      ? { lockAlpha: lockAlphaOrOptions, canPaint }
      : lockAlphaOrOptions
  if (x < 0 || y < 0 || x >= data.width || y >= data.height) return null
  const seed = (y * data.width + x) * 4
  if (
    (options.tolerance ?? 0) === 0 &&
    options.contiguous !== false &&
    data.data[seed] === rgba[0] &&
    data.data[seed + 1] === rgba[1] &&
    data.data[seed + 2] === rgba[2] &&
    data.data[seed + 3] === rgba[3]
  )
    return null
  // Retain each row's covered interval while discovering the region. A small
  // island on a large atlas then paints its coverage instead of rescanning
  // every atlas texel. Keep discovery before writes, including canPaint calls.
  // Tiny textures cannot repay the extra allocation; preserve their direct scan.
  const coverage =
    options.contiguous === false || data.width * data.height < 1024
      ? undefined
      : new Uint32Array(data.height * 2)
  const mask = matchColorRegion(data, x, y, options, coverage)
  if (!mask) return null
  let left = data.width
  let top = data.height
  let right = -1
  let bottom = -1
  if (!coverage) {
    for (let index = 0; index < mask.length; index++) {
      if (!mask[index]) continue
      const px = index % data.width
      const py = (index - px) / data.width
      if (options.dither && !ditherAllows(px, py)) continue
      if (!paintPixel(data, px, py, rgba, options.lockAlpha ?? false)) continue
      if (px < left) left = px
      if (px > right) right = px
      if (py < top) top = py
      if (py > bottom) bottom = py
    }
  } else {
    for (let py = 0; py < data.height; py++) {
      const row = py * data.width
      const start = coverage[py * 2]! - 1
      if (start < 0) continue
      const end = coverage[py * 2 + 1]!
      for (let index = start; index < end; index++) {
        if (!mask[index]) continue
        const px = index - row
        if (options.dither && !ditherAllows(px, py)) continue
        if (!paintPixel(data, px, py, rgba, options.lockAlpha ?? false)) continue
        if (px < left) left = px
        if (px > right) right = px
        if (py < top) top = py
        if (py > bottom) bottom = py
      }
    }
  }
  return right >= left
    ? { x: left, y: top, width: right - left + 1, height: bottom - top + 1 }
    : null
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value))
}

type RasterizeShapeOptions = {
  /** Fill rectangles/ellipses (default) or rasterize a 1px outline. */
  filled?: boolean
}

/**
 * Rasterize a pixel-art primitive. Keeping this independent from the canvas
 * component makes shape tools deterministic and easy to oracle-test.
 */
export function rasterizeShape(
  shape: PaintShape,
  from: PaintPoint,
  to: PaintPoint,
  width: number,
  height: number,
  options: RasterizeShapeOptions = {}
): PaintPoint[] {
  const points: PaintPoint[] = []
  const add = (x: number, y: number) => {
    if (x < 0 || y < 0 || x >= width || y >= height) return
    points.push({ x, y })
  }

  if (shape === 'line') {
    let x0 = Math.round(from.x)
    let y0 = Math.round(from.y)
    const x1 = Math.round(to.x)
    const y1 = Math.round(to.y)
    const dx = Math.abs(x1 - x0)
    const sx = x0 < x1 ? 1 : -1
    const dy = -Math.abs(y1 - y0)
    const sy = y0 < y1 ? 1 : -1
    let error = dx + dy
    while (true) {
      add(x0, y0)
      if (x0 === x1 && y0 === y1) break
      const twice = 2 * error
      if (twice >= dy) {
        error += dy
        x0 += sx
      }
      if (twice <= dx) {
        error += dx
        y0 += sy
      }
    }
    return points
  }

  const left = clamp(Math.min(from.x, to.x), 0, Math.max(0, width - 1))
  const right = clamp(Math.max(from.x, to.x), 0, Math.max(0, width - 1))
  const top = clamp(Math.min(from.y, to.y), 0, Math.max(0, height - 1))
  const bottom = clamp(Math.max(from.y, to.y), 0, Math.max(0, height - 1))
  const filled = options.filled !== false
  // Ellipse bounds come from the unclamped drag so that partially off-canvas
  // ellipses keep their curvature instead of being squashed into the canvas.
  const boundsLeft = Math.min(from.x, to.x)
  const boundsRight = Math.max(from.x, to.x)
  const boundsTop = Math.min(from.y, to.y)
  const boundsBottom = Math.max(from.y, to.y)
  const centerX = (boundsLeft + boundsRight) / 2
  const centerY = (boundsTop + boundsBottom) / 2
  const radiusX = Math.max((boundsRight - boundsLeft) / 2, 0.5)
  const radiusY = Math.max((boundsBottom - boundsTop) / 2, 0.5)
  // A small epsilon keeps the cardinal extremes inside the ellipse so even
  // tiny outlines touch every edge of their bounding box.
  const inside = (x: number, y: number) => {
    if (shape === 'rectangle') {
      return x >= boundsLeft && x <= boundsRight && y >= boundsTop && y <= boundsBottom
    }
    const dx = (x - centerX) / (radiusX + 0.25)
    const dy = (y - centerY) / (radiusY + 0.25)
    return dx * dx + dy * dy <= 1
  }
  for (let y = top; y <= bottom; y++) {
    for (let x = left; x <= right; x++) {
      if (!inside(x, y)) continue
      if (!filled && inside(x - 1, y) && inside(x + 1, y) && inside(x, y - 1) && inside(x, y + 1))
        continue
      add(x, y)
    }
  }
  return points
}

/**
 * Constrain a shape drag the way pixel artists expect while Shift is held:
 * lines snap to clean pixel-art angles (0°, 2:1, 45°, 1:2, 90°) and
 * rectangles/ellipses become squares/circles.
 */
export function constrainShapeEnd(shape: PaintShape, from: PaintPoint, to: PaintPoint): PaintPoint {
  const dx = to.x - from.x
  const dy = to.y - from.y
  if (shape !== 'line') {
    const size = Math.max(Math.abs(dx), Math.abs(dy))
    return { x: from.x + Math.sign(dx || 1) * size, y: from.y + Math.sign(dy || 1) * size }
  }
  const adx = Math.abs(dx)
  const ady = Math.abs(dy)
  if (adx === 0 && ady === 0) return { ...to }
  const angle = Math.atan2(ady, adx)
  const candidates = [0, Math.atan2(1, 2), Math.PI / 4, Math.atan2(2, 1), Math.PI / 2]
  let best = candidates[0]!
  for (const candidate of candidates) {
    if (Math.abs(candidate - angle) < Math.abs(best - angle)) best = candidate
  }
  const sx = Math.sign(dx) || 1
  const sy = Math.sign(dy) || 1
  if (best === 0) return { x: to.x, y: from.y }
  if (best === Math.PI / 2) return { x: from.x, y: to.y }
  if (best === Math.PI / 4) {
    const size = Math.max(adx, ady)
    return { x: from.x + sx * size, y: from.y + sy * size }
  }
  // Clean 2:1 runs are two texels per step: a major length of 2k-1 with a
  // minor length of k-1 makes Bresenham emit exactly that pattern.
  const steps = Math.max(1, Math.round((Math.max(adx, ady) + 1) / 2))
  if (adx >= ady) return { x: from.x + sx * (2 * steps - 1), y: from.y + sy * (steps - 1) }
  return { x: from.x + sx * (steps - 1), y: from.y + sy * (2 * steps - 1) }
}

export type BrushShape = 'square' | 'circle'

/**
 * Texel offsets covered by a brush of `size` texels. Even sizes extend one
 * texel further right/down, matching common pixel editors.
 */
export function brushFootprint(size: number, shape: BrushShape = 'square'): PaintPoint[] {
  const clamped = Math.max(1, Math.min(64, Math.floor(size) || 1))
  const start = 0 - Math.floor((clamped - 1) / 2)
  const end = start + clamped - 1
  const center = (start + end) / 2
  const radius = clamped / 2
  const offsets: PaintPoint[] = []
  for (let y = start; y <= end; y++) {
    for (let x = start; x <= end; x++) {
      if (shape === 'circle' && clamped > 2) {
        const dx = x - center
        const dy = y - center
        if (dx * dx + dy * dy > radius * radius) continue
      }
      offsets.push({ x, y })
    }
  }
  return offsets
}

/** Checkerboard dither mask: paints every other texel. */
export function ditherAllows(x: number, y: number): boolean {
  return ((x + y) & 1) === 0
}

/**
 * Pixel-perfect freehand stroke filter for 1px brushes. Feed every texel the
 * stroke visits; when the previous texel forms an "L" corner between its
 * neighbors it is reported for restoration, which yields clean 1px lines.
 *
 * A corner the stroke also painted elsewhere (a scribble crossing itself, or
 * jitter while the button is held) stays painted: only texels no retained
 * point of the stroke covers are reported.
 */
export class PixelPerfectStroke {
  private points: PaintPoint[] = []
  /** How many retained points of the stroke sit on each texel. */
  private readonly coverage = new Map<string, number>()

  /** Returns the texel that should be restored to its pre-stroke color. */
  push(point: PaintPoint): PaintPoint | null {
    const last = this.points[this.points.length - 1]
    if (last && last.x === point.x && last.y === point.y) return null
    this.points.push({ x: point.x, y: point.y })
    this.cover(point, 1)
    if (this.points.length < 3) return null
    const a = this.points[this.points.length - 3]!
    const b = this.points[this.points.length - 2]!
    const c = point
    const corner =
      (b.x === a.x || b.y === a.y) &&
      (b.x === c.x || b.y === c.y) &&
      Math.abs(a.x - c.x) === 1 &&
      Math.abs(a.y - c.y) === 1
    if (!corner) return null
    // Drop the corner so the following texel is judged against a clean line.
    this.points.splice(this.points.length - 2, 1)
    return this.cover(b, -1) ? null : b
  }

  /** Whether a retained point of the stroke sits on this texel. */
  covers(point: PaintPoint): boolean {
    return this.coverage.has(`${point.x},${point.y}`)
  }

  /** Count a point on or off its texel; returns whether the texel stays covered. */
  private cover(point: PaintPoint, delta: 1 | -1): boolean {
    const key = `${point.x},${point.y}`
    const count = (this.coverage.get(key) ?? 0) + delta
    if (count > 0) this.coverage.set(key, count)
    else this.coverage.delete(key)
    return count > 0
  }
}
