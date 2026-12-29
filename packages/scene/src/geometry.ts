import { Matrix4, Quaternion, Vector3 } from './transform'
import { Object3D } from './nodes'
import { Box3, Sphere, type Intersection, type Raycaster } from './query'
export const FrontSide = 0,
  BackSide = 1,
  DoubleSide = 2,
  DynamicDrawUsage = 35048
function linear(c: number) {
  return c < 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4
}
function gamma(c: number) {
  return c <= 0.0031308 ? 12.92 * c : 1.055 * Math.pow(c, 1 / 2.4) - 0.055
}
type Tint = string | number | Color
export class Color {
  r = 1
  g = 1
  b = 1
  constructor(value?: Tint, g?: number, b?: number) {
    if (g !== undefined) this.setRGB(value as number, g, b!)
    else if (value !== undefined) this.set(value)
  }
  setRGB(r: number, g: number, b: number) {
    this.r = r
    this.g = g
    this.b = b
    return this
  }
  setScalar(v: number) {
    return this.setRGB(v, v, v)
  }
  setHex(v: number) {
    return this.setRGB(
      linear(((v >> 16) & 255) / 255),
      linear(((v >> 8) & 255) / 255),
      linear((v & 255) / 255)
    )
  }
  set(v: Tint) {
    if (typeof v === 'number') return this.setHex(v)
    if (typeof v !== 'string') return this.copy(v)
    const text = v.replace(/^#/, '')
    if (text.startsWith('rgb')) {
      const rgb = text.match(/[\d.]+/g)!
      return this.setRGB(linear(+rgb[0]! / 255), linear(+rgb[1]! / 255), linear(+rgb[2]! / 255))
    }
    return this.setHex(parseInt(text.length === 3 ? text.replace(/./g, '$&$&') : text, 16))
  }
  copy(c: Color) {
    return this.setRGB(c.r, c.g, c.b)
  }
  multiply(c: Color) {
    return this.setRGB(this.r * c.r, this.g * c.g, this.b * c.b)
  }
  fromBufferAttribute(a: BufferAttribute, i: number) {
    return this.setRGB(a.getX(i), a.getY(i), a.getZ(i))
  }
  convertLinearToSRGB() {
    return this.setRGB(gamma(this.r), gamma(this.g), gamma(this.b))
  }
  getHex() {
    return (
      (Math.round(255 * gamma(this.r)) << 16) |
      (Math.round(255 * gamma(this.g)) << 8) |
      Math.round(255 * gamma(this.b))
    )
  }
  getStyle() {
    const n = this.getHex()
    return 'rgb(' + (n >> 16) + ',' + ((n >> 8) & 255) + ',' + (n & 255) + ')'
  }
  toArray(): [number, number, number]
  toArray<T extends TypedArray | number[]>(out: T, offset?: number): T
  toArray(out: TypedArray | number[] = [], offset = 0) {
    out[offset] = this.r
    out[offset + 1] = this.g
    out[offset + 2] = this.b
    return out
  }
}
class Resource {
  private listeners?: Set<() => void>
  addEventListener(_type: 'dispose', fn: () => void) {
    ;(this.listeners ??= new Set()).add(fn)
  }
  removeEventListener(_type: 'dispose', fn: () => void) {
    this.listeners?.delete(fn)
  }
  dispose() {
    this.listeners?.forEach(fn => fn())
  }
}
type Options = {
  fog?: boolean
  color?: Tint
  opacity?: number
  depthTest?: boolean
  depthWrite?: boolean
  visible?: boolean
  side?: number
  transparent?: boolean
  vertexColors?: boolean
  dashSize?: number
  gapSize?: number
  toneMapped?: boolean
  linewidth?: number
  wireframe?: boolean
  polygonOffset?: boolean
  polygonOffsetFactor?: number
  polygonOffsetUnits?: number
}
export class Material extends Resource {
  forceSinglePass = false
  userData: Record<string, any> = {}
  depthTest = true
  depthWrite = true
  visible = true
  side = FrontSide
  opacity = 1
  transparent = false
  needsUpdate = false
}
export class MeshBasicMaterial extends Material {
  readonly color: Color
  vertexColors = false
  constructor({ color, ...options }: Options = {}) {
    super()
    this.color = new Color(color)
    Object.assign(this, options)
  }
}
export class LineBasicMaterial extends MeshBasicMaterial {}
export class LineDashedMaterial extends LineBasicMaterial {
  declare dashSize: number
  declare gapSize: number
  constructor(options: Options = {}) {
    super({ dashSize: 3, gapSize: 1, ...options })
  }
}
export type TypedArray =
  | Float32Array
  | Uint8Array
  | Int8Array
  | Uint32Array
  | Uint16Array
  | Int16Array
  | Int32Array
  | Float64Array
export class BufferAttribute {
  private revision = 0
  get version() {
    return this.revision
  }
  // The range union is complete only back to the revision at which the
  // first outstanding edit started. Other views may already be further behind.
  rangeBase = 0
  readonly updateRanges: { start: number; count: number }[] = []
  constructor(
    public array: TypedArray,
    public itemSize: number,
    public normalized = false
  ) {}
  get count() {
    return this.array.length / this.itemSize
  }
  getX(i: number) {
    return this.array[i * this.itemSize]!
  }
  getY(i: number) {
    return this.array[i * this.itemSize + 1]!
  }
  getZ(i: number) {
    return this.array[i * this.itemSize + 2]!
  }
  getW(i: number) {
    return this.array[i * this.itemSize + 3]!
  }
  setX(i: number, x: number) {
    this.array[i * this.itemSize] = x
    return this
  }
  set needsUpdate(v: boolean) {
    if (v) this.revision++
  }
  addUpdateRange(start: number, count: number) {
    if (!this.updateRanges.length) this.rangeBase = this.revision
    this.updateRanges.push({ start, count })
  }
  clearUpdateRanges() {
    this.updateRanges.length = 0
  }
  setUsage(_usage: number) {
    return this
  }
  clone() {
    return new BufferAttribute(this.array.slice(), this.itemSize, this.normalized)
  }
}
export class Float32BufferAttribute extends BufferAttribute {
  constructor(data: ArrayLike<number>, size: number) {
    super(new Float32Array(data), size)
  }
}
export class InstancedBufferAttribute extends BufferAttribute {
  readonly isInstancedBufferAttribute = true
}
const p = new Vector3()
export class BufferGeometry extends Resource {
  attributes: Record<string, BufferAttribute> = {}
  index: BufferAttribute | null = null
  groups: { start: number; count: number; materialIndex: number }[] = []
  drawRange = { start: 0, count: Infinity }
  boundingBox: Box3 | null = null
  boundingSphere: Sphere | null = null
  setAttribute(name: string, a: BufferAttribute) {
    this.attributes[name] = a
    return this
  }
  deleteAttribute(name: string) {
    delete this.attributes[name]
    return this
  }
  getAttribute(name: string) {
    return this.attributes[name]!
  }
  getIndex() {
    return this.index
  }
  setIndex(a: number[] | BufferAttribute | null) {
    this.index = Array.isArray(a)
      ? new BufferAttribute(a.some(i => i > 65535) ? new Uint32Array(a) : new Uint16Array(a), 1)
      : a
    return this
  }
  setDrawRange(start: number, count: number) {
    this.drawRange.start = start
    this.drawRange.count = count
  }
  addGroup(start: number, count: number, materialIndex = 0) {
    this.groups.push({ start, count, materialIndex })
  }
  clearGroups() {
    this.groups.length = 0
  }
  setFromPoints(points: readonly Vector3[]) {
    const data = new Float32Array(points.length * 3)
    for (let i = 0; i < points.length; i++) points[i]!.toArray(data, i * 3)
    return this.setAttribute('position', new BufferAttribute(data, 3))
  }
  computeBoundingBox() {
    const bounds = (this.boundingBox ??= new Box3()).makeEmpty(),
      a = this.attributes.position
    if (a) for (let i = 0; i < a.count; i++) bounds.expandByPoint(p.fromBufferAttribute(a, i))
  }
  copy(source: BufferGeometry) {
    for (const [name, a] of Object.entries(source.attributes)) this.attributes[name] = a.clone()
    this.index = source.index?.clone() ?? null
    this.groups = source.groups.map(g => ({ ...g }))
    this.drawRange = { ...source.drawRange }
    return this
  }
  clone() {
    return new BufferGeometry().copy(this)
  }
  private transform(x: number, y: number, z: number, scale: boolean, q?: Quaternion) {
    const a = this.getAttribute('position')
    for (let i = 0; i < a.count; i++) {
      p.fromBufferAttribute(a, i)
      if (q) p.applyQuaternion(q)
      else if (scale) p.set(p.x * x, p.y * y, p.z * z)
      else p.set(p.x + x, p.y + y, p.z + z)
      a.array[i * 3] = p.x
      a.array[i * 3 + 1] = p.y
      a.array[i * 3 + 2] = p.z
    }
    a.needsUpdate = true
    this.boundingBox = null
    return this
  }
  applyQuaternion(q: Quaternion) {
    return this.transform(0, 0, 0, false, q)
  }
  translate(x: number, y: number, z: number) {
    return this.transform(x, y, z, false)
  }
  scale(x: number, y: number, z: number) {
    return this.transform(x, y, z, true)
  }
}
const a = new Vector3(),
  b = new Vector3(),
  c = new Vector3(),
  hit = new Vector3()
export class Mesh<
  G extends BufferGeometry = BufferGeometry,
  M extends Material | Material[] = Material | Material[]
> extends Object3D {
  readonly isMesh = true
  constructor(
    public geometry: G = new BufferGeometry() as G,
    public material: M = new MeshBasicMaterial() as unknown as M
  ) {
    super()
  }
  getVertexPosition(i: number, out: Vector3) {
    return out.fromBufferAttribute(this.geometry.getAttribute('position'), i)
  }
  override raycast({ ray, near, far }: Raycaster, hits: Intersection[]) {
    const { index, attributes } = this.geometry
    const count = index?.count ?? attributes.position?.count ?? 0
    const side = Array.isArray(this.material) ? DoubleSide : this.material.side
    for (let i = 0; i < count; i += 3) {
      this.getVertexPosition(index ? index.getX(i) : i, a).applyMatrix4(this.matrixWorld)
      this.getVertexPosition(index ? index.getX(i + 1) : i + 1, b).applyMatrix4(this.matrixWorld)
      this.getVertexPosition(index ? index.getX(i + 2) : i + 2, c).applyMatrix4(this.matrixWorld)
      if (
        !ray.intersectTriangle(
          side === BackSide ? c : a,
          b,
          side === BackSide ? a : c,
          side !== DoubleSide,
          hit
        )
      )
        continue
      const distance = ray.origin.distanceTo(hit)
      if (distance >= near && distance <= far)
        hits.push({ object: this, distance, point: hit.clone(), faceIndex: i / 3 })
    }
  }
}
export class InstancedMesh<
  G extends BufferGeometry = BufferGeometry,
  M extends Material | Material[] = Material | Material[]
> extends Mesh<G, M> {
  readonly isInstancedMesh = true
  readonly instanceMatrix: InstancedBufferAttribute
  constructor(
    g: G,
    m: M,
    public count: number
  ) {
    super(g, m)
    this.instanceMatrix = new InstancedBufferAttribute(new Float32Array(count * 16), 16)
  }
  setMatrixAt(i: number, m: Matrix4) {
    m.toArray(this.instanceMatrix.array as Float32Array, i * 16)
  }
  getMatrixAt(i: number, m: Matrix4) {
    m.fromArray(this.instanceMatrix.array, i * 16)
  }
  dispose() {}
}
export class Line<
  G extends BufferGeometry = BufferGeometry,
  M extends Material | Material[] = Material | Material[]
> extends Object3D {
  readonly isLine = true
  constructor(
    public geometry: G,
    public material: M
  ) {
    super()
  }
  computeLineDistances() {
    const pos = this.geometry.getAttribute('position'),
      d = new Float32Array(pos.count)
    for (let i = 1; i < d.length; i++)
      d[i] =
        d[i - 1]! +
        (i % 2 || !(this instanceof LineSegments)
          ? a.fromBufferAttribute(pos, i - 1).distanceTo(b.fromBufferAttribute(pos, i))
          : 0)
    this.geometry.setAttribute('lineDistance', new BufferAttribute(d, 1))
    return this
  }
}
export class LineSegments<
  G extends BufferGeometry = BufferGeometry,
  M extends Material | Material[] = Material | Material[]
> extends Line<G, M> {
  readonly isLineSegments = true
}

export class InterleavedBuffer extends BufferAttribute {}
export class InterleavedBufferAttribute extends BufferAttribute {
  constructor(
    readonly data: InterleavedBuffer,
    size: number,
    readonly offset: number
  ) {
    super(data.array, size)
  }
  override get version() {
    return this.data.version
  }
  override get count() {
    return this.data.count
  }
  override getX(i: number) {
    return this.array[i * this.data.itemSize + this.offset]!
  }
  override getY(i: number) {
    return this.array[i * this.data.itemSize + this.offset + 1]!
  }
  override getZ(i: number) {
    return this.array[i * this.data.itemSize + this.offset + 2]!
  }
}
