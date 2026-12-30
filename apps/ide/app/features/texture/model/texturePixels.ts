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
    public region: StripRegion | undefined,
    readonly contentRevision: number
  ) {
    this.parent = previous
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
      const region = chain[i]!.region
      if (region) writeStripRegion(dst, source.width, region.rect, region.pixels)
    }
    const image: EditedImage = makeImageData(source.width, source.height, rgba)
    if (chain.length === 1)
      image[textureEdit] = { base: new WeakRef(source.data), rect: this.region?.rect ?? null }
    this.parent = undefined
    this.region = undefined
    return (this.image = image)
  }
}
