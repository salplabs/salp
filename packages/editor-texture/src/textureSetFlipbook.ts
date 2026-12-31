import {
  extractFrameImageData,
  flipbookLayoutIsReadOnly,
  type FlipbookLayout,
  type ResolvedFlipbook
} from './flipbook'

type TextureSetFlipbookValidation = {
  valid: boolean
  message: string | null
}

export function flipbookIntervalMs(ticksPerFrame: number | undefined): number {
  return Math.max(50, ((ticksPerFrame ?? 10) / 20) * 1000)
}

export function advanceFlipbookPlayback(
  step: number,
  elapsedMs: number,
  sequenceLength: number,
  ticksPerFrame: number | undefined
): { step: number; remainingMs: number; advanced: boolean } {
  if (sequenceLength < 1) return { step: 0, remainingMs: 0, advanced: false }
  const interval = flipbookIntervalMs(ticksPerFrame)
  if (elapsedMs < interval) return { step, remainingMs: elapsedMs, advanced: false }
  const steps = Math.max(1, Math.floor(elapsedMs / interval))
  return {
    step: (step + steps) % sequenceLength,
    remainingMs: elapsedMs - steps * interval,
    advanced: true
  }
}

/**
 * Validate the image-backed layers that will be combined into one animated
 * material. Uniform layers are intentionally omitted from this map.
 */
export function validateTextureSetFlipbookLayers(
  resolved: ResolvedFlipbook,
  layers: Readonly<Record<string, Pick<ImageData, 'width' | 'height'> | null>>
): TextureSetFlipbookValidation {
  if (flipbookLayoutIsReadOnly(resolved.warnings)) {
    return {
      valid: false,
      message: resolved.warnings[0]?.message ?? 'The flipbook layout is invalid.'
    }
  }

  const { imageWidth, imageHeight } = resolved.layout
  for (const [name, image] of Object.entries(layers)) {
    if (!image) continue
    if (image.width !== imageWidth || image.height !== imageHeight) {
      return {
        valid: false,
        message: `${name.replaceAll('_', ' ')} is ${image.width}×${image.height}; animated texture-set maps must all match the ${imageWidth}×${imageHeight} color strip.`
      }
    }
  }

  return { valid: true, message: null }
}

/** Extract the source slot used by an animated texture-set material. */
export function extractTextureSetFrame(
  image: ImageData,
  slot: number,
  layout: FlipbookLayout
): ImageData {
  const clampedSlot = Math.max(0, Math.min(layout.slotCount - 1, Math.floor(slot)))
  return extractFrameImageData(image, clampedSlot, layout)
}
