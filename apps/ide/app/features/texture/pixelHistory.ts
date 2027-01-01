import {
  deltaEntry,
  type StoredEntry,
  foldedPatch,
  extractPixels,
  applyPixels,
  entryBytes,
  applyEntryPixels,
  overlayPixels,
  mergeEntry,
  buildEntry
} from './pixelPatch'
import { StudioDelta } from './model/texturePixels'
import { HistoryEntries } from '~/workbench/editor/historyEntries'
import type { ResourceTransaction } from '@salplabs/ide-core/workspace'
import type {
  HistoryTransition,
  RedoItem,
  ReversibleHistory,
  UndoItem
} from '~/workbench/editor/history'
import { SPRITE_HISTORY_LIMIT } from '@salplabs/editor-texture/sprite'
import { cloneImageData } from '@salplabs/asset-source/imageData'
import type { TextureResourceState } from './textureEditorResource'
import { cloneTextureResourceState, sameTextureContent } from './textureResourceValues'

type PixelPatchHistoryOptions = {
  /**
   * Maximum number of retained transitions. Defaults to the Texture Studio
   * document's cap: the studio undoes through this history, so a smaller cap
   * would drop the oldest steps while the document could still undo them.
   */
  limit?: number
  /** Approximate ceiling for retained pixel bytes before oldest entries fold away. */
  byteBudget?: number
}

const DEFAULT_BYTE_BUDGET = 256 * 1024 * 1024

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
  /** Document commits may be queued ahead of the resource's pixel history. */
  private pendingFloor = 0

  /** A folded pixel step cannot restore layers the document has evicted. */
  discardBefore(revision: number): void {
    let count = 0
    while (count < this.cursor && (this.entries[count]!.beforeRevision ?? 0) < revision) count++
    if (count) {
      this.discardOldest(count)
      this.changed()
    }
    this.pendingFloor = (this.current?.contentRevision ?? 0) < revision ? revision : 0
  }

  constructor(options: PixelPatchHistoryOptions = {}) {
    super({ limit: options.limit ?? SPRITE_HISTORY_LIMIT })
    this.byteBudget = Math.max(1, Math.floor(options.byteBudget ?? DEFAULT_BYTE_BUDGET))
  }

  protected notifyChanged() {}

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
        beforeRevision: first.beforeRevision,
        afterRevision: last.afterRevision,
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
    return buildEntry(
      { imageData: image, contentRevision: first.beforeRevision },
      { imageData: after, contentRevision: last.afterRevision },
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
    let contentRevision = current.contentRevision
    for (let position = this.cursor; position > target; position--) {
      const entry = this.entries[position - 1]!
      image = applyEntryPixels(image, entry.patch, entry.beforePixels, entry.beforeImage)
      contentRevision = entry.beforeRevision
    }
    for (let position = this.cursor; position < target; position++) {
      const entry = this.entries[position]!
      image = applyEntryPixels(image, entry.patch, entry.afterPixels, entry.afterImage)
      contentRevision = entry.afterRevision
    }
    return { imageData: image, contentRevision }
  }

  /**
   * Peeks materialize `before`/`after` on first access: callers mostly read
   * only the label or transaction, and each side is a full-image copy. An item
   * is valid until the next history mutation.
   */
  peekUndo(): UndoItem<TextureResourceState> | undefined {
    const entry = this.entries[this.cursor - 1]
    if (!entry || this.current === null) return undefined
    return this.lazyItem(entry, 'undo')
  }

  peekRedo(): RedoItem<TextureResourceState> | undefined {
    const entry = this.entries[this.cursor]
    if (!entry || this.current === null) return undefined
    return this.lazyItem(entry, 'redo')
  }

  private lazyItem<Direction extends 'undo' | 'redo'>(
    entry: StoredEntry,
    direction: Direction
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
        const fullImage = direction === 'undo' ? entry.beforeImage : entry.afterImage
        const pixels = direction === 'undo' ? entry.beforePixels : entry.afterPixels
        const imageData = cloneImageData(fullImage ?? current.imageData)
        if (entry.patch && pixels) applyPixels(imageData, entry.patch, pixels)
        moved = {
          imageData,
          contentRevision: direction === 'undo' ? entry.beforeRevision : entry.afterRevision
        }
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
    const entry = delta
      ? deltaEntry(this.current.imageData, transition, after)
      : buildEntry(before, after, transition.label, transition.transaction)
    // Entries past the cursor are discarded by `record`; `current` already is
    // the state at the cursor, so the new entry applies directly to it.
    this.current = this.apply(this.current, entry, 'after')
    if (delta) {
      this.borrowed = after
      after.bindCursor(this)
    }
    this.recordEntry(entry)
    if (this.pendingFloor) this.discardBefore(this.pendingFloor)
    return true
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
      merged = buildEntry(groupBefore, transition.after, transition.label, transaction)
    } else {
      merged = mergeEntry(previous, current, transition, transaction)
    }
    this.entries[index] = merged
    this.current = this.apply(current, merged, 'after')
    this.changed()
    return true
  }

  undo(): RedoItem<TextureResourceState> | undefined {
    const entry = this.entries[this.cursor - 1]
    const current = this.current
    if (!entry || current === null) return undefined
    this.cursor--
    this.current = this.apply(current, entry, 'before')
    this.changed()
    return this.lazyItem(entry, 'redo')
  }

  redo(): UndoItem<TextureResourceState> | undefined {
    const entry = this.entries[this.cursor]
    const current = this.current
    if (!entry || current === null) return undefined
    this.cursor++
    this.current = this.apply(current, entry, 'after')
    this.changed()
    return this.lazyItem(entry, 'undo')
  }

  override reset(): void {
    this.borrowed = undefined
    this.generation++
    this.current = null
    this.pendingFloor = 0
    super.reset()
  }

  private apply(
    state: TextureResourceState,
    entry: StoredEntry,
    side: 'before' | 'after'
  ): TextureResourceState {
    this.borrowed = undefined
    this.generation++
    const before = side === 'before'
    return {
      imageData: applyEntryPixels(
        state.imageData,
        entry.patch,
        before ? entry.beforePixels : entry.afterPixels,
        before ? entry.beforeImage : entry.afterImage
      ),
      contentRevision: before ? entry.beforeRevision : entry.afterRevision
    }
  }
}

export function createPixelPatchHistory(options: PixelPatchHistoryOptions = {}): PixelPatchHistory {
  return new PixelPatchHistory(options)
}
