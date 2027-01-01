import type { PixelRect } from '../pixelRegion'
import { celKey, findLayer, frameIndex, type Sprite } from './sprite'
import { applySpriteEdit, type SpriteEdit } from './spriteEdits'
import {
  applyPixelPatch,
  PixelEdit,
  TiledImage,
  TILE_BYTES,
  type Tile,
  type PixelPatch
} from './tiledImage'

/** What a commit, undo or redo changed, for renderers and views. */
export type SpriteChange = {
  readonly sprite: Sprite
  /** Layers, frames, cels, tags, palette or size changed. */
  readonly structure: boolean
  /** Pixel regions that changed, per image. */
  readonly pixels: readonly { readonly image: TiledImage; readonly bounds: PixelRect }[]
}

type HistoryEntry = {
  readonly contentRevision: number
  readonly label: string
  readonly before: Sprite
  readonly after: Sprite
  readonly patches: readonly PixelPatch[]
  readonly bytes: number
}

type SpriteDocumentOptions = {
  contentRevision?: number
  discardUndoBefore?: (revision: number) => void
  /** Most undo steps kept. */
  limit?: number
  /** Approximate ceiling for pixel bytes retained by history. */
  byteBudget?: number
  /** Whether the host can persist this structural edit. */
  acceptStructure?: (sprite: Sprite) => boolean
}

/** Undo steps the IDE keeps for a texture before folding the oldest together. */
export const SPRITE_HISTORY_LIMIT = 500
/**
 * The document keeps more steps than the IDE history: one folded IDE step can
 * span many document steps, and replaying them keeps layers and frames intact.
 */
const DOCUMENT_HISTORY_LIMIT = SPRITE_HISTORY_LIMIT * 2
// Separate views can edit the same file within one clock tick.
let lastContentRevision = 0

const DEFAULT_BYTE_BUDGET = 256 * 1024 * 1024

/**
 * The live sprite and its history. Every change, from a brush dab to a canvas
 * resize, happens inside one {@link Gesture}, and one gesture is one undo
 * step. History keeps whole sprites and the tiles each gesture replaced, so
 * undo and redo cost the tiles a gesture touched, not the image size.
 */
export class SpriteDocument {
  private current: Sprite
  private readonly undoStack: HistoryEntry[] = []
  private readonly redoStack: HistoryEntry[] = []
  private retainedBytes = 0
  private open: Gesture | null = null
  private revisionValue = 0
  private baseRevision: number
  private readonly discardUndoBefore?: (revision: number) => void
  private readonly limit: number
  private readonly byteBudget: number
  private readonly acceptStructure?: (sprite: Sprite) => boolean

  constructor(sprite: Sprite, options: SpriteDocumentOptions = {}) {
    this.current = sprite
    this.baseRevision = options.contentRevision ?? 0
    lastContentRevision = Math.max(lastContentRevision, this.baseRevision)
    this.discardUndoBefore = options.discardUndoBefore
    this.acceptStructure = options.acceptStructure
    this.limit = options.limit ?? DOCUMENT_HISTORY_LIMIT
    this.byteBudget = options.byteBudget ?? DEFAULT_BYTE_BUDGET
  }

  get sprite(): Sprite {
    return this.current
  }

  /** Increases on every committed change, undo and redo. */
  get revision(): number {
    return this.revisionValue
  }

  /** A gesture is open: a press, a preview or a multi-step edit in progress. */
  get busy(): boolean {
    return this.open !== null
  }

  /** Identifies this state across undo, redo and edits from other views. */
  get contentRevision(): number {
    return this.undoStack.at(-1)?.contentRevision ?? this.baseRevision
  }

  get previousContentRevision(): number {
    return this.undoStack.at(-2)?.contentRevision ?? this.baseRevision
  }

  /** One folded file edit can span several sprite gestures. */
  moveTo(revision: number, changed: (change: SpriteChange) => void): boolean {
    if (this.open || revision === this.contentRevision || revision < this.baseRevision) return false
    const undo = revision < this.contentRevision
    const entries = undo ? this.undoStack : this.redoStack
    if (revision !== this.baseRevision) {
      let i = entries.length - 1
      while (i >= 0 && entries[i]!.contentRevision !== revision) i--
      if (i < 0) return false
    }
    while (this.contentRevision !== revision) {
      const change = undo ? this.undo() : this.redo()
      if (!change) return false
      changed(change)
    }
    return true
  }

  get canUndo(): boolean {
    return this.open === null && this.undoStack.length > 0
  }

  get canRedo(): boolean {
    return this.open === null && this.redoStack.length > 0
  }

  get undoLabel(): string | null {
    return this.undoStack.at(-1)?.label ?? null
  }

  /** Bytes of pixels only history keeps alive, approximately. */
  get historyBytes(): number {
    return this.retainedBytes
  }

  /** Start a gesture. Only one is open at a time. */
  begin(label: string): Gesture {
    if (this.open) throw new Error(`"${this.open.label}" is still open`)
    const gesture = new Gesture(this, label, this.current, this.acceptStructure)
    this.open = gesture
    return gesture
  }

  /** One structural edit as its own undo step. */
  apply(edit: SpriteEdit, label: string = edit.kind): SpriteChange | null {
    const gesture = this.begin(label)
    if (!gesture.apply(edit)) {
      gesture.cancel()
      return null
    }
    return gesture.commit()
  }

  undo(): SpriteChange | null {
    if (!this.canUndo) return null
    const entry = this.undoStack.pop()!
    for (let index = entry.patches.length - 1; index >= 0; index--)
      applyPixelPatch(entry.patches[index]!, 'undo')
    this.current = entry.before
    this.redoStack.push(entry)
    this.revisionValue++
    return changeOf(entry, entry.before)
  }

  redo(): SpriteChange | null {
    if (!this.canRedo) return null
    const entry = this.redoStack.pop()!
    for (const patch of entry.patches) applyPixelPatch(patch, 'redo')
    this.current = entry.after
    this.undoStack.push(entry)
    this.revisionValue++
    return changeOf(entry, entry.after)
  }

  /** @internal Gestures move the live sprite while they run. */
  setLive(gesture: Gesture, sprite: Sprite) {
    if (this.open !== gesture) throw new Error('This gesture has ended')
    this.current = sprite
  }

  /** @internal */
  close(gesture: Gesture, entry: HistoryEntry | null) {
    if (this.open !== gesture) throw new Error('This gesture has ended')
    this.open = null
    if (!entry) return
    this.revisionValue++
    this.undoStack.push(entry)
    this.retainedBytes += entry.bytes
    for (const dropped of this.redoStack.splice(0)) this.retainedBytes -= dropped.bytes
    const base = this.baseRevision
    while (
      this.undoStack.length > 1 &&
      (this.undoStack.length > this.limit || this.retainedBytes > this.byteBudget)
    ) {
      const dropped = this.undoStack.shift()!
      this.baseRevision = dropped.contentRevision
      this.retainedBytes -= dropped.bytes
    }
    if (base !== this.baseRevision) this.discardUndoBefore?.(this.baseRevision)
  }
}

/**
 * One undo step in progress. Pixel edits show on the live sprite as they
 * happen; {@link commit} records them, {@link cancel} puts everything back.
 * A gesture owns its edits, so a late write from one drag can never land in
 * the next one's undo step.
 */
export class Gesture {
  /** A grouped resize needs its identity before the gesture commits. */
  readonly contentRevision = ++lastContentRevision
  private readonly edits = new Map<TiledImage, PixelEdit>()
  private readonly patches: PixelPatch[] = []
  private structural = false
  private ended = false

  constructor(
    private readonly document: SpriteDocument,
    readonly label: string,
    private readonly before: Sprite,
    private readonly acceptStructure?: (sprite: Sprite) => boolean
  ) {}

  get sprite(): Sprite {
    return this.document.sprite
  }

  /** Apply a structural edit inside this gesture; returns whether it applied. */
  apply(edit: SpriteEdit): boolean {
    this.assertOpen()
    // Cels may be replaced; pending pixels must land in the images they started in.
    this.flushPixels()
    const next = applySpriteEdit(this.document.sprite, edit)
    if (!next || this.acceptStructure?.(next) === false) return false
    this.structural = true
    this.document.setLive(this, next)
    return true
  }

  /**
   * The pixel edit for a layer's cel in a frame, creating an empty cel when
   * there is none. Returns `null` for a locked or reference layer, or an
   * unknown layer or frame. Linked cels share one edit.
   */
  pixels(layerId: string, frameId: string): PixelEdit | null {
    this.assertOpen()
    const sprite = this.document.sprite
    const layer = findLayer(sprite, layerId)
    if (!layer || layer.locked || layer.kind !== 'pixel' || frameIndex(sprite, frameId) < 0)
      return null
    let image = sprite.cels.get(celKey(layerId, frameId))?.image
    if (!image) {
      image = new TiledImage(sprite.width, sprite.height)
      if (!this.apply({ kind: 'setCel', layerId, frameId, image })) return null
    }
    let edit = this.edits.get(image)
    if (!edit) this.edits.set(image, (edit = new PixelEdit(image)))
    return edit
  }

  /** Record the gesture as one undo step; `null` when it changed nothing. */
  commit(): SpriteChange | null {
    this.assertOpen()
    this.flushPixels()
    this.ended = true
    const after = this.document.sprite
    if (!this.structural && !this.patches.length) {
      this.document.close(this, null)
      return null
    }
    const entry: HistoryEntry = {
      contentRevision: this.contentRevision,
      label: this.label,
      before: this.before,
      after,
      patches: this.patches,
      bytes: historyBytes(this.before, after, this.patches)
    }
    this.document.close(this, entry)
    return changeOf(entry, after)
  }

  /** Discard everything this gesture did. */
  cancel(): void {
    this.assertOpen()
    this.ended = true
    for (const edit of this.edits.values()) edit.cancel()
    this.edits.clear()
    for (let index = this.patches.length - 1; index >= 0; index--)
      applyPixelPatch(this.patches[index]!, 'undo')
    this.document.setLive(this, this.before)
    this.document.close(this, null)
  }

  private flushPixels() {
    for (const edit of this.edits.values()) {
      const patch = edit.finish()
      if (patch) this.patches.push(patch)
    }
    this.edits.clear()
  }

  private assertOpen() {
    if (this.ended) throw new Error(`"${this.label}" has ended`)
  }
}

/**
 * History retains all distinct tiles except those already in the live sprite.
 * Either endpoint can be live, so budget for the larger retained set.
 */
function historyBytes(before: Sprite, after: Sprite, patches: readonly PixelPatch[]): number {
  if (before.cels === after.cels) return patches.reduce((sum, patch) => sum + patch.bytes, 0)

  // A gesture can paint an image between structural edits. Its patch keeps
  // that whole image alive, even if neither endpoint has a cel for it.
  const originals = new Map<TiledImage, (Tile | null)[]>()
  const retained = new Set<Tile>()
  for (let i = patches.length - 1; i >= 0; i--) {
    const patch = patches[i]!
    let tiles = originals.get(patch.image)
    if (!tiles) {
      for (const tile of patch.image.tiles) if (tile) retained.add(tile)
      tiles = patch.image.tiles.slice()
      originals.set(patch.image, tiles)
    }
    for (let j = 0; j < patch.indices.length; j++) {
      const tile = patch.before[j]!
      if (tile) retained.add(tile)
      tiles[patch.indices[j]!] = tile
    }
  }

  const count = (sprite: Sprite) => {
    const tiles = new Set<Tile>()
    const images = new Set<TiledImage>()
    for (const { image } of sprite.cels.values()) {
      if (images.has(image)) continue
      images.add(image)
      const source = sprite === before ? (originals.get(image) ?? image.tiles) : image.tiles
      for (const tile of source) if (tile) tiles.add(tile)
    }
    for (const tile of tiles) retained.add(tile)
    return tiles.size
  }
  const live = Math.min(count(before), count(after))
  return (retained.size - live) * TILE_BYTES
}

function changeOf(entry: HistoryEntry, sprite: Sprite): SpriteChange {
  return {
    sprite,
    structure: entry.before !== entry.after,
    pixels: entry.patches.map(patch => ({ image: patch.image, bounds: patch.bounds }))
  }
}
