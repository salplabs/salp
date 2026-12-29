/**
 * One index buffer for a whole model, ordered into draw ranges by material
 * bucket: cutout buckets first, then blend, each in face order. A face that
 * changes bucket (a UV edit making a cube translucent, an entity material
 * switch) rewrites the index buffer with one counting sort over the faces,
 * instead of rebuilding a mesh per bucket.
 */
import type { CompiledBedrockGeometry } from '../core/types'

/** What a face is drawn with, as a host resolves it. */
type RangeBinding<Material> = {
  material: Material
  /** Host-owned stable key used to batch equivalent aliases. */
  key?: string
  alphaMode?: 'cutout' | 'blend'
}

type Bucket<Material> = {
  /** Name, alpha mode and render group: faces sharing them share a range. */
  name: string
  alpha: 'cutout' | 'blend'
  renderGroup: number
  /** The binding of the bucket's first face, which owns the range's material. */
  binding: RangeBinding<Material>
  firstFace: number
  faceCount: number
  /** Position in draw order, or -1 while empty. */
  order: number
}

/** One draw range: indices [start, start + count) drawn with `binding`. */
type MaterialRange<Material> = {
  key: string
  binding: RangeBinding<Material>
  start: number
  count: number
}

export class MaterialRanges<Material> {
  /** Draw-ordered indices of every face. */
  private reordered?: Uint32Array
  get indices() {
    return this.reordered ?? this.compiled.indices
  }
  /** The face of each triangle of {@link indices}. */
  private triangleFaces?: Uint32Array
  faceOf(triangle: number) {
    if (this.triangleFaces) return this.triangleFaces[triangle]
    if (!Number.isInteger(triangle) || triangle < 0 || triangle >= this.indices.length / 3) return
    return triangle >>> 1
  }
  /** Each face's first triangle in {@link indices}; follows the draw order. */
  readonly faceTriangleStart: Uint32Array
  private readonly faceBucket: Int32Array
  /** Each face's binding from its last resolve; a range takes its first face's. */
  private readonly faceBinding: (RangeBinding<Material> | undefined)[]
  /** Faces resolved by the refresh in progress, by `refreshStamp`. */
  private readonly faceStamp: Uint32Array
  private refreshStamp = 0
  private buckets: Bucket<Material>[] = []
  /** Bucket ids by name; the few per name differ in alpha or render group. */
  private readonly lookup = new Map<string, number[]>()
  /** Non-empty buckets in draw order, and their index offsets (one extra). */
  private order: Bucket<Material>[] = []
  private starts = new Uint32Array(1)

  constructor(
    public compiled: CompiledBedrockGeometry,
    private readonly resolve: (face: number) => RangeBinding<Material>,
    /** The host binds by face direction too (block face materials). */
    private readonly byDirection = false
  ) {
    this.faceTriangleStart = new Uint32Array(compiled.faces.count)
    this.faceBucket = new Int32Array(compiled.faces.count).fill(-1)
    this.faceBinding = new Array(compiled.faces.count)
    this.faceStamp = new Uint32Array(compiled.faces.count)
    this.refresh()
  }

  /** Draw ranges in order. */
  get ranges(): MaterialRange<Material>[] {
    return this.order.map((bucket, order) => ({
      key: bucketKey(bucket),
      binding: bucket.binding,
      start: this.starts[order]!,
      count: this.starts[order + 1]! - this.starts[order]!
    }))
  }

  /**
   * Re-resolve `faces` (every face when omitted). Returns `'layout'` when a
   * face changed range, so the index buffer and ranges were rewritten,
   * `'bindings'` when only range materials changed, and `'none'` otherwise.
   */
  refresh(faces?: Iterable<number>): 'layout' | 'bindings' | 'none' {
    const stamp = ++this.refreshStamp
    const count = this.compiled.faces.count
    // A host binds an element's faces by material instance (and, when asked,
    // direction), so a run of faces sharing those is resolved once.
    const {
      element: faceElement,
      material: faceSlot,
      direction: faceDirection
    } = this.compiled.faces
    let runElement = -1
    let runSlot = -1
    let runDirection = -1
    let binding: RangeBinding<Material> | undefined
    let bucket = -1
    let moved = false
    const visit = (face: number) => {
      if (
        faceElement[face] !== runElement ||
        faceSlot[face] !== runSlot ||
        (this.byDirection && faceDirection[face] !== runDirection)
      ) {
        runElement = faceElement[face]!
        runSlot = faceSlot[face]!
        runDirection = faceDirection[face]!
        binding = this.resolve(face)
        bucket = this.bucketFor(binding, face)
      }
      this.faceBinding[face] = binding
      this.faceStamp[face] = stamp
      const previous = this.faceBucket[face]!
      if (previous === bucket) return
      moved = true
      if (previous >= 0) this.buckets[previous]!.faceCount--
      this.buckets[bucket]!.faceCount++
      this.faceBucket[face] = bucket
    }
    if (faces === undefined) for (let face = 0; face < count; face++) visit(face)
    else for (const face of faces) if (face >= 0 && face < count) visit(face)

    if (moved) {
      this.layout()
      return 'layout'
    }
    let changed = false
    for (const bucket of this.order) {
      const next = this.faceBinding[bucket.firstFace]
      if (this.faceStamp[bucket.firstFace] !== stamp || !next || next === bucket.binding) continue
      bucket.binding = next
      changed = true
    }
    return changed ? 'bindings' : 'none'
  }

  private bucketFor(binding: RangeBinding<Material>, face: number): number {
    const { faces, bones, materialInstances } = this.compiled
    const name = binding.key ?? materialInstances[faces.material[face]!] ?? 'default'
    const alpha = binding.alphaMode ?? 'cutout'
    const renderGroup = bones[faces.bone[face]!]?.renderGroupId ?? 0
    let ids = this.lookup.get(name)
    if (!ids) this.lookup.set(name, (ids = []))
    for (const id of ids) {
      const entry = this.buckets[id]!
      if (entry.alpha === alpha && entry.renderGroup === renderGroup) return id
    }
    const bucket = this.buckets.length
    {
      this.buckets.push({
        name,
        alpha,
        renderGroup,
        binding,
        firstFace: face,
        faceCount: 0,
        order: -1
      })
      ids.push(bucket)
    }
    return bucket
  }

  /** Order the non-empty buckets and write their faces' indices in that order. */
  private layout() {
    const { faces, indices } = this.compiled
    // A single material already has compiler order. Avoid a second index
    // buffer and reverse triangle table until the first material split.
    if (!this.reordered && this.buckets.length === 1 && indices.length === faces.count * 6) {
      const bucket = this.buckets[0]!
      bucket.firstFace = bucket.order = 0
      bucket.binding = this.faceBinding[0]!
      this.order = [bucket]
      this.starts = new Uint32Array([0, indices.length])
      for (let face = 0; face < faces.count; face++) this.faceTriangleStart[face] = face * 2
      return
    }
    for (const bucket of this.buckets) bucket.firstFace = -1
    for (let face = 0; face < faces.count; face++) {
      const bucket = this.buckets[this.faceBucket[face]!]!
      if (bucket.firstFace < 0) bucket.firstFace = face
    }
    const live = this.buckets
      .map((bucket, id) => ({ bucket, id }))
      .filter(({ bucket }) => bucket.faceCount > 0)
      .sort(
        (left, right) =>
          Number(left.bucket.alpha === 'blend') - Number(right.bucket.alpha === 'blend') ||
          bucketKey(left.bucket).localeCompare(bucketKey(right.bucket))
      )
    for (const bucket of this.buckets) bucket.order = -1
    // Index offsets per bucket, then one pass writing faces in face order.
    const starts = new Uint32Array(live.length + 1)
    for (const [order, { bucket }] of live.entries()) bucket.order = order
    for (let face = 0; face < faces.count; face++)
      starts[this.buckets[this.faceBucket[face]!]!.order + 1]! += faces.indexCount[face]!
    for (let order = 1; order <= live.length; order++) starts[order]! += starts[order - 1]!
    const cursors = starts.slice(0, live.length)
    const target = (this.reordered ??= new Uint32Array(indices.length))
    const triangleFaces = (this.triangleFaces ??= new Uint32Array(indices.length / 3))
    const faceTriangleStart = this.faceTriangleStart
    for (let face = 0; face < faces.count; face++) {
      const order = this.buckets[this.faceBucket[face]!]!.order
      const start = faces.indexStart[face]!
      const count = faces.indexCount[face]!
      let at = cursors[order]!
      cursors[order] = at + count
      faceTriangleStart[face] = at / 3
      for (let offset = 0; offset < count; offset += 3, at += 3) {
        target[at] = indices[start + offset]!
        target[at + 1] = indices[start + offset + 1]!
        target[at + 2] = indices[start + offset + 2]!
        triangleFaces[at / 3] = face
      }
    }
    // The first face owns the range's material.
    for (const { bucket } of live)
      bucket.binding = this.faceBinding[bucket.firstFace] ?? this.resolve(bucket.firstFace)
    this.order = live.map(({ bucket }) => bucket)
    this.starts = starts
  }
}

const bucketKey = (bucket: { alpha: string; name: string; renderGroup: number }) =>
  `${bucket.alpha}\u0000${bucket.name}\u0000${bucket.renderGroup}`
