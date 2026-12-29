import {
  Affine,
  Vector2 as Pair,
  Vector3 as Point,
  Quaternion as Spin,
  type Point3,
  type Rotation,
  type Transform
} from '@salpland/pyrosome/spatial'
export { Vector4 } from '@salpland/pyrosome/spatial'
export const MathUtils = {
  damp: (a: number, b: number, k: number, t: number) => a + (b - a) * (1 - Math.exp(-k * t)),
  DEG2RAD: Math.PI / 180,
  degToRad: (v: number) => (v * Math.PI) / 180,
  radToDeg: (v: number) => (v * 180) / Math.PI,
  clamp: (v: number, min: number, max: number) => Math.min(max, Math.max(min, v))
}
export class Vector2 extends Pair {
  override clone(): this {
    return new Vector2(this.x, this.y) as this
  }
  fromArray(a: ArrayLike<number>, i = 0) {
    return this.set(a[i]!, a[i + 1]!)
  }
  copy(p: Pair) {
    return this.set(p.x, p.y)
  }
}
type View = {
  matrixWorld: Transform
  matrixWorldInverse: Transform
  projectionMatrix: Transform
  projectionMatrixInverse: Transform
}
export class Vector3 extends Point {
  divide(p: Point3) {
    return this.set(this.x / p.x, this.y / p.y, this.z / p.z)
  }
  override clone(): this {
    return new Vector3(this.x, this.y, this.z) as this
  }
  setScalar(v: number) {
    return this.set(v, v, v)
  }
  getComponent(i: number) {
    return i === 0 ? this.x : i === 1 ? this.y : this.z
  }
  cross(p: Point3) {
    return this.crossVectors(this, p)
  }
  subVectors(a: Point3, b: Point3) {
    return this.set(a.x - b.x, a.y - b.y, a.z - b.z)
  }
  addVectors(a: Point3, b: Point3) {
    return this.set(a.x + b.x, a.y + b.y, a.z + b.z)
  }
  multiplyScalar(s: number) {
    return this.set(this.x * s, this.y * s, this.z * s)
  }
  divideScalar(s: number) {
    return this.multiplyScalar(1 / s)
  }
  setLength(l: number) {
    return this.multiplyScalar(l / (this.length() || 1))
  }
  lerp(b: Point3, t: number) {
    return this.lerpVectors(this, b, t)
  }
  lerpVectors(a: Point3, b: Point3, t: number) {
    return this.set(a.x + t * (b.x - a.x), a.y + t * (b.y - a.y), a.z + t * (b.z - a.z))
  }
  fromBufferAttribute(
    a: { getX(i: number): number; getY(i: number): number; getZ(i: number): number },
    i: number
  ) {
    return this.set(a.getX(i), a.getY(i), a.getZ(i))
  }
  setFromMatrixColumn(m: Transform, i: number) {
    return this.fromArray(m.elements, i * 4)
  }
  setFromMatrixScale(m: Transform) {
    const a = this.setFromMatrixColumn(m, 0).length(),
      b = this.setFromMatrixColumn(m, 1).length(),
      c = this.setFromMatrixColumn(m, 2).length()
    return this.set(a, b, c)
  }
  setFromSpherical(s: Spherical) {
    const r = s.radius * Math.sin(s.phi)
    return this.set(r * Math.sin(s.theta), s.radius * Math.cos(s.phi), r * Math.cos(s.theta))
  }
  applyEuler(e: Euler) {
    return this.applyQuaternion(spin.setFromEuler(e))
  }
  override applyMatrix4(m: Transform) {
    const e = m.elements,
      w = e[3]! * this.x + e[7]! * this.y + e[11]! * this.z + e[15]!
    super.applyMatrix4(m)
    return w === 1 ? this : this.divideScalar(w)
  }
  transformDirection(m: Transform) {
    const e = m.elements,
      { x, y, z } = this
    return this.set(
      e[0]! * x + e[4]! * y + e[8]! * z,
      e[1]! * x + e[5]! * y + e[9]! * z,
      e[2]! * x + e[6]! * y + e[10]! * z
    ).normalize()
  }
  applyNormalMatrix(m: Matrix3) {
    const e = m.inverse.elements,
      { x, y, z } = this
    return this.set(
      e[0] * x + e[1] * y + e[2] * z,
      e[4] * x + e[5] * y + e[6] * z,
      e[8] * x + e[9] * y + e[10] * z
    ).normalize()
  }
  project(c: View) {
    return this.applyMatrix4(c.matrixWorldInverse).applyMatrix4(c.projectionMatrix)
  }
  unproject(c: View) {
    return this.applyMatrix4(c.projectionMatrixInverse).applyMatrix4(c.matrixWorld)
  }
}
export class Spherical {
  constructor(
    public radius = 1,
    public phi = 0,
    public theta = 0
  ) {}
  setFromVector3(v: Vector3) {
    this.radius = v.length()
    this.phi = this.radius ? Math.acos(MathUtils.clamp(v.y / this.radius, -1, 1)) : 0
    this.theta = Math.atan2(v.x, v.z)
    return this
  }
}
type Order = 'XYZ' | 'YXZ' | 'ZYX' | 'ZXY'
/** Euler edits invalidate the rotation once. Quaternion writes convert back only when an editor reads angles. */
export class Euler {
  linked?: Quaternion
  stale = false
  constructor(
    private a = 0,
    private b = 0,
    private c = 0,
    private sequence: Order = 'XYZ'
  ) {}
  get x() {
    this.read()
    return this.a
  }
  get y() {
    this.read()
    return this.b
  }
  get z() {
    this.read()
    return this.c
  }
  get order() {
    return this.sequence
  }
  set x(v: number) {
    this.read()
    this.a = v
    this.changed()
  }
  set y(v: number) {
    this.read()
    this.b = v
    this.changed()
  }
  set z(v: number) {
    this.read()
    this.c = v
    this.changed()
  }
  set order(v: Order) {
    this.read()
    this.sequence = v
    this.changed()
  }
  set(x: number, y: number, z: number, order = this.sequence) {
    this.a = x
    this.b = y
    this.c = z
    this.sequence = order
    this.changed()
    return this
  }
  copy(e: Euler) {
    return this.set(e.x, e.y, e.z, e.order)
  }
  clone() {
    return new Euler().copy(this)
  }
  toArray(): [number, number, number, Order] {
    return [this.x, this.y, this.z, this.order]
  }
  private changed() {
    this.stale = false
    this.linked?.setFromEuler(this)
  }
  private read() {
    if (!this.stale) return
    this.stale = false
    const { x, y, z, w } = this.linked!
    const xx = 1 - 2 * (y * y + z * z),
      yy = 1 - 2 * (x * x + z * z),
      zz = 1 - 2 * (x * x + y * y)
    const xy = 2 * (x * y - z * w),
      yx = 2 * (x * y + z * w),
      xz = 2 * (x * z + y * w),
      zx = 2 * (x * z - y * w),
      yz = 2 * (y * z - x * w),
      zy = 2 * (y * z + x * w)
    if (this.sequence === 'ZXY') {
      this.a = Math.asin(MathUtils.clamp(zy, -1, 1))
      this.b = Math.abs(zy) < 0.9999999 ? Math.atan2(-zx, zz) : 0
      this.c = Math.abs(zy) < 0.9999999 ? Math.atan2(-xy, yy) : Math.atan2(yx, xx)
    } else if (this.sequence === 'ZYX') {
      this.b = Math.asin(MathUtils.clamp(-zx, -1, 1))
      this.a = Math.abs(zx) < 0.9999999 ? Math.atan2(zy, zz) : 0
      this.c = Math.abs(zx) < 0.9999999 ? Math.atan2(yx, xx) : Math.atan2(-xy, yy)
    } else if (this.sequence === 'YXZ') {
      this.a = Math.asin(MathUtils.clamp(-yz, -1, 1))
      this.b = Math.abs(yz) < 0.9999999 ? Math.atan2(xz, zz) : Math.atan2(-zx, xx)
      this.c = Math.abs(yz) < 0.9999999 ? Math.atan2(yx, yy) : 0
    } else {
      this.b = Math.asin(MathUtils.clamp(xz, -1, 1))
      this.a = Math.abs(xz) < 0.9999999 ? Math.atan2(-yz, zz) : Math.atan2(zy, yy)
      this.c = Math.abs(xz) < 0.9999999 ? Math.atan2(-xy, xx) : 0
    }
  }
}
export class Quaternion extends Spin {
  identity() {
    return this.set(0, 0, 0, 1)
  }
  premultiply(q: Rotation) {
    return this.copy(spin.copy(q).multiply(this))
  }

  linked?: Euler
  override clone(): this {
    return new Quaternion().copy(this) as this
  }
  override set(x: number, y: number, z: number, w: number) {
    if (this.linked) this.linked.stale = true
    return super.set(x, y, z, w)
  }
  normalize() {
    const l = this.length()
    return l ? this.set(this.x / l, this.y / l, this.z / l, this.w / l) : this.set(0, 0, 0, 1)
  }
  setFromEuler(e: Euler) {
    const x = e.x * 0.5,
      y = e.y * 0.5,
      z = e.z * 0.5,
      s = Math.sin(x),
      t = Math.sin(y),
      u = Math.sin(z),
      a = Math.cos(x),
      b = Math.cos(y),
      c = Math.cos(z)
    const first = e.order === 'XYZ' || e.order === 'ZXY' ? 1 : -1,
      last = e.order === 'ZYX' || e.order === 'ZXY' ? -1 : 1
    super.set(
      s * b * c + last * a * t * u,
      a * t * c - s * b * u * last,
      a * b * u + first * s * t * c,
      a * b * c - first * s * t * u
    )
    if (this.linked) this.linked.stale = this.linked !== e
    return this
  }
  setFromUnitVectors(a: Vector3, b: Vector3) {
    const w = 1 + a.dot(b)
    if (w < 1e-8)
      return (
        Math.abs(a.x) > Math.abs(a.z) ? this.set(-a.y, a.x, 0, 0) : this.set(0, -a.z, a.y, 0)
      ).normalize()
    return this.set(
      a.y * b.z - a.z * b.y,
      a.z * b.x - a.x * b.z,
      a.x * b.y - a.y * b.x,
      w
    ).normalize()
  }
}
const spin = new Quaternion()
const product = new Float64Array(16)
export class Matrix4 extends Affine {
  declare readonly elements: [
    number,
    number,
    number,
    number,
    number,
    number,
    number,
    number,
    number,
    number,
    number,
    number,
    number,
    number,
    number,
    number
  ]
  override clone() {
    return new Matrix4().copy(this)
  }
  set(
    a: number,
    b: number,
    c: number,
    d: number,
    e: number,
    f: number,
    g: number,
    h: number,
    i: number,
    j: number,
    k: number,
    l: number,
    m: number,
    n: number,
    o: number,
    p: number
  ) {
    const v = this.elements
    v[0] = a
    v[4] = b
    v[8] = c
    v[12] = d
    v[1] = e
    v[5] = f
    v[9] = g
    v[13] = h
    v[2] = i
    v[6] = j
    v[10] = k
    v[14] = l
    v[3] = m
    v[7] = n
    v[11] = o
    v[15] = p
    return this
  }
  fromArray(a: ArrayLike<number>, offset = 0) {
    for (let i = 0; i < 16; i++) this.elements[i] = a[offset + i]!
    return this
  }
  toArray<T extends ArrayLike<number> & { [n: number]: number } = number[]>(
    a: T = [] as unknown as T,
    offset = 0
  ) {
    for (let i = 0; i < 16; i++) a[offset + i] = this.elements[i]!
    return a
  }
  multiplyMatrices(l: Transform, r: Transform) {
    const a = l.elements,
      b = r.elements,
      t = this.elements === a ? product : this.elements
    for (let i = 0; i < 16; i += 4) {
      const x = b[i]!,
        y = b[i + 1]!,
        z = b[i + 2]!,
        w = b[i + 3]!
      for (let j = 0; j < 4; j++)
        t[i + j] = x * a[j]! + y * a[4 + j]! + z * a[8 + j]! + w * a[12 + j]!
    }
    return t === product ? this.fromArray(t) : this
  }
  multiply(m: Transform) {
    return this.multiplyMatrices(this, m)
  }
  premultiply(m: Transform) {
    return this.multiplyMatrices(m, this)
  }
  makeRotationZ(r: number) {
    const c = Math.cos(r),
      s = Math.sin(r)
    return this.set(c, -s, 0, 0, s, c, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1)
  }
  makeTranslation(x: number | Point3, y?: number, z?: number) {
    return this.identity().setPosition(x, y, z)
  }
  setPosition(x: number | Point3, y?: number, z?: number) {
    const a = this.elements
    a[12] = typeof x === 'number' ? x : x.x
    a[13] = typeof x === 'number' ? y! : x.y
    a[14] = typeof x === 'number' ? z! : x.z
    return this
  }
  scale(v: Point3) {
    const a = this.elements
    for (let i = 0; i < 4; i++) {
      a[i]! *= v.x
      a[i + 4]! *= v.y
      a[i + 8]! *= v.z
    }
    return this
  }
  compose(p: Point3, q: Rotation, s: Point3) {
    const { x, y, z, w } = q
    return this.set(
      (1 - 2 * (y * y + z * z)) * s.x,
      2 * (x * y - z * w) * s.y,
      2 * (x * z + y * w) * s.z,
      p.x,
      2 * (x * y + z * w) * s.x,
      (1 - 2 * (x * x + z * z)) * s.y,
      2 * (y * z - x * w) * s.z,
      p.y,
      2 * (x * z - y * w) * s.x,
      2 * (y * z + x * w) * s.y,
      (1 - 2 * (x * x + y * y)) * s.z,
      p.z,
      0,
      0,
      0,
      1
    )
  }
  determinant() {
    const a = this.elements
    return (
      a[0] * (a[5] * a[10] - a[6] * a[9]) -
      a[4] * (a[1] * a[10] - a[2] * a[9]) +
      a[8] * (a[1] * a[6] - a[2] * a[5])
    )
  }
  decompose(p: Vector3, q: Quaternion, s: Vector3) {
    p.setFromMatrixPosition(this)
    s.setFromMatrixScale(this)
    if (this.determinant() < 0) s.x *= -1
    q.setFromRotationMatrix(this, true)
    return this
  }
}
export class Matrix3 {
  readonly inverse = new Matrix4()
  getNormalMatrix(m: Matrix4) {
    this.inverse.copy(m).invert()
    return this
  }
}
