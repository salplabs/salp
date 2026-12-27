import type { FlipbookLayout } from '../flipbook'
import type { PixelRect } from '../pixelRegion'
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

  const dirtyByImage = new Map<TiledImage, PixelRect>()
  for (const entry of change.pixels) {
    const clipped = clipRect(entry.bounds, width, frameHeight)
    if (!clipped) continue
    const existing = dirtyByImage.get(entry.image)
    dirtyByImage.set(entry.image, existing ? unionPixelRect(existing, clipped) : clipped)
  }

  const layers = sprite.layers.filter(
    layer =>
      (options.includeHidden || layer.visible) &&
      (options.includeReference || layer.kind !== 'reference')
  )

  const dirtyByFrame = new Map<number, PixelRect>()
  if (dirtyByImage.size > 0 && layers.length > 0) {
    for (let frameIndex = 0; frameIndex < sprite.frames.length; frameIndex++) {
      const frame = sprite.frames[frameIndex]!
      let frameRect: PixelRect | undefined
      for (let layerIndex = 0; layerIndex < layers.length; layerIndex++) {
        const layer = layers[layerIndex]!
        const image = sprite.cels.get(celKey(layer.id, frame.id))?.image
        if (!image) continue
        const bounds = dirtyByImage.get(image)
        if (!bounds) continue
        frameRect = frameRect ? unionPixelRect(frameRect, bounds) : bounds
      }
      if (frameRect) dirtyByFrame.set(frameIndex, frameRect)
    }
  }

  const rgba = new Uint8ClampedArray(previous.rgba)
  if (dirtyByFrame.size === 0) {
    return { width, height: stripHeight, rgba, dirty: null }
  }

  const dst = new Uint32Array(rgba.buffer, rgba.byteOffset, rgba.byteLength >>> 2)
  let stripDirty: PixelRect | null = null
  for (const [frameIndex, rect] of dirtyByFrame) {
    const composited = compositeFrame(sprite, sprite.frames[frameIndex]!.id, {
      ...options,
      rect
    })
    const frameY = frameIndex * frameHeight
    for (let row = 0; row < rect.height; row++) {
      const srcStart = row * rect.width
      const dstStart = (frameY + rect.y + row) * width + rect.x
      dst.set(composited.subarray(srcStart, srcStart + rect.width), dstStart)
    }
    const stripRect: PixelRect = {
      x: rect.x,
      y: frameY + rect.y,
      width: rect.width,
      height: rect.height
    }
    stripDirty = stripDirty ? unionPixelRect(stripDirty, stripRect) : stripRect
  }

  return { width, height: stripHeight, rgba, dirty: stripDirty }
}

function unionPixelRect(left: PixelRect, right: PixelRect): PixelRect {
  const x = Math.min(left.x, right.x)
  const y = Math.min(left.y, right.y)
  return {
    x,
    y,
    width: Math.max(left.x + left.width, right.x + right.width) - x,
    height: Math.max(left.y + left.height, right.y + right.height) - y
  }
}
