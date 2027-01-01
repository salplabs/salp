import type { PackedColor } from '../sprite/packedColor'

/** Largest channel difference between two packed colors, alpha included. */
export function colorDistance(a: PackedColor, b: PackedColor): number {
  let max = 0
  for (let shift = 0; shift < 32; shift += 8) {
    const delta = Math.abs(((a >>> shift) & 0xff) - ((b >>> shift) & 0xff))
    if (delta > max) max = delta
  }
  return max
}

/**
 * Pixels that match the color at `x`,`y` within `tolerance` (0–255 per
 * channel): the 4-connected region when `contiguous`, otherwise every matching
 * pixel. Returns `null` when the start is outside the image.
 */
export function matchColorRegion(
  width: number,
  height: number,
  read: (x: number, y: number) => PackedColor,
  x: number,
  y: number,
  tolerance: number,
  contiguous: boolean,
  selection?: Uint8Array
): Uint8Array | null {
  if (x < 0 || y < 0 || x >= width || y >= height) return null
  const target = read(x, y)
  const matches = (px: number, py: number) =>
    (!selection || selection[py * width + px] === 1) &&
    colorDistance(read(px, py), target) <= tolerance
  return scanRegion(width, height, x, y, contiguous, matches)
}

/** Optional coverage stores each row's first and last matched indices plus one. */
export function scanRegion(
  width: number,
  height: number,
  x: number,
  y: number,
  contiguous: boolean,
  matches: (x: number, y: number) => boolean,
  coverage?: Uint32Array
): Uint8Array {
  const mask = new Uint8Array(width * height)
  if (!contiguous) {
    for (let py = 0; py < height; py++)
      for (let px = 0; px < width; px++) if (matches(px, py)) mask[py * width + px] = 1
    return mask
  }
  // Scanline fill: each popped seed fills its whole horizontal run.
  const stack: number[] = [x, y]
  while (stack.length) {
    const sy = stack.pop()!
    const sx = stack.pop()!
    if (mask[sy * width + sx] || !matches(sx, sy)) continue
    let left = sx
    while (left > 0 && !mask[sy * width + left - 1] && matches(left - 1, sy)) left--
    let right = sx
    while (right < width - 1 && !mask[sy * width + right + 1] && matches(right + 1, sy)) right++
    mask.fill(1, sy * width + left, sy * width + right + 1)
    if (coverage) {
      const row = sy * 2
      const start = sy * width + left + 1
      const end = sy * width + right + 1
      if (!coverage[row] || start < coverage[row]!) coverage[row] = start
      if (end > coverage[row + 1]!) coverage[row + 1] = end
    }
    for (let ny = sy - 1; ny <= sy + 1; ny += 2) {
      if (ny < 0 || ny >= height) continue
      let inRun = false
      for (let px = left; px <= right; px++) {
        const open = !mask[ny * width + px] && matches(px, ny)
        if (open && !inRun) stack.push(px, ny)
        inRun = open
      }
    }
  }
  return mask
}
