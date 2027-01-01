export type PixelRect = {
  x: number
  y: number
  width: number
  height: number
}

type PixelClip = {
  width: number
  height: number
  pixels: Uint8ClampedArray
}

export function normalizeRect(
  x0: number,
  y0: number,
  x1: number,
  y1: number,
  canvasWidth: number,
  canvasHeight: number
): PixelRect | null {
  const left = Math.min(x0, x1)
  const top = Math.min(y0, y1)
  const right = Math.max(x0, x1)
  const bottom = Math.max(y0, y1)
  const x = Math.max(0, left)
  const y = Math.max(0, top)
  const width = Math.min(canvasWidth, right + 1) - x
  const height = Math.min(canvasHeight, bottom + 1) - y
  if (width <= 0 || height <= 0) return null
  return { x, y, width, height }
}

export function pointInRect(x: number, y: number, rect: PixelRect): boolean {
  return x >= rect.x && y >= rect.y && x < rect.x + rect.width && y < rect.y + rect.height
}

export function extractRegion(data: ImageData, rect: PixelRect): PixelClip {
  const pixels = new Uint8ClampedArray(rect.width * rect.height * 4)
  for (let row = 0; row < rect.height; row++) {
    const srcStart = ((rect.y + row) * data.width + rect.x) * 4
    const srcEnd = srcStart + rect.width * 4
    pixels.set(data.data.subarray(srcStart, srcEnd), row * rect.width * 4)
  }
  return { width: rect.width, height: rect.height, pixels }
}

export function selectionMask(
  width: number,
  height: number,
  regions: readonly PixelRect[],
  originX = 0,
  originY = 0
): Uint8Array {
  const mask = new Uint8Array(Math.max(0, width * height))
  for (const region of regions) {
    const x0 = Math.max(0, Math.floor(region.x) - originX)
    const y0 = Math.max(0, Math.floor(region.y) - originY)
    const x1 = Math.min(width, Math.ceil(region.x + region.width) - originX)
    const y1 = Math.min(height, Math.ceil(region.y + region.height) - originY)
    if (x1 <= x0) continue
    for (let y = y0; y < y1; y++) {
      mask.fill(1, y * width + x0, y * width + x1)
    }
  }
  return mask
}

export function unionPixelRect(left: PixelRect, right: PixelRect): PixelRect {
  const x = Math.min(left.x, right.x)
  const y = Math.min(left.y, right.y)
  return {
    x,
    y,
    width: Math.max(left.x + left.width, right.x + right.width) - x,
    height: Math.max(left.y + left.height, right.y + right.height) - y
  }
}
