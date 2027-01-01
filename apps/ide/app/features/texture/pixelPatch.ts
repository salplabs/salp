import type { StudioDelta } from './model/texturePixels'
import { unionPixelRect, type PixelRect } from '@salplabs/editor-texture'
import { cloneImageData } from '@salplabs/asset-source/imageData'
import type { ResourceTransaction } from '@salplabs/ide-core/workspace'
import type { HistoryTransition } from '~/workbench/editor/history'
import type { TextureResourceState } from './textureEditorResource'

type PixelPatch = PixelRect & {
  /** Packed consecutively in the pixel arrays when linked frames are disjoint. */
  parts?: readonly PixelPatch[]
}

/** One retained transition in compact form: pixel deltas plus small metadata. */
export type StoredEntry = {
  label?: string
  /** Approximate retained bytes, used for the byte-budget trim. */
  bytes: number
  /** Present when both states share dimensions and differ inside this rect. */
  patch?: PixelPatch
  beforePixels?: Uint8ClampedArray
  afterPixels?: Uint8ClampedArray
  /** Full-image fallback for whole-canvas operations such as resize. */
  beforeImage?: ImageData
  afterImage?: ImageData
  beforeRevision: number | undefined
  afterRevision: number | undefined
  transaction?: ResourceTransaction
}

/**
 * Bounding box of differing pixels between two same-sized images. Rows are
 * compared as whole words from the top and bottom until the first difference,
 * and the columns are then narrowed only inside that band, so a small edit
 * costs the unchanged rows once instead of per-pixel index arithmetic.
 */
export function changedPixelRect(before: ImageData, after: ImageData): PixelPatch | null {
  if (before.width !== after.width || before.height !== after.height) return null
  const width = before.width
  const height = before.height
  const left = new Uint32Array(
    before.data.buffer,
    before.data.byteOffset,
    before.data.byteLength >>> 2
  )
  const right = new Uint32Array(
    after.data.buffer,
    after.data.byteOffset,
    after.data.byteLength >>> 2
  )
  const rowEqual = (y: number): boolean => {
    for (let index = y * width, end = index + width; index < end; index++) {
      if (left[index] !== right[index]) return false
    }
    return true
  }
  let minY = 0
  while (minY < height && rowEqual(minY)) minY++
  if (minY === height) return null
  let maxY = height - 1
  while (rowEqual(maxY)) maxY--
  let minX = width
  let maxX = -1
  for (let y = minY; y <= maxY; y++) {
    const row = y * width
    for (let x = 0; x < minX; x++) {
      if (left[row + x] !== right[row + x]) {
        minX = x
        break
      }
    }
    for (let x = width - 1; x > maxX; x--) {
      if (left[row + x] !== right[row + x]) {
        maxX = x
        break
      }
    }
  }
  return { x: minX, y: minY, width: maxX - minX + 1, height: maxY - minY + 1 }
}

/** Preserve the gaps between animation slots when trimming a long session. */
export function foldedPatch(entries: StoredEntry[]): PixelPatch | null {
  const parts: PixelPatch[] = []
  for (const { patch } of entries) {
    if (patch?.parts) for (const part of patch.parts) parts.push(part)
    else if (patch) parts.push(patch)
  }
  if (!parts.length) return null
  parts.sort((left, right) => left.y - right.y)
  let last = 0
  for (let i = 1; i < parts.length; i++) {
    const next = parts[i]!,
      prev = parts[last]!
    if (next.y <= prev.y + prev.height) parts[last] = unionPixelRect(prev, next)
    else parts[++last] = next
  }
  parts.length = last + 1
  return last ? { ...parts.reduce(unionPixelRect), parts } : parts[0]!
}

export function extractPixels(image: ImageData, patch: PixelPatch): Uint8ClampedArray {
  if (patch.parts) {
    const result = new Uint8ClampedArray(
      patch.parts.reduce((n, part) => n + part.width * part.height * 4, 0)
    )
    forParts(patch, result, (part, bytes) => copyPixels(image, part, bytes))
    return result
  }
  const result = new Uint8ClampedArray(patch.width * patch.height * 4)
  copyPixels(image, patch, result)
  return result
}

function copyPixels(image: ImageData, patch: PixelPatch, result: Uint8ClampedArray) {
  const source = image.data
  for (let row = 0; row < patch.height; row++) {
    const sourceStart = ((patch.y + row) * image.width + patch.x) * 4
    result.set(source.subarray(sourceStart, sourceStart + patch.width * 4), row * patch.width * 4)
  }
}

function forParts(
  patch: PixelPatch,
  pixels: Uint8ClampedArray,
  visit: (part: PixelPatch, bytes: Uint8ClampedArray) => void
) {
  let offset = 0
  for (const part of patch.parts!) {
    const end = offset + part.width * part.height * 4
    visit(part, pixels.subarray(offset, end))
    offset = end
  }
}

export function applyPixels(target: ImageData, patch: PixelPatch, pixels: Uint8ClampedArray): void {
  if (patch.parts) return forParts(patch, pixels, (part, bytes) => applyPixels(target, part, bytes))
  const destination = target.data
  for (let row = 0; row < patch.height; row++) {
    const targetStart = ((patch.y + row) * target.width + patch.x) * 4
    destination.set(
      pixels.subarray(row * patch.width * 4, (row + 1) * patch.width * 4),
      targetStart
    )
  }
}

export function entryBytes(entry: Omit<StoredEntry, 'bytes'>): number {
  let total = entry.beforePixels?.byteLength ?? 0
  total += entry.afterPixels?.byteLength ?? 0
  total += entry.beforeImage?.data.byteLength ?? 0
  total += entry.afterImage?.data.byteLength ?? 0
  return total
}

/** Replace `image` pixels with a stored patch, or swap in a stored full image. */
export function applyEntryPixels(
  image: ImageData,
  patch: PixelPatch | undefined,
  pixels: Uint8ClampedArray | undefined,
  fullImage: ImageData | undefined
): ImageData {
  if (patch && pixels) {
    applyPixels(image, patch, pixels)
    return image
  }
  return fullImage ? cloneImageData(fullImage) : image
}

/** Lay `pixels` (covering `patch`) over `buffer` (covering `rect`) where they overlap. */
export function overlayPixels(
  buffer: Uint8ClampedArray,
  rect: PixelPatch,
  patch: PixelPatch,
  pixels: Uint8ClampedArray
): void {
  if (rect.parts) {
    // Both lists are sorted and disjoint vertically. Advance only past rows
    // that cannot intersect any subsequent destination.
    const sources = patch.parts ?? [patch]
    let index = 0,
      offset = 0
    return forParts(rect, buffer, (part, bytes) => {
      while (index < sources.length) {
        const src = sources[index]!
        if (src.y >= part.y + part.height) break
        const end = offset + src.width * src.height * 4
        if (src.y + src.height > part.y)
          overlayPixels(bytes, part, src, pixels.subarray(offset, end))
        if (src.y + src.height > part.y + part.height) break
        index++
        offset = end
      }
    })
  }
  if (patch.parts)
    return forParts(patch, pixels, (part, bytes) => overlayPixels(buffer, rect, part, bytes))
  const left = Math.max(rect.x, patch.x)
  const top = Math.max(rect.y, patch.y)
  const right = Math.min(rect.x + rect.width, patch.x + patch.width)
  const bottom = Math.min(rect.y + rect.height, patch.y + patch.height)
  if (left >= right || top >= bottom) return
  const rowBytes = (right - left) * 4
  for (let y = top; y < bottom; y++) {
    const from = ((y - patch.y) * patch.width + left - patch.x) * 4
    buffer.set(
      pixels.subarray(from, from + rowBytes),
      ((y - rect.y) * rect.width + left - rect.x) * 4
    )
  }
}

/**
 * Extend `previous` by one more transition without touching the full image:
 * the merged rect is the union of both rects, its before pixels are the
 * current pixels with the previous entry's before pixels laid over them.
 */
export function mergeEntry(
  previous: StoredEntry,
  current: TextureResourceState,
  transition: HistoryTransition<TextureResourceState>,
  transaction: ResourceTransaction | undefined
): StoredEntry {
  const stepRect = changedPixelRect(current.imageData, transition.after.imageData)
  const rect =
    previous.patch && stepRect
      ? unionPixelRect(previous.patch, stepRect)
      : (previous.patch ?? stepRect ?? undefined)
  const draft: Omit<StoredEntry, 'bytes'> = {
    label: transition.label,
    beforeRevision: previous.beforeRevision,
    afterRevision: transition.after.contentRevision,
    transaction
  }
  if (rect) {
    const beforePixels = extractPixels(current.imageData, rect)
    if (previous.patch && previous.beforePixels)
      overlayPixels(beforePixels, rect, previous.patch, previous.beforePixels)
    draft.patch = rect
    draft.beforePixels = beforePixels
    draft.afterPixels = extractPixels(transition.after.imageData, rect)
  }
  return { ...draft, bytes: entryBytes(draft) }
}

export function buildEntry(
  before: TextureResourceState,
  after: TextureResourceState,
  label?: string,
  transaction?: ResourceTransaction,
  knownPatch?: PixelPatch | null
): StoredEntry {
  const draft: Omit<StoredEntry, 'bytes'> = {
    label,
    beforeRevision: before.contentRevision,
    afterRevision: after.contentRevision,
    transaction
  }
  const patch =
    knownPatch !== undefined ? knownPatch : changedPixelRect(before.imageData, after.imageData)
  if (
    patch === null &&
    (before.imageData.width !== after.imageData.width ||
      before.imageData.height !== after.imageData.height)
  ) {
    draft.beforeImage = cloneImageData(before.imageData)
    draft.afterImage = cloneImageData(after.imageData)
  } else if (patch) {
    draft.patch = patch
    draft.beforePixels = extractPixels(before.imageData, patch)
    draft.afterPixels = extractPixels(after.imageData, patch)
  }
  return { ...draft, bytes: entryBytes(draft) }
}

export function deltaEntry(
  image: ImageData,
  transition: HistoryTransition<TextureResourceState>,
  after: StudioDelta
): StoredEntry {
  // The cursor already owns the exact previous pixels. Reading either
  // published image here would force a full strip for every gesture.
  const regions = after.regions
  const first = regions[0]
  let patch: PixelPatch | undefined = first?.rect
  let beforePixels: Uint8ClampedArray | undefined
  let afterPixels: Uint8ClampedArray | undefined
  if (first && regions.length === 1) {
    beforePixels = extractPixels(image, first.rect)
    const pixels = first.pixels
    afterPixels = new Uint8ClampedArray(pixels.buffer, pixels.byteOffset, pixels.byteLength)
  } else if (first) {
    const parts = regions.map(region => region.rect)
    patch = { ...parts.reduce(unionPixelRect), parts }
    const length = regions.reduce((total, region) => total + region.pixels.byteLength, 0)
    beforePixels = new Uint8ClampedArray(length)
    afterPixels = new Uint8ClampedArray(length)
    let offset = 0
    for (const { rect, pixels } of regions) {
      copyPixels(image, rect, beforePixels.subarray(offset, offset + pixels.byteLength))
      afterPixels.set(
        new Uint8ClampedArray(pixels.buffer, pixels.byteOffset, pixels.byteLength),
        offset
      )
      offset += pixels.byteLength
    }
  }
  return {
    label: transition.label,
    transaction: transition.transaction,
    beforeRevision: transition.before.contentRevision,
    afterRevision: after.contentRevision,
    patch,
    beforePixels,
    afterPixels,
    bytes: (beforePixels?.byteLength ?? 0) * 2
  }
}
