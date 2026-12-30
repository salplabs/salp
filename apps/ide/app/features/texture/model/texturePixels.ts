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
