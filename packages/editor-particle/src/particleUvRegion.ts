export type ParticleUvRect = {
  x: number
  y: number
  width: number
  height: number
}

/** Upper bound on drawn flipbook frames; long flipbooks are summarized. */
const MAX_PARTICLE_UV_FRAMES = 64

/** Frames a flipbook visits, in UV units. Non-finite inputs yield no frames. */
export function particleFlipbookFrames(
  base: readonly [number, number],
  size: readonly [number, number],
  step: readonly [number, number],
  maxFrame: number
): ParticleUvRect[] {
  if (![...base, ...size, ...step, maxFrame].every(Number.isFinite)) return []
  const count = Math.max(1, Math.min(MAX_PARTICLE_UV_FRAMES, Math.floor(maxFrame)))
  return Array.from({ length: count }, (_, index) => ({
    x: base[0] + step[0] * index,
    y: base[1] + step[1] * index,
    width: size[0],
    height: size[1]
  }))
}

/**
 * Convert a drag between two image-space points into a UV rectangle. The
 * Bedrock UV space is `textureSize` units across the whole image, which is
 * often not the pixel size (for example 128 units over a 16px texture).
 * Results snap to whole image pixels, expressed back in UV units.
 */
export function particleUvRectFromDrag(
  start: readonly [number, number],
  end: readonly [number, number],
  imageSize: readonly [number, number],
  textureSize: readonly [number, number]
): ParticleUvRect | null {
  const [imageWidth, imageHeight] = imageSize
  const [uvWidth, uvHeight] = textureSize
  if (!(imageWidth > 0 && imageHeight > 0 && uvWidth > 0 && uvHeight > 0)) return null
  const clampX = (value: number) => Math.max(0, Math.min(imageWidth, value))
  const clampY = (value: number) => Math.max(0, Math.min(imageHeight, value))
  const left = Math.floor(clampX(Math.min(start[0], end[0])))
  const top = Math.floor(clampY(Math.min(start[1], end[1])))
  // A click without movement selects the pixel under the pointer.
  const right = Math.max(left + 1, Math.ceil(clampX(Math.max(start[0], end[0]))))
  const bottom = Math.max(top + 1, Math.ceil(clampY(Math.max(start[1], end[1]))))
  const scaleX = uvWidth / imageWidth
  const scaleY = uvHeight / imageHeight
  const round = (value: number) => Math.round(value * 1000) / 1000
  return {
    x: round(left * scaleX),
    y: round(top * scaleY),
    width: round((Math.min(imageWidth, right) - left) * scaleX),
    height: round((Math.min(imageHeight, bottom) - top) * scaleY)
  }
}

/** Literal numeric pair, or null when either axis is a Molang expression. */
export function particleLiteralPair(value: unknown): [number, number] | null {
  if (!Array.isArray(value) || value.length < 2) return null
  const pair = value
    .slice(0, 2)
    .map(entry =>
      typeof entry === 'number'
        ? entry
        : typeof entry === 'string' && entry.trim() !== ''
          ? Number(entry)
          : Number.NaN
    )
  return pair.every(Number.isFinite) ? (pair as [number, number]) : null
}

/**
 * Move a region of a known size to the grid cell under an image-space point,
 * the way a sprite sheet is usually laid out. Returns null for invalid sizes.
 */
export function particleUvCellAt(
  point: readonly [number, number],
  cellSize: readonly [number, number],
  imageSize: readonly [number, number],
  textureSize: readonly [number, number]
): ParticleUvRect | null {
  const [width, height] = cellSize.map(Math.abs) as [number, number]
  if (!(
    width > 0 &&
    height > 0 &&
    imageSize[0] > 0 &&
    imageSize[1] > 0 &&
    textureSize[0] > 0 &&
    textureSize[1] > 0
  ))
    return null
  const uvX = Math.max(
    0,
    Math.min(textureSize[0] - 1e-9, (point[0] / imageSize[0]) * textureSize[0])
  )
  const uvY = Math.max(
    0,
    Math.min(textureSize[1] - 1e-9, (point[1] / imageSize[1]) * textureSize[1])
  )
  return {
    x: Math.floor(uvX / width) * width + (cellSize[0] < 0 ? width : 0),
    y: Math.floor(uvY / height) * height + (cellSize[1] < 0 ? height : 0),
    width: cellSize[0],
    height: cellSize[1]
  }
}
