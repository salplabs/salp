import type { Point3 } from '@salplabs/pyrosome/spatial'
import {
  type SpriteImage,
  type BillboardMode,
  BILLBOARD_STRIDE,
  interleaved,
  billboardMode
} from '@salplabs/pyrosome/billboards'

export class RendererBundle {
  count = 0
  private full?: Float32Array<ArrayBuffer>
  private compact?: Float32Array<ArrayBuffer>
  centersOnly = false
  // Once a client holds the mutable interleaved array, keep updating it.
  exposed = false

  constructor(
    readonly texture: SpriteImage,
    public capacity: number,
    readonly mode: BillboardMode
  ) {}

  heldBytes() {
    return (this.full?.buffer.byteLength ?? 0) + (this.compact?.buffer.byteLength ?? 0)
  }

  // The draw consumes this representation directly. An inspector requesting
  // .data still gets a writable, stable interleaved stream on demand.
  get stream() {
    return this.centersOnly ? this.compact! : this.interleaved()
  }

  private interleaved() {
    return (this.full ??= interleaved(this.capacity))
  }

  get data() {
    this.exposed = true
    const out = this.interleaved()
    if (this.centersOnly) {
      const src = this.compact!
      for (let i = 0; i < this.count; i++) {
        for (let j = 0; j < 3; j++) out[i * 17 + j] = src[14 + i * 3 + j]!
        for (let j = 0; j < 14; j++) out[i * 17 + 3 + j] = src[j]!
      }
      this.centersOnly = false
      this.compact = undefined
    }
    return out
  }

  writeCenters(order: readonly { slot: number }[], positions: Float64Array, capacity: number) {
    const data = this.begin(order.length, capacity, true)
    for (let i = 0; i < order.length; i++) {
      const j = order[i]!.slot * 3
      data[14 + 3 * i] = positions[j]!
      data[15 + 3 * i] = positions[j + 1]!
      data[16 + 3 * i] = positions[j + 2]!
    }
    return data
  }

  begin(count: number, capacity: number, centersOnly = false) {
    if (count > this.capacity) {
      this.capacity = capacity
      this.full = this.compact = undefined
    }
    this.count = count
    this.centersOnly = centersOnly
    return centersOnly
      ? (this.compact ??= new Float32Array(14 + this.capacity * 3))
      : this.interleaved()
  }
}

export function commitBatch(batch: RendererBundle, count: number) {
  batch.count = count
}

export function createRenderer(
  texture: SpriteImage,
  capacity: number,
  materialName: string
): RendererBundle {
  return new RendererBundle(texture, capacity, billboardMode(materialName))
}

export function expandBillboardBounds(
  box: { min: Point3; max: Point3 },
  data: ArrayLike<number>,
  count: number,
  centersOnly = false
) {
  // The axis-aligned radius of a rotated rectangle is the sum of the
  // absolute projections of its two half-axes. Match shader expansion.
  const lo = box.min,
    hi = box.max
  const stride = centersOnly ? 3 : BILLBOARD_STRIDE
  let dx = 0,
    dy = 0,
    dz = 0
  for (let j = 0, i = centersOnly ? 14 : 0; j < count; j++, i += stride) {
    // All centres share the same rotated rectangle in a direct stream.
    if (!centersOnly || j === 0) {
      const header = centersOnly ? 0 : i + 3
      const x = data[header + 0]!,
        y = data[header + 1]!,
        z = data[header + 2]!,
        w = data[header + 3]!
      const a = Math.abs(data[header + 4]!),
        b = Math.abs(data[header + 5]!)
      dx = Math.abs(1 - 2 * (y * y + z * z)) * a + 2 * Math.abs(x * y - w * z) * b
      dy = 2 * Math.abs(x * y + w * z) * a + Math.abs(1 - 2 * (x * x + z * z)) * b
      dz = 2 * Math.abs(x * z - w * y) * a + 2 * Math.abs(y * z + w * x) * b
    }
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
