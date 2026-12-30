import type { FlipbookLayout } from '../flipbook'
import { unionPixelRect, type PixelRect } from '../pixelRegion'
import { compositeFrame, type CompositeOptions } from './composite'
import type { PackedColor } from './packedColor'
import { celKey, type Sprite } from './sprite'
import type { SpriteChange } from './spriteDocument'
import { createSprite } from './spriteEdits'
import { clipRect, TiledImage } from './tiledImage'

/**
 * A texture file as a sprite. A flipbook strip (`layout` from
 * `computeFlipbookLayout`) becomes one square frame per slot; anything else is
 * one frame. The file stays the source of truth: {@link spriteToStrip} writes
 * the same layout back, byte for byte when nothing was painted.
 */
export function spriteFromTexture(
  width: number,
  height: number,
  rgba: Uint8Array | Uint8ClampedArray,
  layout: FlipbookLayout | null = null,
  palette: readonly PackedColor[] = []
): Sprite {
  const size = layout?.frameSize ?? 0
  const slots = layout?.slotCount ?? 0
  // Only exact strips split; a remainder would be dropped on save.
  if (!layout || size !== width || slots < 1 || slots * size !== height)
    return createSprite(width, height, [TiledImage.fromRgba(width, height, rgba)], palette)
  const frames: TiledImage[] = []
  for (let slot = 0; slot < slots; slot++)
    frames.push(
      TiledImage.fromRgbaRegion(rgba, width, { x: 0, y: slot * size, width, height: size })
    )
  return createSprite(width, size, frames, palette)
}

/** Every frame composited and stacked top to bottom: the texture file's pixels. */
export function spriteToStrip(
  sprite: Sprite,
  options: Omit<CompositeOptions, 'rect' | 'out'> = {}
): { width: number; height: number; rgba: Uint8ClampedArray } {
  const { width } = sprite
  const frameHeight = sprite.height
  const height = frameHeight * sprite.frames.length
  const pixels = new Uint32Array(width * height)
  sprite.frames.forEach((frame, index) => {
    compositeFrame(sprite, frame.id, {
      ...options,
      out: pixels.subarray(index * width * frameHeight, (index + 1) * width * frameHeight)
    })
  })
  return { width, height, rgba: new Uint8ClampedArray(pixels.buffer) }
}

type PatchedStrip = {
  width: number
  height: number
  rgba: Uint8ClampedArray
  /** Bounding rect of changed strip pixels, or `null` when only hidden/reference layers changed. */
  dirty: PixelRect | null
}

/**
 * Incrementally update only the dirty regions of a previously flattened strip
 * after a non-structural {@link SpriteChange}. Returns `null` when a full
 * flatten ({@link spriteToStrip}) is required (structural edit or size mismatch).
 */
export function patchSpriteStrip(
  sprite: Sprite,
  previous: { width: number; height: number; rgba: Uint8ClampedArray },
  change: SpriteChange,
  options: Omit<CompositeOptions, 'rect' | 'out'> = {}
): PatchedStrip | null {
  if (change.structure) return null
  const { width, height: frameHeight } = sprite
  const stripHeight = frameHeight * sprite.frames.length
  if (
    previous.width !== width ||
    previous.height !== stripHeight ||
    previous.rgba.byteLength !== width * stripHeight * 4
  ) {
    return null
  }

  const regions = spriteStripRegions(sprite, change, options)
  const rgba = new Uint8ClampedArray(previous.rgba)
  const dst = new Uint32Array(rgba.buffer)
  let stripDirty: PixelRect | null = null
  for (const { rect, pixels } of regions) {
    writeStripRegion(dst, width, rect, pixels)
    stripDirty = stripDirty ? unionPixelRect(stripDirty, rect) : rect
  }
  return { width, height: stripHeight, rgba, dirty: stripDirty }
}

export type StripRegion = { rect: PixelRect; pixels: Uint32Array }

/** Capture changed pixels immediately, before the next gesture mutates the sprite.
 * Callers handle structural changes with spriteToStrip. */
export function spriteStripRegions(
  sprite: Sprite,
  change: SpriteChange,
  options: Omit<CompositeOptions, 'rect' | 'out'> = {}
): StripRegion[] {
  const regions: StripRegion[] = []
  const { width, height: frameHeight } = sprite
  // Most gestures edit one cel. Index by image only for multi-image changes.
  const single = change.pixels.length === 1 ? change.pixels[0] : undefined
  const byImage = single ? null : new Map<TiledImage, PixelRect>()
  if (byImage)
    for (const { image, bounds } of change.pixels) {
      const prior = byImage.get(image)
      byImage.set(image, prior ? unionPixelRect(prior, bounds) : bounds)
    }
  for (let frameIndex = 0; frameIndex < sprite.frames.length; frameIndex++) {
    const frame = sprite.frames[frameIndex]!
    let changed: PixelRect | undefined
    for (const layer of sprite.layers) {
      if (
        (!options.includeHidden && !layer.visible) ||
        (!options.includeReference && layer.kind === 'reference')
      )
        continue
      const image = sprite.cels.get(celKey(layer.id, frame.id))?.image
      if (!image) continue
      if (single) {
        if (image !== single.image) continue
        changed = single.bounds
        break
      }
      const bounds = byImage!.get(image)
      if (bounds) changed = changed ? unionPixelRect(changed, bounds) : bounds
    }
    const rect = changed && clipRect(changed, width, frameHeight)
    if (!rect) continue
    const composited = compositeFrame(sprite, frame.id, { ...options, rect })
    const frameY = frameIndex * frameHeight
    const stripRect: PixelRect = {
      x: rect.x,
      y: frameY + rect.y,
      width: rect.width,
      height: rect.height
    }
    regions.push({ rect: stripRect, pixels: composited })
  }
  return regions
}

export function writeStripRegion(
  dst: Uint32Array,
  width: number,
  rect: PixelRect,
  composited: Uint32Array
) {
  for (let row = 0; row < rect.height; row++) {
    const srcStart = row * rect.width
    const dstStart = (rect.y + row) * width + rect.x
    if (rect.height === 1) dst.set(composited, dstStart)
    else dst.set(composited.subarray(srcStart, srcStart + rect.width), dstStart)
  }
}
