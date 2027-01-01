import { BufferAttribute } from '@salplabs/scene'
import type { CompiledBedrockGeometry } from '../core/types'

// Compiler patches update the corresponding box records in lockstep. A
// caller writing a vertex or index directly makes that proof invalid even
// if a material change rebuilds the mesh from the same compiler columns.
export class ModelColumn extends BufferAttribute {
  constructor(
    array: BufferAttribute['array'],
    size: number,
    readonly uv: ModelUvs
  ) {
    super(array, size)
  }
  override set needsUpdate(value: boolean) {
    if (value) this.uv.source.axisBoxes = false
    super.needsUpdate = value
  }
  commit() {
    super.needsUpdate = true
  }
}

// Keep either normalized vertices or the device's smaller box records.
// CPU tools can still request the complete writable UV column. Once exposed,
// keep it current and let the next draw switch to ordinary indexed geometry.
export class ModelUvs extends BufferAttribute {
  boxes?: Float32Array<ArrayBuffer>
  constructor(public source: CompiledBedrockGeometry) {
    super(new Float32Array(0), 2)
    if (source.axisBoxes && source.indices.length >= 32 * 36)
      this.boxes = new Float32Array((source.indices.length / 36) * 32)
    ModelUvs.update(this, source, 0, source.uvs.length)
  }
  owns(column: BufferAttribute) {
    if (column instanceof ModelColumn && column.uv === this) return true
    // A replacement may wrap the same array but bypass ModelColumn.needsUpdate.
    this.source.axisBoxes = false
    return false
  }
  override getX(i: number) {
    return this.boxes
      ? Math.fround(this.source.uvs[i * 2]! / this.source.textureSize[0])
      : super.getX(i)
  }
  override getY(i: number) {
    return this.boxes
      ? Math.fround(1 - this.source.uvs[i * 2 + 1]! / this.source.textureSize[1])
      : super.getY(i)
  }
  override get count() {
    return this.source.uvs.length / 2
  }
  override get array() {
    if (this.boxes) this.expand()
    return this.values
  }
  override set array(value: BufferAttribute['array']) {
    this.boxes = undefined
    this.values = value
  }
  private expand() {
    this.boxes = undefined
    this.values = new Float32Array(this.source.uvs.length)
    ModelUvs.update(this, this.source, 0, this.values.length)
  }
  static update(
    attribute: BufferAttribute,
    source: CompiledBedrockGeometry,
    start: number,
    count: number
  ): void {
    if (attribute instanceof ModelUvs) attribute.source = source
    const { uvs, positions, boneIndices, textureSize } = source
    const width = textureSize[0],
      height = textureSize[1]
    if (!(attribute instanceof ModelUvs) || !attribute.boxes) {
      if (!attribute.array.length) attribute.array = new Float32Array(uvs.length)
      const values = attribute.array
      for (let i = start; i < start + count; i += 2) {
        values[i] = uvs[i]! / width
        values[i + 1] = 1 - uvs[i + 1]! / height
      }
      return
    }
    if (!source.axisBoxes) return attribute.expand()
    const out = attribute.boxes
    // 128 bytes: two opposite bind corners, joint and the actual normalized
    // TL/BR of each face. Selecting endpoints avoids shader rounding.
    for (let i = start / 48; i < (start + count) / 48; i++) {
      const j = i * 32
      for (let k = 0; k < 3; k++) {
        out[j + k] = positions[i * 72 + 6 + k]!
        out[j + 4 + k] = positions[i * 72 + 12 + k]!
      }
      out[j + 3] = boneIndices[24 * i]!
      for (let k = 0; k < 6; k++) {
        const v = i * 48 + 8 * k,
          d = j + 8 + 4 * k
        out[d] = uvs[v]! / width
        out[d + 1] = 1 - uvs[v + 1]! / height
        out[d + 2] = uvs[v + 6]! / width
        out[d + 3] = 1 - uvs[v + 7]! / height
      }
    }
  }
}
