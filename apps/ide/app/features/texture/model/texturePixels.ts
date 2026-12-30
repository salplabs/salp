import { makeImageData } from '@salpland/asset-source/imageData'
import { writeStripRegion, type StripRegion } from '@salpland/editor-texture/sprite'
import type { PixelRect } from '@salpland/editor-texture'

// A material view can be a frame behind, on another map or on a different
// branch of history. Only the exact source buffer proves a partial upload safe.
export const textureEdit = Symbol('textureEdit')
export type EditedImage = ImageData & {
  [textureEdit]?: { base: WeakRef<Uint8ClampedArray>; rect: PixelRect | null }
}

/** A freshly flattened strip. Studio relinquishes writes when it queues
 * the commit. The resource adopts the buffer once, then publishes a plain
 * state, so snapshots, transactions and later callers still clone normally. */
export class StudioSnapshot {
  constructor(
    readonly imageData: EditedImage,
    readonly contentRevision: number,
    base?: Uint8ClampedArray,
    rect?: PixelRect | null
  ) {
    if (base && rect !== undefined) imageData[textureEdit] = { base: new WeakRef(base), rect }
  }
}

/** A revision owns just its changed pixels until a consumer asks for flat RGBA.
 * Flatten a whole burst into one allocation, without retaining its ancestors. */
export class StudioDelta {
  private image?: EditedImage
  private submitted = false

  /** Only the first resource commit may adopt this revision. */
  take(): boolean {
    if (this.submitted) return false
    this.submitted = true
    return true
  }
  private parent?: { imageData: ImageData }
  get previous() {
    return this.parent
  }

  constructor(
    previous: { imageData: ImageData },
    public regions: readonly StripRegion[],
    readonly contentRevision: number
  ) {
    this.parent = previous
    const source = previous instanceof StudioDelta ? previous : previous.imageData
    this.width = source.width
    this.height = source.height
  }

  readonly width: number
  readonly height: number

  // Only synchronous uploads and individual copy chunks may borrow the mutable cursor.
  // Once history advances, even a delayed view must read its own revision.
  private cursor?: WeakRef<{ pixelsFor(delta: StudioDelta): ImageData | undefined }>
  bindCursor(owner: { pixelsFor(delta: StudioDelta): ImageData | undefined }) {
    this.cursor = new WeakRef(owner)
  }
  readPixels(): ImageData {
    return this.image ?? this.cursor?.deref()?.pixelsFor(this) ?? this.imageData
  }

  /** Accept the worker's immutable copy only if nobody has read this revision yet. */
  settle(image: ImageData) {
    this.image ??= image
    this.parent = undefined
    this.regions = []
    this.cursor = undefined
    return this.image
  }

  get imageData(): EditedImage {
    if (this.image) return this.image
    const chain: StudioDelta[] = [this]
    let base = this.parent!
    while (base instanceof StudioDelta && base.previous) {
      chain.push(base)
      base = base.previous
    }
    const source = base.imageData
    const rgba = source.data.slice()
    const dst = new Uint32Array(rgba.buffer)
    for (let i = chain.length - 1; i >= 0; i--) {
      for (const { rect, pixels } of chain[i]!.regions)
        writeStripRegion(dst, source.width, rect, pixels)
    }
    return this.settle(makeImageData(source.width, source.height, rgba))
  }
}
