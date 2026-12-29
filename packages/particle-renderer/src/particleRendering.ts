import type { Box3, Texture } from 'three'
import { type BillboardMode, BILLBOARD_STRIDE, billboardMode } from '@salpland/pyrosome/billboards'

export type RendererBundle = {
  texture: Texture
  mode: BillboardMode
  data: Float32Array<ArrayBuffer>
  count: number
}

/** Render preparation overwrites every active lane. No old bytes need copying. */
export function growBatch(batch: RendererBundle, capacity: number) {
  batch.data = new Float32Array(capacity * BILLBOARD_STRIDE)
}

export function commitBatch(batch: RendererBundle, count: number) {
  batch.count = count
}

export function createRenderer(
  texture: Texture,
  capacity: number,
  materialName: string
): RendererBundle {
  return {
    texture,
    mode: billboardMode(materialName),
    data: new Float32Array(capacity * BILLBOARD_STRIDE),
    count: 0
  }
}

export function disposeRendererBundle(bundle: RendererBundle) {
  bundle.texture.dispose()
}

export function expandBillboardBounds(box: Box3, data: ArrayLike<number>, count: number) {
  // The axis-aligned radius of a rotated rectangle is the sum of the
  // absolute projections of its two half-axes. Match shader expansion.
  const lo = box.min,
    hi = box.max
  for (let i = 0; i < count * BILLBOARD_STRIDE; i += BILLBOARD_STRIDE) {
    const x = data[i + 3]!,
      y = data[i + 4]!,
      z = data[i + 5]!,
      w = data[i + 6]!
    const a = Math.abs(data[i + 7]!),
      b = Math.abs(data[i + 8]!)
    const dx = Math.abs(1 - 2 * (y * y + z * z)) * a + 2 * Math.abs(x * y - w * z) * b
    const dy = 2 * Math.abs(x * y + w * z) * a + Math.abs(1 - 2 * (x * x + z * z)) * b
    const dz = 2 * Math.abs(x * z - w * y) * a + 2 * Math.abs(y * z + w * x) * b
    const px = data[i]!,
      py = data[i + 1]!,
      pz = data[i + 2]!
    lo.x = Math.min(lo.x, px - dx)
    lo.y = Math.min(lo.y, py - dy)
    lo.z = Math.min(lo.z, pz - dz)
    hi.x = Math.max(hi.x, px + dx)
    hi.y = Math.max(hi.y, py + dy)
    hi.z = Math.max(hi.z, pz + dz)
  }
}
