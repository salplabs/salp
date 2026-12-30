import { StudioDelta } from './model/texturePixels'
import { HistoryEntries } from '~/workbench/editor/historyEntries'
import type { ResourceTransaction } from '@salpland/ide-core/workspace'
import type {
  HistoryTransition,
  RedoItem,
  ReversibleHistory,
  UndoItem
} from '~/workbench/editor/history'
import { SPRITE_HISTORY_LIMIT } from '@salpland/editor-texture/sprite'
import { cloneImageData } from '@salpland/asset-source/imageData'
import type { TextureResourceState } from './textureEditorResource'
import { cloneTextureResourceState, sameTextureContent } from './textureResourceValues'

type TextureStateMeta = Pick<TextureResourceState, 'contentRevision'>

type PixelPatch = {
  /** Packed consecutively in the pixel arrays when linked frames are disjoint. */
  parts?: readonly PixelPatch[]
  x: number
  y: number
  width: number
  height: number
}

/** One retained transition in compact form: pixel deltas plus small metadata. */
type StoredEntry = {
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
  beforeMeta: TextureStateMeta
  afterMeta: TextureStateMeta
  transaction?: ResourceTransaction
}

/**
 * Bounding box of differing pixels between two same-sized images. Rows are
 * compared as whole words from the top and bottom until the first difference,
 * and the columns are then narrowed only inside that band, so a small edit
 * costs the unchanged rows once instead of per-pixel index arithmetic.
 * When `searchRect` is provided, only pixels inside it are scanned.
 */
export function changedPixelRect(
  before: ImageData,
  after: ImageData,
  searchRect?: PixelPatch
): PixelPatch | null {
  if (before.width !== after.width || before.height !== after.height) return null
  const width = before.width
  const height = before.height
  const startX = searchRect ? Math.max(0, searchRect.x) : 0
  const startY = searchRect ? Math.max(0, searchRect.y) : 0
  const endX = searchRect ? Math.min(width, searchRect.x + searchRect.width) : width
  const endY = searchRect ? Math.min(height, searchRect.y + searchRect.height) : height
  if (startX >= endX || startY >= endY) return null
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
    for (let index = y * width + startX, end = y * width + endX; index < end; index++) {
      if (left[index] !== right[index]) return false
    }
    return true
  }
  let minY = startY
  while (minY < endY && rowEqual(minY)) minY++
  if (minY === endY) return null
  let maxY = endY - 1
  while (rowEqual(maxY)) maxY--
  let minX = endX
  let maxX = startX - 1
  for (let y = minY; y <= maxY; y++) {
    const row = y * width
    for (let x = startX; x < minX; x++) {
      if (left[row + x] !== right[row + x]) {
        minX = x
        break
      }
    }
    for (let x = endX - 1; x > maxX; x--) {
      if (left[row + x] !== right[row + x]) {
        maxX = x
        break
      }
    }
  }
  return { x: minX, y: minY, width: maxX - minX + 1, height: maxY - minY + 1 }
}

/** Preserve the gaps between animation slots when trimming a long session. */
function foldedPatch(entries: StoredEntry[]): PixelPatch | null {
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
    if (next.y <= prev.y + prev.height) parts[last] = unionRect(prev, next)
    else parts[++last] = next
  }
  parts.length = last + 1
  return last ? { ...parts.reduce(unionRect), parts } : parts[0]!
}

function extractPixels(image: ImageData, patch: PixelPatch): Uint8ClampedArray {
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

function applyPixels(target: ImageData, patch: PixelPatch, pixels: Uint8ClampedArray): void {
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

function metaOf(state: TextureResourceState): TextureStateMeta {
  return {
    contentRevision: state.contentRevision
  }
}

function stateFrom(imageData: ImageData, meta: TextureStateMeta): TextureResourceState {
  return {
    imageData,
    contentRevision: meta.contentRevision
  }
}

function entryBytes(entry: Omit<StoredEntry, 'bytes'>): number {
  let total = entry.beforePixels?.byteLength ?? 0
  total += entry.afterPixels?.byteLength ?? 0
  total += entry.beforeImage?.data.byteLength ?? 0
  total += entry.afterImage?.data.byteLength ?? 0
  return total
}

type PixelPatchHistoryOptions = {
  /**
   * Maximum number of retained transitions. Defaults to the Texture Studio
   * document's cap: the studio undoes through this history, so a smaller cap
   * would drop the oldest steps while the document could still undo them.
   */
  limit?: number
  /** Approximate ceiling for retained pixel bytes before oldest entries fold away. */
  byteBudget?: number
  track?(): void
  changed?(revision: number): void
}

const DEFAULT_BYTE_BUDGET = 256 * 1024 * 1024

/** Replace `image` pixels with a stored patch, or swap in a stored full image. */
function applyEntryPixels(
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
function overlayPixels(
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

function unionRect(left: PixelPatch, right: PixelPatch): PixelPatch {
  const x = Math.min(left.x, right.x)
  const y = Math.min(left.y, right.y)
  return {
    x,
    y,
    width: Math.max(left.x + left.width, right.x + right.width) - x,
    height: Math.max(left.y + left.height, right.y + right.height) - y
  }
}

/**
 * Texture history that retains per-commit dirty-rect pixel deltas instead of
 * full before/after image snapshots. Whole-canvas operations (resize, codec
 * view switches) fall back to full-image storage for that entry.
 *
 * The history owns one image at the cursor. Undo and redo apply a single
 * entry's before/after pixels to it in O(patch pixels); no state is rebuilt
 * from a base snapshot, and the changed rect is computed once per push.
 */
export class PixelPatchHistory
  extends HistoryEntries<StoredEntry>
  implements ReversibleHistory<TextureResourceState>
{
  private readonly byteBudget: number
  /** Owned state at the cursor; null until the first push. */
  private current: TextureResourceState | null = null
  /** Bumped whenever `current` moves, so lazy items can detect staleness. */
  private generation = 0
  private borrowed?: StudioDelta
  pixelsFor(delta: StudioDelta) {
    return this.borrowed === delta ? this.current?.imageData : undefined
  }
  /** Queued dirty-rect hints keyed by target `contentRevision`, consumed on `push`. */
  private readonly patchHints = new Map<number, { fromRevision: number; rect: PixelPatch | null }>()

  /** Document commits may be queued ahead of the resource's pixel history. */
  private pendingFloor = 0

  /** A folded pixel step cannot restore layers the document has evicted. */
  discardBefore(revision: number): void {
    let count = 0
    while (count < this.cursor && (this.entries[count]!.beforeMeta.contentRevision ?? 0) < revision)
      count++
    if (count) {
      this.discardOldest(count)
      this.changed()
    }
    this.pendingFloor = (this.current?.contentRevision ?? 0) < revision ? revision : 0
  }

  constructor(private readonly options: PixelPatchHistoryOptions = {}) {
    super({ ...options, limit: options.limit ?? SPRITE_HISTORY_LIMIT })
    this.byteBudget = Math.max(1, Math.floor(options.byteBudget ?? DEFAULT_BYTE_BUDGET))
  }

  /**
   * Supply the known dirty rect for an upcoming commit transition from
   * `fromRevision` to `toRevision`, letting `push` skip full-image diffing.
   */
  hintPatch(fromRevision: number, toRevision: number, rect: PixelPatch | null): void {
    if (this.patchHints.size >= 64) {
      const oldest = this.patchHints.keys().next().value
      if (oldest !== undefined) this.patchHints.delete(oldest)
    }
    this.patchHints.set(toRevision, { fromRevision, rect })
  }

  protected notifyChanged(revision: number): void {
    this.options.changed?.(revision)
  }

  protected excessEntries(): number {
    const countOverLimit = super.excessEntries()
    let bytes = this.entries.reduce((total, entry) => total + entry.bytes, 0)
    let count = 0
    for (const entry of this.entries) {
      if (count >= countOverLimit && !(bytes > this.byteBudget)) break
      bytes -= entry.bytes
      count++
    }
    return count
  }

  /**
   * One entry from the state before `entries[start]` to the state after
   * `entries[start + count - 1]`. Pixels outside every folded rect are the
   * same at both ends. Keep disjoint row bands separate across frame gaps.
   */
  protected override foldEntries(start: number, count: number): StoredEntry | null {
    const current = this.current
    const end = start + count
    if (current === null || count < 1 || end > this.cursor) return null
    const folded = this.entries.slice(start, end)
    // A step shared with other resources (a texture-set resize) must stay its
    // own step: folding it would undo the other folded edits along with it.
    if (folded.some(entry => (entry.transaction?.members.size ?? 0) > 1)) return null
    if (this.entries.slice(start, this.cursor).every(entry => !entry.beforeImage)) {
      // Every walked step keeps the current size. Walk back only changed bands
      // instead of cloning the full image, since trims fold on each push.
      const first = folded[0]!
      const last = folded.at(-1)!
      const rect = foldedPatch(folded)
      const draft: Omit<StoredEntry, 'bytes'> = {
        label: last.label,
        beforeMeta: first.beforeMeta,
        afterMeta: last.afterMeta,
        transaction: last.transaction
      }
      if (rect) {
        const pixels = extractPixels(current.imageData, rect)
        let afterPixels: Uint8ClampedArray | undefined
        for (let position = this.cursor; position > start; position--) {
          if (position === end) afterPixels = pixels.slice()
          const entry = this.entries[position - 1]!
          if (entry.patch && entry.beforePixels)
            overlayPixels(pixels, rect, entry.patch, entry.beforePixels)
        }
        draft.patch = rect
        draft.beforePixels = pixels
        draft.afterPixels = afterPixels!
      }
      return { ...draft, bytes: entryBytes(draft) }
    }
    let image = cloneImageData(current.imageData)
    let after: ImageData | null = null
    for (let position = this.cursor; position > start; position--) {
      if (position === end) after = cloneImageData(image)
      const entry = this.entries[position - 1]!
      image = applyEntryPixels(image, entry.patch, entry.beforePixels, entry.beforeImage)
    }
    after ??= cloneImageData(image)
    const first = folded[0]!
    const last = folded.at(-1)!
    const rect = folded.every(entry => !entry.beforeImage) ? foldedPatch(folded) : undefined
    return this.buildEntry(
      stateFrom(image, first.beforeMeta),
      stateFrom(after, last.afterMeta),
      last.label,
      last.transaction,
      rect
    )
  }

  /** Reconstruct the full state at a history index (0 = oldest retained). */
  stateAt(index: number): TextureResourceState {
    const current = this.current
    if (current === null) throw new Error('Pixel history has no base state.')
    const target = Math.max(0, Math.min(index, this.entries.length))
    let image = cloneImageData(current.imageData)
    let meta = metaOf(current)
    for (let position = this.cursor; position > target; position--) {
      const entry = this.entries[position - 1]!
      image = applyEntryPixels(image, entry.patch, entry.beforePixels, entry.beforeImage)
      meta = entry.beforeMeta
    }
    for (let position = this.cursor; position < target; position++) {
      const entry = this.entries[position]!
      image = applyEntryPixels(image, entry.patch, entry.afterPixels, entry.afterImage)
      meta = entry.afterMeta
    }
    return stateFrom(image, meta)
  }

  /**
   * Peeks materialize `before`/`after` on first access: callers mostly read
   * only the label or transaction, and each side is a full-image copy. An item
   * is valid until the next history mutation.
   */
  peekUndo(): UndoItem<TextureResourceState> | undefined {
    const entry = this.entries[this.cursor - 1]
    if (!entry || this.current === null) return undefined
    return this.lazyItem(entry, 'undo', entry.beforePixels, entry.beforeImage, entry.beforeMeta)
  }

  peekRedo(): RedoItem<TextureResourceState> | undefined {
    const entry = this.entries[this.cursor]
    if (!entry || this.current === null) return undefined
    return this.lazyItem(entry, 'redo', entry.afterPixels, entry.afterImage, entry.afterMeta)
  }

  private lazyItem<Direction extends 'undo' | 'redo'>(
    entry: StoredEntry,
    direction: Direction,
    pixels: Uint8ClampedArray | undefined,
    fullImage: ImageData | undefined,
    meta: TextureStateMeta
  ): {
    before: TextureResourceState
    after: TextureResourceState
    label?: string
    transaction?: ResourceTransaction
    direction: Direction
  } {
    const generation = this.generation
    let moved: TextureResourceState | undefined
    let kept: TextureResourceState | undefined
    const live = (): TextureResourceState => {
      if (this.generation !== generation || this.current === null)
        throw new Error('Pixel history item is stale.')
      return this.current
    }
    const target = (): TextureResourceState => {
      if (moved === undefined) {
        const current = live()
        const image =
          entry.patch && pixels
            ? applyEntryPixels(cloneImageData(current.imageData), entry.patch, pixels, undefined)
            : fullImage
              ? cloneImageData(fullImage)
              : cloneImageData(current.imageData)
        moved = stateFrom(image, meta)
      }
      return moved
    }
    const origin = (): TextureResourceState => (kept ??= cloneTextureResourceState(live()))
    return {
      get before() {
        return direction === 'undo' ? target() : origin()
      },
      get after() {
        return direction === 'undo' ? origin() : target()
      },
      label: entry.label,
      transaction: entry.transaction,
      direction
    }
  }

  push(transition: HistoryTransition<TextureResourceState>): boolean {
    const { before, after } = transition
    if (this.current === null) this.current = cloneTextureResourceState(before)
    if (sameTextureContent(before, after)) return false
    if (this.cursor > 0 && sameTextureContent(this.current, after)) return false
    const delta = after instanceof StudioDelta && after.previous === before
    const hint = delta ? undefined : this.takePatchHint(before, after)
    let entry: StoredEntry
    if (delta) {
      // The cursor already owns the exact previous pixels. Reading either
      // published image here would force a full strip for every gesture.
      const regions = after.regions
      const first = regions[0]
      let patch: PixelPatch | undefined = first?.rect
      let beforePixels: Uint8ClampedArray | undefined
      let afterPixels: Uint8ClampedArray | undefined
      if (first && regions.length === 1) {
        beforePixels = extractPixels(this.current.imageData, first.rect)
        const pixels = first.pixels
        afterPixels = new Uint8ClampedArray(pixels.buffer, pixels.byteOffset, pixels.byteLength)
      } else if (first) {
        const parts = regions.map(region => region.rect)
        patch = { ...parts.reduce(unionRect), parts }
        const length = regions.reduce((total, region) => total + region.pixels.byteLength, 0)
        beforePixels = new Uint8ClampedArray(length)
        afterPixels = new Uint8ClampedArray(length)
        let offset = 0
        for (const { rect, pixels } of regions) {
          copyPixels(
            this.current.imageData,
            rect,
            beforePixels.subarray(offset, offset + pixels.byteLength)
          )
          afterPixels.set(
            new Uint8ClampedArray(pixels.buffer, pixels.byteOffset, pixels.byteLength),
            offset
          )
          offset += pixels.byteLength
        }
      }
      entry = {
        label: transition.label,
        transaction: transition.transaction,
        beforeMeta: metaOf(before),
        afterMeta: metaOf(after),
        patch,
        beforePixels,
        afterPixels,
        bytes: (beforePixels?.byteLength ?? 0) * 2
      }
    } else {
      const patch = hint === null ? null : changedPixelRect(before.imageData, after.imageData, hint)
      entry = this.buildEntry(before, after, transition.label, transition.transaction, patch)
    }
    // Entries past the cursor are discarded by `record`; `current` already is
    // the state at the cursor, so the new entry applies directly to it.
    this.current = this.applyAfter(this.current, entry)
    if (delta) {
      this.borrowed = after
      after.bindCursor(this)
    }
    this.recordEntry(entry)
    if (this.pendingFloor) this.discardBefore(this.pendingFloor)
    return true
  }

  /** The rect to search for `after`, null when no pixel changed, undefined when unknown. */
  private takePatchHint(
    before: TextureResourceState,
    after: TextureResourceState
  ): PixelPatch | null | undefined {
    if (after.contentRevision === undefined) return undefined
    const hint = this.patchHints.get(after.contentRevision)
    this.patchHints.delete(after.contentRevision)
    const matches =
      hint?.fromRevision === (before.contentRevision ?? 0) &&
      before.imageData.width === after.imageData.width &&
      before.imageData.height === after.imageData.height
    return matches ? hint?.rect : undefined
  }

  mergeLast(transition: HistoryTransition<TextureResourceState>): boolean {
    const current = this.current
    if (current === null) return false
    const previous = this.mergeableEntry()
    if (!previous) return false
    if (!sameTextureContent(current, transition.before)) return false
    if (sameTextureContent(current, transition.after)) return false
    const transaction = previous.transaction ?? transition.transaction
    const index = this.cursor - 1
    const sameSize =
      current.imageData.width === transition.after.imageData.width &&
      current.imageData.height === transition.after.imageData.height
    let merged: StoredEntry
    if (previous.beforeImage || previous.patch?.parts || !sameSize) {
      // Whole-image entries have no rect to extend; rebuild from the group start.
      const groupBefore = this.stateAt(index)
      merged = this.buildEntry(groupBefore, transition.after, transition.label, transaction)
    } else {
      merged = this.mergeEntry(previous, current, transition, transaction)
    }
    this.entries[index] = merged
    this.current = this.applyAfter(current, merged)
    this.changed()
    return true
  }

  undo(): RedoItem<TextureResourceState> | undefined {
    const entry = this.entries[this.cursor - 1]
    const current = this.current
    if (!entry || current === null) return undefined
    this.cursor--
    this.current = this.applyBefore(current, entry)
    this.changed()
    return this.lazyItem(entry, 'redo', entry.afterPixels, entry.afterImage, entry.afterMeta)
  }

  redo(): UndoItem<TextureResourceState> | undefined {
    const entry = this.entries[this.cursor]
    const current = this.current
    if (!entry || current === null) return undefined
    this.cursor++
    this.current = this.applyAfter(current, entry)
    this.changed()
    return this.lazyItem(entry, 'undo', entry.beforePixels, entry.beforeImage, entry.beforeMeta)
  }

  override reset(): void {
    this.borrowed = undefined
    this.generation++
    this.current = null
    this.patchHints.clear()
    this.pendingFloor = 0
    super.reset()
  }

  /** Apply an entry's after side to the owned state in place. */
  private applyAfter(state: TextureResourceState, entry: StoredEntry): TextureResourceState {
    this.borrowed = undefined
    this.generation++
    const image = applyEntryPixels(
      state.imageData,
      entry.patch,
      entry.afterPixels,
      entry.afterImage
    )
    return stateFrom(image, entry.afterMeta)
  }

  /** Apply an entry's before side to the owned state in place. */
  private applyBefore(state: TextureResourceState, entry: StoredEntry): TextureResourceState {
    this.borrowed = undefined
    this.generation++
    const image = applyEntryPixels(
      state.imageData,
      entry.patch,
      entry.beforePixels,
      entry.beforeImage
    )
    return stateFrom(image, entry.beforeMeta)
  }

  /**
   * Extend `previous` by one more transition without touching the full image:
   * the merged rect is the union of both rects, its before pixels are the
   * current pixels with the previous entry's before pixels laid over them.
   */
  private mergeEntry(
    previous: StoredEntry,
    current: TextureResourceState,
    transition: HistoryTransition<TextureResourceState>,
    transaction: ResourceTransaction | undefined
  ): StoredEntry {
    const stepRect = changedPixelRect(current.imageData, transition.after.imageData)
    const rect =
      previous.patch && stepRect
        ? unionRect(previous.patch, stepRect)
        : (previous.patch ?? stepRect ?? undefined)
    const draft: Omit<StoredEntry, 'bytes'> = {
      label: transition.label,
      beforeMeta: previous.beforeMeta,
      afterMeta: metaOf(transition.after),
      transaction
    }
    if (rect) {
      const beforePixels = extractPixels(current.imageData, rect)
      if (previous.patch && previous.beforePixels) {
        const inner: PixelPatch = {
          x: previous.patch.x - rect.x,
          y: previous.patch.y - rect.y,
          width: previous.patch.width,
          height: previous.patch.height
        }
        for (let row = 0; row < inner.height; row++) {
          beforePixels.set(
            previous.beforePixels.subarray(row * inner.width * 4, (row + 1) * inner.width * 4),
            ((inner.y + row) * rect.width + inner.x) * 4
          )
        }
      }
      draft.patch = rect
      draft.beforePixels = beforePixels
      draft.afterPixels = extractPixels(transition.after.imageData, rect)
    }
    return { ...draft, bytes: entryBytes(draft) }
  }

  private buildEntry(
    before: TextureResourceState,
    after: TextureResourceState,
    label?: string,
    transaction?: ResourceTransaction,
    knownPatch?: PixelPatch | null
  ): StoredEntry {
    const draft: Omit<StoredEntry, 'bytes'> = {
      label,
      beforeMeta: metaOf(before),
      afterMeta: metaOf(after),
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
}

export function createPixelPatchHistory(options: PixelPatchHistoryOptions = {}): PixelPatchHistory {
  return new PixelPatchHistory(options)
}
