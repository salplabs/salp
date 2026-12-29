// Column-major affine transforms in host precision. Projection belongs to the
// camera. Simulation never needs a projective divide or a general 4x4 inverse.
export type Point3 = { x: number; y: number; z: number }
export type Rotation = Point3 & { w: number }
export type Transform = { elements: ArrayLike<number> }
export type WorldTransform = {
  matrixWorld: Transform
  updateWorldMatrix?(parents: boolean, children: boolean): void
}
type Output = number[] | Float32Array | Float64Array

export function worldMatrix(node: WorldTransform) {
  node.updateWorldMatrix?.(true, false)
  return node.matrixWorld
}

// Constructor assignments deliberately go through the prototype so an arena
// can bind the same operations directly to a slot in a typed column.
export class Vector2 {
  declare x: number
  declare y: number
  constructor(x = 0, y = 0) {
    this.x = x
    this.y = y
  }
  set(x: number, y: number) {
    this.x = x
    this.y = y
    return this
  }
  clone(): this {
    return new Vector2(this.x, this.y) as this
  }
  toArray(): [number, number] {
    return [this.x, this.y]
  }
}
export class Vector3 {
  declare x: number
  declare y: number
  declare z: number
  constructor(x = 0, y = 0, z = 0) {
    this.x = x
    this.y = y
    this.z = z
  }
  set(x: number, y: number, z: number) {
    this.x = x
    this.y = y
    this.z = z
    return this
  }
  setComponent(i: number, n: number) {
    if (i === 0) this.x = n
    else if (i === 1) this.y = n
    else this.z = n
    return this
  }
  clone(): this {
    return new Vector3(this.x, this.y, this.z) as this
  }
  copy(v: Point3) {
    return this.set(v.x, v.y, v.z)
  }
  add(v: Point3) {
    return this.set(this.x + v.x, this.y + v.y, this.z + v.z)
  }
  sub(v: Point3) {
    return this.set(this.x - v.x, this.y - v.y, this.z - v.z)
  }
  addScaledVector(v: Point3, k: number) {
    return this.set(this.x + k * v.x, this.y + k * v.y, this.z + k * v.z)
  }
  dot(v: Point3) {
    return this.x * v.x + this.y * v.y + this.z * v.z
  }
  crossVectors(a: Point3, b: Point3) {
    return this.set(a.y * b.z - a.z * b.y, a.z * b.x - a.x * b.z, a.x * b.y - a.y * b.x)
  }
  lengthSq() {
    return this.dot(this)
  }
  length() {
    return Math.sqrt(this.lengthSq())
  }
  normalize() {
    const s = 1 / (this.length() || 1)
    return this.set(this.x * s, this.y * s, this.z * s)
  }
  negate() {
    return this.set(-this.x, -this.y, -this.z)
  }
  distanceToSquared(v: Point3) {
    const x = this.x - v.x,
      y = this.y - v.y,
      z = this.z - v.z
    return x * x + y * y + z * z
  }
  distanceTo(v: Point3) {
    return Math.sqrt(this.distanceToSquared(v))
  }
  setFromMatrixPosition(m: Transform) {
    return this.fromArray(m.elements, 12)
  }
  applyMatrix4(m: Transform) {
    const e = m.elements,
      { x, y, z } = this
    return this.set(
      x * e[0]! + y * e[4]! + z * e[8]! + e[12]!,
      x * e[1]! + y * e[5]! + z * e[9]! + e[13]!,
      x * e[2]! + y * e[6]! + z * e[10]! + e[14]!
    )
  }
  applyQuaternion(q: Rotation) {
    const { x, y, z } = this
    const a = 2 * (q.y * z - q.z * y),
      b = 2 * (q.z * x - q.x * z),
      c = 2 * (q.x * y - q.y * x)
    return this.set(
      x + q.w * a + q.y * c - q.z * b,
      y + q.w * b + q.z * a - q.x * c,
      z + q.w * c + q.x * b - q.y * a
    )
  }
  fromArray(a: ArrayLike<number>, i = 0) {
    return this.set(a[i]!, a[i + 1]!, a[i + 2]!)
  }
  toArray(): [number, number, number]
  toArray<T extends Output>(a: T, i?: number): T
  toArray(a: Output = [], i = 0) {
    a[i] = this.x
    a[i + 1] = this.y
    a[i + 2] = this.z
    return a
  }
}
export class Vector4 {
  declare x: number
  declare y: number
  declare z: number
  declare w: number
  constructor(x = 0, y = 0, z = 0, w = 1) {
    this.x = x
    this.y = y
    this.z = z
    this.w = w
  }
  set(x: number, y: number, z: number, w: number) {
    this.x = x
    this.y = y
    this.z = z
    this.w = w
    return this
  }
  clone(): this {
    return new Vector4(this.x, this.y, this.z, this.w) as this
  }
  copy(q: Rotation) {
    return this.set(q.x, q.y, q.z, q.w)
  }
  length() {
    return Math.sqrt(this.dot(this))
  }
  dot(q: Rotation) {
    return this.x * q.x + this.y * q.y + this.z * q.z + this.w * q.w
  }
  toArray(): [number, number, number, number]
  toArray<T extends Output>(a: T, i?: number): T
  toArray(a: Output = [], i = 0) {
    a[i] = this.x
    a[i + 1] = this.y
    a[i + 2] = this.z
    a[i + 3] = this.w
    return a
  }
}
export class Quaternion extends Vector4 {
  override clone(): this {
    return new Quaternion(this.x, this.y, this.z, this.w) as this
  }
  invert() {
    return this.set(-this.x, -this.y, -this.z, this.w)
  }
  multiply(q: Rotation) {
    const { x, y, z, w } = this
    return this.set(
      w * q.x + x * q.w + y * q.z - z * q.y,
      w * q.y + y * q.w + z * q.x - x * q.z,
      w * q.z + z * q.w + x * q.y - y * q.x,
      w * q.w - x * q.x - y * q.y - z * q.z
    )
  }
  setFromAxisAngle(axis: Point3, angle: number) {
    const k = Math.sin(angle * 0.5)
    return this.set(k * axis.x, k * axis.y, k * axis.z, Math.cos(angle * 0.5))
  }
  setFromRotationMatrix(m: Transform, removeScale = false) {
    const e = m.elements
    let a = e[0]!,
      b = e[4]!,
      c = e[8]!,
      d = e[1]!,
      f = e[5]!,
      g = e[9]!,
      h = e[2]!,
      j = e[6]!,
      k = e[10]!
    if (removeScale) {
      const sx =
        (a * (f * k - j * g) + d * (j * c - b * k) + h * (b * g - c * f) < 0 ? -1 : 1) /
        (Math.sqrt(a * a + d * d + h * h) || 1)
      const sy = 1 / (Math.sqrt(b * b + f * f + j * j) || 1),
        sz = 1 / (Math.sqrt(c * c + g * g + k * k) || 1)
      a *= sx
      d *= sx
      h *= sx
      b *= sy
      f *= sy
      j *= sy
      c *= sz
      g *= sz
      k *= sz
    }
    const trace = a + f + k
    if (trace > 0) {
      const s = 0.5 / Math.sqrt(1 + trace)
      return this.set((j - g) * s, (c - h) * s, (d - b) * s, 0.25 / s)
    }
    if (a > f && a > k) {
      const s = 2 * Math.sqrt(1 + a - f - k)
      return this.set(s * 0.25, (b + d) / s, (c + h) / s, (j - g) / s)
    }
    if (f > k) {
      const s = 2 * Math.sqrt(1 + f - a - k)
      return this.set((b + d) / s, s * 0.25, (g + j) / s, (c - h) / s)
    }
    const s = 2 * Math.sqrt(1 + k - a - f)
    return this.set((c + h) / s, (g + j) / s, s * 0.25, (d - b) / s)
  }
}
export class Affine {
  readonly elements = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]
  identity() {
    const t = this.elements
    t.fill(0)
    t[0] = t[5] = t[10] = t[15] = 1
    return this
  }
  copy(m: Transform) {
    const t = this.elements,
      e = m.elements
    for (let i = 0; i < 16; i++) t[i] = e[i]!
    return this
  }
  clone() {
    return new Affine().copy(this)
  }
  makeBasis(x: Point3, y: Point3, z: Point3) {
    const t = this.elements
    t[0] = x.x
    t[1] = x.y
    t[2] = x.z
    t[4] = y.x
    t[5] = y.y
    t[6] = y.z
    t[8] = z.x
    t[9] = z.y
    t[10] = z.z
    t[12] = t[13] = t[14] = 0
    return this
  }
  invert() {
    const t = this.elements
    const a = t[0]!,
      b = t[4]!,
      c = t[8]!,
      d = t[1]!,
      e = t[5]!,
      f = t[9]!,
      g = t[2]!,
      h = t[6]!,
      i = t[10]!,
      x = t[12]!,
      y = t[13]!,
      z = t[14]!
    // Level cameras and vertical hinges leave Y independent of XZ.
    // Invert the horizontal block without forming the other cofactors.
    if (b === 0 && d === 0 && f === 0 && h === 0 && e === 1) {
      const det = a * i - c * g
      if (!det) return this.identity()
      const r = 1 / det
      t[0] = i * r
      t[2] = -g * r
      t[8] = -c * r
      t[10] = a * r
      t[12] = -(t[0] * x + t[8] * z)
      t[13] = -y
      t[14] = -(t[2] * x + t[10] * z)
      return this
    } else {
      const u = e * i - f * h,
        v = f * g - d * i,
        w = d * h - e * g
      const det = a * u + b * v + c * w
      if (!det) return this.identity()
      const r = 1 / det
      t[0] = u * r
      t[1] = v * r
      t[2] = w * r
      t[4] = (c * h - b * i) * r
      t[5] = (a * i - c * g) * r
      t[6] = (b * g - a * h) * r
      t[8] = (b * f - c * e) * r
      t[9] = (c * d - a * f) * r
      t[10] = (a * e - b * d) * r
    }
    for (let n = 0; n < 3; n++) t[12 + n] = -(t[n]! * x + t[n + 4]! * y + t[n + 8]! * z)
    return this
  }
}
