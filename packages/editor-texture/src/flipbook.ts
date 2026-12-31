import { extractRegion } from './pixelRegion'
import { makeImageData } from '@salplabs/asset-source/imageData'
import type { PixelRect } from './pixelRegion'
import type { FlipbookEntry } from './flipbookFile'

export type FlipbookLayout = {
  imageWidth: number
  imageHeight: number
  replicate: number
  frameSize: number
  slotCount: number
  /** Source frame slot indices used during playback, in order. */
  playbackSequence: number[]
  /** Maximum slot index referenced by playback (+1 for slot count needed). */
  requiredSlotCount: number
}

type FlipbookValidationWarning = {
  code:
    | 'slot_mismatch'
    | 'invalid_replicate'
    | 'invalid_dimensions'
    | 'invalid_frames'
    | 'non_divisible_height'
    | 'empty_sequence'
  message: string
}

export type ResolvedFlipbook = {
  entry: FlipbookEntry
  jsonPath: string | null
  entryIndex: number
  layout: FlipbookLayout
  /** True when inferred from PNG dimensions without a JSON entry. */
  heuristic: boolean
  warnings: FlipbookValidationWarning[]
}

/** Metadata that cannot be mapped to a trustworthy square-frame layout. */
export function flipbookLayoutIsReadOnly(warnings: FlipbookValidationWarning[]): boolean {
  return warnings.some(
    warning =>
      warning.code === 'invalid_dimensions' ||
      warning.code === 'invalid_replicate' ||
      warning.code === 'invalid_frames' ||
      warning.code === 'non_divisible_height' ||
      warning.code === 'empty_sequence' ||
      warning.code === 'slot_mismatch'
  )
}

export type FlipbookViewMode = 'single' | 'strip'

/** Expand `frames` field to playback slot indices. */
export function expandPlaybackSequence(
  frames: number | number[] | undefined,
  slotCount: number
): number[] {
  if (frames === undefined) {
    return slotCount > 0 ? Array.from({ length: slotCount }, (_, index) => index) : []
  }
  if (typeof frames === 'number') {
    const count = Math.max(0, Math.floor(frames))
    return Array.from({ length: count }, (_, index) => index)
  }
  if (Array.isArray(frames)) {
    return frames.map(value => Math.floor(value))
  }
  return []
}

export function computeFlipbookLayout(
  imageWidth: number,
  imageHeight: number,
  entry: FlipbookEntry
): FlipbookLayout {
  const rawReplicate = entry.replicate ?? 1
  const replicate =
    Number.isFinite(rawReplicate) && rawReplicate > 0 ? Math.max(1, Math.floor(rawReplicate)) : 1
  // Bedrock flipbooks are vertical strips of square source frames. `replicate`
  // changes the pixel sampling size used by the game; it does not turn the
  // strip into a horizontal atlas or change the source frame rectangle.
  const frameSize = Math.max(1, Math.floor(imageWidth))
  const slotCount = frameSize > 0 ? Math.floor(imageHeight / frameSize) : 0
  const playbackSequence = expandPlaybackSequence(entry.frames, slotCount)
  const requiredSlotCount =
    playbackSequence.length > 0 ? Math.max(...playbackSequence) + 1 : slotCount

  return {
    imageWidth,
    imageHeight,
    replicate,
    frameSize,
    slotCount,
    playbackSequence,
    requiredSlotCount
  }
}

export function validateFlipbookLayout(
  layout: FlipbookLayout,
  entry?: FlipbookEntry
): FlipbookValidationWarning[] {
  const warnings: FlipbookValidationWarning[] = []
  const { imageWidth, imageHeight, frameSize, slotCount, requiredSlotCount, playbackSequence } =
    layout

  if (
    imageWidth <= 0 ||
    imageHeight <= 0 ||
    !Number.isFinite(imageWidth) ||
    !Number.isFinite(imageHeight)
  ) {
    warnings.push({
      code: 'invalid_dimensions',
      message: 'Flipbook dimensions must be positive finite pixel sizes.'
    })
  }

  const rawReplicate = entry?.replicate
  const validReplicate =
    rawReplicate === undefined ||
    (Number.isFinite(rawReplicate) &&
      Number.isInteger(rawReplicate) &&
      (rawReplicate === 1 || (rawReplicate >= 2 && rawReplicate % 2 === 0)))
  if (frameSize <= 0 || !Number.isFinite(frameSize) || layout.replicate < 1 || !validReplicate) {
    warnings.push({
      code: 'invalid_replicate',
      message:
        'Replicate must be 1 (default) or a positive multiple of 2; it does not change the square source frame size.'
    })
  }

  const frames = entry?.frames
  if (
    typeof frames === 'number' ||
    (Array.isArray(frames) &&
      frames.some(value => !Number.isFinite(value) || value < 0 || !Number.isInteger(value)))
  ) {
    warnings.push({
      code: 'invalid_frames',
      message:
        'Bedrock flipbook frames must be an array of non-negative integer slot indices; legacy scalar counts are read-only.'
    })
  }

  if (frameSize > 0 && imageHeight % frameSize !== 0) {
    warnings.push({
      code: 'non_divisible_height',
      message: `Texture height is not divisible by frame size (${frameSize}px).`
    })
  }

  if (playbackSequence.length === 0) {
    warnings.push({
      code: 'empty_sequence',
      message: 'Flipbook has no animation frames defined.'
    })
  }

  if (requiredSlotCount > slotCount) {
    warnings.push({
      code: 'slot_mismatch',
      message: `Animation references frame slot ${requiredSlotCount - 1} but PNG only has ${slotCount} slot(s).`
    })
  }

  return warnings
}

export function frameRect(slotIndex: number, layout: FlipbookLayout): PixelRect {
  const y = slotIndex * layout.frameSize
  return {
    x: 0,
    y,
    width: layout.frameSize,
    height: layout.frameSize
  }
}

export function extractFrameImageData(
  full: ImageData,
  slotIndex: number,
  layout: FlipbookLayout
): ImageData {
  const rect = frameRect(slotIndex, layout)
  const clip = extractRegion(full, rect)
  return makeImageData(clip.width, clip.height, new Uint8ClampedArray(clip.pixels))
}

/** Heuristic layout when no flipbook JSON entry exists. */
export function heuristicFlipbookEntry(
  imageWidth: number,
  imageHeight: number
): FlipbookEntry | null {
  if (imageHeight <= imageWidth) return null
  if (imageHeight % imageWidth !== 0) return null
  const slotCount = imageHeight / imageWidth
  return {
    flipbook_texture: '',
    frames: Array.from({ length: slotCount }, (_, index) => index),
    ticks_per_frame: 10,
    replicate: 1
  }
}

export function buildResolvedFlipbook(
  entry: FlipbookEntry,
  imageWidth: number,
  imageHeight: number,
  options: {
    jsonPath?: string | null
    entryIndex?: number
    heuristic?: boolean
  } = {}
): ResolvedFlipbook {
  const layout = computeFlipbookLayout(imageWidth, imageHeight, entry)
  const warnings = validateFlipbookLayout(layout, entry)
  return {
    entry: { ...entry },
    jsonPath: options.jsonPath ?? null,
    entryIndex: options.entryIndex ?? -1,
    layout,
    heuristic: options.heuristic ?? false,
    warnings
  }
}
